import { createHash } from 'node:crypto';
import { isSteerableTaskRuntimeKind } from '../live-runtime-registry';
import { ACTIVITY_RECEIPT_LIMIT, type ActivitySendReceipt } from './task-store';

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

// One receipt per client send, stored inside the existing task record (bounded). task-store merges
// receipts into every load and save, so stale whole-task writers cannot erase one and a retry after
// a restart is still recognised from disk.
export type { ActivitySendReceipt };
export const ACTIVITY_SEND_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function activitySendHash(message:string, expected:unknown):string {
  const e = (expected && typeof expected === 'object' ? expected : {}) as Partial<Target>;
  return createHash('sha256').update(JSON.stringify([message, e.action ?? null, e.identity ?? null])).digest('hex');
}

/** Returns the earlier receipt for this send id from the loaded task record (loadTask merges every saved receipt). */
export function findActivitySend(task:{ id:string; activitySendReceipts?:ActivitySendReceipt[] }, id:string):ActivitySendReceipt|undefined {
  return (Array.isArray(task.activitySendReceipts) ? task.activitySendReceipts : []).find(r => r && r.id === id);
}

/** Persists the receipt synchronously. Returns false (never throws) when it could not be saved, so the
 *  caller fails closed. Callers must not await between find and record. */
export function recordActivitySend(taskId:string, receipt:ActivitySendReceipt,
  load:(id:string)=>any, save:(task:any)=>void):boolean {
  try {
    const task = load(taskId);
    if (!task) return false;
    const rest = (Array.isArray(task.activitySendReceipts) ? task.activitySendReceipts : []).filter((r:ActivitySendReceipt) => r && r.id !== receipt.id);
    const prior = findActivitySend(task, receipt.id);
    if (prior && (receipt.status === 'pending' || prior.hash !== receipt.hash)) return false;
    const seq = prior?.seq ?? (Math.max(0, ...rest.map((r:ActivitySendReceipt) => r.seq ?? 0)) + 1);
    if (!Number.isSafeInteger(seq)) return false;
    task.activitySendReceipts = [...rest, { ...receipt, seq }].slice(-ACTIVITY_RECEIPT_LIMIT);
    save(task);
    const saved = load(taskId);
    const kept = saved && findActivitySend(saved, receipt.id);
    return !!kept && saved.id === taskId && kept.seq === seq && kept.hash === receipt.hash
      && kept.status === receipt.status && kept.at === receipt.at;
  } catch {
    return false;
  }
}
