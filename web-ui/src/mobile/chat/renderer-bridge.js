// Loads the chat renderer runtime and forwards calls to it.
import { ICONS, escapeHtml } from '../mobile-shell.js';
import { pmToast } from '../mobile-feedback.js';
import { formatMobileTimeAgo as _formatTimeAgo } from '../mobile-format.js';
import { pmHaptic } from '../mobile-model-badge.js';
import { findBackgroundAgentWork, persistBackgroundAgentWork, resolveBackgroundAgentIdentity } from '../../background-agent-work.js';
import {
  MOBILE_CHAT_SESSION_ID, loadMobileChatSession, loadMobileBackgroundStatus, mobileGatewayFetch, loadBgTaskDetail,
  uploadMobileTextFile, uploadMobileBinaryFile,
} from '../mobile-api.js';
import { setInnerHTMLPreservingVisuals, canAdoptVisualRow } from '../../utils.js';
import { wsEventBus } from '../../ws.js';
import { appendFinalResponseDelta, beginFinalResponse, reconcileFinalResponse } from '../../chat-final-response.js';
import { captureKeyedScrollState, reconcileKeyedTimelineRows } from '../../features/chat/timeline/keyed-dom.js';
import { markMobileLifecycle } from './lifecycle.js';
import {
  PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE, __pmChat, _activeMobileThread, _mobileTimelineEntries, _nowTime, chatTimelineRowSignature,
  mobileChatRuntimeAdapter, mobileStreamRenderScheduler, mobileTimelineController,
} from './state.js';
import { __pmRealtimeAgent, __pmVoice } from './voice/state.js';
import { _renderBrowseCard } from './messages/browse-files.js';
import {
  _captureMobileQuestionDraftState, _normalizeMobileQuestion, _restoreMobileQuestionDraftState,
  _syncMobileQuestionComposerPopover,
} from './questions.js';
import { _formatMobileGoalElapsed, _getMobileGoalForSession, _mobileGoalStepStatus, _renderMobileGoalPill } from './goals.js';
import { _scheduleMobileThreadCacheSave } from './thread-cache.js';
import { _isMobileAssistantMessage, _isMobileVoiceAgentWorkerHandoff, _isMobileVoiceTraceTurn } from './history/server-mapping.js';
import { _renderMobileMarkdown, _renderMobileSkillReferencedMarkdown } from './messages/markdown.js';
import { _reconcileMobileThreadOrder } from './history/dedupe.js';
import { _mergeMobileRichArtifacts } from './history/merge.js';
import { _formatMobileWorkDuration, _mobileAssistantWorkStartedAt, _renderMobileWorkTimer } from './messages/work-timer.js';
import {
  _appendMobileProcess, _mergeMobileProcessEntries, _mobileBackgroundStoredProcessEntries, _renderMobileProcess, _safeJsonPreview,
} from './trace/process-entries.js';
import { _renderMobileChatErrorPresentation } from './trace/errors.js';
import {
  _appendMobileCompactionTrace, _appendMobileLiveTrace, _appendMobileVisionTrace, _applyMobileToolActivity,
  _dedupeMobileTraceProseText, _handleMobileCleanThought, _handleMobileReasoningSummaryDelta, _handleMobileThinkingDelta,
  _isMobileBareThinkingTraceText, _isMobileProgressNarration, _isMobileTraceReasoningSummaryType,
  _isMobileTraceThoughtFragmentText, _isMobileTraceThoughtType, _isMobileUserVisibleReasoningTraceEntry,
  _isMobileVisionInjectionStatusText, _maybeFlushMobileThinkingBeforeEvent, _mobileTraceComparableText, _mobileTraceJsonPayload,
  _mobileTraceThoughtTextsSimilar, _mobileWorkflowTraceEntriesForMessage, _renderMobileLiveTracePreview,
  _setMobileLiveProgressNarration,
} from './trace/live-trace.js';
import { _normalizeMobileFileChanges, _renderMobileFileChanges } from './messages/file-changes.js';
import {
  _collectMessageMedia, _isMobileExplicitMediaToolName, _isMobileGenerateImageToolName, _isMobileGenerateVideoToolName,
  _isMobileImageGenerationStreamEntry, _mergeMobileMediaIntoMessage, _mergeMobileProductCarouselIntoMessage, _mobileFileExt,
  _mobileToolEventName, _normalizeMobileMedia, _normalizeMobileMediaList, _renderMobileGeneratedImageLoadingCard,
  _renderMobileMediaGallery,
} from './messages/media.js';
import {
  _captureMobileApprovalDetailsState, _getPendingApprovalsForSession, _linkMobileApprovalToBackgroundLane,
  _mobileApprovalVisibleSessionId, _mobileBackgroundSpawnIdFromSessionId, _normalizeMobileApproval, _renderMobileApprovalCard,
  _renderMobileApprovalSheet, _resolveMobileApprovalButton, _restoreMobileApprovalDetailsState, _updateMobilePendingApproval,
  _upsertMobilePendingApproval, _wireMobileApprovalActionButton,
} from './approvals.js';
import { _renderMobileMessageActions, _wireMobileChatEnhancements } from './messages/message-actions.js';
import { _renderMobileProductCarousel, _renderMobileRichArtifacts, _renderMobileThreadLinkArtifacts } from './messages/rich-artifacts.js';
import {
  _captureMobileWorkerDeckViewState, _mobileVoiceWorkgroupStatus, _normalizeMobileVoiceWorkgroup, _renderMobileVoiceLyrics,
  _renderMobileVoiceWorkgroup,
} from './worker-deck.js';
import { _refreshMobileSourcesForSession, _renderMobileSourceList, mobileSourceState } from './sources.js';
import { _pmApprovalTitle, _pmCssEscape, _wireMobileProcessRunActions } from './approval-copy.js';

// Rich-message construction and attachment/transcript rendering are loaded
// with the Chat route. Keeping this owner dynamic removes their implementation
// from the mobile route static closure without changing render order.
export let mobileChatRendererRuntime = null;
let mobileChatRendererRuntimePromise = null;

const MOBILE_CHAT_RENDERER_REQUIRED_METHODS = Object.freeze([
  'createMobileStreamReceiptLedger',
  '_renderChatMessageHtml',
]);

function _isCompatibleMobileChatRendererRuntime(runtime) {
  return !!runtime && MOBILE_CHAT_RENDERER_REQUIRED_METHODS.every((name) => typeof runtime[name] === 'function');
}

function _mobileChatRendererGlobal() {
  if (_isCompatibleMobileChatRendererRuntime(mobileChatRendererRuntime)) return mobileChatRendererRuntime;
  mobileChatRendererRuntime = null;
  try {
    if (_isCompatibleMobileChatRendererRuntime(window.__pmMobileChatRendererRuntime)) {
      return window.__pmMobileChatRendererRuntime;
    }
  } catch {}
  return null;
}

export function _mobileChatRendererInvoke(name, args = []) {
  const runtime = _mobileChatRendererGlobal();
  const method = runtime && typeof runtime[name] === "function" ? runtime[name] : null;
  if (method) return method(...args);
  void loadMobileChatRendererRuntime().catch(() => {});
  return undefined;
}

export function _renderChatMessageHtml(...args) { return _mobileChatRendererInvoke('_renderChatMessageHtml', args); }
function _renderMobileGoalCompletionReport(...args) { return _mobileChatRendererInvoke('_renderMobileGoalCompletionReport', args); }
export function _collectMediaFromToolEvent(...args) { return _mobileChatRendererInvoke('_collectMediaFromToolEvent', args); }
export function _renderChatAttachmentPreviews(...args) { return _mobileChatRendererInvoke('_renderChatAttachmentPreviews', args); }
export function _formatBytes(...args) { return _mobileChatRendererInvoke('_formatBytes', args); }
export function _normalizeMobileFile(...args) { return _mobileChatRendererInvoke('_normalizeMobileFile', args); }
export function _uploadMobileChatAttachments(...args) { return _mobileChatRendererInvoke('_uploadMobileChatAttachments', args); }
export function _buildMobileFileContextNote(...args) { return _mobileChatRendererInvoke('_buildMobileFileContextNote', args); }
export function _loadMobileNewChatGlance(...args) { return _mobileChatRendererInvoke('_loadMobileNewChatGlance', args); }
export function _commitMobileTranscriptCache(...args) { return _mobileChatRendererInvoke('_commitMobileTranscriptCache', args); }
export function _findMobileVoiceWorkgroupMessage(...args) { return _mobileChatRendererInvoke('_findMobileVoiceWorkgroupMessage', args); }
export function _appendMobilePrimaryWorkerProcess(...args) { return _mobileChatRendererInvoke('_appendMobilePrimaryWorkerProcess', args); }
export function _upsertMobileVoiceWorkgroup(...args) { return _mobileChatRendererInvoke('_upsertMobileVoiceWorkgroup', args); }
function _mobileBackgroundSpawnIsVoiceWorker(...args) { return _mobileChatRendererInvoke('_mobileBackgroundSpawnIsVoiceWorker', args); }
export function _restoreMobileVoiceWorkgroupsForSession(...args) { return _mobileChatRendererInvoke('_restoreMobileVoiceWorkgroupsForSession', args); }
export function _updateMobilePrimaryWorkgroupLink(...args) { return _mobileChatRendererInvoke('_updateMobilePrimaryWorkgroupLink', args); }
export function _renderThread(...args) { return _mobileChatRendererInvoke('_renderThread', args); }
function _captureMobileTraceDetailsState(...args) { return _mobileChatRendererInvoke('_captureMobileTraceDetailsState', args); }
function _restoreMobileTraceDetailsState(...args) { return _mobileChatRendererInvoke('_restoreMobileTraceDetailsState', args); }
export function _mobileSideThreadNearBottom(...args) { return _mobileChatRendererInvoke('_mobileSideThreadNearBottom', args); }
export function _reconcileMobileBackgroundAgentSideThread(...args) { return _mobileChatRendererInvoke('_reconcileMobileBackgroundAgentSideThread', args); }
export function _patchMobileThreadMessage(...args) { return _mobileChatRendererInvoke('_patchMobileThreadMessage', args); }
export function _patchLatestMobileStreamingMessage(...args) { return _mobileChatRendererInvoke('_patchLatestMobileStreamingMessage', args); }
export function _scheduleMobileStreamingPatch(...args) { return _mobileChatRendererInvoke('_scheduleMobileStreamingPatch', args); }
export function _syncMobileWorkTimer(...args) { return _mobileChatRendererInvoke('_syncMobileWorkTimer', args); }
export function _installMobileTimestampReveal(...args) { return _mobileChatRendererInvoke('_installMobileTimestampReveal', args); }
export function _mobileChatScrollTarget(...args) { return _mobileChatRendererInvoke('_mobileChatScrollTarget', args); }
export function _mobileChatScrollSnapshot(...args) { return _mobileChatRendererInvoke('_mobileChatScrollSnapshot', args); }
export function _restoreMobileChatScroll(...args) { return _mobileChatRendererInvoke('_restoreMobileChatScroll', args); }
export function _scheduleThreadRender(...args) { return _mobileChatRendererInvoke('_scheduleThreadRender', args); }
export function _flushThreadRender(...args) { return _mobileChatRendererInvoke('_flushThreadRender', args); }
export function _renderMobileChatSessionNow(...args) { return _mobileChatRendererInvoke('_renderMobileChatSessionNow', args); }
export function _clearMobileBackgroundSpawnDockForSession(...args) { return _mobileChatRendererInvoke('_clearMobileBackgroundSpawnDockForSession', args); }
export function _pushMobileStreamProcessEntry(...args) { return _mobileChatRendererInvoke('_pushMobileStreamProcessEntry', args); }
function _moveMobileAgentVisibleAnswerIntoWorkflowTrace(...args) { return _mobileChatRendererInvoke('_moveMobileAgentVisibleAnswerIntoWorkflowTrace', args); }
export function _applyMobileAgentStreamEvent(...args) { return _mobileChatRendererInvoke('_applyMobileAgentStreamEvent', args); }

function _mobileAgentMessageAttachments(...args) { return _mobileChatRendererInvoke('_mobileAgentMessageAttachments', args); }
function _mobileAgentMessageFiles(...args) { return _mobileChatRendererInvoke('_mobileAgentMessageFiles', args); }
function _mobileAgentMessageFileChanges(...args) { return _mobileChatRendererInvoke('_mobileAgentMessageFileChanges', args); }
function _mobileAgentTurnPresentation(...args) { return _mobileChatRendererInvoke('_mobileAgentTurnPresentation', args); }
function _voiceMessageMeta(...args) { return _mobileChatRendererInvoke('_voiceMessageMeta', args); }
export function _normalizeCollapsedAgentMarkdown(...args) { return _mobileChatRendererInvoke('_normalizeCollapsedAgentMarkdown', args); }
export function _renderMobileAgentChatBubble(...args) { return _mobileChatRendererInvoke('_renderMobileAgentChatBubble', args); }
export function _mobileMainPlanState(...args) { return _mobileChatRendererInvoke('_mobileMainPlanState', args); }
export function _applyMobileMainPlanProgress(...args) { return _mobileChatRendererInvoke('_applyMobileMainPlanProgress', args); }
export function _setMobileToolProgress(...args) { return _mobileChatRendererInvoke('_setMobileToolProgress', args); }
export function _clearMobileToolProgress(...args) { return _mobileChatRendererInvoke('_clearMobileToolProgress', args); }
export function _renderMobileToolProgressDock(...args) { return _mobileChatRendererInvoke('_renderMobileToolProgressDock', args); }
export function _syncMobileRuntimePillPair(...args) { return _mobileChatRendererInvoke('_syncMobileRuntimePillPair', args); }
export function _renderMobileMainPlanDock(...args) { return _mobileChatRendererInvoke('_renderMobileMainPlanDock', args); }
// Approval reconcile runs before the lazy renderer loads (Slow 3G), so never
// hand callers undefined: fall back to the shared lanes object the renderer adopts.
export function _mobileBackgroundSpawnLanes(...args) {
  const lanes = _mobileChatRendererInvoke('_mobileBackgroundSpawnLanes', args);
  if (lanes && typeof lanes === 'object') return lanes;
  if (!__pmChat.backgroundSpawnLanes || typeof __pmChat.backgroundSpawnLanes !== 'object') __pmChat.backgroundSpawnLanes = {};
  return __pmChat.backgroundSpawnLanes;
}
function _mobileBackgroundSpawnDockOpen(...args) { return _mobileChatRendererInvoke('_mobileBackgroundSpawnDockOpen', args); }
function _setMobileBackgroundSpawnDockOpen(...args) { return _mobileChatRendererInvoke('_setMobileBackgroundSpawnDockOpen', args); }
function _mobileBackgroundSpawnClearedIds(...args) { return _mobileChatRendererInvoke('_mobileBackgroundSpawnClearedIds', args); }
export function _mobileBackgroundSpawnId(...args) { return _mobileChatRendererInvoke('_mobileBackgroundSpawnId', args); }
export function _hydrateMobileBackgroundSpawnLane(...args) { return _mobileChatRendererInvoke('hydrateBackgroundLane', args); }
function _mobileBackgroundSpawnPromptFromMessage(...args) { return _mobileChatRendererInvoke('_mobileBackgroundSpawnPromptFromMessage', args); }
function _mobileParseBackgroundStatus(...args) { return _mobileChatRendererInvoke('_mobileParseBackgroundStatus', args); }
function _collectMobileBackgroundSpawnRecoveries(...args) { return _mobileChatRendererInvoke('_collectMobileBackgroundSpawnRecoveries', args); }
function _linkMobilePendingApprovalsToBackgroundLanes(...args) { return _mobileChatRendererInvoke('_linkMobilePendingApprovalsToBackgroundLanes', args); }
export function _applyMobileBackgroundSpawnStatus(...args) { return _mobileChatRendererInvoke('_applyMobileBackgroundSpawnStatus', args); }
export function _recoverMobileBackgroundSpawnDock(...args) { return _mobileChatRendererInvoke('_recoverMobileBackgroundSpawnDock', args); }
function _mobileBackgroundSpawnMatchesSession(...args) { return _mobileChatRendererInvoke('_mobileBackgroundSpawnMatchesSession', args); }
function _upsertMobileBackgroundSpawnLane(...args) { return _mobileChatRendererInvoke('_upsertMobileBackgroundSpawnLane', args); }
export function _mobileBackgroundSpawnWorkRecord(...args) { return _mobileChatRendererInvoke('_mobileBackgroundSpawnWorkRecord', args); }
function _normalizeMobileBackgroundSpawnEvent(...args) { return _mobileChatRendererInvoke('_normalizeMobileBackgroundSpawnEvent', args); }
function _extractMobileBackgroundPlanSteps(...args) { return _mobileChatRendererInvoke('_extractMobileBackgroundPlanSteps', args); }
function _updateMobileBackgroundSpawnPlan(...args) { return _mobileChatRendererInvoke('_updateMobileBackgroundSpawnPlan', args); }
function _renderMobileBackgroundSpawnPlan(...args) { return _mobileChatRendererInvoke('_renderMobileBackgroundSpawnPlan', args); }
function _renderMobileBackgroundSpawnPrompt(...args) { return _mobileChatRendererInvoke('_renderMobileBackgroundSpawnPrompt', args); }
function _renderMobileBackgroundSpawnFinal(...args) { return _mobileChatRendererInvoke('_renderMobileBackgroundSpawnFinal', args); }
function _renderMobileBackgroundSpawnPanel(...args) { return _mobileChatRendererInvoke('_renderMobileBackgroundSpawnPanel', args); }
export function _pushMobileBackgroundSpawnEvent(...args) { return _mobileChatRendererInvoke('_pushMobileBackgroundSpawnEvent', args); }
export function _completeMobileBackgroundSpawnLane(...args) { return _mobileChatRendererInvoke('_completeMobileBackgroundSpawnLane', args); }
function _reconcileMobileBackgroundSpawnDockMarkup(...args) { return _mobileChatRendererInvoke('_reconcileMobileBackgroundSpawnDockMarkup', args); }
export function _renderMobileBackgroundSpawnDock(...args) { return _mobileChatRendererInvoke('_renderMobileBackgroundSpawnDock', args); }

const mobileChatRendererContext = Object.freeze(Object.defineProperties({}, {
  "ICONS": { enumerable: true, get: () => ICONS },
  "MOBILE_CHAT_SESSION_ID": { enumerable: true, get: () => MOBILE_CHAT_SESSION_ID },
  "PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE": { enumerable: true, get: () => PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE },
  "__pmChat": { enumerable: true, get: () => __pmChat },
  "__pmVoice": { enumerable: true, get: () => __pmVoice },
  "_activeMobileThread": { enumerable: true, get: () => _activeMobileThread },
  "_captureMobileApprovalDetailsState": { enumerable: true, get: () => _captureMobileApprovalDetailsState },
  "_captureMobileQuestionDraftState": { enumerable: true, get: () => _captureMobileQuestionDraftState },
  "_captureMobileWorkerDeckViewState": { enumerable: true, get: () => _captureMobileWorkerDeckViewState },
  "_collectMessageMedia": { enumerable: true, get: () => _collectMessageMedia },
  "_formatMobileGoalElapsed": { enumerable: true, get: () => _formatMobileGoalElapsed },
  "_formatMobileWorkDuration": { enumerable: true, get: () => _formatMobileWorkDuration },
  "_getPendingApprovalsForSession": { enumerable: true, get: () => _getPendingApprovalsForSession },
  "_isMobileAssistantMessage": { enumerable: true, get: () => _isMobileAssistantMessage },
  "_isMobileExplicitMediaToolName": { enumerable: true, get: () => _isMobileExplicitMediaToolName },
  "_isMobileGenerateImageToolName": { enumerable: true, get: () => _isMobileGenerateImageToolName },
  "_isMobileGenerateVideoToolName": { enumerable: true, get: () => _isMobileGenerateVideoToolName },
  "_isMobileVoiceAgentWorkerHandoff": { enumerable: true, get: () => _isMobileVoiceAgentWorkerHandoff },
  "_isMobileVoiceTraceTurn": { enumerable: true, get: () => _isMobileVoiceTraceTurn },
  "_mergeMobileMediaIntoMessage": { enumerable: true, get: () => _mergeMobileMediaIntoMessage },
  "_mergeMobileProcessEntries": { enumerable: true, get: () => _mergeMobileProcessEntries },
  "_mergeMobileProductCarouselIntoMessage": { enumerable: true, get: () => _mergeMobileProductCarouselIntoMessage },
  "_mobileAssistantWorkStartedAt": { enumerable: true, get: () => _mobileAssistantWorkStartedAt },
  "_mobileFileExt": { enumerable: true, get: () => _mobileFileExt },
  "_mobileTimelineEntries": { enumerable: true, get: () => _mobileTimelineEntries },
  "_mobileToolEventName": { enumerable: true, get: () => _mobileToolEventName },
  "_mobileVoiceWorkgroupStatus": { enumerable: true, get: () => _mobileVoiceWorkgroupStatus },
  "_mobileWorkflowTraceEntriesForMessage": { enumerable: true, get: () => _mobileWorkflowTraceEntriesForMessage },
  "_normalizeMobileQuestion": { enumerable: true, get: () => _normalizeMobileQuestion },
  "_normalizeMobileMedia": { enumerable: true, get: () => _normalizeMobileMedia },
  "_normalizeMobileMediaList": { enumerable: true, get: () => _normalizeMobileMediaList },
  "_normalizeMobileVoiceWorkgroup": { enumerable: true, get: () => _normalizeMobileVoiceWorkgroup },
  "_nowTime": { enumerable: true, get: () => _nowTime },
  "_pmCssEscape": { enumerable: true, get: () => _pmCssEscape },
  "_reconcileMobileThreadOrder": { enumerable: true, get: () => _reconcileMobileThreadOrder },
  "_renderBrowseCard": { enumerable: true, get: () => _renderBrowseCard },
  "_renderMobileApprovalCard": { enumerable: true, get: () => _renderMobileApprovalCard },
  "_renderMobileApprovalSheet": { enumerable: true, get: () => _renderMobileApprovalSheet },
  "_renderMobileChatErrorPresentation": { enumerable: true, get: () => _renderMobileChatErrorPresentation },
  "_renderMobileFileChanges": { enumerable: true, get: () => _renderMobileFileChanges },
  "_renderMobileGeneratedImageLoadingCard": { enumerable: true, get: () => _renderMobileGeneratedImageLoadingCard },
  "_dedupeMobileTraceProseText": { enumerable: true, get: () => _dedupeMobileTraceProseText },
  "_isMobileBareThinkingTraceText": { enumerable: true, get: () => _isMobileBareThinkingTraceText },
  "_isMobileImageGenerationStreamEntry": { enumerable: true, get: () => _isMobileImageGenerationStreamEntry },
  "_isMobileTraceReasoningSummaryType": { enumerable: true, get: () => _isMobileTraceReasoningSummaryType },
  "_isMobileTraceThoughtFragmentText": { enumerable: true, get: () => _isMobileTraceThoughtFragmentText },
  "_isMobileTraceThoughtType": { enumerable: true, get: () => _isMobileTraceThoughtType },
  "_isMobileUserVisibleReasoningTraceEntry": { enumerable: true, get: () => _isMobileUserVisibleReasoningTraceEntry },
  "_isMobileVisionInjectionStatusText": { enumerable: true, get: () => _isMobileVisionInjectionStatusText },
  "_mobileTraceComparableText": { enumerable: true, get: () => _mobileTraceComparableText },
  "_mobileTraceJsonPayload": { enumerable: true, get: () => _mobileTraceJsonPayload },
  "_mobileTraceThoughtTextsSimilar": { enumerable: true, get: () => _mobileTraceThoughtTextsSimilar },
  "_renderMobileLiveTracePreview": { enumerable: true, get: () => _renderMobileLiveTracePreview },
  "_renderMobileMarkdown": { enumerable: true, get: () => _renderMobileMarkdown },
  "_renderMobileMediaGallery": { enumerable: true, get: () => _renderMobileMediaGallery },
  "_renderMobileMessageActions": { enumerable: true, get: () => _renderMobileMessageActions },
  "_renderMobileProductCarousel": { enumerable: true, get: () => _renderMobileProductCarousel },
  "_renderMobileRichArtifacts": { enumerable: true, get: () => _renderMobileRichArtifacts },
  "_renderMobileSkillReferencedMarkdown": { enumerable: true, get: () => _renderMobileSkillReferencedMarkdown },
  "_renderMobileThreadLinkArtifacts": { enumerable: true, get: () => _renderMobileThreadLinkArtifacts },
  "_renderMobileVoiceLyrics": { enumerable: true, get: () => _renderMobileVoiceLyrics },
  "_renderMobileVoiceWorkgroup": { enumerable: true, get: () => _renderMobileVoiceWorkgroup },
  "_renderMobileWorkTimer": { enumerable: true, get: () => _renderMobileWorkTimer },
  "_resolveMobileApprovalButton": { enumerable: true, get: () => _resolveMobileApprovalButton },
  "_wireMobileApprovalActionButton": { enumerable: true, get: () => _wireMobileApprovalActionButton },
  "_restoreMobileApprovalDetailsState": { enumerable: true, get: () => _restoreMobileApprovalDetailsState },
  "_restoreMobileQuestionDraftState": { enumerable: true, get: () => _restoreMobileQuestionDraftState },
  "_safeJsonPreview": { enumerable: true, get: () => _safeJsonPreview },
  "_scheduleMobileThreadCacheSave": { enumerable: true, get: () => _scheduleMobileThreadCacheSave },
  "_syncMobileQuestionComposerPopover": { enumerable: true, get: () => _syncMobileQuestionComposerPopover },
  "_wireMobileChatEnhancements": { enumerable: true, get: () => _wireMobileChatEnhancements },
  "_wireMobileProcessRunActions": { enumerable: true, get: () => _wireMobileProcessRunActions },
  "captureKeyedScrollState": { enumerable: true, get: () => captureKeyedScrollState },
  "chatTimelineRowSignature": { enumerable: true, get: () => chatTimelineRowSignature },
  "escapeHtml": { enumerable: true, get: () => escapeHtml },
  "loadBgTaskDetail": { enumerable: true, get: () => loadBgTaskDetail },
  "mobileChatRuntimeAdapter": { enumerable: true, get: () => mobileChatRuntimeAdapter },
  "loadMobileChatSession": { enumerable: true, get: () => loadMobileChatSession },
  "mobileGatewayFetch": { enumerable: true, get: () => mobileGatewayFetch },
  "markMobileLifecycle": { enumerable: true, get: () => markMobileLifecycle },
  "mobileStreamRenderScheduler": { enumerable: true, get: () => mobileStreamRenderScheduler },
  "mobileTimelineController": { enumerable: true, get: () => mobileTimelineController },
  "pmHaptic": { enumerable: true, get: () => pmHaptic },
  "pmToast": { enumerable: true, get: () => pmToast },
  "reconcileKeyedTimelineRows": { enumerable: true, get: () => reconcileKeyedTimelineRows },
  "setInnerHTMLPreservingVisuals": { enumerable: true, get: () => setInnerHTMLPreservingVisuals },
  "canAdoptVisualRow": { enumerable: true, get: () => canAdoptVisualRow },
  "uploadMobileBinaryFile": { enumerable: true, get: () => uploadMobileBinaryFile },
  "uploadMobileTextFile": { enumerable: true, get: () => uploadMobileTextFile },
  "wsEventBus": { enumerable: true, get: () => wsEventBus },
  "__pmRealtimeAgent": { enumerable: true, get: () => __pmRealtimeAgent },
  "_appendMobileProcess": { enumerable: true, get: () => _appendMobileProcess },
  "_formatTimeAgo": { enumerable: true, get: () => _formatTimeAgo },
  "_getMobileGoalForSession": { enumerable: true, get: () => _getMobileGoalForSession },
  "_linkMobileApprovalToBackgroundLane": { enumerable: true, get: () => _linkMobileApprovalToBackgroundLane },
  "_mobileApprovalVisibleSessionId": { enumerable: true, get: () => _mobileApprovalVisibleSessionId },
  "_mobileBackgroundSpawnIdFromSessionId": { enumerable: true, get: () => _mobileBackgroundSpawnIdFromSessionId },
  "_mobileBackgroundStoredProcessEntries": { enumerable: true, get: () => _mobileBackgroundStoredProcessEntries },
  "_mobileGoalStepStatus": { enumerable: true, get: () => _mobileGoalStepStatus },
  "_normalizeMobileApproval": { enumerable: true, get: () => _normalizeMobileApproval },
  "_pmApprovalTitle": { enumerable: true, get: () => _pmApprovalTitle },
  "_renderMobileGoalPill": { enumerable: true, get: () => _renderMobileGoalPill },
  "_renderMobileProcess": { enumerable: true, get: () => _renderMobileProcess },
  "_renderMobileSourceList": { enumerable: true, get: () => _renderMobileSourceList },
  "_updateMobilePendingApproval": { enumerable: true, get: () => _updateMobilePendingApproval },
  "_upsertMobilePendingApproval": { enumerable: true, get: () => _upsertMobilePendingApproval },
  "findBackgroundAgentWork": { enumerable: true, get: () => findBackgroundAgentWork },
  "loadMobileBackgroundStatus": { enumerable: true, get: () => loadMobileBackgroundStatus },
  "mobileSourceState": { enumerable: true, get: () => mobileSourceState },
  "persistBackgroundAgentWork": { enumerable: true, get: () => persistBackgroundAgentWork },
  "resolveBackgroundAgentIdentity": { enumerable: true, get: () => resolveBackgroundAgentIdentity },
  "_appendMobileCompactionTrace": { enumerable: true, get: () => _appendMobileCompactionTrace },
  "_appendMobileVisionTrace": { enumerable: true, get: () => _appendMobileVisionTrace },
  "_applyMobileToolActivity": { enumerable: true, get: () => _applyMobileToolActivity },
  "_handleMobileCleanThought": { enumerable: true, get: () => _handleMobileCleanThought },
  "_handleMobileReasoningSummaryDelta": { enumerable: true, get: () => _handleMobileReasoningSummaryDelta },
  "_handleMobileThinkingDelta": { enumerable: true, get: () => _handleMobileThinkingDelta },
  "_maybeFlushMobileThinkingBeforeEvent": { enumerable: true, get: () => _maybeFlushMobileThinkingBeforeEvent },
  "_mergeMobileRichArtifacts": { enumerable: true, get: () => _mergeMobileRichArtifacts },
  "_refreshMobileSourcesForSession": { enumerable: true, get: () => _refreshMobileSourcesForSession },
  "appendFinalResponseDelta": { enumerable: true, get: () => appendFinalResponseDelta },
  "beginFinalResponse": { enumerable: true, get: () => beginFinalResponse },
  "reconcileFinalResponse": { enumerable: true, get: () => reconcileFinalResponse },
  "_appendMobileLiveTrace": { enumerable: true, get: () => _appendMobileLiveTrace },
  "_isMobileProgressNarration": { enumerable: true, get: () => _isMobileProgressNarration },
  "_setMobileLiveProgressNarration": { enumerable: true, get: () => _setMobileLiveProgressNarration },
  "_normalizeMobileFileChanges": { enumerable: true, get: () => _normalizeMobileFileChanges },
}));

export function loadMobileChatRendererRuntime() {
  const existing = _mobileChatRendererGlobal();
  if (existing) {
    mobileChatRendererRuntime = existing;
    return Promise.resolve(existing);
  }
  if (!mobileChatRendererRuntimePromise) {
    mobileChatRendererRuntimePromise = import('../mobile-chat-renderer-runtime.js')
      .then(({ createMobileChatRendererRuntime }) => {
        const runtime = createMobileChatRendererRuntime(mobileChatRendererContext);
        if (!_isCompatibleMobileChatRendererRuntime(runtime)) {
          throw new Error('Mobile chat renderer runtime contract mismatch.');
        }
        mobileChatRendererRuntime = runtime;
        markMobileLifecycle('chatRuntimeHydrated');
        return mobileChatRendererRuntime;
      })
      .catch((error) => {
        mobileChatRendererRuntimePromise = null;
        throw error;
      });
  }
  return mobileChatRendererRuntimePromise;
}

export function _scrollChat(bodyEl) {
  if (!bodyEl) return;
  _restoreMobileChatScroll(bodyEl, null, { forceBottom: true });
}
