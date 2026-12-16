// Mounted-DOM regression: a provisional assistant answer rendered while the
// deferred marked/DOMPurify bundle is missing must rebuild in place when the
// bundle arrives, without reopening the thread. Draft, tool state, scroll and
// selection must survive. Run: node scripts/test-provisional-markdown.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web-ui');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/fixture') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body></body></html>');
      return;
    }
    const file = path.resolve(web, '.' + decodeURIComponent(url.pathname));
    if (!file.startsWith(web + path.sep)) { res.writeHead(403).end(); return; }
    res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
    res.end(await fs.readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
// Same release order and event as web-ui/index.html's desktop loader.
const releaseLibraries = async (page) => {
  // DOMPurify is not vendored in this checkout; use the package build as the refined-markdown test does.
  await page.addScriptTag({ path: path.join(path.dirname(require.resolve('dompurify')), 'purify.min.js') });
  await page.addScriptTag({ url: origin + '/vendor/marked/marked.min.js' });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('prometheus:markdown-ready', { detail: { ok: true } })));
};
const source = '**Same reply**\n\n- one\n- two\n\n' + 'Filler line of the answer.\n\n'.repeat(30);
let checks = 0;
try {
  // Case 1: library delayed; thread mounted; selection and scroll in place; release.
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await page.goto(origin + '/fixture');
  await page.addScriptTag({ url: origin + '/src/theme-registry.js' });
  await page.evaluate(async (text) => {
    const { markdownBodyHtml } = await import('/src/markdown-provisional.js');
    document.body.innerHTML = `
      <div id="scroller" style="height:300px;overflow:auto">
        <main id="thread">${markdownBodyHtml(text)}</main>
        <div style="height:200px"></div>
        <div id="marker" style="height:40px">marker</div>
        <div style="height:1500px"></div>
      </div>
      <details id="tools" open><summary>Tools</summary><span id="tool-live">running</span></details>
      <textarea id="draft">typed draft</textarea>`;
    window.__draft = document.getElementById('draft');
    window.__tools = document.getElementById('tools');
    window.__live = document.getElementById('tool-live');
  }, source);
  assert.equal(await page.locator('[data-prom-md-provisional]').count(), 1); checks++;
  assert.equal(await page.locator('#thread strong').count(), 0); checks++;
  assert.match(await page.locator('#thread').innerText(), /\*\*Same reply\*\*/); checks++;

  // Selection inside the provisional body must defer the rebuild.
  await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('#thread [data-prom-md-provisional]'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  // Park the reader above the body's far edge so growth must compensate.
  await page.evaluate(() => {
    const scroller = document.getElementById('scroller');
    // Body wholly above the viewport (bottom at -50px); the marker, 200px below
    // the body, stays visible at ~150px as the visible anchor.
    scroller.scrollTop = document.getElementById('thread').offsetHeight + 50;
  });
  const markerOffset = () => page.evaluate(() => {
    const s = document.getElementById('scroller').getBoundingClientRect().top;
    return document.getElementById('marker').getBoundingClientRect().top - s;
  });
  const markerBefore = await markerOffset();
  assert.ok(markerBefore > 0 && markerBefore < 300, `anchor must be visible: ${markerBefore}`); checks++;
  assert.equal(await page.evaluate(() => document.querySelector('[data-prom-md-provisional]').getBoundingClientRect().bottom <= document.getElementById('scroller').getBoundingClientRect().top), true); checks++;
  await releaseLibraries(page);
  await page.waitForTimeout(150);
  assert.equal(await page.locator('[data-prom-md-provisional]').count(), 1, 'selection defers the rebuild'); checks++;
  assert.equal(await page.locator('#thread strong').count(), 0); checks++;

  // Collapse the selection: the deferred body rebuilds without reopening.
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.waitForFunction(() => document.querySelector('#thread strong') !== null, null, { timeout: 5000 });
  assert.equal(await page.locator('#thread strong').first().innerText(), 'Same reply'); checks++;
  assert.equal(await page.locator('#thread li').count(), 2); checks++;
  assert.equal(await page.locator('[data-prom-md-provisional]').count(), 0); checks++;
  assert.equal(await page.evaluate(() => document.getElementById('draft') === window.__draft && window.__draft.value), 'typed draft'); checks++;
  assert.equal(await page.evaluate(() => document.getElementById('tools') === window.__tools && window.__tools.open), true); checks++;
  assert.equal(await page.evaluate(() => document.getElementById('tool-live') === window.__live), true); checks++;
  // Verify after two animation frames: the visible anchor must not drift.
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const markerAfter = await markerOffset();
  assert.ok(Math.abs(markerAfter - markerBefore) < 1, `scroll drift: marker ${markerBefore} -> ${markerAfter}`); checks++;
  assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollHeight > document.getElementById('scroller').clientHeight), true); checks++;
  await page.close();

  // Case 2: libraries already ready at mount: no provisional state, no-op on ready.
  const warm = await browser.newPage();
  await warm.goto(origin + '/fixture');
  await warm.addScriptTag({ url: origin + '/src/theme-registry.js' });
  await releaseLibraries(warm);
  await warm.evaluate(async (text) => {
    const { markdownBodyHtml } = await import('/src/markdown-provisional.js');
    document.body.innerHTML = `<main id="thread">${markdownBodyHtml(text)}</main>`;
    window.__body = document.querySelector('#thread .markdown-body');
  }, source);
  assert.equal(await warm.locator('[data-prom-md-provisional]').count(), 0); checks++;
  assert.equal(await warm.locator('#thread strong').count(), 1); checks++;
  await warm.evaluate(() => window.dispatchEvent(new CustomEvent('prometheus:markdown-ready')));
  assert.equal(await warm.evaluate(() => document.querySelector('#thread .markdown-body') === window.__body), true); checks++;
  await warm.close();
  // Case 3: two provisional bodies above the viewport, then a later layout change.
  // Each scroller's overflowAnchor must be restored to its original value once,
  // not to the temporary 'none' a second body would otherwise record.
  const two = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await two.goto(origin + '/fixture');
  await two.addScriptTag({ url: origin + '/src/theme-registry.js' });
  await two.evaluate(async (text) => {
    const { markdownBodyHtml } = await import('/src/markdown-provisional.js');
    document.body.innerHTML = `
      <div id="scroller" style="height:300px;overflow:auto">
        <main id="thread">${markdownBodyHtml(text)}${markdownBodyHtml(text)}</main>
        <div style="height:200px"></div>
        <div id="marker" style="height:40px">marker</div>
        <div style="height:1500px"></div>
      </div>`;
  }, source);
  assert.equal(await two.locator('[data-prom-md-provisional]').count(), 2); checks++;
  await two.evaluate(() => {
    const scroller = document.getElementById('scroller');
    scroller.scrollTop = document.getElementById('thread').offsetHeight + 50;
  });
  const twoMarker = () => two.evaluate(() => document.getElementById('marker').getBoundingClientRect().top - document.getElementById('scroller').getBoundingClientRect().top);
  const twoBefore = await twoMarker();
  assert.ok(twoBefore > 0 && twoBefore < 300, `anchor must be visible: ${twoBefore}`); checks++;
  assert.equal(await two.evaluate(() => [...document.querySelectorAll('[data-prom-md-provisional]')].every(el => el.getBoundingClientRect().bottom <= document.getElementById('scroller').getBoundingClientRect().top)), true); checks++;
  await releaseLibraries(two);
  await two.waitForFunction(() => document.querySelectorAll('[data-prom-md-provisional]').length === 0, null, { timeout: 5000 });
  assert.equal(await two.locator('#thread strong').count(), 2); checks++;
  await two.waitForTimeout(300);
  assert.equal(await two.evaluate(() => document.getElementById('scroller').style.overflowAnchor), ''); checks++;
  const twoSettled = await twoMarker();
  assert.ok(Math.abs(twoSettled - twoBefore) < 1, `rebuild drift: ${twoBefore} -> ${twoSettled}`); checks++;
  // Later layout change above the marker: native anchoring must absorb it.
  await two.evaluate(() => {
    const late = document.createElement('div');
    late.style.height = '80px';
    document.getElementById('thread').prepend(late);
  });
  await two.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const twoLate = await twoMarker();
  assert.ok(Math.abs(twoLate - twoSettled) < 1, `marker jumped after later layout: ${twoSettled} -> ${twoLate}`); checks++;
  await two.close();

  // Case 4: a long batch of unmounted sources must all rebuild, including past 300.
  const batch = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await batch.goto(origin + '/fixture');
  await batch.addScriptTag({ url: origin + '/src/theme-registry.js' });
  await batch.evaluate(async (text) => {
    const { markdownBodyHtml } = await import('/src/markdown-provisional.js');
    let html = '';
    for (let i = 0; i < 350; i++) html += markdownBodyHtml(text);
    document.body.innerHTML = `<main id="thread">${html}</main>`;
  }, source);
  await releaseLibraries(batch);
  await batch.waitForFunction(() => document.querySelectorAll('[data-prom-md-provisional]').length === 0, null, { timeout: 15000 });
  assert.equal(await batch.locator('#thread strong').count(), 350, 'every unmounted source rebuilds'); checks++;
  await batch.close();

  // Case 5: past the old 1000-entry cap, no unmounted source may be dropped.
  const huge = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await huge.goto(origin + '/fixture');
  await huge.addScriptTag({ url: origin + '/src/theme-registry.js' });
  await huge.evaluate(async (text) => {
    const { markdownBodyHtml } = await import('/src/markdown-provisional.js');
    let html = '';
    for (let i = 0; i < 1001; i++) html += markdownBodyHtml(text);
    document.body.innerHTML = `<main id="thread">${html}</main>`;
  }, source);
  await releaseLibraries(huge);
  await huge.waitForFunction(() => document.querySelectorAll('[data-prom-md-provisional]').length === 0, null, { timeout: 30000 });
  assert.equal(await huge.locator('#thread strong').count(), 1001, '1001 unmounted sources must all rebuild'); checks++;
  await huge.close();

  // Case 6: abandoned sources (built, never inserted) hold nothing once libraries settle.
  const leak = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await leak.goto(origin + '/fixture');
  await leak.addScriptTag({ url: origin + '/src/theme-registry.js' });
  await leak.evaluate(async (text) => {
    const { markdownBodyHtml } = await import('/src/markdown-provisional.js');
    for (let i = 0; i < 1200; i++) markdownBodyHtml(text);
  }, source);
  await releaseLibraries(leak);
  assert.equal(await leak.evaluate(async () => (await import('/src/markdown-provisional.js')).__provisionalRegistrySize()), 0, 'abandoned sources must be released'); checks++;
  await leak.close();

  // A failed bundle may settle before or after the first provisional render.
  for (const early of [false, true]) {
    const failed = await browser.newPage();
    await failed.goto(origin + '/fixture');
    await failed.addScriptTag({ url: origin + '/src/theme-registry.js' });
    const retained = await failed.evaluate(async ({ early, source }) => {
      const { markdownBodyHtml, __provisionalRegistrySize } = await import('/src/markdown-provisional.js');
      const batch = () => { for (let i = 0; i < 1200; i++) markdownBodyHtml(source, { visualArtifacts: [i] }); };
      if (!early) batch();
      window.__PROM_EXTERNAL_LIBS_READY = Promise.resolve([{ status: 'fulfilled', value: { ok: false } }]);
      window.dispatchEvent(new CustomEvent('prometheus:markdown-ready', { detail: { ok: false } }));
      batch();
      await Promise.resolve();
      batch();
      return __provisionalRegistrySize();
    }, { early, source });
    assert.equal(retained, 0, `failed load must release options (early=${early})`); checks++;
    await failed.close();
  }

  console.log(`test-provisional-markdown: ${checks} checks passed`);
} finally {
  await browser.close();
  server.close();
}
