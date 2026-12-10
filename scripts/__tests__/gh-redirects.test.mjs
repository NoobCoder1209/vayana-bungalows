// Tests for scripts/build-gh-redirects.mjs — what gets published at the OLD
// GitHub Pages address (noobcoder1209.github.io/vayana-bungalows/) so every
// old link lands on the same page at https://vayanadimare.com.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildRedirects, OLD_PAGES, OLD_SITEMAP_PAGES, OLD_ASSETS, NEW_ORIGIN, OLD_ORIGIN, OLD_BASE,
} from '../build-gh-redirects.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('constants: new origin + old GitHub Pages origin/base', () => {
  assert.equal(NEW_ORIGIN, 'https://vayanadimare.com');
  assert.equal(OLD_ORIGIN, 'https://noobcoder1209.github.io');
  assert.equal(OLD_BASE, '/vayana-bungalows');
});

test('OLD_PAGES is the frozen set the old site served (sitemap 14 + 4 noindex enquiry pages)', () => {
  // Captured from the live old sitemap on 2026-12-10, plus the enquiry/thanks
  // pages it served but kept out of the sitemap. Frozen on purpose: never
  // derive this from today's source tree.
  assert.deepEqual([...OLD_SITEMAP_PAGES].sort(), [
    '', 'bg/', 'bg/cancellation/', 'bg/contacts/', 'bg/destination/', 'bg/privacy/', 'bg/stay/', 'bg/terms/',
    'cancellation/', 'contacts/', 'destination/', 'privacy/', 'stay/', 'terms/',
  ]);
  assert.equal(OLD_PAGES.length, 18);
  for (const p of ['enquiries/', 'enquiries/thanks/', 'bg/enquiries/', 'bg/enquiries/thanks/']) {
    assert.ok(OLD_PAGES.includes(p), `missing ${p}`);
  }
  assert.equal(new Set(OLD_PAGES).size, OLD_PAGES.length, 'no duplicates');
});

function withBuild(fn) {
  const out = mkdtempSync(join(tmpdir(), 'gh-redirects-'));
  try { buildRedirects({ root: ROOT, outDir: out }); fn(out); } finally { rmSync(out, { recursive: true, force: true }); }
}

const attr = (html, re) => html.match(re)?.[1];

// Run an inline <script> against a fake location + localStorage.
function runScript(html, loc, stored = null, storageThrows = false) {
  const src = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  let replaced = null;
  const location = { ...loc, replace(u) { replaced = u; } };
  const localStorage = {
    getItem: (k) => { if (storageThrows) throw new Error('denied'); return k === 'vb.lang' ? stored : null; },
  };
  new Function('location', 'localStorage', src)(location, localStorage);
  return replaced;
}

test('every old page gets a stub whose canonical, meta refresh, og:url AND script target are the new URL', () => {
  withBuild((out) => {
    for (const p of OLD_PAGES) {
      const expected = `${NEW_ORIGIN}/${p}`;
      assert.match(expected, /^https:\/\/vayanadimare\.com\/[a-z0-9/-]*$/, `well-formed target ${expected}`);
      const html = readFileSync(join(out, `${p}index.html`), 'utf8');
      assert.equal(attr(html, /<link rel="canonical" href="([^"]+)"/), expected, `${p} canonical`);
      assert.equal(attr(html, /<meta http-equiv="refresh" content="0; url=([^"]+)"/), expected, `${p} refresh`);
      assert.equal(attr(html, /<meta property="og:url" content="([^"]+)"/), expected, `${p} og:url`);
      assert.equal(runScript(html, { pathname: `${OLD_BASE}/${p}`, search: '', hash: '' }), expected, `${p} script`);
    }
  });
});

test('stubs are NOT noindex (that would undo the move); only the 404 is', () => {
  withBuild((out) => {
    for (const p of OLD_PAGES) {
      assert.doesNotMatch(readFileSync(join(out, `${p}index.html`), 'utf8'), /noindex/i, p);
    }
    assert.match(readFileSync(join(out, '404.html'), 'utf8'), /<meta name="robots" content="noindex">/);
  });
});

test('share previews: og:image on the new domain (stay pages use og-stay), old image paths still served', () => {
  withBuild((out) => {
    const og = (p) => attr(readFileSync(join(out, `${p}index.html`), 'utf8'), /<meta property="og:image" content="([^"]+)"/);
    assert.equal(og(''), `${NEW_ORIGIN}/og-home.jpg`);
    assert.equal(og('stay/'), `${NEW_ORIGIN}/og-stay.jpg`);
    assert.equal(og('bg/stay/'), `${NEW_ORIGIN}/og-stay.jpg`);
    for (const a of OLD_ASSETS) {
      assert.deepEqual(readFileSync(join(out, a)), readFileSync(join(ROOT, 'public', a)), `${a} copied unchanged`);
    }
  });
});

test('old sitemap.xml is republished with the 14 old URLs', () => {
  withBuild((out) => {
    const xml = readFileSync(join(out, 'sitemap.xml'), 'utf8');
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort();
    assert.deepEqual(locs, OLD_SITEMAP_PAGES.map((p) => `${OLD_ORIGIN}${OLD_BASE}/${p}`).sort());
  });
});

test('artifact holds only stubs, 404, sitemap and the share images (no old site JS/CSS)', () => {
  withBuild((out) => {
    const entries = readdirSync(out, { recursive: true }).map(String);
    assert.ok(!entries.some((f) => f.startsWith('assets')), 'no assets/');
    assert.ok(!entries.some((f) => /\.(js|css)$/.test(f)), 'no js/css');
  });
});

test('stub script keeps the query string and hash (booking dates, offers)', () => {
  withBuild((out) => {
    const html = readFileSync(join(out, 'enquiries/index.html'), 'utf8');
    assert.equal(
      runScript(html, { pathname: '/vayana-bungalows/enquiries/', search: '?checkin=2027-06-10&offer=Summer', hash: '#form' }),
      'https://vayanadimare.com/enquiries/?checkin=2027-06-10&offer=Summer#form',
    );
  });
});

test('a language choice stored on the old site is carried over as ?lang= (so the new site honours it)', () => {
  withBuild((out) => {
    const stay = readFileSync(join(out, 'stay/index.html'), 'utf8');
    const go = (search, stored, throws) => runScript(stay, { pathname: '/vayana-bungalows/stay/', search, hash: '' }, stored, throws);
    assert.equal(go('', 'en'), 'https://vayanadimare.com/stay/?lang=en');
    assert.equal(go('?checkin=1', 'bg'), 'https://vayanadimare.com/stay/?checkin=1&lang=bg');
    assert.equal(go('?lang=bg', 'en'), 'https://vayanadimare.com/stay/?lang=bg', 'an explicit ?lang= wins');
    assert.equal(go('', 'xx'), 'https://vayanadimare.com/stay/', 'unknown values ignored');
    assert.equal(go('', null), 'https://vayanadimare.com/stay/');
    assert.equal(go('', 'en', true), 'https://vayanadimare.com/stay/', 'storage denied (Safari private) → plain forward');
  });
});

test('404 catch-all maps any old path under /vayana-bungalows to the new domain, keeping query, hash, choice', () => {
  withBuild((out) => {
    const html = readFileSync(join(out, '404.html'), 'utf8');
    const go = (pathname, search = '', hash = '', stored = null) => runScript(html, { pathname, search, hash }, stored);
    assert.equal(go('/vayana-bungalows/assets/old-123.webp'), 'https://vayanadimare.com/assets/old-123.webp');
    assert.equal(go('/vayana-bungalows/old/page/', '?a=1', '#h'), 'https://vayanadimare.com/old/page/?a=1#h');
    assert.equal(go('/vayana-bungalows/old/', '', '', 'en'), 'https://vayanadimare.com/old/?lang=en');
    // Defensive (GitHub 301s these to the trailing-slash form first).
    assert.equal(go('/vayana-bungalows'), 'https://vayanadimare.com/');
    for (const p of ['/vayana-bungalows//evil.example/x', '/vayana-bungalows/\\evil.example', '/vayana-bungalows/@evil.example']) {
      assert.equal(new URL(go(p)).host, 'vayanadimare.com', p);
    }
  });
});
