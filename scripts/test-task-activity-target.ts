import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(),'activity-target-'));
process.env.PROMETHEUS_APP_DATA_DIR = process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root,'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR);
const {activityTarget,matchesActivityTarget} = require('../src/gateway/tasks/activity-target');
const task = {id:'a',status:'running',startedAt:100};
const live = {id:'r',kind:'background_task',taskId:'a',startedAt:101,status:'running'};
const target = activityTarget(task,[live]);
assert(target && target.action === 'steer');
assert(matchesActivityTarget(target,{...target}));
for (const invalid of [null,{}, {...target,action:'resume'},activityTarget(task,[]),activityTarget(task,[live,live]),
  ...[{id:'replacement'},{taskId:'b'},{startedAt:102},{abortRequestedAt:103},{remoteHostPid:123},{kind:'main_chat'}].map(change=>activityTarget(task,[{...live,...change}]))]) {
  assert(!matchesActivityTarget(target,invalid));
}
const pause = {...task,status:'paused',pauseReason:'user_pause',pausedAt:201};
const resume = activityTarget(pause,[]);
assert(resume && resume.action === 'resume');
assert(!matchesActivityTarget(resume,activityTarget({...pause,pausedAt:202},[])));
assert(!activityTarget(pause,[live]));assert(!activityTarget(pause,[],true),'busy runner is not a resume target');assert(!activityTarget({...pause,pauseReason:'error'},[]));
for(const status of ['complete','failed','cancelled','queued','stalled']) assert(!activityTarget({...task,status},[live]));
assert(!matchesActivityTarget(null,null));
console.log('PASS exact execution, stale, remote, paused, ambiguous and terminal task targets');

async function exercise(capacity = false) {
  const express = require('express'), app = express();
  const {router} = require('../src/gateway/routes/tasks.router');
  const db = require('../src/gateway/tasks/task-store'), registry = require('../src/gateway/live-runtime-registry');
  app.use(express.json()); app.use(router);
  const server = app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const t = db.createTask({title:'Fixture',prompt:'One',sessionId:'fixture',channel:'web',subagentProfile:'fixture',plan:[]});
  db.updateTaskStatus(t.id,'running');
  const register = () => registry.registerLiveRuntime({kind:'subagent',label:'Fixture',sessionId:t.sessionId,taskId:t.id});
  let id = register();
  const url = `http://127.0.0.1:${server.address().port}/api/bg-tasks/${t.id}`;
  const read = async () => ((await (await fetch(url)).json()) as any).task.activityTarget;
  let n = 0; const nextId = () => `send-${process.pid}-${++n}`;
  const raw = async (body:any) => { const r = await fetch(url+'/turn/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}); return {status:r.status, body:await r.json() as any}; };
  const post = async (expectedActivity:any, clientSendId=nextId(), message='Check') => (await raw({message,expectedActivity,clientSendId})).status;
  const drain = () => registry.consumePendingRuntimeSteersForSession(`task_${t.id}`).length;
  // Throws EBUSY once on the first read of the task file that contains this send id (after its write).
  const withBusyReadBack = async <T,>(sendId:string, fn:()=>Promise<T>):Promise<T> => {
    const realRead = fs.readFileSync; let busy = false;
    (fs as any).readFileSync = (file:any,...rest:any[]) => {
      const data = (realRead as any)(file,...rest);
      if (!busy && String(file).includes(t.id) && String(data).includes(sendId)) { busy = true; const e:any = new Error('resource busy'); e.code='EBUSY'; throw e; }
      return data;
    };
    try { return await fn(); } finally { (fs as any).readFileSync = realRead; assert(busy,'fixture: read-back fault fired'); }
  };
  try {
    const first = await read(); assert.equal(first.action,'steer');
    if (capacity) {
      const rec = db.loadTask(t.id), future = Date.now()+60000;
      rec.activitySendReceipts = Array.from({length:50},(_,i)=>({id:`previous-${i}`,hash:'h',status:'done',at:future+i}));
      db.saveTask(rec);
      const request = {message:'Check',expectedActivity:first,clientSendId:nextId()};
      const sent = await raw(request); assert.equal(sent.status,200,'clock correction must retain the reservation'); assert.equal(drain(),1);
      db.resetActivityReceiptCacheForTests();
      const replay = await raw(request); assert.equal(drain(),0,'clock correction must not duplicate a dispatch');
      assert.equal(replay.status,sent.status); assert.deepEqual(replay.body,{...sent.body,duplicate:true});
      const ids = () => db.loadTask(t.id).activitySendReceipts.map((r:any)=>r.id);
      assert.deepEqual(ids(),[...Array.from({length:49},(_,i)=>`previous-${i+1}`),request.clientSendId]);
      // A successful write that silently loses the pending row must not be masked by the cache.
      const lost = {...request,clientSendId:nextId()}, write = fs.writeFileSync;
      let dropped = false;
      (fs as any).writeFileSync = (file:any,data:any,...args:any[]) => {
        if (String(file).includes(t.id) && typeof data==='string' && data.includes(lost.clientSendId)) {
          const snapshot = JSON.parse(data);
          snapshot.activitySendReceipts = snapshot.activitySendReceipts.filter((r:any)=>r.id!==lost.clientSendId);
          data = JSON.stringify(snapshot); dropped = true;
        }
        return (write as any)(file,data,...args);
      };
      let rejected;
      try { rejected = await raw(lost); } finally { (fs as any).writeFileSync = write; }
      assert(dropped); assert.equal(rejected.status,503); assert.equal(rejected.body.code,'send_not_recorded'); assert.equal(drain(),0);
      assert.equal((await raw(lost)).status,200); assert.equal(drain(),1);
      db.saveTask(rec); db.resetActivityReceiptCacheForTests();
      assert.deepEqual(ids().slice(-2),[request.clientSendId,lost.clientSendId]); assert.equal(ids()[0],'previous-2');
      console.log('PASS clock correction, insertion eviction, lost reservation and retry');
      return;
    }
    assert.equal(await post(undefined),400);
    registry.finishLiveRuntime(id); id = register();
    assert.equal(await post(first),409);
    assert.equal(registry.consumePendingRuntimeSteersForSession(`task_${t.id}`).length,0);
    const fresh = await read(); assert.equal(await post(fresh),200);
    assert.equal(drain(),1);
    // Steward repro: the same send retried before the runtime drains is one dispatch, not two.
    const sid = nextId();
    assert.equal(await post(fresh,sid),200);
    const again = await raw({message:'Check',expectedActivity:fresh,clientSendId:sid});
    assert.equal(again.status,200); assert.equal(again.body.duplicate,true);
    assert.equal(drain(),1,'identical retry must not dispatch twice');
    // Concurrent identical retries: one dispatch.
    const cid = nextId();
    const both = await Promise.all([post(fresh,cid),post(fresh,cid),post(fresh,cid)]);
    assert.deepEqual(both,[200,200,200]); assert.equal(drain(),1,'concurrent retries must dispatch once');
    // Conflicting reuse of a send id (different text or target) is rejected without dispatch.
    const conflict = await raw({message:'Different',expectedActivity:fresh,clientSendId:sid});
    assert.equal(conflict.status,409); assert.equal(conflict.body.code,'send_id_conflict');
    assert.equal((await raw({message:'Check',expectedActivity:{...fresh,identity:'x'},clientSendId:sid})).body.code,'send_id_conflict');
    assert.equal(drain(),0);
    // Two intentional sends with identical text keep distinct ids and both dispatch.
    assert.equal(await post(fresh),200); assert.equal(await post(fresh),200); assert.equal(drain(),2);
    // Receipt survives a restart: it is stored in the task record, and a pending one is never redispatched.
    const saved = db.loadTask(t.id).activitySendReceipts;
    assert(saved.some((r:any)=>r.id===sid && r.status==='done'));
    const crashed = nextId(); const rec = db.loadTask(t.id);
    rec.activitySendReceipts = [...rec.activitySendReceipts,{id:crashed,hash:require('../src/gateway/tasks/activity-target').activitySendHash('Check',fresh),status:'pending',at:Date.now()}]; db.saveTask(rec);
    const uncertain = await raw({message:'Check',expectedActivity:fresh,clientSendId:crashed});
    assert.equal(uncertain.status,409); assert.equal(uncertain.body.code,'delivery_uncertain'); assert.equal(drain(),0);
    // Steward repro (run_909693f387c6481e): a writer holding a task copy from before the send saves it
    // after the receipt, then unrelated receipt traffic churns memory. The retry must still be one dispatch.
    const target = require('../src/gateway/tasks/activity-target');
    const stale = db.loadTask(t.id); const staleId = nextId();
    assert.equal(await post(fresh,staleId),200); assert.equal(drain(),1);
    db.saveTask(stale);
    assert(db.loadTask(t.id).activitySendReceipts.some((r:any)=>r.id===staleId && r.status==='done'),'stale save keeps the receipt');
    for (let i=0;i<2001;i++) target.recordActivitySend(`other-${i}`,{id:`other-send-${i}`,hash:'h',status:'done',at:Date.now()},()=>({id:`other-${i}`}),()=>{});
    const staleRetry = await raw({message:'Check',expectedActivity:fresh,clientSendId:staleId});
    assert.equal(staleRetry.status,200); assert.equal(staleRetry.body.duplicate,true); assert.equal(drain(),0,'stale save + churn must not dispatch twice');
    const taskFile = (fs.readdirSync(root,{recursive:true}) as string[]).find(f=>path.basename(f)===`${t.id}.json` && /tasks/.test(f));
    assert(taskFile,'task record on disk');
    const onDisk = JSON.parse(fs.readFileSync(path.join(root,taskFile),'utf8')).activitySendReceipts;
    assert(onDisk.some((r:any)=>r.id===staleId && r.status==='done'),'receipt is on disk after the stale write');
    // Disk-only replay, as after a restart: forget in-process receipts, the saved record still answers.
    db.resetActivityReceiptCacheForTests();
    const diskRetry = await raw({message:'Check',expectedActivity:fresh,clientSendId:staleId});
    assert.equal(diskRetry.status,200); assert.equal(diskRetry.body.duplicate,true); assert.equal(drain(),0,'disk-only done retry must not dispatch');
    // Stale writer after a restart (cache empty) still cannot erase a pending receipt it never saw.
    const stale2 = db.loadTask(t.id); db.resetActivityReceiptCacheForTests();
    const pendingId = nextId(); const rec2 = db.loadTask(t.id);
    rec2.activitySendReceipts = [...rec2.activitySendReceipts,{id:pendingId,hash:target.activitySendHash('Check',fresh),status:'pending',at:Date.now()}]; db.saveTask(rec2);
    db.saveTask(stale2);
    assert.equal((await raw({message:'Check',expectedActivity:fresh,clientSendId:pendingId})).body.code,'delivery_uncertain'); assert.equal(drain(),0);
    // Persistence failure fails closed: nothing is sent, and the same id can be retried once storage recovers.
    const failId = nextId(); const realWrite = fs.writeFileSync;
    (fs as any).writeFileSync = (file:any,...rest:any[]) => { if (String(file).includes(t.id)) { const e:any = new Error('disk full'); e.code='ENOSPC'; throw e; } return (realWrite as any)(file,...rest); };
    let failed;
    try { failed = await raw({message:'Check',expectedActivity:fresh,clientSendId:failId}); } finally { (fs as any).writeFileSync = realWrite; }
    assert.equal(failed.status,503); assert.equal(failed.body.code,'send_not_recorded'); assert.equal(drain(),0,'unrecorded send must not dispatch');
    assert.equal(await post(fresh,failId),200); assert.equal(drain(),1,'retry after recovery sends once');
    // Steward repro (run_b660c9947b154674): the pending write lands but reading it back fails once (EBUSY).
    // Dispatch never began, so the promised identical retry sends exactly once, then dedupes.
    const busyBody = {message:'Check',expectedActivity:fresh,clientSendId:nextId()};
    const busyFirst = await withBusyReadBack(busyBody.clientSendId, () => raw(busyBody));
    assert.equal(busyFirst.status,503); assert.equal(busyFirst.body.code,'send_not_recorded'); assert.equal(drain(),0);
    assert(db.loadTask(t.id).activitySendReceipts.some((r:any)=>r.id===busyBody.clientSendId && r.status==='pending'),'fixture: pending row reached disk');
    const writePending = fs.writeFileSync;
    let stripped = false;
    (fs as any).writeFileSync = (file:any, data:any, ...args:any[]) => {
      if (String(file).includes(t.id) && typeof data === 'string' && data.includes(busyBody.clientSendId)) {
        const snapshot = JSON.parse(data);
        snapshot.activitySendReceipts = snapshot.activitySendReceipts.filter((r:any) => r.id !== busyBody.clientSendId);
        data = JSON.stringify(snapshot); stripped = true;
      }
      return (writePending as any)(file,data,...args);
    };
    try { assert.equal((await raw(busyBody)).status,503); }
    finally { (fs as any).writeFileSync = writePending; }
    assert(stripped); assert.equal(drain(),0,'a lost reclaimed reservation must not dispatch');
    const busyRetry = await raw(busyBody);
    assert.equal(busyRetry.status,200); assert.notEqual(busyRetry.body.duplicate,true); assert.equal(drain(),1,'retry after a failed read-back sends once');
    const busyAgain = await raw(busyBody);
    assert.equal(busyAgain.status,200); assert.equal(busyAgain.body.duplicate,true); assert.equal(drain(),0);
    // Same fault, then a restart before the retry: nothing proves dispatch never began, so it fails closed.
    const restartBody = {message:'Check',expectedActivity:fresh,clientSendId:nextId()};
    assert.equal((await withBusyReadBack(restartBody.clientSendId, () => raw(restartBody))).status,503);
    db.resetActivityReceiptCacheForTests(); target.resetActivitySendMarkersForTests();
    const afterRestart = await raw(restartBody);
    assert.equal(afterRestart.status,409); assert.equal(afterRestart.body.code,'delivery_uncertain'); assert.equal(drain(),0);
    // The completion write fails after dispatch: the receipt stays pending and a retry never resends.
    const withLostDone = async <T,>(sendId:string, fn:()=>Promise<T>):Promise<T> => {
      const writeDone = fs.writeFileSync; let doneFailed = false;
      (fs as any).writeFileSync = (file:any,data:any,...args:any[]) => {
        if (String(file).includes(t.id) && typeof data==='string' && data.includes(sendId)
            && JSON.parse(data).activitySendReceipts?.some((r:any)=>r.id===sendId && r.status==='done')) {
          doneFailed = true; const e:any = new Error('disk full'); e.code='ENOSPC'; throw e;
        }
        return (writeDone as any)(file,data,...args);
      };
      try { return await fn(); } finally { (fs as any).writeFileSync = writeDone; assert(doneFailed,'fixture: completion write fault fired'); }
    };
    const lostDone = {message:'Check',expectedActivity:fresh,clientSendId:nextId()};
    assert.equal((await withLostDone(lostDone.clientSendId, () => raw(lostDone))).status,200); assert.equal(drain(),1);
    const doneRetry = await raw(lostDone);
    assert.equal(doneRetry.status,409); assert.equal(doneRetry.body.code,'delivery_uncertain'); assert.equal(drain(),0,'lost completion write must not resend');
    // A reclaimed send whose completion write is then lost: dispatch began, so the retry never resends.
    const reclaimed = {message:'Check',expectedActivity:fresh,clientSendId:nextId()};
    assert.equal((await withBusyReadBack(reclaimed.clientSendId, () => raw(reclaimed))).status,503); assert.equal(drain(),0);
    assert.equal((await withLostDone(reclaimed.clientSendId, () => raw(reclaimed))).status,200); assert.equal(drain(),1);
    const reclaimedRetry = await raw(reclaimed);
    assert.equal(reclaimedRetry.body.code,'delivery_uncertain'); assert.equal(drain(),0,'reclaimed send must not dispatch twice');
    // Invalid bodies: missing/short id, missing target, extra keys, non-string message.
    for (const bad of [{message:'Check',expectedActivity:fresh},{message:'Check',expectedActivity:fresh,clientSendId:'x'},
      {message:'Check',clientSendId:nextId()},{message:'Check',expectedActivity:fresh,clientSendId:nextId(),extra:1},
      {message:7,expectedActivity:fresh,clientSendId:nextId()},{message:'   ',expectedActivity:fresh,clientSendId:nextId()}]) {
      assert.equal((await raw(bad)).status,400,JSON.stringify(bad));
    }
    assert.equal(drain(),0);
    // Remote (mirrored peer-process) runtimes are rejected by activityTarget; covered in the unit block above.
    // User pause: resume goes through the real route. The task runner is not initialised in this fixture,
    // so the launch fails part-way; the send must answer delivery_uncertain (not hang) and never resend.
    registry.finishLiveRuntime(id); id = '';
    db.updateTaskStatus(t.id,'paused',{pauseReason:'user_pause'} as any);
    const paused = await read(); assert.equal(paused && paused.action,'resume');
    const rid = nextId();
    const first2 = await raw({message:'Resume',expectedActivity:paused,clientSendId:rid});
    assert.equal(first2.status,409); assert.equal(first2.body.code,'delivery_uncertain');
    const retry2 = await raw({message:'Resume',expectedActivity:paused,clientSendId:rid});
    assert.equal(retry2.body.code,'delivery_uncertain');
    assert.equal(db.loadTask(t.id).journal.filter((j:any)=>String(j.content).includes('Task steer from task_panel: Resume')).length,1,'one steer write only');
    id = register(); db.updateTaskStatus(t.id,'running');
    // Identical retry after completion still returns the original result, never a new dispatch.
    db.updateTaskStatus(t.id,'complete');assert.equal(await post(fresh),409);assert.equal(await read(),null);
    assert.equal((await raw({message:'Check',expectedActivity:fresh,clientSendId:sid})).status,200); assert.equal(drain(),0);
    console.log('PASS replacement runtime, missing target, single injection, send-id dedupe (retry, concurrent, conflict, restart, invalid), immutable completion');
  } finally {
    registry.finishLiveRuntime(id);server.closeAllConnections();await new Promise<void>(resolve=>server.close(resolve));
  }
}
exercise(true).then(()=>exercise()).finally(async()=>{
  await new Promise(resolve=>setTimeout(resolve,300));
  fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
}).then(()=>process.exit(0),error=>{console.error(error);process.exit(1)});
