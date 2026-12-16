// Behavioral regressions for #1257 desk FIX round 1: outside writers without
// a new commitId, warnings on every failure, verified recovery, inaccessible
// spill isolation, timestamp order after rebase, startup replay retry,
// claim/editor owner evidence (never stealing an uncertain claim) and
// generation evidence on filesystems without inode numbers.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResourceStore, replayRegistryAtStartup } from './resource-store';
import { rebase, testHooks } from './registry-commit';
import { generationHooks, registryGeneration } from './registry-generation';

const pendingRe = /^\.registry-pending-[0-9a-f-]{36}$/;
const warnings: string[] = [];
const warn = console.warn, error = console.error;
console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
console.error = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
const count = (re: RegExp) => warnings.filter(w => re.test(w)).length;

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-recovery-'));
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
  try {
    // 1. Outside writer: unchanged commitId, then absent commitId. Edits keep
    //    landing, the outside writer's data is never overwritten, every
    //    outside rewrite warns, and no recovery file is left behind.
    {
      const dir = path.join(root, 'outside');
      const file = path.join(dir, 'registry.json');
      const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
      const store = createResourceStore({ rootDir: dir, workspacePath: dir });
      store.registerArtifact('t', { id: 'a', title: 'A' }); store.flushSync();
      const first = read();
      const commit = first.commitId;
      assert.match(commit, /^[0-9a-f-]{36}$/);
      store.registerArtifact('t', { id: 'b', title: 'B' });          // pending, base now stale
      const outsideRow = { ...first.resources[0], id: 'res_outsidewriter01', title: 'outside unchanged-commit row' };
      fs.writeFileSync(file, JSON.stringify({ ...first, resources: [...first.resources, outsideRow] }));
      assert.equal(read().commitId, commit, 'outside writer kept the commitId');
      store.flushSync();
      let now = read();
      assert.notEqual(now.commitId, commit);
      assert.ok(now.resources.some((r: any) => r.id === 'res_outsidewriter01'), 'outside row kept');
      assert.equal(now.links.filter((l: any) => l.threadId === 't').length, 2, 'local edit replayed');
      assert.equal(count(/outside writer without a new commit ID/), 1);
      // Absent commitId (older writer format).
      store.registerArtifact('t', { id: 'c', title: 'C' });
      const { commitId: _drop, ...legacy } = read();
      legacy.resources.push({ ...outsideRow, id: 'res_outsidelegacy01', title: 'outside legacy row' });
      fs.writeFileSync(file, JSON.stringify(legacy));
      store.flushSync();
      now = read();
      assert.ok(now.resources.some((r: any) => r.id === 'res_outsidelegacy01'));
      assert.ok(now.resources.some((r: any) => r.id === 'res_outsidewriter01'));
      assert.equal(now.links.filter((l: any) => l.threadId === 't').length, 3);
      assert.equal(count(/outside writer without a new commit ID/), 2, 'warned on every outside rewrite');
      // Continued edits after the external rewrite use the normal path.
      for (const id of ['d', 'e']) { store.registerArtifact('t', { id, title: id }); store.flushSync(); }
      assert.equal(read().links.filter((l: any) => l.threadId === 't').length, 5);
      assert.equal(count(/outside writer without a new commit ID/), 2);
      assert.ok(!fs.readdirSync(dir).some(n => pendingRe.test(n)), 'recovery copy acknowledged');
      assert.ok(!(read().recovered || []).some((id: string) => fs.existsSync(path.join(dir, `.registry-pending-${id}`))));
    }

    // 2. Scheduled flush: outside rewrite while the registry rename keeps
    //    failing. Every failure warns, the edit goes to verified recovery
    //    (survives a crash), replay keeps retrying with backoff, then lands.
    {
      const dir = path.join(root, 'scheduled');
      const file = path.join(dir, 'registry.json');
      const store = createResourceStore({ rootDir: dir, workspacePath: dir });
      store.registerArtifact('s', { id: 'base', title: 'base' }); store.flushSync();
      const originalTimer = global.setTimeout;
      const rename = fs.renameSync;
      const timers: Array<{ run: () => void; delay: number }> = [];
      let blocked = true;
      try {
        global.setTimeout = ((run: () => void, delay: number) => { timers.push({ run, delay }); return { unref() {} }; }) as unknown as typeof setTimeout;
        fs.renameSync = (from, to) => {
          if (to === file && blocked) throw Object.assign(new Error('io'), { code: 'EIO' });
          rename(from, to);
        };
        store.registerArtifact('s', { id: 'pending', title: 'pending' });
        const outside = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...outside, resources: [...outside.resources, { ...outside.resources[0], id: 'res_outsidesched01' }] }));
        const before = count(/Scheduled registry flush failed/);
        timers.shift()!.run();                                      // non-transient: warn + spill
        assert.equal(count(/Scheduled registry flush failed/), before + 1);
        const spills = fs.readdirSync(dir).filter(n => pendingRe.test(n));
        assert.equal(spills.length, 1, 'edit kept in verified recovery');
        assert.ok(JSON.parse(fs.readFileSync(path.join(dir, spills[0]), 'utf8')).changes.links.length >= 1);
        const replayWarnings = count(/recovery replay failed/);
        const delays: number[] = [];
        for (let i = 0; i < 3; i++) { const t = timers.shift()!; delays.push(t.delay); t.run(); }
        assert.deepEqual(delays, [1000, 2000, 4000], 'replay retried with backoff');
        assert.equal(count(/recovery replay failed/), replayWarnings + 3, 'warned on every failure');
        blocked = false;
        timers.shift()!.run();
        const done = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.ok(done.resources.some((r: any) => r.id === 'res_outsidesched01'), 'outside writer kept');
        assert.equal(done.links.filter((l: any) => l.threadId === 's').length, 2);
        assert.ok(!fs.readdirSync(dir).some(n => pendingRe.test(n)));
        assert.equal(timers.length, 0, 'replay stops after success');
      } finally { global.setTimeout = originalTimer; fs.renameSync = rename; }
    }

    // 3. Inaccessible spills are isolated (parked, bytes kept) and the
    //    publication continues; transiently locked spills stay in place and
    //    replay once readable; an unparkable spill is kept and skipped.
    {
      const dir = path.join(root, 'spills');
      const file = path.join(dir, 'registry.json');
      const store = createResourceStore({ rootDir: dir, workspacePath: dir });
      const spillOne = (thread: string) => {
        store.registerArtifact(thread, { id: thread, title: thread }); store.savePending();
        return fs.readdirSync(dir).filter(n => pendingRe.test(n)).find(n => fs.readFileSync(path.join(dir, n), 'utf8').includes(`"${thread}"`))!;
      };
      const denied = spillOne('denied');
      const locked = spillOne('locked');
      const ok = spillOne('readable');
      const deniedBytes = fs.readFileSync(path.join(dir, denied));
      const open = fs.openSync, readFile = fs.readFileSync;
      const fault = (p: any) => {
        const name = path.basename(String(p));
        if (name === denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        if (name === locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      };
      try {
        fs.openSync = ((p: any, ...rest: any[]) => { fault(p); return (open as any)(p, ...rest); }) as typeof fs.openSync;
        fs.readFileSync = ((p: any, ...rest: any[]) => { fault(p); return (readFile as any)(p, ...rest); }) as typeof fs.readFileSync;
        store.registerArtifact('live', { id: 'live', title: 'live' });
        store.flushSync();                                          // must not throw
      } finally { fs.openSync = open; fs.readFileSync = readFile; }
      let reg = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const t of ['readable', 'live']) assert.ok(reg.links.some((l: any) => l.threadId === t), t);
      assert.ok(!reg.links.some((l: any) => l.threadId === 'denied'));
      assert.deepEqual(fs.readFileSync(path.join(dir, denied + '.inaccessible')), deniedBytes, 'inaccessible spill parked with identical bytes');
      assert.ok(fs.existsSync(path.join(dir, locked)), 'transiently locked spill kept in place');
      assert.ok(!fs.existsSync(path.join(dir, ok)));
      store.flushSync();                                            // lock gone: replays
      reg = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(reg.links.some((l: any) => l.threadId === 'locked'));
      assert.ok(!fs.existsSync(path.join(dir, locked)));
      // Park itself fails: keep the file where it is and continue.
      const stuck = spillOne('stuck');
      const rename = fs.renameSync, link = fs.linkSync;
      try {
        fs.openSync = ((p: any, ...rest: any[]) => { if (path.basename(String(p)) === stuck) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return (open as any)(p, ...rest); }) as typeof fs.openSync;
        // Parking moves by hard link (no-clobber) with a unique-name rename fallback: fail both.
        fs.linkSync = (from, to) => { if (path.basename(String(from)) === stuck) throw Object.assign(new Error('ro'), { code: 'EROFS' }); link(from, to); };
        fs.renameSync = (from, to) => { if (path.basename(String(from)) === stuck) throw Object.assign(new Error('ro'), { code: 'EROFS' }); rename(from, to); };
        store.registerArtifact('after', { id: 'after', title: 'after' }); store.flushSync();
      } finally { fs.openSync = open; fs.renameSync = rename; fs.linkSync = link; }
      assert.ok(fs.existsSync(path.join(dir, stuck)), 'unparkable spill kept');
      assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).links.some((l: any) => l.threadId === 'after'));
      store.flushSync();
      assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).links.some((l: any) => l.threadId === 'stuck'), 'kept spill replays later');
    }

    // 4. Conflict timestamp order after rebase: fields stored after
    //    updatedAt compare against the published timestamp, not the one this
    //    loop just wrote. Newer local wins; older local loses.
    {
      const row = (updatedAt: string, title: string, metadata: Record<string, unknown>) => ({
        id: 'res_timestamporder01', kind: 'file', origin: 'user_upload', locator: { type: 'artifact' },
        workspaceScope: path.resolve(root), status: 'available', createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt, title, metadata,
      }) as any;
      const empty = () => ({ schemaVersion: 1 as const, resources: [] as any[], links: [], versions: [], provenance: [] });
      const base = row('2026-01-01T00:00:00.000Z', 'base', { status: 'base' });
      for (const [localAt, wins] of [['2026-01-03T00:00:00.000Z', true], ['2026-01-01T12:00:00.000Z', false]] as const) {
        const target = empty(); target.resources.push(row('2026-01-02T00:00:00.000Z', 'disk', { status: 'disk' }));
        const local = row(localAt, 'local', { status: 'local' });
        rebase(target as any, { id: 'x', before: [base], changes: { ...empty(), resources: [local] } as any });
        const merged = target.resources[0];
        assert.equal(merged.metadata.status, wins ? 'local' : 'disk', `metadata after rebase (local ${wins ? 'newer' : 'older'})`);
        assert.equal(merged.title, wins ? 'local' : 'disk');
        assert.equal(merged.updatedAt, wins ? localAt : '2026-01-02T00:00:00.000Z');
      }
    }

    // 5. Startup replay retries with backoff instead of once, then hands off
    //    to background replay; a real held claim clears and replay lands.
    {
      const fails = (n: number) => {
        let calls = 0, background = 0;
        return { store: { flushSync() { if (++calls <= n) throw Object.assign(Error('busy'), { code: 'EBUSY' }); }, retryRecoveryInBackground() { background++; } },
          get calls() { return calls; }, get background() { return background; } };
      };
      const slept: number[] = [];
      const sleep = async (ms: number) => { slept.push(ms); };
      const twice = fails(2);
      assert.equal(await replayRegistryAtStartup(twice.store as any, { attempts: 6, baseMs: 100, sleep }), true);
      assert.equal(twice.calls, 3);
      assert.ok(slept[0] >= 100 && slept[0] < 130 && slept[1] >= 200 && slept[1] < 230, `backoff ${slept}`);
      const never = fails(99);
      const before = count(/Startup registry replay failed/);
      assert.equal(await replayRegistryAtStartup(never.store as any, { attempts: 4, baseMs: 1, sleep: async () => {} }), false);
      assert.equal(never.calls, 4);
      assert.equal(never.background, 1, 'continues in the background');
      assert.equal(count(/Startup registry replay failed/), before + 4, 'warns on every attempt');

      const dir = path.join(root, 'startup');
      const writer = createResourceStore({ rootDir: dir, workspacePath: dir });
      writer.registerArtifact('boot', { id: 'boot', title: 'boot' }); writer.savePending();
      const claim = path.join(dir, `.registry-claim-${sleeper.pid}-cccccccc-cccc-cccc-cccc-cccccccccccc`);
      fs.writeFileSync(claim, JSON.stringify({ pid: sleeper.pid, start: Date.now() }));
      const booted = createResourceStore({ rootDir: dir, workspacePath: dir });
      let attempts = 0;
      const ok = await replayRegistryAtStartup(booted, { attempts: 5, baseMs: 1, sleep: async () => { if (++attempts === 2) fs.unlinkSync(claim); } });
      assert.equal(ok, true);
      assert.equal(attempts, 2, 'first attempts were busy, then replay succeeded');
      assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8')).links.some((l: any) => l.threadId === 'boot'));
      assert.ok(!fs.readdirSync(dir).some(n => pendingRe.test(n)));
    }

    // 6. Owner evidence on claims and editing markers. A marker whose owner
    //    started after it was recorded (PID reuse) is retired; a live owner
    //    keeps it; an owner that cannot be identified keeps it and its claim
    //    is never stolen, while the pending edit stays safe in recovery.
    {
      const dir = path.join(root, 'claims');
      const store = createResourceStore({ rootDir: dir, workspacePath: dir });
      store.registerArtifact('c', { id: 'seed', title: 'seed' }); store.flushSync();
      const realNow = Date.now;
      const probe = testHooks.probe;
      try {
        const ownPrevious = path.join(dir, `.registry-claim-${process.pid}-dddddddd-dddd-dddd-dddd-dddddddddddd`);
        fs.writeFileSync(ownPrevious, JSON.stringify({ pid: process.pid, start: Math.round(performance.timeOrigin) - 60_000 }));
        store.registerArtifact('c', { id: 'own', title: 'own' }); store.flushSync();
        assert.ok(!fs.existsSync(ownPrevious), 'claim of an earlier process with this PID retired');

        Date.now = () => realNow() + 120_000;                    // markers are older than the probe threshold
        testHooks.clearProbes();
        const actual = testHooks.probe(sleeper.pid!);
        assert.ok(actual && actual > 0, 'real process identity probe works');
        const staleEditor = path.join(dir, `.registry-editing-${sleeper.pid}-eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee`);
        const liveEditor = path.join(dir, `.registry-editing-${sleeper.pid}-ffffffff-ffff-ffff-ffff-ffffffffffff`);
        fs.writeFileSync(staleEditor, JSON.stringify({ pid: sleeper.pid, start: actual! - 600_000 }));
        fs.writeFileSync(liveEditor, JSON.stringify({ pid: sleeper.pid, start: actual! + 50 }));
        store.registerArtifact('c', { id: 'editors', title: 'editors' }); store.flushSync();
        assert.ok(!fs.existsSync(staleEditor), 'stale editor identity (PID reused) retired');
        assert.ok(fs.existsSync(liveEditor), 'live editor kept');
        fs.unlinkSync(liveEditor);

        testHooks.probe = () => undefined;                         // identity unavailable
        const uncertain = path.join(dir, `.registry-claim-${sleeper.pid}-abababab-abab-abab-abab-abababababab`);
        fs.writeFileSync(uncertain, JSON.stringify({ pid: sleeper.pid, start: 1 }));
        store.registerArtifact('c', { id: 'blocked', title: 'blocked' });
        assert.throws(() => store.flushSync(), /busy/);
        assert.ok(fs.existsSync(uncertain), 'uncertain claim never stolen');
        assert.ok(count(/owner identity unavailable; keeping it/) >= 1);
        store.savePending();
        assert.ok(fs.readdirSync(dir).some(n => pendingRe.test(n)), 'blocked edit kept in recovery');
        fs.unlinkSync(uncertain);
        store.flushSync();
        assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8')).links.some((l: any) => l.threadId === 'c' ));
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8')).links.filter((l: any) => l.threadId === 'c').length, 4);
      } finally { Date.now = realNow; testHooks.probe = probe; testHooks.clearProbes(); }
      // New markers carry owner evidence.
      const editingName = () => fs.readdirSync(dir).find(n => n.startsWith(`.registry-editing-${process.pid}-`));
      store.registerArtifact('c', { id: 'evidence', title: 'evidence' });
      const marker = JSON.parse(fs.readFileSync(path.join(dir, editingName()!), 'utf8'));
      assert.deepEqual(marker, { pid: process.pid, start: Math.round(performance.timeOrigin) });
      store.flushSync();
    }

    // 7. Generation evidence without inode numbers: the registry stays
    //    writable and an outside rewrite is still detected.
    {
      const dir = path.join(root, 'noinode');
      const file = path.join(dir, 'registry.json');
      const stat = generationHooks.stat;
      try {
        generationHooks.stat = (p: string) => { const s = stat(p); return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ino: 0n }); };
        const store = createResourceStore({ rootDir: dir, workspacePath: dir });
        store.registerArtifact('n', { id: 'one', title: 'one' }); store.flushSync();
        assert.match(registryGeneration(file)!, /:c[0-9a-f-]{36}:/, 'commitId is the identity evidence');
        store.registerArtifact('n', { id: 'two', title: 'two' }); store.flushSync();
        const published = JSON.parse(fs.readFileSync(file, 'utf8'));
        const { commitId: _c, ...noCommit } = published;
        fs.writeFileSync(file, JSON.stringify(noCommit));
        assert.match(registryGeneration(file)!, /:h[0-9a-f]{64}:/, 'content hash without a commitId');
        store.registerArtifact('n', { id: 'three', title: 'three' }); store.flushSync();
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).links.filter((l: any) => l.threadId === 'n').length, 3);
      } finally { generationHooks.stat = stat; }
    }

    warn('PASS outside writer replay + warnings, scheduled recovery backoff, inaccessible spill isolation, rebase timestamp order, startup replay retry, owner evidence, no-inode generations');
  } finally {
    sleeper.kill();
    await once(sleeper, 'exit').catch(() => undefined);
    console.warn = warn; console.error = error;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
}

void main().catch(e => { console.warn = warn; console.error = error; console.error(e); console.error(warnings.slice(-20).join('\n')); process.exitCode = 1; });
