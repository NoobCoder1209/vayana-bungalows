// Pure pricing engine — no I/O, no DOM, no network. Unit-tested in isolation
// (worker/__tests__/pricing.test.mjs). All money math lives here so the Worker
// routes stay thin and the formulas never ship to the browser.
//
// Night convention: a "night" is a date slept. A stay checkin..checkout covers
// the nights checkin, checkin+1, …, checkout-1 (checkout day is not a night).
// An offer window startDate..endDate is the same: nights startDate..endDate-1
// ("Stay to" in the sheet is the check-out day).
//
// Regular prices come from the seasonal bands (Prices & Targets). Offers
// (Website offers tab) discount only the stay's OFFER NIGHTS — the nights inside
// the window; any other night is charged at its regular price:
//   % off            each offer night × (1 − amount/100)
//   € off per night  each offer night − amount (floored at €0 per night)
//   € off the stay   offer nights total − amount, once (floored at €0)
//   Free nights      the `amount` cheapest offer nights are free, once per stay
// Totals are rounded to cents.

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

// Parse an ISO 'YYYY-MM-DD' to a UTC day-count (ms/day since epoch), or null.
// UTC-based so night counting is DST-immune. Round-trip validated so an
// impossible date like 2026-02-30 (which Date would roll over) is rejected.
function isoToDayNumber(iso) {
  if (typeof iso !== 'string' || !ISO_RE.test(iso)) return null;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  if (d.toISOString().slice(0, 10) !== iso) return null; // reject rolled-over dates
  return Math.round(ms / 86400000);
}

// Round a money amount to whole cents, killing binary-float dust like
// 669.9999999999999 → 670. Applied to every mechanism's final total so the
// value that reaches display/compare/enquiry is clean. (Orthogonal to the
// DiscountTotal "no clamp" rule — this only fixes float hygiene, not sign.)
function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Parse a booking's two ISO dates into UTC day-numbers, requiring a positive
 * night span (checkout strictly after checkin). Shared by the functions that
 * price/count a whole stay so the "parse + reject non-positive" contract lives
 * in one place. @returns {{ci:number, co:number} | null}
 */
function parseNightSpan(checkin, checkout) {
  const ci = isoToDayNumber(checkin);
  const co = isoToDayNumber(checkout);
  if (ci === null || co === null || co <= ci) return null;
  return { ci, co };
}

// Month/day ordinal (MM*100 + DD) of an ISO date, or null. Used to match a
// booked night against a rate band IGNORING the year — the sheet's bands are a
// per-season template (Apr–Sep) that applies to any booking year. All bands sit
// within one calendar year (no band wraps Dec→Jan), so a plain numeric compare
// on the ordinal is a correct "is this day within [start,end]" test.
function isoMonthDay(iso) {
  if (typeof iso !== 'string' || !ISO_RE.test(iso)) return null;
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return m * 100 + d;
}

/**
 * Each night of a stay with its seasonal rate: [{ iso, rate }], or null when the
 * dates are bad/non-positive or any night falls in no band (never guessed).
 * Band End is INCLUSIVE; matching ignores the year; first matching band wins.
 */
function nightlyRates(checkin, checkout, bands) {
  const span = parseNightSpan(checkin, checkout);
  if (!span || !Array.isArray(bands) || bands.length === 0) return null;
  const ranges = [];
  for (const b of bands) {
    const s = isoMonthDay(b?.startISO);
    const e = isoMonthDay(b?.endISO);
    if (s === null || e === null || typeof b.rate !== 'number' || !Number.isFinite(b.rate)) continue;
    ranges.push({ s, e, rate: b.rate });
  }
  const nights = [];
  for (let day = span.ci; day < span.co; day += 1) {
    const iso = new Date(day * 86400000).toISOString().slice(0, 10);
    const md = isoMonthDay(iso);
    const band = ranges.find((r) => r.s <= md && md <= r.e);
    if (!band) return null;
    nights.push({ iso, rate: band.rate });
  }
  return nights;
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/**
 * Standard (no-offer) price for a stay: each booked night (checkin..checkout-1)
 * is charged at the seasonal band whose date range covers that night's
 * month/day. Band End is INCLUSIVE (the last night charged). Matching ignores
 * the year (bands are a template), first matching band wins. The total is the
 * sum across all nights, rounded to cents.
 * @param {string} checkin  ISO 'YYYY-MM-DD'
 * @param {string} checkout ISO 'YYYY-MM-DD'
 * @param {Array<{startISO,endISO,rate}>} bands
 * @returns {{ total:number } | null}  null if dates are bad/non-positive OR any
 *   booked night falls in no band (caller should 400 — never guess a price).
 */
export function standardPrice(checkin, checkout, bands) {
  const nights = nightlyRates(checkin, checkout, bands);
  if (!nights) return null;
  return { total: round2(sum(nights.map((n) => n.rate))) };
}

// Number of the stay's nights inside the offer window [startDate, endDate).
// ISO strings compare in date order.
function offerNightCount(offer, checkin, checkout) {
  const span = parseNightSpan(checkin, checkout);
  const win = parseNightSpan(offer?.startDate, offer?.endDate);
  if (!span || !win) return 0;
  return Math.max(0, Math.min(span.co, win.co) - Math.max(span.ci, win.ci));
}

/**
 * Does this offer apply to this stay in this bungalow?
 *  - Bungalow: 'Any' applies to every bungalow (and when none is given);
 *    'B1'|'B2'|'B3' only to that one.
 *  - Fixed dates: the stay must be EXACTLY the offer's dates.
 *  - Any dates: at least `minNights` of the stay's nights inside the window.
 * @param {string|null} bungalow  'B1'|'B2'|'B3' or null
 */
export function offerApplies(offer, checkin, checkout, bungalow) {
  if (!offer || !parseNightSpan(checkin, checkout)) return false;
  if (offer.bungalow !== 'Any' && offer.bungalow !== bungalow) return false;
  if (offer.fixedDates) return checkin === offer.startDate && checkout === offer.endDate;
  const k = offer.minNights;
  return Number.isInteger(k) && k >= 1 && offerNightCount(offer, checkin, checkout) >= k;
}

/**
 * Price a stay under an offer (assumes offerApplies). Offer nights get the deal,
 * other nights their regular rate. @returns {{ total:number } | null} null when
 * any night can't be priced or the deal is unknown.
 */
export function priceWithOffer(offer, checkin, checkout, bands) {
  const nights = nightlyRates(checkin, checkout, bands);
  if (!nights || !offer) return null;
  const inWin = (iso) => offer.startDate <= iso && iso < offer.endDate;
  const offerRates = nights.filter((n) => inWin(n.iso)).map((n) => n.rate);
  const regular = sum(nights.filter((n) => !inWin(n.iso)).map((n) => n.rate));
  const a = offer.amount;
  if (typeof a !== 'number' || !Number.isFinite(a) || a <= 0) return null;
  let offerPart;
  switch (offer.deal) {
    case '% off':
      offerPart = sum(offerRates) * (1 - a / 100);
      break;
    case '€ off per night':
      offerPart = sum(offerRates.map((r) => Math.max(0, r - a)));
      break;
    case '€ off the stay':
      offerPart = Math.max(0, sum(offerRates) - a);
      break;
    case 'Free nights': {
      const sorted = [...offerRates].sort((x, y) => x - y);
      offerPart = sum(sorted.slice(Math.min(sorted.length, Math.floor(a))));
      break;
    }
    default:
      return null;
  }
  return { total: round2(Math.max(0, offerPart) + regular) };
}

/**
 * The price for a stay: the FIRST offer (sheet order) that applies wins —
 * offers never combine; otherwise the regular price.
 * @returns {{ total:number, applied:boolean, offer:object|null } | null}
 *   null when the stay can't be priced at all.
 */
export function bestPrice(offers, checkin, checkout, bands, bungalow) {
  for (const o of Array.isArray(offers) ? offers : []) {
    if (!offerApplies(o, checkin, checkout, bungalow)) continue;
    const r = priceWithOffer(o, checkin, checkout, bands);
    if (r) return { total: r.total, applied: true, offer: o };
  }
  const std = standardPrice(checkin, checkout, bands);
  return std ? { total: std.total, applied: false, offer: null } : null;
}
