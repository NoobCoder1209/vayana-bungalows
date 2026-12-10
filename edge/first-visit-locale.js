// edge/first-visit-locale.js
//
// The first-visit language decision for the Cloudflare Pages middleware
// (functions/_middleware.js). Kept outside functions/ on purpose: every file
// under functions/ becomes a route, and this is a library. Pure — no DOM, no
// Workers APIs — so it is unit-tested directly
// (edge/__tests__/first-visit-locale.test.mjs).
//
// Rule: an ENGLISH page is redirected to its /bg/ mirror when the visitor
//   - has not chosen a language yet (no valid vb_lang cookie), and
//   - didn't ask for one explicitly (no ?lang= in the URL), and
//   - their browser lists Bulgarian (Accept-Language) OR Cloudflare places
//     them in Bulgaria (request.cf.country === 'BG').
// Bulgarian pages are never redirected — someone already on /bg/ chose it or
// followed a BG link. Browser language catches Bulgarians abroad; location
// catches the many Bulgarians whose phone/computer is set to English.

// Cookie holding an explicit language choice. Written by the boot-redirect
// script (scripts/i18n-plugin.js BOOT_BODY) on ?lang= and when syncing a
// stored choice, and by assets/js/lang.js when the language pill is clicked.
// KEEP IN SYNC with both.
export const LANG_COOKIE = 'vb_lang';

const KNOWN_LOCALES = new Set(['en', 'bg']);

/**
 * True when an Accept-Language header lists Bulgarian ("bg" primary subtag)
 * with a non-zero quality. `*` is not treated as a Bulgarian preference.
 * @param {string|null|undefined} header
 * @returns {boolean}
 */
export function acceptsBulgarian(header) {
  if (!header) return false;
  return header.split(',').some((part) => {
    const [tag, ...params] = part.trim().split(';');
    if (tag.trim().split('-')[0].toLowerCase() !== 'bg') return false;
    const q = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

function chosenLocale(cookieHeader) {
  if (!cookieHeader) return null;
  for (const pair of cookieHeader.split(';')) {
    const [name, ...rest] = pair.trim().split('=');
    if (name === LANG_COOKIE) {
      const value = rest.join('=').trim();
      return KNOWN_LOCALES.has(value) ? value : null;
    }
  }
  return null;
}

// English directory-form pages only: '/', '/stay/', '/enquiries/thanks/'.
// Excludes the /bg/ mirror and any file path (assets, favicons, sitemap,
// 404.html) — public/_routes.json already keeps most of those away from the
// middleware; this is the belt-and-braces check.
function isEnglishPage(pathname) {
  if (pathname === '/bg' || pathname.startsWith('/bg/')) return false;
  return pathname.endsWith('/');
}

/**
 * Where to send a first-time visitor, or null to serve the requested page.
 * @param {{ pathname: string, search: string, cookieHeader: string|null,
 *           acceptLanguage: string|null, country: string|null }} req
 * @returns {string|null} site-relative redirect target
 */
export function firstVisitRedirect({ pathname, search, cookieHeader, acceptLanguage, country }) {
  if (!isEnglishPage(pathname)) return null;
  if (chosenLocale(cookieHeader)) return null;
  if (/[?&]lang=/.test(search || '')) return null;
  const wantsBulgarian = country === 'BG' || acceptsBulgarian(acceptLanguage);
  return wantsBulgarian ? `/bg${pathname}${search || ''}` : null;
}
