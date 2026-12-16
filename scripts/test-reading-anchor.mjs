// Reading size changes keep the reader's place (plans/p1-reading/PLAN.md stage 1).
// Real WebKit at 390x844 with the exact registry code and Reading CSS:
//  - mobile document scroll (body.pm-mobile-document-scroll, auto-height #pm-chat-body):
//    a middle row stays put and a bottom view stays at the bottom after save and storage sync;
//  - desktop inner scroller (#chat-messages): the same holds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { webkit } from 'playwright';

const source = fs.readFileSync('web-ui/src/theme-registry.js', 'utf8');
const registry = source.slice(source.indexOf(';(function readingPreferences()'));
const css = fs.readFileSync('web-ui/src/styles/refined-markdown.css', 'utf8');
const readingCss = css.slice(css.indexOf('/* Reading overrides are opt-in.'));
assert.ok(registry.length > 100 && readingCss.length > 100, 'registry and Reading CSS found');

const words = 'The reader keeps their place when text grows and wraps across more lines here.';
const rows = (tag) => Array.from({ length: 300 }, (_, i) => tag(i, `${i} ${words} ${i % 3 ? words : ''}`)).join('');
const mobile = `<!doctype html><html><head><style>
  html,body{margin:0}
  body.pm-mobile-active.pm-mobile-document-scroll{display:block;width:100%;height:auto;min-height:100dvh;overflow-x:hidden;overflow-y:auto;overflow-anchor:none}
  #pm-chat-body{overflow-anchor:none}
  .pm-bubble{font-size:15px;line-height:1.5;padding:4px 12px}
  ${readingCss}</style></head>
  <body class="pm-mobile-active pm-mobile-document-scroll"><div id="pm-chat-body"><div id="pm-chat-thread">
  ${rows((i, t) => `<div class="pm-msg" id="r${i}"><div class="pm-bubble">${t}</div></div>`)}
  </div></div></body></html>`;
const desktop = `<!doctype html><html><head><style>
  html,body{margin:0;height:100%;overflow:hidden}
  #chat-messages{height:844px;overflow-y:auto;overflow-anchor:none}
  .msg-content{font-size:15px;line-height:1.5;padding:4px 12px}
  ${readingCss}</style></head>
  <body><div id="chat-messages">
  ${rows((i, t) => `<div class="msg-shell" id="r${i}"><div class="msg-content markdown-body"><p>${t}</p></div></div>`)}
  </div></body></html>`;

const frames = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function check(page, label, scrollerJs) {
  const scroller = `(${scrollerJs})()`;
  await page.evaluate(() => localStorage.clear());
  await page.evaluate(registry => { (0, eval)(registry); }, registry);
  // A scroll right after apply (before its next frame) must not be undone.
  await page.evaluate(() => { window.PROM_READING.save({ size: '15' }, localStorage.getItem('prometheus_reading_v1')); window.PROM_READING.save({}, localStorage.getItem('prometheus_reading_v1')); });

  // Middle row: put row 130 at the top of the viewport, then save a bigger size.
  await page.evaluate(s => { const el = eval(s); const row = document.getElementById('r130'); const top = el === document.scrollingElement ? 0 : el.getBoundingClientRect().top; el.scrollTop += row.getBoundingClientRect().top - top; }, scroller);
  await frames(page);
  assert.ok(await page.evaluate(s => eval(s).scrollTop > 1000, scroller), `${label}: row 130 scrolled into view and not pulled back`);
  const before = await page.evaluate(() => document.getElementById('r130').getBoundingClientRect().top);
  const height0 = await page.evaluate(s => eval(s).scrollHeight, scroller);
  await page.evaluate(() => window.PROM_READING.save({ size: '19', spacing: '2' }, localStorage.getItem('prometheus_reading_v1')));
  await frames(page);
  const after = await page.evaluate(() => document.getElementById('r130').getBoundingClientRect().top);
  const height1 = await page.evaluate(s => eval(s).scrollHeight, scroller);
  assert.ok(height1 > height0 + 1000, `${label}: Reading CSS grew the transcript (${height0} -> ${height1})`);
  assert.ok(Math.abs(after - before) <= 2, `${label}: middle row stays put after save (${before} -> ${after})`);

  // Storage sync from another window: same anchor rule.
  await page.evaluate(() => {
    localStorage.setItem('prometheus_reading_v1', JSON.stringify({ version: 1, values: { size: '13', spacing: '1.4' } }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'prometheus_reading_v1' }));
  });
  await frames(page);
  const synced = await page.evaluate(() => document.getElementById('r130').getBoundingClientRect().top);
  assert.ok(Math.abs(synced - before) <= 2, `${label}: middle row stays put after storage sync (${before} -> ${synced})`);

  // Bottom follow.
  await page.evaluate(s => { const el = eval(s); el.scrollTop = el.scrollHeight; }, scroller);
  await frames(page);
  const gap = s => page.evaluate(sel => { const el = eval(sel); return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight); }, s);
  assert.equal(await gap(scroller), 0, `${label}: starts at bottom`);
  await page.evaluate(() => window.PROM_READING.save({ size: '22', spacing: '2' }, localStorage.getItem('prometheus_reading_v1')));
  await frames(page);
  assert.ok(await gap(scroller) <= 1, `${label}: bottom view stays at the bottom after save`);
  await page.evaluate(() => {
    localStorage.setItem('prometheus_reading_v1', JSON.stringify({ version: 1, values: { size: '15' } }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'prometheus_reading_v1' }));
  });
  await frames(page);
  assert.ok(await gap(scroller) <= 1, `${label}: bottom view stays at the bottom after storage sync`);
  console.log(`PASS ${label}: row ${before}->${after}/${synced}px, transcript ${height0}->${height1}px, bottom gap 0`);
}

const browser = await webkit.launch();
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  for (const [label, html, scroller] of [
    ['mobile document scroll', mobile, () => document.scrollingElement],
    ['desktop inner scroller', desktop, () => document.getElementById('chat-messages')],
  ]) {
    const page = await context.newPage();
    // A real origin so localStorage works (about:blank denies it in WebKit).
    await page.route('http://reading.test/**', route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('http://reading.test/');
    await check(page, label, scroller.toString());
    await page.close();
  }
} finally {
  await browser.close();
}
