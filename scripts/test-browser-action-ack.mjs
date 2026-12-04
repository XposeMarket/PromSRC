// Production-path regressions for observe:'none' settle-wait removal in src/gateway/browser-tools.ts.
// Calls the real exported commands (browserDrag, browserVisionClick, browserUploadFile,
// browserVisionType, browserType) against a disposable local Chromium (Playwright temp profile,
// no user profile). Asserts: no-wait only for explicit observe:'none' on the managed CDP lane;
// observed and paired-extension calls keep their settle waits; targets and typed payloads are unchanged.
// Usage: node --import tsx scripts/test-browser-action-ack.mjs
//   Optional: PROM_TEST_CHROME_PATH=<chrome executable> to use an installed Chrome instead of bundled Chromium.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import os from 'node:os';

const require = createRequire(import.meta.url);
// Isolate product state (sessions, workspace, uploads) from the real app before any product module loads.
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ack-'));
process.env.PROMETHEUS_DATA_DIR = path.join(isolatedRoot, 'data');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(isolatedRoot, 'workspace');
const tools = require('../src/gateway/browser-tools.ts');
const { chromium } = require('playwright');
// browser-tools.ts resolves state through the same CJS cache under tsx; an ESM import here
// would create a second, empty sessions Map.
const { sessions } = require('../src/gateway/browser/state.ts');

const RUNS = 3;
const PAYLOAD = 'Hello, World 42!';
// Uploads must live under the configured browser workspace (ensureBrowserWorkspacePath guard).
const { browserWorkspaceRoot } = require('../src/gateway/browser/snapshot-format.ts');
const UPLOAD_DIR = path.join(browserWorkspaceRoot(), `.ack-test-${process.pid}`);
const UPLOAD_PATH = path.join(UPLOAD_DIR, 'ack-test-upload.txt');

const FIXTURE = `<!doctype html><html><body style="margin:0">
<input id="file" type="file" style="position:absolute;left:0;top:300px">
<div id="drag" style="position:absolute;left:20px;top:20px;width:200px;height:100px;background:#eee"></div>
<div id="target" style="position:absolute;left:300px;top:20px;width:200px;height:100px;background:#ddd"></div>
<input id="text" style="position:absolute;left:20px;top:200px;width:400px;height:30px">
<script>
  window.__log = [];
  const rec = (o) => window.__log.push(Object.assign({ t: performance.now() }, o));
  addEventListener('mousedown', (e) => rec({ type: 'mousedown', x: e.clientX, y: e.clientY }), true);
  addEventListener('mouseup', (e) => rec({ type: 'mouseup', x: e.clientX, y: e.clientY }), true);
  addEventListener('click', (e) => rec({ type: 'click', x: e.clientX, y: e.clientY }), true);
  document.getElementById('text').addEventListener('keydown', (e) => rec({ type: 'keydown', key: e.key }));
  document.getElementById('file').addEventListener('change', (e) => rec({ type: 'change', names: [...e.target.files].map((f) => f.name) }));
</script></body></html>`;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// Strip timestamps so event sequences can be compared for target/payload equality.
const shape = (events) => events.map(({ t, ...rest }) => rest);
const keyText = (events) => events.filter((e) => e.type === 'keydown').map((e) => e.key).join('');

// Each run gets a fresh page so event logs never carry state from a previous command.
// act(page, sessionId, observe) must call exactly one production command.
async function scenario(context, { transport, observe, act }) {
  const samples = [];
  let last = null;
  for (let i = 0; i < RUNS; i++) {
    const page = await context.newPage();
    try {
      await page.setContent(FIXTURE);
      const sessionId = `ack-${transport}-${observe}-${i}`;
      sessions.set(sessionId, { sessionId, page, transport, lastSnapshot: '', lastSnapshotAt: 0 });
      const t0 = performance.now();
      let out;
      try {
        out = await act(page, sessionId, observe);
      } finally {
        samples.push(performance.now() - t0);
        sessions.delete(sessionId);
      }
      last = {
        out,
        events: await page.evaluate(() => window.__log.slice()),
        value: await page.inputValue('#text').catch(() => null),
      };
    } finally {
      await page.close();
    }
  }
  return { medianMs: median(samples), samples: samples.map((ms) => Math.round(ms)), ...last };
}

const report = [];
function record(label, result) {
  report.push({ label, medianMs: Math.round(result.medianMs), samples: result.samples });
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PROM_TEST_CHROME_PATH || undefined,
});
try {
  const context = await browser.newContext({ viewport: { width: 800, height: 400 } });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(UPLOAD_PATH, 'ack-test');

  // ---- browser_drag: 700ms settle skipped only for observe:'none' on CDP ----
  const drag = (observe, transport = 'cdp') => scenario(context, {
    transport,
    observe,
    act: (_p, id, obs) => tools.browserDrag(id, { from_x: 120, from_y: 70, to_x: 400, to_y: 70, observe: obs }),
  });
  const dragNone = await drag('none');
  const dragCompact = await drag('compact');
  const dragExt = await drag('none', 'extension');
  assert.match(dragNone.out, /^Dragged from/, `drag none ack: ${dragNone.out}`);
  assert.deepEqual(shape(dragNone.events), shape(dragCompact.events), 'drag target/payload must match observed path');
  assert.deepEqual(
    shape(dragNone.events).filter((e) => e.type === 'mousedown' || e.type === 'mouseup'),
    [{ type: 'mousedown', x: 120, y: 70 }, { type: 'mouseup', x: 400, y: 70 }],
  );
  assert.ok(dragNone.medianMs < 400, `drag observe:none should skip 700ms settle, got ${dragNone.medianMs}ms`);
  assert.ok(dragCompact.medianMs >= 690, `drag observed path must keep 700ms settle, got ${dragCompact.medianMs}ms`);
  assert.ok(dragExt.medianMs >= 690, `drag extension lane must keep settle, got ${dragExt.medianMs}ms`);
  record('drag observe:none (cdp)', dragNone);
  record('drag observe:compact (cdp)', dragCompact);
  record('drag observe:none (extension)', dragExt);

  // ---- browser_vision_click: 600ms settle skipped only for observe:'none' on CDP ----
  const click = (observe, transport = 'cdp') => scenario(context, {
    transport,
    observe,
    act: (_p, id, obs) => tools.browserVisionClick(id, 150, 60, 'left', { observe: obs }),
  });
  const clickNone = await click('none');
  const clickCompact = await click('compact');
  const clickExt = await click('none', 'extension');
  assert.match(clickNone.out, /Vision-clicked \(150, 60\)/, `click none ack: ${clickNone.out}`);
  assert.deepEqual(shape(clickNone.events), shape(clickCompact.events), 'visionClick target must match observed path');
  assert.ok(
    clickNone.events.some((e) => e.type === 'click' && e.x === 150 && e.y === 60),
    `visionClick target not received: ${JSON.stringify(shape(clickNone.events))} out=${clickNone.out}`,
  );
  assert.ok(clickNone.medianMs < 350, `visionClick observe:none should skip 600ms settle, got ${clickNone.medianMs}ms`);
  assert.ok(clickCompact.medianMs >= 590, `visionClick observed path must keep settle, got ${clickCompact.medianMs}ms`);
  assert.ok(clickExt.medianMs >= 590, `visionClick extension lane must keep settle, got ${clickExt.medianMs}ms`);
  record('visionClick observe:none (cdp)', clickNone);
  record('visionClick observe:compact (cdp)', clickCompact);
  record('visionClick observe:none (extension)', clickExt);

  // ---- browser_upload_file: 700ms settle skipped only for observe:'none' on CDP ----
  const upload = (observe, transport = 'cdp') => scenario(context, {
    transport,
    observe,
    act: (_p, id, obs) => tools.browserUploadFile(id, { selector: '#file', file_path: UPLOAD_PATH, observe: obs }),
  });
  const uploadNone = await upload('none');
  const uploadCompact = await upload('compact');
  const uploadExt = await upload('none', 'extension');
  assert.match(uploadNone.out, /Uploaded 1 file\(s\)/, `upload none ack: ${uploadNone.out}`);
  assert.deepEqual(
    shape(uploadNone.events).filter((e) => e.type === 'change'),
    [{ type: 'change', names: [path.basename(UPLOAD_PATH)] }],
  );
  assert.deepEqual(shape(uploadNone.events), shape(uploadCompact.events), 'upload payload must match observed path');
  assert.ok(uploadNone.medianMs < 450, `upload observe:none should skip 700ms settle, got ${uploadNone.medianMs}ms`);
  assert.ok(uploadCompact.medianMs >= 690, `upload observed path must keep settle, got ${uploadCompact.medianMs}ms`);
  assert.ok(uploadExt.medianMs >= 690, `upload extension lane must keep settle, got ${uploadExt.medianMs}ms`);
  record('upload observe:none (cdp)', uploadNone);
  record('upload observe:compact (cdp)', uploadCompact);
  record('upload observe:none (extension)', uploadExt);

  // ---- browser_vision_type: focus click + real keystrokes kept; per-key pacing and settle skipped on CDP none ----
  const visionType = (observe, transport = 'cdp') => scenario(context, {
    transport,
    observe,
    act: (_p, id, obs) => tools.browserVisionType(id, 150, 210, PAYLOAD, { observe: obs }),
  });
  const vtNone = await visionType('none');
  const vtCompact = await visionType('compact');
  const vtExt = await visionType('none', 'extension');
  assert.equal(keyText(vtNone.events), PAYLOAD, 'vision type must still send one real keydown per character');
  assert.equal(keyText(vtCompact.events), PAYLOAD);
  assert.equal(vtNone.value, PAYLOAD, 'vision type payload must be unchanged');
  assert.equal(vtCompact.value, PAYLOAD);
  assert.deepEqual(
    shape(vtNone.events).filter((e) => e.type === 'click'),
    shape(vtCompact.events).filter((e) => e.type === 'click'),
    'vision type focus click target must match observed path',
  );
  assert.ok(vtNone.medianMs < vtCompact.medianMs - 300, `vision type none should drop 500ms settle + 25ms pacing (none ${vtNone.medianMs} vs compact ${vtCompact.medianMs})`);
  assert.ok(vtExt.medianMs >= 500, `vision type extension lane must keep settle, got ${vtExt.medianMs}ms`);
  record('visionType observe:none (cdp)', vtNone);
  record('visionType observe:compact (cdp)', vtCompact);
  record('visionType observe:none (extension)', vtExt);

  // ---- browser_type: already fast-acks observe:none; guard the same contract ----
  const typeCmd = (observe) => scenario(context, {
    transport: 'cdp',
    observe,
    act: async (p, id, obs) => {
      await p.focus('#text');
      return tools.browserType(id, PAYLOAD, { observe: obs });
    },
  });
  const tNone = await typeCmd('none');
  const tCompact = await typeCmd('compact');
  assert.equal(keyText(tNone.events), PAYLOAD, 'browser_type must still send real keydowns');
  assert.equal(keyText(tCompact.events), PAYLOAD);
  assert.equal(tNone.value, PAYLOAD, 'browser_type payload must be unchanged');
  assert.equal(tCompact.value, PAYLOAD);
  assert.ok(tNone.medianMs < tCompact.medianMs - 300, `browser_type none should skip 400ms settle (none ${tNone.medianMs} vs compact ${tCompact.medianMs})`);
  record('browserType observe:none (cdp)', tNone);
  record('browserType observe:compact (cdp)', tCompact);

  await context.close();
} finally {
  await browser.close();
  fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
}

console.log('browser action ack measurements (median ms, samples):');
for (const row of report) console.log(`  ${row.label.padEnd(36)} ${String(row.medianMs).padStart(5)}  [${row.samples.join(', ')}]`);
console.log('test-browser-action-ack: ok');
