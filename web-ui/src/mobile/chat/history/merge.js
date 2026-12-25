// Merge server history, local rows and recovered turns.
import { isMobileDeliveryRow } from '../../mobile-thread-order.js';
import { buildMobileVisionPreviewUrl } from '../../mobile-api.js';
import { __pmChat, _activeMobileThread, _markMobileSessionRunning } from '../state.js';
import { _mobileQuestionIsResolved } from '../questions.js';
import { _clearMobileActiveRun } from '../active-run.js';
import {
  _findMobileVoiceWorkerHandoffByText, _isMobileAssistantMessage, _isMobileGatewayRestartCheckpointMessage,
  _isMobileGatewayRestartTerminalMessage, _isMobileHiddenVoiceDraftMessage, _isMobileRestartContextPacketText,
  _isMobileVoiceAgentWorkerHandoff, _mapServerHistoryToMobile, _promoteMobileVoiceWorkerHandoffMessage,
} from './server-mapping.js';
import { _mobileMessageCopyText } from '../messages/markdown.js';
import {
  _dedupeMobileAdjacentAssistantReplies, _dedupeMobileUserTurns, _mergeMobileUserTurnDetails, _mobileMessagesRepresentSameTurn,
  _reconcileMobileThreadOrder,
} from './dedupe.js';
import { _mobileAssistantWorkStartedAt } from '../messages/work-timer.js';
import { _isMobileVoiceAgentAssistantTurn } from '../trace/process-entries.js';
import { _clearRecoveredMobileChatError } from '../trace/errors.js';
import { _mergeMobileFileChangeSummaries } from '../messages/file-changes.js';
import {
  MOBILE_MERGE_MEDIA_KEYS, _collectMessageMedia, _mergeMobileMediaIntoMessage, _mergeMobileProductCarouselIntoMessage,
} from '../messages/media.js';
import { _mobileChatRendererInvoke } from '../renderer-bridge.js';

export function _findLatestAssistantTurn(thread) {
  const list = Array.isArray(thread) ? thread : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    // delivery_send rows are durable side messages appended mid-turn, never
    // the run's live row. Returning one made recovery allocate a fresh empty
    // row after it and orphan the real tool stream (IMG_2060-2063).
    if (list[i]?.role === 'ai' && !isMobileDeliveryRow(list[i])) return list[i];
  }
  return null;
}

export function _mobileHistoryHasCompletedTurnSince(history, startedAt = 0, options = {}) {
  if (String(options?.activeRunKind || '').trim() === 'main_chat_goal') return false;
  const list = Array.isArray(history) ? history : [];
  const start = Math.max(0, Number(startedAt || 0) || 0);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    const role = String(msg?.role || '').toLowerCase();
    if (role === 'user') return false;
    if (role !== 'assistant' && role !== 'ai') continue;
    // delivery_send rows (login links, files) are side messages written
    // mid-turn, not the turn's answer. Counting one as completion wiped the
    // live tool stream on every foreground recovery (IMG_2065-2068).
    if (isMobileDeliveryRow({ ...msg, role: 'ai' })) continue;
    // Restart checkpoint/status rows are written into history *during* a
    // mid-turn restart. They are continuity markers, not the turn's answer:
    // counting them as completion made an app that stayed open finalize the
    // live turn at the restart and freeze until a cold reopen.
    if (_isMobileGatewayRestartCheckpointMessage(msg) || _isMobileGatewayRestartTerminalMessage(msg)) continue;
    const content = String(msg?.content || msg?.body?.text || '').trim();
    if (!content) continue;
    const ts = Math.max(0, Number(msg?.timestamp || msg?.workEndedAt || msg?.workStartedAt || 0) || 0);
    if (!start || !ts || ts >= start - 5000) return true;
  }
  return false;
}

export function _mobileAssistantContentKey(msg) {
  if (!_isMobileAssistantMessage(msg)) return '';
  return _mobileMessageCopyText(msg).replace(/\s+/g, ' ').trim().toLowerCase();
}

export function _mobileAssistantRichnessScore(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  return [
    Array.isArray(msg.processEntries) ? msg.processEntries.length : 0,
    Array.isArray(msg.liveTraceEntries) ? msg.liveTraceEntries.length : 0,
    Array.isArray(msg.generatedImages) ? msg.generatedImages.length : 0,
    Array.isArray(msg.generatedVideos) ? msg.generatedVideos.length : 0,
    Array.isArray(msg.files) ? msg.files.length : 0,
    Array.isArray(msg.artifacts) ? msg.artifacts.length : 0,
    Array.isArray(msg.productCarousel?.items) ? msg.productCarousel.items.length : 0,
    Array.isArray(msg.fileChanges?.files) ? msg.fileChanges.files.length : 0,
  ].reduce((sum, value) => sum + value, 0);
}

function _mobileAssistantTurnIdentity(msg, index = -1, thread = null) {
  if (!_isMobileAssistantMessage(msg)) return '';
  const clientRequestId = String(msg?._clientRequestId || '').trim();
  if (clientRequestId) return `cid:${clientRequestId}`;
  const text = _mobileMessageCopyText(msg).replace(/\s+/g, ' ').trim().toLowerCase();
  let prompt = '';
  if (Array.isArray(thread)) {
    for (let i = Math.min(Number(index) || 0, thread.length - 1) - 1; i >= 0; i -= 1) {
      if (String(thread[i]?.role || '') === 'user') {
        prompt = _mobileMessageCopyText(thread[i]).replace(/\s+/g, ' ').trim().toLowerCase();
        break;
      }
    }
  }
  if (prompt && text) return `prompt:${prompt.slice(0, 260)}|answer:${text.slice(0, 260)}`;
  if (text) return `answer:${text.slice(0, 360)}`;
  const startedAt = Number(msg?.workStartedAt || msg?.startedAt || msg?.timestamp || 0) || 0;
  return startedAt ? `started:${Math.round(startedAt / 1000)}` : '';
}

export function _rememberMobileCompletedAssistantTurn(sessionId, message) {
  const sid = String(sessionId || '').trim();
  if (!sid || !_isMobileAssistantMessage(message)) return;
  const thread = __pmChat.threads?.[sid];
  const index = Array.isArray(thread) ? thread.indexOf(message) : -1;
  const key = _mobileAssistantTurnIdentity(message, index, thread);
  if (!key) return;
  if (!__pmChat.completedAssistantTurns || typeof __pmChat.completedAssistantTurns !== 'object') {
    __pmChat.completedAssistantTurns = {};
  }
  __pmChat.completedAssistantTurns[sid] = {
    key,
    at: Date.now(),
    turn: JSON.parse(JSON.stringify({
      ...message,
      streaming: false,
    })),
  };
}

export function _findMobileCompletedTurn(...args) {
  return _mobileChatRendererInvoke('_findMobileCompletedTurn', args) || null;
}

function _mergeMobilePinnedCompletedTurn(sessionId, nextThread) {
  const sid = String(sessionId || '').trim();
  const pin = sid ? __pmChat.completedAssistantTurns?.[sid] : null;
  if (!pin?.turn || Date.now() - Number(pin.at || 0) > 30_000) return nextThread;
  const list = Array.isArray(nextThread) ? nextThread : [];
  const pinned = pin.turn;
  let best = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!_isMobileAssistantMessage(msg)) continue;
    const key = _mobileAssistantTurnIdentity(msg, i, list);
    if (key && key === pin.key) {
      best = i;
      break;
    }
    const msgText = _mobileMessageCopyText(msg).replace(/\s+/g, ' ').trim();
    const pinText = _mobileMessageCopyText(pinned).replace(/\s+/g, ' ').trim();
    if (msgText && pinText && msgText === pinText) {
      best = i;
      break;
    }
  }
  if (best >= 0) {
    _mergeMobileAssistantTurnDetails(list[best], pinned);
    list[best].streaming = false;
    return list;
  }
  // The pin only bridges the gap before this answer reaches durable history.
  // Once another prompt has arrived, appending the missing pin would move an
  // old answer after the new turn and then persist that false tail in cache.
  if (list.some((message) => message?.role === 'user'
    && Number(message.timestamp || 0) > Number(pin.at || 0))) return list;
  list.push(pinned);
  return list;
}

export function _mergeMobileAssistantTurnDetails(target, source, { preserveTargetText = false, preserveTargetTrace = false } = {}) {
  if (!target || !source || target === source) return target;
  const targetRequest = String(target._clientRequestId || '').trim();
  const sourceRequest = String(source._clientRequestId || '').trim();
  if (targetRequest && sourceRequest && targetRequest !== sourceRequest) return target;
  // Old clients persisted the reconnect sentence as assistant body text. Clear
  // it before reconciliation so the recovered durable answer can take over.
  _clearRecoveredMobileChatError(target);
  const mergeList = (key) => {
    const existing = Array.isArray(target[key]) ? target[key] : [];
    const incoming = Array.isArray(source[key]) ? source[key] : [];
    if (!incoming.length) return;
    target[key] = existing.slice();
    // An entry can be identified several ways: a stream event key (streamId:seq),
    // a tool call id, or its type/action/text signature. The live stream copy of
    // an entry carries the event key, while the durable copy restored after a
    // reconnect or gateway restart usually does not (or has a new streamId), so
    // matching on a single "best" key produced duplicate tool streams. Match on
    // ANY shared identity instead.
    const keysFor = (item) => {
      if (!item || typeof item !== 'object') return [];
      const extra = item.extra && typeof item.extra === 'object' ? item.extra : {};
      const keys = [];
      const eventKey = String(
        item.eventKey
          || extra.eventKey
          || ((extra.streamId || item.streamId) && (extra.seq ?? item.seq) !== undefined
            ? `${extra.streamId || item.streamId}:${extra.seq ?? item.seq}`
            : ''),
      ).trim();
      if (eventKey) keys.push(`event:${eventKey}`);
      const callId = String(
        item.callId
          || item.toolCallId
          || extra.callId
          || extra.call_id
          || extra.toolCallId
          || extra.tool_call_id
          || item.activity?.callId
          || item.activity?.activityId
          || '',
      ).trim();
      const type = String(item.type || item.kind || '').toLowerCase();
      const action = String(item.action || item.toolName || extra.action || extra.toolName || item.activity?.action || '').trim().toLowerCase();
      const text = String(item.text || item.content || item.message || '').replace(/\s+/g, ' ').trim();
      const preview = String(item.preview?.dataUrl || item.dataUrl || '').trim();
      // A single call can yield multiple images. Match live and restored URLs
      // in the same form, without truncating the distinguishing filename.
      if (type === 'vision' && preview) {
        keys.push(`vision:${buildMobileVisionPreviewUrl(preview) || preview}`);
        return keys;
      }
      if (callId) keys.push(`call:${type}|${callId}`);
      if (callId || action || text || preview) keys.push(`sig:${type}|${callId}|${action}|${text}|${preview}`);
      // Media descriptors (generated images/videos, files, artifacts) carry no
      // call id/text, so without a path identity every merge re-appended the
      // whole list. One chat reached 1,422 copies of 3 images (4.3 MB) and
      // froze the app on open. Identify them by their file/url instead.
      if (MOBILE_MERGE_MEDIA_KEYS.has(key)) {
        const mediaId = String(item.path || item.rel_path || item.relPath || item.url || item.src || item.file_name || item.fileName || item.name
          || item.attempt?.id || item.artifactId || item.id || '').trim();
        if (mediaId) keys.push(`media:${mediaId}`);
      }
      return keys;
    };
    const positions = new Map();
    const remember = (keys, index) => {
      for (const k of keys) if (!positions.has(k)) positions.set(k, index);
    };
    target[key].forEach((item, index) => remember(keysFor(item), index));
    // Resolve every incoming item first: either it updates an existing row, or
    // it is new. New rows are inserted BEFORE the next incoming item that
    // matched an existing row, so the merged list follows the source order.
    // Appending them instead put pre-restart entries (restored from the server
    // after a reconnect) after the post-restart entries the phone already had,
    // which showed the newest commentary at the top of the turn.
    const resolved = [];
    const pendingByKey = new Map();
    incoming.forEach((item) => {
      const itemRequest = String(item?.clientRequestId || item?.extra?.clientRequestId || item?.extra?.activeRequestId || '').trim();
      if (targetRequest && itemRequest && itemRequest !== targetRequest) return;
      const itemKeys = keysFor(item);
      let existingIndex;
      for (const k of itemKeys) {
        if (positions.has(k)) { existingIndex = positions.get(k); break; }
      }
      if (existingIndex !== undefined) {
        const prior = target[key][existingIndex];
        const priorText = String(prior?.text || prior?.content || '').trim();
        const incomingText = String(item?.text || item?.content || '').trim();
        target[key][existingIndex] = {
          ...prior,
          ...item,
          ...(priorText.length > incomingText.length ? { text: prior.text } : {}),
          ...(prior?.extra || item?.extra ? { extra: { ...(prior?.extra || {}), ...(item?.extra || {}) } } : {}),
        };
        remember(itemKeys, existingIndex);
        resolved.push({ anchor: existingIndex });
        return;
      }
      const dup = itemKeys.map((k) => pendingByKey.get(k)).find(Boolean);
      if (dup) return;
      const pending = { item };
      for (const k of itemKeys) pendingByKey.set(k, pending);
      resolved.push({ pending });
    });
    const inserts = new Map(); // anchor index -> items to insert before it
    const appended = [];
    for (let i = 0; i < resolved.length; i += 1) {
      const entry = resolved[i];
      if (!entry.pending) continue;
      let anchor;
      for (let j = i + 1; j < resolved.length; j += 1) {
        if (resolved[j].anchor !== undefined) { anchor = resolved[j].anchor; break; }
      }
      if (anchor === undefined) appended.push(entry.pending.item);
      else {
        if (!inserts.has(anchor)) inserts.set(anchor, []);
        inserts.get(anchor).push(entry.pending.item);
      }
    }
    if (inserts.size) {
      const next = [];
      target[key].forEach((item, index) => {
        const before = inserts.get(index);
        if (before) next.push(...before);
        next.push(item);
      });
      target[key] = next;
    }
    if (appended.length) target[key].push(...appended);
  };
  if (!preserveTargetTrace) {
    mergeList('processEntries');
    mergeList('liveTraceEntries');
  }
  mergeList('generatedImages');
  mergeList('generatedVideos');
  mergeList('files');
  mergeList('artifacts');
  _mergeMobileMediaIntoMessage(target, _collectMessageMedia(source));
  _mergeMobileProductCarouselIntoMessage(target, source.productCarousel);
  _mergeMobileRichArtifacts(target, source.richArtifacts);
  if (!target.fileChanges && source.fileChanges) target.fileChanges = source.fileChanges;
  if (!target.approvalRequest && source.approvalRequest) target.approvalRequest = source.approvalRequest;
  if (!target.questionRequest && source.questionRequest && !_mobileQuestionIsResolved(source.questionRequest.id)) {
    target.questionRequest = source.questionRequest;
  }
  if (!target.goalCompletionReport && source.goalCompletionReport) target.goalCompletionReport = source.goalCompletionReport;
  if (!String(target._clientRequestId || '').trim() && String(source._clientRequestId || '').trim()) {
    target._clientRequestId = String(source._clientRequestId).trim();
  }
  // Never let a folded restart checkpoint relabel a real answer as a checkpoint:
  // the renderer hides checkpoint rows, which made the post-restart final vanish.
  if (!String(target.messageKind || '').trim()
    && String(source.messageKind || '').trim()
    && String(source.messageKind || '').trim() !== 'restart_checkpoint') target.messageKind = source.messageKind;
  if (!String(target.workflowGroupId || '').trim() && String(source.workflowGroupId || '').trim()) target.workflowGroupId = source.workflowGroupId;
  if (!String(target.workflowPart || '').trim() && String(source.workflowPart || '').trim()) target.workflowPart = source.workflowPart;
  if (!String(target.workflowLabel || '').trim() && String(source.workflowLabel || '').trim()) target.workflowLabel = source.workflowLabel;
  if (!String(target.voiceInterruptionEventId || '').trim() && String(source.voiceInterruptionEventId || '').trim()) {
    target.voiceInterruptionEventId = source.voiceInterruptionEventId;
  }
  const targetText = _mobileMessageCopyText(target);
  const sourceText = _mobileMessageCopyText(source);
  const sourceExtendsTarget = !!targetText
    && !!sourceText
    && sourceText.length > targetText.length
    && sourceText.startsWith(targetText);
  // A gateway restart writes transient checkpoint rows ("Gateway Restart
  // Initiated" / "Gateway restart successful") into the same turn, ahead of the
  // real answer. Those rows carry no _clientRequestId, so nothing stops a
  // checkpoint from landing in the target first. The final answer is authored
  // after recovery and does not textually extend the checkpoint banner, so
  // `sourceExtendsTarget` is false and the answer used to be discarded — the
  // thread kept only the pre-restart stream while the drawer preview (which
  // reads the session record directly) showed the real answer.
  //
  // Restart checkpoints are never the canonical copy for a turn: let a
  // non-checkpoint source replace checkpoint target text outright.
  const targetIsRestartCheckpoint = _isMobileGatewayRestartCheckpointMessage(target);
  const sourceIsRestartCheckpoint = _isMobileGatewayRestartCheckpointMessage(source);
  const sourceSupersedesCheckpoint = targetIsRestartCheckpoint && !sourceIsRestartCheckpoint;
  // The gateway's own final answer for a turn beats any phone-synced partial
  // copy of that turn. After a restart the partial holds "Restarting now..."
  // plus pre-restart commentary glued together, which the final never
  // textually extends, so without this the real answer was discarded.
  const sourceIsServerFinal = source._pmServerAuthoredFinal === true && target._pmServerAuthoredFinal !== true;
  if (sourceIsServerFinal) {
    if (source.fileChanges) target.fileChanges = source.fileChanges;
    // Claim the mark only with the text: a marked partial row can no longer be healed.
    if (!preserveTargetText || sourceText === targetText) target._pmServerAuthoredFinal = true;
  }
  if (!preserveTargetText && (!targetText
    || /^attached file\(s\)$/i.test(targetText)
    || /^please review the attached file\(s\)\.?$/i.test(targetText)
    || sourceExtendsTarget
    || sourceSupersedesCheckpoint
    || sourceIsServerFinal)
    && sourceText) {
    if (!target.body || typeof target.body !== 'object') target.body = { text: '' };
    target.body.text = sourceText;
    target.content = target.body.text;
    if (sourceSupersedesCheckpoint) {
      // The row is no longer a checkpoint banner; clear the marker so later
      // merges in the same load treat it as an ordinary assistant answer.
      if (String(target.messageKind || '') === 'restart_checkpoint') {
        target.messageKind = String(source.messageKind || '');
      }
    }
  }

  if (!target.time && source.time) target.time = source.time;
  const targetStartedAt = Number(target.workStartedAt || target.startedAt || 0);
  const sourceStartedAt = Number(source.workStartedAt || source.startedAt || 0);
  if (Number.isFinite(sourceStartedAt) && sourceStartedAt > 0) {
    target.workStartedAt = Number.isFinite(targetStartedAt) && targetStartedAt > 0
      ? Math.min(targetStartedAt, sourceStartedAt)
      : sourceStartedAt;
  }
  if (!target.workEndedAt && source.workEndedAt) target.workEndedAt = source.workEndedAt;
  if (Number.isFinite(Number(source.workDurationMs))) {
    target.workDurationMs = Number.isFinite(Number(target.workDurationMs))
      ? Math.max(Number(target.workDurationMs), Number(source.workDurationMs))
      : Number(source.workDurationMs);
  }
  target.timestamp = Math.min(Number(target.timestamp || Date.now()), Number(source.timestamp || Date.now()));
  const targetHasAnswer = _mobileAssistantHasVisibleAnswer(target);
  const sourceHasAnswer = _mobileAssistantHasVisibleAnswer(source);
  // A mapped server-history row is a durable completion boundary even when
  // older clients did not persist an explicit `streaming: false` marker. Do
  // not let the richer local/cache row resurrect that completed answer after
  // the recovery merge. `sourceIndex` is assigned by server-history mapping;
  // explicit terminal metadata covers pinned/cache completions as well.
  const sourceIsDurablyCompleted = sourceHasAnswer
    && source.streaming !== true
    && (source._pmFinalReceived === true
      || source._pmFinalized === true
      || Number(source.workEndedAt || 0) > 0
      || Number.isFinite(Number(source.workDurationMs))
      || (Number.isFinite(Number(source.sourceIndex)) && Number(source.sourceIndex) >= 0));
  if (sourceIsDurablyCompleted) {
    target.streaming = false;
    target._pmFinalReceived = true;
    target._pmLiveActivityCompleted = true;
    if (!Number(target.workEndedAt || 0)) target.workEndedAt = Number(source.workEndedAt || Date.now()) || Date.now();
    if (!Number.isFinite(Number(target.workDurationMs))) {
      target.workDurationMs = Math.max(0, target.workEndedAt - _mobileAssistantWorkStartedAt(target));
    }
    return target;
  }
  const canInheritStreaming = !(targetHasAnswer && !sourceHasAnswer);
  target.streaming = target.streaming === true || (
    source.streaming === true
    && canInheritStreaming
    && !target.workEndedAt
    && !Number.isFinite(Number(target.workDurationMs))
  );
  return target;
}

function _isMobileGatewayRestartContinuityCandidate(message) {
  if (!message || (message.role !== 'ai' && message.role !== 'assistant')) return false;
  if (_isMobileGatewayRestartTerminalMessage(message)) return false;
  const traceEntries = [
    ...(Array.isArray(message.processEntries) ? message.processEntries : []),
    ...(Array.isArray(message.liveTraceEntries) ? message.liveTraceEntries : []),
  ];
  const traceText = traceEntries.map((entry) => [
    entry?.toolName,
    entry?.action,
    entry?.name,
    entry?.content,
    entry?.message,
    entry?.extra?.toolName,
    entry?.extra?.action,
  ].filter(Boolean).join(' ')).join('\n');
  return /\bgateway_restart\b|\bgateway restart\b|\brestarting the gateway\b/i.test(
    `${_mobileMessageCopyText(message)}\n${traceText}`,
  );
}

function _mergeMobileGatewayRestartContinuity(mapped, local) {
  const serverRows = Array.isArray(mapped) ? mapped : [];
  const localRows = Array.isArray(local) ? local : [];
  if (!serverRows.length || !localRows.length) return false;
  let merged = false;
  for (let terminalIndex = serverRows.length - 1; terminalIndex >= 0; terminalIndex -= 1) {
    const terminal = serverRows[terminalIndex];
    if (!_isMobileGatewayRestartTerminalMessage(terminal)) continue;
    const terminalAt = Number(terminal.timestamp || 0) || 0;
    const terminalRequest = String(terminal._clientRequestId || '').trim();
    const candidateIndex = localRows.findIndex((message, index) => {
      if (!_isMobileGatewayRestartContinuityCandidate(message)) return false;
      const candidateAt = Number(message.timestamp || message.workStartedAt || 0) || 0;
      if (candidateAt && terminalAt
        && (candidateAt > terminalAt + 30_000 || terminalAt - candidateAt > 30 * 60_000)) return false;
      const candidateRequest = String(message._clientRequestId || '').trim();
      if (candidateRequest && terminalRequest && candidateRequest !== terminalRequest) return false;
      const nextUserAt = Number(localRows.slice(index + 1).find((row) => row?.role === 'user')?.timestamp || 0) || 0;
      return !nextUserAt || !terminalAt || terminalAt <= nextUserAt + 1_000;
    });
    if (candidateIndex < 0) continue;
    const candidate = localRows[candidateIndex];
    const candidateText = _mobileMessageCopyText(candidate);
    const terminalText = _mobileMessageCopyText(terminal);
    // Keep the original commentary and restart call on their painted row,
    // even if the user has already sent another prompt by the time we load.
    _mergeMobileAssistantTurnDetails(candidate, terminal);
    if (candidateText && terminalText && candidateText !== terminalText && !candidateText.includes(terminalText)) {
      if (!candidate.body || typeof candidate.body !== 'object') candidate.body = { text: '' };
      candidate.body.text = `${candidateText}\n\n${terminalText}`;
      candidate.content = candidate.body.text;
    }
    candidate.streaming = false;
    serverRows.splice(terminalIndex, 1);
    merged = true;
  }
  return merged;
}

export function _mergeMobileRichArtifacts(target, incomingArtifacts) {
  if (!target || !Array.isArray(incomingArtifacts) || !incomingArtifacts.length) return target;
  const artifacts = Array.isArray(target.richArtifacts) ? target.richArtifacts.slice() : [];
  const artifactKey = (artifact) => {
    const type = String(artifact?.type || '').trim();
    const id = String(artifact?.id || '').trim();
    if (type && id) return `${type}:${id}`;
    try { return `${type}:${JSON.stringify(artifact)}`; }
    catch { return `${type}:${String(artifact?.title || '')}`; }
  };
  const positions = new Map(artifacts.map((artifact, index) => [artifactKey(artifact), index]));
  for (const artifact of incomingArtifacts) {
    if (!artifact || typeof artifact !== 'object') continue;
    const key = artifactKey(artifact);
    const index = positions.get(key);
    if (index === undefined) {
      positions.set(key, artifacts.length);
      artifacts.push(artifact);
    } else {
      artifacts[index] = { ...artifacts[index], ...artifact };
    }
  }
  if (artifacts.length) target.richArtifacts = artifacts;
  return target;
}

export function _mobileAssistantHasVisibleAnswer(msg) {
  return !!String(msg?.body?.text || msg?.content || msg?.text || '').trim();
}

function _isMobileVoiceShowUiCard(msg) {
  return !!msg
    && String(msg.role || '') === 'ai'
    && String(msg.messageKind || '') === 'voice_show_ui_card'
    && Array.isArray(msg.richArtifacts)
    && msg.richArtifacts.length > 0;
}

export function _pruneMobileStaleStreamingTraceTurns(thread = _activeMobileThread()) {
  const list = Array.isArray(thread) ? thread : [];
  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    if (!_isMobileAssistantMessage(msg) || msg.streaming !== true || _mobileAssistantHasVisibleAnswer(msg)) continue;
    // Autonomous /goal turns often begin with tool/thinking trace before any
    // assistant text. Never collapse that live turn into the completed goal
    // command acknowledgement that immediately precedes it.
    if (
      String(msg.activeRunKind || msg.agentRuntimeKind || '').trim() === 'main_chat_goal'
      || !!String(msg.goalTurnId || '').trim()
      || ['goal_turn', 'goal_restart_checkpoint'].includes(String(msg.messageKind || '').trim())
    ) continue;
    // Foreground Workers started by the Voice Agent are real chat turns. Their
    // trace can arrive after the Voice Agent acknowledgement (especially after
    // reconnect), but it must remain in its own bubble instead of being folded
    // into that acknowledgement as a supposedly stale trace-only assistant.
    if (
      msg._voiceWorkerLocalTurn === true
      || msg._voiceWorkerLocalFinal === true
      || ['voice_foreground_worker', 'internal_watch_review'].includes(String(msg.messageKind || '').trim())
    ) continue;
    let previousAssistantIndex = -1;
    let blockedByUser = false;
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = list[j];
      if (prev?.role === 'user') {
        blockedByUser = true;
        break;
      }
      if (_isMobileAssistantMessage(prev)) {
        previousAssistantIndex = j;
        break;
      }
    }
    if (blockedByUser || previousAssistantIndex < 0) continue;
    const previous = list[previousAssistantIndex];
    if (String(previous.messageKind || '').trim() === 'goal_command_ack') continue;
    const msgRequestId = String(msg._clientRequestId || '').trim();
    const previousRequestId = String(previous._clientRequestId || '').trim();
    // A request-owned stream may only merge with the same request-owned turn.
    // In particular, never attach Worker process entries to an unowned realtime
    // Voice Agent acknowledgement.
    if ((msgRequestId || previousRequestId) && (!msgRequestId || msgRequestId !== previousRequestId)) continue;
    if (msg.goalId && previous.goalId && String(msg.goalId) !== String(previous.goalId)) continue;
    if (msg.goalTurnId && String(msg.goalTurnId) !== String(previous.goalTurnId || '')) continue;
    if (previous.streaming === true || !_mobileAssistantHasVisibleAnswer(previous)) continue;
    _mergeMobileAssistantTurnDetails(previous, msg);
    previous.streaming = false;
    list.splice(i, 1);
    i -= 1;
  }
  return list;
}

function _mergeMobileThreadLocalArtifacts(nextThread, localThread) {
  const next = Array.isArray(nextThread) ? nextThread : [];
  const local = Array.isArray(localThread) ? localThread : [];
  if (!local.length) return next;
  if (!next.length) return local;
  for (const msg of next) {
    if (!msg || msg.role !== 'user' || _isMobileVoiceAgentWorkerHandoff(msg)) continue;
    const localHandoff = _findMobileVoiceWorkerHandoffByText(local, _mobileMessageCopyText(msg), msg.timestamp);
    if (localHandoff) _promoteMobileVoiceWorkerHandoffMessage(msg, localHandoff);
  }
  next.forEach((msg, index) => {
    if (!msg || msg.role !== 'ai') return;
    const localCandidate = local.find((candidate) => candidate?.role === 'ai' && _mobileMessagesRepresentSameTurn(msg, candidate));
    if (localCandidate) {
      _mergeMobileAssistantTurnDetails(msg, localCandidate, {
        preserveTargetText: msg.streaming !== true,
        preserveTargetTrace: msg.streaming !== true
          && ((Array.isArray(msg.processEntries) && msg.processEntries.length > 0)
            || (Array.isArray(msg.liveTraceEntries) && msg.liveTraceEntries.length > 0)),
      });
      _mergeMobileMediaIntoMessage(msg, _collectMessageMedia(localCandidate));
      _mergeMobileProductCarouselIntoMessage(msg, localCandidate.productCarousel);
    }
  });
  const localLatest = _findLatestAssistantTurn(local);
  const nextLatest = _findLatestAssistantTurn(next);
  if (localLatest && nextLatest && _mobileMessagesRepresentSameTurn(nextLatest, localLatest)) {
    _mergeMobileAssistantTurnDetails(nextLatest, localLatest, {
      preserveTargetText: nextLatest.streaming !== true,
      preserveTargetTrace: nextLatest.streaming !== true
        && ((Array.isArray(nextLatest.processEntries) && nextLatest.processEntries.length > 0)
          || (Array.isArray(nextLatest.liveTraceEntries) && nextLatest.liveTraceEntries.length > 0)),
    });
    _mergeMobileMediaIntoMessage(nextLatest, _collectMessageMedia(localLatest));
    _mergeMobileProductCarouselIntoMessage(nextLatest, localLatest.productCarousel);
  }
  const previousUserTextBefore = (list, index) => {
    for (let i = Math.min(Number(index) || 0, list.length - 1) - 1; i >= 0; i -= 1) {
      if (String(list[i]?.role || '') === 'user') {
        return _mobileMessageCopyText(list[i]).replace(/\s+/g, ' ').trim().toLowerCase();
      }
    }
    return '';
  };
  const hasCompletedServerTurnForLocalAssistant = (candidate) => {
    if (!candidate || String(candidate.role || '') !== 'ai') return false;
    if (candidate.streaming !== true && !String(candidate._clientRequestId || '').trim()) return false;
    const candidateRequestId = String(candidate._clientRequestId || '').trim();
    if (candidateRequestId) {
      return next.some((msg) => msg
        && String(msg.role || '') === 'ai'
        && msg.streaming !== true
        && _mobileAssistantHasVisibleAnswer(msg)
        && String(msg._clientRequestId || '').trim() === candidateRequestId
        && _mobileMessagesRepresentSameTurn(msg, candidate));
    }
    const candidateIndex = local.indexOf(candidate);
    const localPrompt = previousUserTextBefore(local, candidateIndex);
    const candidateStartedAt = Number(candidate.workStartedAt || candidate.startedAt || candidate.timestamp || 0) || 0;
    return next.some((msg, index) => {
      if (!msg || String(msg.role || '') !== 'ai' || msg.streaming === true || !_mobileAssistantHasVisibleAnswer(msg)) return false;
      // A realtime Voice Agent acknowledgement follows the handoff user turn,
      // but it is not the foreground Worker's answer. Never let that adjacent
      // acknowledgement evict the still-streaming local Worker trace.
      if (candidate._voiceWorkerLocalTurn === true && _isMobileVoiceAgentAssistantTurn(msg)) return false;
      const nextPrompt = previousUserTextBefore(next, index);
      if (localPrompt && nextPrompt && localPrompt === nextPrompt) return true;
      const serverStartedAt = Number(msg.workStartedAt || msg.startedAt || msg.timestamp || 0) || 0;
      return !!candidateStartedAt && !!serverStartedAt && Math.abs(candidateStartedAt - serverStartedAt) < 30_000;
    });
  };
  const hasMatchingTurn = (candidate) => {
    if (!candidate || typeof candidate !== 'object') return true;
    const questionId = String(candidate.questionRequest?.id || '').trim();
    if (questionId) return next.some((msg) => String(msg?.questionRequest?.id || '').trim() === questionId);
    const role = String(candidate.role || '');
    const clientRequestId = String(candidate._clientRequestId || '').trim();
    const text = _mobileMessageCopyText(candidate).replace(/\s+/g, ' ').trim();
    if (role === 'ai' && hasCompletedServerTurnForLocalAssistant(candidate)) return true;
    return next.some((msg) => {
      if (!msg || String(msg.role || '') !== role) return false;
      if (clientRequestId && String(msg._clientRequestId || '').trim() === clientRequestId) {
        return _mobileMessagesRepresentSameTurn(msg, candidate);
      }
      return _mobileHistoryTurnsRepresentSameTurn(msg, candidate);
    });
  };
  const insertForegroundWorkerAfterHandoff = (candidate) => {
    if (!candidate || candidate.role !== 'ai') return false;
    const candidateRequestId = String(candidate._clientRequestId || '').trim();
    const isForegroundWorker = candidate._voiceWorkerLocalTurn === true
      || String(candidate.messageKind || '').trim() === 'voice_foreground_worker';
    if (!candidateRequestId || !isForegroundWorker) return false;
    let anchorIndex = next.findIndex((turn) => turn?.role === 'user'
      && String(turn._clientRequestId || '').trim() === candidateRequestId);
    if (anchorIndex < 0) {
      const localIndex = local.indexOf(candidate);
      let localHandoff = null;
      for (let i = localIndex - 1; i >= 0; i -= 1) {
        if (local[i]?.role === 'user') {
          localHandoff = local[i];
          break;
        }
      }
      if (localHandoff && _isMobileVoiceAgentWorkerHandoff(localHandoff)) {
        const handoffText = _mobileMessageCopyText(localHandoff).replace(/\s+/g, ' ').trim();
        anchorIndex = next.findIndex((turn) => turn?.role === 'user'
          && _isMobileVoiceAgentWorkerHandoff(turn)
          && _mobileMessageCopyText(turn).replace(/\s+/g, ' ').trim() === handoffText);
      }
    }
    if (anchorIndex < 0) return false;
    next.splice(anchorIndex + 1, 0, candidate);
    return true;
  };
  for (const msg of local) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'ai')) continue;
    if (_isMobileHiddenVoiceDraftMessage(msg, -1)) continue;
    const isPendingQuestion = msg.role === 'ai' && !!msg.questionRequest?.id
      && String(msg.questionRequest.status || 'pending').toLowerCase() === 'pending'
      && !_mobileQuestionIsResolved(msg.questionRequest.id);
    const isPendingAssistant = msg.role === 'ai' && (msg.streaming || String(msg._clientRequestId || '').trim() || isPendingQuestion);
    const isRecentCompletedAssistant = msg.role === 'ai'
      && msg.streaming !== true
      && _mobileAssistantHasVisibleAnswer(msg)
      && Date.now() - Number(msg.workEndedAt || msg.timestamp || 0) < 45_000;
    const pendingUserAge = Date.now() - Number(msg.timestamp || 0);
    const isPendingUser = msg.role === 'user'
      && !hasMatchingTurn(msg)
      && (msg._pmOptimistic === true || !!String(msg._clientRequestId || '').trim())
      && pendingUserAge < 45_000;
    const isVoiceShowUiCard = _isMobileVoiceShowUiCard(msg);
    if ((isPendingAssistant || isRecentCompletedAssistant || isPendingUser || isVoiceShowUiCard) && !hasMatchingTurn(msg)) {
      if (!insertForegroundWorkerAfterHandoff(msg)) next.push(msg);
    }
  }
  return next;
}

function _mobileHistoryTurnsRepresentSameTurn(a, b) {
  if (!a || !b) return false;
  const role = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized === 'ai' || normalized === 'assistant' ? 'assistant' : normalized;
  };
  if (role(a.role) !== role(b.role)) return false;
  // Realtime Voice: one row per exchange part, even though its text grows.
  const voiceKey = (m) => {
    const group = String(m?.workflowGroupId || '').trim();
    const part = String(m?.workflowPart || '').trim();
    return /^voice_exchange_/.test(group) && /^voice_(?:user|assistant)$/.test(part) ? `${group}|${part}` : '';
  };
  const aVoice = voiceKey(a);
  const bVoice = voiceKey(b);
  if (aVoice && bVoice) return aVoice === bVoice;
  if (_mobileMessagesRepresentSameTurn(a, b)) return true;
  const aRequest = String(a._clientRequestId || a.clientRequestId || '').trim();
  const bRequest = String(b._clientRequestId || b.clientRequestId || '').trim();
  // A request id alone is insufficient: steer/continue paths can reuse it for
  // multiple durable rows. _mobileMessagesRepresentSameTurn already accepts
  // the safe empty-vs-streaming and equal/prefix cases above.
  if (aRequest && bRequest && aRequest !== bRequest) return false;
  const aId = String(a.messageId || a.turnId || a.id || '').trim();
  const bId = String(b.messageId || b.turnId || b.id || '').trim();
  if (aId && bId && aId !== bId) return false;
  if (aId && bId && aId === bId) return true;
  const aText = _mobileMessageCopyText(a).replace(/\s+/g, ' ').trim();
  const bText = _mobileMessageCopyText(b).replace(/\s+/g, ' ').trim();
  const aAt = Number(a.timestamp || 0);
  const bAt = Number(b.timestamp || 0);
  return !!aText && aText === bText
    && aAt > 0 && bAt > 0 && aAt === bAt;
}

function _mobileCanonicalTextIsTrailingFragment(localValue, canonicalValue) {
  const localText = String(localValue || '').replace(/\s+/g, ' ').trim();
  const canonicalText = String(canonicalValue || '').replace(/\s+/g, ' ').trim();
  if (!localText || !canonicalText || localText === canonicalText) return false;
  if (canonicalText.length < 24 || localText.length < canonicalText.length + 160) return false;
  return !localText.startsWith(canonicalText) && localText.endsWith(canonicalText);
}

// Recovery can serialize the active trace under a new history row identity.
// Match runtime evidence, not wall-clock position: otherwise the history-page
// next-anchor insertion can mount that same live stream above the first user.
function _mobileRecoveredLiveTraceTarget(rows, candidate) {
  if (candidate?.role !== 'ai' || candidate._pmFinalReceived || candidate._done
    || candidate.workflowPart === 'before_interruption') return null;
  const request = (row) => String(row?._clientRequestId || row?.clientRequestId || '').trim();
  const candidateRequest = request(candidate);
  // A gateway restart freezes the painted live row (streaming false, not final)
  // and the resumed run gets a new stream id. The request id is the turn's
  // identity across that boundary, so a same-request row may still target it.
  const live = [...rows].reverse().find((row) => row?.role === 'ai'
    && !row._pmFinalReceived && !row._done && row.workflowPart !== 'before_interruption'
    && (row.streaming === true || (!!candidateRequest && request(row) === candidateRequest)));
  if (!live) return null;
  if ((candidate.workflowGroupId || live.workflowGroupId)
    && (candidate.workflowGroupId !== live.workflowGroupId || candidate.workflowPart !== live.workflowPart)) return null;
  if (candidateRequest && request(live) && candidateRequest !== request(live)) return null;
  if (candidateRequest && candidateRequest === request(live)) return live;
  const stream = (row) => String(row._streamId || row._pmLastStreamId || row.workflowStreamId || '').trim();
  if (stream(candidate) && stream(live)) return stream(candidate) === stream(live) ? live : null;
  const entries = (row) => [...(row.liveTraceEntries || []), ...(row.processEntries || [])];
  const entryKey = (entry) => String(entry?.eventId || entry?.id || '').trim();
  const liveIds = new Set(entries(live).map(entryKey).filter(Boolean));
  return entries(candidate).some((entry) => entryKey(entry) && liveIds.has(entryKey(entry))) ? live : null;
}


function _mergeMobileHistoryRecords(primary, secondary, { sortByTimestamp = false, appendOnlyNewer = false, serverAuthoritativeText = false } = {}) {
  const next = [];
  const incoming = Array.isArray(secondary) ? secondary : [];
  const append = (candidate, preferIncoming = false, incomingIndex = -1) => {
    if (!candidate || typeof candidate !== 'object') return;
    const existingIndex = next.findIndex((item) => _mobileHistoryTurnsRepresentSameTurn(item, candidate));
    if (existingIndex < 0) {
      const recoveredLiveTarget = preferIncoming && appendOnlyNewer
        ? _mobileRecoveredLiveTraceTarget(next, candidate) : null;
      if (recoveredLiveTarget) {
        // Settle a live row that lost a chunk with the saved answer; otherwise it
        // would be marked finished while still missing that text.
        const finished = candidate.streaming !== true && Number(candidate.workEndedAt || 0) > 0
          && !_isMobileGatewayRestartCheckpointMessage(candidate)
          && (candidate._pmServerAuthoredFinal === true
            || _mobileMessageCopyText(candidate).length > _mobileMessageCopyText(recoveredLiveTarget).length);
        const answer = finished ? _mobileMessageCopyText(candidate) : '';
        _mergeMobileAssistantTurnDetails(recoveredLiveTarget, candidate, { preserveTargetText: true });
        if (answer) {
          recoveredLiveTarget.body = { ...(recoveredLiveTarget.body || {}), text: answer };
          recoveredLiveTarget.content = answer;
          if (candidate._pmServerAuthoredFinal) recoveredLiveTarget._pmServerAuthoredFinal = true;
        }
        return;
      }
      // Keep the painted transcript as the spine. A server page may use a
      // different clock, so place unmatched rows next to matched neighbors in
      // that page instead of inserting by timestamp.
      if (preferIncoming && appendOnlyNewer && next.length) {
        const nextAnchor = incoming.slice(incomingIndex + 1)
          .find((row) => next.some((item) => _mobileHistoryTurnsRepresentSameTurn(item, row)));
        const previousAnchor = incoming.slice(0, incomingIndex).reverse()
          .find((row) => next.some((item) => _mobileHistoryTurnsRepresentSameTurn(item, row)));
        let insertAt = nextAnchor
          ? next.findIndex((item) => _mobileHistoryTurnsRepresentSameTurn(item, nextAnchor))
          : previousAnchor
            ? next.findIndex((item) => _mobileHistoryTurnsRepresentSameTurn(item, previousAnchor)) + 1
            : next.length;
        // An assistant never precedes the prompt that owns its request id.
        const candidateRequest = candidate.role === 'ai'
          ? String(candidate._clientRequestId || candidate.clientRequestId || '').trim() : '';
        const ownerIndex = candidateRequest ? next.findIndex((item) => item?.role === 'user'
          && String(item._clientRequestId || item.clientRequestId || '').trim() === candidateRequest) : -1;
        if (ownerIndex >= 0 && insertAt <= ownerIndex) insertAt = ownerIndex + 1;
        // A recovered live/untimed assistant row has no trustworthy page
        // position: anchoring it before the page's first matched row put the
        // "Working for..." row at index 0, above older history. Without an
        // owning prompt it follows its previous anchor or goes to the end.
        if (candidate.role === 'ai' && ownerIndex < 0
          && (candidate.streaming === true || !(Number(candidate.timestamp || 0) > 0))) {
          insertAt = previousAnchor
            ? next.findIndex((item) => _mobileHistoryTurnsRepresentSameTurn(item, previousAnchor)) + 1
            : next.length;
        }
        next.splice(insertAt, 0, candidate);
        return;
      }
      next.push(candidate);
      return;
    }
    const existing = next[existingIndex];
    const target = existing;
    const source = preferIncoming ? candidate : existing;
    if (target.role === 'ai') {
      if (serverAuthoritativeText && preferIncoming && target.streaming !== true && candidate.streaming !== true) {
        const canonicalText = _mobileMessageCopyText(candidate);
        const localText = _mobileMessageCopyText(target);
        // A late empty-final salvage can durably contain only the last sentence
        // even though the client already painted the full streamed answer. Keep
        // that richer completed stream; ordinary canonical corrections remain
        // server-authoritative.
        if (canonicalText && !_mobileCanonicalTextIsTrailingFragment(localText, canonicalText)) {
          if (!target.body || typeof target.body !== 'object') target.body = { text: '' };
          target.body.text = canonicalText;
          target.content = canonicalText;
        }
        if ((Array.isArray(candidate.processEntries) && candidate.processEntries.length > 0)
          || (Array.isArray(candidate.liveTraceEntries) && candidate.liveTraceEntries.length > 0)) {
          target.processEntries = Array.isArray(candidate.processEntries) ? candidate.processEntries.slice() : [];
          target.liveTraceEntries = Array.isArray(candidate.liveTraceEntries) ? candidate.liveTraceEntries.slice() : [];
        }
      }
      _mergeMobileAssistantTurnDetails(target, source, {
        preserveTargetTrace: serverAuthoritativeText && preferIncoming && candidate.streaming !== true
          && ((Array.isArray(candidate.processEntries) && candidate.processEntries.length > 0)
            || (Array.isArray(candidate.liveTraceEntries) && candidate.liveTraceEntries.length > 0)),
      });
      _mergeMobileMediaIntoMessage(target, _collectMessageMedia(source));
      _mergeMobileProductCarouselIntoMessage(target, source.productCarousel);
    } else if (target.role === 'user') {
      _mergeMobileUserTurnDetails(target, source);
    }
    if (preferIncoming && candidate.streaming === true && target.streaming !== false) target.streaming = true;
  };
  (Array.isArray(primary) ? primary : []).forEach((message) => append(message));
  incoming.forEach((message, index) => append(message, true, index));
  if (sortByTimestamp) {
    const originalOrder = new Map(next.map((message, index) => [message, index]));
    next.sort((a, b) => {
      const at = Number(a?.timestamp || 0) || 0;
      const bt = Number(b?.timestamp || 0) || 0;
      if (at && bt && at !== bt) return at - bt;
      return (originalOrder.get(a) || 0) - (originalOrder.get(b) || 0);
    });
  }
  return next;
}

export function _mobileHistoryPageIsPartial(session, history = []) {
  const list = Array.isArray(history) ? history : [];
  const totalCount = Number(session?.totalHistoryCount || session?.historyPage?.totalCount || 0) || 0;
  return session?.historyTruncated === true
    || session?.historyPage?.hasOlder === true
    || (totalCount > 0 && totalCount > list.length);
}

export function _mergeMobileHistoryPageWithCurrent(_sessionId, olderHistory, currentThread) {
  const older = _mapServerHistoryToMobile(olderHistory);
  const current = Array.isArray(currentThread) ? currentThread : [];
  const merged = _mergeMobileHistoryRecords(older, current);
  _dedupeMobileUserTurns(merged);
  return _reconcileMobileThreadOrder(merged);
}

export function _mobileHistoryHasProtectedLocalContinuity(messages = []) {
  return (Array.isArray(messages) ? messages : []).some((message) => message
    && (
      message.streaming === true
      || message._pmFinalReceived === true
      || message._pmRecoveryReplay === true
      || message._pmOptimistic === true
      || message._pmAdmissionPending === true
    ));
}

function _mobileShouldPreserveLocalHistoryContinuity(mapped, durableLocal) {
  const serverRows = Array.isArray(mapped) ? mapped : [];
  const localRows = Array.isArray(durableLocal) ? durableLocal : [];
  if (!localRows.length) return false;
  const durableServerCount = serverRows.filter((message) => message
    && (message.role === 'user' || message.role === 'ai')).length;
  // A transient empty/short response is not permission to erase a transcript
  // already painted from the recovery cache. The server-side history write is
  // itself merge-preserving, so retaining the richer local copy is safe here.
  if (!durableServerCount || localRows.length > durableServerCount) return true;
  const latestServerUser = [...serverRows].reverse().find((message) => message?.role === 'user') || null;
  const latestLocalUser = [...localRows].reverse().find((message) => message?.role === 'user') || null;
  const serverUserTimestamp = Number(latestServerUser?.timestamp || 0) || 0;
  const localUserTimestamp = Number(latestLocalUser?.timestamp || 0) || 0;
  // Equal-sized pages can still be stale when a refresh races the durable
  // history write for the newest prompt. The local prompt is the continuity
  // boundary for the active turn, so do not let that older page roll it back.
  if (localUserTimestamp > serverUserTimestamp + 500) return true;
  const localRequestId = String(latestLocalUser?._clientRequestId || '').trim();
  if (localRequestId && !serverRows.some((message) => message?.role === 'user'
    && String(message?._clientRequestId || '').trim() === localRequestId)) return true;
  // Equal-length snapshots can still replace a recovered row with a newer
  // server row while the replay/final frame is settling. Keep the local
  // continuity markers in that case as well.
  return _mobileHistoryHasProtectedLocalContinuity(localRows);
}

function _foldMobileOrphanedFileChangeRows(thread) {
  const rows = Array.isArray(thread) ? thread : [];
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1];
    const orphan = rows[index];
    if (previous?.role !== 'ai' || !(previous.streaming === true || _mobileAssistantHasVisibleAnswer(previous))
      || orphan?.role !== 'ai' || orphan.streaming === true
      || orphan.questionRequest || !orphan.fileChanges
      || String(orphan.content || orphan.body?.text || '').trim()
      || (Array.isArray(orphan.processEntries) && orphan.processEntries.length)
      || (Array.isArray(orphan.liveTraceEntries) && orphan.liveTraceEntries.length)
      || (Array.isArray(orphan.richArtifacts) && orphan.richArtifacts.length)) continue;
    previous.fileChanges = _mergeMobileFileChangeSummaries(previous.fileChanges, orphan.fileChanges);
    rows.splice(index, 1);
    index -= 1;
  }
  return rows;
}

export function _mergeMobileSessionThreadWithLocal(sessionId, serverHistory, localThread, options = {}) {
  const mapped = _mapServerHistoryToMobile(serverHistory);
  const local = Array.isArray(localThread) ? localThread : [];
  _mergeMobileGatewayRestartContinuity(mapped, local);
  const durableLocal = local.filter((message, index) => message
    && (message.role === 'user' || message.role === 'ai')
    && !_isMobileHiddenVoiceDraftMessage(message, index));
  // `/api/sessions/:id` deliberately returns a bounded tail on mobile. Keep
  // every already-loaded local transcript row when that response advertises
  // older history, or when recovery has a richer local snapshot. Otherwise a
  // cold reopen can render and cache only the tail, and a late stale response
  // can make recovered messages disappear while the user is typing.
  // Mobile session reads are snapshots, not deletion journals. In particular,
  // an app-resume freshness request or session_history_changed notification can
  // race the gateway's durable write and return an older branch with a plausible
  // total count. Never interpret that snapshot as permission to remove durable
  // rows that are already visible. Explicit edit/rerun flows truncate the local
  // thread before reconciliation, so merging the remaining local rows here still
  // respects intentional branch changes while making ordinary refresh monotonic.
  const preserveLocalHistory = durableLocal.length > 0 || options.preserveLocalHistory === true
    || _mobileShouldPreserveLocalHistoryContinuity(mapped, durableLocal);
  // Once a transcript has painted, its row order is the continuity spine.
  // Server timestamps and optimistic/mobile timestamps are not a shared clock;
  // sorting their union caused user/assistant rows to jump, disappear, or look
  // like consecutive assistant messages after hydration. Enrich the painted
  // rows from the server and append genuinely new durable rows monotonically.
  const base = preserveLocalHistory
    ? _mergeMobileHistoryRecords(durableLocal, mapped, { appendOnlyNewer: true, serverAuthoritativeText: true })
    : mapped;
  const merged = _mergeMobileThreadLocalArtifacts(base, local);
  _dedupeMobileUserTurns(merged);
  _dedupeMobileAdjacentAssistantReplies(merged);
  return _reconcileMobileThreadOrder(_foldMobileOrphanedFileChangeRows(_mergeMobilePinnedCompletedTurn(sessionId, merged)));
}

export function _clearMobileLiveRunForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  if (__pmChat.activeRuns && typeof __pmChat.activeRuns === 'object') delete __pmChat.activeRuns[sid];
  _clearMobileActiveRun(sid);
  _markMobileSessionRunning(sid, false);
  __pmChat.busy = Object.values(__pmChat.activeRuns || {}).some((run) => run?.busy);
  const thread = __pmChat.threads?.[sid];
  if (Array.isArray(thread)) {
    for (let i = thread.length - 1; i >= 0; i -= 1) {
      const msg = thread[i];
      if (msg?.streaming || _isMobileRestartContextPacketText(_mobileMessageCopyText(msg))) {
        thread.splice(i, 1);
      }
    }
  }
}
