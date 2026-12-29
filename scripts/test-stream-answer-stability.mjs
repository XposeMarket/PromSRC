// A streaming reply must grow in place: finished text keeps its DOM nodes, no
// entrance animation replays, and the page never fights the reader's scroll.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';

const root = new URL('../web-ui/', import.meta.url);
for (const css of ['components', 'mobile']) {
  const text = await readFile(new URL(`src/styles/${css}.css`, root), 'utf8');
  assert.doesNotMatch(text, /live-stream-text-refresh|final-answer-stream-in/, `${css}.css must not animate streaming text`);
}

for (const [name, engine] of Object.entries({ chromium, webkit })) {
  // CI installs Chromium only; WebKit (the phone engine) runs where present.
  if (name === 'webkit' && !existsSync(engine.executablePath())) { console.log('SKIP webkit: not installed'); continue; }
  const browser = await engine.launch(name === 'chromium' ? { channel: 'chromium' } : {});
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main></main><div id="list" style="height:200px;overflow:auto"><div id="tall" style="height:1000px"></div></div>' });
      if (pathname.startsWith('/src/')) return route.fulfill({ contentType: 'text/javascript', body: await readFile(new URL(`.${pathname}`, root)) });
      return route.abort();
    });
    await page.goto('http://localhost/');

    const dom = await page.evaluate(async () => {
      const { patchStreamingBlocks } = await import('/src/utils.js');
      const main = document.querySelector('main');
      const paint = (html) => {
        const next = document.createElement('template');
        next.innerHTML = `<div class="markdown-body">${html}</div>`;
        patchStreamingBlocks(main, next.content);
      };
      const head = '<h3>Title</h3>\n<div class="card" data-raw="1"></div>\n<pre><code>x</code></pre>\n';
      paint(`${head}<p>One</p>`);
      const [title, card, pre, last] = main.firstElementChild.children;
      const text = last.firstChild;
      // Hydration and the copy button change nodes the renderer knows nothing about.
      card.textContent = 'hydrated';
      pre.append(document.createElement('button'));
      let removed = 0;
      const observer = new MutationObserver((records) => records.forEach((r) => { removed += r.removedNodes.length; }));
      observer.observe(main, { childList: true, subtree: true });
      for (let i = 0; i < 40; i += 1) paint(`${head}<p>One${' word'.repeat(i)}</p>`);
      paint(`${head}<p>One done</p>\n<ul><li>a</li></ul>`);
      paint(`${head}<p>One done</p>\n<ul><li>a</li><li>b <strong>c</strong></li></ul>`);
      await Promise.resolve();
      const now = [...main.firstElementChild.children];
      const kept = now[0] === title && now[1] === card && now[2] === pre && now[3] === last && last.firstChild === text;
      const hydrated = card.textContent === 'hydrated' && !!pre.querySelector('button');
      const html = now.slice(3).map((node) => node.outerHTML).join('');
      paint(`${head.replace('data-raw="1"', 'data-raw="2"')}<p>One done</p>`);
      const changed = main.querySelector('.card');
      return { removed, kept, hydrated, html, cardReplaced: changed !== card && !changed.textContent, count: main.firstElementChild.children.length };
    });
    assert.deepEqual(dom, { removed: 0, kept: true, hydrated: true, html: '<p>One done</p><ul><li>a</li><li>b <strong>c</strong></li></ul>', cardReplaced: true, count: 4 }, name);

    const scroll = await page.evaluate(async () => {
      const { readerScroll } = await import('/src/features/chat/timeline/reader-scroll.js');
      const list = document.querySelector('#list');
      const tall = document.querySelector('#tall');
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const grow = (px) => { tall.style.height = `${tall.offsetHeight + px}px`; };
      list.scrollTop = list.scrollHeight;
      const reader = readerScroll(list);
      const paint = () => {
        const follow = reader.follows();
        grow(30);
        if (follow && !reader.active()) list.scrollTop = list.scrollHeight;
        reader.settle();
        return follow;
      };
      const gap = () => Math.round(list.scrollHeight - list.scrollTop - list.clientHeight);
      const out = {};
      await wait(50);
      paint(); await wait(50); paint();
      out.follows = gap();
      // A finger on the glass: growth continues below, nothing is written.
      list.dispatchEvent(new Event('touchmove'));
      const held = list.scrollTop;
      paint(); paint();
      out.heldStill = list.scrollTop === held && reader.active();
      list.dispatchEvent(new Event('touchend'));
      await wait(220);
      paint();
      out.resumes = gap();
      // Scrolling up, even a little, releases the page until the reader returns.
      list.dispatchEvent(new Event('wheel'));
      list.scrollTop -= 20;
      out.followsBeforeEvent = paint(); // Lands before the browser reports the scroll.
      await wait(260);
      const top = list.scrollTop;
      out.followsAfterUp = paint();
      out.stays = list.scrollTop === top;
      list.scrollTop = list.scrollHeight;
      await wait(260);
      out.followsAtBottom = paint();
      // Opening a drawer grows the page outside a paint: do not run away from it.
      await wait(50);
      grow(300);
      out.followsAfterExpand = reader.follows();
      return out;
    });
    assert.deepEqual(scroll, { follows: 0, heldStill: true, resumes: 0, followsBeforeEvent: false, followsAfterUp: false, stays: true, followsAtBottom: true, followsAfterExpand: false }, name);
    assert.deepEqual(errors, []);
    console.log(`PASS ${name}: streaming text stays mounted and never fights the reader's scroll`);
  } finally { await browser.close(); }
}
