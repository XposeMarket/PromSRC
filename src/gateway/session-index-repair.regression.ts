import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Regression for the Nov 17 2026 boot stall: one stale index row (a
// single-message chat whose 60-char preview equals its 60-char title) used to
// trigger a synchronous rebuild of EVERY transcript on the first sidebar list
// request after boot. On a ~2 GB corpus that blocked the event loop ~25 s, the
// supervisor health probe timed out and every page loaded empty.

function writeSession(dir: string, id: string, data: Record<string, unknown>, mtimeMs?: number): void {
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ id, ...data }));
  if (mtimeMs !== undefined) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-index-repair-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  const sessionDir = path.join(root, '.prometheus', 'sessions');
  fs.mkdirSync(sessionDir, { recursive: true });

  try {
    const now = Date.now();
    const indexTime = now - 60_000;
    const longText = 'Pls fix these formatting issues on the approval cards in the task page and chat overlay too';
    const assistant = {
      role: 'assistant',
      content: 'Fixed.',
      timestamp: now - 1_000,
      turnProviderUsage: { lastCall: { provider: 'anthropic', model: 'claude-opus-5-5' } },
    };

    // Healthy row: indexed and current.
    writeSession(sessionDir, 'web_healthy', {
      channel: 'web', createdAt: now - 10_000, lastActiveAt: now - 1_000,
      history: [{ role: 'user', content: 'hello there', timestamp: now - 2_000 }, assistant],
    }, indexTime - 5_000);
    // Genuinely stale row (old lastModel derivation version) -> repaired in the background.
    writeSession(sessionDir, 'web_stale', {
      channel: 'web', createdAt: now - 20_000, lastActiveAt: now - 5_000,
      history: [{ role: 'user', content: 'stale chat', timestamp: now - 5_000 }, assistant],
    }, indexTime - 5_000);
    // One-message chat whose truncated preview equals its title, current version.
    // This is the row that forced a full rebuild every boot. It must NOT be
    // treated as stale: its transcript deliberately differs, so any re-read
    // would change the indexed title.
    writeSession(sessionDir, 'web_one_msg', {
      channel: 'web', createdAt: now - 25_000, lastActiveAt: now - 6_000, title: 'TRANSCRIPT TITLE',
      history: [{ role: 'user', content: longText, timestamp: now - 6_000 }],
    }, indexTime - 5_000);
    // Unindexed and OLDER than the index (e.g. an empty chat): must not be read or added,
    // proving no corpus-wide rebuild ran.
    writeSession(sessionDir, 'web_old_unindexed', {
      channel: 'web', createdAt: now - 30_000, lastActiveAt: now - 30_000,
      history: [{ role: 'user', content: 'old orphan', timestamp: now - 30_000 }, assistant],
    }, indexTime - 10_000);
    // Newer than the index but a link out of the store: never followed.
    if (process.platform !== 'win32') {
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      writeSession(outside, 'web_link', { channel: 'web', createdAt: now, lastActiveAt: now, history: [{ role: 'user', content: 'elsewhere', timestamp: now }, assistant] });
      fs.symlinkSync(path.join(outside, 'web_link.json'), path.join(sessionDir, 'web_link.json'));
    }
    // Unindexed and NEWER than the index: a crash between the transcript and
    // index renames. Background reconcile must re-add it.
    writeSession(sessionDir, 'web_crash_orphan', {
      channel: 'web', createdAt: now - 2_000, lastActiveAt: now - 2_000,
      history: [{ role: 'user', channel: 'telegram', content: 'saved right before a crash', timestamp: now - 2_000 }, assistant],
    }, now);

    const indexRow = (id: string, extra: Record<string, unknown>) => ({
      id, channel: 'web', createdAt: now - 10_000, lastActiveAt: now - 1_000, lastMessageAt: now - 1_000,
      resumeChannel: null, lastModelVersion: 2, lastModel: { providerId: 'anthropic', model: 'claude-opus-5-5' }, ...extra,
    });
    const indexPath = path.join(sessionDir, '_index.json');
    fs.writeFileSync(indexPath, JSON.stringify({
      updatedAt: indexTime,
      summaries: {
        web_healthy: indexRow('web_healthy', { snooze: { at: indexTime, until: null, ackKey: 'q:old' }, messageCount: 2, title: 'hello there', preview: 'Fixed.' }),
        web_stale: indexRow('web_stale', { messageCount: 2, title: 'stale chat', preview: 'Fixed.', lastModelVersion: 1 }),
        web_one_msg: indexRow('web_one_msg', { messageCount: 1, title: longText.slice(0, 60), preview: longText }),
      },
    }));
    fs.utimesSync(indexPath, indexTime / 1000, indexTime / 1000);

    const sessionApi = await import('./session');

    const started = Date.now();
    const first = sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 50, offset: 0 });
    assert.deepEqual(first.sessions.find(s => s.id === 'web_healthy')?.snooze, { at: indexTime, until: null, ackKey: 'q:old' }, 'boot recovers snooze from the persisted index');
    assert.deepEqual(
      first.sessions.map((s) => s.id).sort(),
      ['web_healthy', 'web_one_msg', 'web_stale'],
      'first list is served straight from the index, no synchronous corpus rebuild',
    );
    assert.ok(Date.now() - started < 2_000, 'first list returns promptly');

    // A live save lands while the background reconcile is running. The final
    // index must contain both the live row and the repaired rows.
    sessionApi.addMessage('web_live', { role: 'user', content: 'typed during boot', timestamp: Date.now() });
    await sessionApi.waitForSessionIndexRepair();
    await sessionApi.flushPendingSessionWrites();

    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    assert.equal(index.summaries.web_stale.lastModelVersion, 2, 'stale row was rehydrated from its transcript');
    assert.equal(index.summaries.web_one_msg.title, longText.slice(0, 60), 'one-message preview==title row is not re-read');
    assert.equal(index.summaries.web_healthy.title, 'hello there', 'healthy rows are left as-is');
    assert.equal(index.summaries.web_old_unindexed, undefined, 'older unindexed transcripts are not scanned in');
    assert.equal(index.summaries.web_link, undefined, 'a link out of the store is not followed');
    assert.equal(index.summaries.web_crash_orphan?.resumeChannel, 'telegram', 'recovered row indexes its picker channel');
    assert.ok(index.summaries.web_crash_orphan, 'transcript newer than the index is recovered into it');
    assert.ok(index.summaries.web_live, 'a live save during reconcile is not lost');

    // Once per process: a newer unindexed transcript appearing AFTER the first
    // reconcile must not be picked up by later list calls (no second pass).
    writeSession(sessionDir, 'web_late_orphan', {
      channel: 'web', createdAt: Date.now(), lastActiveAt: Date.now(),
      history: [{ role: 'user', content: 'appeared after reconcile', timestamp: Date.now() }, assistant],
    }, Date.now() + 60_000);
    sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 50, offset: 0 });
    await sessionApi.waitForSessionIndexRepair();
    await sessionApi.flushPendingSessionWrites();
    const after = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    assert.equal(after.summaries.web_late_orphan, undefined, 'reconcile runs once per process, not on every list');

    console.log('session index repair regression: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function emptyIndexStillRebuilds(): Promise<void> {
  // Module state is per process, so the empty-index path runs in a child.
  const { spawnSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-index-empty-'));
  try {
    const sessionDir = path.join(root, '.prometheus', 'sessions');
    fs.mkdirSync(sessionDir, { recursive: true });
    writeSession(sessionDir, 'web_only', {
      channel: 'web', createdAt: 1, lastActiveAt: 2,
      history: [{ role: 'user', content: 'only chat', timestamp: 2 }],
    });
    const script = `
      process.env.PROMETHEUS_DATA_DIR = ${JSON.stringify(root)};
      process.env.PROMETHEUS_WORKSPACE_DIR = ${JSON.stringify(root)};
      import(${JSON.stringify(pathToFileURL(path.join(__dirname, 'session.ts')).href)}).then((module) => {
        // Node 22 puts the exports of a compiled .ts file under default.
        const api = module.listSessionSummaries ? module : module.default;
        const page = api.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 10, offset: 0 });
        process.stdout.write(JSON.stringify(page.sessions.map((s) => s.id)));
      });`;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { encoding: 'utf-8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').pop() || '[]'), ['web_only'], 'a missing/empty index is still rebuilt synchronously');
    console.log('session index empty rebuild: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main()
  .then(emptyIndexStillRebuilds)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
