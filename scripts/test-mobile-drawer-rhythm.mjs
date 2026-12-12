// Mobile drawer (hamburger menu) rhythm pass (Dec 2026, Raul: "check the mobile side bar
// spacing too"). Measured on the real drawer markup with the shipped mobile CSS:
// 1. The bell and close buttons are vertically centered on the 46px brand mark (they sat
//    10px low: top was 18px + 7px while the drawer padding is 12px).
// 2. One left edge: nav icons, section headings and chat-row text all start 8px inside the
//    drawer's content edge (they were at 18, 21, 26 and 36px).
// 3. One row pitch: nav rows and chat rows are 50px with 4px gaps (nav was 52px / 0,
//    chats 10px gaps); 12px between groups, 4px from a heading to its rows.
// 4. Same side insets left and right (right was 16px vs 18px).
// 5. The bottom search is the intended 46px pill, matching the 46px round buttons (a stale
//    `:root[data-theme] .pm-drawer-search` rule forced 50px / 12px corners), and the list
//    fades into the drawer color behind the bar instead of running through the field.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const WEB_UI = path.resolve('web-ui');
const near = (a, b, msg, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${msg} (${a} vs ${b})`);
const icon = '<svg width="18" height="18" viewBox="0 0 24 24"><path d="M4 12h16"/></svg>';
const row = (title, extra = '') => `<button class="pm-session-row ${extra}" data-session-id="${title}" type="button"><span class="pm-session-row-top"><span class="pm-session-title-line"><span class="pm-session-title">${title}</span></span><span class="pm-session-row-meta">${extra === 'is-unread' ? '<span class="pm-session-state">Unread</span>' : ''}<time class="pm-session-time">1d ago</time></span></span></button>`;
const nav = (label) => `<button class="pm-drawer-item" type="button"><span class="pm-icon">${icon}</span><span class="pm-flex">${label}</span><span class="pm-chev">${icon}</span></button>`;
const drawerHtml = `
  <aside class="pm-drawer open" style="width:390px">
    <div class="pm-drawer-brand"><img class="pm-brand-p1-mark" alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><span class="pm-drawer-brand-p1"></span></div>
    <span class="pm-haptic-host"><button class="pm-drawer-priority-toggle" type="button">${icon}</button></span>
    <button class="pm-drawer-close" type="button">${icon}</button>
    <div class="pm-drawer-scroll">
      <nav class="pm-drawer-list">${nav('Schedule')}${nav('Teams')}${nav('Plugins')}</nav>
      <section class="pm-drawer-sessions">
        <div class="pm-drawer-divider"></div>
        <div class="pm-drawer-pinned-list"><div class="pm-drawer-pinned-section">
          <button class="pm-drawer-section-title pm-drawer-pinned-toggle" type="button" aria-expanded="true"><span id="t-pinned">Pinned</span><span class="pm-drawer-pinned-chevron">${icon}</span></button>
          <div class="pm-drawer-pinned-content">${row('Pinned one', 'is-unread')}${row('Pinned two')}</div>
        </div></div>
        <div class="pm-drawer-project-list"><div class="pm-drawer-project-section">
          <button class="pm-drawer-section-title pm-drawer-project-toggle" type="button" aria-expanded="true"><span id="t-projects">Projects</span><span class="pm-drawer-pinned-chevron">${icon}</span></button>
          <div class="pm-drawer-project-content"><div class="pm-project-group">${row('Project A', 'pm-project-row')}</div></div>
        </div></div>
        <div class="pm-drawer-session-head"><div class="pm-drawer-section-title" id="t-sessions">Sessions</div></div>
        <div class="pm-drawer-session-list">${row('Chat one')}${row('Chat two')}${row('Chat three')}</div>
      </section>
    </div>
    <div class="pm-drawer-bottom-bar">
      <label class="pm-drawer-search">${icon}<input placeholder="Search chats..."></label>
      <div class="pm-drawer-bottom-actions">
        <span class="pm-haptic-host"><button class="pm-theme-toggle pm-drawer-bottom-action" type="button">${icon}</button></span>
        <span class="pm-haptic-host"><button class="pm-drawer-new-chat-icon pm-drawer-bottom-action" type="button">${icon}</button></span>
      </div>
    </div>
  </aside>`;

const skins = [
  { label: 'p1', attrs: { 'data-theme': 'dark', 'data-skin': 'p1' } },
  { label: 'blue', attrs: { 'data-theme': 'dark', 'data-skin': 'blue' } },
  // Palette skins get --pm-bg from runtime-generated theme styles; set it like the app does.
  { label: 'palette', attrs: { 'data-theme': 'dark', 'data-skin': 'poseidon', 'data-skin-kind': 'palette', style: '--pm-bg: #0d1b2a; --pm-text: #eceff4; --pm-accent: #2bb3a3' } },
  { label: 'light', attrs: { 'data-theme': 'light', 'data-skin': 'p1', 'data-tone': 'light' } },
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route('http://fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>fixture</title>' });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://fixture.test/fixture.html');
  for (const skin of skins) {
    await page.setContent(`<!doctype html><link rel="stylesheet" href="http://fixture.test/src/styles/mobile-entry.css">
      <style>html,body{margin:0} *,*::before,*::after{transition:none!important;animation:none!important}</style>
      <body class="pm-mobile-active pm-mobile-drawer-open">${drawerHtml}</body>`);
    await page.evaluate((attrs) => { for (const [k, v] of Object.entries(attrs)) document.documentElement.setAttribute(k, v); }, skin.attrs);
    await page.waitForFunction(() => document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
    await page.waitForTimeout(120);
    const m = await page.evaluate(() => {
      const q = (s) => document.querySelector(s);
      const all = (s) => [...document.querySelectorAll(s)];
      const box = (el) => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
      const drawer = q('.pm-drawer');
      const dcs = getComputedStyle(drawer);
      const brand = box(q('.pm-brand-p1-mark'));
      const navRows = all('.pm-drawer-item').map(box);
      const chatRows = all('.pm-drawer-session-list > .pm-session-row').map(box);
      const pinnedRows = all('.pm-drawer-pinned-content > .pm-session-row').map(box);
      const rowPad = parseFloat(getComputedStyle(q('.pm-drawer-session-list > .pm-session-row')).paddingLeft);
      const search = q('.pm-drawer-search');
      const before = getComputedStyle(q('.pm-drawer-bottom-bar'), '::before');
      return {
        contentLeft: drawer.getBoundingClientRect().left + parseFloat(dcs.paddingLeft),
        padL: parseFloat(dcs.paddingLeft), padR: parseFloat(dcs.paddingRight),
        brandMid: brand.y + brand.h / 2,
        closeMid: box(q('.pm-drawer-close')).y + 20, bellMid: box(q('.pm-drawer-priority-toggle')).y + box(q('.pm-drawer-priority-toggle')).h / 2,
        edges: {
          'nav icon': box(q('.pm-drawer-item .pm-icon svg')).x,
          'Pinned heading': box(q('#t-pinned')).x,
          'Projects heading': box(q('#t-projects')).x,
          'Sessions heading': box(q('#t-sessions')).x + parseFloat(getComputedStyle(q('#t-sessions')).paddingLeft),
          'chat row text': box(q('.pm-drawer-session-list .pm-session-row-top')).x,
        },
        rowPad,
        navRows, chatRows, pinnedRows,
        pinnedTitle: box(q('.pm-drawer-pinned-toggle')), projectsTitle: box(q('.pm-drawer-project-toggle')), sessionsHead: box(q('.pm-drawer-session-head')),
        projectSection: box(q('.pm-drawer-project-section')), pinnedSection: box(q('.pm-drawer-pinned-section')),
        search: { ...box(search), radius: parseFloat(getComputedStyle(search).borderTopLeftRadius) },
        actions: all('.pm-drawer-bottom-action').map(box),
        fade: { content: before.content, image: before.backgroundImage, position: before.position },
      };
    });
    const L = skin.label;
    // 1. header buttons centered on the brand mark
    near(m.closeMid, m.brandMid, `${L}: close button centered on the brand mark`);
    near(m.bellMid, m.brandMid, `${L}: bell centered on the brand mark`);
    // 2. one left edge, 8px (row padding) inside the content edge
    near(m.rowPad, 8, `${L}: chat row inner padding`);
    for (const [name, x] of Object.entries(m.edges)) near(x, m.contentLeft + 8, `${L}: ${name} starts on the shared text edge`);
    // 3. one row pitch
    for (const r of m.navRows) near(r.h, 50, `${L}: nav row height`);
    const gaps = (rows) => rows.slice(1).map((r, i) => r.y - rows[i].b);
    for (const g of gaps(m.navRows)) near(g, 4, `${L}: gap between nav rows`);
    for (const g of gaps(m.chatRows)) near(g, 4, `${L}: gap between chat rows`);
    for (const g of gaps(m.pinnedRows)) near(g, 4, `${L}: gap between pinned rows`);
    near(m.pinnedTitle.y - m.navRows.at(-1).b, 12, `${L}: nav -> Pinned group gap`);
    near(m.projectsTitle.y - m.pinnedSection.b, 12, `${L}: Pinned -> Projects group gap`);
    near(m.sessionsHead.y - m.projectSection.b, 12, `${L}: Projects -> Sessions group gap`);
    near(m.pinnedRows[0].y - m.pinnedTitle.b, 4, `${L}: Pinned heading -> first row`);
    near(m.chatRows[0].y - m.sessionsHead.b, 4, `${L}: Sessions heading -> first row`);
    // 4. symmetric side insets
    near(m.padR, m.padL, `${L}: drawer right inset matches left`);
    // 5. search pill matches the round buttons; list fades behind the bar
    for (const a of m.actions) { near(m.search.h, a.h, `${L}: search pill height matches the round buttons`); near(m.search.y, a.y, `${L}: search pill top matches the round buttons`); }
    assert.ok(m.search.radius >= m.search.h / 2 - 1, `${L}: search is a pill (radius ${m.search.radius}, height ${m.search.h})`);
    assert.equal(m.fade.position, 'absolute', `${L}: bottom bar has its fade layer`);
    assert.match(m.fade.image, /linear-gradient/, `${L}: bottom bar fade is a gradient`);
  }
  console.log('mobile drawer rhythm (header centering, one left edge, one row pitch, search pill, list fade): OK');
} finally {
  await browser.close();
}
