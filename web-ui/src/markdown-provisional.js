// Provisional assistant markdown. While the deferred marked/DOMPurify bundle is
// still loading, renderMd falls back to escaped text. Each such body carries
// its own source in a data attribute, so it is rebuilt from its node, never
// from a registry that could drop it. Only the render options live in the
// registry, and those are released once libraries settle and a body is no
// longer in the document. Nothing else in the thread is touched: tool trace,
// card state, composer draft and expanded disclosures keep their DOM. A body
// the user is selecting is deferred until the selection collapses.
import { renderMd, setInnerHTMLPreservingVisuals } from './utils.js';

const MOUNTED_ATTR = 'data-prom-md-provisional';
const SOURCE_ATTR = 'data-prom-md-source';
// token -> render options for a pending body. Entries are released as bodies
// rebuild and, at markdown-ready, for any body no longer in the document.
const registry = new Map();
let seq = 0;
let listening = false;
let loadFailed = false;
let selectionWatch = false;

export function markdownLibsReady() {
  return typeof globalThis.marked?.parse === 'function'
    && typeof globalThis.DOMPurify?.sanitize === 'function';
}

// Escape for a double-quoted attribute inside the HTML string. The browser
// decodes it back to the exact source, which is read with getAttribute and
// handed to renderMd (which sanitizes). The text is never parsed as markup here.
function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function markdownBodyHtml(source, options = {}) {
  const text = String(source ?? '');
  const body = renderMd(text, options);
  if (markdownLibsReady()) return `<div class="msg-content markdown-body">${body}</div>`;
  const token = `pmd${++seq}`;
  if (!loadFailed) registry.set(token, options);
  ensureListening();
  return `<div class="msg-content markdown-body" ${MOUNTED_ATTR}="${token}" ${SOURCE_ATTR}="${escapeAttr(text)}">${body}</div>`;
}

function ensureListening() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  const settled = () => {
    // Either script may fail. Source stays on the node for a later retry.
    loadFailed = !markdownLibsReady();
    if (loadFailed) registry.clear();
    else refreshProvisionalMarkdown();
  };
  window.addEventListener('prometheus:markdown-ready', settled);
  // The event can precede the first chat render. The loader always settles.
  window.__PROM_EXTERNAL_LIBS_READY?.then(settled, settled);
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

// Drop render options for tokens no longer in the document. Runs after every
// refresh, so abandoned bodies cannot hold entries past the next settle.
// Bodies still in the document (including selection-deferred ones) keep theirs.
function releaseUnmounted(root) {
  const live = new Set();
  for (const el of root.querySelectorAll(`[${MOUNTED_ATTR}]`)) live.add(el.getAttribute(MOUNTED_ATTR));
  for (const token of [...registry.keys()]) {
    if (!live.has(token)) registry.delete(token);
  }
}

export function refreshProvisionalMarkdown(root = globalThis.document) {
  if (!root?.querySelectorAll || !markdownLibsReady()) return 0;
  let done = 0;
  for (const el of root.querySelectorAll(`[${MOUNTED_ATTR}]`)) {
    const token = el.getAttribute(MOUNTED_ATTR);
    const source = el.getAttribute(SOURCE_ATTR);
    if (source === null) { el.removeAttribute(MOUNTED_ATTR); continue; }
    if (selectionTouches(el)) { watchSelection(); continue; }
    const options = registry.get(token) ?? {};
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
    setInnerHTMLPreservingVisuals(el, renderMd(source, options));
    registry.delete(token);
    el.removeAttribute(MOUNTED_ATTR);
    el.removeAttribute(SOURCE_ATTR);
    if (aboveView) holdPosition(scroller, anchor, target, pinned);
    done++;
  }
  releaseUnmounted(root);
  return done;
}

export const __provisionalRegistrySize = () => registry.size;
