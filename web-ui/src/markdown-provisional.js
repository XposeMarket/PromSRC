// Provisional assistant markdown. While the deferred marked/DOMPurify bundle is
// still loading, renderMd falls back to escaped text. Remember the source of
// each such body and rebuild only that body once `prometheus:markdown-ready`
// fires. Nothing else in the thread is touched: tool trace, card state,
// composer draft and expanded disclosures keep their DOM. A body the user is
// selecting is deferred until the selection collapses.
import { renderMd, setInnerHTMLPreservingVisuals } from './utils.js';

const REGISTRY_MAX = 300;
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

// Only drop entries whose body is no longer in the document. A body that is
// still mounted is never evicted, even past REGISTRY_MAX.
function pruneRegistry() {
  if (registry.size <= REGISTRY_MAX) return;
  const mounted = new Set();
  if (typeof document !== 'undefined') {
    for (const el of document.querySelectorAll(`[${MOUNTED_ATTR}]`)) mounted.add(el.getAttribute(MOUNTED_ATTR));
  }
  for (const token of [...registry.keys()]) {
    if (registry.size <= REGISTRY_MAX) break;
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

// Hold the reader's position for two frames after the swap, so late layout
// (fonts, images, collapsed margins) cannot leave a residual offset.
function holdPosition(scroller, anchor, target, pinned, prevOverflowAnchor) {
  const correct = () => {
    if (pinned) {
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    } else if (anchor?.isConnected) {
      const drift = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - target;
      if (Math.abs(drift) >= 0.5) scroller.scrollTop += drift;
    }
  };
  const restore = () => { scroller.style.overflowAnchor = prevOverflowAnchor; };
  correct();
  const raf = globalThis.requestAnimationFrame;
  if (typeof raf !== 'function') { restore(); return; }
  raf(() => {
    correct();
    raf(() => { correct(); restore(); });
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
    let prevOverflowAnchor = '';
    if (aboveView) {
      anchor = anchorAfter(el, scroller);
      target = anchor ? anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top : 0;
      pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2;
      // Disable native scroll anchoring before the swap so only this path adjusts.
      prevOverflowAnchor = scroller.style.overflowAnchor;
      scroller.style.overflowAnchor = 'none';
    }
    setInnerHTMLPreservingVisuals(el, renderMd(entry.source, entry.options));
    registry.delete(token);
    el.removeAttribute(MOUNTED_ATTR);
    if (aboveView) holdPosition(scroller, anchor, target, pinned, prevOverflowAnchor);
    done++;
  }
  return done;
}

export const __provisionalRegistrySize = () => registry.size;
