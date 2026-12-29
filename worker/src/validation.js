// Server-side validation that mirrors `assets/js/enquiry.js` on the
// frontend. Deliberate duplication: the Worker NEVER trusts the client,
// and the client copy is for instant UX feedback only.
//
// Every accepted field is also SANITISED before going into the sheet:
// trim, length-cap, formula-injection neutraliser (prepend "'" if first
// char is one of `= + - @`). The cleaned values are returned in
// `result.cleaned` keyed by column name in the Website enquiries tab.

// Mirrors enquiry.js (EMAIL_RE — kept byte-identical, locked by
// assets/js/__tests__/enquiry-email-regex.test.mjs)
const EMAIL_RE = /^[^\s@.]+(?:\.[^\s@.]+)*@[^\s@.]+(?:\.[^\s@.]+)*\.[^\s@.]{2,}$/;
// Mirrors enquiry.js (PHONE_RE)
const PHONE_RE = /^\+?(?=[\d\s\-()]*\d)[\d\s\-()]{7,}$/;
// Mirrors enquiry.js (MAX_* field-length caps)
const MAX_NAME_LEN = 120;
const MAX_EMAIL_LEN = 254;
const MAX_PHONE_LEN = 40;
const MAX_MESSAGE_LEN = 2000;

const ALLOWED_ADULTS = new Set(['1', '2', '3', '4']);

// Locale field — optional, defaults to the site's default locale ('en').
// The Worker uses this for:
//   - Building a locale-aware redirect back on the no-JS form path
//     (bg → /bg/enquiries/thanks/ etc)
//   - Writing a "Locale" column on the Sheet so the reply-back operator
//     knows which language to answer in
// Kept as a plain allowlist (mirror of the site's locales/*.json set)
// rather than a regex/anything-goes so a typo or injected value degrades
// to the default rather than routing to /xx/ (which would 404).
const ALLOWED_LOCALES = new Set(['en', 'bg']);
const DEFAULT_LOCALE = 'en';

// Bungalow — optional metadata. The /stay/ pill sends a compact key ('1'|'2'|
// '3'); we map it to the sheet's bungalow key (B1/B2/B3) written to Column B of the Website enquiries
// sheet. The label is authored HERE (never taken from the client), so a spoofed
// value can only ever select a known label or fall through to '' (blank).
// The bungalow keys used across the 2027 sheet (Bookings, Website offers).
const BUNGALOW_LABELS = { '1': 'B1', '2': 'B2', '3': 'B3' };
// Children and Infants are OPTIONAL. The form's default state shows a
// label-style placeholder ("CHILDREN" / "INFANTS") whose <option> has
// an empty value, and includes "-" as a real selectable option meaning
// "none". Both translate to "0" on the wire (see normaliseOptionalCount
// below). The historical sheet schema is numeric — keeping it numeric
// avoids breaking the existing pivot/sort behaviour in the spreadsheet.
//
// API-contract note: ALL THREE of these are accepted and normalised
// to "0" by normaliseOptionalCount —
//   - the literal "-"
//   - the empty string (placeholder option selected)
//   - the key omitted entirely from the JSON body (String(undefined ?? '')
//     coerces to '' which is in the allowlist)
// Pre-#41 polish, omitting the key was a 400 validation error. First-
// party callers (assets/js/enquiry.js) always send the key because the
// <select>.value reads as '' rather than undefined, so no real client is
// affected. Documented here so future tests / third-party integrations
// don't get tripped up by the silent acceptance.
const ALLOWED_OPTIONAL_COUNT = new Set(['', '-', '0', '1', '2', '3', '4']);

// Infants and Pets — OPTIONAL, tighter 0..2 ceiling than children's 0..4.
// Same ''/'-'/omitted → '0' normalisation (via normaliseOptionalCount), but
// values of 3 or 4 are rejected. The client stepper caps both at 2. This is
// the server-side half of the party-size parity the stepper enforces (the
// other half, adults+children ≤ 4, is the COMBINED_MAX check below).
const ALLOWED_INFANTS = new Set(['', '-', '0', '1', '2']);
const ALLOWED_PETS = new Set(['', '-', '0', '1', '2']);

// adults + children must not exceed this. Enforced client-side by the guest
// stepper (assets/js/enquiry.js) and re-checked here so a hand-crafted POST
// can't write an out-of-policy party into the enquiries sheet.
const COMBINED_MAX = 4;

function normaliseOptionalCount(raw) {
  if (raw === '' || raw === '-') return '0';
  return raw;
}

// Date — YYYY-MM-DD (what enquiry.js sends in JS mode) OR dd/mm/yyyy
// (what flatpickr renders into the no-JS submitted input value).
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DMY_DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;

// Formula-injection neutraliser.
//
// Sheets / Excel / any spreadsheet tool treat a cell value whose FIRST
// character is one of `= + - @` as a formula. We force-text such values
// by prepending an apostrophe — Sheets honours `'` as a text marker.
//
// We also catch a few sneakier paths:
//   - Tab (\t) as a leading char (some imports split on tab, leaving
//     the post-tab content as the cell value with the formula prefix
//     intact).
//   - Unicode lookalikes for the ASCII triggers: fullwidth equals (U+FF1D),
//     minus (U+2212), hyphen (U+2010/U+2011), fullwidth plus (U+FF0B),
//     fullwidth at (U+FF20). Some export/normalisation tools convert
//     these to ASCII at write time, re-enabling the attack.
//   - A newline followed by a formula trigger — multi-line message
//     fields render as a single cell in Sheets, but downstream tools
//     (some CSV-to-Excel re-import paths) split on newline and treat
//     each line as a separate cell. We break the post-newline trigger
//     with a zero-width space.
//
// Defence-in-depth, paranoid for a hobby site, but cheap.

const LEADING_FORMULA_RE = /^[=+\-@\t＝−‐‑＋＠]/;
const NEWLINE_FORMULA_RE = /([\r\n])([=+\-@\t＝−‐‑＋＠])/g;
const ZWSP = '​';

function neutraliseFormula(s) {
  if (typeof s !== 'string' || s.length === 0) return s;
  let out = LEADING_FORMULA_RE.test(s) ? `'${s}` : s;
  out = out.replace(NEWLINE_FORMULA_RE, `$1${ZWSP}$2`);
  return out;
}

// Parse YYYY-MM-DD / dd/mm/yyyy → { iso, date } or null.
function parseDate(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  let y, m, d;
  let match = trimmed.match(ISO_DATE_RE);
  if (match) {
    [, y, m, d] = match;
  } else {
    match = trimmed.match(DMY_DATE_RE);
    if (!match) return null;
    [, d, m, y] = match;
  }
  const year = parseInt(y, 10);
  const month = parseInt(m, 10);
  const day = parseInt(d, 10);
  if (year < 2024 || year > 2100) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  // Round-trip via UTC to catch invalid combos (e.g. Feb 30).
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  const iso = `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { iso, date: utc };
}

export function validateBody(body) {
  const invalid = [];
  const cleaned = {};

  const nameRaw = typeof body.name === 'string' ? body.name.trim() : '';
  if (nameRaw.length === 0 || nameRaw.length > MAX_NAME_LEN) {
    invalid.push('name');
  } else {
    cleaned.name = neutraliseFormula(nameRaw);
  }

  const emailRaw = typeof body.email === 'string' ? body.email.trim() : '';
  if (emailRaw.length === 0 || emailRaw.length > MAX_EMAIL_LEN || !EMAIL_RE.test(emailRaw)) {
    invalid.push('email');
  } else {
    cleaned.email = neutraliseFormula(emailRaw);
  }

  const phoneRaw = typeof body.phone === 'string' ? body.phone.trim() : '';
  if (phoneRaw.length === 0 || phoneRaw.length > MAX_PHONE_LEN || !PHONE_RE.test(phoneRaw)) {
    invalid.push('phone');
  } else {
    // PHONE_RE allows only digits, spaces, - ( ) and a leading +, so a phone
    // can never be a formula; no quote prefix (it would be stored literally).
    cleaned.phone = phoneRaw;
  }

  const checkin = parseDate(body.checkin);
  const checkout = parseDate(body.checkout);
  if (!checkin) invalid.push('checkin');
  if (!checkout) invalid.push('checkout');
  if (checkin && checkout) {
    // Check-in must be today or later; check-out must be strictly after check-in.
    const todayUTC = new Date();
    todayUTC.setUTCHours(0, 0, 0, 0);
    if (checkin.date < todayUTC) invalid.push('checkin');
    if (checkout.date <= checkin.date) invalid.push('checkout');
    cleaned.checkin = checkin.iso;
    cleaned.checkout = checkout.iso;
  }

  const adultsRaw = typeof body.adults === 'string' ? body.adults : String(body.adults ?? '');
  if (!ALLOWED_ADULTS.has(adultsRaw)) {
    invalid.push('adults');
  } else {
    cleaned.adults = adultsRaw;
  }

  const childrenRaw = typeof body.children === 'string' ? body.children : String(body.children ?? '');
  if (!ALLOWED_OPTIONAL_COUNT.has(childrenRaw)) {
    invalid.push('children');
  } else {
    cleaned.children = normaliseOptionalCount(childrenRaw);
  }

  const infantsRaw = typeof body.infants === 'string' ? body.infants : String(body.infants ?? '');
  if (!ALLOWED_INFANTS.has(infantsRaw)) {
    invalid.push('infants');
  } else {
    cleaned.infants = normaliseOptionalCount(infantsRaw);
  }

  // Pets — OPTIONAL, 0..2. Same placeholder/dash tolerance as children/
  // infants (normaliseOptionalCount maps ''/'-' → '0', and an omitted key
  // coerces to '' → '0'), but a tighter ceiling of 2 enforced by its own
  // allowlist. The client stepper caps at 2, so a real submission is always
  // in range; an out-of-range or junk value (e.g. '5') is rejected so a
  // hand-crafted body can't write a bad count into Column K. Written to the
  // sheet numerically, mirroring adults/children/infants.
  const petsRaw = typeof body.pets === 'string' ? body.pets : String(body.pets ?? '');
  if (!ALLOWED_PETS.has(petsRaw)) {
    invalid.push('pets');
  } else {
    cleaned.pets = normaliseOptionalCount(petsRaw);
  }

  // Combined party cap: adults + children ≤ COMBINED_MAX. Only meaningful
  // when both validated cleanly (otherwise their own invalid-field push
  // already fails the submission). Mirrors the client stepper, which trims
  // children so the sum never exceeds 4; a hand-crafted body that sends e.g.
  // adults=2 + children=3 is rejected here rather than written to the sheet.
  if (cleaned.adults !== undefined && cleaned.children !== undefined
      && Number(cleaned.adults) + Number(cleaned.children) > COMBINED_MAX) {
    invalid.push('children');
  }

  // Message — OPTIONAL, length-capped. Empty (after trim) is allowed so a
  // guest can enquire with just dates + party size. When present it's still
  // length-capped and formula-neutralised. Mirrors the client-side check in
  // assets/js/enquiry.js (also optional) — this is the belt-and-braces server
  // pass for anyone bypassing the browser.
  const messageRaw = typeof body.message === 'string' ? body.message : '';
  const messageTrimmed = messageRaw.trim();
  if (!messageTrimmed) {
    cleaned.message = '';
  } else if (messageRaw.length > MAX_MESSAGE_LEN) {
    invalid.push('message');
  } else {
    cleaned.message = neutraliseFormula(messageTrimmed);
  }

  // Consent — required, must be truthy ("true" / "on" / true).
  const consent = body.consent;
  const consentOk = consent === true || consent === 'true' || consent === 'on' || consent === '1';
  if (!consentOk) {
    invalid.push('consent');
  } else {
    cleaned.consent = 'true';
  }

  // Locale — optional. Unknown / missing / non-string values silently
  // fall back to DEFAULT_LOCALE. We deliberately do NOT invalidate the
  // whole submission on a bad locale field because the field is UX
  // metadata (redirect target, Sheet column label), not part of the
  // enquiry payload the user typed. Failing a legitimate submit because
  // some future middleware rewrote the locale key would be user-hostile.
  const localeRaw = typeof body.locale === 'string' ? body.locale.trim() : '';
  cleaned.locale = ALLOWED_LOCALES.has(localeRaw) ? localeRaw : DEFAULT_LOCALE;

  // Bungalow — optional. The /stay/ pill sends a compact key ('1'|'2'|'3');
  // it's absent on direct /enquiries/ visits or the generic "Send an enquiry"
  // CTA. We map the key to a human-readable label for the sheet and NEVER
  // trust a client-supplied label — an unknown or missing value degrades to
  // '' (blank Column B), never a 400. Same rationale as the locale field: this
  // is UX metadata (which bungalow to reply about), not typed enquiry content,
  // so a tampered value must not fail an otherwise-valid submission. Because
  // the label comes from our own map (not the client), no formula-neutralising
  // is needed.
  const bungalowRaw = String(body.bungalow ?? '').trim();
  cleaned.bungalow = BUNGALOW_LABELS[bungalowRaw] || '';

  // Price — optional metadata: the end price the guest is enquiring about, sent
  // as a bare number by the /stay/ pill (computed stay price) or a fixed-dates
  // offer (its offer price). Absent on a direct /enquiries/ visit. It is
  // CLIENT-ORIGINATED, so unlike the bungalow label (from our own map) we do not
  // trust it. We strip ONLY currency symbols and whitespace, then require a
  // plain amount with at most 2 decimals and a '.' separator ("472.50"). A
  // comma or a thousands separator means we can't trust the magnitude, so such
  // inputs — and any letters/junk/missing — degrade to '' (blank price column),
  // an honest blank rather than a wrong number. Never invalidates the
  // submission and never a formula, so no neutraliseFormula needed.
  const priceStripped = String(body.price ?? '').replace(/[\s€$£]/g, '');
  cleaned.price = /^\d{1,7}(?:\.\d{1,2})?$/.test(priceStripped) ? priceStripped : '';

  return invalid.length === 0
    ? { ok: true, cleaned }
    : { ok: false, invalidFields: invalid };
}
