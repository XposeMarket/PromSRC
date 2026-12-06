/**
 * End-of-turn file-change cards for named subagent chat messages that come
 * from a delegated or scheduled task run.
 *
 * Every task round runs as an interactive turn in the exact `task_<taskId>`
 * session, and that turn already records `fileChanges` (+ workspace
 * checkpoint) on its assistant history entry. The agent chat completion
 * message carries the same `metadata.taskId` but used to drop the card. This
 * module only reads that existing record:
 *  - identity is the exact task id on the message (never a nearby time, the
 *    latest checkpoint, the parent/home chat, or a global lookup);
 *  - the task must be owned by the agent whose chat is being read;
 *  - the output uses the existing `fileChanges` shape (one round as-is,
 *    several rounds as `groups`, each keeping its own checkpoint), so the
 *    existing desktop/mobile renderers and Undo-by-checkpoint-id work as-is.
 */
import fs from 'fs';
import { isSafeStorageId } from '../storage/storage-paths';
import { getLoadedSession, getSessionPath } from '../session';
import { subagentChatFilePaths } from './subagent-chat-store';

type AnyRecord = Record<string, any>;

/** Shared byte budget for one read (task records + task sessions). */
export type PeekBudget = { bytesLeft: number };

export type TaskFileChangesDeps = {
  /**
   * Loads the task record for an id (null when missing). On the chat path this
   * must be bounded and non-creating (boundedTaskLoader); it is charged to the
   * same byte budget as the session reads.
   */
  loadTask: (taskId: string, budget?: PeekBudget) => AnyRecord | null | undefined;
  /** True when the task belongs to this agent (standalone/team/proposal executor). */
  ownsTask: (agentId: string, task: AnyRecord) => boolean;
  /** History of one session id, or null when it does not exist. Defaults to a read-only peek. */
  readHistory?: (sessionId: string) => any[] | null;
  /**
   * Completion rows per exact task id across the agent's full retained chat
   * history (countTaskCompletions). Without it only the given page is counted.
   */
  completionCounts?: Map<string, number>;
};

/** A persisted / served card never lists more files than this. */
export const FILE_CARD_MAX_FILES = 200;

function hasFiles(fileChanges: any): boolean {
  return !!fileChanges && typeof fileChanges === 'object' && Array.isArray(fileChanges.files) && fileChanges.files.length > 0;
}

export function withoutDiffPreview(fileChanges: AnyRecord): AnyRecord {
  const files = (fileChanges.files as any[]).map((file) => {
    if (!file || typeof file !== 'object' || !('diffPreview' in file)) return file;
    const { diffPreview: _omit, ...rest } = file;
    return { ...rest, diffPreviewOmitted: true };
  });
  const { groups: _groups, ...rest } = fileChanges;
  return { ...rest, files };
}

/** Files listed by a card (its own files, or the sum over its groups). */
function listedFileCount(card: any): number {
  if (!card || typeof card !== 'object') return 0;
  if (Array.isArray(card.files) && card.files.length) return card.files.length;
  if (!Array.isArray(card.groups)) return 0;
  return card.groups.reduce((sum: number, group: any) => sum + listedFileCount(group?.fileChanges), 0);
}

/** An omitted count already recorded on a card (0 when absent/invalid). */
function priorCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Every file a card represents at any depth: its listed files plus the omitted
 * counts recorded at each level (a nested group's omittedFileCount included).
 */
function fileTotal(card: any): number {
  if (!card || typeof card !== 'object') return 0;
  if (Array.isArray(card.files) && card.files.length) return card.files.length + priorCount(card.omittedFileCount);
  let total = priorCount(card.omittedFileCount);
  if (Array.isArray(card.groups)) {
    for (const group of card.groups) total += fileTotal(group?.fileChanges);
  }
  return total;
}

/**
 * Compact card for persistence/serving: no diff bodies, at most maxFiles files
 * in total (summary + checkpoint kept), per-round groups compacted the same way
 * under that one shared budget. Null when nothing changed. Never throws.
 */
export function compactFileChangesCard(fileChanges: unknown, maxFiles = FILE_CARD_MAX_FILES): AnyRecord | null {
  try {
    if (!fileChanges || typeof fileChanges !== 'object') return null;
    const source = fileChanges as AnyRecord;
    if (Array.isArray(source.groups) && !hasFiles(source)) {
      // One file budget shared by all groups, in order: each kept group keeps its
      // own checkpoint/fields and omittedFileCount; groups past the budget are
      // dropped and counted at the top level (omittedGroupCount + their files).
      // Counts already on an earlier compacted card are kept (added to).
      let left = Math.max(0, maxFiles);
      let omittedGroupCount = priorCount(source.omittedGroupCount);
      let omittedFileCount = priorCount(source.omittedFileCount);
      const groups: AnyRecord[] = [];
      for (const group of source.groups) {
        if (left <= 0) {
          const dropped = fileTotal(group?.fileChanges);
          if (dropped > 0) { omittedGroupCount += 1; omittedFileCount += dropped; }
          continue;
        }
        const inner = compactFileChangesCard(group?.fileChanges, left);
        if (!inner) continue;
        groups.push({ ...group, fileChanges: inner });
        left -= listedFileCount(inner);
      }
      if (!groups.length) return null;
      return omittedGroupCount || omittedFileCount ? { groups, omittedGroupCount, omittedFileCount } : { groups };
    }
    if (!hasFiles(source)) return null;
    const card = withoutDiffPreview(source);
    if (card.files.length <= maxFiles) return card;
    const omittedFileCount = card.files.length - maxFiles + priorCount(card.omittedFileCount);
    return { ...card, files: card.files.slice(0, maxFiles), omittedFileCount };
  } catch {
    return null;
  }
}

/**
 * Pure: the recorded file changes of one task session history, in the
 * existing fileChanges shape, or null when no round changed files.
 */
export function taskFileChangesFromHistory(history: unknown): AnyRecord | null {
  if (!Array.isArray(history)) return null;
  // Every assistant history entry of a task session is one recorded round
  // (edited or not), so its ordinal is the real round number.
  const assistantRounds = history.filter((entry: any) => entry && entry.role === 'assistant');
  const rounds = assistantRounds
    .map((entry: any, index: number) => ({ ordinal: index + 1, fileChanges: entry.fileChanges }))
    .filter(({ fileChanges }) => hasFiles(fileChanges)) as Array<{ ordinal: number; fileChanges: AnyRecord }>;
  if (!rounds.length) return null;
  if (rounds.length === 1) return compactFileChangesCard(rounds[0].fileChanges);
  // Several recorded rounds with edits: one group per recorded round, labeled
  // with its real round number, each with its own files and its own
  // checkpoint. Nothing is merged into a combined file list or a top-level
  // checkpoint. The raw rounds are compacted once, as one grouped card, so all
  // rounds share the single FILE_CARD_MAX_FILES budget.
  return compactFileChangesCard({
    groups: rounds.map(({ ordinal, fileChanges }) => ({
      id: String(fileChanges.checkpoint?.id || `task_round_${ordinal}`),
      label: `Round ${ordinal} of ${assistantRounds.length}`,
      round: ordinal,
      fileChanges,
    })),
  });
}

/**
 * True only for the completion row a delegated or scheduled run appends to the
 * agent chat (background-task-runner / cron-scheduler): an agent row with a
 * task id, a dispatch/schedule source and a recorded success flag. Assignment
 * rows, reminders, recovery, streaming/pending and user rows never qualify.
 */
export function isTaskCompletionMessage(message: AnyRecord | null | undefined): boolean {
  const metadata = message?.metadata;
  if (!message || message.role !== 'agent' || !metadata || typeof metadata !== 'object') return false;
  if (metadata.pending || metadata.streaming || metadata.localStreamingFallback) return false;
  if (!String(metadata.taskId || '').trim()) return false;
  if (typeof metadata.success !== 'boolean') return false;
  const source = String(metadata.source || '');
  return source === 'main_agent_dispatch' || source === 'schedule';
}

/** Completion rows per exact task id (pass the agent's full retained chat history). */
export function countTaskCompletions(messages: AnyRecord[] | null | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isTaskCompletionMessage(message)) continue;
    const taskId = String(message.metadata.taskId).trim();
    counts.set(taskId, (counts.get(taskId) || 0) + 1);
  }
  return counts;
}

const historyMemo = new Map<string, { mtimeMs: number; size: number; fileChanges: AnyRecord | null }>();
const HISTORY_MEMO_MAX = 500;
/** A single task session larger than this is never parsed on a chat-history read. */
export const TASK_SESSION_PEEK_MAX_BYTES = 4 * 1024 * 1024;
/** A single task record larger than this is never parsed for an ownership check. */
export const TASK_RECORD_PEEK_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Bounded, non-creating task loader for the chat path: opens the path given by
 * pathOf (which must not create directories) once (readFileBounded), skips missing files, files over
 * TASK_RECORD_PEEK_MAX_BYTES and files over the shared budget, and charges the
 * bytes it parses to that budget.
 */
export function boundedTaskLoader(pathOf: (taskId: string) => string | null): TaskFileChangesDeps['loadTask'] {
  return (taskId: string, budget?: PeekBudget) => {
    try {
      const filePath = pathOf(taskId);
      if (!filePath) return null;
      const text = readFileBounded(filePath, TASK_RECORD_PEEK_MAX_BYTES, budget)?.text;
      if (text == null) return null;
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? { ...parsed, id: taskId } : null;
    } catch {
      return null;
    }
  };
}

/** Windows has no O_NONBLOCK; on POSIX a FIFO must not block the open. */
const READ_BOUNDED_FLAGS = process.platform === 'win32'
  ? 'r'
  : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;

/**
 * Bounded read on ONE descriptor: open once, fstat that descriptor, refuse a
 * non-file or a size over cap / the shared budget (text null), else read at
 * most min(size, cap) bytes from the same descriptor. Null when the file
 * cannot be opened. `reuse` lets a caller skip the read for a cached stat.
 * On POSIX the open is non-blocking, so a FIFO at the path cannot hang it
 * (it is then refused by the fstat isFile check). Never throws.
 */
function readFileBounded(
  filePath: string,
  cap: number,
  budget?: PeekBudget,
  reuse?: (stat: fs.Stats) => boolean,
): { stat: fs.Stats | null; text: string | null } | null {
  let fd: number;
  try { fd = fs.openSync(filePath, READ_BOUNDED_FLAGS); } catch { return null; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || reuse?.(stat) || stat.size > cap) return { stat, text: null };
    if (budget) {
      if (stat.size > budget.bytesLeft) return { stat, text: null };
      budget.bytesLeft -= stat.size;
    }
    const buffer = Buffer.alloc(Math.min(stat.size, cap));
    let offset = 0;
    while (offset < buffer.length) {
      const n = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { stat, text: buffer.toString('utf-8', 0, offset) };
  } catch {
    return { stat: null, text: null };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/** Read-only peek at a session's history: loaded session first, else the file. Never loads it into the session cache. */
function peekFileChangesForSession(sessionId: string, budget?: PeekBudget): AnyRecord | null {
  if (!isSafeStorageId(sessionId)) return null;
  const loaded = getLoadedSession(sessionId);
  if (loaded) return taskFileChangesFromHistory((loaded as any).history);
  let filePath: string;
  try {
    filePath = getSessionPath(sessionId);
  } catch {
    historyMemo.delete(sessionId);
    return null;
  }
  const memo = historyMemo.get(sessionId);
  const memoHit = (stat: fs.Stats) => !!memo && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size;
  // Always bounded, on one descriptor: one file never exceeds the per-file cap,
  // and callers that read several (chat history) share one byte budget.
  const read = readFileBounded(filePath, TASK_SESSION_PEEK_MAX_BYTES, budget, memoHit);
  if (!read || !read.stat) {
    historyMemo.delete(sessionId);
    return null;
  }
  const stat = read.stat;
  if (memoHit(stat)) return memo!.fileChanges;
  if (read.text === null) return null;
  let fileChanges: AnyRecord | null = null;
  try {
    fileChanges = taskFileChangesFromHistory(JSON.parse(read.text)?.history);
  } catch {
    fileChanges = null;
  }
  if (historyMemo.size >= HISTORY_MEMO_MAX) historyMemo.delete(historyMemo.keys().next().value as string);
  historyMemo.set(sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, fileChanges });
  return fileChanges;
}

/** The recorded file changes of exactly this task's execution session (compact; never throws). */
export function readTaskSessionFileChanges(
  taskId: string,
  readHistory?: (sessionId: string) => any[] | null,
  budget?: PeekBudget,
): AnyRecord | null {
  try {
    const id = String(taskId || '').trim();
    if (!id) return null;
    const sessionId = `task_${id}`;
    if (readHistory) return taskFileChangesFromHistory(readHistory(sessionId));
    return peekFileChangesForSession(sessionId, budget);
  } catch {
    return null;
  }
}

/** Per chat-history read: newest completions first, at most this many task lookups and bytes parsed. */
export const HYDRATE_MAX_TASKS = 8;
export const HYDRATE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The file changes of one run, for its owning agent only (null otherwise).
 * Used by the chat-history hydration (bounded loader + shared budget).
 */
export function ownedTaskFileChanges(agentId: string, taskId: string, deps: TaskFileChangesDeps, budget?: PeekBudget): AnyRecord | null {
  const owner = String(agentId || '').trim();
  const id = String(taskId || '').trim();
  if (!owner || !id || !isSafeStorageId(`task_${id}`)) return null;
  let task: AnyRecord | null | undefined;
  try { task = deps.loadTask(id, budget); } catch { task = null; }
  if (!task || String(task.id || '') !== id || !deps.ownsTask(owner, task)) return null;
  return readTaskSessionFileChanges(id, deps.readHistory, budget);
}

/**
 * Read-only rows of an agent's chat for the Runs detail: peeks the store's own
 * files (agent-chats/<id>.json, plus the legacy workspace copy) in their
 * current or legacy (pre trace-compaction) shape. Never writes, never runs the
 * store's migration/upgrade, bounded by HYDRATE_MAX_BYTES in total; [] when a
 * file is oversized or unparseable. Rows are de-duplicated by id across files.
 */
export function peekAgentChatRows(agentId: string): AnyRecord[] {
  try {
    const budget: PeekBudget = { bytesLeft: HYDRATE_MAX_BYTES };
    const seen = new Set<string>();
    const rows: AnyRecord[] = [];
    for (const filePath of subagentChatFilePaths(agentId)) {
      const read = readFileBounded(filePath, HYDRATE_MAX_BYTES, budget);
      if (!read) continue; // missing
      if (read.text === null) return [];
      const parsed = JSON.parse(read.text);
      const messages = parsed && typeof parsed === 'object' && Array.isArray(parsed.messages) ? parsed.messages : [];
      for (const message of messages) {
        if (!message || typeof message !== 'object') continue;
        const taskId = String(message.metadata?.taskId ?? message.taskId ?? '');
        const key = String(message.id || `${message.role}:${taskId}:${message.ts}:${message.content}`).slice(0, 500);
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(message);
      }
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * Runs detail card for one task the caller already loaded AND owner-checked
 * for agentId. First the task's own task_<id> session; when that recorded
 * nothing (scheduled runs execute in the agent's chat session), the card
 * persisted on the single completion row of exactly this task id in this
 * agent's own chat. Never inferred from the latest turn, time or parent.
 */
export function runDetailFileChanges(
  agentId: string,
  ownedTask: AnyRecord,
  options: { chatHistory?: () => AnyRecord[] | null | undefined; readHistory?: (sessionId: string) => any[] | null } = {},
): AnyRecord | null {
  const owner = String(agentId || '').trim();
  const id = String(ownedTask?.id || '').trim();
  if (!owner || !id || !isSafeStorageId(`task_${id}`)) return null;
  const own = readTaskSessionFileChanges(id, options.readHistory);
  if (own) return own;
  try {
    const history = options.chatHistory?.();
    const rows = (Array.isArray(history) ? history : []).filter((message) => isTaskCompletionMessage(message)
      && String(message.metadata.taskId).trim() === id
      && String(message.agentId || owner) === owner);
    if (rows.length !== 1) return null;
    return compactFileChangesCard(rows[0].fileChanges || rows[0].metadata.fileChanges);
  } catch {
    return null;
  }
}

/**
 * Returns copies of agent chat messages with the card filled in from their own
 * task run. Never mutates or persists anything. Only exact completion rows
 * (isTaskCompletionMessage) whose task id appears on exactly one completion
 * row in the agent's full retained history (deps.completionCounts; else this
 * page), that carry no card yet, and whose task this agent owns are filled.
 * Work is bounded: newest first, HYDRATE_MAX_TASKS lookups and
 * HYDRATE_MAX_BYTES of uncached task record + session parsing per call.
 */
export function hydrateAgentChatTaskFileChanges<T extends AnyRecord>(agentId: string, messages: T[], deps: TaskFileChangesDeps): T[] {
  const owner = String(agentId || '').trim();
  if (!owner || !Array.isArray(messages)) return messages;
  const completionsPerTask = deps.completionCounts || countTaskCompletions(messages);
  const out = messages.slice();
  const budget: PeekBudget = { bytesLeft: HYDRATE_MAX_BYTES };
  let lookups = 0;
  for (let i = out.length - 1; i >= 0 && lookups < HYDRATE_MAX_TASKS; i--) {
    const message = out[i];
    if (!isTaskCompletionMessage(message)) continue;
    if (message.fileChanges || message.metadata.fileChanges) continue;
    const taskId = String(message.metadata.taskId).trim();
    if (completionsPerTask.get(taskId) !== 1) continue;
    lookups += 1;
    const fileChanges = ownedTaskFileChanges(owner, taskId, deps, budget);
    if (fileChanges) out[i] = { ...message, metadata: { ...message.metadata, fileChanges } };
  }
  return out;
}
