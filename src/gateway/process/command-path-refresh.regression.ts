// A command needs the saved Windows PATH (tools installed since boot), but reading it must not stop the gateway.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProcessRunStore } from './store';
import { ProcessSupervisor } from './supervisor';
import { disposeWarmPowerShell } from './warm-powershell';

const registry = (value: string) => `\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    ${value}\r\n\r\n`;

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-command-path-'));
  const now = Date.now;
  try {
    const sup = new ProcessSupervisor(new ProcessRunStore(path.join(root, 'runs')));
    if (process.platform === 'win32') {
      const childProcess = require('node:child_process');
      const { execSync } = childProcess;
      let blocking = 0;
      childProcess.execSync = (command: string, ...rest: unknown[]) => { if (/reg query/i.test(command)) blocking++; return execSync(command, ...rest); };
      const first = await sup.spawn({ command: 'node --version', cwd: root, timeoutMs: 20_000 });
      assert.equal((await first.wait()).exitCode, 0);
      childProcess.execSync = execSync;
      assert.equal(blocking, 0, 'the registry was read on the main thread before a command');
    }

    const { commandPathHooks, lastKnownWindowsCommandPath, refreshWindowsCommandPath }: typeof import('./windows-command-path') = require('./windows-command-path');
    let clock = now() + 120_000;
    Date.now = () => clock;
    process.env.PROM_PATH_TEST = root;
    let calls = 0;
    let answer: (key: string) => Promise<string> = async (key) => registry(key.startsWith('HKLM') ? '%PROM_PATH_TEST%\\machine' : 'C:\\user-tools');
    commandPathHooks.query = (key) => { calls++; return answer(key); };

    const shared = refreshWindowsCommandPath();
    assert.ok(shared, 'an old value is refreshed');
    assert.equal(refreshWindowsCommandPath(), shared, 'commands that start together share one refresh');
    await shared;
    assert.equal(calls, 2);
    assert.equal(lastKnownWindowsCommandPath(), `${root}\\machine;C:\\user-tools`);
    assert.equal(refreshWindowsCommandPath(), null, 'a recent value is not read again');

    clock += 61_000;
    answer = async (key) => { if (key.startsWith('HKLM')) throw new Error('timed out'); return registry('C:\\user-tools;C:\\new-tool'); };
    await refreshWindowsCommandPath();
    assert.equal(lastKnownWindowsCommandPath(), `${root}\\machine;C:\\user-tools;C:\\new-tool`, 'a failed read lost the known entries');

    if (process.platform === 'win32') {
      // End to end: a tool installed since the last read is found by the next command.
      const bin = path.join(root, 'just-installed');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'prom-new-tool.cmd'), '@echo found it\r\n');
      clock += 61_000;
      answer = async () => registry(bin);
      const run = await sup.spawn({ command: 'prom-new-tool | Select-Object -First 1', cwd: root, timeoutMs: 30_000 });
      const result = await run.wait();
      assert.equal(result.stdout, 'found it', result.stderr);
    }
    console.log('PASS: the saved PATH is read off the main thread, shared, kept on failure and used by the next command');
  } finally {
    Date.now = now;
    disposeWarmPowerShell();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
