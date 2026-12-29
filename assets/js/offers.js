// Home-page offers section — fetches GET /offers and renders the offer cards.
//
// Data comes from the Worker (SITE_CONFIG.endpoints.offers), NOT a static
// file, so this can't reuse bookings-data.js. Localized copy (field labels,
// empty/error messages) is baked onto the [data-offers] container as data-*
// attributes at build time by the i18n plugin (there is no runtime dict);
// we read them from dataset. On any failure the section shows a localized
// error message and the rest of the page is unaffected.
//
// Layout is CSS's job: this module only sets container.dataset.count so the
// stylesheet can pick the right grid (desktop) / carousel (touch) rule.

import { SITE_CONFIG } from './site-config.js';
import { openOfferModal } from './offer-modal.js';
import { currentLocale } from './util/current-locale.js';
import { formatOfferDates } from './util/offer-dates.js';

// ── Formatting helpers (shared by the card and the modal) ─────────────────
// All copy templates are baked onto the [data-offers] container by the i18n
// plugin (data-* attributes); the English fallbacks below apply until then.

// 375 → "375", 472.5 → "472.50" (BG: "472,50"). '' for a non-usable number.
export function formatAmount(n, locale) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '';
  const s = Number.isInteger(n) ? String(n) : n.toFixed(2);
  return locale === 'bg' ? s.replace('.', ',') : s;
}

// Fill {name} placeholders; unknown placeholders are left as they are.
export function fill(tmpl, vars) {
  return String(tmpl).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

// A price in the page's style: EN "€375", BG "375 €" (template priceLabel).
export function money(n, ds, locale) {
  const amount = formatAmount(n, locale);
  return amount ? fill(ds.priceLabel || '€{amount}', { amount }) : '';
}

export const offerTitle = (offer, locale) =>
  (locale === 'bg' ? offer.titleBg : offer.titleEn) || offer.titleEn || offer.titleBg || '';

// The site's own name for a bungalow (Cherry Blossom / Lemon / Olive).
const BUNGALOW_FALLBACK = { B1: 'Cherry Blossom', B2: 'Lemon', B3: 'Olive' };
export function bungalowName(key, ds) {
  return ds[`bungalow${key}Name`] || BUNGALOW_FALLBACK[key] || '';
}

// "night" / "nights" (BG "нощувка" / "нощувки") for a count.
export function nightsWord(n, ds) {
  return n === 1 ? (ds.nightOneLabel || 'night') : (ds.nightManyLabel || 'nights');
}

// "Lemon bungalow" for an offer that names one bungalow ('' for Any).
export function offerBungalowLine(offer, ds) {
  if (!offer.bungalow || offer.bungalow === 'Any') return '';
  return fill(ds.bungalowLabel || '{name} bungalow', { name: bungalowName(offer.bungalow, ds) });
}

// "4 nights, these dates only" (fixed) / "min. 7 nights" (any dates).
export function offerKindLine(offer, ds) {
  if (offer.fixedDates) {
    return fill(ds.fixedNightsLabel || '{nights} {nights_word}, these dates only',
      { nights: offer.nights, nights_word: nightsWord(offer.nights, ds) });
  }
  return fill(ds.minNightsLabel || 'min. {min} {min_word}', { min: offer.minNights, min_word: nightsWord(offer.minNights, ds) });
}

// Deal wording (the md's table). Free nights: stay N, pay for N − amount, where
// N is the fixed period's nights or Min nights.
function dealVars(offer, locale) {
  const amount = formatAmount(offer.amount, locale);
  return { amount, nights: offer.nights, paid: offer.nights - offer.amount, free: offer.amount };
}
const DEAL_KEYS = {
  '% off': ['badgePctLabel', '−{amount}%', 'dealPctLabel', '{amount}% off every night'],
  '€ off per night': ['badgePerNightLabel', '−€{amount} / night', 'dealPerNightLabel', '€{amount} off every night'],
  '€ off the stay': ['badgeStayLabel', '−€{amount}', 'dealStayLabel', '€{amount} off your stay'],
  'Free nights': ['badgeFreeLabel', '{paid}+{free}', 'dealFreeLabel', 'Stay {nights} nights, pay for {paid}'],
};
export function offerBadge(offer, ds, locale) {
  const k = DEAL_KEYS[offer.deal];
  return k ? fill(ds[k[0]] || k[1], dealVars(offer, locale)) : '';
}
export function offerDealLine(offer, ds, locale) {
  const k = DEAL_KEYS[offer.deal];
  return k ? fill(ds[k[2]] || k[3], dealVars(offer, locale)) : '';
}

// The card's prices: list price struck, offer price as the hero ("from …" for
// any-dates offers — they're for the shortest stay), and the saving.
export function offerPrices(offer, ds, locale, { prefix = true } = {}) {
  const from = offer.fixedDates || !prefix ? '' : `${ds.fromLabel || 'from'} `;
  const hero = money(offer.offerPrice, ds, locale);
  const struck = offer.saving > 0 ? money(offer.listPrice, ds, locale) : '';
  const saved = offer.saving > 0 ? money(offer.saving, ds, locale) : '';
  return {
    struck: struck ? from + struck : '',
    hero: hero ? from + hero : '',
    save: saved ? fill(ds.saveLabel || 'You save {amount}', { amount: saved }) : '',
  };
}

// Build one offer card from the public /offers shape:
// { titleBg, titleEn, bungalow, startDate, endDate, fixedDates, minNights,
//   nights, deal, amount, listPrice, offerPrice, saving }.
function buildCard(container, offer, index) {
  const ds = container.dataset;
  const locale = currentLocale();
  const card = document.createElement('article');
  card.className = 'offer-card';

  const add = (cls, text) => {
    if (!text) return null;
    const el = document.createElement('p');
    el.className = cls;
    el.textContent = text;
    card.append(el);
    return el;
  };

  add('offer-card__eyebrow', formatOfferDates(offer, locale));
  add('offer-card__title', offerTitle(offer, locale));
  add('offer-card__badge', offerBadge(offer, ds, locale));
  // On the card "from" is its own small label (the hero number is large).
  const prices = offerPrices(offer, ds, locale, { prefix: false });
  if (!offer.fixedDates && prices.hero) add('offer-card__from', ds.fromLabel || 'from');
  add('offer-card__struck', prices.struck);
  add('offer-card__hero', prices.hero);
  add('offer-card__save', prices.save);

  const dealText = offerDealLine(offer, ds, locale);
  if (dealText) {
    const d = document.createElement('span');
    d.className = 'offer-card__divider';
    card.append(d);
    add('offer-card__nights', dealText);
  }
  add('offer-card__meta', offerKindLine(offer, ds));
  add('offer-card__bungalow', offerBungalowLine(offer, ds));

  // Gold pill CTA → opens the offer detail modal (offer-modal.js). A <button>
  // (not <a>) because it triggers in-page UI, not navigation.
  const cta = document.createElement('button');
  cta.type = 'button';
  cta.className = 'offer-card__cta btn btn-primary';
  cta.setAttribute('data-offer-index', String(index));
  cta.textContent = ds.ctaLabel || 'View details';
  cta.addEventListener('click', () => openOfferModal(offer, cta));
  card.append(cta);

  return card;
}

function buildMessage(text) {
  const msg = document.createElement('p');
  msg.className = 'offers__msg';
  msg.textContent = text;
  return msg;
}

/**
 * Render offers into the container. Pure DOM (no network) so it's unit
 * testable. Sets dataset.count = number of offers (0 for the empty state).
 */
export function renderOffers(container, offers) {
  // Clear any prior render (re-init). replaceChildren in the browser;
  // the array-based test fake has no replaceChildren, so reset its children.
  if (typeof container.replaceChildren === 'function') container.replaceChildren();
  else if (Array.isArray(container.children)) container.children.length = 0;

  // The Worker already returns only the offers to show, so render them all.
  const shown = offers || [];

  if (shown.length === 0) {
    container.dataset.count = '0';
    container.append(buildMessage(container.dataset.emptyMsg || 'No current offers.'));
    return;
  }
  container.dataset.count = String(shown.length);
  shown.forEach((offer, i) => container.append(buildCard(container, offer, i)));
}

function renderError(container) {
  container.dataset.count = '0';
  if (typeof container.replaceChildren === 'function') container.replaceChildren();
  else if (Array.isArray(container.children)) container.children.length = 0;
  container.append(buildMessage(container.dataset.errorMsg || 'Offers are temporarily unavailable.'));
}

/**
 * Wire the offers section on the home page. No-op elsewhere.
 */
export function initOffers() {
  const container = document.querySelector('[data-offers]');
  if (!container) return;

  // Deterministic layout while the fetch is in flight (avoids a header-over-blank-gap flash); overwritten on render.
  container.dataset.count = '0';

  // No cache override: rely on the Worker's Cache-Control max-age=60 for ~1-min freshness.
  fetch(SITE_CONFIG.endpoints.offers)
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((data) => {
      if (!data || data.ok !== true || !Array.isArray(data.offers)) {
        throw new Error('bad-shape');
      }
      renderOffers(container, data.offers);
      // Same payload carries the min seasonal nightly rate → the room cards'
      // "From €X / night". Independent of the offers list; failure here must
      // not disturb the offers render, so it runs after and guards its own DOM.
      fillRoomCardPrices(data.fromPrice);
    })
    .catch((err) => {
      console.warn('[offers] could not load offers:', err.message);
      renderError(container);
      // Leave the room-card price lines hidden (their default) — never show a
      // stale number when the live rate is unavailable.
    });
}

/**
 * Fill the three home room cards' "From €X / night" lines from the live
 * minimum seasonal rate (`fromPrice`, a whole euro from the Worker). Each
 * `[data-room-price]` element starts `hidden` with an empty body and a
 * localized `data-price-tmpl` (e.g. "From €{price} / night"). Only reveal a
 * card's price when we have a valid positive number; otherwise leave it hidden
 * so a failed/absent rate shows nothing rather than a wrong value. The number
 * is wrapped in <strong> built as a text node (no innerHTML → no injection),
 * matching the old emphasised styling.
 */
export function fillRoomCardPrices(fromPrice) {
  const els = document.querySelectorAll('[data-room-price]');
  if (els.length === 0) return;
  const valid = typeof fromPrice === 'number' && Number.isFinite(fromPrice) && fromPrice > 0;
  els.forEach((el) => {
    if (!valid) {
      el.hidden = true;
      return;
    }
    const tmpl = el.dataset.priceTmpl || 'From €{price} / night';
    const [before, after = ''] = tmpl.split('{price}');
    el.replaceChildren();
    if (before) el.append(document.createTextNode(before));
    const strong = document.createElement('strong');
    strong.textContent = String(fromPrice);
    el.append(strong);
    if (after) el.append(document.createTextNode(after));
    el.hidden = false;
  });
}
