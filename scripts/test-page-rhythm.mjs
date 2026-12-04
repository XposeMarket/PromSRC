// Page rhythm contract (Dec 2026, Raul: "do these spacing fixes everywhere else", web UI
// and mobile, not Creative/Memory/Audit). Extends test-desktop-rhythm.mjs to the app pages.
// Desktop (real index.html markup, scripts stripped, real desktop-entry.css cascade):
//   1. Tasks, Schedule, Proposals, Teams, Subagents, Hub and Plugins put the page title on
//      one gutter (24px from the page edge) at one size (16px/800).
//   2. Headers have no filled band, and their actions are 30px tall with 8px corners.
//   3. Teams/Subagents content starts on the same gutter as the title.
//   4. Sidebar header icons draw one 1.5px stroke and the collapse icon is centered.
// Mobile (mobile.css cascade):
//   5. Page content (cards, tiles, tabs, sections) starts on the page title's 18px edge.
//   6. Title-row buttons are circles; the filter select is a 44px pill.
//   7. Schedule cards share the tile corner; Plugins' search pill has the roster inset.
//   8. Tasks and Proposals show their page title like every other page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const WEB_UI = path.resolve('web-ui');
const near = (a, b, msg, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${msg} (${a} vs ${b})`);

// 8. Source: list pages keep their title.
for (const [file, title] of [['src/mobile/mobile-tasks-pages.js', 'Tasks'], ['src/mobile/mobile-proposals-pages.js', 'Proposals']]) {
  const src = fs.readFileSync(path.join(WEB_UI, file), 'utf8');
  const calls = [...src.matchAll(new RegExp(`renderMobileHeader\\(\\{ title: '${title}'[^}]*\\}`, 'g'))].map((m) => m[0]);
  assert.ok(calls.length, `${file}: list page header found`);
  for (const c of calls.slice(-1)) assert.ok(!/hideTitle: true/.test(c), `${file}: ${title} page shows its title (${c})`);
}

const html = fs.readFileSync(path.join(WEB_UI, 'index.html'), 'utf8').replace(/<script\b[\s\S]*?<\/script>/gi, '');
const browser = await chromium.launch();
try {
  // ── Desktop ──────────────────────────────────────────────────────────────
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('http://page-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/index.html') return route.fulfill({ contentType: 'text/html', body: html });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://page-fixture.test/index.html', { waitUntil: 'load' });
  for (const skin of ['gray', 'p1', 'blue']) {
    const m = await page.evaluate(async (skin) => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.setAttribute('data-skin', skin);
      document.body.classList.remove('pm-mobile-active');
      const out = {};
      const views = { bgtasks: '#bgtasks-view', schedule: '#schedule-view', proposals: '#proposals-view', teams: '#teams-view', subagents: '#subagents-view', hub: '#hub-view', plugins: '#plugins-view' };
      const titles = { bgtasks: '.pm-page-title', schedule: '.pm-page-title', proposals: '.pm-page-title', teams: '.pm-page-title', subagents: '.pm-page-title', hub: '.hub-title', plugins: '.plugins-page-title' };
      const heads = { bgtasks: '.pm-page-head', schedule: '.pm-page-head', proposals: '.pm-page-head', teams: '.pm-page-head', subagents: '.pm-page-head', hub: '.hub-header', plugins: '.plugins-page-header' };
      for (const v of Object.values(views)) document.querySelector(v).style.display = 'none';
      for (const [k, v] of Object.entries(views)) {
        const view = document.querySelector(v);
        view.style.display = 'flex';
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const t = view.querySelector(titles[k]); const h = view.querySelector(heads[k]);
        const tcs = getComputedStyle(t); const hcs = getComputedStyle(h);
        const acts = [...h.querySelectorAll('button, select')].filter((b) => b.getBoundingClientRect().width > 0).map((b) => ({ id: b.id || b.textContent.trim().slice(0, 14), h: b.getBoundingClientRect().height, r: getComputedStyle(b).borderTopLeftRadius }));
        const canvas = view.querySelector('#teams-canvas, #subagents-canvas');
        out[k] = { viewL: view.getBoundingClientRect().left, titleL: t.getBoundingClientRect().left, fs: tcs.fontSize, fw: tcs.fontWeight, bg: hcs.backgroundColor, bb: hcs.borderBottomWidth, acts, canvasPad: canvas ? getComputedStyle(canvas).paddingLeft : null };
        view.style.display = 'none';
      }
      const btns = [...document.querySelectorAll('.sidebar-top-actions .sidebar-header-btn')].filter((b) => b.getBoundingClientRect().width > 0);
      out.icons = btns.map((b) => {
        const svg = b.querySelector('svg'); const bb = b.getBoundingClientRect(); const sb = svg.getBoundingClientRect();
        const shapes = [...svg.querySelectorAll('path, line, circle, rect, polyline')].map((s) => ({ ve: getComputedStyle(s).vectorEffect, sw: getComputedStyle(s).strokeWidth }));
        return { id: b.id, dx: (sb.left + sb.width / 2) - (bb.left + bb.width / 2), dy: (sb.top + sb.height / 2) - (bb.top + bb.height / 2), shapes };
      });
      return out;
    }, skin);
    for (const [k, v] of Object.entries(m)) {
      if (k === 'icons') continue;
      near(v.titleL - v.viewL, 24, `${skin} ${k}: title sits on the 24px page gutter`);
      assert.equal(v.fs, '16px', `${skin} ${k}: title size`);
      assert.equal(v.fw, '800', `${skin} ${k}: title weight`);
      assert.ok(v.bg === 'rgba(0, 0, 0, 0)' || v.bg === 'transparent', `${skin} ${k}: header has no filled band (${v.bg})`);
      assert.equal(v.bb, '0px', `${skin} ${k}: header has no bottom rule`);
      for (const a of v.acts) { near(a.h, 30, `${skin} ${k}: header action ${a.id} height`); assert.equal(a.r, '8px', `${skin} ${k}: header action ${a.id} corner`); }
      if (v.canvasPad !== null) assert.equal(v.canvasPad, '24px', `${skin} ${k}: canvas content on the title gutter`);
    }
    assert.ok(m.icons.length >= 3, `${skin}: sidebar header buttons found`);
    for (const i of m.icons) {
      near(i.dx, 0, `${skin} ${i.id}: icon centered horizontally`); near(i.dy, 0, `${skin} ${i.id}: icon centered vertically`);
      for (const s of i.shapes) { assert.equal(s.ve, 'non-scaling-stroke', `${skin} ${i.id}: stroke does not scale with the viewBox`); assert.equal(s.sw, '1.5px', `${skin} ${i.id}: 1.5px stroke`); }
    }
  }
  await page.close();

  // ── Mobile ───────────────────────────────────────────────────────────────
  const mp = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mp.route('http://mobile-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>m</title>' });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await mp.goto('http://mobile-fixture.test/fixture.html');
  const titleRow = (extra) => `<div class="pm-title-row"><h1 class="pm-title">Page</h1><span class="pm-spacer"></span>${extra}</div>`;
  const icon = '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>';
  await mp.setContent(`<!doctype html><link rel="stylesheet" href="http://mobile-fixture.test/src/styles/mobile.css"><link rel="stylesheet" href="http://mobile-fixture.test/src/styles/mobile-plugins.css"><link rel="stylesheet" href="http://mobile-fixture.test/src/styles/mobile-shell.css"><link rel="stylesheet" href="http://mobile-fixture.test/src/styles/mobile-page-rhythm.css">
    <style>*{transition:none!important;animation:none!important}</style>
    <body class="pm-mobile-active">
    <section class="pm-page" id="p-sched">${titleRow(`<select class="pm-select" id="sel"><option>Pending</option></select><button class="pm-icon-btn" id="refresh">${icon}</button>`)}
      <div class="pm-body" id="pm-sched-body"><article class="pm-schedule-card" id="sched-card">x</article></div></section>
    <section class="pm-page"><div class="pm-body" id="pm-subagents-body"><div class="pm-team-grid"><button class="pm-team-tile pm-subagent-tile" id="tile">t</button><button class="pm-team-tile">u</button></div></div></section>
    <section class="pm-page"><div class="pm-body" id="pm-tasks-body"><div class="pm-tabs" id="tabs" style="margin-top:4px"><button>Active</button></div><article class="pm-card pm-task-card" id="task-card">x</article></div></section>
    <section class="pm-page"><div class="pm-body pm-plugins-page" id="pm-plugins-body"><div class="pm-plugins-section-title" id="plug-title">Installed</div><div class="pm-plugins-search" id="plug-search"><input></div></div></section>
    <section class="pm-page"><div class="pm-body pm-hub-analytics" id="hub"><section class="settings-models-usage pm-hub-limits" id="hub-limits">x</section></div></section>
    <label class="pm-roster-search" id="roster"><input></label>
    </body>`);
  await mp.waitForFunction(() => [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
  const mm = await mp.evaluate(() => {
    const b = (s) => document.querySelector(s).getBoundingClientRect();
    const cs = (s) => getComputedStyle(document.querySelector(s));
    return { title: b('.pm-title').left, card: b('#sched-card').left, tile: b('#tile').left, tabs: b('#tabs').left, task: b('#task-card').left, plugTitle: b('#plug-title').left, hub: b('#hub-limits').left,
      refreshR: cs('#refresh').borderTopLeftRadius, sel: { h: b('#sel').height, r: cs('#sel').borderTopLeftRadius }, cardR: cs('#sched-card').borderTopLeftRadius, tileR: cs('#tile').borderTopLeftRadius,
      plugSearch: b('#plug-search').left, roster: b('#roster').left };
  });
  for (const k of ['card', 'tile', 'tabs', 'task', 'plugTitle', 'hub']) near(mm[k], mm.title, `mobile ${k} starts on the page title edge`);
  assert.equal(mm.refreshR, '50%', 'mobile title-row button is a circle');
  near(mm.sel.h, 44, 'mobile title-row select height'); assert.equal(mm.sel.r, '999px', 'mobile title-row select is a pill');
  assert.equal(mm.cardR, mm.tileR, 'mobile schedule card corner matches the tiles');
  near(mm.plugSearch, mm.roster, 'Plugins search pill has the roster search inset');
  console.log('page rhythm: desktop page gutter/header/actions/icons in gray, p1, blue; mobile page edge, round title buttons, card corner, search inset, list titles: OK');
} finally {
  await browser.close();
}
