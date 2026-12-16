// A renamed recovery copy is not a verified one (PR #1292, Steward probe
// run_2133e9bf96484024). A drain or exit may clear in-memory registry edits
// only after a commit or a copy that reads back byte for byte. Faults are
// injected on the real fs calls; peers and fresh replays run as separate
// processes so they never share this process's registry holder.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResourceStore, drainRegistryWrites } from './resource-store';

const [, script, role, dir] = process.argv;
const pending = /^\.registry-pending-[a-f0-9-]{36}$/;
const realRename = fs.renameSync, realRead = fs.readFileSync;
type Fault = { corrupt: number; busyReads: number; registryFails: boolean; blockReplace?: boolean; blocked?: string };

function inject(f: Fault): void {
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    const name = path.basename(String(to));
    if (f.registryFails && name === 'registry.json') throw Object.assign(Error('commit failure'), { code: 'EIO' });
    // Repairing the corrupted copy in place fails too (blocked replacement).
    if (f.blocked && String(to) === f.blocked) throw Object.assign(Error('blocked replacement'), { code: 'EIO' });
    realRename(from, to);
    // Known verification mismatch: the renamed copy no longer holds its bytes.
    if (pending.test(name) && f.corrupt > 0) { f.corrupt--; fs.writeFileSync(String(to), '{}'); if (f.blockReplace) f.blocked = String(to); }
  }) as typeof fs.renameSync;
  fs.readFileSync = ((file: any, ...rest: any[]) => {
    if (f.busyReads > 0 && pending.test(path.basename(String(file)))) {
      f.busyReads--;
      throw Object.assign(Error('busy'), { code: 'EBUSY' });
    }
    return (realRead as any)(file, ...rest);
  }) as typeof fs.readFileSync;
}
function restore(): void { fs.renameSync = realRename; fs.readFileSync = realRead; }

function seeded(root: string) {
  const store = createResourceStore({ rootDir: root, workspacePath: root });
  store.registerArtifact('seed', { id: 'seed', title: 'seed' });
  store.flushSync();
  store.registerArtifact('later', { id: 'later', title: 'later' });
  return store;
}
const keepCopy = (store: unknown) => (store as any).keepRecoveryCopy();
const names = (root: string) => fs.readdirSync(root);
const copies = (root: string) => names(root).filter(n => pending.test(n)).map(n => JSON.parse(realRead(path.join(root, n), 'utf8')));
const onDisk = (root: string) => JSON.parse(realRead(path.join(root, 'registry.json'), 'utf8')).resources.length as number;
function child(childRole: string, root: string): void {
  const run = spawnSync(process.execPath, ['--import', 'tsx', script, childRole, root], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
}

async function main(): Promise<void> {
  if (role === 'replay') { createResourceStore({ rootDir: dir, workspacePath: dir }).flushSync(); return; }
  if (role === 'exit') {
    const store = seeded(dir);
    inject({ corrupt: 1, busyReads: 0, registryFails: true });
    assert.throws(() => keepCopy(store), /verification failed/);
    process.exit(0); // the real exit hook must save a verified copy
  }
  const cases: [string, (root: string) => Promise<void>][] = [
    ['known mismatch, then commit EIO: drain saves a verified copy', async root => {
      const store = seeded(root);
      inject({ corrupt: 1, busyReads: 0, registryFails: true });
      try {
        assert.throws(() => keepCopy(store), /verification failed/);
        await drainRegistryWrites();
      } finally { restore(); }
      const saved = copies(root);
      assert.equal(saved.length, 1, 'one valid recovery copy');
      assert.equal(saved[0].changes.resources.length, 1, 'the copy holds the later artifact');
      assert.ok(names(root).some(n => n.endsWith('.invalid')), 'mismatched bytes kept as evidence');
      child('replay', root);
      assert.equal(onDisk(root), 2, 'fresh replay restores seed + later');
    }],
    ['persistent mismatch: drain fails and memory keeps serving', async root => {
      const store = seeded(root);
      inject({ corrupt: 1000, busyReads: 0, registryFails: true });
      try {
        assert.throws(() => keepCopy(store), /verification failed/);
        await assert.rejects(drainRegistryWrites(), /commit and recovery write failed/);
      } finally { restore(); }
      assert.equal(store.debugState().resources.length, 2, 'edit still in memory');
      store.flushSync();
      assert.equal(onDisk(root), 2, 'commit from memory once the disk works');
      assert.deepEqual(names(root).filter(n => pending.test(n)), [], 'no pending copy left behind');
    }],
    ['transient verify read failure: drain re-verifies, nothing parked', async root => {
      const store = seeded(root);
      inject({ corrupt: 0, busyReads: 1, registryFails: true });
      try {
        assert.throws(() => keepCopy(store), (e: any) => e?.code === 'EBUSY');
        await drainRegistryWrites();
      } finally { restore(); }
      assert.equal(copies(root).length, 1);
      assert.ok(!names(root).some(n => /\.(invalid|conflict|inaccessible)/.test(n)), 'good bytes are never parked');
      child('replay', root);
      assert.equal(onDisk(root), 2);
    }],
    ['peer consumed the unverified copy: republish is acknowledged, never applied twice', async root => {
      const store = seeded(root);
      inject({ corrupt: 0, busyReads: 1, registryFails: true });
      try {
        assert.throws(() => keepCopy(store), (e: any) => e?.code === 'EBUSY');
        child('replay', root); // peer replays and removes the copy
        assert.equal(onDisk(root), 2);
        await drainRegistryWrites();
      } finally { restore(); }
      child('replay', root);
      assert.equal(onDisk(root), 2, 'later stays one resource');
      assert.deepEqual(names(root).filter(n => n.startsWith('.registry-pending-')), [], 'no leftover or parked copy');
    }],
    ['failed base repair blocks dependent copies; drain then recovers both in order (Steward 1292 prefix probe)', async root => {
      const store = seeded(root);
      const f: Fault = { corrupt: 1, busyReads: 0, registryFails: false, blockReplace: true };
      inject(f);
      try {
        assert.throws(() => keepCopy(store), /verification failed/);
        const link = (store as any).debugState().links.find((l: any) => l.threadId === 'later');
        (store as any).detach('later', link.resourceId);
        assert.throws(() => keepCopy(store), /earlier unverified copy/, 'a dependent edit is never spilled past the unverified base');
        assert.ok(copies(root).length <= 1, 'no dependent copy on disk');
        child('replay', root); // a peer sees at most the broken base
        assert.deepEqual(names(root).filter(n => n.endsWith('.conflict')), [], 'peer parks no dependent edit');
      } finally { restore(); }
      (store as any).savePending(); // repairs the base, then copies the detach, both verified
      child('replay', root);
      const reg = JSON.parse(realRead(path.join(root, 'registry.json'), 'utf8'));
      assert.deepEqual(reg.links.filter((l: any) => l.threadId === 'later').map((l: any) => !!l.detachedAt), [true], 'detach recovered after its base');
      assert.deepEqual(names(root).filter(n => n.endsWith('.conflict')), [], 'no false conflict');
      assert.equal(onDisk(root), 2);
    }],
    ['process exit with known mismatch: exit hook saves a verified copy', async root => {
      child('exit', root);
      const saved = copies(root);
      assert.equal(saved.length, 1);
      assert.equal(saved[0].changes.resources.length, 1);
      child('replay', root);
      assert.equal(onDisk(root), 2);
    }],
  ];
  for (const [name, run] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-verify-'));
    try { await run(root); console.log(`  ok: ${name}`); }
    finally { restore(); fs.rmSync(root, { recursive: true, force: true }); }
  }
  console.log('PASS: no clean drain or exit without a commit or a verified recovery copy');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
