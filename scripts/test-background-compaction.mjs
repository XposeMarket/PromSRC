import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-replay-'));
for (const key of ['DATA','APP_DATA','RUNTIME','WORKSPACE']) process.env[`PROMETHEUS_${key}_DIR`] = path.join(root, key);
require('tsx/cjs');
const poolPath = require.resolve('../src/gateway/process/model-call-worker-pool.ts');
const pool = require(poolPath);
let idle = 1;
require.cache[poolPath].exports = { ...pool, getModelCallWorkerPoolStatus: () => ({enabled:true, ready:idle, queued:0}) };
const sessions = require('../src/gateway/session.ts');
const { BackgroundCompaction, cancelPreparation } = require('../src/gateway/context/background-compaction.ts');
const { maybeRunMidWorkflowCompaction: run, configureCompactionDependencies, durableFrontier, coveredFrontier } = require('../src/gateway/routes/chat/pipeline/compaction.ts');
const { getOllamaClient } = require('../src/agents/ollama-client.ts');
const { resolveActiveModelContextProfile, buildContextBudget } = require('../src/gateway/context/model-context.ts');
configureCompactionDependencies({ ROLLING_COMPACTION_SUMMARY_PREFIX: '[Rolling context summary]', LEGACY_COMPACTION_SUMMARY_PREFIX: '[Compacted context summary]',
  resolveRollingCompactionPolicy: () => ({enabled:true, toolTurns:4, summaryMaxWords:900}), CONTEXT_COMPACTION_TOOL_NAME:'context_compaction' });
const profile = { ...resolveActiveModelContextProfile(), providerId: 'test', model: 'replay', contextWindowTokens: 128000, maxOutputTokens: 16000 };
const routeSnapshot = { contextProfile:profile, contextBudget:{ ...buildContextBudget(profile), compactionTriggerTokens:100000 }, model:profile.model, provider:{} };
const summary = ['Primary Request and Intent','Key Technical Concepts','Files and Code Sections','Errors, Fixes, and Test Results','Problem Solving and Decisions','Recent User Messages','Pending Tasks','Current Work','Recovery Artifacts','Continue From Here'].map((s,i) => `${i+1}. ${s}:\n- ${s} retained.`).join('\n');
let calls = 0;
const phases = [], times = [], requests = [];
const client = getOllamaClient();
let reply;
client.chatWithThinking = async (messages, _role, options) => {
  calls++;
  requests.push({ prompt:messages.at(-1).content, priority:options.workerPriority });
  await new Promise(resolve => setTimeout(resolve, 35));
  return { message:{ content:summary }, usage:{ totalTokens:1234 }, ...reply?.() };
};
const checkpoint = sessions.getSession('replay_checkpoint');
checkpoint.history.push({role:'user', content:'start'}, {role:'assistant', messageKind:'background_agent_run', streaming:true, content:'working'});
assert.equal(durableFrontier('replay_checkpoint'), 1);
checkpoint.history.splice(1, 0, {role:'assistant',workflowPart:'before_interruption',content:''},
  {role:'user',messageId:'chat-steer:s',content:'steer'},
  {role:'user',messageKind:'background_agent_result',deliveryBatchId:'background_agent_result:a',content:'result'});
const injected = new Set(['background_agent_result:a']);
assert.equal(coveredFrontier('replay_checkpoint', 1, injected), 2, 'worker cannot skip a queued steer');
injected.add('chat-steer:s');
assert.equal(coveredFrontier('replay_checkpoint', 1, injected), 4, 'stop before streaming checkpoint');
const owner = {};
const job = new BackgroundCompaction('pool', (...event) => phases.push(event));
const peer = new BackgroundCompaction('peer', () => {});
let captures = 0;
const blocked = () => assert.fail('snapshot before admission');
const start = () => job.start(owner, 'shared', 75, 100, undefined, () => { captures++; return async () => 'ready'; });
start();
assert.equal(captures, 1, 'freeze synchronously');
peer.start({}, 'shared', 75, 100, undefined, blocked);
peer.start({}, 'other', 75, 100, AbortSignal.abort(), blocked);
assert.equal(peer.pending, false);
assert.equal(await job.take(),'ready'); job.close();
start(); await job.take(); cancelPreparation('pool'); start();
assert.equal(job.pending,false,'waste cap');
assert.equal(captures, 2, 'waste cap skips capture');
job.start(owner, 'shared', 91, 100, undefined, () => async () => { throw Error('429'); });
await job.take(); assert.ok(job.limited('shared'));
assert.equal(phases[0][0], phases[1][0]);
peer.start({}, 'shared', 75, 100, undefined, blocked);
const abort = new AbortController();
peer.start({}, 'abort', 75, 100, abort.signal, () => async () => 'late');
const waiting = peer.take();
abort.abort();
assert.equal(await waiting, undefined);
assert.equal(peer.pending, false);
const { getConfig } = require('../src/config/config.ts');
const settings = getConfig().getConfig();
const content = 'Check the implementation and preserve the evidence. '.repeat(2000);
const queued = {role:'user',content:'pending steer',timestamp:2,messageId:'chat-steer:pending'};
function scenario(mode) {
  const sessionId = `replay_${mode}`;
  const session = sessions.getSession(sessionId);
  session.history.push({role:'user',content,timestamp:1,messageId:'same-id'});
  const messages = [{role:'system',content:'instructions'}, {role:'user',content}];
  const background = new BackgroundCompaction(sessionId, (...e) => phases.push(e));
  const observed = {providerId:profile.providerId, model:profile.model, messageCount:2, promptTokens:85000, outputTokens:0};
  const input = {sessionId, messages, background, frontier:durableFrontier(sessionId), toolResults:[], routeSnapshot, observed,
    sendSSE:()=>{}, timing:(outcome,ms)=>times.push({mode,outcome,ms})};
  settings.session = {...settings.session, backgroundCompaction:mode === 'off' ? undefined : true, backgroundCompactionRatio:0.85};
  reply = undefined;
  return {sessionId, session, messages, background, observed, input, before:calls};
}
function toolPair(id) {
  return [{role:'assistant',content:null,tool_calls:[{id,function:{name:'read',arguments:{}}}],thinking:'PRIVATE_REPLAY'},
    {role:'tool',tool_call_id:id,content:'new evidence'}];
}
for (const mode of ['baseline','off','hit','join','edit','history','route','pressure','injected','orphan','unfinished','mismatch','image','cancel','delete','limited','peer','joining']) {
  const {sessionId,session,messages,background,observed,input,before} = scenario(mode);
  if (mode === 'off') {
    await run(input);
    assert.equal(background.pending,false,'no preparation unless enabled');
    assert.equal(calls,before);
    continue;
  }
  if (mode !== 'baseline') {
    if (mode === 'joining') input.routeSnapshot = {...routeSnapshot, accountId:'second'};
    if (mode === 'limited' || mode === 'joining') reply = () => { throw Error('429'); };
    idle = 0;
    await run(input);
    assert.equal(background.pending,false,'no idle slot');
    idle = 1;
    await run(input);
    assert.equal(background.pending,mode !== 'peer',mode);
    if (mode === 'cancel' || mode === 'delete') {
      const pending = background.take();
      if (mode === 'delete') sessions.deleteSession(sessionId); else cancelPreparation(sessionId);
      assert.equal(await pending,undefined);
      assert.equal(session.latestContextSummary,undefined);
      continue;
    }
    if (mode !== 'joining' && mode !== 'join') await background.take();
    if (mode === 'limited') reply = undefined;
    assert.equal(session.latestContextSummary,undefined);
  }
  if (mode === 'edit') session.history[0].content = messages[1].content = 'Edited. '+content;
  if (mode === 'history') session.history[0].content = 'Unseen durable edit';
  if (mode === 'route') input.routeSnapshot = {...routeSnapshot, speed:'fast'};
  if (mode === 'pressure') input.tools = [{description:'tool '.repeat(120000)}];
  session.history[0].elapsedMs = 123;
  session.history.push({...queued});
  session.workingContextPackets = [{turnId:'new'}];
  messages[0] = {role:'system',content:'refreshed system prompt'};
  const tail = [...toolPair('t'), ...toolPair('u')];
  if (mode === 'orphan') tail.shift();
  if (mode === 'unfinished') tail.pop();
  if (mode === 'mismatch') tail[1].tool_call_id = 'different';
  if (mode === 'image') tail[1].content = [{type:'image',data:'image payload'}];
  if (mode === 'injected') {
    tail.push({role:'user',content:queued.content});
    input.frontier = coveredFrontier(sessionId, input.frontier, new Set([queued.messageId]));
  }
  messages.push(...tail);
  observed.promptTokens = 100001;
  const result = await run(input);
  assert.equal(calls-before,['baseline','hit','join','history','peer','joining'].includes(mode)?1:2,mode);
  if (mode === 'joining' || mode === 'history') {
    assert.equal(result.compacted,false);
    assert.equal(session.latestContextSummary,undefined);
    assert.equal(messages.at(-1),tail.at(-1));
    continue;
  }
  assert.equal(result.compacted,true,mode);
  assert.equal(session.contextStartIndex,mode === 'injected' ? 2 : 1,mode);
  assert.equal(messages[0].content,'refreshed system prompt');
  if (mode === 'injected') assert.match(requests.at(-1).prompt,/pending steer/);
  if (mode === 'edit') assert.match(requests.at(-1).prompt,/Edited\./);
  if (mode === 'hit' || mode === 'join') {
    assert.equal(requests.at(-1).priority,'background');
    for (const [i,row] of tail.entries()) assert.equal(messages[i+3],row,'provider replay identity');
    assert.equal(tail[0].content,null);
    assert.equal(session.workingContextPackets[0].turnId,'new');
    assert.ok(sessions.flushSession(sessionId)); sessions.evictSessionFromCache(sessionId);
    const restored = sessions.getSession(sessionId);
    assert.equal(restored.compactionTail[0].content,'');
    assert.equal(restored.compactionTail[1].content,'new evidence');
    assert.equal(restored.compactionTail[2].tool_calls[0].id,restored.compactionTail[3].tool_call_id);
    assert.doesNotMatch(JSON.stringify(restored.compactionTail),/PRIVATE_REPLAY/);
    assert.equal(sessions.getActiveHistoryForApiCall(sessionId).at(-1).content,'pending steer');
  } else assert.equal(session.compactionTail,undefined);
}
assert.ok(times.find(t=>t.mode==='hit').ms < times[0].ms);
// A successful demand checkpoint must unlock preparation for the next window, even at 85%.
{
  const {session,input,background,observed} = scenario('waste');
  input.routeSnapshot = {...routeSnapshot, accountId:'waste'};
  for (const projected of [85000,87000]) {
    observed.promptTokens = projected;
    await run(input); assert.ok(await background.take()); background.close();
  }
  observed.promptTokens = 99000;
  await run(input); assert.equal(background.pending,false);
  observed.promptTokens = 100001;
  assert.ok((await run(input)).compacted);
  assert.equal(session.contextStartIndex,1);
  observed.promptTokens = 85000;
  await run(input); assert.equal(background.pending,true);
  await background.take(); background.close();
}
for (const mode of ['append','changed','newer','lateMessage','incomplete','repair','provider']) {
  const {session,messages,input,observed,before} = scenario(mode);
  observed.promptTokens = 100001;
  if (mode === 'incomplete') reply = () => ({stopReason:'max_tokens'});
  if (mode === 'repair') reply = () => calls === before+1 ? {incompleteCause:'stream_dropped'} : {};
  if (mode === 'provider') reply = () => { throw Error('PRIVATE_ERROR'); };
  const pending = run(input);
  if (mode === 'append') session.history.push({...queued});
  if (mode === 'changed') session.history[0].content = 'Changed during generation';
  if (mode === 'newer') session.latestContextSummary = 'Concurrent checkpoint';
  if (mode === 'lateMessage') messages.push({role:'user',content:'late'});
  const expected = structuredClone(messages);
  const result = await pending;
  assert.equal(result.compacted,mode === 'append' || mode === 'repair',mode);
  assert.equal(calls-before,['incomplete','repair'].includes(mode)?2:1,mode);
  if (result.compacted) assert.equal(session.contextStartIndex,1);
  else {
    assert.equal(session.latestContextSummary,mode === 'newer' ? 'Concurrent checkpoint' : undefined);
    assert.deepEqual(messages,expected);
    await run(input); assert.equal(calls-before,mode === 'incomplete'?2:1,'failed demand backs off');
  }
}
// The log writer serializes by path. Queue an empty append as a flush barrier.
const log = path.join(getConfig().getConfigDir(),'logs','compaction-events.jsonl');
await require('../src/gateway/observability/bounded-log.ts').appendBoundedLogLine(log,'',1024*1024,3);
const text = fs.readFileSync(log,'utf8');
assert.doesNotMatch(text,/replay_|PRIVATE_|pending steer|new evidence|implementation and preserve/);
const events = text.trim().split('\n').map(line=>JSON.parse(line));
for (const reason of ['ready','joined','route_changed','unsafe_tail','history_changed','checkpoint_changed','messages_appended','pressure','429','durable_steer']) {
  assert.ok(events.some(e=>e.kind==='demand' && e.reason===reason),reason);
}
assert.ok(events.some(e=>e.kind==='generation' && e.reason==='truncated' && e.outcome==='failed' && e.calls===2));
assert.ok(events.some(e=>e.kind==='generation' && e.reason==='provider' && e.outcome==='failed'));
for (const hit of events.filter(e=>e.kind==='demand' && e.outcome==='hit')) {
  assert.ok(hit.jobId && events.some(e=>e.jobId===hit.jobId && e.outcome==='committed' && e.tokens===1234));
}
console.log('Background compaction replay', times, 'wasted tokens', phases.filter(e=>e[1]==='discarded').reduce((n,e)=>n+e[3],0));
process.exit(0);
