// vayana-enquiries-worker — fetch handler.
//
// Lifecycle of a request:
//   1. OPTIONS preflight → 204 with CORS headers (any path)
//   2. Path gate (only /submit accepted) → 404 otherwise
//   3. Method gate (only POST) → 405
//   4. Content-type gate (JSON or form-urlencoded) → 415
//   4b. Body-size cap (Content-Length > 16 KB) → 413
//   5. cf-connecting-ip presence + salted IP hash → 400 / 500
//   6. Rate-limit (per hashed IP, in-memory) → 429
//   7. Parse body → 400 if malformed
//   8. Server-side validation → 400
//   9. Honeypot trip — silent 200 / 303, no sheet write
//  10. Turnstile siteverify → 403 on failure
//  11. Append to Google Sheet → 502 on downstream failure
//  12. Success → 200 (JSON) / 303 (form-urlencoded)
//
// JSON callers get { ok, error?, fields? }. Form callers get a 303
// redirect back to the public site — to /enquiries/thanks/ on success or
// /enquiries/?err=<code> on failure so the form page can surface a message.

import { verifyTurnstile } from './turnstile.js';
import { validateBody } from './validation.js';
import { appendEnquiry } from './sheets.js';
import { getCachedSheetData, minBandRate } from './offers.js';
import { bestPrice } from './pricing.js';
import { checkRateLimit } from './rate-limit.js';
import {
  jsonResponse,
  jsonCacheableResponse,
  redirectResponse,
  corsHeaders,
} from './lib/response.js';
import { hashIp } from './lib/ip-hash.js';

// Locale sniff for the pre-validation error paths (rate-limit, body-parse
// fail). The full validator in validation.js applies the same allowlist
// with a default-locale fallback; this helper mirrors its acceptance
// rules so the redirect URL matches whichever emit locale the client
// declared, even when we bail before running the full validation. Both
// callers must use the same allowlist — if a third locale is added,
// update BOTH this constant AND validation.js's ALLOWED_LOCALES.
const KNOWN_LOCALES = new Set(['en', 'bg']);
const DEFAULT_LOCALE = 'en';

// Longest /submit waits for the price lookup before saving without a price.
const PRICE_LOOKUP_MS = 3000;

function sniffLocale(body) {
  if (!body || typeof body !== 'object') return DEFAULT_LOCALE;
  const raw = typeof body.locale === 'string' ? body.locale.trim() : '';
  return KNOWN_LOCALES.has(raw) ? raw : DEFAULT_LOCALE;
}

function bail(isJson, jsonBody, status, redirectPath, request, env, locale) {
  return isJson
    ? jsonResponse(jsonBody, status, request, env)
    : redirectResponse(redirectPath, request, env, locale);
}

export default {
  async fetch(request, env, ctx) {
    // 1. CORS preflight — answer OPTIONS on ANY path (the path gate
    //    below is a hardener for actual requests, not for preflight).
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }

    // Offers route — GET /offers only. Read-only, cacheable, no captcha /
    // rate-limit / IP gates (those are enquiry-submit concerns). Placed
    // before the /submit path gate so /offers isn't swallowed by the 404.
    const { pathname } = new URL(request.url);
    if (pathname === '/offers') {
      if (request.method !== 'GET') {
        return jsonResponse({ ok: false, error: 'method' }, 405, request, env);
      }
      try {
        // One cached read gives BOTH the offers and the seasonal rate bands.
        // The bands feed the home room cards' "From €X / night" (their
        // minimum) as `fromPrice`. Offers are already the PUBLIC shape
        // (parseWebsiteOffers never carries Note/Kind/Status).
        const { offers, bands } = await getCachedSheetData(env);
        const fromPrice = minBandRate(bands); // whole euro, or null if no bands
        return jsonCacheableResponse(
          { ok: true, offers, fromPrice },
          200,
          request,
          env,
          60
        );
      } catch {
        // Generic log only — never echo err.message (could leak SA key fragments).
        console.error('offers.fetch failed');
        return jsonResponse({ ok: false, error: 'offers-unavailable' }, 502, request, env);
      }
    }

    // Price route — POST /price only. Computes the TOTAL for a guest's
    // selected dates (and bungalow) server-side: the first offer in sheet order
    // that applies, else the regular price (pricing.bestPrice). Read-only like
    // /offers (no captcha/IP/rate-limit gate — a pricing lookup must not consume
    // the enquiry rate budget). Placed before the /submit path gate so it isn't
    // swallowed by the 404.
    if (pathname === '/price') {
      if (request.method !== 'POST') {
        return jsonResponse({ ok: false, error: 'method' }, 405, request, env);
      }
      const ct = (request.headers.get('content-type') || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        return jsonResponse({ ok: false, error: 'content-type' }, 415, request, env);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: 'bad-request' }, 400, request, env);
      }
      if (!body || typeof body !== 'object') {
        return jsonResponse({ ok: false, error: 'bad-request' }, 400, request, env);
      }
      const checkin = typeof body.checkin === 'string' ? body.checkin : '';
      const checkout = typeof body.checkout === 'string' ? body.checkout : '';
      // Strict ISO shape; the pricing engine re-validates real dates + ordering.
      const ISO = /^\d{4}-\d{2}-\d{2}$/;
      if (!ISO.test(checkin) || !ISO.test(checkout) || !(checkin < checkout)) {
        return jsonResponse({ ok: false, error: 'bad-dates' }, 400, request, env);
      }
      // Bungalow: the calendars send '1'|'2'|'3'; 'B1'..'B3' is accepted too.
      // Anything else (or none) → null, which matches only 'Any' offers.
      const b = String(body.bungalow ?? '').trim().toUpperCase();
      const bungalow = /^[123]$/.test(b) ? `B${b}` : (/^B[123]$/.test(b) ? b : null);
      let offers;
      let bands;
      try {
        // Both from the same 60s cache entry (one parallel read of the sheet).
        ({ offers, bands } = await getCachedSheetData(env));
      } catch {
        console.error('price.sheet-fetch failed');
        return jsonResponse({ ok: false, error: 'price-unavailable' }, 502, request, env);
      }
      // An EMPTY rate table is a transient bad read / misconfiguration, not bad
      // user dates: 502 (retryable; the empty read is never cached) instead of
      // a 400 that would silently blank the enquiry's price.
      if (bands.length === 0) {
        console.error('price.no-rate-bands');
        return jsonResponse({ ok: false, error: 'price-unavailable' }, 502, request, env);
      }
      const r = bestPrice(offers, checkin, checkout, bands, bungalow);
      if (r === null) {
        // An impossible date (e.g. 2027-02-30) or a night outside every
        // seasonal band — we never guess a price.
        return jsonResponse({ ok: false, error: 'bad-dates' }, 400, request, env);
      }
      // Total in euros with cents (e.g. 472.5). `offer` names the applied
      // offer so the page can say which deal the price includes.
      const offer = r.applied ? { titleBg: r.offer.titleBg, titleEn: r.offer.titleEn } : null;
      return jsonResponse({ ok: true, total: r.total, applied: r.applied, offer }, 200, request, env);
    }

    // 2. Path gate — Worker has exactly one route. Refuse everything else
    //    with 404 so future additional routes can't be accidentally
    //    exposed by a path-traversal-style POST.
    if (pathname !== '/submit') {
      return jsonResponse(
        { ok: false, error: 'not-found' },
        404,
        request,
        env,
      );
    }

    // 3. Method gate
    if (request.method !== 'POST') {
      return jsonResponse(
        { ok: false, error: 'method' },
        405,
        request,
        env,
      );
    }

    // 3. Content-type detect
    const ct = (request.headers.get('content-type') || '').toLowerCase();
    const isJson = ct.startsWith('application/json');
    const isForm = ct.startsWith('application/x-www-form-urlencoded');
    if (!isJson && !isForm) {
      return jsonResponse(
        { ok: false, error: 'content-type' },
        415,
        request,
        env,
      );
    }

    // 3b. Body-size cap — fast reject before parsing.
    //     Workers' default body cap is ~100 MB which would let an attacker
    //     send a 50 MB JSON, get it materialised into memory inside the
    //     isolate, and only THEN be rejected at the MAX_MESSAGE_LEN=2000
    //     gate in validation.js. Pre-cap on Content-Length closes that
    //     DoS amplification path before we touch the body.
    //
    //     Realistic upper bound: name(120) + email(254) + phone(40) +
    //     dates(2×10) + party(3×2) + message(2000) + consent(5) +
    //     captcha token(~600) + alt_url(254) + framing(JSON keys,
    //     quotes, commas) ≈ 4 KB. We use 16 KB to leave room for
    //     URL-encoded form padding and future captcha-token growth.
    //
    //     Content-Length is attacker-controlled so this is "cheap reject
    //     for the honest case", not a hard guarantee. The validator below
    //     enforces the per-field caps that DO bind.
    const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
    if (contentLength > 16 * 1024) {
      return jsonResponse(
        { ok: false, error: 'too-large' },
        413,
        request,
        env,
      );
    }

    // 4. Rate-limit (per hashed IP)
    //    cf-connecting-ip is set on every request that reaches a Cloudflare
    //    Worker from a real client. If it's missing, we're being hit by
    //    something off-band (a local-dev proxy, a misconfigured tunnel) —
    //    bail with 400 rather than lumping all anonymous callers into one
    //    shared rate-limit bucket (which would let one abusive caller
    //    starve everyone else).
    const ip = request.headers.get('cf-connecting-ip');
    if (!ip) {
      return jsonResponse(
        { ok: false, error: 'no-ip' },
        400,
        request,
        env,
      );
    }
    let ipHash;
    try {
      ipHash = await hashIp(ip, env.IP_HASH_SALT);
    } catch {
      // Salt missing / too short — refuse to use unsalted hashes (the
      // privacy policy promises salted). 500 because this is a config
      // issue we (the operator) caused, not a client-correctable one.
      console.error('ip-hash-salt-missing — refusing to proceed without salted IP hashes');
      return jsonResponse(
        { ok: false, error: 'downstream' },
        500,
        request,
        env,
      );
    }
    if (!checkRateLimit(ipHash)) {
      // Rate-limit fires BEFORE we parse the body, so we don't know the
      // client's declared locale yet — the redirect goes to the default
      // locale's URL. Acceptable trade-off: rate-limited callers are
      // usually abusive traffic where locale UX doesn't matter, and
      // solving it would require parsing the body twice (once cheaply
      // for locale, once fully after the rate-limit check) which is
      // more surface for bugs than it's worth.
      return bail(
        isJson,
        { ok: false, error: 'rate-limit' },
        429,
        '/enquiries/?err=rate-limit',
        request,
        env,
        DEFAULT_LOCALE,
      );
    }

    // 5. Parse body
    let body;
    try {
      if (isJson) {
        body = await request.json();
      } else {
        const fd = await request.formData();
        body = Object.fromEntries(fd.entries());
      }
    } catch {
      return bail(
        isJson,
        { ok: false, error: 'validation', fields: ['body'] },
        400,
        '/enquiries/?err=validation',
        request,
        env,
        DEFAULT_LOCALE,
      );
    }
    if (!body || typeof body !== 'object') {
      return bail(
        isJson,
        { ok: false, error: 'validation', fields: ['body'] },
        400,
        '/enquiries/?err=validation',
        request,
        env,
        DEFAULT_LOCALE,
      );
    }

    // Sniff the client's declared locale from the raw body — used to
    // build a locale-aware redirect on subsequent bail paths. Full
    // validation happens below; sniffLocale mirrors the validator's
    // allowlist so an invalid value degrades to the default here too.
    const localeFromBody = sniffLocale(body);

    // 6. Server-side validation
    //    Must run BEFORE the honeypot trip — otherwise a bot that
    //    submits ONLY the honeypot (empty body otherwise) gets a 200/303
    //    success while a real user with the same empty body gets a 400.
    //    That divergence is exactly the signal a probing bot can read.
    //    By validating first, both bots and real users must produce a
    //    complete body before the honeypot is even checked; only then
    //    can the silent-trip pretend-to-succeed without giving any
    //    observable signal back. Mirrors enquiry.js's client-side
    //    ordering (see enquiry.js honeypot/silent-success handling).
    const validation = validateBody(body);
    if (!validation.ok) {
      return bail(
        isJson,
        { ok: false, error: 'validation', fields: validation.invalidFields },
        400,
        '/enquiries/?err=validation',
        request,
        env,
        localeFromBody,
      );
    }
    // From here on, validation.cleaned.locale is the authoritative locale
    // (the sniffed value matches, but the cleaned version is what the
    // Sheet write and later bail() calls should use).
    const locale = validation.cleaned.locale;

    // 7. Honeypot — silently treat as success WITHOUT writing.
    //    Matches enquiry.js's client-side silent trip so bots can't
    //    distinguish trip from real success. Note this fires only AFTER
    //    validation has passed, so the success response is
    //    indistinguishable from a genuine valid submit.
    const honeypotVal = typeof body.alt_url === 'string' ? body.alt_url.trim() : '';
    if (honeypotVal !== '') {
      // Verify the supplied token but discard the result — we always
      // return success on honeypot trip.
      await verifyTurnstile(
        body['cf-turnstile-response'] || '',
        env.TURNSTILE_SECRET,
        ip,
      ).catch(() => null);
      return isJson
        ? jsonResponse({ ok: true }, 200, request, env)
        : redirectResponse('/enquiries/thanks/', request, env, locale);
    }

    // 8. Turnstile verify
    const captchaToken = body['cf-turnstile-response'] || '';
    const captchaResult = await verifyTurnstile(
      captchaToken,
      env.TURNSTILE_SECRET,
      ip,
    );
    if (!captchaResult.success) {
      return bail(
        isJson,
        { ok: false, error: 'captcha' },
        403,
        '/enquiries/?err=captcha',
        request,
        env,
        locale,
      );
    }

    // 9. Price — worked out by the Worker for the enquiry's own dates and
    //    bungalow (same engine as /price); the browser's ?price is NOT trusted.
    //    If the prices/offers can't be read, the enquiry is still saved, just
    //    without a price. Column B gets the guest's bungalow, or — when the
    //    price came from an offer for any bungalow — "Any".
    const cleaned = validation.cleaned;
    let price = '';
    let bungalow = cleaned.bungalow || '';
    // At most PRICE_LOOKUP_MS: a slow/hanging Sheets read must never hold up
    // saving the enquiry — it is saved without a price instead.
    let timer;
    try {
      const { offers, bands } = await Promise.race([
        getCachedSheetData(env),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('price-timeout')), PRICE_LOOKUP_MS); }),
      ]);
      const r = bestPrice(offers, cleaned.checkin, cleaned.checkout, bands, cleaned.bungalow || null);
      if (r) {
        price = r.total;
        if (r.applied && !bungalow) bungalow = r.offer.bungalow; // 'Any'
      }
    } catch {
      console.error('submit.price-unavailable');
    } finally {
      clearTimeout(timer);
    }

    // 10. Write to the Website enquiries tab
    try {
      await appendEnquiry(env, { ...cleaned, now: new Date(), price, bungalow });
    } catch {
      // Generic log only — never echo the underlying error (could leak SA fragments).
      console.error('sheets.append failed');
      return bail(
        isJson,
        { ok: false, error: 'downstream' },
        502,
        '/enquiries/?err=downstream',
        request,
        env,
        locale,
      );
    }

    // 11. Success
    return isJson
      ? jsonResponse({ ok: true }, 200, request, env)
      : redirectResponse('/enquiries/thanks/', request, env, locale);
  },
};
