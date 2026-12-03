// Gateway boot defers terminal background-result delivery until after the
// listener binds (recoverBackgroundExecutions({ deferTerminalDelivery: true }) +
// drainRecoveredBackgroundResults()). The deferred path must deliver exactly
// what the synchronous path delivers, and must not rewrite snapshots that were
// just read back from disk (that rewrite cost ~2 s before listen on a real workspace).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const stage = process.env.BG_DEFER_STAGE;
const root = process.env.BG_DEFER_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'bg-defer-'));
const source = process.env.BG_RECOVERY_SOURCE || process.cwd();
const resultFor = (n: number) => `DEFERRED_RESULT_${n}:` + 'd'.repeat(9_000);
function sqliteDriverLoads(): boolean {
  try { new (require('better-sqlite3'))(':memory:').close(); return true; } catch { return false; }
}

async function child() {
  const { getConfig } = require(path.join(source, 'src/config/config.ts'));
  const config = getConfig();
  config.getConfigDir = () => root;
  config.getWorkspacePath = () => root;
  const runner = require(path.join(source, 'src/gateway/tasks/task-runner.ts'));
  const runtime = require(path.join(source, 'src/gateway/live-runtime-registry.ts'));
  const store = require(path.join(source, 'src/gateway/tasks/background-execution-store.ts'));
  const parent = 'deferred-parent';
  let calls = 0;
  runner.setBackgroundAgentDeps({ broadcastWS() {}, async handleChat() { calls++; return { text: resultFor(calls) }; } });
  runtime.registerLiveRuntime({ kind: 'main_chat', label: 'test parent', sessionId: parent });
  const snapshot = (id: string) => path.join(root, 'background-executions', `${id}.json`);

  if (stage === 'seed') {
    const ids: string[] = [];
    for (const prompt of ['left undelivered', 'acknowledged before restart']) {
      const spawned = runner.backgroundSpawn({ prompt, spawnerSessionId: parent, workDir: root,
        providerOverride: 'openai_codex', modelOverride: 'gpt-6.1-sol', toolCategories: [] });
      const waited = await runner.backgroundWait({ backgroundId: spawned.id, timeoutMs: 5000 });
      assert.equal(waited.completed, 1);
      ids.push(spawned.id);
    }
    runner.acknowledgeBackgroundResult(parent, ids[1]);
    assert(store.readBackgroundExecutions().find((item: any) => item.id === ids[1]).record.deliveredAt);
    assert(!store.readBackgroundExecutions().find((item: any) => item.id === ids[0]).record.deliveredAt);
    fs.writeFileSync(path.join(root, 'ids.json'), JSON.stringify(ids));
    process.exit(0);
  }

  const [undelivered, delivered] = JSON.parse(fs.readFileSync(path.join(root, 'ids.json'), 'utf8'));
  const mtimes = () => [undelivered, delivered].map((id: string) => fs.statSync(snapshot(id)).mtimeMs);
  const before = mtimes();
  // Boot: prefetch, then recover with delivery deferred.
  store.prefetchBackgroundExecutions();
  await store.awaitBackgroundExecutionPrefetch();
  assert.deepEqual(runner.recoverBackgroundExecutions({ deferTerminalDelivery: true }), []);
  assert.equal(calls, 0, 'completed workers never execute again');
  assert.equal(runtime.consumePendingRuntimeSteersForSession(parent, 20).length, 0, 'nothing is delivered before the listener binds');
  assert.deepEqual(mtimes(), before, 'recovery must not rewrite snapshots it just read');

  // Listener bound: deliver.
  assert.equal(await runner.drainRecoveredBackgroundResults(), 2);
  const events = runtime.consumePendingRuntimeSteersForSession(parent, 20);
  assert.equal(events.length, 1, 'only the unacknowledged result is retried');
  assert.equal(events[0].backgroundAgentId, undelivered);
  assert.equal(events[0].message, resultFor(1), 'the complete result is delivered');
  assert.deepEqual(mtimes(), before, 'delivery retry must not rewrite the unchanged snapshots');
  assert.equal(await runner.drainRecoveredBackgroundResults(), 0, 'a second drain has nothing left');
  assert.equal(runtime.consumePendingRuntimeSteersForSession(parent, 20).length, 0);
  // Join still returns the full result, exactly as without deferral.
  const joined = await runner.backgroundJoin({ backgroundId: undelivered, joinPolicy: 'wait_all' });
  assert.equal(joined.result, resultFor(1));

  // Warm handoff race: the boot prefetch read an in_progress snapshot, then the
  // previous gateway saved the completed result and exited. Recovery must act
  // on the completed record read under the claim: never resume the stale one.
  const template = JSON.parse(fs.readFileSync(snapshot(undelivered), 'utf8'));
  const raceId = 'bg_handoff-race';
  const deadPid = spawnSync(process.execPath, ['-e', '0']).pid!;
  const { result: _r, completedAt: _c, deliveredAt: _d, mergedAt: _m, conversationId: _conv, ...base } = template.record;
  const envelopeFor = (record: Record<string, unknown>) => JSON.stringify({
    ...template, id: raceId, ownerPid: deadPid, ownerToken: 'previous-gateway', record: { ...base, ...record, id: raceId, outstandingTools: [] },
  });
  fs.writeFileSync(snapshot(raceId), envelopeFor({ state: 'in_progress' }));
  store.prefetchBackgroundExecutions();
  await store.awaitBackgroundExecutionPrefetch();
  fs.writeFileSync(snapshot(raceId), envelopeFor({ state: 'completed', result: 'HANDOFF_COMPLETED_RESULT', completedAt: Date.now() }));
  assert.deepEqual(runner.recoverBackgroundExecutions({ deferTerminalDelivery: true }), [], 'a finished execution is never resumed');
  assert.equal(calls, 0, 'no model turn ran from the stale prefetched snapshot');
  // The claim is a better-sqlite3 lock. CI installs with --ignore-scripts, so on
  // Linux runners the native driver is absent and the claim fails closed: the
  // dead owner's snapshot is neither resumed nor delivered, and stays intact for
  // the next boot. That is the production contract without the driver, so check it.
  if (!sqliteDriverLoads()) {
    assert.equal(await runner.drainRecoveredBackgroundResults(), 0, 'an unclaimed execution is never delivered');
    assert.equal(runtime.consumePendingRuntimeSteersForSession(parent, 20).length, 0);
    const untouched = store.readBackgroundExecution(raceId);
    assert.equal(untouched.ownerToken, 'previous-gateway', 'an unclaimed snapshot is not rewritten');
    assert.equal(untouched.record.result, 'HANDOFF_COMPLETED_RESULT');
    console.log('note: better-sqlite3 native driver unavailable; checked the fail-closed claim path');
    process.exit(0);
  }
  assert.equal(await runner.drainRecoveredBackgroundResults(), 1);
  const raceEvents = runtime.consumePendingRuntimeSteersForSession(parent, 20);
  assert.equal(raceEvents.length, 1);
  assert.equal(raceEvents[0].backgroundAgentId, raceId);
  assert.equal(raceEvents[0].message, 'HANDOFF_COMPLETED_RESULT', 'the completed result is what recovery delivers');
  const raceSnapshot = store.readBackgroundExecution(raceId).record;
  assert.equal(raceSnapshot.state, 'completed');
  assert.equal(raceSnapshot.result, 'HANDOFF_COMPLETED_RESULT', 'the success is never overwritten');
  process.exit(0);
}

if (stage) child().catch((error) => { console.error(error); process.exit(1); });
else {
  try {
    for (const phase of ['seed', 'recover']) {
      const run = spawnSync(process.execPath, ['--import', 'tsx', __filename], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, BG_DEFER_STAGE: phase, BG_DEFER_ROOT: root, PROMETHEUS_CONFIG_PATH: path.join(root, 'config.json'),
          PROMETHEUS_APP_DATA_DIR: root, PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: root, HOME: root, USERPROFILE: root },
      });
      assert.equal(run.status, 0, `${phase}: ${run.stdout}\n${run.stderr}`);
    }
    console.log('background recovery deferral regression: PASS (no pre-listen delivery or snapshot rewrite; post-listen drain delivers only the unacknowledged full result once; a snapshot completed after prefetch is delivered, not resumed)');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
