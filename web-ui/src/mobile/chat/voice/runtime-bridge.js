// Loads the voice runtimes and forwards calls to them.
import { mobileStreamOwner } from '../../mobile-stream-owner.js';
import {
  ICONS, escapeHtml, renderMobileHeader, wireHeaderActions, openDrawer, invalidateMobileDrawerSessions,
  refreshMobileDrawerSessions,
} from '../../mobile-shell.js';
import { pmToast } from '../../mobile-feedback.js';
import { attachMobileButtonHaptic, attachMobileHapticGestureSurface, pmHaptic } from '../../mobile-model-badge.js';
import {
  streamChat, MOBILE_CHAT_SESSION_ID, resolveMobileVoiceRoom, appendMobileVoiceRoomTranscript, loadMobileChatSession,
  loadMobileChatRunStatus, updateMobileChatSessionHistory, createVoiceInterruptionEvent, streamVoiceAgentInputMobile,
  getDeviceToken, mobileGatewayFetch, mobileGatewayTextFetch, buildMobileGatewayWsUrl, loadVoiceStatus, transcribeVoiceAudio,
  loadMobileApprovals, approveMobileApproval, denyMobileApproval, stopMobileMainChat, loadMobileSubagents,
  loadMobileSubagentDetail, streamSubagentChat,
} from '../../mobile-api.js';
import {
  probeGateway, resolveMobileSessionGateway, setMobileActiveGatewayTarget, isCurrentGateway, bindMobileSessionTarget,
  parseTargetNamespacedId,
} from '../../mobile-gateway-catalog.js';
import { wsEventBus } from '../../../ws.js';
import {
  renderAgentVoicePicker as _renderAgentVoicePicker, agentVoicePickerHydrate, registerAgentVoicePickerOnSaved,
} from '../../../components/agent-voice-picker.js';
import { VOICE_PREVIEW_DRAG_START_PX, getVoicePreviewDragStyle, getVoicePreviewGestureOutcome } from '../../voice-preview-deck.mjs';
import { mountThinkingOrbWhenReady } from '../../../features/chat/optional/thinking-orb-runtime.js';
import {
  PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE, __pmChat, _activeMobileThread, _markMobileSessionRunning, _newMobileClientRequestId, _nowTime,
  mobileChatRuntimeAdapter,
} from '../state.js';
import {
  __pmRealtimeAgent, __pmVoice, _markMobileRealtimeAgentBackendReady, _notifyMobileChatVoiceUpdate,
  _notifyMobileVoiceAgentConnection,
} from './state.js';
import { notifyMobileModelChanged } from '../completion-toasts.js';
import {
  _mobileVoiceSettingsFromAgentProfile, _restoreTemporaryMobileSubagentVoiceProfile, _setTemporaryMobileSubagentVoiceProfile,
} from './subagent-profile.js';
import {
  _ensureDurableMobileVoiceSession, _isMobileNewChatDraftActiveForVoice, _rebindMobileCodexBridgeOwnerSession,
  _rememberMobileLastChatSession, _startMobileNewVoiceDraft,
} from '../session-drafts.js';
import { _clearMobileActiveRun, _readMobileActiveRun, _rememberMobileActiveRun } from '../active-run.js';
import {
  _isMobileHiddenVoiceDraftMessage, _isMobileRestartContextPacketText, _mapServerMessageToMobile, _mobileHistoryForServer,
} from '../history/server-mapping.js';
import { _mobileMessageCopyText, mobileMarkdownToPlainText } from '../messages/markdown.js';
import { withoutFollowups } from '../../../cards/card-utils.js';
import { _findLatestAssistantTurn, _mergeMobileSessionThreadWithLocal } from '../history/merge.js';
import { _mobileAssistantWorkStartedAt } from '../messages/work-timer.js';
import {
  _appendMobileProcess, _appendMobileUserProcess, _appendVoiceAgentProcessEntriesToTurn,
  _attachVoiceAgentProcessEntriesToMobileTurn, _mobileToolLabel, _mobileToolResultLabel, _normalizeVoiceAgentProcessEntry,
  _safeJsonPreview, _takePendingVoiceAgentProcessEntries, _voiceAgentProcessEntriesFromResult,
} from '../trace/process-entries.js';
import { _recordMobileChatError } from '../trace/errors.js';
import {
  _appendMobileLiveTrace, _applyMobileToolActivity, _flushMobilePendingThinkingBurst, _handleMobileCleanThought,
  _handleMobileThinkingCallback, _moveMobileVisibleAnswerIntoWorkflowTrace,
} from '../trace/live-trace.js';
import {
  _collectMessageMedia, _mergeMobileMediaIntoMessage, _mobileMediaKind, _normalizeMobileMediaList, _renderMobileMediaGallery,
  _wireMobileMediaCards,
} from '../messages/media.js';
import { _deliveryNotificationToMobileMedia } from '../history/session-events.js';
import { _normalizeMobileApproval } from '../approvals.js';
import { _drawAgentSVG, _renderMobileRichArtifacts } from '../messages/rich-artifacts.js';
import { _mobileWorkerStatusLabel, _normalizeMobileVoiceWorkgroup } from '../worker-deck.js';
import {
  _appendMobilePrimaryWorkerProcess, _applyMobileAgentStreamEvent, _collectMediaFromToolEvent, _formatBytes, _normalizeMobileFile,
  _renderMobileChatSessionNow, _restoreMobileVoiceWorkgroupsForSession, _updateMobilePrimaryWorkgroupLink,
  _uploadMobileChatAttachments, _upsertMobileVoiceWorkgroup,
} from '../renderer-bridge.js';
import {
  _pmApprovalCanSave, _pmApprovalTechnicalText, _pmHasProcessRun, _pmHumanApproval, _pmIsCommandApproval,
  _pmLoadApprovalProcessRun, _wireMobileProcessRunActions,
} from '../approval-copy.js';

// Voice transport stays out of the Chat static closure. These same-name
// facades keep pre-mount Chat callbacks safe while the optional runtime is
// loading; Voice mounts create the real implementation before controls wire.
let mobileVoiceRuntime = null;
let mobileVoiceRuntimePromise = null;
const mobileVoiceThreadSnapshotWriteQueues = new Map();

function _mobileVoiceRuntimeGlobal() {
  if (mobileVoiceRuntime) return mobileVoiceRuntime;
  try {
    if (window.__pmMobileVoiceRuntime) return window.__pmMobileVoiceRuntime;
  } catch {}
  return null;
}

function _mobileVoiceRuntimeMethod(name) {
  const runtime = _mobileVoiceRuntimeGlobal();
  return runtime && typeof runtime[name] === "function" ? runtime[name] : null;
}

const MOBILE_VOICE_RUNTIME_FALLBACK_ONLY = new Set([
  '_isMobileRealtimeAgentMode',
  '_mobileRealtimeCameraRuntimePayload',
  '_mobileRealtimeAgentEffectiveSessionId',
  '_mobileVoiceDeviceTimeContext',
  '_mobileVoiceTargetPayload',
  '_currentMobileSubagentVoiceTarget',
  '_realtimeAgentDataChannelOpen',
  '_mobileRealtimeAgentPendingFileContext',
  '_consumeMobileRealtimeAgentPendingFiles',
  '_mobileXaiVoice',
  '_isProgressiveMobileRealtimeTranscript',
  '_mobileStreamTargetTurn',
  '_findMobileRecoverableAssistantTurn',
  '_persistMobileThreadSnapshot',
  '_setMobileSteerContinuationTurn',
  '_voiceShortSessionLabel',
  '_voiceTargetLabel',
  '_voiceMainAgentSvg',
  '_renderVoiceAgentTargetPickerHtml',
  '_makeRecognizer',
  '_canUseBrowserRecognition',
]);

export function _mobileVoiceRuntimeFallback(name, args = []) {
  switch (name) {
    case '_isMobileRealtimeAgentMode':
      return !!(__pmRealtimeAgent?.conn || __pmRealtimeAgent?.connecting);
    case '_mobileRealtimeCameraRuntimePayload':
      return __pmRealtimeAgent?.cameraRuntime || null;
    case '_sendMobileRealtimeCameraRuntimeUpdate':
      return false;
    case '_setMobileRealtimeCameraRuntime':
      if (__pmRealtimeAgent) __pmRealtimeAgent.cameraRuntime = { ...(__pmRealtimeAgent.cameraRuntime || {}), ...(args[0] || {}) };
      return __pmRealtimeAgent?.cameraRuntime || null;
    case '_mobileRealtimeAgentEffectiveSessionId':
      return String(__pmRealtimeAgent?.conn?.sessionId || __pmVoice?.targetSessionId || __pmChat?.activeSessionId || MOBILE_CHAT_SESSION_ID).trim() || MOBILE_CHAT_SESSION_ID;
    case '_mobileVoiceDeviceTimeContext':
      return { iso: new Date().toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" };
    case '_mobileVoiceTargetPayload':
      return {
        kind: __pmVoice?.target?.kind === 'subagent' ? 'subagent' : 'main',
        ...(String(__pmVoice?.target?.agentId || __pmVoice?.target?.id || "").trim() ? { agentId: String(__pmVoice.target.agentId || __pmVoice.target.id).trim() } : {}),
        ...(String(__pmVoice?.target?.label || __pmVoice?.targetSessionLabel || "").trim() ? { label: String(__pmVoice.target.label || __pmVoice.targetSessionLabel).trim() } : {}),
      };
    case '_currentMobileSubagentVoiceTarget':
      return __pmVoice?.target?.kind === 'subagent' ? __pmVoice.target : null;
    case '_realtimeAgentDataChannelOpen':
      return __pmRealtimeAgent?.conn?.dc?.readyState === 'open';
    case '_mobileRealtimeAgentPendingFileContext': {
      const files = Array.isArray(__pmRealtimeAgent?.pendingFiles) ? __pmRealtimeAgent.pendingFiles : [];
      const available = files.filter((item) => String(item?.workspacePath || "").trim());
      return available.length ? [
        '[VOICE_ATTACHMENT]',
        'The user attached these files for the next spoken request. Use them as context; do not reply to this attachment event by itself.',
        ...available.map((item) => `- ${String(item.name || "Attachment").trim()}: ${String(item.workspacePath).trim()}`),
      ].join("\\n") : "";
    }
    case '_consumeMobileRealtimeAgentPendingFiles': {
      const count = Array.isArray(__pmRealtimeAgent?.pendingFiles) ? __pmRealtimeAgent.pendingFiles.length : 0;
      if (__pmRealtimeAgent) __pmRealtimeAgent.pendingFiles = [];
      return count;
    }
    case '_persistMobileThreadSnapshot': {
      const sid = String(args[0] || '').trim();
      const thread = sid ? __pmChat.threads?.[sid] : null;
      if (!sid || !Array.isArray(thread)) return Promise.resolve(false);
      mobileChatRuntimeAdapter.sync(sid, { history: thread, source: 'mobile-persist' });
      const history = _mobileHistoryForServer(thread);
      const previous = mobileVoiceThreadSnapshotWriteQueues.get(sid) || Promise.resolve(true);
      const write = previous.catch(() => false)
        .then(() => updateMobileChatSessionHistory(sid, history))
        .then(() => true)
        .catch((err) => {
          console.warn('[mobile chat] failed to persist chat state:', err);
          return false;
        });
      mobileVoiceThreadSnapshotWriteQueues.set(sid, write);
      write.finally(() => {
        if (mobileVoiceThreadSnapshotWriteQueues.get(sid) === write) mobileVoiceThreadSnapshotWriteQueues.delete(sid);
      });
      return write;
    }
    case '_setMobileSteerContinuationTurn': {
      const sourceTurn = args[0];
      const continuationTurn = args[1];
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
      } catch {
        sourceTurn._steerContinuationTurn = continuationTurn;
        continuationTurn._steerSourceTurn = sourceTurn;
      }
      return continuationTurn;
    }
    case '_mobileXaiVoice':
      return String(args[0] || __pmVoice?.settings?.serverVoice || __pmVoice?.settings?.realtimeVoice || "carina").trim() || "carina";
    case '_isProgressiveMobileRealtimeTranscript':
      return !!(String(args[0] || "").trim() && String(args[1] || "").trim() && (String(args[1]).startsWith(String(args[0])) || String(args[0]).startsWith(String(args[1]))));
    case '_mobileStreamTargetTurn': {
      const turn = args[0];
      if (!turn) return turn;
      // The live SSE closure holds the row object it started with. A steer
      // links a continuation onto whichever object is in the thread at that
      // moment, and reconcile/recovery/snapshot reloads swap thread rows for
      // fresh copies (which also lose underscore fields like _clientRequestId).
      // Writing to a detached object means the visible "Response after steer"
      // bubble sits on "..." until the app is reopened. So: always resolve to
      // the row that is actually in the thread right now.
      const threads = __pmChat?.threads && typeof __pmChat.threads === 'object' ? __pmChat.threads : {};
      const preferred = String(__pmChat?.activeSessionId || '');
      const ordered = [preferred, ...Object.keys(threads).filter((sid) => sid && sid !== preferred)];
      // A live stream belongs to exactly one chat. Identity matches (row id,
      // steer group, request id) are unique and safe to follow across chats,
      // but the anonymous "newest live continuation" fallback is not: it bound
      // a plain new turn to another chat's stale "Response after steer" row, so
      // the real turn showed no tool stream and inherited that row's label and
      // 30+ minute timer. Anonymous matches are only allowed in the owner chat.
      const ownerSid = mobileStreamOwner(turn, threads);
      // Each steer links a new continuation onto the row that was live at that
      // moment, so a second steer hangs off the FIRST continuation, not off the
      // row the SSE closure holds. Follow the whole chain to the newest one;
      // stopping after one hop wrote every event after the second steer into
      // the frozen first continuation and the tool stream appeared to stop.
      let linked = turn._steerContinuationTurn
        || (String(turn.workflowPart || '') === 'interruption_response' ? turn : null);
      for (let hops = 0; linked && linked._steerContinuationTurn && linked._steerContinuationTurn !== linked && hops < 32; hops += 1) {
        linked = linked._steerContinuationTurn;
      }
      const linkedId = String(linked?.messageId || '').trim();
      const groupId = String(linked?.workflowGroupId || turn.workflowGroupId || '').trim();
      const cid = String(turn._clientRequestId || linked?._clientRequestId || '').trim();
      const relink = (row) => {
        if (row !== turn && String(turn.workflowPart || '') !== 'interruption_response') {
          try {
            Object.defineProperty(turn, '_steerContinuationTurn', { value: row, configurable: true, writable: true });
          } catch { turn._steerContinuationTurn = row; }
        }
        if (!row._clientRequestId && cid) row._clientRequestId = cid;
        return row;
      };
      for (const sid of ordered) {
        const thread = threads[sid];
        if (!Array.isArray(thread) || !thread.length) continue;
        if (linked && thread.includes(linked)) return linked;
        for (let i = thread.length - 1; i >= 0; i -= 1) {
          const row = thread[i];
          if (!row) continue;
          // A regular user message is the start of this request; anything
          // above it belongs to an older turn.
          if (row.role === 'user') {
            if (String(row.workflowPart || '') === 'interruption') continue;
            break;
          }
          if (row.role !== 'ai') continue;
          if (String(row.workflowPart || '') !== 'interruption_response') {
            if (row === turn) break;
            continue;
          }
          const rowId = String(row.messageId || '').trim();
          const rowCid = String(row._clientRequestId || '').trim();
          const sameRow = linkedId && rowId === linkedId;
          const sameGroup = groupId && String(row.workflowGroupId || '').trim() === groupId;
          const sameRequest = cid && rowCid === cid;
          // Snapshot copies can lose every identifier; the newest live
          // continuation inside the current request is then the target.
          const liveAnonymous = !!ownerSid && sid === ownerSid
            && row.streaming === true && row._pmFinalReceived !== true
            && !(rowCid && cid && rowCid !== cid);
          if (!sameRow && !sameGroup && !sameRequest && !liveAnonymous) {
            if (rowCid && cid && rowCid !== cid) break;
            continue;
          }
          if (row._pmFinalReceived === true && !sameRow) break;
          return relink(row);
        }
      }
      if (linked) return linked;
      // Never deliver live events into a frozen pre-steer row (its trace is
      // hidden, so tools "stop"). Follow durable continuation ids instead.
      if (turn._steerFrozenTrace === true || String(turn.workflowPart || '') === 'before_interruption') {
        let wantId = String(turn.steerContinuationMessageId || (turn.workflowGroupId ? `${turn.workflowGroupId}:continuation` : '')).trim();
        let found = null;
        for (let hop = 0; wantId && hop < 16; hop += 1) {
          let next = null;
          for (const sid of ordered) {
            const thread = threads[sid];
            if (!Array.isArray(thread)) continue;
            next = thread.find((row) => row?.role === 'ai' && String(row.messageId || '') === wantId) || null;
            if (next) break;
          }
          if (!next) break;
          found = next;
          if (next._steerFrozenTrace !== true && String(next.workflowPart || '') !== 'before_interruption') break;
          wantId = String(next.steerContinuationMessageId || (next.workflowGroupId ? `${next.workflowGroupId}:continuation` : '')).trim();
          if (wantId === String(next.messageId || '')) break;
        }
        if (found) return relink(found);
      }
      return turn;
    }
    case '_findMobileRecoverableAssistantTurn': {
      const thread = args[0];
      const cid = String(args[1] || "").trim();
      if (!cid || !Array.isArray(thread)) return null;
      const matches = thread.filter((turn) => turn?.role === "ai" && String(turn._clientRequestId || "").trim() === cid);
      if (!matches.length) return null;
      return [...matches].reverse().find((turn) => String(turn.messageKind || "").trim() === "steer_continuation" || String(turn.workflowPart || "").trim() === "interruption_response")
        || [...matches].reverse().find((turn) => turn.streaming === true)
        || matches[matches.length - 1]
        || null;
    }
    case '_applyVoiceInterruptionToMobileChat':
      return false;
    case '_voiceShortSessionLabel':
      return String(args[0] || __pmVoice?.targetSessionLabel || __pmChat?.activeSessionId || "Mobile Voice").trim() || "Mobile Voice";
    case '_voiceTargetLabel':
      return String(args[0]?.label || args[0]?.name || __pmVoice?.target?.label || "Prometheus").trim() || "Prometheus";
    case '_voiceMainAgentSvg':
      return "";
    case '_renderVoiceAgentTargetPickerHtml':
      return "";
    case '_makeRecognizer':
      return null;
    case '_canUseBrowserRecognition':
      return false;
    case '_startMobileRealtimeAgentSession':
    case '_startMobileCodexVoiceRoomStandbyConnection':
      return Promise.resolve(null);
    case '_trySubmitVoiceAsLiveSteer':
    case '_prepareVoiceAgentHandoff':
    case '_startVoiceAgentNarrationLoop':
      return Promise.resolve(false);
    case '_ttsSpeak':
      return Promise.resolve();
    case '_sendMobileRealtimeAgentFunctionOutput':
      return false;
    default:
      return undefined;
  }
}

function _mobileVoiceRuntimeInvoke(name, args = []) {
  const method = _mobileVoiceRuntimeMethod(name);
  if (method) return method(...args);
  if (!MOBILE_VOICE_RUNTIME_FALLBACK_ONLY.has(name)) void loadMobileVoiceRuntime().catch(() => {});
  return _mobileVoiceRuntimeFallback(name, args);
}

export function _sendMobileRealtimeAgentCreateResponseFlag(...args) { return _mobileVoiceRuntimeInvoke('_sendMobileRealtimeAgentCreateResponseFlag', args); }
function _mobileRealtimeCameraRuntimePayload(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeCameraRuntimePayload', args); }
function _sendMobileRealtimeCameraRuntimeUpdate(...args) { return _mobileVoiceRuntimeInvoke('_sendMobileRealtimeCameraRuntimeUpdate', args); }
export function _setMobileRealtimeCameraRuntime(...args) { return _mobileVoiceRuntimeInvoke('_setMobileRealtimeCameraRuntime', args); }
function _setMobileRealtimeAgentWakePhrase(...args) { return _mobileVoiceRuntimeInvoke('_setMobileRealtimeAgentWakePhrase', args); }
function _syncMobileRealtimeAgentQuietFromSettings(...args) { return _mobileVoiceRuntimeInvoke('_syncMobileRealtimeAgentQuietFromSettings', args); }
export function _requestMobileRealtimeAgentFinalSummary(...args) { return _mobileVoiceRuntimeInvoke('_requestMobileRealtimeAgentFinalSummary', args); }
function _cancelMobileRealtimeAgentResponseForDispatch(...args) { return _mobileVoiceRuntimeInvoke('_cancelMobileRealtimeAgentResponseForDispatch', args); }
function _mobileRealtimeAgentEffectiveSessionId(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeAgentEffectiveSessionId', args); }
function _startMobileRealtimeAgentContextRefreshLoop(...args) { return _mobileVoiceRuntimeInvoke('_startMobileRealtimeAgentContextRefreshLoop', args); }
export function _stopMobileRealtimeAgentContextRefreshLoop(...args) { return _mobileVoiceRuntimeInvoke('_stopMobileRealtimeAgentContextRefreshLoop', args); }
function _activateMobileRealtimeAgentQuietMode(...args) { return _mobileVoiceRuntimeInvoke('_activateMobileRealtimeAgentQuietMode', args); }
export function _isMobileRealtimeAgentMode(...args) { return _mobileVoiceRuntimeInvoke('_isMobileRealtimeAgentMode', args); }
function _mobileVoiceDeviceTimeContext(...args) { return _mobileVoiceRuntimeInvoke('_mobileVoiceDeviceTimeContext', args); }
export function _mobileVoiceTargetPayload(...args) { return _mobileVoiceRuntimeInvoke('_mobileVoiceTargetPayload', args); }
function _currentMobileSubagentVoiceTarget(...args) { return _mobileVoiceRuntimeInvoke('_currentMobileSubagentVoiceTarget', args); }
function _realtimeAgentDataChannelOpen(...args) { return _mobileVoiceRuntimeInvoke('_realtimeAgentDataChannelOpen', args); }
function _clearMobileRealtimeAgentQueuedFinalSummary(...args) { return _mobileVoiceRuntimeInvoke('_clearMobileRealtimeAgentQueuedFinalSummary', args); }
function _persistRealtimeSubagentUserTranscript(...args) { return _mobileVoiceRuntimeInvoke('_persistRealtimeSubagentUserTranscript', args); }
function _startMobileCodexVoiceRoomStandbyConnection(...args) { return _mobileVoiceRuntimeInvoke('_startMobileCodexVoiceRoomStandbyConnection', args); }
function _startMobileRealtimeAgentSession(...args) { return _mobileVoiceRuntimeInvoke('_startMobileRealtimeAgentSession', args); }
function _stopMobileRealtimeAgentSession(...args) { return _mobileVoiceRuntimeInvoke('_stopMobileRealtimeAgentSession', args); }
export function _setMobileRealtimeAgentMicEnabled(...args) { return _mobileVoiceRuntimeInvoke('_setMobileRealtimeAgentMicEnabled', args); }
function _tuneMobileRealtimeAudioReceiver(...args) { return _mobileVoiceRuntimeInvoke('_tuneMobileRealtimeAudioReceiver', args); }
function _attachMobileRealtimeOutput(...args) { return _mobileVoiceRuntimeInvoke('_attachMobileRealtimeOutput', args); }
function _mobileXaiVoice(...args) { return _mobileVoiceRuntimeInvoke('_mobileXaiVoice', args); }
function _ensureMobileRealtimeAgentChatTurn(...args) { return _mobileVoiceRuntimeInvoke('_ensureMobileRealtimeAgentChatTurn', args); }
function _ensureMobileRealtimeExchangeId(...args) { return _mobileVoiceRuntimeInvoke('_ensureMobileRealtimeExchangeId', args); }
export function _repairMobileRealtimeExchangeOrder(...args) { return _mobileVoiceRuntimeInvoke('_repairMobileRealtimeExchangeOrder', args); }
function _ensureMobileRealtimeAgentTurnOrder(...args) { return _mobileVoiceRuntimeInvoke('_ensureMobileRealtimeAgentTurnOrder', args); }
function _finalizeMobileRealtimeAgentChatTurn(...args) { return _mobileVoiceRuntimeInvoke('_finalizeMobileRealtimeAgentChatTurn', args); }
function _mobileRealtimeActiveAssistantTurn(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeActiveAssistantTurn', args); }
function _isProgressiveMobileRealtimeTranscript(...args) { return _mobileVoiceRuntimeInvoke('_isProgressiveMobileRealtimeTranscript', args); }
function _stopMobileCodexBridgeRealtimeEventPoll(...args) { return _mobileVoiceRuntimeInvoke('_stopMobileCodexBridgeRealtimeEventPoll', args); }
function _startMobileCodexBridgeRealtimeEventPoll(...args) { return _mobileVoiceRuntimeInvoke('_startMobileCodexBridgeRealtimeEventPoll', args); }
function _sendMobileRealtimeAgentFunctionOutput(...args) { return _mobileVoiceRuntimeInvoke('_sendMobileRealtimeAgentFunctionOutput', args); }
export function _summarizeMobileXaiVisionImages(...args) { return _mobileVoiceRuntimeInvoke('_summarizeMobileXaiVisionImages', args); }
function _mobileRealtimeAgentPendingFileContext(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeAgentPendingFileContext', args); }
function _consumeMobileRealtimeAgentPendingFiles(...args) { return _mobileVoiceRuntimeInvoke('_consumeMobileRealtimeAgentPendingFiles', args); }
function _stageMobileRealtimeAgentFile(...args) { return _mobileVoiceRuntimeInvoke('_stageMobileRealtimeAgentFile', args); }
export function _stageMobileRealtimeAgentImage(...args) { return _mobileVoiceRuntimeInvoke('_stageMobileRealtimeAgentImage', args); }
export function _flushMobileRealtimeAgentPendingImages(...args) { return _mobileVoiceRuntimeInvoke('_flushMobileRealtimeAgentPendingImages', args); }
export function _awaitMobileRealtimeCameraOperation(...args) { return _mobileVoiceRuntimeInvoke('_awaitMobileRealtimeCameraOperation', args); }
export function _stopMobileRealtimeLiveCameraVision(...args) { return _mobileVoiceRuntimeInvoke('_stopMobileRealtimeLiveCameraVision', args); }
export function _startMobileRealtimeLiveCameraVision(...args) { return _mobileVoiceRuntimeInvoke('_startMobileRealtimeLiveCameraVision', args); }
export function _sendMobileRealtimeAgentCameraSnapshot(...args) { return _mobileVoiceRuntimeInvoke('_sendMobileRealtimeAgentCameraSnapshot', args); }
function _mobileRealtimeAgentPttPress(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeAgentPttPress', args); }
function _mobileRealtimeAgentPttRelease(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeAgentPttRelease', args); }
function _mobileRealtimeAgentEnableAlwaysListening(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeAgentEnableAlwaysListening', args); }
export function _mobileRealtimeAgentDisableAlwaysListening(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeAgentDisableAlwaysListening', args); }
export function _ttsSpeak(...args) { return _mobileVoiceRuntimeInvoke('_ttsSpeak', args); }
export function _ttsStop(...args) { return _mobileVoiceRuntimeInvoke('_ttsStop', args); }
export function _deliverSubagentVoiceReplyOnce(...args) { return _mobileVoiceRuntimeInvoke('_deliverSubagentVoiceReplyOnce', args); }
function _captureVoicePlaybackInterrupt(...args) { return _mobileVoiceRuntimeInvoke('_captureVoicePlaybackInterrupt', args); }
function _consumeVoicePlaybackInterruptContext(...args) { return _mobileVoiceRuntimeInvoke('_consumeVoicePlaybackInterruptContext', args); }
function _finalizeVoiceInterruptionForTranscript(...args) { return _mobileVoiceRuntimeInvoke('_finalizeVoiceInterruptionForTranscript', args); }
export function _persistMobileThreadSnapshot(...args) { return _mobileVoiceRuntimeInvoke('_persistMobileThreadSnapshot', args); }
function _setMobileSteerContinuationTurn(...args) { return _mobileVoiceRuntimeInvoke('_setMobileSteerContinuationTurn', args); }
// Always use the relinking resolver here. The lazily loaded voice runtime has a
// one-line version (`turn._steerContinuationTurn || turn`) that wins once it is
// loaded, so after a reconcile swapped thread rows the stream kept writing into
// the frozen pre-steer trace and the "Response after steer" bubble sat on "..."
// until the app was reopened.
export function _mobileStreamTargetTurn(...args) { return _mobileVoiceRuntimeFallback('_mobileStreamTargetTurn', args); }
export function _findMobileRecoverableAssistantTurn(...args) { return _mobileVoiceRuntimeInvoke('_findMobileRecoverableAssistantTurn', args); }
export function _applyVoiceInterruptionToMobileChat(...args) { return _mobileVoiceRuntimeInvoke('_applyVoiceInterruptionToMobileChat', args); }
function _trySubmitVoiceAsLiveSteer(...args) { return _mobileVoiceRuntimeInvoke('_trySubmitVoiceAsLiveSteer', args); }
function _prepareVoiceAgentHandoff(...args) { return _mobileVoiceRuntimeInvoke('_prepareVoiceAgentHandoff', args); }
function _startVoiceAgentNarrationLoop(...args) { return _mobileVoiceRuntimeInvoke('_startVoiceAgentNarrationLoop', args); }
function _makeRecognizer(...args) { return _mobileVoiceRuntimeInvoke('_makeRecognizer', args); }
function _canUseBrowserRecognition(...args) { return _mobileVoiceRuntimeInvoke('_canUseBrowserRecognition', args); }
function _voiceShortSessionLabel(...args) { return _mobileVoiceRuntimeInvoke('_voiceShortSessionLabel', args); }
function _voiceTargetLabel(...args) { return _mobileVoiceRuntimeInvoke('_voiceTargetLabel', args); }
function _voiceMainAgentSvg(...args) { return _mobileVoiceRuntimeInvoke('_voiceMainAgentSvg', args); }
function _renderVoiceAgentTargetPickerHtml(...args) { return _mobileVoiceRuntimeInvoke('_renderVoiceAgentTargetPickerHtml', args); }
function _mobileRealtimeVoiceOptions(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeVoiceOptions', args); }
function _mobileRealtimeVoice(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeVoice', args); }
function _voicePresetForProviders(...args) { return _mobileVoiceRuntimeInvoke('_voicePresetForProviders', args); }
function _inputProviderForMode(...args) { return _mobileVoiceRuntimeInvoke('_inputProviderForMode', args); }
export function _outputProviderForMode(...args) { return _mobileVoiceRuntimeInvoke('_outputProviderForMode', args); }
function _loadVoiceSettings(...args) { return _mobileVoiceRuntimeInvoke('_loadVoiceSettings', args); }
function _saveVoiceSettings(...args) { return _mobileVoiceRuntimeInvoke('_saveVoiceSettings', args); }
export function _mobileRealtimeProviderLabel(...args) { return _mobileVoiceRuntimeInvoke('_mobileRealtimeProviderLabel', args); }
function _isMobileCodexV3RealtimeConnection(...args) { return _mobileVoiceRuntimeInvoke('_isMobileCodexV3RealtimeConnection', args); }
function _restartMobileRealtimeAgentForSettings(...args) { return _mobileVoiceRuntimeInvoke('_restartMobileRealtimeAgentForSettings', args); }
function _isMobileRealtimeBootstrapSupersededError(...args) { return _mobileVoiceRuntimeInvoke('_isMobileRealtimeBootstrapSupersededError', args); }
export function _applyVoiceSettingsLive(...args) { return _mobileVoiceRuntimeInvoke('_applyVoiceSettingsLive', args); }
function _applyMobileVoiceProviderDefaults(...args) { return _mobileVoiceRuntimeInvoke('_applyMobileVoiceProviderDefaults', args); }
function _normalizeMobileWakePhrase(...args) { return _mobileVoiceRuntimeInvoke('_normalizeMobileWakePhrase', args); }
function _cleanMobileWakePhrase(...args) { return _mobileVoiceRuntimeInvoke('_cleanMobileWakePhrase', args); }
function _parseMobileWakePhraseSettingCommand(...args) { return _mobileVoiceRuntimeInvoke('_parseMobileWakePhraseSettingCommand', args); }
function _isMobileQuietModeCommand(...args) { return _mobileVoiceRuntimeInvoke('_isMobileQuietModeCommand', args); }
function _isMobileWakeUnlockCommand(...args) { return _mobileVoiceRuntimeInvoke('_isMobileWakeUnlockCommand', args); }
function _prewarmMobileVoiceWorkerContext(...args) { return _mobileVoiceRuntimeInvoke('_prewarmMobileVoiceWorkerContext', args); }
function _prewarmMobileCodexRealtimeBridge(...args) { return _mobileVoiceRuntimeInvoke('_prewarmMobileCodexRealtimeBridge', args); }
function _voiceRoomParticipantKey(...args) { return _mobileVoiceRuntimeInvoke('_voiceRoomParticipantKey', args); }
function _voiceRoomParticipantLabel(...args) { return _mobileVoiceRuntimeInvoke('_voiceRoomParticipantLabel', args); }
function _voiceMainRoomParticipant(...args) { return _mobileVoiceRuntimeInvoke('_voiceMainRoomParticipant', args); }
function _voiceSubagentRoomParticipant(...args) { return _mobileVoiceRuntimeInvoke('_voiceSubagentRoomParticipant', args); }
export function _normalizeVoiceRoomState(...args) { return _mobileVoiceRuntimeInvoke('_normalizeVoiceRoomState', args); }
export function _loadVoiceRoomState(...args) { return _mobileVoiceRuntimeInvoke('_loadVoiceRoomState', args); }
export function _saveVoiceRoomState(...args) { return _mobileVoiceRuntimeInvoke('_saveVoiceRoomState', args); }
function _isVoiceRoomEnabled(...args) { return _mobileVoiceRuntimeInvoke('_isVoiceRoomEnabled', args); }
function _voiceRoomActiveParticipant(...args) { return _mobileVoiceRuntimeInvoke('_voiceRoomActiveParticipant', args); }
function _voiceRoomCurrentTargetKey(...args) { return _mobileVoiceRuntimeInvoke('_voiceRoomCurrentTargetKey', args); }
export function _exitMobileVoiceRoomForFreshChat(...args) { return _mobileVoiceRuntimeInvoke('_exitMobileVoiceRoomForFreshChat', args); }
function _resolveDurableMobileVoiceRoom(...args) { return _mobileVoiceRuntimeInvoke('_resolveDurableMobileVoiceRoom', args); }
export function _loadDurableMobileVoiceRoom(...args) { return _mobileVoiceRuntimeInvoke('_loadDurableMobileVoiceRoom', args); }
function _voiceRoomSetFocus(...args) { return _mobileVoiceRuntimeInvoke('_voiceRoomSetFocus', args); }
function _applyMobileVoiceTarget(...args) { return _mobileVoiceRuntimeInvoke('_applyMobileVoiceTarget', args); }
function _clearMobileCodexVoiceRoomWarmPool(...args) { return _mobileVoiceRuntimeInvoke('_clearMobileCodexVoiceRoomWarmPool', args); }
function _scheduleMobileCodexVoiceRoomPrewarm(...args) { return _mobileVoiceRuntimeInvoke('_scheduleMobileCodexVoiceRoomPrewarm', args); }
function _handoffMobileCodexVoiceRoomTarget(...args) { return _mobileVoiceRuntimeInvoke('_handoffMobileCodexVoiceRoomTarget', args); }
function _routeMobileVoiceRoomTranscript(...args) { return _mobileVoiceRuntimeInvoke('_routeMobileVoiceRoomTranscript', args); }
export function _requestMobileVoiceMicFromGesture(...args) { return _mobileVoiceRuntimeInvoke('_requestMobileVoiceMicFromGesture', args); }
function _voiceSetStatus(...args) { return _mobileVoiceRuntimeInvoke('_voiceSetStatus', args); }
function _voiceStatusPreviewText(...args) { return _mobileVoiceRuntimeInvoke('_voiceStatusPreviewText', args); }
function _voiceSetStatusTone(...args) { return _mobileVoiceRuntimeInvoke('_voiceSetStatusTone', args); }
function _promoteMobileRealtimeUserDraft(...args) { return _mobileVoiceRuntimeInvoke('_promoteMobileRealtimeUserDraft', args); }
function _voiceShowRealtimeUserTranscript(...args) { return _mobileVoiceRuntimeInvoke('_voiceShowRealtimeUserTranscript', args); }
function _voiceShowRealtimeAgentMessage(...args) { return _mobileVoiceRuntimeInvoke('_voiceShowRealtimeAgentMessage', args); }
function _appendMobileRealtimeTranscriptDelta(...args) { return _mobileVoiceRuntimeInvoke('_appendMobileRealtimeTranscriptDelta', args); }
function _mobileVoiceToolKey(...args) { return _mobileVoiceRuntimeInvoke('_mobileVoiceToolKey', args); }
function _mobileVoiceToolsAreActive(...args) { return _mobileVoiceRuntimeInvoke('_mobileVoiceToolsAreActive', args); }
function _setMobileVoiceToolActive(...args) { return _mobileVoiceRuntimeInvoke('_setMobileVoiceToolActive', args); }
export function _setOrbState(...args) { return _mobileVoiceRuntimeInvoke('_setOrbState', args); }
export function _mobileMediaKey(...args) { return _mobileVoiceRuntimeInvoke('_mobileMediaKey', args); }
function _diffMobileMedia(...args) { return _mobileVoiceRuntimeInvoke('_diffMobileMedia', args); }
function _visionEventToMobileMedia(...args) { return _mobileVoiceRuntimeInvoke('_visionEventToMobileMedia', args); }
export function _installMobileCameraPinchZoom(...args) { return _mobileVoiceRuntimeInvoke('_installMobileCameraPinchZoom', args); }
function _detectProvider(...args) { return _mobileVoiceRuntimeInvoke('_detectProvider', args); }
function _serverVoiceFallback(...args) { return _mobileVoiceRuntimeInvoke('_serverVoiceFallback', args); }
function _isRealtimeConnected(...args) { return _mobileVoiceRuntimeInvoke('_isRealtimeConnected', args); }
function _loadServerVoiceCatalog(...args) { return _mobileVoiceRuntimeInvoke('_loadServerVoiceCatalog', args); }
export function _cleanVoiceSpeechText(...args) { return _mobileVoiceRuntimeInvoke('_cleanVoiceSpeechText', args); }
export function _normalizeVoiceEchoText(...args) { return _mobileVoiceRuntimeInvoke('_normalizeVoiceEchoText', args); }
function _isLikelyMobileVoiceSelfEcho(...args) { return _mobileVoiceRuntimeInvoke('_isLikelyMobileVoiceSelfEcho', args); }
function _voiceSpokenMilestone(...args) { return _mobileVoiceRuntimeInvoke('_voiceSpokenMilestone', args); }
function _speakVoiceMilestone(...args) { return _mobileVoiceRuntimeInvoke('_speakVoiceMilestone', args); }
function _voiceLiveToolStatus(...args) { return _mobileVoiceRuntimeInvoke('_voiceLiveToolStatus', args); }
function _speakVoiceLiveStatus(...args) { return _mobileVoiceRuntimeInvoke('_speakVoiceLiveStatus', args); }
function _appendMobileCodexBridgeRealtimeSpeech(...args) { return _mobileVoiceRuntimeInvoke('_appendMobileCodexBridgeRealtimeSpeech', args); }
function _speakMobileRealtimeAgentMilestone(...args) { return _mobileVoiceRuntimeInvoke('_speakMobileRealtimeAgentMilestone', args); }
function _blobToBase64(...args) { return _mobileVoiceRuntimeInvoke('_blobToBase64', args); }
export function _isIosSafariBrowser(...args) { return _mobileVoiceRuntimeInvoke('_isIosSafariBrowser', args); }
function _getRecorderMimeType(...args) { return _mobileVoiceRuntimeInvoke('_getRecorderMimeType', args); }
function _audioExtensionForMimeType(...args) { return _mobileVoiceRuntimeInvoke('_audioExtensionForMimeType', args); }
export function _voiceDebug(...args) { return _mobileVoiceRuntimeInvoke('_voiceDebug', args); }
function _waitForLocalRealtimeOfferSdp(...args) { return _mobileVoiceRuntimeInvoke('_waitForLocalRealtimeOfferSdp', args); }
function _exchangeRealtimeSdpViaGateway(...args) { return _mobileVoiceRuntimeInvoke('_exchangeRealtimeSdpViaGateway', args); }
export function _unlockVoiceAudio(...args) { return _mobileVoiceRuntimeInvoke('_unlockVoiceAudio', args); }
function _closeRealtimeSpeechConnection(...args) { return _mobileVoiceRuntimeInvoke('_closeRealtimeSpeechConnection', args); }
// The orb is shared by the inline voice composer and the standalone Voice
// page. The standalone version adds a particle canvas above this SVG so the
// sphere can feel dimensional without making the button itself heavy.

let mobileVoicePageFeaturePromise = null;

export function loadMobileVoicePageFeature() {
  if (!mobileVoicePageFeaturePromise) {
    mobileVoicePageFeaturePromise = import('../../mobile-voice-page.js').catch((error) => {
      mobileVoicePageFeaturePromise = null;
      throw error;
    });
  }
  return mobileVoicePageFeaturePromise;
}

export const mobileVoicePageContext = Object.freeze(Object.defineProperties({}, {
  "ICONS": { enumerable: true, get: () => ICONS },
  "MOBILE_CHAT_SESSION_ID": { enumerable: true, get: () => MOBILE_CHAT_SESSION_ID },
  "PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE": { enumerable: true, get: () => PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE },
  "VOICE_PREVIEW_DRAG_START_PX": { enumerable: true, get: () => VOICE_PREVIEW_DRAG_START_PX },
  "__pmChat": { enumerable: true, get: () => __pmChat },
  "__pmRealtimeAgent": { enumerable: true, get: () => __pmRealtimeAgent },
  "__pmVoice": { enumerable: true, get: () => __pmVoice },
  "appendMobileVoiceRoomTranscript": { enumerable: true, get: () => appendMobileVoiceRoomTranscript },
  "_appendMobileLiveTrace": { enumerable: true, get: () => _appendMobileLiveTrace },
  "_appendMobilePrimaryWorkerProcess": { enumerable: true, get: () => _appendMobilePrimaryWorkerProcess },
  "_appendMobileProcess": { enumerable: true, get: () => _appendMobileProcess },
  "_appendMobileUserProcess": { enumerable: true, get: () => _appendMobileUserProcess },
  "_applyMobileAgentStreamEvent": { enumerable: true, get: () => _applyMobileAgentStreamEvent },
  "_applyMobileToolActivity": { enumerable: true, get: () => _applyMobileToolActivity },
  "_clearMobileActiveRun": { enumerable: true, get: () => _clearMobileActiveRun },
  "_collectMediaFromToolEvent": { enumerable: true, get: () => _collectMediaFromToolEvent },
  "_collectMessageMedia": { enumerable: true, get: () => _collectMessageMedia },
  "_deliveryNotificationToMobileMedia": { enumerable: true, get: () => _deliveryNotificationToMobileMedia },
  "_drawAgentSVG": { enumerable: true, get: () => _drawAgentSVG },
  "_ensureDurableMobileVoiceSession": { enumerable: true, get: () => _ensureDurableMobileVoiceSession },
  "_findLatestAssistantTurn": { enumerable: true, get: () => _findLatestAssistantTurn },
  "_flushMobilePendingThinkingBurst": { enumerable: true, get: () => _flushMobilePendingThinkingBurst },
  "_formatBytes": { enumerable: true, get: () => _formatBytes },
  "_handleMobileCleanThought": { enumerable: true, get: () => _handleMobileCleanThought },
  "_handleMobileThinkingCallback": { enumerable: true, get: () => _handleMobileThinkingCallback },
  "_isMobileNewChatDraftActiveForVoice": { enumerable: true, get: () => _isMobileNewChatDraftActiveForVoice },
  "_markMobileSessionRunning": { enumerable: true, get: () => _markMobileSessionRunning },
  "_mergeMobileMediaIntoMessage": { enumerable: true, get: () => _mergeMobileMediaIntoMessage },
  "_mergeMobileSessionThreadWithLocal": { enumerable: true, get: () => _mergeMobileSessionThreadWithLocal },
  "_mobileAssistantWorkStartedAt": { enumerable: true, get: () => _mobileAssistantWorkStartedAt },
  "_mobileHistoryForServer": { enumerable: true, get: () => _mobileHistoryForServer },
  "_mapServerMessageToMobile": { enumerable: true, get: () => _mapServerMessageToMobile },
  "_mobileMediaKind": { enumerable: true, get: () => _mobileMediaKind },
  "_mobileToolLabel": { enumerable: true, get: () => _mobileToolLabel },
  "_mobileToolResultLabel": { enumerable: true, get: () => _mobileToolResultLabel },
  "_mobileWorkerStatusLabel": { enumerable: true, get: () => _mobileWorkerStatusLabel },
  "_moveMobileVisibleAnswerIntoWorkflowTrace": { enumerable: true, get: () => _moveMobileVisibleAnswerIntoWorkflowTrace },
  "_newMobileClientRequestId": { enumerable: true, get: () => _newMobileClientRequestId },
  "_normalizeMobileApproval": { enumerable: true, get: () => _normalizeMobileApproval },
  "_normalizeMobileFile": { enumerable: true, get: () => _normalizeMobileFile },
  "_normalizeMobileMediaList": { enumerable: true, get: () => _normalizeMobileMediaList },
  "_normalizeMobileVoiceWorkgroup": { enumerable: true, get: () => _normalizeMobileVoiceWorkgroup },
  "_notifyMobileChatVoiceUpdate": { enumerable: true, get: () => _notifyMobileChatVoiceUpdate },
  "_notifyMobileVoiceAgentConnection": { enumerable: true, get: () => _notifyMobileVoiceAgentConnection },
  "_markMobileRealtimeAgentBackendReady": { enumerable: true, get: () => _markMobileRealtimeAgentBackendReady },
  // The realtime runtime destructures these from its scope. They were missing
  // from this context, so inline chat Voice threw "is not a function" when it
  // created the assistant row (no AI text in chat) and after every user
  // transcript (skipping the chat repaint/notify that follows _renderRecent).
  "_activeMobileThread": { enumerable: true, get: () => _activeMobileThread },
  "_appendVoiceAgentProcessEntriesToTurn": { enumerable: true, get: () => _appendVoiceAgentProcessEntriesToTurn },
  "_attachVoiceAgentProcessEntriesToMobileTurn": { enumerable: true, get: () => _attachVoiceAgentProcessEntriesToMobileTurn },
  "_isMobileHiddenVoiceDraftMessage": { enumerable: true, get: () => _isMobileHiddenVoiceDraftMessage },
  "_isMobileRestartContextPacketText": { enumerable: true, get: () => _isMobileRestartContextPacketText },
  "_mobileMessageCopyText": { enumerable: true, get: () => _mobileMessageCopyText },
  "mobileMarkdownToPlainText": { enumerable: true, get: () => mobileMarkdownToPlainText },
  "withoutFollowups": { enumerable: true, get: () => withoutFollowups },
  "_mobileVoiceSettingsFromAgentProfile": { enumerable: true, get: () => _mobileVoiceSettingsFromAgentProfile },
  "_normalizeVoiceAgentProcessEntry": { enumerable: true, get: () => _normalizeVoiceAgentProcessEntry },
  "_takePendingVoiceAgentProcessEntries": { enumerable: true, get: () => _takePendingVoiceAgentProcessEntries },
  // Voice-page-local UI hooks. Inline chat Voice has no Voice page, so route to
  // the page's registered hooks when present and otherwise no-op.
  "_renderRecent": { enumerable: true, get: () => (...args) => { try { return __pmVoice.renderRecent?.(...args); } catch {} } },
  "_setStatus": { enumerable: true, get: () => (...args) => { try { return __pmVoice.setStatus?.(...args); } catch {} } },
  "_setReadyVoiceState": { enumerable: true, get: () => (...args) => { try { return __pmVoice.setReadyVoiceState?.(...args); } catch {} } },
  "_nowTime": { enumerable: true, get: () => _nowTime },
  "_pmApprovalCanSave": { enumerable: true, get: () => _pmApprovalCanSave },
  "_pmApprovalTechnicalText": { enumerable: true, get: () => _pmApprovalTechnicalText },
  "_pmHasProcessRun": { enumerable: true, get: () => _pmHasProcessRun },
  "_pmHumanApproval": { enumerable: true, get: () => _pmHumanApproval },
  "_pmIsCommandApproval": { enumerable: true, get: () => _pmIsCommandApproval },
  "_pmLoadApprovalProcessRun": { enumerable: true, get: () => _pmLoadApprovalProcessRun },
  "_readMobileActiveRun": { enumerable: true, get: () => _readMobileActiveRun },
  "_recordMobileChatError": { enumerable: true, get: () => _recordMobileChatError },
  "_rebindMobileCodexBridgeOwnerSession": { enumerable: true, get: () => _rebindMobileCodexBridgeOwnerSession },
  "_rememberMobileActiveRun": { enumerable: true, get: () => _rememberMobileActiveRun },
  "_rememberMobileLastChatSession": { enumerable: true, get: () => _rememberMobileLastChatSession },
  "_renderAgentVoicePicker": { enumerable: true, get: () => _renderAgentVoicePicker },
  "_renderMobileMediaGallery": { enumerable: true, get: () => _renderMobileMediaGallery },
  "_renderMobileChatSessionNow": { enumerable: true, get: () => _renderMobileChatSessionNow },
  "_renderMobileRichArtifacts": { enumerable: true, get: () => _renderMobileRichArtifacts },
  "_restoreMobileVoiceWorkgroupsForSession": { enumerable: true, get: () => _restoreMobileVoiceWorkgroupsForSession },
  "_restoreTemporaryMobileSubagentVoiceProfile": { enumerable: true, get: () => _restoreTemporaryMobileSubagentVoiceProfile },
  "_safeJsonPreview": { enumerable: true, get: () => _safeJsonPreview },
  "_setTemporaryMobileSubagentVoiceProfile": { enumerable: true, get: () => _setTemporaryMobileSubagentVoiceProfile },
  "_startMobileNewVoiceDraft": { enumerable: true, get: () => _startMobileNewVoiceDraft },
  "_updateMobilePrimaryWorkgroupLink": { enumerable: true, get: () => _updateMobilePrimaryWorkgroupLink },
  "_uploadMobileChatAttachments": { enumerable: true, get: () => _uploadMobileChatAttachments },
  "_upsertMobileVoiceWorkgroup": { enumerable: true, get: () => _upsertMobileVoiceWorkgroup },
  "_voiceAgentProcessEntriesFromResult": { enumerable: true, get: () => _voiceAgentProcessEntriesFromResult },
  "_wireMobileMediaCards": { enumerable: true, get: () => _wireMobileMediaCards },
  "_wireMobileProcessRunActions": { enumerable: true, get: () => _wireMobileProcessRunActions },
  "agentVoicePickerHydrate": { enumerable: true, get: () => agentVoicePickerHydrate },
  "approveMobileApproval": { enumerable: true, get: () => approveMobileApproval },
  "attachMobileButtonHaptic": { enumerable: true, get: () => attachMobileButtonHaptic },
  "attachMobileHapticGestureSurface": { enumerable: true, get: () => attachMobileHapticGestureSurface },
  "bindMobileSessionTarget": { enumerable: true, get: () => bindMobileSessionTarget },
  "buildMobileGatewayWsUrl": { enumerable: true, get: () => buildMobileGatewayWsUrl },
  "createVoiceInterruptionEvent": { enumerable: true, get: () => createVoiceInterruptionEvent },
  "denyMobileApproval": { enumerable: true, get: () => denyMobileApproval },
  "escapeHtml": { enumerable: true, get: () => escapeHtml },
  "getVoicePreviewDragStyle": { enumerable: true, get: () => getVoicePreviewDragStyle },
  "getVoicePreviewGestureOutcome": { enumerable: true, get: () => getVoicePreviewGestureOutcome },
  "getDeviceToken": { enumerable: true, get: () => getDeviceToken },
  "invalidateMobileDrawerSessions": { enumerable: true, get: () => invalidateMobileDrawerSessions },
  "isCurrentGateway": { enumerable: true, get: () => isCurrentGateway },
  "loadMobileApprovals": { enumerable: true, get: () => loadMobileApprovals },
  "loadMobileChatSession": { enumerable: true, get: () => loadMobileChatSession },
  "loadMobileChatRunStatus": { enumerable: true, get: () => loadMobileChatRunStatus },
  "loadMobileSubagentDetail": { enumerable: true, get: () => loadMobileSubagentDetail },
  "loadMobileSubagents": { enumerable: true, get: () => loadMobileSubagents },
  "loadVoiceStatus": { enumerable: true, get: () => loadVoiceStatus },
  "mobileChatRuntimeAdapter": { enumerable: true, get: () => mobileChatRuntimeAdapter },
  "mobileGatewayFetch": { enumerable: true, get: () => mobileGatewayFetch },
  "mobileGatewayTextFetch": { enumerable: true, get: () => mobileGatewayTextFetch },
  "updateMobileChatSessionHistory": { enumerable: true, get: () => updateMobileChatSessionHistory },
  "mountThinkingOrbWhenReady": { enumerable: true, get: () => mountThinkingOrbWhenReady },
  "notifyMobileModelChanged": { enumerable: true, get: () => notifyMobileModelChanged },
  "openDrawer": { enumerable: true, get: () => openDrawer },
  "parseTargetNamespacedId": { enumerable: true, get: () => parseTargetNamespacedId },
  "pmHaptic": { enumerable: true, get: () => pmHaptic },
  "pmToast": { enumerable: true, get: () => pmToast },
  "probeGateway": { enumerable: true, get: () => probeGateway },
  "refreshMobileDrawerSessions": { enumerable: true, get: () => refreshMobileDrawerSessions },
  "registerAgentVoicePickerOnSaved": { enumerable: true, get: () => registerAgentVoicePickerOnSaved },
  "renderMobileHeader": { enumerable: true, get: () => renderMobileHeader },
  "resolveMobileSessionGateway": { enumerable: true, get: () => resolveMobileSessionGateway },
  "resolveMobileVoiceRoom": { enumerable: true, get: () => resolveMobileVoiceRoom },
  "setMobileActiveGatewayTarget": { enumerable: true, get: () => setMobileActiveGatewayTarget },
  "stopMobileMainChat": { enumerable: true, get: () => stopMobileMainChat },
  "streamChat": { enumerable: true, get: () => streamChat },
  "streamVoiceAgentInputMobile": { enumerable: true, get: () => streamVoiceAgentInputMobile },
  "streamSubagentChat": { enumerable: true, get: () => streamSubagentChat },
  "transcribeVoiceAudio": { enumerable: true, get: () => transcribeVoiceAudio },
  "window": { enumerable: true, get: () => window },
  "wireHeaderActions": { enumerable: true, get: () => wireHeaderActions },
  "wsEventBus": { enumerable: true, get: () => wsEventBus },
}));
function loadMobileVoiceRuntime() {
  const existing = _mobileVoiceRuntimeGlobal();
  if (existing) {
    mobileVoiceRuntime = existing;
    return Promise.resolve(existing);
  }
  if (!mobileVoiceRuntimePromise) {
    mobileVoiceRuntimePromise = import('../../mobile-voice-runtime.js')
      .then(({ createMobileVoiceRuntime }) => {
        mobileVoiceRuntime = createMobileVoiceRuntime(mobileVoicePageContext);
        return mobileVoiceRuntime;
      })
      .catch((error) => {
        mobileVoiceRuntimePromise = null;
        throw error;
      });
  }
  return mobileVoiceRuntimePromise;
}
