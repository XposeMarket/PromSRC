import assert from 'node:assert/strict';
import { projectTaskTurn, turnPage } from '../src/gateway/tasks/task-turn-public';
const run={sourceKind:'planned_chat',id:'chat-plan:r',runtimeId:'r',sessionId:'a',status:'completed'};
const row=(role:string,content:string)=>({role,content,taskTurnRuntimeId:'r',taskTurnStreamId:'s',thinking:'NEVER'});
const token='sk-proj-'+'x'.repeat(40);
const history:any[]=[{...row('user','NEVER'),taskTurnRuntimeId:'other'},row('user','request'),{...row('assistant',''),workflowPart:'before_interruption',liveTraceEntries:[{type:'think',text:'NEVER',extra:{visibility:'user',reasoningKind:'private'}},{type:'think',text:'summary',extra:{visibility:'user',reasoningKind:'summary'}},{type:'tool',text:'run',extra:{action:'inspect',args:'NEVER',toolCallId:'a'}},{type:'result',text:token,extra:{toolCallId:'a'}}]}, {...row('user','change'),workflowPart:'interruption',steerEventId:'123'},row('assistant','done')];
const project=(data=history,task:any=run)=>projectTaskTurn(task,data);
const view=project();assert.equal(view.partial,false);assert.deepEqual(view.rows.map(r=>r.kind),['request','summary','tool','result','steer','answer']);assert(!JSON.stringify(view).includes('NEVER'));assert(!JSON.stringify(view).includes(token));
assert.equal(project([],run).partial,true);assert.equal(project(history.slice(0,-1)).partial,true);
const older={...run,runtimeId:'old',id:'chat-plan:old'};
const restarted={...run,resumedFromRuntimeId:'old'};
const resumed=projectTaskTurn(restarted,[{...row('user','original'),taskTurnRuntimeId:'old'},row('assistant','done')],()=>older);
assert.deepEqual(resumed.rows.map(r=>r.kind),['request','restart','answer']);
assert.equal(projectTaskTurn(restarted,history,()=>({...older,sessionId:'foreign'})).partial,true);
const many=project([row('user','start'),{...row('assistant','end'),liveTraceEntries:Array.from({length:120},(_,i)=>({type:'progress',text:'public '+i}))}]);
const first=turnPage(many);assert.equal(first?.rows.length,50);assert(first?.next);assert.equal(turnPage(many,first.next)?.rows[0].text,'public 49');assert.equal(turnPage(view,first.next),null);
assert.equal(turnPage(view,'bogus'),null);
const bg=projectTaskTurn({id:'task',originalAssignment:'work',prompt:'NEVER',journal:[{type:'reasoning',content:'NEVER'},{type:'status_push',content:'Task steer from task_panel: change'}],finalSummary:'complete'},history);assert.deepEqual(bg.rows.map(r=>r.kind),['request','steer','answer']);assert(!JSON.stringify(bg).includes('NEVER'));
const replay = projectTaskTurn({id:'worker',journal:[
  {type:'tool_call',content:'workspace_read(NEVER)'},{type:'tool_call',content:'workspace_run(NEVER)'},
  {type:'tool_result',content:'workspace_run: NEVER [ERROR]'},{type:'tool_result',content:'workspace_read: NEVER'},
]},[]).rows;
assert(replay[0].call && replay[0].call !== replay[1].call);
assert.equal(replay[0].call,replay[3].call);assert.equal(replay[1].call,replay[2].call);
assert.equal(replay[2].kind,'error');assert(!JSON.stringify(replay).includes('NEVER'));
const parallel = projectTaskTurn({id:'worker',journal:[
  {type:'tool_call',content:'workspace_read(a)'},{type:'tool_call',content:'workspace_read(b)'},
  {type:'tool_result',content:'workspace_read: a ok'},{type:'tool_result',content:'workspace_read: b ok'},
  {type:'tool_call',content:'workspace_run({})'},
]},[]).rows;
assert.deepEqual(parallel.map(row=>!!row.call),[true,true,false,false,true]);


console.log('PASS bounded public projection, private exclusions, sibling, missing, restart, stale page, journal');

const long = project([row('user','a'.repeat(15000)),row('assistant','ok')]);
assert(long.partial);assert(Buffer.byteLength(JSON.stringify(turnPage(long)))<98000);
const secret = project([row('user',token),row('assistant','Authorization: abc')]);
assert(!JSON.stringify(secret).includes(token));assert(!JSON.stringify(secret).includes('abc"'));
assert(projectTaskTurn(restarted,history,()=>({...older,resumedFromRuntimeId:'r'})).partial);
const warm = [...Array.from({length:7200},()=>({content:'a'.repeat(1024),role:'user'})),...history];
project(warm);const started=performance.now();assert.deepEqual(project(warm),view);
const elapsed=performance.now()-started;console.log('7MiB warm projection ms',elapsed);assert(elapsed<150);

for(const marker of [{presentationKind:'private'},{visibility:'unknown'},{internal:true},{extra:{presentationKind:'private'}},{reasoningKind:'raw'}]) {
  const trace=project([row('user','start'),{...row('assistant','end'),liveTraceEntries:[{type:'progress',text:'NEVER',...marker}]}]);
  assert(!JSON.stringify(trace).includes('NEVER'),'private progress');
  const journal=projectTaskTurn({id:'worker',journal:[{type:'status_push',content:'Task steer from task_panel: NEVER',...marker}]},[]);
  assert(!JSON.stringify(journal).includes('NEVER'),'private fallback');
}
const synthetic=projectTaskTurn(restarted,[{...row('user','original'),taskTurnRuntimeId:'old'},row('user','Continue the paused plan.'),row('assistant','finished')],()=>older);
assert.deepEqual(synthetic.rows.map(r=>r.text),['original','Work resumed','finished']);
const orphan=project([row('user','start'),{...row('assistant','response'),workflowPart:'interruption_response',workflowGroupId:'wrong'}]);
assert(orphan.partial);assert(!orphan.rows.some(r=>r.kind==='answer'));
assert(project([{...row('user','start'),attachments:['img']},row('assistant','done')]).partial);
const checkpoint=project([row('user','original'),{...row('assistant','NEVER'),interruptionCheckpoint:true}]);
assert(checkpoint.partial);assert(!JSON.stringify(checkpoint).includes('NEVER'));
const fake=projectTaskTurn({id:'worker',journal:[{type:'status_push',content:'Task steer from system: NEVER'}]},[]);
assert(fake.partial);assert(!JSON.stringify(fake).includes('NEVER'));
const conflict=project([row('user','original'),{...row('assistant','response'),messageId:'shared'},{role:'assistant',content:'other',messageId:'shared'}]);
assert(conflict.partial);
console.log('PASS private linked and journal rows, checkpoint, synthetic opener, orphan final, omitted media and conflicting copies');
