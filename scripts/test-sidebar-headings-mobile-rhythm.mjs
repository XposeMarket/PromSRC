// Sidebar headings + topbar buttons (desktop) and the mobile rhythm pass (Dec 2026, Raul):
// Desktop
// 1. Pinned Chats and Projects use the SAME font, size, weight and tracking as Sessions on
//    every skin. Palette skins used to give the two <button> headings Manrope, because a
//    palette `button { font-family: inherit }` rule carried #chat-view id specificity.
// 2. The theme toggle has the same background and border as the panel toggle next to it.
// Mobile (the desktop rhythm rules applied to the phone)
// 3. New chat: glance mark, card, quote, opener, usage line and the context rows start on
//    the composer's left edge.
// 4. The glance card uses the 22px surface radius; the resting composer's attach / mic /
//    send are one size of circle.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const WEB_UI = path.resolve('web-ui');
const { renderNewChatGlanceHtml } = await import(pathToFileURL(path.join(WEB_UI, 'src/chat/new-chat-glance.js')).href);
const now = Date.parse('2026-12-03T18:00:00Z');
const usage = [{ provider: 'anthropic', label: 'Claude', leftPercent: 73 }];
const busy = renderNewChatGlanceHtml({ name: 'Raul', running: [{ id: 't1', title: 'Build', provider: 'anthropic' }], runningCount: 1, needsYou: { count: 1, oldestAt: now - 60_000, firstLabel: 'PR Steward' }, usage }, { now: new Date(now) });
const quiet = renderNewChatGlanceHtml({ name: 'Raul', running: [], runningCount: 0, needsYou: { count: 0 }, usage }, { now: new Date(now) });
assert.match(busy, /pm-glance-card/, 'busy glance renders the status card');
assert.match(quiet, /pm-glance-quote|pm-glance-opener/, 'quiet glance renders the quote/opener');

const near = (a, b, msg, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${msg} (${a} vs ${b})`);
const icon = '<svg width="16" height="16" viewBox="0 0 24 24"><path d="M4 12h16"/></svg>';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('http://fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>fixture</title>' });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://fixture.test/fixture.html');
  const ready = () => page.waitForFunction(() => document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));

  // ── Desktop ────────────────────────────────────────────────────────────
  const skins = [
    { label: 'p1', attrs: { 'data-theme': 'dark', 'data-skin': 'p1' } },
    { label: 'gray', attrs: { 'data-theme': 'dark', 'data-skin': 'gray' } },
    { label: 'blue', attrs: { 'data-theme': 'dark', 'data-skin': 'blue' } },
    { label: 'palette', attrs: { 'data-theme': 'dark', 'data-skin': 'poseidon', 'data-skin-kind': 'palette' }, style: '--skin-sidebar: #1b1d22; --skin-bg: #2a2d35; --skin-panel: #30343d; --skin-text: #eceff4; --skin-muted: #9aa3b2; --skin-accent: #2bb3a3' },
  ];
  const heading = (tag, cls, label, extra = '') => `<${tag} class="section-title ${cls}" ${extra}><span id="h-${label}">${label}</span><span class="sidebar-section-decoration" aria-hidden="true"><span class="sidebar-section-icon">✦</span></span></${tag}>`;
  for (const skin of skins) {
    await page.setContent(`<!doctype html><link rel="stylesheet" href="http://fixture.test/src/styles/desktop-entry.css">
      <style>html,body{margin:0} *,*::before,*::after{transition:none!important;animation:none!important}</style>
      <body class="chat-mode-active"><div class="app">
      <aside class="sidebar" id="sidebar" style="width:280px"><div class="sidebar-scroll">
        <div class="sidebar-section">${heading('button', 'sidebar-section-toggle', 'Pinned', 'type="button" aria-expanded="true"')}</div>
        <div class="sidebar-section">${heading('button', 'sidebar-section-toggle', 'Projects', 'type="button" aria-expanded="true"')}</div>
        <div class="sidebar-section">${heading('div', 'sidebar-section-static', 'Sessions')}</div>
      </div></aside>
      <div class="workspace"><div class="center-col"><div class="main-shell-wrap"><div class="topbar"><div class="topbar-right">
        <button id="theme-toggle" class="icon-btn" type="button">${icon}</button>
        <button class="panel-toggle-btn" id="drawerToggle" type="button">${icon}</button>
      </div></div><main class="main-shell"><div id="chat-view"></div></main></div></div></div></div></body>`);
    await page.evaluate(({ attrs, style }) => {
      for (const [k, v] of Object.entries(attrs)) document.documentElement.setAttribute(k, v);
      if (style) document.documentElement.setAttribute('style', style);
    }, skin);
    await ready();
    await page.waitForTimeout(120);
    const m = await page.evaluate(() => {
      const font = (id) => { const c = getComputedStyle(document.getElementById(id)); return { family: c.fontFamily, size: c.fontSize, weight: c.fontWeight, tracking: c.letterSpacing, transform: c.textTransform }; };
      const btn = (id) => { const c = getComputedStyle(document.getElementById(id)); return { bg: c.backgroundColor, image: c.backgroundImage, border: `${c.borderTopWidth} ${c.borderTopStyle} ${c.borderTopColor}`, shadow: c.boxShadow }; };
      return { pinned: font('h-Pinned'), projects: font('h-Projects'), sessions: font('h-Sessions'), theme: btn('theme-toggle'), panel: btn('drawerToggle') };
    });
    assert.deepEqual(m.pinned, m.sessions, `${skin.label}: Pinned Chats heading matches Sessions`);
    assert.deepEqual(m.projects, m.sessions, `${skin.label}: Projects heading matches Sessions`);
    assert.deepEqual(m.theme, m.panel, `${skin.label}: theme toggle background/border matches the panel toggle`);
  }

  // ── Mobile ─────────────────────────────────────────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  // Both dock states: the plain dock (default app) and the external-agents dock.
  const mobileCases = ['p1', 'palette'].flatMap((skin) => [
    { label: `${skin} plain dock`, palette: skin === 'palette', dock: 'pm-new-chat-context-dock' },
    { label: `${skin} external agents dock`, palette: skin === 'palette', dock: 'pm-new-chat-context-dock ea-new-chat-context' },
  ]);
  for (const { label, palette, dock } of mobileCases) {
    await page.setContent(`<!doctype html>
      <link rel="stylesheet" href="http://fixture.test/src/styles/mobile-entry.css">
      <link rel="stylesheet" href="http://fixture.test/src/styles/mobile-composer-stack.css">
      <link rel="stylesheet" href="http://fixture.test/src/styles/external-agents.css">
      <link rel="stylesheet" href="http://fixture.test/src/styles/new-chat-glance.css">
      <link rel="stylesheet" href="http://fixture.test/src/styles/mobile-rhythm.css">
      <style>html,body{margin:0} *,*::before,*::after{transition:none!important;animation:none!important}</style>
      <body class="pm-mobile-active"><div class="pm-app"><div class="pm-page pm-chat-mode-launcher-active">
        <div class="pm-body pm-chat-body"><div class="pm-chat-thread"><div class="pm-mobile-empty-chat" id="busy">${busy}</div><div class="pm-mobile-empty-chat" id="quiet">${quiet}</div></div></div>
        <div id="pm-new-chat-context-dock" class="${dock}">
          <button class="pm-new-chat-context-row" id="ctx" type="button"><span class="pm-new-chat-context-icon" id="ctx-icon" style="display:inline-flex;width:20px;height:20px">${icon}</span><span>Prometheus</span></button>
        </div>
        <div class="pm-composer" id="pm-composer"><div class="pm-composer-row">
          <button class="pm-icon-btn pm-attach-native-btn" id="pm-attach-btn" type="button">${icon}</button>
          <div class="pm-composer-input-wrap"><textarea class="pm-composer-input" rows="1"></textarea></div>
          <button class="pm-icon-btn" id="mic" type="button">${icon}</button>
          <button class="pm-send" id="send" type="button">${icon}</button>
        </div></div>
      </div></div></body>`);
    await page.evaluate((palette) => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.setAttribute('data-skin', palette ? 'poseidon' : 'p1');
      if (palette) document.documentElement.setAttribute('data-skin-kind', 'palette');
    }, palette);
    await ready();
    await page.waitForTimeout(120);
    const m = await page.evaluate(() => {
      const left = (sel) => { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().left : null; };
      const box = (sel) => { const el = document.querySelector(sel); const b = el.getBoundingClientRect(); return { w: b.width, h: b.height, radius: getComputedStyle(el).borderTopLeftRadius }; };
      return {
        composer: left('#pm-composer'),
        edges: {
          'busy mark': left('#busy .pm-glance-mark'), 'busy card': left('#busy .pm-glance-card'), 'busy usage': left('#busy .pm-glance-usage'),
          'quiet mark': left('#quiet .pm-glance-mark'), 'quiet quote': left('#quiet .pm-glance-quote'), 'quiet opener': left('#quiet .pm-glance-opener'), 'quiet usage': left('#quiet .pm-glance-usage'),
          'context row icon': left('#ctx-icon'),
        },
        cardRadius: getComputedStyle(document.querySelector('#busy .pm-glance-card')).borderTopLeftRadius,
        controls: ['#pm-attach-btn', '#mic', '#send'].map((s) => ({ s, ...box(s) })),
      };
    });
    for (const [k, v] of Object.entries(m.edges)) if (v !== null) near(v, m.composer, `mobile ${label}: ${k} starts on the composer's left edge`);
    assert.equal(m.cardRadius, '22px', `mobile ${label}: glance card uses the 22px surface radius`);
    for (const c of m.controls) {
      assert.equal(c.radius, '50%', `mobile ${label}: ${c.s} is a circle`);
      near(c.w, 38, `mobile ${label}: ${c.s} width`); near(c.h, 38, `mobile ${label}: ${c.s} height`);
    }
  }
  console.log('sidebar headings + theme toggle (desktop) and mobile rhythm (one left edge, radius family, control circles): OK');
} finally {
  await browser.close();
}
