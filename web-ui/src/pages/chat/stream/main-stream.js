// Main chat stream: apply events, catch up, recover and replay.
import { escHtml } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { appendFinalResponseDelta, beginFinalResponse, reconcileFinalResponse } from '../../../chat-final-response.js';
import { fillMissingRowFields, userRowIdentity } from '../../../features/chat/core/chat-user-row-identity.js';
import { restoreCheckpointTimeline } from '../../../features/chat/runtime/checkpoint-timeline.js';
import { latestStreamSteer, continuationFrames, appendRemoteChatSteer } from '../../../features/chat/runtime/chat-steer-events.js';
import { chatProgressVisibility } from '../../../features/chat/trace-visibility.js';
import { addSessionProcessEntry } from '../runtime.js';
import { restorePendingInlineQuestionsForSession } from '../approvals/questions.js';
import { refreshVisibleChannelsList, syncActiveChat } from '../session/session-switch.js';
import {
  getChatSessionById, getSessionLastMessageAt, isAssistantLikeMessage, restoreActiveSessionIfStreamStoleFocus, setAgentSessionId,
} from '../session/session-store.js';
import { isSessionVisibleInChatSurface } from '../session/side-chat.js';
import {
  clearDesktopActiveChatRun, fetchJsonWithTimeout, isLocalMainChatRequest, readDesktopActiveChatRun, rememberDesktopActiveChatRun,
} from './active-runs.js';
import {
  applyStreamStateToWindow, clearLiveTurnStateForSession, getSessionStreamState, makeEmptyStreamState, resetSessionStreamState,
  syncActiveSessionRunState,
} from './stream-state.js';
import { _loadSessionFromServer, mergeServerSessionSummaries } from '../session/session-loading.js';
import { _settlePendingChatSteerPresentation, appendChatSteerWorkflowSplit } from './steer.js';
import {
  flushChatSessionsSave, sanitizeAttachmentPreviewForDurableStorage, saveChatSessions, scheduleSaveChatSessions,
} from '../session/session-storage.js';
import { applyAutoSessionTitleOnce, applyServerSessionTitle } from '../session/session-titles.js';
import { renderChatMessages } from '../messages/timeline.js';
import { appendDesktopDurableThought, isDesktopSummaryThoughtEvent, mergeLiveTraceProcessEntries } from './live-trace.js';
import { flushStreamingRenderFor, renderStreamingChatUpdate, scheduleStreamingRenderFor } from './live-trace-dom.js';
import { formatToolCallForLog, formatToolResultForLog, updateHeartbeatUI } from './process-log.js';
import { normalizeDeclaredRuntimeProgressState, renderProgressPanel, syncDesktopPlanSlot } from '../progress-panel.js';
import { chatResourcesState, loadChatResources } from '../sources/source-panel.js';
import { restorePendingInlineApprovalsForSession } from '../approvals/approvals.js';
import { ensureChannelChatSession, inferChannelFromSessionId } from '../session/channels.js';
import {
  appendCompactionTraceToStreamState, appendLiveTraceToStreamState, applyToolActivityToStreamState,
  desktopCompactionStatusFromText, inferCurrentTurnProcessStartIndex, isDesktopProgressNarration, setDesktopLiveProgressNarration,
  syncStreamingVisualActivity,
} from './live-progress.js';

async function refreshSessionFromServer(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  const sess = getChatSessionById(sid);
  if (!sess) return;
  sess._needsServerLoad = true;
  await _loadSessionFromServer(sid, { force: true });
  if (sid === window.activeChatSessionId) syncActiveChat();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
}

export function shouldProcessMainChatStreamEvent(msg = {}) {
  const sid = String(msg.sessionId || '').trim();
  const seq = Number(msg.seq);
  if (!sid || !Number.isFinite(seq)) return true;
  const key = String(msg.streamId || 'default');
  const map = window._mainChatStreamLastSeqBySession || (window._mainChatStreamLastSeqBySession = {});
  const prev = map[sid] && typeof map[sid] === 'object' ? map[sid] : {};
  const last = Number(prev[key] || -1);
  if (seq <= last) return false;
  prev[key] = seq;
  map[sid] = prev;
  if (key !== 'default') {
    const activeMap = window._mainChatStreamActiveIdBySession || (window._mainChatStreamActiveIdBySession = {});
    activeMap[sid] = key;
  }
  return true;
}

function resetMainChatStreamCursor(sessionId, streamId = '') {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  const key = String(streamId || '').trim();
  const map = window._mainChatStreamLastSeqBySession || (window._mainChatStreamLastSeqBySession = {});
  if (!key) {
    delete map[sid];
    delete window._mainChatStreamActiveIdBySession?.[sid];
    return;
  }
  if (map[sid] && typeof map[sid] === 'object') delete map[sid][key];
  if (window._mainChatStreamActiveIdBySession?.[sid] === key) delete window._mainChatStreamActiveIdBySession[sid];
}

export function getMainChatStreamLastSeq(sessionId, streamId = 'default') {
  const sid = String(sessionId || '').trim();
  if (!sid) return 0;
  const key = String(streamId || 'default');
  const map = window._mainChatStreamLastSeqBySession || {};
  const prev = map[sid] && typeof map[sid] === 'object' ? map[sid] : {};
  const activeStreamId = String(window._mainChatStreamActiveIdBySession?.[sid] || '').trim();
  const resolvedKey = key === 'default' && activeStreamId ? activeStreamId : key;
  if (resolvedKey === 'default') {
    const max = Object.values(prev).reduce((best, item) => {
      const n = Number(item || 0);
      return Number.isFinite(n) && n > best ? n : best;
    }, 0);
    return max;
  }
  const value = Number(prev[resolvedKey] || 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

const MAIN_CHAT_STREAM_CATCHUP_INTERVAL_MS = 3200;
const MAIN_CHAT_STREAM_TOOL_RESULT_SUMMARY_MAX = 420;

function _isMainChatStreamCatchupSessionVisible(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return false;
  if (sid !== String(window.activeChatSessionId || '').trim()) return false;
  // Mobile PWA/WebView often reports document.hidden while the user is still in chat;
  // keep HTTP catch-up alive for the active session on the mobile shell.
  if (typeof document !== 'undefined' && document.body?.classList?.contains('pm-mobile-active')) return true;
  return typeof document === 'undefined' || document.hidden !== true;
}

function summarizeToolResultForBackgroundSession(value, action = '') {
  const summaryMax = MAIN_CHAT_STREAM_TOOL_RESULT_SUMMARY_MAX;
  const normalizedAction = String(action || '').trim();
  const raw = String(value || '').trim();
  if (!raw) return '[tool result empty]';
  if (raw.length <= summaryMax) return raw;
  const actionPrefix = normalizedAction ? `[${normalizedAction}] ` : '';
  return `${actionPrefix}${raw.slice(0, summaryMax)}… (${raw.length - summaryMax} chars truncated in background stream)`;
}

function applyMainChatStreamFrame(sessionId, frame, options = {}) {
  if (!frame || typeof frame !== 'object') return;
  handleMainChatStreamEvent({
    sessionId,
    streamId: frame.streamId,
    seq: frame.seq,
    event: frame.type || frame.event,
    at: frame.at,
    data: frame.data || {},
  }, options);
}

async function catchUpMainChatStream(sessionId, options = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  if (!_isMainChatStreamCatchupSessionVisible(sid) && !(options.visibleReplayTail && !document.hidden && isSessionVisibleInChatSurface(sid))) return null;
  try {
    if (options.fullRefresh === true) {
      await _loadSessionFromServer(sid, {
        force: true,
        historyLimit: 300,
        processLimit: 500,
        recovery: true,
        fullProcess: true,
      });
    }
    const rememberedRun = readDesktopActiveChatRun(sid);
    const knownStreamId = String(
      options.streamId
        || rememberedRun?.streamId
        || window._mainChatStreamActiveIdBySession?.[sid]
        || '',
    ).trim();
    const explicitAfter = Number(options.after);
    let after = Number.isFinite(explicitAfter)
      ? Math.max(0, Math.floor(explicitAfter))
      : knownStreamId
        ? Math.max(getMainChatStreamLastSeq(sid, knownStreamId), Number(rememberedRun?.lastSeq || 0) || 0)
        : (options.recovery === true ? 0 : getMainChatStreamLastSeq(sid));
    // A persisted cursor is not a hydrated renderer. A newly opened window
    // must replay its visible state before resuming at that saved position.
    const hydratedState = getSessionStreamState(sid);
    if (options.recovery === true && after > 0
      && !(hydratedState?.liveTraceEntries?.length || hydratedState?.streamingAIText || hydratedState?.streamingThinkingText)) {
      after = 0;
      resetMainChatStreamCursor(sid, knownStreamId);
    }
    // The run's checkpoint journal is the whole turn so far, and this runs every
    // few seconds until the turn ends. Only a recovering view merges the journal,
    // and only when it moved on since that view last did.
    const journal = options.recovery !== true || desktopSessionHasLocalSseTurn(sid)
      ? '0'
      : (after > 0 && hydratedState?.liveTraceEntries?.length ? String(hydratedState.checkpointJournalRev || '') : '');
    let data = await fetchJsonWithTimeout(`/api/mobile/chat/stream/${encodeURIComponent(sid)}?after=${encodeURIComponent(String(after))}${journal ? `&journal=${encodeURIComponent(journal)}` : ''}`, 4000);
    if (!data) return null;

    let streamId = String(data?.stream?.streamId || data?.events?.[0]?.streamId || '').trim();
    const firstSeq = Number(data?.stream?.firstSeq || 0) || 0;
    const streamChanged = !!knownStreamId && !!streamId && streamId !== knownStreamId;
    const retentionGap = after > 0 && firstSeq > after + 1;
    if ((streamChanged || retentionGap) && after > 0) {
      resetMainChatStreamCursor(sid, streamId || knownStreamId);
      after = 0;
      data = await fetchJsonWithTimeout(`/api/mobile/chat/stream/${encodeURIComponent(sid)}?after=0`, 4000);
      if (!data) return null;
      streamId = String(data?.stream?.streamId || data?.events?.[0]?.streamId || streamId || '').trim();
    }
    if (streamId) {
      window._mainChatStreamActiveIdBySession[sid] = streamId;
      if (after === 0 && (options.recovery === true || streamChanged || retentionGap)) {
        resetMainChatStreamCursor(sid, streamId);
        window._mainChatStreamActiveIdBySession[sid] = streamId;
      }
    }

    const sess = getChatSessionById(sid);
    if (data.active === true) {
      if (sess) sess.activeRun = true;
      window._sessionThinking[sid] = true;
      const streamState = getSessionStreamState(sid) || resetSessionStreamState(sid);
      streamState.currentTurnStartIndex = Number.isInteger(streamState.currentTurnStartIndex) && streamState.currentTurnStartIndex >= 0
        ? streamState.currentTurnStartIndex
        : inferCurrentTurnProcessStartIndex(sess);
      streamState.turnStartedAt = Number(streamState.turnStartedAt || getSessionLastMessageAt(sess) || Date.now());
      rememberDesktopActiveChatRun(sid, {
        streamId: streamId || rememberedRun?.streamId || '',
        runtimeId: String(data?.run?.id || data?.run?.runtimeId || rememberedRun?.runtimeId || '').trim(),
        clientRequestId: String(data?.run?.clientRequestId || rememberedRun?.clientRequestId || '').trim(),
        disconnected: false,
      });
    }

    const events = Array.isArray(data?.events) ? data.events : [];
    // Hydration is one transaction. Replaying each frame through renderProgressPanel
    // used to repeatedly rebuild the same active turn before its first paint.
    const steer = latestStreamSteer(sess?.history, streamId);
    continuationFrames(events, steer).forEach((frame) => applyMainChatStreamFrame(sid, frame, { recovery: options.recovery === true, suppressRender: true }));
    const recoveredState = data.active && options.recovery && !desktopSessionHasLocalSseTurn(sid)
      && (!streamId || window._mainChatStreamActiveIdBySession?.[sid] === streamId) ? getSessionStreamState(sid) : null;
    const previousTrace = recoveredState?.liveTraceEntries;
    if (previousTrace) {
      recoveredState.liveTraceEntries = restoreCheckpointTimeline(previousTrace, data.run, sid, steer);
      // Kept on the state it describes: a rebuilt state asks for the full journal again.
      recoveredState.checkpointJournalRev = String(data.run?.checkpoint?.journalRev || '');
    }
    if ((events.length || recoveredState?.liveTraceEntries !== previousTrace) && sid === window.activeChatSessionId) {
      applyStreamStateToWindow(sid);
      syncActiveSessionRunState();
      renderProgressPanel();
      renderStreamingChatUpdate(sid);
    } else if (events.length && options.visibleReplayTail) renderStreamingChatUpdate(sid);
    const lastSeq = Number(data?.stream?.lastSeq || 0) || 0;
    if (streamId && lastSeq > 0) {
      rememberDesktopActiveChatRun(sid, { streamId, lastSeq });
    }

    if (data?.active && _isMainChatStreamCatchupSessionVisible(sid)) scheduleMainChatStreamCatchup(sid);
    if (data && data.active === false && (options.recovery === true || options.fullRefresh === true || events.some((frame) => ['done', 'error'].includes(String(frame?.type || frame?.event || ''))))) {
      if (sess?.activeRun === true || window._sessionThinking?.[sid] || readDesktopActiveChatRun(sid)) {
        clearLiveTurnStateForSession(sid);
      } else {
        clearDesktopActiveChatRun(sid);
      }
    }
    return data;
  } catch {
    return null;
  }
}

function scheduleMainChatStreamCatchup(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  if (!_isMainChatStreamCatchupSessionVisible(sid)) return;
  const timers = window._mainChatStreamCatchupTimers || (window._mainChatStreamCatchupTimers = {});
  if (timers[sid]) return;
  timers[sid] = setTimeout(async () => {
    delete timers[sid];
    if (!_isMainChatStreamCatchupSessionVisible(sid)) return;
    const data = await catchUpMainChatStream(sid);
    if (data?.active && _isMainChatStreamCatchupSessionVisible(sid)) scheduleMainChatStreamCatchup(sid);
  }, MAIN_CHAT_STREAM_CATCHUP_INTERVAL_MS);
}

export async function recoverDesktopMainChatSession(sessionId, options = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid || _isMobileShellActive() || !_isMainChatStreamCatchupSessionVisible(sid)) return null;
  const inFlight = window._desktopMainChatRecoveryInFlight || (window._desktopMainChatRecoveryInFlight = {});
  if (inFlight[sid]) return inFlight[sid];
  const promise = catchUpMainChatStream(sid, {
    ...options,
    recovery: true,
  });
  inFlight[sid] = promise;
  try {
    return await promise;
  } finally {
    if (inFlight[sid] === promise) delete inFlight[sid];
  }
}

export function scheduleDesktopMainChatRecovery(sessionId, options = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid || _isMobileShellActive() || !_isMainChatStreamCatchupSessionVisible(sid)) return;
  const timers = window._desktopMainChatRecoveryTimers || (window._desktopMainChatRecoveryTimers = {});
  const pending = window._desktopMainChatRecoveryPending || (window._desktopMainChatRecoveryPending = {});
  pending[sid] = { ...(pending[sid] || {}), ...options };
  const delayMs = Math.max(0, Math.min(5000, Number(options.delayMs ?? 220) || 0));
  if (timers[sid]) {
    if (options.force !== true) return;
    clearTimeout(timers[sid]);
    delete timers[sid];
  }
  timers[sid] = setTimeout(async () => {
    delete timers[sid];
    const nextOptions = pending[sid] || {};
    delete pending[sid];
    const data = await recoverDesktopMainChatSession(sid, nextOptions).catch(() => null);
    if (data?.active && _isMainChatStreamCatchupSessionVisible(sid)) scheduleDesktopMainChatRecovery(sid, { recovery: true, delayMs: MAIN_CHAT_STREAM_CATCHUP_INTERVAL_MS });
  }, delayMs);
}

export function scheduleDesktopMainChatRecoveryOnResume(options = {}) {
  if (_isMobileShellActive()) return;
  const sid = String(window.activeChatSessionId || '').trim();
  if (!sid) return;
  scheduleDesktopMainChatRecovery(sid, {
    recovery: true,
    fullRefresh: options.fullRefresh !== false,
    force: options.force === true,
    delayMs: options.delayMs ?? 140,
  });
}

// ─── Cross-channel live update helpers ────────────────────────────────────────

export async function _wsReconnectCatchUp() {
  // Same bounded page as the periodic refresh; bare /api/sessions is every chat (~1 MB).
  try {
    const data = await fetchJsonWithTimeout('/api/sessions?scope=all&includeAutomated=1&limit=160&offset=0', 2500);
    if (data) {
      const svr = Array.isArray(data.sessions) ? data.sessions : [];
      if (svr.length > 0) {
        mergeServerSessionSummaries(svr);
        if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
      }
    }
  } catch {}
  // Catch up on stream events for the active session that arrived while disconnected
  if (window.activeChatSessionId) {
    if (_isMobileShellActive()) {
      try {
        await _loadSessionFromServer(window.activeChatSessionId, { force: true });
        syncActiveChat();
      } catch {}
      catchUpMainChatStream(window.activeChatSessionId).catch(() => {});
    } else {
      const sid = window.activeChatSessionId;
      await recoverDesktopMainChatSession(sid, { recovery: true, fullRefresh: true, force: true }).catch(() => {});
      restorePendingInlineApprovalsForSession(sid).catch(() => {});
      restorePendingInlineQuestionsForSession(sid).catch(() => {});
    }
  }
}

function _isDesktopIdle() {
  if (window.isThinking) return false;
  if (window._sessionAbortControllers?.[window.activeChatSessionId]) return false;
  const input = document.getElementById('chat-input');
  if (input && String(input.value || '').trim().length > 0) return false;
  return true;
}

function _isExternalChannel(sid) {
  return ['telegram', 'mobile', 'discord', 'whatsapp', 'terminal'].includes(inferChannelFromSessionId(sid));
}

export function _isMobileShellActive() {
  return document.body?.classList?.contains('pm-mobile-active') === true;
}

export function _showChannelActivityToast(sid, channelLabel, preview, options = {}) {
  if (_isMobileShellActive()) return;
  const state = ['live', 'complete', 'failed'].includes(String(options.state || 'live'))
    ? String(options.state || 'live')
    : 'live';
  const title = String(options.title || (state === 'live'
    ? `Live on ${channelLabel}`
    : state === 'failed'
      ? `${channelLabel} needs attention`
      : `${channelLabel} completed`));
  const existingForSession = [...document.querySelectorAll('.__channel-activity-toast')]
    .find((node) => String(node.getAttribute('data-channel-sid') || '') === String(sid || ''));
  existingForSession?.remove();
  const toast = document.createElement('div');
  let autoDismissTimer = null;
  const dismissToast = () => {
    if (autoDismissTimer) {
      clearTimeout(autoDismissTimer);
      autoDismissTimer = null;
    }
    if (!toast.isConnected) return;
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
    setTimeout(() => toast.remove(), 300);
  };
  toast.className = `__sc-toast __sc-toast--activity-${state} __channel-activity-toast`;
  const existing = document.querySelectorAll('.__sc-toast');
  const offset = 24 + [...existing].reduce((sum, t) => sum + t.offsetHeight + 8, 0);
  toast.style.cssText = `position:fixed;bottom:${offset}px;right:24px;z-index:99999;`;
  toast.setAttribute('data-channel-sid', sid);
  toast.innerHTML = `
    <span class="__sc-toast-icon" aria-hidden="true">${state === 'live' ? '◌' : state === 'failed' ? '!' : '✓'}</span>
    <div class="__sc-toast-copy">
      <div class="__sc-toast-title">${escHtml(title)}</div>
      ${preview ? `<div class="__sc-toast-body">${escHtml(String(preview).slice(0, 180))}</div>` : ''}
      <button class="__sc-toast-action __channel-switch-btn" type="button">${state === 'live' ? 'View live' : 'Open update'} →</button>
    </div>
    <button class="__sc-toast-close" type="button" aria-label="Dismiss">&times;</button>
  `;
  toast.querySelector('.__channel-switch-btn').addEventListener('click', () => {
    _switchToChannelSession(sid);
    dismissToast();
  });
  toast.querySelector('.__sc-toast-close')?.addEventListener('click', dismissToast);
  document.body.appendChild(toast);
  autoDismissTimer = setTimeout(dismissToast, state === 'failed' ? 16000 : 12000);
}

function _switchToChannelSession(sid) {
  const sess = getChatSessionById(sid);
  if (!sess) return;
  window.activeChatSessionId = sid;
  setAgentSessionId(sid);
  saveChatSessions();
  syncActiveChat();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  renderChatMessages();
  if (chatResourcesState.open) loadChatResources({ sessionId: sid });
  recoverDesktopMainChatSession(sid, { recovery: true, fullRefresh: false }).catch(() => {});
}
window._switchToChannelSession = _switchToChannelSession;

export function handleMainChatStreamEvent(msg = {}, options = {}) {
  const sid = String(msg.sessionId || '').trim();
  if (!sid) return;
  const activeBeforeStreamEvent = window.activeChatSessionId;
  // Local desktop turns use SSE; websocket handles other surfaces.
  const clientRequestId = String(msg?.data?.clientRequestId || msg?.clientRequestId || '').trim();
  const isRecoveryReplay = options.recovery === true;
  if (!isRecoveryReplay && (isLocalMainChatRequest(sid, clientRequestId) || window._sessionAbortControllers?.[sid])) return;
  if (!shouldProcessMainChatStreamEvent(msg)) return;
  const evt = { type: String(msg.event || ''), ...(msg.data || {}) };
  const sess = ensureChannelChatSession(sid, { source: evt?.message?.channel || evt?.origin?.channel });
  if (!sess) return;
  if (evt.type !== 'done' && evt.type !== 'error') sess.activeRun = true;
  const streamState = getSessionStreamState(sid) || resetSessionStreamState(sid);
  const isViewing = sid === window.activeChatSessionId;
  const renderIfViewing = () => {
    // Snapshot replays rebuild hundreds of frames in one tick and render once at the end.
    if (options.suppressRender === true || !isSessionVisibleInChatSurface(sid)) return;
    if (sid !== window.activeChatSessionId) return renderStreamingChatUpdate(sid);
    applyStreamStateToWindow(sid);
    syncActiveSessionRunState();
    renderProgressPanel();
    renderStreamingChatUpdate(sid);
  };
  const moveVisibleAnswerTextIntoWorkflowTrace = () => {
    const text = String(streamState.streamingAIText || '').trim();
    if (!text) return;
    const appendTrace = (type, content, options) => appendLiveTraceToStreamState(streamState, type, content, options);
    if (isDesktopProgressNarration(text)) {
      setDesktopLiveProgressNarration(streamState, text, appendTrace);
    } else {
      appendTrace(streamState.toolActivityStarted ? 'think' : 'preamble', text, {
        extra: { visibility: 'user', source: 'agent_thought', reasoningKind: 'full_thought' },
      });
    }
    streamState.streamingAIText = '';
    streamState.finalResponseStarted = false;
  };
  const movePreToolAnswerTextIntoPreamble = moveVisibleAnswerTextIntoWorkflowTrace;
  const shouldRouteTokenToLiveTrace = () => {
    return false;
  };

  if (evt.type === 'session_title') {
    applyServerSessionTitle(sid, evt.title);
    renderIfViewing();
  } else if (evt.type === 'user_message') {
    const raw = evt.message && typeof evt.message === 'object' ? evt.message : {};
    const content = String(raw.content || evt.content || '').trim();
    const channelLabel = raw.channelLabel || raw.channel || inferChannelFromSessionId(sid);
    const isInternalWatchUserMessage = String(channelLabel || '').toLowerCase() === 'internal_watch'
      || /^\[Internal watch\b/i.test(content);
    if (content && !isInternalWatchUserMessage) {
      // Keep the turn's request identity. Without it, a row that arrived before
      // history hydration (reload or UI sync mid-turn) could not be matched to
      // the gateway copy and stayed pinned at the top of the thread.
      const isSteerRow = String(channelLabel || '').toLowerCase() === 'steer';
      const clientRequestId = String(raw.clientRequestId || (isSteerRow ? '' : evt.clientRequestId) || '').trim();
      const next = {
        role: 'user',
        content,
        timestamp: Number(raw.timestamp || Date.now()),
        channel: inferChannelFromSessionId(sid, raw.channel),
        channelLabel,
        origin: raw.origin && typeof raw.origin === 'object' ? raw.origin : undefined,
        ...(clientRequestId ? { clientRequestId } : {}),
        ...(raw.messageId ? { messageId: String(raw.messageId) } : {}),
        ...(raw.workflowLabel ? { workflowLabel: raw.workflowLabel } : {}),
        ...(raw.workflowGroupId ? { workflowGroupId: raw.workflowGroupId, workflowPart: raw.workflowPart } : {}),
        ...(raw.workflowStreamId ? { workflowStreamId: raw.workflowStreamId, workflowBoundarySeq: raw.workflowBoundarySeq } : {}),
        attachmentPreviews: Array.isArray(raw.attachmentPreviews)
          ? raw.attachmentPreviews.map(sanitizeAttachmentPreviewForDurableStorage)
          : undefined,
      };
      const last = sess.history[sess.history.length - 1];
      const nextId = userRowIdentity(next);
      const sameTurn = nextId ? sess.history.find((row) => userRowIdentity(row) === nextId) : null;
      let appended = false;
      if (sameTurn) {
        fillMissingRowFields(sameTurn, next);
      } else if (!last || String(last.role || '') !== 'user' || String(last.content || '') !== content) {
        sess.history.push(next);
        appended = true;
      } else {
        fillMissingRowFields(last, next);
      }
      const origin = next.origin && typeof next.origin === 'object' ? next.origin : null;
      if (origin?.channel) {
        sess.lastOrigin = {
          channel: String(origin.channel),
          surface: String(origin.surface || '').trim() || undefined,
          device: String(origin.device || '').trim() || undefined,
          label: String(origin.label || '').trim() || undefined,
        };
      }
      applyAutoSessionTitleOnce(sess, sess.history);
      if (appended) addSessionProcessEntry(sid, 'user', content, { actor: next.channelLabel || next.channel || 'Channel' });
    }
    window._sessionThinking[sid] = true;
    streamState.currentTurnStartIndex = inferCurrentTurnProcessStartIndex(sess, content);
    streamState.turnStartedAt = Number(streamState.turnStartedAt || Date.now());
    if (!isViewing && _isExternalChannel(sid) && !_isMobileShellActive()) {
      const chLabel = sess.source || inferChannelFromSessionId(sid);
      const capturedContent = content;
      const toastMessage = capturedContent ? capturedContent.slice(0, 80) : 'New activity.';
      if (_isDesktopIdle() && !isViewing) {
        _showChannelActivityToast(sid, chLabel, toastMessage);
      } else {
        _showChannelActivityToast(sid, chLabel, content);
      }
    }
    renderIfViewing();
  } else if (evt.type === 'final_response_start') {
    beginFinalResponse(streamState);
    _settlePendingChatSteerPresentation(sid, streamState);
    scheduleStreamingRenderFor(sid, renderIfViewing);
  } else if (evt.type === 'token') {
    const chunk = String(evt.text || '');
    if (chunk) {
      window._sessionThinking[sid] = true;
      streamState.turnStartedAt = Number(streamState.turnStartedAt || Date.now());
      beginFinalResponse(streamState);
      _settlePendingChatSteerPresentation(sid, streamState);
      streamState.streamingAIText = appendFinalResponseDelta(streamState.streamingAIText, chunk);
      syncStreamingVisualActivity(streamState, streamState.streamingAIText, (phase, payload) =>
        applyToolActivityToStreamState(streamState, phase, payload)
      );
      scheduleStreamingRenderFor(sid, renderIfViewing);
    }
  } else if (evt.type === 'agent_mode') {
    streamState.agentExecutionMode = String(evt.mode || streamState.agentExecutionMode || '').trim();
    if (streamState.agentExecutionMode === 'execute') movePreToolAnswerTextIntoPreamble();
    if (evt.mode) addSessionProcessEntry(sid, 'info', `Agent mode: ${evt.mode}${evt.turnKind ? ` (${evt.turnKind})` : ''}`);
    renderIfViewing();
  } else if (evt.type === 'reasoning_summary_delta' || evt.type === 'reasoning_summary') {
    const chunk = String(evt.text || evt.summary || '');
    if (chunk) {
      window._sessionThinking[sid] = true;
      const appendTrace = (type, text, options) => appendLiveTraceToStreamState(streamState, type, text, options);
      // reasoning_summary is already an explicit user-safe progress channel.
      // Treat every transport delta as part of the single replaceable status slot;
      // classifying individual chunks leaks markdown/token boundaries into the UI.
      setDesktopLiveProgressNarration(streamState, chunk, appendTrace, { source: 'reasoning_summary', delta: evt.type !== 'reasoning_summary', replace: evt.type === 'reasoning_summary' });
      scheduleStreamingRenderFor(sid, renderIfViewing);
    }
  } else if (evt.type === 'thinking_delta') {
    const chunk = String(evt.thinking || evt.text || '');
    if (chunk) {
      window._sessionThinking[sid] = true;
      streamState.turnStartedAt = Number(streamState.turnStartedAt || Date.now());
      const isSummary = chatProgressVisibility(evt) === 'summary';
      if (!isSummary) streamState.streamingThinkingText = (streamState.streamingThinkingText || '') + chunk;
      if (isSummary) {
        const appendTrace = (type, text, options) => appendLiveTraceToStreamState(streamState, type, text, options);
        // reasoning_summary is already an explicit user-safe progress channel.
        // Treat every transport delta as part of the single replaceable status slot;
        // classifying individual chunks leaks markdown/token boundaries into the UI.
        setDesktopLiveProgressNarration(streamState, chunk, appendTrace, { source: 'reasoning_summary', delta: evt.type !== 'reasoning_summary', replace: evt.type === 'reasoning_summary' });
      }
      scheduleStreamingRenderFor(sid, renderIfViewing);
    }
	} else if (evt.type === 'thinking' || evt.type === 'agent_thought') {
    const text = String(evt.thinking || evt.text || '');
    const visibility = chatProgressVisibility(evt);
    if (text && visibility !== 'private') {
      const appendTrace = (type, content, options) => appendLiveTraceToStreamState(streamState, type, content, options);
      if (isDesktopSummaryThoughtEvent(evt)) {
        setDesktopLiveProgressNarration(streamState, text, appendTrace, { replace: true, visibility: 'summary', source: 'reasoning_summary' });
      } else {
        appendDesktopDurableThought(streamState, text, appendTrace, evt);
      }
      renderIfViewing();
    }
  } else if (evt.type === 'model_stream_event') {
    const modelEvent = evt.event && typeof evt.event === 'object' ? evt.event : {};
    const modelType = String(modelEvent.type || '').trim();
    if (modelType === 'tool_call_start' || modelType === 'tool_call_done') {
      movePreToolAnswerTextIntoPreamble();
      streamState.toolActivityStarted = true;
      applyToolActivityToStreamState(streamState, modelType === 'tool_call_start' ? 'prepare' : 'prepared', {
        ...modelEvent,
        action: modelEvent.name,
      });
      renderIfViewing();
    }
  } else if (evt.type === 'ui_preflight' || evt.type === 'info') {
    const text = String(evt.message || '').trim();
    if (text) {
      const compactionStatus = desktopCompactionStatusFromText(text);
      if (compactionStatus) {
        appendCompactionTraceToStreamState(streamState, compactionStatus, evt.summary || '', evt);
        renderIfViewing();
        return;
      }
      streamState.currentPreflightStatus = text;
      streamState.currentProgressLines = Array.isArray(streamState.currentProgressLines) ? streamState.currentProgressLines : [];
      const last = streamState.currentProgressLines[streamState.currentProgressLines.length - 1];
      if (last !== text) streamState.currentProgressLines.push(text);
      if (streamState.currentProgressLines.length > 8) streamState.currentProgressLines = streamState.currentProgressLines.slice(-8);
      addSessionProcessEntry(sid, 'info', text, evt.actor ? { actor: evt.actor } : undefined);
      renderIfViewing();
    }
  } else if (evt.type === 'tool_call') {
    const action = String(evt.action || evt.name || evt.toolName || evt.extra?.action || evt.extra?.toolName || '').trim();
    if (action) {
      movePreToolAnswerTextIntoPreamble();
      streamState.toolActivityStarted = true;
      if (action.toLowerCase() === 'context_compaction') {
        appendCompactionTraceToStreamState(streamState, 'compacting', evt.summary || '', evt);
        renderIfViewing();
        return;
      }
      const args = evt.args && typeof evt.args === 'object' ? evt.args : {};
      const text = formatToolCallForLog(action, args, streamState);
      addSessionProcessEntry(sid, action.startsWith('skill_') ? 'skill' : 'tool', text, { action, args, ...args, ...(evt.actor ? { actor: evt.actor } : {}) });
      applyToolActivityToStreamState(streamState, 'call', evt);
      renderIfViewing();
    }
  } else if (evt.type === 'tool_result') {
    movePreToolAnswerTextIntoPreamble();
    streamState.toolActivityStarted = true;
    const action = String(evt.action || evt.name || evt.toolName || evt.extra?.action || evt.extra?.toolName || '').trim();
    if (action.toLowerCase() === 'context_compaction') {
      const ok = evt.ok !== false && evt.success !== false && !evt.error;
      const status = String(evt?.extra?.status || evt?.status || '').toLowerCase()
        || (ok ? 'compacted' : 'failed');
      appendCompactionTraceToStreamState(streamState, status, evt?.extra?.summary || evt?.summary || '', evt.extra || evt);
      renderIfViewing();
      return;
    }
    const resultText = String(evt.result || '');
    const isBackgroundSession = sid !== window.activeChatSessionId;
    const safeResultText = isBackgroundSession
      ? summarizeToolResultForBackgroundSession(resultText, action)
      : resultText;
    const ok = evt.ok !== false && evt.success !== false && !evt.error;
    const text = action ? formatToolResultForLog(action, safeResultText, ok, streamState, evt.args || {}) : safeResultText;
    addSessionProcessEntry(sid, ok ? 'result' : 'error', text, { action, args: evt.args || {}, error: !ok, durationMs: evt.durationMs ?? evt.elapsedMs, ...(evt.actor ? { actor: evt.actor } : {}) });
    applyToolActivityToStreamState(streamState, 'result', evt);
    renderIfViewing();
  } else if (evt.type === 'tool_progress') {
    movePreToolAnswerTextIntoPreamble();
    streamState.toolActivityStarted = true;
    const action = String(evt.action || evt.name || evt.toolName || evt.extra?.action || evt.extra?.toolName || '').trim();
    if (action.toLowerCase() === 'context_compaction') {
      appendCompactionTraceToStreamState(streamState, String(evt?.extra?.status || evt?.status || '').toLowerCase() || 'compacting', evt?.extra?.summary || evt?.summary || '', evt.extra || evt);
      renderIfViewing();
      return;
    }
    const message = String(evt.message || evt.progress || evt.status || '').trim();
    const ratio = Number.isFinite(Number(evt.ratio)) ? ` ${Math.round(Number(evt.ratio) * 100)}%` : '';
    const text = [action ? formatToolCallForLog(action, {}, streamState).replace(/\.\.\.$/, '') : 'Tool progress', message || ratio.trim()]
      .filter(Boolean)
      .join(': ');
    addSessionProcessEntry(sid, 'info', text, evt.actor ? { actor: evt.actor } : undefined);
    applyToolActivityToStreamState(streamState, 'progress', evt);
    renderIfViewing();
  } else if (evt.type === 'progress_state') {
    streamState.runtimeProgressState = normalizeDeclaredRuntimeProgressState({
      source: String(evt.source || 'none'),
      activeIndex: Number(evt.activeIndex ?? -1),
      items: Array.isArray(evt.items) ? evt.items.map((item, idx) => ({
        id: String(item.id || `p${idx + 1}`),
        text: String(item.text || '').slice(0, 120),
        status: String(item.status || 'pending'),
      })) : [],
    });
    sess.progressState = streamState.runtimeProgressState;
    if (sid === window.activeChatSessionId || sid === window.activeSideChatId) syncDesktopPlanSlot();
    renderIfViewing();
  } else if (evt.type === 'done') {
    _settlePendingChatSteerPresentation(sid, streamState);
    const reply = String(evt.reply || '');
    const content = reconcileFinalResponse(streamState.streamingAIText, reply);
    syncStreamingVisualActivity(streamState, content || streamState.streamingAIText, (phase, payload) =>
      applyToolActivityToStreamState(streamState, phase, payload),
    { finalize: true });
    if (content) {
      const workEndedAt = Number(evt.workEndedAt || 0) || Date.now();
      const workStartedAt = Number(evt.workStartedAt || streamState.turnStartedAt || 0) || workEndedAt;
      const last = sess.history[sess.history.length - 1];
      if (!last || !isAssistantLikeMessage(last) || String(last.content || '') !== content) {
        let lastUserTimestamp = 0;
        for (let i = sess.history.length - 1; i >= 0; i--) {
          if (String(sess.history[i]?.role || '') === 'user') {
            lastUserTimestamp = Number(sess.history[i]?.timestamp || 0) || 0;
            break;
          }
        }
        sess.history.push({
          role: 'ai',
          content,
          clientRequestId: clientRequestId || undefined,
          thinking: evt.thinking || streamState.streamingThinkingText || undefined,
          timestamp: lastUserTimestamp > 0 ? lastUserTimestamp + 1 : Date.now(),
          workStartedAt,
          workEndedAt,
          workDurationMs: Number.isFinite(Number(evt.workDurationMs))
            ? Math.max(0, Number(evt.workDurationMs))
            : Math.max(0, workEndedAt - workStartedAt),
          channel: inferChannelFromSessionId(sid),
          channelLabel: inferChannelFromSessionId(sid),
          artifacts: Array.isArray(evt.artifacts) && evt.artifacts.length ? evt.artifacts : undefined,
          generatedImages: Array.isArray(evt.generatedImages) && evt.generatedImages.length ? evt.generatedImages : undefined,
          generatedVideos: Array.isArray(evt.generatedVideos) && evt.generatedVideos.length ? evt.generatedVideos : undefined,
          canvasFiles: Array.isArray(evt.canvasFiles) && evt.canvasFiles.length ? evt.canvasFiles : undefined,
          fileChanges: evt.fileChanges || undefined,
          productCarousel: evt.productCarousel || undefined,
          richArtifacts: Array.isArray(evt.richArtifacts) && evt.richArtifacts.length ? evt.richArtifacts : undefined,
          goalCompletionReport: evt.goalCompletionReport || undefined,
          processEntries: mergeLiveTraceProcessEntries(streamState.liveTraceEntries, sess.processLog.slice(Number(streamState.currentTurnStartIndex || 0))),
        });
      }
      applyAutoSessionTitleOnce(sess, sess.history);
    }
    delete window._sessionThinking[sid];
    sess.activeRun = false;
    const desktopRun = readDesktopActiveChatRun(sid);
    if (!desktopRun?.clientRequestId || !clientRequestId || desktopRun.clientRequestId === clientRequestId) {
      clearDesktopActiveChatRun(sid);
    }
    window._sessionStreamState[sid] = makeEmptyStreamState();
    sess.unread = true;
    if (!isViewing && !_isMobileShellActive()) {
      _showChannelActivityToast(sid, sess.source || inferChannelFromSessionId(sid), content || 'Prometheus finished the response.', {
        state: 'complete',
        title: 'Response ready',
      });
    }
    setTimeout(() => refreshSessionFromServer(sid).catch(() => {}), 900);
    flushStreamingRenderFor(sid, renderIfViewing);
  } else if (evt.type === 'final') {
    const text = String(evt.text || evt.reply || '');
    if (text) {
      beginFinalResponse(streamState);
      _settlePendingChatSteerPresentation(sid, streamState);
      streamState.streamingAIText = reconcileFinalResponse(streamState.streamingAIText, text);
      syncStreamingVisualActivity(streamState, streamState.streamingAIText, (phase, payload) =>
        applyToolActivityToStreamState(streamState, phase, payload),
      { finalize: true });
      scheduleStreamingRenderFor(sid, renderIfViewing);
    }
  } else if (evt.type === 'error') {
    const text = String(evt.message || 'Unknown error').trim();
    addSessionProcessEntry(sid, 'error', text);
    delete window._sessionThinking[sid];
    sess.activeRun = false;
    const desktopRun = readDesktopActiveChatRun(sid);
    if (!desktopRun?.clientRequestId || !clientRequestId || desktopRun.clientRequestId === clientRequestId) {
      clearDesktopActiveChatRun(sid);
    }
    sess.unread = true;
    if (!isViewing && !_isMobileShellActive()) {
      _showChannelActivityToast(sid, sess.source || inferChannelFromSessionId(sid), text, {
        state: 'failed',
        title: 'Response needs attention',
      });
    }
    flushStreamingRenderFor(sid, renderIfViewing);
  }

  sess.updatedAt = Date.now();
  sess.lastMessageAt = getSessionLastMessageAt(sess);
  if (sid !== window.activeChatSessionId) sess.unread = true;
  // Defer background index saves; terminal events flush synchronously.
  const terminalEvent = evt.type === 'done' || evt.type === 'error';
  // Sorting + re-rendering the whole sidebar was the second-largest streaming cost at 4x
  // (renderSessionsList ~0.8s per 10s): every tool call, latency mark and model event ran it
  // synchronously. Only turn boundaries need it now; everything else rides the 1s throttle.
  const sessionBoundary = terminalEvent || evt.type === 'session_title' || evt.type === 'user_message';
  scheduleMainChatStreamSessionBookkeeping(sessionBoundary);
  if (sessionBoundary) flushChatSessionsSave();
  restoreActiveSessionIfStreamStoleFocus(activeBeforeStreamEvent, sid);
}

export let _mainChatStreamBookkeepingTimer = null;
let _mainChatStreamBookkeepingLastAt = 0;
const MAIN_CHAT_STREAM_BOOKKEEPING_INTERVAL_MS = 1000;

export function runMainChatStreamSessionBookkeeping() {
  if (_mainChatStreamBookkeepingTimer) {
    clearTimeout(_mainChatStreamBookkeepingTimer);
    _mainChatStreamBookkeepingTimer = null;
  }
  _mainChatStreamBookkeepingLastAt = Date.now();
  try {
    window.chatSessions.sort((a, b) => getSessionLastMessageAt(b) - getSessionLastMessageAt(a));
    scheduleSaveChatSessions({ background: true });
    if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
    refreshVisibleChannelsList();
  } catch (err) {
    console.warn('[ChatPage] stream session bookkeeping failed', err);
  }
}

function scheduleMainChatStreamSessionBookkeeping(immediate = false) {
  if (immediate) {
    runMainChatStreamSessionBookkeeping();
    return;
  }
  if (_mainChatStreamBookkeepingTimer) return;
  const waitMs = Math.max(0, MAIN_CHAT_STREAM_BOOKKEEPING_INTERVAL_MS - (Date.now() - _mainChatStreamBookkeepingLastAt));
  _mainChatStreamBookkeepingTimer = setTimeout(runMainChatStreamSessionBookkeeping, waitMs);
}

// A focus reply arrives every time this tab switches back into a running chat.
// It must never destroy the tool trace the tab already built: unfocused tabs
// still receive tool_call/tool_result frames, only token-level frames are
// filtered. The snapshot is a fast first paint; the authoritative rebuild is a
// replay of the gateway's retained stream into a fresh state, swapped in one
// tick so the trace never flashes empty.
const _desktopSnapshotReplayInFlight = Object.create(null);

// A turn this tab started streams over its own SSE request, and that runtime
// holds a direct reference to window._sessionStreamState[sid]. Replacing the
// object detaches it: the SSE keeps writing to the orphan and the visible
// trace freezes. Such turns never need a snapshot, the SSE is authoritative.
function desktopSessionHasLocalSseTurn(sid) {
  return !!window._sessionAbortControllers?.[sid];
}

function desktopStreamStateHasLocalTurn(sid, streamId) {
  if (desktopSessionHasLocalSseTurn(sid)) return true;
  const knownStream = String(window._mainChatStreamActiveIdBySession?.[sid] || '') === streamId;
  const st = window._sessionStreamState?.[sid];
  if (!knownStream || !st) return false;
  return (Array.isArray(st.liveTraceEntries) && st.liveTraceEntries.length > 0)
    || !!st.streamingAIText || !!st.toolActivityStarted;
}

async function rebuildDesktopStreamFromReplay(sid, streamId) {
  if (!sid || !streamId || _desktopSnapshotReplayInFlight[sid] || desktopSessionHasLocalSseTurn(sid)) return false;
  _desktopSnapshotReplayInFlight[sid] = true;
  try {
    const data = await fetchJsonWithTimeout(`/api/mobile/chat/stream/${encodeURIComponent(sid)}?after=0`, 6000);
    if (!data || data.active !== true || !isSessionVisibleInChatSurface(sid)) return false;
    const events = Array.isArray(data.events) ? data.events : [];
    const replayStreamId = String(data?.stream?.streamId || events[0]?.streamId || '').trim();
    if (!events.length || replayStreamId !== streamId) return false;
    // The turn start fell out of the retained window: keep the merged state.
    if (Number(data?.stream?.firstSeq || 0) > 1) return false;
    // A terminal frame means the turn finished meanwhile; normal done handling owns it.
    if (events.some((frame) => ['done', 'error'].includes(String(frame?.type || frame?.event || '')))) return false;
    const sess = getChatSessionById(sid);
    if (!sess || desktopSessionHasLocalSseTurn(sid)) return false;
    // The done frame can reach this tab over WS while the replay request is in
    // flight but after the server built the replay body. Normal done handling
    // already cleared the run; re-marking it here would leave a stuck spinner.
    if (!window._sessionThinking?.[sid] || sess.activeRun !== true) return false;
    if (String(window._mainChatStreamActiveIdBySession?.[sid] || '') !== streamId) return false;
    const prev = window._sessionStreamState?.[sid] || makeEmptyStreamState();
    const fresh = makeEmptyStreamState();
    for (const key of ['currentTurnStartIndex', 'turnStartedAt', 'pendingApprovals', 'activeModelBadge', 'agentExecutionMode']) {
      if (prev[key] !== undefined) fresh[key] = prev[key];
    }
    if (!Number.isInteger(fresh.currentTurnStartIndex) || fresh.currentTurnStartIndex < 0) {
      fresh.currentTurnStartIndex = inferCurrentTurnProcessStartIndex(sess);
    }
    fresh.turnStartedAt = Number(fresh.turnStartedAt || getSessionLastMessageAt(sess) || Date.now());
    // The session already holds these process/history rows; the replay only
    // rebuilds the live trace, so roll back anything it appends to them.
    if (!Array.isArray(sess.processLog)) sess.processLog = [];
    if (!Array.isArray(sess.history)) sess.history = [];
    const logLength = sess.processLog.length;
    const historyLength = sess.history.length;
    const priorCursor = getMainChatStreamLastSeq(sid, streamId);
    window._sessionStreamState[sid] = fresh;
    resetMainChatStreamCursor(sid, streamId);
    (window._mainChatStreamActiveIdBySession || (window._mainChatStreamActiveIdBySession = {}))[sid] = streamId;
    try {
      const steer = latestStreamSteer(sess.history, streamId);
      continuationFrames(events, steer).forEach((frame) => applyMainChatStreamFrame(sid, frame, { recovery: true, suppressRender: true }));
      fresh.liveTraceEntries = restoreCheckpointTimeline(fresh.liveTraceEntries, data.run, sid, steer);
    } finally {
      if (sess.processLog.length > logLength) sess.processLog.length = logLength;
      if (sess.history.length > historyLength) sess.history.length = historyLength;
    }
    window._sessionThinking = window._sessionThinking || {};
    window._sessionThinking[sid] = true;
    sess.activeRun = true;
    if (sid === window.activeChatSessionId) {
      applyStreamStateToWindow(sid);
      syncActiveSessionRunState();
      renderProgressPanel();
    }
    renderStreamingChatUpdate(sid);
    // Frames that arrived while the replay request was in flight.
    const replayedTo = getMainChatStreamLastSeq(sid, streamId);
    if (priorCursor > replayedTo || Number(data?.stream?.lastSeq || 0) > replayedTo) {
      catchUpMainChatStream(sid, { visibleReplayTail: true, streamId, after: replayedTo }).catch(() => {});
    }
    return true;
  } catch (err) {
    console.warn('[ChatPage] snapshot replay rebuild failed', err);
    return false;
  } finally {
    delete _desktopSnapshotReplayInFlight[sid];
  }
}

wsEventBus.on('session_stream_snapshot', (snapshot = {}) => {
  const sid = String(snapshot.sessionId || '').trim();
  const streamId = String(snapshot.turnId || snapshot.streamId || '').trim();
  if (!sid || !streamId || !isSessionVisibleInChatSurface(sid) || desktopSessionHasLocalSseTurn(sid)) return;
  const seq = Math.max(0, Number(snapshot.seq || 0));
  if (getMainChatStreamLastSeq(sid, streamId) > seq) return;
  const sess = ensureChannelChatSession(sid);
  if (!sess) return;
  // Older builds injected flat placeholder rows; drop any that persisted.
  if (Array.isArray(sess.processLog) && sess.processLog.some((entry) => entry?._pmStreamSnapshot)) {
    sess.processLog = sess.processLog.filter((entry) => !entry?._pmStreamSnapshot);
  }
  window._sessionThinking = window._sessionThinking || {};
  window._sessionThinking[sid] = true;
  sess.activeRun = true;
  if (!desktopStreamStateHasLocalTurn(sid, streamId)) {
    // Fresh tab for this turn: paint the snapshot as real tool rows.
    const prev = window._sessionStreamState?.[sid];
    const state = resetSessionStreamState(sid);
    state.pendingApprovals = prev?.pendingApprovals || [];
    state.currentTurnStartIndex = Number.isInteger(prev?.currentTurnStartIndex) && prev.currentTurnStartIndex >= 0
      ? prev.currentTurnStartIndex
      : inferCurrentTurnProcessStartIndex(sess);
    state.turnStartedAt = Number(prev?.turnStartedAt || getSessionLastMessageAt(sess) || Date.now());
    const steer = latestStreamSteer(sess.history, streamId);
    state.streamingAIText = steer ? '' : String(snapshot.text || '');
    state.streamingThinkingText = steer ? '' : String(snapshot.thinking || '');
    state.finalResponseStarted = !!state.streamingAIText;
    for (const item of continuationFrames(Array.isArray(snapshot.tools) ? snapshot.tools : [], steer)) {
      const data = item?.data || {};
      const action = String(data.action || data.name || data.event?.name || '').trim();
      if (!action) continue;
      const payload = { ...data, action, ...(data.callId ? { callId: data.callId } : {}) };
      if (item.type === 'tool_call' || data.event?.type === 'tool_call_start') {
        state.toolActivityStarted = true;
        applyToolActivityToStreamState(state, 'call', payload);
      } else if (item.type === 'tool_result') {
        state.toolActivityStarted = true;
        applyToolActivityToStreamState(state, 'result', { ...payload, ok: data.status !== 'error' });
      }
    }
    if (!steer && snapshot.summary) setDesktopLiveProgressNarration(state, String(snapshot.summary),
      (type, text, options) => appendLiveTraceToStreamState(state, type, text, options), { source: 'reasoning_summary', replace: true });
    const cursors = window._mainChatStreamLastSeqBySession || (window._mainChatStreamLastSeqBySession = {});
    cursors[sid] = { ...(cursors[sid] || {}), [streamId]: seq };
    (window._mainChatStreamActiveIdBySession || (window._mainChatStreamActiveIdBySession = {}))[sid] = streamId;
  }
  if (sid === window.activeChatSessionId) { applyStreamStateToWindow(sid); syncActiveSessionRunState(); }
  renderStreamingChatUpdate(sid);
  rebuildDesktopStreamFromReplay(sid, streamId);
});
wsEventBus.on('main_chat_stream_event', handleMainChatStreamEvent);
wsEventBus.on('chat_steer', (event = {}) => {
  appendRemoteChatSteer(event, appendChatSteerWorkflowSplit);
});

wsEventBus.on('restart_continuity', (msg = {}) => {
  const sid = String(msg.sessionId || '').trim();
  const phase = String(msg.phase || '').trim().toLowerCase();
  if (!sid || (phase !== 'suspended' && phase !== 'resumed')) return;
  const sess = getChatSessionById(sid);
  if (!sess) return;
  const streamState = getSessionStreamState(sid) || resetSessionStreamState(sid);
  const remembered = readDesktopActiveChatRun(sid) || {};
  const clientRequestId = String(msg.clientRequestId || remembered.clientRequestId || '').trim();
  const restartText = 'Gateway restarting — turn will continue';
  const removeRestartStatus = () => {
    if (Array.isArray(sess.processLog)) {
      sess.processLog = sess.processLog.filter((entry) => entry?._pmRestartContinuity !== true
        && entry?.extra?._pmRestartContinuity !== true
        && String(entry?.content || '') !== restartText);
    }
    streamState.currentProgressLines = Array.isArray(streamState.currentProgressLines)
      ? streamState.currentProgressLines.filter((line) => String(line || '') !== restartText)
      : [];
  };
  removeRestartStatus();

  if (phase === 'suspended') {
    const priorStreamId = String(msg.priorStreamId || remembered.streamId || window._mainChatStreamActiveIdBySession?.[sid] || '').trim();
    const priorRuntimeId = String(msg.priorRuntimeId || remembered.runtimeId || '').trim();
    sess.activeRun = true;
    window._sessionThinking[sid] = true;
    streamState.lastHeartbeat = { ...streamState.lastHeartbeat, state: 'running', level: '', message: restartText, current_step: 'restarting' };
    streamState.currentProgressLines.push(restartText);
    const entry = { type: 'info', content: restartText, timestamp: Date.now(), _pmRestartContinuity: true, extra: { _pmRestartContinuity: true } };
    sess.processLog = Array.isArray(sess.processLog) ? sess.processLog : [];
    sess.processLog.push(entry);
    rememberDesktopActiveChatRun(sid, {
      restartSuspended: true,
      restartReason: String(msg.reason || ''),
      priorStreamId,
      priorRuntimeId,
      streamId: priorStreamId,
      runtimeId: priorRuntimeId,
      clientRequestId,
      disconnected: false,
      forcePersist: true,
    });
  } else {
    const newStreamId = String(msg.newStreamId || msg.streamId || '').trim();
    const runtimeId = String(msg.runtimeId || '').trim();
    if (newStreamId) {
      resetMainChatStreamCursor(sid, newStreamId);
      window._mainChatStreamActiveIdBySession[sid] = newStreamId;
    }
    sess.activeRun = true;
    window._sessionThinking[sid] = true;
    streamState.lastHeartbeat = { ...streamState.lastHeartbeat, state: 'running', level: '', message: '', current_step: 'working' };
    rememberDesktopActiveChatRun(sid, {
      restartSuspended: false,
      restartReason: '',
      priorStreamId: '',
      priorRuntimeId: '',
      streamId: newStreamId,
      runtimeId,
      clientRequestId,
      lastSeq: 0,
      disconnected: false,
      forcePersist: true,
    });
  }
  if (sid === window.activeChatSessionId && !_isMobileShellActive()) {
    applyStreamStateToWindow(sid);
    syncActiveSessionRunState();
    if (typeof window.setButtonState === 'function') window.setButtonState(true);
    updateHeartbeatUI();
    renderChatMessages();
  }
  saveChatSessions();
});

wsEventBus.on('main_chat_stream_update', (msg = {}) => {
  const sid = String(msg.sessionId || '').trim();
  if (!sid) return;
  if (sid === String(window.activeChatSessionId || '').trim() && !_isMobileShellActive()) {
    scheduleDesktopMainChatRecovery(sid, { recovery: true, fullRefresh: false, delayMs: 120 });
  } else {
    scheduleMainChatStreamCatchup(sid);
  }
});
