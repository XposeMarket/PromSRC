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
  assert.match(src, /switchCurrentChatModel\(sessionId, parsed\)/);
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
  console.log('Same-provider preferences preserved; account and effort do not cross providers');
} finally {
  factory.setProviderOverrideForTesting(null);
  config.llm.providers.openai_codex = original;
}
