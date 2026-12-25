/**
 * Wake a chat when a supervised command exits (workspace_run wake_on_exit:true).
 *
 * The wake is an ordinary main-chat timer tagged with the run id. It is created
 * with a far-off due time and becomes due when the command exits, so it shares
 * the timers' delivery (own turn, or folded into the running one), persistence,
 * listing and cancellation.
 */
import { getProcessSupervisor } from './supervisor';
import { classifyCommandTermination } from './command-outcome';
import { createMainChatTimer } from '../timers/timer-create';
import { cancelMainChatTimer, isAutomatedSessionId, listMainChatTimers, updateMainChatTimer, type MainChatTimer } from '../timers/timer-store';
import type { ProcessRunRecord } from './types';

/** If the command never exits, the chat is told so once instead of never. */
export const EXIT_WAKE_FALLBACK_MS = 24 * 60 * 60 * 1000;

const watched = new Map<string, () => void>();

function pendingWakes(runId?: string): MainChatTimer[] {
  return listMainChatTimers().filter((timer) => timer.origin?.processRunId
    && (!runId || timer.origin.processRunId === runId)
    && (timer.status === 'pending' || timer.status === 'due_waiting'));
}

function commandName(run: ProcessRunRecord | null, runId: string): string {
  const text = String(run?.title || run?.command || runId).replace(/\s+/g, ' ').trim();
  return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

function unwatch(timerId: string): void {
  const stop = watched.get(timerId);
  watched.delete(timerId);
  stop?.();
}

function markDue(timerId: string, runId: string): void {
  unwatch(timerId);
  if (!pendingWakes(runId).some((timer) => timer.id === timerId)) return; // already collected or cancelled
  const run = getProcessSupervisor().get(runId);
  const outcome = run?.state === 'exited'
    ? classifyCommandTermination({ code: run.exitCode ?? null, timedOut: run.timedOut === true, reason: run.terminationReason || 'exit', signal: run.exitSignal ?? null }, run.command).label
    : 'result unavailable';
  // Output stays out of this message: it arrives with user authority, and
  // command output must not. The model reads it as a tool result instead.
  updateMainChatTimer(timerId, {
    dueAt: new Date().toISOString(),
    label: `Command finished: ${commandName(run, runId)}`,
    instruction: `The background command you asked to be woken for has finished [${outcome}]: ${commandName(run, runId)}. Read its output with workspace_run(action:"wait", runId:"${runId}"), then continue the work that was waiting on it.`,
  });
}

function watch(timerId: string, runId: string): void {
  if (watched.has(timerId)) return;
  watched.set(timerId, () => {});
  const settle = () => {
    try { markDue(timerId, runId); } catch (error: any) {
      watched.delete(timerId); // retried by the next syncProcessExitWakes pass
      console.warn(`[ExitWake] could not wake the chat for ${runId}:`, error?.message || error);
    }
  };
  const stop = getProcessSupervisor().observeExit(runId, settle, settle);
  if (watched.has(timerId)) watched.set(timerId, stop);
  else stop();
}

/** Throws when this session cannot be woken (automated sessions, connected agents). */
export function wakeChatOnProcessExit(sessionId: string, runId: string): { timer: MainChatTimer; created: boolean } {
  if (isAutomatedSessionId(sessionId)) {
    throw new Error('wake_on_exit only works in a main chat. Use workspace_run(action:"wait") with a longer timeout_ms here.');
  }
  const existing = pendingWakes(runId).find((timer) => timer.sessionId === sessionId);
  if (existing) return { timer: existing, created: false };
  const name = commandName(getProcessSupervisor().get(runId), runId);
  const timer = createMainChatTimer({
    sessionId,
    fromGoalTurn: true,
    dueAt: new Date(Date.now() + EXIT_WAKE_FALLBACK_MS),
    label: `When finished: ${name}`,
    instruction: `The background command you asked to be woken for is still running after 24 hours: ${name}. Check it with workspace_run(action:"status", runId:"${runId}"), then decide whether to keep waiting or stop it.`,
    origin: { processRunId: runId },
  });
  watch(timer.id, runId);
  return { timer, created: true };
}

/** The result was read (or the run was killed) inside a turn, so no wake is needed. */
export function cancelProcessExitWakes(runId: string, sessionId: string): void {
  for (const timer of pendingWakes(runId)) {
    if (timer.sessionId !== sessionId) continue;
    unwatch(timer.id);
    cancelMainChatTimer(timer.id);
  }
}

/** Follow saved wakes this process is not watching yet (after a restart or handoff). */
export function syncProcessExitWakes(): void {
  for (const timer of pendingWakes()) {
    if (Date.parse(timer.dueAt) > Date.now()) watch(timer.id, String(timer.origin!.processRunId));
  }
}
