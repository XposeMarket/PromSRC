// Shared chat runtime instances: chat runtime, question controller, timeline controller, render scheduler.
import { api } from '../../api.js';
import { escHtml, showToast } from '../../utils.js';
import { syncWsStreamFocus } from '../../ws.js';
import { createDesktopChatRuntimeAdapter } from '../../features/chat/runtime/desktop-chat-adapter.js';
import { createDesktopManualCompact } from '../../features/chat/runtime/desktop-manual-compact.js';
import { createChatPerformanceRuntime } from '../../features/chat/runtime/chat-performance-runtime.js';
import { createQuestionController } from '../../features/chat/questions/question-controller.js';
import { createDesktopQuestionTransport } from '../../features/chat/questions/desktop-question-transport.js';
import { createDesktopTimelineView } from '../../features/chat/timeline/desktop-timeline-view.js';
import { createAdaptiveStreamScheduler } from '../../features/chat/timeline/adaptive-stream-scheduler.js';
import {
  backgroundAgentWorkForSession, mergeBackgroundAgentEvents, mergeBackgroundAgentTraceEntries, mergeBackgroundAgentSteerMessages,
  normalizeBackgroundAgentWork, readBackgroundAgentWork, writeBackgroundAgentWork,
} from '../../background-agent-work.js';
import { createDesktopBackgroundAgentWork } from '../../features/chat/core/desktop-background-agent-work.js';
import { encodeInlineJsString } from './shared.js';
import { focusPrometheusQuestionComposer, hasPendingPrometheusQuestion } from './approvals/questions.js';
import { persistActiveChat, restoreDesktopComposerAfterFailedSend, syncActiveChat } from './session/session-switch.js';
import { getChatSessionById, isInternalChatMessage, persistSession, setAgentSessionId } from './session/session-store.js';
import { newChatClientRequestId } from './stream/active-runs.js';
import { scheduleChatContextWindowRefresh } from './context-window.js';
import { getSessionStreamState, isSessionThinking } from './stream/stream-state.js';
import { isActiveMainGoalRunning } from './composer/queued-prompts.js';
import { _loadSessionFromServer } from './session/session-loading.js';
import { saveChatSessions } from './session/session-storage.js';
import { renderChatMessages } from './messages/timeline.js';
import { clearChatComposerAfterSend } from './composer/slash-commands.js';
import { renderLiveTraceCompactionBreak } from './stream/live-trace.js';
import { formatProcessLines, maybeAutoScrollRightColumn, renderProcessLog } from './stream/process-log.js';
import { mergeServerAndLocalHistory } from './session/history-merge.js';
import { sendChat } from './composer/send.js';
import { pendingChatFiles, returnUnsentToComposer } from './composer/attachments.js';
import { loadSessionApprovals } from './approvals/approvals.js';

// Manual /compact: a maintenance request, never a model turn. Context is resolved lazily.
export const desktopManualCompact = createDesktopManualCompact(() => ({
  api, getChatSessionById, persistSession, renderChatMessages, showToast, restoreDesktopComposerAfterFailedSend, returnUnsentToComposer,
  loadSessionFromServer: _loadSessionFromServer, scheduleChatContextWindowRefresh, isSessionThinking, isActiveMainGoalRunning,
  getSessionQueuedPrompts, hasPendingPrometheusQuestion, pendingChatFiles, clearChatComposerAfterSend, escHtml,
  desktopTimelineRowSignature, renderLiveTraceCompactionBreak,
}));
// Paints yield to typing: hold a stream paint until the composer has been idle 150ms,
// never more than 400ms, so keystrokes are not queued behind a bubble patch (4x tail).
export const desktopStreamRenderScheduler = createAdaptiveStreamScheduler({ floorMs: 33, ceilingMs: 240, hiddenMs: 180, inputIdleMs: 150, maxInputDeferMs: 400 });

export const { appendBackgroundAgentEvent, persistBackgroundAgentWork } = createDesktopBackgroundAgentWork({
  mergeBackgroundAgentEvents,
  mergeBackgroundAgentTraceEntries,
  mergeBackgroundAgentSteerMessages,
  normalizeBackgroundAgentWork,
  readBackgroundAgentWork,
  writeBackgroundAgentWork,
});

export const chatPerformanceRuntime = createChatPerformanceRuntime({
  persistSession,
  persistActiveChat,
  getChatSessionById,
  getSessionStreamState,
  renderProcessLog,
  maybeAutoScrollRightColumn,
  formatProcessLines,
});
export const { addProcessEntry, addSessionProcessEntry, clearProcessLog } = chatPerformanceRuntime;
export const {
  runtimeFor: desktopChatRuntime,
  sync: syncDesktopChatRuntime,
  queue: getSessionQueuedPrompts,
  activeQueue: getActiveQueuedPrompts,
  activate: activateDesktopChatRuntime,
  setSecondaryVisible: setDesktopSecondaryChatRuntime,
  diagnostics: getDesktopChatRuntimeDiagnostics,
  applyInitialPage: applyDesktopInitialHistoryPage,
  requestInterruption: requestGatewayMainChatAbort,
  renderHistoryPager: renderDesktopHistoryPager,
} = createDesktopChatRuntimeAdapter({
  getSession: getChatSessionById,
  getBackgroundRecords: backgroundAgentWorkForSession,
  isInternalMessage: isInternalChatMessage,
  mergeHistory: mergeServerAndLocalHistory,
  render: renderChatMessages,
  persist: saveChatSessions,
  toast: showToast,
  encodeInline: encodeInlineJsString,
  request: api,
  getStreamState: getSessionStreamState,
  recordProcess: addSessionProcessEntry,
  onOlderPageApplied: ({ sessionId, history }) => {
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    desktopTimelineController.retainEarlier(`desktop:main:${sid}`, desktopTimelineEntries(history, sid));
  },
});

const desktopQuestionTransport = createDesktopQuestionTransport({
  request: api,
  getActiveSessionId: () => window.activeChatSessionId,
  switchSession: (sessionId) => {
    window.activeChatSessionId = String(sessionId || '').trim();
    syncWsStreamFocus();
    setAgentSessionId(sessionId);
  },
  syncActiveChat: () => syncActiveChat(),
  sendResume: (message, options) => sendChat(message, options),
  createClientRequestId: (sessionId) => newChatClientRequestId(sessionId),
  warn: (error) => console.warn('[ChatPage] could not fetch question details:', error),
});

export const desktopQuestionController = createQuestionController({
  runtimeFor: desktopChatRuntime,
  getActiveSessionId: () => window.activeChatSessionId,
  getSessionIds: () => (Array.isArray(window.chatSessions) ? window.chatSessions.map((session) => session?.id) : []),
  getLegacyQuestion: (id, preferredSessionId = '') => {
    const sessions = preferredSessionId
      ? [getChatSessionById(preferredSessionId)]
      : (Array.isArray(window.chatSessions) ? window.chatSessions : []);
    for (const session of sessions) {
      const message = (session?.history || []).find((item) => String(item?.questionRequest?.id || '') === String(id || ''));
      if (message?.questionRequest) return { sessionId: session.id, record: message.questionRequest };
    }
    return null;
  },
  getLegacyQuestionSessionIds: () => (Array.isArray(window.chatSessions) ? window.chatSessions.map((session) => session?.id) : []),
  transport: desktopQuestionTransport,
  projectToLegacy: ({ sessionId, question, options = {} }) => {
    const session = getChatSessionById(sessionId);
    if (!session) return;
    if (!Array.isArray(session.history)) session.history = [];
    const matches = session.history.filter((message) => String(message?.questionRequest?.id || '') === String(question.id || ''));
    const terminal = ['answered', 'cancelled', 'expired', 'resolved'].includes(String(question.status || '').trim().toLowerCase());
    if (matches.length) {
      matches.forEach((message) => { message.questionRequest = { ...question }; });
    } else if (!terminal && options.create !== false) {
      session.history.push({
        role: 'assistant',
        content: '',
        questionRequest: { ...question },
        timestamp: Date.now(),
      });
    }
    if (window.activeChatSessionId === sessionId) {
      window.chatHistory = session.history;
      renderChatMessages();
    } else {
      const becameUnread = !session.unread;
      session.unread = true;
      if (becameUnread) window.scheduleSessionListRefresh?.();
    }
    persistSession(sessionId);
  },
  focusComposer: focusPrometheusQuestionComposer,
  onValidationMissing: (missing) => {
    const labels = missing.map((item) => item.label).filter(Boolean).slice(0, 3).join('; ');
    showToast('Answer required', `Answer the current question: ${labels}`, 'warning');
  },
  onSubmitSuccess: () => loadSessionApprovals({ force: true }),
  onCancelSuccess: () => loadSessionApprovals({ force: true }),
  onError: (error, details = {}) => {
    const title = details.phase === 'cancel' ? 'Question cancel failed' : 'Question submit failed';
    showToast(title, String(error?.message || error), 'error');
  },
});

export const {
  controller: desktopTimelineController,
  entries: desktopTimelineEntries,
  navigatorEntries: boundDesktopNavigatorEntries,
  wireScroller: wireDesktopTimelineScroller,
  rowSignature: desktopTimelineRowSignature,
  renderHead: renderDesktopTimelinePager,
  renderTail: renderDesktopTimelineTailControl,
} = createDesktopTimelineView({
  runtimeFor: desktopChatRuntime,
  isInternalMessage: isInternalChatMessage,
  getHistory: (sessionId) => getChatSessionById(sessionId)?.history || window.chatHistory || [],
  renderGatewayPager: renderDesktopHistoryPager,
  render: renderChatMessages,
  encode: encodeInlineJsString,
});
window.getDesktopChatRuntimeDiagnostics = getDesktopChatRuntimeDiagnostics;
window.clearProcessLog = clearProcessLog;
window.addProcessEntry = addProcessEntry;
window.requestGatewayMainChatAbort = requestGatewayMainChatAbort;
