// Detect and collapse duplicate turns.
import { isMobileDeliveryRow, orderMobileTurnDeliveries, repairMobileLiveRowPlacement } from '../../mobile-thread-order.js';
import { _activeMobileThread } from '../state.js';
import { _isMobileAssistantMessage, _reindexMobileThread } from './server-mapping.js';
import { _mobileMessageCopyText } from '../messages/markdown.js';
import {
  _mergeMobileAssistantTurnDetails, _mobileAssistantContentKey, _mobileAssistantHasVisibleAnswer, _mobileAssistantRichnessScore,
  _pruneMobileStaleStreamingTraceTurns,
} from './merge.js';
import { _collectMessageMedia, _mergeMobileMediaIntoMessage } from '../messages/media.js';
import { _repairMobileRealtimeExchangeOrder } from '../voice/runtime-bridge.js';

function _mobileMessageStableFingerprint(msg) {
  if (!msg || (msg.role !== 'user' && msg.role !== 'ai')) return '';
  const role = String(msg.role || '');
  const text = _mobileMessageCopyText(msg)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!text) return '';
  const attachments = [
    ...(Array.isArray(msg.attachmentPreviews) ? msg.attachmentPreviews : []),
    ...(Array.isArray(msg.body?.attachments) ? msg.body.attachments : []),
  ]
    .map((item) => String(item?.workspacePath || item?.path || item?.filePath || item?.name || '').trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',');
  const messageId = String(msg.messageId || '').trim();
  if (messageId && !messageId.startsWith('mobile-request:')) return `${role}|id:${messageId}`;
  const requestId = String(msg._clientRequestId || msg.clientRequestId || '').trim();
  const timestamp = Number(msg.timestamp || 0) || 0;
  if (!timestamp) return '';
  return `${role}|${requestId ? `request:${requestId}` : 'unidentified'}|${timestamp}|${text}|${attachments}`;
}

function _pruneMobileRoleGroupedDuplicateTail(thread) {
  const list = Array.isArray(thread) ? thread : [];
  if (list.length < 4) return list;
  let end = list.length - 1;
  while (end >= 0 && !(list[end]?.role === 'user' || list[end]?.role === 'ai')) end -= 1;
  if (end < 2) return list;
  const tailRole = list[end]?.role;
  let start = end;
  while (start > 0 && list[start - 1]?.role === tailRole) start -= 1;
  const tailLength = end - start + 1;
  if (tailLength < 2) return list;
  const earlier = new Set();
  for (let i = 0; i < start; i += 1) {
    const key = _mobileMessageStableFingerprint(list[i]);
    if (key) earlier.add(key);
  }
  if (!earlier.size) return list;
  let duplicateCount = 0;
  for (let i = start; i <= end; i += 1) {
    const key = _mobileMessageStableFingerprint(list[i]);
    if (key && earlier.has(key)) duplicateCount += 1;
  }
  if (duplicateCount < tailLength || duplicateCount < 2) return list;
  list.splice(start, tailLength);
  return list;
}

export function _mobileThreadLooksRoleGrouped(thread) {
  const list = Array.isArray(thread) ? thread : [];
  const before = list.length;
  const clone = list.map((msg) => ({ ...msg }));
  _pruneMobileRoleGroupedDuplicateTail(clone);
  return clone.length < before;
}

export function _reconcileMobileThreadOrder(thread) {
  const list = Array.isArray(thread) ? thread : [];
  // Invariant: one thread slot per row object. A repeated reference is one
  // live row rendered twice; keep the occurrence after its owning prompt.
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const first = list.indexOf(list[index]);
    if (first !== index) list.splice(first, 1);
  }
  _pruneMobileRoleGroupedDuplicateTail(list);
  // A dropped transport can leave a finalized, trace-only failure row just
  // before the recovered live row for the same user prompt. It is one turn,
  // even if the reconnect allocated a new runtime/request id.
  for (let index = list.length - 2; index >= 0; index -= 1) {
    const failed = list[index];
    const resumed = list[index + 1];
    if (failed?.role !== 'ai' || resumed?.role !== 'ai') continue;
    const isRestartInterruption = /^\[Interrupted by gateway restart\]/i.test(_mobileMessageCopyText(failed));
    if (_mobileAssistantHasVisibleAnswer(failed) && !isRestartInterruption) continue;
    const oldEntries = [
      ...(Array.isArray(failed.processEntries) ? failed.processEntries : []),
      ...(Array.isArray(failed.liveTraceEntries) ? failed.liveTraceEntries : []),
    ];
    const isDropped = oldEntries.some((entry) => /(?:tool failed:\s*)?connection dropped/i.test(
      String(entry?.text || entry?.content || entry?.message || ''),
    ));
    if ((!isDropped && !isRestartInterruption)
      || !(resumed.streaming === true || _mobileAssistantHasVisibleAnswer(resumed))) continue;
    const cleanEntries = (entries) => (Array.isArray(entries) ? entries : []).filter((entry) =>
      !/(?:tool failed:\s*)?connection dropped/i.test(String(entry?.text || entry?.content || entry?.message || '')));
    _mergeMobileAssistantTurnDetails(resumed, {
      ...failed,
      _clientRequestId: resumed._clientRequestId,
      body: { ...(failed.body || {}), text: '' },
      content: '',
      processEntries: cleanEntries(failed.processEntries),
      liveTraceEntries: cleanEntries(failed.liveTraceEntries),
    }, { preserveTargetText: true });
    if (resumed.streaming === true) {
      resumed.workEndedAt = 0;
      resumed.workDurationMs = undefined;
    }
    list.splice(index, 1);
  }
  _dedupeMobileAssistantTurns(list);
  // Recovery can surface the live "Working for..." row with a zero/stale
  // timestamp ahead of older history. Pin it after its owning prompt (or the
  // thread end) and fold stale duplicates of the same request.
  repairMobileLiveRowPlacement(list, {
    merge: (target, source) => _mergeMobileAssistantTurnDetails(target, source, { preserveTargetText: true }),
    hasVisibleAnswer: _mobileAssistantHasVisibleAnswer,
  });
  // A recovery refresh can briefly return the completed assistant before the
  // matching user record. Stable request identity makes the intended pair
  // unambiguous, so restore user -> assistant ordering before rendering.
  // Older history syncs stored several completed replies before the prompts
  // they answered. Move only an exact request-ID reply, leaving user turns in
  // their durable order and avoiding a timestamp-based reshuffle.
  for (let userIndex = 0; userIndex < list.length; userIndex += 1) {
    const user = list[userIndex];
    if (user?.role !== 'user') continue;
    const requestId = String(user._clientRequestId || '').trim();
    if (!requestId) continue;
    const assistantIndex = list.findIndex((message, index) => index < userIndex
      && _isMobileAssistantMessage(message)
      && String(message._clientRequestId || '').trim() === requestId);
    if (assistantIndex < 0) continue;
    const [reply] = list.splice(assistantIndex, 1);
    list.splice(list.indexOf(user) + 1, 0, reply);
  }
  _repairMobileRealtimeExchangeOrder(list);
  // delivery_send rows land in history while the turn streams; keep them
  // after that turn's assistant row (see mobile-thread-order.js).
  orderMobileTurnDeliveries(list);
  _reindexMobileThread(list);
  return list;
}

function _dedupeMobileAssistantTurns(thread = _activeMobileThread()) {
  const list = Array.isArray(thread) ? thread : [];
  _pruneMobileStaleStreamingTraceTurns(list);
  const seen = new Map();
  const seenRequests = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    const requestId = _isMobileAssistantMessage(msg) ? String(msg._clientRequestId || '').trim() : '';
    const previousRequestTurn = requestId ? seenRequests.get(requestId) : null;
    const requestIndex = previousRequestTurn ? list.indexOf(previousRequestTurn) : -1;
    // A phone-synced partial copy of a turn and the gateway's own final answer
    // for the same request are one turn, even when the partial's text/kind
    // make them look distinct (e.g. "Restarting now..." before a restart).
    const serverFinalPair = requestIndex >= 0
      && (msg?._pmServerAuthoredFinal === true) !== (previousRequestTurn?._pmServerAuthoredFinal === true)
      && !String(msg?.workflowPart || previousRequestTurn?.workflowPart || '').trim();
    if (requestIndex >= 0 && (serverFinalPair || _mobileMessagesRepresentSameTurn(previousRequestTurn, msg))) {
      const previous = previousRequestTurn;
      // A continuation can legitimately reuse the transport request id after
      // the user steers or resumes a turn. A user row is a hard conversation
      // boundary: never fold the later assistant response back into the older
      // one merely because their transport identity matches.
      const separatedByUser = list.slice(requestIndex + 1, i).some((turn) => turn?.role === 'user');
      if (separatedByUser) {
        seenRequests.set(requestId, msg);
        const contentKey = _mobileAssistantContentKey(msg);
        if (contentKey) seen.set(contentKey, i);
        continue;
      }
      const keepCurrent = _mobileAssistantRichnessScore(msg) > _mobileAssistantRichnessScore(previous);
      const keepIndex = keepCurrent ? i : requestIndex;
      const dropIndex = keepCurrent ? requestIndex : i;
      _mergeMobileAssistantTurnDetails(list[keepIndex], list[dropIndex]);
      list.splice(dropIndex, 1);
      seenRequests.set(requestId, list[keepCurrent ? dropIndex : requestIndex]);
      i -= 1;
      continue;
    }
    if (requestId) seenRequests.set(requestId, msg);
    const key = _mobileAssistantContentKey(msg);
    if (!key) continue;
    const prevIndex = seen.get(key);
    if (prevIndex == null) {
      seen.set(key, i);
      continue;
    }
    const previous = list[prevIndex];
    const separatedByUser = list.slice(prevIndex + 1, i).some((turn) => turn?.role === 'user');
    const previousRequestId = String(previous?._clientRequestId || '').trim();
    const previousId = String(previous?.messageId || '').trim();
    const currentId = String(msg?.messageId || '').trim();
    const sameDurableId = previousId && currentId && previousId === currentId;
    const sameRequest = requestId && previousRequestId && requestId === previousRequestId;
    const sameTimestamp = Number(previous?.timestamp || 0) > 0
      && Number(previous?.timestamp || 0) === Number(msg?.timestamp || 0);
    if (separatedByUser
      || (requestId && previousRequestId && requestId !== previousRequestId)
      || (previousId && currentId && previousId !== currentId)
      || !(sameDurableId || sameRequest || sameTimestamp)) {
      seen.set(key, i);
      continue;
    }
    const keepCurrent = _mobileAssistantRichnessScore(msg) > _mobileAssistantRichnessScore(previous);
    const keepIndex = keepCurrent ? i : prevIndex;
    const dropIndex = keepCurrent ? prevIndex : i;
    _mergeMobileAssistantTurnDetails(list[keepIndex], list[dropIndex]);
    list.splice(dropIndex, 1);
    seen.set(key, keepCurrent ? dropIndex : prevIndex);
    i -= 1;
  }
  return list;
}

export function _mobileMessagesRepresentSameTurn(a, b) {
  // Reflexive: a live row with no request id and no text yet (fresh recovery
  // placeholder) must still match itself, or the local-artifact merge pushes
  // the same object twice and it paints above and below its prompt.
  if (a && a === b) return true;
  if (!a || !b || String(a.role || '') !== String(b.role || '')) return false;
  const aRequest = String(a._clientRequestId || '').trim();
  const bRequest = String(b._clientRequestId || '').trim();
  if (aRequest && bRequest && aRequest !== bRequest) return false;
  const aGoalTurn = String(a.goalTurnId || '').trim();
  const bGoalTurn = String(b.goalTurnId || '').trim();
  if (aGoalTurn && bGoalTurn) return aGoalTurn === bGoalTurn;
  const aMessageId = String(a.messageId || '').trim();
  const bMessageId = String(b.messageId || '').trim();
  if (aMessageId && bMessageId && aMessageId === bMessageId) return true;
  const requestIdentityMatches = !!aRequest && !!bRequest && aRequest === bRequest;
  // The cached optimistic row often has no messageId while the hydrated row
  // does. Do not reject a matching request identity just because the server
  // assigned a new id during reconnect.
  if (aMessageId && bMessageId && aMessageId !== bMessageId
    && (!requestIdentityMatches || (!aMessageId.startsWith('mobile-request:')
      && !bMessageId.startsWith('mobile-request:')))) return false;
  const aWorkflowPart = String(a.workflowPart || '').trim();
  const bWorkflowPart = String(b.workflowPart || '').trim();
  const aWorkflowGroup = String(a.workflowGroupId || '').trim();
  const bWorkflowGroup = String(b.workflowGroupId || '').trim();
  if (aWorkflowPart || bWorkflowPart || aWorkflowGroup || bWorkflowGroup) {
    if (!aWorkflowPart || !bWorkflowPart || aWorkflowPart !== bWorkflowPart) return false;
    if ((aWorkflowGroup || bWorkflowGroup) && (!aWorkflowGroup || aWorkflowGroup !== bWorkflowGroup)) return false;
  }
  const aKind = String(a.messageKind || '').trim();
  const bKind = String(b.messageKind || '').trim();
  if (aKind || bKind) {
    if (!aKind || aKind !== bKind) return false;
  }
  const aText = _mobileMessageCopyText(a).replace(/\s+/g, ' ').trim();
  const bText = _mobileMessageCopyText(b).replace(/\s+/g, ' ').trim();
  if (aRequest || bRequest) {
    if (!requestIdentityMatches) return false;
    // Request ids identify a transport run, not necessarily one durable row.
    // Continuations can reuse them. Only coalesce populated rows when their
    // content is equal or one is the streamed prefix of the other.
    if (aText && bText) {
      return aText === bText || aText.startsWith(bText) || bText.startsWith(aText);
    }
    return true;
  }
  // sourceIndex is only an offset within one gateway page. Two different
  // pages both start at zero, so matching it replaced the newer transcript
  // with unrelated earlier messages during pagination.
  const aAt = Number(a.timestamp || 0);
  const bAt = Number(b.timestamp || 0);
  return !!aText && aText === bText
    && aAt > 0 && bAt > 0 && aAt === bAt;
}

function _mobileUserAttachmentSignature(msg) {
  const attachments = [
    ...(Array.isArray(msg?.attachmentPreviews) ? msg.attachmentPreviews : []),
    ...(Array.isArray(msg?.body?.attachments) ? msg.body.attachments : []),
  ];
  const keys = attachments.map((item) => {
    const path = String(item?.workspacePath || item?.path || item?.filePath || '').trim().toLowerCase();
    const name = String(item?.name || item?.file_name || item?.fileName || '').trim().toLowerCase();
    const mime = String(item?.mimeType || item?.type || '').trim().toLowerCase();
    return `${path || name}|${mime}`;
  }).filter((key) => key !== '|');
  return [...new Set(keys)].sort().join(';;');
}

export function _mergeMobileUserTurnDetails(target, source) {
  if (!target || !source || target === source) return target;
  if (source.channelLabel === 'timer') target.channelLabel = 'timer';
  const targetBody = target.body && typeof target.body === 'object' ? target.body : { text: '' };
  const sourceText = _mobileMessageCopyText(source);
  const targetText = _mobileMessageCopyText(target);
  if ((!targetText
    || /^attached file\(s\)$/i.test(targetText)
    || /^please review the attached file\(s\)\.?$/i.test(targetText)) && sourceText) {
    targetBody.text = sourceText;
    target.content = sourceText;
  }
  const sourceAttachments = [
    ...(Array.isArray(source?.attachmentPreviews) ? source.attachmentPreviews : []),
    ...(Array.isArray(source?.body?.attachments) ? source.body.attachments : []),
  ];
  const targetAttachments = [
    ...(Array.isArray(target?.attachmentPreviews) ? target.attachmentPreviews : []),
    ...(Array.isArray(targetBody.attachments) ? targetBody.attachments : []),
  ];
  if (sourceAttachments.length || targetAttachments.length) {
    const seen = new Set();
    const merged = [...targetAttachments, ...sourceAttachments].filter((item) => {
      const key = `${String(item?.workspacePath || item?.path || item?.filePath || item?.name || '').trim().toLowerCase()}|${String(item?.size || item?.bytes || '').trim()}`;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    targetBody.attachments = merged;
    target.attachmentPreviews = merged;
  }
  if (!String(target._clientRequestId || '').trim() && String(source._clientRequestId || '').trim()) {
    target._clientRequestId = String(source._clientRequestId).trim();
  }
  if (!target.uploadState && source.uploadState) target.uploadState = source.uploadState;
  target.timestamp = Math.min(Number(target.timestamp || Date.now()), Number(source.timestamp || Date.now()));
  return target;
}

export function _mobileUserTurnsRepresentSameSend(a, b) {
  if (!a || !b || a.role !== 'user' || b.role !== 'user') return false;
  const aRequest = String(a._clientRequestId || '').trim();
  const bRequest = String(b._clientRequestId || '').trim();
  const aText = _mobileMessageCopyText(a).replace(/\s+/g, ' ').trim().toLowerCase();
  const bText = _mobileMessageCopyText(b).replace(/\s+/g, ' ').trim().toLowerCase();
  if (aRequest && bRequest && aRequest !== bRequest) return false;
  if (!aText || aText !== bText) return false;
  if (_mobileUserAttachmentSignature(a) !== _mobileUserAttachmentSignature(b)) return false;
  const aAt = Number(a.timestamp || 0);
  const bAt = Number(b.timestamp || 0);
  return aAt > 0 && bAt > 0
    && (aRequest && bRequest ? Math.abs(aAt - bAt) < 15_000 : aAt === bAt);
}

export function _dedupeMobileUserTurns(thread) {
  const list = Array.isArray(thread) ? thread : [];
  for (let i = 0; i < list.length; i += 1) {
    const current = list[i];
    if (!current || current.role !== 'user') continue;
    for (let j = i - 1; j >= 0; j -= 1) {
      const previous = list[j];
      if (!previous || previous.role !== 'user') continue;
      if (!_mobileUserTurnsRepresentSameSend(previous, current)) break;
      _mergeMobileUserTurnDetails(previous, current);
      list.splice(i, 1);
      i -= 1;
      break;
    }
  }
  return list;
}

// A settled reply can reach the thread twice: once as the painted local row
// and once as the gateway row, when their identities never line up (one copy
// without a request id, a server-only messageKind, differing steer row ids).
// The history merge then keeps both and they paint back to back, each with
// its own action row. Collapse only adjacent, settled, non-delivery replies
// with the same substantial text and compatible request ids, keeping the
// first row and folding the other's details into it. This also repairs
// duplicates already saved in the phone's thread cache.
const PM_MOBILE_DUPLICATE_REPLY_MIN_CHARS = 40;
const PM_MOBILE_DUPLICATE_REPLY_WINDOW_MS = 30 * 60 * 1000;
// One chat runs one turn at a time, so two copies whose work overlaps are one
// turn. This identifies timer and other gateway-started turns, which have no
// request id.
function _mobileReplyWorkOverlaps(previous, current) {
  const a = Number(previous.workStartedAt);
  const b = Number(current.workStartedAt);
  const end = Math.min(Number(previous.workEndedAt || 0), Number(current.workEndedAt || 0));
  return a > 0 && b > 0 && Math.max(a, b) < end;
}

function _mobileAdjacentRepliesAreSameTurn(previous, current) {
  if (previous?.role !== 'ai' || current?.role !== 'ai') return false;
  if (previous.streaming === true || current.streaming === true) return false;
  if (isMobileDeliveryRow(previous) || isMobileDeliveryRow(current)) return false;
  if (previous.approvalRequest || current.approvalRequest || previous.questionRequest || current.questionRequest) return false;
  const previousRequest = String(previous._clientRequestId || previous.clientRequestId || '').trim();
  const currentRequest = String(current._clientRequestId || current.clientRequestId || '').trim();
  if (previousRequest && currentRequest && previousRequest !== currentRequest) return false;
  const savedId = row => row.messageId && !String(row.messageId).startsWith('mobile-request:');
  if (savedId(previous) && savedId(current) && previous.messageId !== current.messageId) return false;
  const previousGoal = String(previous.goalTurnId || '').trim();
  const currentGoal = String(current.goalTurnId || '').trim();
  if (previousGoal && currentGoal && previousGoal !== currentGoal) return false;
  const sameWork = _mobileReplyWorkOverlaps(previous, current);
  if (!sameWork && !previousRequest && !currentRequest && !(previous.messageId && previous.messageId === current.messageId)) return false;
  const previousText = _mobileMessageCopyText(previous).replace(/\s+/g, ' ').trim();
  if (previousText.length < PM_MOBILE_DUPLICATE_REPLY_MIN_CHARS) return false;
  if (previousText !== _mobileMessageCopyText(current).replace(/\s+/g, ' ').trim()) return false;
  if (sameWork) return true;
  const previousAt = Number(previous.timestamp || 0);
  const currentAt = Number(current.timestamp || 0);
  return !(previousAt > 0 && currentAt > 0 && Math.abs(previousAt - currentAt) > PM_MOBILE_DUPLICATE_REPLY_WINDOW_MS);
}

export function _dedupeMobileAdjacentAssistantReplies(thread) {
  const list = Array.isArray(thread) ? thread : [];
  for (let i = 1; i < list.length; i += 1) {
    const previous = list[i - 1];
    const current = list[i];
    if (!_mobileAdjacentRepliesAreSameTurn(previous, current)) continue;
    // Keep the gateway identity when only the duplicate carries it.
    const previousId = String(previous.messageId || '').trim();
    const currentId = String(current.messageId || '').trim();
    if (currentId && (!previousId || previousId.startsWith('mobile-request:'))) previous.messageId = currentId;
    if (!previous._clientRequestId && current._clientRequestId) previous._clientRequestId = current._clientRequestId;
    if (!previous.messageKind && current.messageKind) previous.messageKind = current.messageKind;
    _mergeMobileAssistantTurnDetails(previous, current, { preserveTargetText: true });
    _mergeMobileMediaIntoMessage(previous, _collectMessageMedia(current));
    list.splice(i, 1);
    i -= 1;
  }
  return list;
}
