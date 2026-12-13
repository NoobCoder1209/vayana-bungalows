import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOffers, serialToISO, toPublicOffer, parseRateBands, minBandRate } from '../src/offers.js';
import { jsonCacheableResponse, corsHeaders } from '../src/lib/response.js';

const req = (origin = 'http://localhost:5173') =>
  new Request('https://w.example/offers', { headers: origin ? { origin } : {} });
const env = { ALLOWED_ORIGINS: 'http://localhost:5173,https://noobcoder1209.github.io' };

// New 14-column Offers schema, range A3:N8 → row-array indices (A=0):
//   [0]=A label, [1]=B Start Date (serial|text|blank), [2]=C End Date (serial|blank),
//   [3]=D High Price, [4]=E Mid Price, [5]=F Low Price, [6]=G Price Tier,
//   [7]=H Discount %, [8]=I Discount per Day, [9]=J Discount Total,
//   [10]=K Minimum To Book, [11]=L Paid Nights, [12]=M Free Nights,
//   [13]=N Type 1/2 ("Type 1" | "Type 2" | empty)
//
// Under valueRenderOption=UNFORMATTED_VALUE real dates come back as numeric
// serials and prices/nights as numbers. Known serials (Sheets epoch 1899-12-30):
//   46204 = 2026-07-01, 46210 = 2026-07-07
const START_SERIAL = 46204; // 2026-07-01
const END_SERIAL = 46210;   // 2026-07-07

// Build a VALID Type-2 (pay-X-get-Y-free) row (all gates pass) with per-index
// overrides. minToBook 4 = paid 3 + free 1.
const type2 = (over = {}) => {
  const base = [
    'Offer 1',      // 0  A label
    START_SERIAL,   // 1  B Start Date (serial)
    END_SERIAL,     // 2  C End Date (serial)
    100,            // 3  D High Price
    80,             // 4  E Mid Price
    60,             // 5  F Low Price
    'High',         // 6  G Price Tier
    '',             // 7  H Discount % (unused for Type 2)
    '',             // 8  I Discount per Day
    '',             // 9  J Discount Total
    4,              // 10 K Minimum To Book
    3,              // 11 L Paid Nights
    1,              // 12 M Free Nights
    'Type 2',       // 13 N Type 1/2
  ];
  const r = [...base];
  for (const [i, v] of Object.entries(over)) r[i] = v;
  return r;
};

// Build a VALID Type-1 row with a single discount mechanism (default: 20% off).
const type1 = (over = {}) => {
  const base = [
    'Offer T1', START_SERIAL, END_SERIAL, 100, 80, 60, 'High',
    20,   // 7  H Discount % (the one mechanism)
    '',   // 8  I Discount per Day
    '',   // 9  J Discount Total
    4,    // 10 K Minimum To Book
    '',   // 11 L Paid Nights (unused for Type 1)
    '',   // 12 M Free Nights
    'Type 1', // 13 N
  ];
  const r = [...base];
  for (const [i, v] of Object.entries(over)) r[i] = v;
  return r;
};

test('serialToISO converts a known serial to ISO (46204 → 2026-07-01)', () => {
  assert.equal(serialToISO(46204), '2026-07-01');
  assert.equal(serialToISO(46210), '2026-07-07');
});

test('serialToISO returns null for non-finite / non-number / bad values', () => {
  assert.equal(serialToISO('The whole July'), null);
  assert.equal(serialToISO(''), null);
  assert.equal(serialToISO(null), null);
  assert.equal(serialToISO(undefined), null);
  assert.equal(serialToISO(NaN), null);
  assert.equal(serialToISO(Infinity), null);
});

// --- Type 2 mapping ------------------------------------------------------

test('keeps a valid Type-2 offer, mapping to the internal shape', () => {
  const out = parseOffers([type2()]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], {
    label: 'Offer 1',
    startDate: '2026-07-01',
    endDate: '2026-07-07',
    startRaw: '2026-07-01',
    endRaw: '2026-07-07',
    rate: 100,
    tier: 'High',
    minimumToBook: 4,
    type: 'Type 2',
    paidNights: 3,
    freeNights: 1,
  });
});

// --- Type 1 mapping ------------------------------------------------------

test('keeps a valid Type-1 % offer with the discount param', () => {
  const out = parseOffers([type1()]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], {
    label: 'Offer T1',
    startDate: '2026-07-01',
    endDate: '2026-07-07',
    startRaw: '2026-07-01',
    endRaw: '2026-07-07',
    rate: 100,
    tier: 'High',
    minimumToBook: 4,
    type: 'Type 1',
    discountPct: 20,
  });
});

test('Type 1 per-day and total variants carry the right single param', () => {
  const perDay = parseOffers([type1({ 7: '', 8: 15 })]);
  assert.equal(perDay.length, 1);
  assert.equal(perDay[0].discountPerDay, 15);
  assert.equal(perDay[0].discountPct, undefined);
  assert.equal(perDay[0].discountTotal, undefined);

  const total = parseOffers([type1({ 7: '', 9: 50 })]);
  assert.equal(total.length, 1);
  assert.equal(total[0].discountTotal, 50);
  assert.equal(total[0].discountPct, undefined);
  assert.equal(total[0].discountPerDay, undefined);
});

test('Type 2 ignores any populated discount columns (uses paid/free only)', () => {
  // A Type-2 row that also has discount cells filled must still map as Type 2
  // with paid/free and NO discount params leaking onto the object.
  const out = parseOffers([type2({ 7: 20, 8: 10, 9: 50 })]);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'Type 2');
  assert.equal(out[0].paidNights, 3);
  assert.equal(out[0].freeNights, 1);
  assert.equal(out[0].discountPct, undefined);
  assert.equal(out[0].discountPerDay, undefined);
  assert.equal(out[0].discountTotal, undefined);
});

test('tier selects the matching price cell (Mid → E, Low → F), case-insensitive', () => {
  const mid = parseOffers([type2({ 6: 'Mid' })]);
  assert.equal(mid[0].tier, 'Mid');
  assert.equal(mid[0].rate, 80);
  const low = parseOffers([type2({ 6: 'low' })]);
  assert.equal(low[0].tier, 'Low');
  assert.equal(low[0].rate, 60);
});

// --- Eligibility DROP rules ---------------------------------------------

test('DROP: Type (N) blank or unknown', () => {
  assert.equal(parseOffers([type2({ 13: '' })]).length, 0);
  assert.equal(parseOffers([type2({ 13: 'Type 3' })]).length, 0);
  assert.equal(parseOffers([type2({ 13: 'yes' })]).length, 0);
});

test('KEEP: Type accepts case/space-insensitive "type 2" / "TYPE 1"', () => {
  assert.equal(parseOffers([type2({ 13: '  type 2 ' })]).length, 1);
  assert.equal(parseOffers([type1({ 13: 'TYPE 1' })]).length, 1);
});

test('DROP: Start (B) free text or blank', () => {
  assert.equal(parseOffers([type2({ 1: 'The whole July' })]).length, 0);
  assert.equal(parseOffers([type2({ 1: '' })]).length, 0);
});

test('DROP: End (C) free text or blank', () => {
  assert.equal(parseOffers([type2({ 2: 'sometime' })]).length, 0);
  assert.equal(parseOffers([type2({ 2: '' })]).length, 0);
});

test('DROP: Price Tier (G) blank or unknown', () => {
  assert.equal(parseOffers([type2({ 6: '' })]).length, 0);
  assert.equal(parseOffers([type2({ 6: 'Premium' })]).length, 0);
});

test('DROP: matching tier price blank or ≤ 0', () => {
  assert.equal(parseOffers([type2({ 6: 'High', 3: '' })]).length, 0);
  assert.equal(parseOffers([type2({ 6: 'High', 3: 0 })]).length, 0);
  assert.equal(parseOffers([type2({ 6: 'Mid', 4: -5 })]).length, 0);
});

test('DROP: minimumToBook (K) < 1 or blank', () => {
  assert.equal(parseOffers([type2({ 10: 0 })]).length, 0);
  assert.equal(parseOffers([type2({ 10: '' })]).length, 0);
});

// --- Type 2 config validity ---------------------------------------------

test('DROP: Type 2 with paid + free !== minimumToBook', () => {
  // minToBook 4 but paid 3 + free 2 = 5.
  assert.equal(parseOffers([type2({ 11: 3, 12: 2 })]).length, 0);
});

test('DROP: Type 2 with paidNights < 1', () => {
  assert.equal(parseOffers([type2({ 11: 0, 12: 4 })]).length, 0);
  assert.equal(parseOffers([type2({ 11: '', 12: 4 })]).length, 0);
});

// --- Type 1 config validity ---------------------------------------------

test('DROP: Type 1 with zero discount mechanisms', () => {
  assert.equal(parseOffers([type1({ 7: '', 8: '', 9: '' })]).length, 0);
});

test('DROP: Type 1 with two discount mechanisms', () => {
  assert.equal(parseOffers([type1({ 7: 20, 8: 10 })]).length, 0); // pct + perDay
  assert.equal(parseOffers([type1({ 7: 20, 9: 50 })]).length, 0); // pct + total
  assert.equal(parseOffers([type1({ 7: '', 8: 10, 9: 50 })]).length, 0); // perDay + total
  assert.equal(parseOffers([type1({ 7: 20, 8: 10, 9: 50 })]).length, 0); // all three
});

test('DROP: Type 1 % not a whole number 1..99', () => {
  assert.equal(parseOffers([type1({ 7: 20.5 })]).length, 0);
  assert.equal(parseOffers([type1({ 7: 0 })]).length, 0);
  assert.equal(parseOffers([type1({ 7: 100 })]).length, 0);
  assert.equal(parseOffers([type1({ 7: 0.2 })]).length, 0);
});

test('DROP: Type 1 per-day / total ≤ 0', () => {
  assert.equal(parseOffers([type1({ 7: '', 8: 0 })]).length, 0);
  assert.equal(parseOffers([type1({ 7: '', 9: -10 })]).length, 0);
});

test('parseOffers returns [] for non-array / empty input', () => {
  assert.deepEqual(parseOffers(null), []);
  assert.deepEqual(parseOffers([]), []);
  assert.deepEqual(parseOffers(['not-a-row']), []);
});

test('preserves sheet order, dropping ineligible rows in place', () => {
  const out = parseOffers([
    type2({ 0: 'first' }),
    type2({ 13: '', 0: 'disabled' }), // dropped (no type)
    type1({ 0: 'third' }),
  ]);
  assert.deepEqual(out.map(o => o.label), ['first', 'third']);
});

test('defensive: price as formatted string "100.00€" still parses positive', () => {
  const out = parseOffers([type2({ 3: '100.00€' })]);
  assert.equal(out.length, 1);
  assert.equal(out[0].rate, 100);
});

// --- toPublicOffer: hides tier structure, exposes generic price ---------

test('toPublicOffer (Type 2): generic price, NO rate/tier, keeps night counts', () => {
  const internal = parseOffers([type2()])[0];
  const pub = toPublicOffer(internal);
  assert.equal(pub.price, 100);       // resolved tier value as generic `price`
  assert.equal(pub.type, 'Type 2');
  assert.equal(pub.minimumToBook, 4);
  assert.equal(pub.paidNights, 3);
  assert.equal(pub.freeNights, 1);
  assert.equal(pub.startDate, '2026-07-01');
  assert.equal('rate' in pub, false);
  assert.equal('tier' in pub, false);
});

test('toPublicOffer (Type 1): carries the discount framing param, no rate/tier', () => {
  const pub = toPublicOffer(parseOffers([type1()])[0]); // 20% off
  assert.equal(pub.price, 100);
  assert.equal(pub.type, 'Type 1');
  assert.equal(pub.discountPct, 20);
  assert.equal(pub.discountPerDay, undefined);
  assert.equal(pub.discountTotal, undefined);
  assert.equal('rate' in pub, false);
  assert.equal('tier' in pub, false);
  assert.equal('paidNights' in pub, false);
  assert.equal('freeNights' in pub, false);
});

test('toPublicOffer never exposes High/Mid/Low or the tier name', () => {
  const pub = toPublicOffer(parseOffers([type2({ 6: 'Low' })])[0]);
  const keys = Object.keys(pub);
  for (const forbidden of ['rate', 'tier', 'highPrice', 'midPrice', 'lowPrice', 'high', 'mid', 'low']) {
    assert.equal(keys.includes(forbidden), false, `must not expose ${forbidden}`);
  }
  assert.equal(pub.price, 60); // Low tier value, but that it's "Low" is hidden
});

test('toPublicOffer carries the per-day and total Type-1 framing params', () => {
  const perDay = toPublicOffer(parseOffers([type1({ 7: '', 8: 15 })])[0]);
  assert.equal(perDay.discountPerDay, 15);
  assert.equal(perDay.discountPct, undefined);
  assert.equal(perDay.discountTotal, undefined);
  assert.equal('rate' in perDay, false);

  const total = toPublicOffer(parseOffers([type1({ 7: '', 9: 50 })])[0]);
  assert.equal(total.discountTotal, 50);
  assert.equal(total.discountPct, undefined);
  assert.equal(total.discountPerDay, undefined);
  assert.equal('rate' in total, false);
});

// --- parseRateBands: seasonal rate table (prices sheet B3:D40) --------------

// Build a Sheets serial from a calendar date so the mapping is self-checking.
const isoToSerial = (y, m, d) =>
  Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);

test('parseRateBands: maps valid rows to {startISO,endISO,rate}', () => {
  const rows = [
    [isoToSerial(2026, 4, 1), isoToSerial(2026, 4, 30), 75],
    [isoToSerial(2026, 6, 15), isoToSerial(2026, 6, 30), 110],
    [isoToSerial(2026, 7, 4), isoToSerial(2026, 7, 31), '130.00€'], // formatted price string still parses
  ];
  const bands = parseRateBands(rows);
  assert.equal(bands.length, 3);
  assert.deepEqual(bands[0], { startISO: '2026-04-01', endISO: '2026-04-30', rate: 75 });
  assert.equal(bands[1].startISO, '2026-06-15');
  assert.equal(bands[1].rate, 110);
  assert.equal(bands[2].rate, 130);
});

test('parseRateBands: drops rows with a bad/blank date or non-positive price', () => {
  assert.equal(parseRateBands([['', isoToSerial(2026, 4, 30), 75]]).length, 0);
  assert.equal(parseRateBands([[isoToSerial(2026, 4, 1), 'soon', 75]]).length, 0);
  assert.equal(parseRateBands([[isoToSerial(2026, 4, 1), isoToSerial(2026, 4, 30), 0]]).length, 0);
  assert.equal(parseRateBands([[isoToSerial(2026, 4, 1), isoToSerial(2026, 4, 30), -5]]).length, 0);
  assert.equal(parseRateBands([[isoToSerial(2026, 4, 1), isoToSerial(2026, 4, 30), '']]).length, 0);
});

test('parseRateBands: preserves order and is fail-safe on junk input', () => {
  const rows = [
    [isoToSerial(2026, 4, 1), isoToSerial(2026, 4, 30), 75],
    'not-a-row',
    [isoToSerial(2026, 9, 7), isoToSerial(2026, 9, 30), 80],
  ];
  assert.deepEqual(parseRateBands(rows).map((b) => b.rate), [75, 80]);
  assert.deepEqual(parseRateBands(null), []);
  assert.deepEqual(parseRateBands([]), []);
});

test('corsHeaders advertises GET alongside POST and OPTIONS', () => {
  const h = corsHeaders(req(), env);
  assert.match(h['access-control-allow-methods'], /GET/);
  assert.match(h['access-control-allow-methods'], /POST/);
});

test('jsonCacheableResponse sets public max-age and echoes allowed origin', async () => {
  const res = jsonCacheableResponse({ ok: true, offers: [] }, 200, req(), env, 60);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await res.json(), { ok: true, offers: [] });
});

import { generateKeyPairSync } from 'node:crypto';
import worker from '../src/index.js';
import { _resetForTests } from '../src/sheets.js';
import { _resetOffersCacheForTests, fetchSheetData } from '../src/offers.js';

// Minimal env for the /offers path. GSHEETS_SA_JSON carries a throwaway RSA key
// generated fresh per test run (must be a real PKCS8 key — getAccessToken()
// imports it via jose.importPKCS8 before the mocked OAuth fetch).
const FAKE_SA_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' });
const FAKE_SA = JSON.stringify({
  client_email: 'x@y.iam.gserviceaccount.com',
  private_key: FAKE_SA_KEY,
});
const offersEnv = {
  ALLOWED_ORIGINS: 'http://localhost:5173',
  GSHEETS_SHEET_ID: 'SHEET',
  GSHEETS_OFFERS_TAB: 'Offers',
  GSHEETS_SA_JSON: FAKE_SA,
  PRICES_SHEET_ID: 'PRICES',
  PRICES_TAB: 'Prices & Targets',
};
const getReq = (path = '/offers') =>
  new Request(`https://w.example${path}`, {
    method: 'GET',
    headers: { origin: 'http://localhost:5173' },
  });

// A valid Type-2 new-schema row for the integration mocks (numeric serials).
const validRow = [
  'Offer 1', 46204, 46210, 100, 80, 60, 'High', '', '', '', 4, 3, 1, 'Type 2',
];

// Swap global fetch for a scripted stub over the upstream calls the offers
// path makes: (1) OAuth token exchange, (2) two Sheets values.get reads — the
// offers block from SHEET and the rate table from PRICES. Each sheet's answer
// is scripted separately: an array → `{ range, values }`, undefined →
// `{ range }` (Sheets' shape for an empty range), 'MALFORMED' → `{}` (an
// anomalous 200 with no `range`), a number → that HTTP error status. All Sheets URLs
// are captured so tests can assert sheet IDs, ranges and render option.
let sheetsUrls = [];
function withSheets({ offers = [], prices = [] }, run) {
  const real = globalThis.fetch;
  sheetsUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('sheets.googleapis.com')) {
      sheetsUrls.push(u);
      const answer = u.includes('/spreadsheets/PRICES/') ? prices : offers;
      if (typeof answer === 'number') return new Response('nope', { status: answer });
      if (answer === 'MALFORMED') return new Response('{}', { status: 200 });
      const body = answer === undefined ? { range: 'r' } : { range: 'r', values: answer };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response('unexpected', { status: 418 });
  };
  return Promise.resolve()
    .then(run)
    .finally(() => { globalThis.fetch = real; _resetForTests(); _resetOffersCacheForTests(); });
}
// Older call shape: offer rows (or 'ERR' → both sheets 500), empty rate table.
const withMockedSheets = (valuesOrThrow, run) => withSheets(
  valuesOrThrow === 'ERR' ? { offers: 500, prices: 500 } : { offers: valuesOrThrow, prices: [] },
  run,
);

test('GET /offers returns eligible offers as JSON with cache header', async () => {
  await withMockedSheets(
    [validRow],
    async () => {
      const res = await worker.fetch(getReq(), offersEnv, {});
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.offers.length, 1);
      assert.equal(body.offers[0].type, 'Type 2');
      assert.equal(body.offers[0].startDate, '2026-07-01');
      assert.equal(body.offers[0].endDate, '2026-07-07');
      assert.equal(body.offers[0].minimumToBook, 4);
      // Generic price exposed; tier structure hidden — no rate/tier leak.
      assert.equal(body.offers[0].price, 100);
      assert.equal('rate' in body.offers[0], false);
      assert.equal('tier' in body.offers[0], false);
    },
  );
});

test('sheet reads: offers A3:N8 from GSHEETS_SHEET_ID + rates B3:D40 from PRICES_SHEET_ID, UNFORMATTED_VALUE', async () => {
  await withSheets({ offers: [validRow], prices: [] }, async () => {
    await worker.fetch(getReq(), offersEnv, {});
    assert.equal(sheetsUrls.length, 2, 'exactly two reads');
    const decoded = sheetsUrls.map(decodeURIComponent);
    const offersUrl = decoded.find((u) => u.includes('/spreadsheets/SHEET/values/'));
    const pricesUrl = decoded.find((u) => u.includes('/spreadsheets/PRICES/values/'));
    assert.ok(offersUrl?.includes("'Offers'!A3:N8"), offersUrl);
    assert.ok(pricesUrl?.includes("'Prices & Targets'!B3:D40"), pricesUrl);
    for (const u of decoded) assert.match(u, /valueRenderOption=UNFORMATTED_VALUE/);
    const paths = sheetsUrls.map((u) => new URL(u).pathname);
    assert.ok(paths.some((p) => p.endsWith("/spreadsheets/PRICES/values/'Prices%20%26%20Targets'!B3%3AD40")), paths.join(' '));
    assert.ok(paths.some((p) => p.endsWith("/spreadsheets/SHEET/values/'Offers'!A3%3AN8")), paths.join(' '));
  });
});

test('sheet reads: a tab name with an apostrophe is quoted safely', async () => {
  await withSheets({ offers: [], prices: [] }, async () => {
    await fetchSheetData({ ...offersEnv, PRICES_TAB: "Owner's prices" });
    const pricesUrl = sheetsUrls.map(decodeURIComponent).find((u) => u.includes('/spreadsheets/PRICES/'));
    assert.ok(pricesUrl.includes("'Owner''s prices'!B3:D40"), pricesUrl);
    const raw = sheetsUrls.find((u) => u.includes('/spreadsheets/PRICES/'));
    assert.ok(new URL(raw).pathname.endsWith("/values/'Owner''s%20prices'!B3%3AD40"), raw);
  });
});

test('fetchSheetData: both sheets populated → offers + bands parsed', async () => {
  // Serials 46113=2026-04-01, 46142=2026-04-30. One April band @ €75.
  await withSheets({ offers: [validRow], prices: [[46113, 46142, 75]] }, async () => {
    const { offers, bands } = await fetchSheetData(offersEnv);
    assert.equal(offers.length, 1);
    assert.deepEqual(bands, [{ startISO: '2026-04-01', endISO: '2026-04-30', rate: 75 }]);
  });
});

test('fetchSheetData: a prices response with no `values` is a benign [] (not an error)', async () => {
  // Sheets omits `values` for an empty range. bands:[] is returned; the cache
  // refuses to keep it and /price 502s, so it self-heals (see price.test).
  await withSheets({ offers: [validRow], prices: undefined }, async () => {
    const { offers, bands } = await fetchSheetData(offersEnv);
    assert.equal(offers.length, 1);
    assert.deepEqual(bands, []);
  });
});

test('fetchSheetData: either sheet failing THROWS (no partial result, nothing cached)', async () => {
  await withSheets({ offers: [validRow], prices: 403 }, async () => {
    await assert.rejects(fetchSheetData(offersEnv), /sheet-read-failed:403/);
  });
  await withSheets({ offers: 500, prices: [[46113, 46142, 75]] }, async () => {
    await assert.rejects(fetchSheetData(offersEnv), /sheet-read-failed:500/);
  });
});

test('fetchSheetData: a 200 answer with no `range` (malformed) THROWS on either sheet', async () => {
  await withSheets({ offers: 'MALFORMED', prices: [[46113, 46142, 75]] }, async () => {
    await assert.rejects(fetchSheetData(offersEnv), /sheet-read-incomplete/);
  });
  await withSheets({ offers: [validRow], prices: 'MALFORMED' }, async () => {
    await assert.rejects(fetchSheetData(offersEnv), /sheet-read-incomplete/);
  });
});

test('fetchSheetData: missing prices config THROWS before any read', async () => {
  for (const drop of ['PRICES_SHEET_ID', 'PRICES_TAB']) {
    const e = { ...offersEnv };
    delete e[drop];
    await withSheets({ offers: [validRow], prices: [] }, async () => {
      await assert.rejects(fetchSheetData(e), /sheet-config-missing/);
      assert.equal(sheetsUrls.length, 0, drop);
    });
  }
});

test('GET /offers returns [] when the sheet has no eligible rows', async () => {
  await withMockedSheets(
    [['Offer 1', '', '', '', '', '', '', '', '', '', '', '', '', '']],
    async () => {
      const res = await worker.fetch(getReq(), offersEnv, {});
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).offers, []);
    },
  );
});

test('GET /offers returns 502 when the sheet read fails', async () => {
  await withMockedSheets('ERR', async () => {
    const res = await worker.fetch(getReq(), offersEnv, {});
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'offers-unavailable');
  });
});

test('POST /offers is rejected (405) — offers is GET-only', async () => {
  const res = await worker.fetch(
    new Request('https://w.example/offers', { method: 'POST', headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' }, body: '{}' }),
    offersEnv, {},
  );
  assert.equal(res.status, 405);
});

test('GET /submit is rejected (405) — submit stays POST-only', async () => {
  const res = await worker.fetch(getReq('/submit'), offersEnv, {});
  assert.equal(res.status, 405);
});

test('GET on an unknown path is 404', async () => {
  const res = await worker.fetch(getReq('/nope'), offersEnv, {});
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------------
// minBandRate — the "From €X / night" value for the home room cards.
// ---------------------------------------------------------------------------

test('minBandRate: returns the lowest rate across bands, rounded to a whole euro', () => {
  const bands = [
    { startISO: '2026-04-01', endISO: '2026-05-31', rate: 140 },
    { startISO: '2026-06-01', endISO: '2026-06-30', rate: 100.4 },
    { startISO: '2026-07-01', endISO: '2026-08-31', rate: 210 },
  ];
  assert.equal(minBandRate(bands), 100); // 100.4 → 100
});

test('minBandRate: rounds .5 up', () => {
  assert.equal(minBandRate([{ rate: 99.5 }, { rate: 120 }]), 100);
});

test('minBandRate: null on empty / non-array / no positive rates', () => {
  assert.equal(minBandRate([]), null);
  assert.equal(minBandRate(null), null);
  assert.equal(minBandRate(undefined), null);
  assert.equal(minBandRate([{ rate: 0 }, { rate: -5 }, { rate: NaN }]), null);
});

test('minBandRate: ignores malformed rates but still finds the min of valid ones', () => {
  const bands = [{ rate: NaN }, { rate: 130 }, { rate: 'x' }, { rate: 90 }];
  assert.equal(minBandRate(bands), 90);
});

test('minBandRate: tolerates null/undefined elements without throwing', () => {
  assert.equal(minBandRate([null, { rate: 120 }, undefined, { rate: 95 }]), 95);
  assert.equal(minBandRate([null, undefined]), null);
});

test('/offers response includes fromPrice (null when the band range is empty)', async () => {
  await withMockedSheets(
    [validRow],
    async () => {
      const res = await worker.fetch(getReq(), offersEnv, {});
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.ok('fromPrice' in body, 'response must include fromPrice');
      // withMockedSheets seeds an EMPTY band range → minBandRate → null.
      assert.equal(body.fromPrice, null);
    },
  );
});

test('/offers fromPrice comes from the prices sheet (cheapest seasonal rate)', async () => {
  const prices = [['01.04.2027', '30.04.2027', 75], ['03.07.2027', '31.07.2027', 145]];
  await withSheets({ offers: [validRow], prices }, async () => {
    const body = await (await worker.fetch(getReq(), offersEnv, {})).json();
    assert.equal(body.fromPrice, 75);
  });
});

test('parseRateBands: accepts text dates DD.MM.YYYY and text prices ("75.00 €", "75,00 €")', () => {
  const bands = parseRateBands([
    ['01.04.2027', '30.04.2027', '75.00 €'],
    [' 19.06.2027 ', '30.06.2027', '120,00 €'],
    [isoToSerial(2027, 7, 3), '31.07.2027', 145],
  ]);
  assert.deepEqual(bands, [
    { startISO: '2027-04-01', endISO: '2027-04-30', rate: 75 },
    { startISO: '2027-06-19', endISO: '2027-06-30', rate: 120 },
    { startISO: '2027-07-03', endISO: '2027-07-31', rate: 145 },
  ]);
});

test('parseRateBands: drops impossible or malformed text dates / prices', () => {
  assert.equal(parseRateBands([['31.02.2027', '30.04.2027', 75]]).length, 0); // no 31 Feb
  assert.equal(parseRateBands([['2027-04-01', '30.04.2027', 75]]).length, 0); // not the sheet's format
  assert.equal(parseRateBands([['1.4.27', '30.04.2027', 75]]).length, 0);
  assert.equal(parseRateBands([['Start', 'End', 'Price / night (€)']]).length, 0); // header row
  assert.equal(parseRateBands([['01.04.2027', '30.04.2027', 'tbc']]).length, 0);
});
