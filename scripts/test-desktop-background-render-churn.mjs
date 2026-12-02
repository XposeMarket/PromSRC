// Background work must not re-render surfaces nobody is looking at.
// Dec 1 2026 live profile (six working threads, Electron): a hidden subagent chat
// re-rendered its whole board (history + composer) on every stream frame of a
// background agent run, which also re-mounted the canonical composer. Those were the
// 240-570 ms main-thread stalls behind typing, scrolling and popover lag. Sidebar and
// Tasks refreshes also ran once per event.
// Real Chromium, real desktop shell and page modules; gateway and WS are stubbed.
// BG_CHURN_UI=<path to another web-ui> runs the same checks against older code.
// BG_CHURN_SHOTS=<dir> also saves screenshots of the caught-up agent chat.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

const ORIGIN = 'http://localhost:47283';
const web = path.resolve(process.env.BG_CHURN_UI || 'web-ui');
const purifyFile = path.join(path.dirname(createRequire(import.meta.url).resolve('dompurify')), 'purify.min.js');
const agent = { id: 'steward', name: 'Steward', model: 'fixture' };
const shots = process.env.BG_CHURN_SHOTS ? path.resolve(process.env.BG_CHURN_SHOTS) : '';
if (shots) fs.mkdirSync(shots, { recursive: true });

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let socket = null;
  let bgTaskLists = 0;
  await page.routeWebSocket('**/*', (ws) => { socket = ws; ws.onMessage(() => {}); });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (route.request().isNavigationRequest() && route.request().frame().parentFrame()) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    }
    const p = url.pathname;
    if (p.endsWith('/vendor/dompurify/purify.min.js')) return route.fulfill({ path: purifyFile });
    if (p.startsWith('/api/')) {
      const data = { success: true, authenticated: true, accountRequired: false, nextStep: 'done', modelConnected: true, tasks: [], sessions: [], projects: [], items: [], runs: [], messages: [], supervisions: [] };
      if (p === '/api/agents') data.agents = [agent];
      if (p === '/api/bg-tasks' && url.searchParams.has('finished')) bgTaskLists += 1;
      return route.fulfill({ json: data });
    }
    const file = path.resolve(web, '.' + (p === '/' ? '/index.html' : p));
    if (file.startsWith(web + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });

  await page.goto(ORIGIN + '/?desktop=1', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !document.body.classList.contains('auth-pending') && typeof window.setMode === 'function', null, { timeout: 15000 });
  for (let i = 0; i < 200 && !socket; i += 1) await page.waitForTimeout(50);
  assert.ok(socket, 'desktop shell must open its WS');

  await page.evaluate(async (id) => {
    await window.setMode('subagents');
    await import('/src/pages/SubagentsPage.js');
    await window.refreshSubagents();
    await window.openSubagentDetail(id);
    await window.switchSubagentTab('chat', id);
  }, agent.id);
  await page.locator('#subagent-chat-messages').waitFor({ state: 'visible', timeout: 10000 });
  await page.evaluate(() => {
    const body = document.getElementById('subagent-board-body');
    window.__boardRenders = 0;
    // renderSubagentBoard replaces the board body's children; count those resets.
    new MutationObserver((records) => {
      for (const record of records) if (record.target === body && record.addedNodes.length) window.__boardRenders += 1;
    }).observe(body, { childList: true });
  });

  let seq = 0;
  const frame = (text) => socket.send(JSON.stringify({ type: 'subagent_chat_stream_event', agentId: agent.id, event: 'token', data: { text }, seq: ++seq, streamId: 'run-1', at: Date.now() }));
  const burst = async (label) => { for (let i = 0; i < 40; i += 1) { frame(` ${label}-${i}`); await page.waitForTimeout(10); } };
  const renders = () => page.evaluate(() => window.__boardRenders);
  const resetRenders = () => page.evaluate(() => { window.__boardRenders = 0; });
  const chatIncludes = (text) => page.waitForFunction((t) => document.getElementById('subagent-chat-messages')?.innerText.includes(t), text, { timeout: 5000 });

  // 1. Visible board: frames coalesce to the adaptive stream cadence, last text lands.
  await resetRenders();
  await burst('visible');
  await chatIncludes('visible-39');
  const visibleRenders = await renders();
  assert.ok(visibleRenders >= 1 && visibleRenders <= 12, `visible board should coalesce 40 frames into a few renders, got ${visibleRenders}`);

  // 2. Hidden board (back in main chat, agent chat still selected): no renders at all.
  await page.evaluate(() => window.setMode('chat'));
  await page.waitForFunction(() => !document.getElementById('subagent-board-body')?.getClientRects().length, null, { timeout: 5000 });
  await resetRenders();
  await burst('hidden');
  await page.waitForTimeout(800);
  const hiddenRenders = await renders();
  assert.equal(hiddenRenders, 0, `hidden board must not render per background stream frame, got ${hiddenRenders}`);

  // 3. Coming back the way users do (Subagents resets to the grid, then the agent's
  //    chat is reopened) shows the text that streamed while it was hidden.
  await page.evaluate(async (id) => {
    await window.setMode('subagents');
    await window.openSubagentDetail(id);
    await window.switchSubagentTab('chat', id);
  }, agent.id);
  await chatIncludes('hidden-39');
  if (shots) await page.screenshot({ path: path.join(shots, 'agent-chat-after-hidden-stream.png') });

  // 4. A board hidden by its container (no mode change) defers too, then catches up
  //    in the first frames after it is shown again, with a single render.
  await page.evaluate(() => { document.getElementById('subagent-board').style.display = 'none'; });
  await page.waitForFunction(() => !document.getElementById('subagent-board-body')?.getClientRects().length, null, { timeout: 5000 });
  await resetRenders();
  await burst('css');
  await page.waitForTimeout(600);
  assert.equal(await renders(), 0, 'board hidden by its container must not render per frame');
  const caughtUp = await page.evaluate(() => {
    document.getElementById('subagent-board').style.display = '';
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(
      !!document.getElementById('subagent-chat-messages')?.innerText.includes('css-39'),
    ))));
  });
  const shownRenders = await renders();
  assert.ok(caughtUp, 'shown board must show the latest streamed text within two frames');
  assert.equal(shownRenders, 1, `shown board should catch up with exactly one render, got ${shownRenders}`);
  if (shots) await page.screenshot({ path: path.join(shots, 'agent-chat-shown-again.png') });

  // 5. Sidebar refresh requests coalesce (one per frame, at most ~4/s).
  const sidebarRuns = await page.evaluate(async () => {
    const original = window.renderSessionsList;
    let n = 0;
    window.renderSessionsList = function patched(...args) { n += 1; return original?.apply(this, args); };
    try {
      for (let i = 0; i < 30; i += 1) {
        window.scheduleSessionListRefresh();
        await new Promise((r) => setTimeout(r, 12));
      }
      await new Promise((r) => setTimeout(r, 450));
    } finally {
      window.renderSessionsList = original;
    }
    return n;
  });
  assert.ok(sidebarRuns >= 1 && sidebarRuns <= 5, `30 sidebar refresh requests should coalesce, got ${sidebarRuns} renders`);

  // 6. Task events on the Tasks page coalesce into one board refresh.
  await page.evaluate(() => window.setMode('bgtasks'));
  await page.locator('#bgtasks-view').waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(900);
  const listsBefore = bgTaskLists;
  for (let i = 0; i < 20; i += 1) {
    socket.send(JSON.stringify({ type: 'task_tool_call', taskId: 'task-1' }));
    await page.waitForTimeout(10);
  }
  await page.waitForTimeout(1200);
  const taskRefreshes = bgTaskLists - listsBefore;
  assert.ok(taskRefreshes >= 1 && taskRefreshes <= 2, `20 task events should coalesce into 1-2 board refreshes, got ${taskRefreshes}`);

  assert.deepEqual(errors, []);
  console.log(`PASS background render churn: visible subagent board ${visibleRenders} renders/40 frames; hidden 0/40; shown ${shownRenders}; sidebar ${sidebarRuns}/30 requests; Tasks ${taskRefreshes} refreshes/20 events`);
} finally {
  await browser.close();
}
