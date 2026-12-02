'use strict';
// Electron main script for scripts/test-inapp-browser-permissions.mjs.
// Real Chromium checks for in-app browser site permissions, wired the way
// main.js wires them (ensureNativeBrowserPermissionHandlers): nothing
// sensitive is granted before an answer, Block / Allow this time / Always
// allow behave, no answer = denied, checks never grant, harmless permissions
// (clipboard write) still work.
// Writes one JSON result object to the last argv entry.
const { app, BrowserWindow, WebContentsView } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { startFixtureServer } = require('./fixtures/inapp-browser/server.cjs');
const perms = require(path.join(root, 'electron/native-browser-permissions.js'));

const OUT = process.argv[process.argv.length - 1];
const results = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms))]);

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-perms-'));
app.setPath('userData', userData);
app.on('window-all-closed', () => {});
setTimeout(() => { results.watchdog = 'exceeded 100 s'; finish(4); }, 100_000).unref();

let fixture;
function finish(code = 0) {
  try { fs.writeFileSync(OUT, JSON.stringify(results, null, 2)); } catch {}
  Promise.resolve(fixture?.close()).catch(() => {}).finally(() => {
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch {}
    app.exit(code);
  });
}
async function step(name, fn) {
  try { results[name] = await within(Promise.resolve().then(fn), 20_000, name); }
  catch (error) { results[name] = { error: String(error?.message || error) }; }
}

const PARTITION = 'persist:perm-test';
const storeFile = path.join(userData, 'inapp-site-permissions.json');
const store = perms.createSitePermissionStore(storeFile);
const events = [];
const broker = perms.createNativePermissionBroker({ store, timeoutMs: 1500, onChange: (e) => events.push({ type: e.type, kinds: e.request.kinds, reason: e.request.reason, granted: e.request.granted }) });
let tabWc = null;
let onScreen = true; // the tab is the one on screen (main.js nativeTabOnScreen)
const asked = []; // every permission name the page asked for

// Same decisions as main.js ensureNativeBrowserPermissionHandlers.
function install(ses) {
  ses.setPermissionRequestHandler((wc, permission, callback, details = {}) => {
    asked.push(permission);
    const reply = (g) => { try { callback(g === true); } catch {} };
    const cls = perms.classifyNativePermission(permission);
    if (cls !== 'ask') return reply(cls === 'allow');
    const origin = perms.webOrigin(wc?.getURL?.() || '');
    if (!tabWc || wc.id !== tabWc.id || !origin) return reply(false);
    const requester = perms.webOrigin(details.requestingUrl);
    broker.request({ partition: PARTITION, origin, kinds: perms.nativePermissionKinds(permission, details), sessionId: 'chat-1', tabId: 't1',
      fromFrame: requester && requester !== origin ? requester : '', onScreen }, reply);
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details = {}) => {
    const origin = perms.webOrigin(wc?.getURL?.() || '') || perms.webOrigin(details.embeddingOrigin) || perms.webOrigin(requestingOrigin);
    return perms.decideNativePermissionCheck({ store, partition: PARTITION, origin, permission, mediaType: details.mediaType, onScreen });
  });
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, cb) => { try { cb({}); } catch {} });
}

// The page asks; the test answers the waiting request (or not) like the user would.
async function ask(code, decision, waitForPending = true) {
  const run = tabWc.executeJavaScript(code, true);
  if (decision) {
    const deadline = Date.now() + 4000;
    while (waitForPending && !broker.all().length && Date.now() < deadline) await sleep(20);
    const pending = broker.all();
    if (pending.length) broker.answer(pending[0].id, decision);
  }
  return run;
}
const GEO = `new Promise((resolve) => navigator.geolocation.getCurrentPosition(() => resolve('granted'), (e) => resolve('denied:' + e.code), { timeout: 4000 }))`;
const NOTIF = 'Notification.requestPermission()';
const CLIP_READ = `navigator.clipboard.readText().then(() => 'read', (e) => 'denied:' + e.name)`;
const CLIP_WRITE = `navigator.clipboard.writeText('prom-perm-test').then(() => 'written', (e) => 'denied:' + e.name)`;
const QUERY = (name) => `navigator.permissions.query({ name: ${JSON.stringify(name)} }).then((s) => s.state, (e) => 'error:' + e.name)`;

app.whenReady().then(async () => {
  fixture = await startFixtureServer();
  const host = new BrowserWindow({ show: false, paintWhenInitiallyHidden: true, width: 1000, height: 700, x: -9000, y: -9000, focusable: false, skipTaskbar: true });
  host.showInactive();
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, partition: PARTITION, backgroundThrottling: false } });
  host.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
  tabWc = view.webContents;
  install(tabWc.session);
  await within(tabWc.loadURL(fixture.url('/light?n=perms')), 10_000, 'page');
  const origin = perms.webOrigin(tabWc.getURL());
  // Clipboard calls need a focused document; a hidden host gets it the way
  // main.js gives it during actions (CDP focus emulation).
  tabWc.debugger.attach('1.3');
  await tabWc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });

  await step('defaultQuery', async () => ({ geolocation: await tabWc.executeJavaScript(QUERY('geolocation'), true), notifications: await tabWc.executeJavaScript(QUERY('notifications'), true) }));
  await step('geoBlock', async () => ({ page: await ask(GEO, 'block'), remembered: store.get(PARTITION, origin, 'geolocation') }));
  await step('geoBlockedAgain', async () => ({ page: await ask(GEO, null), pendingAfter: broker.all().length }));
  store.forget(PARTITION, origin, 'geolocation');
  await step('notifOnce', async () => ({ page: await ask(NOTIF, 'allow'), remembered: store.get(PARTITION, origin, 'notifications') || null }));
  await step('notifAlways', async () => ({ page: await ask(NOTIF, 'allow-always'), remembered: store.get(PARTITION, origin, 'notifications') }));
  await step('notifRemembered', async () => ({ page: await ask(NOTIF, null), pending: broker.all().length, query: await tabWc.executeJavaScript(QUERY('notifications'), true) }));
  await step('clipboardReadTimeout', async () => {
    events.length = 0;
    const page = await ask(CLIP_READ, null);
    return { page, timedOut: events.some((e) => e.type === 'settled' && e.reason === 'timeout') };
  });
  await step('clipboardWrite', async () => ({ page: await ask(CLIP_WRITE, null), pending: broker.all().length }));
  // A remembered allow for location applies on screen, but a hidden (agent) tab is asked again.
  await step('hiddenTabAsksAgain', async () => {
    store.set(PARTITION, origin, 'geolocation', 'allow');
    const onScreenPage = await ask(GEO, null);
    onScreen = false;
    const hiddenRun = tabWc.executeJavaScript(GEO, true);
    const deadline = Date.now() + 4000;
    while (!broker.all().length && Date.now() < deadline) await sleep(20);
    const waiting = broker.all().map((r) => ({ kinds: r.kinds, onScreen: r.onScreen, canAlways: r.canAlways }));
    if (broker.all()[0]) broker.answer(broker.all()[0].id, 'block');
    const hiddenPage = await hiddenRun;
    onScreen = true;
    store.forget(PARTITION, origin, 'geolocation');
    return { onScreenPage, waiting, hiddenPage };
  });
  await step('screenCapture', async () => ({ page: await tabWc.executeJavaScript(`navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'granted', (e) => 'denied:' + e.name)`, true), pending: broker.all().length }));
  await step('storeFile', async () => {
    const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    return { keys: Object.keys(saved.sites), entries: store.list().map((e) => `${e.kind}:${e.decision}`) };
  });
  await step('tabClosedDenies', async () => {
    const run = tabWc.executeJavaScript(GEO, true);
    const deadline = Date.now() + 4000;
    while (!broker.all().length && Date.now() < deadline) await sleep(20);
    broker.dropTab(PARTITION, 't1');
    return { page: await run };
  });
  results.asked = [...new Set(asked)];
  finish(0);
}).catch((error) => { results.fatal = String(error?.stack || error); finish(5); });
