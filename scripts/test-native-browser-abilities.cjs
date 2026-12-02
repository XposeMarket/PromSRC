'use strict';
// Pure-logic regression for the in-app browser abilities (runs in CI):
// frame matching, snapshot text, key chord events, drag planning and the
// viewport plan. The real-Chromium half is scripts/test-inapp-browser-abilities.mjs.
//   node scripts/test-native-browser-abilities.cjs
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const frames = require(path.join(root, 'electron/native-browser-frames.js'));
const drag = require(path.join(root, 'electron/native-browser-drag.js'));
const input = require(path.join(root, 'electron/native-browser-input.js'));
const viewport = require(path.join(root, 'electron/native-browser-viewport.js'));

// --- frames -----------------------------------------------------------------
{
  const descriptors = [
    { idx: 0, name: '', src: '', shown: true },                       // srcdoc frame
    { idx: 1, name: 'pay', src: 'https://pay.example/x', shown: true },
    { idx: 2, name: '', src: 'https://ads.example/a', shown: false },
    { idx: 3, name: '', src: 'https://video.example/v', shown: true },
  ];
  const children = [
    { key: 'a', name: '', url: 'https://video.example/v' },  // matched by URL
    { key: 'b', name: 'pay', url: 'https://pay.example/moved' }, // matched by name after navigating
    { key: 'c', name: '', url: 'about:srcdoc' },             // left over -> document order
    { key: 'd', name: '', url: 'https://ads.example/a' },
  ];
  const m = frames.matchChildFrames(children, descriptors);
  assert.equal(m.get('a').idx, 3);
  assert.equal(m.get('b').idx, 1);
  assert.equal(m.get('d').idx, 2);
  assert.equal(m.get('c').idx, 0);
  assert.equal(frames.matchChildFrames([], descriptors).size, 0);
  assert.equal(frames.matchChildFrames([{ key: 'x', name: '', url: 'about:blank' }], []).size, 0);

  const text = frames.formatNativeSnapshot(
    { title: 'Shop', url: 'https://shop.example/', elements: [{ ref: 1, role: 'button', name: 'Buy', isInput: false }] },
    [{ ref: 2, role: 'input', name: 'Card number', isInput: true, frame: 'pay.example' }],
  );
  assert.equal(text, 'Page: Shop\nURL: https://shop.example/\nElements (2):\n@1 [button] Buy\n@2 [INPUT input] Card number (in frame pay.example)');

  // The deep target finds a ref or selector through shadow roots and never
  // interpolates raw selector text into code.
  const expr = frames.nativeDeepTarget({ selector: '"]); alert(1); (["' });
  assert.ok(expr.includes(JSON.stringify('"]); alert(1); (["')));
  assert.match(frames.nativeDeepTarget({ ref: 7 }), /data-prometheus-native-ref=\\"7\\"/);
  assert.match(frames.buildNativeLocateScript('null', { scroll: 'none' }), /^\(\(\) => \{[\s\S]*Target element not found/);
  assert.doesNotMatch(frames.buildNativeLocateScript('null', { scroll: 'none' }), /scrollIntoView/);
  assert.match(frames.buildNativeLocateScript('null', { scroll: 'nearest' }), /block: "nearest"/);
}

// --- key chords -------------------------------------------------------------
{
  const k = (name) => input.normalizeKey(name);
  const ctrl = k('Control'); const shift = k('Shift'); const a = k('a'); const kk = k('k');
  // Ctrl+A: a shortcut, so no text is typed.
  const down = input.nativeKeyEventParams('keyDown', a, [ctrl, a], 'win32');
  assert.equal(down.modifiers, 2);
  assert.equal(down.text, undefined);
  assert.equal(down.code, 'KeyA');
  // Ctrl+Shift+K reaches the page as key "K" with both modifiers.
  const k3 = input.nativeKeyEventParams('keyDown', kk, [ctrl, shift, kk], 'win32');
  assert.equal(k3.modifiers, 10);
  assert.equal(k3.key, 'K');
  // Shift+a alone types "A"; a plain key types itself.
  assert.equal(input.nativeKeyEventParams('keyDown', a, [shift, a], 'win32').text, 'A');
  assert.equal(input.nativeKeyEventParams('keyDown', a, [a], 'win32').text, 'a');
  assert.equal(input.nativeKeyEventParams('keyUp', a, [ctrl], 'win32').text, undefined);
  // macOS: Cmd shortcuts carry the editing command.
  assert.deepEqual(input.nativeKeyEventParams('keyDown', a, [k('Meta'), a], 'darwin').commands, ['selectAll']);
  assert.equal(input.nativeKeyEventParams('keyDown', a, [ctrl, a], 'darwin').commands, undefined);
  assert.deepEqual(input.nativeKeyEventParams('keyDown', k('z'), [k('Meta'), shift, k('z')], 'darwin').commands, ['redo']);
}
(async () => {
  // runSteps reports the held keys: keyDown includes the key, keyUp does not.
  const seen = [];
  await input.runSteps(input.normalizeSteps({ keys: ['Control', 'Shift', 'k'] }), async (type, key, held) => {
    seen.push(`${type}:${key.accelerator}:${input.nativeKeyModifiers(held)}`);
  });
  assert.deepEqual(seen, ['keyDown:Control:2', 'keyDown:Shift:10', 'keyDown:K:10', 'keyUp:K:10', 'keyUp:Shift:2', 'keyUp:Control:0']);

  // --- drag -----------------------------------------------------------------
  const pathPts = drag.nativeDragPath({ x: 0, y: 0 }, { x: 100, y: 50 }, 4);
  assert.deepEqual(pathPts, [{ x: 25, y: 13 }, { x: 50, y: 25 }, { x: 75, y: 38 }, { x: 100, y: 50 }]);
  assert.equal(drag.nativeDragPath({ x: 0, y: 0 }, { x: 1, y: 1 }, 1).length, 2, 'at least 2 moves');
  assert.equal(drag.nativeDragPath({ x: 0, y: 0 }, { x: 1, y: 1 }, 500).length, 80, 'at most 80 moves');
  assert.deepEqual(drag.nativeDragEnd({ ref: 4 }, 'start'), { ref: 4 });
  assert.deepEqual(drag.nativeDragEnd({ selector: '#a' }, 'start'), { selector: '#a' });
  assert.deepEqual(drag.nativeDragEnd({ x: 10.6, y: -3 }, 'end'), { x: 11, y: 0 });
  assert.throws(() => drag.nativeDragEnd({}, 'end'), /Drag end needs a ref, a selector, or x and y/);
  assert.deepEqual(drag.describeNativeDrag('html5', { drop: 1 }), { method: 'html5', dropped: true });
  assert.match(drag.describeNativeDrag('html5', { drop: 0 }).warning, /did not accept the drop/);
  assert.match(drag.describeNativeDrag('pointer', { pointerdown: 0 }).warning, /did not receive the press/);
  assert.deepEqual(drag.describeNativeDrag('pointer', { pointerdown: 1, pointermove: 9 }), { method: 'pointer', moves: 9 });

  // The CDP gesture: press, moves, HTML5 drop when Chromium hands over drag data, release.
  const sent = [];
  const listeners = [];
  const fakeDbg = {
    on: (_e, fn) => listeners.push(fn),
    removeListener: (_e, fn) => listeners.splice(listeners.indexOf(fn), 1),
    sendCommand: async (method, params) => {
      sent.push(`${method}:${params?.type || params?.enabled}`);
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) {
        listeners.forEach((fn) => fn({}, 'Input.dragIntercepted', { data: { items: [], dragOperationsMask: 1 } }));
      }
    },
  };
  assert.deepEqual(await drag.dragWithCdp(fakeDbg, { x: 1, y: 1 }, { x: 50, y: 1 }, { steps: 3 }), { method: 'html5' });
  assert.deepEqual(sent, [
    'Input.setInterceptDrags:true', 'Input.dispatchMouseEvent:mouseMoved', 'Input.dispatchMouseEvent:mousePressed',
    'Input.dispatchMouseEvent:mouseMoved', 'Input.dispatchDragEvent:dragEnter', 'Input.dispatchDragEvent:dragOver',
    'Input.dispatchDragEvent:drop', 'Input.dispatchMouseEvent:mouseReleased', 'Input.setInterceptDrags:false',
  ]);
  assert.equal(listeners.length, 0, 'the listener is removed');

  // --- viewport ---------------------------------------------------------------
  const phone = viewport.planNativeViewport({ mobile: true });
  assert.deepEqual(phone.metrics, { width: 390, height: 844, mobile: true });
  const tall = viewport.planNativeViewport({ height: 700 }, phone.state);
  assert.deepEqual(tall.metrics, { width: 390, height: 700, mobile: true }, 'a partial change keeps the rest');
  const off = viewport.planNativeViewport({ mobile: false }, { metrics: phone.metrics, zoom: 1.5 });
  assert.equal(off.clearMetrics, true);
  assert.deepEqual(off.state, { metrics: null, zoom: 1.5 }, 'mobile:false keeps the zoom');
  assert.deepEqual(viewport.planNativeViewport({ width: 99999, height: 1 }).metrics, { width: 3840, height: 240, mobile: false });
  assert.equal(viewport.planNativeViewport({ zoom: 9 }).zoom, 5);
  assert.equal(viewport.planNativeViewport({}).change, false, 'no fields = report only');
  assert.deepEqual(viewport.planNativeViewport({ reset: true }), { change: true, reset: true, metrics: null, zoom: 1, state: null });
  assert.throws(() => viewport.planNativeViewport({ width: 800 }), /Give width and height/);
  assert.throws(() => viewport.planNativeViewport({ width: 'wide', height: 2 }), /width must be a number/);
  assert.match(viewport.describeNativeViewport({ page: { width: 390, height: 844, coarsePointer: true }, state: phone.state, zoom: 1 }),
    /The page is 390x844 CSS px \(phone emulation, touch on\)\. Fixed size 390x844 phone for this tab until reset\./);
  assert.match(viewport.describeNativeViewport({ page: { width: 967, height: 797 }, panel: { width: 967, height: 797 }, zoom: 1.25 }), /follows the browser panel on screen \(967x797\)\. Zoom 125%/);

  console.log('native browser abilities (frames, chords, drag, viewport) regression passed');
})().catch((error) => { console.error(error); process.exit(1); });
