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

const PROVENANCE_CHILD_ENV = 'SIDEBAR_ORDER_PROVENANCE_CHILD';
const PROV_PLAIN = 'prov_plain_a';
const PROV_LIVE = 'prov_live_b';
const PROV_REBUILT = 'prov_rebuilt_d';
const PROV_FRESH = 'prov_fresh_c';

/** Full binding exactly as a transcript-rebuilt index row stores it. */
function rebuiltImport(id: string) {
  return {
    version: 1,
    jobId: `job_${id}`,
    dedupeKey: `dk_${id}`,
    source: { provider: 'chatgpt', adapter: 'chatgpt-export', sourceLabel: 'ChatGPT export', inputDigest: `digest_${id}`, importedAt: LEGACY_IMPORT_AT },
    continuation: 'prometheus',
    sourceResume: 'unsupported',
    importedMessageCount: 3,
    importedEventCount: 1,
    importedResourceCount: 0,
    importedAt: LEGACY_IMPORT_AT,
  };
}

function readIndexRows(root: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(root, '.prometheus', 'sessions', '_index.json'), 'utf-8')).summaries;
}

/** Child processes for the index round-trip: write rows via the real writer, then cold-load them. */
async function provenanceScenario(mode: string): Promise<void> {
  const sessionApi = await import('./session');
  const root = String(process.env.PROMETHEUS_DATA_DIR);
  if (mode === 'write') {
    sessionApi.addMessage(PROV_PLAIN, { role: 'user', content: 'plain chat', timestamp: Date.now() });
    sessionApi.flushSession(PROV_PLAIN);
    sessionApi.addMessage(PROV_LIVE, { role: 'user', content: 'imported chat with a goal', timestamp: Date.now() + 1 });
    sessionApi.setMainChatGoal(PROV_LIVE, { goal: 'Keep provenance on reorder', status: 'active' } as any);
    (sessionApi.getSession(PROV_LIVE) as any).externalImport = rebuiltImport(PROV_LIVE);
    sessionApi.flushSession(PROV_LIVE);
    await sessionApi.waitForSessionIndexRepair();
    return;
  }
  const expected = JSON.parse(String(process.env.SIDEBAR_ORDER_PROVENANCE_EXPECTED));
  if (mode === 'save') {
    // An ordinary save of an unrelated chat rewrites the whole loaded index.
    sessionApi.addMessage(PROV_FRESH, { role: 'user', content: 'unrelated chat', timestamp: Date.now() });
    sessionApi.flushSession(PROV_FRESH);
  } else {
    // Cold boot, reorder only the plain chat; the provenance rows are omitted.
    const out = sessionApi.reorderSessionSidebar([PROV_PLAIN], { channel: 'web', state: 'all' });
    assert.equal(out[0]?.id, PROV_PLAIN);
  }
  await sessionApi.waitForSessionIndexRepair();
  const rows = readIndexRows(root);
  assert.ok(rows[mode === 'save' ? PROV_FRESH : PROV_PLAIN], `${mode}: index was not rewritten`);
  for (const id of [PROV_LIVE, PROV_REBUILT]) {
    assert.deepEqual(rows[id]?.mainChatGoal, expected[id].mainChatGoal, `${mode}: ${id} lost mainChatGoal`);
    assert.deepEqual(rows[id]?.externalImport, expected[id].externalImport, `${mode}: ${id} lost externalImport`);
  }
  console.log(`session index provenance round-trip (${mode}): ok`);
}

function runProvenanceChild(root: string, mode: string, expected?: Record<string, any>): void {
  const child = spawnSync(process.execPath, [...process.execArgv, __filename], {
    env: {
      ...process.env,
      PROMETHEUS_DATA_DIR: root,
      PROMETHEUS_WORKSPACE_DIR: root,
      [PROVENANCE_CHILD_ENV]: mode,
      SIDEBAR_ORDER_PROVENANCE_EXPECTED: JSON.stringify(expected || {}),
    },
    stdio: 'inherit',
  });
  assert.equal(child.status, 0, `index provenance scenario failed: ${mode}`);
}

/**
 * The index loader must keep what the index writers emit: mainChatGoal, the
 * compact live-session externalImport, and the full transcript-rebuilt one.
 * Provenance rows have no transcript, so nothing can re-heal them from disk.
 */
function provenanceRoundTrip(): void {
  const seedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-index-prov-'));
  const roots: string[] = [seedRoot];
  try {
    runProvenanceChild(seedRoot, 'write');
    const sessionsDir = path.join(seedRoot, '.prometheus', 'sessions');
    const indexPath = path.join(sessionsDir, '_index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    const live = index.summaries[PROV_LIVE];
    assert.equal(live?.mainChatGoal?.goal, 'Keep provenance on reorder', 'writer did not emit mainChatGoal');
    assert.equal(live?.externalImport?.source?.provider, 'chatgpt', 'writer did not emit externalImport');
    index.summaries[PROV_REBUILT] = {
      ...live,
      id: PROV_REBUILT,
      mainChatGoal: { ...live.mainChatGoal, sessionId: PROV_REBUILT },
      externalImport: rebuiltImport(PROV_REBUILT),
    };
    fs.writeFileSync(indexPath, JSON.stringify(index));
    fs.rmSync(path.join(sessionsDir, `${PROV_LIVE}.json`), { force: true });
    const expected = {
      [PROV_LIVE]: index.summaries[PROV_LIVE],
      [PROV_REBUILT]: index.summaries[PROV_REBUILT],
    };
    const failures: string[] = [];
    for (const mode of ['save', 'reorder']) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `prom-session-index-prov-${mode}-`));
      roots.push(root);
      fs.cpSync(path.join(seedRoot, '.prometheus', 'sessions'), path.join(root, '.prometheus', 'sessions'), { recursive: true });
      try {
        runProvenanceChild(root, mode, expected);
      } catch (error) {
        failures.push(String((error as Error)?.message || error));
      }
    }
    assert.deepEqual(failures, [], 'session index lost provenance on a cold save or reorder');
  } finally {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  }
}

const MALFORMED_CHILD_ENV = 'SIDEBAR_ORDER_MALFORMED_CHILD';
const BAD_GOAL = 'malformed_goal_b';
const GOOD_ROW = 'malformed_plain_c';
const BAD_IMPORT = 'malformed_import_d';
const OBJECT_PROVIDER = 'malformed_provider_e';
const MALFORMED_FRESH = 'malformed_fresh_f';

/** Valid JSON whose optional fields are malformed; rows have no transcript to re-heal from. */
function writeMalformedFixture(root: string): void {
  const dir = path.join(root, '.prometheus', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const at = Date.parse(LEGACY_IMPORT_AT);
  const row = (id: string, sidebarOrder: number, extra: Record<string, any> = {}) => ({
    id, channel: 'web', createdAt: at, lastActiveAt: at, lastMessageAt: at,
    title: `row ${id}`, preview: `row ${id}`, messageCount: 1, settled: false, sidebarOrder, ...extra,
  });
  const summaries = {
    [BAD_GOAL]: row(BAD_GOAL, 4000, { mainChatGoal: { goal: { toString: null }, status: 'active' } }),
    [GOOD_ROW]: row(GOOD_ROW, 3000),
    // Damaged full record: a job id without its dedupe key is not a compact import.
    [BAD_IMPORT]: row(BAD_IMPORT, 2000, { externalImport: { jobId: 'job_d', source: { provider: 'chatgpt', adapter: 'chatgpt-export' } } }),
    [OBJECT_PROVIDER]: row(OBJECT_PROVIDER, 1000, { externalImport: { source: { provider: { x: 1 }, adapter: 'chatgpt-export' } } }),
  };
  fs.writeFileSync(path.join(dir, '_index.json'), JSON.stringify({ summaries, updatedAt: Date.now() }));
}

/** Child: cold load the malformed index, then save an unrelated chat. */
async function malformedScenario(): Promise<void> {
  const sessionApi = await import('./session');
  sessionApi.addMessage(MALFORMED_FRESH, { role: 'user', content: 'unrelated chat', timestamp: Date.now() });
  sessionApi.flushSession(MALFORMED_FRESH);
  await sessionApi.waitForSessionIndexRepair();
  const rows = readIndexRows(String(process.env.PROMETHEUS_DATA_DIR));
  assert.ok(rows[MALFORMED_FRESH], 'index was not rewritten');
  const ranks: Record<string, number> = { [BAD_GOAL]: 4000, [GOOD_ROW]: 3000, [BAD_IMPORT]: 2000, [OBJECT_PROVIDER]: 1000 };
  for (const [id, rank] of Object.entries(ranks)) {
    assert.ok(rows[id], `malformed field dropped the whole index: ${id} missing`);
    assert.equal(rows[id].sidebarOrder, rank, `${id} lost its sidebar rank`);
  }
  assert.ok(!rows[BAD_GOAL].mainChatGoal, 'malformed mainChatGoal was kept');
  assert.equal(rows[BAD_IMPORT].externalImport, undefined, 'damaged full import was kept as compact');
  assert.equal(rows[OBJECT_PROVIDER].externalImport, undefined, 'object provider was coerced to a string');
  console.log('session index malformed optional field: ok');
}

function malformedFieldKeepsIndex(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-index-malformed-'));
  try {
    writeMalformedFixture(root);
    const child = spawnSync(process.execPath, [...process.execArgv, __filename], {
      env: { ...process.env, PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: root, [MALFORMED_CHILD_ENV]: '1' },
      stdio: 'inherit',
    });
    assert.equal(child.status, 0, 'malformed optional field scenario failed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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

    provenanceRoundTrip();
    malformedFieldKeepsIndex();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const provenanceMode = process.env[PROVENANCE_CHILD_ENV];
const entry = provenanceMode
  ? () => provenanceScenario(provenanceMode)
  : process.env[MALFORMED_CHILD_ENV] === '1' ? malformedScenario
  : process.env[LEGACY_CHILD_ENV] === '1' ? legacyScenario : main;
entry().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
