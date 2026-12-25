// Per-session streaming state.
import { getSessionQueuedPrompts } from '../runtime.js';
import { getChatSessionById, persistSession } from '../session/session-store.js';
import { clearDesktopActiveChatRun } from './active-runs.js';
import { updateHeartbeatUI } from './process-log.js';
import { reconcileChatHistoryAfterMerge } from '../session/history-merge.js';

export function makeEmptyStreamState() {
  return {
    streamingAIText: '',
    streamingThinkingText: '',
    currentPreflightStatus: '',
    currentProgressLines: [],
    currentProgressThinkingActive: false,
    currentProgressThinkingText: '',
    liveTraceEntries: [],
    finalResponseStarted: false,
    agentExecutionMode: '',
    runtimeProgressState: { source: 'none', activeIndex: -1, items: [] },
    declaredPlanToolCounter: 0,
    declaredPlanToolActiveIndex: -1,
    declaredPlanToolPrefixes: {},
    lastCompletedDeclaredPlanIndex: -1,
    lastHeartbeat: { state: 'idle', level: '', current_step: '-', retry_count: 0, format_violation_count: 0, message: '' },
    lastHeartbeatLogSignature: '',
    currentTurnStartIndex: -1,
    currentTurnProcessOpen: false,
    turnStartedAt: 0,
    activeModelBadge: null,
    pendingApprovals: [],
    abortRequested: false,
    abortRequestedAt: 0,
    abortRequestedSource: '',
    forceAppendAssistantAfterInterruption: false,
    pendingInterruptionWorkflowGroupId: '',
    pendingInterruptionWorkflowLabel: '',
    pendingInterruptionWorkflowPresentationCleared: false,
    steerWorkflowGroupIds: [],
    steerTimerAnchored: false,
    visualGeneration: null,
    visualCompletedCount: 0,
  };
}

export function getSessionStreamState(id) {
  if (!id) return null;
  const sess = getChatSessionById(id);
  if (!sess) return null;
  if (!window._sessionStreamState[id]) window._sessionStreamState[id] = makeEmptyStreamState();
  return window._sessionStreamState[id];
}

export function resetSessionStreamState(id) {
  window._sessionStreamState[id] = makeEmptyStreamState();
  return window._sessionStreamState[id];
}

export function applyStreamStateToWindow(id) {
  const st = getSessionStreamState(id) || makeEmptyStreamState();
  window.streamingAIText = st.streamingAIText || '';
  window.streamingThinkingText = st.streamingThinkingText || '';
  window.currentPreflightStatus = st.currentPreflightStatus || '';
  window.currentProgressLines = Array.isArray(st.currentProgressLines) ? st.currentProgressLines : [];
  window.currentProgressThinkingActive = !!st.currentProgressThinkingActive;
  window.currentProgressThinkingText = st.currentProgressThinkingText || '';
  window.liveTraceEntries = Array.isArray(st.liveTraceEntries) ? st.liveTraceEntries : [];
  window.runtimeProgressState = st.runtimeProgressState || { source: 'none', activeIndex: -1, items: [] };
  window.lastHeartbeat = st.lastHeartbeat || { state: 'idle', level: '', current_step: '-', retry_count: 0, format_violation_count: 0, message: '' };
  window.lastHeartbeatLogSignature = st.lastHeartbeatLogSignature || '';
  window.currentTurnStartIndex = Number.isFinite(Number(st.currentTurnStartIndex)) ? Number(st.currentTurnStartIndex) : -1;
  window.currentTurnProcessOpen = !!st.currentTurnProcessOpen;
  window.activeModelBadge = st.activeModelBadge || null;
  window.pendingApprovals = Array.isArray(st.pendingApprovals) ? st.pendingApprovals : [];
}

export function hasSessionThinkingState(id) {
  const sid = String(id || '').trim();
  return !!sid
    && !!window._sessionThinking
    && Object.prototype.hasOwnProperty.call(window._sessionThinking, sid);
}

export function isSessionThinking(id) {
  const sid = String(id || '').trim();
  return hasSessionThinkingState(sid) && window._sessionThinking[sid] === true;
}

export function syncActiveSessionRunState() {
  const activeId = window.activeChatSessionId;
  const activeThinking = isSessionThinking(activeId);
  window.isThinking = activeThinking;
  window.streamingSessionId = activeThinking ? activeId : null;
  window.queuedPrompts = getSessionQueuedPrompts(activeId);
  currentAbortController = (window._sessionAbortControllers && window._sessionAbortControllers[activeId]) || null;
  return activeThinking;
}

function updateSessionStreamState(id, patch = {}, options = {}) {
  const st = getSessionStreamState(id);
  if (!st) return null;
  Object.assign(st, patch);
  if (options.active !== false && window.activeChatSessionId === id) applyStreamStateToWindow(id);
  return st;
}

export function clearLiveTurnStateForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  clearDesktopActiveChatRun(sid);
  delete window._sessionThinking?.[sid];
  delete window._sessionAbortControllers?.[sid];
  if (window._mainChatStreamCatchupTimers?.[sid]) {
    clearTimeout(window._mainChatStreamCatchupTimers[sid]);
    delete window._mainChatStreamCatchupTimers[sid];
  }
  resetSessionStreamState(sid);
  const sess = getChatSessionById(sid);
  if (sess) {
    sess.activeRun = false;
    sess.history = reconcileChatHistoryAfterMerge(sess.history || []);
    persistSession(sid);
  }
  if (sid === window.activeChatSessionId) {
    applyStreamStateToWindow(sid);
    syncActiveSessionRunState();
    if (typeof window.setButtonState === 'function') window.setButtonState(false);
    window.currentPreflightStatus = '';
    window.currentProgressLines = [];
    window.currentProgressThinkingActive = false;
    window.currentProgressThinkingText = '';
    window.streamingAIText = '';
    window.streamingThinkingText = '';
    window.liveTraceEntries = [];
    window.currentTurnStartIndex = -1;
    updateHeartbeatUI?.();
  }
}
export let currentAbortController = null;
window.syncActiveSessionRunState = syncActiveSessionRunState;

// Imports are read-only bindings, so other modules change this state through its owner.
export function assignCurrentAbortController(value) { return (currentAbortController = value); }
