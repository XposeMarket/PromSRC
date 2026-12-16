import assert from 'node:assert/strict';
import { mergeHistoryWithExistingMessageMetadata as merge, restoreServerTurnOrder } from '../src/gateway/history-reconciliation';
import { linkedTurnMessages } from '../src/gateway/tasks/task-turn-link';
const row=(role:string,content:string,runtime:string)=>({role,content,messageId:content,timestamp:100,taskTurnRuntimeId:runtime,taskTurnStreamId:'stream-'+runtime});
const prompt=row('user','start','a'), reply=row('assistant','reply','a');
const steer={...row('user','change','a'),workflowPart:'interruption',steerEventId:'evt'};
const history=[row('user','earlier','z'),prompt,steer,reply,row('assistant','later','b')];
const synced=merge(history,history.map(({taskTurnRuntimeId,taskTurnStreamId,...r})=>({...r,taskTurnRuntimeId:'injected'})));
assert.deepEqual(synced.map(m=>m.taskTurnRuntimeId),['z','a','a','a','b']);
assert.equal(merge([], [prompt])[0].taskTurnRuntimeId,undefined);
assert.equal(merge([prompt],[{...prompt,content:'new'}],{preferIncomingContent:true})[0].taskTurnRuntimeId,undefined);
const target={sessionId:'s',runtimeId:'a'};
assert.deepEqual(linkedTurnMessages(target,'s',synced)?.map(m=>m.content),['start','change','reply']);
assert.equal(linkedTurnMessages(target,'foreign',history),null);
assert.equal(linkedTurnMessages(target,'s',[prompt,prompt,reply]),null);
assert.equal(linkedTurnMessages(target,'s',[reply]),null);
assert.equal(linkedTurnMessages(target,'s',[prompt,{...reply,taskTurnStreamId:'wrong'}]),null);
assert.equal(linkedTurnMessages(target,'s',[prompt,reply,steer]),null);
assert.equal(linkedTurnMessages(target,'s',[prompt,{...steer,steerEventId:''},reply]),null);
assert.equal(linkedTurnMessages(target,'s',[prompt,...Array.from({length:45},(_,i)=>({...steer,messageId:`m${i}`,steerEventId:`e${i}`})),reply])?.length,47);
assert.equal(linkedTurnMessages(target,'s',[prompt,steer,{...reply,workflowPart:'interruption_response',workflowStreamId:'stream-a'}])?.length,3);
assert.equal(linkedTurnMessages(target,'s',[prompt,steer,{...reply,workflowPart:'interruption_response',workflowStreamId:'other'}]),null);
console.log('PASS exact turn linking, cold sync, injection, ambiguity, ordering, sibling and long history');

for (const preserveAllExisting of [false,true]) for (const preferIncomingTrace of [false,true]) {
  const options={preserveAllExisting,preferIncomingTrace};
  const altered={...steer,workflowPart:undefined,steerEventId:undefined};
  const missing=merge([prompt,steer,reply],[row('user','unrelated','x'),altered,reply],options);
  const selected=linkedTurnMessages(target,'s',missing);
  assert(!selected || selected[0].content==='start','a steer cannot become an opener');
  const synced=merge([prompt,steer,reply],[prompt,{...steer,steerEventId:'fake',workflowStreamId:'other'}, {...reply,liveTraceEntries:[{text:'fake'}]}],options);
  const verified=linkedTurnMessages(target,'s',synced);
  assert.equal(verified?.[1].steerEventId,'evt');
  assert(!verified?.[2].liveTraceEntries?.length);
}

// Tied stream boundaries: two corrections before a new frame share workflowBoundarySeq.
const strip=({taskTurnRuntimeId,taskTurnStreamId,...r}:any)=>r;
const tie=(id:string,content:string,at:number)=>({...row('user',content,'a'),messageId:'chat-steer:'+id,steerEventId:id,
  workflowPart:'interruption',workflowStreamId:'stream-a',workflowBoundarySeq:1,timestamp:at});
const e1=tie('e1','first fix',110), e2=tie('e2','second fix',120);
const done={...reply,workflowPart:'interruption_response',workflowStreamId:'stream-a',timestamp:130};
const steerIds=(rows:any[]|null)=>rows?.map(r=>r.steerEventId).filter(Boolean).join();
for (const preserveAllExisting of [false,true]) for (const preferIncomingTrace of [false,true]) {
  const options={preserveAllExisting,preferIncomingTrace}, mode=JSON.stringify(options);
  const legal=merge([prompt,e1,e2,done],[prompt,e1,e2,done].map(strip),options);
  assert.equal(steerIds(linkedTurnMessages(target,'s',legal,{requireFinal:true})),'e1,e2','legal tie selects in order '+mode);
  const reversed=merge([prompt,e1,e2,done],[prompt,e2,e1,done].map(strip),options);
  const picked=linkedTurnMessages(target,'s',reversed,{requireFinal:true});
  assert(picked===null || steerIds(picked)==='e1,e2','reversed tie never returns e2,e1 '+mode);
  assert.equal(steerIds(picked),'e1,e2','reversed tie restores saved order '+mode);
}
// Desktop snapshot repro (Steward run_912d94aa2aa54cfd): equal-size snapshot, ids kept, order swapped,
// desktop reply copy without the request id.
{
  const desk=[prompt,e2,e1,{...strip(done),clientRequestId:undefined,messageId:'desk-reply'}].map(strip);
  const out=merge([prompt,e1,e2,done],desk);
  assert.equal(steerIds(linkedTurnMessages(target,'s',out)),'e1,e2','desktop snapshot keeps saved steer order');
  assert.deepEqual(out.filter((r:any)=>r.steerEventId).map((r:any)=>r.content),['first fix','second fix']);
}
// Unprovable order fails closed: a bound row that matches no saved row unbinds the whole runtime.
{
  const ghost={...e2,steerEventId:'ghost',messageId:'chat-steer:ghost'};
  const out=restoreServerTurnOrder([prompt,e1,e2,done],[prompt,ghost,e1,done]);
  assert.equal(out.some((r:any)=>r.taskTurnRuntimeId),false,'unprovable runtime unbound');
  assert.equal(linkedTurnMessages(target,'s',out),null);
  const other={...row('user','other turn','z')};
  const mixed=restoreServerTurnOrder([other,prompt,e1,e2,done],[other,prompt,e2,ghost,done]);
  assert.equal(mixed[0].taskTurnRuntimeId,'z','other runtimes keep their binding');
}
// Identical saved duplicate (Steward run_0c0e6a7c8cc04dda): a provably identical copy of e1 must not
// strip the turn's bindings, across two syncs in every mode. A conflicting copy still fails closed.
for (const preserveAllExisting of [false,true]) for (const preferIncomingTrace of [false,true]) {
  const options={preserveAllExisting,preferIncomingTrace}, mode=JSON.stringify(options);
  for (const delta of [{}, {channel:'system'}, {workflowStreamId:'other'}, {workflowBoundarySeq:9},
    {workflowPart:'other'}, {messageKind:'other'}, {interruptionCheckpoint:true}, {content:'edited'},
    {taskTurnRuntimeId:'other'}, {taskTurnStreamId:'other'}, {role:'assistant'}, {hidden:true}]) {
    const copy={...structuredClone(e1),...delta};
    for (const pair of [[e1,copy],[copy,e1]]) {
      let saved:any[]=[prompt,...pair,e2,done];
      for (const sync of [1,2]) {
        saved=merge(saved,[prompt,e1,e2,done].map(strip),options);
        const label=`${JSON.stringify(delta)} copyFirst=${pair[0]===copy} sync=${sync} ${mode}`;
        const picked=linkedTurnMessages(target,'s',saved,{requireFinal:true});
        if (Object.keys(delta).length) {
          assert.equal(saved.some(r=>r.taskTurnRuntimeId || r.taskTurnStreamId),false,'conflicting duplicate bound '+label);
          assert.equal(picked,null,label);
        } else {
          assert.deepEqual(picked?.map(r=>r.steerEventId||r.content),['start','e1','e2','reply'],label);
        }
      }
    }
  }
  const conflict=restoreServerTurnOrder([prompt,e1,{...e1,content:'edited fix'},e2,done],[prompt,e1,e2,done]);
  assert.equal(conflict.some((r:any)=>r.taskTurnRuntimeId==='a'),false,'conflicting duplicate unbinds '+mode);
  const forked=restoreServerTurnOrder([prompt,e1,{...e1,taskTurnStreamId:'stream-x'},e2,done],[prompt,e1,e2,done]);
  assert.equal(forked.some((r:any)=>r.taskTurnRuntimeId==='a'),false,'duplicate on another stream unbinds '+mode);
}
console.log('PASS tied boundaries: legal tie, reversed tie (4 modes), desktop snapshot, fail closed, identical duplicate (2 syncs x 4 modes)');
