/**
 * Which schedule the current work belongs to, and what it was told when it
 * started. It travels with the running code itself, so it cannot be guessed from
 * a chat id, inherited from an earlier run, or changed by editing the schedule.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

type Definition = {
  id: string; name?: string; prompt?: string; kind?: string; command?: string; payloadKind?: string; systemEventText?: string; subagent_id?: string; team_id?: string;
  skillIds?: string[]; context_refs?: Array<{ title: string; content: string }>; precheck?: unknown;
};
export type ScheduledRun = { jobId: string; name: string; digest: string; agentId?: string; active: boolean };

const storage = new AsyncLocalStorage<ScheduledRun>();

/** What makes a schedule itself. When it runs can change without being a different one. What it does cannot. */
export function scheduleDigest(job: Definition): string {
  return crypto.createHash('sha256').update(JSON.stringify([
    job.prompt ?? '', job.kind ?? 'agent', job.command ?? '', job.payloadKind ?? '', job.systemEventText ?? '', job.subagent_id ?? '', job.team_id ?? '',
    job.skillIds ?? [], (job.context_refs ?? []).map(({ title, content }) => [title, content]), job.precheck ?? null,
  ])).digest('hex');
}

export async function asScheduledRun<T>(job: Definition, work: () => Promise<T>): Promise<T> {
  const run: ScheduledRun = { jobId: job.id, name: job.name || job.id, digest: scheduleDigest(job), agentId: job.subagent_id, active: true };
  try { return await storage.run(run, work); } finally { run.active = false; }
}

/** Extra instructions reached this run, for example a message in its thread. It is no longer exactly what was approved. */
export function scheduledRunGotInstructions(): void {
  const run = storage.getStore();
  if (run) run.digest = '';
}

/** Null outside a run, and after it ended for anything it left behind. */
export function currentScheduledRun(): ScheduledRun | null {
  const run = storage.getStore();
  return run?.active ? run : null;
}
