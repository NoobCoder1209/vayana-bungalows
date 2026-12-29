import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { serialToISO, parseRateBands, minBandRate, fetchSheetData, _resetOffersCacheForTests } from '../src/offers.js';
import { jsonCacheableResponse, corsHeaders } from '../src/lib/response.js';
import worker from '../src/index.js';
import { _resetForTests } from '../src/sheets.js';

const req = (origin = 'http://localhost:5173') =>
  new Request('https://w.example/offers', { headers: origin ? { origin } : {} });
const env = { ALLOWED_ORIGINS: 'http://localhost:5173' };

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

// --- parseRateBands: seasonal rate table (Prices & Targets B3:D52) ----------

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

// --- GET /offers (route) ------------------------------------------------------
// Offer dates are in 2099 so the Worker's last-show-day check never expires them.

const FAKE_SA = JSON.stringify({
  client_email: 'x@y.iam.gserviceaccount.com',
  private_key: generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const offersEnv = {
  ALLOWED_ORIGINS: 'http://localhost:5173',
  GSHEETS_SA_JSON: FAKE_SA,
  DATA_SHEET_ID: 'DATA',
  PRICES_TAB: 'Prices & Targets',
  OFFERS_TAB: 'Website offers',
};
const getReq = (path = '/offers') =>
  new Request(`https://w.example${path}`, { method: 'GET', headers: { origin: 'http://localhost:5173' } });

const ser = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
const PRICES = [[ser(2027, 4, 1), ser(2027, 4, 30), 75], [ser(2027, 5, 1), ser(2027, 5, 31), 75]];
const HEADER = ['On site', 'Title (BG)', 'Title (EN)', 'Bungalow', 'Stay from', 'Stay to', 'Show until',
  'Deal', 'Amount', 'Fixed dates', 'Min nights', 'Note', 'Kind', 'Status'];
const OFFER = [true, 'Май −20%', 'May 20% off', 'B3', ser(2099, 5, 1), ser(2099, 6, 1), '',
  '% off', 20, false, 4, 'ТАЙНА БЕЛЕЖКА', 'Any dates, 4+ nights', 'On site'];

function withSheets({ offers = [HEADER, OFFER], prices = PRICES } = {}, run) {
  const real = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('sheets.googleapis.com')) {
      urls.push(u);
      const answer = decodeURIComponent(u).includes("'Website offers'") ? offers : prices;
      if (typeof answer === 'number') return new Response('nope', { status: answer });
      if (answer === 'MALFORMED') return new Response('{}', { status: 200 });
      return new Response(JSON.stringify(answer === undefined ? { range: 'r' } : { range: 'r', values: answer }), { status: 200 });
    }
    return new Response('unexpected', { status: 418 });
  };
  return Promise.resolve()
    .then(() => run(urls))
    .finally(() => { globalThis.fetch = real; _resetForTests(); _resetOffersCacheForTests(); });
}

test('GET /offers returns the public offers, fromPrice, and a 60s cache header', async () => {
  await withSheets({}, async () => {
    const res = await worker.fetch(getReq(), offersEnv, {});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
    const body = await res.json();
    assert.deepEqual(body, {
      ok: true,
      fromPrice: 75,
      offers: [{
        titleBg: 'Май −20%', titleEn: 'May 20% off', bungalow: 'B3', startDate: '2099-05-01', endDate: '2099-06-01',
        fixedDates: false, minNights: 4, nights: 4, deal: '% off', amount: 20, fromDate: '2099-05-01', listPrice: 300, offerPrice: 240, saving: 60,
      }],
    });
  });
});

test('GET /offers never sends Note, Kind or Status', async () => {
  await withSheets({}, async () => {
    const text = await (await worker.fetch(getReq(), offersEnv, {})).text();
    for (const s of ['ТАЙНА', 'Any dates, 4+', 'On site']) assert.ok(!text.includes(s), s);
  });
});

test('GET /offers: no showable rows → [] (fromPrice still sent)', async () => {
  await withSheets({ offers: [HEADER] }, async () => {
    const body = await (await worker.fetch(getReq(), offersEnv, {})).json();
    assert.deepEqual(body, { ok: true, offers: [], fromPrice: 75 });
  });
});

test('GET /offers: an empty rate table → fromPrice null', async () => {
  await withSheets({ offers: [HEADER], prices: [] }, async () => {
    assert.equal((await (await worker.fetch(getReq(), offersEnv, {})).json()).fromPrice, null);
  });
});

test('GET /offers → 502 offers-unavailable on a failed read or a missing header', async () => {
  for (const script of [{ offers: 500 }, { prices: 403 }, { offers: 'MALFORMED' }, { offers: [['On site']] }]) {
    await withSheets(script, async () => {
      const res = await worker.fetch(getReq(), offersEnv, {});
      assert.equal(res.status, 502, JSON.stringify(script));
      assert.equal((await res.json()).error, 'offers-unavailable');
    });
  }
});

test('fetchSheetData: missing config throws before any read; the tab names are quoted safely', async () => {
  await withSheets({}, async (urls) => {
    await assert.rejects(fetchSheetData({ ...offersEnv, OFFERS_TAB: '' }), /sheet-config-missing/);
    assert.equal(urls.length, 0);
    // The mock only recognises 'Website offers', so this read fails — we only
    // check the URL that was requested.
    await fetchSheetData({ ...offersEnv, OFFERS_TAB: "Owner's offers" }).catch(() => {});
    assert.ok(urls.some((u) => new URL(u).pathname.endsWith("/values/'Owner''s%20offers'!A2%3AN52")), urls.join(' '));
  });
});

test('method gates: POST /offers 405, GET /submit 405, unknown path 404', async () => {
  const post = new Request('https://w.example/offers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await worker.fetch(post, offersEnv, {})).status, 405);
  assert.equal((await worker.fetch(getReq('/submit'), offersEnv, {})).status, 405);
  assert.equal((await worker.fetch(getReq('/nope'), offersEnv, {})).status, 404);
});
