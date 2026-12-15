import assert from 'node:assert/strict';
import { mergeHistoryWithExistingMessageMetadata as merge } from '../src/gateway/history-reconciliation';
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
