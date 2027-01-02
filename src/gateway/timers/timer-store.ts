import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { quarantineCorruptStateFile, writeFileAtomicSync } from '../state-file-quarantine';
import { isPidAlive } from '../runtime/recovery-claims';
import { PolledRows } from '../polled-rows';

/** Cron, task, agent and team sessions. A timer turn cannot run in these. */
export function isAutomatedSessionId(sessionId: unknown): boolean {
  return /^(cron_|task_|background_|dispatch_|self_repair_|team_|agent_|auto_)/i.test(String(sessionId || '').trim());
}

export type MainChatTimerStatus = 'pending' | 'due_waiting' | 'running' | 'completed' | 'cancelled' | 'failed';

/**
 * `run` (default): the instruction becomes a model turn, or is folded into the
 * turn already running in its chat. `notify`: a plain reminder, posted in the
 * chat and pushed to devices with no model call. Stored as `delivery.mode`, so
 * the saved timer shape is unchanged and older builds read it as `run`.
 */
export type MainChatTimerMode = 'run' | 'notify';

export function getMainChatTimerMode(timer: Pick<MainChatTimer, 'delivery'> | null | undefined): MainChatTimerMode {
  return String(timer?.delivery?.mode || '').trim().toLowerCase() === 'notify' ? 'notify' : 'run';
}

export const MAIN_CHAT_TIMER_MODE_ERROR = 'timer mode must be "run" (Prometheus acts on it) or "notify" (plain reminder, no model call).';

/** Tool arg -> mode. undefined = not given; null = invalid value. */
export function parseMainChatTimerModeArg(raw: unknown): MainChatTimerMode | null | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const value = String(raw).trim().toLowerCase();
  if (value === 'run' || value === 'turn' || value === 'task') return 'run';
  if (value === 'notify' || value === 'reminder' || value === 'remind') return 'notify';
  return null;
}

/** The delivery record to store for a mode, preserving other delivery keys. */
export function withMainChatTimerMode(delivery: Record<string, any> | undefined, mode: MainChatTimerMode): Record<string, any> | undefined {
  const next: Record<string, any> = { ...(delivery || {}) };
  if (mode === 'notify') next.mode = 'notify';
  else delete next.mode;
  return Object.keys(next).length ? next : undefined;
}

export interface MainChatTimer {
  id: string;
  sessionId: string;
  label: string;
  instruction: string;
  dueAt: string;
  status: MainChatTimerStatus;
  createdAt: string;
  updatedAt: string;
  firedAt?: string;
  completedAt?: string;
  resultPreview?: string;
  error?: string;
  origin?: Record<string, any>;
  delivery?: Record<string, any>;
  /** Gateway process that marked this timer `running` (kept afterwards for diagnostics). */
  ownerPid?: number;
  /** ISO start time of that process, so a reused pid is not mistaken for the owner. */
  ownerStartedAt?: string;
}

interface TimerStoreData {
  timers: MainChatTimer[];
  updatedAt: string;
}

// A `running` timer is owned by the process that fired it, recorded on the timer
// as ownerPid + ownerStartedAt. A later process recovers a running timer only
// once that owner is gone, so it is picked up again instead of remaining
// stranded forever. Records without an owner (written by older builds) are
// recovered on any fresh boot.
const timerStoreProcessStartedAt = Date.now();
const timerOwnerPid = process.pid;
const timerOwnerStartedAt = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();

/**
 * Backstop for pid reuse: an unrelated process that took a dead owner's pid
 * cannot be told apart from the owner, so a running timer fired longer ago than
 * this is recovered even while its owner pid still answers.
 */
export const OWNED_RUNNING_TIMER_MAX_MS = 24 * 60 * 60 * 1000;

/** Who is asking, and how to tell whether another process exists. Overridable in tests. */
export interface TimerOwnerProbe {
  pid: number;
  startedAt: string;
  isPidAlive: (pid: number) => boolean;
  nowMs: number;
}

function getTimerDir(): string {
  return path.join(getConfig().getConfigDir(), 'timers');
}

function getTimerStorePath(): string {
  return path.join(getTimerDir(), 'timers.json');
}

function defaultStore(): TimerStoreData {
  return { timers: [], updatedAt: new Date().toISOString() };
}

function normalizeTimer(raw: any): MainChatTimer | null {
  const id = String(raw?.id || '').trim();
  const sessionId = String(raw?.sessionId || '').trim();
  const instruction = String(raw?.instruction || '').trim();
  const due = new Date(String(raw?.dueAt || ''));
  if (!id || !sessionId || !instruction || !Number.isFinite(due.getTime())) return null;
  const status = String(raw?.status || 'pending') as MainChatTimerStatus;
  return {
    id,
    sessionId,
    label: String(raw?.label || instruction.slice(0, 60) || 'Timer').trim(),
    instruction,
    dueAt: due.toISOString(),
    status: ['pending', 'due_waiting', 'running', 'completed', 'cancelled', 'failed'].includes(status) ? status : 'pending',
    createdAt: String(raw?.createdAt || new Date().toISOString()),
    updatedAt: String(raw?.updatedAt || new Date().toISOString()),
    firedAt: raw?.firedAt ? String(raw.firedAt) : undefined,
    completedAt: raw?.completedAt ? String(raw.completedAt) : undefined,
    resultPreview: raw?.resultPreview ? String(raw.resultPreview) : undefined,
    error: raw?.error ? String(raw.error) : undefined,
    origin: raw?.origin && typeof raw.origin === 'object' ? raw.origin : undefined,
    delivery: raw?.delivery && typeof raw.delivery === 'object' ? raw.delivery : undefined,
    ownerPid: Number.isInteger(Number(raw?.ownerPid)) && Number(raw.ownerPid) > 0 ? Number(raw.ownerPid) : undefined,
    ownerStartedAt: raw?.ownerStartedAt ? String(raw.ownerStartedAt) : undefined,
  };
}

/**
 * True when a `running` timer is being run by a process that still exists: this
 * one, or another gateway that is alive (the draining host after a warm
 * handoff). Records without an owner return false.
 */
function isTimerRunningInLiveProcess(timer: MainChatTimer, probe: TimerOwnerProbe): boolean {
  const ownerPid = Number(timer.ownerPid);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) return false;
  // Same pid with a recorded start time is decisive: an exact match is this
  // process (never recover, uncapped); a mismatch means this process reused a
  // dead owner's pid.
  if (ownerPid === probe.pid && timer.ownerStartedAt) return timer.ownerStartedAt === probe.startedAt;
  // Everything else is unproven (another pid, or this pid with no start time
  // recorded), so it is bounded by the age cap.
  const firedAtMs = new Date(timer.firedAt || timer.updatedAt).getTime();
  if (Number.isFinite(firedAtMs) && probe.nowMs - firedAtMs > OWNED_RUNNING_TIMER_MAX_MS) return false;
  return ownerPid === probe.pid || probe.isPidAlive(ownerPid);
}

export function recoverStrandedMainChatTimers(
  timers: MainChatTimer[],
  processStartedAt: number = timerStoreProcessStartedAt,
  ownerProbe: Partial<TimerOwnerProbe> = {},
): boolean {
  const probe: TimerOwnerProbe = { pid: timerOwnerPid, startedAt: timerOwnerStartedAt, isPidAlive, nowMs: Date.now(), ...ownerProbe };
  let recovered = false;
  for (const timer of timers) {
    const lastOwnedAt = new Date(timer.firedAt || timer.updatedAt).getTime();
    if (timer.status !== 'running' || !Number.isFinite(lastOwnedAt) || lastOwnedAt >= processStartedAt) continue;
    // After a warm handoff the gateway that fired this timer is still alive as a
    // draining host and still running the turn. Recovering the timer here would
    // start a second copy of that turn (2026-11-27: one timer ran three times).
    if (isTimerRunningInLiveProcess(timer, probe)) continue;
    // The original runner died with the previous process. Preserve its schedule
    // semantics: future timers wait pending; elapsed timers wait to be claimed.
    timer.status = new Date(timer.dueAt).getTime() <= processStartedAt ? 'due_waiting' : 'pending';
    timer.firedAt = undefined;
    timer.completedAt = undefined;
    timer.ownerPid = undefined;
    timer.ownerStartedAt = undefined;
    timer.error = 'Recovered after the process that owned this timer stopped.';
    timer.updatedAt = new Date().toISOString();
    recovered = true;
  }
  return recovered;
}

// Set when a load's result is not simply what the file says: the next read must load again.
let loadIncomplete = false;

export function loadStore(): TimerStoreData {
  loadIncomplete = false;
  const p = getTimerStorePath();
  if (!fs.existsSync(p)) return defaultStore();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    const timers = Array.isArray(parsed?.timers)
      ? parsed.timers.map(normalizeTimer).filter(Boolean) as MainChatTimer[]
      : [];
    const store: TimerStoreData = {
      timers,
      updatedAt: String(parsed?.updatedAt || new Date().toISOString()),
    };
    if (recoverStrandedMainChatTimers(store.timers)) {
      // A reader must not save its copy over another gateway's newer one: recover again under the lock.
      if (storeLocked) saveStore(store);
      else {
        // A busy lock is not a damaged file: this read is already recovered, and the next one saves it.
        try { mutateTimerStore(() => undefined); } catch (err: any) { loadIncomplete = true; console.warn('[MainChatTimers] recovery not saved yet:', err?.message || err); }
      }
    }
    return store;
  } catch (err) {
    // Preserve the damaged file before the next save replaces it with defaults.
    loadIncomplete = true;
    quarantineCorruptStateFile(p, 'MainChatTimers', err);
    return defaultStore();
  }
}

export function saveStore(store: TimerStoreData): void {
  const dir = getTimerDir();
  fs.mkdirSync(dir, { recursive: true });
  store.updatedAt = new Date().toISOString();
  // pid+random temp name: overlapping gateways (warm handoff) must not share a temp file.
  writeFileAtomicSync(getTimerStorePath(), JSON.stringify(store, null, 2));
}

let storeLocked = false;

/**
 * Load, change and save the timers as one step. Two gateways share this file
 * during a warm handoff, so each change holds a cross-process SQLite write lock
 * (released by the OS if the holder dies). Throws without changing anything when
 * the lock is unavailable. `fn` calls `save` when it changed something.
 */
export function mutateTimerStore<T>(fn: (store: TimerStoreData, save: () => void) => T): T {
  if (storeLocked) throw new Error('timer store changes cannot be nested');
  fs.mkdirSync(getTimerDir(), { recursive: true });
  const Database = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new Database(path.join(getTimerDir(), 'timers.lock.sqlite'), { timeout: 2000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    storeLocked = true;
    const store = loadStore();
    return fn(store, () => saveStore(store));
  } finally {
    storeLocked = false;
    try { db.close(); } catch { /* closing releases the lock */ }
  }
}

/**
 * Timers that are not completed or cancelled. The runner asks for these every
 * few seconds. A running timer is never served from memory: whether it needs
 * recovery depends on its owner process, not on the file.
 */
const openTimerRows = new PolledRows<MainChatTimer>();
function loadOpenTimers(): MainChatTimer[] {
  return openTimerRows.read(getTimerStorePath(), 'open',
    () => loadStore().timers.filter((timer) => !['completed', 'cancelled'].includes(timer.status)),
    (timers) => !loadIncomplete && !timers.some((timer) => timer.status === 'running'));
}

export function listMainChatTimers(filter?: { sessionId?: string; includeDone?: boolean }): MainChatTimer[] {
  const sessionId = String(filter?.sessionId || '').trim();
  const includeDone = filter?.includeDone === true;
  return (includeDone ? loadStore().timers : loadOpenTimers())
    .filter((timer) => !sessionId || timer.sessionId === sessionId)
    .sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());
}

// Bind only receipts returned by this turn. Cancellation and delivery take the same lock.
export function bindPlanWakes(sessionId: string, runtimeId: string, receipts: Set<string>): boolean {
  if (!runtimeId || !receipts.size) return false;
  return mutateTimerStore((store, save) => {
    let bound = false;
    for (const timer of store.timers) {
      if (!receipts.has(timer.id) || timer.sessionId !== sessionId || getMainChatTimerMode(timer) !== 'run'
        || (timer.status !== 'pending' && timer.status !== 'due_waiting')) continue;
      const origin = timer.origin;
      if (!origin || (!origin.processRunId && !origin.githubChecks) || origin.goalId
        || (origin.predecessorRuntimeId && origin.predecessorRuntimeId !== runtimeId)) continue;
      timer.origin = { ...origin, predecessorRuntimeId: runtimeId };
      timer.updatedAt = new Date().toISOString();
      bound = true;
    }
    if (bound) save();
    return bound;
  });
}

function isDue(timer: MainChatTimer, nowMs: number): boolean {
  return (timer.status === 'pending' || timer.status === 'due_waiting')
    // Command wakes wait for exit, not the placeholder time.
    && (!timer.origin?.processRunId || timer.origin.processExited === true)
    && Date.parse(timer.dueAt) <= nowMs;
}

export function getDueMainChatTimers(now: Date = new Date()): MainChatTimer[] {
  const nowMs = now.getTime();
  return loadOpenTimers()
    .filter(timer => isDue(timer, nowMs))
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
}

/**
 * Mark a due timer as running in this process and record this process as its
 * owner. Returns null when the timer is no longer due (cancelled, or already
 * claimed by another gateway process); the caller must not run it then.
 */
export function claimMainChatTimerForRun(id: string, firedAt: string = new Date().toISOString(), expectedMode?: MainChatTimerMode): MainChatTimer | null {
  const timerId = String(id || '').trim();
  if (!timerId) return null;
  return updateMainChatTimer(timerId, {
    status: 'running',
    firedAt,
    ownerPid: timerOwnerPid,
    ownerStartedAt: timerOwnerStartedAt,
  }, { onlyIfDue: true, expectedMode });
}

/**
 * `onlyIfWaiting`: null without a change once the timer has fired, finished or been cancelled.
 * `ifRunningSince`: unchanged unless this firing still runs, so a late retry cannot undo a newer change.
 */
export function updateMainChatTimer(id: string, patch: Partial<MainChatTimer>, options: {
  onlyIfWaiting?: boolean;
  onlyIfDue?: boolean;
  expectedMode?: MainChatTimerMode;
  onlyIfEditable?: boolean;
  ifRunningSince?: string;
} = {}): MainChatTimer | null {
  const timerId = String(id || '').trim();
  if (!timerId) return null;
  return mutateTimerStore((store, save) => {
    const idx = store.timers.findIndex((timer) => timer.id === timerId);
    if (idx < 0) return null;
    const current = store.timers[idx];
    // A due scan is only a hint. Recheck under the same lock as the claim;
    // a mode change must go through the correct delivery path on the next tick.
    if (options.onlyIfDue && !isDue(current, Date.now())) return null;
    if (options.expectedMode && getMainChatTimerMode(current) !== options.expectedMode) return null;
    if (options.onlyIfEditable && ['running', 'completed', 'cancelled'].includes(current.status)) return null;
    if (options.onlyIfWaiting && current.status !== 'pending' && current.status !== 'due_waiting') return null;
    if (options.ifRunningSince && (current.status !== 'running' || current.firedAt !== options.ifRunningSince)) return current;
    // A settling async timer turn must not undo an owner's cancellation.
    if (current.status === 'cancelled' && patch.status && patch.status !== 'cancelled') return current;
    store.timers[idx] = {
      ...current,
      ...patch,
      id: current.id,
      updatedAt: new Date().toISOString(),
    };
    save();
    return store.timers[idx];
  });
}

export function cancelMainChatTimer(id: string): MainChatTimer | null {
  return updateMainChatTimer(id, {
    status: 'cancelled',
    completedAt: new Date().toISOString(),
  });
}

/** Cancel only timers with explicit goal ownership, never ordinary reminders. */
export function cancelMainChatGoalTimers(sessionId: string, goalId: string, reason = 'goal stopped'): void {
  // Stopping a goal must not fail on a busy timer store: the runner checks the goal again before firing.
  try { mutateTimerStore((store, save) => {
    let changed = false;
    for (const timer of store.timers) {
      if (timer.sessionId !== sessionId || timer.origin?.goalId !== goalId
        || !['pending', 'due_waiting', 'running'].includes(timer.status)) continue;
      timer.status = 'cancelled';
      timer.error = reason;
      timer.completedAt = new Date().toISOString();
      timer.updatedAt = timer.completedAt;
      changed = true;
    }
    if (changed) save();
  }); } catch (err: any) { console.warn('[MainChatTimers] goal timers not cancelled yet:', err?.message || err); }
}
