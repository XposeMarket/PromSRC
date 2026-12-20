// Exercise the registered route handlers with real isolated session storage. Only
// the surrounding queues, transport and unrelated gateway services are fakes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import * as ui from '../web-ui/src/features/chat/thread-attention-ui.js';
import { postSharedRead, hasPendingUndo, applyServerReadState } from '../web-ui/src/features/chat/thread-attention.js';
import { installDesktopChatRead } from '../web-ui/src/features/chat/desktop-chat-read.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-regression-'));
process.once('exit', () => fs.rmSync(root, { recursive:true, force:true }));
process.env.PROMETHEUS_DATA_DIR = process.env.PROMETHEUS_WORKSPACE_DIR = root;
const require = createRequire(import.meta.url);
require('tsx/cjs');
const store = require('../src/gateway/session.ts');
const id = 'web_attention';
const questions = [], approvals = [], failures = [], frames = [], tasks = [];
const deps = {
  '../../tasks/task-store': { listTaskSummaries: () => tasks, findTaskSummaryBySessionId: key => tasks.find(t => t.sessionId === key) },
  '../../needs-you': require('../src/gateway/needs-you.ts'),
  '../../verification-flow': { getApprovalQueue: () => ({ listPending: () => approvals }) },
  '../../prometheus-questions': { getPrometheusQuestionQueue: () => ({ listPending: () => questions }) },
  '../../live-runtime-registry': { listLiveRuntimes: () => [], listInterruptedRuntimes: () => failures },
  '../../core/json-response': { sendJsonText: (_req,res,text) => res.json(JSON.parse(text)) },
  '../../session': store, '../../session-snooze': require('../src/gateway/session-snooze.ts'),
  '../../comms/broadcaster': { broadcastWS(frame) { frames.push(frame); } }, './shared': { isLiveRunningRuntime: () => true },
};
const routes = {};
const src = fs.readFileSync(new URL('../src/gateway/routes/chat/sessions.ts', import.meta.url), 'utf8');
new Function('exports', 'require', ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(routes, key => deps[key] || {});
const gets = new Map();
routes.registerSessionsRoutes({ get(url, handler){ gets.set(url,handler); }, post(){} }, {});
const posts = new Map();
routes.registerSessionsDetailRoutes({ get(){}, delete(){}, put(){}, patch(){}, post(url, ...handlers){ posts.set(url, handlers.at(-1)); } }, {});
function post(route, body) {
  const response = { code: 200, status(n){ this.code=n; return this; }, json(data){ this.data=data; } };
  posts.get('/api/sessions/:id/'+route)({ params:{ id }, body }, response);
  return response;
}
try {
  globalThis.window = { activeChatSessionId: id };
  const drafts = { [id]: 'original draft', next: 'next draft' };
  ui.configureAttentionUi({ candidates: () => [{id:'next',needsYou:true}], openSession: next => { window.activeChatSessionId=next; } });
  let release, sent;
  const staged = new Promise(resolve => { release=resolve; });
  const {createDesktopSendChatRuntime} = await import('../web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js');
  globalThis.document = {getElementById:()=>({})}; window.api = async()=>({});
  window.sendChat = createDesktopSendChatRuntime(()=>({waitForChatFileStaging:()=>staged,
    getChatComposerValue:()=>drafts[window.activeChatSessionId], hasPendingPrometheusQuestion:()=>true,
    submitPendingPrometheusQuestionFromComposer:async text=>{sent=[window.activeChatSessionId,text];return true;}}));
  const sending = ui.sendAndGoNext();
  await new Promise(resolve => setTimeout(resolve,450));
  assert.equal(window.activeChatSessionId,id,'slow staging must not navigate');
  release(); await sending;
  assert.deepEqual(sent,[id,'original draft']); assert.equal(window.activeChatSessionId,'next');
  window.activeChatSessionId=id; window.sendChat=async()=>{throw Error('refused');};
  await ui.sendAndGoNext(); assert.equal(window.activeChatSessionId,id,'refused sends stay put');

  const t=Date.now()-5000;
  store.addMessage(id,{messageId:'shown',role:'assistant',content:'painted',timestamp:t});
  store.addMessage(id,{messageId:'later',role:'assistant',content:'not painted',timestamp:t+1000});
  let painted, read;
  const pane={dataset:{streamSession:id}, classList:{contains:()=>false},getClientRects:()=>[{}],querySelectorAll:()=>[{dataset:{readId:'shown',readAt:String(t)}}]};
  window.currentMode='chat'; window.addEventListener=(key,fn)=>{if(key==='prometheus:chat-rendered')painted=fn;};
  globalThis.document={hasFocus:()=>true,getElementById:()=>pane,addEventListener(){}};
  globalThis.fetch=async(_,opts)=>{read=JSON.parse(opts.body);return {};};
  installDesktopChatRead(()=>({unread:true}),postSharedRead); painted(); delete globalThis.document;
  assert.deepEqual(read,{messageId:'shown',readAt:t},'marker comes from the painted row');
  const marked=post('read',{...read,readAt:Date.now()+60000});
  assert.equal(marked.data.session.mobileLastReadAt,t,'a later reply cannot be acknowledged');
  assert.equal(marked.data.session.mobileUnread,true); assert.equal(post('read',{...read,messageId:'foreign'}).code,400);
  // Every write to the shared marker reaches the other devices, read and unread alike.
  assert.deepEqual(frames.at(-1),{type:'session_read',sessionId:id,mobileLastReadAt:t,lastAssistantAt:t+1000,mobileUnread:true});
  post('mobile-read',{}); assert.equal(frames.at(-1).mobileUnread,false,'phone read clears other devices');
  const readRow={readAt:t+1000,lastAssistantAt:t+1000,unread:false};
  post('mobile-unread',{}); assert.equal(applyServerReadState(readRow,frames.at(-1)),true);
  assert.deepEqual(readRow,{readAt:null,lastAssistantAt:t+1000,unread:true},'unread from any device lights the dot');
  assert.equal(applyServerReadState(readRow,frames.at(-1)),false,'repeat frame is a no-op');
  assert.equal(post('snooze',{until:[Date.now()+60000]}).code,400,'reject one-element array');

  const task = { id:'job', sessionId:'proposal_1', title:'Check scheduler', status:'needs_assistance', lastProgressAt:t };
  tasks.push(task);
  const row = (title='New chat') => routes.markActiveRunsOnSessionList([{ id:task.sessionId, title, unread:true }])[0];
  assert.equal(row().title, task.title);
  assert.equal(row('Custom').title, 'Custom');
  assert.equal(row().attentionReason, 'task');
  questions.push({sessionId:task.sessionId,id:'ask',createdAt:t-1});
  assert.equal(row().attentionReason, 'question');
  questions.length=0;
  task.status='paused'; task.pauseReason='user_pause';
  assert.equal(row().needsYou, false);
  task.status='awaiting_user_input'; task.originatingSessionId=id;
  assert.equal(routes.markActiveRunsOnSessionList([{id}])[0].needsYou, true);
  task.status='running';
  assert.equal(routes.markActiveRunsOnSessionList([{id}])[0].needsYou, false);
  assert.equal(row().title, task.title);
  tasks.length=0;
  questions.push({sessionId:id,id:'old',createdAt:t});
  assert.equal(post('snooze',{}).data.session.snoozed,true);
  approvals.push({sessionId:id,id:'approval',createdAt:t-100});
  const list=()=>routes.markActiveRunsOnSessionList([{id,snooze:store.getSession(id).snooze}])[0];
  assert.equal(list().attentionReason,'approval','approval beats acknowledged question');
  failures.push({sessionId:id,id:'failed',kind:'main_chat',interruptedAt:t+1});
  assert.equal(list().attentionReason,'failed','newer failure wins');
  assert.equal(list().snoozed,false); approvals.length=failures.length=0;
  assert.equal(list().snoozed,false,'resolved wake cannot resurrect snooze');
  store.setSessionSnooze(id,t); assert.equal(list().snoozed,false); assert.equal(store.getSession(id).snooze,undefined);

  questions.length=0;
  approvals.push({sessionId:id,id:'pending',createdAt:t});
  assert.equal(post('snooze',{}).data.session.snoozed,true);
  assert.equal(list().snoozed,true,'pending approval is acknowledged');
  questions.push({sessionId:id,id:'new',createdAt:Date.now()});
  const woken=list();
  assert.equal(woken.snoozed,false,'new question wakes despite higher-ranked acknowledged approval');
  assert.equal(woken.attentionKey,'q:new');
  assert.equal(post('snooze',{}).data.session.snoozed,true,'snoozing again acknowledges both pending items');
  assert.equal(post('unsnooze',{}).code,200);

  // Force the actual atomic transcript rename to fail: its target is a directory.
  const file=store.getSessionPath(id); fs.unlinkSync(file); fs.mkdirSync(file);
  let errorToast;
  ui.configureAttentionUi({toast:(...args)=>{errorToast=args;}});
  globalThis.fetch=async()=>{const r=post('snooze',{});return {ok:r.code===200,json:async()=>r.data};};
  await ui.snoozeChatSession(id);
  assert.equal(errorToast?.[2],'error','failed flush shows error'); assert.equal(hasPendingUndo(),false);
  assert.equal(store.getSession(id).snooze,undefined,'failed flush rolls back memory');
  fs.rmdirSync(file);
  const other='web_healthy';
  store.addMessage(other,{role:'user',content:'healthy',timestamp:t});
  assert.equal(store.flushSession(other),true);
  store.setSessionSnooze(id,t); fs.unlinkSync(file); fs.mkdirSync(file);
  const getList=async()=>{
    const res={code:200,status(n){this.code=n;return this;},json(data){this.data=data;}};
    await gets.get('/api/sessions')({query:{full:'1'}},res);
    return res;
  };
  const response=await getList();
  assert.equal(response.code,200,'one failed cleanup must not break GET /api/sessions');
  assert.ok(response.data.sessions.some(s=>s.id===other));
  assert.equal(response.data.sessions.find(s=>s.id===id).snoozed,false);
  assert.ok(store.getSession(id).snooze,'failed cleanup remains eligible for retry');
  assert.ok(post('unsnooze',{}).code>=400,'explicit cleanup still reports a write failure');
  fs.rmdirSync(file); await getList(); assert.equal(store.getSession(id).snooze,undefined);
} finally { await store.flushPendingSessionWrites(); }
console.log('thread-attention boundaries passed');
