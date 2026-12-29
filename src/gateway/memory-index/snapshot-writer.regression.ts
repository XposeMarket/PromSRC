import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeIndexSnapshot } from './snapshot-writer.js';
import { closeSqliteMemoryConnections, refreshMemoryIndexFromAudit, searchMemoryIndex } from './index.js';
import { getSqliteMemoryStatus } from './sqlite-store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-index-snapshot-'));
const workspace = path.join(root, 'workspace');
const audit = path.join(workspace, 'audit');
const directory = path.join(audit, '_index', 'memory');
const file = path.join(directory, 'store.json');
const manifest = path.join(directory, 'manifest.json');
const graph = path.join(directory, 'graph.json');
const read = (name: string) => JSON.parse(fs.readFileSync(name, 'utf8'));
const refresh = (syncSqlite = false, maxChangedFiles = 20) =>
  refreshMemoryIndexFromAudit(workspace, { syncSqlite, maxChangedFiles, minIntervalMs: 0 });
const put = (name: string, text: string) => {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, text);
};
const oldAuto = process.env.PROMETHEUS_MEMORY_REFRESH_WORKER;
process.env.PROMETHEUS_MEMORY_REFRESH_WORKER = '1';
try {
  const output = path.join(root, 'roundtrip.json');
  const empty = { version: 1, updatedAt: 'now', records: {}, chunks: {}, tokenIndex: {}, relations: [] };
  const sample = { ...empty, records: { 'odd"key': { title: 'café 🐉\n\t\\', missing: undefined } },
    chunks: { a: { text: '語'.repeat(66000) }, b: { text: 'trailing' } },
    tokenIndex: { ['__proto__']: ['a'], constructor: ['b'], prototype: [] },
    relations: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] };
  for (const input of [empty, sample]) {
    const compact = JSON.stringify(input);
    writeIndexSnapshot(output, input, Buffer.byteLength(compact));
    assert.equal(fs.readFileSync(output, 'utf8'), compact);
    assert.deepEqual(read(output), JSON.parse(JSON.stringify(input, null, 2)));
  }
  put(output, 'previous');
  assert.throws(() => writeIndexSnapshot(output, sample, Buffer.byteLength(JSON.stringify(sample)) - 1), /safety limit/);
  assert.throws(() => writeIndexSnapshot(output, { ...sample, relations: [1n] }, 1_000_000), /bigint/i);
  assert.equal(fs.readFileSync(output, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(root), ['roundtrip.json']);

  const metadata = 'chats/tool-observations/session.jsonl';
  const raw = 'chats/tool-observations/raw/session/id.txt';
  const transcript = 'chats/transcripts/session.md';
  const note = 'memory/files/priority.md';
  put(path.join(audit, metadata), '{"summary":"searchablequartz"}\n');
  put(path.join(audit, transcript), 'original transcript');
  put(path.join(audit, 'chats/other/raw/source.txt'), 'a different raw folder');
  assert.equal(refresh().totalRecords, 3);
  // Emulate an existing v1 pretty-printed snapshot containing a raw observation.
  const legacy = read(file), old = read(manifest);
  legacy.records.old = { id: 'old', sourcePath: raw };
  legacy.chunks.obsolete = { id: 'obsolete', recordId: 'old', text: 'verbatimsecret', terms: ['verbatimsecret'] };
  legacy.tokenIndex.verbatimsecret = ['obsolete'];
  old.files[raw] = { recordId: 'old', chunkIds: ['obsolete'], mtimeMs: 1, size: 14 };
  put(file, JSON.stringify(legacy, null, 2));
  put(manifest, JSON.stringify(old));
  put(path.join(audit, raw), 'verbatimsecret');
  put(path.join(audit, note), '# Priority\n\nnew note');
  const migrated = refresh();
  assert.equal(migrated.removedFiles, 1);
  assert.equal(migrated.totalRecords, 4);
  assert.equal(migrated.totalChunks, 4);
  assert.equal(fs.readFileSync(path.join(audit, raw), 'utf8'), 'verbatimsecret');
  assert(!fs.readFileSync(file, 'utf8').includes('verbatimsecret'));
  assert(read(manifest).files[metadata] && read(manifest).files[note]);
  assert.equal(read(graph).nodeCount, 4);
  const snapshot = fs.readFileSync(file);
  const repair = refresh(true);
  assert.equal(repair.indexedFiles, 0);
  assert.deepEqual(fs.readFileSync(file), snapshot);
  const status = getSqliteMemoryStatus(workspace);
  if (status.available) {
    assert.equal(status.records, 4);
    refresh(true);
    assert.equal(getSqliteMemoryStatus(workspace).indexedAt, status.indexedAt, 'no sync for a populated database');
    const result = searchMemoryIndex(workspace, { query: 'searchablequartz', limit: 5 }, { scheduleRefresh: false });
    assert(result.hits.some(hit => hit.sourcePath === metadata));
  }
  closeSqliteMemoryConnections(workspace);
  // Full manifest: do not read or rewrite the store for a new-only batch.
  // Attach compact placeholder chunks to the record replaced below.
  const full = read(manifest), capped = read(file);
  const entry = full.files[transcript];
  for (let i = 4; i < 25000; i++) {
    const id = `p${i}`;
    entry.chunkIds.push(id);
    capped.chunks[id] = { id, recordId: entry.recordId, text: 'x', terms: [] };
  }
  put(manifest, JSON.stringify(full));
  put(file, JSON.stringify(capped));
  put(path.join(workspace, 'MEMORY.md'), 'new priority file');
  const original = [file, graph].map(name => fs.statSync(name).mtimeMs);
  const deferred = refresh(false, 1);
  assert.equal(deferred.deferredFiles, 1);
  assert.equal(deferred.indexedFiles, 0);
  assert.deepEqual([file, graph].map(name => fs.statSync(name).mtimeMs), original);
  put(path.join(audit, transcript), 'shorter replacement transcript with new text');
  const replaced = refresh(false, 1);
  assert.equal(replaced.indexedFiles, 1);
  assert.equal(replaced.totalChunks, 4);
  assert.equal(replaced.deferredFiles, 1);
  assert.equal(refresh().totalRecords, 5);
  fs.unlinkSync(file);
  assert.equal(refresh().totalRecords, 5, 'a stale manifest must not hide a missing store');
  console.log('PASS compact snapshots: UTF-8 bounds, atomic failures, v1 migration, raw retention, SQLite repair, capacity and replacement');
} finally {
  closeSqliteMemoryConnections(workspace);
  if (oldAuto === undefined) delete process.env.PROMETHEUS_MEMORY_REFRESH_WORKER;
  else process.env.PROMETHEUS_MEMORY_REFRESH_WORKER = oldAuto;
  fs.rmSync(root, { recursive: true, force: true });
}
