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
const { maybeRunMidWorkflowCompaction: run, configureCompactionDependencies, durableFrontier } = require('../src/gateway/routes/chat/pipeline/compaction.ts');
const { getOllamaClient } = require('../src/agents/ollama-client.ts');
const { resolveActiveModelContextProfile, buildContextBudget } = require('../src/gateway/context/model-context.ts');
configureCompactionDependencies({ ROLLING_COMPACTION_SUMMARY_PREFIX: '[Rolling context summary]', LEGACY_COMPACTION_SUMMARY_PREFIX: '[Compacted context summary]',
  resolveRollingCompactionPolicy: () => ({enabled:true, toolTurns:4, summaryMaxWords:900}), CONTEXT_COMPACTION_TOOL_NAME:'context_compaction' });
const profile = { ...resolveActiveModelContextProfile(), providerId: 'test', model: 'replay', contextWindowTokens: 128000, maxOutputTokens: 16000 };
const routeSnapshot = { contextProfile:profile, contextBudget:{ ...buildContextBudget(profile), compactionTriggerTokens:100000 }, model:profile.model, provider:{} };
const summary = ['Primary Request and Intent','Key Technical Concepts','Files and Code Sections','Errors, Fixes, and Test Results','Problem Solving and Decisions','Recent User Messages','Pending Tasks','Current Work','Recovery Artifacts','Continue From Here'].map((s,i) => `${i+1}. ${s}:\n- ${s} retained.`).join('\n');
let calls = 0;
const phases = [], times = [];
getOllamaClient().chatWithThinking = async () => {
  calls++;
  await new Promise(resolve => setTimeout(resolve, 65));
  return { message:{ content:summary }, usage:{ totalTokens:1234 } };
};
const checkpoint = sessions.getSession('replay_checkpoint');
checkpoint.history.push({role:'user', content:'start'}, {role:'assistant', messageKind:'background_agent_run', streaming:true, content:'working'});
assert.equal(durableFrontier(checkpoint.id || 'replay_checkpoint'), 1);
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
const successfulCall = getOllamaClient().chatWithThinking;
const { getConfig } = require('../src/config/config.ts');
const settings = getConfig().getConfig();
for (const mode of ['baseline','off','hit','edit','route','pressure','cancel','delete','limited','peer','joining']) {
  const sessionId = `replay_${mode}`;
  const session = sessions.getSession(sessionId);
  const content = 'Check the implementation and preserve the evidence. '.repeat(2000);
  session.history.push({ role:'user', content, timestamp:1, messageId:'same-id' });
  const messages = [{role:'system', content:'instructions'}, {role:'user', content}];
  const background = new BackgroundCompaction(sessionId, (...e) => phases.push(e));
  const observed = { providerId:profile.providerId, model:profile.model, messageCount:2, promptTokens:75000, outputTokens:0 };
  const input = {sessionId, messages, frontier: durableFrontier(sessionId), toolResults:[], routeSnapshot, observed, sendSSE:()=>{}, timing:(outcome,ms)=>times.push({mode,outcome,ms})};
  const before = calls;
  settings.session = { ...settings.session, backgroundCompaction: mode === 'off' ? undefined : true };
  if (mode === 'off') {
    await run({ ...input, background });
    assert.equal(background.pending, false, 'nothing is prepared, or spent, unless the user turns it on');
    assert.equal(calls, before);
    continue;
  }
  if (mode !== 'baseline') {
    input.background = background;
    if (mode === 'joining') input.routeSnapshot = { ...routeSnapshot, accountId:'second' };
    if (mode === 'limited' || mode === 'joining') getOllamaClient().chatWithThinking = async () => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 15));
      throw Error('429');
    };
    idle = 0;
    await run(input);
    assert.equal(background.pending, false, 'no idle slot');
    idle = 1;
    await run(input);
    assert.equal(background.pending, mode !== 'peer', mode);
    if (mode === 'cancel' || mode === 'delete') {
      if (mode === 'delete') sessions.deleteSession(sessionId); else cancelPreparation(sessionId);
      assert.equal(await background.take(),undefined);
      assert.equal(session.latestContextSummary,undefined);
      await new Promise(resolve => setTimeout(resolve,80));
      assert.equal(session.latestContextSummary,undefined);
      continue;
    }
    if (mode !== 'joining') await background.take();
    if (mode === 'limited') getOllamaClient().chatWithThinking = successfulCall;
    assert.equal(session.latestContextSummary,undefined);
  }
  if (mode === 'edit') session.history[0].content = messages[1].content = 'Edited. '+content;
  if (mode === 'route') input.routeSnapshot = { ...routeSnapshot, speed:'fast' };
  if (mode === 'pressure') input.tools = [{description:'tool '.repeat(120000)}];
  session.history.push({role:'user',content:'pending steer',timestamp:2,messageId:'steer'});
  session.workingContextPackets = [{turnId:'new'}];
  const pair = [{role:'assistant',content:'',tool_calls:[{id:'t',function:{name:'read',arguments:{}}}]},{role:'tool',tool_call_id:'t',content:'new evidence'}];
  messages.push(...pair); observed.promptTokens = 100001;
  const result = await run(input);
  assert.equal(calls-before,['baseline','hit','peer','joining'].includes(mode)?1:2,mode);
  if (mode === 'joining') { assert.equal(result.compacted,false); continue; }
  assert.equal(result.compacted,true,mode);
  // Demand compaction keeps main's boundary; only a prepared summary stops at the frontier it covered.
  assert.equal(session.contextStartIndex,mode === 'hit' ? 1 : 2,mode);
  if (mode === 'hit') {
    assert.equal(messages.at(-2),pair[0]); assert.equal(messages.at(-1),pair[1]);
    assert.equal(session.workingContextPackets[0].turnId,'new');
    assert.ok(sessions.flushSession(sessionId)); sessions.evictSessionFromCache(sessionId);
    const restored = sessions.getSession(sessionId);
    assert.equal(restored.compactionTail[1].content,'new evidence');
    assert.equal(sessions.getActiveHistoryForApiCall(sessionId).at(-1).content,'pending steer');
  }
}
assert.ok(times.find(t=>t.mode==='hit').ms < times[0].ms);
console.log('Background compaction replay', times, 'wasted tokens', phases.filter(e=>e[1]==='discarded').reduce((n,e)=>n+e[3],0));
process.exit(0);
