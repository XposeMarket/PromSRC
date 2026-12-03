import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProcessRunStore } from './store';
import { ProcessSupervisor } from './supervisor';

async function main() {
  // A leaked workspace tracker keeps its worker referenced; fail instead of hanging.
  setTimeout(() => { console.error('process did not exit: leaked workspace tracker or child'); process.exit(1); }, 60_000).unref();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-process-pipes-'));
  try {
    const supervisor = new ProcessSupervisor(new ProcessRunStore(path.join(root, 'runs')));
    fs.writeFileSync(path.join(root, 'echo.cjs'), 'process.stdin.pipe(process.stdout);');
    for (const input of ['', 'hello']) {
      const run = await supervisor.spawn({ command: 'node echo.cjs', cwd: root, input, timeoutMs: 10000 });
      const exit = await run.wait();
      assert.equal(exit.reason, 'exit', 'one-shot stdin must always reach EOF');
      assert.equal(exit.stdout, input);
    }
    const interactive = await supervisor.spawn({ command: 'node echo.cjs', cwd: root, stdinMode: 'pipe', timeoutMs: 10000 });
    assert.equal(interactive.write('interactive'), true);
    assert.equal(interactive.closeStdin(), true);
    assert.equal(interactive.write('after EOF'), false);
    assert.equal((await interactive.wait()).stdout, 'interactive');

    fs.writeFileSync(path.join(root, 'split.cjs'), `
      const bytes = Buffer.from([0xf0, 0x9f, 0x98, 0x80]);
      for (const stream of [process.stdout, process.stderr]) stream.write(bytes.subarray(0, 2));
      setTimeout(() => {
        for (const stream of [process.stdout, process.stderr]) stream.write(bytes.subarray(2));
      }, 150);
    `);
    const run = await supervisor.spawn({ command: 'node split.cjs', cwd: root, timeoutMs: 10000 });
    const exit = await run.wait();
    assert.equal(exit.stdout, '\u{1F600}');
    assert.equal(exit.stderr, '\u{1F600}');
    assert.equal(run.record.stdoutBytes, 4);
    assert.equal(run.record.stderrBytes, 4);

    // Stop pressed while the workspace baseline is still pending: the child
    // must never start, and the run record must not stay starting/running.
    fs.writeFileSync(path.join(root, 'marker.cjs'), `require('fs').writeFileSync(process.argv[2], 'ran');`);
    for (const native of [false, true]) {
      const marker = path.join(root, `marker-${native}.txt`);
      const controller = new AbortController();
      const token = { aborted: false, ...(native ? { signal: controller.signal } : {}) };
      const pending = supervisor.spawn({
        command: `node marker.cjs marker-${native}.txt`, cwd: root, workspacePath: root,
        trackWorkspaceChanges: true, timeoutMs: 10000, sessionId: 'cancel-before-launch', cancellation: token,
      });
      // spawn() is now suspended on the baseline worker; abort, then let it release.
      if (native) controller.abort(); else token.aborted = true;
      await assert.rejects(pending, /cancelled before launch/);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(fs.existsSync(marker), false, 'a cancelled command must not launch after its baseline');
      const records = supervisor.listForSession('cancel-before-launch', 50).filter((r) => r.command.endsWith(`marker-${native}.txt`));
      assert.equal(records.length, 1);
      assert.equal(records[0].state, 'exited');
      assert.equal(records[0].terminationReason, 'manual_cancel');
    }
    // Already-launched runs ignore a later cancellation (observation-only).
    const token = { aborted: false };
    const launched = await supervisor.spawn({ command: 'node marker.cjs launched.txt', cwd: root, workspacePath: root, trackWorkspaceChanges: true, timeoutMs: 10000, cancellation: token });
    token.aborted = true;
    assert.equal((await launched.wait()).reason, 'exit');
    assert.equal(fs.readFileSync(path.join(root, 'launched.txt'), 'utf8'), 'ran');
  } finally {
    // Best effort: a still-running child must not mask the real assertion.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
