import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-scope-'));
process.env.PROMETHEUS_DATA_DIR = process.env.PROMETHEUS_WORKSPACE_DIR = dir;
const session = require('./session') as typeof import('./session');
const routes = require('./chat/chat-model-route') as typeof import('./chat/chat-model-route');
const config = require('../config/config').getConfig().getConfig();
const before = JSON.stringify(config.llm);
const other = routes.resolveChatModelRouteSource('second').state;
for (const file of ['handlers/default-tools','capabilities/team-agent-executor']) {
  const src = fs.readFileSync(`src/gateway/agents-runtime/${file}.ts`, 'utf8');
  assert.doesNotMatch(src, /mainChatRoutePatch\(/);
}
assert.throws(() => routes.switchCurrentChatModel('', {providerId:'ollama',model:'local'}));
routes.switchCurrentChatModel('first', {providerId:'ollama',model:'local'});
assert.equal(session.getChatModelRoute('first')?.model, 'local');
assert.throws(() => routes.switchCurrentChatModel('first', {providerId:'invalid_provider',model:'missing'}));
assert.equal(session.getChatModelRoute('first')?.model, 'local');
assert.deepEqual(routes.resolveChatModelRouteSource('second').state, other);
assert.equal(JSON.stringify(config.llm), before);
console.log('Chat-local switch, unavailable target, missing session and global isolation passed');

const factory = require('../providers/factory');
const original = config.llm.providers.openai_codex;
config.llm.providers.openai_codex = { ...original, accounts: { fixture: {} } };
factory.setProviderOverrideForTesting({});
try {
  session.setChatModelRoute('prefs', { providerId:'openai_codex', model:'gpt-6-luna', accountId:'fixture', reasoningEffort:'high', speed:'fast' });
  const next = routes.switchCurrentChatModel('prefs', {providerId:'openai_codex',model:'gpt-6.3-astra'});
  assert.deepEqual([next.accountId,next.reasoningEffort,next.speed], ['fixture','high','fast']);
  const otherProvider = routes.switchCurrentChatModel('prefs', {providerId:'ollama',model:'local'});
  assert.equal(otherProvider.accountId,undefined);
  assert.equal(otherProvider.reasoningEffort,undefined);

  // An effort asked for with the model applies to this chat only, and a wrong one changes nothing.
  const asked = routes.switchCurrentChatModel('prefs', {providerId:'openai_codex',model:'gpt-6.3-astra',reasoningEffort:'low'});
  assert.equal(asked.reasoningEffort,'low');
  assert.equal(session.getChatModelRoute('prefs')?.reasoningEffort,'low');
  assert.throws(() => routes.switchCurrentChatModel('prefs', {providerId:'openai_codex',model:'gpt-6.3-astra',reasoningEffort:'enormous'}), /"enormous" is not supported/);
  assert.equal(session.getChatModelRoute('prefs')?.reasoningEffort,'low');
  assert.equal(session.getChatModelRoute('second'), undefined);
  console.log('Same-provider preferences preserved; account and effort do not cross providers');
} finally {
  factory.setProviderOverrideForTesting(null);
  config.llm.providers.openai_codex = original;
}

// Fail only the derived index write; the receipt must match a fresh disk load.
const rename = fs.renameSync;
let indexAttempts = 0;
fs.renameSync = (from, to) => {
  if (path.basename(String(to)) === '_index.json' && ++indexAttempts === 1) throw new Error('injected index failure');
  rename(from, to);
};
try {
  const reported = routes.switchCurrentChatModel('first', {providerId:'ollama', model:'after-index-error'});
  assert.deepEqual(session.getChatModelRoute('first'), reported);
  assert.ok(session.evictSessionFromCache('first'));
  assert.deepEqual(session.getChatModelRoute('first'), reported);
  assert.equal(indexAttempts, 2);
  console.log('Index-only failure: receipt, cache and reloaded route agree');
} finally { fs.renameSync = rename; }

async function checkMissingRequester() {
  const store = session.getSessionStorageDirectory();
  const files = fs.readdirSync(store);
  const execute = require('./agents-runtime/capabilities/team-agent-executor').teamAgentCapabilityExecutor.execute;
  const fetchBefore = globalThis.fetch;
  const model = 'openai_codex/gpt-6.3-astra';
  const defaults = config.agent_model_defaults;
  try {
    config.agent_model_defaults = {};
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body, { background_spawn: model, reasoning: { background_spawn: 'medium' } });
      return Response.json({ success: true, defaults: { background_spawn: model }, reasoning: body.reasoning });
    };
    for (const agent_type of ['background_spawn', 'background_agent', 'unknown']) {
      const out = await execute({ name: 'set_agent_model', args: { agent_type, model, reasoning_effort: 'medium' }, deps: {} });
      assert.equal(out.error, agent_type === 'unknown', out.result);
      assert.match(out.result, agent_type === 'unknown' ? /Invalid agent_type/ : /background_spawn.*medium/);
    }
  } finally { globalThis.fetch = fetchBefore; config.agent_model_defaults = defaults; }
  const handlers = [require('./agents-runtime/capabilities/team-agent-executor').teamAgentCapabilityExecutor.execute];
  for (const handle of handlers) for (const sessionId of [undefined, 'job-session']) {
    const deps = sessionId ? { requestingChatSessionId: null } : {};
    const out = await handle({name:'set_current_model', args:{model:'ollama/local'}, sessionId, deps, workspacePath:dir});
    assert.deepEqual(fs.readdirSync(store), files, 'missing requester must not create a session file');
    assert.equal(out.error, true);
    const receipt = JSON.parse(out.result);
    assert.equal(receipt.chat_route_updated, false);
    assert.match(receipt.error, /Settings.*set_agent_model/);
  }
  for (const [i, handle] of handlers.entries()) {
    const model = `default-chat-${i}`;
    const out = await handle({name:'set_current_model', args:{model:`ollama/${model}`}, sessionId:'default', deps:{}, workspacePath:dir});
    assert.equal(JSON.parse(out.result).chat_route_updated, true, 'the default main chat must switch');
    assert.ok(session.evictSessionFromCache('default'));
    assert.equal(session.getChatModelRoute('default')?.model, model);
  }
  console.log('Live handler: no requester writes no session; the default main chat switches and persists');
}
checkMissingRequester().catch(error => { console.error(error); process.exitCode = 1; });

const defs = fs.readFileSync('src/gateway/tools/defs/cis-system.ts', 'utf8');
const description = defs.match(/name: 'set_current_model',\s*description:\s*'([^']+)'/)?.[1];
const guidance = fs.readFileSync('src/gateway/prompt-context.ts', 'utf8').split('\n').filter(line => line.includes('set_current_model'));
assert.equal(guidance.length, 3);
for (const copy of [description, ...guidance]) {
  assert.match(copy || '', /this chat.*next turn/i);
  assert.match(copy || '', /global default.*Settings or set_agent_model\(main_chat\)/);
}
console.log('Tool description and three prompt hints distinguish chat switches from global defaults');
