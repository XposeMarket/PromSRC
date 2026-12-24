// Selected chat text: popover and composer attachment.
import { escHtml, showToast } from '../../../utils.js';
import { createSideChat } from '../session/side-chat.js';
import { updateDesignSelectionChip } from '../design/design-popovers.js';

function getChatHighlightSessionId(sessionId = '') {
  return String(sessionId || window.activeChatSessionId || window.agentSessionId || 'default').trim() || 'default';
}

function normalizeChatHighlightedTextContext(value, fallback = {}) {
  const source = value && typeof value === 'object' ? value : fallback;
  const text = String(source?.text || value || '').replace(/\s+/g, ' ').trim().slice(0, 2400);
  if (!text) return null;
  return {
    text,
    sourceRole: String(source?.sourceRole || '').trim().toLowerCase(),
    messageIndex: Number.isInteger(source?.messageIndex) ? source.messageIndex : null,
    createdAt: Number(source?.createdAt || Date.now()) || Date.now(),
  };
}

export function getActiveChatHighlightedTextContext(sessionId = window.activeChatSessionId) {
  return chatHighlightedTextContexts.get(getChatHighlightSessionId(sessionId)) || null;
}

function setChatHighlightedTextContext(text, metadata = {}) {
  const context = normalizeChatHighlightedTextContext({ text, ...metadata });
  const sessionId = getChatHighlightSessionId(metadata.sessionId);
  if (!context) {
    chatHighlightedTextContexts.delete(sessionId);
  } else {
    chatHighlightedTextContexts.set(sessionId, context);
  }
  updateDesignSelectionChip();
  return context;
}

export function clearChatHighlightedTextContext(sessionId = window.activeChatSessionId) {
  chatHighlightedTextContexts.delete(getChatHighlightSessionId(sessionId));
  updateDesignSelectionChip();
}

function clearHighlightedTextAnnotation() {
  clearChatHighlightedTextContext();
  hideChatTextSelectionPopover();
}

export function highlightedTextToAttachmentPreview(context = getActiveChatHighlightedTextContext()) {
  if (!context?.text) return null;
  return {
    kind: 'text-selection',
    name: 'Annotation',
    ext: 'text',
    previewText: context.text.slice(0, 240),
    text: context.text,
    sourceRole: context.sourceRole || '',
    messageIndex: Number.isInteger(context.messageIndex) ? context.messageIndex : null,
  };
}

export function renderHighlightedTextPillMarkup(context = getActiveChatHighlightedTextContext()) {
  if (!context?.text) return '';
  const preview = context.text.length > 68 ? `${context.text.slice(0, 66)}…` : context.text;
  return `<div class="chat-file-pill chat-annotation-pill" title="${escHtml(`Annotation\n\n${context.text}`)}">
    <span class="pill-icon"><iconify-icon icon="solar:quote-up-square-bold-duotone" width="14" height="14"></iconify-icon></span>
    <span class="pill-copy"><strong class="pill-name">Annotation</strong><em class="pill-ext" title="${escHtml(context.text)}">${escHtml(preview)}</em></span>
    <button class="pill-remove" onclick="clearHighlightedTextAnnotation()" title="Remove annotation" aria-label="Remove annotation">&times;</button>
  </div>`;
}
const chatHighlightedTextContexts = new Map();
let chatTextSelectionPopoverEl = null;
let chatTextSelectionPopoverBound = false;
let chatTextSelectionHideTimer = null;
let chatTextSelectionDetails = null;

function getChatSelectionElement(node) {
  if (!node) return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  return element instanceof Element ? element : null;
}

function getChatSelectionDetails() {
  const selection = window.getSelection?.();
  if (!selection || selection.rangeCount < 1 || selection.isCollapsed) return null;
  const text = String(selection.toString() || '').replace(/\s+/g, ' ').trim().slice(0, 2400);
  if (!text) return null;
  const range = selection.getRangeAt(0);
  const chatView = document.getElementById('chat-view');
  const startElement = getChatSelectionElement(range.startContainer);
  const endElement = getChatSelectionElement(range.endContainer);
  if (!chatView || !startElement || !endElement || !chatView.contains(startElement) || !chatView.contains(endElement)) return null;
  if (startElement.closest('.chat-input-area, #chat-text-selection-popover, input, textarea, select, [contenteditable="true"]')
    || endElement.closest('.chat-input-area, #chat-text-selection-popover, input, textarea, select, [contenteditable="true"]')) return null;
  const messageElement = startElement.closest('.msg-shell[data-chat-message-index]');
  const messageIndex = messageElement ? Number(messageElement.getAttribute('data-chat-message-index')) : null;
  const sourceRole = messageElement?.classList.contains('user') ? 'user' : 'assistant';
  const rect = range.getBoundingClientRect?.();
  return {
    text,
    rect: rect && Number.isFinite(rect.left) ? rect : null,
    messageIndex: Number.isInteger(messageIndex) ? messageIndex : null,
    sourceRole,
  };
}

function hideChatTextSelectionPopover() {
  if (chatTextSelectionHideTimer) {
    clearTimeout(chatTextSelectionHideTimer);
    chatTextSelectionHideTimer = null;
  }
  if (!chatTextSelectionPopoverEl) return;
  chatTextSelectionPopoverEl.hidden = true;
  chatTextSelectionPopoverEl.style.display = 'none';
}

function clearChatTextSelectionRange() {
  try {
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed) selection.removeAllRanges();
  } catch {}
}

function positionChatTextSelectionPopover(rect, event = null) {
  const popover = chatTextSelectionPopoverEl;
  if (!popover) return;
  const measured = popover.getBoundingClientRect();
  const viewportWidth = Math.max(0, window.innerWidth || document.documentElement.clientWidth || 0);
  const viewportHeight = Math.max(0, window.innerHeight || document.documentElement.clientHeight || 0);
  const sourceRect = rect && rect.width >= 0
    ? rect
    : { left: Number(event?.clientX || 0), right: Number(event?.clientX || 0), top: Number(event?.clientY || 0), bottom: Number(event?.clientY || 0), width: 0, height: 0 };
  const preferredLeft = Number(sourceRect.left || event?.clientX || 0);
  const centeredLeft = sourceRect.width > 0
    ? (Number(sourceRect.left || 0) + Math.max(0, (Number(sourceRect.width) - measured.width) / 2))
    : preferredLeft;
  const left = Math.max(10, Math.min(viewportWidth - measured.width - 10, centeredLeft));
  const below = Number(sourceRect.bottom || event?.clientY || 0) + 8;
  const above = Number(sourceRect.top || event?.clientY || 0) - measured.height - 8;
  const top = below + measured.height <= viewportHeight - 10 || above < 10
    ? Math.max(10, Math.min(viewportHeight - measured.height - 10, below))
    : above;
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

async function copyChatHighlightedText(text) {
  const value = String(text || '').trim();
  if (!value) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const helper = document.createElement('textarea');
      helper.value = value;
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      document.body.appendChild(helper);
      helper.select();
      document.execCommand('copy');
      helper.remove();
    }
    showToast('Copied', 'Highlighted text is on the clipboard.', 'success', 1800);
  } catch (error) {
    showToast('Copy failed', String(error?.message || 'The highlighted text could not be copied.'), 'error');
  }
}

async function openHighlightedTextDetails(details) {
  const text = String(details?.text || '').trim();
  if (!text) return;
  const prompt = [
    'Tell me more about this highlighted text.',
    '',
    `"${text}"`,
    '',
    'Explain what it means, what it is or does, and any surrounding context that would help me understand it. If it is code, explain the behavior and important details plainly.',
  ].join('\n');
  await createSideChat({
    title: 'More details',
    initialText: prompt,
    anchorIndex: details.messageIndex,
    anchorPreview: text,
  });
}

async function runChatTextSelectionAction(action) {
  // Clicking a fixed toolbar can collapse the browser selection in some
  // Electron/Chromium builds even though the toolbar prevents mousedown's
  // default behavior. Keep the exact selection captured when the popover was
  // shown so the action remains reliable.
  const details = getChatSelectionDetails() || chatTextSelectionDetails;
  if (!details) {
    hideChatTextSelectionPopover();
    return;
  }
  hideChatTextSelectionPopover();
  chatTextSelectionDetails = null;
  clearChatTextSelectionRange();
  if (action === 'copy') {
    await copyChatHighlightedText(details.text);
    return;
  }
  if (action === 'add') {
    setChatHighlightedTextContext(details.text, details);
    document.getElementById('chat-input')?.focus?.();
    showToast('Annotation added', 'The highlighted text will be included with your next message.', 'success', 2400);
    return;
  }
  if (action === 'details') {
    try {
      await openHighlightedTextDetails(details);
    } catch (error) {
      showToast('Side chat failed', String(error?.message || error), 'error');
    }
  }
}

function showChatTextSelectionPopover(details, event = null) {
  if (!chatTextSelectionPopoverEl || !details?.text) return;
  chatTextSelectionDetails = { ...details };
  chatTextSelectionPopoverEl.innerHTML = `
    <button type="button" class="chat-text-selection-action chat-text-selection-copy" data-chat-selection-action="copy" title="Copy highlighted text"><iconify-icon icon="solar:copy-bold-duotone" width="14" height="14"></iconify-icon><span>Copy</span></button>
    <span class="chat-text-selection-divider" aria-hidden="true"></span>
    <button type="button" class="chat-text-selection-action" data-chat-selection-action="add"><iconify-icon icon="solar:add-square-bold-duotone" width="14" height="14"></iconify-icon><span>Add to chat</span></button>
    <button type="button" class="chat-text-selection-action" data-chat-selection-action="details"><iconify-icon icon="solar:chat-round-dots-bold-duotone" width="14" height="14"></iconify-icon><span>More details</span></button>`;
  chatTextSelectionPopoverEl.hidden = false;
  chatTextSelectionPopoverEl.style.display = 'inline-flex';
  positionChatTextSelectionPopover(details.rect, event);
}

export function initChatTextSelectionPopover() {
  if (chatTextSelectionPopoverBound) return;
  const popover = document.getElementById('chat-text-selection-popover');
  if (!popover) return;
  chatTextSelectionPopoverEl = popover;
  chatTextSelectionPopoverBound = true;
  popover.addEventListener('mousedown', (event) => event.preventDefault());
  popover.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-chat-selection-action]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    void runChatTextSelectionAction(button.getAttribute('data-chat-selection-action') || '');
  });
  document.addEventListener('mouseup', (event) => {
    if (popover.contains(event.target)) return;
    setTimeout(() => {
      const details = getChatSelectionDetails();
      if (details) showChatTextSelectionPopover(details, event);
      else hideChatTextSelectionPopover();
    }, 0);
  });
  document.addEventListener('contextmenu', (event) => {
    if (popover.contains(event.target)) return;
    const details = getChatSelectionDetails();
    if (!details) return;
    event.preventDefault();
    event.stopPropagation();
    showChatTextSelectionPopover(details, event);
  }, true);
  document.addEventListener('pointerdown', (event) => {
    if (!popover.contains(event.target)) hideChatTextSelectionPopover();
  }, true);
  document.addEventListener('selectionchange', () => {
    if (chatTextSelectionHideTimer) clearTimeout(chatTextSelectionHideTimer);
    chatTextSelectionHideTimer = setTimeout(() => {
      chatTextSelectionHideTimer = null;
      const details = getChatSelectionDetails();
      if (details) showChatTextSelectionPopover(details);
      else hideChatTextSelectionPopover();
    }, 80);
  });
  window.addEventListener('resize', hideChatTextSelectionPopover, { passive: true });
}
window.clearHighlightedTextAnnotation = clearHighlightedTextAnnotation;
