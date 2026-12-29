// Unit tests for the /stay/ calendar-selection PURE logic: night counting,
// the MIN_NIGHTS gate, the contiguity walk, and the completed-range verdict
// table. The DOM wiring (click delegation, pill/dock, the async POST /price
// fetch) is not exercised here — these lock the decision logic that would
// silently regress. The price is now sourced from the Worker's /price endpoint,
// so there is no client-side price function to slice.
//
// calendar-selection.js can't be plain-imported in Node: it pulls in
// availability-calendar.js (DOM/flatpickr chain) and bookings-data.js (reads
// import.meta.env at module top). So — matching availability-calendar.test.mjs
// — we SOURCE-SLICE the pure functions and eval them via `new Function`,
// injecting the small deps they close over (parseIso / toIso, and the real
// isOffSeason from season.js, which is import-clean).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Normalize CRLF so sliceFn's '\n}\n' column-0-brace search is portable —
// on Windows the sources are checked out with \r\n and the LF-only marker
// never matches.
const SEL_SRC = readFileSync(join(__dirname, '..', 'calendar-selection.js'), 'utf8').replace(/\r\n/g, '\n');

// Real season primitive (season.js has no imports of its own).
const { isOffSeason } = await import(
  pathToFileURL(join(__dirname, '..', 'season.js')).href
);

// Slice a named `export function NAME(` ... matching column-0 `}` out of the
// module text (repo formats one top-level decl per closing brace at col 0).
function sliceFn(src, name) {
  const start = src.indexOf(`export function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found`);
  const end = src.indexOf('\n}\n', start);
  if (end === -1) throw new Error(`end of ${name} not found`);
  // Drop the `export ` prefix so it's a plain decl inside our Function scope.
  return src.slice(start, end + 2).replace(/^export /, '');
}

// Build all the pure helpers into one scope with the deps they reference
// injected. parseIso / toIso are re-implemented here identically to
// bookings-data.js (local-midnight, local YYYY-MM-DD) so the sliced code's
// free references resolve without importing that env-coupled module.
function loadLogic() {
  const deps = `
    const MIN_NIGHTS = 5;
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const KEY_ORDER = ['B1', 'B2', 'B3'];
    const ISO_RE = /^\\d{4}-\\d{2}-\\d{2}$/;
    const parseIso = (iso) => { const [y,m,d] = iso.split('-').map(Number); return new Date(y, m-1, d); };
    const toIso = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth()+1).padStart(2,'0');
      const day = String(d.getDate()).padStart(2,'0');
      return y+'-'+m+'-'+day;
    };
  `;
  const body = [
    deps,
    sliceFn(SEL_SRC, 'nightsBetween'),
    sliceFn(SEL_SRC, 'minNightsForRange'),
    sliceFn(SEL_SRC, 'sameSelection'),
    sliceFn(SEL_SRC, 'priceResponseIsStale'),
    sliceFn(SEL_SRC, 'isRangeContiguous'),
    sliceFn(SEL_SRC, 'evaluateSelection'),
    sliceFn(SEL_SRC, 'isBookableDockDate'),
    sliceFn(SEL_SRC, 'parseOfferMonth'),
    sliceFn(SEL_SRC, 'firstAvailableBungalow'),
    sliceFn(SEL_SRC, 'dayState'),
    sliceFn(SEL_SRC, 'reduceClick'),
    sliceFn(SEL_SRC, 'pillPresentation'),
    sliceFn(SEL_SRC, 'applyPillState'),
    sliceFn(SEL_SRC, 'isRetryablePriceStatus'),
    sliceFn(SEL_SRC, 'shouldRetryAttempt'),
    'return { nightsBetween, minNightsForRange, sameSelection, priceResponseIsStale, isRangeContiguous, evaluateSelection, isBookableDockDate, parseOfferMonth, firstAvailableBungalow, dayState, reduceClick, pillPresentation, applyPillState, isRetryablePriceStatus, shouldRetryAttempt, MIN_NIGHTS, KEY_ORDER };',
  ].join('\n\n');
  return new Function('isOffSeason', body)(isOffSeason);
}

const L = loadLogic();
// A "today" comfortably in the past so past-night guards don't trip the
// in-season August dates used below.
const TODAY = new Date(2026, 0, 1); // Jan 1 2026

// ── nights ──────────────────────────────────────────────────────────────────

test('nightsBetween: hotel convention (Aug 10 → Aug 15 = 5 nights)', () => {
  assert.equal(L.nightsBetween('2026-08-10', '2026-08-15'), 5);
});

test('nightsBetween: 6 and 10 nights', () => {
  assert.equal(L.nightsBetween('2026-08-10', '2026-08-16'), 6);
  assert.equal(L.nightsBetween('2026-08-10', '2026-08-20'), 10);
});

test('nightsBetween: reversed order is non-positive', () => {
  assert.ok(L.nightsBetween('2026-08-15', '2026-08-10') <= 0);
});

test('nightsBetween: a missing endpoint is "not a range yet" (0), never throws', () => {
  // A first click sets checkIn with checkOut still null; refreshUI →
  // minNightsForRange → nightsBetween(checkIn, null) must not throw.
  assert.equal(L.nightsBetween('2026-08-10', null), 0);
  assert.equal(L.nightsBetween(null, '2026-08-15'), 0);
  assert.equal(L.nightsBetween(null, null), 0);
  assert.equal(L.nightsBetween('2026-08-10', undefined), 0);
});

test('minNightsForRange: incomplete range (null checkout) → default MIN_NIGHTS, no throw', () => {
  // The real regression: refreshUI computes minNightsForRange on an incomplete
  // selection before evaluateSelection short-circuits it as "incomplete".
  assert.equal(L.minNightsForRange('2026-08-10', null, []), L.MIN_NIGHTS);
});

// ── async /price race guard (pure decision) ──────────────────────────────────

const SNAP = { key: 'B1', checkIn: '2026-08-10', checkOut: '2026-08-15' };

test('sameSelection: matches on key + both endpoints; null-safe', () => {
  assert.equal(L.sameSelection(SNAP, { ...SNAP }), true);
  assert.equal(L.sameSelection(SNAP, { ...SNAP, checkOut: '2026-08-16' }), false);
  assert.equal(L.sameSelection(SNAP, { ...SNAP, key: 'B2' }), false);
  assert.equal(L.sameSelection(null, SNAP), false);
  assert.equal(L.sameSelection(SNAP, null), false);
});

test('priceResponseIsStale: fresh response for the current selection is NOT stale', () => {
  // reqId matches current, live selection === snapshot → paint it.
  assert.equal(L.priceResponseIsStale(SNAP, { ...SNAP }, 3, 3), false);
});

test('priceResponseIsStale: a newer request having fired makes an older one stale', () => {
  // Response captured reqId 2, but priceReqId has advanced to 3 → discard.
  assert.equal(L.priceResponseIsStale(SNAP, { ...SNAP }, 2, 3), true);
});

test('priceResponseIsStale: selection changed since the request → stale (cross-bungalow)', () => {
  // Same reqId, but the guest moved to B2 / a different range before it resolved.
  const live = { key: 'B2', checkIn: '2026-09-01', checkOut: '2026-09-06' };
  assert.equal(L.priceResponseIsStale(live, SNAP, 5, 5), true);
});

test('priceResponseIsStale: selection cleared (deselect) → stale', () => {
  assert.equal(L.priceResponseIsStale(null, SNAP, 4, 4), true);
});

// ── contiguity walk ─────────────────────────────────────────────────────────

test('isRangeContiguous: all-free range is contiguous', () => {
  const unavailable = new Set();
  assert.equal(L.isRangeContiguous('2026-08-10', '2026-08-15', unavailable, TODAY), true);
});

test('isRangeContiguous: a booked interior night breaks it', () => {
  // Jun 4–9 booked; Jun 1 → Jun 11 spans the gap → rejected.
  const unavailable = new Set(['2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08', '2026-06-09']);
  assert.equal(L.isRangeContiguous('2026-06-01', '2026-06-11', unavailable, TODAY), false);
});

test('isRangeContiguous: checkout day itself may be booked (departure, not a night)', () => {
  // Nights Aug 10..14 are free; Aug 15 (checkout) being booked must NOT reject.
  const unavailable = new Set(['2026-08-15']);
  assert.equal(L.isRangeContiguous('2026-08-10', '2026-08-15', unavailable, TODAY), true);
});

test('isRangeContiguous: an off-season night breaks it', () => {
  // Sep 28 → Oct 3 crosses into off-season (Oct) nights.
  const unavailable = new Set();
  assert.equal(L.isRangeContiguous('2026-09-28', '2026-10-03', unavailable, TODAY), false);
});

test('isRangeContiguous: a past night breaks it', () => {
  const today = new Date(2026, 7, 12); // Aug 12
  assert.equal(L.isRangeContiguous('2026-08-10', '2026-08-16', new Set(), today), false);
});

// ── verdict table ────────────────────────────────────────────────────────────

test('evaluateSelection: incomplete when no check-out', () => {
  const v = L.evaluateSelection({ key: 'B1', checkIn: '2026-08-10', checkOut: null }, new Set(), TODAY);
  assert.equal(v.kind, 'incomplete');
});

test('evaluateSelection: valid ≥5-night contiguous range → nights, NO price', () => {
  const v = L.evaluateSelection({ key: 'B1', checkIn: '2026-08-10', checkOut: '2026-08-15' }, new Set(), TODAY);
  assert.equal(v.kind, 'valid');
  assert.equal(v.nights, 5);
  // The price is now fetched from the Worker's /price endpoint; the pure
  // verdict must NOT carry a client-computed price.
  assert.equal('price' in v, false);
});

test('evaluateSelection: 4-night range → tooShort (no price)', () => {
  const v = L.evaluateSelection({ key: 'B1', checkIn: '2026-08-10', checkOut: '2026-08-14' }, new Set(), TODAY);
  assert.equal(v.kind, 'tooShort');
  assert.equal(v.nights, 4);
});

test('evaluateSelection: gap-crossing range → invalid', () => {
  const unavailable = new Set(['2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08', '2026-06-09']);
  const v = L.evaluateSelection({ key: 'B1', checkIn: '2026-06-01', checkOut: '2026-06-11' }, unavailable, TODAY);
  assert.equal(v.kind, 'invalid');
});

// ── firstAvailableBungalow (home-dock deep-link resolver) ────────────────────
// Given the three bungalows' booked-night sets + a candidate range, return the
// first hosting bungalow (B1→B2→B3) or null. Folds in the 5-night minimum that
// the /stay/ calendars enforce but the home dock does not.

const KO = ['B1', 'B2', 'B3'];
const boarded = (b1 = [], b2 = [], b3 = []) =>
  new Map([['B1', new Set(b1)], ['B2', new Set(b2)], ['B3', new Set(b3)]]);

test('firstAvailableBungalow: a per-bungalow minimum (bungalow-only offer) picks the bungalow that allows the stay', () => {
  // 3 nights: only B2 has a 3-night minimum (a B2-only offer) → B2, even though B1 is first and free.
  const minFor = (k) => (k === 'B2' ? 3 : 5);
  assert.equal(L.firstAvailableBungalow(boarded(), '2026-08-10', '2026-08-13', TODAY, KO, minFor), 'B2');
  assert.equal(L.firstAvailableBungalow(boarded(), '2026-08-10', '2026-08-13', TODAY, KO, 5), null);
});

test('firstAvailableBungalow: all three free → B1 (numeric order)', () => {
  const key = L.firstAvailableBungalow(boarded(), '2026-08-10', '2026-08-15', TODAY, KO);
  assert.equal(key, 'B1');
});

test('firstAvailableBungalow: B1+B3 free, B2 booked mid-range → B1 (order)', () => {
  const b2 = ['2026-08-12']; // a night inside the range
  const key = L.firstAvailableBungalow(boarded([], b2, []), '2026-08-10', '2026-08-15', TODAY, KO);
  assert.equal(key, 'B1');
});

test('firstAvailableBungalow: only B2 free (B1+B3 booked mid-range) → B2', () => {
  const booked = ['2026-08-12'];
  const key = L.firstAvailableBungalow(boarded(booked, [], booked), '2026-08-10', '2026-08-15', TODAY, KO);
  assert.equal(key, 'B2');
});

test('firstAvailableBungalow: none free (all booked mid-range) → null', () => {
  const booked = ['2026-08-12'];
  const key = L.firstAvailableBungalow(boarded(booked, booked, booked), '2026-08-10', '2026-08-15', TODAY, KO);
  assert.equal(key, null);
});

test('firstAvailableBungalow: contiguous but <5 nights → null even when all free', () => {
  // Aug 10 → Aug 13 = 3 nights; every bungalow free, but under the minimum.
  const key = L.firstAvailableBungalow(boarded(), '2026-08-10', '2026-08-13', TODAY, KO);
  assert.equal(key, null);
});

test('firstAvailableBungalow: gap-crossing for B1, clean for B2 → B2', () => {
  // B1 has Aug 4–9 booked; range Aug 1 → Aug 11 spans the gap (invalid for B1),
  // B2 is free → B2.
  const b1 = ['2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07', '2026-08-08', '2026-08-09'];
  const key = L.firstAvailableBungalow(boarded(b1, [], []), '2026-08-01', '2026-08-11', TODAY, KO);
  assert.equal(key, 'B2');
});

test('firstAvailableBungalow: checkout day booked is fine (departure, not a night)', () => {
  // Aug 15 (the checkout) booked for B1, nights Aug 10..14 free → still B1.
  const key = L.firstAvailableBungalow(boarded(['2026-08-15'], [], []), '2026-08-10', '2026-08-15', TODAY, KO);
  assert.equal(key, 'B1');
});

test('firstAvailableBungalow: default keyOrder resolves B1→B2→B3', () => {
  // Omit the explicit keyOrder → uses the exported KEY_ORDER default.
  const key = L.firstAvailableBungalow(boarded(['2026-08-12'], [], []), '2026-08-10', '2026-08-15', TODAY);
  assert.equal(key, 'B2');
});

// ── isBookableDockDate (home-dock ?checkin/?checkout gate) ───────────────────
// Pure date-acceptance rule extracted from the DOM handler. TODAY here is Jan 1
// 2026, so the August/September dates below are all comfortably in the future.

test('isBookableDockDate: a real, future, in-season date is accepted', () => {
  const d = L.isBookableDockDate('2026-08-10', TODAY);
  assert.ok(d instanceof Date);
  assert.equal(d.getMonth(), 7); // August (0-indexed)
  assert.equal(d.getDate(), 10);
});

test('isBookableDockDate: wrong shape → null', () => {
  assert.equal(L.isBookableDockDate('nope', TODAY), null);
  assert.equal(L.isBookableDockDate('2026-8-10', TODAY), null); // not zero-padded
  assert.equal(L.isBookableDockDate('', TODAY), null);
  assert.equal(L.isBookableDockDate(null, TODAY), null);
});

test('isBookableDockDate: rolled-over calendar date → null (the 2026-08-32 bug)', () => {
  // parseIso('2026-08-32') rolls to Sep 1 (not NaN). The toIso round-trip must
  // reject it so we never auto-select a date the guest never picked.
  assert.equal(L.isBookableDockDate('2026-08-32', TODAY), null);
  assert.equal(L.isBookableDockDate('2026-13-01', TODAY), null); // month 13 → next year
  assert.equal(L.isBookableDockDate('2026-02-30', TODAY), null); // Feb 30 → March
});

test('isBookableDockDate: past date → null', () => {
  const today = new Date(2026, 7, 15); // Aug 15 2026
  assert.equal(L.isBookableDockDate('2026-08-10', today), null); // before today
  assert.ok(L.isBookableDockDate('2026-08-20', today)); // after today is fine
});

test('isBookableDockDate: off-season date → null', () => {
  assert.equal(L.isBookableDockDate('2026-10-15', TODAY), null); // October = off-season
  assert.equal(L.isBookableDockDate('2026-01-15', TODAY), null); // January = off-season
});

test('isBookableDockDate: checkout on Sep 30 accepted, Oct 1 rejected (season departure rule)', () => {
  // The latest legal departure is Sep 30 — a guest cannot leave on Oct 1 (Oct is
  // off-season). Applied to the checkout endpoint too, by design.
  assert.ok(L.isBookableDockDate('2026-09-30', TODAY)); // last in-season day
  assert.equal(L.isBookableDockDate('2026-10-01', TODAY), null); // first off-season day
});

// ── per-day paint state ───────────────────────────────────────────────────────

test('dayState: endpoints and middle', () => {
  const sel = { key: 'B1', checkIn: '2026-08-10', checkOut: '2026-08-15' };
  assert.equal(L.dayState(sel, '2026-08-10'), 'start');
  assert.equal(L.dayState(sel, '2026-08-15'), 'end');
  assert.equal(L.dayState(sel, '2026-08-12'), 'mid');
  assert.equal(L.dayState(sel, '2026-08-09'), '');
  assert.equal(L.dayState(sel, '2026-08-20'), '');
});

test('dayState: no middle highlight before check-out is chosen', () => {
  const sel = { key: 'B1', checkIn: '2026-08-10', checkOut: null };
  assert.equal(L.dayState(sel, '2026-08-10'), 'start');
  assert.equal(L.dayState(sel, '2026-08-12'), '');
});

// ── gap-crossing 2nd click promotes to a new check-in ────────────────────────
// The click reducer is now an exported pure function — test its transitions
// directly (the previous version could only assert the guard in isolation).

const click = (key, iso, unavailable = new Set(), today = TODAY) => ({ key, iso, unavailable, today });

test('reduceClick: first click → fresh check-in', () => {
  const next = L.reduceClick(null, click('B1', '2026-08-10'));
  assert.deepEqual(next, { key: 'B1', checkIn: '2026-08-10', checkOut: null });
});

test('reduceClick: second later contiguous click → completes range', () => {
  const s1 = L.reduceClick(null, click('B1', '2026-08-10'));
  const s2 = L.reduceClick(s1, click('B1', '2026-08-16'));
  assert.deepEqual(s2, { key: 'B1', checkIn: '2026-08-10', checkOut: '2026-08-16' });
});

test('reduceClick: third click (both set) → resets to a fresh check-in', () => {
  const s2 = { key: 'B1', checkIn: '2026-08-10', checkOut: '2026-08-16' };
  const s3 = L.reduceClick(s2, click('B1', '2026-08-20'));
  assert.deepEqual(s3, { key: 'B1', checkIn: '2026-08-20', checkOut: null });
});

test('reduceClick: clicking a different bungalow clears and re-seeds there', () => {
  const s1 = { key: 'B1', checkIn: '2026-08-10', checkOut: null };
  const s2 = L.reduceClick(s1, click('B2', '2026-08-06'));
  assert.deepEqual(s2, { key: 'B2', checkIn: '2026-08-06', checkOut: null });
});

test('reduceClick: same day re-clicked → re-seed (no zero-night range)', () => {
  const s1 = { key: 'B1', checkIn: '2026-08-10', checkOut: null };
  const s2 = L.reduceClick(s1, click('B1', '2026-08-10'));
  assert.deepEqual(s2, { key: 'B1', checkIn: '2026-08-10', checkOut: null });
});

test('reduceClick: clicking earlier than check-in → that becomes the new check-in', () => {
  const s1 = { key: 'B1', checkIn: '2026-08-10', checkOut: null };
  const s2 = L.reduceClick(s1, click('B1', '2026-08-07'));
  assert.deepEqual(s2, { key: 'B1', checkIn: '2026-08-07', checkOut: null });
});

test('reduceClick: gap-crossing 2nd click → clicked date becomes new check-in', () => {
  // Aug 4–9 booked. Check-in Aug 1, then click Aug 11 → spans the gap → re-seed.
  const unavailable = new Set(['2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07', '2026-08-08', '2026-08-09']);
  const s1 = { key: 'B1', checkIn: '2026-08-01', checkOut: null };
  const s2 = L.reduceClick(s1, click('B1', '2026-08-11', unavailable));
  assert.deepEqual(s2, { key: 'B1', checkIn: '2026-08-11', checkOut: null });
});

// ── G2: a range valid at click time, invalidated once real bookings load ─────
// Guests can select before bookings.json resolves (empty unavailable = all
// contiguous). Once data lands, evaluateSelection must report 'invalid' so the
// UI layer promotes check-out → new check-in and warns (rather than silently
// keeping a now-illegal range).

test('post-load invalidation: contiguous-at-click range → invalid once bookings arrive', () => {
  // At click time the set was empty → range formed.
  const sel = { key: 'B1', checkIn: '2026-08-01', checkOut: '2026-08-11' };
  assert.equal(L.evaluateSelection(sel, new Set(), TODAY).kind, 'valid');
  // Bookings arrive: Aug 4–9 now booked → same range is invalid.
  const loaded = new Set(['2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07', '2026-08-08', '2026-08-09']);
  assert.equal(L.evaluateSelection(sel, loaded, TODAY).kind, 'invalid');
});

// ── pillPresentation: the pill's copy + disabled flag per state ──────────────
// Pure resolver used by the DOM writer (applyPillState) to decide the /stay/
// pill's label and whether it's clickable while POST /price is in flight.

test('pillPresentation: loading → spinner label, disabled (guest waits)', () => {
  assert.deepEqual(L.pillPresentation('loading'), {
    label: 'Pricing your stay…', disabled: true, priced: false,
  });
});

test('minNightsForRange: a bungalow offer lowers the minimum only on that bungalow\'s calendar', () => {
  const offers = [{ ...OFFER_3N, bungalow: 'B2' }];
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', offers, 'B2'), 3);
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', offers, 'B1'), 5);
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', offers), 5, 'no calendar given → only Any offers count');
});

test('minNightsForRange: a fixed-dates offer allows exactly its own dates', () => {
  const easter = { bungalow: 'Any', fixedDates: true, startDate: '2027-04-30', endDate: '2027-05-04', nights: 4, minNights: null };
  assert.equal(L.minNightsForRange('2027-04-30', '2027-05-04', [easter], 'B1'), 4);
  assert.equal(L.minNightsForRange('2027-05-01', '2027-05-04', [easter], 'B1'), 5, 'not the exact dates');
});

test('pillPresentation: a total with cents shows two decimals (472.5 → "472.50€")', () => {
  assert.equal(L.pillPresentation('priced', 472.5, 5).label, 'Stay with us for 5 nights, only for 472.50€');
});

test('pillPresentation: priced → "…for N nights, only for X€", enabled, priced', () => {
  assert.deepEqual(L.pillPresentation('priced', 375, 6), {
    label: 'Stay with us for 6 nights, only for 375€', disabled: false, priced: true,
  });
});

test('pillPresentation: priced with nights === 1 → singular "night" (offer can lower the min below 5)', () => {
  // An offer can lower the booking minimum to 1 night, so a 1-night priced
  // stay is reachable and must read "1 night", not "1 nights".
  assert.deepEqual(L.pillPresentation('priced', 90, 1), {
    label: 'Stay with us for 1 night, only for 90€', disabled: false, priced: true,
  });
});

test('pillPresentation: fallback → neutral clickable label, not priced', () => {
  assert.deepEqual(L.pillPresentation('fallback'), {
    label: 'Continue to enquire', disabled: false, priced: false,
  });
});

test('pillPresentation: priced with a non-finite/absent total degrades to fallback copy', () => {
  // A "priced" state that somehow lacks a real number must NOT render "…for X€"
  // with a blank/NaN — it falls through to the neutral clickable label, and is
  // NOT marked priced (so the href won't append ?price). Nights is valid here so
  // only the bad total triggers the degrade.
  for (const bad of [undefined, NaN, Infinity, '375', null]) {
    assert.deepEqual(L.pillPresentation('priced', bad, 6), {
      label: 'Continue to enquire', disabled: false, priced: false,
    });
  }
});

test('pillPresentation: priced with a non-positive/absent nights degrades to fallback copy', () => {
  // Mirror of the total guard: a "priced" state with a missing/zero/negative/
  // non-finite nights count must NOT render "for NaN nights" — it degrades to
  // the neutral clickable fallback, not marked priced.
  for (const bad of [undefined, NaN, 0, -1, Infinity, '6', null]) {
    assert.deepEqual(L.pillPresentation('priced', 375, bad), {
      label: 'Continue to enquire', disabled: false, priced: false,
    });
  }
});

test('pillPresentation: unknown state → safe clickable fallback', () => {
  assert.deepEqual(L.pillPresentation('bogus'), {
    label: 'Continue to enquire', disabled: false, priced: false,
  });
});

// ── applyPillState: the DOM writer (class / aria / spinner / href contract) ──
// applyPillState is sliced as a plain function; it uses `document.createElement`
// + `document.createTextNode` (loading branch only) and an injected enquiryHref.
// We give it a minimal fake pill + a tiny globalThis.document stub — no jsdom,
// matching the repo's zero-dependency test convention. This locks the exact
// class/aria/href contract the CSS (.stay-select__pill--loading / .stay-select__
// spinner) depends on, which the pure pillPresentation test can't cover.

function makePill() {
  const attrs = {};
  const classes = new Set();
  const children = [];
  return {
    _attrs: attrs, _children: children,
    href: undefined,
    textContent: '',
    set innerHTML(v) { if (v === '') children.length = 0; },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => { attrs[k] = v; },
    removeAttribute: (k) => { delete attrs[k]; },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    appendChild: (n) => children.push(n),
    hasClass: (c) => classes.has(c),
  };
}

// Minimal document stub for the spinner span + text node the loading branch
// builds. Installed per-test (not at module scope) so it's present when the
// test BODY runs, and torn down after — Node runs test bodies after full module
// evaluation, so a module-level install+restore would restore before any body.
function withDocumentStub(run) {
  const orig = globalThis.document;
  globalThis.document = {
    createElement: () => {
      const a = {};
      return { className: '', setAttribute: (k, v) => { a[k] = v; }, getAttribute: (k) => a[k] ?? null };
    },
    createTextNode: (t) => ({ _text: t }),
  };
  try { run(); } finally { globalThis.document = orig; }
}

// A stub enquiryHref matching the real one's shape: appends &price only when a
// finite positive number is passed.
const stubHref = (snap, price) => {
  const base = `../enquiries/?checkin=${snap.checkIn}&checkout=${snap.checkOut}`;
  return (typeof price === 'number' && Number.isFinite(price) && price > 0)
    ? `${base}&price=${price}` : base;
};
const SNAPSHOT = { key: 'B1', checkIn: '2026-08-10', checkOut: '2026-08-15' };

test('applyPillState loading: --loading class, aria-disabled/busy, spinner span, NO href', () => {
  withDocumentStub(() => {
    const pill = makePill();
    pill.href = '../enquiries/?stale'; // ensure a prior href is cleared
    L.applyPillState(pill, 'loading', SNAPSHOT, undefined, stubHref);
    assert.equal(pill.hasClass('stay-select__pill--loading'), true);
    assert.equal(pill.getAttribute('aria-disabled'), 'true');
    assert.equal(pill.getAttribute('aria-busy'), 'true');
    assert.equal('href' in pill._attrs, false); // href attribute removed
    // One spinner span + one text node child.
    const spinner = pill._children.find((c) => c.className === 'stay-select__spinner');
    assert.ok(spinner, 'spinner span appended');
    assert.equal(spinner.getAttribute('aria-hidden'), 'true');
    assert.ok(pill._children.some((c) => c._text === 'Pricing your stay…'), 'label text node appended');
  });
});

test('applyPillState priced: enabled, "…for N nights, only for X€", href carries ?price', () => {
  const pill = makePill();
  // Pre-set the loading flags to confirm they get cleared.
  pill.classList.add('stay-select__pill--loading');
  pill.setAttribute('aria-disabled', 'true');
  pill.setAttribute('aria-busy', 'true');
  L.applyPillState(pill, 'priced', SNAPSHOT, 375, 6, stubHref);
  assert.equal(pill.hasClass('stay-select__pill--loading'), false);
  assert.equal(pill.getAttribute('aria-disabled'), null);
  assert.equal(pill.getAttribute('aria-busy'), null);
  assert.equal(pill.textContent, 'Stay with us for 6 nights, only for 375€');
  assert.match(pill.href, /&price=375\b/);
});

test('applyPillState fallback: enabled, "Continue to enquire", href WITHOUT ?price', () => {
  const pill = makePill();
  L.applyPillState(pill, 'fallback', SNAPSHOT, undefined, undefined, stubHref);
  assert.equal(pill.hasClass('stay-select__pill--loading'), false);
  assert.equal(pill.getAttribute('aria-disabled'), null);
  assert.equal(pill.textContent, 'Continue to enquire');
  assert.ok(pill.href && !/price=/.test(pill.href), `href has no price: ${pill.href}`);
});

test('applyPillState priced with a non-finite total: degrades to fallback, no ?price', () => {
  const pill = makePill();
  L.applyPillState(pill, 'priced', SNAPSHOT, NaN, 6, stubHref);
  assert.equal(pill.textContent, 'Continue to enquire');
  assert.ok(!/price=/.test(pill.href), `no NaN price leaked: ${pill.href}`);
});

// ── isRetryablePriceStatus: only 5xx is a transient /price failure ───────────

test('isRetryablePriceStatus: 5xx → retryable', () => {
  for (const s of [500, 502, 503, 599]) {
    assert.equal(L.isRetryablePriceStatus(s), true, `${s} should retry`);
  }
});

test('isRetryablePriceStatus: 4xx / 2xx / bogus → NOT retryable', () => {
  for (const s of [200, 400, 404, 415, 429, 300, 600, 0, undefined, null, '502']) {
    assert.equal(L.isRetryablePriceStatus(s), false, `${s} should NOT retry`);
  }
});

// ── shouldRetryAttempt: the 1-based attempt-count / give-up decision ─────────

test('shouldRetryAttempt: with max 3, retries after attempts 1 and 2, gives up at 3', () => {
  assert.equal(L.shouldRetryAttempt(1, 3), true);  // → schedule attempt 2
  assert.equal(L.shouldRetryAttempt(2, 3), true);  // → schedule attempt 3
  assert.equal(L.shouldRetryAttempt(3, 3), false); // 3 fetches done → give up, no 4th
});

test('shouldRetryAttempt: max 1 = no retries at all (single attempt)', () => {
  assert.equal(L.shouldRetryAttempt(1, 1), false);
});

// ── parseOfferMonth: the ?offerMonth=YYYY-MM scroll-hint parser ──────────────

test('parseOfferMonth: valid YYYY-MM → 1st of that month', () => {
  const d = L.parseOfferMonth('2026-09');
  assert.ok(d instanceof Date);
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 8); // September = 8 (0-indexed)
  assert.equal(d.getDate(), 1);
});

test('parseOfferMonth: month 01 and 12 accepted', () => {
  assert.equal(L.parseOfferMonth('2027-01').getMonth(), 0);
  assert.equal(L.parseOfferMonth('2027-12').getMonth(), 11);
});

test('parseOfferMonth: junk / out-of-range / wrong shape → null', () => {
  for (const bad of ['2026-13', '2026-00', '2026-9', '2026/09', 'garbage', '', '2026-09-10', null, undefined, 202609]) {
    assert.equal(L.parseOfferMonth(bad), null, `${bad} should be null`);
  }
});

test('parseOfferMonth: 2-digit year (JS 1900-mapping trap) → null', () => {
  // `new Date(50, 5, 1)` maps year 50 → 1950; the rolled-over guard must reject
  // "0050-06" (and friends) rather than silently return a 1950 date.
  for (const bad of ['0050-06', '0001-01', '0000-01', '0099-12']) {
    assert.equal(L.parseOfferMonth(bad), null, `${bad} should be null`);
  }
});

// ── minNightsForRange (offer-lowered minimum) ────────────────────────────────
//
// An any-dates offer whose window holds at least its minNights of the range
// lowers the required minimum for that range; else the default 5. Mirrors the
// Worker's pricing gate (offer nights >= Min nights).

const OFFER_3N = { bungalow: 'Any', fixedDates: false, startDate: '2026-09-10', endDate: '2026-09-20', minNights: 3 };

test('minNightsForRange: no offers → default MIN_NIGHTS (5)', () => {
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', []), 5);
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', null), 5);
});

test('minNightsForRange: 3-night range fully inside a 3-night offer window → 3', () => {
  // 12→15 Sep = 3 nights, all inside 10–20 Sep, offer min 3 → qualifies → 3.
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', [OFFER_3N]), 3);
});

test('minNightsForRange: 3-night range OUTSIDE any offer window → stays 5', () => {
  // Aug has no offer → default floor.
  assert.equal(L.minNightsForRange('2026-08-01', '2026-08-04', [OFFER_3N]), 5);
});

test('minNightsForRange: range only partially overlapping the window (in-window < min) → stays 5', () => {
  // 8→11 Sep: only 10–11 Sep is in-window = 1 night < offer min 3 → does NOT
  // qualify → default 5 (matches server inWindow>=minToBook).
  assert.equal(L.minNightsForRange('2026-09-08', '2026-09-11', [OFFER_3N]), 5);
});

test('minNightsForRange: multiple offers → the lowest qualifying minimum wins', () => {
  const offers = [
    { startDate: '2026-09-10', endDate: '2026-09-20', minNights: 4 },
    { startDate: '2026-09-10', endDate: '2026-09-20', minNights: 3 },
  ];
  // 12→15 = 3 in-window nights: qualifies for the min-3 offer (>=3) but NOT the
  // min-4 offer (3 < 4) → 3.
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', offers), 3);
});

test('minNightsForRange: offer min ABOVE 5 does not raise the floor (never exceeds default)', () => {
  const offers = [{ startDate: '2026-09-10', endDate: '2026-09-20', minNights: 7 }];
  // A 6-night in-window range doesn't meet the 7-night offer min, and we never
  // raise above the default 5 → stays 5 (offers only ever LOWER the floor).
  assert.equal(L.minNightsForRange('2026-09-11', '2026-09-17', offers), 5);
});

test('minNightsForRange: ignores malformed offers (missing/NaN min or dates)', () => {
  const offers = [
    { startDate: '2026-09-10', endDate: '2026-09-20' },           // no min
    { startDate: 'nope', endDate: '2026-09-20', minNights: 3 }, // bad date
    { minNights: 3 },                                          // no dates
  ];
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', offers), 5);
});

test('evaluateSelection: 3-night range is VALID when minNights lowered to 3', () => {
  const v = L.evaluateSelection(
    { key: 'B1', checkIn: '2026-09-12', checkOut: '2026-09-15' },
    new Set(), TODAY, 3,
  );
  assert.equal(v.kind, 'valid');
  assert.equal(v.nights, 3);
  assert.equal(v.minNights, 3);
});

test('evaluateSelection: 3-night range still tooShort at default minNights (5)', () => {
  const v = L.evaluateSelection(
    { key: 'B1', checkIn: '2026-09-12', checkOut: '2026-09-15' },
    new Set(), TODAY,
  );
  assert.equal(v.kind, 'tooShort');
  assert.equal(v.minNights, 5);
});

test('firstAvailableBungalow: 3-night range auto-selects when minNights=3', () => {
  const map = new Map([['B1', new Set()], ['B2', new Set()], ['B3', new Set()]]);
  // Default min (5) → null; lowered min (3) → B1.
  assert.equal(L.firstAvailableBungalow(map, '2026-09-12', '2026-09-15', TODAY), null);
  assert.equal(L.firstAvailableBungalow(map, '2026-09-12', '2026-09-15', TODAY, L.KEY_ORDER, 3), 'B1');
});

// ── minNightsForRange: boundary cases (lock the exclusive-end server mirror) ──
// These mirror worker/__tests__/pricing.test.mjs's window-boundary cases, so a
// future overlap-math regression that diverges from the server is caught here.

test('minNightsForRange: range extending PAST the window end (in-window < min) → stays 5', () => {
  // Offer 10–20 Sep, min 3. Range 18→24 Sep = nights 18,19 in-window (2) +
  // 20,21,22,23 outside. 2 < 3 → does NOT qualify → default 5. (A bug that
  // counted the OUTSIDE nights toward the gate would wrongly return 3.)
  assert.equal(L.minNightsForRange('2026-09-18', '2026-09-24', [OFFER_3N]), 5);
});

test('minNightsForRange: range STARTING before the window start (in-window < min) → stays 5', () => {
  // Range 6→11 Sep vs window 10–20: only night 10 is in-window (1) < 3 → 5.
  assert.equal(L.minNightsForRange('2026-09-06', '2026-09-11', [OFFER_3N]), 5);
});

test('minNightsForRange: exact-boundary — checkout ON endDate counts endDate-1 as the last in-window night', () => {
  // Window 10–20 Sep (endDate EXCLUSIVE, so last in-window night is Sep 19).
  // Range 17→20 Sep = nights 17,18,19 = 3 in-window (Sep 20 is checkout, NOT a
  // night) → exactly meets min 3 → qualifies → 3. This pins the exclusive-end
  // convention: an inclusive-end bug would count Sep 20 too and still pass here,
  // so pair it with the next assertion.
  assert.equal(L.minNightsForRange('2026-09-17', '2026-09-20', [OFFER_3N]), 3);
  // Range 18→20 = nights 18,19 = 2 in-window < 3 → stays 5 (an inclusive-end
  // bug would count Sep 20 as a 3rd in-window night and wrongly return 3).
  assert.equal(L.minNightsForRange('2026-09-18', '2026-09-20', [OFFER_3N]), 5);
});

test('minNightsForRange: reversed offer window (startDate > endDate) never lowers the floor', () => {
  const bad = { startDate: '2026-09-20', endDate: '2026-09-10', minNights: 3 };
  assert.equal(L.minNightsForRange('2026-09-12', '2026-09-15', [bad]), 5);
});
