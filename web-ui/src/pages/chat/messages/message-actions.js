// Copy, edit, fork, prompt variants and other message actions.
import { escHtml, showToast } from '../../../utils.js';
import { isManualCompactRowPersistable } from '../../../features/chat/core/manual-compact.js';
import { dropVerifiedLegacyDeliveryCopies } from '../../../features/chat/runtime/desktop-delivery-row.js';
import { clamp } from '../shared.js';
import { normalizeCreativeMode } from '../creative/mode.js';
import { syncActiveChat } from '../session/session-switch.js';
import {
  createEmptyChatSession, generateSessionId, getChatSessionById, isAssistantLikeMessage, setAgentSessionId,
} from '../session/session-store.js';
import { syncSessionHistoryToServerById } from '../session/side-chat.js';
import { currentAbortController, isSessionThinking } from '../stream/stream-state.js';
import { makeQueuedChatTurn } from '../composer/queued-prompts.js';
import { normalizeCanvasProjectLink } from '../canvas/project.js';
import { sanitizeChatMessageForDurableStorage, saveChatSessions } from '../session/session-storage.js';
import { applyAutoSessionTitleOnce } from '../session/session-titles.js';
import { renderChatMessages } from './timeline.js';
import { copyTextToClipboard } from './generated-media.js';
import { withoutFollowups } from '../../../cards/card-utils.js';
import { sendChat } from '../composer/send.js';
import { normalizeCanvasPath } from '../canvas/paths.js';

function cloneChatMessageForBranch(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const clone = JSON.parse(JSON.stringify(msg));
  delete clone._promptVariants;
  delete clone._promptVariantActive;
  delete clone._editingDraft;
  return clone;
}

function getMessageCopyText(msg) {
  return msg?.role === 'user' ? String(msg.content || '').trim() : withoutFollowups(msg?.content);
}

export function isVoiceAgentWorkerHandoffMessage(msg) {
  const label = String(msg?.channelLabel || msg?.source || '').toLowerCase();
  return msg?.voiceAgentWorkerHandoff === true
    || label.includes('voice agent handoff')
    || label.includes('realtime agent dispatch');
}

function findAssistantResponseIndex(history, userIndex) {
  const list = Array.isArray(history) ? history : [];
  for (let i = userIndex + 1; i < list.length; i++) {
    const msg = list[i];
    if (!msg) continue;
    if (msg.role === 'user') return -1;
    if (isAssistantLikeMessage(msg)) return i;
  }
  return -1;
}

function getBranchTailStartIndex(history, userIndex) {
  const assistantIndex = findAssistantResponseIndex(history, userIndex);
  return assistantIndex >= 0 ? assistantIndex + 1 : userIndex + 1;
}

function getPromptVariants(userIndex) {
  const msg = (window.chatHistory || [])[userIndex];
  return Array.isArray(msg?._promptVariants) ? msg._promptVariants : [];
}

function getPromptVariantActiveIndex(userIndex) {
  const variants = getPromptVariants(userIndex);
  const raw = Number((window.chatHistory || [])[userIndex]?._promptVariantActive);
  if (!variants.length) return -1;
  return Number.isFinite(raw) ? clamp(Math.floor(raw), 0, variants.length - 1) : 0;
}

function makePromptVariantFromTimeline(userIndex) {
  const history = window.chatHistory || [];
  const user = cloneChatMessageForBranch(history[userIndex]);
  if (!user) return null;
  const assistantIndex = findAssistantResponseIndex(history, userIndex);
  const assistant = assistantIndex >= 0 ? cloneChatMessageForBranch(history[assistantIndex]) : null;
  const tailStart = assistantIndex >= 0 ? assistantIndex + 1 : userIndex + 1;
  const tail = history.slice(tailStart).map(cloneChatMessageForBranch).filter(Boolean);
  return { user, assistant, tail };
}

function attachPromptVariantsToUserMessage(user, variants, activeIndex) {
  const next = cloneChatMessageForBranch(user) || { role: 'user', content: '', timestamp: Date.now() };
  next._promptVariants = variants;
  next._promptVariantActive = activeIndex;
  return next;
}

function saveActivePromptVariant(userIndex) {
  const history = window.chatHistory || [];
  const msg = history[userIndex];
  const variants = Array.isArray(msg?._promptVariants) ? msg._promptVariants : null;
  if (!variants || !variants.length) return variants || [];
  const activeIndex = getPromptVariantActiveIndex(userIndex);
  const current = makePromptVariantFromTimeline(userIndex);
  if (current) variants[activeIndex] = current;
  msg._promptVariants = variants;
  msg._promptVariantActive = activeIndex;
  return variants;
}

function ensurePromptVariantsForEdit(userIndex) {
  const history = window.chatHistory || [];
  const msg = history[userIndex];
  if (!msg || msg.role !== 'user') return null;
  if (Array.isArray(msg._promptVariants) && msg._promptVariants.length) {
    saveActivePromptVariant(userIndex);
    return msg._promptVariants;
  }
  const original = makePromptVariantFromTimeline(userIndex);
  msg._promptVariants = original ? [original] : [];
  msg._promptVariantActive = 0;
  return msg._promptVariants;
}

export function historyForServer(history = window.chatHistory || []) {
  // Covered legacy delivery copies are never written back; a sole copy is kept.
  return dropVerifiedLegacyDeliveryCopies(Array.isArray(history) ? history : [])
    .filter((msg) => msg && (msg.role === 'user' || isAssistantLikeMessage(msg)))
    .filter(isManualCompactRowPersistable)
    .map((msg) => ({
      ...sanitizeChatMessageForDurableStorage(cloneChatMessageForBranch(msg)),
      role: msg.role === 'user' ? 'user' : 'assistant',
      content: String(msg.content || ''),
      timestamp: Number(msg.timestamp) || Date.now(),
    }))
    .filter((msg) => msg.content.trim());
}

export async function syncActiveSessionHistoryToServer(history = window.chatHistory || [], options = {}) {
  const sid = String(window.activeChatSessionId || '').trim();
  if (!sid) return false;
  const page = getChatSessionById(sid)?.historyPage;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        history: historyForServer(history),
        resetCompaction: options.resetCompaction === true,
        historyWindowCursor: page?.hasOlder ? (page.olderCursor || '') : undefined,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (err) {
    console.warn('[ChatPage] failed to sync edited session history:', err);
    showToast('Chat changes were not saved. Reload this chat before editing again.', '', 'error');
    return false;
  }
}

async function markEditRerunResetOnServer(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  try {
    await fetch(`/api/sessions/${encodeURIComponent(sid)}/edit-rerun-reset`, { method: 'POST' });
  } catch {}
}

export function waitForSessionIdle(sessionId, timeoutMs = 1800) {
  const sid = String(sessionId || '').trim();
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (!isSessionThinking(sid) || Date.now() - start >= timeoutMs) {
        resolve();
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

const _MSG_ICON_COPY = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>`;
const _MSG_ICON_PEN = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22H21"/><path d="M15 2a2.121 2.121 0 0 1 3 3L5 17l-4 1 1-4z"/></svg>`;
const _MSG_ICON_FORK = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="4" r="2"/><circle cx="5" cy="20" r="2"/><circle cx="19" cy="20" r="2"/><path d="M12 6v5l-5.5 7M12 11l5.5 7"/></svg>`;
const _MSG_ICON_SIDE = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v14"/><path d="M7 9h2"/><path d="M15 9h2"/><path d="M15 13h2"/></svg>`;
const _MSG_ICON_PREV = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>`;
const _MSG_ICON_NEXT = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>`;

export function renderMessageActions(msg, originalIndex) {
  const isUser = msg?.role === 'user';
  const copyTitle = isUser ? 'Copy prompt' : 'Copy response';
  const editOrFork = isUser
    ? `<button class="msg-action-btn" type="button" title="Edit prompt" onclick="startEditUserMessage(${originalIndex}, event)">${_MSG_ICON_PEN}</button>`
    : `<button class="msg-action-btn" type="button" title="Fork conversation" onclick="forkConversationFromAssistantMessage(${originalIndex}, event)">${_MSG_ICON_FORK}</button>`;
  return `<div class="msg-actions">
    <button class="msg-action-btn" type="button" title="${copyTitle}" onclick="copyChatMessage(${originalIndex}, event)">${_MSG_ICON_COPY}</button>
    ${editOrFork}
    <button class="msg-action-btn" type="button" title="Open side chat" onclick="sideChatFromMessage(${originalIndex}, event)">${_MSG_ICON_SIDE}</button>
    ${isUser ? renderPromptVariantNav(originalIndex) : ''}
  </div>`;
}

function renderPromptVariantNav(originalIndex) {
  const variants = getPromptVariants(originalIndex);
  if (variants.length < 2) return '';
  const active = getPromptVariantActiveIndex(originalIndex);
  return `<div class="msg-variant-nav" title="Prompt variants">
    <button class="msg-action-btn" type="button" title="Previous variant" ${active <= 0 ? 'disabled' : ''} onclick="switchPromptVariant(${originalIndex}, ${active - 1}, event)">${_MSG_ICON_PREV}</button>
    <span>${active + 1}/${variants.length}</span>
    <button class="msg-action-btn" type="button" title="Next variant" ${active >= variants.length - 1 ? 'disabled' : ''} onclick="switchPromptVariant(${originalIndex}, ${active + 1}, event)">${_MSG_ICON_NEXT}</button>
  </div>`;
}

export function renderUserEditComposer(msg, originalIndex) {
  const value = escHtml(String(msg?.content || ''));
  return `<div class="msg-edit-composer" onclick="event.stopPropagation()">
    <textarea id="msg-edit-input-${originalIndex}" class="msg-edit-input" rows="4">${value}</textarea>
    <div class="msg-edit-actions">
      <button type="button" class="msg-edit-btn" onclick="cancelEditUserMessage(event)">Cancel</button>
      <button type="button" class="msg-edit-btn msg-edit-btn-primary" onclick="submitEditedUserMessage(${originalIndex}, event)">Send</button>
    </div>
  </div>`;
}

async function copyChatMessage(originalIndex, ev) {
  if (ev) ev.stopPropagation();
  const msg = (window.chatHistory || [])[originalIndex];
  const text = getMessageCopyText(msg);
  if (!text) return;
  await copyTextToClipboard(text, 'Message copied', '', 'success');
}

async function forkConversationFromAssistantMessage(originalIndex, ev) {
  if (ev) ev.stopPropagation();
  const history = window.chatHistory || [];
  const msg = history[originalIndex];
  if (!isAssistantLikeMessage(msg)) return;
  const id = generateSessionId();
  const forkedHistory = history.slice(0, originalIndex + 1).map(cloneChatMessageForBranch).filter(Boolean);
  const source = getChatSessionById(window.activeChatSessionId) || {};
  const forked = {
    ...createEmptyChatSession(id),
    history: forkedHistory,
    processLog: [],
    creativeMode: normalizeCreativeMode(source.creativeMode),
    computerName: source.computerName || '',
    canvasProjectRoot: normalizeCanvasPath(source.canvasProjectRoot) || null,
    canvasProjectLabel: source.canvasProjectLabel || null,
    canvasProjectLink: normalizeCanvasProjectLink(source.canvasProjectLink),
    creativeSceneDoc: source.creativeSceneDoc || null,
    creativeSelectedId: source.creativeSelectedId || null,
    creativeTimelineMs: Number.isFinite(Number(source.creativeTimelineMs)) ? Number(source.creativeTimelineMs) : 0,
    creativeHistoryPast: [],
    creativeHistoryFuture: [],
    creativeHtmlMotionClip: source.creativeHtmlMotionClip || null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  applyAutoSessionTitleOnce(forked, forkedHistory);
  // Seed the backend session with the forked history. /api/chat builds context purely
  // from the server-side session store (getSession(sessionId).history) and ignores the
  // request `history` array, so without this the new session starts empty and the next
  // turn behaves like a fresh chat with no prior context. It also works where its source does.
  try {
    await syncSessionHistoryToServerById(id, forkedHistory, { resetCompaction: true, from: source.id });
  } catch (error) {
    showToast('Could not fork this chat', error?.message || String(error), 'error');
    return;
  }
  window.chatSessions.unshift(forked);
  window.activeChatSessionId = id;
  setAgentSessionId(id);
  window.editingUserMessageIndex = -1;
  saveChatSessions();
  syncActiveChat();
  try {
    if (source.id) {
      await fetch(`/api/sessions/${encodeURIComponent(id)}/resources/copy-from`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceSessionId: source.id }),
      });
    }
    const routeResponse = await fetch(`/api/sessions/${encodeURIComponent(String(source.id || ''))}/model-route`);
    const routeData = routeResponse.ok ? await routeResponse.json() : null;
    const override = routeData?.chatModelRoute?.override;
    if (override) {
      await fetch(`/api/sessions/${encodeURIComponent(id)}/model-route`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(override),
      });
    }
  } catch (err) {
    console.warn('[ChatPage] failed to seed forked session history on server:', err);
  }
  showToast('Conversation forked', 'Continue from the new branch when ready.', 'success');
}

function startEditUserMessage(originalIndex, ev) {
  if (ev) ev.stopPropagation();
  const msg = (window.chatHistory || [])[originalIndex];
  if (!msg || msg.role !== 'user') return;
  window.editingUserMessageIndex = originalIndex;
  renderChatMessages();
  setTimeout(() => {
    const input = document.getElementById(`msg-edit-input-${originalIndex}`);
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, 0);
}

function cancelEditUserMessage(ev) {
  if (ev) ev.stopPropagation();
  window.editingUserMessageIndex = -1;
  renderChatMessages();
}

async function submitEditedUserMessage(originalIndex, ev) {
  if (ev) ev.stopPropagation();
  const input = document.getElementById(`msg-edit-input-${originalIndex}`);
  const nextText = String(input?.value || '').trim();
  if (!nextText) return;
  await rerunEditedUserMessage(originalIndex, nextText);
}

async function rerunEditedUserMessage(originalIndex, nextText) {
  const sess = getChatSessionById(window.activeChatSessionId);
  const history = window.chatHistory || [];
  const userMsg = history[originalIndex];
  if (!sess || !userMsg || userMsg.role !== 'user') return;
  const previousText = String(userMsg.content || '').trim();
  if (previousText === nextText && !isSessionThinking(window.activeChatSessionId)) {
    window.editingUserMessageIndex = -1;
    renderChatMessages();
    return;
  }

  const sid = String(window.activeChatSessionId || '').trim();
  if (isSessionThinking(sid)) {
    window._editRerunAbortResetSessions.add(sid);
    await markEditRerunResetOnServer(sid);
    const ctrl = window._sessionAbortControllers?.[sid] || currentAbortController;
    if (ctrl && !ctrl.signal?.aborted) ctrl.abort();
    await waitForSessionIdle(sid);
  }

  if (window.activeChatSessionId !== sid) return;
  if (!await syncActiveSessionHistoryToServer(history.slice(0, originalIndex), { resetCompaction: true })) return;
  if (window.activeChatSessionId !== sid) {
    sess.history.splice(originalIndex);
    saveChatSessions();
    showToast('Edit not sent: you switched chats.', '', 'info');
    return;
  }
  const variants = ensurePromptVariantsForEdit(originalIndex) || [];
  const editedUser = {
    ...cloneChatMessageForBranch(userMsg),
    role: 'user',
    content: nextText,
    timestamp: Date.now(),
  };
  const nextVariant = { user: cloneChatMessageForBranch(editedUser), assistant: null, tail: [] };
  variants.push(nextVariant);
  const activeIndex = variants.length - 1;
  const activeUser = attachPromptVariantsToUserMessage(editedUser, variants, activeIndex);
  history.splice(originalIndex, history.length - originalIndex, activeUser);
  window.chatHistory = history;
  sess.history = history;
  applyAutoSessionTitleOnce(sess, history);
  sess.updatedAt = Date.now();
  window.editingUserMessageIndex = -1;
  saveChatSessions();
  renderChatMessages();
  await sendChat(makeQueuedChatTurn(nextText), { reuseExistingUserIndex: originalIndex });
}

async function switchPromptVariant(originalIndex, targetIndex, ev) {
  if (ev) ev.stopPropagation();
  if (isSessionThinking(window.activeChatSessionId)) {
    showToast('Wait for the current response to finish before switching variants.', '', 'info');
    return;
  }
  const history = window.chatHistory || [];
  const msg = history[originalIndex];
  if (!msg || msg.role !== 'user') return;
  const variants = saveActivePromptVariant(originalIndex);
  if (!Array.isArray(variants) || !variants[targetIndex]) return;
  const selected = variants[targetIndex];
  const nextUser = attachPromptVariantsToUserMessage(selected.user, variants, targetIndex);
  const replacement = [nextUser];
  if (selected.assistant) replacement.push(cloneChatMessageForBranch(selected.assistant));
  if (Array.isArray(selected.tail)) replacement.push(...selected.tail.map(cloneChatMessageForBranch).filter(Boolean));
  const sid = window.activeChatSessionId;
  const sess = getChatSessionById(sid);
  if (!sess || !await syncActiveSessionHistoryToServer(history.slice(0, originalIndex).concat(replacement), { resetCompaction: true })) return;
  sess.history.splice(originalIndex, sess.history.length - originalIndex, ...replacement);
  applyAutoSessionTitleOnce(sess, sess.history);
  sess.updatedAt = Date.now();
  if (window.activeChatSessionId === sid) {
    window.chatHistory = sess.history;
    window.editingUserMessageIndex = -1;
  }
  saveChatSessions();
  if (window.activeChatSessionId === sid) renderChatMessages();
}

export function updatePromptVariantAfterRerun(userIndex) {
  const history = window.chatHistory || [];
  const msg = history[userIndex];
  if (!msg || !Array.isArray(msg._promptVariants) || !msg._promptVariants.length) return;
  saveActivePromptVariant(userIndex);
  saveChatSessions();
}
window.copyChatMessage = copyChatMessage;
window.forkConversationFromAssistantMessage = forkConversationFromAssistantMessage;
window.startEditUserMessage = startEditUserMessage;
window.cancelEditUserMessage = cancelEditUserMessage;
window.submitEditedUserMessage = submitEditedUserMessage;
window.switchPromptVariant = switchPromptVariant;
