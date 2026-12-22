// POST /price — route-level tests against mocked Google Sheets reads.
// Prices & Targets (B3:D52) and Website offers (A2:N52) both come from the
// 2027 spreadsheet (DATA_SHEET_ID). Offer dates are in 2099 so the Worker's
// "last show day" check never expires them as real time passes; seasonal bands
// match by month/day, so the 2027 table prices 2099 nights the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import worker from '../src/index.js';
import { _resetForTests } from '../src/sheets.js';
import { _resetOffersCacheForTests } from '../src/offers.js';

const FAKE_SA = JSON.stringify({
  client_email: 'x@y.iam.gserviceaccount.com',
  private_key: generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const env = {
  ALLOWED_ORIGINS: 'http://localhost:5173',
  GSHEETS_SA_JSON: FAKE_SA,
  DATA_SHEET_ID: 'DATA',
  PRICES_TAB: 'Prices & Targets',
  OFFERS_TAB: 'Website offers',
};

const serial = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
const s99 = (m, d) => serial(2099, m, d);

// Prices & Targets rows [Start, End (incl.), €/night] — the owner's 2027 table.
const BAND_ROWS = [
  [serial(2027, 4, 1), serial(2027, 4, 30), 75],
  [serial(2027, 5, 1), serial(2027, 5, 31), 75],
  [serial(2027, 6, 1), serial(2027, 6, 18), 90],
  [serial(2027, 6, 19), serial(2027, 6, 30), 120],
  [serial(2027, 7, 1), serial(2027, 7, 2), 120],
  [serial(2027, 7, 3), serial(2027, 7, 31), 145],
  [serial(2027, 8, 1), serial(2027, 8, 20), 145],
  [serial(2027, 8, 21), serial(2027, 8, 31), 120],
  [serial(2027, 9, 1), serial(2027, 9, 6), 110],
  [serial(2027, 9, 7), serial(2027, 9, 30), 80],
];

const HEADER = ['On site', 'Title (BG)', 'Title (EN)', 'Bungalow', 'Stay from', 'Stay to', 'Show until',
  'Deal', 'Amount', 'Fixed dates', 'Min nights', 'Note', 'Kind', 'Status'];
const offerRow = (over = {}) => {
  const r = {
    'On site': true, 'Title (BG)': 'Май 5+2', 'Title (EN)': 'May 5+2', Bungalow: 'Any',
    'Stay from': s99(5, 1), 'Stay to': s99(6, 1), 'Show until': '', Deal: 'Free nights', Amount: 2,
    'Fixed dates': false, 'Min nights': 7, Note: 'internal', Kind: '', Status: 'On site', ...over,
  };
  return HEADER.map((h) => r[h]);
};
const MAY_5_2 = offerRow();
const JUL_FIXED_B2 = offerRow({
  'Title (BG)': 'Юли −30%', 'Title (EN)': 'July 30% off', Bungalow: 'B2', 'Stay from': s99(7, 1),
  'Stay to': s99(7, 6), Deal: '% off', Amount: 30, 'Fixed dates': true, 'Min nights': '',
});

function priceReq(bodyObj) {
  return new Request('https://w.example/price', {
    method: 'POST',
    headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
    body: JSON.stringify(bodyObj),
  });
}

// Scripted Google APIs. `script` gives each range's answer: an array of rows →
// `{ range, values }`; undefined → `{ range }` (empty range); 'MALFORMED' → `{}`;
// a number → that HTTP status. Script values may be functions (re-evaluated per
// call) so a test can change answers mid-way. Records every Sheets URL.
function withSheets(script, run) {
  const real = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('sheets.googleapis.com')) {
      urls.push(u);
      const key = decodeURIComponent(u).includes("'Website offers'") ? 'offers' : 'prices';
      let answer = script[key];
      if (typeof answer === 'function') answer = answer();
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
const sheets = (offers = [MAY_5_2], prices = BAND_ROWS) => ({ offers: [HEADER, ...offers], prices });
const post = async (body, e = env) => {
  const res = await worker.fetch(priceReq(body), e, {});
  return { status: res.status, body: await res.json() };
};

test('reads both ranges from the 2027 sheet, raw-encoded, UNFORMATTED', async () => {
  await withSheets(sheets(), async (urls) => {
    await post({ checkin: '2099-05-03', checkout: '2099-05-10', bungalow: '1' });
    const paths = urls.map((u) => new URL(u).pathname);
    assert.ok(paths.some((p) => p.endsWith("/spreadsheets/DATA/values/'Prices%20%26%20Targets'!B3%3AD52")), paths.join(' '));
    assert.ok(paths.some((p) => p.endsWith("/spreadsheets/DATA/values/'Website%20offers'!A2%3AN52")), paths.join(' '));
    for (const u of urls) assert.match(u, /valueRenderOption=UNFORMATTED_VALUE/);
  });
});

test('an applying offer: total, applied, and which offer (both titles)', async () => {
  await withSheets(sheets(), async () => {
    const r = await post({ checkin: '2099-05-03', checkout: '2099-05-10', bungalow: '2' });
    assert.deepEqual(r.body, { ok: true, total: 375, applied: true, offer: { titleBg: 'Май 5+2', titleEn: 'May 5+2' } });
  });
});

test('no offer applies → regular price, offer null', async () => {
  await withSheets(sheets(), async () => {
    const r = await post({ checkin: '2099-07-01', checkout: '2099-07-03', bungalow: '1' });
    assert.deepEqual(r.body, { ok: true, total: 240, applied: false, offer: null });
  });
});

test('bungalow offer: B2 gets it ("2" or "B2"), B1 and no bungalow do not; cents are kept', async () => {
  await withSheets(sheets([JUL_FIXED_B2]), async () => {
    const stay = { checkin: '2099-07-01', checkout: '2099-07-06' };
    assert.equal((await post({ ...stay, bungalow: '2' })).body.total, 472.5);
    assert.equal((await post({ ...stay, bungalow: 'B2' })).body.total, 472.5);
    assert.deepEqual((await post({ ...stay, bungalow: '1' })).body, { ok: true, total: 675, applied: false, offer: null });
    assert.equal((await post(stay)).body.applied, false);
    assert.equal((await post({ ...stay, bungalow: 'Lemon' })).body.applied, false);
  });
});

test('fixed dates: only the exact stay gets the price', async () => {
  await withSheets(sheets([JUL_FIXED_B2]), async () => {
    assert.equal((await post({ checkin: '2099-06-30', checkout: '2099-07-06', bungalow: '2' })).body.applied, false);
  });
});

test('the higher row wins', async () => {
  const pct = offerRow({ 'Title (EN)': '25% off', 'Title (BG)': '−25%', Deal: '% off', Amount: 25, 'Min nights': 4 });
  await withSheets(sheets([MAY_5_2, pct]), async () => {
    assert.equal((await post({ checkin: '2099-05-03', checkout: '2099-05-10' })).body.offer.titleEn, 'May 5+2');
  });
  await withSheets(sheets([pct, MAY_5_2]), async () => {
    assert.equal((await post({ checkin: '2099-05-03', checkout: '2099-05-10' })).body.offer.titleEn, '25% off');
  });
});

test('an offer not "On site" never prices', async () => {
  await withSheets(sheets([offerRow({ Status: 'Draft' })]), async () => {
    assert.equal((await post({ checkin: '2099-05-03', checkout: '2099-05-10' })).body.total, 525);
  });
});

test('a night outside Prices & Targets → 400 bad-dates (never guessed)', async () => {
  await withSheets(sheets(), async () => {
    const r = await post({ checkin: '2099-10-01', checkout: '2099-10-03' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad-dates');
  });
});

test('400 on bad/missing dates', async () => {
  await withSheets(sheets(), async () => {
    for (const b of [
      { checkin: 'x', checkout: '2099-07-10' },
      { checkin: '2099-07-10', checkout: '2099-07-01' },
      { checkin: '2099-07-05', checkout: '2099-07-05' },
      { checkin: '2099-02-30', checkout: '2099-03-05' },
      { checkin: '2099-07-01' },
      {},
    ]) {
      assert.equal((await post(b)).status, 400, JSON.stringify(b));
    }
  });
});

test('415 on non-JSON, 405 on GET', async () => {
  const r415 = await worker.fetch(new Request('https://w.example/price', {
    method: 'POST', headers: { origin: 'http://localhost:5173', 'content-type': 'text/plain' }, body: 'x',
  }), env, {});
  assert.equal(r415.status, 415);
  const r405 = await worker.fetch(new Request('https://w.example/price', { method: 'GET' }), env, {});
  assert.equal(r405.status, 405);
});

test('502 price-unavailable when either range fails, is malformed, or a header is missing', async () => {
  const cases = {
    'prices 403': { ...sheets(), prices: 403 },
    'offers 500': { ...sheets(), offers: 500 },
    'prices malformed': { ...sheets(), prices: 'MALFORMED' },
    'offers malformed': { ...sheets(), offers: 'MALFORMED' },
    'offers header renamed': { ...sheets(), offers: [HEADER.map((h) => (h === 'Deal' ? 'Offer' : h)), MAY_5_2] },
  };
  for (const [label, script] of Object.entries(cases)) {
    await withSheets(script, async () => {
      const r = await post({ checkin: '2099-07-01', checkout: '2099-07-03' });
      assert.equal(r.status, 502, label);
      assert.equal(r.body.error, 'price-unavailable', label);
    });
  }
});

test('missing DATA_SHEET_ID / PRICES_TAB / OFFERS_TAB → 502 with no read', async () => {
  for (const drop of ['DATA_SHEET_ID', 'PRICES_TAB', 'OFFERS_TAB']) {
    const e = { ...env };
    delete e[drop];
    await withSheets(sheets(), async (urls) => {
      assert.equal((await post({ checkin: '2099-07-01', checkout: '2099-07-03' }, e)).status, 502, drop);
      assert.equal(urls.length, 0, drop);
    });
  }
});

test('an empty rate table → 502 and is NOT cached (self-heals on the next call)', async () => {
  let bands = [];
  await withSheets({ offers: [HEADER], prices: () => bands }, async () => {
    assert.equal((await post({ checkin: '2099-07-01', checkout: '2099-07-03' })).status, 502);
    bands = BAND_ROWS;
    assert.equal((await post({ checkin: '2099-07-01', checkout: '2099-07-03' })).body.total, 240);
  });
});

test('cache: a second call within 60s reads nothing; a warm cache survives a later sheet error', async () => {
  let prices = BAND_ROWS;
  await withSheets({ offers: [HEADER, MAY_5_2], prices: () => prices }, async (urls) => {
    await post({ checkin: '2099-07-01', checkout: '2099-07-03' });
    assert.equal(urls.length, 2, 'one read of each range');
    prices = 500;
    const r = await post({ checkin: '2099-07-01', checkout: '2099-07-03' });
    assert.equal(r.body.total, 240);
    assert.equal(urls.length, 2, 'served from cache');
  });
});
