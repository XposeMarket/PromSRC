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

// One receipt per client send. Stored inside the existing task record (bounded) so a retry after a
// restart is still recognised; the in-memory copy covers runner saves that rewrite an older task copy.
export type ActivitySendReceipt = { id:string; hash:string; status:'pending'|'done'; at:number; code?:number; result?:Record<string,unknown> };
export const ACTIVITY_SEND_ID = /^[A-Za-z0-9_-]{8,128}$/;
const RECEIPT_LIMIT = 50;
const memory = new Map<string, ActivitySendReceipt>();

export function activitySendHash(message:string, expected:unknown):string {
  const e = (expected && typeof expected === 'object' ? expected : {}) as Partial<Target>;
  return createHash('sha256').update(JSON.stringify([message, e.action ?? null, e.identity ?? null])).digest('hex');
}

/** Returns the earlier receipt for this send id, from memory or the saved task record. */
export function findActivitySend(task:{ id:string; activitySendReceipts?:ActivitySendReceipt[] }, id:string):ActivitySendReceipt|undefined {
  return memory.get(`${task.id}\n${id}`) ?? (Array.isArray(task.activitySendReceipts) ? task.activitySendReceipts : []).find(r => r && r.id === id);
}

/** Writes the receipt synchronously (memory and task record). Callers must not await between find and record. */
export function recordActivitySend(taskId:string, receipt:ActivitySendReceipt,
  load:(id:string)=>any, save:(task:any)=>void):void {
  memory.set(`${taskId}\n${receipt.id}`, receipt);
  if (memory.size > 2000) memory.delete(memory.keys().next().value as string);
  const task = load(taskId);
  if (!task) return;
  const rest = (Array.isArray(task.activitySendReceipts) ? task.activitySendReceipts : []).filter((r:ActivitySendReceipt) => r && r.id !== receipt.id);
  task.activitySendReceipts = [...rest, receipt].slice(-RECEIPT_LIMIT);
  save(task);
}
