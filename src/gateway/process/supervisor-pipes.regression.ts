import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProcessRunStore } from './store';
import { ProcessSupervisor } from './supervisor';

async function main() {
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
