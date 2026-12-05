'use strict';
// #1088 items 2-4 (Electron input): mocked behavioural tests, no real browser.
// Run: node --test electron/native-input-1088.test.cjs
// Functions under test are extracted from electron/main.js (the same approach the
// gate regressions use), so the shipped source is what runs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const MAIN_SRC = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`^(async )?function ${name}\\(`, 'm');
  const m = re.exec(src);
  if (!m) throw new Error(`missing function ${name} in main.js`);
  // The body opens at the ") {" that closes the parameter list (defaults such as `payload = {}` contain braces).
  const open = src.indexOf(') {', m.index) + 2;
  let depth = 0;
  for (let j = open; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(m.index, j + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

// Build the real sendNativeMouseClick + the operation-input tracking, with the
// one module-level map they share.
const { sendNativeMouseClick, trackNativeOperationInput, settleNativeOperationInputs } = new Function(
  'nativeOperationInputs',
  [extractFn(MAIN_SRC, 'sendNativeMouseClick'),
    extractFn(MAIN_SRC, 'trackNativeOperationInput'),
    extractFn(MAIN_SRC, 'settleNativeOperationInputs'),
    'return { sendNativeMouseClick, trackNativeOperationInput, settleNativeOperationInputs };'].join('\n'),
)(new WeakMap());

function fakeWebContents() {
  const log = [];
  const wc = {
    log,
    sendInputEvent: (e) => log.push({ via: 'sendInputEvent', ...e }),
    debugger: {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (method, params = {}) => {
        log.push({ method, ...params });
        return {};
      },
    },
  };
  return wc;
}

const sent = (wc) => wc.log.filter((e) => e.method === 'Input.dispatchMouseEvent' || e.via === 'sendInputEvent').map((e) => e.type);

test('#1088 item 2/4: a refusal right before the first trusted event sends no input and still clears focus emulation', async () => {
  const wc = fakeWebContents();
  await assert.rejects(
    sendNativeMouseClick(wc, 10, 20, 'left', true, () => { throw new Error('Download tab changed before the click.'); }),
    /Download tab changed before the click\./,
  );
  assert.deepEqual(sent(wc), [], 'no mouse event may be sent after a refusal');
  const focus = wc.log.filter((e) => e.method === 'Emulation.setFocusEmulationEnabled').map((e) => e.enabled);
  assert.deepEqual(focus, [true, false], 'focus emulation must be switched back off');
});

test('#1088 item 3: without a refusal the click sends move, press and release, then clears focus', async () => {
  const wc = fakeWebContents();
  let checks = 0;
  await sendNativeMouseClick(wc, 10, 20, 'left', true, () => { checks += 1; });
  assert.equal(checks, 2, 'the dispatch check runs before the move and again after the awaited move, before the press');
  assert.deepEqual(sent(wc), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.equal(wc.log.at(-1).enabled, false);
});

test('#1088 item 2: an operation does not settle while a tracked click is still pending, even after its timeout', async () => {
  const payload = { opId: 'op-1' };
  let release;
  const click = new Promise((resolve) => { release = resolve; });
  trackNativeOperationInput(payload, click);
  let settled = false;
  const settle = settleNativeOperationInputs(payload).then(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 30)); // stands in for the download waiter's timeout having fired
  assert.equal(settled, false, 'a pending input keeps the operation (and its dialog answer) alive');
  release();
  await settle;
  assert.equal(settled, true);
});

test('#1088 item 2: an input tracked after the first one started is also awaited (late tracking cannot escape the drain)', async () => {
  const payload = { opId: 'op-2' };
  let lateDone = false;
  trackNativeOperationInput(payload, new Promise((r) => setTimeout(r, 10)));
  // Tracked while the first input is still settling.
  setTimeout(() => {
    trackNativeOperationInput(payload, new Promise((r) => setTimeout(() => { lateDone = true; r(); }, 40)));
  }, 5);
  await settleNativeOperationInputs(payload);
  assert.equal(lateDone, true, 'settle must wait for the late input too');
});

test('#1088 item 2: a rejected tracked input does not block settle', async () => {
  const payload = { opId: 'op-3' };
  trackNativeOperationInput(payload, Promise.reject(new Error('target_changed')));
  await settleNativeOperationInputs(payload); // must resolve
});

// ---- browser-download.cjs: the click is started synchronously and tracked by the caller ----
const { captureClickedDownload } = require('./browser-download.cjs');

function fakeDownloadTab() {
  const session = new EventEmitter();
  const wc = new EventEmitter();
  wc.session = session;
  wc.isDestroyed = () => false;
  return { wc, session };
}

test('#1088 item 2: the click is started synchronously, so its promise is tracked before the waiter can settle', async () => {
  const spool = `prom-download-${Math.random().toString(36).slice(2, 8).padEnd(6, 'x').slice(0, 6)}`;
  const dir = path.join(os.tmpdir(), spool);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const { wc } = fakeDownloadTab();
    let startedSync = false;
    let tracked = null;
    const promise = captureClickedDownload(wc, { spool, timeoutMs: 1000 }, (active) => {
      startedSync = true;
      tracked = new Promise(() => {}); // a click that never settles
      assert.equal(active(), true, 'the waiter is active when the click starts');
      return tracked;
    });
    assert.equal(startedSync, true, 'click must run before captureClickedDownload returns');
    await assert.rejects(promise, /Timed out waiting for this tab to finish downloading/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#1088 item 2: after the waiter times out, the click sees active() false so it refuses instead of proceeding', async () => {
  const spool = 'prom-download-abc123';
  const dir = path.join(os.tmpdir(), spool);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const { wc } = fakeDownloadTab();
    let activeAfterTimeout = null;
    let release;
    const promise = captureClickedDownload(wc, { spool, timeoutMs: 1000 }, (active) => new Promise((resolve) => {
      release = () => { activeAfterTimeout = active(); resolve(); };
    }));
    await assert.rejects(promise, /Timed out/);
    release();
    await new Promise((r) => setImmediate(r));
    assert.equal(activeAfterTimeout, false, 'a click that resumes after the timeout must see the waiter as settled');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#1088 item 2: a click that throws synchronously rejects the waiter instead of escaping', async () => {
  const spool = 'prom-download-def456';
  const dir = path.join(os.tmpdir(), spool);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const { wc } = fakeDownloadTab();
    await assert.rejects(
      captureClickedDownload(wc, { spool, timeoutMs: 1000 }, () => { throw new Error('boom'); }),
      /boom/,
    );
    assert.equal(wc.session.listenerCount('will-download'), 0, 'the will-download listener is removed on failure');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- clickNativeBrowserSurface + clickNativeAt executed with mocked CDP and a short page deadline ----
// Real functions from main.js; only the host calls (snapshot, locate, lease, paint, dispatch target, dialog arm) are stubbed.
const { withNativePageTimeout } = require('./native-browser-errors.js');
const HARNESS_TIMEOUT_MS = 60; // production is 10 s; the mock uses a short one
const CLICK_FNS = ['sendNativeMouseClick', 'clickNativeAt', 'clickNativeBrowserSurface', 'trackNativeOperationInput', 'settleNativeOperationInputs'];

function makeClickEnv(delays = {}) {
  const env = { log: [], arms: 0, waiterOpen: true, closeOnMove: false };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  env.wc = {
    getURL: () => 'https://example.test/',
    debugger: {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (method, params = {}) => {
        if (method === 'Emulation.setFocusEmulationEnabled') {
          if (params.enabled) await wait(delays.focus || 0);
          env.log.push({ method, enabled: params.enabled });
          return {};
        }
        if (method === 'Input.dispatchMouseEvent') {
          await wait(params.type === 'mouseReleased' ? (delays.release || 0) : 0);
          env.log.push({ method, type: params.type });
          // The download waiter closes while the pointer move is in flight.
          if (params.type === 'mouseMoved' && env.closeOnMove) env.waiterOpen = false;
          return {};
        }
        return {};
      },
    },
  };
  env.view = { meta: { visible: true } };
  env.sent = () => env.log.filter((e) => e.method === 'Input.dispatchMouseEvent').map((e) => e.type);
  env.focus = () => env.log.filter((e) => e.method === 'Emulation.setFocusEmulationEnabled').map((e) => e.enabled);
  const build = new Function(
    'NATIVE_BROWSER_PAGE_TIMEOUT_MS', 'withNativePageTimeout', 'nativeViewMeta', 'nativeOperationInputs',
    'CONTEXT_MENU_PROBE_ARM', 'CONTEXT_MENU_PROBE_READ', 'snapshotNativeBrowserSurface', 'requireNativeViewForSession',
    'locateNativeTarget', 'leaseNativeBrowserActivity', 'ensureNativeHiddenSurfacePaint', 'assertNativeDispatchTarget',
    'prepareNativeOperationDialog',
    [...CLICK_FNS.map((n) => extractFn(MAIN_SRC, n)),
      'return { clickNativeBrowserSurface, trackNativeOperationInput, settleNativeOperationInputs };'].join('\n'),
  );
  const m = build(
    HARNESS_TIMEOUT_MS, withNativePageTimeout, (v) => v.meta, new WeakMap(), '', '',
    async () => null,
    () => ({ view: env.view, wc: env.wc }),
    async () => ({ located: { ok: true, x: 10, y: 20, inFrame: false }, run: null }),
    async () => {},
    async () => {},
    async () => {},
    // Provisioning (awaited) arms nothing; the activation is the one-shot main-side arm at the press boundary, and can refuse there.
    async () => {
      env.log.push({ method: 'provision' });
      if (env.provisionError) throw env.provisionError;
      return { activate: () => { env.log.push({ method: 'arm' }); if (env.activateError) throw env.activateError; env.arms += 1; return true; } };
    },
  );
  // Same wiring as the /click-download route: the click is tracked through its raw gesture.
  env.click = (payload, active = () => env.waiterOpen) => m.clickNativeBrowserSurface(payload, env.wc, active,
    (gesture) => m.trackNativeOperationInput(payload, gesture));
  env.settle = (payload) => m.settleNativeOperationInputs(payload);
  return env;
}

test('#1088 case 2/3: a focus step delayed past the click deadline is refused at dispatch, even while the download waiter is active', async () => {
  const env = makeClickEnv({ focus: 120 });
  const payload = { opId: 'op-a' };
  await assert.rejects(env.click(payload), /did not answer the click/);
  let settled = false;
  const settling = env.settle(payload).then(() => { settled = true; });
  assert.equal(settled, false, 'the operation waits for the raw gesture, not the timed-out race');
  await settling;
  assert.deepEqual(env.sent(), [], 'no trusted event may be sent after the click deadline');
  assert.deepEqual(env.focus(), [true, false], 'focus emulation is switched back off');
});

test('#1088 case 2: an operation does not settle until a timed-out click has released the button and cleared focus', async () => {
  const env = makeClickEnv({ release: 120 });
  const payload = { opId: 'op-b' };
  await assert.rejects(env.click(payload), /did not answer the click/);
  await env.settle(payload);
  assert.equal(env.sent().includes('mouseReleased'), true, 'settle waited for the release');
  assert.deepEqual(env.sent(), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1088 case 3: a timely click arms the dialog answer before its first event, sends press then release, and settles', async () => {
  const env = makeClickEnv({});
  const payload = { opId: 'op-c' };
  const result = await env.click(payload);
  assert.equal(result.ok, true);
  assert.deepEqual(env.sent(), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  const firstEvent = env.log.findIndex((e) => e.method === 'Input.dispatchMouseEvent');
  const press = env.log.findIndex((e) => e.type === 'mousePressed');
  assert.ok(env.log.findIndex((e) => e.method === 'arm') > firstEvent && env.log.findIndex((e) => e.method === 'arm') < press, 'dialog answer activated after the awaited move, right before the press');
  await env.settle(payload);
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1088 case 3: the download waiter closing during the awaited pointer move refuses before the press, and never activates the answer', async () => {
  const env = makeClickEnv({});
  env.closeOnMove = true;
  const payload = { opId: 'op-d' };
  await assert.rejects(env.click(payload), /Download tab changed before the click\./);
  assert.equal(env.arms, 0, 'a refused click never activates its dialog answer');
  assert.deepEqual(env.sent(), ['mouseMoved'], 'no press or release after the refusal');
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1088 case 3: a waiter already closed before the arm refuses before arming anything', async () => {
  const env = makeClickEnv({});
  env.waiterOpen = false;
  const payload = { opId: 'op-e' };
  await assert.rejects(env.click(payload), /Download tab changed before the click\./);
  assert.equal(env.arms, 0, 'nothing is armed for a refused click');
  assert.deepEqual(env.sent(), []);
  assert.deepEqual(env.focus(), []);
});

test('#1116: a refused dialog provisioning sends no input at all', async () => {
  const env = makeClickEnv({});
  env.provisionError = new Error('op_refused: the page\'s dialog answer channel could not be confirmed ready. No input was sent.');
  const payload = { opId: 'op-f' };
  await assert.rejects(env.click(payload), /^Error: op_refused: /);
  await env.settle(payload);
  assert.equal(env.arms, 0);
  assert.deepEqual(env.sent(), [], 'no move, press or release');
  assert.deepEqual(env.focus(), [], 'focus emulation never switched on');
});

test('#1116: an activation refused at the press boundary (document changed) never presses or releases', async () => {
  const env = makeClickEnv({});
  env.activateError = new Error('op_refused: the page changed before the press. No input was sent.');
  const payload = { opId: 'op-g' };
  await assert.rejects(env.click(payload), /the page changed before the press/);
  await env.settle(payload);
  assert.equal(env.arms, 0);
  assert.deepEqual(env.sent(), ['mouseMoved'], 'only the pointer move preceded the refusal');
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1116: a successful click provisions before any event and activates between move and press', async () => {
  const env = makeClickEnv({});
  const payload = { opId: 'op-h' };
  await env.click(payload);
  await env.settle(payload);
  const at = (m) => env.log.findIndex((e) => e.method === m || e.type === m);
  assert.ok(at('provision') >= 0 && at('provision') < at('Emulation.setFocusEmulationEnabled'), 'provisioning precedes any input');
  assert.ok(at('mouseMoved') < at('arm') && at('arm') < at('mousePressed'));
  assert.equal(env.arms, 1);
});

// ---- Ordering in main.js (static; the paint check is the only part that depends on the live host) ----
test('#1088 item 4: the in-app click path runs the paint check before arming the dialog answer', () => {
  const body = extractFn(MAIN_SRC, 'inputNativeBrowserSurface');
  const start = body.indexOf("} else if (action === 'click') {");
  const branch = body.slice(start, body.indexOf('} else {', start));
  const paint = branch.indexOf('ensureNativeHiddenSurfacePaint(view)');
  const prepare = branch.indexOf('prepareNativeOperationDialog(payload)');
  assert.ok(start > 0 && paint > 0 && prepare > paint, 'paint refusal must precede the dialog preparation');
  assert.equal(branch.includes('await armNativeOperationDialog'), false, 'the click branch never arms before the press boundary');
  assert.ok(branch.indexOf('dialog.activate') > prepare, 'the press boundary activates the answer');
});
