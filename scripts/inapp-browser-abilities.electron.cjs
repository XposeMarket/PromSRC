'use strict';
// Electron main script for scripts/test-inapp-browser-abilities.mjs.
// Real Chromium checks for the in-app browser abilities, using the helpers
// main.js uses:
//   - snapshot + clicks reach open shadow roots, a same-origin iframe and a
//     cross-origin iframe (native-browser-frames.js);
//   - typing into a field inside a cross-origin iframe;
//   - key chords with modifiers (Ctrl+A selects, Ctrl+Shift+K reaches the page);
//   - HTML5 drag-and-drop and a pointer-driven slider (native-browser-drag.js);
//   - page size, phone emulation, zoom and reset (native-browser-viewport.js).
// Writes one JSON result object to the last argv entry.
const { app, BrowserWindow, WebContentsView } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { startFixtureServer } = require('./fixtures/inapp-browser/server.cjs');
const frames = require(path.join(root, 'electron/native-browser-frames.js'));
const { DRAG_PROBE_ARM, DRAG_PROBE_READ, nativeDragPath, dragWithCdp, describeNativeDrag } = require(path.join(root, 'electron/native-browser-drag.js'));
const { normalizeSteps, runSteps, nativeKeyEventParams } = require(path.join(root, 'electron/native-browser-input.js'));
const viewport = require(path.join(root, 'electron/native-browser-viewport.js'));

const OUT = process.argv[process.argv.length - 1];
const results = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms))]);

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-inapp-abilities-'));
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

let wc;
let dbg;
const lastEvent = () => wc.executeJavaScript('(window.__events || []).slice(-1)[0] || ""', true);
const events = () => wc.executeJavaScript('(window.__events || []).slice()', true);

// The same trusted click main.js sends (sendNativeMouseClick).
async function cdpClick(x, y) {
  await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(80);
}

async function locateMain(payload, scroll = 'center') {
  return wc.executeJavaScript(frames.buildNativeLocateScript(frames.nativeDeepTarget(payload), { scroll }), true);
}

async function snapshot() {
  const main = await wc.executeJavaScript(frames.buildNativeSnapshotScript(), true);
  const framed = await frames.collectNativeFrameElements(wc, main);
  return { main, framed, all: [...main.elements, ...framed.elements] };
}

async function keys(list) {
  await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await runSteps(normalizeSteps({ keys: list }), (type, key, held) => dbg.sendCommand('Input.dispatchKeyEvent', nativeKeyEventParams(type, key, held)));
  await sleep(80);
}

const readViewport = () => wc.executeJavaScript(viewport.READ_VIEWPORT_SCRIPT, true);

app.whenReady().then(async () => {
  fixture = await startFixtureServer();
  const host = new BrowserWindow({
    show: false, paintWhenInitiallyHidden: true, width: 1280, height: 800, x: -9000, y: -9000,
    focusable: false, skipTaskbar: true, webPreferences: { backgroundThrottling: false },
  });
  host.showInactive();
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, partition: 'persist:abilities', backgroundThrottling: false } });
  host.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
  wc = view.webContents;
  dbg = wc.debugger;
  dbg.attach('1.3');
  await within(wc.loadURL(fixture.url('/')), 15_000, 'fixture');
  await sleep(1200); // the cross-origin frame loads after the page

  let snap;
  await step('snapshot', async () => {
    snap = await snapshot();
    const find = (name) => snap.all.find((e) => e.name === name);
    const text = frames.formatNativeSnapshot(snap.main, snap.framed.elements);
    return {
      mainElements: snap.main.elements.length,
      frameElements: snap.framed.elements.length,
      framesScanned: snap.framed.scanned,
      shadowButton: find('Shadow DOM button') || null,
      shadowInput: find('shadow input') || null,
      sameFrameButton: find('Same-origin frame button') || null,
      xoButton: find('XO button') || null,
      xoInput: find('type here') || null,
      xoLine: text.split('\n').find((l) => l.includes('XO button')) || '',
    };
  });

  await step('clickShadow', async () => {
    const ref = results.snapshot.shadowButton?.ref;
    const at = await locateMain({ ref });
    await cdpClick(at.x, at.y);
    return { ref, located: at.ok, last: await lastEvent() };
  });

  await step('clickSameOriginFrame', async () => {
    const ref = results.snapshot.sameFrameButton?.ref;
    const { located } = await frames.locateNativeFrameElement(wc, snap.framed.refs.get(ref));
    await cdpClick(located.x, located.y);
    return { ref, located, last: await lastEvent() };
  });

  await step('clickCrossOriginFrame', async () => {
    const ref = results.snapshot.xoButton?.ref;
    const { located, frame } = await frames.locateNativeFrameElement(wc, snap.framed.refs.get(ref));
    await cdpClick(located.x, located.y);
    return { ref, located, out: await frames.runInFrame(frame, 'document.getElementById("xo-out").textContent') };
  });

  await step('typeCrossOriginFrame', async () => {
    const ref = results.snapshot.xoInput?.ref;
    const { located, frame } = await frames.locateNativeFrameElement(wc, snap.framed.refs.get(ref));
    await cdpClick(located.x, located.y);
    wc.insertText('typed in a frame');
    await sleep(100);
    return { value: await frames.runInFrame(frame, 'document.getElementById("xo-input").value') };
  });

  await step('chordSelectAll', async () => {
    const at = await locateMain({ selector: '#chord-input' });
    await cdpClick(at.x, at.y);
    await keys(['Control', 'a']);
    return wc.executeJavaScript('(() => { const i = document.getElementById("chord-input"); return { start: i.selectionStart, end: i.selectionEnd, length: i.value.length, value: i.value }; })()', true);
  });

  await step('chordCtrlShiftK', async () => {
    const at = await locateMain({ selector: '#keys' });
    await cdpClick(at.x, at.y);
    await keys(['Control', 'Shift', 'k']);
    return { last: await lastEvent() };
  });

  await step('dragHtml5', async () => {
    const from = await locateMain({ selector: '#drag' }, 'nearest');
    const to = await locateMain({ selector: '#drop' }, 'nearest');
    await wc.executeJavaScript(DRAG_PROBE_ARM, true);
    // Benign guards (never refuse): count that every step was guarded.
    const guards = { hover: 0, press: 0, drop: 0 };
    const gesture = await dragWithCdp(dbg, from, to, { steps: 10, beforeHover: () => { guards.hover += 1; }, beforePress: () => { guards.press += 1; }, beforeDrop: () => { guards.drop += 1; } });
    await sleep(100);
    const probe = await wc.executeJavaScript(DRAG_PROBE_READ, true);
    return { ...describeNativeDrag(gesture.method, probe), events: (await events()).slice(-3), guards };
  });

  await step('dragPointer', async () => {
    const knob = await locateMain({ selector: '#slider-knob' }, 'nearest');
    await wc.executeJavaScript(DRAG_PROBE_ARM, true);
    const guards = { hover: 0, press: 0, drop: 0 };
    const to = { x: knob.x + 150, y: knob.y };
    const gesture = await dragWithCdp(dbg, knob, to, { steps: 12, beforeHover: () => { guards.hover += 1; }, beforePress: () => { guards.press += 1; }, beforeDrop: () => { guards.drop += 1; } });
    await sleep(100);
    const probe = await wc.executeJavaScript(DRAG_PROBE_READ, true);
    return { ...describeNativeDrag(gesture.method, probe), last: await lastEvent(), guards, pathLength: nativeDragPath(knob, to, 12).length };
  });

  // Isolated negative: an HTML5 drag refused by the FINAL guard (after dragEnter
  // and dragOver, right before the drop) is cancelled, not dropped; a normal drag
  // right after it still works.
  await step('dragHtml5RefusedThenWorks', async () => {
    const from = await locateMain({ selector: '#drag' }, 'nearest');
    const to = await locateMain({ selector: '#drop' }, 'nearest');
    let seen = false; let afterIntercept = 0;
    const onMessage = (_e, method) => { if (method === 'Input.dragIntercepted') seen = true; };
    dbg.on('message', onMessage);
    const droppedCount = async () => (await events()).filter((e) => e === 'dropped').length;
    const droppedEventsBefore = await droppedCount();
    await wc.executeJavaScript(DRAG_PROBE_ARM, true);
    let refusal = '';
    try {
      // After the intercept the guards are: dragEnter, dragOver, drop. Refuse the third.
      await dragWithCdp(dbg, from, to, { steps: 10, beforeDrop: () => { if (seen && ++afterIntercept === 3) throw new Error('test refusal before drop'); } });
    } catch (error) { refusal = String(error?.message || error); } finally { dbg.removeListener('message', onMessage); }
    await sleep(100);
    const refusedProbe = await wc.executeJavaScript(DRAG_PROBE_READ, true);
    const droppedEventsAfterRefusal = await droppedCount();
    await wc.executeJavaScript(DRAG_PROBE_ARM, true);
    const gesture = await dragWithCdp(dbg, from, to, { steps: 10 });
    await sleep(100);
    const probe = await wc.executeJavaScript(DRAG_PROBE_READ, true);
    return { refusal, afterIntercept, refused: describeNativeDrag('html5', refusedProbe), refusedDrop: refusedProbe?.drop || 0, droppedEventsBefore, droppedEventsAfterRefusal, then: describeNativeDrag(gesture.method, probe) };
  });

  // Isolated negative: a pointer drag refused right before the release at the
  // target goes back and releases at the start; a normal drag then still works.
  await step('dragPointerRefusedThenWorks', async () => {
    const knob = await locateMain({ selector: '#slider-knob' }, 'nearest');
    const to = { x: knob.x - 100, y: knob.y };
    const finalGuard = nativeDragPath(knob, to, 12).length + 1;
    let calls = 0; let refusal = '';
    try {
      await dragWithCdp(dbg, knob, to, { steps: 12, beforeDrop: () => { if (++calls === finalGuard) throw new Error('test refusal before release'); } });
    } catch (error) { refusal = String(error?.message || error); }
    await sleep(100);
    const back = await locateMain({ selector: '#slider-knob' }, 'nearest');
    const knob2 = back;
    await dragWithCdp(dbg, knob2, { x: knob2.x - 100, y: knob2.y }, { steps: 12 });
    await sleep(100);
    const moved = await locateMain({ selector: '#slider-knob' }, 'nearest');
    return { refusal, calls, finalGuard, startX: knob.x, refusedEndX: back.x, workedEndX: moved.x };
  });

  await step('viewport', async () => {
    const before = await readViewport();
    let state = null;
    const apply = async (request) => {
      const plan = viewport.planNativeViewport(request, state);
      await viewport.applyNativeViewport(wc, plan);
      state = plan.state;
      await sleep(250);
      return readViewport();
    };
    const phone = await apply({ mobile: true });
    const desktopAgain = await apply({ mobile: false });
    const sized = await apply({ width: 1024, height: 700 });
    const zoomed = await apply({ zoom: 1.25 });
    const reset = await apply({ reset: true });
    return { before, phone, desktopAgain, sized, zoomed, reset, zoomAfterReset: wc.getZoomFactor() };
  });

  finish(0);
}).catch((error) => { results.fatal = String(error?.stack || error); finish(5); });
