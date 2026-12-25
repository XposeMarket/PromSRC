import { ICONS, escapeHtml, renderMobileHeader, wireHeaderActions } from './mobile-shell.js';
import { pmToast } from './mobile-feedback.js';
import { formatMobileChatTime as _formatChatTime, formatMobileTimeAgo as _formatTimeAgo } from './mobile-format.js';
import { attachMobileButtonHaptic, pmHaptic, setMobileSubagentReasoningContext } from './mobile-model-badge.js';
import { subagentChatSessionId } from '../source-panel-context.js';
import {
  loadMobileSchedules, toggleSchedule, runScheduleNow, updateMobileSchedule, deleteMobileSchedule, getCachedMobilePageData,
  loadMobileTeams, loadMobileTeamDetail, startTeamRun, pauseTeam, resumeTeam, triggerTeamReview, deleteTeam,
  saveTeamContextReference, invalidateTeamsCache, streamChat, MOBILE_CHAT_SESSION_ID, loadTeamRuns, loadTeamChat,
  loadTeamRoomState, streamTeamChat, loadTeamChatStreamReplay, detachMobileResource, loadTeamWorkspace, loadTeamWorkspaceFile,
  loadMemoryGraph, loadBgTasks, loadBgTaskDetail, loadBgTaskEvidence, sendBgTaskMessage, runBgTaskAction, loadMobileMoreSummary,
  loadMobileHubOverview, loadMobileHubGoals, loadMobileAuditRuns, loadMobileProposals, loadMobileProposal, approveMobileProposal,
  denyMobileProposal, loadMobileApprovals, uploadMobileBinaryFile, loadCanvasImageDataUrl, creativeExtractLayers,
  loadCreativeGallery, buildInlineMediaUrl, loadMobileSubagents, loadMobileSubagentDetail, loadSubagentSystemPrompt,
  loadSubagentMemory, loadSubagentHeartbeat, tickSubagentHeartbeat, loadSubagentRuns, loadSubagentRunDetail,
  sendSubagentRunRecovery, loadSubagentChat, loadSubagentContextRefs, spawnSubagentTask, streamSubagentChat,
  loadSubagentChatStreamReplay,
} from './mobile-api.js';
import { getAccount } from '../auth/account.js';
import { wsEventBus } from '../ws.js';
import './mobile-login-handoff.js';
import { installToolActivityExpansionPersistence } from '../features/chat/optional/tool-activity-runtime.js';
import {
  renderAgentVoicePicker as _renderAgentVoicePicker, agentVoicePickerHydrate, registerAgentVoicePickerOnSaved,
} from '../components/agent-voice-picker.js';
import './chat/lifecycle.js';
import { __pmChat } from './chat/state.js';
import { PM_CHAT_VOICE_ICON_SRC, __pmVoice } from './chat/voice/state.js';
import './chat/messages/browse-files.js';
import './chat/completion-toasts.js';
import {
  _mobileSubagentHeaderLabel, _mobileSubagentModelParts, _restoreTemporaryMobileSubagentVoiceProfile,
  _setTemporaryMobileSubagentVoiceProfile,
} from './chat/voice/subagent-profile.js';
import './chat/push.js';
import {
  _collectMobileQuestionAnswers, _ensureMobileQuestionController, _mobileQuestionDrafts, _mobileQuestionMaxIndex,
  _mobileQuestionPayloadFromDraft, _mobileQuestionRememberDraft, _mobileQuestionStepIndex, _normalizeMobileQuestion,
  _rememberMobileQuestionPayload, _renderMobileQuestionCard, _restoreMobileQuestionDraftState, _upsertMobileQuestion,
  mobileQuestionController,
} from './chat/questions.js';
import { _renderMobileGoalPill } from './chat/goals.js';
import './chat/session-drafts.js';
import './chat/thread-cache.js';
import './chat/active-run.js';
import './chat/history/server-mapping.js';
import './chat/history/prompt-variants.js';
import { _renderMobileMarkdown } from './chat/messages/markdown.js';
import './chat/history/dedupe.js';
import { _closeMobileQueuedPromptMenus, _ensureMobileQueuedPromptMenuDismiss } from './chat/steer.js';
import './chat/side-chats.js';
import './chat/history/merge.js';
import './chat/messages/work-timer.js';
import { _renderMobileProcess } from './chat/trace/process-entries.js';
import './chat/trace/errors.js';
import './chat/trace/live-trace.js';
import { _renderMobileFileChanges } from './chat/messages/file-changes.js';
import { _mobileMediaKind, _openMobileMediaTarget } from './chat/messages/media.js';
import './chat/history/session-events.js';
import {
  _approvalFromMobileEvent, _ensureMobileApprovalExpiryTicker, _installMobileApprovalBridge, _normalizeMobileApproval,
  _renderMobileApprovalCard, _resolveMobileApprovalButton, _wireMobileApprovalActionButton,
} from './chat/approvals.js';
import { _copyMobileSnippetText, _wireMobileChatEnhancements } from './chat/messages/message-actions.js';
import { _drawAgentSVG } from './chat/messages/rich-artifacts.js';
import './chat/worker-deck.js';
import {
  _applyMobileAgentStreamEvent, _buildMobileFileContextNote, _installMobileTimestampReveal, _normalizeMobileFile,
  _renderChatAttachmentPreviews, _renderMobileAgentChatBubble, _uploadMobileChatAttachments, loadMobileChatRendererRuntime,
} from './chat/renderer-bridge.js';
import { _closeMobileSources, _loadMobileSources, _openMobileSources } from './chat/sources.js';
import { loadMobilePluginControls } from './chat/composer/slash-commands.js';
import './chat/composer/skill-picker.js';
import { loadMobileChatPageRenderer } from './chat/page-loader.js';
import {
  _deliverSubagentVoiceReplyOnce, _mobileVoiceRuntimeFallback, _mobileVoiceTargetPayload, _normalizeVoiceEchoText, _ttsSpeak,
  _ttsStop, _voiceDebug, loadMobileVoicePageFeature, mobileVoicePageContext,
} from './chat/voice/runtime-bridge.js';
import { _pmCssEscape, _pmHumanApproval, _pmRenderTaskJournal, _wireMobileProcessRunActions } from './chat/approval-copy.js';

installToolActivityExpansionPersistence();

_installMobileApprovalBridge();

// Images embedded in assistant markdown (utils.js renderMd) open in the same
// media sheet/viewer as generated media.
if (typeof window !== 'undefined') {
  // The lazily loaded voice runtime resolves stream targets through this.
  window.__pmMobileStreamTargetTurn = (turn) => _mobileVoiceRuntimeFallback('_mobileStreamTargetTurn', [turn]);
  window.__promOpenInlineMedia = (detail) => _openMobileMediaTarget({
    kind: detail?.kind || 'image',
    src: detail?.src,
    path: detail?.path,
    name: detail?.name,
  });
  // Markdown links to workspace files (utils.js data-workspace-file) open in
  // the authenticated canvas sheet instead of navigating the PWA.
  window.__promOpenWorkspaceFile = (path, name) => _openMobileMediaTarget({
    kind: _mobileMediaKind({ path }),
    path,
    name,
  });
}
export async function renderChatPage(page, { navigate, sessionId = null, voiceRoomTranscript = false, isCurrentRender = () => true }) {
  const [renderer] = await Promise.all([loadMobileChatPageRenderer(), loadMobileChatRendererRuntime(), _ensureMobileQuestionController()]);
  if (!isCurrentRender() || (page.dataset?.mobilePage && !['chat', 'settings'].includes(page.dataset.mobilePage))) return;
  void loadMobilePluginControls();
  return renderer(page, { navigate, sessionId, voiceRoomTranscript });
}
export async function renderVoicePage(page, ctx) {
  const feature = await loadMobileVoicePageFeature();
  return feature.renderVoicePage(mobileVoicePageContext, page, ctx);
}

export {
  ICONS,
  _ttsSpeak,
  _ttsStop,
  MOBILE_CHAT_SESSION_ID,
  PM_CHAT_VOICE_ICON_SRC,
  __pmChat,
  __pmVoice,
  _applyMobileAgentStreamEvent,
  _approvalFromMobileEvent,
  _buildMobileFileContextNote,
  _closeMobileQueuedPromptMenus,
  _closeMobileSources,
  _copyMobileSnippetText,
  _deliverSubagentVoiceReplyOnce,
  _drawAgentSVG,
  _ensureMobileQueuedPromptMenuDismiss,
  _formatChatTime,
  _formatTimeAgo,
  _installMobileTimestampReveal,
  _loadMobileSources,
  _mobileSubagentHeaderLabel,
  _mobileSubagentModelParts,
  _mobileVoiceTargetPayload,
  _normalizeMobileApproval,
  _normalizeMobileFile,
  _normalizeVoiceEchoText,
  _openMobileSources,
  _pmCssEscape,
  _pmHumanApproval,
  _pmRenderTaskJournal,
  _renderAgentVoicePicker,
  _renderChatAttachmentPreviews,
  _renderMobileAgentChatBubble,
  _renderMobileFileChanges,
  _renderMobileGoalPill,
  _renderMobileMarkdown,
  _renderMobileProcess,
  _resolveMobileApprovalButton,
  _wireMobileApprovalActionButton,
  _restoreTemporaryMobileSubagentVoiceProfile,
  _setTemporaryMobileSubagentVoiceProfile,
  _uploadMobileChatAttachments,
  _voiceDebug,
  _wireMobileChatEnhancements,
  _wireMobileProcessRunActions,
  agentVoicePickerHydrate,
  approveMobileProposal,
  attachMobileButtonHaptic,
  buildInlineMediaUrl,
  creativeExtractLayers,
  deleteMobileSchedule,
  deleteTeam,
  denyMobileProposal,
  detachMobileResource,
  escapeHtml,
  getAccount,
  getCachedMobilePageData,
  invalidateTeamsCache,
  loadBgTaskDetail,
  loadBgTaskEvidence,
  loadBgTasks,
  loadCanvasImageDataUrl,
  loadCreativeGallery,
  loadMemoryGraph,
  loadMobileApprovals,
  loadMobileAuditRuns,
  loadMobileHubGoals,
  loadMobileHubOverview,
  loadMobileMoreSummary,
  loadMobileProposal,
  loadMobileProposals,
  loadMobileSchedules,
  loadMobileSubagentDetail,
  loadMobileSubagents,
  loadMobileTeamDetail,
  loadMobileTeams,
  loadSubagentChat,
  loadSubagentChatStreamReplay,
  loadSubagentContextRefs,
  loadSubagentHeartbeat,
  loadSubagentMemory,
  loadSubagentRunDetail,
  loadSubagentRuns,
  loadSubagentSystemPrompt,
  loadTeamChat,
  loadTeamChatStreamReplay,
  loadTeamRoomState,
  loadTeamRuns,
  loadTeamWorkspace,
  loadTeamWorkspaceFile,
  pauseTeam,
  pmHaptic,
  pmToast,
  registerAgentVoicePickerOnSaved,
  renderMobileHeader,
  resumeTeam,
  runBgTaskAction,
  runScheduleNow,
  saveTeamContextReference,
  sendBgTaskMessage,
  sendSubagentRunRecovery,
  setMobileSubagentReasoningContext,
  spawnSubagentTask,
  startTeamRun,
  streamChat,
  streamSubagentChat,
  streamTeamChat,
  subagentChatSessionId,
  tickSubagentHeartbeat,
  toggleSchedule,
  triggerTeamReview,
  updateMobileSchedule,
  uploadMobileBinaryFile,
  wireHeaderActions,
  wsEventBus,
};

export async function prepareMobileTaskInteractions() {
  const [host] = await Promise.all([import('../features/tasks/mobile-interactions.js'), loadMobileChatRendererRuntime(), _ensureMobileQuestionController()]);
  return host.createTaskInteractions({
    upsert:_upsertMobileQuestion, question:_renderMobileQuestionCard, index:_mobileQuestionStepIndex, maxIndex:_mobileQuestionMaxIndex,
    approval:_renderMobileApprovalCard, wireApproval:_wireMobileApprovalActionButton,
    wireProcess:_wireMobileProcessRunActions, expiry:_ensureMobileApprovalExpiryTicker,
    restore:_restoreMobileQuestionDraftState, drafts:_mobileQuestionDrafts, remember:_mobileQuestionRememberDraft,
    controller:mobileQuestionController, normalize:_normalizeMobileQuestion, collect:_collectMobileQuestionAnswers,
    fromDraft:_mobileQuestionPayloadFromDraft, payload:_rememberMobileQuestionPayload,
  });
}
// timing probe
