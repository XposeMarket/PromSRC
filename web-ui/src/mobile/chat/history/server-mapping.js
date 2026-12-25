// Convert messages between gateway history and mobile rows.
import { formatMobileChatTime as _formatChatTime } from '../../mobile-format.js';
import { updateMobileChatSessionHistory } from '../../mobile-api.js';
import { isManualCompactRowPersistable } from '../../../features/chat/core/manual-compact.js';
import { __pmChat, _activeMobileThread } from '../state.js';
import { _saveMobileThreadCache } from '../thread-cache.js';
import { _cloneMobileMessageForBranch } from './prompt-variants.js';
import { _mobileMessageCopyText } from '../messages/markdown.js';
import { _isMobileChatSteerWorkflowGroup } from '../steer.js';
import { _mergeMobileAssistantTurnDetails, _mobileAssistantHasVisibleAnswer } from './merge.js';
import { _normalizeMobileProcessEntry, _normalizeMobileRecoveredTraceEntry } from '../trace/process-entries.js';
import { _mobileDurableReasoningEntries } from '../trace/live-trace.js';
import { _dedupeMobileMediaList, _mobileMediaPath, _normalizeMobileMediaList } from '../messages/media.js';
import { _normalizeMobileVoiceWorkgroup } from '../worker-deck.js';
import { _pmNormalizeSelectedComposerSkillRefs } from '../composer/skill-picker.js';

function _serverRoleToMobileRole(role) {
  return String(role || '').toLowerCase() === 'user' ? 'user' : 'ai';
}

function _mobileRoleToServerRole(role) {
  return String(role || '').toLowerCase() === 'user' ? 'user' : 'assistant';
}

export function _isMobileRestartContextPacketText(value) {
  return /^Restart Context Packet\b/i.test(String(value || '').trim());
}

export function _isMobileGatewayRestartCheckpointMessage(msg) {
  if (!msg || (msg.role !== 'ai' && msg.role !== 'assistant')) return false;
  const messageKind = String(msg.messageKind || '').trim().toLowerCase();
  if (messageKind === 'restart_checkpoint') return true;
  return /^\[(?:Hot restart checkpoint: planned by this chat|Interrupted by gateway restart)\]/i.test(_mobileMessageCopyText(msg));
}

export function _isMobileGatewayRestartTerminalMessage(msg) {
  if (!msg || (msg.role !== 'ai' && msg.role !== 'assistant')) return false;
  if (msg._pmGatewayRestartTerminal === true) return true;
  const messageKind = String(msg.messageKind || '').trim().toLowerCase();
  if (messageKind === 'restart_status') return true;
  const text = _mobileMessageCopyText(msg);
  return /^(?:Restarted\. Prometheus is back online\.|Gateway restart completed successfully\.)/i.test(text);
}

export function _mobileHistoryHasGatewayRestartContinuity(history = [], startedAt = 0) {
  const boundary = Number(startedAt || 0) > 0 ? Number(startedAt) - 120_000 : 0;
  return (Array.isArray(history) ? history : []).some((message) => {
    if (!_isMobileGatewayRestartCheckpointMessage(message)
      && !_isMobileGatewayRestartTerminalMessage(message)) return false;
    if (!boundary) return true;
    const timestamp = Number(
      message?.timestamp
      || message?.workEndedAt
      || message?.createdAt
      || 0,
    ) || 0;
    return !timestamp || timestamp >= boundary;
  });
}

export function _stripMobileInternalUploadContext(value) {
  return String(value || '').replace(/\n\n\[UPLOADED FILES\][\s\S]*$/i, '').trim();
}

function _isMobileInternalServerMessage(m) {
  const text = String(m?.content || m?.body?.text || '').trim();
  const label = String(m?.channelLabel || m?.channel || m?.source || m?.body?.source || '').toLowerCase();
  return m?.sideChatBoundary === true
    || label === 'internal_watch'
    || /^\[Internal watch\b/i.test(text)
    || (_isMobileRestartContextPacketText(m?.content) && !Array.isArray(m?.fileChanges?.files));
}

export function _mapServerHistoryToMobile(history) {
  const mapped = (Array.isArray(history) ? history : [])
    .filter((msg) => !_isMobileInternalServerMessage(msg))
    .map((msg, index) => _mapServerMessageToMobile(msg, index))
    .filter(Boolean);
  const visible = mapped.filter((message) => !_isMobileGatewayRestartCheckpointMessage(message));
  // Checkpoints are transport boundaries, not turns. Fold their durable trace
  // into the resumed assistant when present, or the immediately preceding
  // assistant while the replacement turn has not reached history yet.
  mapped.forEach((checkpoint, index) => {
    if (!_isMobileGatewayRestartCheckpointMessage(checkpoint)) return;
    const checkpointAt = Number(checkpoint.timestamp || 0) || 0;
    const checkpointRequest = String(checkpoint._clientRequestId || '').trim();
    let target = null;
    for (let next = index + 1; next < mapped.length; next += 1) {
      const candidate = mapped[next];
      if (candidate?.role === 'user') break;
      if (_isMobileGatewayRestartCheckpointMessage(candidate)) continue;
      if (candidate?.role !== 'ai') break;
      const candidateAt = Number(candidate.timestamp || 0) || 0;
      if (checkpointAt && candidateAt
        && (candidateAt < checkpointAt || candidateAt - checkpointAt > 10 * 60_000)) break;
      const candidateRequest = String(candidate._clientRequestId || '').trim();
      if (checkpointRequest && candidateRequest && candidateRequest !== checkpointRequest) break;
      target = candidate;
      break;
    }
    if (!target) {
      for (let previous = index - 1; previous >= 0; previous -= 1) {
        const candidate = mapped[previous];
        if (candidate?.role === 'user') break;
        if (_isMobileGatewayRestartCheckpointMessage(candidate)) continue;
        if (candidate?.role !== 'ai') break;
        const candidateRequest = String(candidate._clientRequestId || '').trim();
        if (checkpointRequest && candidateRequest && candidateRequest !== checkpointRequest) break;
        target = candidate;
        break;
      }
    }
    if (target) _mergeMobileAssistantTurnDetails(target, checkpoint, { preserveTargetText: true });
  });
  for (let index = 0; index < visible.length; index += 1) {
    const message = visible[index];
    if (!message) continue;
    const text = String(message?.body?.text || message?.content || '').trim();
    const entries = Array.isArray(message?.processEntries) ? message.processEntries : [];
    const recoveredTraceEntries = Array.isArray(message?.liveTraceEntries) && message.liveTraceEntries.length
      ? message.liveTraceEntries
      : entries;
    const hasRestartTool = entries.some((entry) => /prom_apply_dev_changes|gateway_restart/i.test(String(entry?.toolName || entry?.extra?.toolName || entry?.content || '')));
    const longGoalTrace = entries.length >= 20 || Number(message?.workDurationMs || 0) >= 30_000;
    if (!/^Started main-chat goal mode\b/i.test(text) || (!hasRestartTool && !longGoalTrace)) continue;
    message.messageKind = 'goal_command_ack';
    message.processEntries = [];
    message.liveTraceEntries = undefined;
    message.workStartedAt = undefined;
    message.workEndedAt = undefined;
    message.workDurationMs = undefined;
    visible.splice(index + 1, 0, {
      role: 'ai',
      messageKind: 'goal_restart_checkpoint',
      activeRunKind: 'main_chat_goal',
      agentRuntimeKind: 'main_chat_goal',
      timestamp: Number(message.timestamp || Date.now()) + 1,
      time: message.time || '',
      body: { sender: 'Prometheus', text: 'Recovered goal activity from before the gateway restart.' },
      content: 'Recovered goal activity from before the gateway restart.',
      processEntries: _mobileDurableReasoningEntries(entries),
      liveTraceEntries: _mobileDurableReasoningEntries(recoveredTraceEntries.map(_normalizeMobileRecoveredTraceEntry).filter(Boolean)),
      streaming: false,
    });
    index += 1;
  }
  return visible;
}

export function _mapServerMessageToMobile(m, index = -1) {
  if (_isMobileInternalServerMessage(m)) return null;
  const serverLabel = String(m?.channelLabel || m?.channel || m?.source || '').trim().toLowerCase();
  const storedContent = String(m?.content || '');
  const isLegacyGoalRuntimePrompt = serverLabel === 'goal'
    && String(m?.role || '').toLowerCase() === 'user'
    && /^\s*\[Continuing toward active main-chat goal\]/i.test(storedContent);
  const legacyGoalRestart = isLegacyGoalRuntimePrompt
    && /Restart recovery checkpoint:|Interrupted by (?:prom_apply_dev_changes|gateway_restart|build_deploy)/i.test(storedContent);
  const role = isLegacyGoalRuntimePrompt ? 'ai' : _serverRoleToMobileRole(m?.role);
  const rawContent = isLegacyGoalRuntimePrompt
    ? (legacyGoalRestart ? 'Gateway restarted. Goal continuing.' : 'Goal continuing.')
    : storedContent;
  const content = role === 'user'
    ? _stripMobileInternalUploadContext(rawContent)
    // Trace-only rows (steer before-rows) were stored with this placeholder.
    : (/^\[Internal tool observation omitted\.\]$/.test(rawContent.trim()) ? '' : rawContent);
  const attachmentPreviews = Array.isArray(m?.attachmentPreviews) ? m.attachmentPreviews : [];
  return {
    role,
    messageId: String(m?.messageId || '').trim() || undefined,
    messageKind: isLegacyGoalRuntimePrompt
      ? (legacyGoalRestart ? 'goal_restart_notice' : 'goal_continuation_notice')
      : (String(m?.messageKind || '').trim() || undefined),
    compactStatus: String(m?.compactStatus || '').trim() || undefined,
    activeRunKind: String(m?.activeRunKind || '').trim() || undefined,
    agentRuntimeKind: String(m?.activeRunKind || '').trim() || undefined,
    goalId: String(m?.goalId || '').trim() || undefined,
    goalTurnNumber: Number.isFinite(Number(m?.goalTurnNumber)) ? Number(m.goalTurnNumber) : undefined,
    goalIterationNumber: Number.isFinite(Number(m?.goalIterationNumber)) ? Number(m.goalIterationNumber) : undefined,
    goalTurnId: String(m?.goalTurnId || '').trim() || undefined,
    _clientRequestId: String(m?._clientRequestId || m?.clientRequestId || '').trim() || undefined,
    // The gateway writes its own final answer with `clientRequestId`; rows the
    // phone synced back mid-turn carry `_clientRequestId`. The server-authored
    // final is the canonical copy of a turn (text + file changes), even when a
    // phone-synced partial copy has a longer trace.
    // `role` is already mapped to the mobile vocabulary ('ai'), not 'assistant'.
    _pmServerAuthoredFinal: role === 'ai'
      && !String(m?._clientRequestId || '').trim()
      && !!String(m?.clientRequestId || '').trim()
      ? true
      : undefined,
    sourceIndex: Number.isFinite(Number(index)) ? Number(index) : -1,
    timestamp: Number(m?.timestamp || Date.now()) || Date.now(),
    workStartedAt: Number(m?.workStartedAt || 0) || undefined,
    workEndedAt: Number(m?.workEndedAt || 0) || undefined,
    workDurationMs: Number.isFinite(Number(m?.workDurationMs)) ? Number(m.workDurationMs) : undefined,
    // Server-marked rows with no real work (e.g. messages mirrored from an OpenAI dot).
    suppressWorkTimer: m?.suppressWorkTimer === true || undefined,
    time: m?.timestamp ? _formatChatTime(m.timestamp) : '',
    body: {
      sender: role === 'user' ? '' : 'Prometheus',
      text: content,
      attachments: attachmentPreviews,
      selectedSkillRefs: _pmNormalizeSelectedComposerSkillRefs(m?.body?.selectedSkillRefs || m?.selectedSkillRefs || m?.selectedSkills),
    },
    content,
    selectedSkillRefs: _pmNormalizeSelectedComposerSkillRefs(m?.body?.selectedSkillRefs || m?.selectedSkillRefs || m?.selectedSkills),
    attachmentPreviews,
    _promptVariants: Array.isArray(m?._promptVariants) ? m._promptVariants : undefined,
    _promptVariantActive: Number.isFinite(Number(m?._promptVariantActive)) ? Number(m._promptVariantActive) : undefined,
    generatedImages: Array.isArray(m?.generatedImages) ? m.generatedImages : [],
    generatedVideos: Array.isArray(m?.generatedVideos) ? m.generatedVideos : [],
    artifacts: Array.isArray(m?.artifacts) ? m.artifacts : [],
    // Live delivery/present_file events store normalized media in files/body.files,
    // while gateway-finalized turns may use canvasFiles. Restore every durable
    // descriptor source after a cold load instead of only canvasFiles.
    files: _dedupeMobileMediaList(_normalizeMobileMediaList([
      ...(Array.isArray(m?.canvasFiles) ? m.canvasFiles : []),
      ...(Array.isArray(m?.files) ? m.files : []),
      ...(Array.isArray(m?.body?.files) ? m.body.files : []),
    ])),
    fileChanges: m?.fileChanges && typeof m.fileChanges === 'object' ? m.fileChanges : undefined,
    productCarousel: m?.productCarousel && typeof m.productCarousel === 'object' ? m.productCarousel : undefined,
    richArtifacts: Array.isArray(m?.richArtifacts) && m.richArtifacts.length ? m.richArtifacts : undefined,
    goalCompletionReport: m?.goalCompletionReport && typeof m.goalCompletionReport === 'object' ? m.goalCompletionReport : undefined,
    voiceWorkgroup: m?.voiceWorkgroup && typeof m.voiceWorkgroup === 'object' ? _normalizeMobileVoiceWorkgroup(m.voiceWorkgroup) : undefined,
    voiceSpeaker: String(m?.voiceSpeaker || '').trim() || undefined,
    voiceTargetKey: String(m?.voiceTargetKey || '').trim() || undefined,
    questionRequest: m?.questionRequest && typeof m.questionRequest === 'object' ? m.questionRequest : undefined,
    sideChatBoundary: m?.sideChatBoundary === true,
    voiceAgentWorkerHandoff: m?.voiceAgentWorkerHandoff === true,
    source: String(m?.source || ''),
    channel: String(m?.channel || ''),
    channelLabel: String(m?.channelLabel || ''),
    origin: m?.origin && typeof m.origin === 'object' ? {
      channel: String(m.origin.channel || '').trim(),
      surface: String(m.origin.surface || '').trim() || undefined,
      device: String(m.origin.device || '').trim() || undefined,
      label: String(m.origin.label || '').trim() || undefined,
      source: String(m.origin.source || '').trim() || undefined,
    } : undefined,
    workflowGroupId: String(m?.workflowGroupId || '').trim() || undefined,
    workflowPart: String(m?.workflowPart || '').trim() || undefined,
    workflowLabel: String(m?.workflowLabel || ''),
    workflowBoundarySeq: Number.isFinite(Number(m?.workflowBoundarySeq)) ? Number(m.workflowBoundarySeq) : undefined,
    workflowStreamId: String(m?.workflowStreamId || '').trim() || undefined,
    voiceInterruptionEventId: String(m?.voiceInterruptionEventId || '').trim() || undefined,
    processEntries: Array.isArray(m?.processEntries)
      ? _mobileDurableReasoningEntries(m.processEntries.map(_normalizeMobileProcessEntry).filter(Boolean))
      : [],
    liveTraceEntries: Array.isArray(m?.liveTraceEntries) && m.liveTraceEntries.length
      ? _mobileDurableReasoningEntries(m.liveTraceEntries.map(_normalizeMobileRecoveredTraceEntry).filter(Boolean))
      : undefined,
    _pmBackgroundImageGeneration: m?._pmBackgroundImageGeneration === true || undefined,
  };
}

export function _isMobileVoiceAgentWorkerHandoff(msg) {
  const label = String(msg?.channelLabel || msg?.source || msg?.body?.source || '').toLowerCase();
  return msg?.voiceAgentWorkerHandoff === true
    || label.includes('voice agent handoff')
    || label.includes('realtime agent dispatch');
}

export function _isMobileVoiceTraceTurn(msg) {
  if (!msg || msg.role !== 'ai') return false;
  if (msg._voiceWorkerLocalTurn === true || msg._voiceWorkerLocalFinal === true) return true;
  if (msg.voiceRealtimeActive === true || msg.voiceInterruptionEventId) return true;
  const source = [
    msg.source,
    msg.channel,
    msg.channelLabel,
    msg.body?.source,
    msg.metadata?.source,
    msg.metadata?.channel,
    msg.metadata?.channelLabel,
  ].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean).join(' ');
  return /\bvoice\b/.test(source) || source.includes('voice_agent') || source.includes('realtime_agent');
}

function _normalizeMobileVoiceWorkerHandoffText(value) {
  return _stripMobileInternalUploadContext(value)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function _findMobileVoiceWorkerHandoffByText(thread, text, timestamp = 0) {
  const target = _normalizeMobileVoiceWorkerHandoffText(text);
  if (!target || !Array.isArray(thread)) return null;
  const ts = Number(timestamp || 0);
  for (let i = thread.length - 1; i >= 0; i -= 1) {
    const msg = thread[i];
    if (!msg || msg.role !== 'user' || !_isMobileVoiceAgentWorkerHandoff(msg)) continue;
    const candidate = _normalizeMobileVoiceWorkerHandoffText(_mobileMessageCopyText(msg));
    if (!candidate || candidate !== target) continue;
    const msgTs = Number(msg.timestamp || 0);
    if (ts > 0 && msgTs > 0 && Math.abs(msgTs - ts) > 120000) continue;
    return msg;
  }
  return null;
}

export function _promoteMobileVoiceWorkerHandoffMessage(target, source) {
  if (!target || !source) return target;
  const text = _mobileMessageCopyText(target);
  target.voiceAgentWorkerHandoff = true;
  target.source = String(source.source || 'realtime_agent_dispatch');
  target.channelLabel = String(source.channelLabel || 'Voice Agent handoff');
  if (!target.body || typeof target.body !== 'object') target.body = { text };
  target.body.text = String(target.body.text || text);
  target.body.source = String(source.body?.source || target.source);
  return target;
}

export function _isMobileHiddenVoiceDraftMessage(msg, index = -1) {
  const text = _mobileMessageCopyText(msg);
  const isDraftText = /^Mobile voice chat$/i.test(text)
    || (Number(index) <= 1 && /^New Chat$/i.test(text));
  return isDraftText
    && !Array.isArray(msg?.body?.attachments)
    && !Array.isArray(msg?.attachmentPreviews);
}

export function _isMobileGoalStartAcknowledgementText(value) {
  return /^(?:Started|Resumed|Revised and resumed) main-chat goal\b/i.test(String(value || '').trim());
}

function _isMobileGoalStartAcknowledgement(msg) {
  return String(msg?.messageKind || '').trim() === 'goal_command_ack'
    && _isMobileGoalStartAcknowledgementText(_mobileMessageCopyText(msg));
}

export function _isMobileHiddenTranscriptMessage(msg, index = -1) {
  return _isMobileHiddenVoiceDraftMessage(msg, index)
    || _isMobileGatewayRestartCheckpointMessage(msg)
    || _isMobileGoalStartAcknowledgement(msg);
}

function _isMobileMessagePersistable(msg) {
  if (!msg || (msg.role !== 'user' && msg.role !== 'ai')) return false;
  if (msg.role !== 'ai') return true;
  if (_isMobileChatSteerWorkflowGroup(msg.workflowGroupId)) return true;
  if (msg.streaming !== true) return true;
  const hasAnswer = _mobileAssistantHasVisibleAnswer(msg);
  const hasEnded = Number(msg.workEndedAt || 0) > 0 || Number.isFinite(Number(msg.workDurationMs));
  return hasAnswer && hasEnded;
}

export function _mobileHistoryForServer(thread = _activeMobileThread()) {
  return (Array.isArray(thread) ? thread : [])
    .filter((msg, index) => msg
      && (msg.role === 'user' || msg.role === 'ai')
      && !_isMobileHiddenVoiceDraftMessage(msg, index)
      && !_isMobileGatewayRestartCheckpointMessage(msg))
    .filter(_isMobileMessagePersistable)
    .filter((msg) => msg._voiceWorkerLocalTurn !== true && msg._voiceWorkerLocalFinal !== true)
    .filter((msg) => !_isMobileRestartContextPacketText(_mobileMessageCopyText(msg)))
    .filter((msg) => !msg._isRestartNotification)
    .filter(isManualCompactRowPersistable)
    .map((msg) => {
      const clone = _cloneMobileMessageForBranch(msg) || {};
      // Runtime-created IDs identify a transport row, not a durable turn. The
      // gateway's canonical user row shares its request ID but has no such ID.
      if (/^mobile-request:[^:]+:(?:user|assistant|ai)$/.test(String(clone.messageId || ''))) delete clone.messageId;
      const content = _mobileMessageCopyText(msg);
      const attachmentPreviews = Array.isArray(msg.attachmentPreviews)
        ? msg.attachmentPreviews.map(_sanitizeMobileAttachmentPreviewForServer)
        : (Array.isArray(msg.body?.attachments) ? msg.body.attachments.map(_sanitizeMobileAttachmentPreviewForServer) : undefined);
      const body = clone.body && typeof clone.body === 'object'
        ? {
            ...clone.body,
            text: String(clone.body.text || content),
            attachments: Array.isArray(attachmentPreviews) && attachmentPreviews.length ? attachmentPreviews : undefined,
            files: _sanitizeMobileDurableMediaList(clone.body.files),
          }
        : undefined;
      const processEntries = _mobileDurableReasoningEntries(msg.processEntries);
      const liveTraceEntries = _mobileDurableReasoningEntries(msg.liveTraceEntries);
      return {
        ...clone,
        role: _mobileRoleToServerRole(msg.role),
        clientRequestId: msg._clientRequestId || msg.clientRequestId || undefined,
        content,
        body,
        timestamp: Number(msg.timestamp) || Date.now(),
        attachmentPreviews,
        files: _sanitizeMobileDurableMediaList(clone.files),
        generatedImages: _sanitizeMobileDurableMediaList(clone.generatedImages),
        generatedVideos: _sanitizeMobileDurableMediaList(clone.generatedVideos),
        artifacts: _sanitizeMobileDurableMediaList(clone.artifacts),
        processEntries: processEntries.length ? processEntries : undefined,
        liveTraceEntries: liveTraceEntries.length ? liveTraceEntries : undefined,
      };
    })
    // A realtime Voice show_ui card can intentionally have no text bubble.
    // It is still a durable chat turn and must survive history replacement.
    .filter((msg) => msg.content.trim()
      || (Array.isArray(msg.richArtifacts) && msg.richArtifacts.length)
      || (_isMobileChatSteerWorkflowGroup(msg.workflowGroupId) && msg.role === 'assistant'))
    .map((msg, index) => ({ ...msg, sourceIndex: index }));
}

const _mobileVisualStateSyncTimers = new Map();

function _persistMobileVisualArtifactState(visualId, state) {
  const id = String(visualId || '').trim();
  const sid = String(__pmChat.activeSessionId || '').trim();
  const thread = Array.isArray(__pmChat.threads?.[sid]) ? __pmChat.threads[sid] : [];
  if (!id || !sid || !state || typeof state !== 'object') return;
  let artifact = null;
  for (const message of thread) {
    artifact = Array.isArray(message?.richArtifacts)
      ? message.richArtifacts.find((item) => item?.type === 'visual' && String(item.id || '') === id)
      : null;
    if (artifact) break;
  }
  if (!artifact) return;
  const nextState = JSON.parse(JSON.stringify(state));
  if (JSON.stringify(artifact.state || {}) === JSON.stringify(nextState)) return;
  artifact.state = nextState;
  artifact.stateUpdatedAt = Date.now();
  _saveMobileThreadCache(sid, thread);
  const prior = _mobileVisualStateSyncTimers.get(sid);
  if (prior) clearTimeout(prior);
  _mobileVisualStateSyncTimers.set(sid, setTimeout(() => {
    _mobileVisualStateSyncTimers.delete(sid);
    updateMobileChatSessionHistory(sid, _mobileHistoryForServer(thread), { originReason: 'visual_state' }).catch(() => {});
  }, 450));
}

if (typeof window !== 'undefined' && !window.__PROM_MOBILE_VISUAL_STATE_LISTENER__) {
  window.__PROM_MOBILE_VISUAL_STATE_LISTENER__ = true;
  window.addEventListener('prometheus:visual-state-change', (event) => {
    _persistMobileVisualArtifactState(event?.detail?.visualId, event?.detail?.state);
  });
}

export function _isMobileMessageCacheable(msg) {
  if (_isMobileMessagePersistable(msg)) return true;
  if (!msg || msg.role !== 'ai' || msg.streaming !== true) return false;
  return !!(
    String(msg.body?.text || msg.content || '').trim()
    || (Array.isArray(msg.processEntries) && msg.processEntries.length)
    || (Array.isArray(msg.liveTraceEntries) && msg.liveTraceEntries.length)
  );
}

function _sanitizeMobileDurableMediaList(value) {
  if (!Array.isArray(value)) return value;
  return value.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const next = { ...item };
    const durablePath = _mobileMediaPath(next);
    if (durablePath) {
      // The canvas endpoint streams this path on demand. Keeping the same image
      // as base64 in session JSON makes chat hydration unnecessarily enormous.
      delete next.dataUrl;
      delete next.base64;
      delete next.raw;
      delete next.buffer;
    }
    return next;
  });
}

export function _sanitizeMobileAttachmentPreviewForServer(attachment) {
  if (!attachment || typeof attachment !== 'object') return attachment;
  const next = { ...attachment };
  delete next.file;
  if (next.base64) {
    delete next.base64;
    next.hasInlineData = true;
  }
  const dataUrl = String(next.dataUrl || '').trim();
  if (dataUrl && dataUrl.length > 30000) {
    delete next.dataUrl;
    next.hasPreview = true;
    next.previewTruncated = true;
  }
  const hasDurablePath = !!String(next.workspacePath || next.path || next.filePath || '').trim();
  if (hasDurablePath) {
    delete next.dataUrl;
  }
  return next;
}

export function _reindexMobileThread(thread = _activeMobileThread()) {
  (Array.isArray(thread) ? thread : []).forEach((msg, index) => {
    if (msg && typeof msg === 'object') msg.sourceIndex = index;
  });
}

export function _isMobileAssistantMessage(msg) {
  return msg?.role === 'ai';
}
