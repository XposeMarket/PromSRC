// Queued prompts and steering a running turn.
import { ICONS, escapeHtml } from '../mobile-shell.js';
import { pmToast } from '../mobile-feedback.js';
import { attachMobileButtonHaptic } from '../mobile-model-badge.js';
import { MOBILE_CHAT_SESSION_ID, loadMobileChatRunStatus, updateMobileChatSessionHistory, mobileGatewayFetch } from '../mobile-api.js';
import { __pmChat, _getMobileQueuedPrompts, _nowTime, mobileChatRuntimeAdapter, mobileChatSteerSnapshotWriteQueues } from './state.js';
import { _saveMobileThreadCache } from './thread-cache.js';
import { _adoptMobileActiveRunState, _readMobileActiveRun } from './active-run.js';
import { _mobileHistoryForServer, _sanitizeMobileAttachmentPreviewForServer } from './history/server-mapping.js';
import { _findLatestAssistantTurn } from './history/merge.js';
import { _mobileAssistantWorkStartedAt } from './messages/work-timer.js';
import {
  _buildMobileFileContextNote, _commitMobileTranscriptCache, _renderThread, _scrollChat, _uploadMobileChatAttachments,
} from './renderer-bridge.js';
import {
  _pmNormalizeSelectedComposerSkillRefs, _pmNormalizeSelectedSkillIds, setPmSelectedComposerSkillIds, setPmSelectedComposerSkills,
} from './composer/skill-picker.js';

export function _isMobileChatSteerWorkflowGroup(groupId) {
  return /^chat_steer_/i.test(String(groupId || '').trim());
}

function _clearMobileChatSteerPresentation(message) {
  if (!message || typeof message !== 'object') return;
  delete message.workflowGroupId;
  delete message.workflowPart;
  delete message.workflowLabel;
  delete message.suppressWorkTimer;
  delete message._steerTimerAnchor;
  delete message._steerTimerAnchorTurn;
  delete message._steerFrozenTrace;
  if (String(message.messageKind || '') === 'steer_continuation') delete message.messageKind;
}

// Keep the visible steer boundary through finalization and reconnect. The
// source trace, user steer, and continuation are three durable timeline rows.
export function _settleMobileChatSteerWorkflow(thread, finalTurn) {
  return false;
}

export const PM_MOBILE_MAX_QUEUED_PROMPTS = 8;

function _moveMobileQueuedPromptToComposer(sessionId, index) {
  const sid = String(sessionId || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
  const queue = _getMobileQueuedPrompts(sid);
  if (!Number.isInteger(index) || index < 0 || index >= queue.length) return;
  const item = queue.splice(index, 1)[0] || {};
  try { window.__pmMobileOpenChatComposer?.({ reason: 'queued-prompt' }); } catch {}
  const input = document.getElementById('pm-composer-input');
  if (input) {
    setPmSelectedComposerSkillIds(_pmNormalizeSelectedSkillIds(item.selectedSkillIds || item.forcedSkillIds || item.matchedSkillIds));
    setPmSelectedComposerSkills(_pmNormalizeSelectedComposerSkillRefs(item.selectedSkillRefs || item.selectedSkills));
    input.value = String(item.message || '').trim();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
  }
  _renderMobileQueuedPromptsPanel(sid);
}

export function _setMobileChatSteerContinuationTurn(sourceTurn, continuationTurn) {
  if (!sourceTurn || !continuationTurn) return;
  try {
    Object.defineProperty(sourceTurn, '_steerContinuationTurn', {
      value: continuationTurn,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(continuationTurn, '_steerSourceTurn', {
      value: sourceTurn,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(continuationTurn, '_steerTimerAnchorTurn', {
      value: sourceTurn._steerTimerAnchorTurn || sourceTurn,
      configurable: true,
      writable: true,
    });
  } catch {
    sourceTurn._steerContinuationTurn = continuationTurn;
    continuationTurn._steerSourceTurn = sourceTurn;
    continuationTurn._steerTimerAnchorTurn = sourceTurn._steerTimerAnchorTurn || sourceTurn;
  }
}

function _persistMobileChatSteerSnapshot(sessionId) {
  const sid = String(sessionId || '').trim();
  const thread = sid ? __pmChat.threads?.[sid] : null;
  if (!sid || !Array.isArray(thread)) return Promise.resolve(false);
  mobileChatRuntimeAdapter.sync(sid, { history: thread, source: 'mobile-steer-persist' });
  const history = _mobileHistoryForServer(thread);
  const previous = mobileChatSteerSnapshotWriteQueues.get(sid) || Promise.resolve(true);
  const write = previous.catch(() => false)
    .then(() => updateMobileChatSessionHistory(sid, history))
    .then(() => true)
    .catch((err) => {
      console.warn('[mobile chat] failed to persist steer state:', err);
      return false;
    });
  mobileChatSteerSnapshotWriteQueues.set(sid, write);
  write.finally(() => {
    if (mobileChatSteerSnapshotWriteQueues.get(sid) === write) mobileChatSteerSnapshotWriteQueues.delete(sid);
  });
  return write;
}

export function _appendMobileQueuedSteerTurn(sessionId, message, data = {}) {
  const sid = String(sessionId || '').trim();
  const text = String(message || '').trim();
  const thread = sid ? __pmChat.threads?.[sid] : null;
  if (!sid || !text || !Array.isArray(thread)) return false;
  const durableMessageId = String(data?.messageId || '').trim();
  const existingSteer = thread.find((turn) => (durableMessageId && String(turn?.messageId || '') === durableMessageId)
    || (data.clientSteerId && turn?.clientSteerId === data.clientSteerId));
  if (existingSteer) {
    // The optimistic split already exists. Adopt the server identities without
    // adding a second boundary when its broadcast beats the POST response.
    const oldGroup = existingSteer.workflowGroupId;
    if (data.workflowGroupId) thread.forEach((turn) => {
      if (!oldGroup || turn.workflowGroupId !== oldGroup) return;
      turn.workflowGroupId = data.workflowGroupId;
      if (turn.workflowPart === 'before_interruption') {
        if (data.beforeMessageId) turn.messageId = data.beforeMessageId;
        turn.steerContinuationMessageId = `${data.workflowGroupId}:continuation`;
      }
      if (turn.workflowPart === 'interruption_response') turn.messageId = `${data.workflowGroupId}:continuation`;
      if (data.workflowBoundarySeq !== undefined) turn.workflowBoundarySeq = data.workflowBoundarySeq;
      if (data.workflowStreamId) turn.workflowStreamId = data.workflowStreamId;
    });
    if (durableMessageId) existingSteer.messageId = durableMessageId;
    if (Array.isArray(data.attachmentPreviews)) {
      existingSteer.attachmentPreviews = data.attachmentPreviews;
      existingSteer.body = { ...(existingSteer.body || {}), attachments: data.attachmentPreviews };
    }
    _saveMobileThreadCache(sid, thread);
    if (String(__pmChat.activeSessionId || '') === sid) {
      const host = document.getElementById('pm-chat-thread');
      if (host) { _commitMobileTranscriptCache(sid, 'mobile-steer-ack'); _renderThread(host, sid); }
    }
    return true;
  }
  const latestAi = _findLatestAssistantTurn(thread);
  const workflowGroupId = String(data?.workflowGroupId || '').trim()
    || `chat_steer_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const workflowBoundarySeq = Math.max(0, Math.floor(Number(data?.workflowBoundarySeq || 0) || 0));
  const workflowStreamId = String(data?.workflowStreamId || '').trim();
  if (latestAi) {
    // Freeze the already-rendered stream in place. Future runtime events are
    // routed to the continuation below, so the second trace contains only
    // work performed after this steer.
    const timerAnchor = latestAi._steerTimerAnchorTurn || latestAi;
    if (timerAnchor === latestAi) latestAi._steerTimerAnchor = true;
    // Non-enumerable: a plain self-reference here made every later
    // JSON.stringify of the thread throw "cyclic structures", which surfaced as
    // "Steer failed" after a successful steer and silently dropped the
    // before/after split from the cache and the server snapshot.
    try {
      Object.defineProperty(latestAi, '_steerTimerAnchorTurn', { value: timerAnchor, configurable: true, writable: true, enumerable: false });
    } catch { /* frozen object: timer anchoring is cosmetic */ }
    const mobileSteerRollback = {
      streaming: latestAi.streaming,
      workEndedAt: latestAi.workEndedAt,
      workDurationMs: latestAi.workDurationMs,
      time: latestAi.time,
      timestamp: latestAi.timestamp,
      content: latestAi.content,
      workflowGroupId: latestAi.workflowGroupId,
      workflowPart: latestAi.workflowPart,
      workflowLabel: latestAi.workflowLabel,
      workflowBoundarySeq: latestAi.workflowBoundarySeq,
      workflowStreamId: latestAi.workflowStreamId,
      messageId: latestAi.messageId,
      steerContinuationMessageId: latestAi.steerContinuationMessageId,
      _steerFrozenTrace: latestAi._steerFrozenTrace,
      _steerContinuationTurn: latestAi._steerContinuationTurn,
      _steerTimerAnchorTurn: latestAi._steerTimerAnchorTurn,
    };
    try {
      Object.defineProperty(latestAi, '_mobileSteerRollback', { value: mobileSteerRollback, configurable: true, writable: true, enumerable: false });
    } catch { latestAi._mobileSteerRollback = mobileSteerRollback; }
    latestAi._steerFrozenTrace = true;
    latestAi.workflowGroupId = workflowGroupId;
    latestAi.workflowPart = 'before_interruption';
    latestAi.workflowLabel = 'Tool stream before steer';
    latestAi.workflowBoundarySeq = workflowBoundarySeq;
    latestAi.workflowStreamId = workflowStreamId;
    // Same identity as the server's durable before-steer row, so history merges
    // dedupe instead of showing the pre-steer stream twice.
    const beforeId = String(data?.beforeMessageId || '').trim();
    if (beforeId) latestAi.messageId = beforeId;
    else if (!String(latestAi.messageId || '').trim()) latestAi.messageId = `${workflowGroupId}:before`;
    latestAi.steerContinuationMessageId = `${workflowGroupId}:continuation`;
    if (latestAi.streaming) {
      latestAi.streaming = false;
      latestAi.workEndedAt = Number(latestAi.workEndedAt || Date.now()) || Date.now();
      latestAi.workDurationMs = Math.max(0, latestAi.workEndedAt - _mobileAssistantWorkStartedAt(latestAi));
      latestAi.time = _nowTime();
      latestAi.timestamp = Number(latestAi.timestamp || Date.now()) || Date.now();
      latestAi.content = String(latestAi.body?.text || latestAi.content || '');
    }
  }
  thread.push({
    role: 'user',
    messageId: durableMessageId || undefined,
    clientSteerId: data.clientSteerId || undefined,
    time: _nowTime(),
    timestamp: Number(data?.timestamp || 0) || Date.now(),
    ...(data.channel === 'system' ? { channel: 'system', channelLabel: data.channelLabel } : {}),
    body: { text, source: 'mobile_queue_steer', attachments: data.attachmentPreviews || [] },
    attachmentPreviews: data.attachmentPreviews || [],
    content: text,
    workflowGroupId,
    workflowPart: 'interruption',
    workflowLabel: data.workflowLabel || 'Message sent as steer',
    workflowBoundarySeq,
    workflowStreamId,
  });
  if (latestAi) {
    const continuationTurn = {
      role: 'ai',
      time: '',
      timestamp: Date.now(),
      streaming: true,
      workStartedAt: Date.now(),
      body: { sender: 'Prometheus', text: '' },
      content: '',
      processEntries: [],
      liveTraceEntries: [],
      agentExecutionMode: 'execute',
      suppressWorkTimer: true, fileChanges: latestAi.fileChanges,
      _clientRequestId: latestAi._clientRequestId || data?.clientRequestId || '',
      // Same live stream continues after a steer; terminal frames match on it.
      _streamId: String(latestAi._streamId || workflowStreamId || '').trim(),
      workflowGroupId,
      workflowPart: 'interruption_response',
      workflowLabel: 'Response after steer',
      workflowBoundarySeq,
      workflowStreamId,
      messageId: `${workflowGroupId}:continuation`,
    };
    thread.push(continuationTurn);
    _setMobileChatSteerContinuationTurn(latestAi, continuationTurn);
  }
  _saveMobileThreadCache(sid, thread);
  // The steer endpoint already persists the before-row and steer row. A client
  // snapshot here wrote an empty streaming continuation into durable history,
  // which later duplicated the final continuation on reload/recovery.
  const threadEl = document.getElementById('pm-chat-thread');
  const bodyEl = document.getElementById('pm-chat-body');
  if (threadEl && String(__pmChat.activeSessionId || '') === sid) {
    __pmChat.thread = thread;
    _commitMobileTranscriptCache(sid, 'mobile-steer-commit');
    _renderThread(threadEl);
    _scrollChat(bodyEl);
  }
  return true;
}

function _rollbackMobileQueuedSteerTurn(sessionId, clientSteerId, reason = '') {
  const sid = String(sessionId || '').trim();
  const thread = sid ? __pmChat.threads?.[sid] : null;
  if (!sid || !clientSteerId || !Array.isArray(thread)) return false;
  const steerIndex = thread.findIndex((turn) => turn?.clientSteerId === clientSteerId);
  if (steerIndex < 0) return false;
  const before = thread[steerIndex - 1];
  const snapshot = before?._mobileSteerRollback;
  if (before && snapshot) {
    Object.assign(before, snapshot);
    delete before._mobileSteerRollback;
  }
  const continuation = thread[steerIndex + 1];
  const removeCount = continuation?._steerSourceTurn === before || continuation?.workflowGroupId === thread[steerIndex]?.workflowGroupId
    ? 2
    : 1;
  thread.splice(steerIndex, removeCount);
  _saveMobileThreadCache(sid, thread);
  if (String(__pmChat.activeSessionId || '') === sid) {
    const host = document.getElementById('pm-chat-thread');
    if (host) { _commitMobileTranscriptCache(sid, 'mobile-steer-rollback'); _renderThread(host, sid); }
  }
  return true;
}

function _markMobileQueuedSteerDeliveryPending(sessionId, clientSteerId, reason = '') {
  const sid = String(sessionId || '').trim();
  const thread = sid ? __pmChat.threads?.[sid] : null;
  const steer = Array.isArray(thread) ? thread.find((turn) => turn?.clientSteerId === clientSteerId) : null;
  if (!steer) return false;
  steer.steerDeliveryState = 'pending';
  steer.workflowPart = 'interruption_pending';
  steer.workflowLabel = 'Steer delivery pending — retry if needed';
  steer.deliveryError = String(reason || '').trim();
  _saveMobileThreadCache(sid, thread);
  if (String(__pmChat.activeSessionId || '') === sid) {
    const host = document.getElementById('pm-chat-thread');
    if (host) { _commitMobileTranscriptCache(sid, 'mobile-steer-pending'); _renderThread(host, sid); }
  }
  return true;
}

async function _steerMobileQueuedPrompt(sessionId, index) {
  const sid = String(sessionId || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
  const queue = _getMobileQueuedPrompts(sid);
  if (!Number.isInteger(index) || index < 0 || index >= queue.length) return;
  const item = queue[index] || {};
  const message = String(item.message || '').trim();
  if (!message) return;
  let localRun = __pmChat.activeRuns?.[sid] || null;
  if (!localRun?.busy) {
    const rememberedRun = _readMobileActiveRun(sid);
    if (rememberedRun) {
      localRun = _adoptMobileActiveRunState(sid, { fallback: rememberedRun });
    } else {
      const status = await loadMobileChatRunStatus(sid).catch(() => null);
      if (status?.active === true) {
        localRun = _adoptMobileActiveRunState(sid, { run: status.run || status.activeRun || null, stream: status.stream || null });
      }
    }
  }
  if (!localRun?.busy) {
    pmToast('No active run to steer. This prompt will run normally when the chat is idle.', 'info');
    return;
  }
  let clientSteerId = '';
  // Close the queued banner immediately; waiting for upload + /api/chat/steer made it
  // linger for seconds. Any failure puts the prompt back at its original slot.
  let removedFromQueue = false;
  const restoreQueued = () => {
    if (!removedFromQueue) return;
    removedFromQueue = false;
    if (!queue.includes(item)) queue.splice(Math.min(index, queue.length), 0, item);
  };
  if (queue[index] === item) { queue.splice(index, 1); removedFromQueue = true; _renderMobileQueuedPromptsPanel(sid); }
  try {
    const files = Array.isArray(item.files) ? item.files : [];
    const uploadResults = files.length ? await _uploadMobileChatAttachments(files) : [];
    const steerMessage = `${message}${_buildMobileFileContextNote(uploadResults)}`;
    const workflowBoundarySeq = Math.max(0, Math.floor(Number(__pmChat.activeRuns?.[sid]?.lastSeq || localRun?.lastSeq || 0) || 0));
    const workflowStreamId = String(__pmChat.activeRuns?.[sid]?.streamId || localRun?.streamId || '').trim();
    clientSteerId = String(item.id || '').trim() || `mobile_steer_${Date.now()}`;
    const attachmentPreviews = files.map(_sanitizeMobileAttachmentPreviewForServer);
    // Paint before awaiting transport: a suspended/background-waiting turn may
    // emit no subsequent tool event to wake up the transcript renderer.
    _appendMobileQueuedSteerTurn(sid, message, {
      clientSteerId, messageId: `pending-steer:${clientSteerId}`,
      workflowGroupId: `chat_steer_pending_${clientSteerId}`,
      workflowBoundarySeq, workflowStreamId, attachmentPreviews,
    });
    const result = await mobileGatewayFetch('/api/chat/steer', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sid,
        message: steerMessage,
        displayMessage: message,
        clientSteerId,
        attachments: uploadResults.filter((file) => file.isImage && file.base64)
          .map(({ name, mimeType, base64 }) => ({ name, mimeType, base64 })),
        attachmentPreviews,
        source: 'mobile_queue_button',
        workflowBoundarySeq,
        workflowStreamId,
      }),
    });
    if (result?.ok === false || result?.success === false || result?.rejected === true) {
      const err = new Error(String(result?.error || result?.message || 'Steer was rejected.'));
      err.definitive = true;
      throw err;
    }
    if (!removedFromQueue) { const at = queue.indexOf(item); if (at >= 0) queue.splice(at, 1); }
    removedFromQueue = false;
    _renderMobileQueuedPromptsPanel(sid);
    // The steer just emptied the queue under the user's thumb; don't let the
    // next tap land on Stop.
    __pmChat.stopSoftLockUntil = Date.now() + 2500;
    // Server boundary (stream position at acceptance) wins over the client guess.
    _appendMobileQueuedSteerTurn(sid, message, { clientSteerId, attachmentPreviews, workflowBoundarySeq, workflowStreamId, ...(result || {}) });
    pmToast(files.length ? 'Queued steer sent with files.' : 'Queued steer sent.', 'success');
  } catch (err) {
    const errorText = String(err?.message || err || '');
    const definitive = err?.definitive === true
      || (Number(err?.status || 0) >= 400 && Number(err?.status || 0) < 500)
      || err?.retryable === false;
    restoreQueued();
    _renderMobileQueuedPromptsPanel(sid);
    if (definitive) {
      _rollbackMobileQueuedSteerTurn(sid, clientSteerId, errorText);
      pmToast(`Steer rejected: ${errorText}`, 'error');
      return;
    }
    _markMobileQueuedSteerDeliveryPending(sid, clientSteerId, errorText);
    if (/no active steerable chat turn/i.test(errorText)) {
      try { window.__pmMobileRecoverActiveChatRun?.(sid, { force: true, fullRefresh: false }); } catch {}
      pmToast('Prometheus is reconnecting the active turn. The queued prompt was kept; steer delivery is pending.', 'info');
      return;
    }
    pmToast(`Steer delivery pending: ${errorText}`, 'error');
  }
}

window.__pmSteerMobileQueuedPrompt = _steerMobileQueuedPrompt;

export function _renderMobileQueuedPromptsPanel(sessionId = '') {
  const panel = document.getElementById('pm-mobile-queued-prompts');
  if (!panel) return;
  const sid = String(sessionId || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
  const queue = _getMobileQueuedPrompts(sid);
  if (!queue.length) {
    panel.hidden = true;
    if (panel.parentElement?.id === 'pm-mobile-queue-stack') panel.parentElement.hidden = panel.parentElement.querySelector('#pm-mobile-durable-queue')?.hidden !== false;
    panel.innerHTML = '';
    try { window.__pmMobileQueuedPromptsChanged?.(); } catch {}
    return;
  }
  panel.hidden = false;
  if (panel.parentElement?.id === 'pm-mobile-queue-stack') panel.parentElement.hidden = false;
  // Stream events re-render this panel constantly. Rebuilding identical markup wiped the
  // open Steer/Delete popover under the user's thumb, so skip no-op rebuilds and keep the
  // open menu across real ones.
  const queueSignature = JSON.stringify([sid, queue.map((item) => [String(item?.id || ''), String(item?.message || ''), Array.isArray(item?.files) ? item.files.length : 0])]);
  if (panel.dataset.pmQueueSig === queueSignature && panel.querySelector('.pm-mobile-queued-list')) {
    try { window.__pmMobileQueuedPromptsChanged?.(); } catch {}
    return;
  }
  const openMenuIndex = Number(panel.querySelector('.pm-mobile-queued-popover:not([hidden])')?.getAttribute('data-mobile-queued-menu'));
  panel.dataset.pmQueueSig = queueSignature;
  panel.innerHTML = `
    <div class="pm-mobile-queued-list">
      ${queue.map((item, index) => `
        <div class="pm-mobile-queued-item">
          <button type="button" class="pm-mobile-queued-text" data-edit-mobile-queued="${index}" aria-label="Edit queued prompt">${escapeHtml(String(item.message || 'Attached file(s)').slice(0, 140))}${Array.isArray(item.files) && item.files.length ? ` <em>+${item.files.length}</em>` : ''}</button>
          <div class="pm-mobile-queued-actions">
            <div class="pm-mobile-queued-menu-wrap">
              <button type="button" class="pm-mobile-queued-icon pm-mobile-queued-menu-trigger" data-toggle-mobile-queued-menu="${index}" aria-label="Queued prompt actions" title="Actions">${ICONS.dots}</button>
              <div class="pm-mobile-queued-popover" data-mobile-queued-menu="${index}" hidden>
                <button type="button" class="pm-mobile-queued-menu-item pm-mobile-queued-steer" data-steer-mobile-queued="${index}">${ICONS.target}<span>Steer</span></button>
                <button type="button" class="pm-mobile-queued-menu-item pm-mobile-queued-remove" data-remove-mobile-queued="${index}">${ICONS.trash}<span>Delete</span></button>
              </div>
            </div>
          </div>
        </div>
      `).join('')}
    </div>`;
  _ensureMobileQueuedPromptMenuDismiss();
  panel.querySelectorAll('[data-edit-mobile-queued]').forEach((btn) => {
    attachMobileButtonHaptic(btn, () => {
      const idx = Number(btn.getAttribute('data-edit-mobile-queued'));
      _moveMobileQueuedPromptToComposer(sid, idx);
    });
  });
  panel.querySelectorAll('[data-toggle-mobile-queued-menu]').forEach((btn) => {
    attachMobileButtonHaptic(btn, () => {
      const idx = Number(btn.getAttribute('data-toggle-mobile-queued-menu'));
      _toggleMobileQueuedPromptMenu(panel, idx);
    });
  });
  panel.querySelectorAll('[data-steer-mobile-queued]').forEach((btn) => {
    attachMobileButtonHaptic(btn, () => {
      const idx = Number(btn.getAttribute('data-steer-mobile-queued'));
      _closeMobileQueuedPromptMenus(panel);
      _steerMobileQueuedPrompt(sid, idx);
    });
  });
  panel.querySelectorAll('[data-remove-mobile-queued]').forEach((btn) => {
    attachMobileButtonHaptic(btn, () => {
      const idx = Number(btn.getAttribute('data-remove-mobile-queued'));
      if (Number.isInteger(idx) && idx >= 0 && idx < queue.length) {
        queue.splice(idx, 1);
        _renderMobileQueuedPromptsPanel(sid);
      }
    });
  });
  if (Number.isInteger(openMenuIndex) && openMenuIndex >= 0 && openMenuIndex < queue.length) {
    const reopened = panel.querySelector(`[data-mobile-queued-menu="${openMenuIndex}"]`);
    if (reopened) reopened.hidden = false;
  }
  try { window.__pmMobileQueuedPromptsChanged?.(); } catch {}
}

export function _closeMobileQueuedPromptMenus(root = document) {
  root?.querySelectorAll?.('.pm-mobile-queued-popover:not([hidden])').forEach((menu) => {
    menu.hidden = true;
  });
}

function _toggleMobileQueuedPromptMenu(panel, index) {
  if (!Number.isInteger(index)) return;
  const menu = panel?.querySelector?.(`[data-mobile-queued-menu="${index}"]`);
  if (!menu) return;
  const nextOpen = !!menu.hidden;
  _closeMobileQueuedPromptMenus(panel);
  menu.hidden = !nextOpen;
}

export function _ensureMobileQueuedPromptMenuDismiss() {
  if (document.body?.dataset.pmMobileQueuedMenuDismiss === '1') return;
  if (document.body) document.body.dataset.pmMobileQueuedMenuDismiss = '1';
  document.addEventListener('pointerdown', (event) => {
    const target = event.target;
    if (target?.closest?.('.pm-mobile-queued-menu-wrap')) return;
    _closeMobileQueuedPromptMenus(document);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') _closeMobileQueuedPromptMenus(document);
  });
}
