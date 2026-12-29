// Timers, watches and thread supervisions are polled every few seconds. An
// unchanged store file must not be read again, and any change must be seen.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-polled-rows-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
process.exitCode = 1;

async function main(): Promise<void> {
  const { getConfig } = await import('../config/config');
  const timers = await import('./timers/timer-store');
  const watches = await import('./internal-watch/internal-watch-store');
  const supervision = await import('./threads/thread-supervision');
  const { PolledRows } = await import('./polled-rows');
  const configDir = getConfig().getConfigDir();
  const files = {
    timers: path.join(configDir, 'timers', 'timers.json'),
    watches: path.join(configDir, 'internal-watch', 'watches.json'),
    supervisions: path.join(configDir, 'thread-supervisions.json'),
  };
  const put = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.t`, JSON.stringify(value)); fs.renameSync(`${file}.t`, file);
  };
  const reads: Record<string, number> = {};
  const realRead = fs.readFileSync;
  (fs as any).readFileSync = (file: any, ...rest: any[]) => {
    const name = Object.entries(files).find(([, p]) => path.resolve(String(file)) === path.resolve(p))?.[0];
    if (name) reads[name] = (reads[name] || 0) + 1;
    return (realRead as any)(file, ...rest);
  };
  const readsDuring = (name: string, fn: () => void) => { reads[name] = 0; fn(); return reads[name]; };
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  const poll = (fn: () => unknown) => () => { for (let i = 0; i < 10; i++) fn(); };

  try {
    // Missing files are simply empty, and a file that appears later is seen.
    assert.deepEqual(timers.getDueMainChatTimers(), []);
    assert.deepEqual(watches.getActiveInternalWatches(), []);
    assert.deepEqual(supervision.listThreadSupervisions({ status: 'active' }), []);

    // Timers: time passing makes a timer due without the file changing.
    const timer = (id: string, status: string, dueAt: string, extra = {}) => ({ id, sessionId: 's1', instruction: id, status, dueAt, createdAt: iso(-1000), updatedAt: iso(-1000), ...extra });
    put(files.timers, { timers: [timer('done', 'completed', iso(-5000)), timer('soon', 'pending', iso(60_000))] });
    assert.equal(readsDuring('timers', poll(() => { timers.getDueMainChatTimers(); timers.listMainChatTimers(); })), 1);
    assert.deepEqual(timers.getDueMainChatTimers(new Date(Date.now() + 61_000)).map((t) => t.id), ['soon']);
    assert.deepEqual(timers.listMainChatTimers({ includeDone: true }).map((t) => t.id), ['done', 'soon']);
    timers.getDueMainChatTimers(new Date(Date.now() + 61_000))[0].status = 'completed';
    assert.equal(timers.listMainChatTimers()[0].status, 'pending', 'callers cannot change what later polls see');
    assert.ok(timers.cancelMainChatTimer('soon'));
    assert.deepEqual(timers.listMainChatTimers(), [], 'our own change is seen');
    // A running timer owned by a live process may need recovery later: always re-read.
    put(files.timers, { timers: [timer('busy', 'running', iso(-5000), { firedAt: iso(-1000), ownerPid: process.ppid, ownerStartedAt: iso(-9000) })] });
    assert.equal(readsDuring('timers', poll(() => timers.getDueMainChatTimers())), 10);

    // Watches: finished rows only, then another process adds an active one.
    const watch = (id: string, status: string) => ({ id, status, origin: { sessionId: 's1' }, target: { type: 'file', config: {} }, expiresAt: iso(60_000), onMatch: 'x' });
    put(files.watches, { watches: [watch('old', 'matched')] });
    assert.equal(readsDuring('watches', poll(() => { watches.getActiveInternalWatches(); watches.listInternalWatches(); })), 1);
    put(files.watches, { watches: [watch('old', 'matched'), watch('new', 'active')] });
    assert.deepEqual(watches.getActiveInternalWatches().map((w) => w.id), ['new']);
    assert.equal(watches.listInternalWatches({ includeDone: true }).length, 2);
    watches.cancelInternalWatch('new');
    assert.deepEqual(watches.getActiveInternalWatches(), []);

    // Supervisions: each status has its own rows.
    const sup = (id: string, status: string) => ({ id, status, ownerSessionId: 'o', targetSessionId: `t_${id}`, createdAt: 1, updatedAt: 1 });
    put(files.supervisions, { version: 1, records: [sup('a', 'active'), sup('b', 'blocked'), sup('c', 'complete')] });
    assert.equal(readsDuring('supervisions', poll(() => supervision.listThreadSupervisions({ status: 'active', includeTerminal: false }))), 1);
    assert.deepEqual(supervision.listThreadSupervisions({ status: 'blocked' }).map((r) => r.id), ['b']);
    assert.equal(supervision.listThreadSupervisions({}).length, 3);
    put(files.supervisions, { version: 1, records: [sup('b', 'active')] });
    assert.deepEqual(supervision.listThreadSupervisions({ status: 'active' }).map((r) => r.id), ['b']);

    // A failed read is not remembered as an empty store, and neither is a
    // result whose file changed while it was being read.
    const rows = new PolledRows<number>();
    const probe = path.join(root, 'probe.json');
    fs.writeFileSync(probe, '1');
    assert.throws(() => rows.read(probe, 'k', () => { throw new Error('EBUSY'); }));
    assert.deepEqual(rows.read(probe, 'k', () => { fs.writeFileSync(probe, '22'); return [1]; }), [1]);
    assert.deepEqual(rows.read(probe, 'k', () => [2]), [2]);
    assert.deepEqual(rows.read(probe, 'k', () => [3]), [2]);
  } finally {
    (fs as any).readFileSync = realRead;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('polled rows regression passed');
  process.exitCode = 0;
}

main().catch((error) => { console.error(error); process.exit(1); });
