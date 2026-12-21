import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { appendChatSteerWorkflowSplit as split, latestStreamSteer, continuationFrames } from '../web-ui/src/features/chat/runtime/chat-steer-events.js';
import { restoreCheckpointTimeline } from '../web-ui/src/features/chat/runtime/checkpoint-timeline.js';
const require = createRequire(import.meta.url);
require('tsx/cjs');
const { mergeHistoryWithExistingMessageMetadata: merge, repairReappendedAssistantRows: repair } = require('../src/gateway/history-reconciliation.ts');
const binding = { taskTurnRuntimeId: 'runtime', taskTurnStreamId: 's' };
const user = { role: 'user', content: 'prompt', timestamp: 10, ...binding };
const answer = { role: 'assistant', content: 'Done.', timestamp: 200, workStartedAt: 10, workEndedAt: 200 };
const saved = { ...answer, ...binding, liveTraceEntries: [{id:'trace_s_chat_9'}], files: [{name:'result'}] };
const echo = { ...answer, timestamp: 11, workEndedAt: 212, processEntries: [{text:'work'}] };
const steer = { role: 'user', messageId: 'chat-steer:b', content: 'again', timestamp: 50, workflowGroupId:'chat_steer_b', workflowPart:'interruption', workflowStreamId:'s', workflowBoundarySeq:8 };
const final = { ...saved, messageId:'chat_steer_b:continuation', workflowGroupId:steer.workflowGroupId, workflowPart:'interruption_response', workflowStreamId:'s', workflowBoundarySeq:8 };
for (const [prompt, server] of [[user,saved],[steer,final]]) {
  for (const pair of [[server,echo],[echo,server]]) {
    const healed = repair([prompt,...pair]);
    assert.equal(healed.length,2);
    assert.equal(repair(healed),healed);
    assert.deepEqual(healed[1].liveTraceEntries,saved.liveTraceEntries);
    assert.deepEqual(healed[1].files,saved.files);
    assert.deepEqual(healed[1].processEntries,echo.processEntries);
  }
  for (const preserveAllExisting of [true,false]) {
    let rows = [prompt,server];
    for (let i=0;i<2;i++) {
      rows = merge(rows,[prompt,echo],{preserveAllExisting});
      assert.equal(rows.length,2);
      assert.equal(rows[1].taskTurnRuntimeId,'runtime');
      assert.equal(rows[1].messageId,server.messageId);
    }
  }
  for (const distinct of [{messageId:'other'},{clientRequestId:'another'},{workStartedAt:77},{taskTurnRuntimeId:'other'}, {messageKind:'notice'}]) {
    assert.equal(repair([prompt,server,{...echo,...distinct}]).length,3);
  }
}
assert.equal(repair([{...user,taskTurnRuntimeId:'other'},saved,echo]).length,3);
assert.equal(repair([user,saved,{...user,timestamp:210},echo]).length,4);
const session = {history:[],processLog:[]}, state = {liveTraceEntries:[{id:'first'}]};
for (const n of [4,8]) {
  split({sessionId:'x',steerText:'again',data:{...steer,messageId:`chat-steer:${n}`,workflowGroupId:`chat_steer_${n}`,workflowBoundarySeq:n},getSession:()=>session,getStreamState:()=>state,workflowGroupIds:()=>[]});
  state.liveTraceEntries.push({id:`after${n}`});
}
assert.deepEqual(session.history.filter(r=>r.role==='assistant').map(r=>r.liveTraceEntries.map(e=>e.id)),[['first'],['after4']]);
const frames = [1,4,5,8,9,10].map(seq=>({seq}));
assert.deepEqual(continuationFrames(frames,latestStreamSteer(session.history,'s')),frames.slice(-2));
assert.equal(continuationFrames(frames,latestStreamSteer(session.history,'different')),frames);
const journal = frames.map(({seq}) => ({streamSeq:seq, type:'think', content:`step ${seq}`, extra:{event:'token_narration_boundary',source:'agent_thought',visibility:'user',reasoningKind:'full_thought'}}));
const recovered = restoreCheckpointTimeline([], {sessionId:'x',checkpoint:{processEntries:journal}}, 'x', steer);
assert.deepEqual(recovered.map(row=>row.text),['step 9','step 10']);
console.log('PASS: final echo repair, repeated sync, distinct answers, consecutive steer replay and checkpoint');
