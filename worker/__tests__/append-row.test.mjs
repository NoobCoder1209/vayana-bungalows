// Worker-side test pinning the ENQUIRY SHEET ROW CONTRACT for the 2027
// spreadsheet's "Website enquiries" tab. Drives a real POST /submit through
// worker.fetch and captures the exact requests sent to the Sheets API:
//   - the A:N append (14 values, RAW, OVERWRITE into the pre-formatted rows);
//   - nothing else: never O (Status formula), P/Q (owner), R (Nights formula)
//     or anything to the right — the header row is protected and the offer
//     shows up only as "Any" in B (any-bungalow offer) and its price in M.
// The price is worked out by the Worker (same engine as /price) from the
// Prices & Targets + Website offers reads, which are mocked here too.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import worker from '../src/index.js';
import { _resetForTests, sofiaDateTimeSerial } from '../src/sheets.js';
import { _resetForTests as resetRateLimit } from '../src/rate-limit.js';
import { _resetOffersCacheForTests } from '../src/offers.js';

const FAKE_SA_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' });
const FAKE_SA = JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', private_key: FAKE_SA_KEY });

const submitEnv = {
  ALLOWED_ORIGINS: 'http://localhost:5173',
  GSHEETS_SA_JSON: FAKE_SA,
  TURNSTILE_SECRET: 'test-secret',
  IP_HASH_SALT: '0'.repeat(32),
  DATA_SHEET_ID: 'DATA',
  PRICES_TAB: 'Prices & Targets',
  OFFERS_TAB: 'Website offers',
  ENQUIRIES_TAB: 'Website enquiries',
};

const serial = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
// Prices & Targets rows (year-agnostic): June 1–18 €90, June 19–30 €120.
const BANDS = [[serial(2027, 6, 1), serial(2027, 6, 18), 90], [serial(2027, 6, 19), serial(2027, 6, 30), 120]];
const OFFER_HEADER = ['On site', 'Title (BG)', 'Title (EN)', 'Bungalow', 'Stay from', 'Stay to', 'Show until',
  'Deal', 'Amount', 'Fixed dates', 'Min nights', 'Note', 'Kind', 'Status'];
// 2099 dates so the Worker's last-show-day check never expires them.
const B2_JUNE = [true, 'Юни в Lemon', 'June in Lemon', 'B2', serial(2099, 6, 1), serial(2099, 6, 30), '',
  '% off', 10, false, 3, '', '', 'On site'];

function submitBody(overrides = {}) {
  return JSON.stringify({
    name: 'Ivan Petrov', email: 'ivan@example.com', phone: '+359888123456',
    checkin: '2099-06-15', checkout: '2099-06-20',
    adults: '2', children: '1', infants: '0', pets: '1',
    message: 'Hi', consent: 'true', locale: 'en',
    'cf-turnstile-response': 'dummy-token', alt_url: '',
    ...overrides,
  });
}
const submitReq = (body) => new Request('https://w.example/submit', {
  method: 'POST',
  headers: { origin: 'http://localhost:5173', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
  body,
});

// Mock every upstream: OAuth, Turnstile, the two reads and the append.
function withSheets({ offers = [OFFER_HEADER], prices = BANDS } = {}, run) {
  const real = globalThis.fetch;
  // writes: EVERY non-GET request to the Sheets API (must be exactly the one append).
  const cap = { append: null, appendUrl: null, writes: [] };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const d = decodeURIComponent(u);
    if (u.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('challenges.cloudflare.com/turnstile')) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (u.includes('sheets.googleapis.com')) {
      if ((opts.method || 'GET') !== 'GET') {
        cap.writes.push(d);
        if (u.includes(':append')) {
          cap.appendUrl = d;
          cap.append = JSON.parse(opts.body);
        }
        return new Response('{}', { status: 200 });
      }
      const answer = d.includes("'Website offers'") ? offers : prices;
      if (answer === 'HANG') return new Promise(() => {});
      if (typeof answer === 'number') return new Response('nope', { status: answer });
      return new Response(JSON.stringify({ range: 'r', values: answer }), { status: 200 });
    }
    return new Response('unexpected', { status: 418 });
  };
  return Promise.resolve()
    .then(() => run(cap))
    .finally(() => { globalThis.fetch = real; _resetForTests(); resetRateLimit(); _resetOffersCacheForTests(); });
}
const submit = (body) => worker.fetch(submitReq(body), submitEnv, {});

test('writes A:N only, RAW, into the pre-formatted rows (OVERWRITE) of the 2027 sheet', async () => {
  await withSheets({}, async (cap) => {
    assert.equal((await submit(submitBody({ bungalow: '1' }))).status, 200);
    assert.ok(cap.appendUrl.includes("/spreadsheets/DATA/values/'Website enquiries'!A:N:append"), cap.appendUrl);
    assert.match(cap.appendUrl, /valueInputOption=RAW/);
    assert.match(cap.appendUrl, /insertDataOption=OVERWRITE/);
    assert.equal(cap.append.values[0].length, 14, 'exactly A..N');
  });
});

test('row contents: date serials, B1/B2/B3, numbers, the Worker\'s price, consent TRUE', async () => {
  await withSheets({}, async (cap) => {
    const before = sofiaDateTimeSerial();
    await submit(submitBody({ bungalow: '1' }));
    const row = cap.append.values[0];
    assert.ok(row[0] >= before && row[0] - before < 0.01, 'A Received = now (Bulgarian time) as a date-time serial');
    assert.equal(row[1], 'B1');
    assert.deepEqual(row.slice(2, 5), ['Ivan Petrov', 'ivan@example.com', '+359888123456'], 'phone without a quote prefix');
    assert.equal(row[5], serial(2099, 6, 15), 'F Check-in as a date serial');
    assert.equal(row[6], serial(2099, 6, 20), 'G Check-out as a date serial');
    assert.deepEqual(row.slice(7, 11), [2, 1, 0, 1], 'H–K guests as numbers');
    assert.equal(row[11], 'Hi');
    assert.equal(row[12], 4 * 90 + 120, 'M Price: 15–18 Jun at 90 + 19 Jun at 120, worked out by the Worker');
    assert.equal(row[13], true);
    assert.equal(cap.writes.length, 1, 'exactly one write: the A:N append');
  });
});

test('the browser\'s price is ignored (a tampered ?price can\'t reach the sheet)', async () => {
  await withSheets({}, async (cap) => {
    await submit(submitBody({ bungalow: '1', price: '1' }));
    assert.equal(cap.append.values[0][12], 480);
  });
});

test('a bungalow offer: offer price in M, the bungalow in B, nothing else written', async () => {
  await withSheets({ offers: [OFFER_HEADER, B2_JUNE] }, async (cap) => {
    await submit(submitBody({ bungalow: '2' }));
    assert.equal(cap.append.values[0][12], 432, '480 − 10%');
    assert.equal(cap.append.values[0][1], 'B2');
    assert.equal(cap.writes.length, 1);
  });
});

// A fixed-dates offer for any bungalow (15–20 Jun 2099, €20 off per night).
const ANY_FIXED = [true, 'Юни', 'June', 'Any', serial(2099, 6, 15), serial(2099, 6, 20), '',
  '€ off per night', 20, true, '', '', '', 'On site'];

test('an any-bungalow offer with no bungalow picked: B = "Any", offer price in M', async () => {
  await withSheets({ offers: [OFFER_HEADER, ANY_FIXED] }, async (cap) => {
    await submit(submitBody());
    assert.equal(cap.append.values[0][1], 'Any');
    assert.equal(cap.append.values[0][12], 480 - 5 * 20);
  });
});

test('an any-bungalow offer when the guest came from a bungalow: B keeps that bungalow', async () => {
  await withSheets({ offers: [OFFER_HEADER, ANY_FIXED] }, async (cap) => {
    await submit(submitBody({ bungalow: '3' }));
    assert.equal(cap.append.values[0][1], 'B3');
  });
});

test('a bungalow-only offer does not apply to another bungalow', async () => {
  await withSheets({ offers: [OFFER_HEADER, B2_JUNE] }, async (cap) => {
    await submit(submitBody({ bungalow: '1' }));
    assert.equal(cap.append.values[0][12], 480);
    assert.equal(cap.append.values[0][1], 'B1');
  });
});

test('never writes to O, P, Q or R', async () => {
  await withSheets({ offers: [OFFER_HEADER, B2_JUNE] }, async (cap) => {
    await submit(submitBody({ bungalow: '2' }));
    assert.equal(cap.writes.length, 1, 'exactly one write to the Sheets API');
    assert.match(cap.writes[0], /'Website enquiries'!A:N:append/);
  });
});

test('prices/offers unreadable → the enquiry is still saved, with a blank price and no offer', async () => {
  await withSheets({ prices: 500 }, async (cap) => {
    assert.equal((await submit(submitBody({ bungalow: '2' }))).status, 200);
    assert.equal(cap.append.values[0][12], '');
    assert.equal(cap.append.values[0][1], 'B2');
  });
});

test('no bungalow and no any-bungalow offer → B blank', async () => {
  await withSheets({ offers: [OFFER_HEADER, B2_JUNE] }, async (cap) => {
    await submit(submitBody());
    assert.equal(cap.append.values[0][1], '', 'a B2-only offer does not apply, so no "Any" either');
  });
});

test('missing DATA_SHEET_ID / ENQUIRIES_TAB → 502 downstream', async () => {
  for (const drop of ['DATA_SHEET_ID', 'ENQUIRIES_TAB']) {
    const env = { ...submitEnv };
    delete env[drop];
    await withSheets({}, async () => {
      const res = await worker.fetch(submitReq(submitBody()), env, {});
      assert.equal(res.status, 502, drop);
    });
  }
});

test('sofiaDateTimeSerial: Bulgarian local time (UTC+2 winter, UTC+3 summer)', () => {
  // 10:30 UTC = 12:30 in Sofia in January, 13:30 in July.
  assert.equal(sofiaDateTimeSerial(new Date('2027-01-15T10:30:00Z')), serial(2027, 1, 15) + 12.5 / 24);
  assert.equal(sofiaDateTimeSerial(new Date('2027-07-15T10:30:00Z')), serial(2027, 7, 15) + 13.5 / 24);
  // 23:30 UTC on 31 Dec is already 1 Jan in Sofia.
  assert.equal(sofiaDateTimeSerial(new Date('2026-12-31T23:30:00Z')), serial(2027, 1, 1) + 1.5 / 24);
});

test('a hanging price lookup does not hold up saving: saved after the timeout, price blank', async () => {
  // Prices read never answers; the append must still happen (~3s timeout).
  await withSheets({ prices: 'HANG' }, async (cap) => {
    const res = await submit(submitBody({ bungalow: '1' }));
    assert.equal(res.status, 200);
    assert.equal(cap.append.values[0][12], '');
  });
});

// ── Server-side party limits (parity with the client stepper) ───────────────
test('party limits: adults+children > 4 and infants > 2 are rejected (400); at the cap accepted', async () => {
  assert.equal((await submit(submitBody({ adults: '2', children: '3' }))).status, 400);
  assert.equal((await submit(submitBody({ infants: '3' }))).status, 400);
  assert.equal((await submit(submitBody({ pets: '5' }))).status, 400);
  resetRateLimit(); // the three rejected submits count towards the per-IP limit
  await withSheets({}, async (cap) => {
    assert.equal((await submit(submitBody({ adults: '3', children: '1', infants: '2' }))).status, 200);
    assert.deepEqual(cap.append.values[0].slice(7, 10), [3, 1, 2]);
  });
});

test('dates with no price (off-season night) → saved with a blank price', async () => {
  // 29 Jun – 2 Jul 2099: 1 Jul has no band in the mocked Prices & Targets.
  await withSheets({}, async (cap) => {
    assert.equal((await submit(submitBody({ checkin: '2099-06-29', checkout: '2099-07-02', bungalow: '1' }))).status, 200);
    assert.equal(cap.append.values[0][12], '');
  });
});
