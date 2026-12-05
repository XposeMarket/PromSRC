'use strict';
// Drag in the in-app browser with trusted CDP input.
//
// Pointer-based drags (sliders, sortable lists, map panning, split panes) see
// a real press, a series of moves and a release. HTML5 drag-and-drop
// (draggable="true") cannot finish from synthetic mouse moves alone, so drag
// interception is on during the gesture: when Chromium starts an HTML5 drag it
// hands us the drag data, and we deliver dragEnter, dragOver and drop at the
// target (the same approach Puppeteer uses).

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Counts the drag-related events the page saw, so the result can say whether
// the page actually received a drop (HTML5) or a pointer release.
const DRAG_PROBE_ARM = `(() => {
  try {
    const names = ['dragstart', 'drop', 'dragend', 'pointerdown', 'pointermove', 'pointerup'];
    const seen = window.__promDragProbe || (window.__promDragProbe = {});
    for (const n of names) seen[n] = 0;
    if (!window.__promDragProbeOn) {
      window.__promDragProbeOn = true;
      for (const n of names) addEventListener(n, () => { window.__promDragProbe[n] += 1; }, true);
    }
    return true;
  } catch { return false; }
})()`;
const DRAG_PROBE_READ = '(() => ({ ...(window.__promDragProbe || {}) }))()';

/** Points between from and to (start excluded, end included), at least 2. */
function nativeDragPath(from, to, steps = 12) {
  const n = Math.max(2, Math.min(80, Math.floor(Number(steps) || 12)));
  const out = [];
  for (let i = 1; i <= n; i += 1) {
    out.push({ x: Math.round(from.x + ((to.x - from.x) * i) / n), y: Math.round(from.y + ((to.y - from.y) * i) / n) });
  }
  return out;
}

/** Normalizes one end of a drag request: a ref, a selector, or x/y. */
function nativeDragEnd(spec, label) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const ref = Number(s.ref || 0);
  if (Number.isFinite(ref) && ref > 0) return { ref };
  if (s.selector) return { selector: String(s.selector) };
  const x = Number(s.x);
  const y = Number(s.y);
  if (Number.isFinite(x) && Number.isFinite(y)) return { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
  throw new Error(`Drag ${label} needs a ref, a selector, or x and y.`);
}

/**
 * Runs the gesture on an attached debugger. Returns { method: 'html5' | 'pointer' }.
 * Always releases the mouse and turns drag interception off again.
 *
 * beforeHover(), beforePress() and beforeDrop() are synchronous refusal guards.
 * beforeHover (deadline/tab only, never dialog activation) runs right before the
 * initial hover at the start point: if it throws, no mouse event is sent.
 * beforePress (deadline, tab, dialog activation) runs right before the press: if it throws,
 * nothing is pressed. beforeDrop runs synchronously right before each move, each
 * HTML5 dragEnter/dragOver, and finally right before the drop / the release at
 * the target (the gesture only counts as dropping after that last call): if it throws,
 * the press in flight is cleaned up WITHOUT a drop: an intercepted HTML5 drag is
 * cancelled, the pointer goes back to the start point and is released there.
 */
async function dragWithCdp(dbg, from, to, { steps = 12, interceptWaitMs = 250, beforeHover = null, beforePress = null, beforeDrop = null } = {}) {
  let intercepted = null;
  const onMessage = (_event, method, params) => {
    if (method === 'Input.dragIntercepted') intercepted = params?.data || null;
  };
  dbg.on('message', onMessage);
  let pressed = false;
  let dropping = false;
  let at = from;
  let method = 'pointer';
  try {
    await dbg.sendCommand('Input.setInterceptDrags', { enabled: true });
    if (beforeHover) beforeHover();
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, buttons: 0 });
    if (beforePress) beforePress();
    pressed = true;
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
    // The guard runs synchronously right before every non-cleanup step: each move,
    // dragEnter, dragOver, the drop and the pointer release at the target.
    const guard = () => { if (beforeDrop) beforeDrop(); };
    for (const point of nativeDragPath(from, to, steps)) {
      guard();
      await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'left', buttons: 1 });
      at = point;
      if (intercepted) break;
    }
    // The intercept event can trail the last move by a frame.
    for (let waited = 0; !intercepted && waited < interceptWaitMs; waited += 25) await sleep(25);
    if (intercepted) {
      method = 'html5';
      for (const type of ['dragEnter', 'dragOver']) {
        guard();
        await dbg.sendCommand('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: intercepted, modifiers: 0 });
      }
    }
    // Final guard: only now is the gesture a drop. A refusal here still gets the
    // no-drop cleanup (cancel, return, release at the start), never a target release.
    guard();
    dropping = true;
    if (intercepted) await dbg.sendCommand('Input.dispatchDragEvent', { type: 'drop', x: to.x, y: to.y, data: intercepted, modifiers: 0 });
  } finally {
    if (pressed && !dropping) {
      // Refused (or failed) before the drop: never drop at the target.
      if (intercepted) { try { await dbg.sendCommand('Input.dispatchDragEvent', { type: 'dragCancel', x: at.x, y: at.y, data: intercepted, modifiers: 0 }); } catch {} }
      if (at !== from) { try { await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'left', buttons: 1 }); } catch {} }
      try { await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x, y: from.y, button: 'left', buttons: 0, clickCount: 1 }); } catch {}
    } else if (pressed) {
      try { await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 }); } catch {}
    }
    try { await dbg.sendCommand('Input.setInterceptDrags', { enabled: false }); } catch {}
    dbg.removeListener('message', onMessage);
  }
  return { method };
}

/** Plain-language check of what the page saw. */
function describeNativeDrag(method, probe) {
  const p = probe && typeof probe === 'object' ? probe : null;
  if (!p) return { method };
  if (method === 'html5') {
    return p.drop > 0
      ? { method, dropped: true }
      : { method, dropped: false, warning: 'The page started a drag but did not accept the drop at that spot.' };
  }
  if (!p.pointerdown) return { method, warning: 'The page did not receive the press; check the start point.' };
  return { method, moves: p.pointermove || 0 };
}

module.exports = { DRAG_PROBE_ARM, DRAG_PROBE_READ, nativeDragPath, nativeDragEnd, dragWithCdp, describeNativeDrag };
