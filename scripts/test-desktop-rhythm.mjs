// Desktop rhythm contract (Dec 2026, Raul, from a design critique of the desktop app):
// 1. New-chat landing: the P1 mark, status card, usage line, composer and the caption
//    under it ("Chat ▾ · This PC") share ONE left edge.
// 2. The caption's pieces sit on one even gap (icon→label, chevron→dot, dot→icon, icon→label).
// 3. One radius family: the glance card matches the composer; attach/mic/send are
//    same-size circles.
// 4. Sidebar: New chat and nav rows share one height; even 8px between New chat and
//    the first nav row, 2px between rows.
// 5. Gray/palette skins: the column behind the chat shell's rounded corner is the
//    sidebar color, so no lighter square shows behind the corner.
// 6. The "needs you" row says WHAT is waiting, not only how long.
// Real desktop cascade (desktop-entry.css) across gray, p1, blue and a palette skin.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const WEB_UI = path.resolve('web-ui');
const { renderNewChatGlanceHtml, needsYouDetail } = await import(pathToFileURL(path.join(WEB_UI, 'src/chat/new-chat-glance.js')).href);

// 6. Needs-you detail names the item.
const now = Date.parse('2026-12-03T18:00:00Z');
assert.equal(needsYouDetail({ firstLabel: 'PR Steward', oldestAt: now - 21 * 60_000 }, 1, now), 'PR Steward · waiting 21 min');
assert.equal(needsYouDetail({ firstLabel: 'PR Steward', oldestAt: now - 21 * 60_000 }, 3, now), 'PR Steward and 2 more · waiting 21 min');
assert.equal(needsYouDetail({ firstLabel: '', oldestAt: now - 5 * 60_000 }, 1, now), 'Oldest waiting 5 min');
assert.equal(needsYouDetail({ firstLabel: 'X Growth Engine', oldestAt: 0 }, 1, now), 'X Growth Engine');
const glance = {
  name: 'Raul',
  running: [{ id: 't1', title: 'Save desktop chat images', provider: 'anthropic' }],
  runningCount: 6,
  needsYou: { count: 1, oldestAt: now - 21 * 60_000, firstLabel: 'PR Steward' },
  usage: [{ provider: 'anthropic', label: 'Claude', leftPercent: 73 }, { provider: 'xai', label: 'Grok', leftPercent: 100 }],
};
const glanceHtml = renderNewChatGlanceHtml(glance, { now: new Date(now) });
assert.doesNotMatch(glanceHtml, /active goal/);
const first = { sessionId: 'a"b', title: '<Build>' };
const single = renderNewChatGlanceHtml({ activeGoals: [first] });
assert.match(single, /data-glance-session="a&quot;b"[\s\S]*1 active goal<\/b><small>&lt;Build&gt;/);
assert.doesNotMatch(single, /pm-glance-quote|<details/);
const multiple = renderNewChatGlanceHtml({ ...glance, runningCount: 1, activeGoals: [first, { sessionId: 'two', title: 'Second' }] });
assert.match(multiple, /1 running[\s\S]*<details[\s\S]*2 active goals[\s\S]*data-glance-session="two"[\s\S]*1 thing needs you/);
assert.match(glanceHtml, /1 thing needs you<\/b><small>PR Steward · waiting 21 min<\/small>/, 'needs-you row names what is waiting');

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('http://desktop-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>fixture</title>' });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://desktop-fixture.test/fixture.html');

  const skins = [
    { label: 'gray', attrs: { 'data-theme': 'dark', 'data-skin': 'gray' }, cornerMatchesSidebar: true },
    { label: 'p1', attrs: { 'data-theme': 'dark', 'data-skin': 'p1' } },
    { label: 'blue', attrs: { 'data-theme': 'dark', 'data-skin': 'blue' } },
    { label: 'palette', attrs: { 'data-theme': 'dark', 'data-skin': 'kiln', 'data-skin-kind': 'palette' }, style: '--skin-sidebar: #1b1d22; --skin-bg: #2a2d35; --skin-panel: #30343d; --skin-text: #eceff4; --skin-muted: #9aa3b2; --skin-accent: #2bb3a3', cornerMatchesSidebar: true },
  ];
  const icon = (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 12h16"/></svg>`;

  for (const skin of skins) {
    await page.setContent(`<!doctype html><link rel="stylesheet" href="http://desktop-fixture.test/src/styles/desktop-entry.css">
      <style>html,body{margin:0} *,*::before,*::after{transition:none!important;animation:none!important}</style>
      <body class="chat-mode-active"><div class="app">
      <aside class="sidebar" id="sidebar" style="width:280px">
        <div class="sidebar-fixed"><div class="sidebar-top"><div class="brand"><div class="logo"></div></div></div>
          <button class="new-chat" id="new-chat" type="button"><span class="nav-icon">${icon(16)}</span><span>New chat</span></button></div>
        <div class="sidebar-scroll"><div class="nav-group">
          <a class="nav-item" id="nav-1"><span class="nav-icon">${icon(16)}</span><span>Chat</span></a>
          <a class="nav-item" id="nav-2"><span class="nav-icon">${icon(16)}</span><span>Tasks</span></a></div></div>
      </aside>
      <div class="workspace" id="workspace"><div class="center-col" id="centerCol"><div class="main-shell-wrap"><main class="main-shell"><div id="chat-view" class="chat-empty has-chat-welcome">
        <div id="chat-messages"><div id="chat-welcome" class="chat-welcome chat-welcome-glance">${glanceHtml}</div></div>
        <div class="chat-input-area ea-minimal-composer" id="area">
          <div class="chat-input-row"><div class="chat-composer-input-wrap"><textarea id="chat-input" rows="1"></textarea></div></div>
          <div class="agent-toggle"><span class="chat-attachment-controls"><button class="chat-attach-btn" id="attach" type="button">${icon(15)}</button></span>
            <button class="chat-voice-btn" id="chat-voice-btn" type="button">${icon(15)}</button><button class="send-btn" id="send-btn" type="button">${icon(15)}</button></div>
        </div>
        <div id="chat-new-context-dock" class="chat-new-context-dock ea-composer-caption">
          <button class="chat-new-context-trigger" id="trigger" type="button"><span class="chat-new-context-icon" id="ctx-icon">${icon(15)}</span><span class="chat-new-context-value"><span id="chat-new-context-label">Chat</span></span><span class="chat-new-context-chevron" id="chev">${icon(14)}</span></button>
          <span class="chat-new-context-dot" id="dot" aria-hidden="true">·</span>
          <button class="chat-new-context-trigger" id="chat-new-computer-trigger" type="button"><span class="chat-new-context-icon" id="pc-icon">${icon(15)}</span><span class="chat-new-context-value"><span id="pc-label">This PC</span></span><span class="chat-new-context-chevron">${icon(14)}</span></button>
        </div>
      </div></main></div></div></div></div></body>`);
    await page.evaluate(({ attrs, style }) => {
      for (const [k, v] of Object.entries(attrs)) document.documentElement.setAttribute(k, v);
      if (style) document.documentElement.setAttribute('style', style);
    }, skin);
    await page.waitForFunction(() => document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
    await page.waitForTimeout(150);

    const m = await page.evaluate(() => {
      const box = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
      const cs = (sel) => getComputedStyle(document.querySelector(sel));
      return {
        mark: box('.pm-glance-mark'), card: box('.pm-glance-card'), usage: box('.pm-glance-usage'), area: box('#area'),
        ctxIcon: box('#ctx-icon'), label: box('#chat-new-context-label'), chev: box('#chev'), dot: box('#dot'), pcIcon: box('#pc-icon'), pcLabel: box('#pc-label'),
        cardRadius: cs('.pm-glance-card').borderTopLeftRadius, areaRadius: cs('#area').borderTopLeftRadius,
        controls: ['#attach', '#chat-voice-btn', '#send-btn'].map((s) => ({ s, ...box(s), radius: cs(s).borderTopLeftRadius })),
        newChat: box('#new-chat'), nav1: box('#nav-1'), nav2: box('#nav-2'),
        sidebarBg: cs('#sidebar').backgroundColor, centerBg: cs('#centerCol').backgroundColor,
      };
    });
    const near = (a, b, msg, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${skin.label}: ${msg} (${a} vs ${b})`);

    // 1. One left edge.
    for (const k of ['mark', 'card', 'usage', 'ctxIcon']) near(m[k].l, m.area.l, `${k} left edge matches the composer`);
    // 2. Even caption gaps.
    const gaps = { 'icon→label': m.label.l - m.ctxIcon.r, 'chevron→dot': m.dot.l - m.chev.r, 'dot→pc icon': m.pcIcon.l - m.dot.r, 'pc icon→label': m.pcLabel.l - m.pcIcon.r };
    for (const [k, v] of Object.entries(gaps)) near(v, 6, `caption gap ${k}`);
    // 3. Radius family.
    assert.equal(m.cardRadius, m.areaRadius, `${skin.label}: glance card radius matches the composer`);
    for (const c of m.controls) {
      assert.equal(c.radius, '50%', `${skin.label}: ${c.s} is a circle`);
      near(c.w, 32, `${c.s} width`); near(c.h, 32, `${c.s} height`);
    }
    // 4. Sidebar rhythm.
    near(m.newChat.h, m.nav1.h, 'New chat and nav rows share one height');
    near(m.nav1.t - m.newChat.b, 8, 'New chat to first nav row');
    near(m.nav2.t - m.nav1.b, 2, 'between nav rows');
    // 5. Corner backdrop.
    if (skin.cornerMatchesSidebar) assert.equal(m.centerBg, m.sidebarBg, `${skin.label}: column behind the shell corner is the sidebar color`);
  }
  console.log('desktop rhythm: one left edge, even caption gaps, one radius family, sidebar rhythm, corner backdrop, needs-you detail: OK');
} finally {
  await browser.close();
}
