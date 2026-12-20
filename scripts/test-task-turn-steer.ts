import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
async function main() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'activity-steer-'));
  Object.assign(process.env,{PROMETHEUS_DATA_DIR:root,PROMETHEUS_APP_DATA_DIR:root,PROMETHEUS_WORKSPACE_DIR:path.join(root,'workspace')});
  const express=require('express');
  const {registerSteerRoutes}=require('../src/gateway/routes/chat/steer');
  const {registerLiveRuntime,finishLiveRuntime,consumePendingRuntimeSteersForSession}=require('../src/gateway/live-runtime-registry');
  const {recordPlannedChatProgress,waitForPlannedChatResume}=require('../src/gateway/tasks/planned-chat-runs');
  const {getSession}=require('../src/gateway/session');
  const sessionId='isolated-activity';
  const runtimeId=registerLiveRuntime({kind:'main_chat',label:'Test',sessionId,deferTerminalCleanup:true});
  recordPlannedChatProgress(runtimeId,sessionId,{source:'declared',taskSummary:'Plan',activeIndex:0,items:[{text:'Start',status:'in_progress'},{text:'End',status:'pending'}]},'Plan');
  await waitForPlannedChatResume(runtimeId);
  const stream={active:true,runtimeId,streamId:'stream',events:[],nextSeq:1};
  getSession(sessionId).history.push({role:'user',content:'Start',taskTurnRuntimeId:runtimeId,taskTurnStreamId:stream.streamId});
  const app=express();app.use(express.json());registerSteerRoutes(app,{getMainChatStream:(id:string)=>id===sessionId?stream:null});
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.on('listening',resolve));
  try {
    const url=`http://127.0.0.1:${server.address().port}/api/bg-tasks/chat-plan:${runtimeId}/turn/steer`;
    const send=(fields:object)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message:'change',expectedRuntimeId:runtimeId,clientSteerId:'example-id-000001',...fields})});
    assert.equal((await send({sessionId:'other'})).status,400);
    assert.equal((await send({expectedRuntimeId:'foreign'})).status,409);
    assert.equal((await send({clientSteerId:''})).status,400);
    assert.equal((await send({attachments:[]})).status,400);
    const pair=await Promise.all([send({}),send({})]);assert.deepEqual(pair.map(x=>x.status),[200,200]);
    assert.equal((await send({message:'other'})).status,409);
    assert.equal(getSession(sessionId).history.filter((m:any)=>m.steerEventId).length,1);
    assert.equal(consumePendingRuntimeSteersForSession(sessionId, 4, 'other').length,0);
    assert.equal(consumePendingRuntimeSteersForSession(sessionId, 4, runtimeId).length,1);
    getSession(sessionId).history.length = 0;
    assert.equal((await send({})).status,200);
    const runs = require('../src/gateway/tasks/planned-chat-runs');
    runs.finishPlannedChatRun(runtimeId, 'completed');
    await waitForPlannedChatResume(runtimeId);
    assert.equal((await send({})).status,200);
    assert.equal((await send({message:'conflict'})).status,409);
    assert.equal(consumePendingRuntimeSteersForSession(sessionId, 4, runtimeId).length,0);
    stream.runtimeId='later';assert.equal((await send({clientSteerId:'second-id-000002'})).status,409);
    assert.equal(consumePendingRuntimeSteersForSession(sessionId).length,0);
    console.log('PASS isolated route, concurrent retry, changed payload, stale runtime, no retarget');
  } finally {
    finishLiveRuntime(runtimeId);await new Promise<void>(resolve=>server.close(()=>resolve()));
    await new Promise(r=>setTimeout(r,350));fs.rmSync(root,{recursive:true,force:true,maxRetries:8});
  }
}
main().then(()=>process.exit(0),err=>{console.error(err);process.exit(1)});
