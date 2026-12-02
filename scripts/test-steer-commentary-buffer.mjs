import assert from 'node:assert/strict';
import {appendChatSteerWorkflowSplit} from '../web-ui/src/features/chat/runtime/chat-steer-events.js';
const session={history:[],processLog:[]};const state={streamingAIText:'First visible paragraph',finalResponseStarted:true,liveTraceEntries:[{type:'reasoning_summary',text:'Summary1',extra:{source:'reasoning_summary',visibility:'summary'}}],currentTurnStartIndex:0};
const split=(n,serverRow=true)=>appendChatSteerWorkflowSplit({sessionId:'dummy',steerText:'steer'+n,data:{messageId:'steer'+n,...(serverRow?{beforeMessageId:'before'+n}:{}),workflowGroupId:'chat_steer_'+n},getSession:()=>session,getStreamState:()=>state,workflowGroupIds:()=>[],addProcessEntry:()=>{}});
const textTraces=(row,text)=>row.liveTraceEntries.filter(e=>e.text===text).length;
// Server-confirmed before-row: the visible partial stays answer text (matches the durable row and mobile), not a synthetic thought.
split(1);assert.equal(state.streamingAIText,'');assert.equal(state.finalResponseStarted,false);
assert.equal(session.history[0].content,'First visible paragraph');assert.equal(session.history[0].messageId,'before1');assert.equal(textTraces(session.history[0],'First visible paragraph'),0);
state.streamingAIText='Second paragraph';state.finalResponseStarted=true;state.liveTraceEntries=[{type:'reasoning_summary',text:'Summary2',extra:{source:'reasoning_summary',visibility:'summary'}}];
split(2);assert.equal(state.streamingAIText,'');assert.equal(session.history[2].content,'Second paragraph');assert(session.history[2].liveTraceEntries.some(e=>e.text==='Summary2'));
state.streamingAIText='New continuation';split(2);assert.equal(state.streamingAIText,'New continuation','duplicate steer delivery must not consume current text');assert.equal(session.history.length,4);
// Duplicate apply of the same steer event (history sync/replay) must not duplicate rows or captured text.
{
  const before=session.history.length;const tracesBefore=session.history[2].liveTraceEntries.length;
  state.streamingAIText='Replay text';split(2);
  assert.equal(session.history.length,before,'duplicate steer must not add rows');
  assert.equal(session.history[2].liveTraceEntries.length,tracesBefore,'duplicate steer must not add trace entries');
  assert.equal(session.history[2].content,'Second paragraph','duplicate steer must not rewrite the captured text');
  assert.equal(state.streamingAIText,'Replay text','duplicate steer must not consume current text');
}
// No server before-row (older gateway): fall back to capturing the unflushed text once as commentary.
{
  state.streamingAIText='Fallback text';state.liveTraceEntries=[];split(3,false);
  const row=session.history[4];assert.equal(row.workflowPart,'before_interruption');assert.equal(row.content,'');assert.equal(textTraces(row,'Fallback text'),1);
  const ids=row.liveTraceEntries.map(e=>e.id);assert.equal(new Set(ids).size,ids.length);
}
console.log('real desktop steer splitter keeps the visible partial as answer text when the server owns the row, commentary fallback otherwise, resets continuation PASS');
