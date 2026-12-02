import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const {
  getNativeBrowserViewImplementations,
  prepareNativeBrowserWebContents,
} = require('../electron/native-browser-view.js');

class FakeWebContents extends EventEmitter {
  loadURL(url) { return Promise.resolve(url); }
  stop() {}
}

const wc = new FakeWebContents();
const firstController = prepareNativeBrowserWebContents(wc);
const secondController = prepareNativeBrowserWebContents(wc);
assert.ok(firstController, 'navigation controller should be installed');
assert.equal(secondController, firstController, 'preparing the same WebContents must be idempotent');
assert.equal(wc.__prometheusNavigationPrepared, true);

class FakeView {
  constructor() { this.webContents = new FakeWebContents(); }
}
const mainWindow = {
  isDestroyed: () => false,
  contentView: { addChildView() {}, removeChildView() {} },
};
const implementations = getNativeBrowserViewImplementations({
  mainWindow,
  WebContentsView: FakeView,
  BrowserView: null,
});
assert.equal(implementations.length, 1);
const view = new implementations[0].Constructor();
assert.equal(view.webContents.__prometheusNavigationPrepared, true);

// Keep the native-browser contract test close to the view wrapper: these
// routes are intentionally exercised by the gateway without importing the
// Electron main process (which would require a running app).
const mainSource = fs.readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
assert.match(mainSource, /function closeNativeBrowserSession\(/, 'native browser must expose an authoritative session close path');
assert.match(mainSource, /case '\/close'/, 'native browser RPC must expose session close');
assert.match(mainSource, /case '\/drag': return dragNativeBrowserSurface\(payload\)/, 'native browser RPC must expose drag');
assert.match(mainSource, /case '\/viewport': return viewportNativeBrowserSurface\(payload\)/, 'native browser RPC must expose viewport');
assert.match(mainSource, /collectNativeFrameElements\(wc, result\)/, 'snapshots must include iframe elements');
assert.match(mainSource, /meta\.frameRefs\?\.get\(Number\(payload\.ref\)\)/, 'frame refs must route clicks and fills into their frame');
assert.match(mainSource, /nativeKeyEventParams\(type, key, held\)/, 'key chords must carry modifiers');
// Site permissions: every in-app session gets the handlers before its first page loads.
assert.match(mainSource, /function ensureNativeBrowserNetworkObserver\(view, partition\) \{[\s\S]{0,200}ensureNativeBrowserPermissionHandlers\(networkSession, key\)/, 'permission handlers are installed with the network observer');
assert.match(mainSource, /networkSession\.setPermissionRequestHandler\(/, 'in-app sessions must not keep Electron\'s grant-everything default');
assert.match(mainSource, /networkSession\.setPermissionCheckHandler\(/);
assert.match(mainSource, /networkSession\.setDevicePermissionHandler\?\.\(\(\) => false\)/);
assert.match(mainSource, /wc\.on\('select-bluetooth-device', \(event, _list, callback\) => \{ event\.preventDefault\(\); try \{ callback\(''\); \} catch \{\} \}\);/, 'Web Bluetooth must never let Electron pick a device for the page');
assert.match(mainSource, /requestingOrigin, onScreen: target/, 'the permission check must pass the frame\'s requesting origin');
assert.match(mainSource, /networkSession\.setDisplayMediaRequestHandler\?\.\(/);
assert.match(mainSource, /new WeakSet\(\)/, 'handlers are tracked per Session object');
assert.match(mainSource, /case '\/console'/, 'native browser RPC must expose console diagnostics');
assert.match(mainSource, /case '\/network'/, 'native browser RPC must expose network diagnostics');
assert.match(mainSource, /case '\/dialog-arm'/, 'native browser RPC must let a tool choose the answer to a page dialog');
assert.match(mainSource, /operationWarning:/, 'native tab creation must preserve successful creation when navigation warns');
assert.match(mainSource, /nativeBrowserNetworkSessions/, 'native network diagnostics must retain bounded per-partition state');

const preloadSource = fs.readFileSync(new URL('../electron/preload.js', import.meta.url), 'utf8');
assert.match(preloadSource, /native-browser:close/, 'native browser preload bridge must expose session close');

const { readBrowserGatewaySource } = await import('./lib/gateway-split-source.mjs');
const gatewaySource = readBrowserGatewaySource();
assert.match(gatewaySource, /recoverInHouseSessionMapping\(/, 'gateway must recover native mappings from Electron state');
assert.match(gatewaySource, /callInHouseBrowser\('console'/, 'gateway must route console diagnostics to the native lane');
assert.match(gatewaySource, /callInHouseBrowser\('network'/, 'gateway must route network diagnostics to the native lane');
assert.match(gatewaySource, /browserScrollCollectInHouse\(/, 'gateway must support native bulk scroll collection');
assert.match(gatewaySource, /browserRunSmokeStepsInHouse\(/, 'gateway smoke tests must execute steps in the native lane');
// Scope the stub check to the browserScrollCollect body itself: the gateway
// source is now a multi-module layer, so a dotall match across the whole
// concatenation would hit unrelated tools that still use the stub message.
const scrollCollectStart = gatewaySource.indexOf('export async function browserScrollCollect(');
assert.ok(scrollCollectStart >= 0, 'browserScrollCollect must exist in the gateway layer');
const scrollCollectNext = gatewaySource.indexOf('\nexport ', scrollCollectStart + 1);
const scrollCollectBody = gatewaySource.slice(scrollCollectStart, scrollCollectNext === -1 ? undefined : scrollCollectNext);
assert.doesNotMatch(scrollCollectBody, /inHouseUnsupportedToolMessage/, 'bulk scroll collection must not remain an in-house unsupported stub');
assert.match(gatewaySource, /recoverStuckPrometheusChrome\(/, 'gateway must have a scoped recovery path for wedged managed CDP targets');

console.log('Electron native browser view wrapper contract passed.');
