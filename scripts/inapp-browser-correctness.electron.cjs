'use strict';
// Electron main script for scripts/test-inapp-browser-correctness.mjs.
// Drives the in-app browser helper modules against real Chromium, in the same
// shape main.js uses: a WebContentsView parked in a hidden, off-screen,
// non-focusable host window. Writes one JSON result object to argv[2].
const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { startFixtureServer } = require('./fixtures/inapp-browser/server.cjs');
const {
  PROMPT_BRIDGE_CHANNEL, handlePromptBridgeIpc, installNativeDialogHandling, armNativeDialog, takeUnreportedNativeDialogs, describeNativeDialogs,
} = require(path.join(root, 'electron/native-browser-dialogs.js'));
const { buildNativeFillScript } = require(path.join(root, 'electron/native-browser-forms.js'));
const { loadNativeUrlWithBudget, withNativePageTimeout, assertNativeTabUsable } = require(path.join(root, 'electron/native-browser-errors.js'));
const { captureClickedDownload } = require(path.join(root, 'electron/browser-download.cjs'));

const OUT = process.argv[process.argv.length - 1];
const results = {};
const record = (name, value) => { results[name] = value; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms))]);

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-correctness-'));
app.setPath('userData', userData);
ipcMain.on(PROMPT_BRIDGE_CHANNEL, handlePromptBridgeIpc);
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

function makeTab(host, partition) {
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'electron/inhouse-browser-preload.js'), partition, backgroundThrottling: false } });
  host.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
  const meta = { tabId: partition };
  view.webContents.on('render-process-gone', (_e, details = {}) => { meta.crashed = { reason: details.reason || '', exitCode: details.exitCode }; });
  installNativeDialogHandling(view.webContents, meta, {});
  return { view, wc: view.webContents, meta };
}

async function cdpClick(wc, selector, button = 'left') {
  const { x, y } = await wc.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`, true);
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  // Same events main.js sendNativeMouseClick sends, including the held-button mask.
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: 1 });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 });
}

const events = (wc) => wc.executeJavaScript('window.__events || []', true);
async function waitForEvent(wc, pattern, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const list = await events(wc).catch(() => []);
    const hit = list.find((e) => pattern.test(String(e)));
    if (hit) return hit;
    await sleep(60);
  }
  return null;
}

async function step(name, fn) {
  try { record(name, await within(Promise.resolve().then(fn), 15_000, name)); }
  catch (error) { record(name, { error: String(error?.message || error) }); }
}

app.whenReady().then(async () => {
  fixture = await startFixtureServer();
  const host = new BrowserWindow({
    show: false, paintWhenInitiallyHidden: true, width: 1280, height: 800, x: -9000, y: -9000,
    focusable: false, skipTaskbar: true, webPreferences: { backgroundThrottling: false },
  });
  host.showInactive();
  const tab = makeTab(host, 'persist:correctness-main');
  const { wc, meta } = tab;

  // Popups: allow + adopt the WebContents Chromium created (main.js does the same).
  const popups = [];
  wc.setWindowOpenHandler(() => ({
    action: 'allow',
    createWindow: (options) => {
      const popupView = new WebContentsView({ webContents: options.webContents });
      host.contentView.addChildView(popupView);
      popupView.setBounds({ x: 0, y: 0, width: 600, height: 400 });
      popups.push(popupView.webContents);
      popupView.webContents.once('destroyed', () => { popups.closedCount = (popups.closedCount || 0) + 1; });
      return popupView.webContents;
    },
  }));

  await within(wc.loadURL(fixture.url('/')), 15_000, 'fixture load');

  await step('alert', async () => {
    await cdpClick(wc, '#btn-alert');
    return { page: await waitForEvent(wc, /^alert closed$/) };
  });
  await step('confirmDefault', async () => {
    await cdpClick(wc, '#btn-confirm');
    return { page: await waitForEvent(wc, /^confirm=/) };
  });
  await step('confirmArmed', async () => {
    await wc.executeJavaScript('window.__events = []', true);
    await armNativeDialog(wc, meta, { accept: true });
    await cdpClick(wc, '#btn-confirm');
    return { page: await waitForEvent(wc, /^confirm=/) };
  });
  await step('promptDefault', async () => {
    await wc.executeJavaScript('window.__events = []', true);
    await cdpClick(wc, '#btn-prompt');
    return { page: await waitForEvent(wc, /^prompt=/) };
  });
  await step('promptArmed', async () => {
    await wc.executeJavaScript('window.__events = []', true);
    const arm = await armNativeDialog(wc, meta, { accept: true, text: 'hi there' });
    if (!arm.promptReady) throw new Error('Real preload bridge did not attest on the fixture page');
    await cdpClick(wc, '#btn-prompt');
    return { page: await waitForEvent(wc, /^prompt=/) };
  });
  // #1116: embedded frames' confirms are unverified (always Cancel, grant kept);
  // the main page's confirm on the same page still gets the grant.
  await step('confirmEmbedded', async () => {
    await wc.executeJavaScript('window.__events = []', true);
    const ready = await armNativeDialog(wc, meta, { accept: true });
    const origin = fixture.url('').replace(/\/$/, '');
    const xo = wc.mainFrame.frames.find((f) => /^http/.test(f.url) && !f.url.startsWith(origin));
    const same = wc.mainFrame.frames.find((f) => f.url === 'about:srcdoc');
    const xoAnswer = await xo.executeJavaScript('confirm("embedded confirm")', true);
    const sameAnswer = await same.executeJavaScript('confirm("srcdoc confirm")', true);
    const held = !!meta.dialogArm;
    await cdpClick(wc, '#btn-confirm');
    return { ready: [ready.promptReady, ready.confirmReady], xoAnswer, sameAnswer, held, page: await waitForEvent(wc, /^confirm=/), heldAfter: !!meta.dialogArm };
  });
  // Readiness reads identity natively: a selectively replaced function is not
  // ready, a page getter is never run, and the held answer is not used.
  await step('readinessSelective', async () => {
    await wc.executeJavaScript('window.confirm = () => true; 1', true);
    const confirmOnly = await armNativeDialog(wc, meta, { accept: true });
    await wc.executeJavaScript("Object.defineProperty(window, 'prompt', { configurable: true, get() { window.__getterRan = true; return () => 'page'; } }); 1", true);
    const getter = await armNativeDialog(wc, meta, { accept: true });
    const getterRan = await wc.executeJavaScript('window.__getterRan === true', true);
    const held = !!meta.dialogArm;
    meta.dialogArm = null;
    await within(wc.loadURL(fixture.url('/')), 15_000, 'fixture reload');
    return { confirmOnly: [confirmOnly.promptReady, confirmOnly.confirmReady], getter: [getter.promptReady, getter.confirmReady], getterRan, held };
  });
  await step('notWedged', async () => ({ value: await within(wc.executeJavaScript('6 * 7', true), 2000, 'post-dialog eval') }));
  await sleep(200);
  await step('dialogReports', async () => describeNativeDialogs(takeUnreportedNativeDialogs([meta])));

  await step('contextMenu', async () => {
    await wc.executeJavaScript('window.__events = []', true);
    await cdpClick(wc, '#ctx', 'right');
    return { page: await waitForEvent(wc, /^contextmenu at/) };
  });

  const fill = (selector, value) => wc.executeJavaScript(buildNativeFillScript(`document.querySelector(${JSON.stringify(selector)})`, value), true);
  await step('fillSelect', async () => ({ byValue: await fill('#native-select', 'three'), byLabel: await fill('#native-select', 'Two'), missing: await fill('#native-select', 'nine') }));
  await step('fillDate', async () => ({ iso: await fill('#date-input', '2026-12-02'), us: await fill('#date-input', '12/24/2026'), bad: await fill('#date-input', 'tomorrow') }));
  await step('fillRange', async () => ({ exact: await fill('#range-input', '77'), page: await waitForEvent(wc, /^range=77$/) }));
  await step('fillColor', async () => fill('#color-input', 'f00'));

  await step('popupOpener', async () => {
    await wc.executeJavaScript('window.__events = []', true);
    await cdpClick(wc, '#btn-oauth-popup');
    const msg = await waitForEvent(wc, /^msg=/, 6000);
    await sleep(900);
    return { page: msg, adopted: popups.length, closedItself: popups.closedCount || 0 };
  });

  await step('blobDownload', async () => {
    const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-download-'));
    try {
      const out = await captureClickedDownload(wc, { spool: path.basename(spool), timeoutMs: 8000 }, () => cdpClick(wc, '#btn-blob'));
      return { filename: out.filename, bytes: fs.readFileSync(path.join(spool, 'payload'), 'utf8') };
    } finally {
      fs.rmSync(spool, { recursive: true, force: true });
    }
  });

  await step('beforeunloadNavigation', async () => {
    await within(wc.loadURL(fixture.url('/leave')), 8000, 'leave page');
    // A trusted gesture so Chromium honours the beforeunload prompt.
    await cdpClick(wc, 'p');
    const r = await loadNativeUrlWithBudget(wc, fixture.url('/light?n=after-leave'), 8000);
    return { url: wc.getURL(), result: r, reports: describeNativeDialogs(takeUnreportedNativeDialogs([meta])) };
  });

  await step('slowLoad', async () => {
    const started = Date.now();
    const r = await loadNativeUrlWithBudget(wc, fixture.url('/slow?ms=4000'), 1500);
    const returnedAfterMs = Date.now() - started;
    await sleep(3500);
    return { ...r, returnedAfterMs, finishedTitle: wc.getTitle() };
  });

  await step('refusedLoad', async () => {
    // A port that was just free and is now closed (Chromium blocks low ports as unsafe).
    const probe = require('net').createServer();
    const closedPort = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); }));
    try { await loadNativeUrlWithBudget(wc, `http://127.0.0.1:${closedPort}/`, 8000); return { error: null }; }
    catch (error) { return { message: String(error.message) }; }
  });

  // Hung and crashed renderers get their own tab.
  const bad = makeTab(host, 'persist:correctness-bad');
  await step('hungPage', async () => {
    await within(bad.wc.loadURL(fixture.url('/hang')), 8000, 'hang page');
    await sleep(1200);
    try { await withNativePageTimeout(bad.wc.executeJavaScript('1', true), 2000, bad.meta, 'the snapshot'); return { error: null }; }
    catch (error) { return { message: String(error.message) }; }
  });
  await step('crashedPage', async () => {
    const gone = new Promise((resolve) => bad.wc.once('render-process-gone', () => setTimeout(resolve, 50)));
    bad.wc.forcefullyCrashRenderer();
    await within(gone, 8000, 'render-process-gone');
    try { assertNativeTabUsable(bad.meta); return { error: null }; }
    catch (error) { return { message: String(error.message), crashed: bad.meta.crashed }; }
  });

  finish(0);
}).catch((error) => { results.fatal = String(error?.stack || error); finish(5); });
