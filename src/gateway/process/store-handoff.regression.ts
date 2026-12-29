import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { classifyCommandTermination } from './command-outcome';
import { ProcessRunStore } from './store';
import { ProcessSupervisor } from './supervisor';

async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'process-handoff-'));
  try {
    const store = new ProcessRunStore(root);
    const owner = new ProcessSupervisor(store);
    await owner.ready();
    fs.writeFileSync(path.join(root,'held.cjs'),'process.stdin.pipe(process.stdout)');
    const run = await owner.spawn({command:'node held.cjs',sessionId:'session-a',cwd:root,stdinMode:'pipe',timeoutMs:15000});
    const id = run.record.runId;
    try {
      store.writeRecord({...run.record,runId:'abandoned',startedAt:new Date(0).toISOString(),ownerGeneration:{id:crypto.randomUUID(),pid:2147483646,start:1}});
      await new Promise(r=>setTimeout(r,40));
      for (let i = 0; i < 505; i++) store.writeRecord({ ...run.record, runId: `newer${i}`, sessionId: 'other', state: 'exited', startedAt: new Date(Date.now() + i).toISOString() });
      // Same OS process in this test, but a separate gateway generation.
      const replacement = new ProcessSupervisor(new ProcessRunStore(root), { generation: { ...run.record.ownerGeneration!, id: crypto.randomUUID() }, discoveryMs: 50 });
      await replacement.ready();
      assert.equal(replacement.get('abandoned')?.terminationReason,'gateway_exit');
      const interrupted = classifyCommandTermination({ code: null, reason: replacement.get('abandoned')?.terminationReason });
      assert.equal(interrupted.ok, false);
      assert.match(interrupted.label, /INTERRUPTED.*restarted/, 'a command cut off by a restart is not a launch failure');
      assert.equal(classifyCommandTermination({ code: null, reason: 'spawn_error' }).label, 'SPAWN ERROR');
      assert.equal(replacement.get(id)?.state,'running','live command misclassified');
      assert.ok(run.write('handoff OK'));run.closeStdin();
      assert.equal((await run.wait()).stdout,'handoff OK');
      assert.equal((await replacement.wait(id))?.exitCode, 0, 'wait must refresh even outside the newest 500');
      assert.equal(replacement.get(id)?.state,'exited');
      assert.equal(replacement.listForSession('session-a').find(r=>r.runId===id)?.exitCode,0);
      assert.equal(replacement.listForSession('session-b').length,0);
      console.log('PASS live command across supervisors, abandoned recovery and session isolation');
    } finally { if(run.record.state==='running')run.closeStdin();await run.wait(); }
  } finally {fs.rmSync(root,{recursive:true,force:true});}
}
void check().catch(e=>{console.error(e);process.exitCode=1;});
