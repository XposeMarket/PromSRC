import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProcessRunStore } from './store';
import { ProcessSupervisor } from './supervisor';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-process-timeout-'));
  try {
    const childScript = path.join(root, 'child.cjs');
    const parentScript = path.join(root, 'parent.cjs');
    fs.writeFileSync(childScript, 'setTimeout(() => {}, 8000);\n');
    fs.writeFileSync(parentScript, `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(childScript)}], {
  detached: true, cwd: ${JSON.stringify(os.tmpdir())},
  stdio: ['ignore', process.stdout, process.stderr], windowsHide: true,
});
child.unref();
`);
    const supervisor = new ProcessSupervisor(new ProcessRunStore(path.join(root, 'runs')));
    const started = Date.now();
    const run = await supervisor.spawn({
      command: `node "${parentScript}"`,
      cwd: root,
      mode: 'foreground',
      timeoutMs: 700,
    });
    const exit = await run.wait();
    assert.equal(exit.reason, 'overall_timeout');
    assert.ok(Date.now() - started < 5_500,
      'a timed-out shell must settle even when a detached child holds its output pipes open');
    assert.equal(supervisor.get(run.runId)?.state, 'exited');
    // The launcher exits at once; the server it left behind keeps the pipes open and keeps printing later.
    const serverScript = path.join(root, 'server.cjs');
    const launcherScript = path.join(root, 'launcher.cjs');
    const survived = path.join(root, 'survived.txt');
    const serverSource = `setTimeout(() => process.stdout.write('late line\\n'), 700);
setTimeout(() => process.stdout.write('after settle\\n'), 5000);
setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(survived)}, 'ok'), 5500);
`;
    fs.writeFileSync(serverScript, serverSource);
    fs.writeFileSync(launcherScript, fs.readFileSync(parentScript, 'utf8')
      .replace(JSON.stringify(childScript), JSON.stringify(serverScript)) + "console.log('server healthy');\n");
    const launch = { command: `node "${launcherScript}"`, cwd: root, timeoutMs: 20_000 };
    const launchedAt = Date.now();
    const launched = await supervisor.spawn({ ...launch, mode: 'foreground' });
    const launchExit = await launched.wait();
    assert.equal(launchExit.reason, 'exit', 'a command that exited is finished, not timed out');
    assert.equal(launchExit.exitCode, 0);
    assert.equal(launchExit.timedOut, false);
    assert.match(launchExit.stdout, /server healthy[\s\S]*late line/, 'output just after exit is still captured');
    assert.ok(Date.now() - launchedAt < 5_000, 'it settles without waiting for the server');
    while (!fs.existsSync(survived) && Date.now() - launchedAt < 15_000) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(fs.existsSync(survived), 'the server outlives the run: printing afterwards does not break its pipe');
    assert.doesNotMatch(String(supervisor.get(launched.runId)?.outputPreview), /after settle/, 'a finished run stays unchanged');

    // A consumer that blocks longer than the quiet window must not lose the lines queued behind it.
    fs.writeFileSync(serverScript, [['first', 500], ['next', 1600], ['tail', 3100]]
      .map(([text, at]) => `setTimeout(() => process.stdout.write('${text}\\n'), ${at});`).join('\n'));
    let blocks = 0;
    const slow = await supervisor.spawn({
      ...launch,
      mode: 'foreground',
      onStdoutChunk: (text) => {
        if (!/first|next/.test(text) || blocks++ >= 2) return;
        const until = Date.now() + 2_100;
        while (Date.now() < until) { /* synchronous consumer */ }
      },
    });
    const slowExit = await slow.wait();
    assert.match(slowExit.stdout, /first\s+next\s+tail/, 'every line is captured behind a slow consumer');
    assert.equal(slowExit.reason, 'exit');
    assert.equal(slowExit.timedOut, false);

    fs.writeFileSync(serverScript, serverSource);
    fs.rmSync(survived);
    const supervised = await supervisor.spawn({ ...launch, mode: 'background' });
    let unsubscribe = () => {};
    const earlyCode = await new Promise<number | null>((resolve, reject) => {
      unsubscribe = supervisor.observeCommand(supervised.runId, value => {
        if (value && 'launcher' in value) resolve(value.launcher.code);
        else reject(new Error('Expected launcher exit before pipe closure'));
      }, reject);
    }).finally(() => unsubscribe());
    assert.equal(earlyCode, 0);
    assert.equal(supervisor.get(supervised.runId)?.state, 'running');
    let repeated = false;
    supervisor.observeCommand(supervised.runId, value => { repeated = !!value && 'launcher' in value; }, error => { throw error; })();
    assert.ok(repeated, 'a later wait sees the launcher exit immediately');
    const supervisedExit = await supervised.wait();
    assert.match(supervisedExit.stdout, /after settle/, 'a supervised run still follows the server until it ends');
    assert.equal(supervisedExit.reason, 'exit');

    const outputScript = path.join(root, 'output.cjs');
    fs.writeFileSync(outputScript, 'process.stdout.write("first\\n"); setTimeout(() => process.stderr.write("second\\n"), 80);\n');
    const liveOutput: string[] = [];
    const outputRun = await supervisor.spawn({
      command: `node "${outputScript}"`,
      cwd: root,
      mode: 'foreground',
      onOutput: (event) => liveOutput.push(event.chunk),
    });
    const outputExit = await outputRun.wait();
    assert.equal(outputExit.exitCode, 0);
    assert.match(liveOutput.join(''), /first\n[\s\S]*second\n/, 'live output callback receives both streams before process exit');
    console.log('process supervisor timeout regression passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
