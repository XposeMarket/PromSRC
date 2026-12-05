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

  // --- frame scan producer (mocked WebContents / WebFrameMain) ------------------
  // framesScanned 0 must mean "positively known frame-free". Anything the
  // producer could not see (missing list/API, unmatched or hidden iframes,
  // failed scripts) must come back as null (unknown) or a count >0.
  {
    let routing = 0;
    const mkFrame = (name, url, children = []) => ({ processId: 1, routingId: ++routing, name, url, frames: children });
    const boxFor = (idx, name = '', src = '', shown = true) => ({ idx, name, src, x: 10, y: 20, width: 300, height: 200, shown });
    const childResult = (url, frames = []) => ({ url, title: '', elements: [{ ref: 1, role: 'button', tag: 'button', name: 'Pay', isInput: false, bounds: { x: 5, y: 6, width: 10, height: 10 } }], frames });
    const mainResult = (frames, elements = []) => ({ url: 'https://host.example/', title: 'T', elements, frames });
    const runWith = (map) => async (frame) => {
      const r = map.get(frame.routingId);
      if (r instanceof Error) throw r;
      if (r === undefined) throw new Error('no script result');
      return r;
    };

    // Positive: ordinary frame-free page -> 0 (known).
    {
      const main = mkFrame('', 'https://host.example/');
      const out = await frames.collectNativeFrameElements({ mainFrame: main }, mainResult([], [{ ref: 1 }]), { run: runWith(new Map()) });
      assert.equal(out.scanned, 0, 'ordinary frame-free page is known 0');
      assert.equal(out.elements.length, 0);
    }
    // Positive: a visible matched iframe is scanned, counted and placed in page coordinates.
    {
      const child = mkFrame('pay', 'https://pay.example/x');
      const main = mkFrame('', 'https://host.example/', [child]);
      const out = await frames.collectNativeFrameElements({ mainFrame: main }, mainResult([boxFor(0, 'pay', 'https://pay.example/x')], [{ ref: 1 }]),
        { run: runWith(new Map([[child.routingId, childResult('https://pay.example/x')]])) });
      assert.equal(out.scanned, 1);
      assert.equal(out.elements.length, 1);
      assert.equal(out.elements[0].ref, 2, 'frame refs follow the main refs');
      assert.deepEqual(out.elements[0].bounds, { x: 15, y: 26, width: 10, height: 10 });
      assert.equal(out.elements[0].frame, 'pay.example');
    }
    // Negative: DOM descriptor list missing -> unknown, even with child frames.
    {
      const main = mkFrame('', 'https://host.example/', [mkFrame('a', 'https://a.example/')]);
      const out = await frames.collectNativeFrameElements({ mainFrame: main }, { url: '', elements: [] }, { run: runWith(new Map()) });
      assert.equal(out.scanned, null, 'missing descriptor list is unknown');
      const none = await frames.collectNativeFrameElements({ mainFrame: mkFrame('', 'https://host.example/') }, null, { run: runWith(new Map()) });
      assert.equal(none.scanned, null, 'a missing snapshot result is unknown, not frame-free');
    }
    // Negative: frame API missing or throwing -> unknown.
    {
      const noApi = await frames.collectNativeFrameElements({ mainFrame: { processId: 1, routingId: 99 } }, mainResult([]), { run: runWith(new Map()) });
      assert.equal(noApi.scanned, null, 'missing frames API is unknown');
      const throwing = { processId: 1, routingId: 98, get frames() { throw new Error('gone'); } };
      const thrown = await frames.collectNativeFrameElements({ mainFrame: throwing }, mainResult([]), { run: runWith(new Map()) });
      assert.equal(thrown.scanned, null, 'a throwing frames getter is unknown');
      const noMain = await frames.collectNativeFrameElements({ get mainFrame() { throw new Error('destroyed'); } }, mainResult([]), { run: runWith(new Map()) });
      assert.equal(noMain.scanned, null, 'a throwing mainFrame is unknown');
    }
    // Negative: iframe descriptors in the DOM, but no child frames visible -> unknown.
    {
      const out = await frames.collectNativeFrameElements({ mainFrame: mkFrame('', 'https://host.example/') },
        mainResult([boxFor(0, '', 'https://ads.example/')]), { run: runWith(new Map()) });
      assert.equal(out.scanned, null, 'nonempty descriptors with no children is unknown');
    }
    // Negative: child frames exist but the descriptor list is empty -> unmatched, unknown.
    {
      const main = mkFrame('', 'https://host.example/', [mkFrame('x', 'https://x.example/')]);
      const out = await frames.collectNativeFrameElements({ mainFrame: main }, mainResult([]), { run: runWith(new Map()) });
      assert.equal(out.scanned, null, 'unmatched child with no descriptors is unknown');
    }
    // Negative: the only iframe is hidden -> not scanned, but not known frame-free.
    {
      const child = mkFrame('ad', 'https://ad.example/');
      const main = mkFrame('', 'https://host.example/', [child]);
      const out = await frames.collectNativeFrameElements({ mainFrame: main }, mainResult([boxFor(0, 'ad', 'https://ad.example/', false)]),
        { run: runWith(new Map([[child.routingId, childResult('https://ad.example/')]])) });
      assert.equal(out.scanned, null, 'hidden iframe is unknown');
      assert.equal(out.elements.length, 0, 'hidden iframe contributes no elements');
    }
    // Negative: the scan of the only iframe fails -> it was attempted, so the count is >0, never a false 0.
    {
      const child = mkFrame('pay', 'https://pay.example/');
      const main = mkFrame('', 'https://host.example/', [child]);
      const rejected = await frames.collectNativeFrameElements({ mainFrame: main }, mainResult([boxFor(0, 'pay', 'https://pay.example/')]),
        { run: runWith(new Map([[child.routingId, new Error('The frame did not answer')]])) });
      assert.equal(rejected.scanned, 1, 'a failed scan still counts as attempted');
      assert.equal(rejected.elements.length, 0);
      const invalid = await frames.collectNativeFrameElements({ mainFrame: main }, mainResult([boxFor(0, 'pay', 'https://pay.example/')]),
        { run: runWith(new Map([[child.routingId, { url: 'x' }]])) });
      assert.equal(invalid.scanned, 1, 'an invalid frame result still counts as attempted');
    }
    // Positive+negative: a nested frame is scanned (counted), and its own child list
    // throwing is not hidden behind a 0 (the count stays >0 for the parent chain).
    {
      const inner = { processId: 1, routingId: ++routing, name: 'inner', url: 'https://inner.example/', get frames() { throw new Error('gone'); } };
      const outer = mkFrame('outer', 'https://outer.example/', [inner]);
      const main = mkFrame('', 'https://host.example/', [outer]);
      const out = await frames.collectNativeFrameElements({ mainFrame: main },
        mainResult([boxFor(0, 'outer', 'https://outer.example/')]),
        { run: runWith(new Map([
          [outer.routingId, childResult('https://outer.example/', [boxFor(0, 'inner', 'https://inner.example/')])],
          [inner.routingId, childResult('https://inner.example/')],
        ])) });
      assert.equal(out.scanned, 2, 'outer and inner counted');
      assert.equal(out.elements.length, 2);
      assert.equal(out.elements[1].frame, 'inner.example');
    }
  }

  console.log('native browser abilities (frames, chords, drag, viewport) regression passed');
})().catch((error) => { console.error(error); process.exit(1); });
