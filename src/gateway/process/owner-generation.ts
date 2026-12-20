import crypto from 'crypto';
import path from 'path';
import { execFileSync } from 'child_process';
import { isGatewayHandoffPidAlive } from '../runtime/gateway-handoff-protocol';

/**
 * A gateway generation: one process lifetime. Process records carry the
 * generation that owns them (stdin, kill, resize and the final record), so a
 * replacement gateway can tell a predecessor that is still draining from one
 * that is gone. A bare PID cannot: PIDs are recycled (#1249).
 */
export interface OwnerGeneration { id: string; pid: number; start: number }

const ownStart = Math.round(performance.timeOrigin);
const processGeneration: OwnerGeneration = { id: crypto.randomUUID(), pid: process.pid, start: ownStart };
export function currentGeneration(): OwnerGeneration { return processGeneration; }

export function isOwnerGeneration(value: unknown): value is OwnerGeneration {
  const g = value as OwnerGeneration;
  return !!g && typeof g === 'object' && typeof g.id === 'string' && /^[0-9a-f-]{36}$/.test(g.id)
    && Number.isSafeInteger(g.pid) && g.pid > 0 && Number.isSafeInteger(g.start) && g.start > 0;
}

// OS start time of a live PID. A synchronous probe, so answers are cached
// briefly; an unavailable answer stays uncertain (never treated as dead).
const probes = new Map<number, { at: number; start?: number }>();
function probeProcessStart(pid: number): number | undefined {
  const cached = probes.get(pid);
  if (cached && Date.now() - cached.at < 60_000) return cached.start;
  let start: number | undefined;
  try {
    const options = { encoding: 'utf8' as const, timeout: 1200, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };
    const value = process.platform === 'win32'
      ? Number(execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`], options))
      : Date.parse(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { ...options, env: { ...process.env, LC_ALL: 'C' } }).trim());
    if (Number.isFinite(value) && value > 0) start = value;
  } catch { /* identity unavailable */ }
  probes.set(pid, { at: Date.now(), start });
  return start;
}
export const ownerHooks = {
  probe: probeProcessStart,
  alive: (pid: number) => isGatewayHandoffPidAlive(pid),
  clear: () => probes.clear(),
};

/**
 * Whether a generation's process is still running: true, false, or
 * 'uncertain' (alive PID whose start time cannot be read; treated as alive,
 * so a command is never retired on a guess). On our own PID only our own
 * generation id is alive. For another PID, one now held by a process
 * that started after the recorded generation (2 s slack: the OS start time
 * precedes Node's timeOrigin) is a recycled PID, so that generation is gone.
 */
export function generationAlive(g: OwnerGeneration | undefined): boolean | 'uncertain' {
  if (!isOwnerGeneration(g)) return false;
  // Our own PID: only this process's generation is alive. Any other
  // generation recorded under this PID belongs to a dead process whose PID was
  // recycled to us, however close its recorded start is to ours.
  if (g.pid === process.pid) return g.id === processGeneration.id;
  if (!ownerHooks.alive(g.pid)) return false;
  const start = ownerHooks.probe(g.pid);
  if (start === undefined) return 'uncertain';
  return start <= g.start + 2000;
}
