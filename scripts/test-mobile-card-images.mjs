// Regression: on a paired phone (remote/Funnel gateway) the product carousel and
// source cards showed broken "?" images. They built bare relative
// `/api/canvas/download?path=` URLs with no gateway origin or pairing token, so
// the request 401'd. Raul, 2026-11-28 (uploads/IMG_2423.png).
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

globalThis.window = globalThis.window || {};
const { mobileCardImageSources, mobileCardImageOnError } = await import(
  pathToFileURL(path.resolve('web-ui/src/mobile/mobile-card-images.js')).href
);

const GW = 'https://gw.example.ts.net';
const build = {
  inline: (p) => `${GW}/api/canvas/inline?path=${encodeURIComponent(p)}&pt=TOKEN`,
  preview: (u) => (u.startsWith('/api/canvas/inline?path=') ? `${GW}${u}&pt=TOKEN` : ''),
};
const AMZ = 'https://m.media-amazon.com/images/I/61Y1KUYxmQL._AC_SL1000_.jpg';

// downloaded copy -> authenticated gateway URL, original remote kept as fallback
let r = mobileCardImageSources({ imagePath: 'downloads/product-carousel/a.jpg', imageUrl: AMZ }, build);
assert.equal(r.src, `${GW}/api/canvas/inline?path=downloads%2Fproduct-carousel%2Fa.jpg&pt=TOKEN`);
assert.equal(r.fallback, AMZ);
assert.ok(!r.src.startsWith('/api/'), 'never a bare relative route');

// no local copy -> remote image directly, no fallback
r = mobileCardImageSources({ imageUrl: AMZ }, build);
assert.deepEqual(r, { src: AMZ, fallback: '' });

// news items store a relative inline route as imageUrl -> authenticated
r = mobileCardImageSources({ imageUrl: '/api/canvas/inline?path=downloads%2Fnews%2Fb.jpg' }, build);
assert.equal(r.src, `${GW}/api/canvas/inline?path=downloads%2Fnews%2Fb.jpg&pt=TOKEN`);
assert.equal(r.fallback, '');

// local copy + relative-only imageUrl -> no bogus fallback duplicate
r = mobileCardImageSources({ imagePath: 'downloads/news/b.jpg', imageUrl: '/api/canvas/inline?path=downloads%2Fnews%2Fb.jpg' }, build);
assert.equal(r.src, `${GW}/api/canvas/inline?path=downloads%2Fnews%2Fb.jpg&pt=TOKEN`);
assert.equal(r.fallback, '', 'same image is not retried as its own fallback');

// unsupported/unsafe values render no image
for (const imageUrl of ['', 'javascript:alert(1)', '/api/secret', 'ftp://x/y.jpg']) {
  assert.deepEqual(mobileCardImageSources({ imageUrl }, build), { src: '', fallback: '' }, imageUrl);
}

// onerror tries the fallback exactly once, then runs the final handler
const handler = mobileCardImageOnError('this.hidden=true;');
const fakeImg = (fallback) => {
  const attrs = new Map(fallback ? [['data-fallback', fallback]] : []);
  return {
    src: 'first', hidden: false,
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
  };
};
const run = (img) => new Function(handler).call(img);
const img = fakeImg(AMZ);
run(img);
assert.equal(img.src, AMZ); assert.equal(img.hidden, false);
run(img);
assert.equal(img.hidden, true, 'second failure hides instead of looping');

// the mobile renderers use the helper, not bare routes
const pages = readPageSource('web-ui/src/mobile/mobile-pages.js');
for (const fn of ['_renderMobileProductCarousel', '_renderMobileSources']) {
  const start = pages.indexOf(`function ${fn}(`);
  assert.ok(start > 0, fn);
  const body = pages.slice(start, pages.indexOf('\nfunction ', start + 10));
  assert.ok(body.includes('_mobileCardImg('), `${fn} uses _mobileCardImg`);
  assert.ok(!body.includes('/api/canvas/download?path='), `${fn} has no bare download route`);
}

console.log('PASS mobile card images: authenticated local copy, remote fallback once, relative news routes, unsafe values dropped, renderers wired');
