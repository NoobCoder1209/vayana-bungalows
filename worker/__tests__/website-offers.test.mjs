// parseWebsiteOffers(rows, bands, todayISO): the 2027 sheet's "Website offers"
// tab (A2:N52, read UNFORMATTED) → the offers the site may show, in sheet order.
// Row 1 of `rows` is the header row (sheet row 2); columns are found BY NAME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWebsiteOffers, todayInSofia } from '../src/offers.js';

const HEADER = ['On site', 'Title (BG)', 'Title (EN)', 'Bungalow', 'Stay from', 'Stay to', 'Show until',
  'Deal', 'Amount', 'Fixed dates', 'Min nights', 'Note', 'Kind', 'Status'];
const s27 = (m, d) => Math.round((Date.UTC(2027, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);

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
const TODAY = '2027-01-10';

// Rows as Sheets returns them under UNFORMATTED_VALUE (dates = serials, ticks = booleans).
const easter = (over = {}) => {
  const r = {
    'On site': true, 'Title (BG)': 'Великден на морето', 'Title (EN)': 'Easter by the sea',
    Bungalow: 'Any', 'Stay from': s27(4, 30), 'Stay to': s27(5, 4), 'Show until': '',
    Deal: '€ off per night', Amount: 20, 'Fixed dates': true, 'Min nights': '',
    Note: 'ВЪТРЕШНА БЕЛЕЖКА', Kind: 'Fixed dates, 4 nights', Status: 'On site', ...over,
  };
  return HEADER.map((h) => r[h]);
};
const lateMay = (over = {}) => easter({
  'Title (BG)': 'Края на май', 'Title (EN)': 'Late May', 'Stay from': s27(5, 18), 'Stay to': s27(6, 19),
  Deal: 'Free nights', Amount: 2, 'Fixed dates': false, 'Min nights': 7, Kind: 'Any dates, 7+ nights', ...over,
});
const parse = (...rows) => parseWebsiteOffers([HEADER, ...rows], P27, TODAY);

test('a fixed-dates row maps to the public shape, with prices worked out by the Worker', () => {
  assert.deepEqual(parse(easter()), [{
    titleBg: 'Великден на морето', titleEn: 'Easter by the sea', bungalow: 'Any',
    startDate: '2027-04-30', endDate: '2027-05-04', fixedDates: true, minNights: null, nights: 4,
    deal: '€ off per night', amount: 20, fromDate: '2027-04-30', listPrice: 300, offerPrice: 220, saving: 80,
  }]);
});

test('an any-dates row: example stay = Min nights from Stay from (prices shown as "from")', () => {
  const [o] = parse(lateMay());
  assert.equal(o.fixedDates, false);
  assert.equal(o.minNights, 7);
  assert.equal(o.nights, 7);
  assert.deepEqual([o.listPrice, o.offerPrice, o.saving], [525, 375, 150]);
});

test('Note, Kind and Status never reach the output', () => {
  const json = JSON.stringify(parse(easter(), lateMay()));
  for (const s of ['ВЪТРЕШНА', 'Fixed dates, 4', 'Any dates', 'On site']) assert.ok(!json.includes(s), s);
});

test('columns are found by header name, not position', () => {
  const order = [...HEADER].reverse();
  const row = easter();
  const shuffled = order.map((h) => row[HEADER.indexOf(h)]);
  assert.equal(parseWebsiteOffers([order, shuffled], P27, TODAY)[0].offerPrice, 220);
});

test('a missing required header fails loudly (never guessed)', () => {
  for (const h of ['On site', 'Title (EN)', 'Stay to', 'Deal', 'Min nights', 'Status']) {
    const header = HEADER.map((x) => (x === h ? 'Renamed' : x));
    assert.throws(() => parseWebsiteOffers([header, easter()], P27, TODAY), /offers-header-missing/, h);
  }
  assert.throws(() => parseWebsiteOffers([], P27, TODAY), /offers-header-missing/);
});

test('shown only when On site is ticked AND Status is exactly "On site"', () => {
  assert.equal(parse(easter({ 'On site': false })).length, 0);
  assert.equal(parse(easter({ 'On site': '' })).length, 0);
  for (const st of ['Draft', 'Booked', 'Expired', 'Problem: choose a Deal', '', 'on site ']) {
    assert.equal(parse(easter({ Status: st })).length, 0, st);
  }
  assert.equal(parse(easter({ Status: ' On site ' })).length, 1, 'surrounding spaces ok');
});

test('Show until is a safety net checked by the Worker itself (Bulgarian date), inclusive', () => {
  const g = easter({ 'Show until': s27(2, 1) });
  assert.equal(parseWebsiteOffers([HEADER, g], P27, '2027-02-01').length, 1, 'shown ON the day');
  assert.equal(parseWebsiteOffers([HEADER, g], P27, '2027-02-02').length, 0, 'gone the day after');
});

test('no Show until: fixed dates last shown on Stay from; any dates while a minimum stay still fits', () => {
  assert.equal(parseWebsiteOffers([HEADER, easter()], P27, '2027-04-30').length, 1);
  assert.equal(parseWebsiteOffers([HEADER, easter()], P27, '2027-05-01').length, 0);
  // Min 1: the md's default (Stay to − 1) is the last show day.
  const one = lateMay({ Deal: '% off', Amount: 10, 'Min nights': 1 });
  assert.equal(parseWebsiteOffers([HEADER, one], P27, '2027-06-18').length, 1);
  assert.equal(parseWebsiteOffers([HEADER, one], P27, '2027-06-19').length, 0);
});

test('bungalow: blank → Any, B1/B2/B3 kept (case/spaces ignored), anything else skipped', () => {
  assert.equal(parse(easter({ Bungalow: '' }))[0].bungalow, 'Any');
  assert.equal(parse(easter({ Bungalow: ' b2 ' }))[0].bungalow, 'B2');
  assert.equal(parse(easter({ Bungalow: 'B4' })).length, 0);
});

test('only the four exact Deal values', () => {
  for (const d of ['% off', '€ off per night', '€ off the stay', 'Free nights']) {
    assert.equal(parse(easter({ Deal: d, Amount: d === 'Free nights' ? 1 : 20 })).length, 1, d);
  }
  for (const d of ['Gift', '% OFF', '', 'free nights']) assert.equal(parse(easter({ Deal: d })).length, 0, d);
});

test('rows with a problem are skipped (the Worker checks, not just Status)', () => {
  const bad = {
    'no amount': { Amount: '' },
    'zero amount': { Amount: 0 },
    '% ≥ 100': { Deal: '% off', Amount: 100 },
    'missing BG title': { 'Title (BG)': '  ' },
    'missing EN title': { 'Title (EN)': '' },
    'bad Stay from': { 'Stay from': 'soon' },
    'Stay to not after Stay from': { 'Stay to': s27(4, 30) },
    'bad Show until': { 'Show until': 'later' },
    'fixed with Min nights filled': { 'Min nights': 3 },
    'free nights ≥ nights': { Deal: 'Free nights', Amount: 4 },
    'nights outside Prices & Targets': { 'Stay from': s27(9, 28), 'Stay to': s27(10, 2) },
  };
  for (const [label, over] of Object.entries(bad)) assert.equal(parse(easter(over)).length, 0, label);
  const badAny = {
    'any dates without Min nights': { 'Min nights': '' },
    'Min nights not whole': { 'Min nights': 2.5 },
    'Min nights longer than the window': { 'Stay to': s27(5, 22) },
    'free nights ≥ Min nights': { Amount: 7 },
  };
  for (const [label, over] of Object.entries(badAny)) assert.equal(parse(lateMay(over)).length, 0, label);
});

test('text cells are accepted too (DD.MM.YYYY dates, "TRUE" ticks, "20" amounts)', () => {
  const [o] = parse(easter({ 'On site': 'TRUE', 'Stay from': '30.04.2027', 'Stay to': '04.05.2027', Amount: '20', 'Fixed dates': 'TRUE' }));
  assert.equal(o.offerPrice, 220);
});

test('sheet order is kept; blank pre-formatted rows are ignored', () => {
  const blank = [false, '', '', '', '', '', '', '', '', false];
  const out = parse(lateMay(), blank, [], easter());
  assert.deepEqual(out.map((o) => o.titleEn), ['Late May', 'Easter by the sea']);
});

test('todayInSofia uses Bulgarian local time (UTC+2 winter, UTC+3 summer)', () => {
  assert.equal(todayInSofia(new Date('2026-12-31T21:59:00Z')), '2026-12-31');
  assert.equal(todayInSofia(new Date('2026-12-31T22:00:00Z')), '2027-01-01');
  assert.equal(todayInSofia(new Date('2027-06-30T20:59:00Z')), '2027-06-30');
  assert.equal(todayInSofia(new Date('2027-06-30T21:00:00Z')), '2027-07-01');
});

test('any dates, already started: the example stay starts today (fromDate), priced for today\'s nights', () => {
  // Late May 5+2 (18 May – 19 Jun, Min 7). On 12 Jun the example is 12–19 Jun:
  // 7 nights at €90 (12–18 Jun) → 630, two free → 450.
  const [o] = parseWebsiteOffers([HEADER, lateMay()], P27, '2027-06-12');
  assert.equal(o.fromDate, '2027-06-12');
  assert.deepEqual([o.listPrice, o.offerPrice], [630, 450]);
  assert.equal(o.startDate, '2027-05-18', 'the offer window itself is unchanged');
});

test('any dates: hidden once a minimum stay no longer fits before Stay to', () => {
  // Min 7, Stay to 19 Jun: the last day a 7-night stay can start is 12 Jun.
  assert.equal(parseWebsiteOffers([HEADER, lateMay()], P27, '2027-06-12').length, 1);
  assert.equal(parseWebsiteOffers([HEADER, lateMay()], P27, '2027-06-13').length, 0);
  // Show until can't keep it alive past that point either.
  const g = lateMay({ 'Show until': s27(6, 18) });
  assert.equal(parseWebsiteOffers([HEADER, g], P27, '2027-06-13').length, 0);
});

test('before the offer starts the example begins on Stay from', () => {
  assert.equal(parse(lateMay())[0].fromDate, '2027-05-18');
});
