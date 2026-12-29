import { test } from 'node:test';
import assert from 'node:assert/strict';

// buildOfferUrl reads window.location.origin and (via current-locale.js)
// document.documentElement.getAttribute('lang'). openOfferModal also reads
// document.getElementById('offer-modal') and querySelector('[data-offers]').
// A mutable lang lets us exercise the default (EN) and /bg/ locale paths.
let htmlLang = 'en';

// Minimal element fake supporting the modal's slot API + querySelector by
// [data-offer-slot="name"] and [data-offer-take].
function makeSlot(name) {
  return {
    _name: name, textContent: '', hidden: false, _attrs: {},
    removeAttribute(k) { if (k === 'hidden') this.hidden = false; delete this._attrs[k]; },
    setAttribute(k, v) { this._attrs[k] = v; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    focus() {},
  };
}

// A modal fake whose querySelector resolves the slots we set up by name.
function makeModal() {
  const slots = {
    dates: makeSlot('dates'), struck: makeSlot('struck'), hero: makeSlot('hero'),
    save: makeSlot('save'), nights: makeSlot('nights'), message: makeSlot('message'),
    title: makeSlot('title'), badge: makeSlot('badge'),
    'rule-dates': makeSlot('rule-dates'), 'rule-bungalow': makeSlot('rule-bungalow'),
  };
  slots['rule-dates'].dataset = {};
  slots['rule-bungalow'].dataset = {};
  const take = { _attrs: { }, dataset: { }, setAttribute(k, v) { this._attrs[k] = v; }, getAttribute(k) { return this._attrs[k] ?? null; } };
  const closeBtn = { focus() {} };
  return {
    hidden: true, dataset: {}, _slots: slots, _take: take,
    querySelector(sel) {
      let m = /\[data-offer-slot="([^"]+)"\]/.exec(sel);
      if (m) return slots[m[1]] || null;
      if (sel === '[data-offer-take]') return take;
      if (sel === '.modal__close' || sel === 'button[data-modal-close]' || sel === '.btn') return closeBtn;
      if (sel === '.modal__panel') return null;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    contains() { return false; },
  };
}

let currentModal = makeModal();
// No baked templates → the modules' English fallbacks are exercised.
const offersContainer = { dataset: {} };

globalThis.window = { location: { origin: 'https://example.test' } };
globalThis.document = {
  documentElement: { getAttribute: (k) => (k === 'lang' ? htmlLang : null) },
  getElementById: (id) => (id === 'offer-modal' ? currentModal : null),
  querySelector: (sel) => (sel === '[data-offers]' ? offersContainer : null),
  body: { style: {} },
  activeElement: null,
};

const { buildOfferUrl, openOfferModal } = await import('../offer-modal.js');

// Public /offers shape.
const anyDates = (over = {}) => ({
  titleBg: 'Края на май', titleEn: 'Late May', bungalow: 'Any', startDate: '2027-05-18', endDate: '2027-06-19',
  fixedDates: false, minNights: 7, nights: 7, deal: 'Free nights', amount: 2,
  listPrice: 525, offerPrice: 375, saving: 150, ...over,
});
const fixed = (over = {}) => ({
  titleBg: 'Юли', titleEn: 'July 30% off', bungalow: 'B2', startDate: '2027-07-01', endDate: '2027-07-06',
  fixedDates: true, minNights: null, nights: 5, deal: '% off', amount: 30,
  listPrice: 675, offerPrice: 472.5, saving: 202.5, ...over,
});

test('any dates, Any bungalow → /stay/ at the offer month, nothing else', () => {
  htmlLang = 'en';
  const url = new URL(buildOfferUrl(anyDates()));
  assert.equal(url.pathname, '/stay/');
  assert.deepEqual([...url.searchParams], [['offerMonth', '2027-05']]);
});

test('any dates, B1/B2/B3 → /stay/ at the offer month, scrolled to that bungalow', () => {
  htmlLang = 'en';
  const url = new URL(buildOfferUrl(anyDates({ bungalow: 'B3' })));
  assert.equal(url.pathname, '/stay/');
  assert.equal(url.searchParams.get('offerMonth'), '2027-05');
  assert.equal(url.searchParams.get('offerBungalow'), 'B3');
});

test('fixed dates → enquiry form with locked dates, offer price and the offer bungalow', () => {
  htmlLang = 'en';
  const url = new URL(buildOfferUrl(fixed()));
  assert.equal(url.pathname, '/enquiries/');
  assert.equal(url.searchParams.get('checkin'), '2027-07-01');
  assert.equal(url.searchParams.get('checkout'), '2027-07-06');
  assert.equal(url.searchParams.get('fixed'), '1');
  assert.equal(url.searchParams.get('offerBungalow'), 'B2');
  assert.equal(url.searchParams.get('bungalow'), '2');
  assert.equal(url.searchParams.get('price'), '472.5');
  const anyB = new URL(buildOfferUrl(fixed({ bungalow: 'Any' })));
  assert.equal(anyB.searchParams.get('offerBungalow'), 'Any');
  assert.equal(anyB.searchParams.get('bungalow'), null, 'no bungalow picked for an Any offer');
});

test('BG locale keeps the /bg/ prefix on both kinds of link', () => {
  htmlLang = 'bg';
  assert.equal(new URL(buildOfferUrl(anyDates())).pathname, '/bg/stay/');
  assert.equal(new URL(buildOfferUrl(fixed())).pathname, '/bg/enquiries/');
  htmlLang = 'en';
});

test('openOfferModal (any dates): title, prices with "from", deal, min nights, dates rule; no bungalow rule', () => {
  htmlLang = 'en';
  currentModal = makeModal();
  openOfferModal(anyDates(), null);
  const s = currentModal._slots;
  assert.equal(s.dates.textContent, '18 May 2027 – 19 Jun 2027');
  assert.equal(s.title.textContent, 'Late May');
  assert.equal(s.badge.textContent, '5+2');
  assert.equal(s.struck.textContent, 'from €525');
  assert.equal(s.hero.textContent, 'from €375');
  assert.equal(s.save.textContent, 'You save €150');
  assert.equal(s.nights.textContent, 'Stay 7 nights, pay for 5');
  assert.equal(s.message.textContent, 'min. 7 nights');
  assert.equal(s['rule-dates'].textContent,
    'Stay any time between 18 May 2027 and 19 Jun 2027, minimum 7 nights in that period. Nights outside it are charged at the regular price.');
  assert.equal(s['rule-bungalow'].hidden, true);
  assert.ok(currentModal._take.getAttribute('href').includes('/stay/?offerMonth=2027-05'));
});

test('openOfferModal (fixed, B2): cents, fixed rule, bungalow rule, link to the enquiry', () => {
  htmlLang = 'en';
  currentModal = makeModal();
  openOfferModal(fixed(), null);
  const s = currentModal._slots;
  assert.equal(s.hero.textContent, '€472.50');
  assert.equal(s.struck.textContent, '€675');
  assert.equal(s.badge.textContent, '−30%');
  assert.equal(s.message.textContent, '5 nights, these dates only');
  assert.equal(s['rule-dates'].textContent, "Only for 1 Jul 2027 – 6 Jul 2027 (5 nights). These dates can't be changed.");
  assert.equal(s['rule-bungalow'].textContent, 'Valid for the Lemon bungalow only.');
  assert.equal(s['rule-bungalow'].hidden, false);
  assert.ok(currentModal._take.getAttribute('href').includes('/enquiries/?checkin=2027-07-01'));
});

test('openOfferModal uses the baked (localized) templates when present', () => {
  htmlLang = 'bg';
  currentModal = makeModal();
  offersContainer.dataset = { priceLabel: '{amount} €', fromLabel: 'от', bungalowB2Name: 'Lemon' };
  currentModal._slots['rule-bungalow'].dataset = { tmpl: 'Важи само за бунгало {name}.' };
  openOfferModal(fixed(), null);
  assert.equal(currentModal._slots.hero.textContent, '472,50 €');
  assert.equal(currentModal._slots['rule-bungalow'].textContent, 'Важи само за бунгало Lemon.');
  assert.equal(currentModal._slots.title.textContent, 'Юли');
  offersContainer.dataset = {};
  htmlLang = 'en';
});

test('openOfferModal: no saving → struck and save hidden', () => {
  htmlLang = 'en';
  currentModal = makeModal();
  openOfferModal(anyDates({ saving: 0, offerPrice: 525 }), null);
  assert.equal(currentModal._slots.struck.hidden, true);
  assert.equal(currentModal._slots.save.hidden, true);
});

test('an any-dates offer that has started links to the current month (fromDate)', () => {
  htmlLang = 'en';
  const url = new URL(buildOfferUrl(anyDates({ fromDate: '2027-06-12' })));
  assert.equal(url.searchParams.get('offerMonth'), '2027-06');
});
