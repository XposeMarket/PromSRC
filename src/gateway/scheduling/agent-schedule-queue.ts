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

/** Independent of jobs.json: a draining gateway saving its own job cannot erase a wait. */
export class AgentScheduleQueue {
  private readonly dir: string;
  constructor(storePath: string) { this.dir = `${storePath}.agent-queue`; }
  private file(id: string) { return path.join(this.dir, createHash('sha256').update(id).digest('hex') + '.json'); }
  list(): WaitingRun[] {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch (e: any) { if (e.code === 'ENOENT') return []; throw e; }
    const rows: WaitingRun[] = [];
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const row = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')) as WaitingRun;
        if (typeof row.jobId === 'string' && path.basename(this.file(row.jobId)) === name && Number.isFinite(row.at) && row.owner && row.token) rows.push(row);
      } catch (err: any) { if (err.code !== 'ENOENT') console.warn('[CronScheduler] Unreadable waiting assignment:', name, err.message); }
    }
    return rows.sort((a, b) => a.at - b.at || a.jobId.localeCompare(b.jobId));
  }
  enqueue(jobId: string, owner: string, reason: string, slot?: ScheduledSlot): boolean {
    fs.mkdirSync(this.dir, { recursive: true });
    const row: WaitingRun = { jobId, owner, at: performance.timeOrigin + performance.now(), token: randomUUID(), reason, slot };
    return publishExclusive(this.file(jobId), JSON.stringify(row));
  }
  cancel(id: string) {
    try { fs.unlinkSync(this.file(id)); } catch (err: any) { if (err.code !== 'ENOENT') throw err; }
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
