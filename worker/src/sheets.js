// Google Sheets append — JWT-bearer service-account flow.
//
// Mints a JWT signed with the service-account's private key (RS256),
// exchanges it at https://oauth2.googleapis.com/token for a short-lived
// access token, then POSTs `values.append` against the spreadsheet.
//
// The access token (15-min lifetime) is cached in module scope per
// Worker isolate, so subsequent requests on the same isolate skip the
// token-mint round-trip. New isolates start with a cold cache; that's
// fine — minting a token is ~150ms.
//
// IMPORTANT: every catch-block here logs ONLY a generic string, never
// `err.message`. The service-account's private key can leak into a
// stack trace or JSON.parse error message; mirroring the pattern in
// scripts/fetch-bookings.mjs (lines 81-88) is deliberate.

import { SignJWT, importPKCS8 } from 'jose';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

let cachedToken = null;
let cachedTokenExpiry = 0;
let cachedPrivateKey = null;
let cachedClientEmail = null;

async function loadServiceAccount(env) {
  // Cache the imported key across calls within the same isolate.
  if (cachedPrivateKey && cachedClientEmail) {
    return { privateKey: cachedPrivateKey, clientEmail: cachedClientEmail };
  }
  let sa;
  try {
    sa = JSON.parse(env.GSHEETS_SA_JSON);
  } catch {
    // Suppress error message — could leak private-key fragments.
    throw new Error('sa-parse-failed');
  }
  if (!sa.private_key || !sa.client_email) {
    throw new Error('sa-shape-invalid');
  }
  let privateKey;
  try {
    privateKey = await importPKCS8(sa.private_key, 'RS256');
  } catch {
    throw new Error('sa-key-import-failed');
  }
  cachedPrivateKey = privateKey;
  cachedClientEmail = sa.client_email;
  return { privateKey, clientEmail: sa.client_email };
}

export async function getAccessToken(env) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedToken && nowSec < cachedTokenExpiry - 30) {
    return cachedToken;
  }

  const { privateKey, clientEmail } = await loadServiceAccount(env);

  let jwt;
  try {
    jwt = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(clientEmail)
      .setSubject(clientEmail)
      .setAudience(TOKEN_URL)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 3600)
      .sign(privateKey);
  } catch {
    throw new Error('jwt-sign-failed');
  }

  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    });
  } catch {
    throw new Error('token-fetch-failed');
  }
  if (!res.ok) {
    throw new Error('token-exchange-failed');
  }

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new Error('token-parse-failed');
  }
  if (!payload.access_token || !payload.expires_in) {
    throw new Error('token-shape-invalid');
  }

  cachedToken = payload.access_token;
  cachedTokenExpiry = nowSec + Number(payload.expires_in);
  return cachedToken;
}

// Google Sheets date serials (days since 1899-12-30), so the tab's date and
// date-time columns format them (dd.mm.yyyy / dd.mm.yyyy hh:mm).
const SERIAL_EPOCH = Date.UTC(1899, 11, 30);
const isoToSerial = (iso) => (Date.parse(`${iso}T00:00:00Z`) - SERIAL_EPOCH) / 86400000;

// The moment `now` as a date-time serial in Bulgarian local time (what the
// owner expects to see in "Received").
export function sofiaDateTimeSerial(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Sofia', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return (local - SERIAL_EPOCH) / 86400000;
}

const quoteTab = (tab) => `'${tab.replace(/'/g, "''")}'`;
const num = (v) => (v === '' || v === undefined || v === null ? '' : Number(v));

/**
 * Write one enquiry to the 2027 spreadsheet's Website enquiries tab
 * (DATA_SHEET_ID · ENQUIRIES_TAB):
 *
 *   A Received (date-time) | B Bungalow (B1|B2|B3|'') | C Name | D Email |
 *   E Phone | F Check-in (date) | G Check-out (date) | H Adults | I Children |
 *   J Infants | K Pets | L Message | M Price (€) | N Consent
 *
 * then S Offer (the applied offer's BG title) | T Offer bungalow (Any|B1|B2|B3
 * — a copy of the offer's Bungalow column), both blank when no offer applied.
 * S:T are ALWAYS written, so a row the owner cleared (instead of deleting) and
 * that the next append reuses can't keep a previous guest's offer.
 *
 * Columns O (Status) and R (Nights) are the owner's ARRAYFORMULAs, and P/Q
 * are typed by the owner: they are NEVER written (writing into O or R would
 * break the formula for the whole column). So the row goes to A:N, and the
 * offer, if any, to S:T of the SAME row in a second call.
 *
 * Values are RAW (never parsed as formulas). insertDataOption=OVERWRITE fills
 * the tab's pre-formatted empty rows instead of inserting unformatted ones.
 * Throws on a failed A:N write (route → 502); a failed S:T write is only
 * logged — the enquiry itself is already saved.
 */
export async function appendEnquiry(env, row) {
  if (!env.DATA_SHEET_ID || !env.ENQUIRIES_TAB) {
    throw new Error('sheets-config-missing');
  }

  const token = await getAccessToken(env);
  const tab = quoteTab(env.ENQUIRIES_TAB);
  const base = `${SHEETS_BASE}/${encodeURIComponent(env.DATA_SHEET_ID)}/values/`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const values = [[
    sofiaDateTimeSerial(row.now),
    row.bungalow,
    row.name,
    row.email,
    row.phone,
    isoToSerial(row.checkin),
    isoToSerial(row.checkout),
    num(row.adults),
    num(row.children),
    num(row.infants),
    num(row.pets),
    row.message,
    typeof row.price === 'number' ? row.price : '',
    row.consent === 'true',
  ]];

  let res;
  try {
    res = await fetch(
      `${base}${encodeURIComponent(`${tab}!A:N`)}:append?valueInputOption=RAW&insertDataOption=OVERWRITE`,
      { method: 'POST', headers, body: JSON.stringify({ values }) },
    );
  } catch {
    throw new Error('sheets-fetch-failed');
  }
  if (!res.ok) {
    // Status only — never the body.
    throw new Error(`sheets-append-failed:${res.status}`);
  }

  // Which row was written, e.g. "'Website enquiries'!A7:N7" → 7.
  let rowNo = null;
  try {
    const payload = await res.json();
    const m = /![A-Z]+(\d+):[A-Z]+\d+$/.exec(payload?.updates?.updatedRange || '');
    rowNo = m ? Number(m[1]) : null;
  } catch { /* fall through */ }
  if (!rowNo) {
    console.error('sheets.offer-row-unknown');
    return;
  }
  try {
    const r2 = await fetch(
      `${base}${encodeURIComponent(`${tab}!S${rowNo}:T${rowNo}`)}?valueInputOption=RAW`,
      { method: 'PUT', headers, body: JSON.stringify({ values: [[row.offerTitle || '', row.offerBungalow || '']] }) },
    );
    if (!r2.ok) console.error(`sheets.offer-write-failed:${r2.status}`);
  } catch {
    console.error('sheets.offer-write-failed');
  }
}

// For tests only — wipes the module-scope cache so a fresh isolate is simulated.
export function _resetForTests() {
  cachedToken = null;
  cachedTokenExpiry = 0;
  cachedPrivateKey = null;
  cachedClientEmail = null;
}
