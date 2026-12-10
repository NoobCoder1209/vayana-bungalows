// functions/_middleware.js — Cloudflare Pages middleware (runs before static
// assets). Sends first-time visitors who read Bulgarian, or who are in
// Bulgaria, from an English page to its /bg/ mirror. The decision itself is
// the pure, unit-tested firstVisitRedirect() in edge/first-visit-locale.js;
// this file only adapts the Request.
//
// Scope: public/_routes.json limits this middleware to English pages, so
// assets, /bg/*, the sitemap etc. never invoke it (and never count against
// the Functions request quota). Everything not redirected passes through
// context.next() to the normal static asset.
//
// Bundled by `wrangler pages deploy` from ./functions in the repo root (see
// scripts/deploy-pages.sh).

import { firstVisitRedirect } from '../edge/first-visit-locale.js';

export async function onRequest(context) {
  const { request } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') return context.next();

  const url = new URL(request.url);
  const h = request.headers;
  const location = firstVisitRedirect({
    pathname: url.pathname,
    search: url.search,
    cookieHeader: h.get('cookie'),
    acceptLanguage: h.get('accept-language'),
    country: request.cf?.country ?? null,
    // "Arriving from outside" vs a click within the site (see the module).
    secFetchSite: h.get('sec-fetch-site'),
    referer: h.get('referer'),
    host: url.host,
    userAgent: h.get('user-agent'),
  });
  if (!location) return context.next();

  return new Response(null, {
    status: 302,
    headers: {
      location,
      // Per-visitor decision (country, browser language, cookie): never cache
      // the redirect, and tell any intermediary what it varied on.
      'cache-control': 'no-store',
      vary: 'Cookie, Accept-Language',
    },
  });
}
