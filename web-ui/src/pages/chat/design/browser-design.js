// Design-mode selection inside the live browser.
import { escHtml, showToast } from '../../../utils.js';
import { wsSend } from '../../../ws.js';
import { persistActiveChat } from '../session/session-switch.js';
import { renderBrowserCanvasSurface } from '../browser/surface.js';
import { getBrowserTeachSelectionKey } from '../browser/teach.js';
import { getBrowserCanvasPrimarySessionId, getBrowserCanvasState, isBrowserCanvasInHouseProvider } from '../browser/session.js';
import { sendChat } from '../composer/send.js';
import { updateDesignSelectionChip } from './design-popovers.js';

export function cloneBrowserDesignSelection(selection) {
  if (!selection || typeof selection !== 'object') return null;
  return {
    selector: String(selection.selector || '').trim(),
    pack: selection.pack && typeof selection.pack === 'object' ? { ...selection.pack } : (selection.pack || null),
    tagName: String(selection.tagName || '').trim(),
    id: String(selection.id || '').trim(),
    role: String(selection.role || '').trim(),
    classList: Array.isArray(selection.classList) ? selection.classList.map((value) => String(value || '').trim()).filter(Boolean).slice(0, 24) : [],
    text: String(selection.text || '').trim().slice(0, 1200),
    htmlSnippet: String(selection.htmlSnippet || '').trim().slice(0, 4000),
    bounds: selection.bounds && typeof selection.bounds === 'object' ? { ...selection.bounds } : null,
    liveBounds: selection.liveBounds && typeof selection.liveBounds === 'object' ? { ...selection.liveBounds } : null,
    viewport: selection.viewport && typeof selection.viewport === 'object' ? { ...selection.viewport } : null,
    url: String(selection.url || '').trim(),
    title: String(selection.title || '').trim(),
  };
}

export function renderDesignAnnotationPillMarkup(count = 1) {
  const total = Math.max(1, Number(count) || 1);
  const label = total === 1 ? 'Annotation' : `${total} Annotations`;
  return `<div class="chat-file-pill chat-annotation-pill" title="${escHtml(`${label} attached to the next message`)}">
    <span class="pill-icon"><iconify-icon icon="solar:cursor-square-bold-duotone" width="14" height="14"></iconify-icon></span>
    <span class="pill-copy"><strong class="pill-name">${escHtml(label)}</strong></span>
    <button class="pill-remove" onclick="clearDesignSelectionAttachments()" title="Remove ${escHtml(label.toLowerCase())}" aria-label="Remove ${escHtml(label.toLowerCase())}">&times;</button>
  </div>`;
}

export function getBrowserDesignAnnotationSelections(state = getBrowserCanvasState()) {
  const selections = [];
  const seen = new Set();
  const add = (selection) => {
    const next = cloneBrowserDesignSelection(selection);
    if (!next) return;
    const key = getBrowserTeachSelectionKey(next);
    if (!key || seen.has(key)) return;
    seen.add(key);
    selections.push(next);
  };
  (Array.isArray(state?.browserDesignSelections) ? state.browserDesignSelections : []).forEach(add);
  if (state?.selectedElement) add(state.selectedElement);
  return selections.slice(-24);
}

export function renderBrowserDesignSelectionPillMarkup(selection, index) {
  if (!selection) return '';
  const label = selection.selector
    || (selection.id ? `#${selection.id}` : '')
    || selection.tagName
    || 'element';
  const truncated = label.length > 40 ? `${label.slice(0, 38)}…` : label;
  return `<div class="chat-file-pill chat-annotation-pill" title="${escHtml(`Annotation ${index + 1}\n\n${label}${selection.text ? `\n\n${selection.text}` : ''}`)}">
    <span class="pill-icon"><iconify-icon icon="solar:cursor-square-bold-duotone" width="14" height="14"></iconify-icon></span>
    <span class="pill-copy"><strong class="pill-name">Annotation ${index + 1}</strong><em class="pill-ext">${escHtml(truncated)}</em></span>
    <button class="pill-remove" onclick="removeBrowserDesignSelectionPill(${index})" title="Remove annotation" aria-label="Remove annotation">&times;</button>
  </div>`;
}
let browserDesignActionPopoverEl = null;
let browserDesignChatPopoverEl = null;

export function hideBrowserDesignPopovers() {
  if (browserDesignActionPopoverEl) browserDesignActionPopoverEl.style.display = 'none';
  if (browserDesignChatPopoverEl) browserDesignChatPopoverEl.style.display = 'none';
}

function getBrowserDesignSelectionRect(selection) {
  const frame = document.getElementById('browser-canvas-frame');
  if (!frame || !selection?.bounds) return null;
  const frameRect = frame.getBoundingClientRect();
  const state = getBrowserCanvasState();
  const viewportWidth = Number(state.frameViewportWidth || state.frameWidth || selection.viewport?.width || 0);
  const viewportHeight = Number(state.frameViewportHeight || state.frameHeight || selection.viewport?.height || 0);
  if (!viewportWidth || !viewportHeight || !frameRect.width || !frameRect.height) return null;
  const computed = window.getComputedStyle(frame);
  const borderLeft = parseFloat(computed.borderLeftWidth) || 0;
  const borderTop = parseFloat(computed.borderTopWidth) || 0;
  const innerWidth = Math.max(1, frameRect.width - borderLeft - (parseFloat(computed.borderRightWidth) || 0));
  const innerHeight = Math.max(1, frameRect.height - borderTop - (parseFloat(computed.borderBottomWidth) || 0));
  const bounds = selection.liveBounds || selection.bounds;
  return {
    left: frameRect.left + borderLeft + (Number(bounds.x) || 0) * (innerWidth / viewportWidth),
    top: frameRect.top + borderTop + (Number(bounds.y) || 0) * (innerHeight / viewportHeight),
    width: Math.max(1, (Number(bounds.width) || 0) * (innerWidth / viewportWidth)),
    height: Math.max(1, (Number(bounds.height) || 0) * (innerHeight / viewportHeight)),
  };
}

function positionBrowserDesignPopover(popover, selection) {
  const rect = getBrowserDesignSelectionRect(selection);
  if (!popover || !rect) return false;
  const pw = popover.offsetWidth || 240;
  const ph = popover.offsetHeight || 40;
  let left = rect.left;
  let top = rect.top - ph - 8;
  if (top < 10) top = rect.top + rect.height + 8;
  if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
  if (left < 8) left = 8;
  popover.style.left = `${left}px`;
  popover.style.top = `${Math.max(8, top)}px`;
  return true;
}

function showBrowserDesignActionPopover(selection = getBrowserCanvasState().selectedElement) {
  if (!selection || isBrowserCanvasInHouseProvider()) return;
  if (!browserDesignActionPopoverEl) {
    browserDesignActionPopoverEl = document.createElement('div');
    browserDesignActionPopoverEl.id = 'browser-design-action-popover';
    browserDesignActionPopoverEl.style.cssText = 'position:fixed;z-index:10002;display:none;gap:4px;padding:5px;border-radius:10px;border:1px solid rgba(56,189,248,0.28);background:rgba(8,15,28,0.97);box-shadow:0 12px 30px rgba(2,6,23,0.5);backdrop-filter:blur(12px);font-family:Manrope,sans-serif';
    browserDesignActionPopoverEl.innerHTML = `
      <button type="button" onclick="handleBrowserDesignEdit()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(214,183,94,0.16);color:#fdba74;border-radius:7px;padding:7px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:pen-2-bold-duotone" width="14" height="14"></iconify-icon>Edit</button>
      <button type="button" onclick="handleBrowserDesignChat()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(56,189,248,0.16);color:#bae6fd;border-radius:7px;padding:7px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:chat-round-line-bold-duotone" width="14" height="14"></iconify-icon>Chat</button>
      <button type="button" onclick="handleBrowserDesignSelect()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(168,85,247,0.18);color:#d8b4fe;border-radius:7px;padding:7px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:cursor-square-bold-duotone" width="14" height="14"></iconify-icon>Select</button>
    `;
    document.body.appendChild(browserDesignActionPopoverEl);
  }
  browserDesignActionPopoverEl.style.display = 'flex';
  positionBrowserDesignPopover(browserDesignActionPopoverEl, selection);
}

function showBrowserDesignChatPopover(options = {}) {
  const state = getBrowserCanvasState();
  const selection = options.selection || state.selectedElement;
  if (!selection || isBrowserCanvasInHouseProvider()) return;
  if (!browserDesignChatPopoverEl) {
    browserDesignChatPopoverEl = document.createElement('div');
    browserDesignChatPopoverEl.id = 'browser-design-chat-popover';
    browserDesignChatPopoverEl.style.cssText = 'position:fixed;z-index:10003;display:none;width:min(360px,calc(100vw - 24px));padding:12px;border-radius:12px;border:1px solid rgba(56,189,248,0.28);background:rgba(8,15,28,0.98);box-shadow:0 16px 40px rgba(2,6,23,0.55);backdrop-filter:blur(14px);font-family:Manrope,sans-serif';
    browserDesignChatPopoverEl.innerHTML = `
      <div style="font-size:11px;font-weight:800;color:#e0f2fe">Chat about this browser element</div>
      <div id="browser-design-chat-selection" style="margin-top:5px;font-size:10px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>
      <textarea id="browser-design-chat-input" rows="3" placeholder="What should Prometheus change or explain?" style="width:100%;box-sizing:border-box;margin-top:9px;resize:vertical;border:1px solid rgba(148,163,184,0.2);border-radius:8px;background:rgba(15,23,42,0.75);color:#f8fafc;padding:8px;font:11px/1.45 Manrope,sans-serif"></textarea>
      <div style="display:flex;justify-content:flex-end;gap:7px;margin-top:8px"><button type="button" onclick="hideBrowserDesignPopovers()" style="border:1px solid rgba(148,163,184,0.18);background:transparent;color:#cbd5e1;border-radius:7px;padding:6px 9px;font:700 10px Manrope,sans-serif;cursor:pointer">Close</button><button type="button" onclick="submitBrowserDesignChatPopover()" style="border:1px solid rgba(56,189,248,0.3);background:rgba(56,189,248,0.16);color:#e0f2fe;border-radius:7px;padding:6px 10px;font:800 10px Manrope,sans-serif;cursor:pointer">Send to chat</button></div>
    `;
    document.body.appendChild(browserDesignChatPopoverEl);
  }
  const label = selection.selector || (selection.id ? `#${selection.id}` : selection.tagName || 'element');
  const labelEl = browserDesignChatPopoverEl.querySelector('#browser-design-chat-selection');
  const input = browserDesignChatPopoverEl.querySelector('#browser-design-chat-input');
  if (labelEl) labelEl.textContent = label;
  if (input) {
    input.value = String(options.prompt || '');
    window.setTimeout(() => input.focus(), 0);
  }
  browserDesignChatPopoverEl.style.display = 'block';
  positionBrowserDesignPopover(browserDesignChatPopoverEl, selection);
}

async function submitBrowserDesignChatPopover() {
  const input = document.getElementById('browser-design-chat-input');
  const text = String(input?.value || '').trim();
  if (!text) return;
  const mainInput = document.getElementById('chat-input');
  if (!mainInput) return showToast('Main chat input not found.', 'error');
  mainInput.value = text;
  hideBrowserDesignPopovers();
  try { await sendChat(); } catch (err) { showToast(`Send failed: ${err.message}`, 'error'); }
}

function handleBrowserDesignEdit() {
  if (browserDesignActionPopoverEl) browserDesignActionPopoverEl.style.display = 'none';
  const selection = getBrowserCanvasState().selectedElement;
  if (selection) showBrowserDesignChatPopover({ selection, prompt: 'Edit this browser element so that ' });
}

function handleBrowserDesignChat() {
  if (browserDesignActionPopoverEl) browserDesignActionPopoverEl.style.display = 'none';
  showBrowserDesignChatPopover();
}

function handleBrowserDesignSelect() {
  const state = getBrowserCanvasState();
  if (browserDesignActionPopoverEl) browserDesignActionPopoverEl.style.display = 'none';
  state.browserDesignSelectMode = true;
  if (state.selectedElement) {
    const key = getBrowserTeachSelectionKey(state.selectedElement);
    if (!state.browserDesignSelections.some((entry) => getBrowserTeachSelectionKey(entry) === key)) {
      state.browserDesignSelections.push(cloneBrowserDesignSelection(state.selectedElement));
      state.browserDesignSelections = state.browserDesignSelections.filter(Boolean).slice(-24);
    }
  }
  showToast('Design Select mode is on. Click more elements to attach them.', 'info', 2800);
  renderBrowserCanvasSurface();
  persistActiveChat();
}

function removeBrowserDesignSelectionPill(index) {
  const state = getBrowserCanvasState();
  const annotations = getBrowserDesignAnnotationSelections(state);
  const removed = annotations[Number(index)];
  if (!removed) return;
  const removedKey = getBrowserTeachSelectionKey(removed);
  state.browserDesignSelections = (Array.isArray(state.browserDesignSelections) ? state.browserDesignSelections : [])
    .filter((entry) => getBrowserTeachSelectionKey(entry) !== removedKey);
  if (getBrowserTeachSelectionKey(state.selectedElement) === removedKey) {
    state.selectedElement = state.browserDesignSelections[state.browserDesignSelections.length - 1] || null;
  }
  if (!state.selectedElement) {
    const sessionId = String(state.sessionId || getBrowserCanvasPrimarySessionId() || '').trim();
    if (sessionId && window.ws && window.ws.readyState === WebSocket.OPEN) {
      wsSend({ type: 'browser:clear_selection', sessionId });
    }
  }
  state.updatedAt = Date.now();
  updateDesignSelectionChip();
  renderBrowserCanvasSurface();
  persistActiveChat();
}

export function applyBrowserDesignSelection(selection, options = {}) {
  const state = getBrowserCanvasState();
  const next = cloneBrowserDesignSelection(selection);
  if (!next) return;
  state.selectedElement = next;
  state.selectionPending = false;
  state.updatedAt = Date.now();
  if (state.browserDesignSelectMode) {
    const key = getBrowserTeachSelectionKey(next);
    if (!state.browserDesignSelections.some((entry) => getBrowserTeachSelectionKey(entry) === key)) {
      state.browserDesignSelections.push(next);
      state.browserDesignSelections = state.browserDesignSelections.slice(-24);
    }
  } else if (options.showPopover !== false && !isBrowserCanvasInHouseProvider(state)) {
    showBrowserDesignActionPopover(next);
  }
  updateDesignSelectionChip();
  renderBrowserCanvasSurface();
  persistActiveChat();
}
window.handleBrowserDesignEdit = handleBrowserDesignEdit;
window.handleBrowserDesignChat = handleBrowserDesignChat;
window.handleBrowserDesignSelect = handleBrowserDesignSelect;
window.removeBrowserDesignSelectionPill = removeBrowserDesignSelectionPill;
window.submitBrowserDesignChatPopover = submitBrowserDesignChatPopover;
window.hideBrowserDesignPopovers = hideBrowserDesignPopovers;
