// Desktop polish contract (Dec 2026, Raul):
// 1. The composer attach button is a bare paperclip in the send button's accent:
//    no gradient panel, no shadow. The send button keeps its fill.
// 2. The inline sidebar search has no glow (box-shadow), at rest or focused.
// 3. The end-of-turn file diff card (.file-changes-card) spans the full message
//    width instead of stopping at 640px.
// Real desktop cascade (desktop-entry.css) across the default, p1, blue and
// palette skins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const WEB_UI = path.resolve('web-ui');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.route('http://desktop-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>fixture</title>' });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://desktop-fixture.test/fixture.html');

  const skins = [
    { label: 'default dark', attrs: { 'data-theme': 'dark' }, accentProbe: '#accent-probe' },
    { label: 'p1', attrs: { 'data-theme': 'dark', 'data-skin': 'p1' }, accentProbe: '#accent-probe' },
    { label: 'blue', attrs: { 'data-theme': 'dark', 'data-skin': 'blue' }, accentProbe: '#gold-probe' },
    { label: 'palette', attrs: { 'data-theme': 'dark', 'data-skin': 'kiln', 'data-skin-kind': 'palette' }, style: '--t-accent: #2bb3a3', accentProbe: '#accent-probe' },
  ];

  for (const skin of skins) {
    // The previous skin's hover leaves the pointer over the attach button.
    await page.mouse.move(1590, 890);
    await page.setContent(`<!doctype html><link rel="stylesheet" href="http://desktop-fixture.test/src/styles/desktop-entry.css">
      <style>html,body{margin:0} *,*::before,*::after{transition:none!important}</style>
      <aside class="sidebar" id="sidebar" style="width:280px"><div class="sidebar-search" id="search"><input id="session-search" type="text" placeholder="Search sessions, skills..."></div></aside>
      <div class="workspace"><div class="center-col"><div class="main-shell-wrap"><div class="main-shell"><div id="chat-view">
        <div class="chat-input-area" id="area"><div class="chat-input-row">
          <span class="chat-attachment-controls"><button class="chat-attach-btn" id="attach" type="button"><svg id="clip" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"><path d="M4 12l8-8"/></svg></button></span>
          <div class="chat-composer-input-wrap"><textarea id="chat-input" rows="1"></textarea></div>
          <button class="send-btn" id="send-btn" type="button">S</button>
        </div></div>
      </div></div></div></div></div>
      <div id="msg" style="width:900px"><div class="file-changes-card" id="diff"><div class="file-changes-head"><strong>7 files changed</strong></div></div></div>
      <span id="accent-probe" style="color: var(--t-accent)"></span><span id="gold-probe" style="color: var(--theme-palette-gold)"></span>`);
    await page.evaluate(({ attrs, style }) => {
      for (const [k, v] of Object.entries(attrs)) document.documentElement.setAttribute(k, v);
      if (style) document.documentElement.setAttribute('style', style);
    }, skin);
    await page.waitForFunction(() => document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
    await page.waitForTimeout(150);

    const read = () => page.evaluate((probeSel) => {
      const cs = (sel) => getComputedStyle(document.querySelector(sel));
      const attach = cs('#attach');
      return {
        attachBgImage: attach.backgroundImage,
        attachBgColor: attach.backgroundColor,
        attachShadow: attach.boxShadow,
        attachColor: attach.color,
        clipColor: cs('#clip').color,
        accent: cs(probeSel).color,
        sendBgImage: cs('#send-btn').backgroundImage,
        searchShadow: cs('#search').boxShadow,
        diffWidth: document.getElementById('diff').getBoundingClientRect().width,
      };
    }, skin.accentProbe);

    const rest = await read();
    const label = skin.label;
    assert.ok(rest.accent && rest.accent !== 'rgba(0, 0, 0, 0)', `${label}: accent probe must resolve`);
    assert.equal(rest.attachBgImage, 'none', `${label}: attach button must have no gradient panel`);
    assert.equal(rest.attachBgColor, 'rgba(0, 0, 0, 0)', `${label}: attach button background must be transparent`);
    assert.equal(rest.attachShadow, 'none', `${label}: attach button must have no shadow`);
    assert.equal(rest.attachColor, rest.accent, `${label}: paperclip must use the send button's accent`);
    assert.equal(rest.clipColor, rest.accent, `${label}: paperclip glyph must inherit the accent`);
    assert.notEqual(rest.sendBgImage, 'none', `${label}: send button keeps its accent fill`);
    assert.equal(rest.searchShadow, 'none', `${label}: sidebar search must not glow`);
    assert.equal(Math.round(rest.diffWidth), 900, `${label}: diff card must span the message width`);

    await page.hover('#attach');
    await page.waitForTimeout(250);
    const hover = await read();
    assert.equal(hover.attachBgImage, 'none', `${label}: hover must not bring the panel back`);
    assert.equal(hover.attachShadow, 'none', `${label}: hover must not glow`);
    assert.equal(hover.attachColor, rest.accent, `${label}: hover keeps the accent paperclip`);

    await page.focus('#session-search');
    await page.waitForTimeout(100);
    assert.equal((await read()).searchShadow, 'none', `${label}: focused sidebar search must not glow`);
  }
  console.log('desktop composer polish contract passed');
} finally {
  await browser.close();
}
