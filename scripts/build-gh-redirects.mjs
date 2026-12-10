#!/usr/bin/env node
// scripts/build-gh-redirects.mjs
//
// Builds what is published at the OLD GitHub Pages address
// (https://noobcoder1209.github.io/vayana-bungalows/) after the move to
// Cloudflare Pages at https://vayanadimare.com:
//
//   - a redirect stub for every page the old site served (EN + BG mirror),
//     forwarding to the same page on the new domain and keeping ?query#hash
//     (booking dates, ?offer=);
//   - a catch-all 404.html for any other old URL;
//   - the old sitemap.xml (old URLs), so search engines re-crawl them and see
//     the redirects sooner;
//   - the two share images at their old paths, so old Facebook/Viber shares
//     keep their preview image.
//
// GitHub Pages can't send HTTP redirects, so each stub uses the standard
// static-host pattern: an inline script (runs first, keeps ?query#hash, and
// carries over a language choice made on the old site), a 0-second meta
// refresh (no-JS fallback — it can't keep the query, which is acceptable for a
// fallback), a canonical link to the new URL (an instant refresh + canonical
// is treated as a move), OG tags for share previews, and a visible bilingual
// link. Stubs must NOT be noindex: that would undo the move.
//
// The page list is FROZEN to what the old site actually served (its sitemap
// plus the noindex enquiry/thanks pages, captured 2026-12-10) — not derived
// from today's source tree, so renaming or removing a page later can never
// silently drop an old URL's redirect.
//
// Usage: node scripts/build-gh-redirects.mjs [outDir]   (default gh-redirects/)
// Published by .github/workflows/github-pages-redirects.yml.

import { mkdirSync, writeFileSync, rmSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NEW_ORIGIN = 'https://vayanadimare.com';
export const OLD_ORIGIN = 'https://noobcoder1209.github.io';
export const OLD_BASE = '/vayana-bungalows'; // the old GitHub Pages project path

// Every page the old site served, as directory paths under OLD_BASE ('' =
// home). Frozen; do not derive. The first 14 were in its sitemap.xml.
export const OLD_SITEMAP_PAGES = [
  '', 'stay/', 'destination/', 'contacts/', 'privacy/', 'terms/', 'cancellation/',
  'bg/', 'bg/stay/', 'bg/destination/', 'bg/contacts/', 'bg/privacy/', 'bg/terms/', 'bg/cancellation/',
];
// Served but noindex on the old site (not in its sitemap) — still linked to.
const OLD_NOINDEX_PAGES = ['enquiries/', 'enquiries/thanks/', 'bg/enquiries/', 'bg/enquiries/thanks/'];
export const OLD_PAGES = [...OLD_SITEMAP_PAGES, ...OLD_NOINDEX_PAGES];

// Share images at their old paths (copied from public/, unchanged files).
export const OLD_ASSETS = ['og-home.jpg', 'og-stay.jpg'];

const escapeAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Inline script shared by stubs and the 404: carry an explicit language choice
// stored on the OLD origin (localStorage['vb.lang'], written by the old
// lang.js) over as ?lang=, which the new site's boot script and first-visit
// middleware honour (and turn into its vb_lang cookie). Without it, a visitor
// in Bulgaria who had chosen English would be auto-redirected to /bg/.
function forwardScript(targetExpr) {
  return `var s=location.search;`
    + `try{var l=localStorage.getItem('vb.lang');`
    + `if((l==='en'||l==='bg')&&!/[?&]lang=/.test(s)){s=(s?s+'&':'?')+'lang='+l;}}catch(e){}`
    + `location.replace(${targetExpr}+s+location.hash);`;
}

const HEAD_META = '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">';
const TITLE = 'Vayana Bungalows has moved · vayanadimare.com';

function body(href) {
  const h = escapeAttr(href);
  return `<p>Vayana Bungalows has moved to <a href="${h}">vayanadimare.com</a>.</p>
<p lang="bg">Vayana Bungalows се премести на <a href="${h}">vayanadimare.com</a>.</p>`;
}

/** Stub for one old page: forwards to `target`, keeping ?query, #hash, language choice. */
export function stubHtml(target, ogImage) {
  const t = escapeAttr(target);
  return `<!doctype html>
<html lang="en">
<head>
${HEAD_META}
<title>${TITLE}</title>
<link rel="canonical" href="${t}">
<meta property="og:url" content="${t}">
<meta property="og:title" content="Vayana Bungalows">
<meta property="og:image" content="${escapeAttr(ogImage)}">
<script>${forwardScript(JSON.stringify(target))}</script>
<meta http-equiv="refresh" content="0; url=${t}">
</head>
<body>
${body(target)}
</body>
</html>
`;
}

/**
 * Catch-all for any other old URL: GitHub Pages serves the project's
 * 404.html for every missing path under /vayana-bungalows/. Strip that prefix
 * and forward to the same path on the new domain. The origin is a fixed
 * string, so a crafted path can't change the host. Without JS, go home.
 */
export function notFoundHtml() {
  const home = `${NEW_ORIGIN}/`;
  const prefix = `${OLD_BASE}/`;
  const target = `(function(){var p=location.pathname;`
    + `if(p===${JSON.stringify(OLD_BASE)}||p.indexOf(${JSON.stringify(prefix)})===0)p=p.slice(${OLD_BASE.length});`
    + `if(p.charAt(0)!=='/')p='/'+p;return ${JSON.stringify(NEW_ORIGIN)}+p;})()`;
  return `<!doctype html>
<html lang="en">
<head>
${HEAD_META}
<meta name="robots" content="noindex">
<title>${TITLE}</title>
<script>${forwardScript(target)}</script>
<meta http-equiv="refresh" content="0; url=${escapeAttr(home)}">
</head>
<body>
${body(home)}
</body>
</html>
`;
}

/** The old sitemap, unchanged in content: the OLD URLs (which now redirect). */
export function oldSitemapXml() {
  const urls = OLD_SITEMAP_PAGES.map((p) => `  <url><loc>${OLD_ORIGIN}${OLD_BASE}/${p}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

const ogImageFor = (page) => `${NEW_ORIGIN}/${/(^|\/)stay\/$/.test(page) ? 'og-stay.jpg' : 'og-home.jpg'}`;

/** Write the whole artifact into outDir. `root` is the repo root (for public/). */
export function buildRedirects({ root, outDir }) {
  rmSync(outDir, { recursive: true, force: true });
  const write = (rel, content) => {
    const f = join(outDir, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, content);
  };
  for (const p of OLD_PAGES) write(`${p}index.html`, stubHtml(`${NEW_ORIGIN}/${p}`, ogImageFor(p)));
  write('404.html', notFoundHtml());
  write('sitemap.xml', oldSitemapXml());
  for (const a of OLD_ASSETS) copyFileSync(join(root, 'public', a), join(outDir, a));
  return OLD_PAGES.length + 2 + OLD_ASSETS.length;
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outDir = resolve(root, process.argv[2] || 'gh-redirects');
  const n = buildRedirects({ root, outDir });
  console.log(`[gh-redirects] wrote ${n} files to ${outDir}`);
}
