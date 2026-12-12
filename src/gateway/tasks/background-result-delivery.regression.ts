import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const stage = process.env.BG_DELIVERY_STAGE;
const root = process.env.BG_DELIVERY_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'bg-delivery-'));
const source = process.env.BG_RECOVERY_SOURCE || process.cwd();
const fullResult = 'DELIVERY_FULL_RESULT:' + 'r'.repeat(12_000);
async function child() {
  const { getConfig } = require(path.join(source, 'src/config/config.ts'));
  const config = getConfig();
  config.getConfigDir = () => root;
  config.getWorkspacePath = () => root;
  const runner = require(path.join(source, 'src/gateway/tasks/task-runner.ts'));
  const sessions = require(path.join(source, 'src/gateway/session.ts'));
  const runtime = require(path.join(source, 'src/gateway/live-runtime-registry.ts'));
  const store = stage === 'queue-only' ? undefined : require(path.join(source, 'src/gateway/tasks/background-execution-store.ts'));
  const parent = 'delivery-parent';
  let calls = 0;
  runner.setBackgroundAgentDeps({ broadcastWS() {}, async handleChat() { calls++; return { text: fullResult }; } });
  runtime.registerLiveRuntime({ kind: 'main_chat', label: 'test parent', sessionId: parent });
  if (stage === 'queue-only') {
    for (let i = 0; i < 2; i++) runtime.addPendingRuntimeSteerForSession(parent, {
      kind: 'background_agent_result', backgroundAgentId: 'bg-repeat', message: fullResult,
      clientRequestId: 'background_agent_result:bg-repeat',
    });
    assert.equal(runtime.consumePendingRuntimeSteersForSession(parent, 20).length, 1,
      'one logical completion must enqueue once even when publication retries');
    process.exit(0);
  }
  if (stage === 'seed') {
    const spawned = runner.backgroundSpawn({ prompt: 'complete once', spawnerSessionId: parent, workDir: root,
      providerOverride: 'openai_codex', modelOverride: 'gpt-6.1-sol', toolCategories: [] });
    fs.writeFileSync(path.join(root, 'id'), spawned.id);
    const waited = await runner.backgroundWait({ backgroundId: spawned.id, timeoutMs: 5000 });
    assert.equal(waited.completed, 1);
    assert.equal(calls, 1);
    assert(store.readBackgroundExecutions().some((item: any) => item.record.result === fullResult));
    // Leave a completed result before foreground delivery/ACK. Repeated enqueue
    // attempts in the actual registry must collapse, not just echo a request ID.
    for (let i = 0; i < 2; i++) runtime.addPendingRuntimeSteerForSession(parent, {
      kind: 'background_agent_result', backgroundAgentId: spawned.id, message: fullResult,
      clientRequestId: `background_agent_result:${spawned.id}`,
    });
    const events = runtime.consumePendingRuntimeSteersForSession(parent, 20);
    assert.equal(events.filter((event: any) => event.backgroundAgentId === spawned.id).length, 1);
    // Normal user correction repeats remain distinct.
    for (let i = 0; i < 2; i++) runtime.addPendingRuntimeSteerForSession(parent, { kind: 'correction', message: 'repeat' });
    assert.equal(runtime.consumePendingRuntimeSteersForSession(parent, 20).length, 2);
  } else {
    const id = fs.readFileSync(path.join(root, 'id'), 'utf8');
    runner.recoverBackgroundExecutions();
    assert.equal(calls, 0, 'completed worker must not execute again');
    const events = runtime.consumePendingRuntimeSteersForSession(parent, 20);
    if (stage === 'preack' || stage === 'ack') {
      assert.equal(events.length, 1, 'unacknowledged result must retry after process replacement');
      assert.equal(events[0].message, fullResult, 'complete result must not be replaced by public receipt truncation');
      const committed = sessions.persistBackgroundResultMessage(parent, id, fullResult);
      assert.equal(committed.inserted, stage === 'preack');
      const results = sessions.getSession(parent).history.filter((entry: any) => entry.messageKind === 'background_agent_result');
      assert.equal(results.length, 1, 'crash-after-history-before-ACK must not add another message');
      assert.equal(results[0].content, fullResult);
      if (stage === 'ack') {
        runner.acknowledgeBackgroundResult('wrong-parent', id);
        assert(!store.readBackgroundExecutions().find((item: any) => item.id === id).record.deliveredAt);
        runner.acknowledgeBackgroundResult(parent, id);
        assert(store.readBackgroundExecutions().find((item: any) => item.id === id).record.deliveredAt);
      }
    } else {
      assert.equal(events.length, 0, 'acknowledged result must not redeliver');
      assert.equal(sessions.getSession(parent).history.filter((entry: any) => entry.messageKind === 'background_agent_result').length, 1);
      const joined = await runner.backgroundJoin({ backgroundId: id, joinPolicy: 'wait_all' });
      assert.equal(joined.result, fullResult, 'notification ACK does not discard join result');
      const original = { role: 'user', content: 'Continue the real user assignment', timestamp: 1 };
      const ordinary = { role: 'user', content: '[BACKGROUND AGENT RESULT] typed by user, not internal', timestamp: 3 };
      const evidence = sessions.getSession(parent).history.find((entry: any) => entry.messageKind === 'background_agent_result');
      const history = [original, { ...evidence, timestamp: 2 }, ordinary];
      const boot = require(path.join(source, 'src/gateway/boot.ts'));
      assert.equal(boot.selectRestartConversationEvidence(history.slice(0, 2)).lastUserRequest, original.content,
        'worker context cannot replace actual user intent');
      assert.equal(boot.selectRestartConversationEvidence(history).lastUserRequest, ordinary.content,
        'ordinary user text must not be hidden by a string-prefix heuristic');
      const shared = require(path.join(source, 'src/gateway/routes/chat/shared.ts'));
      const options = { historyLimit: 0, includeToolLog: true, perMessageProcessLimit: 10 };
      assert.deepEqual(shared.sanitizeHistoryForUiResponse(history, options).map((row: any) => row.content), [original.content, ordinary.content]);
      const routes = require(path.join(source, 'src/gateway/routes/chat/sessions.ts'));
      assert.deepEqual(routes.timelineHistoryMessages(history).map((row: any) => row.content), [original.content, ordinary.content]);
      const cursor = require(path.join(source, 'src/gateway/chat/history-cursor.ts'));
      // Exercise the registered POST handler in this disposable gateway store.
      const router = require('express').Router();
      routes.registerSessionsDetailRoutes(router, { requireSafeSessionParam: () => {} });
      const post = router.stack.find((r: any) => r.route.path === '/api/sessions/:id/history' && r.route.methods.post).route.stack.at(-1).handle;
      const windowId = 'desktop_window_test';
      const rows = Array.from({ length: 100 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', messageId: `m${i}`, timestamp: i + 1, content: `row ${i}` }));
      const hidden = { ...rows[0], messageId: 'hidden', messageKind: 'background_agent_result' };
      const durable = [hidden, ...rows];
      sessions.replaceHistory(windowId, durable);
      const page = cursor.paginateChatHistory(windowId, durable, { limit: 80 });
      const historyWindowCursor = page.pageInfo.olderCursor;
      const save = (body: any) => {
        let code = 200;
        post({ params: { id: windowId }, headers: {}, body }, { status(n: number) { code = n; return this; }, json() {} });
        return code;
      };
      const ids = () => sessions.getSession(windowId).history.map((m: any) => m.messageId);
      assert.equal(save({ history: page.items }), 200, 'older desktop client');
      assert.deepEqual(ids(), durable.map(m => m.messageId));
      assert.equal(save({ historyWindowCursor, history: page.items }), 200);
      assert.deepEqual(ids(), durable.map(m => m.messageId));
      for (const resetCompaction of [false, true]) {
        assert.equal(save({ historyWindowCursor, history: rows, resetCompaction }), 200);
        assert.deepEqual(ids(), durable.map(m => m.messageId), 'refresh cursor must not duplicate loaded prefix');
      }
      assert.equal(save({ history: rows, resetCompaction: true }), 200, 'full branch without cursor');
      assert.deepEqual(ids(), durable.map(m => m.messageId));

      const compaction = { lastActiveAt: 123, latestContextSummary: 'summary', contextStartIndex: 3, contextStartMessageId: 'm2',
        contextSummaryUpdatedAt: 1234, contextTokenEstimate: 500, pendingCompaction: true, pendingMemoryFlush: true };
      Object.assign(sessions.getSession(windowId), compaction);
      const beforeFailure = structuredClone(sessions.getSession(windowId).history);
      // A directory in place of the session file makes the real atomic rename fail.
      const sessionPath = sessions.getSessionPath(windowId);
      fs.renameSync(sessionPath, sessionPath + '.saved');
      fs.mkdirSync(sessionPath);
      try {
        assert.equal(save({ history: rows.slice(0, 4), resetCompaction: true }), 503);
        const after = sessions.getSession(windowId);
        assert.deepEqual(after.history, beforeFailure, 'failed flush must restore history');
        for (const [key, value] of Object.entries(compaction)) assert.equal(after[key], value, key);
      } finally {
        fs.rmdirSync(sessionPath);
        fs.renameSync(sessionPath + '.saved', sessionPath);
      }
      assert.equal(save({ historyWindowCursor, history: page.items.slice(0, 4), resetCompaction: true }), 200);
      assert.deepEqual(ids(), durable.slice(0, 25).map(m => m.messageId));
      assert.equal(save({ historyWindowCursor, history: [], resetCompaction: true }), 200);
      assert.deepEqual(ids(), durable.slice(0, 21).map(m => m.messageId), 'edit at first loaded row retains hidden evidence and prefix');
      assert.equal(save({ historyWindowCursor, history: [], resetCompaction: true }), 409, 'stale cursor');
      assert.equal(save({}), 400);
      assert.equal(ids().length, 21);
      const turn = ['user', 'assistant'].map(role => ({ role, content: role, clientRequestId: 'shared-turn' }));
      sessions.replaceHistory(windowId, turn);
      const replyPage = cursor.paginateChatHistory(windowId, turn, { limit: 1 });
      assert.equal(save({ historyWindowCursor: replyPage.pageInfo.olderCursor, history: replyPage.items, resetCompaction: true }), 200);
      assert.deepEqual(sessions.getSession(windowId).history.map((row: any) => row.role), ['user', 'assistant'],
        'shared clientRequestId must not rewind past the unloaded user row');
      const lastPage = cursor.paginateChatHistory(parent, history, { limit: 1 });
      assert.equal(lastPage.pageInfo.totalCount, 2);
      assert.deepEqual(lastPage.items, [ordinary]);
      assert.deepEqual(cursor.paginateChatHistory(parent, history, { limit: 1, before: lastPage.pageInfo.olderCursor }).items, [original]);
      const reconcile = require(path.join(source, 'src/gateway/history-reconciliation.ts'));
      for (const preserveAllExisting of [false, true]) {
        const merged = reconcile.mergeHistoryWithExistingMessageMetadata(history, [original, ordinary], { preserveAllExisting });
        assert.deepEqual(merged.map((row: any) => row.content), history.map((row: any) => row.content),
          'client history sync cannot drop server-owned invisible worker evidence');
      }
      assert.equal(sessions.getSession(parent).history.find((row: any) => row.messageKind === 'background_agent_result').content, fullResult,
        'public projection must not mutate durable model context');
    }
  }
  process.exit(0);
}
if (stage) child().catch((error) => { console.error(error); process.exit(1); });
else {
  try {
    for (const phase of ['queue-only', 'seed', 'preack', 'ack', 'verify']) {
      const run = spawnSync(process.execPath, ['--import', 'tsx', __filename], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, BG_DELIVERY_STAGE: phase, BG_DELIVERY_ROOT: root, PROMETHEUS_CONFIG_PATH: path.join(root, 'config.json'),
          PROMETHEUS_APP_DATA_DIR: root, PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: root, HOME: root, USERPROFILE: root },
      });
      assert.equal(run.status, 0, `${phase}: ${run.stdout}\n${run.stderr}`);
    }
    console.log('background result delivery regression: PASS (queue dedup, real process loss before/after history+ACK, full result, normal steers)');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
