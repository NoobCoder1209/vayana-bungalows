// Unit tests for the first-visit language decision used by the Cloudflare
// Pages middleware (functions/_middleware.js). Pure function, no DOM / no
// Workers runtime — the middleware only adapts a Request to these inputs.
//
// Rule: an English page is redirected to its /bg/ mirror on a visitor's
// first visit when the browser lists Bulgarian OR the visitor is in
// Bulgaria — unless they've already chosen a language (vb_lang cookie) or
// the URL carries an explicit ?lang= override.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstVisitRedirect, acceptsBulgarian, LANG_COOKIE } from '../first-visit-locale.js';

// Defaults model a real browser arriving from outside the site: it always sends
// Accept-Language, and Sec-Fetch-Site is 'cross-site' (search, shared link) or
// 'none' (typed URL / bookmark).
const base = {
  pathname: '/', search: '', cookieHeader: null, acceptLanguage: 'en-US,en;q=0.9',
  country: null, secFetchSite: 'cross-site', referer: null, host: 'vayanadimare.com', userAgent: 'Mozilla/5.0',
};
const decide = (over) => firstVisitRedirect({ ...base, ...over });

test('cookie name is vb_lang (shared with the boot script + lang.js)', () => {
  assert.equal(LANG_COOKIE, 'vb_lang');
});

test('visitor in Bulgaria with an English browser → BG mirror of the same page', () => {
  assert.equal(decide({ country: 'BG', acceptLanguage: 'en-US,en;q=0.9' }), '/bg/');
  assert.equal(decide({ pathname: '/stay/', country: 'BG' }), '/bg/stay/');
});

test('Bulgarian browser abroad → BG mirror', () => {
  assert.equal(decide({ country: 'GB', acceptLanguage: 'bg-BG,bg;q=0.9,en;q=0.8' }), '/bg/');
  assert.equal(decide({ country: 'DE', acceptLanguage: 'en-GB,en;q=0.9,bg;q=0.5' }), '/bg/');
});

test('query string is preserved on the redirect (e.g. booking dates)', () => {
  assert.equal(
    decide({ pathname: '/enquiries/', search: '?checkin=2027-06-10&checkout=2027-06-15', country: 'BG' }),
    '/bg/enquiries/?checkin=2027-06-10&checkout=2027-06-15',
  );
});

test('non-Bulgarian visitor with a non-Bulgarian browser → no redirect', () => {
  assert.equal(decide({ country: 'RO', acceptLanguage: 'ro-RO,ro;q=0.9,en;q=0.8' }), null);
  assert.equal(decide({ country: 'US', acceptLanguage: 'en-US' }), null);
  assert.equal(decide({}), null, 'not in BG, English browser → English');
});

test('an explicit language choice (vb_lang cookie) always wins', () => {
  assert.equal(decide({ country: 'BG', cookieHeader: 'vb_lang=en' }), null);
  assert.equal(decide({ country: 'BG', acceptLanguage: 'bg', cookieHeader: 'a=1; vb_lang=en; b=2' }), null);
  // A cookie for any known locale counts as "already chose".
  assert.equal(decide({ country: 'BG', cookieHeader: 'vb_lang=bg' }), null);
});

test('an unknown/garbage vb_lang value does not count as a choice', () => {
  assert.equal(decide({ country: 'BG', cookieHeader: 'vb_lang=xx' }), '/bg/');
  assert.equal(decide({ country: 'BG', cookieHeader: 'not_vb_lang=en' }), '/bg/');
});

test('?lang= override is never auto-redirected (the boot script handles it)', () => {
  assert.equal(decide({ country: 'BG', search: '?lang=en' }), null);
  assert.equal(decide({ country: 'BG', search: '?x=1&lang=bg' }), null);
});

test('only English directory pages are candidates — never /bg/, files, or the 404 page', () => {
  assert.equal(decide({ pathname: '/bg/', country: 'BG' }), null);
  assert.equal(decide({ pathname: '/bg/stay/', country: 'BG' }), null);
  assert.equal(decide({ pathname: '/bg', country: 'BG' }), null);
  assert.equal(decide({ pathname: '/favicon.svg', country: 'BG' }), null);
  assert.equal(decide({ pathname: '/assets/main-abc.js', country: 'BG' }), null);
  assert.equal(decide({ pathname: '/404.html', country: 'BG' }), null);
  assert.equal(decide({ pathname: '/sitemap.xml', country: 'BG' }), null);
});

test('acceptsBulgarian: parses Accept-Language with q-values', () => {
  assert.equal(acceptsBulgarian('bg'), true);
  assert.equal(acceptsBulgarian('BG-bg'), true, 'case-insensitive');
  assert.equal(acceptsBulgarian('en-US,en;q=0.9,bg;q=0.4'), true);
  assert.equal(acceptsBulgarian('en, bg;q=0'), false, 'q=0 means "not acceptable"');
  assert.equal(acceptsBulgarian('en-US,en;q=0.9'), false);
  assert.equal(acceptsBulgarian('bgx, xbg'), false, 'must be the bg primary subtag, not a substring');
  assert.equal(acceptsBulgarian(''), false);
  assert.equal(acceptsBulgarian(null), false);
  assert.equal(acceptsBulgarian('*'), false, 'wildcard is not a Bulgarian preference');
});

// The cookie is written client-side and read here; a rename on either side
// would silently disable "an explicit choice wins". Pin all three copies.
import { readFileSync } from 'node:fs';
test('vb_lang cookie name matches the boot script (i18n-plugin.js) and lang.js', () => {
  const plugin = readFileSync(new URL('../../scripts/i18n-plugin.js', import.meta.url), 'utf8');
  const lang = readFileSync(new URL('../../assets/js/lang.js', import.meta.url), 'utf8');
  assert.ok(plugin.includes(`document.cookie='${LANG_COOKIE}='`), 'boot script must write vb_lang');
  assert.match(lang, new RegExp(`const LANG_COOKIE = '${LANG_COOKIE}'`), 'lang.js must write vb_lang');
});

// ── Review follow-ups: only redirect visitors arriving from OUTSIDE the site ──
// A click within the site (pill, menu, dock link, new tab via Cmd-click, the
// boot script's own location.replace) must never be redirected — otherwise a
// lost cookie bounces an English choice back to /bg/ (or loops forever).

test('same-site navigation is never redirected (Sec-Fetch-Site: same-origin)', () => {
  assert.equal(decide({ country: 'BG', acceptLanguage: 'bg', secFetchSite: 'same-origin' }), null);
});

test('typed URL / bookmark (Sec-Fetch-Site: none) and external links still redirect', () => {
  assert.equal(decide({ country: 'BG', secFetchSite: 'none' }), '/bg/');
  assert.equal(decide({ country: 'BG', secFetchSite: 'cross-site' }), '/bg/');
});

test('no Sec-Fetch-Site (older Safari): a same-host Referer means internal navigation', () => {
  assert.equal(decide({ country: 'BG', secFetchSite: null, referer: 'https://vayanadimare.com/bg/stay/' }), null);
  assert.equal(decide({ country: 'BG', secFetchSite: null, referer: 'https://www.google.com/' }), '/bg/');
  assert.equal(decide({ country: 'BG', secFetchSite: null, referer: null }), '/bg/');
  assert.equal(decide({ country: 'BG', secFetchSite: null, referer: 'not a url' }), '/bg/');
});

test('no Accept-Language header (crawlers, link-preview fetchers) → never redirected', () => {
  assert.equal(decide({ country: 'BG', acceptLanguage: null }), null);
  assert.equal(decide({ country: 'BG', acceptLanguage: '' }), null);
});

test('known bots / link-preview fetchers on a BG IP keep the English page', () => {
  for (const ua of [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'facebookexternalhit/1.1',
    'WhatsApp/2.23.20.0',
    'Viber/21.0',
    'TelegramBot (like TwitterBot)',
    'Mozilla/5.0 (compatible; bingbot/2.0)',
  ]) {
    assert.equal(decide({ country: 'BG', acceptLanguage: 'bg', userAgent: ua }), null, ua);
  }
});

test('a duplicated vb_lang cookie still counts as a choice if any copy is valid', () => {
  assert.equal(decide({ country: 'BG', cookieHeader: 'vb_lang=xx; vb_lang=en' }), null);
});
