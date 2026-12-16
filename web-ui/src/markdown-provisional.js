// Provisional assistant markdown. While the deferred marked/DOMPurify bundle is
// still loading, renderMd falls back to escaped text. Remember the source of
// each such body and rebuild only that body once `prometheus:markdown-ready`
// fires. Nothing else in the thread is touched: tool trace, card state,
// composer draft and expanded disclosures keep their DOM. A body the user is
// selecting is deferred until the selection collapses.
import { renderMd, setInnerHTMLPreservingVisuals } from './utils.js';

const REGISTRY_MAX = 300;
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
  if (registry.size > REGISTRY_MAX) registry.delete(registry.keys().next().value);
  ensureListening();
  return `<div class="msg-content markdown-body" data-prom-md-provisional="${token}">${body}</div>`;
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

export function refreshProvisionalMarkdown(root = globalThis.document) {
  if (!root?.querySelectorAll || !markdownLibsReady()) return 0;
  let done = 0;
  for (const el of root.querySelectorAll('[data-prom-md-provisional]')) {
    const token = el.getAttribute('data-prom-md-provisional');
    const entry = registry.get(token);
    if (!entry) { el.removeAttribute('data-prom-md-provisional'); continue; }
    if (selectionTouches(el)) { watchSelection(); continue; }
    const scroller = scrollParent(el);
    const before = el.getBoundingClientRect();
    // Growth above the viewport must not push the reader's position.
    const aboveView = !!scroller && before.bottom <= scroller.getBoundingClientRect().top;
    // Native scroll anchoring would also compensate; disable it for this
    // swap so exactly one adjustment applies on every engine.
    const anchor = aboveView ? scroller.style.overflowAnchor : null;
    if (aboveView) scroller.style.overflowAnchor = 'none';
    setInnerHTMLPreservingVisuals(el, renderMd(entry.source, entry.options));
    registry.delete(token);
    el.removeAttribute('data-prom-md-provisional');
    if (aboveView) {
      scroller.scrollTop += el.getBoundingClientRect().height - before.height;
      scroller.style.overflowAnchor = anchor;
    }
    done++;
  }
  return done;
}

export const __provisionalRegistrySize = () => registry.size;
