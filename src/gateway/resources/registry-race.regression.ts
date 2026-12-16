// Behavioral regressions for #1257 desk FIX round 2 (final):
//  1. H2 race with two real processes: A spills X, A's publication fails, A
//     detaches (and pins) rows newly added in X, B replays X, A retries. The
//     later detach and pin win and nothing is lost.
//  2. Recovery-only read gap: after a failed scheduled flush the edit stays
//     readable, so a repeated attach cannot create a duplicate.
//  3. Windows EPERM on a recovery file: retried with backoff, then parked
//     (bytes kept) so pruning and normal publication continue.
//  4. Recovery timer: a dirty flush it cancels is spilled on failure, never
//     left only in memory.
//  5. Batches above 16 MB are chunked into verified recovery files and
//     replayed; they never stall publication.
//  Plus a unit check that rebase carries tombstones without a before image.
// Round 2 correction (Opus F1/F2):
//  6. Own recovery copy locked (Windows EPERM) while a later detach depends on
//     it: the detach is not parked, and memory keeps the copied edit, so a
//     repeated attach cannot duplicate it.
//  7. Oversized chunk 1 busy for one flush: chunk 2 (depends on chunk 1) is
//     deferred, not parked; unrelated work still publishes; every row lands.
//  8. Recovery copy renamed into place but its verification read fails: it is
//     still treated as replayable, so a later unpin wins over its replay.
//  9. Chunk 2 rename fails after chunk 1 was published: later edits to rows
//     of either chunk carry forward and no unpublished row is dropped.
// 10. An own copy whose base is missing while another batch is unreadable
//     waits (EAGAIN, memory kept) and unrelated work publishes; once all is
//     readable a real conflict is parked with its bytes.
// Every case reports separately so a red run lists each failing contract.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResourceStore } from './resource-store';
import * as commit from './registry-commit';
const { rebase, spill } = commit;
// Test hook (added with the round 2 correction): lower the 16 MB recovery
// limit so an oversized live batch is cheap to build.
const recoveryHooks = (commit as any).recoveryHooks as { limit: number } | undefined;

const pendingRe = /^\.registry-pending-[0-9a-f-]{36}$/;
const pendings = (dir: string) => fs.readdirSync(dir).filter(n => pendingRe.test(n));

async function peer(root: string) {
  const store = createResourceStore({ rootDir: root, workspacePath: root });
  const file = path.join(root, 'registry.json');
  const active = (thread: string) => store.debugState().links.find(l => l.threadId === thread && !l.detachedAt)!;
  process.on('message', (msg: any) => {
    try {
      if (msg.op === 'add') store.registerArtifact(msg.thread, { id: msg.thread, title: msg.thread });
      if (msg.op === 'detach') store.detach(msg.thread, active(msg.thread).resourceId);
      if (msg.op === 'pin') store.setPinned(msg.thread, active(msg.thread).resourceId, true);
      if (msg.op === 'flush') store.flushSync();
      if (msg.op === 'flushFail') {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (path.resolve(String(to)) === path.resolve(file)) throw Object.assign(new Error('publish denied'), { code: 'EIO' });
          rename(from, to);
        };
        try { store.flushSync(); process.send!('unexpected success'); return; }
        catch (e: any) { process.send!(`failed:${e.code || e.message}`); return; }
        finally { fs.renameSync = rename; }
      }
      process.send!('ok');
    } catch (e: any) { process.send!(e.code || e.message); }
  });
  process.once('disconnect', () => process.exit());
  process.send!('ready');
}

async function twoProcessRace(root: string) {
  const dir = path.join(root, 'race');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'registry.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const peers = [0, 1].map(() => fork(process.argv[1], ['peer', dir], { execArgv: ['--import', 'tsx'] }));
  const send = async (i: number, op: string, thread?: string, expect = 'ok') => {
    for (let tries = 0; tries < 100; tries++) {
      const response = once(peers[i], 'message'); peers[i].send({ op, thread }); const [result] = await response;
      if (result === 'EBUSY') { await new Promise(r => setTimeout(r, 10 + Math.random() * 25)); continue; }
      assert.equal(result, expect, `${op} ${thread ?? ''}`); return;
    }
    throw Error('commit contention');
  };
  try {
    await Promise.all(peers.map(p => once(p, 'message')));
    const A = 0, B = 1;
    await send(A, 'add', 'keep'); await send(A, 'flush');
    // A adds two new links (no before image) in one batch.
    await send(A, 'add', 'race'); await send(A, 'add', 'pinme');
    // Outside writer replaces the registry but keeps the commitId.
    const outside = read();
    fs.writeFileSync(file, JSON.stringify({ ...outside, resources: [...outside.resources, { ...outside.resources[0], id: 'res_outsiderace01', title: 'outside' }] }));
    // A spills X (the outside-writer copy), then publication fails.
    await send(A, 'flushFail', undefined, 'failed:EIO');
    const spilled = pendings(dir);
    assert.equal(spilled.length, 1, 'A spilled X');
    assert.ok(fs.readFileSync(path.join(dir, spilled[0]), 'utf8').includes('"race"'));
    // A detaches and pins the rows X added, still only in memory.
    await send(A, 'detach', 'race'); await send(A, 'pin', 'pinme');
    // B replays X while A still holds the later edits.
    await send(B, 'flush');
    assert.equal(pendings(dir).length, 0, 'B replayed X');
    let reg = read();
    assert.ok(reg.links.some((l: any) => l.threadId === 'race' && !l.detachedAt), 'X published attached by B');
    // A retries: the later detach and pin must win.
    await send(A, 'flush');
    reg = read();
    const race = reg.links.filter((l: any) => l.threadId === 'race');
    assert.equal(race.length, 1, 'one race link');
    assert.ok(race[0].detachedAt, 'later detach survives the stale replay (H2)');
    assert.equal(reg.links.find((l: any) => l.threadId === 'pinme')?.pinned, true, 'later pin survives the stale replay');
    assert.ok(reg.resources.some((r: any) => r.id === 'res_outsiderace01'), 'outside row kept');
    for (const t of ['keep', 'race', 'pinme']) assert.ok(reg.links.some((l: any) => l.threadId === t), `link ${t} kept`);
    assert.equal(pendings(dir).length, 0, 'no pending left');
    assert.ok(!fs.readdirSync(dir).some(n => /\.(conflict|invalid|inaccessible)$/.test(n)), 'nothing parked');
    // B (a fresh read) agrees; a further B flush cannot resurrect the link.
    await send(B, 'add', 'later'); await send(B, 'flush');
    assert.ok(read().links.find((l: any) => l.threadId === 'race').detachedAt, 'no resurrection after further commits');
  } finally {
    await Promise.all(peers.map(async p => { if (p.exitCode !== null) return; const done = once(p, 'exit'); p.disconnect(); await done; }));
  }
}

// Defense in depth for H2: a row published by a stale replay has no before
// image in a later batch; its tombstone still wins, a later revival on disk
// still wins over an older delete, and a published detach is never cleared.
function tombstonesWithoutBefore(root: string) {
  const scope = path.resolve(root);
  const empty = () => ({ schemaVersion: 1 as const, resources: [] as any[], links: [] as any[], versions: [], provenance: [] });
  const resource = (status: string, updatedAt: string, deletedAt?: string) => ({ id: 'res_tombstonecarry01', kind: 'file', origin: 'user_upload', title: 't',
    locator: { type: 'artifact', artifactId: 'x' }, workspaceScope: scope, status, createdAt: '2026-01-01T00:00:00.000Z', updatedAt, ...(deletedAt ? { deletedAt } : {}) });
  const link = (detachedAt?: string) => ({ id: 'link_' + 'c'.repeat(32), threadId: 't', resourceId: 'res_tombstonecarry01', attachedAt: '2026-01-01T00:00:00.000Z', attachedBy: 'a', ...(detachedAt ? { detachedAt, detachedBy: 'user' } : {}) });
  let target = empty(); target.resources.push(resource('available', '2026-01-01T00:00:00.000Z')); target.links.push(link());
  rebase(target as any, { id: 'x', before: [], changes: { ...empty(), resources: [resource('deleted', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')], links: [link('2026-01-02T00:00:00.000Z')] } as any });
  assert.equal(target.links[0].detachedAt, '2026-01-02T00:00:00.000Z', 'detach carried without a before image');
  assert.equal(target.resources[0].status, 'deleted', 'delete carried without a before image');
  target = empty(); target.resources.push(resource('available', '2026-01-03T00:00:00.000Z')); target.links.push(link('2026-01-01T12:00:00.000Z'));
  rebase(target as any, { id: 'y', before: [], changes: { ...empty(), resources: [resource('deleted', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')], links: [link()] } as any });
  assert.equal(target.resources[0].status, 'available', 'later revival on disk beats an older delete');
  assert.equal(target.links[0].detachedAt, '2026-01-01T12:00:00.000Z', 'published detach never cleared');
}

type Timer = { run: () => void; delay: number; cleared?: boolean };
function fakeTimers() {
  const timers: Timer[] = [];
  const set = global.setTimeout, clear = global.clearTimeout;
  global.setTimeout = ((run: () => void, delay: number) => { const t: Timer = { run, delay }; timers.push(t); return Object.assign(t, { unref() { return t; } }); }) as unknown as typeof setTimeout;
  global.clearTimeout = ((t: any) => { if (t && typeof t === 'object' && 'run' in t) t.cleared = true; else clear(t); }) as typeof clearTimeout;
  return {
    timers,
    next(delay?: number) {
      const i = timers.findIndex(t => !t.cleared && (delay === undefined || t.delay === delay));
      if (i < 0) return false;
      const [t] = timers.splice(i, 1); t.run(); return true;
    },
    restore() { global.setTimeout = set; global.clearTimeout = clear; },
  };
}
function blockPublish(file: string) {
  const rename = fs.renameSync;
  let blocked = true;
  fs.renameSync = (from, to) => {
    if (blocked && path.resolve(String(to)) === path.resolve(file)) throw Object.assign(new Error('io'), { code: 'EIO' });
    rename(from, to);
  };
  return { unblock() { blocked = false; }, restore() { fs.renameSync = rename; } };
}

function duplicateAttach(root: string) {
  const dir = path.join(root, 'duplicate');
  const file = path.join(dir, 'registry.json');
  const url = 'https://example.org/duplicate-gap';
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  const clock = fakeTimers(), io = blockPublish(file);
  try {
    store.attachUrl('dup', url);
    assert.ok(clock.next(), 'scheduled flush ran');               // non-transient: recovery copy
    assert.ok(pendings(dir).length >= 1, 'edit kept in recovery');
    assert.equal(store.listThreadResources('dup').length, 1, 'edit stays readable while publication fails');
    store.attachUrl('dup', url);                                    // repeated attach in the gap
    io.unblock();
    for (let i = 0; i < 20 && clock.next(); i++);
    store.flushSync();
  } finally { io.restore(); clock.restore(); }
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const resources = reg.resources.filter((r: any) => r.locator?.url === url);
  assert.equal(resources.length, 1, 'one resource for the repeated attach');
  assert.equal(reg.links.filter((l: any) => l.threadId === 'dup' && !l.detachedAt).length, 1, 'one active link');
  assert.equal(pendings(dir).length, 0);
}

function windowsEperm(root: string) {
  const dir = path.join(root, 'eperm');
  const file = path.join(dir, 'registry.json');
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  store.registerArtifact('locked', { id: 'locked', title: 'locked' }); store.savePending();
  const name = pendings(dir)[0];
  const bytes = fs.readFileSync(path.join(dir, name));
  const open = fs.openSync, readFile = fs.readFileSync, now = Date.now;
  let clock = now();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const fault = (p: any) => { if (path.basename(String(p)) === name) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' }); };
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });   // exercise the Windows EPERM path everywhere
    Date.now = () => clock;
    fs.openSync = ((p: any, ...rest: any[]) => { fault(p); return (open as any)(p, ...rest); }) as typeof fs.openSync;
    fs.readFileSync = ((p: any, ...rest: any[]) => { fault(p); return (readFile as any)(p, ...rest); }) as typeof fs.readFileSync;
    store.registerArtifact('first', { id: 'first', title: 'first' }); store.flushSync();
    assert.ok(fs.existsSync(path.join(dir, name)), 'transient EPERM keeps the file for a retry');
    for (let i = 0; i < 10; i++) store.flushSync();                  // no time passed: backoff, not a park
    assert.ok(fs.existsSync(path.join(dir, name)), 'rapid flushes back off instead of parking');
    for (let i = 0; i < 12 && fs.existsSync(path.join(dir, name)); i++) { clock += 10 * 60_000; store.registerArtifact('t' + i, { id: 't' + i, title: 't' }); store.flushSync(); }
    assert.ok(!fs.existsSync(path.join(dir, name)), 'persistent EPERM eventually parks the recovery file');
  } finally {
    fs.openSync = open; fs.readFileSync = readFile; Date.now = now;
    Object.defineProperty(process, 'platform', platform);
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, name + '.inaccessible')), bytes, 'parked with identical bytes');
  assert.equal(pendings(dir).length, 0, 'pending list clear, so pruning can run again');
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).links.some((l: any) => l.threadId === 'first'), 'publication continued');
}

function recoveryTimerSpillsDirty(root: string) {
  const dir = path.join(root, 'timer');
  const file = path.join(dir, 'registry.json');
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  const clock = fakeTimers(), io = blockPublish(file);
  try {
    store.registerArtifact('one', { id: 'one', title: 'one' });
    assert.ok(clock.next(1500), 'scheduled flush ran and failed');
    store.registerArtifact('two', { id: 'two', title: 'two' });     // schedules its own flush
    assert.ok(clock.timers.some(t => t.delay === 1000 && !t.cleared), 'recovery timer armed');
    assert.ok(clock.next(1000), 'recovery timer runs before the dirty flush and fails');
    const spilled = pendings(dir).map(n => fs.readFileSync(path.join(dir, n), 'utf8'));
    assert.ok(spilled.some(t => t.includes('"two"')), 'dirty edit the recovery timer cancelled is in verified recovery');
    assert.ok(clock.timers.some(t => !t.cleared), 'retry still scheduled');
    io.unblock();
    for (let i = 0; i < 20 && clock.next(); i++);
  } finally { io.restore(); clock.restore(); }
  store.flushSync();
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const t of ['seed', 'one', 'two']) assert.equal(reg.links.filter((l: any) => l.threadId === t).length, 1, t);
  assert.equal(pendings(dir).length, 0);
}

function oversizedBatch(root: string) {
  const dir = path.join(root, 'oversize');
  const file = path.join(dir, 'registry.json');
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  const resource = { ...store.debugState().resources[0], id: 'res_oversizebatch01', title: 'oversize', locator: { type: 'url', url: 'https://example.org/oversize' } };
  const pad = 'p'.repeat(2048);
  const links = Array.from({ length: 9000 }, (_, i) => ({
    id: `link_${i.toString(16).padStart(32, '0')}`, threadId: `big-${i}`, resourceId: resource.id,
    attachedAt: '2026-12-16T00:00:00.000Z', attachedBy: 'test', inheritedFrom: pad,
  }));
  const batch = { id: '12345678-1234-1234-1234-123456789abc', before: [], changes: { schemaVersion: 1 as const, resources: [resource], links, versions: [], provenance: [] } } as any;
  assert.ok(Buffer.byteLength(JSON.stringify(batch)) > 16 * 1024 * 1024, 'fixture exceeds 16 MB');
  const names = spill(dir, batch) as unknown as string[] | undefined;
  const files = pendings(dir);
  assert.ok(files.length >= 2, 'chunked into several recovery files');
  if (Array.isArray(names)) assert.deepEqual([...names].sort(), [...files].sort());
  for (const n of files) assert.ok(fs.statSync(path.join(dir, n)).size <= 16 * 1024 * 1024, 'each chunk within the recovery limit');
  let flushes = 0;
  while (pendings(dir).length && flushes < 20) { store.flushSync(); flushes++; }
  assert.equal(pendings(dir).length, 0, `replayed without stalling (${flushes} flushes)`);
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(reg.resources.some((r: any) => r.id === resource.id));
  assert.equal(reg.links.filter((l: any) => l.threadId.startsWith('big-')).length, 9000, 'every row landed');
  assert.ok(!fs.readdirSync(dir).some(n => /\.(conflict|invalid|inaccessible)$/.test(n)));
}

function startPeer(dir: string) {
  const p = fork(process.argv[1], ['peer', dir], { execArgv: ['--import', 'tsx'] });
  const ready = once(p, 'message');
  const send = async (op: string, thread?: string) => {
    for (let tries = 0; tries < 100; tries++) {
      const response = once(p, 'message'); p.send({ op, thread }); const [result] = await response;
      if (result === 'EBUSY') { await new Promise(r => setTimeout(r, 10 + Math.random() * 25)); continue; }
      assert.equal(result, 'ok', `peer ${op}`); return;
    }
    throw Error('peer commit contention');
  };
  const stop = async () => { if (p.exitCode !== null) return; const done = once(p, 'exit'); p.disconnect(); await done; };
  return { ready, send, stop };
}
const parked = (dir: string) => fs.readdirSync(dir).filter(n => /\.(conflict|invalid|inaccessible)$/.test(n));
const threadLink = (store: ReturnType<typeof createResourceStore>, thread: string) => store.debugState().links.find(l => l.threadId === thread && !l.detachedAt)!;

// F1: A's own recovery copy C1 is locked while a later edit depends on it.
function lockedOwnCopy(root: string) {
  const dir = path.join(root, 'locked-own');
  const file = path.join(dir, 'registry.json');
  const url = 'https://example.org/locked-own';
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  const clock = fakeTimers(), io = blockPublish(file);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const open = fs.openSync, readFile = fs.readFileSync;
  try {
    store.attachUrl('f1', url);
    assert.ok(clock.next(), 'scheduled flush ran and failed');
    const [copy] = pendings(dir);
    assert.ok(copy, 'C1 kept in recovery');
    store.detach('f1', threadLink(store, 'f1').resourceId);
    io.unblock();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fault = (p: any) => { if (path.basename(String(p)) === copy) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' }); };
    fs.openSync = ((p: any, ...rest: any[]) => { fault(p); return (open as any)(p, ...rest); }) as typeof fs.openSync;
    fs.readFileSync = ((p: any, ...rest: any[]) => { fault(p); return (readFile as any)(p, ...rest); }) as typeof fs.readFileSync;
    try { store.flushSync(); } catch (e: any) { assert.ok(['EAGAIN', 'EBUSY'].includes(e?.code), `flush failed: ${e?.message}`); }
    assert.deepEqual(parked(dir), [], 'later detach is not parked as a conflict');
    assert.ok(store.listThreadResources('f1', { includeDetached: true }).length === 1, 'copied attach still readable');
    store.attachUrl('again', url);                                   // repeated attach while C1 is locked
    try { store.flushSync(); } catch (e: any) { assert.ok(['EAGAIN', 'EBUSY'].includes(e?.code), `flush failed: ${e?.message}`); }
  } finally {
    fs.openSync = open; fs.readFileSync = readFile;
    Object.defineProperty(process, 'platform', platform);
    io.restore(); clock.restore();
  }
  for (let i = 0; i < 5 && pendings(dir).length; i++) store.flushSync();
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(reg.resources.filter((r: any) => r.locator?.url === url).length, 1, 'one resource, no duplicate in the recovery gap');
  const f1 = reg.links.filter((l: any) => l.threadId === 'f1');
  assert.equal(f1.length, 1, 'one f1 link');
  assert.ok(f1[0].detachedAt, 'later detach published');
  assert.equal(reg.links.filter((l: any) => l.threadId === 'again' && !l.detachedAt).length, 1, 'repeated attach linked');
  assert.equal(pendings(dir).length, 0, 'no pending left');
  assert.deepEqual(parked(dir), [], 'nothing parked');
}

// Reviewer repro: openSync EBUSY on chunk 1 for one flush, then normal.
function oversizedChunkBusy(root: string) {
  const dir = path.join(root, 'oversize-busy');
  const file = path.join(dir, 'registry.json');
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  const resource = { ...store.debugState().resources[0], id: 'res_oversizebusy01', title: 'oversize', locator: { type: 'url', url: 'https://example.org/oversize-busy' } };
  const pad = 'p'.repeat(2048);
  const links = Array.from({ length: 9000 }, (_, i) => ({
    id: `link_${(i + 0x100000).toString(16).padStart(32, '0')}`, threadId: `busy-${i}`, resourceId: resource.id,
    attachedAt: '2026-12-16T00:00:00.000Z', attachedBy: 'test', inheritedFrom: pad,
  }));
  const names = spill(dir, { id: '22345678-1234-1234-1234-123456789abc', before: [], changes: { schemaVersion: 1 as const, resources: [resource], links, versions: [], provenance: [] } } as any);
  assert.ok(names.length >= 2, 'chunked');
  store.registerArtifact('unrelated', { id: 'unrelated', title: 'unrelated' });
  const open = fs.openSync;
  let busy = true;
  fs.openSync = ((p: any, ...rest: any[]) => {
    if (busy && path.basename(String(p)) === names[0]) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return (open as any)(p, ...rest);
  }) as typeof fs.openSync;
  try { store.flushSync(); } finally { fs.openSync = open; busy = false; }
  assert.deepEqual(parked(dir), [], 'dependent chunk deferred, not parked');
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).links.some((l: any) => l.threadId === 'unrelated'), 'unrelated work published');
  for (let i = 0; i < 10 && pendings(dir).length; i++) store.flushSync();
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(reg.links.filter((l: any) => l.threadId.startsWith('busy-')).length, 9000, 'every row landed');
  assert.equal(pendings(dir).length, 0);
  assert.deepEqual(parked(dir), []);
}

// F2: the copy was renamed into place but its verification read failed.
async function pinVerifyEperm(root: string) {
  const dir = path.join(root, 'pin-verify');
  const file = path.join(dir, 'registry.json');
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('pin', { id: 'pin', title: 'pin' }); store.flushSync();
  const rid = threadLink(store, 'pin').resourceId;
  const peer = startPeer(dir);
  await peer.ready;
  const pinned = () => JSON.parse(fs.readFileSync(file, 'utf8')).links.find((l: any) => l.threadId === 'pin').pinned === true;
  const clock = fakeTimers(), io = blockPublish(file);
  const readFile = fs.readFileSync;
  let armed = false;
  try {
    store.setPinned('pin', rid, true);
    armed = true;
    fs.readFileSync = ((p: any, ...rest: any[]) => {
      if (armed && pendingRe.test(path.basename(String(p)))) { armed = false; throw Object.assign(new Error('sharing violation'), { code: 'EPERM' }); }
      return (readFile as any)(p, ...rest);
    }) as typeof fs.readFileSync;
    assert.ok(clock.next(), 'scheduled flush ran and failed');
    assert.equal(armed, false, 'verification read faulted');
    assert.equal(pendings(dir).length, 1, 'copy renamed into place');
    fs.readFileSync = readFile;
    store.setPinned('pin', rid, false);
  } finally { fs.readFileSync = readFile; clock.restore(); }
  try {
    await peer.send('flush');                                        // B replays the copy
    assert.ok(pinned(), 'B published the stale pin');
    io.unblock();
    store.flushSync();
  } finally { io.restore(); await peer.stop(); }
  assert.equal(pinned(), false, 'later unpin wins over the replayed copy');
  assert.equal(pendings(dir).length, 0);
  assert.deepEqual(parked(dir), []);
}

// Partial chunk publication: chunk 2's rename fails after chunk 1 is in place.
async function partialChunkRename(root: string) {
  assert.ok(recoveryHooks, 'recoveryHooks.limit test hook exported');
  const dir = path.join(root, 'partial-chunk');
  const file = path.join(dir, 'registry.json');
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  const peer = startPeer(dir);
  await peer.ready;
  const saved = recoveryHooks!.limit;
  const clock = fakeTimers(), io = blockPublish(file);
  const rename = fs.renameSync;
  let renames = 0;
  let rid = '';
  try {
    recoveryHooks!.limit = 24 * 1024;
    for (let i = 0; i < 40; i++) store.registerArtifact(`c${i}`, { id: `c${i}`, title: `chunk row ${i}` });
    fs.renameSync = (from, to) => {
      if (pendingRe.test(path.basename(String(to))) && ++renames === 2) throw Object.assign(new Error('rename failed'), { code: 'EIO' });
      rename(from, to);
    };
    assert.ok(clock.next(), 'scheduled flush ran and failed');
    fs.renameSync = rename;
    assert.ok(renames >= 2, 'batch was chunked');
    const published = pendings(dir);
    assert.equal(published.length, 1, 'only chunk 1 published');
    const chunk1 = JSON.parse(fs.readFileSync(path.join(dir, published[0]), 'utf8'));
    rid = chunk1.changes.resources[0].id;
    store.markStatus(rid, 'stale');                                  // later edit of a published row
    store.setPinned('c39', threadLink(store, 'c39').resourceId, true); // later edit of an unpublished row
  } finally { fs.renameSync = rename; recoveryHooks!.limit = saved; clock.restore(); }
  try {
    await peer.send('flush');                                        // B replays chunk 1
    io.unblock();
    for (let i = 0; i < 5; i++) { store.flushSync(); if (!pendings(dir).length) break; }
  } finally { io.restore(); await peer.stop(); }
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (let i = 0; i < 40; i++) assert.equal(reg.links.filter((l: any) => l.threadId === `c${i}`).length, 1, `c${i} landed once`);
  assert.equal(reg.resources.find((r: any) => r.id === rid)?.status, 'stale', 'later edit of a published chunk row wins');
  assert.equal(reg.links.find((l: any) => l.threadId === 'c39')?.pinned, true, 'later edit of an unpublished row kept');
  assert.equal(pendings(dir).length, 0);
  assert.deepEqual(parked(dir), []);
}

// Live deferral: an own copy misses its base while another batch is busy.
// It waits (memory kept, EAGAIN), unrelated foreign work still publishes;
// once nothing is unreadable the real conflict is parked with its bytes.
function deferredLiveKeepsMemory(root: string) {
  const dir = path.join(root, 'deferred-live');
  const file = path.join(dir, 'registry.json');
  const store = createResourceStore({ rootDir: dir, workspacePath: dir });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' }); store.flushSync();
  const older = fs.readFileSync(file, 'utf8');
  store.registerArtifact('r1', { id: 'r1', title: 'r1' }); store.flushSync();
  const foreign = (id: string, rid: string) => {
    const row = { ...store.debugState().resources[0], id: rid, title: rid, locator: { type: 'url', url: `https://example.org/${rid}` } };
    return spill(dir, { id, before: [], changes: { schemaVersion: 1 as const, resources: [row], links: [], versions: [], provenance: [] } } as any)[0];
  };
  const clock = fakeTimers(), io = blockPublish(file);
  const open = fs.openSync;
  let busyName = '';
  try {
    store.setPinned('r1', threadLink(store, 'r1').resourceId, true);
    assert.ok(clock.next(), 'scheduled flush ran and failed');
    const [copy] = pendings(dir);
    store.registerArtifact('u1', { id: 'u1', title: 'u1' });
    fs.writeFileSync(file, older);                                   // outside restore drops r1
    busyName = foreign('32345678-1234-1234-1234-123456789abc', 'res_foreignbusy01');
    foreign('42345678-1234-1234-1234-123456789abc', 'res_foreignfree01');
    fs.openSync = ((p: any, ...rest: any[]) => {
      if (path.basename(String(p)) === busyName) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return (open as any)(p, ...rest);
    }) as typeof fs.openSync;
    io.unblock();
    assert.throws(() => store.flushSync(), (e: any) => e?.code === 'EAGAIN', 'deferred, not reported as published');
    let reg = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(reg.resources.some((r: any) => r.id === 'res_foreignfree01'), 'unrelated work still published');
    assert.deepEqual(parked(dir), [], 'nothing parked while a dependency is unreadable');
    assert.ok(pendings(dir).includes(copy), 'own copy kept');
    assert.equal(store.listThreadResources('u1').length, 1, 'live edit still served from memory');
    assert.equal(threadLink(store, 'r1')?.pinned, true, 'copied edit still served from memory');
    fs.openSync = open;
    store.flushSync();
    reg = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(reg.resources.some((r: any) => r.id === 'res_foreignbusy01'), 'busy batch published once readable');
    assert.ok(reg.links.some((l: any) => l.threadId === 'u1'), 'live edit published');
    assert.ok(fs.existsSync(path.join(dir, copy + '.conflict')), 'real conflict parked with its bytes');
    assert.equal(pendings(dir).length, 0);
  } finally { fs.openSync = open; io.restore(); clock.restore(); }
}

async function main() {
  if (process.argv[2] === 'peer') return peer(process.argv[3]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-race-'));
  const noise: string[] = [];
  const warn = console.warn, error = console.error;
  console.warn = (...a: unknown[]) => { noise.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { noise.push(a.map(String).join(' ')); };
  const failures: string[] = [];
  const cases: Array<[string, () => unknown]> = [
    ['two-process spill/detach race (H2)', () => twoProcessRace(root)],
    ['rebase carries tombstones without a before image', () => tombstonesWithoutBefore(root)],
    ['duplicate attach in recovery gap', () => duplicateAttach(root)],
    ['Windows EPERM backoff then park', () => windowsEperm(root)],
    ['recovery timer spills dirty flush', () => recoveryTimerSpillsDirty(root)],
    ['oversized batch chunked', () => oversizedBatch(root)],
    ['locked own copy: later detach not parked, no duplicate (F1)', () => lockedOwnCopy(root)],
    ['oversized chunk 1 busy: dependent chunk deferred (F1)', () => oversizedChunkBusy(root)],
    ['verification read fails after rename: later unpin wins (F2)', () => pinVerifyEperm(root)],
    ['chunk 2 rename fails: later edits carried, nothing dropped (F2)', () => partialChunkRename(root)],
    ['own copy waits on a busy batch: memory kept, unrelated work publishes', () => deferredLiveKeepsMemory(root)],
  ];
  try {
    for (const [name, run] of cases) {
      try { await run(); warn(`PASS ${name}`); }
      catch (e: any) { failures.push(name); error(`FAIL ${name}: ${e?.message || e}`); }
    }
  } finally {
    console.warn = warn; console.error = error;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
  if (failures.length) { console.error(noise.slice(-15).join('\n')); console.error(`RED ${failures.length}/${cases.length}: ${failures.join('; ')}`); process.exitCode = 1; }
  else console.log(`PASS all ${cases.length} registry race/recovery cases`);
}
void main().catch(e => { console.error(e); process.exitCode = 1; });
