// Offer detail modal — opened from the home-page offer cards' CTA.
//
// Shows the offer's dates, prices, deal and terms. The terms are built from
// the offer's own fields (fixed dates vs any dates, bungalow) — the templates
// are localized at build time on the [data-offers] container and the modal's
// rule items (there is no runtime dict). The bottom "Take the offer" link:
//   - fixed dates → the enquiry form, dates pre-filled and locked, with the
//     offer price and the offer's bungalow (Any / B1–B3);
//   - any dates   → /stay/ paged to the offer's month (?offerMonth=YYYY-MM;
//     the current month once the offer has started),
//     scrolled to the offer's bungalow when it names one (?offerBungalow=B2),
//     so the guest picks their own dates on the live calendars.
//
// Reuses the .modal pattern (sections.css) and the focus-trap / Escape /
// focus-restore conventions from enquiry.js.

import {
  offerTitle, offerBadge, offerDealLine, offerKindLine,
  offerPrices, bungalowName, fill, nightsWord,
} from './offers.js';
import { formatOfferDates, formatOfferDate } from './util/offer-dates.js';
import { currentLocale, isDefaultLocale } from './util/current-locale.js';

// Remember what was focused before opening so we can restore it on close.
let lastFocusBeforeModal = null;

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const BUNGALOW_NUM = { B1: '1', B2: '2', B3: '3' };

/**
 * The locale-aware link "Take the offer" points at (see the header comment).
 * Mirrors booking.js's BASE_URL + localePrefix pattern so it works from any
 * page depth and keeps a /bg/ visitor in Bulgarian. Exported for unit testing.
 */
export function buildOfferUrl(offer) {
  // import.meta.env is a Vite build-time value; guard so `node --test` (which
  // has no import.meta.env) falls back to the dev base '/'.
  const base = (import.meta.env && import.meta.env.BASE_URL) || '/';
  const localePrefix = isDefaultLocale() ? '' : `${currentLocale()}/`;
  const o = offer || {};
  const specific = Object.prototype.hasOwnProperty.call(BUNGALOW_NUM, o.bungalow);

  if (o.fixedDates && ISO_RE.test(o.startDate || '') && ISO_RE.test(o.endDate || '')) {
    const url = new URL(`${base}${localePrefix}enquiries/`, window.location.origin);
    url.searchParams.set('checkin', o.startDate);
    url.searchParams.set('checkout', o.endDate);
    url.searchParams.set('fixed', '1');
    url.searchParams.set('offerBungalow', specific ? o.bungalow : 'Any');
    if (specific) url.searchParams.set('bungalow', BUNGALOW_NUM[o.bungalow]);
    if (typeof o.offerPrice === 'number' && Number.isFinite(o.offerPrice) && o.offerPrice >= 0) {
      url.searchParams.set('price', String(o.offerPrice));
    }
    return url.toString();
  }

  const url = new URL(`${base}${localePrefix}stay/`, window.location.origin);
  // The month the card's example stay starts in: today's once the offer has
  // started (fromDate from the Worker), else the offer's first month.
  const first = ISO_RE.test(o.fromDate || '') ? o.fromDate : o.startDate;
  if (ISO_RE.test(first || '')) url.searchParams.set('offerMonth', first.slice(0, 7));
  if (specific) url.searchParams.set('offerBungalow', o.bungalow);
  return url.toString();
}

// Show/hide a [data-offer-slot] element and set its text in one step.
function setSlot(modal, name, text) {
  const el = modal.querySelector(`[data-offer-slot="${name}"]`);
  if (!el) return;
  if (text) {
    el.textContent = text;
    el.removeAttribute('hidden');
  } else {
    el.textContent = '';
    el.hidden = true;
  }
}

function openModal(modal) {
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  // Focus the explicit close button — the first [data-modal-close] is the
  // backdrop <div> (not focusable). Same convention as the other modals.
  const focusable = modal.querySelector('.modal__close')
    || modal.querySelector('button[data-modal-close]')
    || modal.querySelector('.btn');
  focusable?.focus();
}

function closeModal(modal) {
  modal.hidden = true;
  document.body.style.overflow = '';
  if (lastFocusBeforeModal && typeof lastFocusBeforeModal.focus === 'function'
      && document.contains(lastFocusBeforeModal)) {
    lastFocusBeforeModal.focus();
  }
}

/**
 * Populate and open the offer detail modal for one offer object.
 * offer: the public /offers shape — { titleBg, titleEn, bungalow, startDate,
 *          endDate, fixedDates, minNights, nights, deal, amount, listPrice,
 *          offerPrice, saving }.
 * triggerEl: the card CTA button that opened it (for focus restore).
 */
export function openOfferModal(offer, triggerEl) {
  const modal = document.getElementById('offer-modal');
  if (!modal || !offer) return;
  lastFocusBeforeModal = triggerEl || document.activeElement;

  // Card templates live on the [data-offers] container; the modal's own rule
  // templates on its rule items. Both fall back to English.
  const ds = document.querySelector('[data-offers]')?.dataset || {};
  const locale = currentLocale();
  const prices = offerPrices(offer, ds, locale);

  setSlot(modal, 'dates', formatOfferDates(offer, locale));
  setSlot(modal, 'title', offerTitle(offer, locale));
  setSlot(modal, 'badge', offerBadge(offer, ds, locale));
  setSlot(modal, 'struck', prices.struck);
  setSlot(modal, 'hero', prices.hero);
  setSlot(modal, 'save', prices.save);
  setSlot(modal, 'nights', offerDealLine(offer, ds, locale));
  setSlot(modal, 'message', offerKindLine(offer, ds));

  // Terms that depend on the offer: its dates rule, and the bungalow rule.
  const vars = {
    from: formatOfferDate(offer.startDate, locale),
    to: formatOfferDate(offer.endDate, locale),
    nights: offer.nights,
    nights_word: nightsWord(offer.nights, ds),
    min: offer.minNights,
    min_word: nightsWord(offer.minNights, ds),
  };
  const datesRule = modal.querySelector('[data-offer-slot="rule-dates"]');
  if (datesRule) {
    const tmpl = offer.fixedDates
      ? (datesRule.dataset.fixedTmpl || "Only for {from} – {to} ({nights} {nights_word}). These dates can't be changed.")
      : (datesRule.dataset.anyTmpl || 'Stay any time between {from} and {to}, minimum {min} {min_word} in that period. Nights outside it are charged at the regular price.');
    datesRule.textContent = fill(tmpl, vars);
  }
  const bungalowRule = modal.querySelector('[data-offer-slot="rule-bungalow"]');
  if (bungalowRule) {
    if (offer.bungalow && offer.bungalow !== 'Any') {
      bungalowRule.textContent = fill(bungalowRule.dataset.tmpl || 'Valid for the {name} bungalow only.',
        { name: bungalowName(offer.bungalow, ds) });
      bungalowRule.removeAttribute('hidden');
    } else {
      bungalowRule.textContent = '';
      bungalowRule.hidden = true;
    }
  }

  const take = modal.querySelector('[data-offer-take]');
  if (take) take.setAttribute('href', buildOfferUrl(offer));

  openModal(modal);
}

/**
 * Wire the modal's close controls, Escape, and Tab focus-trap. No-ops if the
 * static template is absent (e.g. on pages other than the home page).
 */
export function initOfferModal() {
  const modal = document.getElementById('offer-modal');
  if (!modal) return;
  if (modal.dataset.offerModalInit === '1') return; // idempotent
  modal.dataset.offerModalInit = '1';

  modal.querySelectorAll('[data-modal-close]').forEach((el) => {
    el.addEventListener('click', () => closeModal(modal));
  });

  // Modal-scoped Escape (not document-level) so it only fires while open.
  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) closeModal(modal);
  });

  // Light Tab focus-trap over the panel's focusables (copies enquiry.js).
  const panel = modal.querySelector('.modal__panel');
  if (panel) {
    panel.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || modal.hidden) return;
      const focusables = panel.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (!focusables.length) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
  }
}
