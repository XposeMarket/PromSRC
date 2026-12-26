// Send a chat message and build its caller context.
import { showToast } from '../../../utils.js';
import { formatModelDisplayName } from '../../../model-display.js';
import { mergeSlashCommandSkillIds } from '../../../chat-slash-commands.js';
import { applyToolActivityEvent } from '../../../features/chat/optional/tool-activity-runtime.js';
import { appendFinalResponseDelta, beginFinalResponse, reconcileFinalResponse } from '../../../chat-final-response.js';
import { createDesktopSendChatRuntime } from '../../../features/chat/runtime/desktop-send-chat-runtime.js';
import { chatProgressVisibility } from '../../../features/chat/trace-visibility.js';
import { MAX_QUEUED_PROMPTS, buildReasoningPayload } from '../shared.js';
import { addSessionProcessEntry, desktopChatRuntime, getSessionQueuedPrompts } from '../runtime.js';
import { ensureCreativeFeatureRuntime } from '../creative/feature-loaders.js';
import { applySessionCreativeMode, getCreativeModeMeta, normalizeCreativeMode } from '../creative/mode.js';
import { hasPendingPrometheusQuestion, submitPendingPrometheusQuestionFromComposer } from '../approvals/questions.js';
import { beginDesktopProjectChatSession, desktopNewChatContext, isDesktopNewChatDraft } from '../session/new-chat-context.js';
import { restoreDesktopComposerAfterFailedSend } from '../session/session-switch.js';
import { markVoicePendingTurn, processVoicePendingTurns, removeVoicePendingTurnInternal } from '../voice/pending-turns.js';
import {
  createEmptyChatSession, ensureActiveChatSessionExists, getChatSessionById, isAssistantLikeMessage, persistSession,
  restoreActiveSessionIfStreamStoleFocus,
} from '../session/session-store.js';
import { isSessionVisibleInChatSurface, syncSessionHistoryToServerById } from '../session/side-chat.js';
import { clearBackgroundSpawnDockForSession } from '../background-agents/detail.js';
import {
  acquireChatSendLock, clearDesktopActiveChatRun, forgetLocalMainChatRequest, isDesktopChatTransportDisconnect,
  newChatClientRequestId, readDesktopActiveChatRun, releaseChatSendLock, rememberDesktopActiveChatRun,
  rememberLocalMainChatRequest,
} from '../stream/active-runs.js';
import {
  recordChatContextWindowToolResult, resetChatContextWindowLiveTurn, scheduleChatContextWindowRefresh,
  settleChatContextWindowLiveTurn,
} from '../context-window.js';
import { wantsVoiceAgentRealtimeMode } from '../voice/settings.js';
import {
  applyStreamStateToWindow, assignCurrentAbortController, currentAbortController, getSessionStreamState, isSessionThinking,
  makeEmptyStreamState, resetSessionStreamState, syncActiveSessionRunState,
} from '../stream/stream-state.js';
import {
  isActiveMainGoalRunning, makeQueuedChatTurn, normalizeQueuedChatTurn, steerActiveGoalRunFromComposer, updateQueuedPromptUI,
} from './queued-prompts.js';
import { canvasOpen, rightPanelCollapsed, toggleRightPanel } from '../canvas/panel-layout.js';
import { buildBrowserTeachCallerContext } from '../browser/teach.js';
import { isBrowserDesignMode } from '../browser/session.js';
import { getActiveChatHighlightedTextContext, highlightedTextToAttachmentPreview } from './highlighted-text.js';
import {
  _chatSteerWorkflowGroupIds, _collapseChatSteerWorkflowPresentation, _settlePendingChatSteerPresentation,
  findRecentVoiceWorkflowUserIndex,
} from '../stream/steer.js';
import { sanitizeAttachmentPreviewForDurableStorage, saveChatSessions } from '../session/session-storage.js';
import { applyServerSessionTitle } from '../session/session-titles.js';
import { updatePromptVariantAfterRerun } from '../messages/message-actions.js';
import { renderChatMessages } from '../messages/timeline.js';
import { isFailedTurnReply } from '../messages/message-content.js';
import { normalizeGeneratedImageEntry, normalizeGeneratedVideoEntry } from '../messages/generated-media.js';
import { canvasPresentFile, refreshOpenCanvasFiles } from '../canvas/workspace-files.js';
import { clearChatComposerAfterSend, getChatComposerValue, handleImmediateChatSlashCommand, manualCompactSendBlockReason } from './slash-commands.js';
import {
  appendDesktopDurableThought, desktopTraceThoughtKind, isBareThinkingLiveTraceText, isDesktopSummaryThoughtEvent,
  isDesktopTraceThoughtType, isRenderableLiveTraceImageSource, mergeLiveTraceProcessEntries, mergeVoiceAgentProcessEntryLists,
} from '../stream/live-trace.js';
import {
  flushStreamingRenderFor, markLiveStreamMotionAfterRender, renderStreamingChatUpdate, scheduleStreamingRenderFor,
} from '../stream/live-trace-dom.js';
import {
  formatToolCallForLog, formatToolProgressForLog, formatToolResultForLog, maybeAutoScrollRightColumn, updateHeartbeatUI,
} from '../stream/process-log.js';
import { mergeChatMessageMetadata } from '../session/history-merge.js';
import { normalizeDeclaredRuntimeProgressState, renderProgressPanel } from '../progress-panel.js';
import { getSkillTriggerExcludedIds, normalizeSelectedSkillIds, selectedComposerSkillIds } from './skill-picker.js';
import { announceSourcePanelFileChanges, scheduleChatResourcesReload, shouldRefreshChatResourcesForAction } from '../sources/source-panel.js';
import { applyCreativeAssistantOps } from '../creative/stage-gestures.js';
import { applyDesignAssistantOps, clearDesignMultiSelection, designMultiSelectedElements } from '../design/design-popovers.js';
import { isDesktopVoiceNarrationActive, speakVoiceMilestone } from '../voice/realtime-speech.js';
import { showDesktopVoiceStatus } from '../voice/orb.js';
import {
  finalizeRealtimeVoicePlaybackInterruptContext, handleRealtimeVoiceInterruptionOnly, logDesktopVoiceLatency,
  prepareDesktopVoiceAgentHandoff, realtimeVoicePendingInterruptContext,
} from '../voice/realtime-control.js';
import { speakAssistantReply } from '../voice/speech-output.js';
import {
  requestVoiceAgentRealtimeFinalSummaryWithRetry, startVoiceAgentRealtimeSession, voiceAgentRealtimeConnection,
} from '../voice/agent-session.js';
import { buildCreativeSceneCallerContext } from '../creative/scene-quality.js';
import {
  assignPendingChatFiles, buildFileContextNote, designSelectionToAttachmentPreview, pendingChatFiles, renderChatFilePills, returnUnsentToComposer,
  stagedFilesToAttachmentPreviews, uploadResultsToAttachmentPreviews, uploadStagedFilesToCanvas, waitForChatFileStaging,
} from './attachments.js';
import { isDesktopProgressNarration, setDesktopLiveProgressNarration, syncStreamingVisualActivity } from '../stream/live-progress.js';
import { getMainChatStreamLastSeq, scheduleDesktopMainChatRecovery, shouldProcessMainChatStreamEvent } from '../stream/main-stream.js';

// ---- Send chat (SSE version) ----
const desktopSendChatRuntime = createDesktopSendChatRuntime(() => ({
  MAX_QUEUED_PROMPTS,
  _chatSteerWorkflowGroupIds,
  _collapseChatSteerWorkflowPresentation,
  _settlePendingChatSteerPresentation,
  acquireChatSendLock,
  addSessionProcessEntry,
  announceSourcePanelFileChanges,
  appendDesktopDurableThought,
  appendFinalResponseDelta,
  applyCreativeAssistantOps,
  applyDesignAssistantOps,
  applyServerSessionTitle,
  applySessionCreativeMode,
  applyStreamStateToWindow,
  applyToolActivityEvent,
  beginDesktopProjectChatSession,
  beginFinalResponse,
  buildCombinedCallerContext,
  buildFileContextNote,
  buildReasoningPayload,
  canvasOpen,
  canvasPresentFile,
  chatProgressVisibility,
  clearBackgroundSpawnDockForSession,
  clearChatComposerAfterSend,
  restoreDesktopComposerAfterFailedSend,
  returnUnsentToComposer,
  clearDesignMultiSelection,
  clearDesktopActiveChatRun,
  createEmptyChatSession,
  currentAbortController,
  setCurrentAbortController: (value) => { assignCurrentAbortController(value); },
  designMultiSelectedElements,
  designSelectionToAttachmentPreview,
  desktopChatRuntime,
  desktopNewChatContext,
  desktopTraceThoughtKind,
  ensureActiveChatSessionExists,
  ensureCreativeFeatureRuntime,
  finalizeRealtimeVoicePlaybackInterruptContext,
  findRecentVoiceWorkflowUserIndex,
  flushStreamingRenderFor,
  forgetLocalMainChatRequest,
  formatModelDisplayName,
  formatToolCallForLog,
  formatToolProgressForLog,
  formatToolResultForLog,
  getChatComposerValue,
  getChatSessionById,
  getCreativeModeMeta,
  getMainChatStreamLastSeq,
  getSessionQueuedPrompts,
  getSessionStreamState,
  getSkillTriggerExcludedIds,
  handleImmediateChatSlashCommand,
  manualCompactSendBlockReason,
  handleRealtimeVoiceInterruptionOnly,
  hasPendingPrometheusQuestion,
  highlightedTextToAttachmentPreview,
  isActiveMainGoalRunning,
  isAssistantLikeMessage,
  isBareThinkingLiveTraceText,
  isBrowserDesignMode,
  isDesktopChatTransportDisconnect,
  isDesktopNewChatDraft,
  isDesktopProgressNarration,
  isDesktopSummaryThoughtEvent,
  isDesktopTraceThoughtType,
  isDesktopVoiceNarrationActive,
  isFailedTurnReply,
  isRenderableLiveTraceImageSource,
  isSessionThinking,
  isSessionVisibleInChatSurface,
  logDesktopVoiceLatency,
  makeEmptyStreamState,
  makeQueuedChatTurn,
  markLiveStreamMotionAfterRender,
  markVoicePendingTurn,
  maybeAutoScrollRightColumn,
  mergeChatMessageMetadata,
  mergeLiveTraceProcessEntries,
  mergeSlashCommandSkillIds,
  mergeVoiceAgentProcessEntryLists,
  newChatClientRequestId,
  normalizeCreativeMode,
  normalizeDeclaredRuntimeProgressState,
  normalizeGeneratedImageEntry,
  normalizeGeneratedVideoEntry,
  normalizeQueuedChatTurn,
  normalizeSelectedSkillIds,
  pendingChatFiles,
  setPendingChatFiles: (value) => { assignPendingChatFiles(value); },
  persistSession,
  prepareDesktopVoiceAgentHandoff,
  processVoicePendingTurns,
  readDesktopActiveChatRun,
  realtimeVoicePendingInterruptContext,
  reconcileFinalResponse,
  recordChatContextWindowToolResult,
  refreshOpenCanvasFiles,
  releaseChatSendLock,
  rememberDesktopActiveChatRun,
  rememberLocalMainChatRequest,
  removeVoicePendingTurnInternal,
  renderChatFilePills,
  renderChatMessages,
  renderProgressPanel,
  renderStreamingChatUpdate,
  requestVoiceAgentRealtimeFinalSummaryWithRetry,
  resetChatContextWindowLiveTurn,
  resetSessionStreamState,
  restoreActiveSessionIfStreamStoleFocus,
  rightPanelCollapsed,
  sanitizeAttachmentPreviewForDurableStorage,
  saveChatSessions,
  scheduleChatContextWindowRefresh,
  scheduleChatResourcesReload,
  scheduleDesktopMainChatRecovery,
  scheduleStreamingRenderFor,
  selectedComposerSkillIds,
  setDesktopLiveProgressNarration,
  settleChatContextWindowLiveTurn,
  shouldProcessMainChatStreamEvent,
  shouldRefreshChatResourcesForAction,
  showDesktopVoiceStatus,
  showToast,
  speakAssistantReply,
  speakVoiceMilestone,
  stagedFilesToAttachmentPreviews,
  startVoiceAgentRealtimeSession,
  steerActiveGoalRunFromComposer,
  submitPendingPrometheusQuestionFromComposer,
  syncActiveSessionRunState,
  syncSessionHistoryToServerById,
  syncStreamingVisualActivity,
  toggleRightPanel,
  updateHeartbeatUI,
  updatePromptVariantAfterRerun,
  updateQueuedPromptUI,
  uploadResultsToAttachmentPreviews,
  uploadStagedFilesToCanvas,
  voiceAgentRealtimeConnection,
  waitForChatFileStaging,
  wantsVoiceAgentRealtimeMode,
}));
export async function sendChat(queuedMessage = null, options = {}) {
  return desktopSendChatRuntime(queuedMessage, options);
}

function buildCombinedCallerContext(latestMessage = '') {
  return [
    buildCreativeSceneCallerContext(),
    buildBrowserTeachCallerContext(latestMessage),
    (() => {
      const highlighted = getActiveChatHighlightedTextContext();
      if (!highlighted?.text) return '';
      return [
        '[CHAT_HIGHLIGHTED_TEXT]',
        'The user attached highlighted chat text as an annotation. Treat it as the primary quoted context for this turn.',
        `source_role: ${highlighted.sourceRole || 'chat'}`,
        Number.isInteger(highlighted.messageIndex) ? `message_index: ${highlighted.messageIndex}` : '',
        `text:\n${highlighted.text}`,
        '[/CHAT_HIGHLIGHTED_TEXT]',
      ].filter(Boolean).join('\n');
    })(),
  ].filter(Boolean).join('\n\n');
}
window.sendChat = sendChat;
