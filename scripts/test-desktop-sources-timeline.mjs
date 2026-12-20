// Desktop Sources Timeline: an expanded child run must not overlap its own
// summary (the 2-line assignment clamp used to spill over the details), the
// outcome must keep line breaks and render light markdown, and the floating
// panel must use the available height instead of a 520px cap.
// Run: node scripts/test-desktop-sources-timeline.mjs [--shot <png>]
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web-ui', 'src');
const shotArg = process.argv.indexOf('--shot');
const shot = shotArg > 0 ? process.argv[shotArg + 1] : '';
const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' };

const assignment = 'Read-only Tier 1 scoped review of exact fe0807234 in C:\\Users\\rafel\\promsrc-pr\\silent-gateway-workers. Inspect diff against origin/main. Windows PR preview startup must not open console windows for background workers.';
const outcome = '**Verdict: Approve.** One Medium follow-up that does not block the merge.\n\nI reviewed exact `fe0807234` against `origin/main`.\n\n**What the diff does:** 4 files, +21 lines.\n- **New `background-worker-options.ts`:** exports `{ windowsHide: true }`.\n- **Both worker launchers use it.**';

const page = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/styles/desktop-sources-dock.css">
<style>
  :root{--text:#e8e6e3;--muted:#a19d97;--line:#34322f;--panel:#1d1c1a;--panel-2:#252421;--bg:#141312;--t-text-2:#cfccc7;--t-border-strong:#4a4743;--t-accent:#d97757;--t-accent-soft:rgba(217,119,87,.15);--t-ok:#4ade80;--t-err:#f87171;--t-info:#7aa2f7;--warn:#e0af68}
  html,body{margin:0;height:100%;background:#141312;color:var(--text)}
  .workspace{position:relative;height:100vh}
  #right-panel{display:flex;flex-direction:column}
</style></head><body>
<div class="workspace"><aside id="right-panel" class="open">
  <div id="right-panel-topbar"><span class="source-panel-heading">Sources</span></div>
  <div class="source-panel-shell" id="source-panel-shell"><div id="source-panel-body"></div></div>
</aside></div>
<script type="module">
  import { createDesktopSourcesRenderers } from '/components/desktop-sources-renderers.js';
  const t0 = Date.parse('2026-11-28T23:37:00Z');
  const run = { key: 'work:background:bg_1', type: 'work', title: 'Iris', displayPath: 'background • bg_1', status: 'completed',
    updatedAt: t0 + 240000, workType: 'background', workId: 'bg_1', startedAt: t0 + 60000, provider: 'anthropic',
    model: 'claude-opus-5-5', effort: 'medium', agentName: 'Iris', assignment: ${JSON.stringify(assignment)},
    taskTitle: 'worker-console-review', preview: ${JSON.stringify(outcome)} };
  const r = createDesktopSourcesRenderers({
    sourcePanelState: { surface: 'chat', timelineFilter: 'All', codingContext: null },
    SOURCE_PANEL_SURFACE: { SUBAGENT_CHAT: 'subagent' },
    sourcePanelActiveSessionId: () => 's1', sourcePanelWorkItems: () => [run], sourcePanelMatchesItem: () => true,
    sourcePanelTimestamp: (v) => Number(v) || Date.parse(v) || 0,
    getChatSessionById: () => ({ title: 'Fix PR Preview Worker Terminal Popups', history: [{ role: 'user', text: 'All of these terminals randomly popping up', timestamp: t0 }] }),
    sourcePanelWorkspaceRoot: () => '', chatResourceTitle: (x) => x.title, chatResourceUrl: () => '', sourcePanelResourceMeta: () => '',
    sourcePanelSnapshot: () => null, runListState: () => 'ready', encodeInlineJsString: (s) => JSON.stringify(String(s)).replace(/"/g, '&quot;'),
    sourcePanelRemoteReviewMarkup: () => '',
  });
  const d = r.panelModel({ recent: [], edits: [], outputs: [], workspaceFiles: [], inputs: [], processes: [], environment: [], browserItems: [] });
  document.getElementById('source-panel-body').innerHTML = r.renderSourcePanelTimeline(d);
  const peek = document.createElement('div');
  peek.innerHTML = r.renderSourcesPeek(d);
  window.peekControls = [...peek.querySelectorAll('button[aria-label]')].map(b => b.getAttribute('aria-label')).slice(0, 2);
  window.__ready = true;
</script></body></html>`;

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); return; }
  const file = path.join(root, url);
  if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const browser = await chromium.launch();
try {
  const tab = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  tab.on('pageerror', (e) => errors.push(String(e)));
  await tab.goto(`http://127.0.0.1:${server.address().port}/`);
  await tab.waitForFunction(() => window.__ready === true, null, { timeout: 10000 });
  assert.deepEqual(await tab.evaluate(() => window.peekControls), ['Open Sources', 'Close minimized sources']);
  assert.deepEqual(errors, []);

  // Collapsed: the clamp stays inside its own box.
  const collapsed = await tab.evaluate(() => {
    const a = document.querySelector('.dock-agent > summary .run-assignment');
    return { overflow: getComputedStyle(a).overflow, clipped: a.scrollHeight > a.clientHeight };
  });
  assert.equal(collapsed.overflow, 'hidden', 'summary assignment clamp must clip, not spill');

  await tab.click('.dock-agent > summary');
  const open = await tab.evaluate(() => {
    const summary = document.querySelector('.dock-agent > summary');
    const clamp = summary.querySelector('.run-assignment');
    const x = document.querySelector('.dock-agent > .x');
    const blocks = [...x.querySelectorAll('.run-detail')];
    const rects = blocks.map((b) => b.getBoundingClientRect());
    const outcome = blocks[1]?.querySelector('.rich');
    const panel = document.getElementById('right-panel');
    return {
      clampHidden: getComputedStyle(clamp).display === 'none',
      summaryBottom: summary.getBoundingClientRect().bottom,
      xTop: x.getBoundingClientRect().top,
      blocksStacked: rects.length === 2 && rects[0].bottom <= rects[1].top,
      headings: blocks.map((b) => b.querySelector('h4').textContent),
      outcomeBold: outcome?.querySelectorAll('b').length || 0,
      outcomeCode: outcome?.querySelectorAll('code').length || 0,
      outcomeText: outcome?.textContent || '',
      whiteSpace: outcome ? getComputedStyle(outcome).whiteSpace : '',
    };
  });
  // A long thread must use the available height (viewport 1000px) instead of the old 520px cap.
  const grown = await tab.evaluate(() => {
    const body = document.getElementById('source-panel-body');
    const filler = document.createElement('div');
    filler.style.height = '2400px';
    body.appendChild(filler);
    const h = document.getElementById('right-panel').getBoundingClientRect().height;
    filler.remove();
    return h;
  });
  open.maxHeight = grown;
  assert.ok(open.clampHidden, 'expanded run hides the duplicate clamped assignment');
  assert.ok(open.xTop >= open.summaryBottom, `details start below the summary (${open.xTop} >= ${open.summaryBottom})`);
  assert.ok(open.blocksStacked, 'Assignment and Outcome blocks do not overlap');
  assert.deepEqual(open.headings, ['Assignment · worker-console-review', 'Outcome']);
  assert.ok(open.outcomeBold >= 3, 'markdown bold renders as <b>');
  assert.ok(open.outcomeCode >= 3, 'inline code renders as <code>');
  assert.ok(!open.outcomeText.includes('**'), 'no raw markdown asterisks');
  assert.match(open.outcomeText, /\n• /, 'bullets keep their own lines');
  assert.equal(open.whiteSpace, 'pre-line');
  assert.ok(open.maxHeight >= 800 && open.maxHeight <= 880, `floating panel grows past the old 520px cap, up to 880px (got ${open.maxHeight})`);
  if (shot) {
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    await tab.locator('#right-panel').screenshot({ path: shot });
  }
  console.log('desktop sources timeline: no overlap, markdown outcome, taller panel ok');
} finally {
  await browser.close();
  server.close();
}
