/**
 * Supervisor-side deadline for gateways that are draining after a warm handoff.
 *
 * A draining gateway closed its listener and only finishes the turns it owns.
 * Its own drain cap (lifecycle.ts handoffMaxDrainMs, 12 h by default) runs
 * inside that process, so a permanently hung event loop never reaches it, and
 * on Windows its handoff pipe stays open, so the replacement keeps holding its
 * turns (and their mirrors keep blocking queued restarts) until someone kills
 * the pid by hand (2026-12-02, pid 24980).
 *
 * This guard runs in the supervisor, outside the possibly hung process. It
 * kills a draining child's process tree only when:
 *   - the child's own drain cap plus a grace period has passed (a healthy host
 *     exits on its own well before that), or
 *   - the child has reported drain progress over IPC at least once and then
 *     stayed silent for `stallMs` (its event loop is not running). A child that
 *     never reports (an older gateway build) is only held to the cap.
 * Holding stays better than double-running a live turn, so nothing here kills
 * a draining child that is still making progress before its cap.
 */
import { execFileSync } from 'child_process';

/** The gateway's own default drain cap; mirrors lifecycle.ts handoffMaxDrainMs. */
export const DEFAULT_GATEWAY_HANDOFF_MAX_DRAIN_MS = 12 * 60 * 60 * 1000;
/** Kill a draining child this long after its own cap (its in-process force exit fires at +15 min). */
export const DEFAULT_DRAINING_GATEWAY_KILL_GRACE_MS = 30 * 60 * 1000;
/** No drain beat for this long after the first one means the event loop is hung. */
export const DEFAULT_DRAINING_GATEWAY_STALL_MS = 10 * 60 * 1000;

export interface DrainingGatewayLimits {
  graceMs: number;
  stallMs: number;
}

function positiveMs(raw: unknown, fallback: number, min: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(min, Math.floor(value));
}

/** Limits from env (tests shorten them); defaults are the production values. */
export function resolveDrainingGatewayLimits(env: NodeJS.ProcessEnv = process.env): DrainingGatewayLimits {
  return {
    graceMs: positiveMs(env.PROMETHEUS_SUPERVISOR_DRAIN_KILL_GRACE_MS, DEFAULT_DRAINING_GATEWAY_KILL_GRACE_MS, 0),
    stallMs: positiveMs(env.PROMETHEUS_SUPERVISOR_DRAIN_STALL_MS, DEFAULT_DRAINING_GATEWAY_STALL_MS, 1_000),
  };
}

interface DrainingEntry {
  pid: number;
  startedAt: number;
  maxDrainMs: number;
  lastBeatAt: number;
  lastKillAt: number;
}

export type DrainingGatewayKillReason = 'drain_cap' | 'stalled';

export interface DrainingGatewayKill {
  pid: number;
  reason: DrainingGatewayKillReason;
  message: string;
}

export interface DrainingGatewayGuardOptions {
  kill: (pid: number) => void;
  log: (line: string) => void;
  now?: () => number;
  limits?: Partial<DrainingGatewayLimits>;
}

/** Re-kill a child that is still tracked this long after the last attempt. */
const KILL_RETRY_MS = 30_000;

export class DrainingGatewayGuard {
  private readonly entries = new Map<number, DrainingEntry>();
  private readonly limits: DrainingGatewayLimits;
  private readonly now: () => number;
  private lastSweepAt = 0;

  constructor(private readonly options: DrainingGatewayGuardOptions) {
    this.limits = { ...resolveDrainingGatewayLimits(), ...(options.limits || {}) };
    this.now = options.now || Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  has(pid: number): boolean {
    return this.entries.has(pid);
  }

  /** A child announced its handoff; its drain clock starts now. */
  track(pid: number, input: { maxDrainMs?: number } = {}): void {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const maxDrainMs = positiveMs(input.maxDrainMs, DEFAULT_GATEWAY_HANDOFF_MAX_DRAIN_MS, 1);
    this.entries.set(pid, { pid, startedAt: this.now(), maxDrainMs, lastBeatAt: 0, lastKillAt: 0 });
  }

  /** The draining child's event loop is alive and reported progress. */
  beat(pid: number): void {
    const entry = this.entries.get(pid);
    if (entry) entry.lastBeatAt = this.now();
  }

  untrack(pid: number): void {
    this.entries.delete(pid);
  }

  /** Deadline (epoch ms) past which this child is killed regardless of beats. */
  deadlineFor(pid: number): number | null {
    const entry = this.entries.get(pid);
    return entry ? entry.startedAt + entry.maxDrainMs + this.limits.graceMs : null;
  }

  /** The latest deadline over every tracked child, or null when none is tracked. */
  latestDeadline(): number | null {
    let latest: number | null = null;
    for (const pid of this.entries.keys()) {
      const deadline = this.deadlineFor(pid);
      if (deadline !== null && (latest === null || deadline > latest)) latest = deadline;
    }
    return latest;
  }

  pids(): number[] {
    return Array.from(this.entries.keys());
  }

  /**
   * Kill every tracked child that is past its cap or provably hung. Returns
   * what it killed (and logged). Call it on a timer from the supervisor.
   */
  sweep(): DrainingGatewayKill[] {
    const now = this.now();
    const sinceLastSweep = this.lastSweepAt ? now - this.lastSweepAt : 0;
    this.lastSweepAt = now;
    // The supervisor itself was suspended (machine sleep, debugger): the
    // children could not beat either. Restart the stall clocks instead of
    // killing every draining child the moment the machine wakes up.
    if (sinceLastSweep > this.limits.stallMs / 2) {
      for (const entry of this.entries.values()) {
        if (entry.lastBeatAt) entry.lastBeatAt = now;
      }
      if (this.entries.size) {
        this.options.log(`[GatewaySupervisor] Supervisor was not running for ${Math.round(sinceLastSweep / 1000)}s; restarting the drain-progress clocks of ${this.entries.size} draining gateway(s) instead of treating them as hung.`);
      }
    }
    const killed: DrainingGatewayKill[] = [];
    for (const entry of this.entries.values()) {
      if (entry.lastKillAt && now - entry.lastKillAt < KILL_RETRY_MS) continue;
      const drainingMs = now - entry.startedAt;
      const deadline = entry.startedAt + entry.maxDrainMs + this.limits.graceMs;
      let reason: DrainingGatewayKillReason | null = null;
      let message = '';
      if (now >= deadline) {
        reason = 'drain_cap';
        message = `[GatewaySupervisor] Draining gateway ${entry.pid} is still running ${Math.round(drainingMs / 60_000)} min after its handoff, past its drain cap (${Math.round(entry.maxDrainMs / 60_000)} min + ${Math.round(this.limits.graceMs / 60_000)} min grace). Killing its process tree so the replacement can recover the turns it still holds.`;
      } else if (entry.lastBeatAt && now - entry.lastBeatAt >= this.limits.stallMs) {
        reason = 'stalled';
        message = `[GatewaySupervisor] Draining gateway ${entry.pid} has sent no drain progress for ${Math.round((now - entry.lastBeatAt) / 1000)}s (limit ${Math.round(this.limits.stallMs / 1000)}s): its event loop is hung. Killing its process tree so the replacement can recover the turns it still holds.`;
      }
      if (!reason) continue;
      entry.lastKillAt = now;
      this.options.log(message);
      try {
        this.options.kill(entry.pid);
      } catch (error: any) {
        this.options.log(`[GatewaySupervisor] Killing draining gateway ${entry.pid} failed: ${error?.message || error}`);
      }
      killed.push({ pid: entry.pid, reason, message });
    }
    return killed;
  }
}

export type DrainingGatewayRetirementOutcome = 'drained' | 'deadline' | 'cancelled';

export interface DrainingGatewayRetirement {
  done: Promise<DrainingGatewayRetirementOutcome>;
  cancel(): void;
}

/**
 * The supervisor is retiring (a replacement supervisor took over, or another
 * gateway already serves) while draining children only it guards are alive.
 * No other process saw their handoff notices or gets their drain beats, so it
 * keeps sweeping (a stalled or past-cap child is killed right away) until every
 * tracked child has exited, and never past the latest tracked deadline, where
 * the sweep has killed whatever is left. After any kill it waits `settleMs` so
 * the tree kill's SIGKILL follow-up still runs before the caller exits. The
 * interval is ref'd on purpose: it keeps the retiring process alive.
 */
export function retireDrainingGateways(
  guard: DrainingGatewayGuard,
  options: { sweepMs: number; settleMs?: number; now?: () => number; log?: (line: string) => void },
): DrainingGatewayRetirement {
  const now = options.now || Date.now;
  const settleMs = Math.max(0, Math.min(60_000, options.settleMs ?? 3_000));
  const bound = guard.latestDeadline();
  let resolveDone!: (outcome: DrainingGatewayRetirementOutcome) => void;
  const done = new Promise<DrainingGatewayRetirementOutcome>((resolve) => { resolveDone = resolve; });
  let settled = false;
  let killedAny = false;
  let timer: NodeJS.Timeout | null = null;
  const finish = (outcome: DrainingGatewayRetirementOutcome) => {
    if (settled) return;
    settled = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (outcome !== 'cancelled' && killedAny && settleMs > 0) setTimeout(() => resolveDone(outcome), settleMs);
    else resolveDone(outcome);
  };
  const tick = () => {
    if (settled) return;
    if (!guard.size) return finish('drained');
    if (guard.sweep().length) killedAny = true;
    if (!guard.size) return finish('drained');
    if (bound !== null && now() >= bound) finish('deadline');
  };
  if (guard.size && bound !== null) {
    options.log?.(`[GatewaySupervisor] Supervisor is retiring with ${guard.size} draining gateway(s) (${guard.pids().join(', ')}); it keeps guarding them until they exit, at most until ${new Date(bound).toISOString()}.`);
  }
  tick();
  if (!settled) timer = setInterval(tick, Math.max(50, Math.min(15_000, Math.floor(options.sweepMs))));
  return { done, cancel: () => finish('cancelled') };
}

export interface KillableProcess {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

/** `ps -A -o pid=,ppid=` output -> [pid, ppid] rows; malformed lines are skipped. */
export function parsePsPidPpid(output: string): Array<[number, number]> {
  const rows: Array<[number, number]> = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (pid > 0) rows.push([pid, ppid]);
  }
  return rows;
}

/**
 * Every descendant of `rootPid` (children, grandchildren, ...), breadth first,
 * root excluded. Bounded so a corrupt or cyclic table cannot loop or explode.
 */
export function collectDescendantPids(rootPid: number, rows: Array<[number, number]>, limit = 4_096): number[] {
  const childrenOf = new Map<number, number[]>();
  for (const [pid, ppid] of rows) {
    if (pid === ppid) continue;
    const list = childrenOf.get(ppid);
    if (list) list.push(pid);
    else childrenOf.set(ppid, [pid]);
  }
  const seen = new Set<number>([rootPid]);
  const out: number[] = [];
  const queue = [rootPid];
  while (queue.length && out.length < limit) {
    for (const pid of childrenOf.get(queue.shift()!) || []) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      out.push(pid);
      queue.push(pid);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function posixDescendantPids(rootPid: number): number[] {
  try {
    const output = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
    return collectDescendantPids(rootPid, parsePsPidPpid(output));
  } catch {
    return [];
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(pid, signal); } catch {}
}

function pidIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; }
}

/**
 * Force-kill a gateway child and everything it started. Windows: taskkill /T /F
 * (a plain kill leaves its tool children running). POSIX: the whole descendant
 * tree is captured first (once the gateway dies they are re-parented and no
 * longer findable), all of it gets SIGTERM, and after `graceMs` every captured
 * pid that is still alive gets SIGKILL, even when the gateway itself already
 * exited. A hung event loop never runs a SIGTERM handler, and `child.killed`
 * turns true as soon as SIGTERM is *sent*, so the follow-up checks real state.
 */
export function killGatewayProcessTree(child: KillableProcess, graceMs = 2_500): void {
  const pid = Number(child.pid || 0);
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5_000, windowsHide: true });
      return;
    } catch {}
    try { child.kill('SIGKILL'); } catch {}
    return;
  }
  const descendants = posixDescendantPids(pid);
  for (const descendant of descendants) signalPid(descendant, 'SIGTERM');
  try { child.kill('SIGTERM'); } catch {}
  const timer = setTimeout(() => {
    for (const descendant of descendants) {
      if (pidIsAlive(descendant)) signalPid(descendant, 'SIGKILL');
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGKILL'); } catch {}
  }, graceMs);
  timer.unref?.();
}
