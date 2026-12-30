// Side chats and the split pane.
import { sendsChat } from '../../../features/chat/composer-keys.js';
import { api } from '../../../api.js';
import { dispatchDesktopChatLifecycle } from '../../../features/chat/lifecycle.js';
import { escHtml, showToast } from '../../../utils.js';
import { formatModelWithReasoning } from '../../../model-display.js';
import { backgroundAgentRecordToMessage, resolveBackgroundAgentIdentity } from '../../../background-agent-work.js';
import { backgroundAgentFollowUpThreadHistory } from '../../../features/chat/core/desktop-background-agent-work.js';
import { backgroundRecordWithOwnFileChanges, createBackgroundFileChangesLoader } from '../../../features/chat/core/background-file-changes.js';
import { backgroundRecordWithFullPrompts, createBackgroundPromptLoader } from '../../../features/chat/core/background-full-prompts.js';
import { renderNewChatGlanceHtml } from '../../../chat/new-chat-glance.js';
import { SIDE_CHAT_STATE_KEY } from '../shared.js';
import { desktopTimelineController, desktopTimelineEntries, setDesktopSecondaryChatRuntime, syncDesktopChatRuntime } from '../runtime.js';
import { normalizeCreativeMode } from '../creative/mode.js';
import {
  createEmptyChatSession, ensureActiveChatSessionExists, generateSessionId, getChatSessionById, isInternalChatMessage,
} from './session-store.js';
import { renderBackgroundAgentDetail } from '../background-agents/detail.js';
import { newChatClientRequestId } from '../stream/active-runs.js';
import { makeQueuedChatTurn } from '../composer/queued-prompts.js';
import { normalizeCanvasProjectLink } from '../canvas/project.js';
import { saveChatSessions } from './session-storage.js';
import { historyForServer } from '../messages/message-actions.js';
import { renderChatMessages } from '../messages/timeline.js';
import {
  renderBackgroundAgentWorkflowAvatar, renderSessionThinkingHtml, renderUnifiedDesktopComposerHtml,
  renderUnifiedDesktopLiveMessageHtml, renderVisibleChatHistoryHtml,
} from '../messages/history-view.js';
import { sendChat } from '../composer/send.js';
import { startDesktopNewChat } from './new-chat-context.js';
import { restoreDesktopComposerAfterFailedSend } from './session-switch.js';
import { backgroundAgentEventsToLiveTraceEntries } from '../background-agents/lanes.js';
import { normalizeCanvasPath } from '../canvas/paths.js';

function generateSideChatId() {
  return `side_${generateSessionId().replace(/^sess_/, '')}`;
}

function normalizeSideChatLink(link) {
  const id = String(link?.id || link?.sessionId || '').trim();
  const parentSessionId = String(link?.parentSessionId || '').trim();
  if (!id || !parentSessionId) return null;
  return {
    id,
    parentSessionId,
    title: String(link?.title || 'Side chat').trim() || 'Side chat',
    anchorIndex: Number.isInteger(link?.anchorIndex) ? link.anchorIndex : null,
    anchorPreview: String(link?.anchorPreview || '').trim(),
    createdAt: Number(link?.createdAt || Date.now()) || Date.now(),
    updatedAt: Number(link?.updatedAt || link?.createdAt || Date.now()) || Date.now(),
    closed: link?.closed === true,
    // Chat-tab panes (desktop split view) are independent chats, not children.
    multiChat: link?.multiChat === true || link?.__promMultiChatTab === true,
  };
}

export function isMultiChatSideLink(link) {
  return link?.multiChat === true || link?.__promMultiChatTab === true;
}

export function loadSideChatLinks() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SIDE_CHAT_STATE_KEY) || '[]');
    window.sideChatLinks = Array.isArray(parsed)
      ? parsed.map(normalizeSideChatLink).filter(Boolean)
      : [];
  } catch {
    window.sideChatLinks = [];
  }
  return window.sideChatLinks;
}

function saveSideChatLinks() {
  try {
    localStorage.setItem(SIDE_CHAT_STATE_KEY, JSON.stringify((window.sideChatLinks || []).map(normalizeSideChatLink).filter(Boolean)));
  } catch {}
  updateSideChatChrome();
}

function getSideChatLinksForParent(parentSessionId = window.activeChatSessionId, options = {}) {
  const parent = String(parentSessionId || '').trim();
  if (!parent) return [];
  const includeClosed = options.includeClosed === true;
  return (window.sideChatLinks || [])
    .filter((link) => String(link?.parentSessionId || '') === parent)
    .filter((link) => !isMultiChatSideLink(link))
    .filter((link) => includeClosed || link.closed !== true)
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

export function getActiveSideChatLink() {
  const activeId = String(window.activeSideChatId || '').trim();
  if (!activeId) return null;
  const link = (window.sideChatLinks || []).find((item) => String(item?.id || '') === activeId) || null;
  if (!link) return null;
  // A chat-tab pane stays beside whatever chat is on the left; it only closes
  // when that same chat is opened on the left.
  if (isMultiChatSideLink(link)) {
    return String(link.id || '') !== String(window.activeChatSessionId || '') ? link : null;
  }
  return String(link.parentSessionId || '') === String(window.activeChatSessionId || '') ? link : null;
}

export function getSideChatSession() {
  const link = getActiveSideChatLink();
  return link ? getChatSessionById(link.id) : null;
}

export function isSessionVisibleInChatSurface(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return false;
  if (sid === String(window.activeChatSessionId || '').trim()) return true;
  return window.sideChatSplitOpen && sid === String(window.activeSideChatId || '').trim();
}

function getSideChatParentSession(link = getActiveSideChatLink()) {
  return link ? getChatSessionById(link.parentSessionId) : null;
}

function sideChatReferenceMessages(parentSession, anchorIndex = null) {
  const history = Array.isArray(parentSession?.history) ? parentSession.history : [];
  const selected = Number.isInteger(anchorIndex) && anchorIndex >= 0
    ? history.slice(Math.max(0, anchorIndex - 4), anchorIndex + 1)
    : history.slice(-8);
  return selected
    .filter((msg) => msg && !isInternalChatMessage(msg))
    .map((msg) => {
      const role = msg.role === 'user' ? 'User' : 'Prometheus';
      const text = String(msg.content || '').replace(/\s+/g, ' ').trim();
      return text ? `${role}: ${text.slice(0, 420)}` : '';
    })
    .filter(Boolean);
}

function buildSideChatBoundaryMessage(parentSession, options = {}) {
  const parentTitle = String(parentSession?.title || 'Main chat').trim();
  const anchorPreview = String(options.anchorPreview || '').trim();
  const reference = sideChatReferenceMessages(parentSession, options.anchorIndex);
  const lines = [
    '[Side chat boundary]',
    `Parent chat: ${parentTitle}`,
    '',
    'Inherited parent context is reference only.',
    'Do not continue old plans, edits, tool calls, approvals, or implementation work from the parent unless the user explicitly asks in this side chat.',
    'Default behavior: answer questions, explore lightly, and avoid mutating files, git, config, permissions, or workspace state.',
    anchorPreview ? `Anchor: ${anchorPreview}` : '',
    reference.length ? '' : '',
    reference.length ? 'Reference snapshot:' : '',
    ...reference.map((line) => `- ${line}`),
    '[/Side chat boundary]',
  ].filter((line) => line !== '');
  return {
    role: 'assistant',
    content: lines.join('\n'),
    timestamp: Date.now(),
    channelLabel: 'side chat',
    sideChatBoundary: true,
  };
}

function makeSideChatTitle(seed = '') {
  const text = String(seed || '').replace(/\s+/g, ' ').trim();
  if (!text) return 'Side chat';
  return text.length > 42 ? `${text.slice(0, 39)}...` : text;
}

export function updateSideChatChrome() {
  const links = getSideChatLinksForParent(window.activeChatSessionId);
  const sideChatActive = window.sideChatSplitOpen && !!getActiveSideChatLink();
  const backgroundAgentActive = !!String(window.backgroundAgentDetailId || '').trim();
  const btn = document.getElementById('side-chats-toggle-btn');
  if (btn) {
    const hasLinks = links.length > 0;
    btn.style.display = hasLinks ? 'inline-flex' : 'none';
    btn.classList.toggle('active', sideChatActive);
    btn.title = hasLinks ? `${links.length} linked side chat${links.length === 1 ? '' : 's'}` : 'Side chats';
  }
  document.body?.classList?.toggle('side-chat-split-active', sideChatActive || backgroundAgentActive);
  document.body?.classList?.toggle('background-agent-detail-active', backgroundAgentActive);
}

function showSideChatSplit(sideChatId = window.activeSideChatId) {
  const link = (window.sideChatLinks || []).find((item) => String(item?.id || '') === String(sideChatId || '')) || getSideChatLinksForParent()[0] || null;
  if (!link) {
    window.sideChatSplitOpen = false;
    window.activeSideChatId = '';
    setDesktopSecondaryChatRuntime('');
    updateSideChatChrome();
    renderChatMessages();
    dispatchDesktopChatLifecycle('side-chat-state', { open: false, sessionId: '' });
    return false;
  }
  link.closed = false;
  link.updatedAt = Date.now();
  window.backgroundAgentDetailId = '';
  window.activeSideChatId = link.id;
  window.sideChatSplitOpen = true;
  const sideSession = getChatSessionById(link.id);
  setDesktopSecondaryChatRuntime(link.id);
  if (sideSession) syncDesktopChatRuntime(sideSession, { source: 'desktop-secondary-view' });
  saveSideChatLinks();
  renderChatMessages();
  dispatchDesktopChatLifecycle('side-chat-state', { open: true, sessionId: link.id, parentSessionId: link.parentSessionId });
  return true;
}

function closeSideChatSplit() {
  const sessionId = String(window.activeSideChatId || '').trim();
  window.sideChatSplitOpen = false;
  setDesktopSecondaryChatRuntime('');
  updateSideChatChrome();
  renderChatMessages();
  dispatchDesktopChatLifecycle('side-chat-state', { open: false, sessionId });
}

/** With `from`, the chat this one comes from, it must arrive: that also decides where it works. */
export async function syncSessionHistoryToServerById(sessionId, history = [], options = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sid)}/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        history: historyForServer(history),
        resetCompaction: options.resetCompaction === true,
        from: options.from,
      }),
    });
    if (options.from && !response.ok) throw new Error((await response.json().catch(() => null))?.error || 'Prometheus did not save it.');
  } catch (err) {
    if (options.from) throw err;
    console.warn('[ChatPage] failed to sync side chat history:', err);
  }
}

export async function createSideChat(options = {}) {
  // What was typed goes back to the chat it was typed in, also when another one is open by then.
  const typedIn = window.activeChatSessionId;
  const giveBack = (sessionId) => { if (options.typed) restoreDesktopComposerAfterFailedSend(sessionId, options.typed); return null; };
  if (!(await startDesktopNewChat())) return giveBack(typedIn);
  ensureActiveChatSessionExists();
  const parentSessionId = String(window.activeChatSessionId || '').trim();
  const parent = getChatSessionById(parentSessionId);
  if (!parent) return null;
  const id = generateSideChatId();
  const anchorIndex = Number.isInteger(options.anchorIndex) ? options.anchorIndex : null;
  const anchorMsg = anchorIndex != null ? (parent.history || [])[anchorIndex] : null;
  const initialText = String(options.initialText || '').trim();
  const anchorPreview = String(options.anchorPreview || anchorMsg?.content || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const side = {
    ...createEmptyChatSession(id),
    title: String(options.title || '').trim() || makeSideChatTitle(initialText || anchorPreview || 'Side chat'),
    autoTitleLocked: true,
    history: [buildSideChatBoundaryMessage(parent, { anchorIndex, anchorPreview })],
    processLog: [],
    creativeMode: normalizeCreativeMode(parent.creativeMode),
    canvasProjectRoot: normalizeCanvasPath(parent.canvasProjectRoot) || null,
    canvasProjectLabel: parent.canvasProjectLabel || null,
    canvasProjectLink: normalizeCanvasProjectLink(parent.canvasProjectLink),
    sideChat: true,
    parentSessionId,
    computerName: parent.computerName || '',
  };
  try {
    await syncSessionHistoryToServerById(id, side.history, {
      // A chat nothing was said in yet is not saved, and has no place of its own.
      resetCompaction: true, from: parent.history?.length || parent.computerName || parent.projectId ? parentSessionId : '',
    });
  } catch (error) {
    showToast('Could not start a side chat', error?.message || String(error), 'error');
    return giveBack(parentSessionId);
  }
  window.chatSessions.unshift(side);
  window.sideChatLinks = [
    {
      id,
      parentSessionId,
      title: side.title,
      anchorIndex,
      anchorPreview,
      createdAt: side.createdAt,
      updatedAt: side.updatedAt,
      closed: false,
    },
    ...(window.sideChatLinks || []),
  ];
  saveChatSessions();
  saveSideChatLinks();
  showSideChatSplit(id);
  if (initialText) {
    setTimeout(() => sendSideChatMessage(initialText), 0);
  }
  return side;
}

export async function openOrCreateSideChat(initialText = '', typed = '') {
  const existing = getSideChatLinksForParent()[0];
  if (existing && !initialText) {
    showSideChatSplit(existing.id);
    return getChatSessionById(existing.id);
  }
  return createSideChat({ initialText, typed });
}

function sideChatFromMessage(originalIndex, ev) {
  if (ev) ev.stopPropagation();
  const msg = (window.chatHistory || [])[originalIndex];
  createSideChat({
    anchorIndex: originalIndex,
    anchorPreview: msg?.content || '',
  });
}

async function sendSideChatMessage(message = null) {
  const link = getActiveSideChatLink();
  const side = getSideChatSession();
  if (!link || !side) return;
  const input = document.getElementById('side-chat-input');
  const text = String(message == null ? input?.value || '' : message).trim();
  if (!text) return;
  if (input) {
    input.value = '';
    input.style.height = 'auto';
  }
  link.updatedAt = Date.now();
  saveSideChatLinks();
  await sendChat(makeQueuedChatTurn(text), {
    clientRequestId: newChatClientRequestId(side.id),
    sessionIdOverride: side.id,
    sideChat: true,
  });
  window.activeSideChatId = side.id;
  window.sideChatSplitOpen = true;
  updateSideChatChrome();
  renderChatMessages();
}

function handleSideChatInputKeydown(event) {
  if (sendsChat(event)) {
    event.preventDefault();
    sendSideChatMessage();
  }
}

function handleSideChatInputResize(input) {
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = `${Math.min(180, Math.max(42, input.scrollHeight))}px`;
}

export function desktopSplitPaneKicker(session) {
  return String(session?.canvasProjectLabel || session?.projectName || '').trim();
}

export function renderSplitPaneWelcomeHtml(projectWelcome = null) {
  if (!projectWelcome) {
    return `<div class="chat-welcome chat-welcome-pane chat-welcome-glance" id="chat-welcome" onclick="openNewChatGlanceTarget(event)">${renderNewChatGlanceHtml()}</div>`;
  }
  return `<div class="chat-welcome chat-welcome-pane chat-welcome-project" id="chat-welcome">
      <div class="chat-welcome-icon"><img src="/assets/Prometheus.png" alt="" style="width:64px;height:64px;object-fit:contain;opacity:0.90;"></div>
      <h2>Prometheus One</h2>
      <p>${escHtml(projectWelcome.prompt)}</p>
    </div>`;
}

export function renderSideChatPaneHtml(timelineBudget = null) {
  const link = getActiveSideChatLink();
  const side = getSideChatSession();
  if (!link || !side) return '';
  const multiChat = isMultiChatSideLink(link);
  const title = side.title || link.title || (multiChat ? 'New chat' : 'Side chat');
  const parent = multiChat ? null : getSideChatParentSession(link);
  const parentTitle = parent?.title || 'Main chat';
  const kicker = multiChat ? desktopSplitPaneKicker(side) : `Side chat · ${parentTitle}`;
  const entries = desktopTimelineEntries(side.history || [], side.id);
  const timeline = desktopTimelineController.select(`desktop:side:${side.id}`, entries, {
    ...(timelineBudget || {}), hidden: document.hidden === true,
  });
  const historyHtml = renderVisibleChatHistoryHtml(side.history || [], {
    sessionId: side.id, readonly: true, hideSideChatBoundary: true, entries: timeline.paintEntries,
  });
  const thinkingHtml = renderSessionThinkingHtml(side.id);
  return `
    <section class="side-chat-pane" data-chat-pane-key="side:${escHtml(side.id)}"${multiChat ? ' data-multi-chat-pane="1"' : ''} aria-label="${escHtml(multiChat ? `${title} (right pane)` : 'Side chat')}">
      <div class="side-chat-header">
        <div class="side-chat-title-wrap">
          ${kicker ? `<div class="side-chat-kicker">${escHtml(kicker)}</div>` : ''}
          <div class="side-chat-title">${escHtml(title)}</div>
        </div>
        <button class="side-chat-close" type="button" onclick="closeSideChatSplit()" title="${multiChat ? 'Close split view' : 'Close side chat'}" aria-label="${multiChat ? 'Close split view' : 'Close side chat'}">×</button>
      </div>
      <div class="side-chat-messages" id="side-chat-messages">
        ${historyHtml || `<div class="side-chat-empty">${multiChat ? 'No messages yet. Send one below.' : 'Start a side chat from the composer or message action.'}</div>`}
        ${thinkingHtml}
      </div>
      ${renderUnifiedDesktopComposerHtml({
        inputId: 'side-chat-input',
        sessionId: side.id,
        secondarySurface: 'side-chat',
        placeholder: 'Send Prometheus a message',
        composerClass: 'side-chat-composer',
        attachAction: multiChat
          ? "showToast('Attach files from the left pane', 'Drag this chat onto the left side to attach files to it.', 'info')"
          : "showToast('Side chat attachments use the main chat context.', 'Attach files in the main composer before opening side context.', 'info')",
        voiceAction: "toggleUnifiedDesktopComposerDictation('side-chat-input', this)",
        sendAction: 'sendSideChatMessage()',
        inputAttributes: 'oninput="handleSideChatInputResize(this)" onkeydown="handleSideChatInputKeydown(event)"',
      })}
    </section>`;
}

// A worker's own card comes from its own execution record (read-only lookup).
export const desktopBackgroundFileChanges = createBackgroundFileChangesLoader({
  fetchStatus: (executionId) => api(`/api/background/${encodeURIComponent(executionId)}/status`),
  onLoaded: () => renderBackgroundAgentDetail(),
});
// Assignments known only by their 160-char poll preview get their full text
// from the execution's UI status (read-only, once per execution).
export const desktopBackgroundPrompts = createBackgroundPromptLoader({
  fetchStatus: (executionId) => api(`/api/background/${encodeURIComponent(executionId)}/status`),
  onLoaded: () => renderBackgroundAgentDetail(),
});

export function renderBackgroundAgentSidePaneHtml(sourceRecord, timelineBudget = null) {
  if (!sourceRecord) return '';
  const record = backgroundRecordWithFullPrompts(backgroundRecordWithOwnFileChanges(sourceRecord, desktopBackgroundFileChanges), desktopBackgroundPrompts);
  const identity = resolveBackgroundAgentIdentity(record.id, {
    existingName: record.agentName,
    existingColor: record.agentColor,
  });
  const status = String(record.status || 'running').toLowerCase();
  const running = ['queued', 'running', 'in_progress'].includes(status);
  const statusLabel = status === 'in_progress' ? 'running' : status;
  const message = {
    ...backgroundAgentRecordToMessage({
      ...record,
      agentName: identity.name,
      agentColor: identity.color,
    }),
    workflowLabel: identity.name,
    workflowAvatarHtml: renderBackgroundAgentWorkflowAvatar(identity),
    // Persisted structured traces are authoritative. Older records only have
    // process events, so retain the event-to-trace recovery fallback.
    liveTraceEntries: Array.isArray(record.liveTraceEntries) && record.liveTraceEntries.length
      ? record.liveTraceEntries.slice()
      : backgroundAgentEventsToLiveTraceEntries(record.events),
    _backgroundAgentLive: running,
    streaming: running,
  };
  const steerHistory = (Array.isArray(record.steerMessages) ? record.steerMessages : [])
    .map((steer) => ({
      role: 'user',
      content: String(steer?.content || '').trim(),
      timestamp: Number(steer?.timestamp || Date.now()) || Date.now(),
      channelLabel: 'steer',
      workflowGroupId: String(steer?.workflowGroupId || `chat_steer_background_${record.id}`).trim(),
      workflowPart: 'interruption',
    }))
    .filter((steer) => steer.content);
  const sideSessionId = `background:${record.id}`;
  steerHistory.unshift(...backgroundAgentFollowUpThreadHistory(record, identity, renderBackgroundAgentWorkflowAvatar(identity)));
  const sideHistory = running ? steerHistory : [...steerHistory, message];
  const sideEntries = desktopTimelineEntries(sideHistory, sideSessionId);
  const sideTimeline = desktopTimelineController.select(`desktop:side:${sideSessionId}`, sideEntries, {
    ...(timelineBudget || {}), hidden: document.hidden === true,
  });
  const historyHtml = running
    ? `${renderVisibleChatHistoryHtml(steerHistory, {
      sessionId: sideSessionId,
      readonly: true,
      hideSideChatBoundary: true,
      entries: sideTimeline.paintEntries,
    })}${renderUnifiedDesktopLiveMessageHtml(message, { sessionId: `background:${record.id}` })}`
    : renderVisibleChatHistoryHtml(sideHistory, {
      sessionId: sideSessionId,
      readonly: true,
      hideSideChatBoundary: true,
      entries: sideTimeline.paintEntries,
    });
  return `
    <section class="side-chat-pane background-agent-side-pane" data-background-agent-id="${escHtml(record.id)}" data-chat-pane-key="side:${escHtml(sideSessionId)}" aria-label="${escHtml(identity.name)} background work" style="--background-agent-color:${escHtml(identity.color)}">
      <div class="side-chat-header">
        <div class="side-chat-title-wrap">
          <div class="side-chat-kicker">${escHtml(record.model ? formatModelWithReasoning(record.model, record.providerId, record.reasoningEffort) : statusLabel)}</div>
          <div class="side-chat-title" style="color:${escHtml(identity.color)}">${escHtml(identity.name)}</div>
        </div>
        <button class="side-chat-close" type="button" onclick="closeBackgroundAgentDetail()" title="Close background work" aria-label="Close background work">×</button>
      </div>
      <div class="side-chat-messages background-agent-side-messages" id="background-agent-side-messages">
        ${historyHtml || '<div class="side-chat-empty">Waiting for live agent activity...</div>'}
      </div>
      ${renderUnifiedDesktopComposerHtml({
        inputId: 'background-agent-chat-input',
        sessionId: sideSessionId,
        secondarySurface: 'background-agent',
        placeholder: `Steer ${identity.name} directly`,
        composerClass: 'side-chat-composer background-agent-side-composer',
        attachAction: "showToast('Attachments stay on the main composer while you steer a background agent.', '', 'info')",
        voiceAction: "toggleUnifiedDesktopComposerDictation('background-agent-chat-input', this)",
        sendAction: 'sendBackgroundAgentSteerMessage()',
        inputAttributes: 'oninput="handleBackgroundAgentInputResize(this)" onkeydown="handleBackgroundAgentInputKeydown(event)"',
        footerHint: `Live steer · sent directly to ${identity.name}`,
      })}
    </section>`;
}
window.sideChatFromMessage = sideChatFromMessage;
window.showSideChatSplit = showSideChatSplit;
window.closeSideChatSplit = closeSideChatSplit;
window.sendSideChatMessage = sendSideChatMessage;
window.handleSideChatInputKeydown = handleSideChatInputKeydown;
window.handleSideChatInputResize = handleSideChatInputResize;
