import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type TranscriptReadCounter = { reads: string[]; restore: () => void };

/** Records every file read the session store makes, without changing what is read. */
function startReadCounter(): TranscriptReadCounter {
  const reads: string[] = [];
  const syncRead = fs.readFileSync;
  const asyncRead = fs.promises.readFile;
  (fs as any).readFileSync = function (file: any, ...rest: any[]) {
    reads.push(path.resolve(String(file)));
    return (syncRead as any).call(fs, file, ...rest);
  };
  (fs.promises as any).readFile = function (file: any, ...rest: any[]) {
    reads.push(path.resolve(String(file)));
    return (asyncRead as any).call(fs.promises, file, ...rest);
  };
  return {
    reads,
    restore: () => {
      (fs as any).readFileSync = syncRead;
      (fs.promises as any).readFile = asyncRead;
    },
  };
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-sidebar-order-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;

  try {
    const sessionApi = await import('./session');
    const indexPath = path.join(root, '.prometheus', 'sessions', '_index.json');
    const sessionsDir = path.resolve(path.dirname(sessionApi.getSessionPath('sidebar_reads_probe')));
    const transcriptPath = (id: string) => path.resolve(sessionApi.getSessionPath(id));
    const isTranscriptRead = (file: string) => file.startsWith(sessionsDir + path.sep)
      && file.endsWith('.json')
      && path.basename(file) !== '_index.json';

    // Read-count scenario. Runs first so the first sidebar list in this process
    // is the reorder under test. Synthetic ids and content only.
    const readIds = ['sidebar_reads_a', 'sidebar_reads_b', 'sidebar_reads_c', 'sidebar_reads_d', 'sidebar_reads_e'];
    for (const [index, id] of readIds.entries()) {
      sessionApi.addMessage(id, { role: 'user', content: `session ${id}`, timestamp: Date.now() + index });
      sessionApi.flushSession(id);
    }
    // Cold cache: every transcript must come from disk if the reorder reads it.
    for (const id of readIds) sessionApi.evictSessionFromCache(id);

    const partialCounter = startReadCounter();
    let partial: any[] = [];
    try {
      partial = sessionApi.reorderSessionSidebar(['sidebar_reads_c', 'sidebar_reads_a'], { channel: 'web', state: 'all' });
      await sessionApi.waitForSessionIndexRepair();
    } finally {
      partialCounter.restore();
    }
    for (const id of ['sidebar_reads_b', 'sidebar_reads_d', 'sidebar_reads_e']) {
      assert.equal(partialCounter.reads.includes(transcriptPath(id)), false, `omitted transcript was read: ${id}`);
    }
    // Requested rows may be read; nothing outside the requested set may be.
    assert.deepEqual(partial.map((session) => session.id), [
      'sidebar_reads_c',
      'sidebar_reads_a',
      'sidebar_reads_e',
      'sidebar_reads_d',
      'sidebar_reads_b',
    ]);
    const listedAfterPartial = sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 20, offset: 0 });
    assert.deepEqual(listedAfterPartial.sessions.slice(0, 5).map((session) => session.id), [
      'sidebar_reads_c',
      'sidebar_reads_a',
      'sidebar_reads_e',
      'sidebar_reads_d',
      'sidebar_reads_b',
    ]);

    // Unknown-only request: no reads, no index write, no order change.
    const indexBefore = fs.readFileSync(indexPath, 'utf-8');
    const unknownCounter = startReadCounter();
    let unknown: any[] = ['not-run'];
    try {
      unknown = sessionApi.reorderSessionSidebar(['sidebar_reads_missing_1', 'sidebar_reads_missing_2'], { channel: 'web', state: 'all' });
      await sessionApi.waitForSessionIndexRepair();
    } finally {
      unknownCounter.restore();
    }
    assert.deepEqual(unknown, []);
    assert.deepEqual(unknownCounter.reads.filter(isTranscriptRead), []);
    assert.equal(fs.readFileSync(indexPath, 'utf-8'), indexBefore, 'unknown-only reorder rewrote the session index');

    // Original ordering scenario.
    const ids = ['sidebar_order_a', 'sidebar_order_b', 'sidebar_order_c'];
    for (const [index, id] of ids.entries()) {
      sessionApi.addMessage(id, { role: 'user', content: `session ${id}`, timestamp: Date.now() + index });
      sessionApi.flushSession(id);
    }

    const reordered = sessionApi.reorderSessionSidebar(['sidebar_order_c', 'sidebar_order_a'], {
      channel: 'web',
      state: 'all',
    });
    assert.deepEqual(reordered.slice(0, 3).map((session) => session.id), ids.length
      ? ['sidebar_order_c', 'sidebar_order_a', 'sidebar_order_b']
      : []);

    const listed = sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 20, offset: 0 });
    assert.deepEqual(listed.sessions.slice(0, 3).map((session) => session.id), [
      'sidebar_order_c',
      'sidebar_order_a',
      'sidebar_order_b',
    ]);

    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    assert.equal(Number(index.summaries.sidebar_order_c.sidebarOrder) > Number(index.summaries.sidebar_order_a.sidebarOrder), true);
    assert.equal(Number(index.summaries.sidebar_order_a.sidebarOrder) > Number(index.summaries.sidebar_order_b.sidebarOrder), true);
    console.log('session sidebar order regression: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
