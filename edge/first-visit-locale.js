// edge/first-visit-locale.js
//
// The first-visit language decision for the Cloudflare Pages middleware
// (functions/_middleware.js). Kept outside functions/ on purpose: every file
// under functions/ becomes a route, and this is a library. Pure — no DOM, no
// Workers APIs — so it is unit-tested directly
// (edge/__tests__/first-visit-locale.test.mjs).
//
// Rule: an ENGLISH page is redirected to its /bg/ mirror when the visitor
//   - is ARRIVING from outside the site (search result, shared link, typed
//     URL) — never on a click within the site, and
//   - has not chosen a language yet (no valid vb_lang cookie), and
//   - didn't ask for one explicitly (no ?lang= in the URL), and
//   - is a browser (sends Accept-Language; not a known bot/preview fetcher), and
//   - their browser lists Bulgarian (Accept-Language) OR Cloudflare places
//     them in Bulgaria (request.cf.country === 'BG').
// The "arriving from outside" rule is what makes a language choice safe even
// when the vb_lang cookie is lost or blocked: the pill, menu links, a Cmd-click
// new tab and the boot script's own location.replace() are all same-origin
// navigations, so they are never bounced back to /bg/.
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
    if (name !== LANG_COOKIE) continue;
    const value = rest.join('=').trim();
    if (KNOWN_LOCALES.has(value)) return value; // any valid copy counts
  }
  return null;
}

// A navigation from a page on this same site: browsers send
// Sec-Fetch-Site: same-origin. Older Safari (< 16.4) doesn't send it, so fall
// back to a Referer on the same host (the default referrer policy sends at
// least the origin for same-origin navigations).
// Only 'same-origin' is internal. 'same-site' (a sibling subdomain) counts as
// arriving: www 301s to the apex before any page is served, *.pages.dev
// preview hosts are separate copies, and every internal link is relative — so
// a same-site navigation is never a click within this site.
function isInternalNavigation(secFetchSite, referer, host) {
  if (secFetchSite) return secFetchSite.toLowerCase() === 'same-origin';
  if (!referer || !host) return false;
  try {
    return new URL(referer).host === host;
  } catch {
    return false;
  }
}

// Crawlers and link-preview fetchers (Viber/WhatsApp previews run from the
// sharer's phone, so they carry a BG IP) must see the page that was linked.
// ANCHORED to the fetchers' own UA strings: a loose /bot|viber|telegram/
// would also match real people — the Cubot phone brand, and the in-app
// browsers of Viber (dominant in Bulgaria) and Telegram, which append
// "Viber/x" / "Telegram-Android/x" to an ordinary Mozilla WebView UA. Missing
// a bot here is harmless (bots rarely send Accept-Language, which is already
// required); matching a person would silently cancel the feature for them.
const BOT_UA = new RegExp([
  '^(?:WhatsApp|Viber)/', // preview fetchers: the bare product UA, not the in-app WebView
  'TelegramBot', 'facebookexternalhit', 'Slackbot', 'Discordbot', 'AdsBot-Google',
  'Skypeuripreview', 'Embedly', 'Google-InspectionTool', 'GoogleOther',
  '\\b(?:google|bing|yandex|duckduck|apple|ahrefs|semrush|petal|gpt|claude|linkedin|twitter|baidu|mj12|dot|seznam)bot\\b',
].join('|'), 'i');

// ?lang= values the boot script actually honours. Anything else (?lang=xx,
// ?LANG=en) is ignored there, so it must not suppress the redirect here
// either — the two sides agree.
const LANG_OVERRIDE = /(?:^\?|&)lang=(?:en|bg)(?:&|$)/;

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
 *           acceptLanguage: string|null, country: string|null,
 *           secFetchSite?: string|null, referer?: string|null,
 *           host?: string|null, userAgent?: string|null }} req
 * @returns {string|null} site-relative redirect target
 */
export function firstVisitRedirect({
  pathname, search, cookieHeader, acceptLanguage, country,
  secFetchSite = null, referer = null, host = null, userAgent = null,
}) {
  if (!isEnglishPage(pathname)) return null;
  if (isInternalNavigation(secFetchSite, referer, host)) return null;
  if (chosenLocale(cookieHeader)) return null;
  if (LANG_OVERRIDE.test(search || '')) return null;
  if (!acceptLanguage) return null; // not a browser (crawler, preview fetcher)
  if (userAgent && BOT_UA.test(userAgent)) return null;
  const wantsBulgarian = country === 'BG' || acceptsBulgarian(acceptLanguage);
  return wantsBulgarian ? `/bg${pathname}${search || ''}` : null;
}
