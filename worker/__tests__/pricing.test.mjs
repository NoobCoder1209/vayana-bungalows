import { test } from 'node:test';
import assert from 'node:assert/strict';

import { standardPrice, offerApplies, priceWithOffer, bestPrice } from '../src/pricing.js';

// ── standardPrice: seasonal per-night band pricing ─────────────────────────
// Bands use month/day (year-agnostic); End is INCLUSIVE (the last night charged).
// Real sheet bands (subset): Apr 1–30 = 75, May 1–31 = 75, Jun 1–14 = 90,
// Jun 15–30 = 110.
const BANDS = [
  { startISO: '2026-04-01', endISO: '2026-04-30', rate: 75 },
  { startISO: '2026-05-01', endISO: '2026-05-31', rate: 75 },
  { startISO: '2026-06-01', endISO: '2026-06-14', rate: 90 },
  { startISO: '2026-06-15', endISO: '2026-06-30', rate: 110 },
];

test('standardPrice: 28 Apr → 3 May (owner example) = 5 nights × €75 = €375', () => {
  // nights 28,29,30 Apr + 1,2 May (checkout 3 May not a night).
  assert.deepEqual(standardPrice('2026-04-28', '2026-05-03', BANDS), { total: 375 });
});

test('standardPrice: band-spanning stay 13 → 17 Jun = €400 (90+90+110+110)', () => {
  // nights 13,14 Jun @ €90 + 15,16 Jun @ €110.
  assert.deepEqual(standardPrice('2026-06-13', '2026-06-17', BANDS), { total: 400 });
});

test('standardPrice: single night', () => {
  assert.deepEqual(standardPrice('2026-06-15', '2026-06-16', BANDS), { total: 110 });
});

test('standardPrice: year-agnostic — a 2027 April night prices same as 2026', () => {
  assert.deepEqual(standardPrice('2027-04-10', '2027-04-13', BANDS), { total: 225 }); // 3 × 75
});

test('standardPrice: a night outside every band → null (uncovered)', () => {
  // Oct is in no band (table is Apr–Sep). One out-of-band night poisons the whole total.
  assert.equal(standardPrice('2026-10-01', '2026-10-03', BANDS), null);
  // A stay that starts in-band but crosses into an uncovered night is also null.
  assert.equal(standardPrice('2026-09-29', '2026-10-02', BANDS), null);
});

test('standardPrice: bad / non-positive date range → null, never throws', () => {
  assert.equal(standardPrice('garbage', '2026-06-17', BANDS), null);
  assert.equal(standardPrice('2026-06-17', '2026-06-13', BANDS), null); // reversed
  assert.equal(standardPrice('2026-06-15', '2026-06-15', BANDS), null); // zero nights
  assert.equal(standardPrice('2026-06-13', '2026-06-17', []), null);    // no bands
});

test('standardPrice: null / non-array bands → null (no throw)', () => {
  assert.equal(standardPrice('2026-06-13', '2026-06-17', null), null);
  assert.equal(standardPrice('2026-06-13', '2026-06-17', undefined), null);
  assert.equal(standardPrice('2026-06-13', '2026-06-17', 'nope'), null);
});

test('standardPrice: overlapping bands → first match wins (deterministic)', () => {
  const overlap = [
    { startISO: '2026-06-01', endISO: '2026-06-30', rate: 50 },
    { startISO: '2026-06-10', endISO: '2026-06-20', rate: 999 },
  ];
  // Jun 15 & 16 both fall in both bands → first (50) wins → 2 × 50 = 100.
  assert.deepEqual(standardPrice('2026-06-15', '2026-06-17', overlap), { total: 100 });
});

test('standardPrice: impossible date (Feb 30) is rejected → null', () => {
  assert.equal(standardPrice('2026-02-30', '2026-03-02', BANDS), null);
});

// ── Website offers (2027 sheet) ───────────────────────────────────────────
// The owner's 2027 Prices & Targets table (End inclusive).
const P27 = [
  { startISO: '2027-04-01', endISO: '2027-04-30', rate: 75 },
  { startISO: '2027-05-01', endISO: '2027-05-31', rate: 75 },
  { startISO: '2027-06-01', endISO: '2027-06-18', rate: 90 },
  { startISO: '2027-06-19', endISO: '2027-06-30', rate: 120 },
  { startISO: '2027-07-01', endISO: '2027-07-02', rate: 120 },
  { startISO: '2027-07-03', endISO: '2027-07-31', rate: 145 },
  { startISO: '2027-08-01', endISO: '2027-08-20', rate: 145 },
  { startISO: '2027-08-21', endISO: '2027-08-31', rate: 120 },
  { startISO: '2027-09-01', endISO: '2027-09-06', rate: 110 },
  { startISO: '2027-09-07', endISO: '2027-09-30', rate: 80 },
];

// Internal offer shape: window [startDate, endDate) (endDate = check-out day).
const offer = (over = {}) => ({
  bungalow: 'Any', startDate: '2027-05-01', endDate: '2027-06-01',
  fixedDates: false, minNights: 7, deal: 'Free nights', amount: 2, ...over,
});
const total = (o, ci, co, bands = P27) => priceWithOffer(o, ci, co, bands)?.total ?? null;

// md section 6 worked examples.
test('md 1: May, any dates, Min 7, Free nights 2 (5+2): 7 May nights = 375 (525 regular)', () => {
  const o = offer();
  assert.equal(standardPrice('2027-05-03', '2027-05-10', P27).total, 525);
  assert.ok(offerApplies(o, '2027-05-03', '2027-05-10', 'B1'));
  assert.equal(total(o, '2027-05-03', '2027-05-10'), 375);
});

test('md 2: 15–22 Jun, Min 7, Free nights 3: the three €90 nights are free = 450', () => {
  const o = offer({ startDate: '2027-06-15', endDate: '2027-06-22', amount: 3 });
  assert.equal(total(o, '2027-06-15', '2027-06-22'), 450);
});

test('md 3: fixed 1–6 Jul, B2, 30% off: 675 regular → 472.50 (cents kept)', () => {
  const o = offer({ startDate: '2027-07-01', endDate: '2027-07-06', fixedDates: true, minNights: null,
    deal: '% off', amount: 30, bungalow: 'B2' });
  assert.ok(offerApplies(o, '2027-07-01', '2027-07-06', 'B2'));
  assert.equal(total(o, '2027-07-01', '2027-07-06'), 472.5);
});

test('md 4: Sep, Min 4, €15 off per night: 4 nights from 7 Sep = 260', () => {
  const o = offer({ startDate: '2027-09-01', endDate: '2027-10-01', minNights: 4, deal: '€ off per night', amount: 15 });
  assert.equal(total(o, '2027-09-07', '2027-09-11'), 260);
});

test('md 5: window 25–31 May, Min 3, 20% off, stay 28 May–4 Jun: offer nights 28–30 May only = 525', () => {
  const o = offer({ startDate: '2027-05-25', endDate: '2027-05-31', minNights: 3, deal: '% off', amount: 20 });
  assert.ok(offerApplies(o, '2027-05-28', '2027-06-04', 'B1'));
  assert.equal(total(o, '2027-05-28', '2027-06-04'), 525);
});

// The owner-confirmed examples (5+2, 18 May – 19 Jun).
const lateMay = offer({ startDate: '2027-05-18', endDate: '2027-06-19' });
test('5+2: 20–27 May = 375', () => {
  assert.equal(total(lateMay, '2027-05-20', '2027-05-27'), 375);
});
test('5+2: 13–20 Jun has only 6 offer nights → offer does NOT apply (Min counts offer nights)', () => {
  assert.equal(offerApplies(lateMay, '2027-06-13', '2027-06-20', 'B1'), false);
  assert.deepEqual(bestPrice([lateMay], '2027-06-13', '2027-06-20', P27, 'B1'), { total: 660, applied: false, offer: null });
});
test('5+2: 12–22 Jun = 7 offer nights at 90 + 3 regular at 120, two €90 nights free = 810', () => {
  assert.equal(total(lateMay, '2027-06-12', '2027-06-22'), 810);
});
test('free nights are the cheapest offer nights: 3–10 Sep on a Sep 5+2 = 680 − 2×80 = 520', () => {
  const o = offer({ startDate: '2027-09-01', endDate: '2027-10-01' });
  assert.equal(total(o, '2027-09-03', '2027-09-10'), 520);
});
test('free nights are given once per stay: 14 May nights on 5+2 → 2 free, not 4', () => {
  assert.equal(total(offer(), '2027-05-01', '2027-05-15'), 14 * 75 - 2 * 75);
});

test('€ off the stay: taken once; never below €0 (outside nights still charged)', () => {
  const o = offer({ startDate: '2027-08-21', endDate: '2027-09-01', minNights: 5, deal: '€ off the stay', amount: 50 });
  assert.equal(total(o, '2027-08-21', '2027-08-26'), 600 - 50);
  const huge = offer({ startDate: '2027-05-25', endDate: '2027-05-31', minNights: 1, deal: '€ off the stay', amount: 1000 });
  // Offer night 30 May floors at 0; 31 May (75) and 1 Jun (90) are outside the window.
  assert.equal(total(huge, '2027-05-30', '2027-06-02'), 0 + 75 + 90, 'offer part floors at 0');
});

test('€ off per night: each offer night floors at €0', () => {
  const o = offer({ minNights: 1, deal: '€ off per night', amount: 100 });
  assert.equal(total(o, '2027-05-30', '2027-06-02'), 0 + 0 + 90);
});

test('% off keeps clean cents (33% off 7 × 75 = 351.75)', () => {
  const o = offer({ deal: '% off', amount: 33 });
  assert.equal(total(o, '2027-05-03', '2027-05-10'), 351.75);
});

test('fixed dates apply ONLY to the exact stay (not longer, not shorter)', () => {
  const o = offer({ startDate: '2027-04-30', endDate: '2027-05-04', fixedDates: true, minNights: null,
    deal: '€ off per night', amount: 20 });
  assert.ok(offerApplies(o, '2027-04-30', '2027-05-04', 'B3'));
  assert.equal(total(o, '2027-04-30', '2027-05-04'), 220);
  assert.equal(offerApplies(o, '2027-04-29', '2027-05-05', 'B3'), false, 'extra nights → no deal');
  assert.equal(offerApplies(o, '2027-05-01', '2027-05-04', 'B3'), false, 'shorter → no deal');
});

test('bungalow: a B2 offer applies only to B2; Any applies to every bungalow and to none given', () => {
  const b2 = offer({ bungalow: 'B2' });
  assert.ok(offerApplies(b2, '2027-05-03', '2027-05-10', 'B2'));
  assert.equal(offerApplies(b2, '2027-05-03', '2027-05-10', 'B1'), false);
  assert.equal(offerApplies(b2, '2027-05-03', '2027-05-10', null), false);
  assert.ok(offerApplies(offer(), '2027-05-03', '2027-05-10', null));
});

test('bestPrice: the higher row wins even if a later row is cheaper; offers never combine', () => {
  const fivePlusTwo = offer({ startDate: '2027-09-15', endDate: '2027-10-01' });
  const pct25 = offer({ startDate: '2027-09-15', endDate: '2027-10-01', minNights: 4, deal: '% off', amount: 25 });
  // 10 nights 16–26 Sep at 80: 5+2 → 640, 25% → 600. The higher row (5+2) wins.
  const r = bestPrice([fivePlusTwo, pct25], '2027-09-16', '2027-09-26', P27, 'B1');
  assert.deepEqual(r, { total: 640, applied: true, offer: fivePlusTwo });
  // 5 nights: 5+2 needs 7 → skipped, 25% applies.
  assert.equal(bestPrice([fivePlusTwo, pct25], '2027-09-16', '2027-09-21', P27, 'B1').total, 300);
});

test('bestPrice: no offer fits → regular price; an unpriceable night → null (never guessed)', () => {
  assert.deepEqual(bestPrice([], '2027-07-01', '2027-07-03', P27, 'B1'), { total: 240, applied: false, offer: null });
  assert.equal(bestPrice([offer()], '2027-10-01', '2027-10-03', P27, 'B1'), null);
});

test('priceWithOffer: an unpriced night → null; bad dates → null; never throws', () => {
  const o = offer({ startDate: '2027-09-20', endDate: '2027-10-10', minNights: 1, deal: '% off', amount: 10 });
  assert.equal(priceWithOffer(o, '2027-09-29', '2027-10-02', P27), null);
  assert.equal(priceWithOffer(o, 'x', '2027-10-02', P27), null);
  assert.equal(offerApplies(o, '2027-10-02', '2027-09-29', 'B1'), false);
});
