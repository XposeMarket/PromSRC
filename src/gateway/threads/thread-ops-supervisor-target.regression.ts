import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A hidden supervisor is bound to one supervision. status/read on its own chat
// was refused unless it repeated supervision_id, so it could not check the work.

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-supervisor-target-'));
process.env.PROMETHEUS_DATA_DIR = tempRoot;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(tempRoot, 'workspace');

async function main(): Promise<void> {
  try {
    const sessionApi = await import('../session');
    const { createThreadSupervision, pauseThreadSupervision } = await import('./thread-supervision');
    const threadOps = await import('./thread-ops');
    for (const id of ['sup_target', 'sup_other']) {
      sessionApi.addMessage(id, { role: 'user', content: `hello from ${id}`, timestamp: 1_765_000_000_000 } as any);
      sessionApi.flushSession(id);
    }
    const supervision = createThreadSupervision({ ownerSessionId: 'sup_owner', targetSessionId: 'sup_target', objective: 'finish' });
    const other = createThreadSupervision({ ownerSessionId: 'sup_owner', targetSessionId: 'sup_other', objective: 'finish' });
    const run = (args: Record<string, unknown>) => threadOps.executePrometheusThreadOps('hidden_supervisor', args, {
      ownerSessionIdOverride: 'sup_owner', supervisionIdOverride: supervision.id,
    });

    for (const action of ['status', 'read']) {
      const own = await run({ action, session_id: 'sup_target' });
      assert.equal(own.session.id, 'sup_target', `${action} works on the supervised chat without supervision_id`);
      await assert.rejects(run({ action, session_id: 'sup_other' }), /only target its own managed thread/, 'another chat is refused');
      await assert.rejects(run({ action, session_id: 'sup_other', supervision_id: other.id }), /only target its own managed thread/, 'another supervision is refused');
    }
    // Messaging still needs the id, also once the supervision is paused and the later check no longer applies.
    let turns = 0;
    const message = (action: string) => threadOps.executePrometheusThreadOps('hidden_supervisor', { action, session_id: 'sup_target', message: 'go on', wait: true }, {
      ownerSessionIdOverride: 'sup_owner', supervisionIdOverride: supervision.id, runInteractiveTurn: async () => { turns += 1; return {}; },
    } as any);
    for (const paused of [false, true]) {
      if (paused) pauseThreadSupervision(supervision.id, 'test');
      for (const action of ['send', 'chat', 'steer']) await assert.rejects(message(action), /only target its own managed thread/, `${action} without the id is refused`);
    }
    assert.equal(turns, 0, 'no turn was started');
    console.log('PASS a supervisor reads its own chat without repeating the supervision id');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
