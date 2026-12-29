// Google Sheets reads for /offers and /price — all from the 2027 spreadsheet
// ("Vayana | Calendar 2027", DATA_SHEET_ID), two values.get calls in parallel
// under valueRenderOption=UNFORMATTED_VALUE (dates → serials, ticks → booleans):
//   - Prices & Targets B3:D52 — seasonal rates (B Start · C End incl. · D €/night);
//   - Website offers  A2:N52 — the offers (row 2 = headers, found BY NAME).
// Columns L (Note) and M (Kind) are never used; nothing past N is read.
//
// Reuses getAccessToken() from sheets.js (same service account), so that
// account needs at least Viewer on the 2027 file. Every catch logs ONLY a
// generic string — never err.message — because a stack trace could carry
// service-account private-key fragments.

import { getAccessToken } from './sheets.js';
import { standardPrice, priceWithOffer } from './pricing.js';

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

// Google Sheets serial epoch is 1899-12-30 (UTC). day 1 = 1899-12-31.
const SHEETS_EPOCH_MS = Date.UTC(1899, 11, 30);

/**
 * Convert a Google Sheets date serial to an ISO 'YYYY-MM-DD' string.
 * Only finite numbers are treated as dates; anything else (free text,
 * blank, NaN, Infinity) → null. Round-trip validated to a real date.
 * @param {*} serial
 * @returns {string|null}
 */
export function serialToISO(serial) {
  if (typeof serial !== 'number' || !Number.isFinite(serial)) return null;
  const ms = SHEETS_EPOCH_MS + serial * 86400000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const iso = d.toISOString().slice(0, 10); // YYYY-MM-DD
  // Round-trip guard: re-parse the formatted date and confirm it matches.
  if (Number.isNaN(Date.parse(iso))) return null;
  return iso;
}

// A text date in the sheet's display format 'DD.MM.YYYY' (what a cell typed as
// plain text returns even under UNFORMATTED_VALUE) → ISO, or null. Round-trip
// validated, so an impossible date like 31.02.2027 is rejected.
const DMY_RE = /^(\d{2})\.(\d{2})\.(\d{4})$/;
function dmyToISO(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(DMY_RE);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

// A rate-band date cell: a real date (serial) or 'DD.MM.YYYY' text.
const bandDateToISO = (raw) => serialToISO(raw) ?? dmyToISO(raw);

// A rate-band price cell: a number, or text like "75.00 €" / "75,00 €". Text
// must be a plain amount once the € sign and spaces are removed (a decimal
// comma is accepted); anything else → null so the row is dropped rather than
// misread (stripping symbols naively would turn "75,00" into 7500).
function bandPrice(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/[\s\u00a0€]/g, '');
  if (!/^\d+(?:[.,]\d+)?$/.test(t)) return null;
  return Number(t.replace(',', '.'));
}

/**
 * Parse the seasonal rate-band table (Prices & Targets B3:D52) into
 * `[{ startISO, endISO, rate }]`. Each row is `Start Date | End Date | Night
 * Price`. Under UNFORMATTED_VALUE real dates are serials and the price a
 * number; text cells ('01.04.2027', '75.00 €') are accepted too. A row is
 * DROPPED (never throws) unless both dates parse to real dates AND the price is
 * a positive number. Order preserved (first-match-wins downstream).
 *
 * NOTE on semantics (handled downstream in pricing.standardPrice): the End date
 * here is INCLUSIVE — the last night charged at this rate — unlike offer windows
 * where End is the exclusive checkout day. And matching is by month/day only
 * (year-agnostic), so the sheet's dates act as a template for any year.
 */
export function parseRateBands(rows) {
  if (!Array.isArray(rows)) return [];
  const bands = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const startISO = bandDateToISO(row[0]);
    const endISO = bandDateToISO(row[1]);
    if (startISO === null || endISO === null) continue;
    const rate = bandPrice(row[2]);
    if (rate === null || rate <= 0) continue;
    bands.push({ startISO, endISO, rate });
  }
  return bands;
}

/**
 * The lowest seasonal nightly rate across the parsed rate bands — the "from"
 * price shown on the home room cards ("From €X / night"). parseRateBands has
 * already dropped non-positive / malformed rates, so a min over the survivors
 * is the true floor. Returns a whole euro (Math.round; the site shows integer
 * euros) or null when there are no valid bands, so the caller can omit the
 * field rather than send a bogus 0 / NaN.
 */
export function minBandRate(bands) {
  if (!Array.isArray(bands) || bands.length === 0) return null;
  let min = Infinity;
  for (const b of bands) {
    if (!b) continue; // defensive: a null/undefined element can't be dereferenced
    if (typeof b.rate === 'number' && Number.isFinite(b.rate) && b.rate > 0 && b.rate < min) {
      min = b.rate;
    }
  }
  return min === Infinity ? null : Math.round(min);
}

// Today's date in Bulgaria ('YYYY-MM-DD'), the day the owner sees in the sheet.
export function todayInSofia(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Sofia', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const round2 = (n) => Math.round(n * 100) / 100;

// Header names in the Website offers tab (row 2). Found by name, so a column
// can move. All are required; a missing one fails the read (route → 502).
const OFFER_HEADERS = {
  onSite: 'On site', titleBg: 'Title (BG)', titleEn: 'Title (EN)', bungalow: 'Bungalow',
  start: 'Stay from', end: 'Stay to', showUntil: 'Show until', deal: 'Deal', amount: 'Amount',
  fixed: 'Fixed dates', minNights: 'Min nights', status: 'Status',
};

// The only Deal values (matched exactly); anything else hides the row.
export const DEALS = ['% off', '€ off per night', '€ off the stay', 'Free nights'];

const cellDate = bandDateToISO;
const cellTicked = (raw) => raw === true || (typeof raw === 'string' && raw.trim().toUpperCase() === 'TRUE');
const cellBlank = (raw) => raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
const cellText = (raw) => (cellBlank(raw) ? '' : String(raw).trim());
function cellNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const t = raw.replace(/[\s\u00a0€%]/g, '').replace(',', '.');
  return /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : null;
}

/**
 * The Website offers tab → the offers the site may show, in sheet order (the
 * higher row wins in /price). A row is shown only when ALL hold:
 *   1. On site (A) is ticked AND Status (N) is exactly "On site" — the sheet's
 *      own checks (problems, fully booked fixed dates, expiry);
 *   2. the Worker's own re-check of the row: real dates (Stay to after Stay
 *      from), one of the four Deals, Amount > 0 (% below 100; Free nights a
 *      whole number below the nights), Fixed dates XOR Min nights (a whole
 *      number that fits the window), both titles, bungalow Any/B1/B2/B3, and
 *      every night of the example stay priced in Prices & Targets;
 *   3. a safety net for Status going stale (TODAY() only recalculates when the
 *      file does): today in Bulgaria must be on or before the last show day —
 *      Show until (G) if filled, else Stay from (fixed) or the last day a
 *      minimum stay can start (any dates: Stay to − Min nights). An any-dates
 *      offer is hidden once a minimum stay no longer fits, whatever G says.
 * The example stay — whole window (fixed), or Min nights from Stay from or
 * from today once started (any; `fromDate`) — gives the card's listPrice /
 * offerPrice / saving, priced by the same engine as /price so the card and the
 * calendar always agree.
 * @param {Array<Array>} rows  values from A2:N52 (rows[0] = header row)
 * @param {Array} bands        parsed Prices & Targets bands
 * @param {string} todayISO    today in Bulgaria
 */
export function parseWebsiteOffers(rows, bands, todayISO) {
  const header = (Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : []).map(cellText);
  const col = {};
  for (const [key, name] of Object.entries(OFFER_HEADERS)) {
    const i = header.indexOf(name);
    if (i === -1) throw new Error('offers-header-missing');
    col[key] = i;
  }
  const out = [];
  for (const row of rows.slice(1)) {
    if (!Array.isArray(row)) continue;
    const get = (k) => row[col[k]];
    if (!cellTicked(get('onSite')) || cellText(get('status')) !== 'On site') continue;

    const titleBg = cellText(get('titleBg'));
    const titleEn = cellText(get('titleEn'));
    if (!titleBg || !titleEn) continue;

    const b = cellText(get('bungalow')).toUpperCase();
    const bungalow = b === '' || b === 'ANY' ? 'Any' : (['B1', 'B2', 'B3'].includes(b) ? b : null);
    if (!bungalow) continue;

    const startDate = cellDate(get('start'));
    const endDate = cellDate(get('end'));
    if (!startDate || !endDate || endDate <= startDate) continue;
    const window = dayDiff(startDate, endDate);

    let showUntil = null;
    if (!cellBlank(get('showUntil'))) {
      showUntil = cellDate(get('showUntil'));
      if (!showUntil) continue;
    }

    const deal = cellText(get('deal'));
    if (!DEALS.includes(deal)) continue;
    const amount = cellNumber(get('amount'));
    if (amount === null || amount <= 0) continue;
    if (deal === '% off' && amount >= 100) continue;

    const fixedDates = cellTicked(get('fixed'));
    let minNights = null;
    if (fixedDates) {
      if (!cellBlank(get('minNights'))) continue;
    } else {
      minNights = cellNumber(get('minNights'));
      if (!Number.isInteger(minNights) || minNights < 1 || minNights > window) continue;
    }
    const nights = fixedDates ? window : minNights;
    if (deal === 'Free nights' && (!Number.isInteger(amount) || amount >= nights)) continue;

    // Last show day: Show until if filled, else Stay from (fixed dates) or the
    // last day a minimum stay can still start (any dates; = Stay to − 1 when
    // Min nights is 1). An any-dates offer is also never shown once a minimum
    // stay no longer fits, whatever Show until says.
    const lastStart = fixedDates ? startDate : addDays(endDate, -minNights);
    const lastShowDay = showUntil ?? lastStart;
    if (todayISO > lastShowDay || (!fixedDates && todayISO > lastStart)) continue;

    // The card's example stay: the whole window (fixed), or Min nights from
    // Stay from — or from today once the offer has started (any dates).
    const fromDate = !fixedDates && todayISO > startDate ? todayISO : startDate;
    const exampleOut = addDays(fromDate, nights);
    const offer = { titleBg, titleEn, bungalow, startDate, endDate, fixedDates, minNights, nights, deal, amount };
    const list = standardPrice(fromDate, exampleOut, bands); // every example night priced
    const priced = priceWithOffer(offer, fromDate, exampleOut, bands);
    if (!list || !priced) continue;
    out.push({ ...offer, fromDate, listPrice: list.total, offerPrice: priced.total, saving: round2(list.total - priced.total) });
  }
  return out;
}

// One values.get read of `range` in spreadsheet `sheetId` → its rows ([] when
// Sheets omits `values`, i.e. an empty range). Throws a generic Error on any
// failure — never echoes the response body.
//
// A real values.get answer always echoes `range`. A 200 without it is a
// malformed/partial read and THROWS (route → 502, nothing cached) instead of
// being taken as an empty range — otherwise an anomalous `{}` from the offers
// sheet would cache "no offers" for 60s and quote full seasonal prices.
async function readRange(token, sheetId, range) {
  const url =
    `${SHEETS_BASE}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}` +
    '?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE';
  let res;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  } catch {
    throw new Error('sheet-fetch-failed');
  }
  if (!res.ok) {
    throw new Error(`sheet-read-failed:${res.status}`);
  }
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error('sheet-parse-failed');
  }
  if (!payload || typeof payload !== 'object' || typeof payload.range !== 'string') {
    throw new Error('sheet-read-incomplete');
  }
  return Array.isArray(payload.values) ? payload.values : [];
}


const quoteTab = (tab) => `'${tab.replace(/'/g, "''")}'`;

/**
 * Read Prices & Targets (B3:D52) and Website offers (A2:N52) from the 2027
 * spreadsheet in parallel → `{ offers, bands }`. Throws a generic Error on any
 * failure (config/token/fetch/parse/missing header) — the routes turn that
 * into a 502 without leaking. No fallback to old data: an unreadable sheet
 * fails loudly rather than quote stale prices or offers.
 */
export async function fetchSheetData(env, now = new Date()) {
  if (!env.DATA_SHEET_ID || !env.PRICES_TAB || !env.OFFERS_TAB) {
    throw new Error('sheet-config-missing');
  }
  const token = await getAccessToken(env);
  const [bandRows, offerRows] = await Promise.all([
    readRange(token, env.DATA_SHEET_ID, `${quoteTab(env.PRICES_TAB)}!B3:D52`),
    readRange(token, env.DATA_SHEET_ID, `${quoteTab(env.OFFERS_TAB)}!A2:N52`),
  ]);
  const bands = parseRateBands(bandRows);
  return { offers: parseWebsiteOffers(offerRows, bands, todayInSofia(now)), bands };
}

// Module-scoped 60s cache of the parsed offers + rate bands, shared by the
// /offers and /price routes so repeated /price calls (one per date toggle)
// mostly hit cache instead of round-tripping to Google Sheets. Mirrors the
// token-cache pattern in sheets.js. New Worker isolates start cold; that's fine.
const OFFERS_CACHE_TTL_MS = 60 * 1000;
let cachedData = null;      // { offers, bands }
let cachedExpiry = 0;

async function getCachedData(env) {
  const now = Date.now();
  if (cachedData !== null && now < cachedExpiry) {
    return cachedData;
  }
  const data = await fetchSheetData(env);
  // Don't cache a result with ZERO rate bands. The seasonal rate table is a
  // permanent fixture (it always has rows), so an empty `bands` here is never
  // the real state — it's a transient bad read (a structurally-valid read
  // whose rate range came back empty). Caching it would serve empty bands for
  // the full TTL, and every no-offer /price in that window would fail to price
  // (→ 502) — the intermittent blank-price bug. Returning WITHOUT caching lets
  // the very next request re-read and self-heal. Offers CAN legitimately be
  // empty (all promotions expired), so only `bands` gates caching.
  //
  // Side effect: while bands are empty, /offers (which reads .offers AND
  // .bands via getCachedSheetData → getCachedData) also won't cache, so it
  // re-reads Sheets per request during that window. Benign: empty bands are
  // transient (short window), and even a sustained outage just degrades
  // /offers to the pre-cache "read every request" behavior — it never breaks
  // /offers.
  if (Array.isArray(data.bands) && data.bands.length > 0) {
    cachedData = data;
    cachedExpiry = now + OFFERS_CACHE_TTL_MS;
  }
  return data;
}

/**
 * Return BOTH parsed offers and rate bands from the single 60s cache entry in
 * ONE call. This is the accessor both /offers and /price use: reading offers
 * and bands through two separate getCachedData calls would trigger a redundant
 * second Sheets read within the same request on any not-cached state (cold
 * cache, or the empty-bands case that deliberately isn't cached). This reads
 * once. Throws on a read failure (route → 502).
 */
export async function getCachedSheetData(env) {
  const { offers, bands } = await getCachedData(env);
  return { offers, bands };
}

// For tests only — wipe the cache so a fresh isolate is simulated.
export function _resetOffersCacheForTests() {
  cachedData = null;
  cachedExpiry = 0;
}
