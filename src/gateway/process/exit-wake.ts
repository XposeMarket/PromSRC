/**
 * Wake a chat when a supervised command exits (workspace_run wake_on_exit:true).
 *
 * The wake is an ordinary main-chat timer tagged with the run id, so it shares
 * the timers' delivery (own turn, or folded into the running one), persistence,
 * listing and cancellation. Its due time is a placeholder: the store never
 * reports it due until the exit is recorded here (origin.processExited).
 */
import { getProcessSupervisor } from './supervisor';
import { classifyCommandTermination } from './command-outcome';
import { createMainChatTimer } from '../timers/timer-create';
import { isAutomatedSessionId, listMainChatTimers, updateMainChatTimer, type MainChatTimer } from '../timers/timer-store';
import type { ProcessRunRecord } from './types';

import { getSessionExternalAgent } from '../session';
import { inferApprovalOrigin } from '../agents-runtime/session-ownership';

export const FOREGROUND_MS = 15_000;

export function canAutoWake(sessionId: string, args: Record<string, unknown>): boolean {
  return !!sessionId && !isAutomatedSessionId(sessionId) && !/^heartbeat_/i.test(sessionId)
    && inferApprovalOrigin(sessionId, undefined, args).originType === 'main_chat'
    && args.wake_on_exit !== false && args.wakeOnExit !== false && !args.pty && !args.stdin
    && !args.port && !args.elevated && !getSessionExternalAgent(sessionId);
}

export function armExitWake(sessionId: string, runId: string, broadcast?: (event: any) => void) {
  const { timer, created } = wakeChatOnProcessExit(sessionId, runId);
  if (created) broadcast?.({ type: 'timer_created', timer, sessionId });
  return { wakeTimerId: timer.id, note: `This chat will wake when ${runId} finishes (timer ${timer.id}; cancel it with the timer tool). If nothing else is left to do, end your turn now.` };
}

const watched = new Map<string, () => void>();

function pendingWakes(runId?: string): MainChatTimer[] {
  return listMainChatTimers().filter((timer) => timer.origin?.processRunId
    && (!runId || timer.origin.processRunId === runId)
    && (timer.status === 'pending' || timer.status === 'due_waiting'));
}

function commandName(run: ProcessRunRecord | null, runId: string): string {
  const text = String(run?.title || runId).replace(/\s+/g, ' ').trim();
  return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

function unwatch(timerId: string): void {
  const stop = watched.get(timerId);
  watched.delete(timerId);
  stop?.();
}

function markDue(timerId: string, runId: string): void {
  unwatch(timerId);
  const run = getProcessSupervisor().get(runId);
  if (run?.terminationReason === 'manual_cancel') { dropWake(timerId); return; } // someone stopped it on purpose
  const outcome = run?.state === 'exited'
    ? classifyCommandTermination({ code: run.exitCode ?? null, timedOut: run.timedOut === true, reason: run.terminationReason || 'exit', signal: run.exitSignal ?? null }, run.command).label
    : 'result unavailable';
  // Output stays out of this message: it arrives with user authority, and
  // command output must not. The model reads it as a tool result instead.
  updateMainChatTimer(timerId, {
    dueAt: new Date().toISOString(),
    origin: { ...listMainChatTimers().find((timer) => timer.id === timerId)?.origin, processRunId: runId, processExited: true },
    label: `Command finished: ${commandName(run, runId)}`,
    instruction: `The background command you asked to be woken for has finished [${outcome}]. Read its output with workspace_run(action:"wait", runId:"${runId}"), then continue the work that was waiting on it.`,
  }, { onlyIfWaiting: true });
}

function dropWake(timerId: string): void {
  unwatch(timerId);
  updateMainChatTimer(timerId, { status: 'cancelled', completedAt: new Date().toISOString() }, { onlyIfWaiting: true });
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
  if (isAutomatedSessionId(sessionId) || /^heartbeat_/i.test(sessionId)) {
    throw new Error('wake_on_exit only works in a main chat. Use workspace_run(action:"wait") with a longer timeout_ms here.');
  }
  const existing = pendingWakes(runId).find((timer) => timer.sessionId === sessionId);
  if (existing) return { timer: existing, created: false };
  const remote = runId.startsWith('remote:');
  const name = remote ? `remote command ${runId.slice(7, 15)}` : commandName(getProcessSupervisor().get(runId), runId);
  const timer = createMainChatTimer({
    sessionId,
    fromGoalTurn: true,
    dueAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    label: `When finished: ${name}`,
    instruction: `Wake this chat when the background command finishes: ${name}`,
    origin: { processRunId: runId },
  });
  if (!remote) watch(timer.id, runId);
  return { timer, created: true };
}

/** This chat read the result (or killed the run) inside a turn, so it needs no wake. */
export function cancelProcessExitWakes(runId: string, sessionId: string): void {
  for (const timer of pendingWakes(runId)) {
    if (timer.sessionId !== sessionId) continue;
    // At worst the chat gets one extra wake; the command's result must still be returned.
    try { dropWake(timer.id); } catch (error: any) { console.warn('[ExitWake] could not drop a wake:', error?.message || error); }
  }
}

/** Follow saved wakes this process is not watching yet (after a restart or handoff). */
export function syncProcessExitWakes(): void {
  for (const timer of pendingWakes()) {
    if (timer.origin!.processExited) continue;
    const key = String(timer.origin!.processRunId);
    if (!key.startsWith('remote:')) { watch(timer.id, key); continue; }
    // ComputerHome already tracks jobs across reconnects and restarts. Inspect its
    // local record on the timer tick; never start a command or trust its output.
    const id = key.slice(7);
    if (!/^[a-f0-9-]{36}$/.test(id)) { dropWake(timer.id); continue; }
    const { getComputerHome } = require('../computers/runtime') as typeof import('../computers/runtime');
    void getComputerHome().then(home => {
      const job = home.job(id);
      if (!job || job.chatId !== timer.sessionId) { dropWake(timer.id); return; }
      if (job.state !== 'finished' && job.state !== 'unknown') return;
      const outcome = job.state === 'unknown' ? 'has an unknown outcome; do not repeat it'
        : job.receipt?.state === 'cancelled' ? 'was cancelled' : 'finished';
      updateMainChatTimer(timer.id, {
        dueAt: new Date().toISOString(), origin: { ...timer.origin, processExited: true },
        label: `Remote command ${id.slice(0, 8)}: ${outcome}`,
        instruction: `Remote command ${id} ${outcome}. Read its result with workspace_run(action:"wait", runId:"${id}"), then continue the work that was waiting on it.`,
      }, { onlyIfWaiting: true });
    }).catch(() => { /* Home may be handing over; retry on the next timer tick. */ });
  }
}
