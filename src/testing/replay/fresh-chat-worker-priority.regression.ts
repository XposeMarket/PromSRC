// Observe real handleChat calls immediately before worker dispatch. The scripted
// provider and stubbed tool run offline; the pool suite checks dispatch order.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { bootReplayHarness } from './harness';

async function main() {
  const h = await bootReplayHarness();
  const { OllamaClient } = require('../../agents/ollama-client') as typeof import('../../agents/ollama-client');
  const original = OllamaClient.prototype.callProviderChatRaw;
  const seen: string[] = [];
  const sessionId = 'mobile_worker_priority_fixture';
  mock.method(OllamaClient.prototype, 'callProviderChatRaw', function (this: InstanceType<typeof OllamaClient>, ...args: Parameters<typeof original>) {
    const options = args[3];
    if ((options?.sessionId ?? options?.usageContext?.sessionId) === sessionId) seen.push(String(options?.workerPriority));
    return original.apply(this, args);
  });
  try {
    const turn = await h.runTurn({ sessionId, message: 'Check the fixture file and report the result.',
      tools: { read_file: () => ({ result: 'fixture ok' }) },
      script: [{ toolCalls: [{ name: 'read_file', args: { filename: 'fixture.txt' } }] }, { text: 'The fixture is OK.' }] });
    assert.equal(turn.error, null); assert.deepEqual(turn.dispatched, ['read_file']);
    assert.deepEqual(seen, ['interactive', 'background'], 'tool continuation must release the interactive reservation');
    seen.length = 0;
    const follow = await h.runTurn({ sessionId, message: 'Thanks. What was the result?', script: [{ text: 'It was OK.' }] });
    assert.equal(follow.error, null);
    assert.deepEqual(seen, ['interactive'], 'a new message in the same chat receives a fresh reservation');
    seen.length = 0;
    const background = await h.runTurn({ sessionId, executionMode: 'background_task', message: 'Report the result.', script: [{ text: 'OK.' }] });
    assert.equal(background.error, null);
    assert.deepEqual(seen, ['background'], 'automated work cannot claim the fresh-message reservation');
    console.log('PASS real chat: first message, tool continuation, next message in same session, and noninteractive work');
  } finally { mock.restoreAll(); h.shutdown(); }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
