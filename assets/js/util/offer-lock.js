// Fixed-dates offer lock for the enquiry form (used by enquiry.js). Pure /
// DOM-light so it can be unit-tested in Node with a fake flatpickr instance.
//
// A fixed-dates offer's "Take the offer" link carries ?fixed=1, the offer's
// dates, its price and ?offerBungalow=Any|B1|B2|B3. The offer only holds for
// EXACTLY those dates, so:
//   - both dates accepted by the form → lock the pickers to them, keep the
//     offer price and bungalow, show the offer note;
//   - either date rejected (past, off-season, junk) → NOT an offer enquiry:
//     no lock, and the offer price / bungalow are dropped, so they can never
//     be recorded against other dates.

const BUNGALOW_RE = /^(Any|B[123])$/;

/**
 * @param {URLSearchParams} params
 * @param {boolean} datesOk  both ?checkin and ?checkout were accepted
 * @returns {{ fixed:boolean, locked:boolean, offerBungalow:string }}
 *   fixed: the link came from a fixed-dates offer; locked: apply the lock;
 *   offerBungalow: 'Any'|'B1'|'B2'|'B3' when locked, else ''.
 */
export function fixedOfferState(params, datesOk) {
  const fixed = params.get('fixed') === '1';
  if (!fixed || !datesOk) return { fixed, locked: false, offerBungalow: '' };
  const b = params.get('offerBungalow');
  return { fixed, locked: true, offerBungalow: BUNGALOW_RE.test(b || '') ? b : 'Any' };
}

/**
 * Pin a flatpickr instance to its selected date: min = max = that date, so
 * even if the calendar is opened (e.g. Enter on the input) no other day can be
 * picked, and stop it opening on click. The input stays enabled (readOnly) so
 * its value is still submitted. The previous limits are kept for unlockPicker.
 */
export function lockPicker(fp) {
  const d = fp.selectedDates[0];
  if (!d) return;
  fp._offerLockSaved = { minDate: fp.config.minDate, maxDate: fp.config.maxDate };
  fp.set({ minDate: d, maxDate: d, clickOpens: false });
  fp.input.readOnly = true;
  fp.input.setAttribute('aria-readonly', 'true');
  fp.input.classList.add('is-locked');
}

/** Undo lockPicker (no-op if the picker was never locked). */
export function unlockPicker(fp) {
  const saved = fp._offerLockSaved;
  if (!saved) return;
  fp.set({ minDate: saved.minDate, maxDate: saved.maxDate, clickOpens: true });
  fp.input.readOnly = false;
  fp.input.removeAttribute('aria-readonly');
  fp.input.classList.remove('is-locked');
  delete fp._offerLockSaved;
}
