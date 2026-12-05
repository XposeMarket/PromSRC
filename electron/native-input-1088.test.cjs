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
          if (params.type === 'mouseMoved' && env.switchTabOnMove) env.tabActive = false;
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
    'showCuaAction','NATIVE_BROWSER_PAGE_TIMEOUT_MS', 'withNativePageTimeout', 'nativeViewMeta', 'nativeOperationInputs',
    'CONTEXT_MENU_PROBE_ARM', 'CONTEXT_MENU_PROBE_READ', 'snapshotNativeBrowserSurface', 'requireNativeViewForSession',
    'locateNativeTarget', 'leaseNativeBrowserActivity', 'ensureNativeHiddenSurfacePaint', 'assertNativeDispatchTarget',
    'prepareNativeOperationDialog', 'nativePinnedTabActive', 'NATIVE_PINNED_TAB_REFUSAL',
    [...CLICK_FNS.map((n) => extractFn(MAIN_SRC, n)),
      'return { clickNativeBrowserSurface, trackNativeOperationInput, settleNativeOperationInputs };'].join('\n'),
  );
  const m = build(
    (_view,_payload,point,_doc,clicked=false) => {env.log.push({method:'visual-cue',clicked});return point;},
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
    // Pinned-tab check: the mock's active tab can switch while a CDP step is in flight.
    () => env.tabActive,
    'target_changed: the tab changed before the input was sent. No input was sent.',
  );
  env.tabActive = true;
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
  assert.equal(env.log.find(e=>e.method==='visual-cue')?.clicked,true,'confirmed pointer click carries click feedback');
  assert.ok(env.log.findIndex(e=>e.method==='visual-cue') > env.log.findIndex(e=>e.type==='mouseReleased'),'visual feedback only after the real click finishes');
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

// ---- #1116 review finding 3: ordinary clicks recheck the pinned active tab and the deadline before move and press ----
test('#1116 f3: a click whose pinned tab stops being active during the awaited move never presses or activates', async () => {
  const env = makeClickEnv({});
  env.switchTabOnMove = true;
  const payload = { opId: 'op-f3a' };
  await assert.rejects(env.click(payload, () => true), /target_changed: the tab changed before the input was sent/);
  await env.settle(payload);
  assert.equal(env.arms, 0, 'no dialog activation after the tab changed');
  assert.deepEqual(env.sent(), ['mouseMoved']);
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1116 f3: a click whose pinned tab is already inactive at dispatch sends nothing', async () => {
  const env = makeClickEnv({});
  env.tabActive = false;
  const payload = { opId: 'op-f3b' };
  await assert.rejects(env.click(payload, () => true), /target_changed/);
  await env.settle(payload);
  assert.deepEqual(env.sent(), []);
  assert.equal(env.arms, 0);
});

test('#1116 f3: fill focus click and coordinate click pass the pinned-tab guard into clickNativeAt', () => {
  const fill = extractFn(MAIN_SRC, 'fillNativeBrowserSurface');
  assert.match(fill, /clickNativeAt\(view, wc, located\.x, located\.y, 'left', null,\s*\(\) => \{ if \(!nativePinnedTabActive\(sessionId, wc, nativeViewMeta\(view\)\)\) throw new Error\(NATIVE_PINNED_TAB_REFUSAL\); \}, track\)/);
  const input = extractFn(MAIN_SRC, 'inputNativeBrowserSurface');
  const branch = input.slice(input.indexOf("} else if (action === 'click') {"));
  assert.match(branch, /clickNativeAt\(view, wc, x, y, [^\n]+null,\s*\(\) => \{ if \(!nativePinnedTabActive\(sid, wc, meta\)\) throw new Error\(NATIVE_PINNED_TAB_REFUSAL\); \},\s*p => trackNativeOperationInput\(payload, p\), dialog\.activate\)/);
  // The guard runs before the move and again before the press (the click deadline check is inside the same guard).
  const at = extractFn(MAIN_SRC, 'clickNativeAt');
  assert.match(at, /if \(beforeDispatch\) beforeDispatch\(\);\s*\/\/ Click-specific deadline/);
});

// The real pinned-tab check, with a mocked tab registry.
test('#1116 f3: nativePinnedTabActive is false when the tab is no longer active, closed, replaced or destroyed', () => {
  const registry = { activeTabId: 't1', tabIds: ['t1', 't2'] };
  const wc = { isDestroyed: () => false };
  let viewWc = wc;
  const check = new Function('getNativeTabRegistry', 'resolveNativePartition', 'getNativeViewByPartition',
    `${extractFn(MAIN_SRC, 'nativePinnedTabActive')}\nreturn nativePinnedTabActive;`)(
    () => registry, () => 'p', () => ({ webContents: viewWc }));
  const meta = { tabId: 't1', partition: 'p' };
  assert.equal(check('s', wc, meta), true);
  registry.activeTabId = 't2';
  assert.equal(check('s', wc, meta), false, 'another tab became active');
  registry.activeTabId = 't1';
  viewWc = {};
  assert.equal(check('s', wc, meta), false, 'the tab now holds other webContents');
  viewWc = wc;
  registry.tabIds = ['t2'];
  assert.equal(check('s', wc, meta), false, 'the tab closed');
  registry.tabIds = ['t1'];
  assert.equal(check('s', { isDestroyed: () => true }, meta), false, 'destroyed');
});

// Real createNativeOperationDialogs + prepareNativeOperationDialog: a required activation whose owner slot was lost refuses.
function makeDialogs() {
  const meta = { dialogOwner: null, dialogArm: null };
  const wc = {};
  const dialogs = new Function('createNativeOperationDialogs_', `${extractFn(MAIN_SRC, 'createNativeOperationDialogs')}\nreturn createNativeOperationDialogs;`)()({
    resolveTab: () => ({ wc, meta }), attest: async () => ({ seq: 1 }), documentOf: () => ({ seq: 1 }), sameDocument: (a, b) => !!a && !!b && a.seq === b.seq,
  });
  const scopes = new WeakMap();
  const prepare = new Function('nativeOperationDialogs', 'nativeOperationDialogScopes',
    `${extractFn(MAIN_SRC, 'prepareNativeOperationDialog')}\nreturn prepareNativeOperationDialog;`)(dialogs, scopes);
  return { meta, dialogs, scopes, prepare };
}

test('#1116 f3: an activation whose dialog owner slot was lost before the press refuses instead of pressing without the answer', async () => {
  const d = makeDialogs();
  const payload = { opId: 'op-own', dialog: { accept: true, text: 'x' } };
  d.scopes.set(payload, d.dialogs.reserve(payload));
  const dialog = await d.prepare(payload);
  d.meta.dialogOwner = 'someone-else';
  assert.throws(() => dialog.activate(), /op_refused: this action no longer holds the page-dialog answer slot/);
  assert.equal(d.meta.dialogArm, null, 'no grant was set');
});

test('#1116 f3: a held owner activates once; without a dialog nothing is required', async () => {
  const d = makeDialogs();
  const payload = { opId: 'op-own2', dialog: { accept: false } };
  d.scopes.set(payload, d.dialogs.reserve(payload));
  const dialog = await d.prepare(payload);
  assert.equal(dialog.activate(), true);
  assert.equal(d.meta.dialogArm.opId, 'op-own2');
  assert.equal(dialog.activate(), true, 'a repeated call is not a refusal');
  const none = await d.prepare({ opId: 'op-none' });
  assert.equal(none.activate(), false);
});

// ---- #1116 review finding 4: drag ----
const dragModule = require('./native-browser-drag.js');

function makeDragEnv(opts = {}) {
  const env = { log: [], arms: 0, tabActive: true, moves: 0 };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const dbg = new EventEmitter();
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.sendCommand = async (method, params = {}) => {
    if (method === 'Input.dispatchMouseEvent') {
      if (params.type === 'mouseMoved' && params.buttons === 1) {
        env.moves += 1;
        await wait(opts.moveDelay || 0);
        if (opts.switchTabAtMove === env.moves) env.tabActive = false;
        if (opts.interceptAtMove === env.moves) dbg.emit('message', {}, 'Input.dragIntercepted', { data: { items: [] } });
      }
      if (params.type === 'mouseMoved' && params.buttons === 0 && opts.switchTabOnHover) env.tabActive = false;
    }
    if (method === 'Input.setInterceptDrags' && params.enabled && opts.switchTabBeforeHover) env.tabActive = false;
    if (method === 'Input.dispatchMouseEvent') {
      if (params.type === 'mouseReleased') await wait(opts.releaseDelay || 0);
    }
    env.log.push({ method, type: params.type, x: params.x, y: params.y, enabled: params.enabled });
    return {};
  };
  env.wc = { debugger: dbg, getURL: () => 'https://example.test/', executeJavaScript: async () => null };
  env.view = { meta: { visible: true } };
  const inputs = new WeakMap();
  const names = ['dragNativeBrowserSurface', 'trackNativeOperationInput', 'settleNativeOperationInputs'];
  const m = new Function(
    'showCuaAction','NATIVE_BROWSER_PAGE_TIMEOUT_MS', 'withNativePageTimeout', 'nativeViewMeta', 'nativeOperationInputs',
    'nativeDragEnd', 'dragWithCdp', 'describeNativeDrag', 'DRAG_PROBE_ARM', 'DRAG_PROBE_READ',
    'snapshotNativeBrowserSurface', 'requireNativeViewForSession', 'assertNativeTabUsable', 'locateNativeTarget',
    'leaseNativeBrowserActivity', 'ensureNativeHiddenSurfacePaint', 'assertNativeDispatchTarget',
    'prepareNativeOperationDialog', 'nativePinnedTabActive', 'NATIVE_PINNED_TAB_REFUSAL',
    [...names.map((n) => extractFn(MAIN_SRC, n)), `return { ${names.join(', ')} };`].join('\n'),
  )(
    (_view,_payload,point,_doc,clicked=false) => {env.log.push({method:'visual-cue',clicked});return point;},
    opts.timeoutMs || HARNESS_TIMEOUT_MS, withNativePageTimeout, (v) => v.meta, inputs,
    dragModule.nativeDragEnd,
    (d, from, to, o) => dragModule.dragWithCdp(d, from, to, { ...o, interceptWaitMs: 0 }),
    dragModule.describeNativeDrag, '', '',
    async () => null, () => ({ view: env.view, wc: env.wc }), () => {}, async () => { throw new Error('unused'); },
    async () => {}, async () => {}, async () => {},
    async () => ({ activate: () => { env.log.push({ method: 'arm' }); env.arms += 1; return true; } }),
    () => env.tabActive,
    'target_changed: the tab changed before the input was sent. No input was sent.',
  );
  env.payload = { opId: `drag-${Math.random()}`, from: { x: 10, y: 10 }, to: { x: 50, y: 10 }, steps: 3 };
  env.drag = () => m.dragNativeBrowserSurface(env.payload);
  env.settle = () => m.settleNativeOperationInputs(env.payload);
  env.mouse = () => env.log.filter((e) => e.method === 'Input.dispatchMouseEvent').map((e) => `${e.type}@${e.x}`);
  env.dragEvents = () => env.log.filter((e) => e.method === 'Input.dispatchDragEvent').map((e) => e.type);
  env.focus = () => env.log.filter((e) => e.method === 'Emulation.setFocusEmulationEnabled').map((e) => e.enabled);
  return env;
}

test('#1116 f4: a normal drag activates the answer right before the press, releases at the target and clears focus', async () => {
  const env = makeDragEnv();
  const result = await env.drag();
  await env.settle();
  assert.equal(result.ok, true);
  assert.deepEqual(env.mouse(), ['mouseMoved@10', 'mousePressed@10', 'mouseMoved@23', 'mouseMoved@37', 'mouseMoved@50', 'mouseReleased@50']);
  assert.equal(env.log.find(e=>e.method==='visual-cue')?.clicked,false,'drop is motion, not a click');
  const at = (m) => env.log.findIndex((e) => e.method === m || e.type === m);
  assert.ok(at('mouseMoved') < at('arm') && at('arm') < at('mousePressed'), 'activation at the press boundary');
  assert.equal(env.arms, 1);
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1116 f4: a normal HTML5 drag drops at the target', async () => {
  const env = makeDragEnv({ interceptAtMove: 1 });
  const result = await env.drag();
  await env.settle();
  assert.equal(result.method, 'html5');
  assert.deepEqual(env.dragEvents(), ['dragEnter', 'dragOver', 'drop']);
});

test('#1116 f4: a tab change before the initial hover sends no mouse event at all and grants no dialog answer', async () => {
  const env = makeDragEnv({ switchTabBeforeHover: true });
  await assert.rejects(env.drag(), /target_changed/);
  await env.settle();
  assert.equal(env.arms, 0, 'no dialog grant');
  assert.deepEqual(env.mouse(), [], 'no hover, no press');
  assert.deepEqual(env.log.filter((e) => e.method === 'Input.setInterceptDrags').map((e) => e.enabled), [true, false], 'interception turned off again');
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1116 f4: a drag past its deadline before the initial hover sends no mouse event', async () => {
  const env = makeDragEnv({ timeoutMs: 1 });
  const orig = env.wc.debugger.sendCommand;
  env.wc.debugger.sendCommand = async (method, params) => { if (method === 'Input.setInterceptDrags' && params.enabled) await new Promise((r) => setTimeout(r, 15)); return orig(method, params); };
  await assert.rejects(env.drag());
  await env.settle();
  assert.equal(env.arms, 0);
  assert.deepEqual(env.mouse(), [], 'no hover after the deadline');
});

test('#1116 f4: a tab change during the initial hover sends the hover only: no press, no dialog answer', async () => {
  const env = makeDragEnv({ switchTabOnHover: true });
  await assert.rejects(env.drag(), /target_changed/);
  await env.settle();
  assert.equal(env.arms, 0, 'no late dialog grant');
  assert.deepEqual(env.mouse(), ['mouseMoved@10'], 'hover only, never pressed');
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1116 f4: a tab change during the moves cleans up the press without dropping at the target', async () => {
  const env = makeDragEnv({ switchTabAtMove: 2 });
  await assert.rejects(env.drag(), /target_changed/);
  await env.settle();
  const mouse = env.mouse();
  assert.equal(mouse.at(-1), 'mouseReleased@10', 'released back at the start point');
  assert.equal(mouse.includes('mouseReleased@50'), false, 'never released at the drop point');
  assert.deepEqual(env.dragEvents(), []);
  assert.deepEqual(env.focus(), [true, false]);
});

test('#1116 f4: an intercepted HTML5 drag refused before the drop is cancelled, never dropped', async () => {
  const env = makeDragEnv({ interceptAtMove: 1, switchTabAtMove: 1 });
  await assert.rejects(env.drag(), /target_changed/);
  await env.settle();
  assert.deepEqual(env.dragEvents(), ['dragCancel']);
  assert.equal(env.mouse().at(-1), 'mouseReleased@10');
});

test('#1116 f4: a drag past its deadline is refused before the drop; the op waits for the raw gesture cleanup', async () => {
  const env = makeDragEnv({ moveDelay: 30, releaseDelay: 40 });
  await assert.rejects(env.drag(), /did not answer the drag/);
  let settled = false;
  const settling = env.settle().then(() => { settled = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'the operation is still held by the in-flight gesture');
  await settling;
  assert.equal(env.mouse().includes('mouseReleased@50'), false, 'no release at the drop point after the deadline');
  assert.equal(env.mouse().at(-1), 'mouseReleased@10', 'the in-flight press is released at the start point');
  assert.deepEqual(env.focus(), [true, false], 'focus cleared before the op settles');
});
