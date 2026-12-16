// Provisional assistant markdown. While the deferred marked/DOMPurify bundle is
// still loading, renderMd falls back to escaped text. Remember the source of
// each such body and rebuild only that body once `prometheus:markdown-ready`
// fires. Nothing else in the thread is touched: tool trace, card state,
// composer draft and expanded disclosures keep their DOM. A body the user is
// selecting is deferred until the selection collapses.
import { renderMd, setInnerHTMLPreservingVisuals } from './utils.js';

const REGISTRY_MAX = 300;       // abandoned (mounted, then removed) sources past this are pruned
const REGISTRY_HARD_MAX = 1000; // any other source past this is pruned, oldest first
const MOUNTED_ATTR = 'data-prom-md-provisional';
const registry = new Map();
let seq = 0;
let listening = false;
let selectionWatch = false;

export function markdownLibsReady() {
  return typeof globalThis.marked?.parse === 'function'
    && typeof globalThis.DOMPurify?.sanitize === 'function';
}

export function markdownBodyHtml(source, options = {}) {
  const text = String(source ?? '');
  const body = renderMd(text, options);
  if (markdownLibsReady()) return `<div class="msg-content markdown-body">${body}</div>`;
  const token = `pmd${++seq}`;
  registry.set(token, { source: text, options });
  pruneRegistry();
  ensureListening();
  return `<div class="msg-content markdown-body" ${MOUNTED_ATTR}="${token}">${body}</div>`;
}

// A source that is mounted is never evicted. A source that was mounted and has
// since left the document is abandoned and dropped once past REGISTRY_MAX. A
// source never seen mounted (a batch still being built) is kept until the hard
// bound, so a long batch cannot lose bodies before they reach the DOM.
function pruneRegistry() {
  if (registry.size <= REGISTRY_MAX) return;
  const mounted = new Set();
  if (typeof document !== 'undefined') {
    for (const el of document.querySelectorAll(`[${MOUNTED_ATTR}]`)) mounted.add(el.getAttribute(MOUNTED_ATTR));
  }
  for (const [token, entry] of registry) {
    if (mounted.has(token)) entry.wasMounted = true;
    else if (entry.wasMounted) registry.delete(token);
  }
  for (const token of [...registry.keys()]) {
    if (registry.size <= REGISTRY_HARD_MAX) break;
    if (!mounted.has(token)) registry.delete(token);
  }
}

function ensureListening() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('prometheus:markdown-ready', () => refreshProvisionalMarkdown());
}

function selectionActive() {
  const sel = globalThis.getSelection?.();
  return !!sel && sel.rangeCount > 0 && !sel.isCollapsed;
}

function selectionTouches(el) {
  if (!selectionActive()) return false;
  const sel = globalThis.getSelection();
  return !!sel.containsNode?.(el, true) || el.contains(sel.anchorNode) || el.contains(sel.focusNode);
}

function watchSelection() {
  if (selectionWatch || typeof document === 'undefined') return;
  selectionWatch = true;
  const onChange = () => {
    if (selectionActive()) return;
    document.removeEventListener('selectionchange', onChange);
    selectionWatch = false;
    refreshProvisionalMarkdown();
  };
  document.addEventListener('selectionchange', onChange);
}

function scrollParent(el) {
  for (let n = el.parentElement; n; n = n.parentElement) {
    const oy = globalThis.getComputedStyle?.(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
  }
  return null;
}

// First visible element after `el` in document order: a real anchor that the
// swap moves but does not repaint, so its drift is the true scroll error
// (margins collapsing out of the body box are included).
function anchorAfter(el, scroller) {
  const top = scroller.getBoundingClientRect().top;
  const bottom = top + scroller.clientHeight;
  let n = el;
  for (let steps = 0; n && n !== scroller && steps < 400; steps++) {
    for (let s = n.nextElementSibling; s; s = s.nextElementSibling) {
      const r = s.getBoundingClientRect();
      if (r.height > 0 && r.top >= top && r.top < bottom) return s;
    }
    n = n.parentElement;
  }
  return null;
}

// Per-scroller native-anchoring hold. The original overflowAnchor is captured
// once, when the first pending body on that scroller starts holding, and is
// restored once, when the last pending body settles. A second body never
// records the temporary 'none' as the value to restore.
const anchorHolds = new WeakMap(); // scroller -> { original, pending }

function beginAnchorHold(scroller) {
  let hold = anchorHolds.get(scroller);
  if (!hold) {
    hold = { original: scroller.style.overflowAnchor, pending: 0 };
    anchorHolds.set(scroller, hold);
  }
  hold.pending++;
  scroller.style.overflowAnchor = 'none';
}

function endAnchorHold(scroller) {
  const hold = anchorHolds.get(scroller);
  if (!hold) return;
  if (--hold.pending > 0) return;
  anchorHolds.delete(scroller);
  scroller.style.overflowAnchor = hold.original;
}

// Hold the reader's position for two frames after the swap, so late layout
// (fonts, images, collapsed margins) cannot leave a residual offset.
function holdPosition(scroller, anchor, target, pinned) {
  const correct = () => {
    if (pinned) {
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    } else if (anchor?.isConnected) {
      const drift = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - target;
      if (Math.abs(drift) >= 0.5) scroller.scrollTop += drift;
    }
  };
  const release = () => endAnchorHold(scroller);
  correct();
  const raf = globalThis.requestAnimationFrame;
  if (typeof raf !== 'function') { release(); return; }
  raf(() => {
    correct();
    raf(() => { correct(); release(); });
  });
}

export function refreshProvisionalMarkdown(root = globalThis.document) {
  if (!root?.querySelectorAll || !markdownLibsReady()) return 0;
  let done = 0;
  for (const el of root.querySelectorAll(`[${MOUNTED_ATTR}]`)) {
    const token = el.getAttribute(MOUNTED_ATTR);
    const entry = registry.get(token);
    if (!entry) { el.removeAttribute(MOUNTED_ATTR); continue; }
    if (selectionTouches(el)) { watchSelection(); continue; }
    const scroller = scrollParent(el);
    const aboveView = !!scroller && el.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().top;
    let anchor = null;
    let target = 0;
    let pinned = false;
    if (aboveView) {
      anchor = anchorAfter(el, scroller);
      target = anchor ? anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top : 0;
      pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2;
      // Disable native scroll anchoring before the swap so only this path adjusts.
      beginAnchorHold(scroller);
    }
    setInnerHTMLPreservingVisuals(el, renderMd(entry.source, entry.options));
    registry.delete(token);
    el.removeAttribute(MOUNTED_ATTR);
    if (aboveView) holdPosition(scroller, anchor, target, pinned);
    done++;
  }
  return done;
}

export const __provisionalRegistrySize = () => registry.size;
