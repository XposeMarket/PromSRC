import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-foreground-steer-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
  process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
  delete process.env.PROMETHEUS_STORAGE_LAYOUT;
  delete process.env.PROMETHEUS_APP_DATA_DIR;
  const r: typeof import('./live-runtime-registry') = require('./live-runtime-registry');
  const register = (sessionId: string) => r.registerLiveRuntime({kind: 'main_chat', label:'steer fixture', sessionId});
  const a = register('shared'), b = register('shared'), c = register('unrelated');
  let wakes = 0, other = 0;
  const off = r.onForegroundUserSteer(a, () => { wakes++; });
  const offB = r.onForegroundUserSteer(b, () => { other++; });
  const offC = r.onForegroundUserSteer(c, () => { other++; });
  const queue = (message: string, opts: any = {}) => r.addPendingRuntimeSteer(a, {sessionId:'shared',message,...opts}).event!;
  queue('automation', {kind:'timer_fired', source:'web_queue_button', foregroundUserSteer:true});
  queue('automation with a client-looking source', {source:'mobile_queue_button'});
  assert.equal(wakes, 0);
  assert.equal(r.hasPendingForegroundUserSteer(a), false);
  const first = queue('change direction', {foregroundUserSteer:true});
  assert.equal(wakes, 1);
  assert.equal(r.hasPendingForegroundUserSteer(a), true);
  let late = 0;
  const offLate = r.onForegroundUserSteer(a, () => { late++; });
  assert.equal(late, 1, 'subscribe after enqueue cannot miss a pending steer'); offLate();
  assert.deepEqual(r.consumePendingRuntimeSteersForSession('shared',16,b), [], 'other run cannot steal a correction');
  const second = queue('one more change', {foregroundUserSteer:true});
  assert.equal(wakes,2); assert.equal(late,1); assert.equal(other,0);
  assert.deepEqual(r.consumePendingRuntimeSteersForSession('shared',16).map(s => s.message), ['automation', 'automation with a client-looking source'], 'an unowned drain must leave foreground corrections queued');
  const drained = r.consumePendingRuntimeSteersForSession('shared',16,a);
  assert.deepEqual(drained.slice(-2).map(s=>s.id), [first.id,second.id]);
  assert.equal(r.hasPendingForegroundUserSteer(a),false);
  assert.equal(r.hasPendingForegroundUserSteer(b),false);
  off();offB();offC(); queue('after cleanup', {foregroundUserSteer:true}); assert.equal(wakes,2);
  r.consumePendingRuntimeSteersForSession('shared',16,a);
  const { applyChatSteer }: typeof import('./routes/chat/steer') = require('./routes/chat/steer');
  const send = (streamOwner?: string, expectedRuntimeId?: string, clientSteerId?: string) => applyChatSteer(
    { sessionId: 'shared', message: 'reply exactly once', expectedRuntimeId, clientSteerId },
    () => streamOwner ? { active: true, runtimeId: streamOwner, streamId: 'fixture', nextSeq: 1, events: [] } as any : null,
    { explicitForegroundUser: true, notifyWaiters: false });
  assert.equal(send().status, 409, 'do not guess between competing runs');
  assert.equal(send(a,b).status, 409, 'a stale client target cannot steer a different active stream');
  assert.equal(send(a,undefined,'retry-id').status, 200);
  assert.equal(send(a,undefined,'retry-id').body.alreadyAccepted, true);
  assert.deepEqual(r.consumePendingRuntimeSteersForSession('shared',16,b), []);
  assert.deepEqual(r.consumePendingRuntimeSteersForSession('shared',16,a).map(s => s.message), ['reply exactly once']);
  for (const id of [a,b,c]) r.finishLiveRuntime(id);
  console.log('PASS foreground wake: provenance, same-session runtime isolation, ordered repeats, no lost wakeup, unsubscribe');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
