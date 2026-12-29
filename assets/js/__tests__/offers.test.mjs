import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderOffers, formatAmount, offerBadge, offerDealLine, offerPrices } from '../offers.js';

// Dependency-free DOM fake. offers.js uses only createElement, append,
// textContent, className, dataset, and (guarded) prepend/replaceChildren.
// The fake deliberately omits prepend/replaceChildren/createTextNode to lock
// the module to that minimal surface. addEventListener is a no-op (the CTA
// button binds a click handler that never fires in these render tests).
function makeEl() {
  return {
    children: [], dataset: {}, className: '', textContent: '', type: '', _attrs: {},
    append(...kids) { this.children.push(...kids); },
    setAttribute(k, v) { this._attrs[k] = v; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    addEventListener() {},
    querySelectorAll(sel) {
      const cls = sel.replace('.', '');
      const out = [];
      const walk = (n) => {
        if (n.className && n.className.split(' ').includes(cls)) out.push(n);
        (n.children || []).forEach(walk);
      };
      this.children.forEach(walk);
      return out;
    },
  };
}
// Mutable lang so the BG variant test can flip the locale that offers.js reads
// via currentLocale() → documentElement.getAttribute('lang'). Defaults to EN.
let htmlLang = 'en';
globalThis.document = {
  createElement: () => makeEl(),
  documentElement: { getAttribute: (k) => (k === 'lang' ? htmlLang : null) },
};

// The card's localized templates are baked onto the container as data-*; an
// empty dataset exercises the English fallbacks.
const container = (ds = {}) => {
  const c = makeEl();
  c.dataset = { ctaLabel: 'View details', emptyMsg: 'No current offers.', errorMsg: 'Unavailable.', ...ds };
  return c;
};

// Public /offers shape.
const anyDates = (over = {}) => ({
  titleBg: 'Края на май', titleEn: 'Late May', bungalow: 'Any', startDate: '2027-05-18', endDate: '2027-06-19',
  fixedDates: false, minNights: 7, nights: 7, deal: 'Free nights', amount: 2,
  listPrice: 525, offerPrice: 375, saving: 150, ...over,
});
const fixed = (over = {}) => ({
  titleBg: 'Юли −30%', titleEn: 'July 30% off', bungalow: 'B2', startDate: '2027-07-01', endDate: '2027-07-06',
  fixedDates: true, minNights: null, nights: 5, deal: '% off', amount: 30,
  listPrice: 675, offerPrice: 472.5, saving: 202.5, ...over,
});
const txt = (card, cls) => {
  const n = card.querySelectorAll(cls);
  return n.length ? n[0].textContent : null;
};
const render = (offers, ds) => {
  const c = container(ds);
  renderOffers(c, offers);
  return c;
};

test('any-dates card: dates, title, badge, "from" prices, saving, deal, min nights; no bungalow line', () => {
  htmlLang = 'en';
  const card = render([anyDates()]).children[0];
  assert.equal(txt(card, '.offer-card__eyebrow'), '18 May 2027 – 19 Jun 2027');
  assert.equal(txt(card, '.offer-card__title'), 'Late May');
  assert.equal(txt(card, '.offer-card__badge'), '5+2');
  assert.equal(txt(card, '.offer-card__from'), 'from');
  assert.equal(txt(card, '.offer-card__struck'), '€525');
  assert.equal(txt(card, '.offer-card__hero'), '€375');
  assert.equal(txt(card, '.offer-card__save'), 'You save €150');
  assert.equal(txt(card, '.offer-card__nights'), 'Stay 7 nights, pay for 5');
  assert.equal(txt(card, '.offer-card__meta'), 'min. 7 nights');
  assert.equal(txt(card, '.offer-card__bungalow'), null);
  assert.equal(txt(card, '.offer-card__cta'), 'View details');
});

test('fixed-dates bungalow card: no "from", cents, nights line, bungalow name', () => {
  htmlLang = 'en';
  const card = render([fixed()]).children[0];
  assert.equal(txt(card, '.offer-card__hero'), '€472.50');
  assert.equal(txt(card, '.offer-card__struck'), '€675');
  assert.equal(txt(card, '.offer-card__from'), null, 'fixed dates: no "from"');
  assert.equal(txt(card, '.offer-card__meta'), '5 nights, these dates only');
  assert.equal(txt(card, '.offer-card__bungalow'), 'Lemon bungalow');
});

test('BG card: Bulgarian title and baked templates; decimal comma', () => {
  htmlLang = 'bg';
  const ds = {
    priceLabel: '{amount} €', fromLabel: 'от', saveLabel: 'Спестявате {amount}',
    fixedNightsLabel: '{nights} нощувки, само тези дати', bungalowLabel: 'Бунгало {name}',
    dealPctLabel: '{amount}% отстъпка на нощувка', bungalowB2Name: 'Lemon',
  };
  const card = render([fixed()], ds).children[0];
  assert.equal(txt(card, '.offer-card__title'), 'Юли −30%');
  assert.equal(txt(card, '.offer-card__hero'), '472,50 €');
  assert.equal(txt(card, '.offer-card__save'), 'Спестявате 202,50 €');
  assert.equal(txt(card, '.offer-card__nights'), '30% отстъпка на нощувка');
  assert.equal(txt(card, '.offer-card__meta'), '5 нощувки, само тези дати');
  assert.equal(txt(card, '.offer-card__bungalow'), 'Бунгало Lemon');
  htmlLang = 'en';
});

test('badges and deal lines for every deal type (md section 5 wording)', () => {
  const o = (deal, amount, extra = {}) => anyDates({ deal, amount, ...extra });
  assert.equal(offerBadge(o('% off', 20), {}, 'en'), '−20%');
  assert.equal(offerDealLine(o('% off', 20), {}, 'en'), '20% off every night');
  assert.equal(offerBadge(o('€ off per night', 15), {}, 'en'), '−€15 / night');
  assert.equal(offerDealLine(o('€ off per night', 15), {}, 'en'), '€15 off every night');
  assert.equal(offerBadge(o('€ off the stay', 50), {}, 'en'), '−€50');
  assert.equal(offerDealLine(o('€ off the stay', 50), {}, 'en'), '€50 off your stay');
  // Free nights: fixed offers use the period's nights.
  assert.equal(offerBadge(fixed({ deal: 'Free nights', amount: 1 }), {}, 'en'), '4+1');
  assert.equal(offerDealLine(fixed({ deal: 'Free nights', amount: 1 }), {}, 'en'), 'Stay 5 nights, pay for 4');
  assert.equal(offerBadge(o('Gift', 1), {}, 'en'), '', 'unknown deal → no badge');
});

test('no saving → no struck price and no saving pill', () => {
  const p = offerPrices(anyDates({ saving: 0, offerPrice: 525 }), {}, 'en');
  assert.deepEqual(p, { struck: '', hero: 'from €525', save: '' });
});

test('formatAmount: whole euros plain, cents with two decimals, BG comma, junk → ""', () => {
  assert.equal(formatAmount(375, 'en'), '375');
  assert.equal(formatAmount(472.5, 'en'), '472.50');
  assert.equal(formatAmount(472.5, 'bg'), '472,50');
  for (const bad of [NaN, undefined, null, '375', -1]) assert.equal(formatAmount(bad, 'en'), '', String(bad));
});

test('all Worker-returned offers are rendered, in order; count set', () => {
  const c = render([anyDates(), fixed()]);
  assert.equal(c.dataset.count, '2');
  assert.deepEqual(c.children.map((card) => txt(card, '.offer-card__title')), ['Late May', 'July 30% off']);
});

test('zero / null offers → single message card, count 0', () => {
  for (const offers of [[], null]) {
    const c = render(offers);
    assert.equal(c.dataset.count, '0');
    assert.equal(c.children.length, 1);
    assert.equal(c.children[0].textContent, 'No current offers.');
  }
});

test('one night reads "1 night" / "min. 1 night" (BG "1 нощувка")', () => {
  htmlLang = 'en';
  const card = render([anyDates({ minNights: 1, nights: 1, deal: '% off', amount: 10 })]).children[0];
  assert.equal(txt(card, '.offer-card__meta'), 'min. 1 night');
  htmlLang = 'bg';
  const bg = render([fixed({ nights: 1 })], {
    fixedNightsLabel: '{nights} {nights_word}, само тези дати', nightOneLabel: 'нощувка', nightManyLabel: 'нощувки',
  }).children[0];
  assert.equal(txt(bg, '.offer-card__meta'), '1 нощувка, само тези дати');
  htmlLang = 'en';
});
