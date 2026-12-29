// Merge and de-duplicate server and local chat history.
import { isManualCompactRow, manualCompactMergeKey } from '../../../features/chat/core/manual-compact.js';
import { fillMissingRowFields, userRowIdentity } from '../../../features/chat/core/chat-user-row-identity.js';
import { deliveryMergeKey, mergeDeliveryRowFiles } from '../../../features/chat/runtime/desktop-delivery-row.js';
import { isAssistantLikeMessage, isInternalChatMessage } from './session-store.js';
import { processEntriesForMessage } from '../stream/process-log.js';

function chatMessageMergeKey(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const manualCompactKey = manualCompactMergeKey(msg);
  if (manualCompactKey) return manualCompactKey;
  const deliveryKey = deliveryMergeKey(msg);
  if (deliveryKey) return deliveryKey;
  const role = String(msg.role || '');
  const content = String(msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const bucket = Math.floor(Number(msg.timestamp || 0) / 5000);
  return `${role}|${bucket}|${content}`;
}

export function normalizeChatHistoryTimestamps(history) {
  let lastTimestamp = 0;
  return (Array.isArray(history) ? history : []).map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const msg = { ...raw };
    const numeric = Number(msg.timestamp);
    if (Number.isFinite(numeric) && numeric > 0) {
      lastTimestamp = Math.max(lastTimestamp, numeric);
      msg.timestamp = numeric;
      return msg;
    }
    lastTimestamp = Math.max(lastTimestamp + 1, Date.now());
    msg.timestamp = lastTimestamp;
    return msg;
  });
}

function stabilizeChatHistoryOrder(history) {
  const normalized = normalizeChatHistoryTimestamps(history);
  return normalized.sort((a, b) => Number(a?.timestamp || 0) - Number(b?.timestamp || 0));
}

function assistantContentMergeKey(msg) {
  if (!isAssistantLikeMessage(msg)) return '';
  if (isManualCompactRow(msg)) return '';
  if (msg?.workflowGroupId || msg?.workflowPart) return '';
  // Keyed deliveries merge by gateway id: two deliveries with the same caption
  // stay two rows, and one delivery with a changed caption stays one row.
  const deliveryKey = deliveryMergeKey(msg);
  if (deliveryKey) return deliveryKey;
  const content = String(msg?.content || '').replace(/\s+/g, ' ').trim();
  return content ? `assistant|${content}` : '';
}

function normalizedChatText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isRestartContextPacketMessage(msg) {
  if (!isAssistantLikeMessage(msg)) return false;
  const content = String(msg?.content || '').trim();
  if (/^Restart Context Packet\b/i.test(content)) return true;
  const entries = processEntriesForMessage(msg);
  return entries.some((entry) => entry?.extra?.packetType === 'restart_context_packet');
}

function isGatewayRestartCheckpointMessage(msg) {
  if (!isAssistantLikeMessage(msg)) return false;
  const content = String(msg?.content || '').trim();
  return /^\[(?:Interrupted by gateway restart|Hot restart checkpoint: planned by this chat)\]/i.test(content);
}

function isNoResponseReceivedAssistantMessage(msg) {
  if (!isAssistantLikeMessage(msg)) return false;
  return /^no response received\.?$/i.test(String(msg?.content || '').trim());
}

function isStoppedByUserAssistantMessage(msg) {
  if (!isAssistantLikeMessage(msg)) return false;
  const content = String(msg?.content || '').trim();
  return /^\[(?:Stopped by user|Generation stopped by user|Stopped by user while thinking|Generation stopped)\]/i.test(content);
}

function restartPacketSubject(msg) {
  const content = String(msg?.content || '');
  const match = content.match(/Interrupted by user while I was working on:\s*([^\n]+)/i);
  return normalizedChatText(match?.[1] || '');
}

function nearestPreviousUserText(history, index) {
  for (let i = index - 1; i >= 0; i--) {
    if (String(history[i]?.role || '') === 'user') return normalizedChatText(history[i]?.content || '');
  }
  return '';
}

function hasStoppedBubbleForRestartPacket(history, packet) {
  const subject = restartPacketSubject(packet);
  if (!subject) return false;
  for (let i = 0; i < history.length; i++) {
    const msg = history[i];
    if (!isStoppedByUserAssistantMessage(msg)) continue;
    const prevUser = nearestPreviousUserText(history, i);
    if (prevUser && (prevUser === subject || prevUser.includes(subject) || subject.includes(prevUser))) return true;
  }
  return false;
}

const mergeSameUserRow = (target, source) => fillMissingRowFields(mergeChatMessageMetadata(target, source), source);

function userDuplicateKey(msg) {
  if (String(msg?.role || '') !== 'user') return '';
  const content = normalizedChatText(msg?.content || '');
  if (!content) return '';
  let attachments = '';
  try {
    attachments = Array.isArray(msg?.attachmentPreviews) && msg.attachmentPreviews.length
      ? JSON.stringify(msg.attachmentPreviews.map((item) => ({
          name: item?.name || '',
          path: item?.path || item?.canvasPath || '',
          size: item?.size || 0,
        })))
      : '';
  } catch {
    attachments = '';
  }
  return `user|${content}|${attachments}`;
}

function shouldDropDuplicateUserMessage(existing, candidate) {
  const a = Number(existing?.timestamp || 0);
  const b = Number(candidate?.timestamp || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return true;
  return Math.abs(a - b) <= 120000;
}

export function reconcileChatHistoryAfterMerge(history) {
  const source = Array.isArray(history) ? history.filter((msg) => msg && typeof msg === 'object' && !isInternalChatMessage(msg)) : [];
  const out = [];
  const seenUsers = new Map();
  const seenUserIds = new Map();
  const hasGatewayRestartCheckpoint = source.some(isGatewayRestartCheckpointMessage);
  for (const raw of source) {
    const msg = { ...raw };
    if (hasGatewayRestartCheckpoint && isNoResponseReceivedAssistantMessage(msg)) continue;
    if (isRestartContextPacketMessage(msg) && !Array.isArray(msg.fileChanges?.files)) {
      // The server stores a stopped turn's tool stream on this packet row. It
      // used to be dropped outright, so after a reload (or a stop from another
      // device) the stopped turn lost its whole stream. Hand the trace to the
      // turn's own stopped bubble, or keep a stopped bubble carrying it.
      const packetRequest = String(msg.clientRequestId || msg._clientRequestId || '').trim();
      let owner = null;
      for (let i = out.length - 1; i >= 0; i -= 1) {
        const candidate = out[i];
        if (String(candidate?.role || '').toLowerCase() === 'user') break;
        if (!isAssistantLikeMessage(candidate)) continue;
        const candidateRequest = String(candidate.clientRequestId || candidate._clientRequestId || '').trim();
        if (packetRequest && candidateRequest && candidateRequest !== packetRequest) continue;
        owner = candidate;
        break;
      }
      const packetTrace = Array.isArray(msg.liveTraceEntries) ? msg.liveTraceEntries : [];
      if (owner) {
        if (packetTrace.length) owner.liveTraceEntries = mergeRecoveredTraceLists(owner.liveTraceEntries, packetTrace).slice(-1500);
        continue;
      }
      if (!packetTrace.length) continue;
      out.push({
        role: 'assistant',
        content: '[Stopped by user]\n\nProcess log preserved.',
        timestamp: msg.timestamp,
        workStartedAt: msg.workStartedAt,
        workEndedAt: msg.workEndedAt,
        workDurationMs: msg.workDurationMs,
        clientRequestId: packetRequest || undefined,
        liveTraceEntries: packetTrace,
      });
      continue;
    }
    const userId = userRowIdentity(msg);
    if (userId && seenUserIds.has(userId)) {
      mergeSameUserRow(out[seenUserIds.get(userId)], msg);
      continue;
    }
    const userKey = userDuplicateKey(msg);
    if (userKey) {
      const existingIndex = seenUsers.get(userKey);
      if (existingIndex !== undefined) {
        const existing = out[existingIndex];
        if (shouldDropDuplicateUserMessage(existing, msg)) {
          out[existingIndex] = chatMessageRichnessScore(msg) > chatMessageRichnessScore(existing)
            ? mergeChatMessageMetadata(msg, existing)
            : mergeChatMessageMetadata(existing, msg);
          if (userId) seenUserIds.set(userId, existingIndex);
          continue;
        }
      }
      seenUsers.set(userKey, out.length);
    }
    if (userId) seenUserIds.set(userId, out.length);
    out.push(msg);
  }
  // A partial cache can contain the completed reply before hydration adds its prompt.
  // Anchor by request, not by wall clock (uploads, steers and recovery have independent times).
  const replies = new Map();
  const before = new Map();
  const moved = new Set();
  for (const row of out) {
    const identity = userRowIdentity(row);
    const id = identity.startsWith('req:') ? identity.slice(4) : String(row.clientRequestId || row._clientRequestId || '').trim();
    if (!id || row.workflowGroupId?.startsWith?.('voice_exchange_')) continue;
    if (isAssistantLikeMessage(row) && !replies.has(id)) replies.set(id, row);
    if (identity === `req:${id}` && row.channelLabel !== 'steer' && replies.has(id) && !before.has(replies.get(id))) {
      before.set(replies.get(id), row);
      moved.add(row);
    }
  }
  return moved.size ? out.flatMap(row => moved.has(row) ? [] : before.has(row) ? [before.get(row), row] : [row]) : out;
}

function chatMessageRichnessScore(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  return [
    processEntriesForMessage(msg).length ? 100 : 0,
    Array.isArray(msg.liveTraceEntries) ? Math.min(100, msg.liveTraceEntries.length) : 0,
    String(msg.toolLog || '').trim() ? 20 : 0,
    String(msg.thinking || '').trim() ? 8 : 0,
    Array.isArray(msg.artifacts) ? msg.artifacts.length : 0,
    Array.isArray(msg.generatedImages) ? msg.generatedImages.length : 0,
    Array.isArray(msg.generatedVideos) ? msg.generatedVideos.length : 0,
    Array.isArray(msg.canvasFiles) ? msg.canvasFiles.length : 0,
    Array.isArray(msg.fileChanges?.files) ? msg.fileChanges.files.length : 0,
    Array.isArray(msg.productCarousel?.items) ? msg.productCarousel.items.length : 0,
    Array.isArray(msg.richArtifacts) ? msg.richArtifacts.length : 0,
    msg.goalCompletionReport ? 12 : 0,
  ].reduce((sum, value) => sum + value, 0);
}

// Same result as collapsing all whitespace, trimming and slicing, without
// rewriting a whole tool result to keep its first few words.
function collapsedPrefix(text, max) {
  const head = text.slice(0, max * 4).replace(/\s+/g, ' ').trimStart();
  return head.length > max ? head.slice(0, max) : text.replace(/\s+/g, ' ').trim().slice(0, max);
}

function recoveredTraceEntryKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const id = String(entry.id || '').trim();
  if (id) return `id:${id}`;
  const activity = entry.activity && typeof entry.activity === 'object' ? entry.activity : {};
  const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const type = String(entry.type || activity.kind || '').toLowerCase();
  const action = String(activity.action || extra.action || extra.toolName || entry.action || entry.toolName || '').trim();
  const text = collapsedPrefix(String(entry.text || entry.content || entry.message || ''), 320);
  const time = String(entry.ts || entry.time || entry.timestamp || '').trim();
  return `${type}|${action}|${text}|${time}`;
}

function mergeRecoveredTraceEntryValues(existing, incoming) {
  if (!existing || typeof existing !== 'object') return incoming;
  if (!incoming || typeof incoming !== 'object') return existing;
  const existingActivity = existing.activity && typeof existing.activity === 'object' ? existing.activity : null;
  const incomingActivity = incoming.activity && typeof incoming.activity === 'object' ? incoming.activity : null;
  return {
    ...existing,
    ...incoming,
    ...(existingActivity || incomingActivity
      ? { activity: { ...(existingActivity || {}), ...(incomingActivity || {}) } }
      : {}),
    extra: {
      ...(existing.extra && typeof existing.extra === 'object' ? existing.extra : {}),
      ...(incoming.extra && typeof incoming.extra === 'object' ? incoming.extra : {}),
    },
  };
}

export function mergeRecoveredTraceLists(...lists) {
  const out = [];
  const positions = new Map();
  for (const list of lists) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry || typeof entry !== 'object') continue;
      const key = recoveredTraceEntryKey(entry);
      if (!key) {
        out.push(entry);
        continue;
      }
      const existingIndex = positions.get(key);
      if (existingIndex === undefined) {
        positions.set(key, out.length);
        out.push(entry);
      } else {
        out[existingIndex] = mergeRecoveredTraceEntryValues(out[existingIndex], entry);
      }
    }
  }
  return out;
}

export function mergeChatMessageMetadata(target, source) {
  if (!target || !source) return target;
  const mergeTraceField = (key, limit = 0) => {
    const incoming = Array.isArray(source[key]) ? source[key] : [];
    if (!incoming.length) return;
    const merged = mergeRecoveredTraceLists(target[key], incoming);
    target[key] = limit > 0 ? merged.slice(-limit) : merged;
  };
  mergeTraceField('processEntries', 500);
  mergeTraceField('liveTraceEntries', 500);
  mergeDeliveryRowFiles(target, source);
  if (!target.toolLog && source.toolLog) target.toolLog = source.toolLog;
  if (!target.thinking && source.thinking) target.thinking = source.thinking;
  if (Array.isArray(source.artifacts) && source.artifacts.length && !target.artifacts?.length) target.artifacts = source.artifacts;
  if (Array.isArray(source.generatedImages) && source.generatedImages.length && !target.generatedImages?.length) target.generatedImages = source.generatedImages;
  if (Array.isArray(source.generatedVideos) && source.generatedVideos.length && !target.generatedVideos?.length) target.generatedVideos = source.generatedVideos;
  if (Array.isArray(source.canvasFiles) && source.canvasFiles.length && !target.canvasFiles?.length) target.canvasFiles = source.canvasFiles;
  if (Array.isArray(source.fileChanges?.files) && source.fileChanges.files.length && !target.fileChanges?.files?.length) target.fileChanges = source.fileChanges;
  if (source.productCarousel?.items?.length && !target.productCarousel?.items?.length) target.productCarousel = source.productCarousel;
  if (Array.isArray(source.richArtifacts) && source.richArtifacts.length && !target.richArtifacts?.length) target.richArtifacts = source.richArtifacts;
  if (!target.goalCompletionReport && source.goalCompletionReport) target.goalCompletionReport = source.goalCompletionReport;
  return target;
}

export function collapseDuplicateAssistantMessages(history) {
  const list = Array.isArray(history) ? history : [];
  const out = [];
  const byAssistantContent = new Map();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || isInternalChatMessage(raw)) continue;
    const msg = { ...raw };
    const key = assistantContentMergeKey(msg);
    const existingIndex = key ? byAssistantContent.get(key) : undefined;
    if (existingIndex !== undefined) {
      const existing = out[existingIndex];
      const richer = chatMessageRichnessScore(msg) > chatMessageRichnessScore(existing) ? msg : existing;
      const leaner = richer === msg ? existing : msg;
      out[existingIndex] = mergeChatMessageMetadata(richer, leaner);
      continue;
    }
    if (key) byAssistantContent.set(key, out.length);
    out.push(msg);
  }
  return out;
}

export function collapseDuplicateAssistantMessageEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const out = [];
  const byAssistantContent = new Map();
  for (const entry of list) {
    const msg = entry?.msg;
    if (!msg || typeof msg !== 'object' || isInternalChatMessage(msg)) continue;
    const key = assistantContentMergeKey(msg);
    const existingIndex = key ? byAssistantContent.get(key) : undefined;
    if (existingIndex !== undefined) {
      const existing = out[existingIndex];
      const richer = chatMessageRichnessScore(msg) > chatMessageRichnessScore(existing.msg) ? entry : existing;
      const leaner = richer === entry ? existing : entry;
      richer.msg = mergeChatMessageMetadata({ ...richer.msg }, leaner.msg);
      out[existingIndex] = richer;
      continue;
    }
    if (key) byAssistantContent.set(key, out.length);
    out.push(entry);
  }
  return out;
}

export function mergeServerAndLocalHistory(localHistory, serverHistory) {
  const merged = [];
  const byKey = new Map();
  const byAssistantContent = new Map();
  const byUserId = new Map();
  // Position of each merged row in the gateway's history. The gateway owns turn
  // order; local order only places rows the gateway does not have (yet).
  const serverIndex = new Map();
  let serverPosition = -1;
  const anchor = (row, source) => {
    if (source === 'server' && row && !serverIndex.has(row)) serverIndex.set(row, serverPosition);
  };
  const addOrMerge = (raw, source) => {
    if (!raw || typeof raw !== 'object' || isInternalChatMessage(raw)) return;
    const msg = {
      ...raw,
      role: raw.role,
      content: raw.content || '',
      timestamp: raw.timestamp || Date.now(),
    };
    const userId = userRowIdentity(msg);
    if (userId && byUserId.has(userId)) {
      const existingUser = byUserId.get(userId);
      mergeSameUserRow(existingUser, msg);
      anchor(existingUser, source);
      return;
    }
    if (userId) byUserId.set(userId, msg);
    const key = chatMessageMergeKey(msg);
    const contentKey = assistantContentMergeKey(msg);
    const existingByContent = contentKey ? byAssistantContent.get(contentKey) : null;
    if (existingByContent) {
      const richer = chatMessageRichnessScore(msg) > chatMessageRichnessScore(existingByContent) ? msg : existingByContent;
      const leaner = richer === msg ? existingByContent : msg;
      mergeChatMessageMetadata(richer, leaner);
      // The gateway's saved text wins for a keyed delivery (merged batch caption).
      if (source === 'server' && deliveryMergeKey(msg)) richer.content = msg.content;
      if (richer !== existingByContent) {
        const idx = merged.indexOf(existingByContent);
        if (idx >= 0) merged[idx] = richer;
        if (key) byKey.set(key, richer);
        byAssistantContent.set(contentKey, richer);
        if (serverIndex.has(existingByContent)) serverIndex.set(richer, serverIndex.get(existingByContent));
      }
      anchor(richer, source);
      return;
    }
    const existing = key ? byKey.get(key) : null;
    if (existing) {
      // The gateway owns /compact receipts and their compactStatus.
      if (source === 'server' && isManualCompactRow(msg)) {
        Object.assign(existing, msg);
        delete existing._manualCompactLocal;
        return;
      }
      if (String(existing.role || '') === 'user') mergeSameUserRow(existing, msg);
      else mergeChatMessageMetadata(existing, msg);
      if (userId && !byUserId.has(userId)) byUserId.set(userId, existing);
      anchor(existing, source);
      return;
    }
    if (key) byKey.set(key, msg);
    if (contentKey) byAssistantContent.set(contentKey, msg);
    anchor(msg, source);
    merged.push(msg);
  };
  const localOrdered = normalizeChatHistoryTimestamps(localHistory);
  const serverOrdered = normalizeChatHistoryTimestamps(serverHistory);
  const localHasVisibleInterruptedTurn = localOrdered.some(isStoppedByUserAssistantMessage);
  localOrdered.forEach((msg) => addOrMerge(msg, 'local'));
  serverOrdered.forEach((msg) => {
    serverPosition += 1;
    if (
      localHasVisibleInterruptedTurn
      && isRestartContextPacketMessage(msg)
      && !Array.isArray(msg.fileChanges?.files)
      && hasStoppedBubbleForRestartPacket(localOrdered, msg)
    ) return;
    addOrMerge(msg, 'server');
  });
  return reconcileChatHistoryAfterMerge(orderMergedHistoryByServer(merged, serverIndex));
}

// Rows the gateway also holds follow the gateway's order. A local-only row
// (streaming placeholder, unsynced steer, older cached page) stays right after
// the row it followed locally. Before this, a live user row recorded before
// history hydration kept index 0 and sat above every earlier turn, so the
// message looked like it vanished during long turns.
function orderMergedHistoryByServer(merged, serverIndex) {
  if (!serverIndex || serverIndex.size < 2) return merged;
  const anchored = merged.filter((row) => serverIndex.has(row));
  const inOrder = anchored.every((row, i) => i === 0 || serverIndex.get(anchored[i - 1]) <= serverIndex.get(row));
  if (inOrder) return merged;
  const leading = [];
  const followers = new Map();
  let previous = null;
  for (const row of merged) {
    if (serverIndex.has(row)) { previous = row; continue; }
    if (!previous) leading.push(row);
    else {
      if (!followers.has(previous)) followers.set(previous, []);
      followers.get(previous).push(row);
    }
  }
  const sorted = anchored
    .map((row, i) => ({ row, i }))
    .sort((a, b) => (serverIndex.get(a.row) - serverIndex.get(b.row)) || (a.i - b.i))
    .map(({ row }) => row);
  return [...leading, ...sorted.flatMap((row) => [row, ...(followers.get(row) || [])])];
}

function hasAssistantProcessBubbleAfterLastUser(history) {
  const list = Array.isArray(history) ? history : [];
  let lastUserIndex = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i]?.role || '') === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  return list.slice(lastUserIndex + 1).some((msg) => (
    isAssistantLikeMessage(msg) && processEntriesForMessage(msg).length > 0
  ));
}

export function buildRestartProcessPacketMessage(sess) {
  // Restart context packets are backend/process-log material only. The visible
  // chat surface should show the gateway interruption checkpoint plus the
  // restart follow-up, never a separate packet bubble.
  return null;
}
