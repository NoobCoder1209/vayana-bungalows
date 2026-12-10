// Tests for scripts/build-gh-redirects.mjs — the generator for the redirect
// stubs published to the OLD GitHub Pages address
// (noobcoder1209.github.io/vayana-bungalows/) so every old link lands on the
// same page at https://vayanadimare.com.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPages, buildRedirects, NEW_ORIGIN, OLD_BASE } from '../build-gh-redirects.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('constants: new origin + old GitHub Pages base path', () => {
  assert.equal(NEW_ORIGIN, 'https://vayanadimare.com');
  assert.equal(OLD_BASE, '/vayana-bungalows');
});

test('listPages: every source page (incl. nested thanks), nothing from build/config dirs', () => {
  const pages = listPages(ROOT);
  for (const p of ['index.html', 'stay/index.html', 'destination/index.html', 'contacts/index.html',
    'enquiries/index.html', 'enquiries/thanks/index.html', 'privacy/index.html', 'terms/index.html',
    'cancellation/index.html']) {
    assert.ok(pages.includes(p), `missing ${p}`);
  }
  assert.equal(pages.length, 9, `expected 9 EN source pages, got ${pages.length}: ${pages.join(', ')}`);
  assert.ok(!pages.some((p) => /^(public|dist|node_modules|docs|worker|functions|edge|scripts|assets)\//.test(p)));
});

test('the source page list matches the pages Vite actually builds (vite.config.js INPUTS)', () => {
  // INPUTS is the build's source of truth; a page added there must get a stub.
  const cfg = readFileSync(join(ROOT, 'vite.config.js'), 'utf8');
  const block = cfg.slice(cfg.indexOf('const INPUTS = {'), cfg.indexOf('};', cfg.indexOf('const INPUTS = {')));
  const inputs = [...block.matchAll(/resolve\(__dirname, '([^']+)'\)/g)].map((m) => m[1]).sort();
  assert.ok(inputs.length > 0, 'could not read INPUTS from vite.config.js');
  assert.deepEqual(listPages(ROOT).sort(), inputs);
});

function withBuild(fn) {
  const out = mkdtempSync(join(tmpdir(), 'gh-redirects-'));
  try { buildRedirects({ root: ROOT, outDir: out }); fn(out); } finally { rmSync(out, { recursive: true, force: true }); }
}

const targetOf = (html) => ({
  canonical: html.match(/<link rel="canonical" href="([^"]+)"/)?.[1],
  refresh: html.match(/<meta http-equiv="refresh" content="0; url=([^"]+)"/)?.[1],
});

test('buildRedirects: one stub per EN page and per BG mirror, each pointing at the same page on the new domain', () => {
  withBuild((out) => {
    for (const p of listPages(ROOT)) {
      const dir = p.replace(/index\.html$/, '');
      for (const [rel, expected] of [
        [p, `${NEW_ORIGIN}/${dir}`],
        [`bg/${p}`, `${NEW_ORIGIN}/bg/${dir}`],
      ]) {
        const f = join(out, rel);
        assert.ok(existsSync(f), `stub missing for ${rel}`);
        const t = targetOf(readFileSync(f, 'utf8'));
        assert.equal(t.canonical, expected, `${rel} canonical`);
        assert.equal(t.refresh, expected, `${rel} meta refresh`);
      }
    }
    assert.ok(existsSync(join(out, '404.html')), 'catch-all 404.html');
  });
});

test('stubs are bilingual, carry a visible link, and no site assets', () => {
  withBuild((out) => {
    const html = readFileSync(join(out, 'stay/index.html'), 'utf8');
    assert.match(html, /<a href="https:\/\/vayanadimare\.com\/stay\/">vayanadimare\.com<\/a>/);
    assert.match(html, /lang="bg"/);
    // Only the stubs ship: no old JS/CSS/images that could keep the stale site alive.
    const entries = readdirSync(out, { recursive: true }).map(String);
    assert.ok(!entries.some((e) => e.startsWith('assets')), 'no assets/ in the redirect artifact');
  });
});

// Run a stub's inline <script> against a fake location.
function runScript(html, loc) {
  const src = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  let replaced = null;
  const location = { ...loc, replace(u) { replaced = u; } };
  new Function('location', src)(location);
  return replaced;
}

test('page stub script keeps the query string and hash (booking dates, offers)', () => {
  withBuild((out) => {
    const html = readFileSync(join(out, 'enquiries/index.html'), 'utf8');
    assert.equal(
      runScript(html, { pathname: '/vayana-bungalows/enquiries/', search: '?checkin=2027-06-10&offer=Summer', hash: '#form' }),
      'https://vayanadimare.com/enquiries/?checkin=2027-06-10&offer=Summer#form',
    );
    assert.equal(runScript(html, { pathname: '/vayana-bungalows/enquiries/', search: '', hash: '' }),
      'https://vayanadimare.com/enquiries/');
  });
});

test('404 catch-all maps any old path under /vayana-bungalows to the new domain', () => {
  withBuild((out) => {
    const html = readFileSync(join(out, '404.html'), 'utf8');
    const go = (pathname, search = '', hash = '') => runScript(html, { pathname, search, hash });
    assert.equal(go('/vayana-bungalows/stay', '?x=1'), 'https://vayanadimare.com/stay?x=1');
    assert.equal(go('/vayana-bungalows/assets/old-123.webp'), 'https://vayanadimare.com/assets/old-123.webp');
    assert.equal(go('/vayana-bungalows'), 'https://vayanadimare.com/');
    assert.equal(go('/vayana-bungalows/'), 'https://vayanadimare.com/');
    // Host is fixed — a crafted path can't turn it into another site.
    const evil = go('/vayana-bungalows//evil.example/x');
    assert.ok(evil.startsWith('https://vayanadimare.com/'), evil);
    assert.match(html, /<meta name="robots" content="noindex">/);
  });
});
