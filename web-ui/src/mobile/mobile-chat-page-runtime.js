import { mountTaskLive } from './mobile-task-live.js';
import { voiceInput } from '../voice/voice-input.js';

import { cachedSessionBinding, isDotSessionId } from '../chat/external-agent-ui.js';
import { ignoresComposerKey } from '../features/chat/composer-keys.js';
import {
  MANUAL_COMPACT_LABELS,
  classifyManualCompactInput,
  createManualCompactController,
  isManualCompactExternalSession,
  isManualCompactRow,
} from '../features/chat/core/manual-compact.js';
import { clearMobileQueueDraftReceipt, createMobileDurableQueue } from './mobile-durable-queue.js';
import { buildMessageWithAttachments, createMobileUploads, forgetUploadSend, isSendUploading, mergeUnsentDraft, releaseUploadSend, rememberUploadSend, resumeUploadSend, uploadFetchFor, uploadStatusText } from './mobile-upload-progress.js';
import { chatProgressVisibility } from '../features/chat/trace-visibility.js';
import { VOICE_PHOTO_FILE_MAX_BYTES } from './mobile-image-shrink.js';
import { noteMobilePendingEvent } from './mobile-ttft-state.js';

import { createAdaptiveStreamScheduler } from '../features/chat/timeline/adaptive-stream-scheduler.js';
import { shouldShowActivityPill } from '../features/chat/tool-wait-countdown.js';
import { backgroundAgentFollowUpPromptMessage, backgroundAgentLaneExecutionId, backgroundAgentText, mergeBackgroundAgentSteerMessages } from '../features/chat/core/background-agent-work.js';
import { formatModelWithReasoning } from '../model-display.js';
import { pinRuntimeChrome as pinChrome, restorableBackgroundStatuses as restorableBg, agentTitleHtml, alignBottomAbove as alignAbove } from './mobile-runtime-chrome.js';
import { splitBackgroundAgentTimeline } from '../features/chat/core/background-agent-timeline.js';
import { parentOwnedFileChanges } from '../features/chat/core/file-change-ownership.js';
import { composerDraftKey, readComposerDraft, saveComposerDraft } from '../features/chat/composer-drafts.js';
import { registerReloadBlocker } from '../features/chat/app-reload-coordinator.js';
import { createDictationAccumulator } from '../features/chat/dictation-transcript.js';
import { createReconnectStatusController as mkReconnect, createRestartContinuityHandler as mkRestart, isRestartSuspendedRun as isRestartSuspended, resolveRestartRecoveryMerge as resolveRestartMerge, shouldHoldStreamingTurn as holdStreamingTurn, revivableTurn as revivable, reviveIfFrozen as reviveFz, findLiveSteerContinuation as liveSteer, dropOrphanLiveRows as dropOrphans, reuseEmptyLiveRow as reuseEmptyLive, collapseEmptyLiveRows as collapseEmpty, mobileReplayFrameAfterSteer, noteRowStreamSeq, liveRowMissingStreamHead as missingHead } from './mobile-restart-continuity.js';
import { isMobileQuestionOnlyRow as isQuestionOnly } from './mobile-question-rows.js';
import { isMobileDeliveryRow } from './mobile-thread-order.js';
import { resolveKeyboardBandTop, settleLoop } from './mobile-keyboard-band.js';
import { createMobileChatCamera } from './mobile-chat-camera.js';
import { finalizeMobileMainPlan } from './mobile-plan-finalize.js';
import { createMobileSilenceBackstop, claimMobileFinalize, selectMobileTurnRowsToFinalize } from './mobile-turn-lifecycle.js';
import { rememberMobileStreamOwner } from './mobile-stream-owner.js';
import { mountMobileAgentRow, mobileAgentFieldForSend, mobileAgentStreamEvent, syncMobileAgentRequests } from '../chat/external-agent-mobile.js';
import { harnessFolderPickerOptions, pickHarnessFolderOption, onHarnessSidebarChange } from '../chat/external-agent-sidebar.js';
import { attachNativePicker } from './mobile-native-picker.js';
import { mountSecureAccessDock, createSecureAccessContinuation } from '../features/secure-access/secure-access-core.js';
import { installComposerSecretGuard } from '../features/secure-access/protected-plugin-entry.js';
import { installMobileSendHoldMenu, shouldSteerBusySend } from './mobile-send-hold-menu.js';



export { mobileReplayFrameAfterSteer };

export function observeComposerPlacement(view, page, place) {
  const viewport = view.visualViewport;
  let frame = null;
  const schedule = () => {
    if (frame !== null) return;
    frame = view.requestAnimationFrame(() => {
      frame = null;
      place();
    });
  };
  const resize = view.ResizeObserver && new view.ResizeObserver(schedule);
  const changes = view.MutationObserver && new view.MutationObserver(schedule);
  for (const el of page.querySelectorAll('#pm-new-chat-context-dock, #pm-chat-mode-launcher, #pm-composer')) {
    resize?.observe(el);
    changes?.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'aria-hidden', 'hidden'] });
  }
  view.addEventListener('resize', schedule);
  viewport?.addEventListener?.('resize', schedule);
  schedule();
  return () => {
    view.removeEventListener('resize', schedule);
    viewport?.removeEventListener?.('resize', schedule);
    resize?.disconnect();
    changes?.disconnect();
    if (frame !== null) view.cancelAnimationFrame(frame);
  };
}

export function resolveMobileKeyboardComposerTop({
  layoutHeight,
  visualHeight,
  visualTop,
  viewportMode,
  visualBottomAnchor,
  bottom,
  composerHeight,
} = {}) {
  const resolvedLayoutHeight = Math.max(0, Number(layoutHeight || 0));
  const resolvedVisualHeight = Math.max(0, Number(visualHeight || resolvedLayoutHeight));
  const liveVisualBottom = Math.max(0, Number(visualTop || 0)) + resolvedVisualHeight;
  // iOS pans while typing. Follow the live keyboard edge, falling back to the opening snapshot.
  const lockedVisualBottom = Math.max(0, Number(visualBottomAnchor || 0));
  const viewportBottom = viewportMode === 'visual'
    ? (liveVisualBottom || lockedVisualBottom)
    : resolvedLayoutHeight;
  return Math.max(0, Math.round(
    viewportBottom
    - Math.max(4, Math.round(Number(bottom) || 4))
    - Math.max(0, Number(composerHeight || 0)),
  ));
}

function mobileCompactionEventAction(evt) {
  return String(evt?.action || evt?.name || evt?.toolName || evt?.extra?.action || evt?.extra?.toolName || '').trim().toLowerCase();
}

function mobileCompactionStatusFromText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/^(?:context|thread) compacted\b/.test(text)) return 'compacted';
  if (/^(?:context|thread) compaction (?:failed|error)\b/.test(text)) return 'failed';
  if (/^(?:context|thread) compaction skipped\b/.test(text)) return 'skipped';
  if (/^(?:compacting context|compacting (?:the )?thread|preparing context compaction)\b/.test(text)) return 'compacting';
  return '';
}

export function canRecoverMobileStreamingTurn(turn, clientRequestId) {
  if (turn?.streaming !== true) return false;
  const expected = String(clientRequestId || '').trim();
  const owned = String(turn._clientRequestId || '').trim();
  return !expected || !owned || expected === owned || turn._pmAdmissionPending === true;
}

/**
 * Owns the mobile chat route renderer and its route-local orchestration.
 *
 * The page module supplies a lazy context snapshot so this extracted route
 * retains live access to the page's shared mobile services and caches.
 */
export function createMobileChatPageRenderer(resolveContext = () => ({})) {
  return async function renderChatPage(page, { navigate, sessionId = null, voiceRoomTranscript = false }) {
    let {
      ICONS,
      isMobileChatPinned,
      toggleMobileChatPin,
      refreshMobileDrawerSessions,
      MOBILE_CHAT_SESSION_ID,
      MOBILE_GATEWAY_STATUS,
      PM_CHAT_VOICE_ICON_SRC,
      PM_MOBILE_BROWSE_CACHE_TTL_MS,
      PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE,
      __pmChat,
      __pmRealtimeAgent,
      __pmVoice,
      _ackMobileAbort,
      _activeMobileThread,
      _adoptMobileActiveRunState,
      _appendMobileCompactionTrace,
      _appendMobileLiveTrace,
      _appendMobileProcess,
      _appendMobileUserProcess,
      _appendMobileVisionTrace,
      _appendMobileVisualStreamToken,
      _applyMobileBackgroundSpawnStatus,
      _applyMobileMainPlanProgress,
      _applyMobileToolActivity,
      _applyVoiceInterruptionToMobileChat,
      _attachMobilePromptVariantsToUserMessage,
      _attachVoiceAgentProcessEntriesToMobileTurn,
      _awaitMobileRealtimeCameraOperation,
      _buildMobileFileContextNote,
      _buildMobileSideChatBoundaryMessage,
      _cleanVoiceSpeechText,
      _clearMobileActiveRun,
      _clearMobileBackgroundSpawnDockForSession,
      _clearMobileDraftSessionState,
      _clearMobileLiveRunForSession,
      _clearMobileToolProgress,
      _clearMobileVisualStreamTimer,
      _clearRecoveredMobileChatError,
      _cloneMobileMessageForBranch,
      _closeMobileTraceThoughts,
      _coalesceMobileChatError,
      _collectMediaFromToolEvent,
      _commitMobileTranscriptCache,
      _completeMobileBackgroundSpawnLane,
      _dedupeMobileUserTurns,
      _ensureDurableMobileVoiceSession,
      _ensureMobilePromptVariantsForEdit,
      _ensureMobileQuestionController,
      _exitMobileVoiceRoomForFreshChat,
      _filterMobileProcessEntriesForActiveRun,
      _findLatestAssistantTurn,
      _findMobileCompletedTurn,
      _findMobileExpectedAbortTurn,
      _findMobileRecoverableAssistantTurn,
      _findMobileVoiceWorkerHandoffByText,
      _finishMobileVisualStreamText,
      _flushMobilePendingThinkingBurst,
      _flushMobileRealtimeAgentPendingImages,
      _flushMobileTraceThoughtProbe,
      _flushThreadRender,
      _formatBytes,
      _mobileVisionPreviewKey,
      _setMobileChatSteerContinuationTurn,
      _generateMobileSideChatId,
      _getMobilePromptVariantActiveIndex,
      _getMobileQueuedPrompts,
      _getMobileSideChatLinksForParent,
      _getPendingQuestionForSession,
      _handleMobileCleanThought,
      _handleMobileEmailComposerAction,
      _handleMobileReasoningSummaryDelta,
      _handleMobileThinkingDelta,
      _hydrateMobileBackgroundSpawnLane,
      _installMobileApprovalBridge,
      _installMobileCameraPinchZoom,
      _installMobileTimestampReveal,
      _isIosSafariBrowser,
      _isMobileAssistantMessage,
      _isMobileChatSessionVisibleToUser,
      _isMobileGoalStartAcknowledgementText,
      _isMobileHiddenTranscriptMessage,
      _isMobileRealtimeAgentMode,
      _isMobileReasoningSummaryTraceEntry,
      _isMobileRuntimeAbortEvent,
      _isMobileTransientReasoningTraceEntry,
      _isMobileUserVisibleReasoningTraceEntry,
      _isMobileVoiceAgentWorkerHandoff,
      _loadDurableMobileVoiceRoom,
      _loadMobileNewChatGlance,
      _loadMobileSideChatLinks,
      _loadMobileThreadCache,
      _makeMobileSideChatTitle,
      _makeMobileUserMessage,
      _mapServerHistoryToMobile,
      _markMobileSessionRunning,
      _maybeFlushMobileThinkingBeforeEvent,
      _mergeMobileLiveTraceIntoProcess,
      _mergeMobileMediaIntoMessage,
      _mergeMobileProcessEntries,
      _mergeMobileProductCarouselIntoMessage,
      _mergeMobileRichArtifacts,
      _mergeMobileSessionThreadWithLocal,
      _mergeMobileUserTurnDetails,
      _mergeMobileWorkflowTraceFromProcessEntries,
      _mobileAssistantHasVisibleAnswer,
      _mobileAssistantWorkStartedAt,
      _mobileBackgroundSpawnId,
      _mobileBackgroundSpawnIdFromSessionId,
      _mobileBackgroundSpawnLanes,
      _mobileBackgroundSpawnWorkRecord,
      _mobileChatRendererInvoke,
      _mobileChatScrollSnapshot,
      _mobileChatScrollTarget,
      _mobileHistoryForServer,
      _mobileHistoryHasCompletedTurnSince,
      _mobileHistoryHasGatewayRestartContinuity,
      _mobileHistoryHasProtectedLocalContinuity,
      _mobileHistoryPageIsPartial,
      _mobileMediaKind,
      _mobileMediaUrl,
      _mobileMessageCopyText,
      _mobileCopyPlain,
      _mobileQuestionRememberDraft,
      _mobileRealtimeAgentDisableAlwaysListening,
      _mobileRealtimeProviderLabel,
      _mobileSideThreadNearBottom,
      _mobileStreamTargetTurn,
      _mobileTimelineEntries,
      _mobileToolLabel,
      _mobileToolResultLabel,
      _mobileUserTurnsRepresentSameSend,
      _moveMobileWorkflowBubbleBeforeTool,
      _newMobileClientRequestId,
      _normalizeMobileFile,
      _normalizeMobileProcessEntry,
      _normalizeMobileQuestion,
      _normalizeMobileRecoveredTraceEntry,
      _nowTime,
      _outputProviderForMode,
      _patchLatestMobileStreamingMessage,
      _patchMobileThreadMessage,
      _persistMobileThreadSnapshot,
      _pmClearActiveSlashCommand,
      _pmClearSelectedComposerSkills,
      _pmClearSkillExclusions,
      _pmEnsureSkillTriggerCacheLoaded,
      _pmGetComposerValue,
      _pmGetExcludedSkillIds,
      _pmHandleSlashInput,
      _pmHideSkillTriggerPill,
      _pmHideSlashPopover,
      _pmNormalizeSelectedComposerSkillRefs,
      _pmNormalizeSelectedSkillIds,
      _pmRefreshSlashChrome,
      _pmRenderSkillTriggerPill,
      _pmRenderSlashPopover,
      _pmReplaceSkillComposerWithSelection,
      _pmSelectSlashCommand,
      _pmShowSkillReferencePopover,
      _pmSkillCacheReady,
      setPmSkillCacheReady,
      _pmSkillComposerState,
      _pmSkillComposerSuggestions,
      _pmSlashCommandSuggestions,
      _pmUpdateComposerRichPreview,
      _pushMobileBackgroundSpawnEvent,
      _pushMobileStreamProcessEntry,
      _readMobileActiveRun,
      _readMobileLastChatContext,
      _readMobileLastChatSession,
      _reconcileMobileBackgroundAgentSideThread,
      _reconcileMobilePendingApprovals,
      _recordMobileChatError,
      _recoverMobileBackgroundSpawnDock,
      _refreshMobileChatPushButton,
      _reindexMobileThread,
      _rememberMobileActiveRun,
      _rememberMobileCompletedAssistantTurn,
      _rememberMobileLastChatSession,
      _rememberMobileSessionGoal,
      _renderChatAttachmentPreviews,
      _renderChatMessageHtml,
      _renderMobileAgentChatBubble,
      _renderMobileBackgroundSpawnDock,
      _renderMobileGoalPill,
      _renderMobileMainPlanDock,
      _renderMobileQueuedPromptsPanel,
      _renderMobileToolProgressDock,
      _renderThread,
      _requestMobileVoiceMicFromGesture,
      _restoreMobileChatScroll,
      _restoreMobileVoiceWorkgroupsForSession,
      _safeJsonPreview,
      _sanitizeMobileAttachmentPreviewForServer,
      _saveActiveMobilePromptVariant,
      _saveMobileLastChatContext,
      _saveMobileSideChatLinks,
      _saveMobileThreadCache,
      _scheduleMobileStreamingPatch,
      _scheduleMobileThreadCacheSave,
      _scheduleThreadRender,
      _scrollChat,
      _sendMobileRealtimeAgentCameraSnapshot,
      _sendMobileRealtimeAgentCreateResponseFlag,
      _setMobileLiveProgressNarration,
      _setMobileRealtimeCameraRuntime,
      _setMobileToolProgress,
      _settleMobileChatSteerWorkflow,
      _shouldRouteMobileTokenToLiveTrace,
      _stageMobileRealtimeAgentImage,
      _startMobileNewChat,
      _startMobileRealtimeLiveCameraVision,
      _stopMobileRealtimeAgentContextRefreshLoop,
      _stopMobileRealtimeLiveCameraVision,
      _stripMobileInternalUploadContext,
      _submitMobileQuestionFromComposer,
      _summarizeMobileXaiVisionImages,
      _syncMobileWorkTimer,
      _toggleMobileChatPushNotifications,
      _ttsSpeak,
      _ttsStop,
      _unlockVoiceAudio,
      _uploadMobileChatAttachments,
      _upsertMobilePendingApproval,
      _upsertMobileQuestion,
      _voiceDebug,
      _wireMobileChatEnhancements,
      _wireMobileProcessRunActions,
      applyMobileDraftModelRouteToSession,
      applyToolActivityEvent,
      attachMobileButtonHaptic,
      beginFinalResponse,
      bindMobileSessionTarget,
      captureKeyedScrollState,
      createMobileChatSession,
      createMobileChatSessionId,
      createMobileProject,
      createMobileProjectChatSession,
      ensureMobileChatStyles,
      escapeHtml,
      getActiveGatewayId,
      getGateway,
      getMobileSessionTarget,
      getPairingPayload,
      invalidateMobileChatSessionCache,
      invalidateMobileDrawerSessions,
      isCurrentGateway,
      gatewayDisplayName, loadGatewayCatalog,
      loadGatewayStatus,
      loadMobileBackgroundStatus,
      loadMobileBackgroundStatuses,
      loadMobileBackgroundStreamReplay,
      loadMobileChatRendererRuntime,
      loadMobileChatRunStatus,
      loadMobileChatSession,
      loadMobileChatStreamReplay,
      loadMobileCommandModels,
      loadMobileQuestions,
      loadMobileStopTargets,
      loadMobileWorkspaceFiles,
      loadToolActivityFeature,
      markMobileChatSessionRead,
      markMobileEditRerunReset,
      markMobileLifecycle,
      mergeSlashCommandSkillIds,
      mobileChatRendererRuntime,
      mobileChatRuntimeAdapter,
      mobileGatewayFetch,
      pinMobileGatewayFetch,
      mobileStreamRenderScheduler,
      mobileTimelineController,
      notifyMobileModelChanged,
      onGatewayCatalogChanged,
      parseTargetNamespacedId,
      persistBackgroundAgentWork,
      pmActiveSlashCommand,
      setPmActiveSlashCommand,
      pmHaptic,
      pmMobileBrowseCache,
      pmSelectedComposerSkillIds,
      pmSelectedComposerSkills,
      pmSkillComposerSelectionIndex,
      setPmSkillComposerSelectionIndex,
      pmSlashCommandSelectionIndex,
      setPmSlashCommandSelectionIndex,
      pmToast,
      presentChatError,
      probeGateway,
      receipts,
      setReceipts,
      reconcileMobileChatTurn,
      renderMobileContextChip, wireMobileContextWindow,
      renderMobileHeader,
      renderVoicePage,
      requestMobileUpdate,
      resolveMobileSessionGateway,
      restartMobileGateway,
      runMobileScreenshotCommand,
      sendMobileBackgroundSteer,
      setActiveGatewayId,
      setInnerHTMLPreservingVisuals,
      setMobileActiveGatewayTarget,
      setPendingGatewayPair,
      stopMobileMainChat,
      stopMobileRuntime,
      streamChat,
      targetNamespacedId,
      updateMobileChatSessionHistory,
      wireHeaderActions,
      wsEventBus,
    } = resolveContext() || {};
  // A remount (iOS refresh/bfcache) can leave an old history request in flight.
  // Session id is not ownership: a stale response must not repaint this page.
  const mobilePageInstanceToken = `mobile_page_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let mobilePageDisposed = false;
  __pmChat.mobilePageInstanceToken = mobilePageInstanceToken;
  const hydratedMobileChatRendererRuntime = await loadMobileChatRendererRuntime();
  if (
    !hydratedMobileChatRendererRuntime
    || typeof hydratedMobileChatRendererRuntime.createMobileStreamReceiptLedger !== 'function'
    || typeof hydratedMobileChatRendererRuntime._renderChatMessageHtml !== 'function'
  ) {
    throw new Error('Mobile chat renderer runtime contract mismatch.');
  }
  // The context snapshot is captured before the lazy renderer finishes loading.
  // Always bind renderer-owned methods from the hydrated runtime itself so an
  // iOS bfcache restore cannot leave this page using stale or null references.
  mobileChatRendererRuntime = hydratedMobileChatRendererRuntime;
  _renderChatMessageHtml = hydratedMobileChatRendererRuntime._renderChatMessageHtml;
  receipts = hydratedMobileChatRendererRuntime.createMobileStreamReceiptLedger();
  setReceipts(receipts);
  await _ensureMobileQuestionController();
  ensureMobileChatStyles();
  _installMobileApprovalBridge();
  // Chat recovery needs the same tool/result renderer as live streaming. Kick
  // off the optional chunk before history hydration so the first recovered
  // paint normally arrives already coalesced; the ready bridge above handles
  // the remaining cold-cache race.
  void loadToolActivityFeature().catch(() => {});
  // Composer picker state belongs to the mounted page. Resetting the active
  // slash command prevents a prior route's command chip from suppressing the
  // first `$` skill picker on the next mobile chat.
  pmActiveSlashCommand = null;
  setPmActiveSlashCommand(pmActiveSlashCommand);
  pmSlashCommandSelectionIndex = 0;
  setPmSlashCommandSelectionIndex(pmSlashCommandSelectionIndex);
  pmSkillComposerSelectionIndex = 0;
  setPmSkillComposerSelectionIndex(pmSkillComposerSelectionIndex);
  // A bare mobile chat route reopens the last explicitly opened chat. The New
  // Chat button clears that remembered id, so only that action lands on the
  // unsaved mobile_default draft with starter cards.
  const rememberedSession = sessionId ? '' : _readMobileLastChatSession();
  const rememberedChatContext = _readMobileLastChatContext();
  const routedSession = String(sessionId || rememberedSession || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
  const routedTarget = parseTargetNamespacedId(routedSession);
  let requestedSession = String(routedTarget?.targetId || routedSession).trim() || MOBILE_CHAT_SESSION_ID;
  const boundTarget = getMobileSessionTarget(requestedSession);
  const currentGateway = loadGatewayCatalog().find((entry) => isCurrentGateway(entry));
  const preferredGatewayId = requestedSession === MOBILE_CHAT_SESSION_ID
    ? (currentGateway?.gatewayId || rememberedChatContext.gatewayId || getActiveGatewayId())
    : (rememberedChatContext.gatewayId || currentGateway?.gatewayId || getActiveGatewayId());
  const gatewayTarget = resolveMobileSessionGateway(requestedSession, {
    // A fresh chat belongs to this PWA's gateway. Remembered context is still
    // preferred for an existing session so a reload does not silently move a
    // remote chat onto the phone's current gateway after a restart.
    pendingGatewayId: routedTarget?.gatewayId
      || boundTarget?.gatewayId
      || preferredGatewayId,
    fallbackToCurrentGateway: requestedSession !== MOBILE_CHAT_SESSION_ID && !routedTarget?.gatewayId,
  });
  if (routedTarget?.gatewayId && requestedSession !== MOBILE_CHAT_SESSION_ID) {
    bindMobileSessionTarget(requestedSession, routedTarget.gatewayId, { started: true });
  } else if (requestedSession !== MOBILE_CHAT_SESSION_ID && gatewayTarget?.gatewayId && !boundTarget?.gatewayId) {
    bindMobileSessionTarget(requestedSession, gatewayTarget.gatewayId, { started: true });
  }
  setMobileActiveGatewayTarget(gatewayTarget);
  try {
    window.__pmMobileComposerPlaceholder = requestedSession === MOBILE_CHAT_SESSION_ID
      ? 'Send Prometheus a message'
      : `Work on ${gatewayTarget?.name || 'this computer'}`;
  } catch {}
  try { window.__pmMobileActiveSessionGateway = gatewayTarget?.gatewayId || ''; } catch {}
  // A gateway paired before direct execution was enabled can still have a
  // cached read-only descriptor in localStorage. Refresh remote capability
  // metadata before the first history request; otherwise the loader rejects
  // the chat before the send path gets a chance to probe the target.
  const gatewayExecutionRefresh = gatewayTarget
    && !isCurrentGateway(gatewayTarget)
    && gatewayTarget.execution?.enabled !== true
    ? probeGateway(gatewayTarget).then((freshGateway) => {
      if (freshGateway) {
        setMobileActiveGatewayTarget(freshGateway);
        try { window.__pmMobileActiveSessionGateway = freshGateway.gatewayId || ''; } catch {}
      }
      return freshGateway;
    }).catch(() => gatewayTarget)
    : Promise.resolve(gatewayTarget);
  const isVoiceRoomTranscript = voiceRoomTranscript === true && requestedSession.startsWith('voice_room_');
  const isCurrentMobilePage = () => !mobilePageDisposed
    && __pmChat.mobilePageInstanceToken === mobilePageInstanceToken
    && __pmChat.activeSessionId === requestedSession;
  if (requestedSession !== MOBILE_CHAT_SESSION_ID) _rememberMobileLastChatSession(requestedSession);
  __pmChat.activeSessionId = requestedSession;
  window.syncWsStreamFocus?.();
  if (requestedSession === MOBILE_CHAT_SESSION_ID) {
    _clearMobileDraftSessionState();
  }
  if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
  _activeMobileThread();
  const releaseActiveChatRuntime = mobileChatRuntimeAdapter.mount(requestedSession);

  // These values are used by the initial new-chat template below. Keep their
  // declarations before page.innerHTML is evaluated; otherwise the template
  // touches targetProjectLabel while its let binding is still in the TDZ.
  let pendingGatewayId = gatewayTarget?.gatewayId || getActiveGatewayId();
  // A plain New chat is always a regular chat (same as desktop). Existing chats
  // restore their project when they load; projects are picked explicitly.
  let targetProjectId = '';
  let targetProjectLabel = '';
  let targetWorkspaceLabel = gatewayTarget?.workspaceName || '';
  let nativeTargetPicker = null;
  let nativeProjectPicker = null;
  let nativeProjectPickerOptions = [
    { value: '', label: 'Chat', selected: !targetProjectId },
    { value: '__pm_new_project__', label: 'New project…' },
    ...(targetProjectId ? [{ value: targetProjectId, label: targetProjectLabel || 'Current project', selected: true }] : []),
  ];

  let targetPopover = null;
  let closeTargetPopover = () => {};

  // Protected-entry "Add secret" host: stack it directly above the topmost
  // visible bottom control (context dock rows, else launcher, else composer)
  // so it never sits under the dock's invisible native <select> pickers.
  function syncAddSecretHostPlacement() {
    if (mobilePageDisposed) return;
    const host = page?.querySelector?.('.sa-add-secret-host-mobile');
    if (!host) return;
    const visibleTop = (el) => {
      if (!el || el.getAttribute?.('aria-hidden') === 'true') return null;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return null;
      const r = el.getBoundingClientRect?.();
      return r && r.height > 0 ? r.top : null;
    };
    const tops = [
      visibleTop(page.querySelector('#pm-new-chat-context-dock')),
      visibleTop(page.querySelector('#pm-chat-mode-launcher')),
      form && !form.classList.contains('pm-composer-mode-hidden') ? visibleTop(form) : null,
    ].filter((v) => typeof v === 'number');
    if (!tops.length) return;
    const viewport = window.visualViewport;
    const viewportBottom = Number(viewport?.offsetTop || 0) + Number(viewport?.height || window.innerHeight || 0);
    if (!viewportBottom) return;
    host.style.setProperty('--sa-add-secret-bottom', `${Math.max(8, Math.round(viewportBottom - Math.min(...tops) + 6))}px`);
  }

  function syncContextDockToComposer() {
    queueMicrotask(syncAddSecretHostPlacement);
    if (!contextDock || !form) return;
    // Lock the dock above whichever bottom control is actually showing: the
    // voice/keyboard launcher while the composer is collapsed, the composer
    // once it is open. The collapsed composer keeps a stale (often taller)
    // rect, which pushed the dock away from the launcher buttons.
    const launcher = page?.querySelector?.('#pm-chat-mode-launcher');
    const launcherVisible = !!launcher
      && launcher.getAttribute('aria-hidden') !== 'true'
      && form.classList.contains('pm-composer-mode-hidden');
    const anchorEl = launcherVisible ? launcher : form;
    const rect = anchorEl.getBoundingClientRect?.();
    if (!rect || !rect.height) return;
    const keyboardOpen = _pmKbApp?.classList?.contains('pm-keyboard-open')
      || document.body?.classList?.contains('pm-keyboard-open');
    if (!keyboardOpen) {
      // Anchor to the composer's actual screen position. iOS can leave the
      // resolved `bottom` value at the keyboard offset for several frames
      // after dismissal, which previously let the dock slide behind it.
      const layoutHeight = Math.max(
        Number(window.innerHeight || 0),
        Number(document.documentElement?.clientHeight || 0),
      );
      if (layoutHeight) {
        contextDock.style.setProperty(
          '--pm-context-dock-bottom',
          `${Math.max(8, Math.round(layoutHeight - Number(rect.top || 0) + 8))}px`,
        );
        return;
      }
    }
    const viewport = window.visualViewport;
    const viewportBottom = Number(viewport?.offsetTop || 0)
      + Number(viewport?.height || window.innerHeight || 0);
    if (!viewportBottom) return;
    const bottom = Math.max(8, Math.round(viewportBottom - Number(rect.top || 0) + 8));
    contextDock.style.setProperty('--pm-context-dock-bottom', `${bottom}px`);
  }

  function reanchorContextDockAfterLayout() {
    [0, 80, 180, 360, 700].forEach((delay) => {
      window.setTimeout(() => requestAnimationFrame(() => syncContextDockToComposer()), delay);
    });
  }

  const closeMenu = () => {
    const pop = document.getElementById('pm-chat-settings-popover');
    const overlay = document.getElementById('pm-chat-settings-popover-overlay');
    if (overlay) overlay.remove();
    if (pop) pop.remove();
  };

  const openSettingsMenu = () => {
    const existingPop = document.getElementById('pm-chat-settings-popover');
    const existingOverlay = document.getElementById('pm-chat-settings-popover-overlay');
    if (existingPop) existingPop.remove();
    if (existingOverlay) existingOverlay.remove();

    const overlay = document.createElement('button');
    overlay.type = 'button';
    overlay.id = 'pm-chat-settings-popover-overlay';
    overlay.className = 'pm-chat-settings-popover-overlay';
    overlay.addEventListener('click', () => closeMenu(), { passive: true });
    overlay.addEventListener('touchstart', () => closeMenu(), { passive: true });

    const pop = document.createElement('div');
    pop.id = 'pm-chat-settings-popover';
    pop.className = 'pm-chat-settings-popover';
    pop.setAttribute('aria-label', 'Chat settings menu');
    const activeChatSessionId = String(window.__pmChat?.activeSessionId || '').trim();
    const activeChatPinned = activeChatSessionId ? isMobileChatPinned(activeChatSessionId) : false;
    pop.innerHTML = `
      <button class="pm-chat-settings-menu-item" id="pm-chat-settings-notifications" type="button" data-action="notifications" aria-pressed="false"><span class="pm-chat-settings-menu-icon" aria-hidden="true">${ICONS.bell}</span><span class="pm-chat-settings-menu-label">Notifications</span><span class="pm-chat-settings-menu-status" id="pm-chat-settings-notifications-status" aria-hidden="true" hidden>${ICONS.check}</span></button>
      <button class="pm-chat-settings-menu-item" id="pm-chat-settings-pin" type="button" data-action="pin" aria-pressed="${activeChatPinned ? 'true' : 'false'}"><span class="pm-chat-settings-menu-icon" aria-hidden="true">${ICONS.pin}</span><span class="pm-chat-settings-menu-label">${activeChatPinned ? 'Unpin from top' : 'Pin to top'}</span></button>
      <button class="pm-chat-settings-menu-item" id="pm-chat-settings-sources" type="button" data-action="sources"><span class="pm-chat-settings-menu-icon" aria-hidden="true">${ICONS.layers}</span><span class="pm-chat-settings-menu-label">Sources</span></button>
      <button class="pm-chat-settings-menu-item" id="pm-chat-settings-permissions" type="button" data-action="permissions"><span class="pm-chat-settings-menu-icon" aria-hidden="true">${ICONS.shield}</span><span class="pm-chat-settings-menu-label">Permissions</span></button>
      <button class="pm-chat-settings-menu-item" id="pm-chat-settings-connections" type="button" data-action="connections"><span class="pm-chat-settings-menu-icon" aria-hidden="true">${ICONS.monitor}</span><span class="pm-chat-settings-menu-label">Connections</span></button>
      <button class="pm-chat-settings-menu-item" id="pm-chat-settings-open" type="button" data-action="settings"><span class="pm-chat-settings-menu-icon" aria-hidden="true">${ICONS.gear}</span><span class="pm-chat-settings-menu-label">Settings</span></button>
    `;

    const openSettings = (tab = '') => {
      closeMenu();
      const target = tab ? `#mobile/settings/${encodeURIComponent(tab)}` : '#mobile/settings';
      if (typeof page.openSettings === 'function' && !tab) page.openSettings();
      else if (typeof window.pmOpenSettings === 'function') {
        const opened = window.pmOpenSettings(tab || undefined);
        if (!opened) navigate?.(target);
      }
      else if (typeof window.openSettings === 'function') window.openSettings(tab || undefined);
      else navigate?.(target);
    };

    pop.querySelector('#pm-chat-settings-permissions')?.addEventListener('click', () => {
      closeMenu();
      requestAnimationFrame(() => openSettings('security'));
    }, { passive: true });

    pop.querySelector('#pm-chat-settings-open')?.addEventListener('click', () => {
      closeMenu();
      requestAnimationFrame(() => openSettings());
    }, { passive: true });

    pop.querySelector('#pm-chat-settings-connections')?.addEventListener('click', () => {
      closeMenu();
      requestAnimationFrame(() => navigate?.('#mobile/gateways'));
    }, { passive: true });

    pop.querySelector('#pm-chat-settings-notifications')?.addEventListener('click', () => {
      closeMenu();
      requestAnimationFrame(() => {
        _toggleMobileChatPushNotifications().catch(() => {});
      });
    }, { passive: true });

    pop.querySelector('#pm-chat-settings-pin')?.addEventListener('click', async () => {
      if (!activeChatSessionId) {
        closeMenu();
        pmToast('No active chat to pin', 'error');
        return;
      }
      const pinButton = pop.querySelector('#pm-chat-settings-pin');
      if (pinButton) pinButton.disabled = true;
      try {
        const nowPinned = await toggleMobileChatPin(activeChatSessionId);
        closeMenu();
        invalidateMobileDrawerSessions();
        refreshMobileDrawerSessions({ force: true }).catch(() => {});
        pmToast(nowPinned ? 'Chat pinned to top' : 'Chat unpinned', 'success');
      } catch (err) {
        if (pinButton) pinButton.disabled = false;
        pmToast(err?.message || 'Could not update pin', 'error');
      }
    }, { passive: true });

    pop.querySelector('#pm-chat-settings-sources')?.addEventListener('click', async () => {
      closeMenu();
      const dialog = page.querySelector('dialog.pm-chat-sources');
      try {
        const { openMobileSourcesPanel } = await import('./mobile-sources-panel.js');
        if (!dialog?.isConnected || __pmChat.activeSessionId !== requestedSession) return;
        openMobileSourcesPanel(dialog, {
          sid: requestedSession, request: pinMobileGatewayFetch(currentChatGateway()?.gatewayId),
          session: () => ({ history: __pmChat.threads[requestedSession] || [], projectId: targetProjectId, projectName: targetProjectLabel, title: page.querySelector('.pm-header-title')?.textContent }),
          openRun: (id) => { if (!_mobileBackgroundAgentDetailRecord(id)) return false; openMobileBackgroundAgentDetail(id); return true; },
          navigate, report: pmToast,
          openFile: (path, name, kind) => window.__pmCanvasSheet.open({ path, name, kind,
            src: _mobileMediaUrl({ path }, 'inline'), download: _mobileMediaUrl({ path }, 'download') }),
          onClose: () => page.querySelector('.pm-header [data-action="settings"]')?.focus({ preventScroll: true }),
        });
      } catch (error) { pmToast(error?.message || 'Could not open Sources', 'error'); }
    });

    document.body.appendChild(overlay);
    document.body.appendChild(pop);
    _refreshMobileChatPushButton().catch(() => {});
  };

  const header = renderMobileHeader({
    title: requestedSession === MOBILE_CHAT_SESSION_ID ? 'New Chat' : 'Chat',
    online: true,
    showModelBadge: false,
    hideTitle: true,
    hideBrand: true,
    rightActions: `<button class="pm-icon-btn" data-action="new-chat" aria-label="New chat">${ICONS.compose}</button>`,
  });
  page.innerHTML = `
    ${header}
    ${renderMobileContextChip()}
    <div class="pm-body pm-chat-body" id="pm-chat-body">
      <div class="pm-chat-thread" id="pm-chat-thread"></div>
    </div>
    <button type="button" class="pm-scroll-latest" id="pm-scroll-latest" hidden aria-label="Jump to latest message">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9.5 12 15l5.5-5.5" /></svg>
    </button>
    <div class="pm-mobile-queued-prompts" id="pm-mobile-queue-stack" hidden>
      <div id="pm-mobile-durable-queue" hidden></div>
      <div id="pm-mobile-queued-prompts" hidden></div>
    </div>
    <div class="pm-tool-progress-dock" id="pm-tool-progress-dock" hidden aria-live="polite"></div>
    <div class="pm-mobile-runtime-pills" id="pm-mobile-runtime-pills">
      <div class="pm-main-plan-dock" id="pm-main-plan-dock" hidden></div>
      <div class="pm-background-spawn-dock" id="pm-background-spawn-dock" hidden></div>
      <div class="pm-mobile-goal-strip" id="pm-mobile-goal-strip" hidden></div>
    </div>
    <dialog id="pm-chat-sources" class="pm-chat-sources" aria-label="Sources"></dialog>
    ${requestedSession === MOBILE_CHAT_SESSION_ID ? `
      <div class="pm-new-chat-context-dock" id="pm-new-chat-context-dock" aria-label="New chat direction">
        <button type="button" class="pm-new-chat-context-row" id="pm-chat-target-chip" aria-label="Current gateway target" aria-expanded="false">
          <span class="pm-new-chat-context-icon" aria-hidden="true">${ICONS.monitor}</span>
          <span class="pm-new-chat-context-value"><strong>${escapeHtml(gatewayTarget?.name || 'Gateway unavailable')}</strong></span>
          <span class="pm-new-chat-context-chevron" aria-hidden="true">${ICONS.chev}</span>
        </button>
        <button type="button" class="pm-new-chat-context-row" id="pm-new-chat-project" aria-label="Current directed chat" aria-expanded="false">
          <span class="pm-new-chat-context-icon" aria-hidden="true">${ICONS.folder}</span>
          <span class="pm-new-chat-context-value"><strong>${escapeHtml(targetProjectLabel || 'Chat')}</strong><small>Directed chat</small></span>
          <span class="pm-new-chat-context-chevron" aria-hidden="true">${ICONS.chev}</span>
        </button>
      </div>
    ` : ''}
    <div class="pm-chat-connection-status" id="pm-chat-connection-status" hidden aria-live="polite">
      <span class="pm-chat-connection-spinner" aria-hidden="true"><svg viewBox="0 0 16 16" focusable="false"><circle class="pm-conn-track" cx="8" cy="8" r="7"/><circle class="pm-conn-fill" cx="8" cy="8" r="7"/><circle class="pm-conn-arc" cx="8" cy="8" r="7"/><path class="pm-conn-check" d="M4.8 8.3l2.2 2.2 4.2-4.6"/></svg></span>
      <span class="pm-chat-connection-text">Reconnecting to Prometheus</span>
    </div>
    ${isVoiceRoomTranscript ? `
      <div class="pm-voice-room-transcript-toolbar">
        <span>${ICONS.micSmall} Voice Room is still listening</span>
        <button type="button" id="pm-voice-room-return" aria-label="Return to Voice Room">Return to voice</button>
      </div>
    ` : ''}
    ${!isVoiceRoomTranscript ? `
      <div class="pm-chat-mode-launcher" id="pm-chat-mode-launcher" role="group" aria-label="Choose chat input">
        <button type="button" class="pm-chat-mode-button pm-chat-mode-button--voice" data-pm-chat-mode="voice" id="pm-chat-mode-voice" aria-label="Start voice mode">
          ${ICONS.micSmall}<span class="pm-chat-mode-button-label">Voice mode</span>
        </button>
        <button type="button" class="pm-chat-mode-button pm-chat-mode-button--keyboard" data-pm-chat-mode="keyboard" id="pm-chat-mode-keyboard" aria-label="Open keyboard composer">
          ${ICONS.keyboard}<span class="pm-chat-mode-button-label">Keyboard composer</span>
        </button>
      </div>
    ` : ''}
    <form class="pm-composer${isVoiceRoomTranscript ? ' pm-voice-room-transcript-composer' : ''}${!isVoiceRoomTranscript ? ' pm-composer-mode-hidden' : ''}" id="pm-composer" aria-hidden="true" inert>
      <span class="pm-glass-lens" aria-hidden="true"></span>
      <span class="pm-glass-border" aria-hidden="true"></span>
      <div class="pm-mobile-question-popover" id="pm-mobile-question-popover" hidden></div>
      <div class="pm-chat-slash-popover" id="pm-chat-slash-popover" hidden></div>
      <div class="pm-skill-trigger-pill" id="pm-skill-trigger-pill" hidden aria-live="polite"></div>
      <div class="pm-attach-tray" id="pm-attach-tray" hidden></div>
      <button type="button" class="pm-command-chip" id="pm-chat-command-chip" hidden aria-label="Clear slash command">
        <span class="pm-command-chip-token"></span>
        <span class="pm-command-chip-clear" aria-hidden="true">&times;</span>
      </button>
      <div class="pm-composer-row">
        <button type="button" class="pm-icon-btn pm-attach-native-btn" id="pm-attach-btn" aria-label="Attach files">
          ${ICONS.paperclip}
        </button>
        <pm-chat-access></pm-chat-access>
        <input id="pm-file-input" class="pm-native-file-input" type="file" multiple accept="image/*,video/*,.mp4,.mov,.m4v,.webm,.avi,.mkv,.txt,.md,.json,.csv,.tsv,.log,.xml,.html,.css,.js,.ts,.tsx,.jsx,.py,.yaml,.yml,application/pdf" />
        <input id="pm-photo-input" class="pm-native-file-input" type="file" multiple accept="image/*" />
        <div class="pm-composer-input-wrap" id="pm-composer-input-wrap">
          <div class="pm-composer-rich-preview" id="pm-composer-rich-preview" aria-hidden="true" hidden></div>
          <textarea class="pm-composer-input" id="pm-composer-input" rows="1" placeholder="${escapeHtml(requestedSession === MOBILE_CHAT_SESSION_ID ? 'Send Prometheus a message' : `Work on ${gatewayTarget?.name || 'this computer'}`)}" aria-label="Message" autocomplete="off" autocapitalize="sentences" enterkeyhint="enter"></textarea>
        </div>
        <button type="button" class="pm-model-badge pm-composer-model-badge" aria-live="polite" aria-label="Current model — tap for reasoning, hold to switch model">
          <img class="pm-composer-model-logo" alt="" hidden>
          <span class="pm-model-badge-label">${escapeHtml(window.__pmModelBadgeLabel || 'Model')}</span>
          <span class="pm-model-speed-icon" aria-label="Fast mode" title="Fast mode" ${window.__pmModelBadgeFast ? '' : 'hidden'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.4 2 4.5 13h6.7L10.6 22l8.9-11h-6.7L13.4 2Z"/></svg></span>
        </button>
        <button type="button" class="pm-icon-btn" id="pm-chat-mic-btn" aria-label="Voice input">${ICONS.micSmall}</button>
        <button type="submit" class="pm-send" id="pm-send-btn" aria-label="Send">${ICONS.send}</button>
      </div>
      <div class="pm-chat-voice-shell" id="pm-chat-voice-shell" hidden>
        <button type="button" class="pm-chat-voice-camera" id="pm-chat-voice-camera" aria-label="Attach realtime camera or photos">${ICONS.paperclip}</button>
        <button type="button" class="pm-chat-voice-close" id="pm-chat-voice-close" aria-label="Exit voice mode">&times;</button>
        <div class="pm-chat-voice-inline" id="pm-chat-voice-inline" hidden></div>
      </div>
      <div class="pm-attach-sheet" id="pm-attach-sheet" hidden>
        <div class="pm-attach-sheet-scrim" id="pm-attach-sheet-scrim"></div>
        <section class="pm-attach-sheet-panel" aria-label="Attach">
          <span class="pm-attach-goo" aria-hidden="true"></span>
          <button type="button" class="pm-attach-sheet-action pm-attach-sheet-action--files" data-pm-attach-action="files-photos" aria-label="Files and photos">
            <span>${ICONS.image}</span>
            <strong class="pm-attach-sheet-action-label">Files and photos</strong>
          </button>
          <button type="button" class="pm-attach-sheet-action pm-attach-sheet-action--camera" data-pm-attach-action="camera" aria-label="Camera">
            <span>${ICONS.camera || ICONS.image}</span>
            <strong class="pm-attach-sheet-action-label">Camera</strong>
          </button>
        </section>
      </div>
    </form>
    <div class="pm-camera-capture" id="pm-camera-capture" hidden>
      <video class="pm-camera-video" id="pm-camera-video" autoplay muted playsinline></video>
      <div class="pm-camera-status" id="pm-camera-status">Opening camera...</div>
      <div class="pm-camera-record-timer" id="pm-camera-record-timer" hidden>0.0s</div>
      <div class="pm-camera-controls">
        <button type="button" class="pm-camera-icon pm-camera-close" id="pm-camera-close" aria-label="Close camera">${ICONS.x}</button>
        <button type="button" class="pm-camera-shutter pm-camera-wave-shutter" id="pm-camera-shutter" aria-label="Capture image">
          <span class="pm-camera-wave-ambient" aria-hidden="true"></span>
          <span class="pm-camera-wave-line" aria-hidden="true"></span>
          <canvas class="pm-camera-strands-orb-canvas" id="pm-camera-strands-orb-canvas" aria-hidden="true"></canvas>
          <span class="pm-camera-glass-glint" aria-hidden="true"></span>
          <span class="pm-camera-shutter-icon" aria-hidden="true"></span>
          <span class="pm-camera-voice-fallback" aria-hidden="true"></span>
          <span class="pm-camera-record-core" aria-hidden="true"></span>
        </button>
        <div class="pm-camera-more-wrap">
          <div class="pm-camera-more-menu" id="pm-camera-more-menu" role="group" aria-label="Camera options" hidden>
            <button type="button" class="pm-camera-icon pm-camera-more-action" id="pm-camera-flash" aria-label="Toggle flash" aria-pressed="false">${ICONS.flash}</button>
            <button type="button" class="pm-camera-icon pm-camera-more-action" id="pm-camera-flip" aria-label="Flip camera">${ICONS.refresh}</button>
            <button type="button" class="pm-camera-more-pair-action" id="pm-camera-pair-scan">Scan pairing QR</button>
          </div>
          <button type="button" class="pm-camera-icon pm-camera-more" id="pm-camera-more" aria-label="Camera options" aria-expanded="false">
            <span class="pm-camera-more-dots" aria-hidden="true">${ICONS.dots}</span>
            <span class="pm-camera-more-close" aria-hidden="true">${ICONS.x}</span>
          </button>
        </div>
      </div>
    </div>
    <div class="pm-mobile-side-sheet" id="pm-mobile-side-sheet" role="dialog" aria-modal="true" aria-label="Side chat" aria-hidden="true" inert>
      <div class="pm-mobile-side-scrim" id="pm-mobile-side-scrim"></div>
      <section class="pm-mobile-side-panel" id="pm-mobile-side-panel">
        <div class="pm-mobile-side-handle" id="pm-mobile-side-handle"></div>
        <header class="pm-mobile-side-header">
          <button type="button" class="pm-mobile-side-close" id="pm-mobile-side-close" aria-label="Close side chat">&times;</button>
          <div class="pm-mobile-side-title-wrap">
            <strong id="pm-mobile-side-title">Side Chat</strong>
            <span id="pm-mobile-side-subtitle">Prometheus · Mobile</span>
          </div>
        </header>
        <div class="pm-mobile-side-thread pm-chat-thread" id="pm-mobile-side-thread"></div>
        <div class="pm-mobile-side-plan" id="pm-mobile-side-plan" hidden></div>
        <form class="pm-composer pm-mobile-side-composer" id="pm-mobile-side-composer">
          <span class="pm-glass-lens" aria-hidden="true"></span>
          <span class="pm-glass-border" aria-hidden="true"></span>
          <div class="pm-attach-tray" id="pm-mobile-side-attach-tray" hidden></div>
          <div class="pm-composer-row">
            <button type="button" class="pm-icon-btn" id="pm-mobile-side-attach" aria-label="Attach files">${ICONS.paperclip}</button>
            <div class="pm-composer-input-wrap" id="pm-mobile-side-input-wrap">
              <textarea class="pm-composer-input" id="pm-mobile-side-input" rows="1" placeholder="Follow up" aria-label="Side chat message" autocomplete="off" autocapitalize="sentences" enterkeyhint="enter"></textarea>
            </div>
            <button type="button" class="pm-icon-btn" id="pm-mobile-side-mic" aria-label="Voice input">${ICONS.micSmall}</button>
            <button type="submit" class="pm-send" id="pm-mobile-side-send" aria-label="Send side chat">${ICONS.send}</button>
          </div>
        </form>
      </section>
    </div>
  `;
  wireHeaderActions(page, {
    onSettings: openSettingsMenu,
    onNewChat: () => _startMobileNewChat(navigate),
  });

  wireMobileContextWindow(page, { getSessionId: () => __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID });
  try {
    window.dispatchEvent(new CustomEvent('pm-mobile-session-changed', {
      detail: { sessionId: requestedSession, source: 'mobile-chat-route' },
    }));
  } catch {}
  setTimeout(() => { _prefetchBrowseRoot().catch(() => {}); }, 300);

  const body     = page.querySelector('#pm-chat-body');
  const threadEl = page.querySelector('#pm-chat-thread');
  const scrollLatestBtn = page.querySelector('#pm-scroll-latest');
  const form     = page.querySelector('#pm-composer');
  const questionHost = page.querySelector('#pm-mobile-question-popover');
  const connectionStatus = page.querySelector('#pm-chat-connection-status');
  const disposeTaskLive = !isVoiceRoomTranscript ? mountTaskLive(page, () => requestedSession, mobileGatewayFetch) : () => {};
  const toolProgressDock = page.querySelector('#pm-tool-progress-dock');
  const mainPlanDock = page.querySelector('#pm-main-plan-dock');
  const backgroundSpawnDock = page.querySelector('#pm-background-spawn-dock');
  const goalStrip = page.querySelector('#pm-mobile-goal-strip');
  let messageComposerEdit = null;
  const input    = page.querySelector('#pm-composer-input');
  const draftKeyFor = (session = requestedSession) => composerDraftKey('mobile', session, gatewayTarget?.gatewayId || '');
  let mobileManualCompactInstance = null;
  let durableQueue = null;
  if (input) input.value = readComposerDraft(draftKeyFor());
  let disposePlacement;
  // Protected access cards: same shared renderer as desktop. The dock stops
  // polling and wipes card inputs when this chat page leaves the DOM.
  {
    const secureAccessHost = document.createElement('div');
    secureAccessHost.className = 'sa-dock-mobile';
    (form?.parentElement || page).appendChild(secureAccessHost);
    const secureAccessSessionAtMount = String(requestedSession || '').trim();
    mountSecureAccessDock(secureAccessHost, {
      fetchJson: (path, opts = {}) => mobileGatewayFetch(path, opts),
      sessionId: secureAccessSessionAtMount,
      isSessionIdle: () => !__pmChat.activeRuns?.[requestedSession]?.busy && !_readMobileActiveRun(requestedSession),
      getSessionId: () => String(requestedSession || '').trim(),
      onResolved: createSecureAccessContinuation((text, meta) => {
        if (String(requestedSession || '').trim() !== meta.sessionId) return;
        return sendMessage(text);
      }),
    });
    // Composer paste guard (protected-plugin-entry.js). No standing Add secret button in chat:
    // protected entry opens only when the guard catches a key (or a connection asks for one).
    // Add secret for arbitrary keys lives in Settings > Saved access.
    const protectedInput = page.querySelector('#pm-composer-input');
    const protectedFetch = (path, opts = {}) => mobileGatewayFetch(path, opts);
    if (protectedInput) {
      // Entry lives in a sibling host, NOT the polled dock: refresh() replaceChildren would remove the button/form while typing.
      const addSecretHost = document.createElement('div');
      addSecretHost.className = 'sa-add-secret-host-mobile';
      secureAccessHost.insertAdjacentElement('beforebegin', addSecretHost);
      // Empty until the guard opens the protected card; CSS lifts the card above the composer/tab bar.
      installComposerSecretGuard(protectedInput, { fetchJson: protectedFetch, form, sendButton: page.querySelector('#pm-send-btn'), cardHost: addSecretHost });
      // Placement tracks the dock/launcher/composer; re-run on layout changes.
      disposePlacement = observeComposerPlacement(window, page, syncAddSecretHostPlacement);
    }
  }
  // One-shot handoff from other routes (e.g. Creative → Video "Plan with Prom").
  try {
    const handoff = sessionStorage.getItem('pm_mobile_prefill_chat');
    if (handoff && input) {
      sessionStorage.removeItem('pm_mobile_prefill_chat');
      clearMobileQueueDraftReceipt({ sessionId: requestedSession, gatewayId: gatewayTarget?.gatewayId });
      input.value = handoff;
      saveComposerDraft(draftKeyFor(), handoff);
    }
  } catch { /* storage unavailable */ }
  const sendBtn  = page.querySelector('#pm-send-btn');
  let composerSending = null;
  let stopTimer;
  const attachBtn = page.querySelector('#pm-attach-btn');
  const targetChip = page.querySelector('#pm-chat-target-chip');
  const projectChip = page.querySelector('#pm-new-chat-project');
  const contextDock = page.querySelector('#pm-new-chat-context-dock');
  // Live connected agent row (first row of the dock; hidden unless an agent is on).
  if (contextDock) mountMobileAgentRow(contextDock, { request: mobileGatewayFetch });
  else if (requestedSession) syncMobileAgentRequests(requestedSession, mobileGatewayFetch).catch(() => {});
  const micBtn = page.querySelector('#pm-chat-mic-btn');
  const modeLauncher = page.querySelector('#pm-chat-mode-launcher');
  const modeVoiceButton = page.querySelector('#pm-chat-mode-voice');
  const modeKeyboardButton = page.querySelector('#pm-chat-mode-keyboard');
  const chatVoiceShell = page.querySelector('#pm-chat-voice-shell');
  const chatVoiceClose = page.querySelector('#pm-chat-voice-close');
  const chatVoiceCamera = page.querySelector('#pm-chat-voice-camera');
  const chatVoiceHost = page.querySelector('#pm-chat-voice-inline');
  const fileInput = page.querySelector('#pm-file-input');
  const photoInput = page.querySelector('#pm-photo-input');
  const attachTray = page.querySelector('#pm-attach-tray');
  const attachSheet = page.querySelector('#pm-attach-sheet');
  const attachSheetScrim = page.querySelector('#pm-attach-sheet-scrim');
  const cameraCapture = page.querySelector('#pm-camera-capture');
  const cameraVideo = page.querySelector('#pm-camera-video');
  const cameraStatus = page.querySelector('#pm-camera-status');
  const cameraRecordTimer = page.querySelector('#pm-camera-record-timer');
  const cameraClose = page.querySelector('#pm-camera-close');
  const cameraFlip = page.querySelector('#pm-camera-flip');
  const cameraMore = page.querySelector('#pm-camera-more');
  const cameraMoreMenu = page.querySelector('#pm-camera-more-menu');
  const cameraFlash = page.querySelector('#pm-camera-flash');
  const cameraPairScan = page.querySelector('#pm-camera-pair-scan');
  const cameraShutter = page.querySelector('#pm-camera-shutter');
  const cameraOrbCanvas = page.querySelector('#pm-camera-strands-orb-canvas');
  let mobileCamera = null;
  const cameraPinchZoom = _installMobileCameraPinchZoom(cameraCapture, cameraVideo, () => mobileCamera?.getCameraStream()?.getVideoTracks?.()[0]);
  const commandChip = page.querySelector('#pm-chat-command-chip');
  page.querySelector('#pm-voice-room-return')?.addEventListener('click', () => {
    navigate?.(`#mobile/voice/${encodeURIComponent(requestedSession)}`);
  });
  const sideSheet = page.querySelector('#pm-mobile-side-sheet');
  const sidePanel = page.querySelector('#pm-mobile-side-panel');
  const sideThreadEl = page.querySelector('#pm-mobile-side-thread');
  const sideComposer = page.querySelector('#pm-mobile-side-composer');
  const sideInput = page.querySelector('#pm-mobile-side-input');
  const sideSendBtn = page.querySelector('#pm-mobile-side-send');
  const sideTitleEl = page.querySelector('#pm-mobile-side-title');
  const sideSubtitleEl = page.querySelector('#pm-mobile-side-subtitle');
  const sideCloseBtn = page.querySelector('#pm-mobile-side-close');
  const sideScrim = page.querySelector('#pm-mobile-side-scrim');
  const sideHandle = page.querySelector('#pm-mobile-side-handle');
  const sideAttachBtn = page.querySelector('#pm-mobile-side-attach');
  const sideMicBtn = page.querySelector('#pm-mobile-side-mic');
  const sideState = {
    link: null,
    thread: [],
    backgroundAgentId: '',
    backgroundTraceExpanded: null,
    backgroundTraceExpandedBySegment: {},
    busy: false,
    abort: null,
    sideThreadRendered: false,
  };
  // Composer sizing is invoked by startup bridges below. Keep its mutable
  // animation state initialized before any of those callbacks can run.
  let chatComposerSpaceRaf = 0;
  let chatComposerShiftAnimation = null;

  // Background work can emit token/thought/tool frames much faster than a
  // mobile DOM can safely reconcile. Keep reducing every frame into the
  // in-memory lane, but paint the dock and side thread on the same adaptive
  // cadence used by the main chat stream.
  const backgroundAgentRenderScheduler = createAdaptiveStreamScheduler({
    floorMs: 120,
    ceilingMs: 360,
    hiddenMs: 500,
    documentRef: document,
  });

  function scheduleMobileBackgroundAgentUiUpdate({ immediate = false } = {}) {
    const renderKey = `mobile:background-agent:${String(requestedSession || MOBILE_CHAT_SESSION_ID)}`;
    const render = () => {
      if (mobilePageDisposed) return;
      _renderMobileBackgroundSpawnDock(backgroundSpawnDock, requestedSession);
      // The dock is one shared surface for all background lanes. A different
      // lane may be the last frame that arms this coalesced render, so never
      // use that frame's id to suppress the currently open side lane.
      const detailIsTarget = !!sideState.backgroundAgentId;
      if (detailIsTarget) {
        if (immediate) flushSideRender();
        else scheduleSideRenderSoon();
      }
      updateChatComposerSpace();
    };
    if (immediate) backgroundAgentRenderScheduler.flush(renderKey, render);
    else backgroundAgentRenderScheduler.schedule(renderKey, render);
  }

  function currentChatGateway() {
    const bound = getMobileSessionTarget(requestedSession);
    return resolveMobileSessionGateway(requestedSession, {
      pendingGatewayId: bound?.gatewayId || pendingGatewayId,
      fallbackToCurrentGateway: requestedSession !== MOBILE_CHAT_SESSION_ID && !routedTarget?.gatewayId,
    });
  }

  function renderChatTargetChip() {
    const target = currentChatGateway();
    if (!targetChip) return target;
    const label = targetChip.querySelector('strong') || targetChip.appendChild(document.createElement('strong'));
    label.textContent = gatewayDisplayName(target) || 'Gateway unavailable';
    const onlyOne = loadGatewayCatalog().length <= 1;
    targetChip.hidden = onlyOne;
    targetChip.disabled = onlyOne;
    targetChip.setAttribute('aria-expanded', String(!!targetPopover && targetPopover.dataset?.popoverType === 'target'));
    targetChip.setAttribute('aria-label', target ? `Current gateway: ${gatewayDisplayName(target)}` : 'Gateway target unavailable');
    return target;
  }

  function syncComposerProjectPlaceholder() {
    // Project chats (including pinned ones opened from the Pinned section)
    // point the composer at the project instead of the gateway.
    const next = targetProjectLabel
      ? `Work on ${targetProjectLabel}`
      : (requestedSession === MOBILE_CHAT_SESSION_ID ? 'Send Prometheus a message' : `Work on ${gatewayTarget?.name || 'this computer'}`);
    try { window.__pmMobileComposerPlaceholder = next; } catch {}
    const composerInput = document.getElementById('pm-composer-input');
    const slashChip = document.getElementById('pm-chat-command-chip');
    // An active slash command owns the placeholder; it restores ours on clear.
    if (composerInput && (!slashChip || slashChip.hidden)) composerInput.placeholder = next;
  }

  function renderChatProjectChip() {
    syncComposerProjectPlaceholder();
    if (!projectChip) return;
    const value = projectChip.querySelector('.pm-new-chat-context-value');
    if (value) value.querySelector('strong').textContent = targetProjectLabel || 'Chat';
    else projectChip.innerHTML = `<strong>${escapeHtml(targetProjectLabel || 'Chat')}</strong>`;
    projectChip.setAttribute('aria-expanded', String(!!targetPopover && targetPopover.dataset?.popoverType === 'project'));
    projectChip.setAttribute('aria-label', targetProjectLabel ? `Directed chat: ${targetProjectLabel}` : 'Directed chat: Chat');
  }

  function rememberChatContext() {
    const target = currentChatGateway();
    _saveMobileLastChatContext({
      gatewayId: target?.gatewayId || pendingGatewayId,
      gatewayName: target?.name || '',
      projectId: targetProjectId,
      projectName: targetProjectLabel,
    });
  }

  function dismissNewChatContextDock() {
    // The unsaved-chat selectors are part of the starter surface only. Once
    // the first message has created a real session, remove the mounted dock
    // instead of waiting for a route re-render that may not happen yet.
    closeTargetPopover?.();
    contextDock?.remove();
    document.body.classList.remove('pm-mobile-context-popover-open');
  }

  // iOS can dispatch the delayed trusted click against the element that was
  // underneath a fixed popover when the first touch was not consumed early
  // enough. Keep a capture-phase guard on both the pointer and click paths so
  // the Brain Cards never see a gesture that began inside this picker.
  function installMobileContextPopoverGuard({ wrapper, scrim, trigger, optionSelector }) {
    let shieldTimer = null;
    const clearShield = () => {
      if (shieldTimer) window.clearTimeout(shieldTimer);
      shieldTimer = null;
      document.removeEventListener('click', shieldClick, true);
      document.removeEventListener('pointerup', shieldPointerUp, true);
      document.removeEventListener('touchend', shieldTouchEnd, true);
    };
    const shieldClick = (event) => {
      if (event.isTrusted === false) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearShield();
    };
    const shieldPointerUp = (event) => {
      if (event.isTrusted === false) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const shieldTouchEnd = (event) => {
      if (event.isTrusted === false) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const armShield = () => {
      clearShield();
      document.addEventListener('click', shieldClick, true);
      document.addEventListener('pointerup', shieldPointerUp, true);
      document.addEventListener('touchend', shieldTouchEnd, { capture: true, passive: false });
      shieldTimer = window.setTimeout(clearShield, 900);
    };
    const eventPoint = (event) => {
      const touch = event?.touches?.[0] || event?.changedTouches?.[0] || event;
      const x = Number(touch?.clientX);
      const y = Number(touch?.clientY);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    };
    const containsPoint = (element, point) => {
      if (!element || !point) return false;
      const rect = element.getBoundingClientRect();
      return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
    };
    const optionAtPoint = (event) => {
      const point = eventPoint(event);
      if (!point) return null;
      return [...wrapper.querySelectorAll(optionSelector)].find((option) => containsPoint(option, point)) || null;
    };
    const interactiveAtPoint = (event) => {
      const point = eventPoint(event);
      if (!point) return null;
      const selector = `${optionSelector}, input, textarea, select, button, a, [contenteditable="true"]`;
      return [...wrapper.querySelectorAll(selector)].find((element) => containsPoint(element, point)) || null;
    };
    const eventPath = (event) => (typeof event.composedPath === 'function' ? event.composedPath() : []);
    const eventIsInside = (event) => {
      const node = event.target;
      const path = eventPath(event);
      return path.includes(wrapper)
        || path.includes(trigger)
        || wrapper.contains(node)
        || trigger?.contains?.(node);
    };
    const popoverInputFocused = () => {
      const active = document.activeElement;
      return wrapper.contains(active)
        && active?.matches?.('input, textarea, select, [contenteditable="true"]');
    };
    // Attachments are a higher visual and interaction layer than the
    // new-chat selectors. If a selector is still mounted when the user taps
    // the paperclip or an attachment action, close the selector but let the
    // attachment event continue to its real handler.
    const eventIsInHigherLayer = (event) => {
      const node = event.target;
      const path = eventPath(event);
      const selectors = ['#pm-attach-btn', '#pm-attach-sheet', '#pm-camera-capture', '#pm-chat-voice-camera'];
      return selectors.some((selector) => path.some((entry) => entry?.matches?.(selector)))
        || selectors.some((selector) => node?.closest?.(selector));
    };
    const stopEvent = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onPointerDown = (event) => {
      if (event.defaultPrevented) return;
      if (eventIsInside(event)) return;
      if (eventIsInHigherLayer(event)) {
        closeTargetPopover();
        return;
      }
      const point = eventPoint(event);
      const option = optionAtPoint(event);
      const interactive = interactiveAtPoint(event);
      if (interactive && !option && interactive.matches?.('input, textarea, select, [contenteditable="true"]')) {
        // WebKit can report the element behind a fixed translucent dialog as
        // the touch target. Focus the visual input explicitly before shielding
        // the underlying composer so the keyboard still opens on first tap.
        try { interactive.focus({ preventScroll: true }); } catch { try { interactive.focus(); } catch {} }
        stopEvent(event);
        return;
      }
      if (option) {
        // Some iOS/WebKit builds report the element underneath a fixed,
        // translucent popover as the pointer target. Preventing that touch
        // without activating the visual option kills the delayed click too,
        // leaving the popover open but completely inert. Resolve the option
        // from the touch coordinates and activate it on the first contact.
        stopEvent(event);
        try { pmHaptic?.(10); } catch {}
        option.click();
        return;
      }
      if (containsPoint(wrapper, point)) {
        // The visual hit-test says the gesture is in the popover even if a
        // mobile browser reported the underlying card as event.target.
        stopEvent(event);
        return;
      }
      if (!point && popoverInputFocused()) {
        // iOS may emit a coordinate-less pointer during keyboard presentation
        // against the element that was underneath the dialog. It is not an
        // away tap; keep the focused field and its popover alive.
        stopEvent(event);
        return;
      }
      stopEvent(event);
      armShield();
      closeTargetPopover();
    };
    const onClick = (event) => {
      if (event.defaultPrevented || eventIsInside(event)) return;
      if (eventIsInHigherLayer(event)) {
        closeTargetPopover();
        return;
      }
      const option = optionAtPoint(event);
      const interactive = interactiveAtPoint(event);
      if (interactive && !option && interactive.matches?.('input, textarea, select, [contenteditable="true"]')) {
        try { interactive.focus({ preventScroll: true }); } catch { try { interactive.focus(); } catch {} }
        stopEvent(event);
        return;
      }
      if (option) {
        stopEvent(event);
        armShield();
        try { pmHaptic?.(10); } catch {}
        option.click();
        return;
      }
      const point = eventPoint(event);
      if (containsPoint(wrapper, point)) {
        stopEvent(event);
        return;
      }
      if (!point && popoverInputFocused()) {
        // Do not treat the keyboard's delayed, coordinate-less click as an
        // away click while the dialog field still owns focus.
        stopEvent(event);
        return;
      }
      stopEvent(event);
      armShield();
      closeTargetPopover();
    };
    const onWrapperPointerDown = (event) => event.stopPropagation();
    const onWrapperClick = (event) => event.stopPropagation();
    const onScrimPointerDown = (event) => {
      stopEvent(event);
      armShield();
      closeTargetPopover();
    };
    wrapper.addEventListener('pointerdown', onWrapperPointerDown);
    wrapper.addEventListener('click', onWrapperClick);
    scrim.addEventListener('pointerdown', onScrimPointerDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('touchstart', onPointerDown, { capture: true, passive: false });
    document.addEventListener('click', onClick, true);
    return {
      armShield,
      cleanup() {
        clearShield();
        wrapper.removeEventListener('pointerdown', onWrapperPointerDown);
        wrapper.removeEventListener('click', onWrapperClick);
        scrim.removeEventListener('pointerdown', onScrimPointerDown, true);
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('touchstart', onPointerDown, true);
        document.removeEventListener('click', onClick, true);
      },
    };
  }

  function openChatTargetPopover() {
    if (requestedSession !== MOBILE_CHAT_SESSION_ID || !targetChip || targetChip.hidden) return;
    if (targetPopover?.dataset?.popoverType === 'target') {
      closeTargetPopover();
      return;
    }
    closeTargetPopover();
    const target = currentChatGateway();
    const immutable = requestedSession !== MOBILE_CHAT_SESSION_ID;
    const wrapper = document.createElement('div');
    wrapper.className = 'pm-chat-settings-popover pm-new-chat-context-popover';
    wrapper.dataset.popoverType = 'target';
    wrapper.setAttribute('role', 'dialog');
    wrapper.setAttribute('aria-modal', 'true');
    wrapper.setAttribute('aria-label', 'Gateway target');
    const entries = loadGatewayCatalog();
    wrapper.innerHTML = `<div class="pm-new-chat-context-popover-title">${immutable ? 'Chat target' : 'Connected computer'}</div>${entries.map((entry) => `<button type="button" class="pm-chat-settings-menu-item pm-new-chat-context-option" data-chat-target-id="${escapeHtml(entry.gatewayId)}" aria-selected="${String(entry.gatewayId === target?.gatewayId)}" ${immutable ? 'disabled' : ''}><span class="pm-new-chat-context-option-icon" aria-hidden="true">${ICONS.monitor}</span><span class="pm-new-chat-context-option-copy"><strong>${escapeHtml(gatewayDisplayName(entry))}</strong></span><span class="pm-new-chat-context-option-check" aria-hidden="true">${entry.gatewayId === target?.gatewayId ? ICONS.check : ''}</span></button>`).join('')}`;
    const scrim = document.createElement('button');
    scrim.type = 'button';
    scrim.className = 'pm-chat-target-popover-scrim';
    scrim.setAttribute('aria-label', 'Close gateway target');
    const onEscape = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeTargetPopover();
    };
    document.body.append(scrim);
    (contextDock || form || document.body).append(wrapper);
    let popoverGuard = null;
    popoverGuard = installMobileContextPopoverGuard({
      wrapper,
      scrim,
      trigger: targetChip,
      optionSelector: '[data-chat-target-id]',
    });
    contextDock?.classList.add('pm-context-popover-open');
    form?.classList.add('pm-target-popover-open');
    document.body.classList.add('pm-mobile-context-popover-open');
    document.addEventListener('keydown', onEscape, true);
    targetPopover = wrapper;
    targetChip?.setAttribute('aria-expanded', 'true');
    scrim.addEventListener('click', () => {
      popoverGuard?.armShield();
      closeTargetPopover();
    });
    closeTargetPopover = () => {
      popoverGuard?.cleanup();
      scrim.remove();
      wrapper.remove();
      contextDock?.classList.remove('pm-context-popover-open');
      form?.classList.remove('pm-target-popover-open');
      document.body.classList.remove('pm-mobile-context-popover-open');
      document.removeEventListener('keydown', onEscape, true);
      targetPopover = null;
      targetChip?.setAttribute('aria-expanded', 'false');
      reanchorContextDockAfterLayout();
      closeTargetPopover = () => {};
    };
    wrapper.querySelectorAll('[data-chat-target-id]').forEach((button) => button.addEventListener('click', (event) => {
      if (event?.isTrusted && button.dataset.pmHaptic !== '1') {
        try { pmHaptic?.(10); } catch {}
      }
      if (button.getAttribute('aria-selected') === 'true') {
        // Treat tapping the current target as an away click. It should dismiss
        // the picker without reopening the keyboard or changing any state.
        popoverGuard?.armShield();
        closeTargetPopover();
        return;
      }
      popoverGuard?.armShield();
      pendingGatewayId = button.getAttribute('data-chat-target-id') || pendingGatewayId;
      setActiveGatewayId(pendingGatewayId);
      setMobileActiveGatewayTarget(pendingGatewayId);
      rememberChatContext();
      renderChatTargetChip();
      renderChatProjectChip();
      closeTargetPopover();
    }));
    // Keep picker rows as real buttons. A native haptic switch overlay consumes
    // the physical iOS tap and relies on a second synthetic click, which can be
    // discarded while the selected row is closing its own modal layer.
  }

  const bindContextTrigger = (button, activate) => {
    if (!button || typeof activate !== 'function') return;
    // The haptic proxy activates on touch while keyboard/mouse activation
    // reaches the real button. Debounce the two browser paths so a selected
    // chip always performs one toggle (close), never close-then-reopen.
    let lastActivationAt = 0;
    const run = () => {
      const now = Date.now();
      if (now - lastActivationAt < 80) return;
      lastActivationAt = now;
      activate();
    };
    button.addEventListener('click', run);
    try { attachMobileButtonHaptic(button, run); } catch {}
  };
  // The direction choices use directly tapped native selects on mobile. Keep
  // the legacy popover functions above as a fallback implementation, but do
  // not bind them while the native overlays own the trusted user gesture.
  nativeTargetPicker = attachNativePicker(targetChip, {
    label: 'Connected computer',
    options: () => {
      const target = currentChatGateway();
      return loadGatewayCatalog().map((entry) => ({
        value: entry.gatewayId,
        label: gatewayDisplayName(entry),
        selected: entry.gatewayId === target?.gatewayId,
        disabled: requestedSession !== MOBILE_CHAT_SESSION_ID,
      }));
    },
    onChange: (value) => {
      const gatewayId = String(value || '').trim();
      if (requestedSession !== MOBILE_CHAT_SESSION_ID || !gatewayId || gatewayId === currentChatGateway()?.gatewayId) {
        nativeTargetPicker?.refresh();
        return;
      }
      pendingGatewayId = gatewayId;
      setActiveGatewayId(gatewayId);
      setMobileActiveGatewayTarget(gatewayId);
      rememberChatContext();
      renderChatTargetChip();
      renderChatProjectChip();
      nativeTargetPicker?.refresh();
      nativeProjectPicker?.refresh();
    },
  });
  nativeProjectPicker = attachNativePicker(projectChip, {
    label: 'Directed chat',
    // A connected agent (Codex, Claude Code, ...) lists its own projects here.
    options: () => harnessFolderPickerOptions() || nativeProjectPickerOptions.map((option) => ({
      ...option,
      selected: option.value === targetProjectId,
    })),
    onChange: (value) => {
      const selected = String(value || '');
      if (pickHarnessFolderOption(selected)) {
        targetProjectId = '';
        targetProjectLabel = '';
        rememberChatContext();
        renderChatProjectChip();
        nativeProjectPicker?.refresh();
        return;
      }
      if (selected === '__pm_new_project__') {
        nativeProjectPicker?.refresh();
        openNewProjectPopover();
        return;
      }
      if (selected === targetProjectId) {
        nativeProjectPicker?.refresh();
        return;
      }
      const option = nativeProjectPickerOptions.find((entry) => entry.value === selected);
      targetProjectId = selected;
      targetProjectLabel = selected ? String(option?.label || '').trim() : '';
      rememberChatContext();
      renderChatProjectChip();
      nativeProjectPicker?.refresh();
    },
  });
  renderChatTargetChip();
  renderChatProjectChip();
  const loadNativeProjectPickerOptions = async () => {
    try {
      const data = await mobileGatewayFetch('/api/projects');
      if (mobilePageDisposed) return;
      const projects = (Array.isArray(data) ? data : data?.projects || []).filter((project) => project?.id);
      nativeProjectPickerOptions = [
        { value: '', label: 'Chat', selected: !targetProjectId },
        { value: '__pm_new_project__', label: 'New project…' },
        ...projects.map((project) => ({
          value: String(project.id),
          label: String(project.name || 'Untitled project'),
          selected: String(project.id) === targetProjectId,
        })),
      ];
    } catch {
      // Keep the remembered selection and project creation available offline.
    }
    if (targetProjectId && !nativeProjectPickerOptions.some(option => option.value === targetProjectId)) {
      nativeProjectPickerOptions.push({ value: targetProjectId, label: targetProjectLabel || 'Current project', selected: true });
    }
    nativeProjectPicker?.refresh();
  };
  void loadNativeProjectPickerOptions();
  const stopHarnessFolderUpdates = onHarnessSidebarChange(() => {
    if (!projectChip?.isConnected) { stopHarnessFolderUpdates(); return; }
    nativeProjectPicker?.refresh();
  });
  const stopGatewayTargetUpdates = onGatewayCatalogChanged(() => {
    renderChatTargetChip();
    nativeTargetPicker?.refresh();
  });

  function syncNewProjectPopoverToKeyboard(keyboardOpen = false, visualBottom = 0, layoutHeight = 0) {
    const popover = targetPopover?.dataset?.popoverType === 'new-project' ? targetPopover : null;
    if (!popover) return;
    const open = keyboardOpen === true;
    const visualHeight = Math.max(0, Number(window.visualViewport?.height || visualBottom || window.innerHeight || 0) - 16);
    if (visualHeight) popover.style.setProperty('--pm-new-project-available-height', `${Math.round(visualHeight)}px`);
    popover.classList.toggle('pm-new-project-keyboard-open', open);
    if (!open) {
      popover.style.removeProperty('--pm-new-project-keyboard-shift');
      return;
    }
    const targetBottom = Math.max(0, Number(visualBottom || window.visualViewport?.height || window.innerHeight || 0) - 8);
    const measureAndAnchor = () => {
      if (targetPopover !== popover || !document.contains(popover)) return;
      const rect = popover.getBoundingClientRect?.();
      if (!rect || !rect.height) return;
      const shift = targetBottom - Number(rect.bottom || 0);
      const limit = Math.max(Number(layoutHeight || window.innerHeight || 0), targetBottom, rect.height) + 80;
      popover.style.setProperty('--pm-new-project-keyboard-shift', `${Math.round(Math.max(-limit, Math.min(limit, shift)))}px`);
    };
    requestAnimationFrame(measureAndAnchor);
  }

  function openNewProjectPopover() {
    if (!projectChip || !contextDock) return;
    closeTargetPopover();
    const wrapper = document.createElement('div');
    wrapper.className = 'pm-chat-settings-popover pm-new-chat-context-popover pm-new-project-popover';
    wrapper.dataset.popoverType = 'new-project';
    wrapper.setAttribute('role', 'dialog');
    wrapper.setAttribute('aria-modal', 'true');
    wrapper.setAttribute('aria-label', 'New project');
    wrapper.innerHTML = `
      <div class="pm-new-chat-context-popover-title">New project</div>
      <form class="pm-new-project-form">
        <label class="pm-new-project-label" for="pm-new-project-name">Project name</label>
        <input id="pm-new-project-name" class="pm-new-project-input" type="text" maxlength="120" autocomplete="off" placeholder="e.g. Mobile app" />
        ${window.__pmProjectFolder?.html('pm') || ''}
        <div class="pm-new-project-error" role="alert" hidden></div>
        <div class="pm-new-project-actions">
          <button type="button" class="pm-new-project-button pm-new-project-cancel" data-project-create-action="cancel">Cancel</button>
          <button type="button" class="pm-new-project-button pm-new-project-confirm" data-project-create-action="confirm">Create</button>
        </div>
      </form>`;
    const scrim = document.createElement('button');
    scrim.type = 'button';
    scrim.className = 'pm-chat-target-popover-scrim';
    scrim.setAttribute('aria-label', 'Close new project dialog');
    document.body.append(scrim);
    contextDock.append(wrapper);
    const popoverGuard = installMobileContextPopoverGuard({
      wrapper,
      scrim,
      trigger: projectChip,
      optionSelector: '[data-project-create-action]',
    });
    contextDock.classList.add('pm-context-popover-open');
    document.body.classList.add('pm-mobile-context-popover-open');
    document.body.classList.add('pm-new-project-dialog-open');
    targetPopover = wrapper;
    syncNewProjectPopoverToKeyboard(false, Number(window.visualViewport?.height || window.innerHeight || 0), Number(window.innerHeight || 0));
    projectChip.setAttribute('aria-expanded', 'true');
    const nameInput = wrapper.querySelector('#pm-new-project-name');
    const errorEl = wrapper.querySelector('.pm-new-project-error');
    const confirmButton = wrapper.querySelector('.pm-new-project-confirm');
    const formEl = wrapper.querySelector('.pm-new-project-form');
    window.__pmProjectFolder?.wire(wrapper);
    let submitting = false;
    const close = () => {
      popoverGuard.cleanup();
      scrim.remove();
      wrapper.remove();
      contextDock.classList.remove('pm-context-popover-open');
      document.body.classList.remove('pm-mobile-context-popover-open');
      document.body.classList.remove('pm-new-project-dialog-open');
      document.removeEventListener('keydown', onEscape, true);
      targetPopover = null;
      projectChip.setAttribute('aria-expanded', 'false');
      reanchorContextDockAfterLayout();
      closeTargetPopover = () => {};
    };
    closeTargetPopover = close;
    const onEscape = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    };
    document.addEventListener('keydown', onEscape, true);
    const setError = (message = '') => {
      if (!errorEl) return;
      errorEl.textContent = message;
      errorEl.hidden = !message;
    };
    const cancel = () => {
      popoverGuard.armShield();
      close();
    };
    const submit = async (event) => {
      event?.preventDefault?.();
      if (submitting) return;
      const name = String(nameInput?.value || '').trim();
      if (!name) {
        setError('Enter a project name.');
        nameInput?.focus?.();
        return;
      }
      popoverGuard.armShield();
      submitting = true;
      if (confirmButton) confirmButton.disabled = true;
      setError('');
      try {
        const created = await createMobileProject(name, window.__pmProjectFolder?.read(wrapper));
        const project = created?.project || created;
        const projectId = String(project?.id || '').trim();
        if (!projectId) throw new Error('Prometheus did not return the new project.');
        targetProjectId = projectId;
        targetProjectLabel = String(project?.name || name).trim() || name;
        rememberChatContext();
        renderChatProjectChip();
        invalidateMobileDrawerSessions();
        try { window.__pmMobileProjectsChanged?.(project); } catch {}
        nativeProjectPickerOptions = [
          { value: '', label: 'Chat', selected: !targetProjectId },
          { value: projectId, label: targetProjectLabel, selected: true },
          ...nativeProjectPickerOptions.filter((option) => option.value && option.value !== projectId),
        ];
        nativeProjectPicker?.refresh();
        close();
      } catch (error) {
        submitting = false;
        if (confirmButton) confirmButton.disabled = false;
        setError(String(error?.message || error || 'Could not create project.'));
      }
    };
    scrim.addEventListener('click', cancel);
    wrapper.querySelector('.pm-new-project-cancel')?.addEventListener('click', (event) => {
      if (event?.isTrusted) {
        try { pmHaptic?.(10); } catch {}
      }
      cancel();
    });
    formEl?.addEventListener('submit', submit);
    confirmButton?.addEventListener('click', (event) => {
      if (event?.isTrusted) {
        try { pmHaptic?.(10); } catch {}
      }
      void submit(event);
    });
    setTimeout(() => {
      if (document.contains(nameInput)) nameInput.focus({ preventScroll: true });
    }, 80);
  }

  async function openChatProjectPopover() {
    if (requestedSession !== MOBILE_CHAT_SESSION_ID || !projectChip || !contextDock) return;
    if (targetPopover?.dataset?.popoverType === 'project') {
      closeTargetPopover();
      return;
    }
    closeTargetPopover();
    const wrapper = document.createElement('div');
    wrapper.className = 'pm-chat-settings-popover pm-new-chat-context-popover';
    wrapper.dataset.popoverType = 'project';
    wrapper.setAttribute('role', 'dialog');
    wrapper.setAttribute('aria-label', 'Directed chat');
    wrapper.innerHTML = '<div class="pm-new-chat-context-popover-title">Directed chat</div><div class="pm-new-chat-context-loading">Loading projects…</div>';
    const scrim = document.createElement('button');
    scrim.type = 'button';
    scrim.className = 'pm-chat-target-popover-scrim';
    scrim.setAttribute('aria-label', 'Close directed chat picker');
    const onEscape = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeTargetPopover();
    };
    document.body.append(scrim);
    contextDock.append(wrapper);
    let popoverGuard = null;
    popoverGuard = installMobileContextPopoverGuard({
      wrapper,
      scrim,
      trigger: projectChip,
      optionSelector: '[data-project-id], [data-new-project]',
    });
    contextDock.classList.add('pm-context-popover-open');
    document.body.classList.add('pm-mobile-context-popover-open');
    document.addEventListener('keydown', onEscape, true);
    targetPopover = wrapper;
    projectChip.setAttribute('aria-expanded', 'true');
    scrim.addEventListener('click', () => {
      popoverGuard?.armShield();
      closeTargetPopover();
    });
    closeTargetPopover = () => {
      popoverGuard?.cleanup();
      scrim.remove();
      wrapper.remove();
      contextDock.classList.remove('pm-context-popover-open');
      document.body.classList.remove('pm-mobile-context-popover-open');
      document.removeEventListener('keydown', onEscape, true);
      targetPopover = null;
      targetChip?.setAttribute('aria-expanded', 'false');
      projectChip?.setAttribute('aria-expanded', 'false');
      reanchorContextDockAfterLayout();
      closeTargetPopover = () => {};
    };
    try {
      const data = await mobileGatewayFetch('/api/projects');
      if (!document.contains(wrapper) || targetPopover !== wrapper) return;
      const projects = (Array.isArray(data) ? data : data?.projects || []).filter((project) => project?.id);
      const options = [{ id: '', name: 'Chat' }, ...projects];
      const newProjectMarkup = '<button type="button" class="pm-chat-settings-menu-item pm-new-chat-context-option pm-new-project-option" data-new-project="true"><span class="pm-new-chat-context-option-icon" aria-hidden="true">+</span><span class="pm-new-chat-context-option-copy"><strong>New project</strong></span><span class="pm-new-chat-context-option-check" aria-hidden="true">›</span></button>';
      wrapper.querySelector('.pm-new-chat-context-loading').outerHTML = `${newProjectMarkup}${options.map((project) => {
        const selected = String(project.id || '') === targetProjectId;
        return `<button type="button" class="pm-chat-settings-menu-item pm-new-chat-context-option" data-project-id="${escapeHtml(project.id || '')}" aria-selected="${String(selected)}"><span class="pm-new-chat-context-option-icon" aria-hidden="true">${project.id ? ICONS.folder : ICONS.chat}</span><span class="pm-new-chat-context-option-copy"><strong>${escapeHtml(project.name)}</strong></span><span class="pm-new-chat-context-option-check" aria-hidden="true">${selected ? ICONS.check : ''}</span></button>`;
      }).join('')}`;
      const newProjectButton = wrapper.querySelector('[data-new-project]');
      const openNewProject = (event) => {
        if (event?.isTrusted) {
          try { pmHaptic?.(10); } catch {}
        }
        popoverGuard?.armShield();
        openNewProjectPopover();
      };
      newProjectButton?.addEventListener('click', openNewProject);
      wrapper.querySelectorAll('[data-project-id]').forEach((button) => button.addEventListener('click', (event) => {
        if (event?.isTrusted && button.dataset.pmHaptic !== '1') {
          try { pmHaptic?.(10); } catch {}
        }
        if (button.getAttribute('aria-selected') === 'true') {
          // Match an away click when the user taps the already active route.
          popoverGuard?.armShield();
          closeTargetPopover();
          return;
        }
        popoverGuard?.armShield();
        targetProjectId = String(button.dataset.projectId || '').trim();
        targetProjectLabel = String(button.querySelector('strong')?.textContent || '').trim();
        if (!targetProjectId) targetProjectLabel = '';
        rememberChatContext();
        renderChatProjectChip();
        closeTargetPopover();
      }));
      // Project picker rows intentionally remain direct buttons; see the target
      // picker above for why these modal options do not use a haptic proxy.
    } catch {
      const loading = wrapper.querySelector('.pm-new-chat-context-loading');
      if (loading) loading.textContent = 'Projects are unavailable right now.';
    }
  }

  _pmRefreshSlashChrome(page, input);
  _installMobileTimestampReveal(threadEl, handleMobileMessageAction);
  threadEl?.addEventListener('click', (event) => {
    // New-chat glance rows (running / needs you) open the Tasks tab.
    const goalSession = event.target?.closest?.('.pm-mobile-empty-chat [data-glance-session]')?.dataset.glanceSession;
    if (goalSession) window.location.hash = `#mobile/chat/${encodeURIComponent(goalSession)}`;
    else if (event.target?.closest?.('.pm-mobile-empty-chat [data-glance-open]')) window.location.hash = '#mobile/tasks';
  });
  if (requestedSession === MOBILE_CHAT_SESSION_ID) {
    _loadMobileNewChatGlance().catch(() => {});
  }
  const previousBackgroundDockBridge = window.__pmMobileBackgroundSpawnDockChanged;
  const previousBackgroundAgentDetailBridge = window.__pmMobileBackgroundAgentDetail;
  const previousBackgroundAgentDetailRenderBridge = window.__pmMobileBackgroundAgentDetailRender;
  const previousToolProgressDockBridge = window.__pmMobileToolProgressDockChanged;
  const previousQueuedPromptsBridge = window.__pmMobileQueuedPromptsChanged;
  const previousGoalBridge = window.__pmMobileGoalChanged;
  const currentBackgroundDockBridge = () => {
    _renderMobileBackgroundSpawnDock(backgroundSpawnDock, requestedSession);
    updateChatComposerSpace();
  };
  const currentBackgroundAgentDetailBridge = (id = '') => openMobileBackgroundAgentDetail(id);
  const currentBackgroundAgentDetailRenderBridge = () => {
    if (sideState.backgroundAgentId) renderMobileSideSheet();
  };
  const currentQueuedPromptsBridge = () => {
    updateChatComposerSpace();
  };
  const currentGoalBridge = (msg = {}) => {
    _renderMobileGoalPill(goalStrip, requestedSession);
    updateChatComposerSpace();
    const sid = String(msg?.sessionId || requestedSession || '').trim();
    if (sid && sid === requestedSession) {
      const event = String(msg?.event || '').trim();
      const status = String(msg?.goal?.status || '').trim();
      const checkpointPhase = String(msg?.goal?.restartCheckpoint?.phase || '').trim();
      const shouldRecoverGoalStream = /^(runner_started|launch_accepted|turn_preparing|turn_started|runtime_failure|startup_auto_resume|startup_crash_recovered|crash_recovered|recovery_finalized|recovery_resumed)$/.test(event)
        || (!event && status === 'active');
      if (shouldRecoverGoalStream) {
        if (/^(runner_started|launch_accepted|turn_preparing|turn_started)$/.test(event)) {
          onMainChatGoalSse({ sessionId: sid, event: 'runtime_registered' });
        }
        scheduleMobileRunRecovery(120, { force: true, fullRefresh: false });
      } else if (
        event === 'runner_idle'
        && status !== 'restarting'
      ) {
        // `runner_idle` is the durable backend boundary for an ended goal turn.
        // Reconcile it with run-status so a gateway crash cannot leave the
        // phone's cached streaming turn, tool activity, or busy composer alive.
        // A legitimate planned apply restart remains `restarting` until the
        // replacement gateway confirms it, so never downgrade that state here.
        scheduleMobileRunRecovery(120, { force: true, fullRefresh: false });
      } else if (
        status === 'active'
        && /^(boot_finalized|crash_recovered|resuming)$/.test(checkpointPhase)
      ) {
        // Accept the persisted recovered-goal state even if an older gateway
        // does not emit the newer explicit recovery event name.
        scheduleMobileRunRecovery(120, { force: true, fullRefresh: false });
      }
    }
  };
  const currentToolProgressDockBridge = () => updateChatComposerSpace();
  window.__pmMobileBackgroundSpawnDockChanged = currentBackgroundDockBridge;
  window.__pmMobileBackgroundAgentDetail = currentBackgroundAgentDetailBridge;
  window.__pmMobileBackgroundAgentDetailRender = currentBackgroundAgentDetailRenderBridge;
  window.__pmMobileToolProgressDockChanged = currentToolProgressDockBridge;
  window.__pmMobileQueuedPromptsChanged = currentQueuedPromptsBridge;
  window.__pmMobileGoalChanged = currentGoalBridge;
  _renderMobileMainPlanDock(mainPlanDock, requestedSession);
  _renderMobileToolProgressDock(toolProgressDock, requestedSession);
  _renderMobileBackgroundSpawnDock(backgroundSpawnDock, requestedSession);
  _renderMobileGoalPill(goalStrip, requestedSession);

  const resizeComposerInput = () => {
    if (!input) return;
    const viewportHeight = Math.max(320, Math.round(window.visualViewport?.height || window.innerHeight || 640));
    const dynamicCap = Math.max(96, Math.min(280, Math.floor(viewportHeight * 0.5) - 86));
    const maxHeight = Number(input.dataset.maxHeight || dynamicCap);
    // Growing: scrollHeight already reports the needed height, so set it
    // directly. Collapsing to 'auto' on every keystroke made the focused
    // textarea shrink for a frame; iOS then scrolled the page to "reveal" the
    // caret, which read as the composer flickering/jumping up while typing.
    // Only take the collapse path when the text may have shrunk (deletes).
    const currentHeight = Math.round(input.getBoundingClientRect?.().height || input.offsetHeight || 0);
    const valueLength = String(input.value || '').length;
    const mayHaveShrunk = valueLength < Number(input.dataset.pmLastLen || 0);
    input.dataset.pmLastLen = String(valueLength);
    let contentHeight = input.scrollHeight || 0;
    if (mayHaveShrunk || !currentHeight) {
      const docScroller = document.scrollingElement || document.documentElement;
      const savedDocTop = docScroller ? docScroller.scrollTop : 0;
      const body = document.getElementById('pm-chat-body');
      const savedBodyTop = body ? body.scrollTop : 0;
      input.style.height = 'auto';
      contentHeight = input.scrollHeight || 0;
      // Restore any scroll iOS applied during the collapsed frame.
      if (docScroller && docScroller.scrollTop !== savedDocTop) docScroller.scrollTop = savedDocTop;
      if (body && body.scrollTop !== savedBodyTop) body.scrollTop = savedBodyTop;
    }
    const nextHeight = Math.max(28, Math.min(contentHeight, maxHeight));
    if (Math.abs(nextHeight - currentHeight) >= 1 || mayHaveShrunk) {
      input.style.height = `${nextHeight}px`;
    }
    const overflow = contentHeight > maxHeight ? 'auto' : 'hidden';
    if (input.style.overflowY !== overflow) input.style.overflowY = overflow;
  };
  // SpeechRecognition may deliver a final result after the composer has been
  // cleared. Dictation installs this hook below so a send ends recognition
  // before its captured starting text can be restored.
  let resetChatDictationComposerState = () => {};
  const resetComposerInput = () => {
    if (!input) return;
    durableQueue?.invalidateDraft();
    input.value = '';
    input.dataset.pmLastLen = '0';
    saveComposerDraft(draftKeyFor(), '');
    resetChatDictationComposerState();
    input.style.height = '';
    input.style.overflowY = 'hidden';
    _pmClearSkillExclusions();
    _pmClearSelectedComposerSkills();
    _pmHideSkillTriggerPill(page);
    _pmUpdateComposerRichPreview(page, input);
    form?.classList.remove('has-text', 'has-attachments');
    requestAnimationFrame(resizeComposerInput);
    requestAnimationFrame(updateComposerExpandedState);
  };
  let composerModeOpen = isVoiceRoomTranscript;
  let composerModeTransitionTimer = 0;
  let composerModeScrollLockTop = null;
  let attachSheetTarget = 'chat';
  let pendingFileInputTarget = 'chat';
  let attachSheetPositionCleanup = null;
  let attachSheetOpenToken = 0;
  let composerControlHold = '';
  let composerControlRestoreFocus = false;
  let attachmentPickerCleanup = null;

  function focusComposerAfterNativeUi({ releaseHold = '' } = {}) {
    if (!composerModeOpen || !input?.isConnected) return;
    if (document.visibilityState !== 'visible') {
      const onVisible = () => {
        if (document.visibilityState !== 'visible') return;
        document.removeEventListener('visibilitychange', onVisible);
        focusComposerAfterNativeUi({ releaseHold });
      };
      document.addEventListener('visibilitychange', onVisible);
      return;
    }
    requestAnimationFrame(() => {
      if (!composerModeOpen || !input?.isConnected) return;
      try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch {} }
      if (composerControlHold === releaseHold) clearComposerControlHold();
      updateComposerExpandedState();
    });
  }

  function restoreComposerAfterAttachmentPicker() {
    const restoreFocus = !!attachmentPickerCleanup?.restoreFocus;
    attachmentPickerCleanup?.();
    attachmentPickerCleanup = null;
    if (restoreFocus) focusComposerAfterNativeUi({ releaseHold: 'picker' });
    else {
      if (composerControlHold === 'picker') clearComposerControlHold();
      updateComposerExpandedState();
    }
  }

  function beginAttachmentPicker(sourceInput, { restoreFocus = false } = {}) {
    attachmentPickerCleanup?.();
    holdComposerOpenForControl('picker', { restoreFocus });
    let timer = 0;
    let fallbackTimer = 0;
    const scheduleReturn = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(restoreComposerAfterAttachmentPicker, 350);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') scheduleReturn();
    };
    window.addEventListener('focus', scheduleReturn);
    document.addEventListener('visibilitychange', onVisible);
    sourceInput?.addEventListener('cancel', scheduleReturn);
    fallbackTimer = setTimeout(restoreComposerAfterAttachmentPicker, 30000);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      window.removeEventListener('focus', scheduleReturn);
      document.removeEventListener('visibilitychange', onVisible);
      sourceInput?.removeEventListener('cancel', scheduleReturn);
    };
    cleanup.restoreFocus = restoreFocus;
    attachmentPickerCleanup = cleanup;
    sourceInput?.click();
  }

  const composerControlIsExpanded = () => !!form && (
    form.classList.contains('is-focused')
    || form.classList.contains('has-text')
    || form.classList.contains('has-attachments')
    || document.activeElement === input
  );

  function holdComposerOpenForControl(kind, { restoreFocus = false } = {}) {
    if (!composerControlIsExpanded()) return false;
    composerControlHold = String(kind || '').trim();
    composerControlRestoreFocus = composerControlRestoreFocus || !!restoreFocus;
    form.classList.add('is-focused');
    updateComposerExpandedState();
    return true;
  }

  function clearComposerControlHold() {
    composerControlHold = '';
    composerControlRestoreFocus = false;
  }

  function setChatComposerMode(open, {
    animate = true,
    preserveScroll = true,
    reason = 'keyboard',
    update = true,
  } = {}) {
    if (!form || !modeLauncher) return;
    const nextOpen = !!open;
    if (!nextOpen) {
      clearComposerControlHold();
      closeAttachSheet();
    }
    const scrollTarget = _mobileChatScrollTarget(body);
    if (preserveScroll && scrollTarget) {
      composerModeScrollLockTop = Number(scrollTarget.scrollTop || 0);
    }
    composerModeOpen = nextOpen;
    page.classList.toggle('pm-chat-composer-mode-open', nextOpen);
    page.classList.toggle('pm-chat-mode-launcher-active', !nextOpen);
    form.classList.toggle('pm-composer-mode-hidden', !nextOpen);
    form.setAttribute('aria-hidden', nextOpen ? 'false' : 'true');
    if (nextOpen) form.removeAttribute('inert');
    else form.setAttribute('inert', '');
    modeLauncher.setAttribute('aria-hidden', nextOpen ? 'true' : 'false');
    modeLauncher.classList.toggle('is-transitioning', !!animate);
    if (composerModeTransitionTimer) {
      window.clearTimeout(composerModeTransitionTimer);
      composerModeTransitionTimer = 0;
    }
    if (animate) {
      composerModeTransitionTimer = window.setTimeout(() => {
        composerModeTransitionTimer = 0;
        modeLauncher.classList.remove('is-transitioning');
      }, 360);
    } else {
      modeLauncher.classList.remove('is-transitioning');
    }
    modeLauncher.dataset.pmChatModeReason = reason;
    if (update) {
      updateComposerExpandedState();
      updateChatComposerSpace();
    }
    // The launcher/composer swap animates (scale + clip-path); re-measure
    // the context dock after it settles so it stays locked above it.
    reanchorContextDockAfterLayout();
  }

  if (modeLauncher) {
    setChatComposerMode(composerModeOpen, {
      animate: false,
      preserveScroll: false,
      update: false,
      reason: 'initial',
    });
  }
  const previousOpenChatComposerBridge = window.__pmMobileOpenChatComposer;
  const currentOpenChatComposerBridge = ({ reason = 'external' } = {}) => {
    if (!modeLauncher || composerModeOpen) return;
    setChatComposerMode(true, {
      animate: true,
      preserveScroll: true,
      reason,
    });
  };
  window.__pmMobileOpenChatComposer = currentOpenChatComposerBridge;
  let connectionStatusHideTimer = null;
  let connectionStatusSuccessTimer = null;
  requestAnimationFrame(resizeComposerInput);
  requestAnimationFrame(() => updateChatComposerSpace());


  function getPendingAttachments() {
    const sid = requestedSession;
    if (!Array.isArray(__pmChat.attachments[sid])) __pmChat.attachments[sid] = [];
    return __pmChat.attachments[sid];
  }

  function renderPendingAttachments() {
    const files = getPendingAttachments();
    attachTray.hidden = files.length === 0;
    attachTray.innerHTML = _renderChatAttachmentPreviews(files, true);
    attachTray.querySelectorAll('[data-remove-attachment]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-remove-attachment'));
        if (Number.isFinite(idx)) { durableQueue?.invalidateDraft(); getPendingAttachments().splice(idx, 1); }
        renderPendingAttachments();
        updateComposerSubmitState();
      });
    });
    updateComposerSubmitState();
  }

  function updateComposerExpandedState() {
    if (!form) return;
    const hasText = !!String(input?.value || '').trim();
    const hasAttachments = getPendingAttachments().length > 0;
    const focused = document.activeElement === input || !!composerControlHold;
    const questionPending = !!_getPendingQuestionForSession(requestedSession);
    if (questionPending && modeLauncher && !composerModeOpen) {
      setChatComposerMode(true, {
        animate: false,
        preserveScroll: true,
        reason: 'question',
        update: false,
      });
    }
    form.classList.toggle('is-focused', focused);
    form.classList.toggle('has-text', hasText);
    form.classList.toggle('has-attachments', hasAttachments);
    form.classList.toggle('has-pending-question', questionPending);
    if (questionPending) form.classList.remove('is-focused', 'has-text', 'has-attachments');
    requestAnimationFrame(() => updateChatComposerSpace());
  }


  function _isVoicePhotoFile(file) {
    const type = String(file?.type || '').toLowerCase();
    const name = String(file?.name || '').toLowerCase();
    return type.startsWith('image/') || /\.(png|jpe?g|webp|gif|heic|heif|bmp)$/i.test(name);
  }

  function openAttachSheet(options = {}) {
    const target = String(options?.target || 'chat').trim() || 'chat';
    attachSheetTarget = target === 'voice' ? 'voice' : 'chat';
    holdComposerOpenForControl('attach', { restoreFocus: document.activeElement === input });
    if (!attachSheet) {
      pendingFileInputTarget = attachSheetTarget;
      beginAttachmentPicker(fileInput, { restoreFocus: composerControlRestoreFocus });
      return;
    }
    // The new-chat direction controls should not compete with the radial
    // attachment control while it is open. Close any selector popover first,
    // then hide the two selector rows until the attachment layer is dismissed.
    closeTargetPopover?.();
    contextDock?.classList.add('pm-attach-popover-open');
    attachSheet.dataset.pmAttachTarget = attachSheetTarget;
    document.body.classList.add('pm-chat-attachment-open');
    attachSheet.classList.toggle('voice', attachSheetTarget === 'voice');
    attachSheet.hidden = false;
    attachBtn?.setAttribute('aria-expanded', 'true');
    const openToken = ++attachSheetOpenToken;
    const anchorElement = attachSheetTarget === 'voice'
      ? (chatVoiceCamera || attachBtn)
      : attachBtn;
    const anchorHitTarget = anchorElement?.closest?.('.pm-haptic-host') || anchorElement;
    attachSheetPositionCleanup?.();
    // Escape the composer's Liquid Glass stacking/containing contexts. Only
    // the actions live above this body-level scrim; the whole composer blurs.
    document.body.append(attachSheet);
    const scrim = document.createElement('div');
    scrim.className = 'pm-composer-popover-scrim';
    document.body.append(scrim);
    const position = () => {
      const anchor = anchorElement?.getBoundingClientRect?.();
      const owner = form?.getBoundingClientRect?.();
      if (!anchor?.width || !anchor.height || !owner?.width) return; // Never replace a valid anchor with the origin during a keyboard transition.
      const anchorPageX = anchor.left + anchor.width / 2;
      const anchorPageY = anchor.top + anchor.height / 2;
      // Convert both client rects into the portal's local coordinates. Safari's
      // fixed origin can move while its visual viewport pans above the keyboard.
      const portal = attachSheet.getBoundingClientRect();
      attachSheet.style.setProperty('--pm-attach-origin-x', `${Math.round(anchorPageX - portal.left)}px`);
      attachSheet.style.setProperty('--pm-attach-origin-y', `${Math.round(anchorPageY - portal.top)}px`);

      const viewportWidth = Math.max(160, Math.round(window.visualViewport?.width || window.innerWidth || 390));
      // Keep the fan directly above the trigger, not above the composer card.
      // Chips and multiline input must not increase the trigger-to-action gap.
      const lowerOrbitY = -64;
      const upperOrbitY = lowerOrbitY - 22;
      // The main composer trigger is close to the left edge. A symmetric fan
      // would put the left item outside the phone, so open into the available
      // space. Mirror the same fan on the right edge and use a balanced fan in
      // the middle of the viewport.
      const nearLeft = anchorPageX < 118;
      const nearRight = anchorPageX > viewportWidth - 118;
      const orbit = nearLeft
        ? { files: [24, upperOrbitY], camera: [91, lowerOrbitY] }
        : nearRight
          ? { files: [-91, lowerOrbitY], camera: [-24, upperOrbitY] }
          : { files: [-45, upperOrbitY], camera: [45, lowerOrbitY] };
      const setOrbit = (name, [x, y]) => {
        const angle = Math.atan2(y, x) * 180 / Math.PI;
        const length = Math.hypot(x, y);
        attachSheet.style.setProperty(`--pm-attach-${name}-x`, `${x}px`);
        attachSheet.style.setProperty(`--pm-attach-${name}-y`, `${y}px`);
        attachSheet.style.setProperty(`--pm-attach-${name}-angle`, `${angle.toFixed(2)}deg`);
        attachSheet.style.setProperty(`--pm-attach-${name}-length`, `${length.toFixed(2)}px`);
      };
      setOrbit('files', orbit.files);
      setOrbit('camera', orbit.camera);
    };

    const reanchor = () => {
      if (!attachSheet.hidden) position();
    };
    const visualViewport = window.visualViewport || null;
    window.addEventListener('resize', reanchor, { passive: true });
    document.addEventListener('scroll', reanchor, { capture: true, passive: true });
    visualViewport?.addEventListener('resize', reanchor, { passive: true });
    visualViewport?.addEventListener('scroll', reanchor, { passive: true });
    const anchorResizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(reanchor)
      : null;
    anchorResizeObserver?.observe(form);
    if (anchorElement) anchorResizeObserver?.observe(anchorElement);
    const onOutsidePointerDown = (event) => {
      const node = event.target;
      if (attachSheet?.contains?.(node) || anchorHitTarget?.contains?.(node)) return;
      event.preventDefault();
      event.stopPropagation();
      closeAttachSheet();
    };
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    attachSheetPositionCleanup = () => {
      window.removeEventListener('resize', reanchor);
      document.removeEventListener('scroll', reanchor, true);
      visualViewport?.removeEventListener('resize', reanchor);
      visualViewport?.removeEventListener('scroll', reanchor);
      anchorResizeObserver?.disconnect?.();
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      scrim.remove();
      attachSheetPositionCleanup = null;
    };
    requestAnimationFrame(() => {
      if (openToken !== attachSheetOpenToken || attachSheet.hidden) return;
      position();
      attachSheet.classList.add('open');
      requestAnimationFrame(() => {
        if (openToken === attachSheetOpenToken && !attachSheet.hidden) position();
      });
    });
  }

  function closeAttachSheet() {
    document.body.classList.remove('pm-chat-attachment-open');
    if (!attachSheet) {
      if (composerControlHold === 'attach') clearComposerControlHold();
      return;
    }
    ++attachSheetOpenToken;
    attachSheetPositionCleanup?.();
    attachSheet.classList.remove('open');
    attachBtn?.setAttribute('aria-expanded', 'false');
    if (composerControlHold === 'attach') {
      clearComposerControlHold();
      updateComposerExpandedState();
    }
    setTimeout(() => {
      if (!attachSheet.classList.contains('open')) {
        attachSheet.hidden = true;
        form?.append(attachSheet);
        contextDock?.classList.remove('pm-attach-popover-open');
      }
    }, 360);
  }

  // The composer can also be collapsed by scroll/state code that is outside
  // this attachment handler. Treat the composer as the sheet's owner so an
  // animation or route transition can never leave the two orbiting buttons
  // behind on the page.
  const attachSheetComposerObserver = form && typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
      const composerHidden = form.classList.contains('pm-composer-mode-hidden')
        || form.getAttribute('aria-hidden') === 'true'
        || form.hasAttribute('hidden')
        || form.style.display === 'none'
        || form.style.visibility === 'hidden';
      if (composerHidden && (attachSheet?.classList.contains('open') || !attachSheet?.hidden)) {
        closeAttachSheet();
      }
    })
    : null;
  attachSheetComposerObserver?.observe(form, {
    attributes: true,
    attributeFilter: ['class', 'aria-hidden', 'hidden', 'style'],
  });

  mobileCamera = createMobileChatCamera({
    MOBILE_CHAT_SESSION_ID,
    __pmChat,
    __pmRealtimeAgent,
    _awaitMobileRealtimeCameraOperation,
    _ensureDurableMobileVoiceSession,
    _isIosSafariBrowser,
    _normalizeMobileFile,
    _sendMobileRealtimeAgentCreateResponseFlag,
    _setMobileRealtimeCameraRuntime,
    _stageMobileRealtimeAgentImage,
    _startMobileRealtimeLiveCameraVision,
    _stopMobileRealtimeLiveCameraVision,
    _voiceAttachmentSessionAvailable,
    _voiceAttachmentSessionId,
    _voiceDebug,
    cameraCapture,
    cameraClose,
    cameraFlash,
    cameraFlip,
    cameraMore,
    cameraMoreMenu,
    cameraOrbCanvas,
    cameraPairScan,
    cameraPinchZoom,
    cameraRecordTimer,
    cameraShutter,
    cameraStatus,
    cameraVideo,
    closeAttachSheet,
    focusComposerAfterNativeUi,
    getPairingPayload,
    getPendingAttachments,
    holdComposerOpenForControl,
    input,
    navigate,
    pmHaptic,
    pmToast,
    renderPendingAttachments,
    setPendingGatewayPair,
    getComposerControlRestoreFocus: () => composerControlRestoreFocus,
  });
  const { openCameraCapture, stopCameraCapture } = mobileCamera;

  // Opening a chat must land on the latest message. One forced scroll is not
  // enough: markdown, images, cards and the composer inset keep growing the
  // transcript for a moment after the first paint, which left the view
  // stranded mid-history. Keep re-pinning while the thread settles and stop
  // as soon as the user touches/scrolls, or after a short window.
  let initialBottomPinStop = null;
  function pinChatToBottomWhileSettling(windowMs = 2500) {
    initialBottomPinStop?.();
    if (!body || !threadEl) return;
    let done = false;
    const userEvents = ['touchstart', 'wheel', 'pointerdown', 'keydown'];
    const pin = () => { if (!done) _scrollChat(body); };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(pin) : null;
    let timer = 0;
    const stop = () => {
      if (done) return;
      done = true;
      observer?.disconnect();
      window.clearTimeout(timer);
      userEvents.forEach((type) => body.removeEventListener(type, stop, true));
      if (initialBottomPinStop === stop) initialBottomPinStop = null;
    };
    observer?.observe(threadEl);
    userEvents.forEach((type) => body.addEventListener(type, stop, { capture: true, passive: true }));
    timer = window.setTimeout(stop, windowMs);
    initialBottomPinStop = stop;
    pin();
    requestAnimationFrame(() => requestAnimationFrame(pin));
  }

  _renderThread(threadEl);
  pinChatToBottomWhileSettling();
  renderPendingAttachments();

  let questionRecoveryInFlight = null;
  let questionRecoveryRetryTimer = null;
  function refreshMobileQuestionRecovery(retry = 0) {
    if (!isMobileRecoveryOwner() || __pmChat.activeSessionId !== requestedSession) return Promise.resolve();
    if (questionRecoveryInFlight) return questionRecoveryInFlight;
    if (questionRecoveryRetryTimer) {
      clearTimeout(questionRecoveryRetryTimer);
      questionRecoveryRetryTimer = null;
    }
    questionRecoveryInFlight = loadMobileQuestions('all', requestedSession)
      .then((records) => {
        if (!isMobileRecoveryOwner() || __pmChat.activeSessionId !== requestedSession) return;
        (Array.isArray(records) ? records : []).forEach((record) => {
          _upsertMobileQuestion(_normalizeMobileQuestion(record));
        });
      })
      .catch(() => {
        // Question recovery is independent of run-status and history. Retry a
        // busy gateway so an unanswered card does not vanish on a cold reopen.
        if (retry >= 5 || !isMobileRecoveryOwner()) return;
        questionRecoveryRetryTimer = setTimeout(() => {
          questionRecoveryRetryTimer = null;
          void refreshMobileQuestionRecovery(retry + 1);
        }, Math.min(12_000, 2_000 * (retry + 1)));
      })
      .finally(() => { questionRecoveryInFlight = null; });
    return questionRecoveryInFlight;
  }

  function scheduleMobileRunRecovery(delay = 2500, { force = false, fullRefresh = false } = {}) {
    // A page that has been replaced can still finish an old promise and call
    // this helper. It must not cancel or replace the current page's recovery
    // timer for the same session.
    if (!isMobileRecoveryOwner()) return;
    const sid = String(requestedSession || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim();
    const remembered = _readMobileActiveRun(sid);
    const busy = !!(__pmChat.activeRuns?.[sid]?.busy || __pmChat.drawerRunSessionIds?.has?.(sid));
    if (!force && !remembered && !busy) return;
    if (__pmChat.recoverTimer) clearTimeout(__pmChat.recoverTimer);
    // `Number(0) || 2500` turned an explicit immediate recovery into a 2.5s wait.
    const requestedDelay = Number.isFinite(Number(delay)) ? Number(delay) : 2500;
    __pmChat.recoverTimer = setTimeout(() => refreshMobileRunRecovery({ silent: true, force, fullRefresh }), Math.max(force ? 0 : 250, requestedDelay));
  }

  const recoverVisibleMobileActiveRun = (sessionId, options = {}) => {
    const sid = String(sessionId || '').trim();
    if (!sid || sid !== requestedSession || String(__pmChat.activeSessionId || '').trim() !== sid) return false;
    // Replay first; a full history fetch is unnecessary here and can race the
    // just-rendered dev_apply status message.
    scheduleMobileRunRecovery(0, { force: true, fullRefresh: options.fullRefresh === true });
    return true;
  };
  window.__pmMobileRecoverActiveChatRun = recoverVisibleMobileActiveRun;

  let gatewayStatusInFlight = false;
  let gatewayStatusFailures = 0;
  function updateOnlineStatus() {
    // The pill is now the interactive model badge (.pm-model-badge): it shows the
    // current model name, not the literal "Online"/"Offline" text. We only toggle
    // the green/red dot via the .offline class so we don't clobber the label or
    // the embedded native haptic switch.
    const pill = page.querySelector('.pm-model-badge') || page.querySelector('.pm-online');
    if (!pill) return;
    if (gatewayStatusInFlight || document.hidden || mobilePageDisposed) return;
    gatewayStatusInFlight = true;
    const wasOffline = pill.classList.contains('offline');
    loadGatewayStatus({ timeoutMs: 30000 })
      .then(() => {
        gatewayStatusFailures = 0;
        pill.classList.remove('offline');
        if (wasOffline) scheduleMobileRunRecovery(250, { force: true, fullRefresh: true });
      })
      .catch(() => {
        gatewayStatusFailures += 1;
        if (gatewayStatusFailures >= 3) {
          pill.classList.add('offline');
        }
      })
      .finally(() => {
        gatewayStatusInFlight = false;
      });
  }

  function setChatConnectionStatus(visible, text = 'Reconnecting to Prometheus', options = {}) {
    if (!connectionStatus) return;
    if (connectionStatusHideTimer) {
      clearTimeout(connectionStatusHideTimer);
      connectionStatusHideTimer = null;
    }
    if (connectionStatusSuccessTimer) {
      clearTimeout(connectionStatusSuccessTimer);
      connectionStatusSuccessTimer = null;
    }
    let mode = String(options.mode || '').trim();
    const apply = () => {
      // Other notices borrow the pill; a running upload takes it back.
      const uploading = visible ? '' : uploadStatusText(requestedSession);
      if (uploading) { visible = true; text = uploading; mode = ''; }
      connectionStatus.querySelector('.pm-chat-connection-text')?.replaceChildren(document.createTextNode(text));
      connectionStatus.hidden = !visible;
      connectionStatus.classList.toggle('visible', !!visible);
      connectionStatus.classList.toggle('success', visible && mode === 'success');
      connectionStatus.classList.toggle('activity', visible && mode === 'activity');
      page?.classList.toggle('pm-chat-status-priority-active', !!visible);
      updateChatComposerSpace();
    };
    const delayMs = Math.max(0, Number(options.delayMs || 0) || 0);
    if (!visible && delayMs > 0) {
      connectionStatusHideTimer = setTimeout(() => {
        connectionStatusHideTimer = null;
        apply();
      }, delayMs);
      return;
    }
    apply();
  }

  const clearToolActivityStatus = () => {
    if (connectionStatus?.classList.contains('activity')) setChatConnectionStatus(false);
  };

  const reconnectStatus = mkReconnect({
    requestedSession,
    connectionStatus,
    readActiveRun: _readMobileActiveRun,
    setChatConnectionStatus,
    setSuccessTimer: (timer) => { connectionStatusSuccessTimer = timer; },
    clearSuccessTimer: () => { connectionStatusSuccessTimer = null; },
  });
  const hideReconnectingStatus = () => reconnectStatus.hideReconnectingStatus();
  if (__pmChat.statusTimer) clearInterval(__pmChat.statusTimer);
  updateOnlineStatus();
  __pmChat.statusTimer = setInterval(updateOnlineStatus, 7000);
  const unbindReconnectStatus = reconnectStatus.bind(wsEventBus);

  let chatLoadRetryTimer = null;
  const clearChatLoadRetryTimer = () => {
    if (chatLoadRetryTimer) {
      clearTimeout(chatLoadRetryTimer);
      chatLoadRetryTimer = null;
    }
  };
  const showChatLoadRetry = (message = 'Chat is taking too long to load.') => {
    if (!isCurrentMobilePage()) return;
    if (__pmChat.threads[requestedSession]?.length) return;
    threadEl.innerHTML = `
      <div class="pm-chat-loading error">
        <div>${escapeHtml(message)}</div>
        <button class="pm-btn primary" type="button" data-action="retry-load-chat">Retry</button>
      </div>
    `;
    setChatConnectionStatus(true, 'Chat load stalled');
    updateChatComposerSpace();
  };
  threadEl.addEventListener('click', (event) => {
    const retry = event.target?.closest?.('[data-action="retry-load-chat"]');
    if (!retry) return;
    event.preventDefault();
    invalidateMobileChatSessionCache(requestedSession);
    renderChatPage(page, { navigate, sessionId: requestedSession });
  });

  // Register recovery ownership before starting the initial history request.
  // This lets a later render invalidate the old request even if both renders
  // target the same session id.
  const mobileRecoveryOwnerToken = `mobile_recovery_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let mobileRecoveryDisposed = false;
  __pmChat.mobileRecoveryOwners[requestedSession] = mobileRecoveryOwnerToken;
  const isMobileRecoveryOwner = () => !mobileRecoveryDisposed
    && isCurrentMobilePage()
    && __pmChat.mobileRecoveryOwners[requestedSession] === mobileRecoveryOwnerToken;

  // Silence backstop: a busy foreground run whose POST/WS streams applied no
  // event for 45s is recovered once per silence window (leave-and-return path).
  // A run blocked on a pending question card is legitimately silent.
  const mobileSilenceBackstop = createMobileSilenceBackstop({
    isBusy: () => !mobileRecoveryDisposed
      && !document.hidden
      && String(__pmChat.activeSessionId || '').trim() === requestedSession
      && !!__pmChat.activeRuns?.[requestedSession]?.busy,
    hasPendingQuestion: () => !!_getPendingQuestionForSession(requestedSession),
    onSilence: () => {
      if (!isMobileRecoveryOwner()) return;
      scheduleMobileRunRecovery(0, { force: true });
    },
  });
  const noteMobileLiveStreamActivity = (sessionId = requestedSession) => {
    mobileSilenceBackstop.noteEvent();
    const run = __pmChat.activeRuns?.[String(sessionId || '').trim()];
    if (run && typeof run === 'object') run.lastEventAt = Date.now();
  };
  mobileSilenceBackstop.start();

  let initialSessionLoadPending = false;
  // No paging entry (or `unloaded`) = this app session never loaded the page.
  // Rows from live events must not skip it (self/18, Dec 16 2026).
  const mobileHistoryNeverLoaded = () => {
    const pagination = __pmChat.historyPagination?.[requestedSession];
    return !pagination || pagination.unloaded === true;
  };
  const fetchMobileFirstHistoryPage = () => loadMobileChatSession(requestedSession, {
    force: true,
    historyLimit: PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE,
    processLimit: 60,
    fullProcess: false,
  });
  const applyMobileSessionHistoryPage = (session) => {
    const history = Array.isArray(session?.history) ? session.history : [];
    const threads = __pmChat.threads;
    threads[requestedSession] = _mergeMobileSessionThreadWithLocal(requestedSession, history, threads[requestedSession] || [], {
      preserveLocalHistory: _mobileHistoryPageIsPartial(session, history),
    });
    mobileChatRuntimeAdapter.syncInitial(requestedSession, session, threads[requestedSession]);
    _activeMobileThread();
    _renderThread(threadEl);
    pinChatToBottomWhileSettling();
    _saveMobileThreadCache(requestedSession, threads[requestedSession] || []);
  };
  const hasMemoryRows = !!__pmChat.threads[requestedSession]?.length;
  if (requestedSession !== MOBILE_CHAT_SESSION_ID && (!hasMemoryRows || mobileHistoryNeverLoaded())) {
    initialSessionLoadPending = true;
    const cachedThread = !hasMemoryRows && _loadMobileThreadCache(requestedSession);
    if (cachedThread?.length) {
      __pmChat.threads[requestedSession] = cachedThread;
      _activeMobileThread();
      _commitMobileTranscriptCache(requestedSession, 'mobile-cache-hydration');
      _renderThread(threadEl);
      pinChatToBottomWhileSettling();
    } else if (!hasMemoryRows) {
      threadEl.innerHTML = '<div class="pm-chat-loading">Loading chat...</div>';
      setChatConnectionStatus(true, 'Loading chat');
    }
    chatLoadRetryTimer = setTimeout(() => {
      showChatLoadRetry('Chat load timed out. Prometheus may be restarting or the session request stalled.');
    }, 20_000);
    // The local skeleton already provides the instant paint. Always reconcile
    // the visible chat against the gateway instead of accepting a 30s API copy.
    gatewayExecutionRefresh.then(fetchMobileFirstHistoryPage)
      .then((session) => {
        if (!isMobileRecoveryOwner()) return;
        clearChatLoadRetryTimer();
        hideReconnectingStatus();
        targetProjectId = String(session?.projectId || session?.project?.id || '').trim();
        targetProjectLabel = String(session?.projectName || session?.project?.name || '').trim();
        targetWorkspaceLabel = String(session?.workspaceName || session?.workspace?.name || gatewayTarget?.workspaceName || '').trim();
        if (requestedSession !== MOBILE_CHAT_SESSION_ID) {
          const sessionGateway = currentChatGateway();
          _saveMobileLastChatContext({
            gatewayId: sessionGateway?.gatewayId || pendingGatewayId,
            gatewayName: sessionGateway?.name || '',
            projectId: targetProjectId,
            projectName: targetProjectLabel,
          });
        }
        renderChatTargetChip();
        renderChatProjectChip();
        _rememberMobileSessionGoal(session, requestedSession);
        _renderMobileGoalPill(goalStrip, requestedSession);
        updateChatComposerSpace();
        applyMobileSessionHistoryPage(session);
        // Session was just freshly loaded — skip the redundant re-fetch in
        // refreshMobileRunRecovery by using fullRefresh:false. The run status
        // check still fires to detect active runs and replay missed events.
        refreshMobileRunRecovery({ silent: true, force: true, fullRefresh: false });
      })
      .catch((err) => {
        if (!isMobileRecoveryOwner()) return;
        clearChatLoadRetryTimer();
        if (!__pmChat.threads[requestedSession]?.length) {
          showChatLoadRetry(`Could not load chat: ${err.message || 'Unknown error'}`);
        } else {
          // "Load earlier messages" then retries the first page.
          if (mobileHistoryNeverLoaded()) {
            __pmChat.historyPagination[requestedSession] = { unloaded: true, historyTruncated: true };
            _renderThread(threadEl);
          }
          pmToast('Showing cached chat. Refresh failed; tap Load earlier messages to retry.', 'info');
        }
        if (window.ws?.readyState !== 1) setChatConnectionStatus(true, 'Reconnecting to Prometheus');
      })
      .finally(() => {
        initialSessionLoadPending = false;
      });
  }
  if (requestedSession !== MOBILE_CHAT_SESSION_ID) {
    _restoreMobileVoiceWorkgroupsForSession(requestedSession).catch(() => {});
  }

  let mobileRecoveryInFlight = null;
  let mobileRecoveryInFlightOptions = null;
  let queuedMobileRecovery = null;

  function mergeMobileRecoveryOptions(current = null, next = {}) {
    return {
      silent: (current?.silent ?? true) && next.silent !== false,
      force: current?.force === true || next.force === true,
      fullRefresh: current?.fullRefresh === true || next.fullRefresh === true,
    };
  }

  async function refreshMobileRunRecovery(options = {}) {
    if (!isMobileRecoveryOwner()) return null;
    // The gateway has no turn to recover until the upload finishes. Asking it
    // would close the waiting row as a lost connection.
    if (isSendUploading(requestedSession)) return null;
    const requestedOptions = mergeMobileRecoveryOptions(null, options);
    if (mobileRecoveryInFlight) {
      const current = mobileRecoveryInFlightOptions || {};
      const alreadyCovered = (current.force === true || requestedOptions.force !== true)
        && (current.fullRefresh === true || requestedOptions.fullRefresh !== true)
        && (current.silent === false || requestedOptions.silent !== false);
      if (alreadyCovered) return mobileRecoveryInFlight;
      queuedMobileRecovery = mergeMobileRecoveryOptions(queuedMobileRecovery, requestedOptions);
      return mobileRecoveryInFlight;
    }
    const request = _performMobileRunRecovery(requestedOptions);
    mobileRecoveryInFlight = request;
    mobileRecoveryInFlightOptions = requestedOptions;
    try {
      return await request;
    } finally {
      if (mobileRecoveryInFlight === request) mobileRecoveryInFlight = null;
      mobileRecoveryInFlightOptions = null;
      const queued = queuedMobileRecovery;
      queuedMobileRecovery = null;
      if (queued && isMobileRecoveryOwner()) {
        setTimeout(() => refreshMobileRunRecovery(queued), 0);
      }
    }
  }

  async function _performMobileRunRecovery({ silent = false, force = false, fullRefresh = false } = {}) {
    const remembered = _readMobileActiveRun(requestedSession);
    const startingRun = __pmChat.activeRuns?.[requestedSession] || {};
    const recoveryIdentity = {
      clientRequestId: String(startingRun.clientRequestId || remembered?.clientRequestId || '').trim(),
      runtimeId: String(startingRun.runtimeId || remembered?.runtimeId || '').trim(),
      startedAt: Number(startingRun.startedAt || remembered?.startedAt || 0) || 0,
    };
    const startingWasBusy = startingRun.busy === true || !!remembered;
    const isCurrentRecoveryTarget = () => {
      if (!isMobileRecoveryOwner()) return false;
      const current = __pmChat.activeRuns?.[requestedSession] || {};
      const currentRemembered = _readMobileActiveRun(requestedSession) || {};
      const currentClientRequestId = String(current.clientRequestId || currentRemembered.clientRequestId || '').trim();
      const currentRuntimeId = String(current.runtimeId || currentRemembered.runtimeId || '').trim();
      const currentStartedAt = Number(current.startedAt || currentRemembered.startedAt || 0) || 0;
      if (!startingWasBusy && current.busy === true) return false;
      if (recoveryIdentity.clientRequestId && currentClientRequestId && recoveryIdentity.clientRequestId !== currentClientRequestId) return false;
      if (!recoveryIdentity.clientRequestId && recoveryIdentity.runtimeId && currentRuntimeId && recoveryIdentity.runtimeId !== currentRuntimeId) return false;
      if (!recoveryIdentity.clientRequestId && !recoveryIdentity.runtimeId
        && recoveryIdentity.startedAt > 0 && currentStartedAt > recoveryIdentity.startedAt + 1000) return false;
      return true;
    };
    try {
      // Parallel batch 1: run-status + session history (independent)
      const [status, prefetchedSession, backgroundStatusResponse] = await Promise.all([
        loadMobileChatRunStatus(requestedSession),
        // Recovery only reconciles the visible tail. Fetching the whole session
        // (multi-MB on long threads) delayed rendering the active turn by
        // seconds every time the app returned to the foreground.
        (fullRefresh || force) ? loadMobileChatSession(requestedSession, {
          force: true,
          historyLimit: PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE,
          processLimit: 60,
          fullProcess: false,
        }).catch(() => null) : Promise.resolve(null),
        loadMobileBackgroundStatuses(requestedSession).catch(() => null),
      ]);
      const recoveredBackgroundStatuses = Array.isArray(backgroundStatusResponse?.statuses) ? backgroundStatusResponse.statuses : [];
      if (!isCurrentRecoveryTarget()) return;
      // Lanes are client memory; restore before the idle early-return below.
      const liveBackground = restorableBg(recoveredBackgroundStatuses);
      if (liveBackground.length && __pmChat.activeSessionId === requestedSession) {
        void _recoverMobileBackgroundSpawnDock({ sessionId: requestedSession, statuses: liveBackground, dock: backgroundSpawnDock })
          .then((changed) => { if (changed) updateChatComposerSpace(); }).catch(() => {});
      }
      if (!force && !remembered && !status?.active) return;
      // Draft new-chat session has no server-side history — skip even when force=true
      if (requestedSession === MOBILE_CHAT_SESSION_ID && !remembered && !status?.active) return;
      if (__pmChat.activeSessionId !== requestedSession) return;
      const recoverBackgroundDock = async (frames = []) => {
        const changed = await _recoverMobileBackgroundSpawnDock({
          sessionId: requestedSession,
          frames,
          statuses: recoveredBackgroundStatuses,
          dock: backgroundSpawnDock,
        });
        if (changed) updateChatComposerSpace();
        return changed;
      };

      let recoveredSessionProcessLog = [];
      let recoveredSessionHistory = [];
      let recoveredSessionHistoryPartial = false;
      if (fullRefresh || force) {
        const session = prefetchedSession;
        _rememberMobileSessionGoal(session, requestedSession);
        _renderMobileGoalPill(goalStrip, requestedSession);
        const history = Array.isArray(session?.history) ? session.history : [];
        recoveredSessionHistory = history;
        recoveredSessionHistoryPartial = _mobileHistoryPageIsPartial(session, history);
        recoveredSessionProcessLog = Array.isArray(session?.processLog) ? session.processLog : [];
        // CRITICAL: do NOT replace the thread with server history while a run is
        // still active. Server history never includes the in-progress streaming turn,
        // so merging it here destroys the live aiTurn before hasLocalLiveHistory is
        // evaluated, making hasLocalLiveHistory always false and forcing a full
        // seq=0 replay that wipes and reloads the entire tool stream on every
        // reconnect. Defer the history merge to after active-run recovery.
        if (history.length && !status?.active) {
          const localThread = __pmChat.threads[requestedSession] || [];
          __pmChat.threads[requestedSession] = _mergeMobileSessionThreadWithLocal(requestedSession, history, localThread, {
            preserveLocalHistory: recoveredSessionHistoryPartial,
          });
          _activeMobileThread();
        }
        // Questions reconnect separately from run-status, which can stall
        // while the gateway is busy with a long-running tool call.
        const pendingApprovals = await _reconcileMobilePendingApprovals({ retry: true }).catch(() => []);
        if (!isCurrentRecoveryTarget()) return;
        (Array.isArray(pendingApprovals) ? pendingApprovals : [])
          .filter((approval) => {
            const sid = String(approval?.sessionId || approval?.sourceSessionId || '').trim();
            return !sid || sid === requestedSession || !!_mobileBackgroundSpawnIdFromSessionId(sid);
          })
          .forEach((approval) => _upsertMobilePendingApproval(approval));
      }

      const activeThread = _activeMobileThread();
      // A hidden question-only row is never the live turn; prefer the run's row.
      // Nor is a delivery_send row; it sits after the live row mid-turn.
      const latestAssistantTurn = [...activeThread].reverse().find((turn) => turn?.role === 'ai' && !isQuestionOnly(turn) && !isMobileDeliveryRow(turn))
        || _findLatestAssistantTurn(activeThread);
      const latestUserTurn = [...activeThread].reverse().find((turn) => turn?.role === 'user') || null;
      const latestServerUserTurn = [...recoveredSessionHistory].reverse().find((turn) => {
        const role = String(turn?.role || '').toLowerCase();
        return role === 'user';
      }) || null;
      const recoveryClientRequestId = String(
        status?.run?.clientRequestId
        || status?.activeRun?.clientRequestId
        || remembered?.clientRequestId
        || '',
      ).trim();
      const recoveryFallbackMatchesRequest = canRecoverMobileStreamingTurn(latestAssistantTurn, recoveryClientRequestId);
      let aiTurn = _findMobileRecoverableAssistantTurn(activeThread, recoveryClientRequestId)
        || (recoveryFallbackMatchesRequest ? latestAssistantTurn : null)
        || revivable(status, activeThread, latestAssistantTurn, recoveryClientRequestId);
      // Restore the non-enumerable source/continuation link (lost by cache
      // serialization) before any frame can target the frozen source.
      const latestSteerIndex = [...activeThread].findLastIndex((turn) => turn?.role === 'user'
        && String(turn.workflowPart || '') === 'interruption'
        && /^chat_steer_/i.test(String(turn.workflowGroupId || '')));
      let recoverySteerBoundary = null;
      if (status?.active && latestSteerIndex >= 0) {
        const steerUser = activeThread[latestSteerIndex];
        const groupId = String(steerUser.workflowGroupId || '');
        const source = [...activeThread.slice(0, latestSteerIndex)].reverse().find((turn) => turn?.role === 'ai'
          && String(turn.workflowGroupId || '') === groupId
          && String(turn.workflowPart || '') === 'before_interruption');
        let continuation = activeThread.slice(latestSteerIndex + 1).find((turn) => turn?.role === 'ai'
          && String(turn.workflowGroupId || '') === groupId
          && String(turn.workflowPart || '') === 'interruption_response');
        const hasCompletedReply = activeThread.slice(latestSteerIndex + 1).some((turn) => turn?.role === 'ai'
          && turn.streaming !== true && _mobileAssistantHasVisibleAnswer(turn));
        if (!continuation && !hasCompletedReply) {
          continuation = {
            role: 'ai', messageId: `${groupId}:continuation`, streaming: true,
            timestamp: Number(steerUser.timestamp || Date.now()) || Date.now(),
            workStartedAt: Number(steerUser.timestamp || Date.now()) || Date.now(),
            body: { sender: 'Prometheus', text: '' }, content: '',
            processEntries: [], liveTraceEntries: [], suppressWorkTimer: true,
            workflowGroupId: groupId, workflowPart: 'interruption_response',
            workflowLabel: 'Response after steer',
            workflowBoundarySeq: steerUser.workflowBoundarySeq,
            workflowStreamId: steerUser.workflowStreamId,
            _clientRequestId: source?._clientRequestId || recoveryClientRequestId,
          };
          activeThread.splice(latestSteerIndex + 1, 0, continuation);
        }
        const steerRequestId = String(source?._clientRequestId || continuation?._clientRequestId || '').trim();
        if (continuation && (!recoveryClientRequestId
          || !steerRequestId || steerRequestId === recoveryClientRequestId)) {
          if (source) _setMobileChatSteerContinuationTurn(source, continuation);
          aiTurn = continuation;
          recoverySteerBoundary = steerUser;
        }
      }
      // A status reply proves the client reconnected.
      if (status?.active) _clearRecoveredMobileChatError(aiTurn || latestAssistantTurn);
      const runStartedAt = Number(status?.run?.startedAt || remembered?.startedAt || 0) || 0;
      const activeRunKind = String(status?.run?.kind || '').trim();
      const activeRunSource = String(status?.run?.source || status?.activeRun?.source || '').trim().toLowerCase();
      // Once a final frame has reached the phone, recovery must be monotonic:
      // never reset that answer just because run-status propagation or SSE
      // teardown is a few seconds behind. Finalize the durable local turn and
      // let the ordinary stream cleanup finish independently.
      if (aiTurn?._pmFinalReceived && _mobileAssistantHasVisibleAnswer(aiTurn)) {
        hideReconnectingStatus();
        finalizeMobileLiveAiTurn(aiTurn);
        return;
      }
      // The final SSE frame and the gateway's runtime finally block are not
      // atomic. A reconnect in that window can see the just-finished runtime
      // as active even though the cache already contains its completed answer
      // and the local active-run marker has been cleared. Do not turn that
      // terminal row back into a new empty streaming bubble. A newer user turn
      // is still allowed through by the timestamp/request-identity checks.
      const latestAssistantRequestId = String(latestAssistantTurn?._clientRequestId || '').trim();
      const latestUserRequestId = String(
        latestUserTurn?._clientRequestId
        || latestServerUserTurn?._clientRequestId
        || latestServerUserTurn?.clientRequestId
        || '',
      ).trim();
      const latestAssistantStartAt = Number(
        latestAssistantTurn?.workStartedAt
        || latestAssistantTurn?.startedAt
        || latestAssistantTurn?.timestamp
        || 0,
      ) || 0;
      const latestAssistantDurationMs = Number(latestAssistantTurn?.workDurationMs);
      const latestAssistantCompletedAt = Number(
        latestAssistantTurn?.workEndedAt
        || (Number.isFinite(latestAssistantDurationMs) && latestAssistantStartAt > 0
          ? latestAssistantStartAt + Math.max(0, latestAssistantDurationMs)
          : 0)
        || latestAssistantTurn?.timestamp
        || 0,
      ) || 0;
      const latestUserAt = Math.max(
        Number(latestUserTurn?.timestamp || latestUserTurn?.createdAt || 0) || 0,
        Number(latestServerUserTurn?.timestamp || latestServerUserTurn?.createdAt || 0) || 0,
      );
      const statusClientRequestId = String(
        status?.run?.clientRequestId
        || status?.activeRun?.clientRequestId
        || '',
      ).trim();
      const statusClaimsNewerTurn = !!statusClientRequestId
        && !!latestUserRequestId
        && statusClientRequestId === latestUserRequestId
        && statusClientRequestId !== latestAssistantRequestId;
      const statusBelongsToCompletedTurn = !!statusClientRequestId
        && !!latestAssistantRequestId
        && statusClientRequestId === latestAssistantRequestId;
      const normalizeRecoveryAnswer = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const localLatestAssistantText = normalizeRecoveryAnswer(_mobileMessageCopyText(latestAssistantTurn));
      const statusLatestAssistantText = normalizeRecoveryAnswer(status?.latestAssistant?.content);
      const recoveredLatestAssistant = [...recoveredSessionHistory].reverse().find((turn) => {
        const role = String(turn?.role || '').toLowerCase();
        return (role === 'ai' || role === 'assistant') && !isMobileDeliveryRow({ ...turn, role: 'ai' }) && _mobileAssistantHasVisibleAnswer(turn);
      }) || null;
      const recoveredLatestAssistantText = normalizeRecoveryAnswer(_mobileMessageCopyText(recoveredLatestAssistant));
      const answerMatchesLocal = (candidateText) => !!candidateText
        && !!localLatestAssistantText
        && (candidateText === localLatestAssistantText
          || candidateText.startsWith(localLatestAssistantText)
          || localLatestAssistantText.startsWith(candidateText));
      const durableStatusAnswerMatchesLocal = answerMatchesLocal(statusLatestAssistantText);
      const durableHistoryAnswerMatchesLocal = answerMatchesLocal(recoveredLatestAssistantText);
      const durableAssistantTimestamp = Number(
        status?.latestAssistant?.timestamp
        || recoveredLatestAssistant?.timestamp
        || recoveredLatestAssistant?.workEndedAt
        || 0,
      ) || 0;
      const durableAnswerTimestampMatchesTurn = !durableAssistantTimestamp
        || !latestAssistantStartAt
        || durableAssistantTimestamp >= latestAssistantStartAt - 60_000;
      const newerUserArrivedAfterAssistant = latestAssistantStartAt > 0
        && latestUserAt > latestAssistantStartAt + 1_000;
      // A status response can briefly keep the old runtime active after the
      // server has already persisted its answer. If the durable latest answer
      // matches the visible local row, this is a completion proof even when a
      // cache/replay pass accidentally left `streaming` set to true.
      const staleActiveStatusWithStreamingAnswer = status?.active === true
        && latestAssistantTurn?.role === 'ai'
        && latestAssistantTurn.streaming === true
        && !!localLatestAssistantText
        && (durableStatusAnswerMatchesLocal || durableHistoryAnswerMatchesLocal)
        && durableAnswerTimestampMatchesTurn
        && !newerUserArrivedAfterAssistant
        && !statusClaimsNewerTurn
        && (statusBelongsToCompletedTurn
          || (runStartedAt > 0 && latestAssistantStartAt > 0
            && Math.abs(runStartedAt - latestAssistantStartAt) <= 60_000));
      if (staleActiveStatusWithStreamingAnswer) {
        const localThread = __pmChat.threads[requestedSession] || [];
        if (recoveredSessionHistory.length) {
          __pmChat.threads[requestedSession] = _mergeMobileSessionThreadWithLocal(
            requestedSession,
            recoveredSessionHistory,
            localThread,
            { preserveLocalHistory: recoveredSessionHistoryPartial },
          );
        }
        const currentThread = _activeMobileThread();
        const completedTurn = currentThread.includes(latestAssistantTurn)
          ? latestAssistantTurn
          : [...currentThread].reverse().find((turn) => turn?.role === 'ai' && _mobileAssistantHasVisibleAnswer(turn));
        if (completedTurn) {
          completedTurn._pmFinalReceived = true;
          finalizeMobileLiveAiTurn(completedTurn);
        } else {
          _clearMobileActiveRun(requestedSession);
          _markMobileSessionRunning(requestedSession, false);
          _finalizeMobileMainPlanForTurn(requestedSession);
          setBusy(false);
        }
        _flushThreadRender(threadEl, body, requestedSession);
        hideReconnectingStatus();
        delete __pmChat.mobileRecoveryUncertainSince[requestedSession];
        _saveMobileThreadCache(requestedSession, _activeMobileThread());
        return;
      }
      const staleActiveStatusAfterCompletedAnswer = status?.active === true
        && latestAssistantTurn?.role === 'ai'
        && latestAssistantTurn.streaming !== true
        && _mobileAssistantHasVisibleAnswer(latestAssistantTurn)
        && (latestAssistantTurn._pmFinalReceived === true
          || Number(latestAssistantTurn.workEndedAt || 0) > 0
          || Number.isFinite(latestAssistantDurationMs))
        && latestAssistantCompletedAt > 0
        && latestUserAt <= latestAssistantCompletedAt + 1_000
        && (statusBelongsToCompletedTurn
          || (runStartedAt > 0 && runStartedAt <= latestAssistantCompletedAt + 60_000))
        && !statusClaimsNewerTurn;
      if (staleActiveStatusAfterCompletedAnswer) {
        const localThread = __pmChat.threads[requestedSession] || [];
        if (recoveredSessionHistory.length) {
          __pmChat.threads[requestedSession] = _mergeMobileSessionThreadWithLocal(
            requestedSession,
            recoveredSessionHistory,
            localThread,
            { preserveLocalHistory: recoveredSessionHistoryPartial },
          );
        }
        {
          // The answer is complete: close every live row of that turn so the
          // "Working for" trace cannot stay open until the chat is reopened.
          const mergedThread = __pmChat.threads[requestedSession] || [];
          const { finalize, drop } = selectMobileTurnRowsToFinalize(mergedThread, { hasVisibleAnswer: _mobileAssistantHasVisibleAnswer });
          if (drop.length) __pmChat.threads[requestedSession] = mergedThread.filter((row) => !drop.includes(row));
          finalize.forEach((row) => {
            row._pmFinalReceived = true;
            finalizeMobileLiveAiTurn(row, { commit: false, planFinalize: false });
          });
        }
        _activeMobileThread();
        _flushThreadRender(threadEl, body, requestedSession);
        hideReconnectingStatus();
        _clearMobileActiveRun(requestedSession);
        _markMobileSessionRunning(requestedSession, false);
        _finalizeMobileMainPlanForTurn(requestedSession);
        delete __pmChat.mobileRecoveryUncertainSince[requestedSession];
        setBusy(false);
        _saveMobileThreadCache(requestedSession, _activeMobileThread());
        return;
      }
      if (status?.active && runStartedAt > 0 && _mobileHistoryHasCompletedTurnSince(recoveredSessionHistory, runStartedAt, { activeRunKind })) {
        const localThread = __pmChat.threads[requestedSession] || [];
        __pmChat.threads[requestedSession] = _mergeMobileSessionThreadWithLocal(
          requestedSession,
          recoveredSessionHistory,
          localThread,
          { preserveLocalHistory: recoveredSessionHistoryPartial },
        ).filter((turn) => !(turn?.role === 'ai' && turn.streaming));
        _activeMobileThread();
        _flushThreadRender(threadEl, body, requestedSession);
        hideReconnectingStatus();
        _clearMobileActiveRun(requestedSession);
        _markMobileSessionRunning(requestedSession, false);
        _finalizeMobileMainPlanForTurn(requestedSession);
        setBusy(false);
        return;
      }
      if (status?.active) {
        const serverRecoveryClientRequestId = String(
          status?.run?.clientRequestId
          || status?.activeRun?.clientRequestId
          || recoveryClientRequestId
          || '',
        ).trim();
        if (serverRecoveryClientRequestId) recoveryIdentity.clientRequestId = serverRecoveryClientRequestId;
        _adoptMobileActiveRunState(requestedSession, {
          run: status?.run || status?.activeRun || null,
          stream: status?.stream || null,
          fallback: remembered,
        });
        delete __pmChat.mobileRecoveryUncertainSince[requestedSession];
        reviveFz(activeThread, aiTurn, recoveryClientRequestId);
        let hasLocalLiveHistory = !!(aiTurn?.streaming && (
          String(aiTurn.body?.text || aiTurn.content || '').trim()
          || (Array.isArray(aiTurn.processEntries) && aiTurn.processEntries.length)
          || (Array.isArray(aiTurn.liveTraceEntries) && aiTurn.liveTraceEntries.length)
        ));
        // Reuse the request's existing empty placeholder before allocating one.
        if (!aiTurn || !aiTurn.streaming) aiTurn = reuseEmptyLive(activeThread, recoveryClientRequestId) || aiTurn;
        if (!aiTurn || !aiTurn.streaming) {
          const recoveredStartedAt = Number(status?.run?.startedAt || remembered?.startedAt || 0);
          const startedAt = Number.isFinite(recoveredStartedAt) && recoveredStartedAt > 0 ? recoveredStartedAt : Date.now();
          aiTurn = {
            role: 'ai',
            streaming: true,
            time: '',
            timestamp: startedAt,
            workStartedAt: startedAt,
            body: { sender: '', text: '' },
            content: '',
            processEntries: [],
            liveTraceEntries: [],
            activeRunKind,
            agentRuntimeKind: activeRunKind,
            messageKind: activeRunSource === 'internal_watch' ? 'internal_watch_review' : undefined,
            _clientRequestId: recoveryClientRequestId || undefined,
          };
          activeThread.push(aiTurn);
          hasLocalLiveHistory = false;
        }
        aiTurn.streaming = true;
        collapseEmpty(activeThread, aiTurn);
        if (activeRunSource === 'internal_watch') aiTurn.messageKind = 'internal_watch_review';
        const statusRuntimeId = String(status?.run?.id || status?.activeRun?.id || '').trim();
        const localRuntimeId = String(aiTurn.runtimeId || remembered?.runtimeId || '').trim();
        const statusClientRequestId = recoveryClientRequestId;
        const localClientRequestId = String(aiTurn._clientRequestId || remembered?.clientRequestId || '').trim();
        const sameClientRequest = !!statusClientRequestId && !!localClientRequestId
          && statusClientRequestId === localClientRequestId;
        const clientRequestConflicts = !!statusClientRequestId && !!localClientRequestId
          && statusClientRequestId !== localClientRequestId;
        const localStartedAt = Number(aiTurn.workStartedAt || aiTurn.timestamp || remembered?.startedAt || 0) || 0;
        const statusStartedAt = Number(status?.run?.startedAt || status?.activeRun?.startedAt || 0) || 0;
        const clearlyNewerRuntime = !!statusStartedAt && !!localStartedAt && statusStartedAt > localStartedAt + 30_000;
        // Runtime IDs can legitimately change when the gateway/supervisor
        // reattaches the same user turn. Treat that as a new turn only when its
        // start boundary also proves it is newer and no stable request ID ties
        // the two sides together.
        const runtimeIdentityConflicts = !!statusRuntimeId && !!localRuntimeId
          && statusRuntimeId !== localRuntimeId && !sameClientRequest && clearlyNewerRuntime;
        const localRunIdentityConflicts = clientRequestConflicts || runtimeIdentityConflicts;
        if (recoveryClientRequestId && aiTurn && String(aiTurn._clientRequestId || '').trim() !== recoveryClientRequestId) {
          if (aiTurn._pmAdmissionPending === true || aiTurn._pmRejectedAdmission === true || !String(aiTurn._clientRequestId || '').trim()) {
            aiTurn._clientRequestId = recoveryClientRequestId;
          }
        }
        // Recovery is monotonic: a visible/cache-restored timeline belonging to
        // this runtime is richer than a checkpoint or partial replay until the
        // server proves otherwise. Foregrounding the app must never erase it.
        const canPreserveLocalTimeline = hasLocalLiveHistory && !localRunIdentityConflicts;
        const checkpointProcessLog = Array.isArray(status?.run?.checkpoint?.processEntries)
          ? status.run.checkpoint.processEntries
          : [];
        const activeRunProcessLog = recoverySteerBoundary ? [] : [
          ...checkpointProcessLog,
          ..._filterMobileProcessEntriesForActiveRun(recoveredSessionProcessLog, aiTurn, status, remembered),
        ];
        if (activeRunProcessLog.length) _mergeMobileProcessEntries(aiTurn, activeRunProcessLog);
        _mergeMobileWorkflowTraceFromProcessEntries(aiTurn);
        const rememberedLastSeq = Math.max(
          Number(__pmChat.activeRuns?.[requestedSession]?.lastSeq || 0) || 0,
          Number(remembered?.lastSeq || 0) || 0,
        );
        // A cold/foreground recovery should request missing frames, but it must
        // not automatically replace a richer local timeline. Replacement is
        // reserved for an empty trace or a positively different runtime/turn.
        const isColdReopen = remembered?.disconnected === true;
        let shouldResetForReplay = !canPreserveLocalTimeline
          && (fullRefresh || isColdReopen || force || !hasLocalLiveHistory);
        // Only a destructive replacement clears the replay cursor here. Stream
        // changes/gaps below may reset the cursor independently while retaining
        // the already-rendered timeline.
        if (shouldResetForReplay && __pmChat.activeRuns?.[requestedSession]) {
          __pmChat.activeRuns[requestedSession] = {
            ...__pmChat.activeRuns[requestedSession],
            lastSeq: 0,
            streamId: '',
          };
          _rememberMobileActiveRun(requestedSession, { lastSeq: 0, streamId: '' });
        }
        let replayAfter = shouldResetForReplay ? 0 : rememberedLastSeq;
        let replay = await loadMobileChatStreamReplay(requestedSession, replayAfter).catch(() => null);
        let events = Array.isArray(replay?.events) ? replay.events : [];
        if (!isCurrentRecoveryTarget()) return;
        const replayStreamId = String(replay?.stream?.streamId || '').trim();
        const rememberedStreamId = String(__pmChat.activeRuns?.[requestedSession]?.streamId || remembered?.streamId || '').trim();
        if (!shouldResetForReplay && replayStreamId && rememberedStreamId && replayStreamId !== rememberedStreamId) {
          // A gateway restart creates a new in-memory stream ID. Its seq=0
          // replay is a continuation, not proof that the cached pre-restart
          // timeline is stale. Reset only the dedupe cursor and merge it.
          shouldResetForReplay = !canPreserveLocalTimeline;
          replayAfter = 0;
          if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
          const run = __pmChat.activeRuns[requestedSession] || {};
          __pmChat.activeRuns[requestedSession] = { ...run, lastSeq: 0, streamId: replayStreamId };
          _rememberMobileActiveRun(requestedSession, { lastSeq: 0, streamId: replayStreamId });
          replay = await loadMobileChatStreamReplay(requestedSession, replayAfter).catch(() => replay);
          events = Array.isArray(replay?.events) ? replay.events : [];
          if (!isCurrentRecoveryTarget()) return;
        }
        const firstSeq = Math.max(0, Math.floor(Number(replay?.stream?.firstSeq || 0)) || 0);
        const replayGap = !shouldResetForReplay
          && rememberedLastSeq > 0
          && firstSeq > 0
          && firstSeq > rememberedLastSeq + 1;
        if (replayGap) {
          // The server no longer has every intermediate frame. Preserve the
          // local prefix and merge all frames the server can still provide.
          shouldResetForReplay = !canPreserveLocalTimeline;
          replayAfter = 0;
          if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
          const run = __pmChat.activeRuns[requestedSession] || {};
          __pmChat.activeRuns[requestedSession] = { ...run, lastSeq: 0, streamId: '' };
          _rememberMobileActiveRun(requestedSession, { lastSeq: 0, streamId: '' });
          replay = await loadMobileChatStreamReplay(requestedSession, replayAfter).catch(() => replay);
          events = Array.isArray(replay?.events) ? replay.events : [];
          if (!isCurrentRecoveryTarget()) return;
        }
        // A live frame that beat recovery advanced the cursor past the run's
        // earlier tool stream; rebuild that row from a full replay (IMG_2065).
        let rebuiltHead = false;
        if (!shouldResetForReplay && missingHead(aiTurn, { replayStreamId, firstSeq, steer: recoverySteerBoundary })) {
          shouldResetForReplay = true;
          rebuiltHead = true;
          replayAfter = 0;
          receipts?.clear?.(requestedSession);
          if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
          __pmChat.activeRuns[requestedSession] = { ...(__pmChat.activeRuns[requestedSession] || {}), lastSeq: 0, streamId: replayStreamId };
          _rememberMobileActiveRun(requestedSession, { lastSeq: 0, streamId: replayStreamId });
          replay = await loadMobileChatStreamReplay(requestedSession, 0).catch(() => replay);
          events = Array.isArray(replay?.events) ? replay.events : [];
          if (!isCurrentRecoveryTarget()) return;
        }
        // Plan frames can sit before the cursor; the server keeps the latest.
        if (replay?.stream?.progressState) {
          _applyMobileMainPlanProgress(replay.stream.progressState, requestedSession);
          _renderMobileMainPlanDock(mainPlanDock, requestedSession);
        }
        if (shouldResetForReplay && events.length && String(aiTurn.workflowPart || '') !== 'before_interruption') {
          _resetMobileLiveAiTurnForReplay(aiTurn, {
            startedAt: Number(replay?.stream?.startedAt || status?.run?.startedAt || remembered?.startedAt || aiTurn.workStartedAt || aiTurn.timestamp || 0),
            clientRequestId: aiTurn._clientRequestId,
          });
          if (activeRunProcessLog.length) _mergeMobileProcessEntries(aiTurn, activeRunProcessLog);
          _mergeMobileWorkflowTraceFromProcessEntries(aiTurn);
        }
        if (shouldResetForReplay && events.length && String(aiTurn.workflowPart || '') !== 'before_interruption') {
          // Live frames that landed during the replay fetch advanced the cursor
          // again, so every replayed frame looked like a duplicate and the row
          // kept only a few tail tools. The full replay owns the timeline from
          // here (no await below).
          receipts?.clear?.(requestedSession);
          __pmChat.activeRuns[requestedSession] = { ...(__pmChat.activeRuns[requestedSession] || {}), lastSeq: 0, streamId: replayStreamId };
        }
        let terminal = '';
        aiTurn._pmRecoveryReplay = true;
        beginMobileReplayRenderBatch();
        try {
          for (const frame of events) {
            if (!isCurrentRecoveryTarget()) return;
            if (!mobileReplayFrameAfterSteer(frame, recoverySteerBoundary, replayStreamId)) continue;
            const applied = applyMobileChatStreamEvent(aiTurn, replayFrameToEvent(frame));
            if (applied === 'final' || applied === 'done' || applied === 'error') {
              terminal = applied;
              break;
            }
          }
        } finally {
          endMobileReplayRenderBatch();
          delete aiTurn._pmRecoveryReplay;
        }
        if (rebuiltHead && replayStreamId) aiTurn._pmHeadVerified = replayStreamId;
        _mergeMobileWorkflowTraceFromProcessEntries(aiTurn);
        if (!isCurrentRecoveryTarget()) return;
        flushMobileReplayRenderBatch();
        if (terminal) {
          await recoverBackgroundDock(events);
          if (!isCurrentRecoveryTarget()) return;
          finalizeMobileLiveAiTurn(aiTurn);
          return;
        }
        if (!events.length && !String(aiTurn.body?.text || '').trim() && !(Array.isArray(aiTurn.processEntries) && aiTurn.processEntries.length)) {
          _appendMobileProcess(aiTurn, 'info', 'Live run is connected. Waiting for the next update.');
        }
        hideReconnectingStatus();
        const activeToolMessage = String(status?.run?.checkpoint?.connectionMessage || '').trim();
        if (shouldShowActivityPill(activeToolMessage) && !reconnectStatus.isReconnectPending()) setChatConnectionStatus(true, activeToolMessage, { mode: 'activity' });
        // Only carry a local cursor forward when it belongs to the SAME stream as
        // this replay. A gateway restart (or steer continuation) starts a new
        // stream at seq 1; merging the old stream's high lastSeq here made every
        // new tool frame look like a duplicate until the thread was reopened.
        const resumedStreamId = String(replay?.stream?.streamId || __pmChat.activeRuns?.[requestedSession]?.streamId || remembered?.streamId || '').trim();
        const cursorFor = (source) => (
          source && resumedStreamId && String(source.streamId || '').trim() === resumedStreamId
            ? (Number(source.lastSeq || 0) || 0)
            : 0
        );
        const resumedLastSeq = Math.max(
          Number(replay?.stream?.lastSeq || 0) || 0,
          cursorFor(__pmChat.activeRuns?.[requestedSession]),
          cursorFor(remembered),
        );
        if (__pmChat.activeRuns?.[requestedSession]) {
          __pmChat.activeRuns[requestedSession] = {
            ...__pmChat.activeRuns[requestedSession],
            streamId: resumedStreamId,
            lastSeq: resumedLastSeq,
          };
        }
        _rememberMobileActiveRun(requestedSession, {
          startedAt: status.run?.startedAt || remembered?.startedAt,
          disconnected: false,
          streamId: resumedStreamId,
          lastSeq: resumedLastSeq,
        });
        await recoverBackgroundDock(events);
        if (!isCurrentRecoveryTarget()) return;
        renderThreadNow();
        // Preserve the complete in-progress trace across an immediate hard
        // reload (service-worker takeover) or an iOS process eviction.
        _saveMobileThreadCache(requestedSession, _activeMobileThread());
        setBusy(true);
        return;
      }

      const replay = await loadMobileChatStreamReplay(requestedSession, 0).catch(() => null);
      if (!isCurrentRecoveryTarget()) return;
      const replayEvents = Array.isArray(replay?.events) ? replay.events : [];
      await recoverBackgroundDock(replayEvents);
      if (!isCurrentRecoveryTarget()) return;
      const session = await loadMobileChatSession(requestedSession).catch(() => null);
      if (!isCurrentRecoveryTarget()) return;
      _rememberMobileSessionGoal(session, requestedSession);
      _renderMobileGoalPill(goalStrip, requestedSession);
      const history = Array.isArray(session?.history) ? session.history : [];
      const localThread = Array.isArray(__pmChat.threads?.[requestedSession])
        ? __pmChat.threads[requestedSession]
        : [];
      // `_clearMobileLiveRunForSession` removes streaming rows in place. Keep
      // a separate array for the final merge so a transient inactive/recovered
      // read cannot erase the only copy of the current stream before the
      // server snapshot is reconciled.
      const localThreadBeforeClear = localThread.slice();
      const inactiveRecoveryClientRequestId = String(
        status?.run?.clientRequestId
        || status?.activeRun?.clientRequestId
        || remembered?.clientRequestId
        || '',
      ).trim();
      const latestLocalAssistant = _findLatestAssistantTurn(localThread);
      const inactiveFallbackMatchesRequest = canRecoverMobileStreamingTurn(latestLocalAssistant, inactiveRecoveryClientRequestId);
      let localAiTurn = _findMobileRecoverableAssistantTurn(localThread, inactiveRecoveryClientRequestId)
        || (inactiveFallbackMatchesRequest ? latestLocalAssistant : null);
      const inactiveSteerUser = localAiTurn?.workflowPart === 'interruption_response'
        ? [...localThread].reverse().find((turn) => turn?.role === 'user'
          && String(turn.workflowGroupId || '') === String(localAiTurn.workflowGroupId || '')
          && String(turn.workflowPart || '') === 'interruption')
        : null;
      const replayStillActive = replay?.active === true || replay?.stream?.active === true;
      if (!isCurrentRecoveryTarget()) return;
      if (localAiTurn && replayEvents.length) {
        _adoptMobileActiveRunState(requestedSession, {
          run: status?.run || status?.activeRun || null,
          stream: replay?.stream || null,
          fallback: remembered,
        });
        let terminal = '';
        localAiTurn._pmRecoveryReplay = true;
        beginMobileReplayRenderBatch();
        try {
          for (const frame of replayEvents) {
            if (!isCurrentRecoveryTarget()) return;
            if (!mobileReplayFrameAfterSteer(frame, inactiveSteerUser, replay?.stream?.streamId)) continue;
            const applied = applyMobileChatStreamEvent(localAiTurn, replayFrameToEvent(frame));
            if (applied === 'final' || applied === 'done' || applied === 'error') {
              terminal = applied;
              break;
            }
          }
        } finally {
          endMobileReplayRenderBatch();
          delete localAiTurn._pmRecoveryReplay;
        }
        _mergeMobileWorkflowTraceFromProcessEntries(localAiTurn);
        if (isCurrentRecoveryTarget()) flushMobileReplayRenderBatch();
        if (terminal || localAiTurn._pmFinalReceived) {
          if (!isCurrentRecoveryTarget()) return;
          finalizeMobileLiveAiTurn(localAiTurn);
          delete __pmChat.mobileRecoveryUncertainSince[requestedSession];
          void drainLocalMobileQueue(requestedSession);
          return;
        }
      }
      const recoveryStartedAt = Number(
        remembered?.startedAt
        || replay?.stream?.startedAt
        || localAiTurn?.workStartedAt
        || localAiTurn?.timestamp
        || 0,
      ) || 0;
      const completedDurableTurn = recoveryStartedAt > 0
        && _mobileHistoryHasCompletedTurnSince(history, recoveryStartedAt, {});
      const gatewayRestartContinuity = _mobileHistoryHasGatewayRestartContinuity(history, recoveryStartedAt);
      if (holdStreamingTurn({ replayStillActive, localTurnStreaming: localAiTurn?.streaming, completedDurableTurn, gatewayRestartContinuity })) {
        if (!isCurrentRecoveryTarget()) return;
        _adoptMobileActiveRunState(requestedSession, {
          run: status?.run || status?.activeRun || null,
          stream: replay?.stream || null,
          fallback: remembered,
        });
        _rememberMobileActiveRun(requestedSession, { disconnected: true });
        // Waiting on run status is not a lost connection; only say so when it is.
        if (window.ws?.readyState !== 1) setChatConnectionStatus(true, 'Reconnecting to Prometheus');
        collapseEmpty(__pmChat.threads[requestedSession], localAiTurn);
        setBusy(true);
        renderThreadNow();
        const uncertainSince = Number(__pmChat.mobileRecoveryUncertainSince[requestedSession] || 0) || Date.now();
        __pmChat.mobileRecoveryUncertainSince[requestedSession] = uncertainSince;
        const graceElapsed = Date.now() - uncertainSince >= 15_000;
        if (!graceElapsed || replayStillActive) {
          scheduleMobileRunRecovery(2000, { force: true, fullRefresh: false });
          return;
        }
        if (localAiTurn?.streaming) {
          _appendMobileProcess(localAiTurn, 'warn', 'The live connection ended before a terminal frame. The visible tool trace was preserved; you can continue from here.');
          finalizeMobileLiveAiTurn(localAiTurn);
        }
        delete __pmChat.mobileRecoveryUncertainSince[requestedSession];
        return;
      }
      // Run-status/replay are now authoritative: only remove the cached
      // streaming turn after a terminal replay or durable history proves that
      // the active request is over. A single false inactive read must never
      // erase a richer tool trace while another tab is still working.
      if (!isCurrentRecoveryTarget()) return;
      _clearMobileLiveRunForSession(requestedSession);
      if (history.length) {
        const merge = resolveRestartMerge({
          completedDurableTurn,
          gatewayRestartContinuity,
          localThread,
          localThreadBeforeClear,
          historyPageIsPartial: _mobileHistoryPageIsPartial(session, history),
          hasProtectedLocalContinuity: _mobileHistoryHasProtectedLocalContinuity(localThreadBeforeClear),
        });
        __pmChat.threads[requestedSession] = _mergeMobileSessionThreadWithLocal(requestedSession, history, merge.thread, {
          preserveLocalHistory: merge.preserveLocalHistory,
        });
        _activeMobileThread();
        _flushThreadRender(threadEl, body, requestedSession);
        if (!silent) pmToast('Recovered latest mobile chat result.', 'success');
      }
      delete __pmChat.mobileRecoveryUncertainSince[requestedSession];
      setBusy(false);
      void drainLocalMobileQueue(requestedSession);
    } catch (err) {
      const rememberedRun = _readMobileActiveRun(requestedSession);
      // A planned restart marks the run restart-suspended, not disconnected, so
      // a recovery that ran while the gateway was still down never retried and
      // the resumed turn stayed frozen until the thread was reopened. Retry
      // quickly while the gateway reports it is restarting.
      const gatewayRestarting = err?.code === 'GATEWAY_RESTARTING' || isRestartSuspended(rememberedRun);
      if (rememberedRun?.disconnected || gatewayRestarting) {
        scheduleMobileRunRecovery(gatewayRestarting ? 1000 : 2500, { force: gatewayRestarting, fullRefresh });
      }
      if (!silent) pmToast(`Recovery check failed: ${err.message || err}`, 'warn');
    }
  }

  // A cold session load starts recovery after hydration. Do not race it with a
  // second full refresh that can replace a complete replay with a partial tail.
  void refreshMobileQuestionRecovery();
  if (!initialSessionLoadPending) {
    refreshMobileRunRecovery({ silent: true, force: true, fullRefresh: true });
  }
  if (requestedSession && requestedSession !== MOBILE_CHAT_SESSION_ID) {
    markMobileChatSessionRead(requestedSession, Date.now()).catch(() => {});
  }

  function _composerHasOutboundContent() {
    const text = _pmGetComposerValue(input);
    return !!(text.trim() || getPendingAttachments().length);
  }

  function protectStop() {
    const until = __pmChat.stopSoftLockUntil = Date.now() + 5000;
    requestAnimationFrame(() => {
      if (sendBtn.isConnected && __pmChat.stopSoftLockUntil === until) __pmChat.stopSoftLockUntil = Date.now() + 5000;
    });
    clearTimeout(stopTimer);
    stopTimer = null;
  }
  function updateComposerSubmitState(sessionForBusy = requestedSession) {
    if (composerSending) {
      sendBtn.disabled = true;
      sendBtn.title = 'Sending…';
      sendBtn.setAttribute('aria-label', sendBtn.title);
      sendBtn.innerHTML = '<span aria-hidden="true">•••</span>';
      return;
    }
    if (messageComposerEdit) {
      sendBtn.disabled = messageComposerEdit.submitting || !input.value.trim();
      sendBtn.classList.remove('is-abort', 'is-voice', 'is-stop-locked');
      sendBtn.style.opacity = '';
      sendBtn.title = messageComposerEdit.saveQueueEdit ? 'Save queued message' : 'Save and resend';
      sendBtn.setAttribute('aria-label', sendBtn.title);
      sendBtn.innerHTML = ICONS.send;
      updateComposerExpandedState();
      return;
    }
    const sid = String(sessionForBusy || requestedSession || MOBILE_CHAT_SESSION_ID);
    // The composer belongs to the requested route. Do not let a run in a
    // different chat session turn a fresh/new-chat composer into a stop button.
    const sessionBusy = !!__pmChat.activeRuns?.[sid]?.busy;
    const questionPending = !!_getPendingQuestionForSession(sid);
    const shouldSubmitQuestion = questionPending;
    const empty = !questionPending && !_composerHasOutboundContent();
    const shouldAbort = empty && sessionBusy;
    const shouldVoice = empty && !sessionBusy;
    sendBtn.classList.toggle('is-abort', shouldAbort);
    const stopLocked = shouldAbort && Date.now() < Number(__pmChat.stopSoftLockUntil || 0);
    sendBtn.disabled = stopLocked;
    if (stopLocked && !stopTimer) stopTimer = setTimeout(() => {
      stopTimer = null;
      if (sendBtn.isConnected) updateComposerSubmitState();
    }, __pmChat.stopSoftLockUntil - Date.now());
    sendBtn.classList.toggle('is-stop-locked', stopLocked);
    sendBtn.style.opacity = stopLocked ? '0.45' : '';
    sendBtn.classList.toggle('is-voice', shouldVoice);
    const label = shouldSubmitQuestion ? 'Submit answer' : shouldAbort ? 'Stop' : shouldVoice ? 'Start voice mode' : sessionBusy ? 'Queue message' : 'Send';
    sendBtn.title = shouldAbort ? 'Stop Prometheus' : label;
    sendBtn.innerHTML = shouldAbort
      ? `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>`
      : shouldVoice
        ? `<img class="pm-send-voice-icon" src="${PM_CHAT_VOICE_ICON_SRC}" alt="" aria-hidden="true" />`
      : ICONS.send;
    sendBtn.setAttribute('aria-label', label);
    updateComposerExpandedState();
  }

  // Streamed questions can change the submit action without an input event.
  const previousQuestionComposerBridge = window.__pmMobileQuestionComposerChanged;
  const currentQuestionComposerBridge = (sessionId = requestedSession) => {
    const sid = String(sessionId || requestedSession || '').trim();
    if (sid && sid !== String(requestedSession || '').trim()) return;
    updateComposerSubmitState(requestedSession);
    updateChatComposerSpace();
  };
  window.__pmMobileQuestionComposerChanged = currentQuestionComposerBridge;

  function setBusy(busy, sessionForBusy = requestedSession) {
    const sid = String(sessionForBusy || requestedSession || MOBILE_CHAT_SESSION_ID);
    const wasBusy = !!__pmChat.activeRuns?.[sid]?.busy;
    _markMobileSessionRunning(sid, !!busy);
    if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
    if (busy && !wasBusy) {
      protectStop();
    }
    if (busy) {
      __pmChat.activeRuns[sid] = {
        ...(__pmChat.activeRuns[sid] || {}),
        busy: true,
        busySince: (wasBusy && Number(__pmChat.activeRuns[sid]?.busySince || 0)) || Date.now(),
      };
    } else {
      delete __pmChat.activeRuns[sid];
    }
    __pmChat.busy = Object.values(__pmChat.activeRuns).some((run) => run?.busy);
    if (wasBusy !== !!busy) invalidateMobileDrawerSessions('chat-run-state');
    const activeSid = String(__pmChat.activeSessionId || requestedSession || MOBILE_CHAT_SESSION_ID);
    updateComposerSubmitState(sid);
    _renderMobileQueuedPromptsPanel(activeSid);
  }
  setBusy(!!__pmChat.activeRuns[requestedSession]?.busy);
  _renderMobileQueuedPromptsPanel(requestedSession);

  const localQueueDrains = new Set();
  durableQueue = createMobileDurableQueue({
    panel: page.querySelector('#pm-mobile-durable-queue'),
    target: () => requestedSession === MOBILE_CHAT_SESSION_ID || voiceRoomTranscript ? null : {
      sessionId: requestedSession, gatewayId: currentChatGateway()?.gatewayId,
    },
    openEditor: (row, save) => startMobileComposerEditor(-1, row.message, save),
    pinFetch: pinMobileGatewayFetch, report: pmToast, escape: escapeHtml,
    runtimeId: () => _readMobileActiveRun(requestedSession)?.runtimeId,
    upload: (files, fetch) => uploads.queue(requestedSession, files, fetch),
  });
  const uploads = createMobileUploads({
    send: _uploadMobileChatAttachments, isShown: (sid) => page.isConnected && requestedSession === sid,
    showStatus: (text) => setChatConnectionStatus(true, text), hideStatus: () => setChatConnectionStatus(false),
  });

  function renderThreadNow() {
    _flushThreadRender(threadEl, body, requestedSession);
    // A reload during /compact joins the same gateway operation by request id.
    if (requestedSession && requestedSession !== MOBILE_CHAT_SESSION_ID) mobileManualCompact().resumeFromTranscript(requestedSession);
  }

  // Recovery replay can apply hundreds of frames (tool calls/results, model
  // tool-prep events, plan updates) in one synchronous loop. Rendering the
  // live row after every frame froze the phone before the trace appeared on
  // long threads, so replay defers rendering and paints once when it ends.
  let mobileReplayRenderDepth = 0;
  let mobileReplayRenderDirty = false;
  function beginMobileReplayRenderBatch() {
    mobileReplayRenderDepth += 1;
  }
  function endMobileReplayRenderBatch() {
    mobileReplayRenderDepth = Math.max(0, mobileReplayRenderDepth - 1);
  }
  function flushMobileReplayRenderBatch() {
    if (mobileReplayRenderDepth > 0 || !mobileReplayRenderDirty) return;
    mobileReplayRenderDirty = false;
    _renderMobileMainPlanDock(mainPlanDock, requestedSession);
    renderThreadNow();
    updateChatComposerSpace();
  }

  function renderStreamingThreadNow() {
    if (mobileReplayRenderDepth > 0) {
      mobileReplayRenderDirty = true;
      return;
    }
    const timerKey = String(requestedSession || 'chat');
    mobileStreamRenderScheduler.cancel(`mobile:thread:${timerKey}`);
    mobileStreamRenderScheduler.cancel(`mobile:patch:${timerKey}`);
    if (!_patchLatestMobileStreamingMessage(threadEl, body, requestedSession)) {
      _flushThreadRender(threadEl, body, requestedSession);
    }
  }

  function renderThreadSoon() {
    if (mobileReplayRenderDepth > 0) {
      mobileReplayRenderDirty = true;
      return;
    }
    if (!_scheduleMobileStreamingPatch(threadEl, body, requestedSession, 16)) {
      _scheduleThreadRender(threadEl, body, requestedSession, 16);
    }
  }
  // Reasoning deltas arrive token-by-token (Anthropic thinking is long). Re-rendering the
  // whole thread every 16ms made the chat unusable (Raul, 2026-11-12), so paint them ~8x/s.
  function renderThreadReasoningSoon() {
    if (!_scheduleMobileStreamingPatch(threadEl, body, requestedSession, 120)) {
      _scheduleThreadRender(threadEl, body, requestedSession, 120);
    }
  }

  function _currentChatVoiceSessionLabel() {
    const sid = String(requestedSession || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim();
    if (sid === MOBILE_CHAT_SESSION_ID) return 'Mobile - New Chat';
    const firstText = String((__pmChat.threads?.[sid] || []).find((turn) => turn?.role === 'user')?.body?.text || '').trim();
    return firstText ? `Mobile - ${firstText.slice(0, 42)}` : 'Mobile - Chat';
  }

  async function _setChatVoiceTarget() {
    const sid = String(requestedSession || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
    // Opening voice from the transcript of a Voice Room is the sole chat-page
    // path that deliberately restores that room and its participants.
    if (sid.startsWith('voice_room_')) {
      const loaded = await _loadDurableMobileVoiceRoom(sid);
      if (!loaded) throw new Error('Could not restore this Voice Room.');
      return;
    }
    // Every ordinary chat, including a pristine New Chat, must sever a stale
    // room binding before mounting inline voice. Otherwise the room router can
    // hijack the first transcription despite the chat appearing brand new.
    _exitMobileVoiceRoomForFreshChat('ordinary_chat_voice_open');
    __pmVoice.target = { kind: 'main' };
    __pmVoice.targetSessionId = sid;
    __pmVoice.targetSessionLabel = _currentChatVoiceSessionLabel();
    __pmVoice.targetSessionChannel = 'mobile';
    __pmVoice.targetSessionForced = true;
    if (__pmVoice.activeVoiceRuntime && String(__pmVoice.activeVoiceRuntime.sessionId || '').trim() !== sid) {
      __pmVoice.activeVoiceRuntime.isStreamActive = false;
      __pmVoice.activeVoiceRuntime = null;
    }
    if (__pmRealtimeAgent?.conn && String(__pmRealtimeAgent.conn.sessionId || '').trim() !== sid) {
      _stopMobileRealtimeAgentContextRefreshLoop();
      _mobileRealtimeAgentDisableAlwaysListening();
    }
  }

  function _setChatVoiceActive(active) {
    const enabled = !!active;
    if (enabled && modeLauncher && !composerModeOpen) {
      setChatComposerMode(true, {
        animate: false,
        preserveScroll: false,
        reason: 'voice',
        update: false,
      });
    }
    const thread = Array.isArray(__pmChat.threads?.[requestedSession]) ? __pmChat.threads[requestedSession] : [];
    const newChatVoice = !thread.some((message) => ['user', 'ai', 'assistant'].includes(String(message?.role || '').toLowerCase()));
    const hideNewChatContext = enabled && newChatVoice;
    if (hideNewChatContext) closeTargetPopover();
    contextDock?.classList.toggle('pm-chat-context-dock-voice-hidden', hideNewChatContext);
    contextDock?.setAttribute('aria-hidden', hideNewChatContext ? 'true' : 'false');
    form?.classList.toggle('is-voice-active', enabled);
    body?.classList.toggle('pm-chat-voice-occluded', enabled);
    document.body?.classList.toggle('pm-chat-voice-active', enabled);
    document.body?.classList.toggle('pm-chat-voice-new-chat', enabled && newChatVoice);
    document.body?.classList.toggle('pm-chat-voice-existing-chat', enabled && !newChatVoice);
    if (chatVoiceShell) chatVoiceShell.hidden = !enabled;
    if (chatVoiceHost) chatVoiceHost.hidden = !enabled;
    updateChatComposerSpace();
  }

  function syncMobileBackgroundSpawnDockToComposer(composerRect = null) {
    const pinned = pinChrome({ rect: composerRect, form, page, goalStrip, planDock: mainPlanDock, agentDock: backgroundSpawnDock, jumpButton: scrollLatestBtn });
    if (!backgroundSpawnDock) return;
    const keyboardPinned = pinned && typeof pinned === 'object';
    const pinnedBottom = keyboardPinned ? null : pinned;
    if (backgroundSpawnDock.hidden || !form) {
      backgroundSpawnDock.style.removeProperty('top');
      backgroundSpawnDock.style.removeProperty('bottom');
      backgroundSpawnDock.style.removeProperty('left');
      backgroundSpawnDock.style.removeProperty('right');
      return;
    }
    const rect = composerRect || form.getBoundingClientRect?.();
    const visualViewport = window.visualViewport;
    const viewportWidth = Number(
      visualViewport?.width
        || window.innerWidth
        || document.documentElement?.clientWidth
        || 0,
    );
    const viewportHeight = Number(
      visualViewport?.height
        || window.innerHeight
        || document.documentElement?.clientHeight
        || 0,
    );
    const viewportLeft = Number(visualViewport?.offsetLeft || 0) || 0;
    const viewportTop = Number(visualViewport?.offsetTop || 0) || 0;
    const composerTop = Number(rect?.top || 0) - viewportTop;
    if (!Number.isFinite(viewportHeight) || viewportHeight <= 0 || !Number.isFinite(composerTop)) return;
    // Keyboard up: pinChrome placed it in the composer's own fixed-top space.
    if (!keyboardPinned) {
      const bottom = pinnedBottom ?? Math.max(0, Math.round(viewportHeight - composerTop + 8));
      backgroundSpawnDock.style.setProperty('bottom', `${bottom}px`);
      alignAbove(backgroundSpawnDock, Number(rect?.top) - Math.max(0, bottom - Math.round(viewportHeight - composerTop + 8)));
    }

    // The resting composer uses a responsive chrome inset, while a focused
    // composer expands to the 10px edge inset. Lock the expanded background
    // dock to the measured composer box so both states stay exactly the same
    // width. A collapsed count pill keeps its own centered, content-sized
    // geometry and must not inherit these edge anchors.
    const composerLeft = Number(rect?.left);
    const composerRight = Number(rect?.right);
    const canMeasureHorizontal = backgroundSpawnDock.classList.contains('is-collapsed') === false
      && Number.isFinite(viewportWidth)
      && viewportWidth > 0
      && Number.isFinite(composerLeft)
      && Number.isFinite(composerRight)
      && composerRight > composerLeft;
    if (canMeasureHorizontal) {
      const left = Math.max(0, Math.round(composerLeft - viewportLeft));
      const right = Math.max(0, Math.round(viewportWidth - (composerRight - viewportLeft)));
      backgroundSpawnDock.style.setProperty('left', `${left}px`);
      backgroundSpawnDock.style.setProperty('right', `${right}px`);
    } else {
      backgroundSpawnDock.style.removeProperty('left');
      backgroundSpawnDock.style.removeProperty('right');
    }
  }

  function updateChatComposerSpace() {
    if (chatComposerSpaceRaf) cancelAnimationFrame(chatComposerSpaceRaf);
    chatComposerSpaceRaf = requestAnimationFrame(() => {
      chatComposerSpaceRaf = 0;
      if (!body || !form) return;
      const scrollSnapshot = _mobileChatScrollSnapshot(body);
      const previousSpace = Math.max(0, Number.parseFloat(body.style.getPropertyValue('--pm-chat-composer-space')) || 170);
      const composerRect = form.getBoundingClientRect?.();
      const height = Math.ceil(composerRect?.height || 0);
      const queuedPanel = page?.querySelector?.('#pm-mobile-queue-stack');
      const queuedHeight = queuedPanel && !queuedPanel.hidden
        ? Math.ceil(queuedPanel.getBoundingClientRect?.().height || 0)
        : 0;
      const goalHeight = goalStrip && !goalStrip.hidden
        ? Math.ceil(goalStrip.getBoundingClientRect?.().height || 0)
        : 0;
      const connectionHeight = connectionStatus && !connectionStatus.hidden
        ? Math.ceil(connectionStatus.getBoundingClientRect?.().height || 0)
        : 0;
      const toolProgressHeight = toolProgressDock && !toolProgressDock.hidden
        ? Math.ceil(toolProgressDock.getBoundingClientRect?.().height || 0)
        : 0;
      page?.style?.setProperty?.('--pm-composer-live-height', `${height}px`);
      if (height) page?.style?.setProperty?.('--pm-composer-top-gap', `${Math.ceil(innerHeight - composerRect.top)}px`);
      syncContextDockToComposer();
      page?.style?.setProperty?.('--pm-queued-live-height', `${queuedHeight}px`);
      page?.style?.setProperty?.('--pm-goal-live-height', `${goalHeight}px`);
      page?.style?.setProperty?.('--pm-connection-live-height', `${connectionHeight}px`);
      page?.style?.setProperty?.('--pm-tool-progress-live-height', `${toolProgressHeight}px`);
      const dockHeight = backgroundSpawnDock && !backgroundSpawnDock.hidden
        ? Math.ceil(backgroundSpawnDock.getBoundingClientRect?.().height || 0)
        : 0;
      syncMobileBackgroundSpawnDockToComposer(composerRect);
      const overlayDockHeight = dockHeight;
      const planDockHeight = mainPlanDock && !mainPlanDock.hidden
        ? Math.ceil(mainPlanDock.getBoundingClientRect?.().height || 0)
        : 0;
      const goalAgentPillsPaired = page?.classList?.contains('pm-runtime-goal-agent-pills-paired') === true;
      const runtimeDockHeight = Math.max(overlayDockHeight, planDockHeight);
      const runtimeSurfaceHeight = goalAgentPillsPaired ? 0 : Math.max(dockHeight, planDockHeight);
      const stackedGoalHeight = goalAgentPillsPaired ? Math.max(dockHeight, planDockHeight, goalHeight) : goalHeight;
      page?.style?.setProperty?.('--pm-goal-live-height', `${stackedGoalHeight}px`);
      page?.style?.setProperty?.('--pm-background-dock-live-height', `${goalAgentPillsPaired ? 0 : dockHeight}px`);
      page?.style?.setProperty?.('--pm-main-plan-live-height', `${planDockHeight}px`);
      page?.style?.setProperty?.('--pm-scroll-latest-stack-height', `${queuedHeight + stackedGoalHeight + toolProgressHeight + runtimeSurfaceHeight + connectionHeight}px`);
      const hasExpandedSurface = goalStrip?.dataset?.expanded === 'true'
        || mainPlanDock?.classList?.contains('is-open')
        || backgroundSpawnDock?.classList?.contains('is-open');
      const clearance = hasExpandedSurface || connectionHeight || queuedHeight ? 78 : (runtimeDockHeight ? 46 : 34);
      const live = page.querySelector('.pm-task-live-dock:not([hidden]):not(.is-inline)');
      const liveHeight = live ? Math.ceil(live.getBoundingClientRect().height) + 8 : 0;
      const liveExtra = page.classList.contains('pm-task-live-shared') ? Math.max(0, liveHeight - Math.max(runtimeDockHeight, goalHeight)) : liveHeight;
      const space = Math.max(170 + liveExtra, height + liveExtra + queuedHeight + stackedGoalHeight + toolProgressHeight + runtimeSurfaceHeight + connectionHeight + clearance);
      body.style.setProperty('--pm-chat-composer-space', `${space}px`);
      if (form.classList.contains('is-voice-active') && chatVoiceShell && !chatVoiceShell.hidden) {
        const bodyRect = body.getBoundingClientRect?.();
        const shellRect = chatVoiceShell.getBoundingClientRect?.();
        const occlusionTop = Math.max(0, Math.floor((shellRect?.top || 0) - (bodyRect?.top || 0)));
        body.style.setProperty('--pm-chat-voice-occlusion-top', `${occlusionTop}px`);
      } else {
        body.style.removeProperty('--pm-chat-voice-occlusion-top');
      }
      // Settle the new inset before restoring the bottom anchor.
      void body.scrollHeight;
      // While the composer owns the iOS keyboard, leave document scroll alone.
      const composerOwnsKeyboard = document.body?.classList?.contains('pm-keyboard-open')
        || document.activeElement === input
        || (sideSheet?.classList?.contains('open') && document.activeElement === sideInput);
      const lockedScrollTop = composerModeScrollLockTop;
      composerModeScrollLockTop = null;
      if (lockedScrollTop != null) {
        const scrollTarget = _mobileChatScrollTarget(body);
        const restoreComposerModeScroll = () => {
          if (!scrollTarget) return;
          const maxScrollTop = Math.max(0, scrollTarget.scrollHeight - scrollTarget.clientHeight);
          scrollTarget.scrollTop = Math.min(Math.max(0, lockedScrollTop), maxScrollTop);
        };
        restoreComposerModeScroll();
        requestAnimationFrame(restoreComposerModeScroll);
      } else if (!composerOwnsKeyboard && scrollSnapshot.nearBottom && space !== previousSpace) {
        // Bypass the 72px guard once, before the next gesture.
        const target = _mobileChatScrollTarget(body);
        target?.scrollTo({ top: target.scrollHeight, behavior: 'instant' });
      } else if (!composerOwnsKeyboard) _restoreMobileChatScroll(body, scrollSnapshot);
      const reduceMotion = window.PROM_READING?.reduceMotion?.() ?? window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      const shift = Math.max(-64, Math.min(64, space - previousSpace));
      // No transcript WAAPI shift during the keyboard hand-off (iOS flicker).
      if (scrollSnapshot.nearBottom && !reduceMotion && !composerOwnsKeyboard && Math.abs(shift) >= 2 && typeof threadEl?.animate === 'function') {
        let currentOffset = 0;
        try {
          const matrix = new DOMMatrixReadOnly(getComputedStyle(threadEl).transform);
          currentOffset = Number.isFinite(matrix.m42) ? matrix.m42 : 0;
        } catch {}
        chatComposerShiftAnimation?.cancel?.();
        chatComposerShiftAnimation = threadEl.animate(
          [
            { transform: `translate3d(0, ${currentOffset + shift}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: 300, easing: 'cubic-bezier(.22,.74,.22,1)', fill: 'none' },
        );
        chatComposerShiftAnimation.addEventListener?.('finish', () => {
          chatComposerShiftAnimation = null;
        }, { once: true });
      } else if (reduceMotion || composerOwnsKeyboard) {
        chatComposerShiftAnimation?.cancel?.();
        chatComposerShiftAnimation = null;
      }
    });
  }

  window.__pmRenderActiveChatThread = renderThreadSoon;

  // These composer-adjacent surfaces can grow without a new render (live agent
  // output, plan progress, font wrapping, viewport rotation). Observing their
  // actual boxes keeps the chat inset correct for every open/close path rather
  // than relying on each feature to remember to request a remeasurement.
  const chatSurfaceResizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      if (_pmKbFocusActive) { _pmKbScheduleComposerPositionRepair(true); _scheduleKeyboardOffset(); }
      updateChatComposerSpace();
    })
    : null;
  [form, connectionStatus, toolProgressDock, mainPlanDock, backgroundSpawnDock, goalStrip, page?.querySelector?.('#pm-mobile-queue-stack'), page?.querySelector?.('.pm-task-live-dock'), page?.querySelector?.('#pm-mobile-runtime-pills')]
    .filter(Boolean)
    .forEach((surface) => chatSurfaceResizeObserver?.observe(surface));

  const updateScrollLatestButton = () => {
    if (!scrollLatestBtn || !body) return;
    // The snapshot reports `gap` (px below the viewport). Reading a missing
    // field made the comparison always false, so the arrow showed even when
    // the thread had nothing to scroll.
    const { gap } = _mobileChatScrollSnapshot(body, 0) || {};
    scrollLatestBtn.hidden = !(Number.isFinite(gap) && gap >= 150);
  };
  const syncBackgroundDockOnScroll = () => syncMobileBackgroundSpawnDockToComposer();
  let lastHistoryScrollTop = Number(_mobileChatScrollTarget(body)?.scrollTop || 0);
  let historyLoadInFlight = null;
  async function loadOlderMobileMessages() {
    if (historyLoadInFlight || __pmChat.activeSessionId !== requestedSession) return historyLoadInFlight;
    const timelineEntries = _mobileTimelineEntries(requestedSession);
    const timelineKey = `mobile:main:${requestedSession}`;
    if (mobileTimelineController.peek(timelineKey)?.omittedBefore > 0) {
      mobileTimelineController.stepEarlier(timelineKey, timelineEntries);
      _renderThread(threadEl, requestedSession);
      return null;
    }
    const pagination = __pmChat.historyPagination?.[requestedSession] || {};
    // The first gateway page never arrived: load it instead of an older page.
    const firstPage = pagination.unloaded === true;
    const olderCursor = String(pagination.olderCursor || '').trim();
    if (!firstPage && (!pagination.historyTruncated || !olderCursor)) return null;
    pagination.loading = true;
    __pmChat.historyPagination[requestedSession] = pagination;
    mobileChatRuntimeAdapter.setPaging(requestedSession,{ loadingOlder:true,error:null });
    _renderThread(threadEl, requestedSession);
    historyLoadInFlight = (firstPage ? fetchMobileFirstHistoryPage().then((session) => {
      if (__pmChat.activeSessionId === requestedSession) applyMobileSessionHistoryPage(session);
      return {};
    }) : mobileChatRuntimeAdapter.loadOlderPage(requestedSession, {
      before: olderCursor,
      limit: PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE,
    })).then(({ applied }) => {
      if (!applied) return;
      // The server page is a real prepend. Expand the retained timeline range
      // to include the new oldest block before repainting, so the existing
      // newer block remains in place instead of being replaced by the page.
      mobileTimelineController.retainEarlier(
        timelineKey,
        _mobileTimelineEntries(requestedSession),
      );
      _renderThread(threadEl, requestedSession);
      _scheduleMobileThreadCacheSave(requestedSession, 120);
    }).catch((err) => {
      pagination.loading = false;
      _renderThread(threadEl, requestedSession);
      pmToast(`Could not load earlier messages: ${err?.message || 'Unknown error'}`, 'error');
    }).finally(() => {
      historyLoadInFlight = null;
    });
    return historyLoadInFlight;
  }
  const maybeLoadOlderOnScroll = () => {
    const scrollTop = Number(_mobileChatScrollTarget(body)?.scrollTop || 0);
    const isUpwardScroll = scrollTop < lastHistoryScrollTop - 2;
    lastHistoryScrollTop = scrollTop;
    const timelineKey = `mobile:main:${requestedSession}`;
    const keyedScroll = captureKeyedScrollState(threadEl, _mobileChatScrollTarget(body));
    // Reaching the bottom must always restore tail mode. The previous
    // omittedAfter guard refused to follow the tail in exactly the stuck state
    // it was meant to protect, so a dropped newest message could not recover by
    // scrolling down. Re-anchor only on a genuine upward scroll so downward and
    // programmatic layout scrolls cannot pin the window to an older row.
    if (keyedScroll.nearBottom) mobileTimelineController.followTail(timelineKey);
    else if (isUpwardScroll && keyedScroll.anchorKey) mobileTimelineController.anchorKey(timelineKey, keyedScroll.anchorKey);

    if (isUpwardScroll && scrollTop <= 80) loadOlderMobileMessages();
  };
  let historyTouchStart = null;
  const composerHasDraftContent = () => !!(
    String(_pmGetComposerValue(input) || '').trim()
    || getPendingAttachments().length
    || pmSelectedComposerSkillIds?.length
    || pmSelectedComposerSkillIds?.size
    || pmSelectedComposerSkills?.length
    || pmSelectedComposerSkills?.size
    || form?.classList.contains('has-pending-question')
  );
  const onHistoryTouchStart = (event) => {
    const touch = event.touches?.[0];
    historyTouchStart = touch && composerModeOpen
      ? { x: touch.clientX, y: touch.clientY }
      : null;
  };
  const onHistoryTouchMove = (event) => {
    if (!historyTouchStart || !composerModeOpen) return;
    const touch = event.touches?.[0];
    if (!touch) return;
    const dx = touch.clientX - historyTouchStart.x;
    const dy = touch.clientY - historyTouchStart.y;
    if (dy < 48 || Math.abs(dx) > Math.abs(dy) * .7) return;
    historyTouchStart = null;
    if (composerHasDraftContent()
      || attachSheet?.classList.contains('open')
      || ['pm-mobile-overlay-open', 'pm-chat-voice-active', 'pm-camera-open']
        .some((name) => document.body.classList.contains(name))) return;
    input?.blur();
    setChatComposerMode(false, { reason: 'history-scroll' });
    _releaseComposerKeyboard();
  };
  const onHistoryTouchEnd = () => { historyTouchStart = null; };
  const onLoadOlderClick = (event) => {
    const button = event.target?.closest?.('[data-pm-load-older]');
    if (!button) return;
    event.preventDefault();
    loadOlderMobileMessages();
  };
  const jumpToLatest = () => {
    const scrollTarget = _mobileChatScrollTarget(body);
    if (!scrollTarget) return;
    mobileTimelineController.followTail(`mobile:main:${requestedSession}`);
    _renderThread(threadEl, requestedSession);
    try { pmHaptic(12); } catch {}
    // The transcript renderer preserves the user's keyed scroll position by
    // design. A direct scrollTo before that reconciliation settles can be
    // immediately overwritten, especially when document-scroll mode changes
    // the composer inset in the same frame. Use the shared force-bottom path
    // after rendering and once more after the layout frame.
    _scrollChat(body);
    requestAnimationFrame(() => requestAnimationFrame(() => _scrollChat(body)));
    scrollLatestBtn.hidden = true;
  };
  body?.addEventListener('scroll', updateScrollLatestButton, { passive: true });
  document.addEventListener('scroll', updateScrollLatestButton, { passive: true });
  window.addEventListener('scroll', updateScrollLatestButton, { passive: true });
  body?.addEventListener('scroll', syncBackgroundDockOnScroll, { passive: true });
  document.addEventListener('scroll', syncBackgroundDockOnScroll, { passive: true });
  window.addEventListener('scroll', syncBackgroundDockOnScroll, { passive: true });
  body?.addEventListener('scroll', maybeLoadOlderOnScroll, { passive: true });
  document.addEventListener('scroll', maybeLoadOlderOnScroll, { passive: true });
  body?.addEventListener('touchstart', onHistoryTouchStart, { passive: true });
  body?.addEventListener('touchmove', onHistoryTouchMove, { passive: true });
  body?.addEventListener('touchend', onHistoryTouchEnd, { passive: true });
  body?.addEventListener('touchcancel', onHistoryTouchEnd, { passive: true });
  threadEl?.addEventListener('click', onLoadOlderClick);
  scrollLatestBtn?.addEventListener('click', jumpToLatest);
  requestAnimationFrame(updateScrollLatestButton);

  function resizeSideInput() {
    if (!sideInput) return;
    sideComposer?.classList.toggle('has-text', !!String(sideInput.value || '').trim());
    const maxHeight = Number(sideInput.dataset.maxHeight || 148);
    sideInput.style.height = 'auto';
    const nextHeight = Math.min(sideInput.scrollHeight || 0, maxHeight);
    sideInput.style.height = `${Math.max(0, nextHeight)}px`;
    sideInput.style.overflowY = sideInput.scrollHeight > maxHeight ? 'auto' : 'hidden';
    requestAnimationFrame(syncMobileSideSheetViewport);
  }

  function _mobileBackgroundAgentDetailRecord(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) return null;
    return _mobileChatRendererInvoke('backgroundDetailRecord', [
      cleanId,
      requestedSession,
      _normalizeMobileRecoveredTraceEntry,
      _mobileBackgroundAgentDetailMessage,
      // The worker's own card may arrive from its execution record: repaint.
      () => { if (sideState.backgroundAgentId) renderMobileSideSheet(); },
    ]);
  }

  function _mobileBackgroundAgentDetailEvents(record) {
    const name = String(record?.agentName || 'Agent');
    return (Array.isArray(record?.events) ? record.events : [])
      .map((entry) => ({
        ...entry,
        type: String(entry?.type || 'info'),
        text: backgroundAgentText(entry?.text, entry?.content, entry?.message),
        actor: String(entry?.actor || name).trim() || name,
      }))
      .filter((entry) => entry.text);
  }

  function _mobileBackgroundAgentDetailPrompt(record) {
    // Prefer the longest known text: some record sources only hold the
    // 160-char poll preview in one of these fields.
    const candidates = [record?.task, record?.prompt, record?.taskPrompt]
      .map((value) => backgroundAgentText(value))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    return candidates[0] || '';
  }

  function _appendMobileBackgroundSnapshotTrace(message, entry) {
    if (!message || !entry || typeof entry !== 'object') return false;
    const normalizedEntry = _normalizeMobileRecoveredTraceEntry(entry) || entry;
    const text = String(normalizedEntry.text || normalizedEntry.content || normalizedEntry.message || normalizedEntry.thinking || normalizedEntry.summary || '').trim();
    if (!text) return false;
    const rawType = String(entry.type || entry.kind || '').trim().toLowerCase();
    const type = String(normalizedEntry.type || normalizedEntry.kind || rawType).trim().toLowerCase();
    const extra = normalizedEntry.extra && typeof normalizedEntry.extra === 'object' ? normalizedEntry.extra : {};
    if (type === 'vision' && (normalizedEntry.preview || extra.preview)) {
      const preview = normalizedEntry.preview || extra.preview;
      if (message.liveTraceEntries?.some(item => item.type === 'vision'
        && _mobileVisionPreviewKey(item.preview?.dataUrl, item.preview) === _mobileVisionPreviewKey(preview.dataUrl, preview))) return false;
      _appendMobileVisionTrace(message, { ...extra, label: text, preview, previewTitle: normalizedEntry.previewTitle });
      return true;
    }
    if (_isMobileReasoningSummaryTraceEntry(entry) || _isMobileReasoningSummaryTraceEntry(normalizedEntry)) {
      return _setMobileLiveProgressNarration(message, text);
    }
    if (!['preamble', 'assistant', 'think', 'thinking', 'thought', 'agent_thought'].includes(type)) return false;
    const visibility = String(extra.visibility || normalizedEntry.visibility || entry.visibility || '').trim().toLowerCase();
    if (visibility === 'private' || visibility === 'internal') return false;
    const explicitUserThought = ['preamble', 'assistant', 'agent_thought'].includes(type) || rawType === 'agent_thought'
      ? true
      : _isMobileUserVisibleReasoningTraceEntry({
        type: type === 'thinking' || type === 'thought' ? 'think' : type,
        extra: { ...extra, visibility },
      });
    if (!explicitUserThought) return false;
    _appendMobileLiveTrace(message, type === 'preamble' || type === 'assistant' ? type : 'think', text, {
      extra: { ...extra, visibility: visibility || 'user' },
    });
    return true;
  }

  function _mobileBackgroundAgentDetailMessage(record) {
    const status = String(record?.status || 'running').toLowerCase();
    const running = ['queued', 'running', 'in_progress'].includes(status);
    const agentName = String(record?.agentName || 'Background agent');
    const promptText = _mobileBackgroundAgentDetailPrompt(record);
    const source = record?.message && typeof record.message === 'object' ? record.message : {};
    const processEntries = [];
    const processKeys = new Set();
    [
      ...(Array.isArray(source.processEntries) ? source.processEntries : []),
      ..._mobileBackgroundAgentDetailEvents(record),
    ].forEach((entry) => {
      if (!entry || _isMobileTransientReasoningTraceEntry(entry)) return;
      const key = String(entry.id || entry.eventKey || entry.extra?.eventKey || `${entry.type || ''}|${entry.text || entry.content || entry.message || ''}`);
      if (processKeys.has(key)) return;
      processKeys.add(key);
      processEntries.push(entry);
    });
    const liveTraceEntries = [];
    const traceKeys = new Set();
    const visionKeys = new Set();
    // Server history owns chronology; lane compaction IDs are synthetic and
    // cannot be compared to persisted stream/sequence IDs.
    const persisted = Array.isArray(record.liveTraceEntries) ? record.liveTraceEntries : [];
    const hasPersistedCompaction = persisted.some((entry) =>
      _normalizeMobileRecoveredTraceEntry(entry)?.type === 'compaction');
    const lane = (Array.isArray(source.liveTraceEntries) ? source.liveTraceEntries : [])
      .filter((entry) => !hasPersistedCompaction
        || _normalizeMobileRecoveredTraceEntry(entry)?.type !== 'compaction');
    [...persisted, ...lane].forEach((entry) => {
      const normalized = _normalizeMobileRecoveredTraceEntry(entry);
      if (!normalized) return;
      const key = String(normalized.id || normalized.eventKey || normalized.extra?.eventKey || `${normalized.type || ''}|${normalized.text || normalized.content || ''}`);
      const preview = normalized.preview || normalized.extra?.preview;
      const visionKey = String(normalized.type || '').toLowerCase() === 'vision' && preview?.dataUrl
        ? _mobileVisionPreviewKey(preview.dataUrl, preview) : '';
      // Different stream/process IDs can refer to the same injected screenshot.
      // Deduplicate by the image, not by its transport event ID.
      if (traceKeys.has(key) || (visionKey && visionKeys.has(visionKey))) return;
      traceKeys.add(key);
      if (visionKey) visionKeys.add(visionKey);
      if (normalized.type === 'compaction') {
        // Processing heartbeats do not start a new compaction event.
        let index = liveTraceEntries.length - 1;
        while (index >= 0 && liveTraceEntries[index].type === 'info'
          && /^Processing(?:\.{3}|…)?$/i.test(String(liveTraceEntries[index].text || '').trim())) index--;
        const previous = liveTraceEntries[index];
        if (previous?.type === 'compaction') {
          const final = normalized.status !== 'compacting' || previous.status === 'compacting'
            ? normalized : previous;
          liveTraceEntries[index] = { ...previous, ...final,
            summary: normalized.summary || previous.summary || '',
            extra: { ...previous.extra, ...final.extra,
              summary: normalized.summary || previous.summary || '' } };
          return;
        }
      }
      liveTraceEntries.push(normalized);
    });
    if (liveTraceEntries.length > 500) liveTraceEntries.splice(0, liveTraceEntries.length - 500);
    const sourceText = backgroundAgentText(
      source?.body?.text,
      source?.content,
      source?.text,
      running ? record?.streamingText : '',
    );
    const normalizedPrompt = promptText.replace(/\s+/g, ' ').trim();
    const normalizedSourceText = sourceText.replace(/\s+/g, ' ').trim();
    // A cold lane can carry the original task in its cached message body. It
    // belongs in the user row below, never in the agent's response bubble.
    const sourceIsPrompt = !!normalizedPrompt
      && !!normalizedSourceText
      && normalizedSourceText === normalizedPrompt;
    const responseText = sourceIsPrompt ? '' : sourceText;
    // A cold-open record may come from a status response rather than the live
    // lane. Accept the alternate terminal field names used by older gateways
    // so a completed agent cannot render as a blank answer just because the
    // live done frame was missed.
    const storedResult = backgroundAgentText(
      record?.result,
      record?.finalResult,
      record?.reply,
      record?.output,
      record?.text,
    );
    const terminalFallback = status === 'timed_out'
      ? 'Background agent timed out.'
      : status === 'failed'
        ? 'Background agent failed.'
        : status === 'completed'
          ? 'Background task completed with no textual output.'
          : '';
    const finalText = String(record?.error || storedResult || terminalFallback).trim();
    const displayText = running
      ? responseText
      : (finalText || responseText);
    const emptyLiveStatus = running && !processEntries.length && !liveTraceEntries.length
      ? (status === 'queued' ? 'Waiting for the background agent to start…' : 'Background agent is working…')
      : '';
    const traceMessage = {
      ...source,
      content: displayText,
      body: { ...(source?.body || {}), text: displayText },
      processEntries,
      liveTraceEntries,
      _progress: String(source?._progress || emptyLiveStatus).trim(),
      // This round's own edits, rendered on its answer once it finishes.
      fileChanges: running ? null : (record?.fileChanges || null),
    };
    // Keep the persisted live trace as the primary source, then add any
    // process-log entries recovered after a gateway restart (tool calls,
    // results, and explicit user-visible reasoning summaries).
    _mergeMobileWorkflowTraceFromProcessEntries(traceMessage);
    // Process-log recovery may reintroduce a vision entry with a new event ID.
    // Keep the first chronological occurrence of each image in the sheet.
    const seenImages = new Set();
    traceMessage.liveTraceEntries = traceMessage.liveTraceEntries.filter((entry) => {
      if (String(entry?.type || '').toLowerCase() !== 'vision') return true;
      const preview = entry.preview || entry.extra?.preview;
      if (!preview?.dataUrl) return true;
      const imageKey = _mobileVisionPreviewKey(preview.dataUrl, preview);
      if (seenImages.has(imageKey)) return false;
      seenImages.add(imageKey);
      return true;
    });
    const workStartedAt = Number(source.workStartedAt || record?.startedAt || record?.createdAt || Date.now()) || Date.now();
    const workEndedAt = running
      ? 0
      : (Number(source.workEndedAt || record?.completedAt || record?.updatedAt || Date.now()) || Date.now());
    const workDurationMs = running
      ? undefined
      : Math.max(
          0,
          Number(source.workDurationMs || record?.workDurationMs || 0) || (workEndedAt - workStartedAt),
        );
    return {
      ...traceMessage,
      role: 'ai',
      from: agentName,
      fromLabel: agentName,
      content: displayText,
      body: { ...(source?.body || {}), sender: agentName, text: displayText },
      processEntries,
      liveTraceEntries: traceMessage.liveTraceEntries,
      fileChanges: record?.fileChanges || source?.fileChanges || null,
      traceExpanded: typeof sideState.backgroundTraceExpanded === 'boolean'
        ? sideState.backgroundTraceExpanded
        : running,
      streaming: running,
      _done: !running,
      _backgroundAgentLive: running,
      workStartedAt,
      workEndedAt: running ? undefined : workEndedAt,
      workDurationMs,
    };
  }

  let backgroundDetailPollTimer = null;
  let backgroundDetailPollInFlight = false;

  function stopMobileBackgroundAgentDetailRefresh() {
    if (backgroundDetailPollTimer) clearInterval(backgroundDetailPollTimer);
    backgroundDetailPollTimer = null;
  }

  function _applyMobileBackgroundStreamReplay(lane, replay) {
    if (!lane || !replay) return false;
    const stream = replay.stream || null;
    const streamId = String(stream?.streamId || '').trim();
    if (streamId && lane.streamId && lane.streamId !== streamId) {
      lane.lastSeq = 0;
      lane.message.processEntries = [];
      lane.message.liveTraceEntries = [];
    }
    if (streamId) lane.streamId = streamId;
    let changed = false;
    // Replay frames belong to the round this lane shows; keep their link.
    const executionId = backgroundAgentLaneExecutionId(lane) || lane.id;
    const roundLink = executionId !== lane.id ? { conversationId: lane.id, followUpRound: lane.followUpRound } : {};
    (Array.isArray(replay.events) ? replay.events : [])
      .slice()
      .sort((a, b) => Number(a?.seq || 0) - Number(b?.seq || 0))
      .forEach((frame) => {
        const seq = Math.max(0, Math.floor(Number(frame?.seq || 0)) || 0);
        if (seq && seq <= Number(lane.lastSeq || 0)) return;
        const data = frame?.data && typeof frame.data === 'object' ? frame.data : {};
        changed = _pushMobileBackgroundSpawnEvent({
          ...data,
          ...roundLink,
          bgId: executionId,
          backgroundId: executionId,
          sessionId: lane.sessionId,
          spawnerSessionId: lane.sessionId,
          eventType: frame.type,
          streamId: frame.streamId || streamId,
          seq,
          at: frame.at,
        }, lane.sessionId) || changed;
      });
    return changed;
  }

  function _mergeMobileBackgroundAgentSessionSnapshot(lane, session) {
    if (!lane?.message || !session || typeof session !== 'object') return false;
    // The worker session holds every round of the conversation; merging its
    // process log would leak earlier rounds into the current follow-up, which
    // the live stream and replay of its own execution already cover.
    if (Number(lane.followUpRound || 0) > 0) return false;
    const assignment = (Array.isArray(session.history) ? session.history : []).find((turn) =>
      turn?.role === 'user' && turn?.messageKind !== 'background_agent_steer'
      && String(turn?.backgroundAgentId || lane.id) === String(lane.id));
    const durablePrompt = String(assignment?.content || assignment?.body?.text || '').trim();
    const promptRestored = durablePrompt.length > String(lane.prompt || lane.task || '').length;
    if (promptRestored) lane.task = lane.prompt = durablePrompt;
    const durableSteers = (Array.isArray(session.history) ? session.history : [])
      .filter((turn) => turn?.role === 'user'
        && String(turn?.messageKind || '') === 'background_agent_steer'
        && String(turn?.backgroundAgentId || lane.id) === String(lane.id))
      .map((turn) => ({
        id: String(turn.messageId || turn.id || '').replace(/^background_steer_/, ''),
        content: String(turn.content || ''),
        timestamp: Number(turn.timestamp || 0) || Date.now(),
        streamId: String(turn.streamId || '').trim(),
        seq: Number(turn.seq || 0) || 0,
        source: String(turn.source || '').trim(),
        actor: String(turn.actor || '').trim(),
      }));
    const priorSteerCount = Array.isArray(lane.steerMessages) ? lane.steerMessages.length : 0;
    lane.steerMessages = mergeBackgroundAgentSteerMessages(lane.steerMessages, durableSteers);
    const entries = (Array.isArray(session.processLog) ? session.processLog : [])
      .map(_normalizeMobileProcessEntry)
      .filter(Boolean);
    let changed = promptRestored || lane.steerMessages.length !== priorSteerCount;
    for (const entry of entries) {
      const type = String(entry?.type || 'info').trim() || 'info';
      const text = String(entry?.text || entry?.content || entry?.message || '').trim();
      if (!text) continue;
      const before = Array.isArray(lane.message.processEntries) ? lane.message.processEntries.length : 0;
      const extra = entry.extra || entry;
      if (extra.event === 'progress_state' && extra.source === 'declared' && Array.isArray(extra.items)) {
        // Replay the explicit plan from a durable checkpoint after reconnect.
        lane.plan = { steps: extra.items.map(item => ({ text: String(item.text || item.label || ''), status: item.status || 'pending' })), activeIndex: Number(extra.activeIndex ?? -1) };
        changed = true;
        continue;
      }
      const isReasoningSummary = _isMobileReasoningSummaryTraceEntry(entry);
      const processType = isReasoningSummary ? 'think' : type;
      const processExtra = isReasoningSummary
        ? { ...(extra && typeof extra === 'object' ? extra : {}), source: 'reasoning_summary', visibility: 'user' }
        : extra;
      // Route recovered public summaries through the same durable journal as
      // tools; the shared recovery renderer restores chronological boundaries.
      _pushMobileStreamProcessEntry(lane.message, processType, text, processExtra, true);
      changed = changed || (Array.isArray(lane.message.processEntries) && lane.message.processEntries.length > before);
    }
    const snapshotTraceEntries = [
      ...(Array.isArray(session.liveTraceEntries) ? session.liveTraceEntries : []),
      ...(Array.isArray(session.history) ? session.history : []).flatMap((turn) => [
        ...(Array.isArray(turn?.liveTraceEntries) ? turn.liveTraceEntries : []),
        ...(Array.isArray(turn?.body?.liveTraceEntries) ? turn.body.liveTraceEntries : []),
      ]),
    ];
    for (const entry of snapshotTraceEntries) {
      const beforeTrace = Array.isArray(lane.message.liveTraceEntries) ? lane.message.liveTraceEntries.length : 0;
      if (!_appendMobileBackgroundSnapshotTrace(lane.message, entry)) continue;
      changed = changed || (Array.isArray(lane.message.liveTraceEntries) && lane.message.liveTraceEntries.length > beforeTrace);
    }
    const history = _mapServerHistoryToMobile(session.history || []);
    const finalTurn = [...history].reverse().find((entry) => entry?.role === 'ai' && String(entry?.content || entry?.body?.text || '').trim());
    const finalText = String(finalTurn?.content || finalTurn?.body?.text || '').trim();
    const terminal = ['completed', 'failed', 'timed_out'].includes(String(lane.status || '').toLowerCase());
    if (terminal && finalText && !String(lane.result || lane.error || '').trim()) {
      if (['failed', 'timed_out'].includes(String(lane.status || '').toLowerCase())) lane.error = finalText;
      else lane.result = finalText;
      changed = true;
    }
    if (changed) {
      _mergeMobileWorkflowTraceFromProcessEntries(lane.message);
      lane.updatedAt = Date.now();
      persistBackgroundAgentWork(_mobileBackgroundSpawnWorkRecord(lane));
    }
    return changed;
  }

  async function refreshMobileBackgroundAgentDetail(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId || backgroundDetailPollInFlight) return;
    let lane = _mobileBackgroundSpawnLanes()[cleanId];
    if (!lane) {
      const stored = _mobileBackgroundAgentDetailRecord(cleanId);
      if (!stored) return;
      lane = _hydrateMobileBackgroundSpawnLane(stored, cleanId, requestedSession);
      if (!lane) return;
    }
    backgroundDetailPollInFlight = true;
    try {
      const currentLane = _mobileBackgroundSpawnLanes()[cleanId];
      // The lane is keyed by its conversation root; poll the round it shows.
      const executionId = backgroundAgentLaneExecutionId(currentLane) || cleanId;
      let [statusResponse, replay, session] = await Promise.all([
        loadMobileBackgroundStatus(executionId).catch(() => null),
        loadMobileBackgroundStreamReplay(executionId, currentLane?.lastSeq || 0).catch(() => null),
        currentLane?.bgSessionId
          ? loadMobileChatSession(currentLane.bgSessionId, { force: true, historyLimit: 24, processLimit: 500, fullProcess: true }).catch(() => null)
          : Promise.resolve(null),
      ]);
      const status = statusResponse?.status || statusResponse;
      if (status) _applyMobileBackgroundSpawnStatus(status, requestedSession);
      const refreshedLane = _mobileBackgroundSpawnLanes()[cleanId];
      // A gateway restart creates a new in-memory background stream. If the
      // phone sends the old cursor to that stream, the server quite correctly
      // returns no frames because its sequence starts at one again. Detect
      // that boundary (and retained-history gaps) and replay from zero once so
      // the side sheet cannot regress to a blank "working" bubble.
      const requestedAfter = Math.max(0, Math.floor(Number(currentLane?.lastSeq || 0)) || 0);
      const replayStreamId = String(replay?.stream?.streamId || replay?.events?.[0]?.streamId || '').trim();
      const previousStreamId = String(currentLane?.streamId || '').trim();
      const replayFirstSeq = Math.max(0, Math.floor(Number(replay?.stream?.firstSeq || replay?.events?.[0]?.seq || 0)) || 0);
      const streamChanged = !!requestedAfter && !!replayStreamId && !!previousStreamId && replayStreamId !== previousStreamId;
      const replayGap = !!requestedAfter && replayFirstSeq > requestedAfter + 1;
      if ((streamChanged || replayGap) && requestedAfter > 0) {
        replay = await loadMobileBackgroundStreamReplay(executionId, 0).catch(() => replay);
      }
      if (refreshedLane && replay) _applyMobileBackgroundStreamReplay(refreshedLane, replay);
      if (!session && refreshedLane?.bgSessionId) {
        session = await loadMobileChatSession(refreshedLane.bgSessionId, {
          force: true,
          historyLimit: 24,
          processLimit: 500,
          fullProcess: true,
        }).catch(() => null);
      }
      if (refreshedLane && session) _mergeMobileBackgroundAgentSessionSnapshot(refreshedLane, session);
      const refreshedRecord = _mobileBackgroundAgentDetailRecord(cleanId);
      if (refreshedRecord) {
        const detailOpen = sideState.backgroundAgentId === cleanId;
        const terminal = !['queued', 'running', 'in_progress'].includes(String(refreshedRecord.status || '').toLowerCase());
        scheduleMobileBackgroundAgentUiUpdate({ immediate: terminal });
        if (detailOpen && !backgroundSpawnDock && terminal) flushSideRender();
        if (terminal) {
          stopMobileBackgroundAgentDetailRefresh();
        }
      }
    } finally {
      backgroundDetailPollInFlight = false;
    }
  }

  function startMobileBackgroundAgentDetailRefresh(id) {
    stopMobileBackgroundAgentDetailRefresh();
    refreshMobileBackgroundAgentDetail(id).catch(() => {});
    backgroundDetailPollTimer = setInterval(() => {
      if (document.hidden || sideState.backgroundAgentId !== String(id || '').trim()) return;
      refreshMobileBackgroundAgentDetail(id).catch(() => {});
    }, 2200);
  }

  function openMobileBackgroundAgentDetail(id) {
    const cleanId = String(id || '').trim();
    const record = _mobileBackgroundAgentDetailRecord(cleanId);
    if (!cleanId || !record) return;
    sideState.backgroundAgentId = cleanId;
    sideState.backgroundTraceExpandedBySegment = {};
    sideState.backgroundTraceExpanded = null;
    sideState.backgroundPlanOpen = false;
    sideState.link = null;
    sideState.thread = [];
    sideState.sideThreadRendered = false;
    setMobileSideBusy(false);
    _cancelSideCloseCleanup();
    if (sideTitleEl) sideTitleEl.innerHTML = agentTitleHtml(record);
    if (sideSubtitleEl) {
      const status = String(record.status || 'running').toLowerCase();
      const statusLabel = status === 'in_progress' ? 'running' : status === 'timed_out' ? 'timed out' : status;
      sideSubtitleEl.textContent = record.model
        ? formatModelWithReasoning(record.model, record.providerId, record.reasoningEffort)
        : `Model loading · ${statusLabel}`;
    }
    const detailStatus = String(record.status || 'running').toLowerCase();
    const detailRunning = ['queued', 'running', 'in_progress'].includes(detailStatus);
    sideInput?.setAttribute('placeholder', detailRunning
      ? `Steer ${record.agentName || 'agent'} directly`
      : `Follow up with ${record.agentName || 'agent'}`);
    sideSheet?.removeAttribute('inert');
    sideSheet?.setAttribute('aria-hidden', 'false');
    sideSheet?.classList.add('open');
    sideSheet?.classList.add('background-agent-detail-mode');
    renderMobileSideSheet();
    startMobileBackgroundAgentDetailRefresh(cleanId);
    resizeSideInput();
  }

  function syncMobileSideSheetViewport() {
    if (!sideSheet?.classList.contains('open')) return;
    const bounds = sideSheet.getBoundingClientRect();
    const viewport = window.visualViewport;
    const visibleTop = Number(viewport?.offsetTop || 0);
    const visibleBottom = visibleTop + Number(viewport?.height || window.innerHeight);
    const headerBottom = page.querySelector('.pm-header')?.getBoundingClientRect().bottom || visibleTop + 64;
    const keyboardVisible = typeof document !== 'undefined' && document.activeElement === sideInput
      && Number(window.innerHeight || 0) - Number(viewport?.height || window.innerHeight) > 90;
    sideSheet.style.setProperty('--pm-side-top', `${Math.max(0, headerBottom + 8 - bounds.top)}px`);
    sideSheet.style.setProperty('--pm-side-bottom', `${keyboardVisible ? Math.max(0, bounds.bottom - visibleBottom) : 0}px`);
    sideSheet.style.setProperty('--pm-side-composer-height', `${Math.max(54, Math.round(sideComposer?.getBoundingClientRect().height || 54))}px`);
  }

  function renderMobileSideSheetPlan(record) {
    const host = page.querySelector('#pm-mobile-side-plan');
    if (!host) return;
    const steps = Array.isArray(record?.plan?.steps) ? record.plan.steps : [];
    host.hidden = !steps.length;
    if (!steps.length) { host.innerHTML = ''; return; }
    const done = steps.filter(step => ['done', 'completed', 'skipped'].includes(step.status)).length;
    const open = sideState.backgroundPlanOpen === true;
    host.innerHTML = `${open ? `<div class="pm-main-plan-popover" role="region" aria-label="Plan steps"><div class="pm-main-plan-steps">${steps.map((step, index) => `<div class="pm-main-plan-step ${escapeHtml(step.status || 'pending')}"><span>${['done', 'completed', 'skipped'].includes(step.status) ? '&#10003;' : index + 1}</span><p>${escapeHtml(step.text)}</p></div>`).join('')}</div></div>` : ''}
      <button type="button" class="pm-main-plan-pill" aria-expanded="${open}" aria-label="${done} of ${steps.length} plan steps"><span class="pm-main-plan-ring" style="--pm-plan-progress:${Math.round(done / steps.length * 100)}%" aria-hidden="true"><i></i></span><strong>${done} of ${steps.length}</strong></button>`;
    host.querySelector('button').onclick = () => { sideState.backgroundPlanOpen = !open; renderMobileSideSheetPlan(record); };
  }

  function renderMobileSideSheet() {
    // A closed sheet is invisible: skip the full rebuild (streams and polls can
    // keep firing after close). sideThreadRendered stays false from close, so the
    // next open does a fresh full render with the latest state.
    if (!sideSheet?.classList.contains('open')) return;
    syncMobileSideSheetViewport();
    if (!sideThreadEl) return;
    const openBackgroundId = String(sideState.backgroundAgentId || '').trim();
    if (openBackgroundId && sideState.sideThreadRendered) {
      const renderedBackgroundMessages = sideThreadEl.querySelectorAll('[data-pm-background-agent-message]');
      renderedBackgroundMessages.forEach((renderedBackgroundMessage) => {
        if (String(renderedBackgroundMessage.getAttribute('data-pm-background-agent-message') || '').trim() !== openBackgroundId) return;
        const renderedTimer = renderedBackgroundMessage.querySelector('[data-expandable="trace"]');
        // A live background trace starts open by default so the user can see
        // the agent work. Only carry that choice into the completed answer if
        // the user explicitly toggled the disclosure; otherwise completion
        // should collapse the activity drawer like the main chat does.
        if (renderedTimer && renderedTimer.getAttribute('data-pm-trace-user-toggle') === '1') {
          const expanded = renderedTimer.classList.contains('expanded');
          const segmentKey = String(renderedBackgroundMessage.getAttribute('data-pm-background-segment') || 'main');
          sideState.backgroundTraceExpandedBySegment[segmentKey] = expanded;
          if (segmentKey === 'latest') sideState.backgroundTraceExpanded = expanded;
        }
      });
    }
    const shouldFollowTail = !sideState.sideThreadRendered || _mobileSideThreadNearBottom(sideThreadEl);
    const backgroundRecord = sideState.backgroundAgentId
      ? _mobileBackgroundAgentDetailRecord(sideState.backgroundAgentId)
      : null;
    renderMobileSideSheetPlan(backgroundRecord);
    sideSheet?.classList.toggle('background-agent-detail-mode', !!backgroundRecord);
    if (backgroundRecord) {
      if (sideSubtitleEl && backgroundRecord.model) sideSubtitleEl.textContent = formatModelWithReasoning(backgroundRecord.model, backgroundRecord.providerId, backgroundRecord.reasoningEffort);
      const agentName = String(backgroundRecord.agentName || 'Background agent');
      const message = _mobileBackgroundAgentDetailMessage(backgroundRecord);
      const promptText = _mobileBackgroundAgentDetailPrompt(backgroundRecord);
      const promptMessage = promptText
        ? {
            role: 'user',
            content: promptText,
            body: { text: promptText },
            timestamp: Number(backgroundRecord.startedAt || Date.now()) || Date.now(),
          }
        : null;
      const steerHistory = (Array.isArray(backgroundRecord.steerMessages) ? backgroundRecord.steerMessages : [])
        .map((steer, index) => {
          const content = String(steer?.content || steer?.body?.text || '').trim();
          return {
            role: 'user',
            content,
            body: { ...(steer?.body || {}), text: content },
            timestamp: Number(steer?.timestamp || Date.now()) || Date.now(),
            seq: Number(steer?.seq || 0) || 0,
            streamId: String(steer?.streamId || '').trim(),
            actor: String(steer?.actor || 'User').trim(),
            source: String(steer?.source || '').trim(),
            channelLabel: 'steer',
            workflowGroupId: String(steer?.workflowGroupId || `background_steer_${steer?.id || index}`),
            workflowPart: 'interruption',
            workflowLabel: String(steer?.workflowLabel || '').trim()
              || (steer?.actor === 'Prometheus' ? 'Prometheus steered agent' : 'Message sent as steer'),
            _backgroundSteerRowKey: `background:${backgroundRecord.id}:steer:${String(steer?.id || index)}`,
          };
        })
        .filter((steer) => steer.content);
      const promptHtml = promptMessage
        ? _renderChatMessageHtml(
            promptMessage,
            -2,
            `background:${backgroundRecord.id}:prompt`,
            `background-prompt:${backgroundRecord.id}`,
          )
        : '';
      // Follow-ups continue this same thread: each earlier round renders as
      // its follow-up prompt, steers and answer, then the current round's prompt.
      const priorRoundsHtml = (Array.isArray(backgroundRecord.rounds) ? backgroundRecord.rounds : []).map((round) => {
        const roundKey = `background:${backgroundRecord.id}:round:${round.executionId}`;
        const prompt = round.round
          ? backgroundAgentFollowUpPromptMessage(round.prompt, { laneId: backgroundRecord.id, executionId: round.executionId, round: round.round, timestamp: round.startedAt })
          : null;
        const promptRowHtml = prompt ? _renderChatMessageHtml(prompt, -2, prompt._backgroundFollowUpRowKey, `background-follow-up:${backgroundRecord.id}:${round.executionId}`) : '';
        const steersHtml = (Array.isArray(round.steerMessages) ? round.steerMessages : []).map((steer, index) => {
          const content = String(steer?.content || '').trim();
          if (!content) return '';
          const rowKey = `${roundKey}:steer:${String(steer.id || index)}`;
          return _renderChatMessageHtml({
            role: 'user', content, body: { text: content }, timestamp: Number(steer.timestamp || 0) || Date.now(),
            actor: String(steer.actor || 'User'), channelLabel: 'steer', workflowPart: 'interruption',
            workflowGroupId: String(steer.workflowGroupId || `background_steer_${steer.id || index}`),
            workflowLabel: String(steer.workflowLabel || '') || (steer.actor === 'Prometheus' ? 'Prometheus steered agent' : 'Message sent as steer'),
          }, index, rowKey, `background-round-steer:${rowKey}`);
        }).join('');
        const answer = String(round.result || round.error || '').trim()
          || (round.status === 'completed' ? 'Background task completed with no textual output.' : '');
        const answerHtml = _renderMobileAgentChatBubble({
          role: 'ai',
          from: agentName,
          content: answer,
          body: { sender: agentName, text: answer },
          processEntries: Array.isArray(round.processEntries) ? round.processEntries : [],
          liveTraceEntries: Array.isArray(round.liveTraceEntries) ? round.liveTraceEntries : [],
          streaming: false,
          _done: true,
          createdAt: Number(round.startedAt || 0) || Date.now(),
          workStartedAt: Number(round.startedAt || 0) || undefined,
          workEndedAt: Number(round.completedAt || 0) || undefined,
          fileChanges: round.fileChanges || null,
          traceExpanded: sideState.backgroundTraceExpandedBySegment[`round:${round.executionId}`] ?? false,
        }, {
          backgroundAgentId: backgroundRecord.id,
          backgroundSegmentKey: `round:${round.executionId}`,
          backgroundActions: false,
        });
        return `${promptRowHtml}${steersHtml}${answerHtml}`;
      }).join('');
      const currentFollowUp = Number(backgroundRecord.followUpRound || 0)
        ? backgroundAgentFollowUpPromptMessage(backgroundRecord.roundPrompt, { laneId: backgroundRecord.id, executionId: backgroundRecord.executionId, round: backgroundRecord.followUpRound, timestamp: backgroundRecord.startedAt })
        : null;
      const currentFollowUpHtml = currentFollowUp
        ? _renderChatMessageHtml(currentFollowUp, -2, currentFollowUp._backgroundFollowUpRowKey, `background-follow-up:${backgroundRecord.id}:${backgroundRecord.executionId}`)
        : '';
      const timeline = splitBackgroundAgentTimeline(message, steerHistory, backgroundRecord.streamId);
      const timelineHtml = timeline.segments.map((segment, index) => {
        const segmentKey = index === timeline.steers.length ? 'latest' : `before:${timeline.steers[index]?._backgroundSteerRowKey || index}`;
        const hasActivity = segment.processEntries.length || segment.liveTraceEntries.length
          || String(segment.content || '').trim();
        const segmentHtml = (hasActivity || index === timeline.steers.length)
          ? _renderMobileAgentChatBubble({
              ...segment,
              traceExpanded: sideState.backgroundTraceExpandedBySegment[segmentKey]
                ?? (index === timeline.steers.length ? sideState.backgroundTraceExpanded : false),
            }, {
              backgroundAgentId: backgroundRecord.id,
              backgroundSegmentKey: segmentKey,
              backgroundActions: index === timeline.steers.length,
            })
          : '';
        const steer = timeline.steers[index];
        const steerHtml = steer ? _renderChatMessageHtml(
          steer, index, steer._backgroundSteerRowKey,
          `background-steer:${backgroundRecord.id}:${String(steer._backgroundSteerRowKey || index)}`,
        ) : '';
        return `${segmentHtml}${steerHtml}`;
      }).join('');
      _reconcileMobileBackgroundAgentSideThread(sideThreadEl, `${promptHtml}${priorRoundsHtml}${currentFollowUpHtml}${timelineHtml}`);
    } else {
      const visible = (Array.isArray(sideState.thread) ? sideState.thread : [])
        .map((msg, index) => ({ msg, index }))
        .filter(({ msg, index }) => msg && msg.sideChatBoundary !== true && !_isMobileHiddenTranscriptMessage(msg, index));
      setInnerHTMLPreservingVisuals(sideThreadEl, visible.length
        ? visible.map(({ msg, index }) => _renderChatMessageHtml(msg, index, '', '', {})).join('')
        : '<div class="pm-mobile-side-empty">Start the side chat from /side.</div>');
    }
    sideState.sideThreadRendered = true;
    _wireMobileProcessRunActions(sideThreadEl);
    _wireMobileChatEnhancements(sideThreadEl);
    // Background details use a separate reconciled thread, so install the
    // delegated work-timer disclosure listener here as well as on main chat.
    _installMobileTimestampReveal(sideThreadEl, handleMobileSideMessageAction);
    if (shouldFollowTail) requestAnimationFrame(() => {
      if (sideThreadEl) sideThreadEl.scrollTop = sideThreadEl.scrollHeight;
    });
  }

  // Coalesce side-sheet streaming renders to a steady cadence (mirrors the main
  // thread's _scheduleThreadRender). Token text still accumulates immediately on
  // sideState.thread; only the full innerHTML rebuild is throttled. Finalization
  // must flush so the complete final answer always lands.
  let _sideRenderTimer = null;
  function scheduleSideRenderSoon() {
    if (_sideRenderTimer) return; // leading-guard coalesce
    // ~2 frames: a full side-thread rebuild per token at 60Hz janked long
    // threads on phones; 40ms still reads as live typing.
    _sideRenderTimer = setTimeout(() => {
      _sideRenderTimer = null;
      renderMobileSideSheet();
    }, 40);
  }
  function flushSideRender() {
    if (_sideRenderTimer) { clearTimeout(_sideRenderTimer); _sideRenderTimer = null; }
    renderMobileSideSheet();
  }

  function setMobileSideBusy(busy) {
    sideState.busy = !!busy;
    if (!sideSendBtn) return;
    const shouldAbort = sideState.busy && !String(sideInput?.value || '').trim();
    sideSendBtn.disabled = false;
    sideSendBtn.classList.toggle('is-abort', shouldAbort);
    sideSendBtn.title = shouldAbort ? 'Stop side chat' : 'Send side chat';
    sideSendBtn.setAttribute('aria-label', shouldAbort ? 'Stop side chat' : 'Send side chat');
    sideSendBtn.innerHTML = shouldAbort
      ? `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>`
      : ICONS.send;
  }

  async function ensureMobileSideParentSession() {
    if (requestedSession !== MOBILE_CHAT_SESSION_ID) return requestedSession;
    const sid = createMobileChatSessionId();
    const currentThread = [];
    __pmChat.threads[sid] = currentThread;
    __pmChat.attachments[sid] = getPendingAttachments().slice();
    __pmChat.activeSessionId = sid;
    _rememberMobileLastChatSession(sid);
    __pmChat.threads[requestedSession] = [];
    __pmChat.attachments[requestedSession] = [];
    requestedSession = sid;
    try {
      await createMobileChatSession(sid, { title: 'Mobile chat' });
      if (currentThread.length) await updateMobileChatSessionHistory(sid, _mobileHistoryForServer(currentThread), { resetCompaction: true });
    } catch (err) {
      console.warn('[mobile side chat] failed to create parent session:', err);
    }
    try { window.history.replaceState(null, '', `${window.location.pathname || '/'}${window.location.search || ''}#mobile/chat/${encodeURIComponent(sid)}`); } catch {}
    invalidateMobileDrawerSessions('mobile');
    return sid;
  }

  async function loadMobileSideThread(link) {
    const sid = String(link?.id || '').trim();
    if (!sid) return [];
    if (Array.isArray(__pmChat.threads[sid]) && __pmChat.threads[sid].length) return __pmChat.threads[sid];
    const session = await loadMobileChatSession(sid).catch(() => null);
    const history = Array.isArray(session?.history) ? session.history : [];
    const mapped = _mapServerHistoryToMobile(history);
    __pmChat.threads[sid] = mapped;
    return mapped;
  }

  async function createMobileSideChat(initialText = '') {
    const parentSessionId = await ensureMobileSideParentSession();
    const parentThread = Array.isArray(__pmChat.threads[parentSessionId]) ? __pmChat.threads[parentSessionId] : [];
    const sideId = _generateMobileSideChatId();
    const title = _makeMobileSideChatTitle(initialText || 'Side chat');
    const boundary = _buildMobileSideChatBoundaryMessage(parentSessionId, parentThread, requestedSession === MOBILE_CHAT_SESSION_ID ? 'New Chat' : 'Mobile chat');
    const sideThread = [boundary];
    const link = {
      id: sideId,
      parentSessionId,
      title,
      anchorPreview: String(initialText || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      closed: false,
    };
    __pmChat.threads[sideId] = sideThread;
    const links = _loadMobileSideChatLinks().filter((item) => item.id !== sideId);
    _saveMobileSideChatLinks([link, ...links]);
    try {
      await createMobileChatSession(sideId, { title });
      await updateMobileChatSessionHistory(sideId, _mobileHistoryForServer(sideThread), { resetCompaction: true });
    } catch (err) {
      console.warn('[mobile side chat] failed to persist side session:', err);
    }
    invalidateMobileDrawerSessions('mobile');
    return { link, thread: sideThread };
  }

  async function openMobileSideChat(initialText = '') {
    const parentSessionId = await ensureMobileSideParentSession();
    const existing = _getMobileSideChatLinksForParent(parentSessionId)[0];
    const result = existing
      ? { link: existing, thread: await loadMobileSideThread(existing) }
      : await createMobileSideChat(initialText);
    sideState.backgroundAgentId = '';
    sideState.backgroundTraceExpanded = null;
    sideState.link = result.link;
    sideState.thread = Array.isArray(result.thread) ? result.thread : [];
    sideState.sideThreadRendered = false;
    // Reopening while this side chat is still streaming must keep the Stop
    // button and block a second overlapping send.
    setMobileSideBusy(!!sideState.abort && sideState.streamingSideId === String(result.link?.id || ''));
    _cancelSideCloseCleanup();
    sideInput?.setAttribute('placeholder', 'Follow up');
    if (sideTitleEl) sideTitleEl.textContent = result.link?.title || 'Side Chat';
    if (sideSubtitleEl) sideSubtitleEl.textContent = `Prometheus · ${String(parentSessionId).startsWith('mobile_') ? 'Mobile' : 'Chat'}`;
    sideSheet?.removeAttribute('inert');
    sideSheet?.setAttribute('aria-hidden', 'false');
    sideSheet?.classList.add('open');
    renderMobileSideSheet();
    resizeSideInput();
    if (initialText) {
      sideInput.value = '';
      setTimeout(() => sendMobileSideMessage(initialText), 0);
    } else {
      setTimeout(() => sideInput?.focus?.(), 40);
    }
  }

  // Mode classes that change the panel's geometry/material are only cleared
  // once the slide-out finishes; removing them up front made the panel jump to
  // a different size mid-animation.
  let _sideCloseCleanupTimer = null;
  function _cancelSideCloseCleanup() {
    if (_sideCloseCleanupTimer) clearTimeout(_sideCloseCleanupTimer);
    _sideCloseCleanupTimer = null;
  }

  function closeMobileSideChatSheet() {
    if (!sideSheet?.classList.contains('open')) return;
    sideInput?.blur?.();
    sideSheet.classList.remove('open');
    sideSheet.setAttribute('aria-hidden', 'true');
    sideSheet.setAttribute('inert', '');
    stopMobileBackgroundAgentDetailRefresh();
    if (_sideRenderTimer) { clearTimeout(_sideRenderTimer); _sideRenderTimer = null; }
    sideState.backgroundAgentId = '';
    sideState.backgroundTraceExpanded = null;
    sideState.sideThreadRendered = false;
    _cancelSideCloseCleanup();
    _sideCloseCleanupTimer = setTimeout(() => {
      _sideCloseCleanupTimer = null;
      if (sideSheet.classList.contains('open')) return;
      sideSheet.classList.remove('background-agent-detail-mode');
      sideInput?.setAttribute('placeholder', 'Follow up');
    }, 420);
  }

  function applyMobileSideStreamEvent(aiTurn, evt) {
    if (!aiTurn || !evt?.type) return '';
    noteMobilePendingEvent(aiTurn, evt);
    _maybeFlushMobileThinkingBeforeEvent(aiTurn, evt);
    switch (String(evt.type || '')) {
      case 'final_response_start':
        beginFinalResponse(aiTurn);
        scheduleSideRenderSoon();
        return 'streaming';
      case 'token':
        if (evt.text) {
          const chunk = String(evt.text);
          if (_shouldRouteMobileTokenToLiveTrace(aiTurn)) {
            _appendMobileLiveTrace(aiTurn, 'preamble', chunk, { append: true });
          } else {
            _appendMobileVisualStreamToken(aiTurn, chunk, scheduleSideRenderSoon);
          }
        }
        scheduleSideRenderSoon();
        return 'streaming';
      case 'agent_mode':
        aiTurn.agentExecutionMode = String(evt.mode || aiTurn.agentExecutionMode || '').trim();
        if (aiTurn.agentExecutionMode === 'execute') _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        if (evt.mode) _appendMobileProcess(aiTurn, 'info', `Agent mode: ${evt.mode}${evt.turnKind ? ` (${evt.turnKind})` : ''}`, evt);
        scheduleSideRenderSoon();
        return 'streaming';
      case 'thinking_delta': {
        if (_handleMobileThinkingDelta(aiTurn, evt)) scheduleSideRenderSoon();
        return 'streaming';
      }
      case 'reasoning_summary':
        case 'reasoning_summary_delta': {
        if (_handleMobileReasoningSummaryDelta(aiTurn, evt)) scheduleSideRenderSoon();
        return 'streaming';
      }
      case 'reasoning_delta':
      case 'reasoning_summary': {
        const chunk = String(evt.text || evt.summary || evt.thinking || '');
        if (_handleMobileReasoningSummaryDelta(aiTurn, { ...evt, text: chunk })) scheduleSideRenderSoon();
        return 'streaming';
      }
      case 'thinking':
      case 'agent_thought': {
        if (_handleMobileCleanThought(aiTurn, evt)) scheduleSideRenderSoon();
        return 'streaming';
      }
      case 'info':
      case 'ui_preflight':
      case 'tool_progress':
        if (String(evt.type || '') === 'tool_progress') {
          _moveMobileWorkflowBubbleBeforeTool(aiTurn);
          aiTurn.toolActivityStarted = true;
          _collectMediaFromToolEvent(aiTurn, evt);
        }
        if (evt.message) {
          const messageText = String(evt.message);
          const isCompactionPreflight = String(evt.type || '') === 'ui_preflight' && /^Compacting the thread before continuing/i.test(messageText);
          if (!isCompactionPreflight) {
            _appendMobileProcess(aiTurn, 'info', messageText, evt);
            if (String(evt.type || '') === 'tool_progress') _applyMobileToolActivity(aiTurn, 'progress', evt);
            else _appendMobileLiveTrace(aiTurn, 'info', messageText);
          }
        }
        scheduleSideRenderSoon();
        return 'streaming';
      case 'heartbeat':
        return 'streaming';
      case 'tool_call':
        if (mobileCompactionEventAction(evt) === 'context_compaction') {
          _appendMobileCompactionTrace(aiTurn, 'compacting', '', evt.args || evt);
          renderMobileSideSheet();
          return 'streaming';
        }
        _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        aiTurn.toolActivityStarted = true;
        _appendMobileProcess(aiTurn, 'tool', _mobileToolLabel(evt), evt);
        _applyMobileToolActivity(aiTurn, 'call', evt);
        flushSideRender();
        return 'streaming';
      case 'tool_result':
        if (mobileCompactionEventAction(evt) === 'context_compaction') {
          const status = String(evt?.extra?.status || '').toLowerCase() || (evt.error ? 'failed' : 'compacted');
          _appendMobileCompactionTrace(aiTurn, status, evt?.extra?.summary || '', evt.extra || evt);
          renderMobileSideSheet();
          return 'streaming';
        }
        _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        aiTurn.toolActivityStarted = true;
        _collectMediaFromToolEvent(aiTurn, evt);
        _appendMobileProcess(aiTurn, evt.error ? 'error' : 'result', _mobileToolResultLabel(evt), evt);
        _applyMobileToolActivity(aiTurn, 'result', evt);
        flushSideRender();
        return 'streaming';
      case 'vision_injected':
        _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        aiTurn.toolActivityStarted = true;
        _appendMobileVisionTrace(aiTurn, evt);
        renderMobileSideSheet();
        return 'streaming';
      case 'final':
        _collectMediaFromToolEvent(aiTurn, evt);
        if (evt.fileChanges) aiTurn.fileChanges = evt.fileChanges;
        if (evt.productCarousel) _mergeMobileProductCarouselIntoMessage(aiTurn, evt.productCarousel);
        _mergeMobileRichArtifacts(aiTurn, evt.richArtifacts);
        if (evt.goalCompletionReport) aiTurn.goalCompletionReport = evt.goalCompletionReport;
        if (evt.text) {
          beginFinalResponse(aiTurn);
          _finishMobileVisualStreamText(aiTurn, String(evt.text));
        } else {
          _finishMobileVisualStreamText(aiTurn);
        }
        aiTurn._pmFinalReceived = true;
        aiTurn.content = String(aiTurn.body.text || '');
        flushSideRender();
        return 'final';
      case 'done':
        _collectMediaFromToolEvent(aiTurn, evt);
        if (evt.fileChanges) aiTurn.fileChanges = evt.fileChanges;
        if (evt.productCarousel) _mergeMobileProductCarouselIntoMessage(aiTurn, evt.productCarousel);
        _mergeMobileRichArtifacts(aiTurn, evt.richArtifacts);
        if (evt.goalCompletionReport) aiTurn.goalCompletionReport = evt.goalCompletionReport;
        if (evt.reply) {
          beginFinalResponse(aiTurn);
          _finishMobileVisualStreamText(aiTurn, String(evt.reply));
        } else {
          _finishMobileVisualStreamText(aiTurn);
        }
        aiTurn._pmFinalReceived = true;
        aiTurn.content = String(aiTurn.body.text || '');
        flushSideRender();
        return 'done';
      case 'error':
        _finishMobileVisualStreamText(aiTurn);
        _recordMobileChatError(aiTurn, { message: String(evt.message || 'Chat error'), rawBody: String(evt.message || ''), payload: evt });
        aiTurn.content = aiTurn.body.text;
        pmToast(aiTurn.errorPresentation);
        flushSideRender();
        return 'error';
      default:
        return '';
    }
  }

  async function sendMobileSideMessage(text = '') {
    const link = sideState.link;
    const sideId = String(link?.id || '').trim();
    const msg = String(text || sideInput?.value || '').trim();
    const backgroundId = String(sideState.backgroundAgentId || '').trim();
    if (backgroundId) {
      if (!msg) return;
      if (sideState.busy) return;
      setMobileSideBusy(true);
      try {
        // The lane is keyed by its conversation root; steer the round it shows.
        const steerTarget = backgroundAgentLaneExecutionId(_mobileBackgroundSpawnLanes()[backgroundId]) || backgroundId;
        const steerResult = await sendMobileBackgroundSteer(steerTarget, msg);
        const steer = {
          id: String(steerResult?.eventId || `background_steer_${backgroundId}_${Date.now()}`),
          role: 'user',
          content: msg,
          timestamp: Number(steerResult?.timestamp || Date.now()) || Date.now(),
          streamId: String(steerResult?.streamId || '').trim(),
          seq: Number(steerResult?.seq || 0) || 0,
          source: 'web_background_agent_chat',
          actor: 'User',
          channelLabel: 'steer',
          workflowGroupId: `background_steer_${String(steerResult?.eventId || backgroundId)}`,
          workflowPart: 'interruption',
          workflowLabel: 'Message sent as steer',
        };
        const lane = _mobileBackgroundSpawnLanes()[backgroundId];
        try {
          if (lane) {
            if (!lane.steerMessages.some((item) => item.id === steer.id
              || ((!item.seq || !steer.seq) && item.content === msg
                && Math.abs(Number(item.timestamp || 0) - steer.timestamp) < 5000))) {
              lane.steerMessages.push(steer);
              lane.steerMessages = lane.steerMessages.slice(-80);
              lane.updatedAt = Date.now();
              persistBackgroundAgentWork(_mobileBackgroundSpawnWorkRecord(lane));
            }
          } else {
            const stored = _mobileBackgroundAgentDetailRecord(backgroundId);
            if (stored) {
              persistBackgroundAgentWork({
                ...stored,
                steerMessages: [...(stored.steerMessages || []), steer].slice(-80),
                updatedAt: Date.now(),
              });
            }
          }
        } catch (persistError) {
          // Gateway already accepted the steer; local cache failure is not a failed steer.
          console.warn('[mobile background steer] local persistence failed:', persistError);
        }
        if (sideInput) {
          sideInput.value = '';
          resizeSideInput();
        }
        renderMobileSideSheet();
      } catch (error) {
        pmToast(`Could not steer ${_mobileBackgroundAgentDetailRecord(backgroundId)?.agentName || 'background agent'}: ${String(error?.message || error || 'The live agent is no longer available.')}`, 'error');
      } finally {
        setMobileSideBusy(false);
      }
      return;
    }
    if (sideState.busy && !msg) {
      try { sideState.abort?.abort?.(); } catch {}
      return;
    }
    if (!msg || sideState.busy) return;
    if (!sideId) {
      return;
    }
    if (sideInput) {
      sideInput.value = '';
      resizeSideInput();
    }
    const thread = Array.isArray(sideState.thread) ? sideState.thread : (sideState.thread = []);
    thread.push(_makeMobileUserMessage(msg));
    const aiTurn = {
      role: 'ai',
      streaming: true,
      time: '',
      timestamp: Date.now(),
      workStartedAt: Date.now(),
      body: { sender: '', text: '' },
      content: '',
      processEntries: [],
      liveTraceEntries: [],
      agentExecutionMode: 'execute',
    };
    thread.push(aiTurn);
    sideState.streamingSideId = sideId;
    setMobileSideBusy(true);
    renderMobileSideSheet();
    const clientRequestId = _newMobileClientRequestId(sideId);
    let sideTurnFinished = false;
    const stream = streamChat({ message: msg, sessionId: sideId, clientRequestId }, {
      onEvent: (evt) => {
        const applied = applyMobileSideStreamEvent(aiTurn, evt);
        if (applied === 'final' || applied === 'done' || applied === 'error') finishMobileSideTurn();
      },
      onError: (err) => {
        if (err?.name === 'AbortError') return;
        _finishMobileVisualStreamText(aiTurn);
        _recordMobileChatError(aiTurn, err);
        aiTurn.content = aiTurn.body.text;
        finishMobileSideTurn();
        pmToast(aiTurn.errorPresentation);
      },
      onDone: () => finishMobileSideTurn(),
    });
    sideState.abort = { abort: () => {
      try { stream.abort(); } catch {}
      _finishMobileVisualStreamText(aiTurn);
      aiTurn.streaming = false;
      aiTurn.body.text = String(aiTurn.body.text || '').trim()
        ? `[Stopped by user]\n\n${aiTurn.body.text}`
        : '[Generation stopped by user.]';
      aiTurn.content = aiTurn.body.text;
      finishMobileSideTurn();
    } };

    function finishMobileSideTurn() {
      const ownsSideState = sideState.streamingSideId === sideId;
      if (sideTurnFinished) {
        if (ownsSideState) {
          setMobileSideBusy(false);
          sideState.abort = null;
          sideState.streamingSideId = '';
        }
        return;
      }
      sideTurnFinished = true;
      _flushMobilePendingThinkingBurst(aiTurn);
      _finishMobileVisualStreamText(aiTurn);
      aiTurn.streaming = false;
      aiTurn.workEndedAt = Number(aiTurn.workEndedAt || Date.now()) || Date.now();
      aiTurn.workDurationMs = Math.max(0, aiTurn.workEndedAt - _mobileAssistantWorkStartedAt(aiTurn));
      aiTurn.time = _nowTime();
      aiTurn.timestamp = Number(aiTurn.timestamp || Date.now()) || Date.now();
      aiTurn.content = String(aiTurn.body?.text || '');
      _mergeMobileLiveTraceIntoProcess(aiTurn);
      if (ownsSideState) {
        // Only clear busy/abort if no other view took over (e.g. a background
        // agent steer in flight) and this stream still owns them.
        if (!sideState.backgroundAgentId) setMobileSideBusy(false);
        sideState.abort = null;
        sideState.streamingSideId = '';
      }
      const links = _loadMobileSideChatLinks();
      const idx = links.findIndex((item) => item.id === sideId);
      if (idx >= 0) {
        links[idx] = { ...links[idx], title: links[idx].title || _makeMobileSideChatTitle(msg), updatedAt: Date.now(), closed: false };
        _saveMobileSideChatLinks(links);
      }
      updateMobileChatSessionHistory(sideId, _mobileHistoryForServer(thread), { resetCompaction: true }).catch((err) => {
        console.warn('[mobile side chat] failed to persist completed side turn:', err);
      });
      renderMobileSideSheet();
      invalidateMobileDrawerSessions('mobile');
    }
  }

  // ----- Mobile keyboard (visualViewport) controller -----
  // Goal: keep the chat shell (and tab bar) visually still, and float ONLY the
  // composer above the on-screen keyboard.
  //
  // The hard part is iOS Safari: when the input is focused it scrolls the
  // document to reveal it, which lifts the whole `position: fixed` shell up
  // above the keyboard. iOS won't undo that scroll on its own (the user has to
  // scroll the page back), and visualViewport events fire unreliably during the
  // keyboard animation. So we (a) measure keyboard height from
  // window.visualViewport, and (b) run a short requestAnimationFrame loop that
  // forces the document back to the top every frame while the keyboard settles
  // — effectively performing the "scroll back" the user was doing by hand.
  const _pmKbApp = document.querySelector('.pm-app') || page;
  const _pmKbTabbar = document.querySelector('.pm-tabbar');
  let _pmKbBaselineHeight = Math.max(
    Number(window.innerHeight || 0),
    Number(window.visualViewport?.height || 0),
  );
  let _pmKbRaf = 0;
  let _pmKbPinRaf = 0;
  let _pmKbPinUntil = 0;
  let _pmKbFocusActive = false;
  let _pmKbFocusGraceUntil = 0;
  let _pmKbFocusGraceTimer = 0;
  let _pmKbViewportMode = '';
  let _pmKbVisualBottomAnchor = 0;
  let _pmKbVisualHeight = 0;
  // Measured correction (px) added to the computed composer top. The mode
  // classification above is a one-shot guess made mid keyboard animation, and
  // iOS (esp. installed PWAs / iOS 26) sometimes renders fixed elements with a
  // different anchor than predicted, leaving the composer behind the keyboard.
  // _pmKbVerifyPlacement measures the real rect and self-corrects.
  let _pmKbTopCorrection = 0;
  let _pmKbVerifyRaf = 0;
  const _pmKbComposerShiftProperty = '--pm-keyboard-composer-shift';
  const _pmKbComposerViewportProperties = ['position', 'left', 'right', 'top', 'bottom', 'z-index'];
  function _pmKbComposerNodes() {
    const nodes = [form];
    if (sideSheet) nodes.push(...sideSheet.querySelectorAll('.pm-composer'));
    return nodes.filter((node, index, list) => node && list.indexOf(node) === index);
  }
  function _pmKbClearComposerShift() {
    _pmKbComposerNodes().forEach((node) => node.style.removeProperty(_pmKbComposerShiftProperty));
  }
  function _pmKbClearComposerViewportStyles() {
    form?.style.removeProperty('--pm-question-available-height');
    _pmKbComposerNodes().forEach((node) => {
      _pmKbComposerViewportProperties.forEach((property) => node.style.removeProperty(property));
    });
  }
  function _pmKbSetComposerViewportStyles(bottomPx) {
    const composer = _pmKbActiveComposer();
    if (!composer) return;
    if (sideSheet?.classList.contains('open')) {
      _pmKbComposerViewportProperties.forEach(property => composer.style.removeProperty(property));
      syncMobileSideSheetViewport();
      return;
    }
    const layoutHeight = Math.max(
      Number(window.innerHeight || 0),
      Number(document.documentElement?.clientHeight || 0),
    );
    const vv = window.visualViewport;
    const resolvedBottom = Math.max(4, Math.round(Number(bottomPx) || 4));
    // Safari can derive an auto `top` for a fixed element from its old flow
    // position while the document is being scrolled. Give the keyboard-owned
    // composer an explicit top and make bottom auto so that static-position
    // recalculation cannot move it to the top edge. The height observer below
    // reapplies this when the multiline composer grows.
    if (composer === form && form.classList.contains('has-pending-question')) {
      const available = Math.max(80, Math.floor(Number(vv?.height || layoutHeight) - 24));
      form.style.setProperty('--pm-question-available-height', `${available}px`);
    }
    const composerHeight = Math.max(0, Number(composer.getBoundingClientRect?.().height || 0));
    const top = resolveMobileKeyboardComposerTop({
      layoutHeight,
      visualHeight: Math.max(0, Number(vv?.height || layoutHeight || 0)),
      visualTop: Math.max(0, Number(vv?.offsetTop || 0)),
      viewportMode: _pmKbViewportMode,
      visualBottomAnchor: _pmKbVisualBottomAnchor,
      bottom: resolvedBottom,
      composerHeight,
    });
    // (resolvedBottom floor is applied inside resolveMobileKeyboardComposerTop)
    const correctedTop = Math.max(0, Math.round(top + _pmKbTopCorrection));
    const values = {
      position: 'fixed',
      left: '10px',
      right: '10px',
      top: `${correctedTop}px`,
      bottom: 'auto',
      'z-index': '10020',
    };
    Object.entries(values).forEach(([property, value]) => {
      if (property === 'top' && composer.style.getPropertyValue('top') && _pmKbFocusActive && _pmKbViewportMode) return;
      if (composer.style.getPropertyValue(property) !== value
        || composer.style.getPropertyPriority(property) !== 'important') {
        composer.style.setProperty(property, value, 'important');
      }
    });
    // Re-applying the formula top on a line break / height change made the
    // composer jump; once placed, only the measured relative repair moves it.
    if (_pmKbFocusActive && _pmKbViewportMode) _pmKbRunComposerRepair();
  }
  // Layout-space top that puts the composer 4px above the keyboard edge.
  function _pmKbVisibleComposerTop(height) {
    const vv = window.visualViewport;
    const vh = Number(vv?.height || 0);
    if (!vv || vh < 120) return null;
    return Math.round(_pmKbBandTop(vv) + vh - 4 - height);
  }
  function _pmKbBandTop(vv) {
    return resolveKeyboardBandTop({ offsetTop: vv?.offsetTop, pageTop: vv?.pageTop, rootTop: document.documentElement?.getBoundingClientRect?.().top });
  }
  const _pmKbSettleComposer = settleLoop(() => _pmKbFocusActive && _pmKbViewportMode && (_pmKbRunComposerRepair(), true));
  let _pmKbComposerRepairRaf = 0;
  // `immediate`: repair before paint so the composer never rides a panning viewport.
  function _pmKbScheduleComposerPositionRepair(immediate = false) {
    if (sideSheet?.classList.contains('open')) { syncMobileSideSheetViewport(); return; }
    if (!_pmKbFocusActive || !_pmKbViewportMode) return;
    if (immediate) {
      if (_pmKbComposerRepairRaf) cancelAnimationFrame(_pmKbComposerRepairRaf);
      _pmKbRunComposerRepair();
      return;
    }
    if (_pmKbComposerRepairRaf) return;
    _pmKbComposerRepairRaf = requestAnimationFrame(_pmKbRunComposerRepair);
  }
  function _pmKbRunComposerRepair() {
    {
      _pmKbComposerRepairRaf = 0;
      if (!_pmKbFocusActive || !_pmKbViewportMode) return;
      const composer = _pmKbActiveComposer();
      if (!composer) return;
      const rect = composer.getBoundingClientRect?.();
      if (!rect || !rect.height) return;
      // Purely relative: the composer's rendered rect and visualViewport share
      // layout-viewport coordinates, but the style `top` may be anchored to
      // either viewport depending on the iOS build. Never write an absolute
      // layout-space value into `top` (that pushed the composer behind the
      // keyboard once the page was scrolled down); shift the current top by the
      // measured error so it lands just above the keyboard in both anchorings.
      const target = _pmKbVisibleComposerTop(rect.height);
      if (target == null) return;
      const drift = target - Math.round(rect.top);
      if (Math.abs(drift) < 2) { syncMobileBackgroundSpawnDockToComposer(); return; }
      const currentTop = Number.parseFloat(composer.style.getPropertyValue('top'));
      if (!Number.isFinite(currentTop)) return;
      composer.style.setProperty('top', `${Math.max(0, Math.round(currentTop + drift))}px`, 'important');
      // One synchronous re-measure catches a non-linear anchor (e.g. the first
      // frame after a mode flip) without waiting a frame and visibly sliding.
      const after = composer.getBoundingClientRect?.();
      const target2 = after?.height ? _pmKbVisibleComposerTop(after.height) : null;
      if (target2 != null && Math.abs(target2 - Math.round(after.top)) >= 2) {
        const top2 = Number.parseFloat(composer.style.getPropertyValue('top'));
        if (Number.isFinite(top2)) composer.style.setProperty('top', `${Math.max(0, Math.round(top2 + target2 - after.top))}px`, 'important');
      }
      syncMobileBackgroundSpawnDockToComposer();
    }
  }
  // Verify the composer actually rendered inside the visible area above the
  // keyboard. getBoundingClientRect and visualViewport.offsetTop share the
  // layout-viewport coordinate space, so the visible band is
  // [offsetTop, offsetTop + height]. If the composer is outside it, first try
  // the other viewport mode (the two differ by exactly offsetTop); otherwise
  // store the measured error as a persistent correction.
  function _pmKbVerifyPlacement() {
    if (_pmKbVerifyRaf) return;
    _pmKbVerifyRaf = requestAnimationFrame(() => {
      _pmKbVerifyRaf = 0;
      if (!_pmKbFocusActive || !_pmKbViewportMode) return;
      if (sideSheet?.classList.contains('open')) return;
      const composer = _pmKbActiveComposer();
      const rect = composer?.getBoundingClientRect?.();
      const vv = window.visualViewport;
      if (!composer || !rect || !rect.height || !vv) return;
      const vTop = _pmKbBandTop(vv);
      const vHeight = Math.max(0, Number(vv.height || 0));
      if (vHeight < 120) return;
      const vBottom = vTop + vHeight;
      const tooLow = rect.bottom > vBottom + 6;
      const tooHigh = rect.top < vTop - 6;
      if (!tooLow && !tooHigh) return;
      const delta = tooLow ? (vBottom - 4 - rect.bottom) : (vTop + 4 - rect.top);
      const flipTarget = _pmKbViewportMode === 'visual' ? 'layout' : 'visual';
      // visual-mode top = layout-mode top + offsetTop.
      const flipDelta = flipTarget === 'visual' ? vTop : -vTop;
      if (vTop > 8 && Math.abs(delta - flipDelta) <= 12) {
        _pmKbViewportMode = flipTarget;
        if (flipTarget === 'visual') {
          _pmKbVisualBottomAnchor = Math.round(vBottom);
          _pmKbVisualHeight = vHeight;
        }
      } else {
        _pmKbTopCorrection = Math.max(-vHeight, Math.min(vHeight, _pmKbTopCorrection + delta));
      }
      _pmKbSetComposerViewportStyles(_pmKbViewportMode === 'layout'
        ? Math.max(0, Math.round(Math.max(Number(window.innerHeight || 0), Number(document.documentElement?.clientHeight || 0)) - vHeight)) + 4
        : 4);
      try { console.info('[pm-kb] composer placement corrected', { mode: _pmKbViewportMode, delta: Math.round(delta), correction: Math.round(_pmKbTopCorrection) }); } catch {}
    });
  }
  function _isQuestionKeyboardTarget(target) {
    return !!(target?.matches?.('[data-pm-q-text], [data-pm-q-other], [data-pm-q-general]')
      && questionHost?.contains(target));
  }
  function _revealQuestionInput(field) {
    if (!_isQuestionKeyboardTarget(field) || !questionHost) return;
    const hostRect = questionHost.getBoundingClientRect();
    const fieldRect = field.getBoundingClientRect();
    // Scroll only the card, never the page or transcript. Preserve the same
    // textarea/caret through viewport resizes and streamed message updates.
    if (fieldRect.bottom > hostRect.bottom - 12) questionHost.scrollTop += fieldRect.bottom - hostRect.bottom + 12;
    else if (fieldRect.top < hostRect.top + 12) questionHost.scrollTop -= hostRect.top + 12 - fieldRect.top;
  }
  function _pmKbActiveComposer() {
    const sideFocused = sideSheet?.classList?.contains('open');
    return sideFocused ? (sideInput?.closest?.('.pm-composer') || form) : form;
  }
  function _pmKbPinScroll() {
    // The document-scroll PWA path must remain fully user-scrollable. Its
    // fixed composer is handled by viewport sizing below; never write to the
    // document scroll position from this controller.
    if (document.body?.classList?.contains('pm-mobile-document-scroll')) return;
    if (performance.now() >= _pmKbPinUntil) return;
    try {
      if (window.pageYOffset) window.scrollTo(0, 0);
      const de = document.scrollingElement || document.documentElement;
      if (de && de.scrollTop) de.scrollTop = 0;
      if (document.body && document.body.scrollTop) document.body.scrollTop = 0;
    } catch {}
  }
  function _applyKeyboardOffset() {
    syncMobileSideSheetViewport();
    _pmKbRaf = 0;
    const vv = window.visualViewport;
    if (!_pmKbApp) return;
    const layoutHeight = Math.max(
      Number(window.innerHeight || 0),
      Number(document.documentElement?.clientHeight || 0),
    );
    const visualHeight = Math.max(0, Number(vv?.height || layoutHeight || 0));
    const visualTop = Math.max(0, Number(vv?.offsetTop || 0));
    // Keyboard height is the layout/visual height difference. Do not include
    // visualViewport.offsetTop here: iOS changes that value while the user
    // scrolls chat history, but the keyboard has not moved on screen.
    const visualBottom = Math.round(visualTop + visualHeight);
    const keyboardHeightOffset = vv
      ? Math.max(0, Math.round(layoutHeight - visualHeight))
      : 0;
    const baselineOffset = Math.max(0, Math.round(_pmKbBaselineHeight - (vv ? visualHeight : layoutHeight)));
    const composerFocused = document.activeElement === input
      || _isQuestionKeyboardTarget(document.activeElement)
      || document.activeElement?.matches?.('#pm-new-project-name')
      || (sideSheet?.classList?.contains('open') && document.activeElement === sideInput);
    const keyboardViewportSettled = keyboardHeightOffset > 90 || baselineOffset > 90;
    // Ignore small Safari URL-bar deltas; a focused composer counts as keyboard-
    // active during the opening transition (iOS resize can lag the focus frame).
    // A stale viewport must not re-hide the tab bar once the field blurred.
    if (_pmKbFocusActive
      && !composerFocused
      && !keyboardViewportSettled
      && performance.now() >= _pmKbFocusGraceUntil) {
      _pmKbFocusActive = false;
    }
    const open = _pmKbFocusActive && (
      keyboardHeightOffset > 90
      || baselineOffset > 90
      || performance.now() < _pmKbFocusGraceUntil
    );
    // iOS has two incompatible fixed-position behaviors: some webviews anchor
    // fixed children to the layout viewport, while others already anchor them
    // to the visual viewport. Classify that behavior once after the keyboard
    // settles; reclassifying on every scroll makes the composer jump between
    // two different bottom anchors.
    if (!open) {
      _pmKbViewportMode = '';
      _pmKbVisualBottomAnchor = 0;
      _pmKbVisualHeight = 0;
      _pmKbTopCorrection = 0;
      _pmKbApp.classList.remove('pm-keyboard-open');
      _pmKbClearComposerShift();
      _pmKbClearComposerViewportStyles();
    } else {
      _pmKbApp.classList.add('pm-keyboard-open');
      if (keyboardViewportSettled && !_pmKbViewportMode) {
        const composerBottom = Number(_pmKbActiveComposer()?.getBoundingClientRect?.().bottom || 0);
        _pmKbViewportMode = composerBottom > 0 && composerBottom <= visualBottom + 44 ? 'visual' : 'layout';
        if (_pmKbViewportMode === 'visual') {
          _pmKbVisualBottomAnchor = visualBottom;
          _pmKbVisualHeight = visualHeight;
        }
      } else if (_pmKbViewportMode === 'visual' && Math.abs(visualHeight - _pmKbVisualHeight) > 2) {
        // A resize changes the actual keyboard edge. A visualViewport scroll
        // changes only offsetTop and must not drag the composer with the page.
        _pmKbVisualBottomAnchor = visualBottom;
        _pmKbVisualHeight = visualHeight;
      }
      _pmKbSetComposerViewportStyles(_pmKbViewportMode === 'layout' ? keyboardHeightOffset + 4 : 4);
      if (keyboardViewportSettled) _pmKbVerifyPlacement();
    }
    const keyboardOffset = open && _pmKbViewportMode === 'layout' ? keyboardHeightOffset : 0;
    const keyboardOffsetValue = `${keyboardOffset}px`;
    if (_pmKbApp.style.getPropertyValue('--pm-keyboard-offset') !== keyboardOffsetValue) {
      _pmKbApp.style.setProperty('--pm-keyboard-offset', keyboardOffsetValue);
    }
    // A focused field is not proof that iOS has presented the keyboard yet.
    // During that short focus-only window the new-project dialog must remain
    // centered; switch to keyboard anchoring only after the viewport has
    // actually contracted.
    syncNewProjectPopoverToKeyboard(open && keyboardViewportSettled, visualBottom, layoutHeight);
    if (open) _revealQuestionInput(document.activeElement);
    // Do this on the actual nav node instead of depending on ancestor CSS.
    // Installed iOS PWAs may retain an older mobile stylesheet for one launch,
    // while this controller still has the authoritative keyboard state.
    if (_pmKbTabbar) {
      if (open) _pmKbTabbar.style.setProperty('display', 'none', 'important');
      else _pmKbTabbar.style.removeProperty('display');
    }
    syncContextDockToComposer();
    // While the keyboard is open, keep the document pinned to the top so iOS
    // can't leave the fixed shell lifted above the keyboard.
    if (open) _pmKbPinScroll();
    if (!open && !composerFocused) {
      _pmKbBaselineHeight = Math.max(_pmKbBaselineHeight, Number(window.innerHeight || 0), Number(vv?.height || 0));
    }
  }
  function _scheduleKeyboardOffset() {
    if (_pmKbRaf) return;
    _pmKbRaf = requestAnimationFrame(_applyKeyboardOffset);
  }
  function _pmKbPinLoop() {
    _pmKbPinRaf = 0;
    _pmKbPinScroll();
    _applyKeyboardOffset();
    if (performance.now() < _pmKbPinUntil) {
      _pmKbPinRaf = requestAnimationFrame(_pmKbPinLoop);
    }
  }
  function _startKbPinLoop(ms = 700) {
    if (document.body?.classList?.contains('pm-mobile-document-scroll')) return;
    _pmKbPinUntil = Math.max(_pmKbPinUntil, performance.now() + ms);
    if (!_pmKbPinRaf) _pmKbPinRaf = requestAnimationFrame(_pmKbPinLoop);
  }
  const _onVvResize = () => { _scheduleKeyboardOffset(); _startKbPinLoop(400); };
  // A visualViewport scroll is page panning, not a keyboard resize. Once the
  // keyboard mode is locked, re-running the anchor pass here makes the
  // composer chase offsetTop and visibly flicker while chat scrolls.
  const _onVvScroll = () => {
    if (_pmKbFocusActive && _pmKbViewportMode) {
      _pmKbScheduleComposerPositionRepair(true);
      _pmKbSettleComposer();
      return;
    }
    _scheduleKeyboardOffset();
  };
  const _onWindowKeyboardResize = () => { _scheduleKeyboardOffset(); };
  const _onWindowKeyboardScroll = () => {
    if (_pmKbFocusActive && _pmKbViewportMode) { _pmKbScheduleComposerPositionRepair(true); _pmKbSettleComposer(); }
  };
  const _pmVisualViewport = window.visualViewport || null;
  if (_pmVisualViewport) {
    _pmVisualViewport.addEventListener('resize', _onVvResize);
    _pmVisualViewport.addEventListener('scroll', _onVvScroll, { passive: true });
  }
  window.addEventListener('resize', _onWindowKeyboardResize, { passive: true });
  window.addEventListener('scroll', _onWindowKeyboardScroll, { passive: true });
  body?.addEventListener('scroll', _onWindowKeyboardScroll, { passive: true });
  body?.addEventListener('touchend', _onWindowKeyboardScroll, { passive: true });
  const _onComposerFocusKb = () => {
    _pmKbFocusActive = true;
    _pmKbFocusGraceUntil = performance.now() + 1600;
    if (_pmKbFocusGraceTimer) window.clearTimeout(_pmKbFocusGraceTimer);
    _pmKbFocusGraceTimer = window.setTimeout(() => {
      _pmKbFocusGraceTimer = 0;
      _scheduleKeyboardOffset();
    }, 1700);
    _pmKbBaselineHeight = Math.max(_pmKbBaselineHeight, Number(window.innerHeight || 0), Number(window.visualViewport?.height || 0));
    // Move the real composer before Safari finishes presenting the keyboard;
    // the later viewport pass replaces the provisional 8px bottom edge with
    // the measured visual-viewport edge.
    // Cancel any transcript shift that was queued before focus. The composer
    // and keyboard must have one owner during this visual-viewport hand-off.
    chatComposerShiftAnimation?.cancel?.();
    chatComposerShiftAnimation = null;
    _pmKbApp.style.setProperty('--pm-keyboard-offset', '0px');
    _pmKbApp.classList.add('pm-keyboard-open');
    // Keep the dialog centered during the focus hand-off. The first measured
    // visualViewport/layout resize will move it to the keyboard edge.
    syncNewProjectPopoverToKeyboard(false, Number(window.visualViewport?.height || window.innerHeight || 0), Number(window.innerHeight || 0));
    _pmKbTabbar?.style.setProperty('display', 'none', 'important');
    _pmKbSetComposerViewportStyles(8);
    // Pin aggressively through the keyboard's open animation so the shell never
    // ends up stuck above the keyboard waiting for a manual scroll.
    _pmKbViewportMode = '';
    _pmKbVisualBottomAnchor = 0;
    _pmKbVisualHeight = 0;
    _startKbPinLoop(1200);
    _scheduleKeyboardOffset();
    // Safari can report the focused element before it settles the visual
    // viewport. Re-check across that animation instead of leaving the
    // composer at an intermediate, off-keyboard position.
    [120, 320, 700].forEach((delay) => setTimeout(_scheduleKeyboardOffset, delay));
  };
  const _releaseComposerKeyboard = () => {
    _pmKbFocusActive = false;
    _pmKbFocusGraceUntil = 0;
    if (_pmKbFocusGraceTimer) {
      window.clearTimeout(_pmKbFocusGraceTimer);
      _pmKbFocusGraceTimer = 0;
    }
    _pmKbPinUntil = 0;
    _pmKbViewportMode = '';
    _pmKbVisualBottomAnchor = 0;
    _pmKbVisualHeight = 0;
    // Blur is the authoritative end of the keyboard interaction. Restore the
    // persistent chrome immediately; waiting for a final visualViewport event
    // can leave iOS PWAs with the tab bar permanently hidden/frozen.
    _pmKbApp.classList.remove('pm-keyboard-open');
    _pmKbApp.style.setProperty('--pm-keyboard-offset', '0px');
    _pmKbClearComposerShift();
    _pmKbClearComposerViewportStyles();
    _pmKbTabbar?.style.removeProperty('display');
    syncNewProjectPopoverToKeyboard(false);
    // iOS restores visualViewport and the fixed containing block over several
    // frames after blur. Re-anchor throughout that close animation, including
    // the retained multiline-text case where the composer stays tall.
    [60, 180, 360, 700].forEach((delay) => setTimeout(() => {
      _scheduleKeyboardOffset();
      updateChatComposerSpace();
    }, delay));
  };
  const _onComposerBlurKb = () => {
    // iOS blurs the textarea while the user scrolls or taps composer controls
    // (especially the attachment picker) even though the keyboard viewport is
    // still contracted. Let the viewport, not that transient blur, own the
    // release. A subsequent resize closes the state once the keyboard is gone.
    window.setTimeout(() => {
      const next = document.activeElement;
      const remainsInsideComposer = !!(next && (
        form?.contains?.(next)
        || (sideSheet?.classList?.contains('open') && sideInput?.closest?.('.pm-composer')?.contains?.(next))
      ));
      const layoutHeight = Math.max(
        Number(window.innerHeight || 0),
        Number(document.documentElement?.clientHeight || 0),
      );
      const visualHeight = Math.max(0, Number(window.visualViewport?.height || layoutHeight || 0));
      const keyboardStillVisible = Math.max(0, layoutHeight - visualHeight) > 90
        || Math.max(0, _pmKbBaselineHeight - visualHeight) > 90;
      if (remainsInsideComposer || keyboardStillVisible) {
        _pmKbFocusActive = true;
        _scheduleKeyboardOffset();
        return;
      }
      _releaseComposerKeyboard();
    }, 80);
  };
  const _isKeyboardComposerTarget = (target) => target === input
    || target === sideInput
    || _isQuestionKeyboardTarget(target)
    || target?.matches?.('#pm-composer-input, #pm-mobile-side-input, #pm-new-project-name');
  const _onComposerFocusInKb = (event) => {
    if (_isKeyboardComposerTarget(event.target)) {
      _onComposerFocusKb();
      if (_isQuestionKeyboardTarget(event.target)) requestAnimationFrame(() => _revealQuestionInput(event.target));
    }
  };
  const _onComposerFocusOutKb = (event) => {
    if (_isKeyboardComposerTarget(event.target)) _onComposerBlurKb();
  };
  const _resetKeyboardControllerForLifecycle = () => {
    _pmKbFocusActive = false;
    _pmKbFocusGraceUntil = 0;
    _pmKbPinUntil = 0;
    _pmKbViewportMode = '';
    _pmKbVisualBottomAnchor = 0;
    _pmKbVisualHeight = 0;
    if (_pmKbFocusGraceTimer) {
      window.clearTimeout(_pmKbFocusGraceTimer);
      _pmKbFocusGraceTimer = 0;
    }
    _pmKbApp?.classList.remove('pm-keyboard-open');
    _pmKbApp?.style.removeProperty('--pm-keyboard-offset');
    _pmKbClearComposerShift();
    _pmKbClearComposerViewportStyles();
    _pmKbTabbar?.style.removeProperty('display');
  };
  const _onPageHideKb = () => _resetKeyboardControllerForLifecycle();
  const _onPageShowKb = () => { _resetKeyboardControllerForLifecycle(); _scheduleKeyboardOffset(); };
  const _onVisibilityChangeKb = () => {
    if (document.visibilityState === 'hidden') _resetKeyboardControllerForLifecycle();
    else _onPageShowKb();
  };
  page.addEventListener('focusin', _onComposerFocusInKb);
  page.addEventListener('focusout', _onComposerFocusOutKb);
  window.addEventListener('pagehide', _onPageHideKb);
  window.addEventListener('pageshow', _onPageShowKb);
  document.addEventListener('visibilitychange', _onVisibilityChangeKb);
  // Overlays that own their own inputs (login sheet, other pages) can close
  // the keyboard without a composer focusout. If no editable is focused any
  // more, drop every keyboard-owned position so fixed UI returns to the bottom.
  const _onViewportSettleKb = () => {
    const ae = document.activeElement;
    const editing = ae && (ae.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName || ''));
    if (editing && _isKeyboardComposerTarget(ae)) return;
    _resetKeyboardControllerForLifecycle();
    _scheduleKeyboardOffset();
  };
  window.addEventListener('pm:viewport-settle', _onViewportSettleKb);
  function _teardownKeyboardController() {
    if (_pmKbRaf) { cancelAnimationFrame(_pmKbRaf); _pmKbRaf = 0; }
    if (_pmKbPinRaf) { cancelAnimationFrame(_pmKbPinRaf); _pmKbPinRaf = 0; }
    _pmKbPinUntil = 0;
    if (_pmVisualViewport) {
      _pmVisualViewport.removeEventListener('resize', _onVvResize);
      _pmVisualViewport.removeEventListener('scroll', _onVvScroll);
    }
    window.removeEventListener('resize', _onWindowKeyboardResize);
    window.removeEventListener('scroll', _onWindowKeyboardScroll);
    body?.removeEventListener('scroll', _onWindowKeyboardScroll);
    body?.removeEventListener('touchend', _onWindowKeyboardScroll);
    window.removeEventListener('pm:viewport-settle', _onViewportSettleKb);
    if (_pmKbComposerRepairRaf) { cancelAnimationFrame(_pmKbComposerRepairRaf); _pmKbComposerRepairRaf = 0; }
    window.removeEventListener('pagehide', _onPageHideKb);
    window.removeEventListener('pageshow', _onPageShowKb);
    document.removeEventListener('visibilitychange', _onVisibilityChangeKb);
    page.removeEventListener('focusin', _onComposerFocusInKb);
    page.removeEventListener('focusout', _onComposerFocusOutKb);
    _pmKbFocusActive = false;
    _pmKbFocusGraceUntil = 0;
    _pmKbVisualBottomAnchor = 0;
    _pmKbVisualHeight = 0;
    if (_pmKbFocusGraceTimer) {
      window.clearTimeout(_pmKbFocusGraceTimer);
      _pmKbFocusGraceTimer = 0;
    }
    if (_pmKbApp) {
      _pmKbApp.classList.remove('pm-keyboard-open');
      _pmKbApp.style.removeProperty('--pm-keyboard-offset');
    }
    _pmKbClearComposerShift();
    _pmKbClearComposerViewportStyles();
    _pmKbTabbar?.style.removeProperty('display');
  }

  function _closeChatVoiceMode() {
    // Always drop the full-screen voice overlay first. Cleanup can throw while
    // tearing down mic/audio/listeners; if that aborts before class removal,
    // the fixed composer keeps covering chat and only the higher-z hamburger
    // remains tappable until a hard navigation/refresh.
    const clearChatVoiceUi = () => {
      try {
        if (chatVoiceHost) {
          chatVoiceHost.innerHTML = '';
          chatVoiceHost.hidden = true;
          delete chatVoiceHost.dataset.pmVoiceMounted;
        }
      } catch {}
      try { if (chatVoiceShell) chatVoiceShell.hidden = true; } catch {}
      try { form?.classList.remove('is-voice-active'); } catch {}
      try {
        contextDock?.classList.remove('pm-chat-context-dock-voice-hidden');
        contextDock?.setAttribute('aria-hidden', 'false');
      } catch {}
      try { body?.classList.remove('pm-chat-voice-occluded'); } catch {}
      try {
        document.body?.classList.remove(
          'pm-chat-voice-active',
          'pm-chat-voice-new-chat',
          'pm-chat-voice-existing-chat',
          'pm-chat-voice-focus',
          'pm-chat-voice-docked',
        );
      } catch {}
      try { body?.style?.removeProperty?.('--pm-chat-voice-occlusion-top'); } catch {}
    };
    try {
      chatVoiceHost?._pmCleanup?.('chat_voice_close');
    } catch (err) {
      console.warn('[mobile chat] voice cleanup failed during close:', err);
    } finally {
      clearChatVoiceUi();
      if (modeLauncher) {
        setChatComposerMode(false, {
          animate: false,
          preserveScroll: true,
          reason: 'voice-close',
          update: false,
        });
      }
      try { updateChatComposerSpace(); } catch {}
      try { updateComposerSubmitState(); } catch {}
    }
  }

  function _voiceAttachmentSessionId() {
    return String(__pmRealtimeAgent.conn?.sessionId || __pmVoice?.targetSessionId || __pmChat?.activeSessionId || requestedSession || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
  }

  function _voiceAttachmentSessionAvailable() {
    return !!(__pmRealtimeAgent.conn || __pmRealtimeAgent.connecting || _isMobileRealtimeAgentMode());
  }

  async function openVoiceCameraCaptureFromSheet() {
    if (!_voiceAttachmentSessionAvailable()) {
      pmToast('Start realtime voice first, then attach a photo.', 'info');
      return;
    }
    let sid = _voiceAttachmentSessionId();
    if (sid === MOBILE_CHAT_SESSION_ID) {
      sid = await _ensureDurableMobileVoiceSession({ title: 'Mobile voice', source: 'voice_attachment_session_created' });
    }
    try {
      await openCameraCapture({
        target: 'voice',
        onCapture: async (normalized, extra) => {
          const dataUrl = extra?.dataUrl || normalized?.dataUrl || '';
          const delivered = await _sendMobileRealtimeAgentCameraSnapshot({
            dataUrl,
            name: extra?.file?.name || normalized?.name || 'Camera snapshot',
            mimeType: normalized?.mimeType || extra?.file?.type || 'image/jpeg',
            base64: normalized?.base64,
          }, {
            source: 'chat_voice_camera_shutter',
            sessionId: sid,
          });
          if (!delivered) throw new Error('Could not send camera snapshot to voice.');
        },
        onVideoCapture: async (payload) => {
          const frames = Array.isArray(payload?.frames) ? payload.frames : [];
          if (!frames.length) { pmToast('Could not sample video frames.', 'error'); return; }
          _stageMobileRealtimeAgentImage({
            dataUrl: frames[0].dataUrl,
            name: `Video clip (${frames.length} frame${frames.length === 1 ? '' : 's'})`,
            mimeType: frames[0].mimeType || 'image/jpeg',
          }, sid);
          for (let i = 1; i < frames.length; i++) {
            if (!String(frames[i]?.dataUrl || '').trim()) continue;
            _stageMobileRealtimeAgentImage({
              dataUrl: frames[i].dataUrl,
              name: frames[i].name || `video-frame-${i + 1}.jpg`,
              mimeType: frames[i].mimeType || 'image/jpeg',
              base64: '',
            }, sid, { toast: false });
          }
        },
      });
    } catch (err) {
      _voiceDebug('realtime-agent-camera-open-failed', { message: err?.message || String(err) });
      pmToast(err?.message || 'Could not open camera.', 'error');
    }
  }

  async function stageVoicePhotoFiles(files = []) {
    if (!_voiceAttachmentSessionAvailable()) {
      pmToast('Start realtime voice first, then attach a photo.', 'info');
      return;
    }
    const list = Array.isArray(files) ? files : [];
    if (!list.length) return;
    let sid = _voiceAttachmentSessionId();
    if (sid === MOBILE_CHAT_SESSION_ID) {
      sid = await _ensureDurableMobileVoiceSession({ title: 'Mobile voice', source: 'voice_attachment_session_created' });
    }
    const valid = [];
    let unsupported = 0;
    let oversized = 0;
    for (const file of list.slice(0, 8)) {
      if (!_isVoicePhotoFile(file)) { unsupported += 1; continue; }
      if (Number(file?.size || 0) > VOICE_PHOTO_FILE_MAX_BYTES) { oversized += 1; continue; }
      valid.push(file);
    }
    if (unsupported) pmToast('Voice attachments currently support photos only. Use regular chat for other files.', 'error');
    if (oversized) pmToast(`Photo too large for voice. Limit is ${_formatBytes(VOICE_PHOTO_FILE_MAX_BYTES)}.`, 'error');
    if (!valid.length) return;
    try {
      const normalized = await Promise.all(valid.map(_normalizeMobileFile));
      const dataUrls = [];
      normalized.filter(Boolean).forEach((item) => {
        if (item.kind !== 'image' || !item.dataUrl) return;
        _stageMobileRealtimeAgentImage({
          dataUrl: item.dataUrl,
          name: item.name || 'Photo attachment',
          mimeType: item.mimeType || 'image/jpeg',
          base64: item.base64,
        }, sid);
        dataUrls.push(item.dataUrl);
      });
      if (dataUrls.length) _voiceDebug('realtime-agent-image-files-staged', { count: dataUrls.length });
    } catch (err) {
      pmToast(err?.message || 'Could not read the selected photo. Check photo or file permission.', 'error');
    }
  }

  function _onChatVoiceUpdate(sessionId, detail = {}) {
    const sid = String(sessionId || __pmChat.activeSessionId || requestedSession || MOBILE_CHAT_SESSION_ID).trim();
    const activeSid = String(__pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
    // A draft may be rotated to a durable id by the local voice flow. Adopt
    // that id only after the flow itself has made it active. A late tool/voice
    // event from the page's previous session is not navigation authority.
    if (sid && requestedSession === MOBILE_CHAT_SESSION_ID && sid !== MOBILE_CHAT_SESSION_ID && activeSid === sid) {
      requestedSession = sid;
      _rememberMobileLastChatSession(sid);
      try { window.history.replaceState(null, '', `${window.location.pathname || '/'}${window.location.search || ''}#mobile/chat/${encodeURIComponent(sid)}`); } catch {}
      invalidateMobileDrawerSessions('mobile');
      // Recompute the inline Voice chrome against the newly durable session.
      // Otherwise the first spoken turn leaves the draft-only selectors and
      // new-chat body class visible even though chat state has already moved.
      if (form?.classList.contains('is-voice-active')) _setChatVoiceActive(true);
    }
    if (!sid || (sid === requestedSession && sid === activeSid)) {
      if (sid && __pmChat.threads?.[sid]) {
        __pmChat.thread = __pmChat.threads[sid];
      } else {
        _activeMobileThread();
      }
      if (detail?.force === true || detail?.reason === 'voice_turn_started' || detail?.reason === 'voice_session_created') {
        _flushThreadRender(threadEl, body, sid || requestedSession);
      } else {
        renderThreadSoon();
      }
      updateComposerSubmitState(sid || requestedSession);
      return;
    }
    // `force` means render immediately when visible; it does not grant a
    // background stream permission to change the selected conversation.
  }

  const previousVoiceUpdateBridge = window.__pmMobileChatVoiceUpdate;
  window.__pmMobileChatVoiceUpdate = _onChatVoiceUpdate;
  const _chatVoiceUpdateEventHandler = (event) => {
    const update = event?.detail || {};
    _onChatVoiceUpdate(update.sessionId, update);
  };
  const _chatVoiceLayoutEventHandler = (event) => {
    if (event?.detail?.docked !== true) return;
    // The dock changes the available bottom clearance. Wait for that layout
    // transition, then force the transcript to the true latest position.
    requestAnimationFrame(() => requestAnimationFrame(() => _scrollChat(body)));
  };
  const _openChatVoiceAttachSheet = () => openAttachSheet({ target: 'voice' });
  window.addEventListener('pm-mobile-chat-voice-update', _chatVoiceUpdateEventHandler);
  window.addEventListener('pm-mobile-chat-voice-layout', _chatVoiceLayoutEventHandler);
  chatVoiceClose?.addEventListener('click', _closeChatVoiceMode);
  chatVoiceCamera?.addEventListener('click', _openChatVoiceAttachSheet);

  async function _toggleChatVoiceMode({ autoStart = false } = {}) {
    if (!chatVoiceHost) return;
    try {
      await _setChatVoiceTarget();
    } catch (err) {
      console.warn('[mobile chat] voice target could not be prepared:', err);
      pmToast(err?.message || 'Could not prepare voice mode.', 'error');
      return;
    }
    const warmMicPromise = autoStart
      ? _requestMobileVoiceMicFromGesture().catch((err) => {
          console.warn('[mobile chat] microphone warmup failed:', err);
          return null;
        })
      : null;
    if (chatVoiceHost.hidden || !chatVoiceHost.dataset.pmVoiceMounted) {
      _setChatVoiceActive(true);
      chatVoiceHost.dataset.pmVoiceMounted = '1';
      renderVoicePage(chatVoiceHost, {
        navigate,
        inline: true,
        inlineChatSessionId: __pmVoice.targetSessionId,
        inlineChatSessionLabel: __pmVoice.targetSessionLabel,
        autoStart,
        openCameraCapture,
        openAttachmentSheet: () => openAttachSheet({ target: 'voice' }),
      }).catch((err) => {
        console.warn('[mobile chat] inline voice mount failed:', err);
        pmToast('Could not start voice mode.', 'error');
      }).finally(() => {
        updateChatComposerSpace();
      });
      if (warmMicPromise) void warmMicPromise;
      updateComposerSubmitState();
      return;
    }
    _setChatVoiceActive(true);
    const voiceMic = chatVoiceHost.querySelector('#pm-voice-mic');
    if (autoStart && voiceMic) voiceMic.click();
    updateChatComposerSpace();
    updateComposerSubmitState();
  }

  const focusChatComposerInput = () => {
    if (!input || form?.classList?.contains('is-voice-active')) return;
    try {
      input.focus({ preventScroll: true });
    } catch {
      try { input.focus(); } catch {}
    }
    try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
    // A few iOS WebViews report focus one frame late after the morph. Keep the
    // trusted click's synchronous focus first, then retry only if it did not
    // stick; this opens the native keyboard without changing the scroll anchor.
    requestAnimationFrame(() => {
      if (document.activeElement !== input) {
        try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch {} }
      }
    });
  };
  const onChatModeKeyboardClick = (event) => {
    event.preventDefault();
    if (document.body?.classList?.contains('pm-chat-voice-active')) return;
    if (event.isTrusted) {
      try { pmHaptic?.(10); } catch {}
    }
    setChatComposerMode(true, {
      animate: true,
      preserveScroll: true,
      reason: 'keyboard',
    });
    focusChatComposerInput();
  };
  const onChatModeVoiceClick = (event) => {
    event.preventDefault();
    if (document.body?.classList?.contains('pm-chat-voice-active')) return;
    if (!chatVoiceHost) return;
    if (event.isTrusted) {
      try { pmHaptic?.(12); } catch {}
    }
    setChatComposerMode(true, {
      animate: true,
      preserveScroll: true,
      reason: 'voice',
      update: false,
    });
    void _toggleChatVoiceMode({ autoStart: true }).catch((err) => {
      console.warn('[mobile chat] launcher voice open failed:', err);
      if (!document.body?.classList?.contains('pm-chat-voice-active')) {
        setChatComposerMode(false, {
          animate: false,
          preserveScroll: true,
          reason: 'voice-error',
        });
      }
    });
  };
  modeKeyboardButton?.addEventListener('click', onChatModeKeyboardClick);
  modeVoiceButton?.addEventListener('click', onChatModeVoiceClick);

  async function syncMobileThreadHistory(history = _mobileHistoryForServer(), options = {}) {
    try {
      await updateMobileChatSessionHistory(requestedSession, history, options);
    } catch (err) {
      console.warn('[mobile chat] failed to sync history:', err);
      pmToast('Could not sync edited chat history.', 'error');
    }
  }

  async function copyMobileTextValue(text, successMessage = 'Message copied') {
    const value = _mobileCopyPlain(text);
    if (!value) return false;
    try {
      await navigator.clipboard.writeText(value);
      pmToast(successMessage, 'success');
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        pmToast(successMessage, 'success');
        return true;
      } catch {
        pmToast('Copy failed', 'error');
        return false;
      } finally {
        ta.remove();
      }
    }
  }

  async function copyMobileChatMessage(index) {
    const msg = _activeMobileThread()[index];
    return copyMobileTextValue(_mobileMessageCopyText(msg));
  }

  function _mobileSpeakResponseLabel() {
    const settings = __pmVoice?.settings || {};
    const mode = String(settings.voiceMode || 'default');
    const provider = String(settings.ttsProvider || __pmVoice?.provider?.ttsProvider || _outputProviderForMode(mode) || 'browser');
    if (provider === 'openai_realtime') return `${_mobileRealtimeProviderLabel()} · ${String(settings.realtimeVoice || __pmVoice?.provider?.voice || 'saved voice')}`;
    if (provider === 'xai') return `xAI / Grok · ${String(settings.serverVoice || __pmVoice?.provider?.ttsVoice || 'saved voice')}`;
    if (provider === 'openai') return `OpenAI · ${String(settings.serverVoice || __pmVoice?.provider?.ttsVoice || 'saved voice')}`;
    return 'Browser voice';
  }

  function _showMobileSpeakResponseConfirm({ text, onConfirm }) {
    const clean = _cleanVoiceSpeechText(text);
    if (!clean) return;
    const existing = document.querySelector('.pm-speak-confirm-overlay');
    existing?.remove?.();
    const overlay = document.createElement('div');
    overlay.className = 'pm-speak-confirm-overlay';
    overlay.setAttribute('role', 'presentation');
    overlay.innerHTML = `
      <section class="pm-speak-confirm" role="dialog" aria-modal="true" aria-labelledby="pm-speak-confirm-title">
        <button type="button" class="pm-speak-confirm-close" data-speak-close aria-label="Close">${ICONS.x}</button>
        <div class="pm-speak-confirm-icon">${ICONS.volume || ICONS.play}</div>
        <h2 id="pm-speak-confirm-title">Speak response?</h2>
        <p>Play this Prometheus message with ${escapeHtml(_mobileSpeakResponseLabel())}.</p>
        <div class="pm-speak-confirm-actions">
          <button type="button" class="pm-speak-confirm-btn secondary" data-speak-close>Cancel</button>
          <button type="button" class="pm-speak-confirm-btn primary" data-speak-confirm>Speak</button>
        </div>
      </section>`;
    const close = () => overlay.remove();
    overlay.addEventListener('click', async (event) => {
      const target = event.target;
      if (target === overlay || target?.closest?.('[data-speak-close]')) {
        close();
        return;
      }
      if (target?.closest?.('[data-speak-confirm]')) {
        try { _unlockVoiceAudio(); } catch {}
        close();
        try { await onConfirm?.(clean); }
        catch (err) { pmToast(err?.message || 'Could not speak response', 'error'); }
      }
    });
    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add('is-visible'));
  }

  async function speakMobileChatMessage(index) {
    const msg = _activeMobileThread()[index];
    if (!_isMobileAssistantMessage(msg)) return;
    const text = _mobileMessageCopyText(msg);
    if (!String(text || '').trim()) return;
    _showMobileSpeakResponseConfirm({
      text,
      onConfirm: async (clean) => {
        __pmVoice.lastAi = clean;
        _ttsStop();
        await _ttsSpeak(clean);
      },
    });
  }

  async function forkMobileConversationFromMessage(index) {
    const thread = _activeMobileThread();
    const sourceSessionId = String(__pmChat.activeSessionId || '').trim();
    const msg = thread[index];
    if (!_isMobileAssistantMessage(msg)) return;
    const forkedThread = thread.slice(0, index + 1).map(_cloneMobileMessageForBranch).filter(Boolean);
    const sid = createMobileChatSessionId();
    const titleSeed = forkedThread.find((item) => item.role === 'user')?.body?.text || 'Forked chat';
    const title = String(titleSeed || 'Forked chat').replace(/\s+/g, ' ').trim().slice(0, 72) || 'Forked chat';
    try {
      await createMobileChatSession(sid, { title });
      await updateMobileChatSessionHistory(sid, _mobileHistoryForServer(forkedThread));
      if (sourceSessionId) {
        await mobileGatewayFetch(`/api/sessions/${encodeURIComponent(sid)}/resources/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceSessionId }),
        });
      }
      __pmChat.threads[sid] = forkedThread;
      __pmChat.attachments[sid] = [];
      __pmChat.activeSessionId = sid;
      _rememberMobileLastChatSession(sid);
      __pmChat.editingMessageIndex = -1;
      navigate?.(`#mobile/chat/${encodeURIComponent(sid)}`);
      pmToast('Conversation forked', 'success');
    } catch (err) {
      pmToast(`Fork failed: ${err.message || err}`, 'error');
    }
  }

  async function createMobileForkFromThread(forkedThread, sourceSessionId, titleSeed = 'Forked chat') {
    const thread = (Array.isArray(forkedThread) ? forkedThread : []).filter(Boolean);
    if (!thread.length) return false;
    const sid = createMobileChatSessionId();
    const title = String(titleSeed || 'Forked chat').replace(/\s+/g, ' ').trim().slice(0, 72) || 'Forked chat';
    try {
      await createMobileChatSession(sid, { title });
      await updateMobileChatSessionHistory(sid, _mobileHistoryForServer(thread));
      if (sourceSessionId) {
        await mobileGatewayFetch(`/api/sessions/${encodeURIComponent(sid)}/resources/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceSessionId }),
        });
      }
      __pmChat.threads[sid] = thread;
      __pmChat.attachments[sid] = [];
      __pmChat.activeSessionId = sid;
      _rememberMobileLastChatSession(sid);
      __pmChat.editingMessageIndex = -1;
      closeMobileSideChatSheet();
      navigate?.(`#mobile/chat/${encodeURIComponent(sid)}`);
      pmToast('Conversation forked', 'success');
      return true;
    } catch (err) {
      pmToast(`Fork failed: ${err.message || err}`, 'error');
      return false;
    }
  }

  async function forkMobileSideConversationFromMessage(index) {
    const msg = sideState.thread?.[Number(index)];
    if (!_isMobileAssistantMessage(msg)) return false;
    const forkedThread = sideState.thread
      .slice(0, Number(index) + 1)
      .map(_cloneMobileMessageForBranch)
      .filter(Boolean);
    const titleSeed = forkedThread.find((item) => item.role === 'user')?.body?.text || 'Forked side chat';
    return createMobileForkFromThread(forkedThread, String(sideState.link?.id || requestedSession || '').trim(), titleSeed);
  }

  async function copyMobileBackgroundAgentResponse(id) {
    const record = _mobileBackgroundAgentDetailRecord(String(id || '').trim());
    if (!record) return false;
    const message = _mobileBackgroundAgentDetailMessage(record);
    return copyMobileTextValue(_mobileMessageCopyText(message) || record.error || record.result, 'Agent response copied');
  }

  function speakMobileResponseText(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    _showMobileSpeakResponseConfirm({
      text: clean,
      onConfirm: async (spoken) => {
        __pmVoice.lastAi = spoken;
        _ttsStop();
        await _ttsSpeak(spoken);
      },
    });
  }

  function speakMobileSideMessage(index) {
    const msg = sideState.thread?.[Number(index)];
    if (!_isMobileAssistantMessage(msg)) return;
    speakMobileResponseText(_mobileMessageCopyText(msg));
  }

  function speakMobileBackgroundAgentResponse(id) {
    const record = _mobileBackgroundAgentDetailRecord(String(id || '').trim());
    if (!record) return;
    const message = _mobileBackgroundAgentDetailMessage(record);
    speakMobileResponseText(_mobileMessageCopyText(message) || record.error || record.result);
  }

  async function forkMobileBackgroundConversation(id) {
    const cleanId = String(id || '').trim();
    const record = _mobileBackgroundAgentDetailRecord(cleanId);
    if (!record) return false;
    const promptText = _mobileBackgroundAgentDetailPrompt(record);
    const promptMessage = promptText
      ? {
          role: 'user',
          content: promptText,
          body: { text: promptText },
          timestamp: Number(record.startedAt || Date.now()) || Date.now(),
        }
      : null;
    const steerMessages = (Array.isArray(record.steerMessages) ? record.steerMessages : [])
      .map((steer) => {
        const content = String(steer?.content || steer?.body?.text || '').trim();
        if (!content) return null;
        return {
          ...steer,
          role: 'user',
          content,
          body: { ...(steer?.body || {}), text: content },
          timestamp: Number(steer?.timestamp || Date.now()) || Date.now(),
        };
      })
      .filter(Boolean);
    const answer = _cloneMobileMessageForBranch(_mobileBackgroundAgentDetailMessage(record));
    const forkedThread = [promptMessage, ...steerMessages, answer].filter(Boolean);
    return createMobileForkFromThread(
      forkedThread,
      String(record.sessionId || requestedSession || '').trim(),
      promptText || `${record.agentName || 'Background agent'} follow-up`,
    );
  }

  function _pressMobileSideAction(button) {
    try { pmHaptic(12); } catch {}
    try {
      button.classList.add('is-pressed');
      window.setTimeout(() => button.classList.remove('is-pressed'), 220);
    } catch {}
  }

  function handleMobileSideMessageAction(button) {
    const action = String(button?.getAttribute?.('data-msg-action') || '').trim();
    const index = Number(button?.getAttribute?.('data-msg-index'));
    if (!action || !Number.isFinite(index)) return;
    _pressMobileSideAction(button);
    if (sideState.backgroundAgentId) {
      const record = _mobileBackgroundAgentDetailRecord(sideState.backgroundAgentId);
      const steer = index >= 0 && Array.isArray(record?.steerMessages)
        ? record.steerMessages[index]
        : null;
      if (action === 'copy' && steer) {
        return copyMobileTextValue(String(steer.content || ''), 'Steer message copied');
      }
      return;
    }
    if (action === 'copy') return copyMobileTextValue(_mobileMessageCopyText(sideState.thread?.[index]));
    if (action === 'speak') return speakMobileSideMessage(index);
    if (action === 'fork') return forkMobileSideConversationFromMessage(index);
  }

  function handleMobileBackgroundAgentAction(button) {
    const action = String(button?.getAttribute?.('data-pm-background-action') || '').trim();
    const id = String(button?.getAttribute?.('data-pm-background-id') || '').trim();
    if (!action || !id) return;
    _pressMobileSideAction(button);
    if (action === 'copy') return copyMobileBackgroundAgentResponse(id);
    if (action === 'speak') return speakMobileBackgroundAgentResponse(id);
    if (action === 'fork') return forkMobileBackgroundConversation(id);
  }

  function finishMobileComposerEdit() {
    const edit = messageComposerEdit;
    if (!edit) return;
    messageComposerEdit = null;
    __pmChat.editingMessageIndex = -1;
    form.querySelector('.pm-composer-edit-status')?.remove();
    form.classList.remove('is-message-editing');
    input.value = edit.previousDraft;
    input.readOnly = false;
    resizeComposerInput();
    _pmUpdateComposerRichPreview(page, input);
    updateComposerSubmitState();
  }

  function startMobileEditUserMessage(index) {
    const thread = _activeMobileThread();
    const msg = thread[index];
    if (!msg || msg.role !== 'user') return;
    startMobileComposerEditor(index, _mobileMessageCopyText(msg));
  }

  function startMobileComposerEditor(index, text, saveQueueEdit = null) {
    if (messageComposerEdit?.submitting) return;
    const previousDraft = messageComposerEdit?.previousDraft ?? input.value;
    finishMobileComposerEdit();
    messageComposerEdit = { index, previousDraft, saveQueueEdit, submitting: false };
    __pmChat.editingMessageIndex = index;
    const status = document.createElement('div');
    status.className = 'pm-composer-edit-status';
    status.innerHTML = '<span>Editing message</span><button type="button" aria-label="Cancel message edit">Cancel</button>';
    if (saveQueueEdit) status.querySelector('span').textContent = 'Editing queued message';
    status.querySelector('button').addEventListener('click', () => cancelMobileEditUserMessage(index));
    form.prepend(status);
    form.classList.add('is-message-editing');
    input.value = text;
    setChatComposerMode(true, { animate: true, preserveScroll: true, reason: 'edit' });
    resizeComposerInput();
    _pmUpdateComposerRichPreview(page, input);
    updateComposerSubmitState();
    renderThreadNow();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function cancelMobileEditUserMessage(index) {
    if (messageComposerEdit?.submitting) return;
    finishMobileComposerEdit();
    renderThreadNow();
  }

  async function submitMobileEditedUserMessage(index) {
    const edit = messageComposerEdit;
    const nextText = String(input?.value || '').trim();
    if (!edit || edit.index !== index || edit.submitting || !nextText) return;
    edit.submitting = true;
    input.readOnly = true;
    updateComposerSubmitState();
    try {
      if (edit.saveQueueEdit) {
        if (!await edit.saveQueueEdit(nextText)) throw new Error('The queue changed or the update failed. Your edit is still here.');
      } else await rerunMobileEditedUserMessage(index, nextText);
      if (messageComposerEdit === edit) finishMobileComposerEdit();
      renderThreadNow();
    } catch (error) {
      edit.submitting = false;
      if (messageComposerEdit === edit) {
        input.readOnly = false;
        __pmChat.editingMessageIndex = index;
        input.value = nextText;
      }
      updateComposerSubmitState();
      renderThreadNow();
      pmToast(`Message could not be edited: ${error?.message || error}`, 'error');
    }
  }

  async function rerunMobileEditedUserMessage(index, nextText) {
    const thread = _activeMobileThread();
    const userMsg = thread[index];
    if (!userMsg || userMsg.role !== 'user') return;
    if (__pmChat.activeRuns?.[requestedSession]?.busy) {
      try { await markMobileEditRerunReset(requestedSession); } catch {}
      __pmChat.activeRuns?.[requestedSession]?.abort?.abort();
      await new Promise((resolve) => setTimeout(resolve, 180));
    }
    const previousText = _mobileMessageCopyText(userMsg);
    if (previousText === nextText && !__pmChat.activeRuns?.[requestedSession]?.busy) {
      cancelMobileEditUserMessage(index);
      return;
    }
    const variants = _ensureMobilePromptVariantsForEdit(index) || [];
    const editedUser = _makeMobileUserMessage(nextText, Array.isArray(userMsg.body?.attachments) ? userMsg.body.attachments : []);
    const nextVariant = { user: _cloneMobileMessageForBranch(editedUser), assistant: null, tail: [] };
    variants.push(nextVariant);
    const activeIndex = variants.length - 1;
    const activeUser = _attachMobilePromptVariantsToUserMessage(editedUser, variants, activeIndex);
    thread.splice(index, thread.length - index, activeUser);
    __pmChat.thread = thread;
    __pmChat.threads[requestedSession] = thread;
    __pmChat.editingMessageIndex = -1;
    _reindexMobileThread(thread);
    renderThreadNow();
    await syncMobileThreadHistory(_mobileHistoryForServer(thread.slice(0, index)), { resetCompaction: true });
    finishMobileComposerEdit();
    await sendMessage(nextText, { reuseExistingUserIndex: index, skipUserBubble: true, attachments: Array.isArray(userMsg.body?.attachments) ? userMsg.body.attachments : [] });
  }

  async function switchMobilePromptVariant(index, targetIndex) {
    if (__pmChat.activeRuns?.[requestedSession]?.busy) {
      pmToast('Wait for Prometheus to finish before switching variants.', 'info');
      return;
    }
    const thread = _activeMobileThread();
    const msg = thread[index];
    if (!msg || msg.role !== 'user') return;
    const variants = _saveActiveMobilePromptVariant(index);
    if (!Array.isArray(variants) || !variants[targetIndex]) return;
    const selected = variants[targetIndex];
    const nextUser = _attachMobilePromptVariantsToUserMessage(selected.user, variants, targetIndex);
    const replacement = [nextUser];
    if (selected.assistant) replacement.push(_cloneMobileMessageForBranch(selected.assistant));
    if (Array.isArray(selected.tail)) replacement.push(...selected.tail.map(_cloneMobileMessageForBranch).filter(Boolean));
    thread.splice(index, thread.length - index, ...replacement);
    __pmChat.editingMessageIndex = -1;
    _reindexMobileThread(thread);
    renderThreadNow();
    await syncMobileThreadHistory(_mobileHistoryForServer(thread), { resetCompaction: true });
  }

  async function handleMobileMessageAction(button) {
    const action = String(button?.getAttribute?.('data-msg-action') || '').trim();
    const index = Number(button?.getAttribute?.('data-msg-index'));
    if (!action || !Number.isFinite(index)) return;
    if (action === 'copy' || action === 'speak' || action === 'fork') {
      try { pmHaptic(12); } catch {}
      try {
        button.classList.add('is-pressed');
        window.setTimeout(() => button.classList.remove('is-pressed'), 220);
      } catch {}
    }
    if (action === 'copy') return copyMobileChatMessage(index);
    if (action === 'speak') return speakMobileChatMessage(index);
    if (action === 'fork') return forkMobileConversationFromMessage(index);
    if (action === 'edit') return startMobileEditUserMessage(index);
    if (action === 'cancel-edit') return cancelMobileEditUserMessage(index);
    if (action === 'submit-edit') return submitMobileEditedUserMessage(index);
    if (action === 'variant-prev') return switchMobilePromptVariant(index, _getMobilePromptVariantActiveIndex(index) - 1);
    if (action === 'variant-next') return switchMobilePromptVariant(index, _getMobilePromptVariantActiveIndex(index) + 1);
  }

  function noteChatStreamSeq(evt) {
    if (!evt) return true;
    const seq = Math.max(0, Math.floor(Number(evt?.seq || 0)) || 0);
    const streamId = evt?.streamId ? String(evt.streamId) : '';
    const cid = typeof evt.clientRequestId === 'string' ? evt.clientRequestId.trim() : '';
    if (cid) {
      if (!__pmChat.sentClientRequestIds || typeof __pmChat.sentClientRequestIds !== 'object') __pmChat.sentClientRequestIds = {};
      const previous = __pmChat.sentClientRequestIds[requestedSession];
      const currentRun = __pmChat.activeRuns?.[requestedSession] || {};
      const currentStreamId = String(currentRun.streamId || '').trim();
      // A second tab may have a speculative request ID for the same session.
      // Once the gateway gives us a stream ID, that stream is the authority;
      // adopt its request identity instead of dropping every replay frame.
      // Only reject a frame when this tab already owns a different, known
      // stream and the incoming frame is demonstrably from that other stream.
      if (previous && previous !== cid && currentStreamId && streamId && currentStreamId !== streamId) return false;
      __pmChat.sentClientRequestIds[requestedSession] = cid;
    }
    const runtimeId = String(evt?.runtimeId || evt?.run?.id || evt?.activeRun?.id || '').trim();
    if (runtimeId) {
      if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
      const run = __pmChat.activeRuns[requestedSession] || {};
      __pmChat.activeRuns[requestedSession] = { ...run, busy: run.busy !== false, runtimeId };
      _rememberMobileActiveRun(requestedSession, { runtimeId });
    }
    if (!seq) {
      return receipts.accept(requestedSession, evt);
    }
    if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
    const run = __pmChat.activeRuns[requestedSession] || {};
    const previousStreamId = String(run.streamId || '').trim();
    const streamChanged = !!streamId && !!previousStreamId && streamId !== previousStreamId;
    const prevSeq = Math.max(0, Math.floor(Number(run.lastSeq || 0)) || 0);
    if (!streamChanged && seq <= prevSeq) return false;
    if (!receipts.accept(requestedSession, evt)) return false;
    __pmChat.activeRuns[requestedSession] = {
      ...run,
      busy: true,
      lastSeq: seq,
      streamId: streamId || run.streamId || '',
      runtimeId: runtimeId || run.runtimeId || '',
      clientRequestId: cid || run.clientRequestId || '',
    };
    _rememberMobileActiveRun(requestedSession, {
      lastSeq: seq,
      streamId: streamId || run.streamId || '',
      runtimeId: runtimeId || run.runtimeId || '',
      clientRequestId: cid || run.clientRequestId || '',
    });
    return true;
  }

  function replayFrameToEvent(frame) {
    if (!frame) return null;
    return {
      type: String(frame.type || ''),
      ...(frame.data || {}),
      seq: frame.seq,
      streamId: frame.streamId,
      at: frame.at,
    };
  }

  function processEntriesFromReplayFrames(frames) {
    const entries = [];
    const replayState = { liveTraceEntries: entries, streaming: true };
    for (const frame of Array.isArray(frames) ? frames : []) {
      const evt = replayFrameToEvent(frame);
      if (!evt?.type) continue;
      switch (evt.type) {
        case 'agent_mode':
          if (evt.mode) entries.push({ type: 'info', text: `Agent mode: ${evt.mode}${evt.turnKind ? ` (${evt.turnKind})` : ''}`, extra: evt });
          break;
        case 'thinking':
        case 'agent_thought': {
          _handleMobileCleanThought(replayState, evt);
          break;
        }
        case 'thinking_delta': {
          // Match live handling: raw thinking deltas stay private. An explicit
          // reasoning summary is reconstructed into the same replaceable
          // progress slot used by the active stream.
          if (chatProgressVisibility(evt) === 'summary') {
            const text = String(evt.thinking || evt.text || '');
            if (text) {
              _handleMobileReasoningSummaryDelta(replayState, { ...evt, text, type: evt.type === 'reasoning_summary' ? 'reasoning_summary' : 'reasoning_summary_delta' });
            }
          }
          break;
        }
        case 'reasoning_summary':
        case 'reasoning_summary_delta': {
          const text = String(evt.text || evt.summary || '');
          if (text) {
            _handleMobileReasoningSummaryDelta(replayState, { ...evt, text, type: evt.type === 'reasoning_summary' ? 'reasoning_summary' : 'reasoning_summary_delta' });
          }
          break;
        }
        case 'info':
        case 'ui_preflight':
          if (evt.message) {
            const compactionStatus = mobileCompactionStatusFromText(evt.message);
            if (compactionStatus) _appendMobileCompactionTrace(replayState, compactionStatus, evt.summary || '', evt);
            else entries.push({ type: 'info', text: String(evt.message), extra: evt });
          }
          break;
        case 'heartbeat':
          break;
        case 'tool_call': {
          if (mobileCompactionEventAction(evt) === 'context_compaction') {
            _appendMobileCompactionTrace(replayState, 'compacting', '', evt.args || evt);
            break;
          }
          applyToolActivityEvent(entries, 'call', evt);
          break;
        }
        case 'tool_result': {
          if (mobileCompactionEventAction(evt) === 'context_compaction') {
            const status = String(evt?.extra?.status || evt?.status || '').toLowerCase() || (evt.error ? 'failed' : 'compacted');
            _appendMobileCompactionTrace(replayState, status, evt?.extra?.summary || evt?.summary || '', evt.extra || evt);
            break;
          }
          applyToolActivityEvent(entries, 'result', evt);
          break;
        }
        case 'tool_progress': {
          if (mobileCompactionEventAction(evt) === 'context_compaction') {
            _appendMobileCompactionTrace(replayState, 'compacting', '', evt.extra || evt);
            break;
          }
          applyToolActivityEvent(entries, 'progress', evt);
          break;
        }
        case 'vision_injected':
          // Replayed turns must keep analyze_image/analyze_video previews and
          // screenshots as visible cards, matching the live stream.
          _appendMobileVisionTrace(replayState, evt);
          break;
        case 'canvas_present': {
          const path = String(evt.path || '').trim();
          if (path) entries.push({ type: 'file', text: `Presented file: ${path}`, extra: evt });
          break;
        }
        case 'model_switched':
        case 'main_model_changed': {
          const model = evt.model || evt.modelRef || evt.providerId || '';
          if (model) entries.push({ type: 'info', text: `Model: ${model}`, extra: evt });
          break;
        }
        default:
          break;
      }
    }
    _flushMobileTraceThoughtProbe(replayState, { force: true });
    return entries;
  }

function _earliestMobileWorkStart(...values) {
  const candidates = values
    .map((value) => Number(value || 0))
    .filter((value) => Number.isFinite(value) && value > 0);
  return candidates.length ? Math.min(...candidates) : Date.now();
}

function _resetMobileLiveAiTurnForReplay(aiTurn, options = {}) {
  if (!aiTurn) return;
  _clearMobileVisualStreamTimer(aiTurn);
    // A replay/runtime can have a newer attachment timestamp than the visible
    // turn. For the same request, elapsed work always starts at the earliest
    // known boundary and must never jump forward on reconnect.
    const startedAt = _earliestMobileWorkStart(
      aiTurn.workStartedAt,
      aiTurn.startedAt,
      aiTurn.timestamp,
      options.startedAt,
    );
    aiTurn.streaming = true;
    aiTurn.time = '';
    aiTurn.timestamp = startedAt;
    aiTurn.workStartedAt = startedAt;
    aiTurn.workEndedAt = 0;
    aiTurn.workDurationMs = 0;
    aiTurn.body = { ...(aiTurn.body || {}), sender: '', text: '' };
    aiTurn.content = '';
    aiTurn.processEntries = [];
    aiTurn.liveTraceEntries = [];
    aiTurn.finalResponseStarted = false;
    delete aiTurn._pmFinalReceived;
    delete aiTurn._pmFinalized;
    delete aiTurn._pmLiveActivityCompleted;
    aiTurn.toolActivityStarted = false;
    aiTurn.agentExecutionMode = '';
    if (options.clientRequestId) aiTurn._clientRequestId = options.clientRequestId;
    delete aiTurn.fileChanges;
    delete aiTurn.productCarousel;
    delete aiTurn.richArtifacts;
    delete aiTurn._pmVisualStreamPending;
    delete aiTurn._pmVisualStreamFull;
  }


  function applyMobileChatStreamEvent(aiTurn, evt) {
    rememberMobileStreamOwner(aiTurn, requestedSession);
    aiTurn = _mobileStreamTargetTurn(aiTurn);
    rememberMobileStreamOwner(aiTurn, requestedSession);
    if (!aiTurn || !evt?.type) return '';
    const eventRequestId = String(evt.clientRequestId || '').trim();
    const turnRequestId = String(aiTurn._clientRequestId || '').trim();
    // Replayed frames must never append to a cached answer owned by another
    // request. Sequence receipts alone cannot protect this after reconnect.
    if (eventRequestId && turnRequestId && eventRequestId !== turnRequestId
      && aiTurn._pmAdmissionPending !== true && aiTurn._pmRejectedAdmission !== true) return 'duplicate';
    const isTerminalStreamEvent = ['final', 'done', 'error'].includes(String(evt.type || '').trim());
    const sequenceAccepted = noteChatStreamSeq(evt);
    const terminalStreamMatchesTurn = !evt.streamId
      || !aiTurn._streamId
      || String(evt.streamId).trim() === String(aiTurn._streamId).trim();
    // A reconnect can deliver the terminal frame after an earlier replay has
    // already advanced the sequence/receipt cursor. If this turn has not
    // crossed its terminal boundary yet, the terminal payload still has to be
    // applied; otherwise onDone sees only a live row and recovery reopens it.
    if (!sequenceAccepted && (!isTerminalStreamEvent
      || !terminalStreamMatchesTurn
      || aiTurn._pmFinalReceived === true
      || aiTurn._pmFinalized === true)) return 'duplicate';
    if (evt.type === 'error' && _isMobileRuntimeAbortEvent(evt)) {
      if (aiTurn._pmAbortRequested === true || aiTurn._pmAbortAcknowledged === true) {
        _ackMobileAbort(aiTurn);
        return 'aborted';
      }
      if (aiTurn._pmFinalReceived === true) return 'duplicate';
    }
    const eventClientRequestId = String(evt.clientRequestId || '').trim();
    if (eventClientRequestId && (aiTurn._pmAdmissionPending === true || !String(aiTurn._clientRequestId || '').trim())) {
      aiTurn._clientRequestId = eventClientRequestId;
    }
    // A planned gateway restart ends the old stream with a terminal checkpoint
    // frame, then the resumed turn (same clientRequestId) opens a NEW stream
    // that writes into this same row. Without reviving it, the row stayed
    // "finished": tokens still painted, but the live tool trace only renders
    // for streaming rows, so tools were invisible until the app was reopened.
    {
      const incomingStreamId = String(evt.streamId || '').trim();
      const priorStreamId = String(aiTurn._streamId || '').trim();
      const eventAt = Number(evt.at || 0) || Date.now();
      const endedAt = Number(aiTurn.workEndedAt || 0) || 0;
      if (!isTerminalStreamEvent && incomingStreamId && priorStreamId && incomingStreamId !== priorStreamId
        && (aiTurn._pmFinalReceived === true || aiTurn._pmFinalized === true || aiTurn._done === true || aiTurn.streaming !== true)
        && (!endedAt || eventAt >= endedAt - 1000)) {
        aiTurn._pmFinalReceived = false;
        aiTurn._pmFinalized = false;
        aiTurn._pmLiveActivityCompleted = false;
        delete aiTurn._done;
        aiTurn.streaming = true;
        delete aiTurn.workEndedAt;
      }
    }
    noteRowStreamSeq(aiTurn, evt);
    if (evt.streamId) aiTurn._streamId = String(evt.streamId).trim();
    if (evt.runtimeId || evt.run?.id || evt.activeRun?.id) {
      aiTurn.runtimeId = String(evt.runtimeId || evt.run?.id || evt.activeRun?.id || '').trim();
    }
    if (evt.type !== 'error') {
      aiTurn._pmAdmissionPending = false;
      delete aiTurn._pmAdmissionClientRequestId;
    }
    if (evt.type !== 'error') _clearRecoveredMobileChatError(aiTurn);
    noteMobilePendingEvent(aiTurn, evt);
    _maybeFlushMobileThinkingBeforeEvent(aiTurn, evt);
    // HTTP, queue WebSocket, and reconnect replay converge here after request/sequence validation.
    disposeTaskLive.activity?.(requestedSession, evt);
    const sharedRuntime = mobileChatRuntimeAdapter.observeStreamEvent(requestedSession, aiTurn, evt);
    if (!aiTurn._pmRecoveryReplay && [
      'token', 'thinking', 'agent_thought', 'reasoning_summary_delta', 'reasoning_summary',
      'info', 'ui_preflight', 'tool_call', 'tool_result', 'tool_progress',
      'final', 'done', 'error',
    ].includes(evt.type)) clearToolActivityStatus();
    try {
      switch (evt.type) {
      case 'final_response_start':
        beginFinalResponse(aiTurn);
        _settleMobileChatSteerWorkflow(__pmChat.threads?.[requestedSession], aiTurn);
        renderThreadSoon();
        return 'streaming';
      case 'token':
        if (evt.text) {
          const chunk = String(evt.text);
          if (_shouldRouteMobileTokenToLiveTrace(aiTurn)) {
            _appendMobileLiveTrace(aiTurn, 'preamble', chunk, { append: true });
          } else {
            _appendMobileVisualStreamToken(aiTurn, chunk, renderThreadSoon);
            mobileChatRuntimeAdapter.appendStreamEvent(sharedRuntime, aiTurn, evt, chunk);
          }
          _settleMobileChatSteerWorkflow(__pmChat.threads?.[requestedSession], aiTurn);
        }
        renderThreadSoon();
        return 'streaming';
      case 'agent_mode':
        aiTurn.agentExecutionMode = String(evt.mode || aiTurn.agentExecutionMode || '').trim();
        if (aiTurn.agentExecutionMode === 'execute') _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        if (evt.mode) _appendMobileProcess(aiTurn, 'info', `Agent mode: ${evt.mode}${evt.turnKind ? ` (${evt.turnKind})` : ''}`, evt);
        renderThreadSoon();
        return 'streaming';
      case 'runtime_registered':
        if (evt.runtimeId || evt.run?.id) {
          aiTurn.runtimeId = String(evt.runtimeId || evt.run?.id || '').trim();
        }
        return 'streaming';
      case 'coding_context_packet': {
        const status = String(evt.status || 'omitted');
        const reason = String(evt.reason || 'unknown');
        const age = Number.isFinite(Number(evt.ageMs)) ? `, age ${Math.round(Number(evt.ageMs) / 1000)}s` : '';
        aiTurn.codingContextPacketDecision = { ...evt, receivedAt: Date.now() };
        if (status !== 'omitted' || evt.taskId) {
          _appendMobileProcess(aiTurn, 'info', `Code context: ${status} (${reason}${age})`, evt);
          renderThreadSoon();
        }
        return 'streaming';
      }
      case 'thinking_delta': {
        if (_handleMobileThinkingDelta(aiTurn, evt)) renderThreadSoon();
        return 'streaming';
      }
      case 'reasoning_summary':
      case 'reasoning_summary_delta': {
        if (_handleMobileReasoningSummaryDelta(aiTurn, evt)) renderThreadReasoningSoon();
        return 'streaming';
      }
      case 'reasoning_delta':
      case 'reasoning_summary': {
        const chunk = String(evt.text || evt.summary || evt.thinking || '');
        if (_handleMobileReasoningSummaryDelta(aiTurn, { ...evt, text: chunk })) renderThreadReasoningSoon();
        return 'streaming';
      }
      case 'thinking':
      case 'agent_thought': {
        if (_handleMobileCleanThought(aiTurn, evt)) renderThreadSoon();
        return 'streaming';
      }
      case 'info':
      case 'ui_preflight':
        if (evt.message) {
          const messageText = String(evt.message);
          const isCompactionPreflight = String(evt.type || '') === 'ui_preflight' && /^Compacting the thread before continuing/i.test(messageText);
          if (!isCompactionPreflight) {
            _appendMobileProcess(aiTurn, 'info', messageText, evt);
          }
          renderThreadSoon();
        }
        return 'streaming';
      case 'heartbeat':
        if (shouldShowActivityPill(evt.message) && !reconnectStatus.isReconnectPending()) setChatConnectionStatus(true, String(evt.message), { mode: 'activity' });
        return 'streaming';
      case 'progress_state':
        _applyMobileMainPlanProgress(evt, requestedSession);
        if (mobileReplayRenderDepth > 0) {
          mobileReplayRenderDirty = true;
          return 'streaming';
        }
        _renderMobileMainPlanDock(mainPlanDock, requestedSession);
        updateChatComposerSpace();
        return 'streaming';
      case 'tool_call': {
        if (mobileCompactionEventAction(evt) === 'context_compaction') {
          _appendMobileCompactionTrace(aiTurn, 'compacting', '', evt.args || evt);
          renderThreadSoon();
          return 'streaming';
        }
        _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        aiTurn.toolActivityStarted = true;
        const label = _mobileToolLabel(evt);
        const args = _safeJsonPreview(evt.args || evt.params || evt.input);
        _appendMobileProcess(aiTurn, 'tool', `${label}${args ? `: ${args}` : ''}`, evt);
        _applyMobileToolActivity(aiTurn, 'call', evt);
        renderStreamingThreadNow();
        return 'streaming';
      }
      case 'tool_result': {
        if (mobileCompactionEventAction(evt) === 'context_compaction') {
          const status = String(evt?.extra?.status || '').toLowerCase() || (evt.error ? 'failed' : 'compacted');
          _appendMobileCompactionTrace(aiTurn, status, evt?.extra?.summary || '', evt.extra || evt);
          renderThreadSoon();
          return 'streaming';
        }
        _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        aiTurn.toolActivityStarted = true;
        const label = _mobileToolResultLabel(evt);
        const result = _safeJsonPreview(evt.result || evt.output || evt.error || '', 180);
        _collectMediaFromToolEvent(aiTurn, evt);
        _appendMobileProcess(aiTurn, evt.error ? 'error' : 'result', `${label}${result ? ` -> ${result}` : ' complete'}`, evt);
        _applyMobileToolActivity(aiTurn, 'result', evt);
        if (_clearMobileToolProgress(requestedSession, String(evt.action || evt.name || evt.toolName || ''), String(evt.toolCallId || evt.tool_call_id || ''))) {
          _renderMobileToolProgressDock(toolProgressDock, requestedSession);
        }
        renderStreamingThreadNow();
        return 'streaming';
      }
      case 'vision_injected':
        _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        aiTurn.toolActivityStarted = true;
        _appendMobileVisionTrace(aiTurn, evt);
        renderThreadSoon();
        return 'streaming';
      case 'tool_progress': {
        _moveMobileWorkflowBubbleBeforeTool(aiTurn);
        aiTurn.toolActivityStarted = true;
        _collectMediaFromToolEvent(aiTurn, evt);
        const messageText = String(evt.message || '').trim();
        const progressText = messageText ? `${_mobileToolLabel(evt)}: ${messageText}` : _mobileToolLabel(evt);
        if (messageText) {
          _appendMobileProcess(aiTurn, 'info', progressText, evt);
          _applyMobileToolActivity(aiTurn, 'progress', evt);
        }
        if (_setMobileToolProgress(requestedSession, evt)) {
          _renderMobileToolProgressDock(toolProgressDock, requestedSession);
        }
        renderStreamingThreadNow();
        return 'streaming';
      }
      case 'canvas_present': {
        const path = String(evt.path || '').trim();
        if (!path) return 'streaming';
        const name = evt.name || path.split(/[\\/]/).pop();
        const kind = _mobileMediaKind({ path, name });
        _mergeMobileMediaIntoMessage(aiTurn, [{ path, name, kind }]);
        _appendMobileProcess(aiTurn, 'file', `Presented file: ${path}`, evt);
        renderStreamingThreadNow();
        window.__pmCanvasSheet?.open({
          name,
          kind,
          path,
          src: _mobileMediaUrl({ path }, 'inline'),
          download: _mobileMediaUrl({ path }, 'download'),
        });
        return 'streaming';
      }
      case 'model_stream_event': {
        const modelEvent = evt.event && typeof evt.event === 'object' ? evt.event : {};
        const eventType = String(modelEvent.type || '').trim();
        if (eventType === 'tool_call_start' || eventType === 'tool_call_done') {
          _moveMobileWorkflowBubbleBeforeTool(aiTurn);
          aiTurn.toolActivityStarted = true;
          _applyMobileToolActivity(aiTurn, eventType === 'tool_call_start' ? 'prepare' : 'prepared', {
            ...modelEvent,
            action: modelEvent.name,
          });
          renderStreamingThreadNow();
        }
        return 'streaming';
      }
      case 'model_switched':
      case 'main_model_changed': {
        if (evt.type === 'model_switched') window.__pmMobileTurnModelSwitched = String(evt.tier || '') !== 'main';
        if (evt.type === 'model_switched' && String(evt.tier || '') === 'main') {
          // Helper failed / handed back mid-turn: show the chat's own model again.
          _pmRevertMobileTurnModel();
          const back = evt.model || evt.modelRef || evt.providerId || 'main model';
          _appendMobileProcess(aiTurn, 'info', `Model: ${back}`, evt);
          renderThreadSoon();
          return 'streaming';
        }
        const detail = notifyMobileModelChanged(evt, { sessionId: __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID });
        const model = detail?.modelRef || detail?.model || evt.model || evt.modelRef || evt.providerId || 'model';
        _appendMobileProcess(aiTurn, 'info', `Model: ${model}`, evt);
        renderThreadSoon();
        return 'streaming';
      }
      case 'model_reverted': {
        // switch_model is turn-scoped; gateway emits this at turn end to revert badge.
        _pmRevertMobileTurnModel();
        return 'streaming';
      }
      case 'session_title':
        invalidateMobileDrawerSessions('mobile');
        return 'streaming';
      case 'final':
        _closeMobileTraceThoughts(aiTurn);
        aiTurn._pmLiveActivityCompleted = true;
        _clearMobileToolProgress(requestedSession);
        _renderMobileToolProgressDock(toolProgressDock, requestedSession);
        _collectMediaFromToolEvent(aiTurn, evt);
        if (evt.fileChanges) aiTurn.fileChanges = evt.fileChanges;
        if (evt.productCarousel) _mergeMobileProductCarouselIntoMessage(aiTurn, evt.productCarousel);
        _mergeMobileRichArtifacts(aiTurn, evt.richArtifacts);
        if (evt.text) {
          beginFinalResponse(aiTurn);
          _finishMobileVisualStreamText(aiTurn, String(evt.text));
        } else {
          _finishMobileVisualStreamText(aiTurn);
        }
        if (evt.goalCompletionReport) aiTurn.goalCompletionReport = evt.goalCompletionReport;
        aiTurn._pmFinalReceived = true;
        aiTurn.workStartedAt = _earliestMobileWorkStart(aiTurn.workStartedAt, aiTurn.createdAt, aiTurn.timestamp, evt.workStartedAt);
        aiTurn.workEndedAt = Number(evt.workEndedAt || aiTurn.workEndedAt || Date.now()) || Date.now();
        aiTurn.workDurationMs = Number.isFinite(Number(evt.workDurationMs))
          ? Math.max(0, Number(evt.workDurationMs), aiTurn.workEndedAt - aiTurn.workStartedAt)
          : Math.max(0, aiTurn.workEndedAt - _mobileAssistantWorkStartedAt(aiTurn));
        _settleMobileChatSteerWorkflow(__pmChat.threads?.[requestedSession], aiTurn);
        _rememberMobileCompletedAssistantTurn(requestedSession, aiTurn);
        mobileChatRuntimeAdapter.completeStream(requestedSession, evt.text || aiTurn.body?.text || aiTurn.content, aiTurn);
        _scheduleMobileThreadCacheSave(requestedSession, 80);
        _clearMobileBackgroundSpawnDockForSession(requestedSession);
        renderThreadSoon();
        return 'final';
      case 'done':
        _closeMobileTraceThoughts(aiTurn);
        aiTurn._pmLiveActivityCompleted = true;
        _clearMobileToolProgress(requestedSession);
        _renderMobileToolProgressDock(toolProgressDock, requestedSession);
        _collectMediaFromToolEvent(aiTurn, evt);
        if (evt.fileChanges) aiTurn.fileChanges = evt.fileChanges;
        if (evt.productCarousel) _mergeMobileProductCarouselIntoMessage(aiTurn, evt.productCarousel);
        _mergeMobileRichArtifacts(aiTurn, evt.richArtifacts);
        if (evt.goalCompletionReport) aiTurn.goalCompletionReport = evt.goalCompletionReport;
        if (evt.reply) {
          beginFinalResponse(aiTurn);
          _finishMobileVisualStreamText(aiTurn, String(evt.reply));
        } else {
          _finishMobileVisualStreamText(aiTurn);
        }
        aiTurn._pmFinalReceived = true;
        if (_isMobileGoalStartAcknowledgementText(evt.reply || aiTurn.body?.text || aiTurn.content)) {
          aiTurn.messageKind = 'goal_command_ack';
        }
        aiTurn.workStartedAt = _earliestMobileWorkStart(aiTurn.workStartedAt, aiTurn.createdAt, aiTurn.timestamp, evt.workStartedAt);
        aiTurn.workEndedAt = Number(evt.workEndedAt || aiTurn.workEndedAt || Date.now()) || Date.now();
        aiTurn.workDurationMs = Number.isFinite(Number(evt.workDurationMs))
          ? Math.max(0, Number(evt.workDurationMs), aiTurn.workEndedAt - aiTurn.workStartedAt)
          : Math.max(0, aiTurn.workEndedAt - _mobileAssistantWorkStartedAt(aiTurn));
        _settleMobileChatSteerWorkflow(__pmChat.threads?.[requestedSession], aiTurn);
        mobileChatRuntimeAdapter.completeStream(requestedSession, evt.reply || aiTurn.body?.text || aiTurn.content, aiTurn);
        return 'done';
      case 'error':
        _closeMobileTraceThoughts(aiTurn);
        aiTurn._pmLiveActivityCompleted = true;
        _clearMobileToolProgress(requestedSession);
        _renderMobileToolProgressDock(toolProgressDock, requestedSession);
        _finishMobileVisualStreamText(aiTurn);
        _recordMobileChatError(aiTurn, { message: String(evt.message || 'Chat error'), rawBody: String(evt.message || ''), payload: evt });
        mobileChatRuntimeAdapter.completeStream(requestedSession, aiTurn.body?.text || aiTurn.content, aiTurn);
        pmToast(aiTurn.errorPresentation);
        renderThreadNow();
        return 'error';
        default:
          return '';
      }
    } finally {
      // Rich process, trace, artifact, and lifecycle fields are updated by
      // the mobile event helpers above. Commit the complete source row after
      // each event so the runtime remains authoritative for the next paint.
      const streamTurnKey = String(sharedRuntime?.snapshot?.stream?.turnKey || '').trim();
      mobileChatRuntimeAdapter.replaceTranscriptRow(requestedSession, aiTurn, {
        key: streamTurnKey || undefined,
        source: `mobile-stream-event:${String(evt.type || 'unknown')}`,
      });
    }
  }

  // The gateway always finalizes a declared plan at turn end (in_progress ->
  // done, pending -> skipped) and emits one last progress_state. If the phone
  // was backgrounded/reconnecting it can miss those frames, and recovery paths
  // that find an already-finished turn return before replaying the plan, so
  // the pill stayed stuck (e.g. "1 of 4"). Mirror the server finalization
  // locally, then reconcile with the server's latest plan snapshot.
  function _finalizeMobileMainPlanForTurn(sid) {
    return finalizeMobileMainPlan(__pmChat, sid, loadMobileChatStreamReplay, _applyMobileMainPlanProgress, _renderMobileMainPlanDock);
  }

  // Canonical turn close for every finish path (POST final, WS terminal frame,
  // recovery merge). Idempotent: the first claim runs the side effects (plan
  // dock finalize, completeStream, run clear); later calls are no-ops unless
  // the row was revived. commit:false leaves render/persist to the caller.
  function finalizeMobileLiveAiTurn(aiTurn, options = {}) {
    const {
      sessionId = requestedSession,
      commit = true,
      planFinalize = true,
      markRead = true,
    } = options || {};
    const finalizeSid = String(sessionId || requestedSession || '').trim() || requestedSession;
    aiTurn = _mobileStreamTargetTurn(aiTurn);
    if (!claimMobileFinalize(aiTurn)) return false;
    _closeMobileTraceThoughts(aiTurn);
    aiTurn._pmLiveActivityCompleted = true;
    _flushMobilePendingThinkingBurst(aiTurn);
    _finishMobileVisualStreamText(aiTurn);
    aiTurn.streaming = false;
    aiTurn._pmFinalized = true;
    aiTurn.workEndedAt = Number(aiTurn.workEndedAt || Date.now()) || Date.now();
    aiTurn.workDurationMs = Math.max(0, aiTurn.workEndedAt - _mobileAssistantWorkStartedAt(aiTurn));
    aiTurn.time = _nowTime();
    aiTurn.timestamp = Number(aiTurn.timestamp || Date.now()) || Date.now();
    aiTurn.content = String(aiTurn.body?.text || '');
    _mergeMobileLiveTraceIntoProcess(aiTurn);
    _settleMobileChatSteerWorkflow(__pmChat.threads?.[finalizeSid], aiTurn);
    _rememberMobileCompletedAssistantTurn(finalizeSid, aiTurn);
    mobileChatRuntimeAdapter.completeStream(finalizeSid, aiTurn.body?.text || aiTurn.content, aiTurn);
    if (__pmChat.activeRuns?.[finalizeSid]) __pmChat.activeRuns[finalizeSid].abort = null;
    __pmChat.abort = null;
    _clearMobileActiveRun(finalizeSid);
    _markMobileSessionRunning(finalizeSid, false);
    if (planFinalize) _finalizeMobileMainPlanForTurn(finalizeSid);
    if (markRead && _isMobileChatSessionVisibleToUser(finalizeSid)) {
      markMobileChatSessionRead(finalizeSid, Date.now()).catch(() => {});
    }
    if (!commit) return true;
    const timerKey = String(requestedSession || 'chat');
    mobileStreamRenderScheduler.cancel(`mobile:thread:${timerKey}`);
    mobileStreamRenderScheduler.cancel(`mobile:patch:${timerKey}`);
    const scrollSnapshot = _mobileChatScrollSnapshot(body);
    const committedFinalTurn = mobileChatRuntimeAdapter.replaceTranscriptRow(requestedSession, aiTurn, {
      source: 'mobile-recovery-final',
    });
    const committedSource = committedFinalTurn?.source || aiTurn;
    // The mobile timeline deliberately omits command acknowledgements such as
    // "Started main-chat goal mode.". A direct row patch bypasses that
    // timeline filter and can put the acknowledgement back into the DOM until
    // the next reconnect/history paint. Force the filtered paint at this
    // boundary; the real main_chat_goal runtime turn is a separate row and
    // remains visible as soon as its lifecycle events arrive.
    if (_isMobileHiddenTranscriptMessage(committedSource)) {
      renderThreadNow();
    } else {
      const patchedFinal = _patchMobileThreadMessage(
        threadEl,
        committedSource,
        _activeMobileThread().indexOf(aiTurn),
      );
      if (patchedFinal) {
        _syncMobileWorkTimer(threadEl, body, requestedSession);
        _restoreMobileChatScroll(body, scrollSnapshot);
      } else {
        renderThreadNow();
      }
    }
    const finalThread = _activeMobileThread();
    _saveMobileThreadCache(requestedSession, finalThread);
    updateMobileChatSessionHistory(requestedSession, _mobileHistoryForServer(finalThread)).catch((err) => {
      console.warn('[mobile chat] failed to persist recovered turn:', err);
    });
    setBusy(false);
    return true;
  }

  function addCommandTurn(command, response) {
    const activeThread = _activeMobileThread();
    activeThread.push(_makeMobileUserMessage(command));
    const aiTurn = {
      role: 'ai',
      time: _nowTime(),
      timestamp: Date.now(),
      content: '',
      body: {
        sender: 'Prometheus',
        text: response.text || '',
        actions: Array.isArray(response.actions) ? response.actions : [],
      },
    };
    activeThread.push(aiTurn);
    renderThreadNow();
    return aiTurn;
  }

  function updateCommandTurn(turn, patch = {}) {
    if (!turn) return;
    turn.time = _nowTime();
    turn.body = {
      ...(turn.body || {}),
      ...patch,
      actions: Array.isArray(patch.actions) ? patch.actions : (turn.body?.actions || []),
    };
    renderThreadNow();
  }

  function normalizeBareSlashCommand(text) {
    const raw = String(text || '').trim().toLowerCase();
    if (!/^\/[a-z_]+$/.test(raw)) return '';
    if (raw === '/model') return '/models';
    return ['/models', '/new', '/screenshot', '/restart', '/update', '/stop', '/stop_now'].includes(raw) ? raw : '';
  }

  async function requestMobileMainChatAbort(sessionId = requestedSession, { showToast = true } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || sid !== requestedSession || sid !== __pmChat.activeSessionId) {
      return { success: false, message: 'This chat is no longer selected.' };
    }
    // Still uploading: no gateway turn exists yet, so stop locally and keep the draft.
    if (uploads.stop(sid)) {
      if (showToast) pmToast('Upload stopped.', 'info');
      return { success: true };
    }
    mobileChatRuntimeAdapter.requestInterruption(sid);
    const ownedRun = __pmChat.activeRuns?.[sid];
    const runtimeId = String(ownedRun?.runtimeId || _readMobileActiveRun(sid)?.runtimeId || '').trim();
    const localAbort = ownedRun?.abort;
    // Confirm the precise runtime before marking any row as stopped. A stale tap is a no-op.
    const direct = await stopMobileMainChat(sid, { runtimeId, source: 'mobile_stop_button' });
    if (!direct?.success) {
      if (showToast) pmToast(direct?.message || 'This turn could not be stopped.', 'error');
      return { success: false, message: direct?.message || 'Turn not stopped.', result: direct };
    }
    if (__pmChat.activeSessionId !== sid || requestedSession !== sid || __pmChat.activeRuns?.[sid] !== ownedRun ||
        (runtimeId && ownedRun?.runtimeId && String(ownedRun.runtimeId) !== runtimeId)) return direct;


    if (localAbort && typeof localAbort.abort === 'function') {

      try { localAbort.abort({ backendStopRequested: true }); } catch (err) {
        console.warn('[mobile chat] local abort failed:', err);
      }
    } else {
      const activeThread = _activeMobileThread();
      const aiTurn = _findLatestAssistantTurn(activeThread);
      if (aiTurn?.streaming) {
        aiTurn._pmAbortRequested = true;
        _appendMobileProcess(aiTurn, 'warn', 'Stop requested. Aborting the live runtime now.');
        const streamed = String(aiTurn.body?.text || aiTurn.content || '').trim();
        aiTurn.body = aiTurn.body || { sender: 'Prometheus', text: '' };
        aiTurn.body.text = streamed
          ? `[Stopped by user]\n\n${streamed}`
          : '[Generation stopped by user. Runtime abort sent and process log preserved.]';
        aiTurn.content = aiTurn.body.text;
        _ackMobileAbort(aiTurn);
        finalizeMobileLiveAiTurn(aiTurn);
      }
      _clearMobileActiveRun(sid);
      _markMobileSessionRunning(sid, false);
      setBusy(false, sid);
    }

    if (showToast) pmToast('Stopped.', 'success');
    return direct;
  }

  function screenshotRootActions() {
    return [
      { action: 'screenshot-desktop', label: 'Desktop', icon: 'monitor' },
      { action: 'screenshot-browser', label: 'Browser', icon: 'globe' },
      { action: 'screenshot-som', label: 'Clickable UI Map', icon: 'spark' },
    ];
  }

  // Manual /compact: a maintenance request, never a model turn (see manual-compact.js).
  function mobileManualCompact() {
    if (!mobileManualCompactInstance) {
      mobileManualCompactInstance = createManualCompactController({
        request: async (path, opts) => {
          const { api } = await import('../api.js');
          return api(path, opts);
        },
        readStatus: async (sessionId, id) => {
          const session = await loadMobileChatSession(sessionId, { force: true, historyLimit: 20, fullProcess: false });
          return session?.history?.find((row) => row.messageId === id);
        },
        getThread: (sessionId) => (__pmChat.threads[sessionId] ||= []),
        makeRow: (fields) => ({
          ...fields,
          role: fields.role === 'user' ? 'user' : 'ai',
          time: _nowTime(),
          body: { sender: fields.role === 'user' ? '' : 'Prometheus', text: fields.content },
        }),
        commit: (sessionId) => {
          _saveMobileThreadCache(sessionId, __pmChat.threads[sessionId] || []);
          if (sessionId === requestedSession && page.isConnected) {
            _flushThreadRender(threadEl, body, requestedSession);
            updateComposerSubmitState();
          }
        },
        toast: (message, tone) => pmToast(message, tone),
        restoreDraft: (sessionId, text) => {
          if (sessionId !== requestedSession || !input || input.value.trim()) return;
          input.value = text;
          saveComposerDraft(draftKeyFor(), text);
          resizeComposerInput();
          updateComposerSubmitState();
        },
      });
    }
    return mobileManualCompactInstance;
  }

  function mobileManualCompactBusyReason(sessionId) {
    if (__pmChat.activeRuns?.[sessionId]?.busy || _readMobileActiveRun(sessionId)) return 'Prometheus is still working. Send /compact again when this chat is idle.';
    if (_getPendingQuestionForSession(sessionId)) return 'Answer the pending question before compacting.';
    return '';
  }

  function handleMobileManualCompactSubmit(text, sessionId) {
    const sid = String(sessionId || '').trim();
    const options = {
      attachmentCount: getPendingAttachments().length,
      external: isManualCompactExternalSession({ sessionId: sid, binding: cachedSessionBinding(sid), isDot: isDotSessionId(sid) }),
      busyReason: mobileManualCompactBusyReason(sid),
    };
    const verdict = classifyManualCompactInput(text, options);
    if (verdict.kind === 'none') return false;
    if (verdict.kind === 'compact' && !options.busyReason && sid === MOBILE_CHAT_SESSION_ID) {
      resetComposerInput();
      _pmClearActiveSlashCommand(page, input, { focus: false });
      pmToast(MANUAL_COMPACT_LABELS.skipped, 'info');
      updateComposerSubmitState();
      return true;
    }
    const result = mobileManualCompact().handleComposerSend(sid, text, options);
    if (result.handled && !result.keepDraft) {
      resetComposerInput();
      _pmClearActiveSlashCommand(page, input, { focus: false });
    }
    updateComposerSubmitState();
    return result.handled;
  }

  async function handleImmediateSlashCommand(text) {
    const command = normalizeBareSlashCommand(text);
    if (!command) return false;

    if (command === '/models') {
      const turn = addCommandTurn(command, { text: 'Opening model controls...' });
      try {
        const data = await loadMobileCommandModels().catch(() => null);
        const modelLine = data?.activeProvider
          ? `Current: ${data.activeProvider} / ${data.activeModel || 'unknown'}`
          : 'Opening mobile model settings.';
        updateCommandTurn(turn, {
          text: `${modelLine}\n\nUse the Models panel to switch provider/model or test the connection.`,
          actions: [{ action: 'open-models', label: 'Open Models', icon: 'brain' }],
        });
      } catch (err) {
        updateCommandTurn(turn, { text: `Could not load models: ${err.message || err}` });
      }
      window.pmOpenSettings?.('models');
      return true;
    }

    if (command === '/new') {
      _startMobileNewChat(navigate);
      return true;
    }

    if (command === '/restart') {
      addCommandTurn(command, {
        text: 'Choose a restart mode. Quick restarts the gateway immediately; Full runs the build first, then restarts.',
        actions: [
          { action: 'restart-quick', label: 'Quick Restart', icon: 'refresh' },
          { action: 'restart-full', label: 'Full Build + Restart', icon: 'gear', kind: 'danger' },
        ],
      });
      return true;
    }

    if (command === '/update') {
      addCommandTurn(command, {
        text: 'Choose an update action. Prometheus will check the signed release first; installation requires a second explicit tap and backs up user state before closing and reopening.',
        actions: [
          { action: 'update-check', label: 'Check for Updates', icon: 'refresh' },
          { action: 'update-apply', label: 'Install & Reopen', icon: 'download', kind: 'danger' },
        ],
      });
      return true;
    }

    if (command === '/screenshot') {
      addCommandTurn(command, {
        text: 'Choose what to capture. Desktop and Browser mirror the Telegram screenshot flow; Clickable UI Map overlays numbered desktop elements for coordinate-free clicking.',
        actions: screenshotRootActions(),
      });
      return true;
    }

    if (command === '/stop_now') {
      const turn = addCommandTurn(command, { text: 'Stopping the active main chat turn...' });
      try {
        const r = await requestMobileMainChatAbort(requestedSession, { showToast: false });
        updateCommandTurn(turn, { text: r?.message || (r?.success ? 'Main chat aborted.' : 'No active main chat turn found.') });
      } catch (err) {
        updateCommandTurn(turn, { text: `Stop failed: ${err.message || err}` });
      }
      return true;
    }

    if (command === '/stop') {
      const turn = addCommandTurn(command, { text: 'Checking live AI flows...' });
      try {
        const r = await loadMobileStopTargets();
        const targets = Array.isArray(r?.targets) ? r.targets : [];
        if (!targets.length) {
          updateCommandTurn(turn, { text: 'No live AI flows are running right now.' });
          return true;
        }
        updateCommandTurn(turn, {
          text: `Live AI flows (${targets.length}). Tap a flow to abort it.`,
          actions: targets.slice(0, 8).map((target) => ({
            action: 'stop-runtime',
            id: target.id,
            label: `${target.label || target.kind || 'AI flow'}${target.sessionId ? ` (${target.sessionId})` : ''}`.slice(0, 80),
            icon: 'Stop',
            kind: 'danger',
          })),
        });
      } catch (err) {
        updateCommandTurn(turn, { text: `Could not load live flows: ${err.message || err}` });
      }
      return true;
    }

    return false;
  }

  function _normalizeBrowseState(cwdRel, entries, previous = {}) {
    const dirs = entries
      .filter(e => e.type === 'dir')
      .map(e => ({
        name: e.name,
        path: e.path,
        itemCount: Number.isFinite(Number(e.itemCount)) ? Number(e.itemCount) : undefined,
        mtime: e.mtime || 0,
        modifiedAt: e.modifiedAt || '',
      }))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
    const files = entries
      .filter(e => e.type === 'file')
      .map(e => ({
        name: e.name,
        path: e.path,
        kind: _mobileMediaKind({ path: e.path, name: e.name }),
        size: e.size || 0,
        mtime: e.mtime || 0,
        modifiedAt: e.modifiedAt || '',
      }))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
    return {
      loading: false,
      cwd: cwdRel,
      dirs,
      files,
      error: null,
      query: previous.query || '',
      view: previous.view === 'grid' ? 'grid' : 'list',
      showAllFolders: previous.showAllFolders === true,
      showAllFiles: previous.showAllFiles === true,
    };
  }

  async function _prefetchBrowseRoot() {
    const key = '';
    const cached = pmMobileBrowseCache.get(key);
    if (cached && Date.now() - cached.loadedAt < PM_MOBILE_BROWSE_CACHE_TTL_MS) return;
    try {
      const data = await loadMobileWorkspaceFiles('');
      const entries = Array.isArray(data?.files) ? data.files : [];
      pmMobileBrowseCache.set(key, { loadedAt: Date.now(), entries });
    } catch {}
  }

  async function _browseTo(turn, cwdRel) {
    const cwd = String(cwdRel || '').trim();
    const previous = turn.body.browseState || {};
    const cached = pmMobileBrowseCache.get(cwd);
    if (cached && Date.now() - cached.loadedAt < PM_MOBILE_BROWSE_CACHE_TTL_MS) {
      turn.body.browseState = _normalizeBrowseState(cwd, cached.entries, previous);
    } else {
      turn.body.browseState = {
        loading: true,
        cwd,
        dirs: [],
        files: [],
        error: null,
        query: previous.query || '',
        view: previous.view === 'grid' ? 'grid' : 'list',
        showAllFolders: previous.showAllFolders === true,
        showAllFiles: previous.showAllFiles === true,
      };
    }
    turn.body.text = '';
    renderThreadNow();
    try {
      const data = await loadMobileWorkspaceFiles(cwd);
      const entries = Array.isArray(data?.files) ? data.files : [];
      pmMobileBrowseCache.set(cwd, { loadedAt: Date.now(), entries });
      turn.body.browseState = _normalizeBrowseState(cwd, entries, turn.body.browseState || previous);
    } catch (err) {
      turn.body.browseState = {
        loading: false,
        cwd,
        dirs: [],
        files: [],
        error: err.message || String(err),
        query: previous.query || '',
        view: previous.view === 'grid' ? 'grid' : 'list',
      };
    }
    renderThreadNow();
  }

  async function handleBrowseCommand(initialPath = '') {
    const turn = addCommandTurn('/browse', { text: '' });
    await _browseTo(turn, initialPath.trim());
    return true;
  }

  async function runCommandAction(action, id, button) {
    const activeThread = _activeMobileThread();
    const turn = activeThread[activeThread.length - 1]?.role === 'ai' ? activeThread[activeThread.length - 1] : null;
    button.disabled = true;
    try {
      if (action === 'open-models') {
        window.pmOpenSettings?.('models');
        return;
      }
      if (action === 'update-check' || action === 'update-apply') {
        const applying = action === 'update-apply';
        updateCommandTurn(turn, {
          text: applying
            ? 'Checking the release and asking Prometheus to perform the safe backup, drain, install, and reopen sequence...'
            : 'Checking the latest signed Prometheus release...',
          actions: [],
        });
        const result = await requestMobileUpdate({
          action: applying ? 'apply' : 'check',
          confirm: applying,
          source: 'mobile',
        });
        const status = result?.status || {};
        const phase = String(status.phase || '').toLowerCase();
        const available = phase === 'available' || phase === 'ready';
        updateCommandTurn(turn, {
          text: applying
            ? (result?.message || 'Safe update accepted. Prometheus will back up state, install, reopen, and validate the new version.')
            : (status.message || (available ? 'A Prometheus update is available.' : 'Prometheus is up to date.')),
          actions: !applying && available
            ? [{ action: 'update-apply', label: 'Install & Reopen', icon: 'download', kind: 'danger' }]
            : [],
        });
        return;
      }
      if (action === 'restart-quick' || action === 'restart-full') {
        const rebuild = action === 'restart-full';
        updateCommandTurn(turn, {
          text: rebuild
            ? 'Starting full build + restart. The app may briefly disconnect while Prometheus comes back.'
            : 'Starting quick restart. The app may briefly disconnect while Prometheus comes back.',
          actions: [],
        });
        let restartSessionId = String(__pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
        // A restart completion is durable, so promote the throwaway New Chat
        // draft before requesting it. This preserves the visible slash-command
        // turn while ensuring the completion cannot land in `mobile_default`.
        if (restartSessionId === MOBILE_CHAT_SESSION_ID) {
          restartSessionId = await _ensureDurableMobileVoiceSession({
            title: 'Mobile restart',
            source: 'mobile_restart_session_created',
          });
          requestedSession = restartSessionId;
        }
        const r = await restartMobileGateway({
          rebuild,
          sessionId: restartSessionId,
          origin: {
            channel: 'mobile',
            surface: 'mobile_app',
            device: 'phone',
            source: 'mobile_slash_command',
          },
        });
        updateCommandTurn(turn, { text: r?.message || (rebuild ? 'Full build + restart initiated.' : 'Quick restart initiated.'), actions: [] });
        return;
      }
      if (action.startsWith('screenshot-')) {
        const target =
          action === 'screenshot-browser' ? 'browser'
            : action === 'screenshot-browser-session' ? 'browser-session'
              : action === 'screenshot-desktop-all' ? 'desktop-all'
                : action === 'screenshot-desktop-monitor' ? 'desktop-monitor'
                  : action === 'screenshot-som' ? 'som'
                    : 'desktop';
        updateCommandTurn(turn, { text: 'Capturing screenshot...', actions: [] });
        const r = await runMobileScreenshotCommand({ sessionId: __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID, target, id });
        const hasImage = !!r?.image;
        const isBrowserCapture = target === 'browser' || target === 'browser-session';
        const isMenuResponse = Array.isArray(r?.actions) && r.actions.length > 0;
        const conciseScreenshotText = isMenuResponse
          ? (r?.result || 'Choose what to capture.')
          : hasImage
            ? (isBrowserCapture
              ? `Browser screenshot captured${r.image.width && r.image.height ? ` (${r.image.width}x${r.image.height})` : ''}.`
              : `Desktop screenshot captured${r.image.width && r.image.height ? ` (${r.image.width}x${r.image.height})` : ''}.`)
            : (r?.result || (r?.success ? 'Screenshot captured.' : 'Screenshot failed.'));
        updateCommandTurn(turn, {
          text: conciseScreenshotText,
          image: r?.image || null,
          actions: isMenuResponse
            ? r.actions
            : screenshotRootActions(),
        });
        return;
      }
      if (action === 'stop-runtime' && id) {
        const r = await stopMobileRuntime(id, { source: 'mobile_stop_menu' });
        updateCommandTurn(turn, { text: r?.message || (r?.success ? 'Runtime aborted.' : 'Abort failed.'), actions: [] });
      }
    } catch (err) {
      if (String(action || '').startsWith('restart-')) {
        updateCommandTurn(turn, { text: 'Restart was requested. Prometheus may be reconnecting now.', actions: [] });
        return;
      }
      updateCommandTurn(turn, { text: `${action} failed: ${err.message || err}`, actions: [] });
    }
  }

  async function drainLocalMobileQueue(sid) {
    const gatewayId = currentChatGateway()?.gatewayId;
    if (!page.isConnected || requestedSession !== sid || !gatewayId || localQueueDrains.has(sid)) return;
    const queue = _getMobileQueuedPrompts(sid);
    const row = queue[0];
    if (!row || row._localAttemptUncertain) return;
    localQueueDrains.add(sid);
    try {
      await sendMessage(row.message, { fromQueue: true, queueSessionId: sid, queueGatewayId: gatewayId,
        attachments: row.files || [], excludedSkillIds: row.excludedSkillIds || [],
        selectedSkillIds: row.selectedSkillIds || [], selectedSkillRefs: row.selectedSkillRefs || [],
        onQueueAccepted: () => {
          const index = queue.indexOf(row);
          if (index >= 0) queue.splice(index, 1);
          if (requestedSession === sid && page.isConnected) _renderMobileQueuedPromptsPanel(sid);
        },
        onQueueUncertain: () => { row._localAttemptUncertain = true; },
      });
    } finally { localQueueDrains.delete(sid); }
  }

  async function sendMessage(text, options = {}) {
    const busySessionId = String(requestedSession || MOBILE_CHAT_SESSION_ID);
    const sendGatewayId = currentChatGateway()?.gatewayId;
    const stillInChat = () => page.isConnected && busySessionId === requestedSession
      && currentChatGateway()?.gatewayId === sendGatewayId && window.__pmMobileActiveGatewayId === sendGatewayId;
    if (options.queueSessionId && (options.queueSessionId !== busySessionId || options.queueGatewayId !== sendGatewayId || !stillInChat())) return;
    if (!options.fromQueue && mobileManualCompact().sendBlockReason(busySessionId)) {
      pmToast(mobileManualCompact().sendBlockReason(busySessionId), 'info');
      return;
    }
    const msg = String(text || '').trim();
    const stagedVoiceImages = (
      !Array.isArray(options.attachments)
      && Array.isArray(__pmRealtimeAgent?.pendingImages)
      && __pmRealtimeAgent.pendingImages.length
    )
      ? __pmRealtimeAgent.pendingImages.map((img, index) => ({
          kind: 'image',
          name: String(img?.name || `Voice snapshot ${index + 1}`).trim(),
          mimeType: String(img?.mimeType || 'image/jpeg').trim(),
          dataUrl: String(img?.dataUrl || '').trim(),
          base64: String(img?.base64 || String(img?.dataUrl || '').replace(/^data:[^;]+;base64,/, '')).trim(),
          sizeLabel: '',
        })).filter((img) => img.dataUrl && img.base64)
      : [];
    const composerAttachments = getPendingAttachments().slice();
    const files = Array.isArray(options.attachments)
      ? options.attachments.slice()
      : getPendingAttachments().slice().concat(stagedVoiceImages);
    if (!msg && files.length === 0) return;
    // Claim this physical send before any gateway/recovery await. Previously
    // rapid taps could all pass the guard while the first probe was pending,
    // admitting duplicate turns before busy state or the user bubble existed.
    // Exclude the session id: the first send promotes `mobile_default` to a
    // durable id while a delayed iOS click from the same physical tap can
    // still be pending. A session-qualified key lets that duplicate through.
    const sendAttemptKey = `${sendGatewayId}|${msg}|${files.map((file) => `${String(file?.name || '').trim().toLowerCase()}:${String(file?.size || file?.bytes || '').trim()}`).join(',')}`;
    const previousSendAttempt = __pmChat.lastMobileSendAttempt;
    // Continuing an interrupted upload is not a second tap.
    if (!options.fromQueue && !options.resumedUpload && previousSendAttempt?.key === sendAttemptKey && Date.now() - Number(previousSendAttempt.at || 0) < 8000) return;
    __pmChat.lastMobileSendAttempt = { key: sendAttemptKey, at: Date.now() };
    let selectedGateway = currentChatGateway();
    if (!selectedGateway) {
      pmToast(
        requestedSession === MOBILE_CHAT_SESSION_ID
          ? 'No paired gateway target. Pair a gateway before starting a new chat.'
          : 'This chat’s gateway is unavailable. Reconnect it to continue this chat.',
        'error',
      );
      return;
    }
    // The catalog dot is only a cache. Verify the selected target immediately
    // before admitting a turn so a gateway that went offline cannot receive a
    // message through a stale composer state. Probe failures update the
    // target status and remain fail-closed below.
    try {
      selectedGateway = await probeGateway(selectedGateway, { retryTransient: true });
    } catch {
      selectedGateway = getGateway(selectedGateway.gatewayId) || selectedGateway;
    }
    if (!stillInChat()) return;
    if (selectedGateway.status !== MOBILE_GATEWAY_STATUS.ONLINE) {
      __pmChat.lastMobileSendAttempt = null;
      pmToast(`${selectedGateway.name} is ${selectedGateway.status}. Sending is blocked until it reconnects or is repaired.`, 'error');
      return;
    }
    const fromQueue = options.fromQueue === true;
    const excludedSkillIds = fromQueue && Array.isArray(options.excludedSkillIds)
      ? options.excludedSkillIds.map((id) => String(id || '').trim()).filter(Boolean)
      : _pmGetExcludedSkillIds();
    const selectedSkillIds = mergeSlashCommandSkillIds(msg, fromQueue
      ? _pmNormalizeSelectedSkillIds(options.selectedSkillIds || options.forcedSkillIds || options.matchedSkillIds)
      : _pmNormalizeSelectedSkillIds(options.selectedSkillIds || options.forcedSkillIds || options.matchedSkillIds || pmSelectedComposerSkillIds));
    const selectedSkillRefs = fromQueue
      ? _pmNormalizeSelectedComposerSkillRefs(options.selectedSkillRefs || options.selectedSkills)
      : _pmNormalizeSelectedComposerSkillRefs(options.selectedSkillRefs || options.selectedSkills || pmSelectedComposerSkills);
    const rememberedBusyRun = _readMobileActiveRun(busySessionId);
    let locallyBusy = !fromQueue && (
      __pmChat.activeRuns?.[busySessionId]?.busy
      || __pmChat.activeRuns?.[requestedSession]?.busy
      || !!rememberedBusyRun
    );
    if (locallyBusy) {
      // Local cache is only a hint.  Before queueing behind it, reconcile with
      // the runtime owner so an interrupted/restarted turn cannot strand the
      // composer behind a ghost "Worked for 0s" placeholder.
      const reconciliation = await reconcileMobileChatTurn(busySessionId).catch(() => null);
      if (reconciliation?.success && reconciliation.active !== true) {
        _clearMobileLiveRunForSession(busySessionId);
        _clearMobileActiveRun(busySessionId);
        _markMobileSessionRunning(busySessionId, false);
        setBusy(false, busySessionId);
        locallyBusy = false;
        if (reconciliation.recovered) pmToast('Recovered an interrupted chat turn. Sending your message.', 'info');
      } else if (reconciliation?.active === true) {
        _adoptMobileActiveRunState(busySessionId, {
          run: reconciliation.run || null,
          stream: reconciliation.stream || null,
          fallback: rememberedBusyRun,
        });
        scheduleMobileRunRecovery(0, { force: true, fullRefresh: false });
      }
    }
    if (!stillInChat()) return;
    const uploadFetch = uploadFetchFor(sendGatewayId, pinMobileGatewayFetch, mobileGatewayFetch);
    // An upload that did not get through goes back to the composer, next to anything newer.
    const restoreUploadDraft = (sid) => {
      const key = draftKeyFor(sid);
      const shown = page.isConnected && requestedSession === sid;
      const draft = mergeUnsentDraft(msg, files, shown && input ? input.value : readComposerDraft(key), __pmChat.attachments[sid] || []);
      __pmChat.attachments[sid] = draft.files;
      saveComposerDraft(key, draft.text);
      if (!shown) return;
      renderPendingAttachments();
      if (input) input.value = draft.text;
      resizeComposerInput();
      _pmUpdateComposerRichPreview(page, input);
      updateComposerSubmitState();
    };
    const rememberSend = (sessionId, clientRequestId) => options.fromCard || fromQueue ? null : rememberUploadSend({
      gatewayId: sendGatewayId, sessionId, message: msg, files, clientRequestId, saved: options.resumedUpload === true,
      options: { excludedSkillIds, selectedSkillIds, selectedSkillRefs, busyAction: options.busyAction },
    });
    const enqueueDurably = async (sid, sessionBusy = locallyBusy) => {
      // Card buttons submit their own immutable text, not the current composer draft.
      const draftUnchanged = () => stillInChat() && (options.fromCard || options.skipUserBubble || options.fromQueue || options.resumedUpload
        || (_pmGetComposerValue(input).trim() === msg && (Array.isArray(options.attachments)
          || (getPendingAttachments().length === composerAttachments.length
            && getPendingAttachments().every((file, index) => file === composerAttachments[index])))));
      try {
        await rememberSend(sid);
        const receipt = await durableQueue.enqueue({ sessionId: sid, gatewayId: sendGatewayId }, msg, files,
          { excludedSkillIds, selectedSkillIds }, draftUnchanged);
        void forgetUploadSend(sendGatewayId, sid);
        if (options.fromCard) options.onCardAccepted?.();
        else if (draftUnchanged()) {
          if (!Array.isArray(options.attachments)) { __pmChat.attachments[sid] = []; renderPendingAttachments(); }
          if (!options.skipUserBubble && !options.fromQueue && _pmGetComposerValue(input).trim() === msg) resetComposerInput();
          _pmClearActiveSlashCommand(page, input, { focus: false });
        }
        __pmChat.lastMobileSendAttempt = null;
        protectStop();
        options.onPrepared?.();
        // Gateway setting, unless a hold-Send pick overrides it.
        const steer = await shouldSteerBusySend(options.busyAction, sessionBusy && stillInChat(), () => pinMobileGatewayFetch(sendGatewayId)('/api/settings/session'));
        if (!stillInChat()) return true; // already acknowledged in the original chat
        if (steer) {
          if (await durableQueue.act('steer', receipt.id)) pmToast('Sent into the current turn.', 'success');
        } else {
          pmToast('Queued on the gateway. You can close the app.', 'success');
        }
        return true;
      } catch (error) {
        __pmChat.lastMobileSendAttempt = null;
        if (stillInChat()) {
          void forgetUploadSend(sendGatewayId, sid);
          if (options.resumedUpload) restoreUploadDraft(sid);
        } else if (await releaseUploadSend(sendGatewayId, sid)) { window.__pmMobileResumeUpload?.(); return false; }
        pmToast(error?.message || 'Could not confirm the queue. Keep your draft and retry.', 'warn');
        return false;
      }
    };
    const retryingQueueReceipt = !fromQueue && await durableQueue.matchesRetry({ gatewayId: sendGatewayId, sessionId: busySessionId }, msg, files, { excludedSkillIds, selectedSkillIds }).catch(() => false);
    if (!stillInChat()) return;
    if (locallyBusy || retryingQueueReceipt) {
      await enqueueDurably(busySessionId);
      return;
    }

    const liveActiveSessionId = String(__pmChat.activeSessionId || '').trim();
    const isUnsavedDraftSession = requestedSession === MOBILE_CHAT_SESSION_ID || liveActiveSessionId === MOBILE_CHAT_SESSION_ID;
    let actualSessionId = isUnsavedDraftSession ? createMobileChatSessionId() : requestedSession;
    let projectSessionCreated = false;
    if (isUnsavedDraftSession && targetProjectId) {
      try {
        const projectSession = await createMobileProjectChatSession(targetProjectId, { title: 'New Chat' });
        actualSessionId = String(projectSession?.sessionId || projectSession?.session?.id || '').trim();
        if (!actualSessionId) throw new Error('Project did not return a chat session.');
        projectSessionCreated = true;
      } catch (error) {
        pmToast(`Could not open that project: ${String(error?.message || error)}`, 'error');
        return;
      }
    }
    if (selectedGateway?.gatewayId && actualSessionId !== MOBILE_CHAT_SESSION_ID) {
      bindMobileSessionTarget(actualSessionId, selectedGateway.gatewayId, {
        started: true,
        project: targetProjectLabel,
        workspace: targetWorkspaceLabel,
      });
      setMobileActiveGatewayTarget(selectedGateway);
      // Persist the target selected for the admitted turn as well as the
      // immutable session binding. This repairs older bare session routes if
      // they are reopened before the next drawer refresh has namespaced them.
      _saveMobileLastChatContext({
        gatewayId: selectedGateway.gatewayId,
        gatewayName: selectedGateway.name,
        projectId: targetProjectId,
        projectName: targetProjectLabel,
      });
    }
    if (isUnsavedDraftSession) {
      __pmChat.threads[actualSessionId] = [];
      __pmChat.attachments[actualSessionId] = files.slice();
      __pmChat.activeSessionId = actualSessionId;
      _rememberMobileLastChatSession(actualSessionId);
      __pmChat.threads[requestedSession] = [];
      __pmChat.attachments[requestedSession] = [];
      const routedActualSessionId = targetNamespacedId(selectedGateway?.gatewayId, actualSessionId) || actualSessionId;
      try { window.history.replaceState(null, '', `${window.location.pathname || '/'}${window.location.search || ''}#mobile/chat/${encodeURIComponent(routedActualSessionId)}`); } catch {}
      requestedSession = actualSessionId;
      saveComposerDraft(draftKeyFor(MOBILE_CHAT_SESSION_ID), '');
      __pmVoice.targetSessionId = actualSessionId;
      __pmVoice.targetSessionLabel = _currentChatVoiceSessionLabel();
      __pmVoice.targetSessionChannel = 'mobile';
      __pmVoice.targetSessionForced = true;
      if (__pmVoice.activeVoiceRuntime) __pmVoice.activeVoiceRuntime.isStreamActive = false;
      __pmVoice.activeVoiceRuntime = null;
      dismissNewChatContextDock();
      invalidateMobileDrawerSessions('mobile');
      try {
        if (!projectSessionCreated) await createMobileChatSession(actualSessionId, { title: 'New Chat' });
        await applyMobileDraftModelRouteToSession(actualSessionId);
      } catch (err) {
        pmToast(`Could not start chat with the selected model: ${String(err?.message || err)}`, 'error');
        return;
      }
    }
    const activeThread = __pmChat.threads[actualSessionId] || (__pmChat.threads[actualSessionId] = []);
    __pmChat.thread = activeThread;
    // A resumed send keeps its identity, so the gateway can recognise one it already has.
    const clientRequestId = options.resumedUpload && options.clientRequestId || _newMobileClientRequestId(actualSessionId);
    if (!options.fromCard && !fromQueue && !options.skipUserBubble && String(input?.value || '').trim() === msg) resetComposerInput();
    const activeTurnStartedAt = Date.now();
    if (!__pmChat.sentClientRequestIds || typeof __pmChat.sentClientRequestIds !== 'object') __pmChat.sentClientRequestIds = {};
    __pmChat.sentClientRequestIds[actualSessionId] = clientRequestId;
    setBusy(true, actualSessionId);
    options.onPrepared?.();
    if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
    __pmChat.activeRuns[actualSessionId] = {
      ...(__pmChat.activeRuns[actualSessionId] || {}),
      busy: true,
      startedAt: activeTurnStartedAt,
      lastSeq: 0,
      streamId: '',
      runtimeId: '',
      clientRequestId,
    };
    _markMobileSessionRunning(actualSessionId, true);
    _rememberMobileActiveRun(actualSessionId, { startedAt: activeTurnStartedAt, disconnected: false, lastSeq: 0, streamId: '', runtimeId: '', clientRequestId });
    window.__pmMobileContextTurnStart?.({ sessionId: actualSessionId });

    let optimisticUserTurn = null;
    // Commit and paint the user row before camera summarization, attachment
    // upload, or any other optional preflight. Those awaits can take seconds
    // on a phone; the submitted text must remain visible throughout them.
    if (options.skipUserBubble !== true) {
      optimisticUserTurn = _makeMobileUserMessage(msg || 'Attached file(s)', files, { selectedSkillRefs });
      optimisticUserTurn._clientRequestId = clientRequestId;
      optimisticUserTurn._pmOptimistic = true;
      optimisticUserTurn.uploadState = files.length ? 'uploading' : 'ready';
      activeThread.push(optimisticUserTurn);
    }
    _reindexMobileThread(activeThread);
    if (stagedVoiceImages.length) renderThreadNow();

    // Background-agent activity is a turn surface, not session history. Hide
    // any lanes from the prior turn before the next user turn begins; clearing
    // their ids also prevents delayed events from resurrecting an old dock.
    _clearMobileBackgroundSpawnDockForSession(actualSessionId);
    let stagedVoiceImageSummary = '';
    const realtimeProviderForSend = String(__pmRealtimeAgent?.conn?.provider || '').trim();
    if (stagedVoiceImages.length && realtimeProviderForSend === 'xai') {
      stagedVoiceImageSummary = await _summarizeMobileXaiVisionImages(
        stagedVoiceImages.map((img) => img.dataUrl),
        {
          name: stagedVoiceImages.length > 1 ? 'camera images' : (stagedVoiceImages[0]?.name || 'camera photo'),
          reason: 'typed_chat_send',
          toast: true,
        },
      );
    }
    if (stagedVoiceImages.length) {
      await _flushMobileRealtimeAgentPendingImages('typed_chat_send', {
        promptText: msg,
        createResponse: __pmVoice?.settings?.voiceMode === 'openai_realtime',
        precomputedSummary: stagedVoiceImageSummary,
      });
    }

    if (!Array.isArray(options.attachments)) {
      __pmChat.attachments[actualSessionId] = [];
      renderPendingAttachments();
    }
    // Push streaming AI placeholder before attachment upload so the thread shows
    // an active turn even while workspace upload retries are still running.
    const optimisticUserTimestamp = Number(optimisticUserTurn?.timestamp || 0) || activeTurnStartedAt;
    const aiTurn = {
      role: 'ai', streaming: true, time: '', timestamp: Math.max(Date.now(), optimisticUserTimestamp + 1),
      workStartedAt: activeTurnStartedAt,
      body: { sender: '', text: '' },
      content: '',
      processEntries: [],
      liveTraceEntries: [],
      agentExecutionMode: 'execute',
      _pmAdmissionPending: true,
      _pmAdmissionClientRequestId: clientRequestId,
      _clientRequestId: clientRequestId,
    };
    rememberMobileStreamOwner(aiTurn, actualSessionId);
    activeThread.push(aiTurn);
    _appendMobileUserProcess(aiTurn, msg || 'Attached file(s)', {
      stage: 'mobile_chat_user_message',
      sessionId: actualSessionId,
      clientRequestId,
    });
    if (files.length) {
      _appendMobileProcess(aiTurn, 'info', `Uploading ${files.length} attachment${files.length === 1 ? '' : 's'}...`);
    }
    renderThreadNow();

    await rememberSend(actualSessionId, clientRequestId);
    const { results: uploadResults, stopped: uploadStopped } = await uploads.start(actualSessionId, files, uploadFetch);
    const failedUploads = uploadResults.filter((r) => r.error);
    const visionFallbackUploads = failedUploads.filter((r) => r.isImage && r.base64);
    const hardFailedUploads = failedUploads.filter((r) => !(r.isImage && r.base64));
    if (hardFailedUploads.length) {
      pmToast(`${hardFailedUploads.length} attachment upload failed`, 'error');
    } else if (visionFallbackUploads.length) {
      pmToast(`${visionFallbackUploads.length} image${visionFallbackUploads.length === 1 ? '' : 's'} sent for vision; workspace save failed.`, 'warn');
    }
    if (optimisticUserTurn) {
      optimisticUserTurn.body = optimisticUserTurn.body || { text: msg || 'Attached file(s)', attachments: [] };
      optimisticUserTurn.body.attachments = files;
      optimisticUserTurn.attachmentPreviews = files.map(_sanitizeMobileAttachmentPreviewForServer);
      optimisticUserTurn.uploadState = failedUploads.length
        ? (failedUploads.length === uploadResults.length ? 'upload_failed' : 'upload_partial')
        : (files.length ? 'uploaded' : 'ready');
    }
    if (files.length) {
      if (failedUploads.length) {
        const imageFallbacks = visionFallbackUploads.length;
        const msgText = imageFallbacks
          ? `${failedUploads.length} workspace upload${failedUploads.length === 1 ? '' : 's'} failed; image bytes are still attached for vision.`
          : `${failedUploads.length} attachment upload${failedUploads.length === 1 ? '' : 's'} failed.`;
        _appendMobileProcess(aiTurn, 'warn', msgText);
      } else {
        _appendMobileProcess(aiTurn, 'result', `Uploaded ${files.length} attachment${files.length === 1 ? '' : 's'}.`);
      }
      renderThreadNow();
    }
    const visionAttachments = files
      .filter(f => f.kind === 'image' && f.base64 && f.mimeType)
      .map(f => ({ type: 'image', base64: f.base64, mimeType: f.mimeType, name: f.name }));
    const apiMessageText = stagedVoiceImageSummary
      ? [
          msg || 'Please review the attached image.',
          '',
          '[REALTIME VOICE VISUAL CONTEXT]',
          'The image attached to this turn was summarized for the xAI realtime voice lane before this worker request:',
          stagedVoiceImageSummary,
          'Use this visual context directly. Do not say the image has not arrived unless there are no image attachments or visual summary.',
          '[/REALTIME VOICE VISUAL CONTEXT]',
        ].join('\n')
      : msg;
    const messageForApi = buildMessageWithAttachments(apiMessageText, files, _buildMobileFileContextNote(uploadResults));

    let stoppedByUser = false;
    let turnFinished = false;
    let recoveringExistingServerTurn = false;
    let sendFailed = false;
    let backlogRejected = false;

    const finishAiTurn = () => {
      if (turnFinished) return;
      turnFinished = true;
      disposeTaskLive.activity?.(actualSessionId, {type:'done'});
      // Abort/error/disconnect paths never receive model_reverted; the helper
      // label would stick until the next navigation. Always revert at turn end.
      if (window.__pmMobileTurnModelSwitched) _pmRevertMobileTurnModel();
      const targetAiTurn = _mobileStreamTargetTurn(aiTurn);
      _finishMobileVisualStreamText(targetAiTurn);
      if (stoppedByUser) {
        _appendMobileProcess(targetAiTurn, 'warn', 'Generation stopped by user. Runtime abort sent; process log preserved.');
        const streamed = String(targetAiTurn.body.text || '').trim();
        targetAiTurn.body.text = streamed
          ? `[Stopped by user]\n\n${streamed}`
          : '[Generation stopped by user. Runtime abort sent and process log preserved.]';
        targetAiTurn._pmAbortRequested = false;
        targetAiTurn._pmAbortAcknowledged = true;
      }
      // Canonical close (thoughts, live activity, steer settle, completeStream,
      // plan dock). Idempotent, so a WS terminal frame that already finalized
      // this row does not run those side effects again. Render/persist below.
      finalizeMobileLiveAiTurn(targetAiTurn, { sessionId: actualSessionId, commit: false, markRead: !stoppedByUser });
      targetAiTurn.streaming = false;
      targetAiTurn.content = String(targetAiTurn.body?.text || '');
      // Only this turn's own edits; background workers keep theirs on their record.
      if (targetAiTurn.fileChanges) targetAiTurn.fileChanges = parentOwnedFileChanges(targetAiTurn.fileChanges) || undefined;
      if (Number.isFinite(Number(options.reuseExistingUserIndex)) && !stoppedByUser) {
        const userIndex = Number(options.reuseExistingUserIndex);
        const userMsg = _activeMobileThread()[userIndex];
        if (userMsg && Array.isArray(userMsg._promptVariants) && userMsg._promptVariants.length) {
          _saveActiveMobilePromptVariant(userIndex);
        }
      }
      if (__pmChat.activeRuns?.[actualSessionId]) __pmChat.activeRuns[actualSessionId].abort = null;
      __pmChat.abort = null;
      if (!stoppedByUser) _clearMobileActiveRun(actualSessionId);
      _markMobileSessionRunning(actualSessionId, false);
      if (!stoppedByUser && _isMobileChatSessionVisibleToUser(actualSessionId)) {
        markMobileChatSessionRead(actualSessionId, Date.now()).catch(() => {});
      }
      if (__pmChat.sentClientRequestIds?.[actualSessionId] === clientRequestId) delete __pmChat.sentClientRequestIds[actualSessionId];
      _rememberMobileCompletedAssistantTurn(actualSessionId, targetAiTurn);
      const timerKey = String(actualSessionId || 'chat');
      mobileStreamRenderScheduler.cancel(`mobile:thread:${timerKey}`);
      mobileStreamRenderScheduler.cancel(`mobile:patch:${timerKey}`);
      const scrollSnapshot = _mobileChatScrollSnapshot(body);
      const committedFinalTurn = mobileChatRuntimeAdapter.replaceTranscriptRow(actualSessionId, targetAiTurn, {
        source: 'mobile-send-final',
      });
      const committedSource = committedFinalTurn?.source || targetAiTurn;
      // A goal command acknowledgement is filtered from the mobile timeline.
      // Do not incrementally patch it back into the already-painted thread;
      // use the filtered render so the acknowledgement disappears immediately
      // just as it does after reconnect/history hydration.
      if (_isMobileHiddenTranscriptMessage(committedSource)) {
        renderThreadNow();
      } else {
        const patchedFinal = _patchMobileThreadMessage(
          threadEl,
          committedSource,
          activeThread.indexOf(targetAiTurn),
        );
        if (patchedFinal) {
          _syncMobileWorkTimer(threadEl, body, actualSessionId);
          _restoreMobileChatScroll(body, scrollSnapshot);
        } else {
          renderThreadNow();
        }
      }
      const finalThread = Array.isArray(__pmChat.threads[actualSessionId]) ? __pmChat.threads[actualSessionId] : activeThread;
      _saveMobileThreadCache(actualSessionId, finalThread);
      // A 409 means this local attempt was never admitted. Do not overwrite
      // the durable history of the real active turn with its local error card.
      if (!targetAiTurn._pmSkipHistoryPersist) {
        updateMobileChatSessionHistory(actualSessionId, _mobileHistoryForServer(finalThread)).catch((err) => {
          console.warn('[mobile chat] failed to persist completed turn:', err);
        });
      }
      window.__pmMobileContextTurnDone?.({ sessionId: actualSessionId });
      setBusy(false, actualSessionId);
    };

    const clearRejectedAdmission = (reconnecting) => {
      const removeTurn = (turn) => {
        const index = activeThread.indexOf(turn);
        if (index >= 0) activeThread.splice(index, 1);
      };
      // This POST was never admitted. Remove its speculative bubbles so the
      // real server-owned stream has exactly one visible assistant turn.
      const canonicalStreamAdopted = aiTurn && aiTurn._pmAdmissionPending !== true;
      if (!canonicalStreamAdopted) removeTurn(optimisticUserTurn);
      // Another tab can deliver the canonical stream before this tab receives
      // the HTTP 409. If that stream adopted the speculative assistant turn,
      // leave it in place; deleting it here would erase the real live trace.
      const stillSpeculative = aiTurn
        && aiTurn._pmAdmissionPending === true
        && String(aiTurn._pmAdmissionClientRequestId || aiTurn._clientRequestId || '').trim() === clientRequestId;
      if (stillSpeculative) removeTurn(aiTurn);
      _reindexMobileThread(activeThread);
      if (__pmChat.sentClientRequestIds?.[actualSessionId] === clientRequestId) {
        delete __pmChat.sentClientRequestIds[actualSessionId];
      }
      const run = __pmChat.activeRuns?.[actualSessionId];
      if (run && String(run.clientRequestId || '').trim() === clientRequestId) {
        __pmChat.activeRuns[actualSessionId] = { ...run, busy: reconnecting, abort: null, clientRequestId: '' };
      }
      _renderMobileQueuedPromptsPanel(actualSessionId);
      renderThreadNow();
    };

    let requestAccepted = false;
    const restoreRejectedMessage = () => {
      if (requestAccepted || fromQueue || options.fromCard) return;
      if (files.some((f) => f.uploadId)) { restoreUploadDraft(actualSessionId); return; }
      if (!options.attachments && !__pmChat.attachments[actualSessionId]?.length && files.length) {
        __pmChat.attachments[actualSessionId] = files;
        if (page.isConnected && requestedSession === actualSessionId) renderPendingAttachments();
      }
      if (!msg) return;
      const key = draftKeyFor(actualSessionId);
      if (readComposerDraft(key)) return;
      saveComposerDraft(key, msg);
      if (requestedSession !== actualSessionId || !input || input.value.trim()) return;
      input.value = msg;
      resizeComposerInput();
      _pmUpdateComposerRichPreview(page, input);
      updateComposerSubmitState();
    };
    // Never ask about a video that did not arrive; keep it in the composer.
    const uploadGaveUp = files.some((f) => f.uploadId && f.uploadState === 'failed');
    if (uploadStopped || uploadGaveUp || !page.isConnected || requestedSession !== actualSessionId || currentChatGateway()?.gatewayId !== sendGatewayId || window.__pmMobileActiveGatewayId !== sendGatewayId) {
      clearRejectedAdmission(false);
      setBusy(false, actualSessionId);
      if (uploadStopped || uploadGaveUp) void forgetUploadSend(sendGatewayId, actualSessionId);
      // Left the chat, or recovery rebuilt it: its current page finishes the send.
      else if (await releaseUploadSend(sendGatewayId, actualSessionId)) { window.__pmMobileResumeUpload?.(); return; }
      restoreRejectedMessage();
      return;
    }
    const stream = streamChat({
      message: messageForApi,
      sessionId: actualSessionId,
      attachments: visionAttachments,
      attachmentPreviews: files.map(_sanitizeMobileAttachmentPreviewForServer),
      clientRequestId,
      excludedSkillIds: excludedSkillIds.length ? excludedSkillIds : undefined,
      selectedSkillIds: selectedSkillIds.length ? selectedSkillIds : undefined,
      agent: mobileAgentFieldForSend(actualSessionId),
    }, {
      onAccepted: () => { requestAccepted = true; void forgetUploadSend(sendGatewayId, actualSessionId); options.onQueueAccepted?.(); options.onCardAccepted?.(); },
      onEvent: (evt) => {
        hideReconnectingStatus();
        noteMobileLiveStreamActivity(actualSessionId);
        window.__pmMobileContextStreamEvent?.(evt, { sessionId: actualSessionId });
        if (mobileAgentStreamEvent(evt, actualSessionId, mobileGatewayFetch)) return;
        const applied = applyMobileChatStreamEvent(aiTurn, evt);
        if (applied === 'final' || applied === 'done' || applied === 'error') finishAiTurn();
      },
      onError: (err) => {
        if (stoppedByUser || err?.name === 'AbortError') return;
        sendFailed = true;
        if (err?.mobileStreamDisconnected && !requestAccepted) options.onQueueUncertain?.();
        // A 409 is queued behind the server's already-active turn below, so
        // restoring it as a draft would offer the same message twice.
        const uploadUnconfirmed = !requestAccepted && err?.mobileStreamDisconnected && files.some((f) => f.uploadId);
        if (uploadUnconfirmed) {
          // The gateway may or may not have it. Keep the saved copy and ask again shortly.
          void releaseUploadSend(sendGatewayId, actualSessionId).then((saved) => {
            if (saved) setTimeout(() => window.__pmMobileResumeUpload?.(), 3000);
            else restoreRejectedMessage();
          });
        } else if (err?.chatPresentation?.key !== 'session-turn-active') {
          restoreRejectedMessage();
          if (!requestAccepted) void forgetUploadSend(sendGatewayId, actualSessionId);
        }
        const targetAiTurn = _mobileStreamTargetTurn(aiTurn);
        const message = err?.message || 'Chat error';
        _finishMobileVisualStreamText(targetAiTurn);
        // Safari/WebView can reject the SSE reader while closing it after a
        // valid final frame. The final answer wins over this stale transport
        // callback; do not replace it with a recovery placeholder.
        if (targetAiTurn?._pmFinalReceived && _mobileAssistantHasVisibleAnswer(targetAiTurn)) {
          hideReconnectingStatus();
          _clearMobileActiveRun(actualSessionId);
          finishAiTurn();
          renderThreadNow();
          return;
        }
        if (err?.mobileStreamDisconnected) {
          // Connection recovery is runtime status, never assistant content.
          // Writing a placeholder into body.text prevents the durable final
          // answer from merging because local text wins reconciliation.
          _clearRecoveredMobileChatError(targetAiTurn);
          targetAiTurn.streaming = true;
          const plannedRestart = isRestartSuspended(_readMobileActiveRun(actualSessionId));
          if (!plannedRestart) {
            setChatConnectionStatus(true, 'Reconnecting to Prometheus');
          }
          _rememberMobileActiveRun(actualSessionId, { disconnected: true });
          // A watchdog stall already waited 45s of silence: recover now.
          scheduleMobileRunRecovery(plannedRestart ? 250 : (err?.mobileStreamStalled ? 0 : 2500), { force: true });
        } else {
          const sourcePresentation = err?.chatPresentation || presentChatError(err);
          if (sourcePresentation?.key === 'session-turn-active' || err?.code === 'MOBILE_CHAT_QUEUE_PENDING') {
            backlogRejected = true;
            recoveringExistingServerTurn = sourcePresentation?.key === 'session-turn-active';
            clearRejectedAdmission(recoveringExistingServerTurn);
            if (!fromQueue) {
              restoreRejectedMessage();
              void (async () => {
                if (!stillInChat()) return;
                const queued = await enqueueDurably(actualSessionId, recoveringExistingServerTurn);
                if (!queued) restoreRejectedMessage();
              })();
            }
            if (recoveringExistingServerTurn) setChatConnectionStatus(true, 'Reconnecting to active request');
            else setBusy(false, actualSessionId);
          } else {
            const presentation = _recordMobileChatError(targetAiTurn, err);
            _coalesceMobileChatError(activeThread, targetAiTurn, presentation);
            _clearMobileActiveRun(actualSessionId);
            pmToast(presentation);
            finishAiTurn();
          }
        }
        renderThreadNow();
      },
      onDone: () => {
        if (recoveringExistingServerTurn) {
          setBusy(true, actualSessionId);
          scheduleMobileRunRecovery(0, { force: true, fullRefresh: false });
          return;
        }
        if (!stoppedByUser
          && aiTurn.streaming
          && aiTurn._pmFinalReceived !== true
          && _readMobileActiveRun(actualSessionId)?.disconnected) {
          setBusy(true, actualSessionId);
          scheduleMobileRunRecovery(2500, { force: true });
          return;
        }
        if (backlogRejected) return;
        finishAiTurn();
        if (requestAccepted && !stoppedByUser && !sendFailed) void drainLocalMobileQueue(actualSessionId);
      },
    });
    let stopSent = false;
    const abortHandle = { abort: ({ backendStopRequested = false } = {}) => {
      if (stopSent) return;
      stopSent = true;
      stoppedByUser = true;
      aiTurn._pmAbortRequested = true;
      const run = __pmChat.activeRuns?.[actualSessionId] || {};
      const runtimeId = String(run.runtimeId || aiTurn.runtimeId || _readMobileActiveRun(actualSessionId)?.runtimeId || '').trim();
      _appendMobileProcess(aiTurn, 'warn', 'Stop requested. Aborting the live runtime now.', runtimeId ? { runtimeId } : undefined);
      _clearMobileActiveRun(actualSessionId);
      _markMobileSessionRunning(actualSessionId, false);
      if (!backendStopRequested) stopMobileMainChat(actualSessionId, { runtimeId, source: 'mobile_stop_button' }).catch((err) => {
        _appendMobileProcess(aiTurn, 'error', `Backend abort request failed: ${err?.message || err}`);
        renderThreadNow();
      });
      stream.abort();
      _finishMobileVisualStreamText(aiTurn);
      finishAiTurn();
    } };
    if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
    __pmChat.activeRuns[actualSessionId] = {
      ...(__pmChat.activeRuns[actualSessionId] || {}),
      busy: true,
      abort: abortHandle,
      runtimeId: __pmChat.activeRuns[actualSessionId]?.runtimeId || '',
    };
    __pmChat.abort = abortHandle;
  }
  window.__pmMobileSendMessage = sendMessage;

  // Finish a large send that a reload, crash or chat switch interrupted.
  const resumeInterruptedUpload = () => {
    const gatewayId = currentChatGateway()?.gatewayId;
    if (!page.isConnected || !gatewayId || requestedSession === MOBILE_CHAT_SESSION_ID || window.ws?.readyState !== 1) return;
    void resumeUploadSend(gatewayId, requestedSession, (saved) => {
      if (saved.clientRequestId) {
        const thread = _activeMobileThread();
        const stale = thread.findIndex((turn) => turn?.role === 'user' && turn._clientRequestId === saved.clientRequestId);
        if (stale >= 0) thread.splice(stale, 1);
      }
      return sendMessage(saved.message, { ...saved.options, attachments: saved.files, resumedUpload: true, clientRequestId: saved.clientRequestId });
    }, async (saved) => {
      if (!saved.clientRequestId) return false; // queued sends carry their own receipt
      const page = await uploadFetchFor(gatewayId, pinMobileGatewayFetch, mobileGatewayFetch)(`/api/sessions/${encodeURIComponent(requestedSession)}/history-page?limit=100`);
      if (!Array.isArray(page?.items)) throw new Error('Could not check whether the message arrived.');
      return page.items.some((row) => row?.clientRequestId === saved.clientRequestId);
    }).catch((error) => console.warn('[mobile upload] resume failed:', error));
  };
  window.__pmMobileResumeUpload = resumeInterruptedUpload;
  window.__pmMobileShowUpload = (sid, text) => { if (page.isConnected && sid === requestedSession) setChatConnectionStatus(!!text, text); };
  wsEventBus?.on?.('ws:open', resumeInterruptedUpload);
  setTimeout(() => { if (isSendUploading(requestedSession)) setChatConnectionStatus(false); resumeInterruptedUpload(); }, 0);

  let lastForegroundRecoveryAt = 0;
  const runRecoveryOnReturn = ({ bypassCooldown = false } = {}) => {
    void refreshMobileQuestionRecovery();
    const now = Date.now();
    if (!bypassCooldown && now - lastForegroundRecoveryAt < 5000) return;
    lastForegroundRecoveryAt = now;
    // The thread is already in memory: paint is instant. Start reconciling
    // right away instead of waiting a tick.
    scheduleMobileRunRecovery(0, { force: true, fullRefresh: true });
  };
  const runRecoveryOnVisibility = () => {
    if (document.hidden) return;
    mobileSilenceBackstop.noteEvent();
    window.reconcileMobileStaleRunsFromServer?.();
    runRecoveryOnReturn();
  };
  // A socket reopen means the gateway is (back) up. After a restart the
  // foreground/pageshow recovery usually fired while the gateway was still
  // down, and the 5s cooldown then skipped this one, so the resumed turn's
  // events were never replayed until the thread was reopened.
  const runRecoveryOnWsOpen = () => {
    disposeTaskLive.reconnect?.();
    window.reconcileMobileStaleRunsFromServer?.();
    runRecoveryOnReturn({ bypassCooldown: true });
  };
  const applyMainChatStreamPayload = (msg = {}) => {
    if (String(msg.sessionId || '') !== requestedSession) return '';
    if (__pmChat.activeSessionId !== requestedSession) return '';
    hideReconnectingStatus();
    noteMobileLiveStreamActivity(requestedSession);
    const activeThread = _activeMobileThread();
    const data = msg.data && typeof msg.data === 'object' ? msg.data : msg;
    const activeRunKind = String(msg.activeRunKind || data?.activeRunKind || data?.runKind || '').trim();
    const isInternalWatchRun = String(data?.source || data?.run?.source || '').trim().toLowerCase() === 'internal_watch';
    const incomingClientRequestId = String(data?.clientRequestId || '').trim();
    const eventType = String(msg.event || data?.event || data?.type || '');
    const evt = {
      ...data,
      type: eventType,
      seq: msg.seq || data?.seq,
      streamId: msg.streamId || data?.streamId,
      at: msg.at || data?.at,
    };
    if (eventType === 'user_message') {
      const ownClientRequestId = String(__pmChat.sentClientRequestIds?.[requestedSession] || '').trim();
      if (incomingClientRequestId && incomingClientRequestId === ownClientRequestId) return 'own-user';
      const payload = data?.message && typeof data.message === 'object' ? data.message : {};
      const text = _stripMobileInternalUploadContext(payload.content || payload.text || payload.body?.text || '');
      const channelLabel = String(payload.channelLabel || payload.channel || payload.source || payload.body?.source || '').toLowerCase();
      const isInternalWatchUserMessage = channelLabel === 'internal_watch' || /^\[Internal watch\b/i.test(text);
      const attachments = Array.isArray(payload.attachmentPreviews)
        ? payload.attachmentPreviews
        : (Array.isArray(payload.body?.attachments) ? payload.body.attachments : []);
      const ts = Number(payload.timestamp || msg.at || data?.at || Date.now()) || Date.now();
      const incomingUserTurn = {
        role: 'user',
        channelLabel: payload.channelLabel,
        timestamp: ts,
        body: { text, attachments },
        content: text,
        attachmentPreviews: attachments,
        _clientRequestId: incomingClientRequestId,
      };
      const existingRequestUser = incomingClientRequestId
        ? [...activeThread].reverse().find((turn) => turn?.role === 'user'
          && String(turn._clientRequestId || '').trim() === incomingClientRequestId)
        : null;
      if (existingRequestUser) {
        _mergeMobileUserTurnDetails(existingRequestUser, incomingUserTurn);
        _reindexMobileThread(activeThread);
        renderThreadNow();
        _markMobileSessionRunning(requestedSession, true);
        setBusy(true);
        return 'streaming';
      }
      const existingWorkerHandoff = _findMobileVoiceWorkerHandoffByText(activeThread, text, ts);
      if (existingWorkerHandoff) {
        existingWorkerHandoff._clientRequestId = incomingClientRequestId || existingWorkerHandoff._clientRequestId;
        if (attachments.length && !Array.isArray(existingWorkerHandoff.attachmentPreviews)) {
          existingWorkerHandoff.attachmentPreviews = attachments;
        }
        _markMobileSessionRunning(requestedSession, true);
        setBusy(true);
        return 'streaming';
      }
      const previousUser = [...activeThread].reverse().find((turn) => turn?.role === 'user');
      const previousText = _stripMobileInternalUploadContext(previousUser?.body?.text || previousUser?.content || '');
      const previousTs = Number(previousUser?.timestamp || 0);
      const isDuplicate = previousUser
        && (_mobileUserTurnsRepresentSameSend(previousUser, incomingUserTurn)
          || (previousText === text && Math.abs(previousTs - ts) < 10000));
      if (!isInternalWatchUserMessage && !isDuplicate && (text || attachments.length)) {
        activeThread.push({
          ...incomingUserTurn,
          time: _nowTime(),
        });
        _dedupeMobileUserTurns(activeThread);
        _reindexMobileThread(activeThread);
        renderThreadNow();
      }
      _markMobileSessionRunning(requestedSession, true);
      setBusy(true);
      return 'streaming';
    }
    const isTerminalMainStreamEvent = ['final', 'done', 'error'].includes(eventType.trim());
    const latestMainAssistant = _findLatestAssistantTurn(activeThread);
    const terminalMainStreamMatchesTurn = !evt.streamId
      || !latestMainAssistant?._streamId
      || String(evt.streamId).trim() === String(latestMainAssistant._streamId).trim();
    if (receipts.has(requestedSession, evt)
      && (!isTerminalMainStreamEvent
        || !terminalMainStreamMatchesTurn
        || latestMainAssistant?._pmFinalReceived === true
        || latestMainAssistant?._pmFinalized === true
        || latestMainAssistant?.streaming !== true)) return 'duplicate';
    if (eventType === 'error' && _isMobileRuntimeAbortEvent({ ...data, ...msg, type: eventType })) {
      const expectedAbortTurn = _findMobileExpectedAbortTurn(activeThread, { ...data, ...msg });
      if (expectedAbortTurn) {
        if (!noteChatStreamSeq(evt)) return 'duplicate';
        _ackMobileAbort(expectedAbortTurn);
        _clearMobileToolProgress(requestedSession);
        _renderMobileToolProgressDock(toolProgressDock, requestedSession);
        _clearMobileActiveRun(requestedSession);
        _markMobileSessionRunning(requestedSession, false);
        setBusy(false, requestedSession);
        renderThreadNow();
        return 'aborted';
      }
    }
    if (_findMobileCompletedTurn(activeThread, evt, requestedSession)) return 'duplicate';
    _markMobileSessionRunning(requestedSession, true);
    // Steer continuation first: merges strip its request id (IMG_0211).
    const steerRow = liveSteer(activeThread, incomingClientRequestId, { create: true });
    let aiTurn = steerRow || _findMobileRecoverableAssistantTurn(activeThread, incomingClientRequestId);
    if (steerRow) dropOrphans(activeThread, steerRow);
    const foundRequestOwnedTurn = !!aiTurn;
    if (!aiTurn) {
      const latestAssistant = _findLatestAssistantTurn(activeThread);
      const latestClientRequestId = String(latestAssistant?._clientRequestId || '').trim();
      const canAdoptLatest = latestAssistant?.streaming === true
        && (!latestClientRequestId
          || !incomingClientRequestId
          || latestClientRequestId === incomingClientRequestId
          || latestAssistant._pmAdmissionPending === true
          || latestAssistant._pmRejectedAdmission === true);
      if (canAdoptLatest) {
        aiTurn = latestAssistant;
        if (incomingClientRequestId && latestClientRequestId !== incomingClientRequestId) {
          aiTurn._clientRequestId = incomingClientRequestId;
          aiTurn._pmAdmissionPending = false;
        }
      }
    }
    // A persisted steer continuation intentionally loses ephemeral `streaming`
    // state in server history. If request identity found it, revive that exact
    // bubble; only allocate a new assistant when there is no owned live turn.
    if (!aiTurn || (!aiTurn.streaming && !foundRequestOwnedTurn)) {
      aiTurn = reuseEmptyLive(activeThread, incomingClientRequestId) || aiTurn;
    }
    if (!aiTurn || (!aiTurn.streaming && !foundRequestOwnedTurn)) {
      const rememberedRun = _readMobileActiveRun(requestedSession);
      const recoveredStartedAt = Number(rememberedRun?.startedAt || data?.run?.startedAt || data?.startedAt || msg.startedAt || msg.at || data?.at || 0);
      const startedAt = Number.isFinite(recoveredStartedAt) && recoveredStartedAt > 0 ? recoveredStartedAt : Date.now();
      const handoffIndex = incomingClientRequestId
        ? activeThread.findIndex((turn) => turn?.role === 'user'
          && String(turn._clientRequestId || '').trim() === incomingClientRequestId)
        : -1;
      const isVoiceForegroundWorker = handoffIndex >= 0
        && _isMobileVoiceAgentWorkerHandoff(activeThread[handoffIndex]);
      aiTurn = {
        role: 'ai',
        streaming: true,
        time: '',
        timestamp: startedAt,
        workStartedAt: startedAt,
        body: { sender: '', text: '' },
        content: '',
        processEntries: [],
        liveTraceEntries: [],
        agentExecutionMode: 'execute',
        activeRunKind,
        agentRuntimeKind: activeRunKind,
        messageKind: isVoiceForegroundWorker
          ? 'voice_foreground_worker'
          : (isInternalWatchRun ? 'internal_watch_review' : undefined),
        _clientRequestId: incomingClientRequestId,
      };
      if (handoffIndex >= 0) activeThread.splice(handoffIndex + 1, 0, aiTurn);
      else activeThread.push(aiTurn);
    }
    collapseEmpty(activeThread, aiTurn);
    _adoptMobileActiveRunState(requestedSession, {
      run: {
        id: data?.runtimeId || data?.run?.id || data?.activeRun?.id,
        clientRequestId: incomingClientRequestId,
        startedAt: data?.run?.startedAt || data?.startedAt || msg.startedAt || msg.at,
      },
      stream: { streamId: msg.streamId || data?.streamId || '' },
      fallback: _readMobileActiveRun(requestedSession),
    });
    _clearRecoveredMobileChatError(aiTurn);
    if (aiTurn.streaming !== true && foundRequestOwnedTurn) {
      // Reclaiming a row frozen during disconnect must also discard the
      // provisional completion boundary. Otherwise the finalizer reuses that
      // old workEndedAt and permanently under-reports the recovered run.
      aiTurn.workEndedAt = 0;
      aiTurn.workDurationMs = undefined;
      aiTurn.time = '';
    }
    aiTurn.streaming = true;
    if (activeRunKind) {
      aiTurn.activeRunKind = activeRunKind;
      aiTurn.agentRuntimeKind = activeRunKind;
      if (activeRunKind === 'main_chat_goal') aiTurn.messageKind = 'goal_turn';
    }
    if (isInternalWatchRun) aiTurn.messageKind = 'internal_watch_review';
    const applied = applyMobileChatStreamEvent(aiTurn, evt);
    if (applied === 'aborted') {
      _clearMobileActiveRun(requestedSession);
      _markMobileSessionRunning(requestedSession, false);
      setBusy(false, requestedSession);
      renderThreadNow();
    } else if (applied === 'final' || applied === 'done' || applied === 'error') {
      finalizeMobileLiveAiTurn(aiTurn);
      _clearMobileActiveRun(requestedSession);
      _markMobileSessionRunning(requestedSession, false);
      setBusy(false, requestedSession);
    } else if (applied && applied !== 'duplicate') setBusy(true);
    return applied;
  };

  const onRestartContinuity = mkRestart({
    requestedSession,
    chatState: __pmChat,
    activeThread: _activeMobileThread,
    findRecoverableAssistantTurn: _findMobileRecoverableAssistantTurn,
    findLatestAssistantTurn: _findLatestAssistantTurn,
    appendProcess: _appendMobileProcess,
    readActiveRun: _readMobileActiveRun,
    rememberActiveRun: _rememberMobileActiveRun,
    markSessionRunning: _markMobileSessionRunning,
    setBusy,
    setChatConnectionStatus,
    renderThreadNow,
    onResumed: () => { reconnectStatus.setReconnectPending(false); },
  });
  const onSessionStreamSnapshot = (snapshot = {}) => {
    if (String(snapshot.sessionId || '') !== requestedSession || __pmChat.activeSessionId !== requestedSession) return;
    const streamId = String(snapshot.turnId || snapshot.streamId || '').trim();
    const seq = Math.max(0, Number(snapshot.seq || 0));
    const run = __pmChat.activeRuns?.[requestedSession] || {};
    if (streamId === run.streamId && Number(run.lastSeq || 0) > seq) return;
    const thread = _activeMobileThread();
    let aiTurn = liveSteer(thread, run.clientRequestId, { create: true }) || _findLatestAssistantTurn(thread);
    // Snapshot = "mid-turn" signal only; painting it caused raw TOOL rows + glued commentary. Replay owns the timeline.
    if (aiTurn?.processEntries) aiTurn.processEntries = aiTurn.processEntries.filter((e) => !e?._pmStreamSnapshot);
    const sameLocalStream = !!aiTurn && aiTurn.streaming === true
      && String(aiTurn._streamId || run.streamId || '').trim() === streamId;
    reviveFz(thread, aiTurn, run.clientRequestId);
    if (!sameLocalStream) {
      if (!aiTurn || aiTurn.streaming !== true) {
        aiTurn = reuseEmptyLive(thread, run.clientRequestId);
        if (!aiTurn) {
          aiTurn = { role: 'ai', streaming: true, timestamp: Date.now(), body: { sender: '', text: '' },
            content: '', processEntries: [], liveTraceEntries: [], _clientRequestId: run.clientRequestId || undefined };
          thread.push(aiTurn);
        }
      }
      aiTurn._streamId = streamId;
    }
    aiTurn.streaming = true;
    __pmChat.activeRuns = __pmChat.activeRuns || {};
    // Never advance the cursor from a snapshot (unfocused frames sit before snapshot.seq).
    const cursor = sameLocalStream ? Math.max(0, Number(run.lastSeq || 0) || 0) : 0;
    __pmChat.activeRuns[requestedSession] = { ...run, busy: true, streamId, lastSeq: cursor };
    _rememberMobileActiveRun(requestedSession, { streamId, lastSeq: cursor });
    _markMobileSessionRunning(requestedSession, true);
    setBusy(true);
    renderThreadNow();
    scheduleMobileRunRecovery(0, { force: true, fullRefresh: false });
  };
  const onSessionActivity = (msg = {}) => {
    const sid = String(msg.sessionId || '').trim();
    if (!sid || sid === requestedSession) return;
    _markMobileSessionRunning(sid, msg.state !== 'done' && msg.state !== 'error');
  };
  const onMainChatStreamEvent = (msg = {}) => {
    applyMainChatStreamPayload(msg);
  };
  const onInternalWatchSse = (msg = {}) => {
    const event = String(msg.eventType || msg.event || '').trim();
    if (!event) return;
    // Internal-watch delivery already runs through the durable main-chat
    // stream. Applying both transports here made every tool event race its
    // replayable counterpart: the trace could briefly render, then be replaced
    // by an older stream state. Keep this event only as the immediate activity
    // signal while runtime setup is in flight; the normal stream owns all UI
    // frames from preflight through done.
    if (event === 'runtime_registered') {
      applyMainChatStreamPayload({
        sessionId: msg.sessionId,
        at: msg.at,
        event,
        activeRunKind: 'main_chat',
        data: { ...msg, type: event, event, source: 'internal_watch' },
      });
      renderThreadNow();
    }
    scheduleMobileRunRecovery(event === 'runtime_registered' ? 0 : 120, { force: true, fullRefresh: false });
  };
  const onMainChatGoalSse = (msg = {}) => {
    const sid = String(msg.sessionId || '').trim();
    if (sid !== requestedSession) return;
    const event = String(msg.event || '').trim();
    if (!event) return;
    const applied = applyMainChatStreamPayload({
      sessionId: sid,
      event,
      activeRunKind: 'main_chat_goal',
      streamId: msg.streamId,
      seq: msg.seq,
      at: msg.at,
      data: msg,
    });
    // Goal lifecycle frames can arrive before the first tool event and some
    // of them intentionally carry no transcript content. Paint the active
    // goal turn immediately so the regular tool stream has a visible owner.
    if (['runtime_registered', 'goal_turn_preparing', 'goal_turn_identity'].includes(event)
      && applied !== 'duplicate') renderThreadNow();
  };
  const onMainChatStreamUpdate = (msg = {}) => {
    if (String(msg.sessionId || '') !== requestedSession) return;
    if (__pmChat.activeSessionId !== requestedSession) return;
    const updateStreamId = String(msg.streamId || '').trim();
    const updateLastSeq = Math.max(0, Math.floor(Number(msg.lastSeq || msg.seq || 0)) || 0);
    const remembered = _readMobileActiveRun(requestedSession);
    const currentRun = __pmChat.activeRuns?.[requestedSession] || {};
    const rememberedStreamId = String(currentRun.streamId || remembered?.streamId || '').trim();
    const rememberedLastSeq = Math.max(
      Number(currentRun.lastSeq || 0) || 0,
      Number(remembered?.lastSeq || 0) || 0,
    );
    if (updateStreamId && rememberedStreamId === updateStreamId && updateLastSeq > 0 && updateLastSeq <= rememberedLastSeq) {
      return;
    }
    scheduleMobileRunRecovery(120, { force: true, fullRefresh: false });
  };
  const onVoiceInterruptionEvent = (msg = {}) => {
    if (msg?.isInterruption === false) return;
    const sid = String(msg.sessionId || '').trim();
    if (sid !== requestedSession) return;
    if (__pmChat.activeSessionId !== requestedSession) return;
    const activeThread = _activeMobileThread();
    const aiTurn = _findLatestAssistantTurn(activeThread);
    if (!aiTurn) return;
    const intent = String(msg.intent || 'unknown').trim() || 'unknown';
    const shouldAbort = msg.shouldAbortOriginalRun === true;
    const transcript = String(msg.transcript || msg.currentUserPrompt || msg.userInterruptionTranscript || '').trim();
    const classification = {
      ...(msg.classification || {}),
      intent,
      shouldAbortOriginalRun: shouldAbort,
    };
    const eventId = String(msg.eventId || msg.steerEventId || '').trim();
    const abortedBySplit = _applyVoiceInterruptionToMobileChat(sid, { ...msg, classification }, transcript);
    if (abortedBySplit || (eventId && activeThread.some((turn) => String(turn?.voiceInterruptionEventId || '') === eventId))) {
      setBusy(false);
      renderThreadNow();
      return;
    }
    _appendMobileProcess(aiTurn, shouldAbort ? 'warn' : 'info', `Voice interruption: ${intent}`, {
      eventId: msg.eventId || '',
      runtimeId: msg.runtimeId || '',
      intent,
      shouldAbortOriginalRun: shouldAbort,
      transcript,
    });
    if (shouldAbort && aiTurn.streaming && !__pmChat.activeRuns?.[requestedSession]?.abort) {
      const streamed = String(aiTurn.body?.text || aiTurn.content || '').trim();
      aiTurn.streaming = false;
      aiTurn.workEndedAt = Number(aiTurn.workEndedAt || Date.now()) || Date.now();
      aiTurn.workDurationMs = Math.max(0, aiTurn.workEndedAt - _mobileAssistantWorkStartedAt(aiTurn));
      aiTurn.time = _nowTime();
      aiTurn.timestamp = Number(aiTurn.timestamp || Date.now()) || Date.now();
      aiTurn.body = aiTurn.body || { sender: 'Prometheus', text: '' };
      aiTurn.body.text = streamed
        ? `[Stopped by user]\n\n${streamed}`
        : '[Stopped by user]\n\nVoice interruption stopped the active Prometheus worker. Process log preserved.';
      aiTurn.content = aiTurn.body.text;
      _clearMobileActiveRun(requestedSession);
      _markMobileSessionRunning(requestedSession, false);
      setBusy(false);
      _persistMobileThreadSnapshot(requestedSession);
    }
    renderThreadNow();
  };
  const onVoiceAgentToolEvent = (msg = {}) => {
    const sid = String(msg.sessionId || '').trim();
    if (sid !== requestedSession) return;
    if (__pmChat.activeSessionId !== requestedSession) return;
    const evt = { type: String(msg.event || ''), ...(msg.data || {}) };
    const label = _mobileToolLabel(evt);
    let entry = null;
    if (evt.type === 'tool_call') {
      const args = _safeJsonPreview(evt.args || evt.params || evt.input);
      entry = {
        type: label.toLowerCase().includes('skill') ? 'skill' : 'tool',
        text: `${label}${args ? `: ${args}` : ''}`,
        extra: evt,
      };
    } else if (evt.type === 'tool_result') {
      const result = _safeJsonPreview(evt.result || evt.output || evt.error || '', 180);
      entry = {
        type: evt.error ? 'error' : 'result',
        text: `${label}${result ? ` -> ${result}` : ' complete'}`,
        extra: evt,
      };
    } else {
      return;
    }
    if (_attachVoiceAgentProcessEntriesToMobileTurn(sid, [entry])) {
      renderThreadSoon();
    }
  };
  const onBackgroundSpawnEvent = (msg = {}) => {
    if (__pmChat.activeSessionId !== requestedSession) return;
    const parent = msg.spawnerSessionId || msg.parentSessionId || msg.mainSessionId;
    if (parent && parent !== requestedSession) return;
    if (!_pushMobileBackgroundSpawnEvent(msg, requestedSession)) return;
    scheduleMobileBackgroundAgentUiUpdate();
  };
  const onBackgroundSpawnDone = (msg = {}) => {
    if (__pmChat.activeSessionId !== requestedSession) return;
    if (!_completeMobileBackgroundSpawnLane(msg, requestedSession)) return;
    // The worker's edits stay on its own lane/record and side sheet; a late
    // done frame never edits or re-saves the parent's history.
    scheduleMobileBackgroundAgentUiUpdate({ immediate: true });
    if (sideState.backgroundAgentId && sideState.backgroundAgentId === _mobileBackgroundSpawnId(msg)) {
      stopMobileBackgroundAgentDetailRefresh();
    }
  };
  // Stamp disconnected:true whenever the app is hidden/closed during an active run.
  // This is the ONLY reliable way to detect a cold reopen on iOS — the app dies
  // silently without firing a WS error, so disconnected never gets set otherwise.
  // On next open, isColdReopen=true → replayAfter=0 → full tool stream from seq=0.
  const onAppHide = () => {
    const sid = String(requestedSession || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim();
    if (!sid) return;
    const run = __pmChat.activeRuns?.[sid];
    if (run?.busy) {
      _rememberMobileActiveRun(sid, { disconnected: true });
    }
  };
  const onAppHideVisibility = () => {
    if (document.hidden) onAppHide();
  };
  window.addEventListener('pagehide', onAppHide, { capture: true });
  document.addEventListener('visibilitychange', onAppHideVisibility, { capture: true });

  const refreshDurableQueue = () => { if (!document.hidden && page.isConnected) void durableQueue.refresh(); };
  const durableQueuePoll = setInterval(refreshDurableQueue, 3000);
  refreshDurableQueue();
  document.addEventListener('visibilitychange', refreshDurableQueue);
  window.addEventListener('pageshow', refreshDurableQueue);
  wsEventBus?.on?.('ws:open', refreshDurableQueue);
  window.addEventListener('focus', runRecoveryOnReturn);
  window.addEventListener('pageshow', runRecoveryOnReturn);
  document.addEventListener('visibilitychange', runRecoveryOnVisibility);
  wsEventBus?.on?.('ws:open', runRecoveryOnWsOpen);

  wsEventBus?.on?.('session_stream_snapshot', onSessionStreamSnapshot);
  wsEventBus?.on?.('session_activity', onSessionActivity);
  wsEventBus?.on?.('main_chat_stream_event', onMainChatStreamEvent);
  // Mount may happen after ws:open (especially on a cached PWA): request a
  // fresh in-flight snapshot now that this page's handler is registered.
  if (window.ws?.readyState === WebSocket.OPEN) window.ws.send(JSON.stringify({
    type: 'focus_sessions', sessionIds: [requestedSession], requestSnapshot: true,
  }));
  wsEventBus?.on?.('main_chat_stream_update', onMainChatStreamUpdate);
  wsEventBus?.on?.('restart_continuity', onRestartContinuity);
  wsEventBus?.on?.('internal_watch_sse', onInternalWatchSse);
  wsEventBus?.on?.('main_chat_goal_sse', onMainChatGoalSse);
  wsEventBus?.on?.('voice_interruption', onVoiceInterruptionEvent);
  wsEventBus?.on?.('voice_agent_tool_event', onVoiceAgentToolEvent);
  wsEventBus?.on?.('bg_agent_event', onBackgroundSpawnEvent);
  wsEventBus?.on?.('bg_agent_done', onBackgroundSpawnDone);
  const refreshSkillTriggerPill = () => _pmRenderSkillTriggerPill(page, input);
  const onSkillsCacheUpdated = (event) => {
    if (Array.isArray(event?.detail?.skills)) {
      window.prometheusSkillsCache = event.detail.skills;
      _pmSkillCacheReady = true;
      setPmSkillCacheReady(_pmSkillCacheReady);
    }
    refreshSkillTriggerPill();
    if (_pmSkillComposerState(input)) _pmRenderSlashPopover(page, input);
  };
  const onMarkdownReady = () => {
    renderThreadNow();
    if (sideSheet?.classList?.contains('open')) renderMobileSideSheet();
  };
  const previousCleanup = typeof page._pmCleanup === 'function' ? page._pmCleanup : null;
  page._pmCleanup = () => {
    wsEventBus?.off?.('ws:open', resumeInterruptedUpload);
    disposePlacement?.();
    if (input) saveComposerDraft(draftKeyFor(), messageComposerEdit?.previousDraft ?? input.value);
    messageComposerEdit = null;
    __pmChat.editingMessageIndex = -1;
    attachmentPickerCleanup?.();
    attachmentPickerCleanup = null;
    initialBottomPinStop?.();
    previousCleanup?.();
    releaseActiveChatRuntime();
    mobilePageDisposed = true;
    mobileSilenceBackstop.stop();
    if (__pmChat.mobilePageInstanceToken === mobilePageInstanceToken) {
      __pmChat.mobilePageInstanceToken = '';
    }
    mobileRecoveryDisposed = true;
    if (__pmChat.mobileRecoveryOwners[requestedSession] === mobileRecoveryOwnerToken) {
      delete __pmChat.mobileRecoveryOwners[requestedSession];
      if (__pmChat.recoverTimer) {
        clearTimeout(__pmChat.recoverTimer);
        __pmChat.recoverTimer = null;
      }
    }
    nativeTargetPicker?.destroy();
    nativeTargetPicker = null;
    nativeProjectPicker?.destroy();
    nativeProjectPicker = null;

    stopMobileBackgroundAgentDetailRefresh();
    _mobileChatRendererInvoke('_flushMobileBackgroundWorkPersistence');
    backgroundAgentRenderScheduler.destroy();
    stopGatewayTargetUpdates?.();
    closeTargetPopover?.();
    mobileCamera?.restorePairingScanner();
    chatSurfaceResizeObserver?.disconnect();
    body?.removeEventListener('scroll', updateScrollLatestButton);
    document.removeEventListener('scroll', updateScrollLatestButton);
    window.removeEventListener('scroll', updateScrollLatestButton);
    body?.removeEventListener('scroll', syncBackgroundDockOnScroll);
    document.removeEventListener('scroll', syncBackgroundDockOnScroll);
    window.removeEventListener('scroll', syncBackgroundDockOnScroll);
    body?.removeEventListener('scroll', maybeLoadOlderOnScroll);
    document.removeEventListener('scroll', maybeLoadOlderOnScroll);
    body?.removeEventListener('touchstart', onHistoryTouchStart);
    body?.removeEventListener('touchmove', onHistoryTouchMove);
    body?.removeEventListener('touchend', onHistoryTouchEnd);
    body?.removeEventListener('touchcancel', onHistoryTouchEnd);
    modeKeyboardButton?.removeEventListener('click', onChatModeKeyboardClick);
    window.removeEventListener('pm-mobile-model-sheet-closed', onModelSheetClosed);
    modeVoiceButton?.removeEventListener('click', onChatModeVoiceClick);
    if (composerModeTransitionTimer) {
      window.clearTimeout(composerModeTransitionTimer);
      composerModeTransitionTimer = 0;
    }
    if (questionRecoveryRetryTimer) {
      clearTimeout(questionRecoveryRetryTimer);
      questionRecoveryRetryTimer = null;
    }
    threadEl?.removeEventListener('click', onLoadOlderClick);
    scrollLatestBtn?.removeEventListener('click', jumpToLatest);
    window.removeEventListener('pagehide', onAppHide, { capture: true });
    document.removeEventListener('visibilitychange', onAppHideVisibility, { capture: true });
    window.removeEventListener('focus', runRecoveryOnReturn);
    window.removeEventListener('pageshow', runRecoveryOnReturn);
    window.removeEventListener('prometheus:skills-cache-updated', onSkillsCacheUpdated);
    window.removeEventListener('prometheus:markdown-ready', onMarkdownReady);
    wsEventBus?.off?.('ws:open', runRecoveryOnWsOpen);
    unbindReconnectStatus?.();
    if (connectionStatusHideTimer) {
      clearTimeout(connectionStatusHideTimer);
      connectionStatusHideTimer = null;
    }
    if (connectionStatusSuccessTimer) {
      clearTimeout(connectionStatusSuccessTimer);
      connectionStatusSuccessTimer = null;
    }

    clearInterval(durableQueuePoll);
    durableQueue.dispose();
    document.removeEventListener('visibilitychange', refreshDurableQueue);
    window.removeEventListener('pageshow', refreshDurableQueue);
    wsEventBus?.off?.('ws:open', refreshDurableQueue);
    document.removeEventListener('visibilitychange', runRecoveryOnVisibility);
    wsEventBus?.off?.('session_stream_snapshot', onSessionStreamSnapshot);
    wsEventBus?.off?.('session_activity', onSessionActivity);
    wsEventBus?.off?.('main_chat_stream_event', onMainChatStreamEvent);
    wsEventBus?.off?.('main_chat_stream_update', onMainChatStreamUpdate);
    wsEventBus?.off?.('restart_continuity', onRestartContinuity);
    wsEventBus?.off?.('internal_watch_sse', onInternalWatchSse);
    wsEventBus?.off?.('main_chat_goal_sse', onMainChatGoalSse);
    wsEventBus?.off?.('voice_interruption', onVoiceInterruptionEvent);
    wsEventBus?.off?.('voice_agent_tool_event', onVoiceAgentToolEvent);
    wsEventBus?.off?.('bg_agent_event', onBackgroundSpawnEvent);
    wsEventBus?.off?.('bg_agent_done', onBackgroundSpawnDone);
    if (window.__pmMobileRecoverActiveChatRun === recoverVisibleMobileActiveRun) {
      delete window.__pmMobileRecoverActiveChatRun;
    }
    if (window.__pmMobileBackgroundSpawnDockChanged === currentBackgroundDockBridge) {
      window.__pmMobileBackgroundSpawnDockChanged = previousBackgroundDockBridge;
    }
    if (window.__pmMobileBackgroundAgentDetail === currentBackgroundAgentDetailBridge) {
      window.__pmMobileBackgroundAgentDetail = previousBackgroundAgentDetailBridge;
    }
    if (window.__pmMobileBackgroundAgentDetailRender === currentBackgroundAgentDetailRenderBridge) {
      window.__pmMobileBackgroundAgentDetailRender = previousBackgroundAgentDetailRenderBridge;
    }
    if (window.__pmMobileToolProgressDockChanged === currentToolProgressDockBridge) {
      window.__pmMobileToolProgressDockChanged = previousToolProgressDockBridge;
    }
    disposeTaskLive();
    if (window.__pmMobileQueuedPromptsChanged === currentQueuedPromptsBridge) {
      window.__pmMobileQueuedPromptsChanged = previousQueuedPromptsBridge;
    }
    if (window.__pmMobileGoalChanged === currentGoalBridge) {
      window.__pmMobileGoalChanged = previousGoalBridge;
    }
    if (window.__pmMobileQuestionComposerChanged === currentQuestionComposerBridge) {
      window.__pmMobileQuestionComposerChanged = previousQuestionComposerBridge;
    }
    if (window.__pmMobileOpenChatComposer === currentOpenChatComposerBridge) {
      window.__pmMobileOpenChatComposer = previousOpenChatComposerBridge;
    }
    if (__pmChat.workTimer) {
      clearInterval(__pmChat.workTimer);
      __pmChat.workTimer = null;
    }
    if (__pmChat.recoverTimer) {
      clearTimeout(__pmChat.recoverTimer);
      __pmChat.recoverTimer = null;
    }
    if (window.__pmMobileChatVoiceUpdate === _onChatVoiceUpdate) {
      window.__pmMobileChatVoiceUpdate = previousVoiceUpdateBridge;
    }
    window.removeEventListener('pm-mobile-chat-voice-update', _chatVoiceUpdateEventHandler);
    window.removeEventListener('pm-mobile-chat-voice-layout', _chatVoiceLayoutEventHandler);
    chatVoiceClose?.removeEventListener('click', _closeChatVoiceMode);
    chatVoiceCamera?.removeEventListener('click', _openChatVoiceAttachSheet);
    // Prefer the hardened close path so a cleanup throw cannot leave the
    // full-screen voice composer covering chat after route teardown.
    try {
      _closeChatVoiceMode();
    } catch (err) {
      console.warn('[mobile chat] voice close during page cleanup failed:', err);
      try {
        document.body?.classList.remove(
          'pm-chat-voice-active',
          'pm-chat-voice-new-chat',
          'pm-chat-voice-existing-chat',
          'pm-chat-voice-focus',
          'pm-chat-voice-docked',
        );
      } catch {}
      try { body?.classList.remove('pm-chat-voice-occluded'); } catch {}
      try { form?.classList.remove('is-voice-active'); } catch {}
    }
    attachSheetComposerObserver?.disconnect?.();
    closeAttachSheet();
    stopCameraCapture();
    _teardownKeyboardController();
  };

  let lastComposerSubmitAt = 0;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitNow = Date.now();
    // The native haptic proxy and the real submit control can both produce a
    // submit-sized activation on iOS. Collapse that same physical tap into one
    // request while still allowing deliberate later sends/queued prompts.
    if (composerSending || submitNow - lastComposerSubmitAt < 450) return;
    lastComposerSubmitAt = submitNow;
    // The send control is a submit button behind the mobile haptic proxy.
    // Explicitly blur the composer first so iOS/Android dismiss the virtual
    // keyboard before the send/queue/abort/voice branch updates the layout.
    try { input?.blur?.(); } catch {}
    const text = _pmGetComposerValue(input);
    if (messageComposerEdit) {
      await submitMobileEditedUserMessage(messageComposerEdit.index);
      return;
    }
    const activeSid = String(__pmChat.activeSessionId || requestedSession || MOBILE_CHAT_SESSION_ID);
    if (_getPendingQuestionForSession(activeSid)) {
      const submitted = await _submitMobileQuestionFromComposer(text, activeSid);
      if (submitted) {
        resetComposerInput();
        _pmClearActiveSlashCommand(page, input, { focus: false });
      }
      updateComposerSubmitState(activeSid);
      return;
    }
    if (/^\/side(\s|$)/i.test(text.trim())) {
      const initial = text.trim().slice('/side'.length).trim();
      resetComposerInput();
      _pmClearActiveSlashCommand(page, input, { focus: false });
      updateComposerSubmitState();
      openMobileSideChat(initial).catch((err) => {
        console.warn('[mobile side chat] open failed:', err);
        pmToast(`Side chat failed: ${err.message || err}`, 'error');
      });
      return;
    }
    if (/^\/browse(\s|$)/i.test(text.trim())) {
      const path = text.trim().slice('/browse'.length).trim();
      resetComposerInput();
      _pmClearActiveSlashCommand(page, input, { focus: false });
      handleBrowseCommand(path);
      return;
    }
    if (handleMobileManualCompactSubmit(text, activeSid)) return;
    // While /compact owns the chat lane nothing is sent, queued or steered;
    // the draft and attachments stay in the composer.
    const compactBlockReason = mobileManualCompact().sendBlockReason(activeSid);
    if (compactBlockReason && (text.trim() || getPendingAttachments().length)) {
      pmToast(compactBlockReason, 'info');
      updateComposerSubmitState();
      return;
    }
    if (normalizeBareSlashCommand(text)) {
      resetComposerInput();
      _pmClearActiveSlashCommand(page, input, { focus: false });
      handleImmediateSlashCommand(text);
      return;
    }
    const hasAttachments = getPendingAttachments().length > 0;
    if ((__pmChat.activeRuns?.[activeSid]?.busy || __pmChat.activeRuns?.[requestedSession]?.busy) && !text.trim() && !hasAttachments) {
      if (Date.now() < Number(__pmChat.stopSoftLockUntil || 0)) return;
      requestMobileMainChatAbort(activeSid).catch((err) => {
        console.warn('[mobile chat] abort request failed:', err);
        pmToast(`Stop failed: ${err.message || err}`, 'error');
      });
      resizeComposerInput();
      updateComposerSubmitState();
      return;
    }
    if (!text.trim() && !hasAttachments) {
      _toggleChatVoiceMode({ autoStart: true }).catch((err) => {
        console.warn('[mobile chat] voice mode start failed:', err);
        pmToast('Could not start voice mode.', 'error');
      });
      return;
    }
    const selectedSkillIds = _pmNormalizeSelectedSkillIds(pmSelectedComposerSkillIds);
    const selectedSkillRefs = _pmNormalizeSelectedComposerSkillRefs(pmSelectedComposerSkills);
    _pmClearActiveSlashCommand(page, input, { focus: false });
    const finishComposerSend = () => {
      if (composerSending !== finishComposerSend) return;
      composerSending = null;
      updateComposerSubmitState();
    };
    composerSending = finishComposerSend;
    updateComposerSubmitState();
    sendMessage(text, { selectedSkillIds, selectedSkillRefs, busyAction: form.dataset.busyAction, onPrepared: finishComposerSend }).catch((err) => {
      const key = draftKeyFor();
      if (!readComposerDraft(key)) saveComposerDraft(key, text);
      if (input && !input.value.trim()) input.value = text;
      resizeComposerInput();
      updateComposerSubmitState();
      pmToast(`Message could not be sent: ${err?.message || err}`, 'error');
    }).finally(finishComposerSend);
  });

  // Haptic feedback on the orange send / voice-mode / abort button and the mic
  // button. The send button routes through the form's submit handler (which
  // decides send vs voice-start vs abort), so we forward via requestSubmit().
  try {
    if (sendBtn) {
      attachMobileButtonHaptic(sendBtn, () => { if (!sendBtn.disabled) form.requestSubmit(); });
      installMobileSendHoldMenu({ sendBtn, stopUntil: () => __pmChat.stopSoftLockUntil, gatewayFetch: () => pinMobileGatewayFetch(currentChatGateway()?.gatewayId) });
    }
  } catch (err) { console.warn('[mobile chat] haptic wiring failed:', err); }

  threadEl?.addEventListener('click', (event) => {
    const skillRefBtn = event.target.closest?.('[data-pm-skill-ref]');
    if (skillRefBtn) {
      event.preventDefault();
      event.stopPropagation();
      _pmShowSkillReferencePopover(
        skillRefBtn.getAttribute('data-pm-skill-ref') || '',
        skillRefBtn.getAttribute('data-pm-skill-title') || skillRefBtn.textContent || '',
      ).catch((err) => {
        console.warn('[mobile skills] failed to open skill reference popover:', err);
        pmToast('Could not load skill details.', 'error');
      });
      return;
    }

    const emailComposerBtn = event.target.closest?.('[data-email-composer-action]');
    if (emailComposerBtn) {
      event.preventDefault();
      event.stopPropagation();
      _handleMobileEmailComposerAction(emailComposerBtn);
      return;
    }

    const msgActionBtn = event.target.closest?.('[data-msg-action][data-msg-index]');
    if (msgActionBtn) {
      event.preventDefault();
      event.stopPropagation();
      handleMobileMessageAction(msgActionBtn);
      return;
    }

    const browseViewBtn = event.target.closest?.('[data-browse-view]');
    if (browseViewBtn) {
      event.preventDefault();
      const activeThread = _activeMobileThread();
      const browseTurn = [...activeThread].reverse().find(m => m.body?.browseState);
      if (browseTurn) {
        browseTurn.body.browseState.view = browseViewBtn.getAttribute('data-browse-view') === 'grid' ? 'grid' : 'list';
        renderThreadNow();
      }
      return;
    }

    const browseToggleBtn = event.target.closest?.('[data-browse-toggle]');
    if (browseToggleBtn) {
      event.preventDefault();
      const activeThread = _activeMobileThread();
      const browseTurn = [...activeThread].reverse().find(m => m.body?.browseState);
      const section = browseToggleBtn.getAttribute('data-browse-toggle') || '';
      if (browseTurn) {
        if (section === 'folders') browseTurn.body.browseState.showAllFolders = !browseTurn.body.browseState.showAllFolders;
        if (section === 'files') browseTurn.body.browseState.showAllFiles = !browseTurn.body.browseState.showAllFiles;
        renderThreadNow();
      }
      return;
    }

    // Browse: navigate into directory / breadcrumb
    const navBtn = event.target.closest?.('[data-browse-nav]');
    if (navBtn) {
      event.preventDefault();
      const path = navBtn.getAttribute('data-browse-nav') || '';
      const activeThread = _activeMobileThread();
      const browseTurn = [...activeThread].reverse().find(m => m.body?.browseState);
      if (browseTurn) _browseTo(browseTurn, path);
      return;
    }
    // Browse: open file in canvas sheet
    const fileBtn = event.target.closest?.('[data-browse-open]');
    if (fileBtn) {
      event.preventDefault();
      const path = fileBtn.getAttribute('data-browse-open') || '';
      const kind = fileBtn.getAttribute('data-browse-kind') || 'file';
      const name = fileBtn.getAttribute('data-browse-name') || path.split('/').pop() || 'File';
      window.__pmCanvasSheet?.open({
        name, kind, path,
        src: _mobileMediaUrl({ path }, 'inline'),
        download: _mobileMediaUrl({ path }, 'download'),
      });
      return;
    }

    // Existing: command action buttons
    const button = event.target.closest?.('[data-pm-command-action]');
    if (!button) return;
    event.preventDefault();
    const action = button.getAttribute('data-pm-command-action') || '';
    const id = button.getAttribute('data-pm-command-id') || '';
    runCommandAction(action, id, button);
  });

  threadEl?.addEventListener('input', (event) => {
    const search = event.target.closest?.('[data-browse-search]');
    if (!search) return;
    const activeThread = _activeMobileThread();
    const browseTurn = [...activeThread].reverse().find(m => m.body?.browseState);
    if (!browseTurn) return;
    browseTurn.body.browseState.query = search.value || '';
    browseTurn.body.browseState.showAllFolders = false;
    browseTurn.body.browseState.showAllFiles = false;
    renderThreadNow();
    requestAnimationFrame(() => {
      const next = threadEl.querySelector('[data-browse-search]');
      try {
        if (next) {
          next.focus({ preventScroll: true });
          const len = next.value.length;
          next.setSelectionRange(len, len);
        }
      } catch {}
    });
  });

  const onComposerDraftMutation = () => {
    if (!messageComposerEdit) {
      durableQueue.invalidateDraft();
      saveComposerDraft(draftKeyFor(), input.value);
    }
  };
  input?.addEventListener('pm-mobile-draft-skills-changed', onComposerDraftMutation);
  input?.addEventListener('input', () => {
    onComposerDraftMutation();
    resizeComposerInput();
    _pmHandleSlashInput(page, input);
    _pmRenderSkillTriggerPill(page, input);
    _pmUpdateComposerRichPreview(page, input);
    updateComposerSubmitState();
    // Text growth changes the form's top edge while it remains bottom-anchored.
    // Re-measure immediately so the routing rows stay above the expanded
    // composer instead of being left behind at their collapsed position.
    updateComposerExpandedState();
  });
  if (input?.value) input.dispatchEvent(new Event('input', { bubbles: true }));
  input?.addEventListener('focus', updateComposerExpandedState);
  input?.addEventListener('blur', () => setTimeout(updateComposerExpandedState, 0));
  input?.addEventListener('scroll', () => _pmUpdateComposerRichPreview(page, input));
  input?.addEventListener('keydown', (e) => {
    if (ignoresComposerKey(e)) return;
    const skillSuggestions = _pmSkillComposerSuggestions(input);
    const suggestions = skillSuggestions.length ? skillSuggestions : _pmSlashCommandSuggestions(input);
    const popoverOpen = !page.querySelector('#pm-chat-slash-popover')?.hidden && suggestions.length > 0;
    if (!popoverOpen) {
      // Plain Enter inserts a newline (default behavior) so multi-paragraph
      // messages can be typed; sending is done via the Send button.
      if (e.key === 'Escape' && pmActiveSlashCommand) {
        e.preventDefault();
        _pmClearActiveSlashCommand(page, input);
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (skillSuggestions.length) {
        pmSkillComposerSelectionIndex = e.key === 'ArrowDown'
          ? (pmSkillComposerSelectionIndex + 1) % suggestions.length
          : (pmSkillComposerSelectionIndex - 1 + suggestions.length) % suggestions.length;
        setPmSkillComposerSelectionIndex(pmSkillComposerSelectionIndex);
      } else {
        pmSlashCommandSelectionIndex = e.key === 'ArrowDown'
          ? (pmSlashCommandSelectionIndex + 1) % suggestions.length
          : (pmSlashCommandSelectionIndex - 1 + suggestions.length) % suggestions.length;
        setPmSlashCommandSelectionIndex(pmSlashCommandSelectionIndex);
      }
      _pmRenderSlashPopover(page, input);
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      if (skillSuggestions.length) {
        _pmReplaceSkillComposerWithSelection(page, input, suggestions[pmSkillComposerSelectionIndex] || suggestions[0]);
      } else {
        _pmSelectSlashCommand(page, input, suggestions[pmSlashCommandSelectionIndex]?.command || suggestions[0]?.command || '');
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      _pmHideSlashPopover(page);
    }
  });
  input?.addEventListener('blur', () => setTimeout(() => _pmHideSlashPopover(page), 120));
  questionHost?.addEventListener('input', (event) => {
    const field = event.target?.closest?.('[data-pm-q-text], [data-pm-q-other], [data-pm-q-general]');
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${field.scrollHeight}px`;
    _mobileQuestionRememberDraft(field);
    updateChatComposerSpace();
    _scheduleKeyboardOffset();
  });
  questionHost?.addEventListener('change', (event) => {
    const field = event.target?.closest?.('[data-pm-q-text], [data-pm-q-other], [data-pm-q-general]');
    if (field) _mobileQuestionRememberDraft(field);
  });
  commandChip?.addEventListener('click', () => _pmClearActiveSlashCommand(page, input));
  window.addEventListener('prometheus:skills-cache-updated', onSkillsCacheUpdated);
  // Warm the explicit `$` picker while the chat surface mounts. The picker
  // still shows a stable loading row if the user types before this completes.
  _pmEnsureSkillTriggerCacheLoaded();
  window.addEventListener('prometheus:markdown-ready', onMarkdownReady);

  function syncComposerAfterProgrammaticTextChange() {
    if (!input) return;
    resizeComposerInput();
    _pmHandleSlashInput(page, input);
    _pmRenderSkillTriggerPill(page, input);
    _pmUpdateComposerRichPreview(page, input);
    updateComposerSubmitState();
    updateComposerExpandedState();
    try {
      input.scrollTop = input.scrollHeight;
      const end = String(input.value || '').length;
      input.setSelectionRange(end, end);
    } catch {}
    requestAnimationFrame(() => {
      resizeComposerInput();
      _pmUpdateComposerRichPreview(page, input);
      updateChatComposerSpace();
    });
  }

  sideComposer?.addEventListener('submit', (event) => {
    event.preventDefault();
    sendMobileSideMessage().catch((err) => {
      console.warn('[mobile side chat] send failed:', err);
      pmToast(`Side chat failed: ${err.message || err}`, 'error');
    });
  });
  sideInput?.addEventListener('input', () => {
    resizeSideInput();
    sideComposer?.classList.toggle('has-text', !!String(sideInput.value || '').trim());
    setMobileSideBusy(sideState.busy);
  });
  sideInput?.addEventListener('focus', () => {
    sideComposer?.classList.add('is-focused');
    resizeSideInput();
    syncMobileSideSheetViewport();
  });
  sideInput?.addEventListener('blur', () => {
    sideComposer?.classList.remove('is-focused');
    syncMobileSideSheetViewport();
  });
  sideInput?.addEventListener('keydown', (event) => {
    // As in main phone chat, Return creates a line. Only the explicit Send submits.
    if (ignoresComposerKey(event)) return;
    if (event.key === 'Escape') closeMobileSideChatSheet();
  });
  sideThreadEl?.addEventListener('click', (event) => {
    const backgroundAction = event.target?.closest?.('[data-pm-background-action][data-pm-background-id]');
    if (backgroundAction) {
      event.preventDefault();
      event.stopPropagation();
      handleMobileBackgroundAgentAction(backgroundAction);
      return;
    }
    const messageAction = event.target?.closest?.('[data-msg-action][data-msg-index]');
    if (messageAction) {
      event.preventDefault();
      event.stopPropagation();
      handleMobileSideMessageAction(messageAction);
    }
  });
  sideCloseBtn?.addEventListener('click', closeMobileSideChatSheet);
  sideScrim?.addEventListener('click', closeMobileSideChatSheet);
  sideAttachBtn?.addEventListener('click', () => pmToast('Side chat attachments are coming next. Attach files in the main chat first.', 'info'));
  sideMicBtn?.addEventListener('click', () => pmToast('Side chat dictation is coming next. Use the main mic for now.', 'info'));

  // Swipe down to close the side chat / background agent sheet. The drag can
  // start on the handle or header, or anywhere in the thread while it is
  // scrolled to the top. Panel and scrim follow the finger (CSS vars on the
  // sheet so the keyboard-open transform rule cannot fight the drag); release
  // past a distance or flick-velocity threshold closes, otherwise it springs back.
  let sideDrag = null;
  function _endSideDrag() {
    sideSheet?.classList.remove('is-dragging');
    sideSheet?.style.removeProperty('--pm-side-drag-y');
    sideSheet?.style.removeProperty('--pm-side-drag-scrim');
  }
  sidePanel?.addEventListener('touchstart', (event) => {
    sideDrag = null;
    if (!sideSheet?.classList.contains('open') || (event.touches?.length || 0) !== 1) return;
    const target = event.target;
    if (target?.closest?.('.pm-mobile-side-composer, .pm-mobile-side-plan, .pm-mobile-side-close, input, textarea, select, [contenteditable="true"]')) return;
    const touch = event.touches[0];
    const inThread = !!(sideThreadEl && sideThreadEl.contains(target));
    sideDrag = {
      startX: touch.clientX,
      startY: touch.clientY,
      lastY: touch.clientY,
      lastT: event.timeStamp || performance.now(),
      velocity: 0,
      offset: 0,
      fromChrome: !!target?.closest?.('.pm-mobile-side-handle, .pm-mobile-side-header'),
      inThread,
      startScrollTop: inThread ? sideThreadEl.scrollTop : 0,
      active: false,
      rejected: false,
    };
  }, { passive: true });
  sidePanel?.addEventListener('touchmove', (event) => {
    const drag = sideDrag;
    const touch = event.touches?.[0];
    if (!drag || drag.rejected || !touch || !sidePanel) return;
    const dx = touch.clientX - drag.startX;
    const dy = touch.clientY - drag.startY;
    if (!drag.active) {
      const atTop = drag.fromChrome
        || !drag.inThread
        || (drag.startScrollTop <= 0 && sideThreadEl.scrollTop <= 0);
      // iOS commits to native scrolling (rubber-band) on the first unprevented
      // move, so claim a downward pull from the top before the slop decides.
      if (atTop && dy > 0 && Math.abs(dy) >= Math.abs(dx) && event.cancelable) event.preventDefault();
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      const vertical = Math.abs(dy) > Math.abs(dx) * 1.2;
      if (!vertical || dy <= 0 || !atTop) { drag.rejected = true; return; }
      drag.active = true;
      drag.startY = touch.clientY; // start from the finger, no slop jump
      drag.lastY = touch.clientY;
      sideInput?.blur?.();
      sideSheet?.classList.add('is-dragging');
    }
    if (event.cancelable) event.preventDefault();
    const now = event.timeStamp || performance.now();
    const dt = Math.max(1, now - drag.lastT);
    drag.velocity = drag.velocity * 0.6 + ((touch.clientY - drag.lastY) / dt) * 0.4;
    drag.lastY = touch.clientY;
    drag.lastT = now;
    drag.offset = Math.max(0, touch.clientY - drag.startY);
    const height = Math.max(1, sidePanel.getBoundingClientRect().height || window.innerHeight || 1);
    sideSheet?.style.setProperty('--pm-side-drag-y', `${drag.offset}px`);
    sideSheet?.style.setProperty('--pm-side-drag-scrim', String(Math.max(0, 1 - drag.offset / height)));
  }, { passive: false });
  const _finishSideDrag = (cancelled) => {
    const drag = sideDrag;
    sideDrag = null;
    if (!drag?.active) return;
    const height = Math.max(1, sidePanel?.getBoundingClientRect().height || window.innerHeight || 1);
    const shouldClose = !cancelled && (
      drag.offset > Math.min(140, height * 0.25)
      || (drag.velocity > 0.45 && drag.offset > 24)
    );
    // Removing is-dragging and (when closing) .open in the same frame lets the
    // CSS transition run from the finger position to the resting/closed spot.
    _endSideDrag();
    if (shouldClose) closeMobileSideChatSheet();
  };
  sidePanel?.addEventListener('touchend', () => _finishSideDrag(false), { passive: true });
  sidePanel?.addEventListener('touchcancel', () => _finishSideDrag(true), { passive: true });

  attachBtn?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (attachSheet?.classList.contains('open')) closeAttachSheet();
    else openAttachSheet({ target: 'chat' });
  });
  attachBtn?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    pendingFileInputTarget = 'chat';
    if (attachSheet?.classList.contains('open')) closeAttachSheet();
    else openAttachSheet({ target: 'chat' });
  });
  attachSheetScrim?.addEventListener('click', closeAttachSheet);
  attachSheet?.querySelectorAll('[data-pm-attach-action]').forEach((btn) => {
    btn.addEventListener('pointerdown', (event) => {
      if (document.activeElement === input) event.preventDefault();
    });
    btn.addEventListener('click', () => {
      const action = String(btn.getAttribute('data-pm-attach-action') || '');
      const target = String(attachSheetTarget || attachSheet?.dataset?.pmAttachTarget || 'chat');
      if (action === 'camera') {
        if (target === 'voice') openVoiceCameraCaptureFromSheet();
        else openCameraCapture();
      } else if (action === 'files-photos') {
        pendingFileInputTarget = target === 'voice' ? 'voice' : 'chat';
        const restoreFocus = target === 'chat' && (document.activeElement === input || composerControlRestoreFocus);
        closeAttachSheet();
        beginAttachmentPicker(fileInput, { restoreFocus });
      }
    });
  });

  // Keep the textarea focused when a composer control is tapped. The controls
  // deliberately own the haptic call directly instead of receiving a
  // native-switch wrapper, because that wrapper would steal focus from the
  // keyboard before the attachment menu or dictation starts.
  const preserveComposerFocusOnPointer = (button, kind) => {
    let lastPointerDownAt = 0;
    button?.addEventListener('pointerdown', (event) => {
      lastPointerDownAt = Date.now();
      const keepComposerFocus = document.activeElement === input;
      if (!holdComposerOpenForControl(kind, { restoreFocus: keepComposerFocus })) return;
      if (keepComposerFocus) event.preventDefault();
      if (event.isTrusted) {
        try { pmHaptic?.(10); } catch {}
      }
      if (keepComposerFocus && input && document.activeElement !== input) {
        try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch {} }
      }
    });
    // Older iOS WebViews may deliver touch events without a pointer event.
    // Mark the interaction there as well, while leaving the eventual click
    // intact so the attachment sheet/dictation handler still runs.
    button?.addEventListener('touchstart', (event) => {
      if (Date.now() - lastPointerDownAt < 500) return;
      const keepComposerFocus = document.activeElement === input;
      if (!holdComposerOpenForControl(kind, { restoreFocus: keepComposerFocus })) return;
      if (event.isTrusted) {
        try { pmHaptic?.(10); } catch {}
      }
      if (keepComposerFocus && input && document.activeElement !== input) {
        try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch {} }
      }
    }, { passive: true });
    button?.addEventListener('click', () => {
      if (composerControlHold !== kind) return;
      if (composerControlRestoreFocus && input && document.activeElement !== input) {
        try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch {} }
      }
      updateComposerExpandedState();
    });
  };
  // Safari can move focus during the compatibility mouse events after touchend,
  // even when pointerdown was cancelled. Consume a focused tap at release and
  // activate once, synchronously. Ignore swipes, multi-touch and cancelled taps.
  for (const control of [attachBtn, micBtn]) {
    let touchStart;
    control?.addEventListener('touchstart', (event) => {
      // A retry can start unfocused. Opening the composer moves the mic
      // before WebKit dispatches its compatibility click, so own that tap too.
      touchStart = (control === micBtn || document.activeElement === input) && event.touches.length === 1 ? event.touches[0] : null;
    }, { passive: true });
    control?.addEventListener('touchcancel', () => { touchStart = null; });
    control?.addEventListener('touchend', (event) => {
      const start = touchStart, end = event.changedTouches[0];
      touchStart = null;
      if (!start || !end || end.identifier !== start.identifier || event.touches.length || !event.cancelable) return;
      event.preventDefault();
      if (Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) > 10) return;
      if (control === attachBtn && document.activeElement !== input) input.focus({ preventScroll: true });
      control.click();
    }, { passive: false });
  }
  preserveComposerFocusOnPointer(attachBtn, 'attach');
  preserveComposerFocusOnPointer(micBtn, 'dictation');
  const composerModelBadge = page.querySelector('.pm-composer-model-badge');
  composerModelBadge?.addEventListener('pointerdown', (event) => {
    if (document.activeElement === input) {
      composerModelBadge.dataset.pmKeepKeyboard = '1';
      holdComposerOpenForControl('model', { restoreFocus: true });
      event.preventDefault();
    }
  });
  composerModelBadge?.addEventListener('touchstart', () => {
    if (document.activeElement === input) {
      composerModelBadge.dataset.pmKeepKeyboard = '1';
      holdComposerOpenForControl('model', { restoreFocus: true });
    }
  }, { passive: true });
  const onModelSheetClosed = () => {
    if (composerControlHold !== 'model') return;
    clearComposerControlHold();
    updateComposerExpandedState();
    requestAnimationFrame(() => {
      _scheduleKeyboardOffset();
      _pmKbScheduleComposerPositionRepair();
      updateChatComposerSpace();
    });
  };
  window.addEventListener('pm-mobile-model-sheet-closed', onModelSheetClosed);
  import('./mobile-model-badge.js').then(({ refreshMobileModelBadge }) => refreshMobileModelBadge(false)).catch(() => {});
  attachSheet?.querySelectorAll('[data-pm-attach-action]').forEach((btn) => {
    btn.addEventListener('pointerdown', () => { try { pmHaptic?.(10); } catch {} });
  });
  mobileCamera.bindControls();
  async function handleMobileAttachmentInputChange(sourceInput) {
    if (attachmentPickerCleanup) restoreComposerAfterAttachmentPicker();
    const files = Array.from(sourceInput?.files || []).slice(0, 8);
    const target = String(pendingFileInputTarget || 'chat');
    pendingFileInputTarget = 'chat';
    if (sourceInput) sourceInput.value = '';
    if (!files.length) return;
    if (target === 'voice') {
      await stageVoicePhotoFiles(files);
      return;
    }
    try {
      const normalized = await Promise.all(files.map(_normalizeMobileFile));
      durableQueue.invalidateDraft();
      getPendingAttachments().push(...normalized);
      renderPendingAttachments();
    } catch (err) {
      pmToast(err.message || 'Could not attach file', 'error');
    }
  }
  fileInput?.addEventListener('change', () => handleMobileAttachmentInputChange(fileInput));
  photoInput?.addEventListener('change', () => handleMobileAttachmentInputChange(photoInput));

  let chatSpeech = null;
  let chatSpeechEnabled = false;
  let chatSpeechRestartTimer = null;
  let chatSpeechRecognition = null;
  let chatSpeechCycleGeneration = 0;
  let speechStartupTimer = null;
  const clearSpeechStartup = () => {
    clearTimeout(speechStartupTimer);
    speechStartupTimer = null;
  };
  // Update reloads (restart / new build) wait until dictation is switched off.
  const unregisterChatDictationReloadBlocker = registerReloadBlocker(() => chatSpeechEnabled || !!chatSpeech);
  const scheduleChatDictationCycle = (delay = 140) => {
    if (chatSpeechRestartTimer) clearTimeout(chatSpeechRestartTimer);
    chatSpeechRestartTimer = null;
    if (!chatSpeechEnabled || !chatSpeechRecognition) return;
    chatSpeechRestartTimer = setTimeout(() => {
      chatSpeechRestartTimer = null;
      startChatDictationCycle(chatSpeechRecognition);
    }, delay);
  };
  resetChatDictationComposerState = () => {
    // Sending always ends transcription mode. Besides clearing the active
    // recognizer, invalidate its callbacks so a late result cannot repopulate
    // the now-empty composer.
    chatSpeechEnabled = false;
    clearSpeechStartup();
    chatSpeechCycleGeneration += 1;
    if (chatSpeechRestartTimer) clearTimeout(chatSpeechRestartTimer);
    chatSpeechRestartTimer = null;
    const recognition = chatSpeech;
    chatSpeech = null;
    try { recognition?.abort?.(); } catch {
      try { recognition?.stop?.(); } catch {}
    }
    micBtn?.classList.remove('listening');
    clearComposerControlHold();
  };
  const stopChatDictation = () => {
    chatSpeechEnabled = false;
    clearSpeechStartup();
    chatSpeechCycleGeneration += 1;
    if (chatSpeechRestartTimer) clearTimeout(chatSpeechRestartTimer);
    chatSpeechRestartTimer = null;
    const recognition = chatSpeech;
    chatSpeech = null;
    try { recognition?.stop?.(); } catch {}
    micBtn?.classList.remove('listening');
    input?.focus();
    clearComposerControlHold();
    syncComposerAfterProgrammaticTextChange();
  };
  const startChatDictationCycle = async (SpeechRecognition) => {
    if (!chatSpeechEnabled || chatSpeech) return;
    try {
      const recognition = new SpeechRecognition();
      const cycleGeneration = chatSpeechCycleGeneration;
      chatSpeech = recognition;
      recognition.lang = voiceInput.language();
      recognition.interimResults = true;
      recognition.continuous = true;
      // Keeps earlier words if iOS restarts the result list mid-session.
      const cycleTranscript = createDictationAccumulator(input.value);
      recognition.onstart = () => {
        if (cycleGeneration !== chatSpeechCycleGeneration || chatSpeech !== recognition) return;
        clearSpeechStartup();
        micBtn?.classList.add('listening');
      };
      recognition.onresult = (event) => {
        if (cycleGeneration !== chatSpeechCycleGeneration || chatSpeech !== recognition) return;
        clearSpeechStartup();
        const nextValue = cycleTranscript.update(event.results);
        if (!messageComposerEdit && input.value !== nextValue) {
          durableQueue.invalidateDraft();
          saveComposerDraft(draftKeyFor(), nextValue);
        }
        input.value = nextValue;
        syncComposerAfterProgrammaticTextChange();
      };
      recognition.onerror = (event) => {
        if (cycleGeneration !== chatSpeechCycleGeneration || chatSpeech !== recognition) return;
        const error = String(event?.error || 'unknown');
        // Error does not guarantee a subsequent end. Retire this instance now.
        if (error === 'no-speech') {
          clearSpeechStartup();
          chatSpeech = null;
          try { recognition.abort(); } catch {}
          scheduleChatDictationCycle();
          return;
        }
        resetChatDictationComposerState();
        updateComposerExpandedState();
        const msg = ['not-allowed', 'service-not-allowed'].includes(error)
          ? 'Microphone permission was denied.'
          : error === 'audio-capture' ? 'The microphone is not available.'
          : 'Dictation stopped. Tap the mic to retry.';
        pmToast(msg, 'error');
      };
      recognition.onend = () => {
        if (cycleGeneration !== chatSpeechCycleGeneration || chatSpeech !== recognition) return;
        clearSpeechStartup();
        chatSpeech = null;
        syncComposerAfterProgrammaticTextChange();
        if (!chatSpeechEnabled) {
          micBtn?.classList.remove('listening');
          input?.focus();
          return;
        }
        // Mobile browsers end SpeechRecognition after a silence window even in
        // continuous mode. Keep the user-controlled dictation session alive by
        // starting a new cycle; only another mic tap switches it off.
        scheduleChatDictationCycle();
      };
      // A mobile speech service can accept start() but never acknowledge it.
      speechStartupTimer = setTimeout(() => {
        if (chatSpeech !== recognition || cycleGeneration !== chatSpeechCycleGeneration) return;
        resetChatDictationComposerState();
        updateComposerExpandedState();
        pmToast('Dictation did not start. Tap the mic to retry.', 'error');
      }, 10000);
      await voiceInput.startRecognition(recognition);
    } catch (err) {
      resetChatDictationComposerState();
      updateComposerExpandedState();
      pmToast(err?.message || 'Could not start dictation.', 'error');
    }
  };
  micBtn?.addEventListener('click', () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      pmToast('Speech dictation is not available in this browser.', 'error');
      clearComposerControlHold();
      updateComposerExpandedState();
      return;
    }
    chatSpeechRecognition = SpeechRecognition;
    if (chatSpeechEnabled) {
      stopChatDictation();
      return;
    }
    chatSpeechEnabled = true;
    micBtn.classList.add('listening');
    pmToast('Listening until you tap the mic again.', 'info');
    startChatDictationCycle(SpeechRecognition);
  });

  const cleanupChatPageBeforeDictation = page._pmCleanup;
  page._pmCleanup = () => {
    chatSpeechEnabled = false;
    clearComposerControlHold();
    clearSpeechStartup();
    chatSpeechCycleGeneration += 1;
    if (chatSpeechRestartTimer) clearTimeout(chatSpeechRestartTimer);
    chatSpeechRestartTimer = null;
    const recognition = chatSpeech;
    chatSpeech = null;
    try { recognition?.abort?.(); } catch {
      try { recognition?.stop?.(); } catch {}
    }
    resetChatDictationComposerState = () => {};
    unregisterChatDictationReloadBlocker();
    cleanupChatPageBeforeDictation?.();
  };

  if (form && input) markMobileLifecycle('composerInteractive');
}
}

// Restore the composer model label to the chat's real route after a
// turn-scoped switch_model. Force-reloads the route (not the cached helper
// label) so it flips back even when several switches happened in one turn.
function _pmRevertMobileTurnModel() {
  window.__pmMobileTurnModelSwitched = false;
  import('./mobile-model-badge.js').then(({ refreshMobileModelBadge }) => {
    refreshMobileModelBadge(true, { sourceEventType: 'model_reverted', fromSelector: true }).catch(() => {});
  }).catch(() => {});
}
