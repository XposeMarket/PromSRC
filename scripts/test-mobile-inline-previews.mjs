// Offline WebKit component regression. Exercise real scheduling and activation,
// including a failed thumbnail, offscreen tiles, and an untouched original URL.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webkit } from 'playwright';
const source = await readFile(new URL('../web-ui/src/mobile/inline-previews.js', import.meta.url));
const browser = await webkit.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 3, hasTouch: true });
  const hits = [], errors = [];
  let concurrent = 0, peak = 0;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    if (u.pathname === '/') return route.fulfill({contentType:'text/html', body:'<meta name="viewport" content="width=device-width,initial-scale=1"><style>img{width:170px;height:140px}</style><main></main>'});
    if (u.pathname.startsWith('/src/')) return route.fulfill({contentType:'text/javascript', body:await readFile(new URL('../web-ui'+u.pathname, import.meta.url))});
    if (u.pathname === '/previews.js') return route.fulfill({contentType:'text/javascript',body:source});
    if (u.pathname !== '/api/canvas/inline') return route.abort();
    const q = Object.fromEntries(u.searchParams);
    hits.push(q);
    peak = Math.max(peak, ++concurrent);
    await new Promise(r => setTimeout(r, 30));
    concurrent--;
    if (q.path === '0.png' && q.preview) return route.fulfill({status:415});
    if (q.path.endsWith('.mp4') && !q.preview) return route.abort();
    return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'});
  });
  await page.goto('http://localhost/');
  await page.evaluate(async () => {
    const {previewAttrs} = await import('/previews.js');
    const attrs = (name, video) => previewAttrs('/api/canvas/inline?path='+name+'&pt=fixture', s=>s.replaceAll('&','&amp;'), video);
    document.querySelector('main').innerHTML = Array.from({length:6}, (_, i) => `<img ${attrs(i+'.png')}>`).join('') +
      `<div style="height:1100px"></div><img ${attrs('last.png')}><video class="prom-inline-media" ${attrs('v.mp4',true)} preload="none"></video><button data-pm-play>Play</button>`;
  });
  await page.waitForFunction(() => [...document.images].slice(0,6).every(i => i.naturalWidth));
  assert.equal(peak, 3);
  assert.equal(hits.length, 7);
  assert.ok(hits.every(h => h.pt === 'fixture' && (h.preview === '640' || h.path === '0.png')));
  assert.equal(await page.locator('img').nth(2).getAttribute('data-src'), '/api/canvas/inline?path=2.png&pt=fixture');
  await page.evaluate(() => scrollTo(0,document.body.scrollHeight));
  await page.waitForFunction(() => document.images[6].naturalWidth && document.querySelector('video').poster);
  assert.ok(hits.some(h => h.path === 'last.png' && h.preview === '640'));
  assert.ok(hits.some(h => h.path === 'v.mp4' && h.preview === 'poster'));
  assert.ok(!hits.some(h => h.path === 'v.mp4' && !h.preview));
  await page.locator('button').tap();
  assert.equal(await page.evaluate(() => new URL(document.querySelector('video').src).search), '?path=v.mp4&pt=fixture');
  // Streaming/history patches carry the original URL but not the hydrated src.
  await page.evaluate(async () => {
    const {setInnerHTMLPreservingVisuals} = await import('/src/utils.js');
    const {previewAttrs} = await import('/previews.js');
    const root = document.querySelector('main');
    window.patch = (name, text) => setInnerHTMLPreservingVisuals(root,
      `<span class="prom-inline-figure"><img class="prom-inline-media" ${previewAttrs('/api/canvas/inline?path='+name, s=>s)} alt="${text}"><span>${text}</span></span>`);
    window.patch('first.png', 'before');
    window.first = root.querySelector('img');
  });
  await page.waitForFunction(() => window.first.naturalWidth && window.first.parentElement.classList.contains('is-loaded'), null, {timeout:3000});
  const before = hits.length;
  await page.evaluate(() => window.patch('first.png', 'after'));
  assert.ok(await page.evaluate(() => window.first.isConnected && window.first.src && window.first.alt === 'after' && window.first.parentElement.classList.contains('is-loaded')));
  assert.equal(hits.length, before);
  await page.evaluate(() => window.patch('second.png', 'changed'));
  await page.waitForFunction(() => document.images[0].src.includes('second.png') && document.images[0].naturalWidth, null, {timeout:3000});
  assert.deepEqual(errors, []);
  console.log('PASS mobile preview scheduling, fallback, original URL and play activation');
} finally { await browser.close(); }
