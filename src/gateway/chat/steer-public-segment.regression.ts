// Steer split must keep the accepted public answer text of the segment that was
// interrupted. `token` SSE frames are live-only (never replayed), so the
// before_interruption row used to persist with empty content and a blank bubble
// after reload. Drives the production frame sequence through the real
// applyChatSteer and reads the durable session history back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-steer-public-segment-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
  process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
  delete process.env.PROMETHEUS_STORAGE_LAYOUT;
  delete process.env.PROMETHEUS_APP_DATA_DIR;

  const registry: typeof import('../live-runtime-registry') = require('../live-runtime-registry');
  const { createMainChatStreamStore }: typeof import('./main-chat-stream-store') = require('./main-chat-stream-store');
  const { applyChatSteer }: typeof import('../routes/chat/steer') = require('../routes/chat/steer');
  const { getSession }: typeof import('../session') = require('../session');

  const sid = 'steer-public-segment';
  const runtimeId = registry.registerLiveRuntime({ kind: 'main_chat', label: 'steer segment fixture', sessionId: sid });
  const store = createMainChatStreamStore({ broadcastWS: () => {}, listLiveRuntimes: () => registry.listLiveRuntimes() });
  const stream = store.beginMainChatStream(sid, runtimeId, 'lease-steer-segment');
  const frame = (type: string, data: Record<string, unknown>) => store.appendMainChatStreamEvent(sid, stream.streamId, type, data);
  const steer = (message: string, clientSteerId?: string) => applyChatSteer(
    { sessionId: sid, message, clientSteerId, expectedRuntimeId: runtimeId },
    store.getMainChatStream,
    { explicitForegroundUser: true, notifyWaiters: false },
  );
  const beforeRows = () => getSession(sid).history.filter((e: any) => e?.workflowPart === 'before_interruption');

  // Round 1: public text, private thinking, a tool call/result, then the steer.
  frame('token', { text: 'Step 1: Design' });
  frame('thinking_delta', { text: 'PRIVATE_THOUGHT_SHOULD_NOT_PERSIST' });
  frame('reasoning_summary_delta', { text: 'Summary header' });
  frame('token', { text: ' the page.' });
  frame('tool_call', { name: 'write_file', args: { path: 'index.html' } });
  frame('tool_result', { name: 'write_file', result: 'written' });
  const first = steer('change the headline');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const firstBefore = beforeRows();
  assert.equal(firstBefore.length, 1, 'one before row for the first steer');
  const b1 = firstBefore[0] as any;
  assert.equal(b1.content, 'Step 1: Design the page.', 'public answer text of the interrupted segment persists');
  assert.equal(b1.messageId, `${first.body.workflowGroupId}:before`);
  assert.ok(b1.liveTraceEntries?.some((e: any) => e.type === 'tool'), 'tool trace still persists');
  const serialized = JSON.stringify(b1);
  assert.equal(serialized.includes('PRIVATE_THOUGHT'), false, 'private thinking is never persisted');
  assert.equal(serialized.includes('Summary header'), false, 'reasoning summary is not promoted into the answer row');
  assert.equal((first.body as any).beforeMessageId, b1.messageId);

  // Round 2 (after the first steer): new public text, then a second steer.
  frame('token', { text: 'Step 2 text' });
  frame('tool_call', { name: 'write_file', args: { path: 'app.js' } });
  frame('tool_result', { name: 'write_file', result: 'written' });
  const second = steer('also add a footer', 'queue-item-2');
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const rows = beforeRows();
  assert.equal(rows.length, 2, 'second steer adds exactly one more before row');
  const b2 = rows[1] as any;
  assert.equal(b2.content, 'Step 2 text', 'second segment carries only its own text');
  assert.equal(String(b2.content).includes('Step 1'), false, 'no stale text from the earlier segment');
  assert.equal(b2.messageId, `${first.body.workflowGroupId}:continuation`, 'repeat steer keeps the continuation identity');

  // Retried steer with the same client id: no second row, no re-persist.
  const retry = steer('also add a footer', 'queue-item-2');
  assert.equal(retry.body.alreadyAccepted, true);
  assert.equal(beforeRows().length, 2, 'retried steer does not duplicate a before row');

  // Empty segment (no public text, no tool trace) produces no blank row.
  const third = steer('empty segment');
  assert.equal(third.status, 200, JSON.stringify(third.body));
  assert.equal(beforeRows().length, 2, 'empty segment does not persist a blank before row');
  assert.equal((third.body as any).beforeMessageId, undefined);

  // Replacement final stream is not part of the split: text after the boundary stays out of before rows.
  frame('token', { text: 'Final answer' });
  assert.equal(beforeRows().every((e: any) => !String(e.content).includes('Final answer')), true);

  registry.finishLiveRuntime(runtimeId);
  console.log('PASS steer public segment: text persisted once per segment, private excluded, repeat steers isolated, no blank row');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
