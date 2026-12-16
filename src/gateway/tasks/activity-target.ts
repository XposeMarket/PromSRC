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

// Sends whose pending receipt may have reached disk although recording reported failure, so this
// process never began their dispatch. Only these may be re-reserved by an identical retry. The set is
// in memory on purpose: after a restart nothing proves dispatch never started, so a leftover pending
// receipt stays delivery_uncertain. Bounded; an evicted entry also fails closed.
const UNDISPATCHED_LIMIT = 2000;
const undispatched = new Map<string, string>();
const sendKey = (taskId:string, id:string) => `${taskId}\u0000${id}`;
export function markActivitySendUndispatched(taskId:string, id:string, hash:string):void {
  const key = sendKey(taskId, id);
  undispatched.delete(key); undispatched.set(key, hash);
  while (undispatched.size > UNDISPATCHED_LIMIT) undispatched.delete(undispatched.keys().next().value as string);
}
export function isActivitySendUndispatched(taskId:string, id:string, hash:string):boolean {
  return undispatched.get(sendKey(taskId, id)) === hash;
}
/** Call immediately before dispatch: from then on a pending receipt means delivery is uncertain. */
export function beginActivitySendDispatch(taskId:string, id:string):void { undispatched.delete(sendKey(taskId, id)); }
/** Test hook: forget undispatched markers, as after a gateway restart. */
export function resetActivitySendMarkersForTests():void { undispatched.clear(); }

/** Persists the receipt synchronously. Returns false (never throws) when it could not be saved, so the
 *  caller fails closed. Callers must not await between find and record. `reclaim` lets a pending
 *  receipt this process proved undispatched (same hash) be reserved again. */
export function recordActivitySend(taskId:string, receipt:ActivitySendReceipt,
  load:(id:string)=>any, save:(task:any)=>void, reclaim=false):boolean {
  try {
    const task = load(taskId);
    if (!task) return false;
    const rest = (Array.isArray(task.activitySendReceipts) ? task.activitySendReceipts : []).filter((r:ActivitySendReceipt) => r && r.id !== receipt.id);
    const prior = findActivitySend(task, receipt.id);
    const reclaimable = reclaim && prior?.status === 'pending' && isActivitySendUndispatched(taskId, receipt.id, receipt.hash);
    if (prior && ((receipt.status === 'pending' && !reclaimable) || prior.hash !== receipt.hash)) return false;
    const seq = prior?.seq ?? (Math.max(0, ...rest.map((r:ActivitySendReceipt) => r.seq ?? 0)) + 1);
    if (!Number.isSafeInteger(seq)) return false;
    // A reclaimed reservation keeps its first timestamp: it is the same pending row, now verified.
    const next = { ...receipt, seq, ...(reclaimable ? { at: prior!.at } : {}) };
    task.activitySendReceipts = [...rest, next].slice(-ACTIVITY_RECEIPT_LIMIT);
    save(task);
    const saved = load(taskId);
    const kept = saved && findActivitySend(saved, receipt.id);
    return !!kept && saved.id === taskId && kept.seq === seq && kept.hash === receipt.hash
      && kept.status === receipt.status && kept.at === next.at;
  } catch {
    return false;
  }
}
