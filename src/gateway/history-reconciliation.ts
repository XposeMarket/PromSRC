const INLINE_DATA_IMAGE_MARKDOWN = /!\[[^\]]*\]\(data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+\)/i;

/**
 * Older desktop builds fabricated a local row for every delivery_send image,
 * inlining the image as a base64 markdown data URL (~150 KB each, no id), and
 * then synced those rows back through POST /api/sessions/:id/history. The
 * gateway already keeps its own keyed delivery row with a file path, so these
 * copies are duplicates: hide them from clients and refuse them on sync.
 * Mirrors web-ui/src/features/chat/runtime/desktop-delivery-row.js.
 */
export function isLegacyInlineDeliveryRow(message: any): boolean {
  if (!message || typeof message !== 'object') return false;
  if (message.role !== 'assistant' && message.role !== 'ai') return false;
  if (String(message.messageId || '').trim()) return false;
  if (String(message.channelLabel || '').trim() !== 'delivery') return false;
  const kind = String(message.messageKind || '').trim();
  if (kind && kind !== 'delivery') return false;
  return INLINE_DATA_IMAGE_MARKDOWN.test(String(message.content || ''));
}

const INLINE_DATA_IMAGE_MARKDOWN_ALL = new RegExp(INLINE_DATA_IMAGE_MARKDOWN.source, 'gi');
// The old desktop row used this text when a delivery had no caption.
const LEGACY_DELIVERY_FALLBACK_TEXT = 'Screenshot/image delivered in Prometheus.';
const LEGACY_COPY_WINDOW_MS = 10 * 60_000;
const IMAGE_FILE_EXTENSION = /\.(?:png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?)$/i;

function isDeliveredImageFile(file: any): boolean {
  if (!file) return false;
  if (typeof file === 'string') return IMAGE_FILE_EXTENSION.test(file.trim());
  if (file.kind === 'image' || /^image\//i.test(String(file.mimeType || ''))) return true;
  return IMAGE_FILE_EXTENSION.test(String(file.path || file.name || file.fileName || '').trim());
}

/** Images (never PDFs or other files) a keyed delivery row holds. */
function keyedDeliveryImageCapacity(row: any): number {
  if (!row || typeof row !== 'object' || (row.role !== 'assistant' && row.role !== 'ai')) return 0;
  if (String(row.messageKind || '').trim() !== 'delivery' || !String(row.messageId || '').trim()) return 0;
  const files = Array.isArray(row.files) ? row.files.filter(Boolean) : [];
  if (files.length) return files.filter(isDeliveredImageFile).length;
  return (Array.isArray(row.canvasFiles) ? row.canvasFiles : []).filter(isDeliveredImageFile).length;
}

/**
 * Legacy inline copies that are provably redundant. Each copy is attributed on
 * its own to the nearest keyed delivery row with the same caption (or the
 * no-caption fallback) within 10 minutes, so the verdict for one copy never
 * depends on another copy. A keyed row hides its copies only when it holds at
 * least as many images as copies attributed to it; with more copies than
 * images some are not duplicates, so all of them stay (ambiguous rows are
 * kept). Removing hidden copies therefore never changes another copy's
 * verdict: GET, sync, hydrate, edit and reload are idempotent. A legacy row
 * with no counterpart is the only record of that delivery and stays visible.
 * Every read, page, edit offset and model-history path uses this one rule; the
 * result is keyed by row object, so pass the raw stored array.
 */
export function verifiedLegacyDeliveryCopies(history: any[]): Set<any> {
  const rows = Array.isArray(history) ? history : [];
  const copies = new Set<any>();
  const legacy = rows.filter(isLegacyInlineDeliveryRow);
  if (!legacy.length) return copies;
  const keyed = rows
    .map((row) => ({ row, capacity: keyedDeliveryImageCapacity(row), ts: Number(row?.timestamp) || 0, text: String(row?.content || '').trim() }))
    .filter((entry) => entry.capacity > 0 && entry.ts > 0);
  if (!keyed.length) return copies;
  const attributed = new Map<typeof keyed[number], any[]>();
  for (const row of legacy) {
    const ts = Number(row.timestamp) || 0;
    if (ts <= 0) continue;
    const text = String(row.content || '').replace(INLINE_DATA_IMAGE_MARKDOWN_ALL, '').trim();
    let best: typeof keyed[number] | null = null;
    let bestGap = Number.POSITIVE_INFINITY;
    for (const entry of keyed) {
      const gap = Math.abs(ts - entry.ts);
      const sameCaption = text === entry.text
        || ((!text || text === LEGACY_DELIVERY_FALLBACK_TEXT) && entry.text.startsWith('File ready:'));
      if (sameCaption && gap <= LEGACY_COPY_WINDOW_MS && gap < bestGap) { best = entry; bestGap = gap; }
    }
    if (best) attributed.set(best, [...(attributed.get(best) || []), row]);
  }
  for (const [entry, list] of attributed) {
    if (list.length <= entry.capacity) for (const row of list) copies.add(row);
  }
  return copies;
}

/** Rows a client, pager, edit offset or model sees: same rule everywhere. */
export function createVisibleHistoryPredicate(history: any[]): (row: any) => boolean {
  const copies = verifiedLegacyDeliveryCopies(history);
  return (row: any) => !isInternalBackgroundResult(row) && !copies.has(row);
}

export function visibleChatHistory(history: any[]): any[] {
  const rows = Array.isArray(history) ? history : [];
  return rows.filter(createVisibleHistoryPredicate(rows));
}

/**
 * History sync: drop only incoming legacy copies that a keyed delivery row (in
 * the sync or already stored) covers. The stored legacy rows the client did not
 * send still count toward the same keyed row, so a client that only saw some
 * copies cannot make the rest look covered. A sole copy is kept.
 */
export function withoutVerifiedLegacyDeliveryCopies(incoming: any[], stored: any[]): any[] {
  const rows = Array.isArray(incoming) ? incoming : [];
  if (!rows.some(isLegacyInlineDeliveryRow)) return rows;
  const incomingIds = new Set(rows.map((row) => String(row?.messageId || '').trim()).filter(Boolean));
  const legacyKey = (row: any) => `${Number(row?.timestamp) || 0}|${String(row?.content || '')}`;
  const incomingLegacy = new Set(rows.filter(isLegacyInlineDeliveryRow).map(legacyKey));
  const storedContext = (Array.isArray(stored) ? stored : []).filter((row) => (isLegacyInlineDeliveryRow(row)
    ? !incomingLegacy.has(legacyKey(row))
    : !incomingIds.has(String(row?.messageId || '').trim())));
  const copies = verifiedLegacyDeliveryCopies([...rows, ...storedContext]);
  return copies.size ? rows.filter((row) => !copies.has(row)) : rows;
}

/** Internal worker evidence belongs in model history, never user intent/UI. */
export function isInternalBackgroundResult(message: any): boolean {
  return message?.messageKind === 'background_agent_result';
}

/** Pure server-history reconciliation used by reconnecting/mobile clients. */
export function historyMessageMergeKey(msg: any): string {
  const role = msg?.role === 'assistant' || msg?.role === 'ai' ? 'assistant' : msg?.role === 'user' ? 'user' : '';
  // Realtime Voice rows: the exchange id is the identity and must win over any
  // message/request id a client attaches, or every exchange collapses into one.
  const earlyVoiceGroup = String(msg?.workflowGroupId || '').trim();
  const earlyVoicePart = String(msg?.workflowPart || '').trim();
  if (role && /^voice_exchange_/.test(earlyVoiceGroup) && /^voice_(?:user|assistant)$/.test(earlyVoicePart)) {
    return `${role}|voice:${earlyVoiceGroup}|${earlyVoicePart}`;
  }
  const messageId = String(msg?.messageId || msg?.id || '').trim();
  const syntheticRequest = /^mobile-request:(.+):(user|assistant|ai)$/.exec(messageId);
  if (role === 'user' && syntheticRequest?.[2] === 'user') return `user|client:${syntheticRequest[1]}`;
  if (role && messageId) return `${role}|id:${messageId}`;
  const clientRequestId = String(msg?.clientRequestId || msg?._clientRequestId || '').trim();
  if (role === 'user' && clientRequestId) return `${role}|client:${clientRequestId}`;
  const content = String(msg?.content || '').replace(/\s+/g, ' ').trim();
  if (!role || !content) return '';
  // Realtime Voice rows grow in place while the user keeps talking (and while
  // the reply streams). Each exchange owns exactly one voice_user and one
  // voice_assistant row, so the exchange id is the identity. Keying by text
  // made every partial transcript sync append another user bubble.
  const voiceGroup = String(msg?.workflowGroupId || '').trim();
  const voicePart = String(msg?.workflowPart || '').trim();
  if (/^voice_exchange_/.test(voiceGroup) && /^voice_(?:user|assistant)$/.test(voicePart)) {
    return `${role}|voice:${voiceGroup}|${voicePart}`;
  }
  const eventId = String(msg?.voiceInterruptionEventId || msg?.eventId || '').trim();
  if (eventId) return `${role}|event:${eventId}|${content}`;
  // One runtime request can produce multiple assistant segments after a steer.
  // Identical text sent twice is also two turns, so neither request nor text
  // alone is a safe fallback identity.
  if (clientRequestId) return `${role}|client:${clientRequestId}|${content}`;
  // A timestamp fallback on a saved reply must not be an exact key for an unstamped copy.
  if (role === 'assistant' && msg.taskTurnRuntimeId) return `${role}|bound:${JSON.stringify([msg.taskTurnRuntimeId,msg.taskTurnStreamId,msg.timestamp,content])}`;
  return `${role}|at:${Number(msg?.timestamp || 0) || 0}|${content}`;
}

function isRealtimeVoiceRow(msg: any): boolean {
  return /^voice_exchange_/.test(String(msg?.workflowGroupId || '').trim())
    && /^voice_(?:user|assistant)$/.test(String(msg?.workflowPart || '').trim());
}

function isInterruptedAssistantMessage(msg: any): boolean {
  const role = msg?.role === 'assistant' || msg?.role === 'ai' ? 'assistant' : '';
  const content = String(msg?.content || '').trim();
  return !!role && !!content && (/^\[(?:Stopped by user|Generation stopped|Interrupted by user)\]/i.test(content)
    || /^Restart Context Packet\b/i.test(content)
    || /\b(?:stopped|interrupted|aborted) by user\b/i.test(content));
}

function matchingCanonicalAssistant(existing: any[], incoming: any): any | null {
  const role = incoming?.role === 'assistant' || incoming?.role === 'ai' ? 'assistant' : '';
  const requestId = String(incoming?.clientRequestId || incoming?._clientRequestId || '').trim();
  const content = String(incoming?.content || '').replace(/\s+/g, ' ').trim();
  const incomingAt = Number(incoming?.workEndedAt || incoming?.timestamp || 0) || 0;
  if (role !== 'assistant' || !requestId || !content) return null;
  const hits = [...existing].reverse().filter((candidate) => {
    if (candidate?.role !== 'assistant' && candidate?.role !== 'ai') return false;
    const candidateRequestId = String(candidate?.clientRequestId || candidate?._clientRequestId || '').trim();
    if (candidateRequestId && candidateRequestId !== requestId) return false;
    // A row bound to a task turn is joined only through its own request id;
    // equal text ('Done.') from another turn never represents it.
    if (candidate?.taskTurnRuntimeId && candidateRequestId !== requestId) return false;
    const candidateContent = String(candidate?.content || '').replace(/\s+/g, ' ').trim();
    if (!candidateContent || candidateContent !== content) return false;
    const candidateAt = Number(candidate?.workEndedAt || candidate?.timestamp || 0) || 0;
    return !incomingAt || !candidateAt || Math.abs(candidateAt - incomingAt) < 2 * 60_000;
  });
  // The row carrying the same request id is the source; a request-less legacy
  // row is only a fallback, so an echo never lands on another turn's answer.
  return hits.find((candidate) => String(candidate?.clientRequestId || candidate?._clientRequestId || '').trim() === requestId)
    || hits[0] || null;
}

/** Same assistant reply stored under two identities (client row lacks the request id). */
function sameAssistantReply(candidate: any, serverMessage: any): boolean {
  const isAssistant = (m: any) => m?.role === 'assistant' || m?.role === 'ai';
  if (!isAssistant(candidate) || !isAssistant(serverMessage)) return false;
  // Callers compare every reply with every other one, so the full texts are read last:
  // doing it first froze the gateway for a second on long chats, and once for two minutes.
  const a = String(candidate?.clientRequestId || candidate?._clientRequestId || '').trim();
  const b = String(serverMessage?.clientRequestId || serverMessage?._clientRequestId || '').trim();
  if (a && b && a !== b) return false;
  const ta = Number(candidate?.timestamp || 0) || 0;
  const tb = Number(serverMessage?.timestamp || 0) || 0;
  if (ta && tb && Math.abs(ta - tb) >= 30 * 60_000) return false;
  const left = String(serverMessage?.content || '');
  const right = String(candidate?.content || '');
  const norm = (text: string) => text.replace(/\s+/g, ' ').trim();
  // Each start is a prefix of its full normalized text, so equal texts always pass this.
  const leftStart = norm(left.trimStart().slice(0, 200));
  const rightStart = norm(right.trimStart().slice(0, 200));
  if (!leftStart || !(leftStart.startsWith(rightStart) || rightStart.startsWith(leftStart))) return false;
  return left === right || norm(left) === norm(right);
}

const DAMAGED_COPY_MIN_CHARS = 200;
const DAMAGED_COPY_PIECE_CHARS = 32;

/** `text` is `answer` with one or more pieces missing: only long runs of it, in order. */
function isAnswerWithMissingPieces(text: string, answer: string): boolean {
  if (text.length < DAMAGED_COPY_MIN_CHARS || text.length >= answer.length) return false;
  // A repeated passage can match in several places, and a run can overshoot a gap by
  // characters that happen to agree, so try those too. When unsure, keep the row.
  const tried = new Set<string>();
  const matches = (at: number, from: number): boolean => {
    if (at === text.length) return true;
    const piece = text.slice(at, at + DAMAGED_COPY_PIECE_CHARS);
    if (piece.length < DAMAGED_COPY_PIECE_CHARS) return false;
    for (let found = answer.indexOf(piece, from); found >= 0; found = answer.indexOf(piece, found + 1)) {
      if (tried.size >= 500) return false;
      if (tried.has(`${at}:${found}`)) continue;
      tried.add(`${at}:${found}`);
      let length = piece.length;
      while (at + length < text.length && text[at + length] === answer[found + length]) length += 1;
      const shortest = Math.max(piece.length, length - DAMAGED_COPY_PIECE_CHARS);
      for (let take = length; take >= shortest; take -= 1) if (matches(at + take, found + take)) return true;
    }
    return false;
  };
  return matches(0, 0);
}

// The saved answer loses divider lines the stream still had, so compare without them.
const comparableText = (row: any) => String(row?.content || '').replace(/^[ \t]*-{3,}[ \t]*$/gm, '').replace(/\s+/g, ' ').trim();

const cutShort = (row: any) => isInterruptedAssistantMessage(row)
  || /^\[(?:Hot restart checkpoint|Interrupted by gateway restart)\b/i.test(String(row?.content || '').trim());

/**
 * A phone that missed part of the stream can save its damaged copy of a reply.
 * Same request, same end time and nothing but pieces of the saved answer: it is
 * that answer. Rows with their own identity (steer segments, deliveries) and
 * stopped or restarted turns never match.
 */
function savedAnswerOfDamagedCopy(rows: any[], copy: any): any | null {
  const endedAt = Number(copy?.workEndedAt || 0);
  const requestId = requestIdOf(copy);
  if (turnRole(copy) !== 'assistant' || !requestId || !endedAt || copy.messageId || copy.messageKind
    || copy.workflowPart || copy.taskTurnRuntimeId || cutShort(copy)) return null;
  return rows.find((row) => row !== copy && turnRole(row) === 'assistant' && requestIdOf(row) === requestId
    && Number(row.workEndedAt || 0) === endedAt && !row.messageKind && !row.workflowPart && !cutShort(row)
    && isAnswerWithMissingPieces(comparableText(copy), comparableText(row))) || null;
}

function mergeHistoryMetadataFromPrior(raw: any, prior: any): any {
  if (!prior || typeof prior !== 'object' || !raw || typeof raw !== 'object') return raw;
  const next: any = { ...raw };
  // Collapsing the steer presentation must not erase the durable split on sync.
  if (prior.role === 'user' && prior.messageId && prior.messageId === raw.messageId
    && String(prior.messageId).startsWith('chat-steer:') && prior.workflowStreamId) {
    for (const key of ['workflowStreamId', 'workflowBoundarySeq', 'workflowGroupId', 'workflowPart', 'steerEventId']) next[key] = prior[key];
  }
  if ((!Array.isArray(next.processEntries) || next.processEntries.length === 0)
    && Array.isArray(prior.processEntries) && prior.processEntries.length) next.processEntries = prior.processEntries;
  if ((!Array.isArray(next.liveTraceEntries) || next.liveTraceEntries.length === 0)
    && Array.isArray(prior.liveTraceEntries) && prior.liveTraceEntries.length) next.liveTraceEntries = prior.liveTraceEntries;
  // Chat loads send older turns a compacted trace. When a client saves that
  // copy back, it must never replace the durable full trace.
  if (Array.isArray(prior.liveTraceEntries) && prior.liveTraceEntries.length
    && Array.isArray(next.liveTraceEntries)
    && (next.liveTraceCompacted === true || next.liveTraceEntries.length < prior.liveTraceEntries.length)) {
    next.liveTraceEntries = prior.liveTraceEntries;
  }
  delete next.liveTraceCompacted;
  delete next.liveTraceTotalCount;
  if (!next.toolLog && prior.toolLog) next.toolLog = prior.toolLog;
  if (!next.thinking && prior.thinking) next.thinking = prior.thinking;
  if (!next.fileChanges && prior.fileChanges) next.fileChanges = prior.fileChanges;
  // Server-only: clients never echo it, so a mobile history sync used to strip
  // the model that answered (and with it the chat list provider logo).
  if (!next.turnProviderUsage && prior.turnProviderUsage) next.turnProviderUsage = prior.turnProviderUsage;
  for (const key of ['generatedImages', 'generatedVideos', 'canvasFiles', 'files', 'artifacts', 'richArtifacts', 'attachmentPreviews']) {
    if ((!Array.isArray(next[key]) || next[key].length === 0) && Array.isArray(prior[key]) && prior[key].length) next[key] = prior[key];
  }
  const priorBodyFiles = Array.isArray(prior?.body?.files) ? prior.body.files : [];
  const nextBodyFiles = Array.isArray(next?.body?.files) ? next.body.files : [];
  if (!nextBodyFiles.length && priorBodyFiles.length) next.body = { ...(next.body && typeof next.body === 'object' ? next.body : {}), files: priorBodyFiles };
  return next;
}

import { isDeepStrictEqual } from 'node:util';
import {
  TURN_COPY_FIELDS, TURN_PROTECTED_FIELDS as TASK_TURN_PROTECTED_FIELDS,
  TURN_VISIBILITY_FIELDS as TASK_TURN_VISIBILITY_FIELDS, TURN_NESTED_VISIBILITY_FIELDS, sameTurnCopy,
} from './tasks/task-turn-link';
const turnRole = (m: any) => m?.role === 'assistant' || m?.role === 'ai' ? 'assistant' : m?.role === 'user' ? 'user' : '';
const turnText = (m: any) => String(m?.content || '').replace(/\s+/g, ' ').trim();

/**
 * Copy the saved row's nested visibility markers (extra.visibility etc.).
 * `exact` also removes markers the saved row does not have, so a client copy
 * can neither clear nor add them on a bound row.
 */
function carryNestedVisibility(next: any, server: any, exact: boolean): void {
  const saved = server?.extra && typeof server.extra === 'object' ? server.extra : null;
  const own = next.extra && typeof next.extra === 'object' ? next.extra : null;
  let extra: any = null;
  for (const field of TURN_NESTED_VISIBILITY_FIELDS) {
    if (saved && Object.prototype.hasOwnProperty.call(saved, field)) {
      extra = extra || { ...(own || {}) };
      extra[field] = saved[field];
    } else if (exact && own && Object.prototype.hasOwnProperty.call(own, field)) {
      extra = extra || { ...own };
      delete extra[field];
    }
  }
  if (extra) next.extra = extra;
}

/** Drop a task-turn binding but keep every saved kind/visibility marker. */
function unbindTurnRow(target: any, server: any): any {
  if (!target || typeof target !== 'object') return target;
  const next: any = { ...target };
  delete next.taskTurnRuntimeId;
  delete next.taskTurnStreamId;
  for (const field of TASK_TURN_VISIBILITY_FIELDS) {
    if (server && Object.prototype.hasOwnProperty.call(server, field)) next[field] = server[field];
  }
  carryNestedVisibility(next, server, false);
  return next;
}

const requestIdOf = (m: any) => String(m?.clientRequestId || m?._clientRequestId || '').trim();

/** A different merge key needs a shared request. Text and time only narrow that request's segments. */
function echoProvesSavedRow(pool: readonly any[], copy: any, saved: any, claimedKeys: ReadonlySet<string>): boolean {
  const request = requestIdOf(copy);
  if (!request || request !== requestIdOf(saved) || !saved?.taskTurnRuntimeId || claimedKeys.has(historyMessageMergeKey(saved))) return false;
  const candidates = pool.filter(row => requestIdOf(row) === request && !claimedKeys.has(historyMessageMergeKey(row)) && sameAssistantReply(copy, row));
  return candidates.length === 1 && candidates[0] === saved;
}

/**
 * Re-apply a task-turn binding only from a saved server row whose identity the
 * caller already proved (key, canonical echo or same-reply join). Role aliases
 * and whitespace are normalized; changed text never keeps the binding. The
 * binding carries its row kind, visibility and trace so client copies cannot
 * promote, publish or rewrite them. Client ids/trace are never trusted.
 */
function applyServerTurnBinding(target: any, server: any): any {
  if (!target || typeof target !== 'object') return target;
  const next: any = { ...target };
  if (!server?.taskTurnRuntimeId || !server.taskTurnStreamId) return next;
  // Decided on the resulting row against the saved row (never the raw copy):
  // an empty boundary with identical empty text is still the same row.
  if (!turnRole(server) || turnRole(server) !== turnRole(next) || turnText(server) !== turnText(next)) {
    // Hidden/kind fields of the saved row still win; only the binding drops.
    return unbindTurnRow(next, server);
  }
  for (const field of TASK_TURN_PROTECTED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(server, field)) next[field] = server[field];
    else delete next[field];
  }
  carryNestedVisibility(next, server, true);
  return next;
}

/** Prefer whichever side is a verified server binding when two copies collapse. */
function collapseKeepingBinding(winner: any, other: any): any {
  const merged = mergeHistoryMetadataFromPrior(winner, other);
  const bound = winner?.taskTurnRuntimeId ? winner : other?.taskTurnRuntimeId ? other : null;
  return bound ? applyServerTurnBinding(merged, bound) : merged;
}

function pruneCrossTurnTraceCopies(history: any[]): any[] {
  const firstOwner = new Map<string, { userGeneration: number; requestId: string }>();
  let userGeneration = 0;
  return history.map((message) => {
    if (message?.role === 'user') {
      userGeneration += 1;
      return message;
    }
    if (message?.role !== 'assistant' && message?.role !== 'ai') return message;
    const requestId = String(message.clientRequestId || message._clientRequestId || '').trim();
    const checkpoint = String(message.messageKind || '').trim() === 'restart_checkpoint'
      || String(message.content || '').startsWith('[Hot restart checkpoint: planned by this chat]');
    let next = message;
    for (const field of ['processEntries', 'liveTraceEntries']) {
      if (!Array.isArray(message[field])) continue;
      const filtered = message[field].filter((entry: any) => {
        const entryRequestId = String(
          entry?.clientRequestId || entry?.extra?.clientRequestId || entry?.extra?.activeRequestId || '',
        ).trim();
        const eventId = String(entry?.id || entry?.eventKey || entry?.extra?.eventKey || '').trim();
        const prior = eventId ? firstOwner.get(eventId) : undefined;
        const wrongRequest = !!requestId && !!entryRequestId && requestId !== entryRequestId;
        // A steer can split one transport request into two assistant rows.
        // Reusing the request ID does not make a pre-steer event new work.
        const copiedAfterUser = !!prior && prior.userGeneration < userGeneration;
        if (!checkpoint && (wrongRequest || copiedAfterUser)) return false;
        if (eventId && !prior) firstOwner.set(eventId, { userGeneration, requestId });
        return true;
      });
      if (filtered.length !== message[field].length) next = { ...next, [field]: filtered };
    }
    return next;
  });
}

/**
 * Merge a client snapshot with durable server history. Mobile snapshots may be
 * truncated, so preserve every omitted server message while accepting genuine
 * new client messages and collapsing repeated stable message identities.
 */
export function mergeHistoryWithExistingMessageMetadata(existing: any[], incoming: any[],
  options: { preserveAllExisting?: boolean; preferIncomingContent?: boolean; preferIncomingTrace?: boolean } = {}): any[] {
  const spine = Array.isArray(existing) ? existing : [];
  const serverOwned = (row: any) => isInternalBackgroundResult(row) || row?.messageKind === 'manual_compact_command' || row?.messageKind === 'manual_compact_status' || String(row?.messageId || '').startsWith('manual_compact:');
  if (!spine.some(serverOwned) && !(Array.isArray(incoming) && incoming.some(serverOwned))) {
    return mergeVisibleHistoryWithExistingMessageMetadata(existing, incoming, options);
  }
  const merged = mergeVisibleHistoryWithExistingMessageMetadata(spine.filter((row) => !serverOwned(row)),
    (Array.isArray(incoming) ? incoming : []).filter((row) => !serverOwned(row)), options);
  // Clients may omit internal rows or have older compaction status. Sync cannot
  // delete or replace server-owned worker evidence, even outside mobile mode.
  for (let i = 0; i < spine.length; i++) {
    if (!serverOwned(spine[i])) continue;
    let insertAt = 0;
    for (let previous = i - 1; previous >= 0; previous--) {
      const key = historyMessageMergeKey(spine[previous]);
      const found = merged.findIndex((row) => historyMessageMergeKey(row) === key);
      if (found >= 0) { insertAt = found + 1; break; }
    }
    merged.splice(insertAt, 0, spine[i]);
  }
  return merged;
}

function mergeVisibleHistoryWithExistingMessageMetadata(
  existingHistory: any[],
  incomingHistory: any[],
  options: { preserveAllExisting?: boolean; preferIncomingContent?: boolean; preferIncomingTrace?: boolean } = {},
): any[] {
  const saved = Array.isArray(existingHistory) ? existingHistory : [];
  // An explicit transcript repair may shorten a reply on purpose.
  const existing = options.preferIncomingContent ? saved : saved.filter((row) => !savedAnswerOfDamagedCopy(saved, row));
  // Only the gateway may attach a task run to a chat row. Discard even plausible client copies.
  const incoming = Array.isArray(incomingHistory) ? incomingHistory.map(row => {
    if (!row || typeof row !== 'object') return row;
    const { taskTurnRuntimeId, taskTurnStreamId, ...clean } = row;
    const answer = options.preferIncomingContent ? null : savedAnswerOfDamagedCopy(existing, clean);
    if (answer) return { ...clean, content: answer.content, ...(clean.body && typeof clean.body === 'object' ? { body: { ...clean.body, text: answer.content } } : {}) };
    return 'taskTurnRuntimeId' in row || 'taskTurnStreamId' in row ? clean : row;
  }) : [];
  if (!incoming.length) return options.preserveAllExisting ? [...existing] : incoming;
  const preserve = options.preserveAllExisting === true;
  const base: any[] = [];
  const byKey = new Map<string, number>();
  for (const msg of existing) {
    const key = historyMessageMergeKey(msg);
    const duplicateIndex = key ? byKey.get(key) : undefined;
    if (duplicateIndex !== undefined) {
      const prior = base[duplicateIndex];
      const priorSynthetic = /^mobile-request:/.test(String(prior?.messageId || ''));
      const canonical = priorSynthetic && !String(msg?.messageId || '') ? msg : prior;
      base[duplicateIndex] = collapseKeepingBinding(canonical, canonical === msg ? prior : msg);
    } else {
      base.push(msg);
      if (key) byKey.set(key, base.length - 1);
    }
  }
  // Saved rows that some incoming copy represents by exact merge key. A text-only
  // echo can never claim these (an exact identity always outranks equal text).
  const claimedKeys = new Set<string>();
  for (const raw of incoming) {
    const key = historyMessageMergeKey(raw);
    if (key && byKey.has(key)) claimedKeys.add(key);
  }
  const interruptedExisting = existing.filter(isInterruptedAssistantMessage)
    .filter((msg: any) => Array.isArray(msg?.processEntries) || msg?.toolLog || msg?.fileChanges)
    .sort((a: any, b: any) => Number(b?.timestamp || 0) - Number(a?.timestamp || 0));
  const mergedIncoming: any[] = [];
  const unprovenJoins = new WeakSet<object>();
  const incomingByKey = new Map<string, number>();
  const representedExistingKeys = new Set<string>();
  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object') { mergedIncoming.push(raw); continue; }
    const priorIndex = byKey.get(historyMessageMergeKey(raw));
    let merged = priorIndex === undefined ? undefined : base[priorIndex];
    // Exact key: the saved identity is proven. Other joins must prove it below.
    let provenTurn = priorIndex !== undefined;
    if (options.preferIncomingContent && (raw.role === 'assistant' || raw.role === 'ai')) {
      const requestId = String(raw.clientRequestId || raw._clientRequestId || '').trim();
      const endedAt = Number(raw.workEndedAt || 0) || 0;
      const sameTurn = requestId && endedAt ? existing.filter((candidate) =>
        (candidate?.role === 'assistant' || candidate?.role === 'ai')
        && String(candidate.clientRequestId || candidate._clientRequestId || '').trim() === requestId
        && Number(candidate.workEndedAt || 0) === endedAt) : [];
      if (sameTurn.length) {
        for (const candidate of sameTurn) {
          const key = historyMessageMergeKey(candidate);
          if (key) representedExistingKeys.add(key);
        }
        merged = sameTurn.sort((a, b) =>
          (Array.isArray(b.processEntries) ? b.processEntries.length : 0)
          - (Array.isArray(a.processEntries) ? a.processEntries.length : 0))[0];
        // Same request + end time is one turn only if every candidate agrees on its binding.
        provenTurn = sameTurn.every((candidate) => candidate?.taskTurnRuntimeId === merged.taskTurnRuntimeId
          && candidate?.taskTurnStreamId === merged.taskTurnStreamId);
      }
    }
    if (!merged) {
      // The server is authoritative for transcript text while mobile owns rich
      // visual/process metadata. Older canonical assistant rows omitted the
      // request id, so a completed optimistic row came back under a different
      // key and was appended as a duplicate. Join that exact, recent echo and
      // mark the canonical key represented before preserving server-only rows.
      const canonicalAssistant = matchingCanonicalAssistant(existing, raw);
      if (canonicalAssistant && (!canonicalAssistant.taskTurnRuntimeId || echoProvesSavedRow(existing, raw, canonicalAssistant, claimedKeys))) {
        merged = canonicalAssistant;
        provenTurn = echoProvesSavedRow(existing, raw, canonicalAssistant, claimedKeys);
        const canonicalKey = historyMessageMergeKey(canonicalAssistant);
        if (canonicalKey) representedExistingKeys.add(canonicalKey);
      }
    }
    const serverTurn = merged?.taskTurnRuntimeId && merged.taskTurnStreamId ? merged : null;
    merged = merged && typeof merged === 'object'
      ? (options.preferIncomingContent || options.preferIncomingTrace) ? {
          ...merged,
          content: options.preferIncomingContent ? raw.content : merged.content || raw.content,
          body: options.preferIncomingContent && raw.body && typeof raw.body === 'object'
            ? { ...(merged.body && typeof merged.body === 'object' ? merged.body : {}), text: String(raw.body.text ?? raw.content ?? '') }
            : merged.body,
          ...(options.preferIncomingTrace ? {
            processEntries: Array.isArray(raw.processEntries) ? raw.processEntries : [],
            liveTraceEntries: Array.isArray(raw.liveTraceEntries) ? raw.liveTraceEntries : [],
          } : {}),
        } : {
          ...mergeHistoryMetadataFromPrior(raw, merged),
          // A realtime Voice row is still growing on the phone; its latest
          // snapshot text is authoritative over the older partial copy.
          content: (isRealtimeVoiceRow(raw) && String(raw.content || '').trim()) ? raw.content : (merged.content || raw.content),
          ...(isRealtimeVoiceRow(raw) && raw.body && typeof raw.body === 'object' ? { body: raw.body } : {}),
          timestamp: Number(merged.timestamp || 0) || raw.timestamp,
          messageId: merged.messageId || (/^mobile-request:/.test(String(raw.messageId || '')) ? undefined : raw.messageId),
        }
      : raw;
    // `merged` came from the saved row (key or canonical echo), so its identity
    // is proven server-side. Keep the binding when the resulting row still has
    // the saved text and normalized role (e.g. raw trimmed or missing an upload
    // suffix while the server text is retained); preferred changed text unbinds.
    if (serverTurn) {
      merged = !provenTurn ? unbindTurnRow(merged, serverTurn)
        : applyServerTurnBinding(turnRole(merged) === turnRole(serverTurn)
          ? { ...merged, role: serverTurn.role } : merged, serverTurn);
      // The join copied the saved messageId, so its key now looks exact. Remember
      // that it was never proven so preserve placement cannot rebind it.
      if (!provenTurn) unprovenJoins.add(merged);
    }
    if (isInterruptedAssistantMessage(raw)) {
      const rawTs = Number(raw?.timestamp || 0);
      const nearestInterrupted = interruptedExisting.find((msg: any) => !rawTs || !Number(msg?.timestamp || 0) || Math.abs(Number(msg.timestamp) - rawTs) < 10 * 60_000);
      if (nearestInterrupted) merged = mergeHistoryMetadataFromPrior(merged, nearestInterrupted);
    }
    const key = historyMessageMergeKey(merged);
    const duplicateIndex = key ? incomingByKey.get(key) : undefined;
    if (duplicateIndex !== undefined) {
      const prior = mergedIncoming[duplicateIndex];
      mergedIncoming[duplicateIndex] = collapseKeepingBinding(merged, prior);
      if (unprovenJoins.has(merged) || unprovenJoins.has(prior)) unprovenJoins.add(mergedIncoming[duplicateIndex]);
    }
    else { mergedIncoming.push(merged); if (key) incomingByKey.set(key, mergedIncoming.length - 1); }
  }
  const result = preserve ? [...base] : [...mergedIncoming];
  if (preserve) {
    // Keep the durable transcript as the ordering spine. Insert missing mobile
    // rows next to their nearest matching snapshot neighbor, never by timestamp.
    const findIndex = (message: any) => {
      // An exact saved identity anywhere outranks an earlier text-only echo:
      // equal answers in two turns ('Done.') must never trade rows.
      const key = historyMessageMergeKey(message);
      if (key) {
        const exact = result.findIndex((candidate) => key === historyMessageMergeKey(candidate));
        if (exact >= 0) return exact;
      }
      const echoes = result.map((candidate, at) => (matchingCanonicalAssistant([candidate], message) === candidate
        && (!candidate?.taskTurnRuntimeId || echoProvesSavedRow(existing, message, candidate, claimedKeys)) ? at : -1))
        .filter((at) => at >= 0);
      const requestId = requestIdOf(message);
      return echoes.find((at) => !!requestId && requestIdOf(result[at]) === requestId) ?? echoes[0] ?? -1;
    };
    for (let index = 0; index < mergedIncoming.length; index += 1) {
      const message = mergedIncoming[index];
      let position = findIndex(message);
      if (position >= 0) {
        const saved = result[position];
        const key = historyMessageMergeKey(message);
        const exact = !!key && key === historyMessageMergeKey(saved) && !unprovenJoins.has(message);
        result[position] = mergeHistoryMetadataFromPrior(message, saved);
        // The saved row is the only binding source; the incoming copy is not,
        // and a text-only echo binds only when no other saved row could match.
        if (saved?.taskTurnRuntimeId) {
          result[position] = exact || echoProvesSavedRow(existing, message, saved, claimedKeys)
            ? applyServerTurnBinding(result[position], saved) : unbindTurnRow(result[position], saved);
        }
        continue;
      }
      const next = mergedIncoming.slice(index + 1).find((candidate) => findIndex(candidate) >= 0);
      const previous = [...mergedIncoming.slice(0, index)].reverse().find((candidate) => findIndex(candidate) >= 0);
      position = next ? findIndex(next) : previous ? findIndex(previous) + 1 : result.length;
      result.splice(position, 0, message);
    }
  } else {
    const represented = new Set(mergedIncoming.map(historyMessageMergeKey).filter(Boolean));
    for (const serverMessage of base) {
      const key = historyMessageMergeKey(serverMessage);
      const serverOnly = (serverMessage?.taskTurnRuntimeId && turnRole(serverMessage) === 'assistant'
        && mergedIncoming.some(copy => sameAssistantReply(copy, serverMessage))) || String(serverMessage?.channel || '') === 'system' || !!serverMessage?.messageKind || !!serverMessage?.goalId || Array.isArray(serverMessage?.processEntries) || !!serverMessage?.toolLog;
      if (!serverOnly || !key || represented.has(key) || representedExistingKeys.has(key)) continue;
      // Desktop snapshots store assistant rows without the request id the
      // server row carries, so the keys differ. Appending the server copy put
      // old replies after newer turns (out of order + repeated). If the client
      // already has the same reply, it is represented; never append it.
      // A copy whose own key is another saved row is that row, never an echo of
      // this one: keep this distinct reply (and its trace) as its own row.
      const echo = mergedIncoming.find((candidate) => {
        if (!sameAssistantReply(candidate, serverMessage)) return false;
        if (serverMessage?.taskTurnRuntimeId && !echoProvesSavedRow(existing, candidate, serverMessage, claimedKeys)) return false;
        if (candidate?.taskTurnRuntimeId && (!requestIdOf(candidate) || requestIdOf(candidate) !== requestIdOf(serverMessage))) return false;
        const candidateKey = historyMessageMergeKey(candidate);
        return !(candidateKey && candidateKey !== key && byKey.has(candidateKey));
      });
      if (echo) {
        const index = mergedIncoming.indexOf(echo);
        const position = result.indexOf(echo);
        if (position >= 0) {
          const joined = mergeHistoryMetadataFromPrior({
            ...echo,
            clientRequestId: echo.clientRequestId || serverMessage.clientRequestId,
          }, serverMessage);
          result[position] = !serverMessage?.taskTurnRuntimeId ? joined
            : echoProvesSavedRow(existing, echo, serverMessage, claimedKeys)
              ? applyServerTurnBinding(joined, serverMessage) : unbindTurnRow(joined, serverMessage);
        }
        if (index >= 0) mergedIncoming[index] = result[position] ?? echo;
        represented.add(key);
        continue;
      }
      result.push(serverMessage);
      represented.add(key);
    }
  }
  // Earlier timestamp sorting could persist a completed reply before its own
  // prompt. Repair only exact request-ID pairs; never infer order from text.
  for (let index = 0; index < result.length; index += 1) {
    const user = result[index];
    if (user?.role !== 'user') continue;
    const requestId = String(user.clientRequestId || user._clientRequestId || '').trim();
    if (!requestId) continue;
    const earlierAssistant = result.findIndex((message, candidateIndex) => candidateIndex < index
      && (message?.role === 'assistant' || message?.role === 'ai')
      && String(message.clientRequestId || message._clientRequestId || '').trim() === requestId);
    if (earlierAssistant < 0) continue;
    const [reply] = result.splice(earlierAssistant, 1);
    const userPosition = result.indexOf(user);
    result.splice(userPosition + 1, 0, reply);
  }
  // Restore saved turn order before trace pruning (it depends on row order) and
  // again after the timestamp repairs, which may move rows.
  const repaired = pruneCrossTurnTraceCopies(repairReappendedAssistantRows(dropIdentitylessUserEchoes(
    restoreServerTurnOrder(existing, result))))
    .map((msg: any) => (msg && typeof msg === 'object' ? dedupeMessageMediaLists(msg) : msg));
  return restoreServerTurnOrder(existing, repaired);
}

/** Two saved bound rows that are the same message (a duplicated saved copy). */
function sameBoundCopy(a: { row: any; key: string }, b: { row: any; key: string }): boolean {
  return a.key === b.key && TURN_COPY_FIELDS.every(field => isDeepStrictEqual(a.row[field], b.row[field]))
    && TURN_NESTED_VISIBILITY_FIELDS.every(field => isDeepStrictEqual(a.row.extra?.[field], b.row.extra?.[field]));
}

/**
 * Saved server order is authoritative for rows bound to a task turn. A client
 * snapshot can reorder them, and two steers on the same stream boundary carry
 * equal boundary numbers, so the selector cannot detect that swap itself. Put
 * each runtime's bound rows back in saved order inside the slots they occupy.
 * A row that does not match exactly one saved bound row cannot prove its order:
 * unbind that whole runtime so selection fails closed instead of guessing.
 */
export function restoreServerTurnOrder(existing: readonly any[], history: any[]): any[] {
  if (!Array.isArray(history) || !history.length) return history;
  const savedByRuntime = new Map<string, Array<{ row: any; key: string }>>();
  // Check before partitioning by runtime or consuming slots: either operation
  // can hide the conflicting copy, including one stamped for a different run.
  const first = new Map<string, { row: any; key: string }>();
  const ambiguous = new Set<string>();
  // Saved unbound copies too: the history merge collapses equal keys before this
  // runs, so an edited or system copy beside a bound row must be checked here.
  const unboundById = new Map<string, any[]>();
  for (const row of Array.isArray(existing) ? existing : []) {
    if (!row || typeof row !== 'object' || (row.taskTurnRuntimeId && row.taskTurnStreamId)) continue;
    const key = historyMessageMergeKey(row);
    for (const id of [key ? 'key:' + key : '', row.steerEventId ? 'steer:' + row.steerEventId : ''].filter(Boolean)) {
      unboundById.set(id, [...(unboundById.get(id) || []), row]);
    }
  }
  for (const row of Array.isArray(existing) ? existing : []) {
    const runtime = row?.taskTurnRuntimeId;
    if (!runtime || !row.taskTurnStreamId) continue;
    const entry = { row, key: historyMessageMergeKey(row) };
    const identities = entry.key ? ['key:' + entry.key] : [];
    if (row.steerEventId) identities.push('steer:' + row.steerEventId);
    for (const id of identities) {
      const prior = first.get(id);
      if (!prior) first.set(id, entry);
      else if (!sameBoundCopy(prior, entry)) {
        ambiguous.add(prior.row.taskTurnRuntimeId);
        ambiguous.add(runtime);
      }
      if ((unboundById.get(id) || []).some((copy) => !sameTurnCopy(copy, row))) ambiguous.add(runtime);
    }
    const list = savedByRuntime.get(runtime) || [];
    list.push(entry);
    savedByRuntime.set(runtime, list);
  }
  // Every output row indexed by identity once, for the conflicting-copy check.
  const keyAt = history.map((row) => (row && typeof row === 'object' ? historyMessageMergeKey(row) : ''));
  const rowsByIdentity = new Map<string, number[]>();
  const addIdentity = (id: string, at: number) => { const list = rowsByIdentity.get(id) || []; list.push(at); rowsByIdentity.set(id, list); };
  history.forEach((row, at) => {
    if (keyAt[at]) addIdentity('key:' + keyAt[at], at);
    if (row?.steerEventId) addIdentity('steer:' + row.steerEventId, at);
  });
  const slotsByRuntime = new Map<string, number[]>();
  history.forEach((row, index) => {
    const runtime = row?.taskTurnRuntimeId;
    if (!runtime) return;
    const slots = slotsByRuntime.get(runtime) || [];
    slots.push(index);
    slotsByRuntime.set(runtime, slots);
  });
  let out = history;
  for (const [runtime, slots] of slotsByRuntime) {
    const saved = ambiguous.has(runtime) ? [] : savedByRuntime.get(runtime) || [];
    const used = new Set<number>();
    const order: number[] = [];
    for (const slot of slots) {
      const row = history[slot];
      const steer = String(row.steerEventId || '');
      const free = (test: (entry: { row: any; key: string }) => boolean) =>
        saved.map((entry, i) => (!used.has(i) && test(entry) ? i : -1)).filter((i) => i >= 0);
      let match = -1;
      if (steer) {
        const hits = free((entry) => String(entry.row.steerEventId || '') === steer);
        // Conflicting copies have already invalidated their runtimes.
        match = hits[0] ?? -1;
      } else {
        const key = historyMessageMergeKey(row);
        // Equal keys are one identity (duplicate saved copies collapse to one row).
        const keyed = key ? free((entry) => entry.key === key && !entry.row.steerEventId) : [];
        if (keyed.length) match = keyed[0];
        else {
          const echoes = free((entry) => !entry.row.steerEventId && !!requestIdOf(row) && requestIdOf(row) === requestIdOf(entry.row) && sameAssistantReply(row, entry.row));
          if (echoes.length === 1) match = echoes[0];
        }
      }
      if (match < 0) { order.length = 0; break; }
      used.add(match);
      order.push(match);
    }
    // A conflicting copy of a bound row (same key or steer id, different text or
    // visibility) that is unbound or bound elsewhere leaves the turn unprovable.
    const conflicted = order.length === slots.length && slots.some((slot) => {
      const row = history[slot];
      const peers = [...(rowsByIdentity.get('key:' + keyAt[slot]) || []),
        ...(row.steerEventId ? rowsByIdentity.get('steer:' + row.steerEventId) || [] : [])];
      return peers.some((at) => at !== slot && history[at]?.taskTurnRuntimeId !== runtime
        && (!!history[at]?.taskTurnRuntimeId || !sameTurnCopy(history[at], row)));
    });
    if (conflicted || order.length !== slots.length) {
      if (out === history) out = [...history];
      for (const slot of slots) {
        const { taskTurnRuntimeId, taskTurnStreamId, ...clean } = out[slot];
        out[slot] = clean;
      }
      continue;
    }
    // Incomplete evidence: a saved bound row (an edited, dropped or replaced steer
    // or answer) is missing. Rows after the first gap in saved order unbind, so a
    // turn is never shown finished without its correction; the proven prefix
    // stays as a partial turn. System rows are never selected, so they never gap.
    const gap = saved.findIndex((entry, i) => !used.has(i) && entry.row.channel !== 'system'
      && !saved.some((other, j) => used.has(j) && sameBoundCopy(other, entry)));
    let keepSlots = slots, keepOrder = order;
    if (gap >= 0) {
      if (out === history) out = [...history];
      keepSlots = []; keepOrder = [];
      slots.forEach((slot, k) => {
        if (order[k] < gap) { keepSlots.push(slot); keepOrder.push(order[k]); return; }
        const { taskTurnRuntimeId, taskTurnStreamId, ...clean } = out[slot];
        out[slot] = clean;
      });
    }
    if (keepOrder.every((at, i) => i === 0 || keepOrder[i - 1] < at)) continue;
    if (out === history) out = [...history];
    const rows = keepSlots.map((slot, i) => ({ row: history[slot], at: keepOrder[i] })).sort((a, b) => a.at - b.at);
    keepSlots.forEach((slot, i) => { out[slot] = rows[i].row; });
  }
  return out;
}

const MESSAGE_MEDIA_LIST_KEYS = ['generatedImages', 'generatedVideos', 'canvasFiles', 'files', 'artifacts', 'attachmentPreviews'];

function mediaDescriptorIdentity(item: any): string {
  if (!item || typeof item !== 'object') return typeof item === 'string' ? item : '';
  const base = String(item.path || item.rel_path || item.relPath || item.url || item.src
    || item.file_name || item.fileName || item.name
    // Non-file artifacts (connection cards) have no path; their attempt/artifact
    // id is the identity. One chat held 1,116 copies of one X connection card
    // per message (11 MB of a 12.7 MB session).
    || (item.attempt && typeof item.attempt === 'object' ? item.attempt.id : '')
    || item.artifactId || item.id || '').trim();
  if (!base) return '';
  return `${base}|${String(item.type || item.kind || '')}|${String(item.title || '')}`;
}

/**
 * Collapse repeated media descriptors on one message. A client merge bug
 * re-appended identity-less media on every sync, growing one assistant row to
 * 1,422 copies of 3 images (4.3 MB), which froze mobile chat opens. Mutates and
 * returns the message; descriptors with no identity are left untouched.
 */
export function dedupeMessageMediaLists(msg: any): any {
  if (!msg || typeof msg !== 'object') return msg;
  const dedupe = (list: any[]): any[] | null => {
    // Keep the first position but the LATEST value, so a connection card whose
    // status advanced (awaiting_approval -> connected) shows its newest state.
    const seen = new Map<string, number>();
    const out: any[] = [];
    for (const item of list) {
      const id = mediaDescriptorIdentity(item);
      if (!id) { out.push(item); continue; }
      const at = seen.get(id);
      if (at === undefined) { seen.set(id, out.length); out.push(item); }
      else out[at] = item;
    }
    return out.length === list.length ? null : out;
  };
  for (const key of MESSAGE_MEDIA_LIST_KEYS) {
    if (!Array.isArray(msg[key]) || msg[key].length < 2) continue;
    const next = dedupe(msg[key]);
    if (next) msg[key] = next;
  }
  if (msg.body && typeof msg.body === 'object' && Array.isArray(msg.body.files) && msg.body.files.length > 1) {
    const next = dedupe(msg.body.files);
    if (next) msg.body = { ...msg.body, files: next };
  }
  return msg;
}

/**
 * A desktop snapshot can carry the same user prompt twice: the server row (with
 * clientRequestId) plus an identity-less local copy re-added after a steer.
 * Their merge keys differ, so the echo was persisted as a second bubble at the
 * end of the turn. Same exact timestamp + same text is the same message; keep
 * the identified row and drop the bare copy.
 */
export function dropIdentitylessUserEchoes(history: any[]): any[] {
  if (!Array.isArray(history) || history.length < 2) return history;
  const norm = (m: any) => String(m?.content || '').replace(/\s+/g, ' ').trim();
  const hasIdentity = (m: any) => !!String(m?.messageId || m?.id || m?.clientRequestId || m?._clientRequestId || '').trim();
  const seen = new Set<string>();
  for (const m of history) {
    const at = Number(m?.timestamp || 0) || 0;
    if (m?.role === 'user' && at && hasIdentity(m)) seen.add(`${at}|${norm(m)}`);
  }
  if (!seen.size) return history;
  const out = history.filter((m) => {
    if (m?.role !== 'user' || hasIdentity(m)) return true;
    const at = Number(m?.timestamp || 0) || 0;
    return !(at && seen.has(`${at}|${norm(m)}`));
  });
  return out.length === history.length ? history : out;
}

/**
 * Heal transcripts damaged by the old desktop-save bug, which re-appended
 * server copies of earlier replies after newer turns. Drops exact repeated
 * replies (keeping the first, with merged metadata) and moves assistant rows
 * that are clearly older than the user turn they follow back to their
 * chronological slot. Only acts on rows that are provably misplaced.
 */
// Older observers saved an anonymous second final beside the authoritative one.
// Never match globally by text/time or transfer a task binding onto a client row.
function adjacentFinalEcho(user: any, left: any, right: any): any | null {
  if (user?.role !== 'user' || turnRole(left) !== 'assistant' || turnRole(right) !== 'assistant') return null;
  const [saved, copy] = left.taskTurnRuntimeId ? [left, right] : [right, left];
  const stream = saved.taskTurnStreamId;
  if (!stream || !saved.taskTurnRuntimeId || copy.taskTurnRuntimeId || copy.taskTurnStreamId
    || copy.messageId || copy.id || requestIdOf(copy) || copy.workflowGroupId || copy.eventId
    || copy.messageKind || saved.messageKind || copy.goalId || saved.goalId || copy.channel === 'system'
    || saved.channel === 'system' || !turnText(saved) || saved.content !== copy.content) return null;
  const steer = saved.workflowPart === 'interruption_response' && saved.workflowStreamId === stream
    && user.workflowStreamId === stream && String(user.messageId || '').startsWith('chat-steer:');
  if (!steer && (saved.workflowPart || user.taskTurnRuntimeId !== saved.taskTurnRuntimeId || user.taskTurnStreamId !== stream)) return null;
  const traceMatch = Array.isArray(copy.liveTraceEntries) && Array.isArray(saved.liveTraceEntries)
    && copy.liveTraceEntries.some((entry: any) => String(entry?.id || '').startsWith(`trace_${stream}_`)
      && saved.liveTraceEntries.some((original: any) => original?.id === entry.id));
  if (!traceMatch && !(saved.workStartedAt > 0 && saved.workStartedAt === copy.workStartedAt)) return null;
  if (!(saved.workEndedAt > 0 && Math.abs(saved.workEndedAt - copy.workEndedAt) < 3000)) return null;
  return collapseKeepingBinding(saved, copy);
}

export function repairReappendedAssistantRows(history: any[]): any[] {
  if (!Array.isArray(history) || history.length < 3) return history;
  const isAssistant = (m: any) => m?.role === 'assistant' || m?.role === 'ai';
  const ts = (m: any) => Number(m?.timestamp || 0) || 0;
  let changed = false;
  const out: any[] = [];
  for (const message of history) {
    const final = adjacentFinalEcho(out[out.length - 2], out[out.length - 1], message);
    if (final) {
      out[out.length - 1] = final;
      changed = true;
      continue;
    }
    const body = String(message?.content || '').trim();
    if (isAssistant(message) && body.length >= 20 && !/^Error:/.test(body)) {
      // Equal long answers are one re-appended row only when neither is bound to a
      // task turn or both are bound to the same one. A bound answer never folds into
      // (or absorbs) a row from another turn: that would move its binding and trace.
      // A bound and an unbound copy fold only when their request id proves one reply.
      const boundTo = (m: any) => m?.taskTurnRuntimeId ? `${m.taskTurnRuntimeId}|${m.taskTurnStreamId || ''}` : '';
      const sameTurn = (a: any, b: any) => boundTo(a) === boundTo(b) || ((!boundTo(a) || !boundTo(b))
        && !!requestIdOf(a) && requestIdOf(a) === requestIdOf(b));
      const firstIndex = out.findIndex((prior) => sameAssistantReply(prior, message) && sameTurn(prior, message));
      if (firstIndex >= 0) {
        out[firstIndex] = collapseKeepingBinding(out[firstIndex], message);
        changed = true;
        continue;
      }
    }
    out.push(message);
  }
  const SKEW_MS = 2 * 60_000;
  for (let index = 1; index < out.length; index += 1) {
    const message = out[index];
    const at = ts(message);
    if (!isAssistant(message) || !at) continue;
    let userIndex = -1;
    for (let j = index - 1; j >= 0; j -= 1) if (out[j]?.role === 'user') { userIndex = j; break; }
    if (userIndex < 0 || !ts(out[userIndex]) || at >= ts(out[userIndex]) - SKEW_MS) continue;
    let insertAt = 0;
    for (let j = 0; j < out.length; j += 1) {
      if (j === index) continue;
      const t = ts(out[j]);
      if (t && t <= at) insertAt = j < index ? j + 1 : j;
    }
    if (insertAt >= index) continue;
    const [row] = out.splice(index, 1);
    out.splice(insertAt, 0, row);
    changed = true;
  }
  // Goal continuations have no user row of their own. After a restart/reconnect,
  // a completed continuation reply can therefore be stranded among much older
  // turns with nothing for the user-pair repair above to anchor it to. Put each
  // timestamped goal turn after the last message that existed by that time; this
  // keeps it after restart receipts and ahead of later timer/user turns.
  for (let index = 0; index < out.length; index += 1) {
    const message = out[index];
    const at = ts(message);
    if (!isAssistant(message) || String(message?.messageKind || '') !== 'goal_turn' || !at) continue;
    let insertAt = -1;
    for (let j = 0; j < out.length; j += 1) {
      if (j === index) continue;
      const otherAt = ts(out[j]);
      if (otherAt && otherAt <= at) insertAt = j;
    }
    if (insertAt < 0 || insertAt === index || insertAt === index - 1) continue;
    const [row] = out.splice(index, 1);
    if (insertAt > index) insertAt -= 1;
    out.splice(insertAt + 1, 0, row);
    changed = true;
    index = Math.min(index, insertAt);
  }

  // A whole turn (prompt + its replies) can also be displaced earlier than
  // much older turns. Detect a user row that is clearly newer than the turn
  // right after it and move the block to its time slot. Conservative: only
  // blocks at least 10 minutes out of order, and only forward.
  const BLOCK_SKEW_MS = 10 * 60_000;
  for (let pass = 0; pass < 8; pass += 1) {
    let moved = false;
    for (let index = 0; index < out.length; index += 1) {
      const user = out[index];
      if (user?.role !== 'user' || !ts(user)) continue;
      let end = index + 1;
      while (end < out.length && out[end]?.role !== 'user') end += 1;
      const next = out[end];
      if (!next || !ts(next) || ts(user) - ts(next) < BLOCK_SKEW_MS) continue;
      let insertAt = end;
      for (let j = end; j < out.length; j += 1) {
        const t = ts(out[j]);
        if (t && t <= ts(user)) insertAt = j + 1;
      }
      // Land on a turn boundary so the block never splits a later turn.
      while (insertAt < out.length && out[insertAt]?.role !== 'user') insertAt += 1;
      const block = out.splice(index, end - index);
      out.splice(insertAt - block.length, 0, ...block);
      changed = true;
      moved = true;
      break;
    }
    if (!moved) break;
  }
  return changed ? out : history;
}
