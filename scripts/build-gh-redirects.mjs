#!/usr/bin/env node
// scripts/build-gh-redirects.mjs
//
// Builds the redirect stubs published to the OLD GitHub Pages address
// (https://noobcoder1209.github.io/vayana-bungalows/) after the move to
// Cloudflare Pages at https://vayanadimare.com. Every old page URL — EN and its
// BG mirror — becomes a tiny page that forwards to the same page on the new
// domain, keeping the query string and #hash (booking dates, ?offer=). A
// catch-all 404.html forwards any other old URL.
//
// GitHub Pages can't send HTTP redirects, so each stub uses the standard
// static-host pattern: an inline script (runs first, keeps ?query#hash), a
// 0-second meta refresh (no-JS fallback), a canonical link to the new URL
// (search engines treat an instant meta refresh + canonical as a move), and a
// visible bilingual link. No site assets are shipped — only these stubs.
//
// Usage: node scripts/build-gh-redirects.mjs [outDir]   (default gh-redirects/)
// Published by .github/workflows/github-pages-redirects.yml.

import { readdirSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NEW_ORIGIN = 'https://vayanadimare.com';
export const OLD_BASE = '/vayana-bungalows'; // the old GitHub Pages project path

// Directories that never hold site pages.
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'public', 'docs', 'worker', 'functions', 'edge', 'scripts',
  'assets', 'locales', 'gh-redirects', 'bg',
]);

/**
 * Source pages as root-relative paths ('index.html', 'stay/index.html',
 * 'enquiries/thanks/index.html'). Mirrors vite.config.js INPUTS (a test keeps
 * the two in lockstep); the BG mirrors are generated, so they're derived.
 * @param {string} root repo root
 * @returns {string[]}
 */
export function listPages(root) {
  const out = [];
  const walk = (dir, rel) => {
    if (existsSync(join(dir, 'index.html'))) out.push(`${rel}index.html`);
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      walk(join(dir, e.name), `${rel}${e.name}/`);
    }
  };
  walk(root, '');
  return out.sort();
}

const HEAD_META = '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">';

function body(href) {
  return `<p>Vayana Bungalows has moved to <a href="${href}">vayanadimare.com</a>.</p>
<p lang="bg">Vayana Bungalows се премести на <a href="${href}">vayanadimare.com</a>.</p>`;
}

/** Stub for one old page: forwards to `target`, keeping ?query and #hash. */
export function stubHtml(target) {
  return `<!doctype html>
<html lang="en">
<head>
${HEAD_META}
<title>Vayana Bungalows has moved · vayanadimare.com</title>
<link rel="canonical" href="${target}">
<script>location.replace(${JSON.stringify(target)} + location.search + location.hash);</script>
<meta http-equiv="refresh" content="0; url=${target}">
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
 * and forward to the same path on the new domain (the origin is a fixed
 * string, so a crafted path can't change the host). Without JS, go home.
 */
export function notFoundHtml() {
  const home = `${NEW_ORIGIN}/`;
  const script = `var p=location.pathname;`
    + `if(p.indexOf(${JSON.stringify(OLD_BASE)})===0)p=p.slice(${OLD_BASE.length});`
    + `if(p.charAt(0)!=='/')p='/'+p;`
    + `location.replace(${JSON.stringify(NEW_ORIGIN)}+p+location.search+location.hash);`;
  return `<!doctype html>
<html lang="en">
<head>
${HEAD_META}
<meta name="robots" content="noindex">
<title>Vayana Bungalows has moved · vayanadimare.com</title>
<script>${script}</script>
<meta http-equiv="refresh" content="0; url=${home}">
</head>
<body>
${body(home)}
</body>
</html>
`;
}

/** Write every stub (EN + BG mirror) and the catch-all into outDir. */
export function buildRedirects({ root, outDir }) {
  rmSync(outDir, { recursive: true, force: true });
  const write = (rel, html) => {
    const f = join(outDir, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, html);
  };
  const pages = listPages(root);
  for (const p of pages) {
    const dir = p.replace(/index\.html$/, ''); // '' for the home page
    write(p, stubHtml(`${NEW_ORIGIN}/${dir}`));
    write(`bg/${p}`, stubHtml(`${NEW_ORIGIN}/bg/${dir}`));
  }
  write('404.html', notFoundHtml());
  return pages.length * 2 + 1;
}

// CLI
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outDir = resolve(root, process.argv[2] || 'gh-redirects');
  const n = buildRedirects({ root, outDir });
  console.log(`[gh-redirects] wrote ${n} files to ${outDir}`);
}
