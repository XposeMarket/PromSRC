// Loads the chat renderer runtime and forwards calls to it.
import { markMobileLifecycle } from './lifecycle.js';
import { __pmChat } from './state.js';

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


export function loadMobileChatRendererRuntime() {
  const existing = _mobileChatRendererGlobal();
  if (existing) {
    mobileChatRendererRuntime = existing;
    return Promise.resolve(existing);
  }
  if (!mobileChatRendererRuntimePromise) {
    mobileChatRendererRuntimePromise = import('../mobile-chat-renderer-runtime.js')
      .then(({ createMobileChatRendererRuntime }) => {
        const runtime = createMobileChatRendererRuntime();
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
