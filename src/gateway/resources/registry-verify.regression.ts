// A renamed recovery copy is not a verified one (PR #1292, Steward probe
// run_2133e9bf96484024). Repairs and peer parks serialize on the commit
// claim, and a park moves only the bytes it judged, never over evidence
// (#1292 rework, Steward probe 1292-park-c85d). A drain or exit may clear in-memory registry edits
// only after a commit or a copy that reads back byte for byte. Faults are
// injected on the real fs calls; peers and fresh replays run as separate
// processes so they never share this process's registry holder.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResourceStore, drainRegistryWrites } from './resource-store';
import { claimRetry, parkHooks, parkPending, withClaim } from './registry-commit';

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

// Cross-process handshake through marker files (no timing assumptions).
function waitFor(file: string): void {
  const end = Date.now() + 20_000;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw Error(`timed out waiting for ${path.basename(file)}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
const signals = () => process.env.REGISTRY_VERIFY_SIGNALS!;
// A held claim of a live foreign process (the test runner's parent).
function foreignClaim(root: string): string {
  const file = path.join(root, `.registry-claim-${process.ppid}-${crypto.randomUUID()}`);
  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, start: 1 }), { flag: 'wx' });
  return file;
}

async function main(): Promise<void> {
  if (role === 'replay') { createResourceStore({ rootDir: dir, workspacePath: dir }).flushSync(); return; }
  if (role === 'park-peer') {
    // Peer replay that pauses after classifying a pending file as invalid,
    // still holding its claim, immediately before it moves the file.
    parkHooks.beforeMove = (file, reason) => {
      if (reason !== 'invalid') return;
      fs.writeFileSync(path.join(signals(), 'paused'), path.basename(file));
      waitFor(path.join(signals(), 'resume'));
    };
    createResourceStore({ rootDir: dir, workspacePath: dir }).flushSync();
    return;
  }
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
    ['peer parks an invalid copy while the owner repairs it: repair waits for the claim, nothing good is parked (Steward 1292 park probe)', async root => {
      const store = seeded(root);
      inject({ corrupt: 1, busyReads: 0, registryFails: false });
      try { assert.throws(() => keepCopy(store), /verification failed/); } finally { restore(); }
      const sig = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-verify-sig-'));
      const delays = claimRetry.delays;
      try {
        const peer = spawn(process.execPath, ['--import', 'tsx', script, 'park-peer', root], { env: { ...process.env, REGISTRY_VERIFY_SIGNALS: sig }, stdio: ['ignore', 'ignore', 'pipe'] });
        let peerErr = '';
        peer.stderr!.on('data', d => { peerErr += d; });
        const exited = new Promise<number | null>(resolve => peer.on('exit', resolve));
        waitFor(path.join(sig, 'paused'));
        // The peer has judged '{}' invalid and holds its claim. The owner must
        // not rewrite that pathname now: the drain fails closed, memory kept.
        claimRetry.delays = [];
        assert.throws(() => (store as any).savePending(), (e: any) => e?.code === 'EBUSY', 'repair waits for the peer claim');
        assert.equal(store.debugState().resources.length, 2, 'edits still served from memory');
        fs.writeFileSync(path.join(sig, 'resume'), '1');
        assert.equal(await exited, 0, peerErr);
        (store as any).savePending(); // claim free: republish the same id from memory
      } finally { claimRetry.delays = delays; fs.rmSync(sig, { recursive: true, force: true }); }
      const parked = names(root).filter(n => /\.(invalid|conflict|inaccessible)/.test(n));
      assert.equal(parked.length, 1, 'only the invalid bytes are parked');
      assert.equal(realRead(path.join(root, parked[0]), 'utf8'), '{}', 'original invalid evidence preserved');
      assert.equal(copies(root).length, 1, 'the repaired copy stays pending');
      child('replay', root);
      assert.equal(onDisk(root), 2, 'fresh replay restores seed + later');
    }],
    ['contention: a held claim keeps the edits in memory, the retry loses nothing', async root => {
      const store = seeded(root);
      inject({ corrupt: 1, busyReads: 0, registryFails: false });
      try { assert.throws(() => keepCopy(store), /verification failed/); } finally { restore(); }
      const claim = foreignClaim(root);
      const delays = claimRetry.delays;
      try {
        claimRetry.delays = [1, 1];
        assert.throws(() => (store as any).savePending(), (e: any) => e?.code === 'EBUSY');
        assert.throws(() => (store as any).savePending(), (e: any) => e?.code === 'EBUSY', 'still closed on retry while held');
      } finally { claimRetry.delays = delays; fs.rmSync(claim, { force: true }); }
      assert.equal(store.debugState().resources.length, 2, 'memory kept');
      assert.equal(realRead(path.join(root, names(root).find(n => pending.test(n))!), 'utf8'), '{}', 'contended copy untouched');
      (store as any).savePending();
      child('replay', root);
      assert.equal(onDisk(root), 2, 'no loss after the claim is released');
      assert.deepEqual(names(root).filter(n => n.endsWith('.invalid')).map(n => realRead(path.join(root, n), 'utf8')), ['{}']);
    }],
    ['park never replaces earlier evidence and never moves bytes it did not judge', async root => {
      const id = crypto.randomUUID();
      const name = `.registry-pending-${id}`;
      fs.writeFileSync(path.join(root, `${name}.invalid`), 'earlier evidence');
      fs.writeFileSync(path.join(root, name), '{}');
      child('replay', root); // peer judges '{}' invalid; the plain .invalid name is taken
      const parked = names(root).filter(n => n.startsWith(`${name}.invalid`));
      assert.equal(parked.length, 2, 'unique name used');
      assert.equal(realRead(path.join(root, `${name}.invalid`), 'utf8'), 'earlier evidence', 'earlier evidence intact');
      assert.ok(parked.some(n => realRead(path.join(root, n), 'utf8') === '{}'));
      const other = `.registry-pending-${crypto.randomUUID()}`;
      fs.writeFileSync(path.join(root, other), 'rewritten since judged');
      assert.equal(parkPending(root, other, 'conflict', 'bytes that were judged'), false, 'identity re-check refuses');
      assert.equal(realRead(path.join(root, other), 'utf8'), 'rewritten since judged', 'left pending');
      assert.equal(parkPending(root, other, 'conflict', 'rewritten since judged'), true);
      assert.ok(names(root).includes(`${other}.conflict`));
    }],
    ['claim write failure (disk full) leaves no orphan claim; next claim succeeds at once', async root => {
      const realWrite = fs.writeFileSync;
      (fs as any).writeFileSync = (target: any, ...rest: any[]) => {
        if (typeof target === 'number') throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        return (realWrite as any)(target, ...rest);
      };
      try { assert.throws(() => withClaim(root, () => 1), (e: any) => e.code === 'ENOSPC'); }
      finally { (fs as any).writeFileSync = realWrite; }
      assert.deepEqual(names(root).filter(n => n.startsWith('.registry-claim-')), [], 'no orphan claim left behind');
      assert.equal(withClaim(root, () => 7), 7, 'claim reacquired immediately');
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
