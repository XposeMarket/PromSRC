import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { stripInternalToolNotes } from '../comms/reply-processor';
import { appendDurableCommentaryContext, buildDurableCommentaryContext } from '../context/commentary-context';
import { compactTraceEntries } from './subagent-chat-compaction';

export type SubagentChatRole = 'user' | 'agent' | 'system';

export interface SubagentChatMessage {
  id: string;
  agentId: string;
  role: SubagentChatRole;
  content: string;
  ts: number;
  /** Durable, model-safe activity fields copied from the runtime turn. */
  commentaryContext?: string;
  visibleReasoningSummary?: string;
  processEntries?: Array<Record<string, any>>;
  liveTraceEntries?: Array<Record<string, any>>;
  metadata?: Record<string, any>;
}

export interface SubagentChatContextState {
  latestContextSummary?: string;
  contextSummaryUpdatedAt?: number;
}

interface SubagentChatFile {
  agentId?: string;
  messages?: SubagentChatMessage[];
  latestContextSummary?: string;
  contextSummaryUpdatedAt?: number;
  /** Set once trace fields are stored compacted (inline images moved to files). */
  traceStorageVersion?: number;
}

const MAX_MESSAGES_PER_AGENT = 500;
export const AGENT_CHAT_TRACE_STORAGE_VERSION = 1;
const TRACE_FIELDS = ['processEntries', 'liveTraceEntries'] as const;

export function sanitizeSubagentChatId(agentId: string): string {
  return String(agentId || '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 120) || 'agent';
}

function chatDir(): string {
  return path.join(getConfig().getConfigDir(), 'agent-chats');
}

function legacyChatDir(): string {
  return path.join(getConfig().getWorkspacePath(), '.prometheus', 'agent-chats');
}

function chatPath(agentId: string, dir = chatDir()): string {
  return path.join(dir, `${sanitizeSubagentChatId(agentId)}.json`);
}

/** The agent's chat files (primary, then the legacy workspace copy when distinct). Read-only path resolution. */
export function subagentChatFilePaths(agentId: string): string[] {
  const file = chatPath(agentId);
  const legacyFile = chatPath(agentId, legacyChatDir());
  return legacyFile !== file ? [file, legacyFile] : [file];
}

function newMessageId(): string {
  return `ac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function readChatFile(file: string): SubagentChatFile {
  try {
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Shallow metadata copy whose trace arrays are compacted (no inline images, bounded strings). */
function compactMetadataTraces(raw: any): Record<string, any> {
  const metadata = raw && typeof raw === 'object' ? { ...raw } : {};
  for (const field of TRACE_FIELDS) {
    if (Array.isArray(metadata[field])) metadata[field] = compactTraceEntries(metadata[field]);
  }
  return metadata;
}

function normalizeDurableFields(message: any): SubagentChatMessage {
  const metadata = compactMetadataTraces(message?.metadata);
  const processEntries = Array.isArray(message?.processEntries)
    ? compactTraceEntries(message.processEntries)
    : Array.isArray(metadata.processEntries) ? metadata.processEntries : undefined;
  const liveTraceEntries = Array.isArray(message?.liveTraceEntries)
    ? compactTraceEntries(message.liveTraceEntries)
    : Array.isArray(metadata.liveTraceEntries) ? metadata.liveTraceEntries : undefined;
  const visibleReasoningSummary = typeof message?.visibleReasoningSummary === 'string'
    ? message.visibleReasoningSummary
    : typeof metadata.visibleReasoningSummary === 'string' ? metadata.visibleReasoningSummary : undefined;
  const commentaryContext = typeof message?.commentaryContext === 'string'
    ? message.commentaryContext
    : typeof metadata.commentaryContext === 'string'
      ? metadata.commentaryContext
      : buildDurableCommentaryContext({ processEntries, liveTraceEntries, visibleReasoningSummary });
  return {
    id: String(message?.id || newMessageId()),
    agentId: String(message?.agentId || ''),
    role: message?.role === 'agent' || message?.role === 'system' ? message.role : 'user',
    content: String(message?.content || ''),
    ts: Number(message?.ts || Date.now()) || Date.now(),
    ...(commentaryContext ? { commentaryContext: commentaryContext.slice(0, 6_000) } : {}),
    ...(typeof visibleReasoningSummary === 'string' && visibleReasoningSummary.trim()
      ? { visibleReasoningSummary: visibleReasoningSummary.slice(0, 2_400) }
      : {}),
    ...(Array.isArray(processEntries) && processEntries.length ? { processEntries: processEntries.slice(-320) } : {}),
    ...(Array.isArray(liveTraceEntries) && liveTraceEntries.length ? { liveTraceEntries: liveTraceEntries.slice(-320) } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}

function sameTrace(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  // Deep equality: a shared last id must never hide a differing trace.
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/**
 * On-disk shape: when metadata carries the same trace array as the top level,
 * store it once (in metadata, which the desktop/mobile renderers read).
 * normalizeDurableFields re-hoists it to the top level on read.
 */
export function toStoredChatMessage(message: Record<string, any>): Record<string, any> {
  const metadata = message?.metadata && typeof message.metadata === 'object' ? message.metadata : null;
  if (!metadata) return message;
  let out: Record<string, any> | null = null;
  for (const field of TRACE_FIELDS) {
    if (Array.isArray(message[field]) && sameTrace(message[field], metadata[field])) {
      if (!out) out = { ...message };
      delete out[field];
    }
  }
  return out || message;
}

function writeFileAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf-8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

const BACKUP_DIR_NAME = 'backup-pre-trace-compaction';
const BACKUP_MIN_BYTES = 1024 * 1024;

function hasTraceStorageVersion(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return /"traceStorageVersion"\s*:\s*\d+/.test(head.toString('utf-8', 0, n));
  } finally {
    fs.closeSync(fd);
  }
}

/** Copies an unversioned >= 1 MB chat file to the backup folder via tmp + size check + rename. Throws on failure. */
function ensurePreCompactionBackup(file: string): void {
  const size = fs.statSync(file).size;
  if (size < BACKUP_MIN_BYTES) return;
  const backupDir = path.join(path.dirname(file), BACKUP_DIR_NAME);
  const backupFile = path.join(backupDir, path.basename(file));
  if (fs.existsSync(backupFile) && fs.statSync(backupFile).size === size) return;
  fs.mkdirSync(backupDir, { recursive: true });
  const tmp = `${backupFile}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.copyFileSync(file, tmp);
    if (fs.statSync(tmp).size !== size) throw new Error(`backup size mismatch for ${path.basename(file)}`);
    fs.renameSync(tmp, backupFile);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

/** Single guard for every rewrite of an existing unversioned chat file. Throws if no verified backup exists. */
function ensureBackupBeforeRewrite(file: string): void {
  if (!fs.existsSync(file) || hasTraceStorageVersion(file)) return;
  ensurePreCompactionBackup(file);
}

function writeChatFileSafely(agentId: string, messages: SubagentChatMessage[], state: SubagentChatContextState = {}): void {
  try {
    writeChatFile(agentId, messages, state);
  } catch (err: any) {
    console.warn(`[agent-chat] write skipped for ${sanitizeSubagentChatId(agentId)} (original kept): ${err?.message || err}`);
  }
}

function writeChatFile(agentId: string, messages: SubagentChatMessage[], state: SubagentChatContextState = {}): void {
  fs.mkdirSync(chatDir(), { recursive: true });
  const file = chatPath(agentId);
  ensureBackupBeforeRewrite(file);
  writeFileAtomic(file, JSON.stringify({
    agentId,
    traceStorageVersion: AGENT_CHAT_TRACE_STORAGE_VERSION,
    messages: messages.slice(-MAX_MESSAGES_PER_AGENT).map((message) => toStoredChatMessage(message as any)),
    // Stored whole, like main-chat sessions (session.ts persists latestContextSummary uncut).
    // A 12k-char cut here silently shortened agent-chat compaction handoffs on every reload.
    ...(state.latestContextSummary ? { latestContextSummary: state.latestContextSummary } : {}),
    ...(state.contextSummaryUpdatedAt ? { contextSummaryUpdatedAt: state.contextSummaryUpdatedAt } : {}),
  }, null, 2));
}

/**
 * One-time, in-place upgrade of a chat file written before trace compaction.
 * Keeps every message and every file-level field (nothing is filtered), compacts
 * trace arrays, and copies the original to agent-chats/backup-pre-trace-compaction/
 * first when it is large enough to matter. Returns the parsed (compacted) file.
 */
export function upgradeChatFileStorage(file: string): SubagentChatFile {
  const parsed = readChatFile(file);
  if (!Array.isArray(parsed.messages) || parsed.traceStorageVersion === AGENT_CHAT_TRACE_STORAGE_VERSION) return parsed;
  try {
    ensurePreCompactionBackup(file);
    const messages = parsed.messages.map((raw: any) => {
      if (!raw || typeof raw !== 'object') return raw;
      const next: Record<string, any> = { ...raw };
      for (const field of TRACE_FIELDS) {
        if (Array.isArray(next[field])) next[field] = compactTraceEntries(next[field]);
      }
      if (next.metadata && typeof next.metadata === 'object') next.metadata = compactMetadataTraces(next.metadata);
      return toStoredChatMessage(next);
    });
    // Version key first so it stays in the file head where hasTraceStorageVersion looks.
    const upgraded: SubagentChatFile = { traceStorageVersion: AGENT_CHAT_TRACE_STORAGE_VERSION, ...parsed, messages };
    writeFileAtomic(file, JSON.stringify(upgraded, null, 2));
    return upgraded;
  } catch (err: any) {
    console.warn(`[agent-chat] trace compaction skipped for ${path.basename(file)}: ${err?.message || err}`);
    return parsed;
  }
}

function normalizeMessageContentForDedupe(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

export function getSubagentChatHistory(agentId: string, limit = 100): SubagentChatMessage[] {
  try {
    const file = chatPath(agentId);
    const legacyFile = chatPath(agentId, legacyChatDir());
    const primaryParsed = upgradeChatFileStorage(file);
    const primaryMessages = Array.isArray(primaryParsed.messages) ? primaryParsed.messages : [];
    const legacyParsed = legacyFile !== file ? upgradeChatFileStorage(legacyFile) : {};
    const legacyMessages = Array.isArray(legacyParsed.messages) ? legacyParsed.messages : [];
    const primaryIds = new Set(primaryMessages.map((msg: any) => String(msg?.id || '')));
    const seen = new Set<string>();
    const messagesNear = new Map<string, number>();
    const messages = [...legacyMessages, ...primaryMessages]
      .filter((msg: any) => msg && typeof msg === 'object')
      .map((msg: any) => normalizeDurableFields({ ...msg, agentId: String(msg?.agentId || agentId) }))
      .filter((msg: any) => {
        // Task-attached recovery conversations belong in Runs, not the Home thread.
        return msg?.metadata?.source !== 'task_recovery';
      })
      .sort((a: any, b: any) => Number(a?.ts || 0) - Number(b?.ts || 0))
      .filter((msg: any) => {
        const key = String(msg.id || `${msg.role}:${msg.ts}:${msg.content}`).slice(0, 500);
        if (seen.has(key)) return false;
        seen.add(key);
        const contentKey = `${msg.role}:${normalizeMessageContentForDedupe(msg.content)}`;
        const duplicate = messagesNear.has(contentKey)
          && Math.abs(Number(msg.ts || 0) - Number(messagesNear.get(contentKey) || 0)) < 30_000;
        if (duplicate) return false;
        messagesNear.set(contentKey, Number(msg.ts || 0));
        return true;
      });
    const persistable = messages.filter((msg: any) => msg?.metadata?.source !== 'task_recovery');
    // Rewrite only when the primary file is missing or a legacy message is not in it yet.
    const hasNewLegacy = persistable.some((msg: any) => !primaryIds.has(String(msg.id)));
    if ((!fs.existsSync(file) || hasNewLegacy) && persistable.length) {
      writeChatFileSafely(agentId, persistable, getSubagentChatContextState(agentId));
    }
    return messages.slice(-Math.max(1, limit));
  } catch {
    return [];
  }
}

export function appendSubagentChatMessage(
  agentId: string,
  message: Omit<SubagentChatMessage, 'id' | 'agentId' | 'ts'> & { id?: string; ts?: number },
): SubagentChatMessage {
  const saved: SubagentChatMessage = {
    id: message.id || newMessageId(),
    agentId,
    role: message.role,
    content: message.role === 'agent'
      ? stripInternalToolNotes(message.content) || '[Internal tool observation omitted.]'
      : String(message.content || ''),
    ts: message.ts || Date.now(),
    ...(message.commentaryContext ? { commentaryContext: String(message.commentaryContext).slice(0, 6_000) } : {}),
    ...(message.visibleReasoningSummary ? { visibleReasoningSummary: String(message.visibleReasoningSummary).slice(0, 2_400) } : {}),
    ...(Array.isArray(message.processEntries) ? { processEntries: message.processEntries.slice(-320) } : {}),
    ...(Array.isArray(message.liveTraceEntries) ? { liveTraceEntries: message.liveTraceEntries.slice(-320) } : {}),
    metadata: message.metadata,
  };
  const normalizedSaved = normalizeDurableFields(saved);
  const messages = getSubagentChatHistory(agentId, MAX_MESSAGES_PER_AGENT);
  messages.push(normalizedSaved);
  const seen = new Set<string>();
  const near = new Map<string, number>();
  const trimmed = messages
    .filter((msg: any) => msg?.metadata?.source !== 'task_recovery')
    .filter((msg: any) => {
      const key = String(msg.id || `${msg.role}:${msg.ts}:${msg.content}`).slice(0, 500);
      if (seen.has(key)) return false;
      seen.add(key);
      const contentKey = `${msg.role}:${normalizeMessageContentForDedupe(msg.content)}`;
      const ts = Number(msg.ts || 0);
      if (near.has(contentKey) && Math.abs(ts - Number(near.get(contentKey) || 0)) < 30_000) return false;
      near.set(contentKey, ts);
      return true;
    })
    .slice(-MAX_MESSAGES_PER_AGENT);
  writeChatFileSafely(agentId, trimmed, getSubagentChatContextState(agentId));
  return normalizedSaved;
}

export function getSubagentChatContextState(agentId: string): SubagentChatContextState {
  try {
    const primary = readChatFile(chatPath(agentId));
    const legacy = readChatFile(chatPath(agentId, legacyChatDir()));
    const primaryAt = Number(primary.contextSummaryUpdatedAt || 0);
    const legacyAt = Number(legacy.contextSummaryUpdatedAt || 0);
    const selected = legacyAt > primaryAt ? legacy : primary;
    return {
      latestContextSummary: typeof selected.latestContextSummary === 'string' ? selected.latestContextSummary : undefined,
      contextSummaryUpdatedAt: Number(selected.contextSummaryUpdatedAt || 0) || undefined,
    };
  } catch {
    return {};
  }
}

export function setSubagentChatContextState(
  agentId: string,
  state: SubagentChatContextState,
  activeMessages?: Array<Record<string, any>>,
): void {
  // When a session has compacted, callers can provide its active raw tail.
  // Persisting that tail here keeps a later channel/session rebuild from
  // replaying the pre-compaction transcript beside the retained summary.
  const messages = Array.isArray(activeMessages)
    ? activeMessages
      .filter((message) => message && (message.role === 'user' || message.role === 'assistant' || message.role === 'agent' || message.role === 'system'))
      .map((message) => normalizeDurableFields({
        ...message,
        agentId,
        role: message.role === 'assistant' ? 'agent' : message.role,
        ts: Number(message.ts || message.timestamp || Date.now()) || Date.now(),
      }))
    : getSubagentChatHistory(agentId, MAX_MESSAGES_PER_AGENT);
  writeChatFileSafely(agentId, messages, {
    latestContextSummary: String(state.latestContextSummary || '').trim() || undefined,
    contextSummaryUpdatedAt: Number(state.contextSummaryUpdatedAt || 0) || undefined,
  });
}

/**
 * List-preview shape: no trace arrays (processEntries/liveTraceEntries) at the
 * top level or in metadata. Used by `GET /api/agents/:id/chat?lite=1` for
 * roster/preview callers that only need role/content/ts/source.
 */
export function toLiteChatMessage(message: SubagentChatMessage): SubagentChatMessage {
  const { processEntries: _p, liveTraceEntries: _l, ...rest } = message as any;
  if (rest.metadata && typeof rest.metadata === 'object') {
    const { processEntries: _mp, liveTraceEntries: _ml, ...metadata } = rest.metadata;
    rest.metadata = metadata;
  }
  return rest;
}

export function formatSubagentChatContext(messages: SubagentChatMessage[], agentName: string, maxMessages = 20): string {
  const recent = messages.slice(-Math.max(1, maxMessages));
  if (recent.length === 0) return '';
  return recent.map(m => {
    const label = m.role === 'user' ? 'User' : m.role === 'agent' ? agentName : 'System';
    const content = m.role === 'agent'
      ? appendDurableCommentaryContext(m.content, m)
      : m.content;
    return `${label}: ${content}`;
  }).join('\n\n');
}
