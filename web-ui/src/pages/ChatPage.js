import { installDesktopConnectionCards } from '../features/connectors/connection-chat-card.js';
import { api } from '../api.js';
import { installComposerControls } from '../features/chat/composer-plugin-controls.js';
import { installDesktopChatRead } from '../features/chat/desktop-chat-read.js';
import { observeShellState } from '../features/shell/shell-state.js';
import { showToast, bgtToast, showConfirm } from '../utils.js';
import { wsEventBus } from '../ws.js';
import { installToolActivityExpansionPersistence } from '../features/chat/optional/tool-activity-runtime.js';
import { attachSessionPersistenceLifecycle } from '../features/chat/core/session-persistence-scheduler.js';
import { installDesktopQuestionCardInteractions } from '../features/chat/questions/desktop-question-view.js';
import './chat/window-state.js';
import './chat/shared.js';
import './chat/creative/scene-state.js';
import './chat/creative/scene-graph.js';
import './chat/runtime.js';
import './chat/creative/feature-loaders.js';
import './chat/creative/mode.js';
import './chat/creative/hyperframes.js';
import {
  cancelInlinePrometheusQuestion, handleDesktopQuestionOptionChange, navigateInlinePrometheusQuestion,
  renderInlinePrometheusQuestion, skipInlinePrometheusQuestion, submitInlinePrometheusQuestion, toggleQuestionRadio,
  upsertInlinePrometheusQuestion,
} from './chat/approvals/questions.js';
import './chat/session/new-chat-context.js';
import { markSessionRead } from './chat/session/session-switch.js';
import './chat/browser/surface.js';
import './chat/browser/control.js';
import { syncBrowserCanvasStream } from './chat/browser/native-surface.js';
import './chat/browser/native-capture.js';
import './chat/voice/pending-turns.js';
import { getChatSessionById } from './chat/session/session-store.js';
import { loadSideChatLinks } from './chat/session/side-chat.js';
import './chat/background-agents/detail.js';
import { rememberDesktopActiveChatRun } from './chat/stream/active-runs.js';
import './chat/context-window.js';
import './chat/voice/settings.js';
import './chat/stream/stream-state.js';
import './chat/composer/queued-prompts.js';
import './chat/canvas/project.js';
import './chat/canvas/panel-layout.js';
import { syncBrowserTeachSessionToBackend } from './chat/browser/teach.js';
import './chat/canvas/editor.js';
import './chat/browser/session.js';
import './chat/design/browser-design.js';
import './chat/composer/highlighted-text.js';
import './chat/session/session-loading.js';
import './chat/browser/hover-inspect.js';
import { requestBrowserKnowledge } from './chat/browser/navigation.js';
import './chat/browser/events.js';
import './chat/stream/steer.js';
import { flushChatSessionsSave } from './chat/session/session-storage.js';
import './chat/session/session-titles.js';
import './chat/messages/work-timer.js';
import './chat/messages/message-actions.js';
import './chat/messages/timeline.js';
import './chat/goals.js';
import './chat/messages/message-content.js';
import './chat/messages/generated-media.js';
import './chat/canvas/workspace-files.js';
import './chat/creative/layer-extraction.js';
import './chat/creative/uploads.js';
import './chat/messages/rich-artifacts.js';
import { renderFileChanges } from './chat/messages/file-changes.js';
import {
  CHAT_SLASH_COMMANDS, getSlashCommandState, renderSlashCommandPopover, updateDesktopComposerRichPreview,
} from './chat/composer/slash-commands.js';
import { renderLiveTurnTrace } from './chat/stream/live-trace.js';
import { renderUnifiedDesktopComposerHtml, renderUnifiedDesktopLiveMessageHtml, renderVisibleChatHistoryHtml } from './chat/messages/history-view.js';
import './chat/voice/dictation.js';
import './chat/stream/live-trace-dom.js';
import './chat/stream/process-log.js';
import './chat/session/history-merge.js';
import './chat/progress-panel.js';
import './chat/composer/skill-picker.js';
import './chat/composer/send.js';
import './chat/background-agents/agent-executions.js';
import './chat/background-agents/lanes.js';
import { updateDesktopComposerSendButton } from './chat/composer/composer-input.js';
import './chat/voice/realtime-dictation.js';
import { initSourcePanelEdgeReveal, renderSourcePanel } from './chat/sources/source-panel.js';
import './chat/creative/html-motion-clips.js';
import './chat/creative/composition.js';
import './chat/creative/fabric-stage.js';
import './chat/creative/stage-gestures.js';
import './chat/creative/export.js';
import './chat/creative/library.js';
import { bootCreativeRenderWorkerMode, isCreativeRenderWorkerMode } from './chat/creative/render-jobs.js';
import './chat/design/design-popovers.js';
import './chat/creative/html-motion-editor.js';
import { refreshVoiceProviderStatus } from './chat/voice/provider-controls.js';
import './chat/voice/realtime-speech.js';
import './chat/voice/orb.js';
import './chat/voice/room.js';
import './chat/voice/realtime-control.js';
import './chat/voice/speech-output.js';
import './chat/canvas/paths.js';
import './chat/voice/agent-session.js';
import './chat/voice/agent-events.js';
import './chat/voice/xai-realtime.js';
import './chat/creative/workspace-legacy.js';
import './chat/creative/composition-view.js';
import './chat/creative/studio-view.js';
import './chat/creative/scene-edits.js';
import './chat/creative/scene-quality.js';
import './chat/creative/commands.js';
import './chat/design/design-sources.js';
import { ensureChatPasteListener } from './chat/composer/attachments.js';
import {
  loadApprovalProcessRun, loadSessionApprovals, renderInlineApprovalRequest, resolveInlineApproval, resolveSessionApproval,
} from './chat/approvals/approvals.js';
import './chat/session/channels.js';
import './chat/session/session-events.js';
import './chat/voice/worker-alerts.js';
import './chat/stream/live-progress.js';
import {
  _isMobileShellActive, _mainChatStreamBookkeepingTimer, _wsReconnectCatchUp, runMainChatStreamSessionBookkeeping,
  scheduleDesktopMainChatRecoveryOnResume,
} from './chat/stream/main-stream.js';
import './chat/session/timers.js';
import { announceCreativeBridgeReady } from './chat/creative/bridge-events.js';

installToolActivityExpansionPersistence();
if (typeof document !== 'undefined') installDesktopQuestionCardInteractions(document);
window.terminalSessionRefreshTimer = null;

loadSideChatLinks();

installDesktopChatRead(getChatSessionById, markSessionRead);

installDesktopConnectionCards(document, api);
installComposerControls('prom-chat-access', CHAT_SLASH_COMMANDS, api, ()=>window.openSettings('security'), ()=>{ updateDesktopComposerRichPreview(); if (getSlashCommandState()) renderSlashCommandPopover(); });

queueMicrotask(() => refreshVoiceProviderStatus().catch(() => {}));

queueMicrotask(() => {
  renderSourcePanel();
  initSourcePanelEdgeReveal();
});

ensureChatPasteListener();

if (typeof window.loadSessionApprovals !== 'function') window.loadSessionApprovals = loadSessionApprovals;
window.resolveSessionApproval ||= resolveSessionApproval;
window.resolveInlineApproval ||= resolveInlineApproval;
window.submitInlinePrometheusQuestion ||= submitInlinePrometheusQuestion;
window.renderInlinePrometheusQuestion ||= renderInlinePrometheusQuestion;
window.cancelInlinePrometheusQuestion ||= cancelInlinePrometheusQuestion;
window.navigateInlinePrometheusQuestion ||= navigateInlinePrometheusQuestion;
window.skipInlinePrometheusQuestion ||= skipInlinePrometheusQuestion;
if (typeof window.toggleQuestionRadio !== 'function') window.toggleQuestionRadio = toggleQuestionRadio;
if (typeof window.handleDesktopQuestionOptionChange !== 'function') window.handleDesktopQuestionOptionChange = handleDesktopQuestionOptionChange;
if (typeof window.loadApprovalProcessRun !== 'function') window.loadApprovalProcessRun = loadApprovalProcessRun;
window.showToast = showToast;
window.bgtToast = bgtToast;
window.showConfirm = showConfirm;
// Shared desktop chat surface consumed by the subagent and team boards.  Keep
// these functions here so every desktop agent surface uses the same history,
// live trace, reasoning, timer, and composer markup as the main chat.
window.__PROM_UNIFIED_DESKTOP_CHAT = {
  renderHistory: renderVisibleChatHistoryHtml,
  renderLiveMessage: renderUnifiedDesktopLiveMessageHtml,
  renderComposer: renderUnifiedDesktopComposerHtml,
  renderLiveTrace: renderLiveTurnTrace,
  renderFileChanges,
};
updateDesktopComposerSendButton();
observeShellState();
// Wired here, not at boot: this page loads after boot, which bound a stand-in first and
// left the reader's place, the message navigator and the scrollbar rule unwired.
window.setupChatMessageScrollbarFade();

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (_isMobileShellActive()) return;
    const sid = String(window.activeChatSessionId || '').trim();
    if (!sid || !window._sessionThinking?.[sid]) return;
    window._desktopPageLifecycleDisconnectedSessions[sid] = true;
    rememberDesktopActiveChatRun(sid, { disconnected: true, forcePersist: true });
  });
  window.addEventListener('pageshow', () => scheduleDesktopMainChatRecoveryOnResume({ force: true }));
  window.addEventListener('focus', () => scheduleDesktopMainChatRecoveryOnResume());
  window.addEventListener('online', () => scheduleDesktopMainChatRecoveryOnResume({ force: true }));
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scheduleDesktopMainChatRecoveryOnResume({ force: true });
    });
  }
}

try { attachSessionPersistenceLifecycle(window, document, flushChatSessionsSave, () => {
  if (_mainChatStreamBookkeepingTimer) runMainChatStreamSessionBookkeeping();
}); } catch {}
wsEventBus.on('ws:open', announceCreativeBridgeReady);
announceCreativeBridgeReady();
setInterval(announceCreativeBridgeReady, 15_000);

wsEventBus.on('ws:open', () => {
  requestBrowserKnowledge(true);
  syncBrowserCanvasStream({ force: true });
  syncBrowserTeachSessionToBackend();
  // Catch up on events and sessions missed while WS was disconnected
  _wsReconnectCatchUp().catch(() => {});
});

if (isCreativeRenderWorkerMode()) {
  setTimeout(() => {
    bootCreativeRenderWorkerMode().catch((err) => {
      console.error('[creative render worker]', err);
    });
  }, 250);
}

// The Tasks route can be the first page opened, before any chat history hydrates.
export function prepareTaskQuestionCards(items) {
  for (const item of items || []) {
    if (!['question', 'browser_login'].includes(item.kind)) continue;
    upsertInlinePrometheusQuestion({ ...item.payload, sessionId: item.sessionId }, { create: true });
  }
}

export function renderTaskOriginalApprovalCard(approval) {
  return renderInlineApprovalRequest(approval);
}
