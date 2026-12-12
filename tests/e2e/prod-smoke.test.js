'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const PROD_URL = (process.env.PROD_URL || 'https://cuahanghuutanh.vercel.app').replace(/\/+$/, '');

test('Production Read-Only Smoke & Performance Verification', async (t) => {
  await t.test('GET / serves static Tailwind HTML in sin1 and achieves Edge CDN HIT', async () => {
    // Call 1 (seeds Edge if expired)
    const r1 = await fetch(`${PROD_URL}/`);
    const html = await r1.text();
    assert.equal(r1.status, 200);
    assert.ok(html.includes('css/tailwind.min.css'), 'Production HTML must use prebuilt tailwind.min.css');
    assert.ok(!html.includes('cdn.tailwindcss.com'), 'Production HTML must not use Tailwind Play CDN');
    assert.ok(!html.includes('xfbml.customerchat.js'), 'Production HTML must not load deprecated FB SDK');
    assert.equal(r1.headers.get('pragma'), null);
    assert.ok(!(r1.headers.get('x-vercel-id') || '').includes('iad1'), `Expected sin1, got ${r1.headers.get('x-vercel-id')}`);

    // Call 2 with cart cookie -> must HIT Edge CDN
    const t0 = performance.now();
    const r2 = await fetch(`${PROD_URL}/`, { headers: { Cookie: 'cart=%5B%5D' } });
    await r2.text();
    const dt = performance.now() - t0;
    assert.equal(r2.status, 200);
    assert.ok(['HIT', 'STALE'].includes(r2.headers.get('x-vercel-cache')), `Expected HIT/STALE on Edge, got ${r2.headers.get('x-vercel-cache')}`);
    assert.ok(dt < 2000, `Expected warm GET / < 2000ms, got ${dt.toFixed(0)}ms`);
  });

  await t.test('GET /css/tailwind.min.css?v=1.0 is served directly from Edge CDN', async () => {
    const r = await fetch(`${PROD_URL}/css/tailwind.min.css?v=1.0`);
    const css = await r.text();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /text\/css/);
    assert.ok(css.length > 20000);
  });

  await t.test('GET /api/products achieves HIT even with Cookie and never leaks cost_price/stock', async () => {
    const r1 = await fetch(`${PROD_URL}/api/products`);
    assert.equal(r1.status, 200);
    const list = await r1.json();
    assert.ok(Array.isArray(list) && list.length > 0);
    assert.equal('cost_price' in list[0], false);
    assert.equal('stock' in list[0], false);
    assert.ok(!(r1.headers.get('vary') || '').toLowerCase().includes('cookie'));
    assert.equal(r1.headers.get('pragma'), null);

    const r2 = await fetch(`${PROD_URL}/api/products`, {
      headers: { Cookie: 'cart=%5B%7B%22ma%22%3A%22TEST%22%7D%5D; _fbp=fb.1.123' },
    });
    await r2.text();
    assert.equal(r2.status, 200);
    assert.ok(['HIT', 'STALE'].includes(r2.headers.get('x-vercel-cache')), `Expected HIT/STALE on Edge, got ${r2.headers.get('x-vercel-cache')}`);
  });

  await t.test('GET /api/settings & /api/slides hit CDN and never leak geminiApiKey', async () => {
    const rSet = await fetch(`${PROD_URL}/api/settings`);
    assert.equal(rSet.status, 200);
    const s = await rSet.json();
    assert.equal('geminiApiKey' in s, false);
    assert.equal('geminiKeySource' in s, false);

    const rSlides = await fetch(`${PROD_URL}/api/slides`);
    assert.equal(rSlides.status, 200);
    assert.ok(Array.isArray(await rSlides.json()));
  });

  await t.test('Protected Admin & Tools endpoints enforce 401 + no-store + sin1 on production', async () => {
    for (const [method, endpoint] of [
      ['GET', '/api/admin/products'],
      ['GET', '/api/admin/settings'],
      ['GET', '/api/admin/slides'],
      ['POST', '/api/tools/parse-invoice'],
    ]) {
      const r = await fetch(`${PROD_URL}${endpoint}`, { method });
      assert.equal(r.status, 401, `${method} ${endpoint} expected 401, got ${r.status}`);
      assert.match(r.headers.get('cache-control') || '', /no-store/);
      assert.match(r.headers.get('x-vercel-id') || '', /sin1/);
    }
  });
});
