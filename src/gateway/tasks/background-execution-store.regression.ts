import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A transient Windows sharing violation on the snapshot rename must not fail the worker.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-exec-store-'));
for (const k of ['PROMETHEUS_APP_DATA_DIR', 'PROMETHEUS_DATA_DIR', 'PROMETHEUS_WORKSPACE_DIR', 'APPDATA', 'USERPROFILE', 'HOME']) process.env[k] = root;
process.env.PROMETHEUS_CONFIG_PATH = path.join(root, 'config.json');
const cfg = require('../../config/config').getConfig();
cfg.getConfigDir = cfg.getWorkspacePath = () => root;
const store = require('./background-execution-store');

const dir = path.join(root, 'background-executions');
const row = (id: string) => ({
  id, state: 'in_progress', startedAt: 1, timeoutMs: 1000, joinPolicy: 'wait_all', prompt: 'p',
  toolCategories: [], outstandingTools: [], workDir: root,
});
const realRename = fs.renameSync;
const failRename = (code: string, times: number) => {
  let calls = 0;
  (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    calls++;
    if (calls <= times) throw Object.assign(new Error(`${code}: rename`), { code, syscall: 'rename', dest: to });
    return realRename(from, to);
  };
  return () => calls;
};
const temps = () => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));

async function main() {
try {
  // 1. Transient EPERM/EBUSY/EACCES: retried, snapshot saved, no temp left behind.
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    const id = `bg_retry-${code.toLowerCase()}`;
    const calls = failRename(code, 3);
    store.saveBackgroundExecution(row(id));
    assert.equal(calls(), 4, `${code} should be retried until the rename succeeds`);
    assert.equal(store.readBackgroundExecution(id)?.record.id, id);
  }
  assert.deepEqual(temps(), []);

  // 2. Non-transient error: thrown immediately, no retry.
  {
    const calls = failRename('ENOENT', 1);
    assert.throws(() => store.saveBackgroundExecution(row('bg_hard')), /ENOENT/);
    assert.equal(calls(), 1);
  }

  // 3. A lock that never clears still fails with the original error, bounded, and cleans the temp file.
  {
    const calls = failRename('EPERM', 1000);
    assert.throws(() => store.saveBackgroundExecution(row('bg_stuck')), /EPERM/);
    assert.equal(calls(), 8);
    assert.deepEqual(temps(), []);
  }
  (fs as any).renameSync = realRename;
  const current = row('bg_terminal');
  store.saveBackgroundExecution(current);
  current.state = 'completed';
  const save = () => store.saveBackgroundExecution(current);
  const attempts = failRename('EPERM', 8);
  const realRead = fs.readFileSync;
  let lockedRead = true;
  try {
    (fs as any).readFileSync = (...args: any[]) => {
      if (lockedRead && String(args[0]).endsWith('bg_terminal.json')) {
        lockedRead = false;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return (realRead as any)(...args);
    };
    assert.equal(await store.persistWorkerOutcome(current, () => true, save), true);
    assert.equal(lockedRead, false);
  } finally { (fs as any).readFileSync = realRead; }
  assert.equal(attempts(), 9);
  assert.equal(store.readBackgroundExecution(current.id).record.state, 'completed');
  const interrupted = failRename('EBUSY', 8);
  const pending = store.persistWorkerOutcome(current, () => true, save);
  current.state = 'failed';
  assert.equal(await pending, false, 'do not overwrite a changed worker after backoff');
  assert.equal(interrupted(), 8);
  const deleted = failRename('EBUSY', 8);
  const late = store.persistWorkerOutcome(current, () => true, save);
  store.deleteBackgroundExecution(current.id);
  assert.equal(await late, false, 'a vanished checkpoint is not ours to recreate');
  assert.equal(deleted(), 8);
  assert.equal(store.readBackgroundExecution(current.id), null);
  assert.deepEqual(temps(), []);
} finally {
  (fs as any).renameSync = realRename;
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('background-execution-store regression: ok');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
