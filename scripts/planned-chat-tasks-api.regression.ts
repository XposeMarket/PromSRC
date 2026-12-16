import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
async function main() {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'planned-api-'));
 process.env.PROMETHEUS_DATA_DIR=root;
 process.env.PROMETHEUS_APP_DATA_DIR=root;
 process.env.PROMETHEUS_WORKSPACE_DIR=path.join(root,'workspace');
 fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR,{recursive:true});
 const {default:express}={default: require('express')};
 const {router}=require('../src/gateway/routes/tasks.router');
 const {registerLiveRuntime,finishLiveRuntime}=require('../src/gateway/live-runtime-registry');
 const {recordPlannedChatProgress,finishPlannedChatRun}=require('../src/gateway/tasks/planned-chat-runs');
 const {getPrometheusQuestionQueue,createPrometheusQuestionPayload}=require('../src/gateway/prometheus-questions');
 const app=express();app.use(express.json());app.use(router);
 const server=app.listen(0,'127.0.0.1');
 await new Promise<void>(resolve=>server.on('listening',resolve));
 const port=(server.address() as any).port;
 const ids:string[]=[];
 try {
  for(let i=0;i<4;i++){
   const id=registerLiveRuntime({kind:'main_chat',label:'Fixture',deferTerminalCleanup:true,sessionId:`fixture-${i}`});ids.push(id);
   recordPlannedChatProgress(id,`fixture-${i}`,{source:'declared',taskSummary:`Plan ${i}`,activeIndex:0,items:[{text:'Build',status:'in_progress'},{text:'Test',status:'pending'}]},'fallback');
  }
  const read=async()=>await(await fetch(`http://127.0.0.1:${port}/api/bg-tasks?mobile=1`)).json() as any;
  const waitFor = async (predicate: (data: any) => boolean) => { for (let i=0;i<100;i++) { const data=await read(); if(predicate(data)) return data; await new Promise(r=>setTimeout(r,25)); } throw Error('Timed out waiting for persisted planned runs'); };
  let result=await waitFor(data=>data.tasks.filter((r:any)=>r.sourceKind==='planned_chat').length===4);assert.equal(result.success,true);
  const {getConfig}=require('../src/config/config');
  const {getSession,flushSession}=require('../src/gateway/session');
  const session=getSession('fixture-0');
  const tag={taskTurnRuntimeId:ids[0],taskTurnStreamId:'fixture-stream'};
  session.history.push({role:'user',content:'unrelated'}, {...tag,role:'user',content:'request'}, {...tag,role:'assistant',content:'reply',thinking:'private'});
  const url=`http://127.0.0.1:${port}/api/bg-tasks/chat-plan:${ids[0]}/turn`;
  const opened=await fetch(url);assert.equal(opened.status,200);
  const page=await opened.json() as any;
  assert.deepEqual(page.rows.map((r:any)=>r.text),['request','reply']);assert(!JSON.stringify(page).includes('private'));
  assert.equal((await fetch(url+'?sessionId=fixture-1')).status,400);
  assert.equal((await fetch(url+'?cursor=bad')).status,409);
  assert.equal((await fetch(url.replace(ids[0],'missing'))).status,404);
  assert.equal((await fetch(url,{headers:{'If-None-Match':`"${page.revision}"`}})).status,304);
  flushSession('fixture-0');
  const {appendIntradayNote}=require('../src/gateway/memory/intraday-notes');
  appendIntradayNote(getConfig().getWorkspacePath(),{tag:'task',content:'## Run evidence\n\n**Exact note**',sourceLine:'_Source: Main chat session; session: fixture-0_'});
  appendIntradayNote(getConfig().getWorkspacePath(),{tag:'task',content:'Wrong session note',sourceLine:'_Source: Main chat session; session: fixture-0-other_'});
  const detail=await(await fetch(`http://127.0.0.1:${port}/api/bg-tasks/chat-plan:${ids[0]}`)).json() as any;
  assert.equal(detail.task.evidenceBus.entries.length,1);assert.equal(detail.task.evidenceBus.entries[0].content,'## Run evidence\n\n**Exact note**');
  const evidence=await(await fetch(`http://127.0.0.1:${port}/api/bg-tasks/chat-plan:${ids[0]}/evidence`)).json() as any;
  assert.deepEqual(evidence.entries,detail.task.evidenceBus.entries);
  const queue=getPrometheusQuestionQueue();const q=queue.create(createPrometheusQuestionPayload({sessionId:'fixture-0',questions:[{id:'answer',label:'Choose',mode:'single_select',options:['A','B']}]}));
  result=await read();assert.equal(result.tasks.find((r:any)=>r.runtimeId===ids[0]).status,'awaiting_user_input');
  queue.cancel(q.id);result=await read();assert.equal(result.tasks.find((r:any)=>r.runtimeId===ids[0]).status,'running');
  recordPlannedChatProgress(ids[0],'fixture-0',{source:'declared',taskSummary:'Plan 0',activeIndex:1,items:[{text:'Build',status:'done'},{text:'Test',status:'done'}]},'fallback');
  finishPlannedChatRun(ids[0],'completed');finishLiveRuntime(ids[0]);
  finishLiveRuntime(ids[1]);
  result=await waitFor(data=>data.tasks.find((r:any)=>r.runtimeId===ids[0])?.status==='completed');assert.equal(result.tasks.find((r:any)=>r.runtimeId===ids[0]).status,'completed');assert.equal(result.tasks.find((r:any)=>r.runtimeId===ids[1]).status,'paused');
  assert.deepEqual(result.tasks.find((r:any)=>r.runtimeId===ids[0]).supportedActions,['open_chat']);
  assert.deepEqual(result.tasks.find((r:any)=>r.runtimeId===ids[1]).supportedActions,['open_chat','resume']);
  console.log('PASS real Tasks API: four runtimes, request-derived waiting/resume, completion/history, disappeared owner interruption');
 }finally{for(const id of ids)finishLiveRuntime(id);await new Promise<void>(resolve=>server.close(()=>resolve()));await new Promise(resolve=>setTimeout(resolve,300)); fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
}
main().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)});
