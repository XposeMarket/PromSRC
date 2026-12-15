import { createHash } from 'node:crypto';
import { isSteerableTaskRuntimeKind } from '../live-runtime-registry';

type Task = { id:string; status:string; startedAt:number; pauseReason?:string; pausedAt?:number; lastProgressAt?:number; completedAt?:number };
type Runtime = { id:string; kind:string; taskId?:string; startedAt:number; status?:string; remoteHostPid?:number; abortRequestedAt?:number };
type Target = { action:'steer'|'resume'; identity:string };

// Optimistic concurrency only; authorization remains with the gateway and task controls.
export function activityTarget(task:Task, runtimes:readonly Runtime[], runnerBusy=false):Target|null {
  if (!task.id || !Number.isSafeInteger(task.startedAt) || task.startedAt<=0 || task.completedAt) return null;
  const active = runtimes.filter(r=>r.taskId===task.id && r.status==='running' && isSteerableTaskRuntimeKind(r.kind));
  const target = (action:Target['action'], ...parts:unknown[]) => ({ action, identity:createHash('sha256')
    .update(JSON.stringify([task.id,task.startedAt,action,...parts])).digest('hex') });
  if (task.status==='running' && active.length===1) {
    const r = active[0];
    if (!r.id || r.abortRequestedAt || r.remoteHostPid || !Number.isSafeInteger(r.startedAt) || r.startedAt<task.startedAt) return null;
    return target('steer',r.id,r.startedAt);
  }
  const checkpoint = task.lastProgressAt ?? task.pausedAt;
  if (task.status==='paused' && task.pauseReason==='user_pause' && !active.length && !runnerBusy
      && checkpoint && Number.isSafeInteger(checkpoint) && checkpoint>=task.startedAt) return target('resume',task.pausedAt,checkpoint);
  return null;
}
export function matchesActivityTarget(current:Target|null, expected:unknown):boolean {
  if (!current || !expected || typeof expected !== 'object') return false;
  const submitted = expected as Partial<Target>;
  return current.action===submitted.action && current.identity===submitted.identity;
}
