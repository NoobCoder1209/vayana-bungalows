import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixedOfferState, lockPicker, unlockPicker } from '../util/offer-lock.js';

const P = (q) => new URLSearchParams(q);

test('fixed offer with both dates accepted → locked, bungalow kept', () => {
  assert.deepEqual(fixedOfferState(P('fixed=1&offerBungalow=B2'), true), { fixed: true, locked: true, offerBungalow: 'B2' });
  assert.deepEqual(fixedOfferState(P('fixed=1&offerBungalow=Any'), true), { fixed: true, locked: true, offerBungalow: 'Any' });
  assert.equal(fixedOfferState(P('fixed=1&offerBungalow=Lemon'), true).offerBungalow, 'Any', 'junk → Any');
});

test('fixed offer with a rejected date → NOT locked and no bungalow (caller drops the price)', () => {
  assert.deepEqual(fixedOfferState(P('fixed=1&offerBungalow=B2'), false), { fixed: true, locked: false, offerBungalow: '' });
});

test('not a fixed offer → nothing to do', () => {
  assert.deepEqual(fixedOfferState(P('checkin=2027-07-01&offerBungalow=B2'), true), { fixed: false, locked: false, offerBungalow: '' });
});

// Fake flatpickr instance: the surface lockPicker/unlockPicker use.
function fakeFp(date) {
  const classes = new Set();
  const attrs = {};
  return {
    selectedDates: date ? [date] : [],
    config: { minDate: 'today', maxDate: 'max', clickOpens: true },
    set(obj) { Object.assign(this.config, obj); },
    input: {
      readOnly: false,
      setAttribute(k, v) { attrs[k] = v; }, removeAttribute(k) { delete attrs[k]; }, _attrs: attrs,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    },
  };
}

test('lockPicker pins min = max = the selected date (Enter-opened calendar allows nothing else) and stops click-open', () => {
  const d = new Date(2027, 6, 1);
  const fp = fakeFp(d);
  lockPicker(fp);
  assert.equal(fp.config.minDate, d);
  assert.equal(fp.config.maxDate, d);
  assert.equal(fp.config.clickOpens, false);
  assert.equal(fp.input.readOnly, true, 'readOnly, not disabled, so the value is still submitted');
  assert.equal(fp.input._attrs['aria-readonly'], 'true');
  assert.ok(fp.input.classList.contains('is-locked'));
});

test('unlockPicker restores the previous limits and clears the lock state', () => {
  const fp = fakeFp(new Date(2027, 6, 1));
  lockPicker(fp);
  unlockPicker(fp);
  assert.equal(fp.config.minDate, 'today');
  assert.equal(fp.config.maxDate, 'max');
  assert.equal(fp.config.clickOpens, true);
  assert.equal(fp.input.readOnly, false);
  assert.equal(fp.input._attrs['aria-readonly'], undefined);
  assert.equal(fp.input.classList.contains('is-locked'), false);
});

test('lock/unlock are safe no-ops when there is nothing to lock or undo', () => {
  const empty = fakeFp(null);
  lockPicker(empty);
  assert.equal(empty.config.minDate, 'today');
  const never = fakeFp(new Date());
  unlockPicker(never);
  assert.equal(never.config.clickOpens, true);
});
