import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type TranscriptReadCounter = { reads: string[]; restore: () => void };

const LEGACY_CHILD_ENV = 'SIDEBAR_ORDER_LEGACY_CHILD';
const LEGACY_IMPORT_AT = '2026-11-01T00:00:00.000Z';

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

function legacyImport(id: string) {
  return {
    version: 1,
    jobId: `job_${id}`,
    dedupeKey: `dk_${id}`,
    source: { provider: 'chatgpt', adapter: 'chatgpt-export', sourceLabel: 'ChatGPT export', inputDigest: `digest_${id}`, importedAt: LEGACY_IMPORT_AT },
    importedAt: LEGACY_IMPORT_AT,
    importedMessageCount: 1,
    importedEventCount: 0,
    importedResourceCount: 0,
  };
}

/**
 * On-disk legacy store written before the session module loads: transcripts
 * exist for every chat, but index rows predate import provenance. Imports keep
 * externalImport only in their transcript.
 */
function writeLegacyFixture(root: string): void {
  const dir = path.join(root, '.prometheus', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const rows: Array<{ id: string; imported?: boolean; sidebarOrder?: number }> = [
    { id: 'legacy_norm_omitted' },
    { id: 'legacy_norm_ordered', sidebarOrder: 2000 },
    { id: 'legacy_import_omitted', imported: true },
    { id: 'legacy_import_ordered', imported: true, sidebarOrder: 1000 },
  ];
  const summaries: Record<string, any> = {};
  rows.forEach((row, offset) => {
    const at = Date.parse(LEGACY_IMPORT_AT) + offset;
    const order = row.sidebarOrder !== undefined ? { sidebarOrder: row.sidebarOrder } : {};
    fs.writeFileSync(path.join(dir, `${row.id}.json`), JSON.stringify({
      id: row.id,
      channel: 'web',
      createdAt: at,
      lastActiveAt: at,
      history: [{ role: 'user', content: `legacy ${row.id}`, timestamp: at }],
      ...(row.imported ? { externalImport: legacyImport(row.id) } : {}),
      ...order,
    }));
    summaries[row.id] = {
      id: row.id,
      channel: 'web',
      createdAt: at,
      lastActiveAt: at,
      lastMessageAt: at,
      title: `legacy ${row.id}`,
      preview: `legacy ${row.id}`,
      messageCount: 1,
      settled: false,
      ...order,
    };
  });
  fs.writeFileSync(path.join(dir, '_index.json'), JSON.stringify({ summaries, updatedAt: Date.now() }));
}

/** Child process: cold legacy store, then the same rows held in memory. */
async function legacyScenario(): Promise<void> {
  const sessionApi = await import('./session');
  const sessionsDir = path.resolve(path.dirname(sessionApi.getSessionPath('legacy_probe')));
  const indexPath = path.join(sessionsDir, '_index.json');
  const transcriptPath = (id: string) => path.resolve(sessionApi.getSessionPath(id));
  const omittedNormal = ['legacy_norm_omitted', 'legacy_norm_ordered'];

  // Cold: nothing in memory. Requested: an omitted-now legacy import with no
  // order, and a legacy import whose index row already has an order.
  const coldCounter = startReadCounter();
  let cold: any[] = [];
  try {
    cold = sessionApi.reorderSessionSidebar(['legacy_import_omitted', 'legacy_import_ordered'], { channel: 'web', state: 'all' });
    await sessionApi.waitForSessionIndexRepair();
  } finally {
    coldCounter.restore();
  }
  for (const id of omittedNormal) {
    assert.equal(coldCounter.reads.includes(transcriptPath(id)), false, `omitted legacy transcript read: ${id}`);
  }
  assert.deepEqual(cold.map((session) => session.id), [
    'legacy_import_omitted',
    'legacy_import_ordered',
    'legacy_norm_ordered',
    'legacy_norm_omitted',
  ]);
  const coldIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
  assert.equal(coldIndex.summaries.legacy_import_omitted.externalImport.jobId, 'job_legacy_import_omitted', 'never-ordered import lost provenance on move');
  assert.equal(coldIndex.summaries.legacy_import_ordered.externalImport.jobId, 'job_legacy_import_ordered', 'ordered import lost provenance on move');
  assert.equal(coldIndex.summaries.legacy_norm_ordered.sidebarOrder, 2000, 'omitted rank was rewritten');
  assert.equal(coldIndex.summaries.legacy_norm_omitted.sidebarOrder, undefined, 'omitted row was assigned an order');
  assert.equal(Number(coldIndex.summaries.legacy_import_ordered.sidebarOrder) > 2000, true);
  const coldListed = sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 20, offset: 0 });
  // The normal list path schedules the boot repair; drain it so its reads do not land in the cached window.
  await sessionApi.waitForSessionIndexRepair();
  assert.deepEqual(coldListed.sessions.slice(0, 4).map((session) => session.id), cold.map((session) => session.id));

  // Cached: the omitted normal row is loaded into memory; moving it must update
  // the cached object as well as the index, and must not read omitted rows.
  const cachedRow = sessionApi.getSession('legacy_norm_omitted');
  assert.equal(cachedRow.sidebarOrder, undefined);
  const cachedCounter = startReadCounter();
  let cachedOut: any[] = [];
  try {
    cachedOut = sessionApi.reorderSessionSidebar(['legacy_norm_omitted'], { channel: 'web', state: 'all' });
    await sessionApi.waitForSessionIndexRepair();
  } finally {
    cachedCounter.restore();
  }
  for (const id of ['legacy_import_omitted', 'legacy_import_ordered', 'legacy_norm_ordered']) {
    assert.equal(cachedCounter.reads.includes(transcriptPath(id)), false, `omitted legacy transcript read: ${id}; cached reads=${cachedCounter.reads.map((r) => path.basename(r)).join(',')}`);
  }
  assert.deepEqual(cachedOut.map((session) => session.id), [
    'legacy_norm_omitted',
    'legacy_import_omitted',
    'legacy_import_ordered',
    'legacy_norm_ordered',
  ]);
  const cachedIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
  assert.equal(sessionApi.getSession('legacy_norm_omitted').sidebarOrder, cachedIndex.summaries.legacy_norm_omitted.sidebarOrder);
  assert.equal(cachedIndex.summaries.legacy_import_omitted.externalImport.jobId, 'job_legacy_import_omitted');
  console.log('session sidebar order legacy cold+cached: ok');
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

    // Legacy store scenario runs in its own process: the session module is a per-process singleton.
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-sidebar-legacy-'));
    try {
      writeLegacyFixture(legacyRoot);
      const child = spawnSync(process.execPath, [...process.execArgv, __filename], {
        env: {
          ...process.env,
          PROMETHEUS_DATA_DIR: legacyRoot,
          PROMETHEUS_WORKSPACE_DIR: legacyRoot,
          [LEGACY_CHILD_ENV]: '1',
        },
        stdio: 'inherit',
      });
      assert.equal(child.status, 0, 'legacy cold/cached sidebar order scenario failed');
    } finally {
      fs.rmSync(legacyRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const entry = process.env[LEGACY_CHILD_ENV] === '1' ? legacyScenario : main;
entry().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
