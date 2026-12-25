// Chat + right panel rhythm contract (Dec 2026, Raul: spacing pass on the chat page with the
// right panel open at several widths, and every right-panel mode: File Canvas code/preview/
// phone viewports, browser, terminal, video). Real index.html markup (scripts stripped) and
// the real desktop stylesheet cascade, in the gray, p1 and a palette skin:
//   1. Every second toolbar row is 40px tall with a 12px inset: the preview device bar (was
//      45px / 10px) and the browser address bar (was 51px).
//   2. Preview device buttons are 28px like the Design button (were 23px) and use the theme
//      accent, not a hard-coded sky blue; the phone-frame stage has no blue glow.
//   3. Browser nav buttons are 28px; the gray skin's browser has no sky-blue wash.
//   4. Terminal text sits 12px from every edge (was 16px left, 6px right).
//   5. The Studio header's Export button is a 28px, 8px-corner control (was 24px / 6px).
//   6. The Sources card floats 16px below the chat tab strip (was 14px).
//   7. The chat tab strip reserves the measured width of the window controls, not 270px.
//   8. The first file opened into a closed Canvas is loaded once CodeMirror finishes loading.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { readPageSource } from './lib/page-source.cjs';

const WEB_UI = path.resolve('web-ui');
const SKY = /56,\s*189,\s*248|186,\s*230,\s*253|14,\s*165,\s*233/;

// 7 + 8: wiring in source (both need the full app runtime to exercise).
const multi = fs.readFileSync(path.join(WEB_UI, 'src/features/chat/multi-chat-workspace-v2.js'), 'utf8');
assert.match(multi, /reserveTopbarControls\(strip, overflow, mainShell\)/, 'chat tab strip measures the window controls');
assert.match(multi, /setProperty\('--prom-multi-chat-end-reserve'/, 'reserve is published as a CSS variable');
const themes = fs.readFileSync(path.join(WEB_UI, 'src/styles/themes.css'), 'utf8');
assert.match(themes, /padding-right: var\(--prom-multi-chat-end-reserve, 270px\)/, 'strip padding uses the measured reserve');
assert.doesNotMatch(themes, /\.prom-multi-chat-tabs \{\n\s+padding-right: 270px;/, 'no fixed 270px reserve left');
const chatPage = readPageSource(path.join(WEB_UI, 'src/pages/ChatPage.js'));
const init = chatPage.slice(chatPage.indexOf('function initCanvasEditor()'), chatPage.indexOf('function canvasNewFile()'));
assert.match(init, /const pendingTab = canvasTabs\.find\(\(t\) => t\.id === activeCanvasTabId\);[\s\S]*setCanvasEditorValue\(pendingTab\.content/, 'editor loads the tab opened while CodeMirror was loading');

const html = fs.readFileSync(path.join(WEB_UI, 'index.html'), 'utf8')
  .replace(/<script\b[\s\S]*?<\/script>/gi, '')
  .replace('<head>', '<head><base href="http://desktop-fixture.test/">');

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('http://desktop-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: html });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });

  const skins = [
    { label: 'gray', attrs: { 'data-theme': 'dark', 'data-skin': 'gray' } },
    { label: 'p1', attrs: { 'data-theme': 'dark', 'data-skin': 'p1' } },
    { label: 'palette', attrs: { 'data-theme': 'dark', 'data-skin': 'kiln', 'data-skin-kind': 'palette' }, style: '--skin-sidebar: #1b1d22; --skin-bg: #2a2d35; --skin-panel: #30343d; --skin-text: #eceff4; --skin-muted: #9aa3b2; --skin-accent: #2bb3a3' },
  ];

  for (const skin of skins) {
    await page.goto('http://desktop-fixture.test/fixture.html');
    await page.waitForFunction(() => [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
    const m = await page.evaluate(({ attrs, style }) => {
      for (const [k, v] of Object.entries(attrs)) document.documentElement.setAttribute(k, v);
      if (style) document.documentElement.setAttribute('style', style);
      document.body.classList.remove('pm-mobile-active');
      document.body.classList.add('chat-mode-active', 'prom-multi-chat-tabs-active');
      const style0 = document.createElement('style');
      style0.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}';
      document.head.appendChild(style0);
      const $ = (s) => document.querySelector(s);
      const show = (s, d = 'flex') => { const e = $(s); if (e) { e.hidden = false; e.style.display = d; } return e; };
      const rp = $('#right-panel');
      const box = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, h: b.height, w: b.width }; };
      const out = {};

      // 6. Sources card (panel open, not Canvas).
      rp.classList.add('open'); rp.classList.remove('canvas-open');
      out.sourcesTop = getComputedStyle(rp).top;

      // Canvas open on a file tab in preview, phone frame.
      rp.classList.add('canvas-open'); rp.style.width = '980px';
      const cp = show('#canvas-panel');
      cp.dataset.rpKind = 'file';
      const shell = show('#canvas-preview-shell');
      shell.dataset.device = 'iphone15';
      show('#canvas-preview-toolbar');
      const tb = $('#canvas-preview-toolbar');
      const design = tb.querySelector('.rp-design-btn');
      const devs = [...tb.querySelectorAll('.canvas-preview-device-btn')];
      devs.forEach((d) => { d.style.display = 'inline-flex'; });
      devs[1]?.classList.add('active');
      const first = [design, ...devs].filter((e) => e && e.getBoundingClientRect().width > 0)[0];
      const stage = $('#canvas-preview-stage');
      out.preview = {
        h: box(tb).h, inset: box(first).l - box(tb).l,
        designH: design && design.getBoundingClientRect().width ? box(design).h : 28,
        devH: devs.map((d) => box(d).h), devR: devs.map((d) => getComputedStyle(d).borderRadius),
        active: [getComputedStyle(devs[1]).color, getComputedStyle(devs[1]).borderColor, getComputedStyle(devs[1]).backgroundColor].join(' '),
        stageBg: getComputedStyle(stage).backgroundImage + ' ' + getComputedStyle(stage).backgroundColor,
      };
      shell.dataset.device = 'responsive';
      out.preview.responsivePad = getComputedStyle(stage).paddingTop;

      // Browser surface.
      shell.style.display = 'none';
      show('#canvas-browser-shell');
      cp.dataset.rpKind = 'browser';
      const row = $('#browser-canvas-live-card > div:first-child');
      const back = $('#browser-canvas-back-btn');
      out.browser = {
        rowH: box(row).h, inset: box(back).l - box(row).l, backH: box(back).h,
        shellBg: getComputedStyle($('#canvas-browser-shell')).backgroundImage,
      };

      // Terminal + Studio header (rendered by JS in the app; same classes here).
      const term = document.createElement('div');
      term.className = 'rp-term-host rp-term';
      term.innerHTML = '<div class="rp-term-screen"><div class="xterm"></div></div>';
      cp.appendChild(term);
      out.termPad = getComputedStyle(term.firstElementChild).padding;
      const hdr = document.createElement('header');
      hdr.className = 'ce-editor-header';
      hdr.innerHTML = '<div class="ce-editor-header__right"><button class="ce-export-trigger-btn">Export</button></div>';
      cp.appendChild(hdr);
      const exp = hdr.querySelector('button');
      out.export = { h: box(exp).h, r: getComputedStyle(exp).borderRadius };

      // 7. Strip reserve variable drives the padding.
      const strip = document.createElement('div');
      strip.className = 'prom-multi-chat-tabs';
      const wrap = document.querySelector('.main-shell-wrap') || document.body;
      wrap.appendChild(strip);
      strip.style.setProperty('--prom-multi-chat-end-reserve', '92px');
      out.stripPad = getComputedStyle(strip).paddingRight;
      return out;
    }, skin);

    const tag = skin.label;
    assert.equal(m.sourcesTop, '56px', `${tag}: Sources card sits 16px below the 40px tab strip`);
    assert.equal(Math.round(m.preview.h), 40, `${tag}: preview device bar is 40px (${m.preview.h})`);
    assert.equal(Math.round(m.preview.inset), 12, `${tag}: preview bar controls start 12px in (${m.preview.inset})`);
    for (const h of m.preview.devH) assert.equal(Math.round(h), 28, `${tag}: device buttons are 28px (${m.preview.devH})`);
    for (const r of m.preview.devR) assert.equal(r, '0px', `${tag}: device buttons are plain text, no chip corners`);
    assert.match(m.preview.active, /rgba\(0, 0, 0, 0\)$/, `${tag}: active device button has no tinted fill (${m.preview.active})`);
    assert.doesNotMatch(m.preview.active, SKY, `${tag}: active device button uses the theme accent (${m.preview.active})`);
    assert.doesNotMatch(m.preview.stageBg, SKY, `${tag}: phone-frame stage has no blue glow (${m.preview.stageBg})`);
    assert.equal(m.preview.responsivePad, '12px', `${tag}: responsive preview sits 12px inside the panel`);
    assert.equal(Math.round(m.browser.rowH), 40, `${tag}: browser address bar is 40px (${m.browser.rowH})`);
    assert.equal(Math.round(m.browser.inset), 12, `${tag}: browser bar starts 12px in (${m.browser.inset})`);
    assert.equal(Math.round(m.browser.backH), 28, `${tag}: browser nav buttons are 28px`);
    assert.doesNotMatch(m.browser.shellBg, SKY, `${tag}: browser surface follows the theme (${m.browser.shellBg})`);
    assert.equal(m.termPad, '12px', `${tag}: terminal text is 12px from every edge (${m.termPad})`);
    assert.equal(Math.round(m.export.h), 28, `${tag}: Studio Export is 28px (${m.export.h})`);
    assert.equal(m.export.r, '8px', `${tag}: Studio Export uses 8px corners`);
    assert.equal(m.stripPad, '92px', `${tag}: chat tab strip pads by the measured controls width`);
  }
  console.log('chat panels rhythm: preview/browser/terminal/studio toolbars, device buttons, Sources card, tab-strip reserve, first-open editor in gray, p1, palette: OK');
} finally {
  await browser.close();
}
