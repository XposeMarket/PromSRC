import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-detached-continuity-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');

async function main(): Promise<void> {
  try {
    const { readDurableDetachedTurns, saveDurableDetachedTurn, removeDurableDetachedTurn } = require('./detached-turn-continuity') as typeof import('./detached-turn-continuity');
    const turn = { ownerSessionId: 'owner', targetSessionId: 'peer', prompt: 'Perform requested work', queuedAt: Date.now(), steers: [], notifyOnComplete: true, notifyOnFailure: true };
    saveDurableDetachedTurn(turn);
    assert.deepEqual(readDurableDetachedTurns(), [turn], 'accepted queued turn survives a fresh disk read');
    saveDurableDetachedTurn({ ...turn, steers: ['Correction before start'] });
    assert.deepEqual(readDurableDetachedTurns()[0]?.steers, ['Correction before start'], 'pre-start correction is durable');
    removeDurableDetachedTurn(turn.targetSessionId, turn.queuedAt - 1);
    assert.equal(readDurableDetachedTurns().length, 1, 'an older completion cannot erase a newer queued turn');
    removeDurableDetachedTurn(turn.targetSessionId, turn.queuedAt);
    assert.deepEqual(readDurableDetachedTurns(), [], 'settled or cancelled turn is acknowledged');

    const peerOps = require('./thread-ops') as typeof import('./thread-ops');
    const wake = require('../session-wake') as typeof import('../session-wake');
    const session = require('../session') as typeof import('../session');
    const { listLiveRuntimes } = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
    const wakes: { id: string; message: string }[] = [];
    wake.initSessionWake({
      notify: () => undefined,
      runInteractiveTurn: async (message, id): Promise<any> => { wakes.push({ id, message }); return { text: 'ok' }; },
    });
    const launched: string[] = [];
    const settled: string[] = [];
    const deps = {
      broadcastWS: (event: any) => {
        if (event.type === 'managed_thread_turn_complete' || event.type === 'managed_thread_update') {
          settled.push(event.status || event.error || 'complete');
        }
      },
      runInteractiveTurn: async (prompt: string, id: string, _send: unknown, _pins: unknown, abort: any) => {
        launched.push(id);
        if (prompt === 'reject') throw new Error('rejected');
        if (prompt === 'aborted') abort.aborted = true;
        if (prompt === 'failure') return { text: 'failed', terminalFailure: true };
        return { text: `Completed ${prompt}` };
      },
    };
    const waitForSettled = async (count: number) => {
      const deadline = Date.now() + 5000;
      while (settled.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(settled.length, count, 'detached turn settled exactly once');
    };
    saveDurableDetachedTurn({ ...turn, targetSessionId: 'peer-one', prompt: 'legacy' });
    saveDurableDetachedTurn({ ...turn, targetSessionId: 'peer-two', prompt: 'recovered', notifyOrigin: true });
    assert.equal(peerOps.resumeDurableDetachedTurns(deps), 2, 'startup drains both queued peer sessions');
    await waitForSettled(2);
    assert.deepEqual(launched.sort(), ['peer-one', 'peer-two']);
    assert.deepEqual(readDurableDetachedTurns(), [], 'registered peer turns hand off their queue receipts');
    assert.equal(listLiveRuntimes().filter(item => item.kind === 'main_chat').length, 0);
    assert.deepEqual(wakes.map(w => w.id), ['owner'], 'legacy receipts never opt in');
    assert.match(wakes[0].message, /Completed recovered/);
    wakes.length = 0;

    session.touchSession('peer', { channel: 'web', title: 'Shared peer' });
    session.flushSession('peer');
    const op = (owner: string, action: string, message: string, options = {}) =>
      peerOps.executePrometheusThreadOps(owner, { action, session_id: 'peer', message, ...options }, deps);
    await op('old', 'send', 'cancel me');
    assert.equal((await op('old', 'interrupt', 'stop')).stopped, true);
    await waitForSettled(3);
    assert.equal(settled.at(-1), 'cancelled_before_start');
    assert.equal(launched.length, 2);
    for (const message of ['reject', 'failure', 'aborted']) {
      const count = settled.length;
      await op('old', 'send', message);
      await waitForSettled(count + 1);
    }
    assert.equal(settled[3], 'rejected');
    await op('other', 'send', 'private', { notify_origin: false });
    await waitForSettled(7);
    assert.equal((await op('other', 'chat', 'inline', { wait: true })).completed, true);
    assert.equal(wakes.length, 0, 'no callback leaks from a stopped or failed turn into a silent or inline send');
    await op('new', 'send', 'eligible');
    await op('new', 'steer', 'apply correction');
    assert.equal(readDurableDetachedTurns()[0]?.notifyOrigin, true);
    await waitForSettled(8);
    assert.deepEqual(wakes.map(w => w.id), ['new']);
    assert.match(wakes[0].message, /eligible[\s\S]*apply correction/);
    assert.deepEqual(readDurableDetachedTurns(), []);
    wake.resetSessionWakeForTests();
    session.flushSession('peer');
    console.log('detached turn continuity regression passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
