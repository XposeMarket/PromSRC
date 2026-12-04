// Creation dialog contract (Dec 2026 creation QA, build 405a44dd4).
// Real desktop markup (index.html, scripts stripped) + the real desktop-entry.css cascade + the
// real creation modules (bot-create.js, team-prom-bot-flow.js, TeamsPage.js create functions),
// measured in a dark, a light and a palette theme through the canonical theme engine.
//   1. New Bot, Convert to Team and New Team share one shape: 14px card, 8px fields/buttons,
//      32px single-line controls, padding/gaps on the 4/8/12/16/24 scale.
//      Before: Bot card 18 / fields 10 / buttons 9 / input padding 9px 11px; Convert card 16 /
//      inputs 9; Team emoji 39px beside a 33px name, 31px actions.
//   2. Restraint: the Bot title has no explainer paragraph or file-policy note (107 words
//      before); the Convert explainer is one short line (33 words before).
//   3. New Team is create-only by default. The manager kickoff is an explicit opt-in, reset
//      on every open; when chosen it keeps the original 30s delay. No request leaves the page:
//      api() is a recording stub.
//   4. The mobile idle/gray badge takes its tint from --pm-text-soft, not rgba(80,60,40,.08).
// Old-code check: RHYTHM_REF=405a44dd4 node scripts/test-creation-dialog-rhythm.mjs must FAIL.
// Screenshots: CREATION_SHOTS=<dir> writes one PNG per dialog per theme.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const WEB_UI = path.resolve('web-ui');
const REF = process.env.RHYTHM_REF || '';
const SHOTS = process.env.CREATION_SHOTS || '';
const OWNED = new Set(['index.html', 'src/bot-create.js', 'src/team-prom-bot-flow.js', 'src/pages/TeamsPage.js', 'src/styles/mobile.css']);
const readWeb = (rel) => (REF && OWNED.has(rel)
  ? execFileSync('git', ['show', `${REF}:web-ui/${rel}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  : fs.readFileSync(path.join(WEB_UI, rel), 'utf8'));
const near = (a, b, msg, tol = 0.6) => assert.ok(Math.abs(a - b) <= tol, `${msg} (${a} vs ${b})`);
const SCALE = new Set([0, 4, 8, 12, 16, 24, 32]);
const onScale = (px, msg) => assert.ok(SCALE.has(Math.round(px)), `${msg}: ${px}px is off the 4/8/12/16/24 scale`);

// ── Static: kickoff wiring and the badge token ──────────────────────────────
const teams = readWeb('src/pages/TeamsPage.js');
const flow = readWeb('src/team-prom-bot-flow.js');
const mobileCss = readWeb('src/styles/mobile.css');
assert.doesNotMatch(teams, /kickoffInitialReview:\s*true/, 'New Team must not hardcode a manager kickoff');
assert.match(flow, /kickoffInitialReview: false/, 'Convert to Team stays create-only');
const gray = mobileCss.match(/\.pm-pill\.gray\s*\{([^}]*)\}/);
assert.ok(gray, 'mobile gray pill rule exists');
assert.doesNotMatch(gray[1], /rgba?\(|#[0-9a-f]{3,8}\b/i, `mobile idle badge uses theme tokens, not a literal (${gray[1].trim()})`);
assert.match(gray[1], /var\(--pm-text-soft\)/, 'mobile idle badge tint derives from --pm-text-soft');

const createFns = teams.slice(teams.indexOf('let _allAgentsForTeam = [];'), teams.indexOf('// --- WS Team Events'));
assert.ok(createFns.includes('async function saveCreateTeam'), 'TeamsPage create functions located');
const html = readWeb('index.html').replace(/<script\b[\s\S]*?<\/script>/gi, '');

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('http://creation-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/index.html') return route.fulfill({ contentType: 'text/html', body: html });
    const rel = pathname.replace(/^\/+/, '');
    if (OWNED.has(rel)) return route.fulfill({ contentType: rel.endsWith('.css') ? 'text/css' : 'text/javascript', body: readWeb(rel) });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  // Nothing in this test may reach a backend.
  await page.route('**/api/**', (route) => route.fulfill({ status: 599, body: 'blocked by test' }));
  await page.goto('http://creation-fixture.test/index.html', { waitUntil: 'load' });
  await page.addScriptTag({ url: 'http://creation-fixture.test/src/theme-registry.js' });
  await page.evaluate(async (code) => {
    document.body.classList.remove('pm-mobile-active');
    window.__PROM_SHOULD_BOOT_MOBILE = () => false;
    window.requests = [];
    window.api = async (url, opts = {}) => {
      window.requests.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url === '/api/agents') return { agents: [{ id: 'qa_one', name: 'QA One' }, { id: 'qa_two', name: 'QA Two' }] };
      return { success: true, team: { id: 'team_fixture' } };
    };
    window.escHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    window.refreshTeams = async () => {};
    window.bgtToast = () => {};
    // Bind the stubs lexically: importing the real modules below installs the app's own window.api.
    window.__stubApi = window.api;
    (0, eval)(`(() => { const api = window.__stubApi, escHtml = window.escHtml, refreshTeams = window.refreshTeams, bgtToast = window.bgtToast;\n${code}\nwindow.__team = { openCreateTeamModal, closeCreateTeamModal, saveCreateTeam }; })();`);
    await import('/src/bot-create.js');
    await import('/src/team-prom-bot-flow.js');
    window.getPromBotGroup = () => ({ id: 'g1', title: 'Research Group', memberIds: ['qa_one', 'qa_two'], messages: [] });
  }, createFns);

  // ── 3. Kickoff opt-in, real TeamsPage functions, stubbed api() ─────────────
  const kick = await page.evaluate(async () => {
    const t = window.__team; const box = () => document.getElementById('cteam-kickoff');
    const fill = () => {
      document.getElementById('cteam-name').value = 'Fixture Team';
      document.getElementById('cteam-context').value = 'Fixture goal';
      document.querySelector('#cteam-agents input[type=checkbox]').checked = true;
    };
    const posts = () => window.requests.filter((r) => r.method === 'POST' && r.url === '/api/teams').map((r) => r.body);
    await t.openCreateTeamModal();
    const out = { exists: !!box(), defaultChecked: box()?.checked ?? null };
    fill(); await t.saveCreateTeam();
    await t.openCreateTeamModal(); box().checked = true; t.closeCreateTeamModal();
    await t.openCreateTeamModal(); out.resetAfterReopen = box().checked;
    await t.openCreateTeamModal({ suggestedName: 'Suggested', suggestedContext: 'ctx', candidateAgentIds: ['qa_one'] }); out.resetOnSuggestion = box().checked;
    box().checked = true; fill(); await t.saveCreateTeam();
    out.posts = posts();
    return out;
  });
  assert.ok(kick.exists, 'New Team has a kickoff opt-in control (#cteam-kickoff)');
  assert.equal(kick.defaultChecked, false, 'kickoff opt-in starts unchecked');
  assert.equal(kick.resetAfterReopen, false, 'kickoff opt-in resets when the dialog reopens');
  assert.equal(kick.resetOnSuggestion, false, 'kickoff opt-in resets when opened from a suggestion');
  assert.equal(kick.posts.length, 2, 'two creates were sent to the stub');
  assert.equal(kick.posts[0].kickoffInitialReview, false, 'default create is create-only');
  assert.ok(!('kickoffAfterSeconds' in kick.posts[0]), 'create-only sends no kickoff timing');
  assert.equal(kick.posts[1].kickoffInitialReview, true, 'opt-in sends the kickoff');
  assert.equal(kick.posts[1].kickoffAfterSeconds, 30, 'opt-in keeps the original 30s timing');

  // ── 1, 2. Shape + restraint in every skin family ──────────────────────────
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['gray', 'olympus-day', 'poseidon']) {
    const m = await page.evaluate(async (theme) => {
      window.PROM_APPLY_THEME_ATTRIBUTES(theme);
      const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const px = (v) => parseFloat(v) || 0;
      const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, h: r.height, w: r.width }; };
      const ctl = (el) => { const cs = getComputedStyle(el); return { ...box(el), r: cs.borderTopLeftRadius, padL: px(cs.paddingLeft), font: cs.fontFamily }; };
      const words = (el) => (el.innerText || '').split(/\s+/).filter(Boolean).length;
      const closeAll = () => { window.closeBotCreateModal?.(); window.__team.closeCreateTeamModal(); document.getElementById('prom-bot-convert-team-modal')?.remove(); };
      const out = { skin: document.documentElement.getAttribute('data-skin'), bodyFont: getComputedStyle(document.body).fontFamily };

      closeAll(); window.openBotCreateModal(); document.querySelector('.prom-bot-create-advanced').open = true; await frame();
      const bot = document.querySelector('.prom-bot-create-card'); const bcs = getComputedStyle(bot);
      out.bot = {
        r: bcs.borderTopLeftRadius, pad: px(bcs.paddingLeft), words: words(bot),
        stray: [...bot.querySelectorAll('.prom-bot-create-copy,.prom-bot-create-note,.prom-bot-create-kicker')].length,
        fields: [...bot.querySelectorAll('.prom-bot-create-input,.prom-bot-create-select')].map(ctl),
        areas: [...bot.querySelectorAll('.prom-bot-create-textarea')].map(ctl),
        actions: [...bot.querySelectorAll('.prom-bot-create-action')].map(ctl),
        close: ctl(bot.querySelector('.prom-bot-create-close')),
        gaps: [...bot.querySelectorAll('.prom-bot-create-field')].map((f) => [px(getComputedStyle(f).rowGap), px(getComputedStyle(f).marginTop)]).flat(),
      };
      out.botShot = box(bot);
      if (window.__shot) await window.__shot('bot');

      closeAll(); window.openPromBotGroupTeamConversion('g1'); await frame();
      const conv = document.querySelector('.prom-bot-convert-team-card'); const ccs = getComputedStyle(conv);
      out.conv = {
        r: ccs.borderTopLeftRadius, pad: px(ccs.paddingLeft), explainerWords: words(conv.querySelector('p')),
        inputs: [...conv.querySelectorAll('input')].map(ctl), areas: [...conv.querySelectorAll('textarea')].map(ctl),
        actions: [...conv.querySelectorAll('.prom-bot-convert-team-actions button')].map(ctl),
      };

      closeAll(); await window.__team.openCreateTeamModal(); await frame();
      const team = document.querySelector('#create-team-modal .cteam-card');
      out.team = {
        r: getComputedStyle(team).borderTopLeftRadius,
        emoji: ctl(document.getElementById('cteam-emoji')), name: ctl(document.getElementById('cteam-name')),
        context: ctl(document.getElementById('cteam-context')),
        rows: [...document.querySelectorAll('#cteam-agents label')].map(ctl),
        actions: [...team.querySelectorAll(':scope > div:last-child button')].map(ctl),
        close: ctl(team.querySelector(':scope > div:first-child button')),
        kickoff: box(document.querySelector('label[for="cteam-kickoff"]')),
        bodyGap: px(getComputedStyle(document.getElementById('cteam-context').closest('div').parentElement).rowGap),
        inlineGap: px(getComputedStyle(document.getElementById('cteam-emoji').closest('div').parentElement).columnGap),
      };
      return out;
    }, theme);
    const label = `${theme}`;
    assert.equal(m.skin, theme, `${label}: canonical theme engine applied`);

    assert.equal(m.bot.r, '14px', `${label}: Bot card uses the shell radius`);
    onScale(m.bot.pad, `${label}: Bot card padding`);
    assert.equal(m.bot.stray, 0, `${label}: Bot title has no kicker/explainer/note`);
    assert.ok(m.bot.words <= 60, `${label}: Bot dialog is concise (${m.bot.words} words, was 107)`);
    for (const f of [...m.bot.fields, ...m.bot.areas, ...m.bot.actions, m.bot.close]) assert.equal(f.r, '8px', `${label}: Bot control radius`);
    for (const f of [...m.bot.fields, ...m.bot.actions, m.bot.close]) near(f.h, 32, `${label}: Bot control height`);
    for (const f of [...m.bot.fields, ...m.bot.areas]) assert.equal(f.padL, 12, `${label}: Bot field inset`);
    for (const g of m.bot.gaps) onScale(g, `${label}: Bot field spacing`);
    const lefts = new Set(m.bot.fields.concat(m.bot.areas).map((f) => Math.round(f.left)));
    assert.equal(lefts.size, 1, `${label}: Bot fields share one left edge (${[...lefts]})`);

    assert.equal(m.conv.r, '14px', `${label}: Convert card uses the shell radius`);
    onScale(m.conv.pad, `${label}: Convert card padding`);
    assert.ok(m.conv.explainerWords <= 16, `${label}: Convert explainer is one short line (${m.conv.explainerWords} words, was 33)`);
    for (const f of [...m.conv.inputs, ...m.conv.areas, ...m.conv.actions]) assert.equal(f.r, '8px', `${label}: Convert control radius`);
    for (const f of [...m.conv.inputs, ...m.conv.actions]) near(f.h, 32, `${label}: Convert control height`);

    assert.equal(m.team.r, '14px', `${label}: New Team card uses the shell radius`);
    near(m.team.emoji.h, m.team.name.h, `${label}: Team emoji and name are the same height`);
    near(m.team.emoji.top, m.team.name.top, `${label}: Team emoji and name share a top edge`);
    near(m.team.name.h, 32, `${label}: Team name height`);
    for (const f of [m.team.emoji, m.team.name, m.team.context, ...m.team.rows, ...m.team.actions, m.team.close]) assert.equal(f.r, '8px', `${label}: Team control radius`);
    for (const f of [...m.team.rows, ...m.team.actions, m.team.close]) near(f.h, 32, `${label}: Team row/action height`);
    near(m.team.name.left, m.team.emoji.left + m.team.emoji.w + 12, `${label}: Team emoji/name 12px gap`);
    near(m.team.context.left, m.team.emoji.left, `${label}: Team fields share one left edge`);
    onScale(m.team.bodyGap, `${label}: Team group gap`);
    onScale(m.team.inlineGap, `${label}: Team inline gap`);
    assert.ok(m.team.kickoff.h >= 32, `${label}: kickoff opt-in has a 32px hit row`);

    for (const f of [...m.bot.fields, ...m.conv.inputs, m.team.name]) assert.equal(f.font, m.bodyFont, `${label}: controls inherit the theme font`);

    if (SHOTS) {
      for (const [name, open] of [['bot', 'bot'], ['convert', 'conv'], ['team', 'team']]) {
        await page.evaluate(async (which) => {
          window.closeBotCreateModal?.(); window.__team.closeCreateTeamModal(); document.getElementById('prom-bot-convert-team-modal')?.remove();
          if (which === 'bot') window.openBotCreateModal();
          if (which === 'conv') window.openPromBotGroupTeamConversion('g1');
          if (which === 'team') await window.__team.openCreateTeamModal();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, open);
        await page.screenshot({ path: path.join(SHOTS, `${name}-${theme}${REF ? '-before' : ''}.png`) });
      }
    }
  }
  assert.equal(await page.evaluate(() => window.requests.filter((r) => r.url !== '/api/agents' && r.url !== '/api/teams').length), 0, 'no unexpected api calls');

  // ── 4. Mobile gray badge renders from the token in two tones ──────────────
  const mp = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mp.route('http://mobile-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const rel = pathname.replace(/^\/+/, '');
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>m</title>' });
    if (OWNED.has(rel)) return route.fulfill({ contentType: 'text/css', body: readWeb(rel) });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await mp.goto('http://mobile-fixture.test/fixture.html');
  await mp.setContent('<!doctype html><link rel="stylesheet" href="http://mobile-fixture.test/src/styles/theme-tokens.css"><link rel="stylesheet" href="http://mobile-fixture.test/src/styles/mobile.css"><body class="pm-mobile-active"><span class="pm-pill gray" id="idle">idle</span></body>');
  await mp.waitForFunction(() => [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
  const badge = await mp.evaluate(() => {
    const out = {};
    for (const tone of ['dark', 'light']) {
      document.documentElement.setAttribute('data-theme', tone);
      const cs = getComputedStyle(document.getElementById('idle'));
      out[tone] = { bg: cs.backgroundColor, fg: cs.color };
    }
    return out;
  });
  for (const tone of ['dark', 'light']) assert.doesNotMatch(badge[tone].bg, /^rgba\(80, 60, 40/, `mobile idle badge (${tone}) no longer paints the fixed brown literal (${badge[tone].bg})`);
  console.log(`creation dialogs: shell/item radii, 32px controls, scale spacing, concise copy in gray, olympus-day, poseidon; New Team kickoff opt-in (default off, reset on open, 30s when chosen); mobile idle badge tokenized: OK${REF ? ` [ref ${REF}]` : ''}`);
} finally {
  await browser.close();
}
