// scripts/fetch-bookings.mjs
//
// Reads the "Bookings" tab of the 2027 spreadsheet ("Vayana | Calendar 2027")
// and writes public/assets/data/bookings.json — a JSON map from bungalow key
// (B1 / B2 / B3) → `{ unavailable: ISO[], checkIn: ISO[] }`.
//
//   unavailable — every overnight-occupied date (used by the front-end's
//                 check-in picker AND for visual .is-booked tagging on
//                 both pickers)
//   checkIn     — just the arrival days. Subtracted from `unavailable`
//                 by the front-end to produce the check-out picker's
//                 disable list, since the previous guest can leave on
//                 the day the next guest arrives (11am vs 3pm turnover).
//
// Source: one tab for all three bungalows, header on row 1, bookings from row 2:
//   A  No.        booking number (ignored)
//   B  Status     decides whether the row blocks (see BLOCKING_STATUSES /
//                 FREE_STATUSES below); any other value fails the run
//   C  Bungalow   B1 / B2 / B3
//   D  Check-in   DD.MM.YYYY
//   E  Check-out  DD.MM.YYYY
//   F… Nights, names, amounts (ignored — the dates decide)
//
// Availability rule:
//   - Only rows with a BLOCKING status grey out dates. Rows with a FREE status
//     (incl. a blank status) are ignored entirely — not even validated, so an
//     old cancelled row with odd dates can't break the run.
//   - A night N is occupied when Check-in <= N < Check-out: the check-in day
//     is the first night, the check-out day itself stays AVAILABLE (the next
//     guest can arrive that day).
//   - Rows with no bungalow and no dates are skipped (the sheet keeps
//     pre-formatted blank rows with FALSE checkboxes).
//   - Past dates (before today) are filtered out; flatpickr also blocks past
//     days via minDate, so there's no point shipping them.
//   - Anything malformed (header moved, unknown status, missing/impossible date,
//     check-out not after check-in, unknown bungalow) FAILS the run, so the live site keeps
//     its last good calendar instead of publishing wrong availability.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { google } from 'googleapis';

const SPREADSHEET_ID = process.env.SPREADSHEET_ID;
const KEY_JSON = process.env.GOOGLE_SHEETS_KEY;
const DRY_RUN = process.argv.includes('--dry-run');
const OUT_PATH = path.join(process.cwd(), 'public/assets/data/bookings.json');

export const BUNGALOWS = ['B1', 'B2', 'B3'];

// Error messages below name only the row + column, never cell contents (the
// Actions log is public — see parseDmy).
//
// Status (column B) → does the booking hold its dates? Compared lower-cased
// with spaces collapsed. The owner's lists — a status on neither list FAILS
// the run (a typo or a newly added status is never guessed either way).
export const BLOCKING_STATUSES = new Set([
  'inquiry', 'proposal sent', 'awaiting deposit', 'confirmed', 'upcoming', 'checked in', 'completed',
]);
export const FREE_STATUSES = new Set([
  'declined', 'cancelled', 'refunded', 'deposit kept', 'partial refund', '',
]);
const BOOKINGS_TAB = 'Bookings';
const BOOKINGS_RANGE = `'${BOOKINGS_TAB}'!A:E`;

// Column indices (0-based) in the Bookings tab.
const COL_STATUS = 1;   // B
const COL_BUNGALOW = 2; // C
const COL_CHECKIN = 3;  // D
const COL_CHECKOUT = 4; // E
// Expected header labels (compared case- and space-insensitively).
const EXPECTED_HEADER = { [COL_STATUS]: 'STATUS', [COL_BUNGALOW]: 'BUNGALOW', [COL_CHECKIN]: 'CHECK-IN', [COL_CHECKOUT]: 'CHECK-OUT' };

const pad2 = (n) => String(n).padStart(2, '0');

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

const info = (msg) => console.log(msg);

// Google Sheets client, created lazily on first use. Kept out of module scope
// so importing this file (e.g. from a test of the pure parse logic) does NOT
// validate env vars or build an auth client — only actually reading the sheet
// does. Memoized so repeated reads share one client. `_saEmail`
// caches the service-account email for the operator-facing log lines in main().
let _sheets = null;
let _saEmail = '(unknown)';
function getSheets() {
  if (_sheets) return _sheets;
  if (!SPREADSHEET_ID) fail('SPREADSHEET_ID env var is required');
  if (!KEY_JSON) fail('GOOGLE_SHEETS_KEY env var is required (service-account JSON)');

  let credentials;
  try {
    credentials = JSON.parse(KEY_JSON);
  } catch {
    // Don't echo e.message — Node may include offending input substrings
    // ("Unexpected token X in JSON at position Y") which could leak private
    // key fragments into the public Actions log if the secret is corrupted.
    fail('GOOGLE_SHEETS_KEY is not valid JSON (rotate the secret and re-paste)');
  }
  _saEmail = credentials.client_email || '(unknown)';

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  _sheets = google.sheets({ version: 'v4', auth });
  return _sheets;
}

async function readBookings() {
  const res = await getSheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: BOOKINGS_RANGE,
    valueRenderOption: 'FORMATTED_VALUE',
  });
  return res.data.values || [];
}

// Parse "DD.MM.YYYY" (the sheet's format; "DD-MM-YYYY" also accepted) →
// { y, m (0-based), d, dt } or throw. Messages name the row and column only,
// never the cell text: they land in the PUBLIC Actions log, and a row pasted
// one column off would otherwise print a guest's name there.
function parseDmy(s, ctx) {
  const text = String(s ?? '').trim();
  const m = text.match(/^(\d{2})[.-](\d{2})[.-](\d{4})$/);
  if (!m) throw new Error(`${ctx} is not a DD.MM.YYYY date`);
  const d = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const y = Number(m[3]);
  // Construct, then verify the components round-trip (catches 31.02.2027).
  const dt = new Date(Date.UTC(y, mo, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo || dt.getUTCDate() !== d) {
    throw new Error(`${ctx} is not a real calendar date`);
  }
  return { y, m: mo, d, dt };
}

const isoDate = ({ y, m, d }) => `${y}-${pad2(m + 1)}-${pad2(d)}`;

// Iterate all dates in [start, end) — half-open. CHECK OUT is excluded.
function* datesInRange(start, end) {
  const cur = new Date(Date.UTC(start.y, start.m, start.d));
  const stop = new Date(Date.UTC(end.y, end.m, end.d));
  while (cur < stop) {
    yield {
      y: cur.getUTCFullYear(),
      m: cur.getUTCMonth(),
      d: cur.getUTCDate(),
    };
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
}

// Sanity-check the header row (row 1). Tolerates whitespace and case.
function validateHeader(grid) {
  const header = grid[0] || [];
  const norm = (v) => String(v ?? '').trim().toUpperCase();
  for (const [col, want] of Object.entries(EXPECTED_HEADER)) {
    if (norm(header[col]) !== want) {
      const letter = String.fromCharCode(65 + Number(col));
      throw new Error(
        `[${BOOKINGS_TAB}] header row 1 column ${letter} should be "${want}". ` +
        'The Bookings table layout has changed.',
      );
    }
  }
}

/**
 * Turn the Bookings tab grid into per-bungalow availability.
 * @param {string[][]} grid  rows as returned by values.get (FORMATTED_VALUE)
 * @param {Date} [todayUtc]  injectable "today" (UTC midnight) for tests
 */
export function parseBookingsTab(grid, todayUtc = null) {
  validateHeader(grid);

  // Today (UTC) — drop nights before today. Injectable so tests can pin "now".
  if (!todayUtc) {
    const today = new Date();
    todayUtc = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  }

  const sets = Object.fromEntries(BUNGALOWS.map((k) => [k, { unavailable: new Set(), checkIn: new Set() }]));
  let scanned = 0;
  let blocked = 0;
  let skippedEmpty = 0;
  let skippedFree = 0;

  for (let r = 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const status = String(row[COL_STATUS] ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const bungalowRaw = String(row[COL_BUNGALOW] ?? '').trim();
    const checkInRaw = String(row[COL_CHECKIN] ?? '').trim();
    const checkOutRaw = String(row[COL_CHECKOUT] ?? '').trim();
    const ctx = `[${BOOKINGS_TAB}] row ${r + 1}`;

    if (!bungalowRaw && !checkInRaw && !checkOutRaw) {
      skippedEmpty++;
      continue;
    }
    scanned++;

    if (FREE_STATUSES.has(status)) {
      skippedFree++;
      continue;
    }
    if (!BLOCKING_STATUSES.has(status)) {
      throw new Error(`${ctx}: column B (Status) is not on the blocking or free list.`);
    }

    if (!bungalowRaw) throw new Error(`${ctx}: column C (Bungalow) is empty but the row has dates.`);
    const key = bungalowRaw.toUpperCase();
    if (!sets[key]) throw new Error(`${ctx}: column C (Bungalow) is not ${BUNGALOWS.join(' / ')}.`);
    if (!checkInRaw || !checkOutRaw) throw new Error(`${ctx}: column D (Check-in) or E (Check-out) is empty.`);

    const start = parseDmy(checkInRaw, `${ctx}: column D (Check-in)`);
    const end = parseDmy(checkOutRaw, `${ctx}: column E (Check-out)`);
    if (end.dt <= start.dt) {
      throw new Error(`${ctx}: column E (Check-out) is not after column D (Check-in).`);
    }

    // A stay that has fully ended contributes nothing.
    if (end.dt <= todayUtc) continue;

    blocked++;
    // The check-in day doubles as a valid check-out for the previous guest.
    if (start.dt >= todayUtc) sets[key].checkIn.add(isoDate(start));
    for (const day of datesInRange(start, end)) {
      if (new Date(Date.UTC(day.y, day.m, day.d)) >= todayUtc) sets[key].unavailable.add(isoDate(day));
    }
  }

  const bungalows = Object.fromEntries(BUNGALOWS.map((k) => [k, {
    unavailable: [...sets[k].unavailable].sort(),
    checkIn: [...sets[k].checkIn].sort(),
  }]));
  return { bungalows, scanned, blocked, skippedEmpty, skippedFree };
}

async function main() {
  getSheets(); // validate env + build the client up front (also sets _saEmail)
  info(`▶ Reading ${BOOKINGS_RANGE} from spreadsheet ${SPREADSHEET_ID} as ${_saEmail}`);

  let grid;
  try {
    grid = await readBookings();
  } catch (e) {
    // Status code only — never the raw error (it can echo request details).
    const code = e?.code ?? e?.response?.status ?? '?';
    fail(
      `Could not read ${BOOKINGS_RANGE} (HTTP ${code}). Likely causes: wrong SPREADSHEET_ID, ` +
      `the "${BOOKINGS_TAB}" tab was renamed, or the service account (${_saEmail}) lacks Viewer access.`,
    );
  }
  info(`  grid is ${grid.length} rows`);

  const r = parseBookingsTab(grid);
  info(
    `  parsed ${r.scanned} booking(s): ${r.blocked} blocking current/future, ` +
    `${r.skippedFree} with a free status, ${r.skippedEmpty} blank row(s)`,
  );

  const out = {
    generatedAt: new Date().toISOString(),
    bungalows: r.bungalows,
  };

  const summary = Object.entries(out.bungalows)
    .map(([k, v]) => `${k}=${v.unavailable.length}u/${v.checkIn.length}ci`)
    .join(', ');
  info(`✓ Loaded: ${summary}`);

  if (DRY_RUN) {
    info('— DRY RUN — first 5 unavailable + 5 checkIn per bungalow:');
    for (const [k, v] of Object.entries(out.bungalows)) {
      info(`  ${k}.unavailable: ${v.unavailable.slice(0, 5).join(', ')}${v.unavailable.length > 5 ? ', ...' : ''}`);
      info(`  ${k}.checkIn:    ${v.checkIn.slice(0, 5).join(', ')}${v.checkIn.length > 5 ? ', ...' : ''}`);
    }
    info('— DRY RUN — would write ' + OUT_PATH);
    return;
  }

  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  await fs.writeFile(OUT_PATH, JSON.stringify(out, null, 2) + '\n', 'utf8');
  info(`✓ Wrote ${OUT_PATH}`);
}

// Run main() only when executed directly (node scripts/fetch-bookings.mjs),
// not when imported by a test — importing must not hit the Google Sheets API.
// pathToFileURL handles path/OS quirks the raw `file://` concat would miss.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`✗ ${e.message}`);
    if (e.stack) console.error(e.stack);
    process.exit(1);
  });
}
