// Settings rhythm contract (Lane C: sidebar filter display, desktop header gutter,
// phone Keyboard shortcuts overflow). Run from the repo root:
//   node scripts/test-settings-rhythm.mjs
// Flags and env (generic defaults, no machine-specific paths):
//   --webkit                 also run the phone checks on WebKit; required, fails if WebKit is missing
//                            (npm run test:settings-rhythm:webkit). Default: phone checks on Chromium.
//   SETTINGS_RHYTHM_WEB_UI    web-ui directory to serve   (default: ./web-ui)
//   SETTINGS_RHYTHM_EVIDENCE  evidence output directory   (default: ./qa-runs/intro-creation-settings-20261204/fixed/settings)
// Fixture: the real web-ui/index.html markup (scripts stripped) and the real stylesheets,
// served through page.route from the local web-ui directory. The sidebar filter is the
// page's own window.filterSettingsTabs, extracted from index.html, and panels are shown
// the way setSettingsTab shows them (inline display). The shortcut rows are synthetic
// fixture rows. Nothing is written to storage and no API is called.
//   1. Chromium desktop (1440x900 and 1100x800), every skin: the title h1 and the first
//      content block of every static settings panel share one left edge; the toolbar
//      actions stay inside the toolbar.
//   2. Chromium desktop search: 14 -> 1 (heartbeat) -> 1 (brain) -> 0 (nonsense) -> 14.
//   3. WebKit phone (390x844), every skin: Keyboard shortcuts fits the scroller with no
//      horizontal overflow; the site picker and card stay in the 16px gutter; the search
//      filter runs 14 -> 1 -> 1 -> 0 -> 14; the mobile tab strip and sticky nav keep their layout.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, webkit } from 'playwright';

const WEB_UI = path.resolve(process.env.SETTINGS_RHYTHM_WEB_UI || 'web-ui');
// Evidence (JSON + screenshots) is written only when a directory is requested; CI and
// plain runs write nothing to the tree.
const EVIDENCE = process.env.SETTINGS_RHYTHM_EVIDENCE ? path.resolve(process.env.SETTINGS_RHYTHM_EVIDENCE) : null;
const WEBKIT = process.argv.includes('--webkit');
const ORIGIN = 'http://settings-fixture.test';
const SKINS = [
  { skin: 'p1', theme: 'dark' },
  { skin: 'gray', theme: 'dark' },
  { skin: 'blue', theme: 'dark' },
  { skin: 'daylight', theme: 'light' },
  { skin: 'poseidon', theme: 'dark' },
];
const FILTER_SEQUENCE = [['', 14], ['heartbeat', 1], ['brain', 1], ['zzqqxx', 0], ['', 14]];
const SAMPLE_SHORTCUTS = [
  ['fixture-site-a', 'j / k', 'Move to next / previous item'],
  ['fixture-site-a', 'Control+Enter', 'Send the composed message'],
  ['fixture-site-b', 'g i', 'Go to the inbox view'],
];

const rawHtml = fs.readFileSync(path.join(WEB_UI, 'index.html'), 'utf8');
const html = rawHtml.replace(/<script\b[\s\S]*?<\/script>/gi, '');
const filterMatch = rawHtml.match(/window\.filterSettingsTabs = (function filterSettingsTabs[\s\S]*?\n {4}\})/);
assert.ok(filterMatch, 'index.html defines window.filterSettingsTabs');
const filterSource = filterMatch[1];

const results = { generated: new Date().toISOString(), runs: [] };
const log = (msg) => console.log(`[settings-rhythm] ${msg}`);

async function openFixture(browser, viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.route(`${ORIGIN}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/index.html' || pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto(`${ORIGIN}/index.html`, { waitUntil: 'load' });
  await page.evaluate((src) => { window.filterSettingsTabs = (0, eval)(`(${src})`); }, filterSource);
  // SettingsPage.js adds the Voice tab at runtime, right after the Models tab (scripts are stripped here).
  await page.evaluate(() => {
    const modelTab = document.getElementById('settings-tab-models');
    const tab = document.createElement('button');
    tab.id = 'settings-tab-voice';
    tab.className = modelTab.className;
    tab.type = 'button';
    tab.dataset.settingsSearch = 'voice talk speak realtime microphone';
    tab.innerHTML = '<span class="settings-nav-icon" data-settings-nav-icon="mic" aria-hidden="true"></span><span>Voice</span>';
    modelTab.parentElement.insertBefore(tab, modelTab.nextSibling);
  });
  return { context, page };
}

// Shows one settings panel the way setSettingsTab does, with the skin set on <html>.
async function showPanel(page, { panel, skin, theme, mobile }) {
  await page.evaluate(({ panel, skin, theme, mobile, rows }) => {
    const root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-skin', skin);
    document.body.classList.toggle('pm-mobile-active', mobile);
    document.getElementById('settings-modal').style.display = 'flex';
    for (const p of document.querySelectorAll('#settings-modal [id^="settings-panel-"]')) {
      p.style.display = p.id === panel ? 'block' : 'none';
    }
    const list = document.getElementById('sc-list');
    if (panel === 'settings-panel-shortcuts' && list && !list.children.length) {
      list.innerHTML = rows.map(([host, combo, action]) =>
        `<div style="display:flex;gap:8px;justify-content:space-between;padding:6px 0"><span>${action}</span><span style="font-family:monospace;white-space:nowrap">${combo}</span><span>${host}</span></div>`).join('');
    }
  }, { panel, skin, theme, mobile, rows: SAMPLE_SHORTCUTS });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

const round1 = (n) => Math.round(n * 10) / 10;

// Title vs. first content block of the shown panel, relative to the settings main column.
async function measureAlignment(page) {
  return page.evaluate(() => {
    const rect = (el) => el.getBoundingClientRect();
    const main = document.querySelector('#settings-modal .settings-page-main');
    const round1 = (n) => Math.round(n * 10) / 10;
    const h1 = document.querySelector('#settings-modal .settings-page-toolbar h1');
    const panel = [...document.querySelectorAll('#settings-modal [id^="settings-panel-"]')].find((p) => p.style.display === 'block');
    const kid = panel && [...panel.children].find((e) => rect(e).width > 0);
    const mr = rect(main);
    return {
      panel: panel ? panel.id : null,
      column: panel ? getComputedStyle(panel).maxWidth : null,
      toolbarPaddingLeft: getComputedStyle(h1.closest('.settings-page-toolbar')).paddingLeft,
      titleLeft: round1(rect(h1).left - mr.left),
      contentLeft: kid ? round1(rect(kid).left - mr.left) : null,
      contentTag: kid ? kid.tagName.toLowerCase() : null,
    };
  });
}

// Measurements of the Keyboard shortcuts panel (card, site picker, toolbar, tab strip).
async function measureShortcuts(page) {
  await checkInterior(page);
  return page.evaluate(() => {
    const need = (sel) => { const el = document.querySelector(sel); if (!el) throw new Error(`missing ${sel}`); return el; };
    const rect = (el) => el.getBoundingClientRect();
    const r1 = (n) => Math.round(n * 10) / 10;
    const main = need('#settings-modal .settings-page-main');
    const toolbar = need('#settings-modal .settings-page-toolbar');
    const h1 = need('#settings-modal .settings-page-toolbar h1');
    const grid = need('#settings-panel-shortcuts').firstElementChild;
    const card = grid.firstElementChild;
    const knownCard = grid.lastElementChild;
    const picker = need('#sc-filter-host');
    const mr = rect(main);
    const tbBox = rect(toolbar);
    const actions = [...toolbar.children].filter((e) => rect(e).width > 0);
    const tabstrip = need('#settings-tabstrip');
    const sidebar = need('#settings-modal .settings-page-sidebar');
    return {
      mainClientWidth: main.clientWidth,
      mainScrollWidth: main.scrollWidth,
      titleLeft: r1(rect(h1).left - mr.left),
      cardLeft: r1(rect(card).left - mr.left),
      gridRight: r1(rect(grid).right - mr.left),
      cardWidth: r1(rect(card).width),
      knownShortcutsRight: r1(rect(knownCard).right - mr.left),
      knownShortcutsWidth: r1(rect(knownCard).width),
      pickerLeft: r1(rect(picker).left - mr.left),
      pickerRight: r1(rect(picker).right - mr.left),
      pickerWidth: r1(rect(picker).width),
      toolbarWidth: r1(tbBox.width),
      toolbarActionsRight: r1(Math.max(...actions.map((e) => rect(e).right)) - tbBox.left),
      toolbarPaddingLeft: getComputedStyle(toolbar).paddingLeft,
      titleFontSize: getComputedStyle(h1).fontSize,
      tabstripDisplay: getComputedStyle(tabstrip).display,
      tabstripOverflowX: getComputedStyle(tabstrip).overflowX,
      sidebarMaxHeight: getComputedStyle(sidebar).maxHeight,
      mobileClass: document.body.classList.contains('pm-mobile-active'),
    };
  });
}

async function runFilterSequence(page) {
  const steps = [];
  for (const [query] of FILTER_SEQUENCE) {
    steps.push(await page.evaluate((q) => {
      const input = document.getElementById('settings-search-input');
      input.value = q;
      window.filterSettingsTabs(q);
      const tabs = [...document.querySelectorAll('#settings-tabstrip .settings-tab-item')];
      const shown = tabs.filter((b) => getComputedStyle(b).display !== 'none');
      const labels = [...document.querySelectorAll('#settings-tabstrip .settings-nav-group-label')].filter((l) => getComputedStyle(l).display !== 'none');
      return {
        query: q || '(empty)',
        total: tabs.length,
        shownIds: shown.map((b) => b.id),
        visible: shown.length,
        hiddenIds: tabs.filter((b) => getComputedStyle(b).display === 'none').map((b) => `${b.id || b.textContent.trim()}[hidden=${b.hidden}]`),
        visibleGroupLabels: labels.length,
        firstVisibleHeight: shown[0] ? Math.round(shown[0].getBoundingClientRect().height) : 0,
      };
    }, query));
  }
  return steps;
}

function save(name, data) {
  if (!EVIDENCE) return;
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(data, null, 2));
}

async function staticPanelIds(page) {
  return page.evaluate(() => [...document.querySelectorAll('#settings-modal [id^="settings-panel-"]')]
    .filter((p) => p.children.length > 0).map((p) => p.id));
}

// Exercise the shared row in the actual stylesheet cascade, without touching any settings.
async function checkInterior(page) {
  const measure = await page.evaluate(() => {
    const row = document.createElement('div');
    row.className = 'sk-row';
    document.querySelector('#settings-modal').append(row);
    const style = getComputedStyle(row);
    const result = [style.paddingInlineStart, style.paddingBlockStart, style.columnGap];
    row.remove();
    return result;
  });
  assert.deepEqual(measure, ['16px', '12px', page.viewportSize().width <= 760 ? '8px' : '12px']);
}

async function runDesktop(browser) {
  const engine = 'chromium';
  const out = { engine, viewports: [], alignment: [] };
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1100, height: 800 }]) {
    const { context, page } = await openFixture(browser, viewport);
    const panels = await staticPanelIds(page);
    assert.ok(panels.includes('settings-panel-shortcuts'), 'shortcuts panel has static markup');
    const rows = [];
    for (const { skin, theme } of SKINS) {
      await showPanel(page, { panel: 'settings-panel-shortcuts', skin, theme, mobile: false });
      const m = await measureShortcuts(page);
      rows.push({ skin, theme, ...m });
      if (EVIDENCE && viewport.width === 1440) await page.screenshot({ path: path.join(EVIDENCE, `${engine}-${skin}-desktop-shortcuts.png`) });
      assert.equal(m.mobileClass, false, 'desktop layout');
      assert.ok(Math.abs(m.titleLeft - m.cardLeft) <= 1, `${engine} ${viewport.width} ${skin}: title ${m.titleLeft} and Known Shortcuts content ${m.cardLeft} share one left edge (toolbar padding ${m.toolbarPaddingLeft}, main ${m.mainClientWidth}px)`);
      assert.ok(m.toolbarActionsRight <= m.toolbarWidth, `${engine} ${viewport.width} ${skin}: toolbar actions stay inside the toolbar`);
      assert.equal(m.titleFontSize, '23px', `${skin}: title size unchanged`);
    }
    out.viewports.push({ width: viewport.width, height: viewport.height, skins: rows });
    if (viewport.width === 1440) {
      // Every static panel's title sits on its own content column, in every skin.
      for (const { skin, theme } of SKINS) {
        for (const panel of panels) {
          await showPanel(page, { panel, skin, theme, mobile: false });
          const a = await measureAlignment(page);
          if (a.contentLeft === null) continue;
          out.alignment.push({ skin, ...a });
          assert.ok(Math.abs(a.titleLeft - a.contentLeft) <= 1, `${engine} ${skin} ${panel}: title ${a.titleLeft} and content ${a.contentLeft} share one left edge (column ${a.column})`);
        }
      }
      log(`desktop alignment: ${out.alignment.length} panel/skin pairs on one edge`);
      await showPanel(page, { panel: 'settings-panel-shortcuts', skin: 'p1', theme: 'dark', mobile: false });
      out.search = await runFilterSequence(page);
      for (const [step, [query, expected]] of out.search.map((s, i) => [s, FILTER_SEQUENCE[i]])) {
        assert.equal(step.visible, expected, `${engine} desktop search "${query}" shows ${expected} entries (got ${step.visible}; hidden: ${step.hiddenIds.join(', ')})`);
        assert.equal(step.total, 14, `${engine} desktop: 14 navigation entries`);
        if (query === 'brain') assert.deepEqual(step.shownIds, ['settings-tab-brain']);
        if (expected > 0) assert.equal(step.firstVisibleHeight, 32, 'visible desktop row keeps its 32px height');
      }
      log(`desktop search ${out.search.map((s) => s.visible).join(' -> ')}`);
    }
    await context.close();
  }
  out.passed = true;
  results.runs.push(out);
  save(`settings-rhythm-${engine}-desktop.json`, out);
  log(`${engine} desktop passed (1440 and 1100px, ${SKINS.length} skins)`);
}

async function runPhone(browser) {
  const engine = browser.browserType().name();
  const out = { engine, viewport: '390x844', skins: [] };
  const { context, page } = await openFixture(browser, { width: 390, height: 844 });
  for (const { skin, theme } of SKINS) {
    await showPanel(page, { panel: 'settings-panel-shortcuts', skin, theme, mobile: true });
    const m = await measureShortcuts(page);
    out.skins.push({ skin, theme, ...m });
    if (EVIDENCE) await page.screenshot({ path: path.join(EVIDENCE, `${engine}-${skin}-phone-shortcuts.png`) });
    assert.equal(m.mobileClass, true, 'phone layout');
    assert.ok(m.mainScrollWidth <= m.mainClientWidth, `${engine} ${skin}: no horizontal overflow (${m.mainScrollWidth} > ${m.mainClientWidth})`);
    // Known Shortcuts and the site picker end inside the scroller with the same gutter on both sides.
    const rightGutter = m.mainClientWidth - m.knownShortcutsRight;
    assert.ok(Math.abs(rightGutter - m.cardLeft) <= 1, `${engine} ${skin}: Known Shortcuts gutters match (left ${m.cardLeft}, right ${rightGutter}, scroller ${m.mainClientWidth}px)`);
    assert.ok(m.pickerRight <= m.mainClientWidth - m.cardLeft + 1, `${engine} ${skin}: site picker inside the card gutter (right ${m.pickerRight})`);
    assert.equal(m.tabstripDisplay, 'flex', `${skin}: mobile tab strip keeps its flex row`);
    assert.equal(m.tabstripOverflowX, 'auto', `${skin}: mobile tab strip scrolls sideways`);
    assert.equal(m.sidebarMaxHeight, '230px', `${skin}: mobile sticky nav keeps its 230px height cap`);
  }
  await showPanel(page, { panel: 'settings-panel-shortcuts', skin: 'p1', theme: 'dark', mobile: true });
  out.search = await runFilterSequence(page);
  for (const [step, [query, expected]] of out.search.map((s, i) => [s, FILTER_SEQUENCE[i]])) {
    if (query === 'brain') assert.deepEqual(step.shownIds, ['settings-tab-brain']);
    assert.equal(step.visible, expected, `${engine} phone search "${query}" shows ${expected} entries (got ${step.visible})`);
  }
  log(`phone search ${out.search.map((s) => s.visible).join(' -> ')}`);
  out.passed = true;
  await context.close();
  results.runs.push(out);
  save(`settings-rhythm-${engine}-phone.json`, out);
  log(`${engine} phone passed (390px, ${SKINS.length} skins)`);
}

const chromiumBrowser = await chromium.launch();
try {
  await runDesktop(chromiumBrowser);
  await runPhone(chromiumBrowser);
} finally {
  await chromiumBrowser.close();
}
if (WEBKIT) {
  // Explicit WebKit pass (npm run test:settings-rhythm:webkit). A missing browser is an error, never a skip.
  let webkitBrowser;
  try {
    webkitBrowser = await webkit.launch();
  } catch (error) {
    throw new Error(`WebKit is not installed. Run: npx playwright install --with-deps webkit (${error.message.split('\n')[0]})`);
  }
  try {
    await runPhone(webkitBrowser);
  } finally {
    await webkitBrowser.close();
  }
}
save('settings-rhythm-summary.json', { ...results, passed: results.runs.every((r) => r.passed) });
log('all checks passed');
