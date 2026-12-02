import fs from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { performance } from 'perf_hooks';
import { listLiveRuntimes } from '../live-runtime-registry';
import { publishExclusive, type ScheduledSlot } from './scheduler-admission';
import type { CronJob } from './cron-scheduler';

export interface WaitingRun {
  jobId: string;
  owner: string; // canonical chat session, also the lease key
  at: number;
  token: string;
  slot?: ScheduledSlot;
  reason: string;
}

// Windows antivirus or another process can briefly hold a queue file open.
const UNLINK_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const UNLINK_ATTEMPTS = 5;
const UNLINK_BACKOFF_MS = 30;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Returns true when the file is gone (removed now or already absent). Never throws. */
function unlinkWithRetrySync(file: string): boolean {
  for (let attempt = 1; ; attempt++) {
    try { fs.unlinkSync(file); return true; }
    catch (err: any) {
      if (err?.code === 'ENOENT') return true;
      if (!UNLINK_RETRY_CODES.has(err?.code) || attempt >= UNLINK_ATTEMPTS) return false;
      sleepSync(UNLINK_BACKOFF_MS);
    }
  }
}

/** Independent of jobs.json: a draining gateway saving its own job cannot erase a wait. */
export class AgentScheduleQueue {
  private readonly dir: string;
  /**
   * File name -> token of rows whose removal failed. Those rows are hidden from list() in this
   * process (never drained or projected twice) and their unlink is retried on each list().
   */
  private readonly pendingRemoval = new Map<string, string>();
  constructor(storePath: string) { this.dir = `${storePath}.agent-queue`; }
  private file(id: string) { return path.join(this.dir, createHash('sha256').update(id).digest('hex') + '.json'); }
  private retryPendingRemovals(): void {
    for (const [name, token] of this.pendingRemoval) {
      const file = path.join(this.dir, name);
      let replaced = false;
      try { replaced = !!token && (JSON.parse(fs.readFileSync(file, 'utf8')) as WaitingRun).token !== token; }
      catch (err: any) { if (err?.code === 'ENOENT') { this.pendingRemoval.delete(name); continue; } }
      // A newer assignment took this file name: it is not ours to remove.
      if (replaced) { this.pendingRemoval.delete(name); continue; }
      if (unlinkWithRetrySync(file)) this.pendingRemoval.delete(name);
    }
  }
  list(): WaitingRun[] {
    this.retryPendingRemovals();
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch (e: any) { if (e.code === 'ENOENT') return []; throw e; }
    const rows: WaitingRun[] = [];
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const row = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')) as WaitingRun;
        if (typeof row.jobId === 'string' && path.basename(this.file(row.jobId)) === name && Number.isFinite(row.at) && row.owner && row.token
          && this.pendingRemoval.get(name) !== row.token) rows.push(row);
      } catch (err: any) { if (err.code !== 'ENOENT') console.warn('[CronScheduler] Unreadable waiting assignment:', name, err.message); }
    }
    return rows.sort((a, b) => a.at - b.at || a.jobId.localeCompare(b.jobId));
  }
  enqueue(jobId: string, owner: string, reason: string, slot?: ScheduledSlot): boolean {
    fs.mkdirSync(this.dir, { recursive: true });
    const row: WaitingRun = { jobId, owner, at: performance.timeOrigin + performance.now(), token: randomUUID(), reason, slot };
    return publishExclusive(this.file(jobId), JSON.stringify(row));
  }
  /** Never throws: a locked file is hidden and removed by a later list() once unlink succeeds. */
  cancel(id: string) {
    const file = this.file(id);
    const name = path.basename(file);
    let token = '';
    try { token = (JSON.parse(fs.readFileSync(file, 'utf8')) as WaitingRun).token || ''; }
    catch (err: any) { if (err?.code === 'ENOENT') { this.pendingRemoval.delete(name); return; } }
    if (unlinkWithRetrySync(file)) { this.pendingRemoval.delete(name); return; }
    this.pendingRemoval.set(name, token);
    console.warn(`[CronScheduler] Waiting assignment ${id} is locked and could not be removed; hidden and retried on the next queue read.`);
  }
  project(jobs: CronJob[]): CronJob[] {
    const waiting = new Map(this.list().map(r => [r.jobId, r]));
    if (!waiting.size) return jobs;
    const live = listLiveRuntimes().filter(r => r.status === 'running' && !r.completedAt);
    return jobs.map(job => {
      const row = waiting.get(job.id);
      if (!row || job.status === 'running' || !job.enabled) return job;
      const running = jobs.find(j => j.status === 'running' && j.subagent_id === job.subagent_id);
      const current = running?.name || live.find(r => r.agentId === job.subagent_id || r.sessionId === row.owner)?.label;
      return { ...job, status: 'queued', queuedAt: new Date(row.at).toISOString(), queueReason: current ? `Waiting for ${current}` : row.reason };
    });
  }
}

export function liveAgentBlocker(id: string, session: string): string | undefined {
  const r = listLiveRuntimes().find(r => !r.completedAt && r.status === 'running' &&
    (r.agentId === id || r.sessionId === session || r.sessionId === `subagent_chat_${id}`));
  return r ? (r.label || 'the current agent task').slice(0, 160) : undefined;
}
