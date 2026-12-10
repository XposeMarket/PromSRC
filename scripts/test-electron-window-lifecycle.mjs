import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const stateStart = source.indexOf('let mainWindow ');
const stateEnd = source.indexOf('function normalizeTitlebarColor', stateStart);
const startupStart = source.indexOf('app.whenReady().then(async () => {');
const startupEnd = source.indexOf("app.on('window-all-closed'", startupStart);
assert.ok(stateStart >= 0 && stateEnd > stateStart && startupStart >= 0 && startupEnd > startupStart);
const lifecycle = new vm.Script(source.slice(stateStart, stateEnd) + source.slice(startupStart, startupEnd), {
  filename: fileURLToPath(new URL('../electron/main.js', import.meta.url)),
});

function windowFixture({ destroyed = false, minimized = false } = {}) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => calls.push('restore'),
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
  };
}

// Splash fixture: close() destroys it and emits 'closed'; a second close() throws like Electron.
function loaderFixture() {
  const listeners = [];
  let destroyed = false;
  return {
    once: (event, handler) => { if (event === 'closed') listeners.push(handler); },
    isDestroyed: () => destroyed,
    close() {
      if (destroyed) throw new Error('Object has been destroyed');
      destroyed = true;
      listeners.splice(0).forEach((handler) => handler());
    },
  };
}

function harness({ lock = true, waitForGateway = async () => {}, startNativeBrowserRpcServer = async () => {}, startGateway = async () => {} } = {}) {
  const handlers = new Map();
  let startup;
  let loader;
  // windows = windows that load the app; deferred = hidden windows pre-created
  // while the gateway boots (they load only through loadMainWindow).
  let windows = 0;
  let deferred = 0;
  let gateways = 0;
  let quits = 0;
  let startupErrors = 0;
  const context = vm.createContext({
    crypto,
    process: { getCreationTime: () => Date.now() },
    autoUpdater: null,
    IS_PACKAGED_RUNTIME: false,
    GATEWAY_LOG_PATH: 'fixture.log',
    app: {
      requestSingleInstanceLock: () => lock,
      quit: () => { quits++; },
      on: (event, handler) => handlers.set(event, handler),
      whenReady: () => ({ then: (callback) => { startup = callback; } }),
    },
    needsDependencySetup: () => false,
    getMissingPackages: () => [],
    createLoadingWindow: () => (loader = loaderFixture()),
    completePendingCanonicalValidation: async () => {},
    startNativeBrowserRpcServer,
    startGateway: async () => { gateways++; await startGateway(); },
    waitForGateway,
    prepareSourceElectronRenderer: async () => {},
    createWindow: (options = {}) => {
      if (options.deferLoad) deferred++; else windows++;
      context.fixtureWindow = windowFixture();
      vm.runInContext('mainWindow = fixtureWindow;', context);
    },
    loadMainWindow: () => { windows++; },
    setupAutoUpdater() {},
    startCanonicalUpdateWatcher() {},
    writeGatewayLog() {},
    getLastGatewayOutput: () => '',
    dialog: { showErrorBox: () => { startupErrors++; } },
  });
  lifecycle.runInContext(context);
  return {
    context, handlers,
    loader: () => loader,
    start: () => startup(),
    counts: () => ({ windows, gateways, quits, startupErrors }),
    deferredWindows: () => deferred,
    setWindow: (window) => {
      context.fixtureWindow = window;
      vm.runInContext('mainWindow = fixtureWindow;', context);
    },
  };
}

let releaseGateway;
const fixture = harness({ waitForGateway: () => new Promise(resolve => { releaseGateway = resolve; }) });
fixture.handlers.get('second-instance')();
assert.equal(fixture.counts().windows, 0, 'a second launch must not create a window before startup');
const starting = fixture.start();
await new Promise(resolve => setImmediate(resolve));
fixture.handlers.get('second-instance')();
fixture.handlers.get('activate')?.();
assert.equal(fixture.counts().windows, 0, 'activation must wait for gateway readiness');
assert.equal(fixture.deferredWindows(), 1, 'startup pre-creates exactly one hidden window while the gateway boots');
releaseGateway();
await starting;
assert.deepEqual(fixture.counts(), { windows: 1, gateways: 1, quits: 0, startupErrors: 0 });
assert.ok(fixture.loader().isDestroyed(), 'a successful boot closes the splash without quitting');

const minimized = windowFixture({ minimized: true });
fixture.setWindow(minimized);
fixture.handlers.get('second-instance')();
assert.deepEqual(minimized.calls, ['restore', 'show', 'focus']);
assert.equal(fixture.counts().windows, 1, 'an existing window must be reused');

for (const missing of [null, windowFixture({ destroyed: true })]) {
  fixture.setWindow(missing);
  const before = fixture.counts().windows;
  fixture.handlers.get('second-instance')();
  fixture.handlers.get('second-instance')();
  assert.equal(fixture.counts().windows, before + 1, 'repeated launches must reopen exactly one window');
  assert.equal(fixture.counts().gateways, 1, 'reopening must reuse the running gateway');
}
const hidden = windowFixture();
fixture.setWindow(hidden);
fixture.handlers.get('activate')();
assert.deepEqual(hidden.calls, ['show', 'focus']);

fixture.setWindow(null);
fixture.handlers.get('activate')();
assert.equal(fixture.counts().windows, 4, 'OS activation must also recreate a closed main window');

fixture.setWindow(null);
vm.runInContext('isQuitting = true;', fixture.context);
fixture.handlers.get('second-instance')();
fixture.handlers.get('activate')();
assert.equal(fixture.counts().windows, 4, 'activation must not reopen the app during shutdown');

const secondary = harness({ lock: false });
await secondary.start();
assert.equal(secondary.handlers.size, 0, 'a secondary process must leave activation to the lock owner');
assert.deepEqual(secondary.counts(), { windows: 0, gateways: 0, quits: 1, startupErrors: 0 });

const failed = harness({ waitForGateway: async () => { throw new Error('fixture startup failure'); } });
await failed.start();
failed.handlers.get('second-instance')();
assert.deepEqual(failed.counts(), { windows: 0, gateways: 1, quits: 1, startupErrors: 1 });
// Closing the splash during boot quits (the hidden main window used to keep the
// app alive and show it anyway, then a second loader.close() threw).
for (const outcome of ['ready', 'failed']) {
  let settleGateway;
  const cancelled = harness({ waitForGateway: () => new Promise((resolve, reject) => {
    settleGateway = outcome === 'ready' ? resolve : () => reject(new Error('gateway killed by quit'));
  }) });
  const booting = cancelled.start();
  await new Promise(resolve => setImmediate(resolve));
  cancelled.loader().close();
  assert.equal(cancelled.counts().quits, 1, `closing the splash during boot quits (${outcome})`);
  assert.equal(vm.runInContext('isQuitting', cancelled.context), true);
  settleGateway();
  await booting; // must not throw
  assert.deepEqual(cancelled.counts(), { windows: 0, gateways: 1, quits: 1, startupErrors: 0 }, `a cancelled boot never loads the app (${outcome})`);
}
// Splash closed before startGateway (during the pre-gateway awaits): before-quit
// already ran with no gateway, so boot must not spawn one or create a window.
{
  let releaseRpc;
  const early = harness({ startNativeBrowserRpcServer: () => new Promise((resolve) => { releaseRpc = resolve; }) });
  const booting = early.start();
  await new Promise(resolve => setImmediate(resolve));
  early.loader().close();
  releaseRpc();
  await booting;
  assert.deepEqual(early.counts(), { windows: 0, gateways: 0, quits: 1, startupErrors: 0 }, 'a boot cancelled before startGateway never spawns the gateway');
  assert.equal(early.deferredWindows(), 0, 'a boot cancelled before startGateway never creates the hidden window');
}
// Splash closed while startGateway runs: quit again (before-quit now sees the
// gateway and drains it) and never create the hidden window.
{
  let releaseSpawn;
  const spawning = harness({ startGateway: () => new Promise((resolve) => { releaseSpawn = resolve; }) });
  const booting = spawning.start();
  await new Promise(resolve => setImmediate(resolve));
  spawning.loader().close();
  releaseSpawn();
  await booting;
  assert.deepEqual(spawning.counts(), { windows: 0, gateways: 1, quits: 2, startupErrors: 0 }, 'a boot cancelled during startGateway re-quits to drain the spawned gateway');
  assert.equal(spawning.deferredWindows(), 0, 'a boot cancelled during startGateway never creates the hidden window');
}
console.log('electron window lifecycle: ok (startup, restore, reopen, activate, shutdown, single-instance, splash cancel)');
