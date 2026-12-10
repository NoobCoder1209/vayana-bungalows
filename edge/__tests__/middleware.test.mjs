// Tests for the Cloudflare Pages middleware adapter (functions/_middleware.js):
// it must feed the right request fields into firstVisitRedirect() and turn a
// decision into the right response. Runs on Node's built-in Request/Response.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../../functions/_middleware.js';

const NEXT = Symbol('next');

function call({ url = 'https://vayanadimare.com/stay/', method = 'GET', headers = {}, cf } = {}) {
  // A header set to null is OMITTED (not sent empty) — e.g. older Safari has
  // no Sec-Fetch-Site at all, so the adapter sees h.get() === null.
  const merged = { 'accept-language': 'en-US', 'sec-fetch-site': 'cross-site', 'user-agent': 'Mozilla/5.0', ...headers };
  const sent = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null));
  const request = new Request(url, { method, headers: sent });
  if (cf !== undefined) Object.defineProperty(request, 'cf', { value: cf });
  let nextCalls = 0;
  const context = { request, next: () => { nextCalls += 1; return NEXT; } };
  return { result: onRequest(context), nextCalls: () => nextCalls };
}

test('arriving visitor in Bulgaria → 302 to the /bg/ mirror, query kept, not cacheable', async () => {
  const { result } = call({ url: 'https://vayanadimare.com/stay/?checkin=2027-06-10', cf: { country: 'BG' } });
  const res = await result;
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/bg/stay/?checkin=2027-06-10');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('vary') || '', /Cookie/);
});

test('Bulgarian Accept-Language is read from the request headers', async () => {
  const res = await call({ headers: { 'accept-language': 'bg-BG,bg;q=0.9' } }).result;
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/bg/stay/');
});

test('internal navigation (Sec-Fetch-Site: same-origin) passes through to the page', async () => {
  const c = call({ headers: { 'sec-fetch-site': 'same-origin' }, cf: { country: 'BG' } });
  assert.equal(await c.result, NEXT);
  assert.equal(c.nextCalls(), 1);
});

test('older-Safari internal navigation (no Sec-Fetch-Site, same-host Referer) passes through', async () => {
  const c = call({
    headers: { 'sec-fetch-site': null, referer: 'https://vayanadimare.com/bg/stay/' },
    cf: { country: 'BG' },
  });
  assert.equal(await c.result, NEXT);
});

test('vb_lang cookie is read from the request headers', async () => {
  assert.equal(await call({ headers: { cookie: 'vb_lang=en' }, cf: { country: 'BG' } }).result, NEXT);
});

test('request.cf absent (e.g. some local/test runtimes) → no crash, decides on Accept-Language', async () => {
  assert.equal(await call({}).result, NEXT);
});

test('non-GET/HEAD requests always pass through untouched', async () => {
  for (const method of ['POST', 'PUT', 'OPTIONS']) {
    const c = call({ method, cf: { country: 'BG' } });
    assert.equal(await c.result, NEXT, method);
  }
});

test('HEAD is treated like GET (redirect decision applies)', async () => {
  const res = await call({ method: 'HEAD', cf: { country: 'BG' } }).result;
  assert.equal(res.status, 302);
});

test('no Sec-Fetch-Site and no Referer (header truly absent) → treated as arriving', async () => {
  const res = await call({ headers: { 'sec-fetch-site': null }, cf: { country: 'BG' } }).result;
  assert.equal(res.status, 302);
});

test('request.cf absent + Bulgarian browser → still redirects on Accept-Language alone', async () => {
  const res = await call({ headers: { 'accept-language': 'bg' } }).result;
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/bg/stay/');
});
