// Decides whether a growing reply may move a chat scroller. The reader owns the
// scroller during a drag, its momentum, or a wheel gesture; writing scrollTop
// then cancels iOS momentum and drags the page back. Following is sticky: only
// scrolling away (or opening something) stops it, not growth between paints.
const AT_BOTTOM_PX = 8;
const GESTURE_IDLE_MS = 160;
const trackers = new WeakMap();

function createReaderScroll(scroller) {
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const gap = () => Number(scroller.scrollHeight || 0) - Number(scroller.scrollTop || 0) - Number(scroller.clientHeight || 0);
  const page = scroller.ownerDocument;
  const target = page && scroller === page.scrollingElement ? page : scroller;
  let dragging = false;
  let lastGestureAt = -Infinity;
  let lastTop = Number(scroller.scrollTop || 0);
  let settledGap = gap();
  let following = settledGap <= AT_BOTTOM_PX;

  const active = () => dragging || now() - lastGestureAt < GESTURE_IDLE_MS;
  const on = (type, handler) => target.addEventListener?.(type, handler, { capture: true, passive: true });
  const endDrag = (event) => {
    if (!dragging || event.touches?.length) return;
    dragging = false;
    lastGestureAt = now();
  };
  on('touchmove', () => { dragging = true; });
  on('touchend', endDrag);
  on('touchcancel', endDrag);
  on('wheel', () => { lastGestureAt = now(); });
  on('scroll', (event) => {
    // Capture also sees nested scrollers (code blocks, tables, tool output).
    if (event.target !== target) return;
    const top = Number(scroller.scrollTop || 0);
    const reading = active();
    settledGap = gap();
    if (settledGap <= AT_BOTTOM_PX) following = true;
    // An unmoved top is a late report of a paint's own write, not the reader.
    if (top === lastTop) return;
    if (reading) lastGestureAt = now();
    if (settledGap > AT_BOTTOM_PX && (!reading || top < lastTop)) following = false;
    lastTop = top;
  });

  return Object.freeze({
    active,
    follows() {
      const current = gap();
      if (current <= AT_BOTTOM_PX) following = true;
      // A paint can run before the scroll event, even after a busy frame has
      // outlasted the gesture timer. Do not overwrite an upward move first.
      else if (Number(scroller.scrollTop || 0) < lastTop) following = false;
      // The page grew outside a stream paint, e.g. the reader opened a drawer.
      else if (current > settledGap + 24) following = false;
      return following;
    },
    // Call after each stream paint so its own growth and scroll write are not
    // mistaken for the reader's. Scroll events arrive a frame later, so during a
    // gesture (when paints never write) the move is still theirs to report.
    settle() {
      settledGap = gap();
      if (!active()) lastTop = Number(scroller.scrollTop || 0);
    },
  });
}

export function readerScroll(scroller) {
  if (!scroller) return null;
  let tracker = trackers.get(scroller);
  if (!tracker) trackers.set(scroller, tracker = createReaderScroll(scroller));
  return tracker;
}
