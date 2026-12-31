// Top of the visible band in getBoundingClientRect space. Rects are layout-
// viewport relative on most iOS builds but visual-viewport relative on some, so
// using offsetTop blindly put the composer offsetTop px behind the keyboard
// after scrolling down. The root rect reveals which space is in use.
export function resolveKeyboardBandTop({ offsetTop, pageTop, rootTop } = {}) {
  const off = Math.max(0, Number(offsetTop) || 0);
  if (!Number.isFinite(Number(pageTop)) || !Number.isFinite(Number(rootTop)) || pageTop == null || rootTop == null) return off;
  const layoutScroll = (Number(pageTop) || 0) - off;
  const shift = Math.max(0, Math.min(off, Math.round(-(Number(rootTop) || 0) - layoutScroll)));
  return off - shift;
}

// Last measured keyboard height per screen width. iOS reports the keyboard only
// after it has opened, so the composer uses this to go straight to its edge.
const KEYBOARD_INSET_KEY = 'pm_mobile_keyboard_inset_v1';

function readInsets(storage) {
  try { return JSON.parse(storage.getItem(KEYBOARD_INSET_KEY)) || {}; } catch { return {}; }
}

export function rememberedKeyboardInset(width, layoutHeight, storage = globalThis.localStorage) {
  const inset = Math.round(Number(readInsets(storage)[Math.round(width)]) || 0);
  return inset > 90 && inset < Number(layoutHeight) * 0.75 ? inset : 0;
}

/** Pass 0 to forget, e.g. when a field was focused and no keyboard opened. */
export function rememberKeyboardInset(width, inset, storage = globalThis.localStorage) {
  const insets = readInsets(storage);
  const key = Math.round(width);
  const next = Math.round(Number(inset) || 0);
  if ((insets[key] || 0) === next) return;
  if (next) insets[key] = next;
  else delete insets[key];
  try { storage.setItem(KEYBOARD_INSET_KEY, JSON.stringify(insets)); } catch {}
}

let steadyWidth = 0;
let steadyInset = 0;
let steadyTimer = 0;
/** Remember a height once it has held for 300ms, so animation steps are not saved. 0 cancels. */
export function rememberSteadyKeyboardInset(width, inset, storage = globalThis.localStorage) {
  if (inset === steadyInset && width === steadyWidth) return;
  steadyWidth = width;
  steadyInset = inset;
  clearTimeout(steadyTimer);
  if (inset) steadyTimer = setTimeout(() => rememberKeyboardInset(width, inset, storage), 300);
}

/**
 * Whether `inset` is the open keyboard and not a step of its animation. While the
 * native picker is open (`held`) nothing is measured; just after focus, a height
 * below the expected one is the keyboard still rising.
 */
export function isKeyboardMeasured({ inset, expected = 0, held = false, awaiting = false, sinceFocus = Infinity }) {
  return inset > 90 && !held && !(awaiting && sinceFocus < 500 && inset < expected);
}

// iOS momentum scrolling and late offsetTop updates land after the last scroll
// event. Returns a trigger that re-runs `step` every frame for `ms` after the
// latest call; `step` returns false to stop early.
export function settleLoop(step, ms = 600) {
  let until = 0;
  let raf = 0;
  const tick = () => {
    raf = 0;
    if (!step()) return;
    if (performance.now() < until) raf = requestAnimationFrame(tick);
  };
  return () => {
    until = performance.now() + ms;
    if (!raf) raf = requestAnimationFrame(tick);
  };
}
