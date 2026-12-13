import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBookingsTab, BUNGALOWS, BLOCKING_STATUSES, FREE_STATUSES } from '../fetch-bookings.mjs';

// parseBookingsTab(grid, todayUtc) reads the 2027 spreadsheet's single
// "Bookings" tab (A No. · B Status · C Bungalow · D Check-in · E Check-out,
// header on row 1, bookings from row 2, dates DD.MM.YYYY) into
// { bungalows: { B1|B2|B3: { unavailable: ISO[], checkIn: ISO[] } }, ... }.
// Status decides: a blocking status (Inquiry … Completed) greys out the nights,
// a free one (Declined … Partial refund, or blank) leaves them available, and
// any other status fails the run.

// A fixed "today" so the past/future filter is deterministic (2027-06-01 UTC).
const TODAY = new Date(Date.UTC(2027, 5, 1));

const HEADER = ['No.', 'Status', 'Bungalow', 'Check-in', 'Check-out', 'Nights', 'First name'];

// Build a grid: header row, then one row per booking [no, status, bungalow, in, out].
const grid = (...bookings) => [HEADER, ...bookings];
const row = (bungalow, checkin, checkout, status = 'Confirmed', no = '27B-201') =>
  [no, status, bungalow, checkin, checkout, '7', 'Петя'];

test('the three bungalow keys are B1, B2, B3', () => {
  assert.deepEqual(BUNGALOWS, ['B1', 'B2', 'B3']);
});

test('a booking blocks check-in .. check-out − 1; the check-out day stays free', () => {
  const r = parseBookingsTab(grid(row('B2', '03.07.2027', '10.07.2027')), TODAY);
  assert.deepEqual(r.bungalows.B2.unavailable, [
    '2027-07-03', '2027-07-04', '2027-07-05', '2027-07-06', '2027-07-07', '2027-07-08', '2027-07-09',
  ]);
  assert.ok(!r.bungalows.B2.unavailable.includes('2027-07-02'), 'day before check-in is free');
  assert.ok(!r.bungalows.B2.unavailable.includes('2027-07-10'), 'check-out day is free');
  assert.deepEqual(r.bungalows.B2.checkIn, ['2027-07-03']);
  assert.equal(r.blocked, 1);
});

test('each booking goes only to its own bungalow', () => {
  const r = parseBookingsTab(grid(
    row('B2', '03.07.2027', '05.07.2027'),
    row('B3', '03.07.2027', '05.07.2027', 'Confirmed', '27B-301'),
  ), TODAY);
  assert.deepEqual(r.bungalows.B1, { unavailable: [], checkIn: [] });
  assert.deepEqual(r.bungalows.B2.unavailable, ['2027-07-03', '2027-07-04']);
  assert.deepEqual(r.bungalows.B3.unavailable, ['2027-07-03', '2027-07-04']);
});

test('the status lists are exactly the owner\'s', () => {
  assert.deepEqual([...BLOCKING_STATUSES], [
    'inquiry', 'proposal sent', 'awaiting deposit', 'confirmed', 'upcoming', 'checked in', 'completed',
  ]);
  assert.deepEqual([...FREE_STATUSES], ['declined', 'cancelled', 'refunded', 'deposit kept', 'partial refund', '']);
});

test('every blocking status greys out the nights', () => {
  for (const status of ['Inquiry', 'Proposal sent', 'Awaiting deposit', 'Confirmed', 'Upcoming', 'Checked in', 'Completed']) {
    const r = parseBookingsTab(grid(row('B1', '05.09.2027', '07.09.2027', status)), TODAY);
    assert.deepEqual(r.bungalows.B1.unavailable, ['2027-09-05', '2027-09-06'], status);
    assert.equal(r.blocked, 1, status);
  }
});

test('every free status (and a blank status) leaves the dates available', () => {
  for (const status of ['Declined', 'Cancelled', 'Refunded', 'Deposit kept', 'Partial refund', '']) {
    const r = parseBookingsTab(grid(row('B1', '05.09.2027', '07.09.2027', status)), TODAY);
    assert.deepEqual(r.bungalows.B1, { unavailable: [], checkIn: [] }, `status "${status}"`);
    assert.equal(r.skippedFree, 1, `status "${status}"`);
  }
});

test('a free-status row is not validated (an old cancelled row with odd dates cannot break the run)', () => {
  const r = parseBookingsTab(grid(row('B9', 'tbc', '', 'Cancelled')), TODAY);
  assert.equal(r.skippedFree, 1);
});

test('status matching ignores case and extra spaces', () => {
  const r = parseBookingsTab(grid(
    row('B1', '05.09.2027', '07.09.2027', '  checked   IN '),
    row('B2', '05.09.2027', '07.09.2027', 'CANCELLED'),
  ), TODAY);
  assert.deepEqual(r.bungalows.B1.unavailable, ['2027-09-05', '2027-09-06']);
  assert.deepEqual(r.bungalows.B2.unavailable, []);
});

test('an unknown status fails loudly with the row number (never guessed)', () => {
  assert.throws(() => parseBookingsTab(grid(row('B1', '05.09.2027', '07.09.2027', 'Tentative')), TODAY),
    /row 2: column B \(Status\) is not on the blocking or free list/);
  assert.throws(() => parseBookingsTab(grid(row('B1', '05.09.2027', '07.09.2027', 'Confirmd')), TODAY), /row 2.*column B/);
});

test('bookings in the same bungalow merge; output is sorted and de-duplicated', () => {
  const r = parseBookingsTab(grid(
    row('B1', '10.08.2027', '12.08.2027'),
    row('B1', '01.08.2027', '03.08.2027'),
    row('B1', '11.08.2027', '13.08.2027'),
  ), TODAY);
  assert.deepEqual(r.bungalows.B1.unavailable, [
    '2027-08-01', '2027-08-02', '2027-08-10', '2027-08-11', '2027-08-12',
  ]);
  assert.deepEqual(r.bungalows.B1.checkIn, ['2027-08-01', '2027-08-10', '2027-08-11']);
});

test('blank rows (no bungalow, no dates — e.g. only FALSE checkboxes) are skipped', () => {
  const blank = ['', '', '', '', '', '', '', '', '', '', 'FALSE', '', 'FALSE'];
  const r = parseBookingsTab(grid(row('B2', '03.07.2027', '05.07.2027'), blank, [], blank), TODAY);
  assert.equal(r.blocked, 1);
  assert.equal(r.skippedEmpty, 3);
});

test('past stays drop out; a stay spanning today keeps only today onwards', () => {
  const r = parseBookingsTab(grid(
    row('B1', '20.05.2027', '25.05.2027'),   // fully past
    row('B2', '29.05.2027', '03.06.2027'),   // spans today (01.06)
    row('B3', '25.05.2027', '01.06.2027'),   // ends exactly today → dropped
  ), TODAY);
  assert.deepEqual(r.bungalows.B1.unavailable, []);
  assert.deepEqual(r.bungalows.B2.unavailable, ['2027-06-01', '2027-06-02']);
  assert.deepEqual(r.bungalows.B2.checkIn, [], 'check-in was in the past');
  assert.deepEqual(r.bungalows.B3.unavailable, []);
  assert.equal(r.blocked, 1, 'only the stay spanning today counts as current/future');
});

test('a stay checking in exactly today blocks from today (check-in day recorded)', () => {
  const r = parseBookingsTab(grid(row('B1', '01.06.2027', '03.06.2027')), TODAY);
  assert.deepEqual(r.bungalows.B1.unavailable, ['2027-06-01', '2027-06-02']);
  assert.deepEqual(r.bungalows.B1.checkIn, ['2027-06-01']);
});

test('dates written DD-MM-YYYY are accepted too; spaces around values are ignored', () => {
  const r = parseBookingsTab(grid(row(' b2 ', ' 03-07-2027 ', '05.07.2027')), TODAY);
  assert.deepEqual(r.bungalows.B2.unavailable, ['2027-07-03', '2027-07-04']);
});

test('header check: fails loudly if Bungalow / Check-in / Check-out are not in C / D / E', () => {
  const moved = [['No.', 'Status', 'Check-in', 'Check-out', 'Bungalow'], row('B2', '03.07.2027', '05.07.2027')];
  assert.throws(() => parseBookingsTab(moved, TODAY), /header/i);
  assert.throws(() => parseBookingsTab([], TODAY), /header/i);
  // Case and spacing in the labels don't matter.
  const loose = [[' no. ', 'status', ' BUNGALOW', 'check-in ', 'CHECK-OUT'], row('B2', '03.07.2027', '05.07.2027')];
  assert.equal(parseBookingsTab(loose, TODAY).blocked, 1);
});

test('a row with a bungalow but a missing date fails loudly (row number in the message)', () => {
  assert.throws(() => parseBookingsTab(grid(row('B2', '03.07.2027', '')), TODAY), /row 2/);
  assert.throws(() => parseBookingsTab(grid(row('B2', '', '05.07.2027')), TODAY), /row 2/);
});

test('dates without a bungalow, or an unknown bungalow, fail loudly', () => {
  assert.throws(() => parseBookingsTab(grid(row('', '03.07.2027', '05.07.2027')), TODAY), /row 2.*bungalow/i);
  assert.throws(() => parseBookingsTab(grid(row('B4', '03.07.2027', '05.07.2027')), TODAY), /row 2: column C \(Bungalow\) is not B1 \/ B2 \/ B3/);
});

test('malformed or impossible dates fail loudly', () => {
  for (const bad of ['2027-07-03', '3.7.27', '31.02.2027', '03/07/2027', 'soon']) {
    assert.throws(() => parseBookingsTab(grid(row('B1', bad, '05.07.2027')), TODAY), /date/i, bad);
  }
});

test('check-out not after check-in fails loudly (reversed / equal dates)', () => {
  assert.throws(() => parseBookingsTab(grid(row('B1', '05.07.2027', '03.07.2027')), TODAY), /not after/);
  assert.throws(() => parseBookingsTab(grid(row('B1', '05.07.2027', '05.07.2027')), TODAY), /not after/);
});

test('a blocking status with no bungalow and no dates is skipped (owner: inquiries may be logged before dates)', () => {
  const r = parseBookingsTab(grid(['27B-1', 'Inquiry', '', '', '']), TODAY);
  assert.equal(r.skippedEmpty, 1);
  assert.equal(r.blocked, 0);
});

test('error messages never contain cell contents (public Actions log — no guest names)', () => {
  // A row pasted one column off puts a guest name where a status, bungalow or
  // date belongs. Every failure path must report row + column only.
  const NAME = 'Петя Иванова';
  const cases = [
    ['unknown status', grid(row('B1', '05.09.2027', '07.09.2027', NAME))],
    ['unknown bungalow', grid(row(NAME, '05.09.2027', '07.09.2027'))],
    ['bad check-in', grid(row('B1', NAME, '07.09.2027'))],
    ['bad check-out', grid(row('B1', '05.09.2027', NAME))],
    ['impossible date', grid(row('B1', '31.02.2027', '07.09.2027'))],
    ['reversed dates', grid(row('B1', '07.09.2027', '05.09.2027'))],
    ['moved header', [['No.', NAME, 'Bungalow', 'Check-in', 'Check-out']]],
    ['header label replaced', [['No.', 'Status', NAME, 'Check-in', 'Check-out']]],
  ];
  for (const [label, g] of cases) {
    let msg = null;
    try { parseBookingsTab(g, TODAY); } catch (e) { msg = e.message; }
    assert.ok(msg, `${label}: expected a failure`);
    assert.ok(!msg.includes('Петя') && !msg.includes('Иванова'), `${label}: leaked "${msg}"`);
    assert.ok(!msg.includes('31.02') && !msg.includes('05.09') && !msg.includes('07.09'), `${label}: echoed a date "${msg}"`);
  }
});
