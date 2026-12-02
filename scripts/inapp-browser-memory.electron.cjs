'use strict';
// Electron main script for scripts/test-inapp-browser-memory.mjs.
// Real Chromium checks for the in-app browser memory guardrails:
//   - ad/tracker blocking (native-browser-adblock.js) wired the way main.js
//     wires it (session.webRequest.onBeforeRequest, page URL from the tab),
//     measured in renderer processes and in requests that reached the server;
//   - the sleep safety check (NATIVE_SLEEP_SAFETY_SCRIPT) on a clean page, an
//     edited field, a non-empty editor and playing audio.
// Writes one JSON result object to the last argv entry.
const { app, BrowserWindow, WebContentsView } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { startFixtureServer } = require('./fixtures/inapp-browser/server.cjs');
const { createNativeAdBlocker } = require(path.join(root, 'electron/native-browser-adblock.js'));
const { NATIVE_SLEEP_SAFETY_SCRIPT, NATIVE_EDIT_TRACKER_SCRIPT } = require(path.join(root, 'electron/native-browser-memory.js'));
const { buildNativeFillScript } = require(path.join(root, 'electron/native-browser-forms.js'));

// Every host resolves to the local fixture (no real network), and audio may
// start without a click so the media check is deterministic.
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * 127.0.0.1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const OUT = process.argv[process.argv.length - 1];
const results = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms))]);

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-memory-'));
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

function makeTab(host, partition) {
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, partition, backgroundThrottling: false } });
  host.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
  return { view, wc: view.webContents };
}

// Same wiring as main.js ensureNativeBrowserNetworkObserver.
function installBlocker(wc, blocker) {
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    let cancel = false;
    try {
      const topUrl = details.webContentsId === wc.id && !wc.isDestroyed() ? wc.getURL() : '';
      cancel = blocker.decide({ url: details.url, topUrl, resourceType: details.resourceType }).block === true;
    } catch {}
    callback({ cancel });
  });
}

const renderers = () => app.getAppMetrics().filter((m) => m.type === 'Tab').length;
const adFrameHits = () => fixture.hits.filter((h) => h.path === '/adframe').length;
const adScriptHits = () => fixture.hits.filter((h) => h.path === '/adscript.js').length;

async function settle(base, ms = 6000) {
  // Wait until the renderer count stops changing (iframes spin up their own processes).
  const deadline = Date.now() + ms;
  let last = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    const n = renderers();
    stable = n === last ? stable + 1 : 0;
    last = n;
    if (stable >= 4) break;
    await sleep(250);
  }
  return last - base;
}

async function loadAds(wc) {
  await within(wc.loadURL(fixture.url('/ads?n=6')), 15_000, 'ads page');
}

const safety = (wc) => wc.executeJavaScript(NATIVE_SLEEP_SAFETY_SCRIPT, true);

app.whenReady().then(async () => {
  fixture = await startFixtureServer();
  const host = new BrowserWindow({
    show: false, paintWhenInitiallyHidden: true, width: 1280, height: 800, x: -9000, y: -9000,
    focusable: false, skipTaskbar: true, webPreferences: { backgroundThrottling: false },
  });
  host.showInactive();
  await sleep(500);

  await step('adsUnblocked', async () => {
    const base = renderers();
    const before = adFrameHits();
    const tab = makeTab(host, 'persist:memory-ads-off');
    await loadAds(tab.wc);
    const extraRenderers = await settle(base);
    const out = { extraRenderers, adFrames: adFrameHits() - before, adScriptRan: await tab.wc.executeJavaScript('window.__adScriptRan === true', true) };
    host.contentView.removeChildView(tab.view);
    tab.wc.close();
    await sleep(1500);
    return out;
  });

  const blocker = createNativeAdBlocker();
  const blocked = makeTab(host, 'persist:memory-ads-on');
  installBlocker(blocked.wc, blocker);
  // Same as main.js: every page gets the typing tracker at dom-ready.
  blocked.wc.on('dom-ready', () => { blocked.wc.executeJavaScript(NATIVE_EDIT_TRACKER_SCRIPT, true).catch(() => {}); });
  await step('adsBlocked', async () => {
    const base = renderers();
    const before = adFrameHits();
    const scriptsBefore = adScriptHits();
    await loadAds(blocked.wc);
    const extraRenderers = await settle(base);
    return {
      extraRenderers,
      adFrames: adFrameHits() - before,
      adScripts: adScriptHits() - scriptsBefore,
      adScriptRan: await blocked.wc.executeJavaScript('window.__adScriptRan === true', true),
      firstPartyRan: await blocked.wc.executeJavaScript('window.__firstPartyRan === true', true),
      blockedRequests: blocker.snapshot().blockedRequests,
    };
  });

  await step('adsAllowedSite', async () => {
    blocker.configure({ allowSites: ['127.0.0.1'] });
    const before = adFrameHits();
    await loadAds(blocked.wc);
    await sleep(1500);
    return { adFrames: adFrameHits() - before, adScriptRan: await blocked.wc.executeJavaScript('window.__adScriptRan === true', true) };
  });

  await step('sleepSafeClean', async () => {
    await within(blocked.wc.loadURL(fixture.url('/')), 15_000, 'fixture');
    return safety(blocked.wc);
  });
  await step('sleepSafeEditedField', async () => {
    const fill = await blocked.wc.executeJavaScript(buildNativeFillScript('document.querySelector("#date-input")', '2026-12-02'), true);
    return { fill: fill?.after, ...(await safety(blocked.wc)) };
  });
  await step('sleepSafeChangedSelect', async () => {
    await within(blocked.wc.loadURL(fixture.url('/')), 15_000, 'fixture');
    const fill = await blocked.wc.executeJavaScript(buildNativeFillScript('document.querySelector("#native-select")', 'three'), true);
    return { fill: fill?.after, ...(await safety(blocked.wc)) };
  });
  await step('sleepSafeEditor', async () => {
    await within(blocked.wc.loadURL(fixture.url('/light?n=editor')), 10_000, 'light');
    await sleep(200);
    // An editor that loaded with text is not an edit...
    await blocked.wc.executeJavaScript('(() => { const d = document.createElement("div"); d.id = "ed"; d.contentEditable = "true"; d.textContent = "loaded text"; document.body.append(d); })()', true);
    const untouched = await safety(blocked.wc);
    // ...typing into it (real input events, like an agent typing a reply) is.
    await blocked.wc.executeJavaScript('(() => { const d = document.getElementById("ed"); d.focus(); const r = document.createRange(); r.selectNodeContents(d); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()', true);
    blocked.wc.insertText(' and my draft reply');
    await sleep(200);
    return { untouched, typed: await safety(blocked.wc), text: await blocked.wc.executeJavaScript('document.getElementById("ed").innerText', true) };
  });
  await step('sleepSafeAudio', async () => {
    await within(blocked.wc.loadURL(fixture.url('/light?n=audio')), 10_000, 'light');
    // A one-second 440 Hz WAV built in the page, looping.
    const playing = await blocked.wc.executeJavaScript(`(async () => {
      const rate = 8000, n = rate, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
      const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(i / rate * 2 * Math.PI * 440) * 8000, true);
      const a = new Audio(URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
      a.loop = true; document.body.append(a); window.__audio = a;
      await a.play();
      await new Promise((r) => setTimeout(r, 400));
      return !a.paused;
    })()`, true);
    const whilePlaying = await safety(blocked.wc);
    await blocked.wc.executeJavaScript('window.__audio.pause()', true);
    return { playing, whilePlaying, afterPause: await safety(blocked.wc) };
  });

  finish(0);
}).catch((error) => { results.fatal = String(error?.stack || error); finish(5); });
