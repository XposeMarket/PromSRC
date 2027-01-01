import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  NATIVE_BROWSER_RESOURCE_THRESHOLDS,
  buildNativeBrowserProcessBreakdown,
  buildNativeBrowserResourceRecord,
  classifyNativeBrowserResourcePressure,
  findNativeBrowserProcessMetric,
  getNativeBrowserOSProcessId,
  normalizeElectronProcessMetrics,
} = require('../electron/native-browser-resource-policy.js');

const mainSource = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.js'), 'utf8');

const normal = buildNativeBrowserResourceRecord({
  sessionId: 'session-1',
  tabId: 'tab-1',
  presented: true,
  visible: true,
  processId: 1234,
  processMetric: {
    cpu: { percentCPUUsage: 12.5 },
    memory: { privateBytes: 32 * 1024 * 1024, workingSetSize: 48 * 1024 * 1024 },
  },
  page: {
    visibilityState: 'visible',
    hidden: false,
    canvasCount: 1,
    usedJSHeapBytes: 10,
    totalJSHeapBytes: 100,
    jsHeapLimitBytes: 1000,
  },
});
assert.equal(normal.pressure.level, 'normal');
assert.equal(normal.visible, true);
assert.equal(normal.backgroundThrottling, true);
assert.equal(Object.hasOwn(normal, 'url'), false, 'resource records must not retain page URLs');
assert.equal(Object.hasOwn(normal, 'text'), false, 'resource records must not retain page content');

const cpuPressure = classifyNativeBrowserResourcePressure({
  cpuPercent: NATIVE_BROWSER_RESOURCE_THRESHOLDS.cpuPercent,
  privateBytes: 1,
  page: {},
});
assert.equal(cpuPressure.level, 'elevated');
assert.deepEqual(cpuPressure.reasons, ['cpu']);

const heapPressure = buildNativeBrowserResourceRecord({
  processMetric: { cpu: { percentCPUUsage: 1 }, memory: { privateBytes: 1 } },
  page: { usedJSHeapBytes: 80, totalJSHeapBytes: 100 },
});
assert.equal(heapPressure.pressure.level, 'elevated');
assert.deepEqual(heapPressure.pressure.reasons, ['js-heap']);

const memoryPressure = buildNativeBrowserResourceRecord({
  processMetric: { cpu: { percentCPUUsage: 1 }, memory: { privateBytes: NATIVE_BROWSER_RESOURCE_THRESHOLDS.privateBytes } },
  page: {},
});
assert.equal(memoryPressure.pressure.level, 'elevated');
assert.deepEqual(memoryPressure.pressure.reasons, ['private-memory']);

const rawElectronMetrics = [
  {
    pid: 4242,
    type: 'Tab',
    cpu: { percentCPUUsage: 25 },
    memory: {
      privateBytes: 600 * 1024,
      workingSetSize: 700 * 1024,
      peakWorkingSetSize: 800 * 1024,
    },
  },
  { pid: 1001, type: 'Browser', cpu: { percentCPUUsage: 10 }, memory: { privateBytes: 1000 } },
  { pid: 1002, type: 'GPU', cpu: { percentCPUUsage: 35 }, memory: { privateBytes: 2000 } },
  { pid: 1003, type: 'Utility', cpu: { percentCPUUsage: 5 }, memory: { privateBytes: 3000 } },
];
const normalizedElectronMetrics = normalizeElectronProcessMetrics(rawElectronMetrics);
assert.equal(normalizedElectronMetrics[0].memory.privateBytes, 600 * 1024 * 1024, 'Electron KB memory must normalize to bytes');
assert.equal(normalizedElectronMetrics[0].memory.workingSetSize, 700 * 1024 * 1024, 'working set must normalize to bytes');
assert.equal(normalizedElectronMetrics[0].memory.peakWorkingSetSize, 800 * 1024 * 1024, 'peak working set must normalize to bytes');

const webContents = {
  getProcessId: () => 7,
  getOSProcessId: () => 4242,
};
const osProcessId = getNativeBrowserOSProcessId(webContents);
assert.equal(osProcessId, 4242, 'correlation must use the operating-system PID');
const matchedMetric = findNativeBrowserProcessMetric(normalizedElectronMetrics, osProcessId);
assert.equal(matchedMetric?.pid, 4242, 'renderer metric must match the WebContents OS PID');
assert.notEqual(findNativeBrowserProcessMetric(normalizedElectronMetrics, webContents.getProcessId()), matchedMetric, 'Chromium renderer IDs must not be used as app metric PIDs');

const processBreakdown = buildNativeBrowserProcessBreakdown(normalizedElectronMetrics, osProcessId);
assert.equal(processBreakdown.total.cpuPercent, 75);
assert.deepEqual(processBreakdown.pressure.reasons, ['cpu', 'private-memory']);
assert.equal(processBreakdown.main.cpuPercent, 10);
assert.equal(processBreakdown.activeRenderer.cpuPercent, 25);
assert.equal(processBreakdown.gpu.cpuPercent, 35);
assert.equal(processBreakdown.utility.cpuPercent, 5);
assert.equal(processBreakdown.activeRenderer.memory.privateBytes, 600 * 1024 * 1024);
const normalizedMemoryPressure = buildNativeBrowserResourceRecord({
  processId: osProcessId,
  processMetric: matchedMetric,
  processBreakdown,
  page: {},
});
assert.deepEqual(normalizedMemoryPressure.pressure.reasons, ['private-memory']);
assert.equal(normalizedMemoryPressure.processId, 4242);
assert.equal(normalizedMemoryPressure.processBreakdown.gpu.cpuPercent, 35);

assert.match(mainSource, /backgroundThrottling:\s*true/);
assert.match(mainSource, /wc\.setBackgroundThrottling\(throttled\)/);
assert.match(mainSource, /hostWC\.setBackgroundThrottling\(throttled\)/);
// Leases: a bounded number of hidden tabs render at once; extra requests wait
// in a queue (native-browser-leases.js) and slots are freed after a grace.
assert.match(mainSource, /NATIVE_BROWSER_MAX_LEASES = \d+/);
assert.match(mainSource, /createNativeBrowserLeaseManager\(\{[\s\S]*graceMs: NATIVE_BROWSER_LEASE_MS/);
assert.match(mainSource, /nativeBrowserLeases\.runScoped\(/);
assert.match(mainSource, /parkNativeBrowserView\(view\)/);
assert.ok(mainSource.includes('Native capture returned a zero-size frame.'));
assert.ok(mainSource.includes('Compositor capture returned a zero-size frame.'));
assert.match(mainSource, /surface_not_rendered:/);
assert.ok(mainSource.includes('host.showInactive()'));
assert.ok(mainSource.includes('meta.automationHost.hide()'));
assert.match(mainSource, /case '\/metrics'/);
assert.match(mainSource, /sampleNativeBrowserResources/);
// Presentation order and parked-host isolation are exercised below.
assert.match(mainSource, /getNativeBrowserOSProcessId\(wc\)/);
assert.match(mainSource, /normalizeElectronProcessMetrics\(app\.getAppMetrics\(\)\)/);
assert.match(mainSource, /isHardwareAccelerationEnabled/);
assert.match(mainSource, /getGPUFeatureStatus/);
assert.match(mainSource, /buildNativeBrowserProcessBreakdown/);

// The idle-close limit (24 h default) still comes from the environment; the
// close/sleep decisions moved to native-browser-memory.js (planNativeTabCloses /
// planNativeTabSleeps, covered by scripts/test-native-browser-memory.cjs).
const policy = require('../electron/native-browser-resource-policy.js');
const HOUR = 60 * 60 * 1000;
assert.equal(policy.resolveNativeBrowserIdleCloseMs(undefined), 24 * HOUR);
assert.equal(policy.resolveNativeBrowserIdleCloseMs(''), 24 * HOUR);
assert.equal(policy.resolveNativeBrowserIdleCloseMs('6'), 6 * HOUR);
assert.equal(policy.resolveNativeBrowserIdleCloseMs('0'), 0, '0 disables idle closing');
assert.equal(policy.resolveNativeBrowserIdleCloseMs('nope'), 24 * HOUR);
assert.equal(policy.resolveNativeBrowserIdleCloseMs('-3'), 24 * HOUR);
assert.equal(policy.shouldCloseIdleNativeBrowserView, undefined, 'idle closing lives in native-browser-memory.js now');

// Hidden tabs log on their own pressure change, then only on the long interval.
const logBase = { presented: false, pressureLevel: 'elevated', processPressureLevel: 'elevated', lastPressureKey: 'elevated:elevated', lastLogAt: 0, now: 61_000, visibleIntervalMs: 60_000, hiddenIntervalMs: 1_800_000 };
assert.equal(policy.shouldLogNativeBrowserResource(logBase), false, 'unchanged hidden tab stays quiet after one minute');
assert.equal(policy.shouldLogNativeBrowserResource({ ...logBase, presented: true }), true, 'visible tab keeps the one-minute cadence');
assert.equal(policy.shouldLogNativeBrowserResource({ ...logBase, now: 1_800_000 }), true, 'hidden tab repeats on the long interval');
assert.equal(policy.shouldLogNativeBrowserResource({ ...logBase, lastPressureKey: 'normal' }), true, 'hidden tab logs when it first comes under pressure');
assert.equal(policy.shouldLogNativeBrowserResource({ ...logBase, pressureLevel: 'high', lastPressureKey: 'elevated:elevated' }), true, 'hidden tab logs when its own level changes');
assert.equal(policy.shouldLogNativeBrowserResource({ ...logBase, pressureLevel: 'normal', lastPressureKey: 'normal:normal' }), false, 'app-wide pressure alone does not make a hidden tab log every minute');
assert.equal(policy.shouldLogNativeBrowserResource({ ...logBase, pressureLevel: 'normal', processPressureLevel: 'normal' }), false, 'nothing to log when normal');
// Memory guardrails: every resource sample (and each new tab) runs the
// enforcer, which closes past the idle/tab limits, then sleeps hidden tabs
// (never the presented, leased, waking or unsafe-to-sleep ones).
assert.doesNotMatch(mainSource, /closeIdleNativeBrowserViews/);
assert.match(mainSource, /await enforceNativeBrowserMemoryPolicy\(Date\.now\(\), \{ processMetrics \}\)/);
assert.match(mainSource, /planNativeTabCloses\(nativeBrowserMemoryTabs\(now\)/);
assert.match(mainSource, /planNativeTabSleeps\(nativeBrowserMemoryTabs\(now\), \{ now, policy, pressure \}\)/);
assert.match(mainSource, /if \(!\(await nativeTabSafeToSleep\(view\)\)\)/);
assert.match(mainSource, /presented: nativeTabPresented\(meta\),\s*leased: nativeBrowserLeaseHeld\(meta\)/);
assert.match(mainSource, /if \(meta\.closing \|\| nativeTabPresented\(meta\) \|\| nativeBrowserLeaseHeld\(meta\)\) return false;/);
assert.match(mainSource, /wc\.executeJavaScript\(NATIVE_EDIT_TRACKER_SCRIPT, true\)/);
// A sleeping tab stays in its chat's tab list and wakes on select or use.
assert.match(mainSource, /nativeBrowserSleepingTabs\.set\(nativeTabKey\(entry\.partition, entry\.tabId\), entry\)/);
assert.match(mainSource, /async function wakeNativeTabForRequest\(pathName, payload = \{\}\)/);
assert.match(mainSource, /await wakeNativeTabForRequest\(pathName, payload \|\| \{\}\)/);
assert.match(mainSource, /asleep: !!asleep,/);
// Settings from the gateway (stamp) and a run's end (keepPresented).
assert.match(mainSource, /case '\/policy': return applyNativeBrowserPolicy\(payload\);/);
assert.match(mainSource, /case '\/memory': return describeNativeBrowserMemory\(\);/);
assert.match(mainSource, /String\(payload\.policy\.stamp \|\| ''\) !== nativeBrowserPolicyStamp/);
assert.match(mainSource, /if \(keepPresented === true && sid\)/);
assert.match(mainSource, /nativeAdBlocker\.decide\(\{ url: details\.url, topUrl, resourceType: details\.resourceType \}\)/);
// Tab notes (and waiting site-permission requests) ride on every RPC reply.
assert.match(mainSource, /const withNotes = tabNotes\.length \? \{ \.\.\.out, tabNotes \} : out;/);
assert.match(mainSource, /return permissionRequests\.length \? \{ \.\.\.withNotes, permissionRequests \} : withNotes;/);

assert.match(mainSource, /nativeViewMeta\(view\)\.lastActivityAt = Date\.now\(\)/);
assert.match(mainSource, /shouldLogNativeBrowserResource\(\{/);

await import('./test-electron-native-browser-navigation.mjs');
await import('./test-electron-native-browser-view-contract.mjs');
await import('./test-electron-native-browser-navigation-wrapper.mjs');

console.log('Electron native browser resource policy checks passed.');

// Exercise the actual presentation loop with an older target and a newer
// attached tab. No native operations should reach an unrelated parked host.
{
  const start = mainSource.indexOf('function presentNativeView(');
  const end = mainSource.indexOf('function setNativeBrowserBounds(', start);
  const state = { attached: true, visible: true };
  const calls = [];
  const host = { isDestroyed: () => false };
  const views = new Map(['old', 'new', 'other'].map(tabId => [tabId, {
    tabId, partition: 'p', attached: tabId === 'new',
    automationHost: tabId === 'new' ? null : host,
  }]));
  const present = Function('nativeBrowserViews', 'nativeBrowserState', 'parkNativeBrowserView', 'attachNativeBrowserView', `
    let presentedNativePartition, presentedNativeTabId;
    const nativeViewMeta = v => v, nativeProfileFromPartition = () => '',
      getNativeTabRegistry = () => ({});
    ${mainSource.slice(start, end)}
    return presentNativeView;
  `)(views, state, v => {
    calls.push('park ' + v.tabId);
    Object.assign(v, { attached: false, automationHost: host });
  }, v => {
    calls.push('attach ' + v.tabId);
    Object.assign(v, { attached: true, automationHost: null });
  });
  present('p', 'old', 'session');
  assert.deepEqual(calls, ['park new', 'attach old']);
  state.visible = false;
  present('p', 'new', 'session');
  calls.length = 0;
  present('p', 'old', 'session');
  assert.deepEqual(calls, []);
  assert.equal(views.get('old').presented, true);
  assert.equal(views.get('new').presented, false);
}
