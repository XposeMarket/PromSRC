import assert from 'node:assert/strict';
import {appendChatSteerWorkflowSplit, stripInlineThinkText} from '../web-ui/src/features/chat/runtime/chat-steer-events.js';
assert.equal(stripInlineThinkText('A <think>x</think>B <THINK>open'), 'A B');
assert.equal(stripInlineThinkText('<think>only private'), '');
assert.equal(stripInlineThinkText('plain'), 'plain');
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
// Current gateway: canonical filtered text wins over the raw local buffer (which may hold inline think text).
{
  state.streamingAIText='Shown <think>RAW_PRIVATE';state.liveTraceEntries=[];
  appendChatSteerWorkflowSplit({sessionId:'dummy',steerText:'steer4',data:{messageId:'steer4',beforeMessageId:'before4',beforeContent:'Shown',workflowGroupId:'chat_steer_4'},getSession:()=>session,getStreamState:()=>state,workflowGroupIds:()=>[],addProcessEntry:()=>{}});
  const row=session.history.find(r=>r.messageId==='before4');assert.equal(row.content,'Shown');assert.equal(JSON.stringify(row).includes('RAW_PRIVATE'),false);
  // Server intentionally made no before-row ('' canonical): never backfill from the raw buffer, no commentary.
  state.streamingAIText='<think>ONLY_PRIVATE';state.liveTraceEntries=[{type:'tool',text:'ran a tool'}];
  appendChatSteerWorkflowSplit({sessionId:'dummy',steerText:'steer5',data:{messageId:'steer5',beforeContent:'',workflowGroupId:'chat_steer_5'},getSession:()=>session,getStreamState:()=>state,workflowGroupIds:()=>[],addProcessEntry:()=>{}});
  const row5=session.history.find(r=>r.workflowGroupId==='chat_steer_5'&&r.role==='assistant');assert.equal(row5.content,'');assert.equal(JSON.stringify(row5).includes('ONLY_PRIVATE'),false);
  // token -> tool start (mover) -> steer: the paragraph is stored once, as answer text, next to the tool.
  state.streamingAIText='';state.liveTraceEntries=[{id:'m1',type:'think',text:'Paragraph before tool',extra:{visibility:'user',source:'agent_thought',reasoningKind:'full_thought'}},{type:'tool',text:'ran write_file'}];
  appendChatSteerWorkflowSplit({sessionId:'dummy',steerText:'steer7',data:{messageId:'steer7',beforeMessageId:'before7',beforeContent:'Paragraph before tool\n\nmore after',workflowGroupId:'chat_steer_7'},getSession:()=>session,getStreamState:()=>state,workflowGroupIds:()=>[],addProcessEntry:()=>{}});
  const row7=session.history.find(r=>r.messageId==='before7');assert.equal(row7.content,'Paragraph before tool\n\nmore after');
  assert.equal(textTraces(row7,'Paragraph before tool'),0,'moved paragraph is not duplicated as commentary');assert(row7.liveTraceEntries.some(e=>e.type==='tool'),'tool trace kept');
  // Moved progress narration (agent_progress) is deduplicated the same way; independent summaries stay.
  state.streamingAIText='';state.liveTraceEntries=[{type:'think',text:'Checking files.',extra:{visibility:'summary',source:'agent_progress'}},{type:'reasoning_summary',text:'Checking files.',extra:{source:'reasoning_summary',visibility:'summary'}}];
  appendChatSteerWorkflowSplit({sessionId:'dummy',steerText:'steer8',data:{messageId:'steer8',beforeMessageId:'before8',beforeContent:'Checking files.',workflowGroupId:'chat_steer_8'},getSession:()=>session,getStreamState:()=>state,workflowGroupIds:()=>[],addProcessEntry:()=>{}});
  const row8=session.history.find(r=>r.messageId==='before8');assert.equal(row8.liveTraceEntries.filter(e=>e.extra?.source==='agent_progress').length,0);assert.equal(row8.liveTraceEntries.filter(e=>e.type==='reasoning_summary').length,1,'provider summaries are not touched');
  // The remote-session WS handler uses the same sanitizer as the local one.
  const page=(await import('node:fs')).readFileSync('web-ui/src/pages/ChatPage.js','utf8');
  const remoteMover=page.slice(page.indexOf('const moveVisibleAnswerTextIntoWorkflowTrace = () => {'),page.indexOf('const movePreToolAnswerTextIntoPreamble = moveVisibleAnswerTextIntoWorkflowTrace;'));
  assert.match(remoteMover,/stripInlineThinkText\(streamState\.streamingAIText\)/,'remote desktop mover strips inline think text');
  // Legacy fallback commentary is sanitized too.
  state.streamingAIText='Legacy visible <think>LEGACY_PRIVATE';state.liveTraceEntries=[];split(6,false);
  const row6=session.history.find(r=>r.workflowGroupId==='chat_steer_6'&&r.role==='assistant');assert.equal(textTraces(row6,'Legacy visible'),1);assert.equal(JSON.stringify(row6).includes('LEGACY_PRIVATE'),false);
}
console.log('real desktop steer splitter keeps the visible partial as answer text when the server owns the row, commentary fallback otherwise, resets continuation PASS');
