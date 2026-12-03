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

type AnyRecord = Record<string, any>;

export type TaskFileChangesDeps = {
  /** Loads the task record for an id (null when missing). */
  loadTask: (taskId: string) => AnyRecord | null | undefined;
  /** True when the task belongs to this agent (standalone/team/proposal executor). */
  ownsTask: (agentId: string, task: AnyRecord) => boolean;
  /** History of one session id, or null when it does not exist. Defaults to a read-only peek. */
  readHistory?: (sessionId: string) => any[] | null;
};

function hasFiles(fileChanges: any): boolean {
  return !!fileChanges && typeof fileChanges === 'object' && Array.isArray(fileChanges.files) && fileChanges.files.length > 0;
}

function withoutDiffPreview(fileChanges: AnyRecord): AnyRecord {
  const files = (fileChanges.files as any[]).map((file) => {
    if (!file || typeof file !== 'object' || !('diffPreview' in file)) return file;
    const { diffPreview: _omit, ...rest } = file;
    return { ...rest, diffPreviewOmitted: true };
  });
  const { groups: _groups, ...rest } = fileChanges;
  return { ...rest, files };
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
    .map((entry: any, index: number) => ({ ordinal: index + 1, entry }))
    .filter(({ entry }) => hasFiles(entry.fileChanges))
    .map(({ ordinal, entry }) => ({ ordinal, fileChanges: withoutDiffPreview(entry.fileChanges) }));
  if (!rounds.length) return null;
  if (rounds.length === 1) return rounds[0].fileChanges;
  // Several recorded rounds with edits: one group per recorded round, labeled
  // with its real round number, each with its own files and its own
  // checkpoint. Nothing is merged into a combined file list or a top-level
  // checkpoint.
  return {
    groups: rounds.map(({ ordinal, fileChanges }) => ({
      id: String(fileChanges.checkpoint?.id || `task_round_${ordinal}`),
      label: `Round ${ordinal} of ${assistantRounds.length}`,
      round: ordinal,
      fileChanges,
    })),
  };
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

const historyMemo = new Map<string, { mtimeMs: number; size: number; fileChanges: AnyRecord | null }>();
const HISTORY_MEMO_MAX = 500;
/** A single task session larger than this is never parsed on a chat-history read. */
export const TASK_SESSION_PEEK_MAX_BYTES = 4 * 1024 * 1024;

export type PeekBudget = { bytesLeft: number };

/** Read-only peek at a session's history: loaded session first, else the file. Never loads it into the session cache. */
function peekFileChangesForSession(sessionId: string, budget?: PeekBudget): AnyRecord | null {
  if (!isSafeStorageId(sessionId)) return null;
  const loaded = getLoadedSession(sessionId);
  if (loaded) return taskFileChangesFromHistory((loaded as any).history);
  let filePath: string;
  let stat: fs.Stats;
  try {
    filePath = getSessionPath(sessionId);
    stat = fs.statSync(filePath);
  } catch {
    historyMemo.delete(sessionId);
    return null;
  }
  const memo = historyMemo.get(sessionId);
  if (memo && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size) return memo.fileChanges;
  // Always bounded: one file never exceeds the per-file cap, and callers that
  // read several (chat history) share one byte budget.
  if (stat.size > TASK_SESSION_PEEK_MAX_BYTES) return null;
  if (budget) {
    if (stat.size > budget.bytesLeft) return null;
    budget.bytesLeft -= stat.size;
  }
  let fileChanges: AnyRecord | null = null;
  try {
    fileChanges = taskFileChangesFromHistory(JSON.parse(fs.readFileSync(filePath, 'utf-8'))?.history);
  } catch {
    fileChanges = null;
  }
  if (historyMemo.size >= HISTORY_MEMO_MAX) historyMemo.delete(historyMemo.keys().next().value as string);
  historyMemo.set(sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, fileChanges });
  return fileChanges;
}

/** The recorded file changes of exactly this task's execution session. */
export function readTaskSessionFileChanges(
  taskId: string,
  readHistory?: (sessionId: string) => any[] | null,
  budget?: PeekBudget,
): AnyRecord | null {
  const id = String(taskId || '').trim();
  if (!id) return null;
  const sessionId = `task_${id}`;
  if (readHistory) return taskFileChangesFromHistory(readHistory(sessionId));
  return peekFileChangesForSession(sessionId, budget);
}

/** Per chat-history read: newest completions first, at most this many task lookups and bytes parsed. */
export const HYDRATE_MAX_TASKS = 8;
export const HYDRATE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The file changes of one run, for its owning agent only (null otherwise).
 * Used by the Runs detail read and at completion time.
 */
export function ownedTaskFileChanges(agentId: string, taskId: string, deps: TaskFileChangesDeps, budget?: PeekBudget): AnyRecord | null {
  const owner = String(agentId || '').trim();
  const id = String(taskId || '').trim();
  if (!owner || !id || !isSafeStorageId(`task_${id}`)) return null;
  let task: AnyRecord | null | undefined;
  try { task = deps.loadTask(id); } catch { task = null; }
  if (!task || String(task.id || '') !== id || !deps.ownsTask(owner, task)) return null;
  return readTaskSessionFileChanges(id, deps.readHistory, budget);
}

/**
 * Returns copies of agent chat messages with the card filled in from their own
 * task run. Never mutates or persists anything. Only exact completion rows
 * (isTaskCompletionMessage) whose task id appears on exactly one completion
 * row in this page, that carry no card yet, and whose task this agent owns are
 * filled. Work is bounded: newest first, HYDRATE_MAX_TASKS lookups and
 * HYDRATE_MAX_BYTES of uncached session parsing per call.
 */
export function hydrateAgentChatTaskFileChanges<T extends AnyRecord>(agentId: string, messages: T[], deps: TaskFileChangesDeps): T[] {
  const owner = String(agentId || '').trim();
  if (!owner || !Array.isArray(messages)) return messages;
  const completionsPerTask = new Map<string, number>();
  for (const message of messages) {
    if (!isTaskCompletionMessage(message)) continue;
    const taskId = String(message.metadata.taskId).trim();
    completionsPerTask.set(taskId, (completionsPerTask.get(taskId) || 0) + 1);
  }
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
