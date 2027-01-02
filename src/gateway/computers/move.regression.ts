/**
 * A project moves to another computer and back: files, Git history, staged and
 * unfinished changes, stashes and chats, without secrets. What changed on both
 * sides stops it, and a failure or crash at any step leaves everything as it was.
 * Run: npx tsx src/gateway/computers/move.regression.ts
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-move-')));
const workspace = path.join(root, 'workspace');
const person = path.join(root, 'other computer', 'person');
for (const dir of [workspace, person]) fs.mkdirSync(dir, { recursive: true });
Object.assign(process.env, { PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: workspace, HOME: person, USERPROFILE: person, PROMETHEUS_COMPUTER_DIR: path.join(root, 'self') });

const put = (dir: string, name: string, data: string | Buffer): void => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), data); };
const read = (dir: string, name: string): string => fs.readFileSync(path.join(dir, name), 'utf8');
const has = (dir: string, name: string): boolean => fs.existsSync(path.join(dir, name));
const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const refused = (work: Promise<unknown>, code: string): Promise<void> => assert.rejects(work, (error: any) => { assert.equal(error.code, code, `${error.code}: ${error.message}`); return true; });
/** Everything Git says about a repository. */
const history = (dir: string): string => [git(dir, 'status', '--porcelain=v1', '--branch'), git(dir, 'ls-files', '-v'), git(dir, 'log', '--exclude=refs/prometheus/*', '--all', '--oneline', '--decorate=full'), git(dir, 'diff'), git(dir, 'diff', '--cached'), git(dir, 'stash', 'list', '--format=%H %gs'), git(dir, 'for-each-ref', '--exclude=refs/prometheus/', '--format=%(refname) %(objectname)')].join('\n--\n');
/** Every file below, without what each computer keeps for itself. */
const all = (dir: string): Record<string, string> => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replace(/\\/g, '/')).filter((name) => !/(^|\/)(\.git|\.prometheus[^/]*|node_modules)\//.test(name)).sort().map((name) => [name, crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, name))).digest('hex')]));

async function until<T>(what: string, check: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const quick = process.argv.includes('quick');
/** A project with one of everything. */
function game(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  put(dir, '.gitignore', 'art/\nnode_modules/\n.env\n');
  put(dir, 'src/game.js', 'let speed = 1;\n');
  put(dir, 'win.txt', 'one\r\ntwo\r\n');
  put(dir, 'old name.txt', 'moves\n');
  put(dir, 'gone.txt', 'deleted later\n');
  put(dir, 'cert.pem', 'a key someone committed\n');
  git(dir, '-c', 'core.autocrlf=false', 'add', '-A');
  git(dir, 'commit', '-qm', 'first');
  git(dir, 'tag', 'v1');
  git(dir, 'checkout', '-q', '-b', 'feature/jump');
  put(dir, 'src/jump.js', 'jump();\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'jump');
  git(dir, 'checkout', '-q', 'main');
  put(dir, 'src/game.js', 'let speed = 7;\n');
  git(dir, 'stash', 'push', '-qm', 'faster');
  git(dir, 'remote', 'add', 'origin', 'https://someone:token123@example.com/game.git');
  git(dir, 'config', 'branch.main.remote', 'origin'); git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'core.fsmonitor', 'evil-command');
  put(dir, '.git/hooks/post-checkout', '#!/bin/sh\ntouch hook-ran\n');
  // Staged, not staged, new, deleted, ignored, secret, and made by the computer.
  put(dir, 'src/game.js', 'let speed = 2;\n'); git(dir, 'add', 'src/game.js'); put(dir, 'src/game.js', 'let speed = 3;\n');
  put(dir, 'notes/übersicht.md', 'new\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  put(dir, 'art/hero.png', crypto.randomBytes(300_000));
  put(dir, 'art/copy.png', fs.readFileSync(path.join(dir, 'art/hero.png')));
  put(dir, 'empty.txt', '');
  put(dir, '.env', 'KEY=secret-value');
  put(dir, 'node_modules/x/index.js', 'x');
  put(dir, 'intent.txt', 'not added yet\n'); git(dir, 'add', '-N', 'intent.txt');
  git(dir, 'update-index', '--assume-unchanged', 'win.txt'); git(dir, 'update-index', '--skip-worktree', '.gitignore');
  fs.mkdirSync(path.join(dir, 'saves', 'slot 1'), { recursive: true });
  // A repository of its own inside.
  fs.mkdirSync(path.join(dir, 'tools', 'maker'), { recursive: true });
  git(path.join(dir, 'tools', 'maker'), 'init', '-q', '-b', 'main'); put(dir, 'tools/maker/a.txt', 'a'); git(path.join(dir, 'tools', 'maker'), 'add', '-A'); git(path.join(dir, 'tools', 'maker'), 'commit', '-qm', 'tool');
}

/** The folder part alone, without a connection. */
async function folders(): Promise<void> {
  const { haveOf, pack, survey, toWire, unpack } = await import('./project-move');
  const [mine, theirs] = [{ temp: path.join(root, 'shop a') }, { temp: path.join(root, 'shop b') }];
  const a = path.join(root, 'a', 'my game');
  const b = path.join(root, 'b', 'my game');
  game(a);
  let parcels = 0;
  /** Everything from one folder to the other. `spoil` changes the package on its way. */
  const go = async (from: string, to: string, options: { spoil?: (dir: string) => void; check?: () => void } = {}): Promise<{ kept: string; only: string[]; detached: string[]; names: string[]; bytes: number }> => {
    const into = path.join(root, 'parcels', String(parcels += 1));
    const state = (await survey(mine, from))!;
    const there = await survey(theirs, to);
    const names = await pack(mine, from, { have: haveOf(there && toWire(there)), seal: state.seal, into });
    options.spoil?.(into);
    const bytes = names.reduce((sum, name) => sum + fs.statSync(path.join(into, name)).size, 0);
    const done = await unpack(theirs, to, { from: into, expect: there?.seal ?? null, check: options.check });
    const now = (await survey(theirs, to))!;
    assert.equal(now.digest, state.digest);
    return { ...done, only: now.kept[0]?.only || [], detached: now.kept[0]?.detached || [], names, bytes };
  };

  // ---- a new folder there is the same project, without what must stay ----
  const before = { files: all(a), git: history(a), index: fs.readFileSync(path.join(a, '.git', 'index')) };
  const state = (await survey(mine, a))!;
  // The index first: asking Git for the history can refresh it.
  assert.ok(fs.readFileSync(path.join(a, '.git', 'index')).equals(before.index), 'looking changed the index');
  assert.equal(history(a), before.git, 'looking changed the repository');
  assert.deepEqual(state.left.filter((item) => item.reason !== 'the sign-in in this address').map((item) => item.path).sort(), ['.env', 'node_modules']);
  await go(a, b);
  const { '.env': secret, ...rest } = before.files;
  assert.ok(secret);
  assert.deepEqual(all(b), rest);
  assert.equal(history(b), before.git);
  assert.ok(has(b, 'saves/slot 1'), 'an empty folder was lost');
  assert.equal(history(path.join(b, 'tools', 'maker')), history(path.join(a, 'tools', 'maker')));
  assert.deepEqual([git(b, 'config', 'remote.origin.url'), git(b, 'config', 'branch.main.merge'), git(b, 'config', '--default', 'false', '--get', 'core.autocrlf')], ['https://example.com/game.git', 'refs/heads/main', 'false']);
  assert.throws(() => git(b, 'config', 'core.fsmonitor'), 'a setting that runs a program came along');
  assert.deepEqual([has(b, '.git/hooks/post-checkout'), has(b, 'hook-ran'), has(a, 'hook-ran')], [false, false, false]);
  assert.deepEqual(fs.readdirSync(path.dirname(b)), ['my game'], 'something was left beside it');
  assert.equal(git(b, 'fsck', '--connectivity-only', '--no-dangling'), '');
  assert.ok(!fs.readdirSync(path.join(root, 'parcels', '1')).some((name) => fs.readFileSync(path.join(root, 'parcels', '1', name)).includes('token123')), 'the sign-in was in the package');

  // ---- only what changed goes back, and what it does not know there stays ----
  git(b, 'stash', 'drop', '-q');
  git(b, 'update-index', '--no-skip-worktree', '.gitignore'); git(b, 'add', '-A'); git(b, 'commit', '-qm', 'more there');
  git(b, 'branch', '-qD', 'feature/jump'); git(b, 'branch', 'feature'); git(b, 'checkout', '-q', '-b', 'next');
  fs.renameSync(path.join(b, 'old name.txt'), path.join(b, 'Old Name.txt'));
  put(b, 'src/game.js', 'let speed = 4;\n');
  fs.rmSync(path.join(b, 'notes'), { recursive: true }); put(b, 'notes', 'now a file');
  fs.rmSync(path.join(b, 'empty.txt')); put(b, 'empty.txt/inside.md', 'now a folder');
  put(b, 'art/new.png', crypto.randomBytes(1_000));
  put(b, 'cert.pem', 'a key someone committed\nand replaced\n'); git(b, 'add', 'cert.pem'); git(b, 'commit', '-qm', 'cert');
  // Only staged in the older folder, and a program that watches it.
  put(a, 'win.txt', 'staged only\n'); git(a, 'update-index', '--no-assume-unchanged', 'win.txt'); git(a, 'add', 'win.txt'); put(a, 'win.txt', 'one\r\ntwo\r\n');
  const watcher = process.platform === 'linux' ? null : fs.watch(a, { recursive: true }, () => {});
  watcher?.on('error', () => {});
  const time = Math.floor(fs.statSync(path.join(a, 'art/hero.png')).mtimeMs);
  const back = await go(b, a);
  watcher?.close();
  assert.ok(Math.abs(fs.statSync(path.join(a, 'art/hero.png')).mtimeMs - time) < 3, 'a file that did not change looks new');
  assert.deepEqual(back.only, []);
  assert.equal(git(back.kept, 'show', ':win.txt'), 'staged only', 'what was only staged is gone');
  assert.ok(back.bytes < 60_000, `everything was sent again: ${back.bytes} bytes`);
  assert.deepEqual([all(a), history(a)], [{ ...all(b), '.env': secret }, history(b)]);
  assert.deepEqual([read(a, '.env'), read(a, 'node_modules/x/index.js'), git(a, 'config', 'remote.origin.url')], ['KEY=secret-value', 'x', 'https://someone:token123@example.com/game.git']);
  assert.equal(read(a, 'cert.pem'), 'a key someone committed\nand replaced\n');
  assert.deepEqual([read(back.kept, 'src/game.js'), git(back.kept, 'stash', 'list').includes('faster')], ['let speed = 3;\n', true], 'the folder as it was is not kept whole');
  assert.ok(git(a, 'for-each-ref', '--format=%(refname)', 'refs/prometheus').includes('feature/jump'), 'commits only this side had can be thrown away');
  assert.ok(has(a, '.git/hooks/post-checkout') && !has(a, 'hook-ran'));

  // ---- an older folder that changed meanwhile is not touched ----
  const stale = (await survey(theirs, a))!.seal;
  put(a, 'src/game.js', 'mine\n');
  const parcel = path.join(root, 'parcels', 'stale');
  await pack(mine, b, { have: { contents: [], repos: [] }, seal: (await survey(mine, b))!.seal, into: parcel });
  await refused(unpack(theirs, a, { from: parcel, expect: stale }), 'changed');
  assert.equal(read(a, 'src/game.js'), 'mine\n');
  await refused(unpack(theirs, a, { from: parcel, expect: null }), 'exists');
  await refused(pack(mine, b, { have: { contents: [], repos: [] }, seal: 'x', into: path.join(root, 'parcels', 'x') }), 'changed');

  // ---- one failure at every step: all of it, or exactly what was there ----
  const [c, d] = [path.join(root, 'c'), path.join(root, 'd')];
  const small = (dir: string): void => { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false'); put(dir, '.gitignore', '.env\nnode_modules/\n'); put(dir, 'keep', 'same'); put(dir, 'x', 'old x'); put(dir, 'dir/y', 'old y'); put(dir, 'key.pem', 'old'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one'); put(dir, 'x', 'stashed'); git(dir, 'stash', '-q'); };
  small(c);
  await go(c, d);
  git(c, 'checkout', '-q', '-b', 'two'); put(c, 'x', 'new x'); fs.rmSync(path.join(c, 'dir'), { recursive: true }); put(c, 'dir', 'file now'); put(c, 'key.pem', 'new'); put(c, 'z', 'z'); git(c, 'add', '-A'); git(c, 'commit', '-qm', 'two'); git(c, 'stash', 'drop', '-q'); put(c, 'z', 'zz');
  put(d, '.env', 'only here'); put(d, 'node_modules/m/index.js', 'only here too');
  const base = path.join(root, 'd as it was'), yard = path.join(root, '.prometheus-moves');
  fs.cpSync(d, base, { recursive: true });
  const seen = (dir: string): unknown[] => [all(dir), history(dir)];
  /** What is too much to copy is in one of the two folders, always. */
  const heavy = (): boolean => has(d, 'node_modules/m/index.js') || (fs.existsSync(yard) && fs.readdirSync(yard).some((name) => has(yard, `${name}/old/node_modules/m/index.js`)));
  const again = (): void => { for (const dir of [d, yard]) fs.rmSync(dir, { recursive: true, force: true }); fs.cpSync(base, d, { recursive: true }); };
  const [old, wanted] = [seen(base), [{ ...all(c), '.env': all(d)['.env'] }, history(c)]];
  const io = fs.promises as any;
  let steps = 0;
  const into = path.join(root, 'parcels', 'steps');
  const [from, there] = [(await survey(mine, c))!, (await survey(theirs, d))!];
  await pack(mine, c, { have: haveOf(toWire(there)), seal: from.seal, into });
  for (const step of ['rename', 'copyFile', 'writeFile', 'mkdir', 'open', 'readdir', 'rm', 'utimes', 'lstat']) {
    // There are very many looks at files. Some of them stand for all.
    for (let nth = 1, reached = true; reached && !(quick && nth > 1); nth += step === 'lstat' ? 9 : 1) {
      again();
      const real = io[step];
      let calls = 0;
      reached = false;
      io[step] = async (...args: any[]) => { calls += 1; if (calls === nth) { reached = true; throw Object.assign(new Error('disk error'), { code: 'EIO' }); } return real.apply(fs.promises, args); };
      let failed = false;
      try { await unpack(theirs, d, { from: into, expect: there.seal }); } catch { failed = true; } finally { io[step] = real; }
      if (reached) steps += 1;
      // The next look finishes what one error alone could not.
      await survey(theirs, d);
      assert.deepEqual([...seen(d), heavy()], [...(failed ? old : wanted), true], `${step} ${nth}: half of it stayed`);
    }
  }
  assert.ok(steps > (quick ? 0 : 40), `only ${steps} steps were tried`);
  // Renamed while it is looked at: that is not a folder to count on.
  again();
  { const real = io.rename, away = path.join(root, 'd renamed');
    io.rename = async (one: string, two: string) => { if (two.includes('hashes') && fs.existsSync(d)) fs.renameSync(d, away); return real(one, two); };
    await assert.rejects(survey(theirs, d)).finally(() => { io.rename = real; });
    fs.renameSync(away, d); }
  // Every way back fails as well: the next look still puts it right.
  again();
  { const real = io.rename; io.rename = async (from: string, to: string) => { if (from.endsWith('new') || to === d) throw Object.assign(new Error('disk error'), { code: 'EIO' }); return real(from, to); };
    await assert.rejects(unpack(theirs, d, { from: into, expect: there.seal }), /disk error[\s\S]*for the moment; the next move puts it back/).finally(() => { io.rename = real; }); }
  assert.equal(fs.existsSync(d), false);
  await survey(theirs, d);
  assert.deepEqual(seen(d), old);

  // ---- what is saved in the very last moment counts, and is never lost ----
  again();
  { const real = io.rename; io.rename = async (from: string, to: string) => { if (from === d) { put(d, 'x', 'saved just now'); git(d, 'add', 'x'); put(d, 'x', 'old x'); git(d, 'branch', 'made-just-now'); git(d, 'update-ref', 'refs/stash', 'HEAD', '-m', 'stash made just now', '--create-reflog'); } return real(from, to); };
    await refused(unpack(theirs, d, { from: into, expect: there.seal }), 'changed').finally(() => { io.rename = real; }); }
  assert.deepEqual([git(d, 'show', ':x'), git(d, 'branch', '--list', 'made-just-now').trim(), git(d, 'stash', 'list').includes('made just now'), read(d, '.env')], ['saved just now', 'made-just-now', true, 'only here']);

  assert.equal(fs.existsSync(yard), false, 'something was left beside it');
  // Also a file that never travels: one made just then, and one that is tracked.
  for (const name of ['made.key', 'key.pem']) {
    again();
    const real = io.rename; io.rename = async (from: string, to: string) => { if (from === d) put(d, name, 'saved just now'); return real(from, to); };
    await unpack(theirs, d, { from: into, expect: there.seal }).finally(() => { io.rename = real; });
    assert.deepEqual([read(d, name), read(d, 'x'), read(d, '.env')], ['saved just now', 'new x', 'only here']);
  }

  // ---- a file that cannot be read is not left out quietly ----
  { const real = io.lstat; io.lstat = async (name: string, ...rest: any[]) => { if (name === path.join(c, 'keep')) throw Object.assign(new Error('disk error'), { code: 'EIO' }); return real(name, ...rest); };
    await assert.rejects(survey(mine, c), /disk error/).finally(() => { io.lstat = real; }); }

  // ---- a folder of someone else beside it, also with a name like ours ----
  again();
  put(root, '.prometheus-moves/0123abcd/new/mine.txt', 'my notes'); put(root, '.prometheus-moves/.gitignore', 'my rules');
  const first = await go(c, d);
  // Nothing removes a kept folder by itself, however old it is.
  put(c, 'z', 'zzz'); const second = await go(c, d);
  const now = Date.now;
  Date.now = () => now() + 400 * 86_400_000;
  put(c, 'z', 'zz'); const last = await go(c, d).finally(() => { Date.now = now; });
  assert.deepEqual((await survey(theirs, d))!.kept, [last, second, first].map(({ kept }) => ({ folder: kept, only: [], detached: [] })));
  assert.equal(read(first.kept, 'x'), 'old x');
  assert.deepEqual([read(root, '.prometheus-moves/0123abcd/new/mine.txt'), read(root, '.prometheus-moves/.gitignore')], ['my notes', 'my rules']);

  // ---- a local version of what Git has stays in use, and what has no place is told ----
  const [l1, l2] = [path.join(root, 'local a'), path.join(root, 'local b')];
  small(l1); put(l1, 'quiet.key', 'committed'); put(l1, 'seen.key', 'committed'); git(l1, 'add', '-Af'); git(l1, 'commit', '-qm', 'keys');
  git(l1, 'update-index', '--assume-unchanged', 'quiet.key'); git(l1, 'update-index', '--skip-worktree', 'seen.key');
  await go(l1, l2);
  put(l2, 'quiet.key', 'local 1'); put(l2, 'seen.key', 'local 2'); put(l2, 'new.key', 'local 3'); put(l2, 'gone.key', 'local 4');
  put(l1, 'new.key', 'committed later'); put(l1, 'gone.key', 'committed later'); git(l1, 'add', '-Af'); git(l1, 'commit', '-qm', 'more keys'); fs.rmSync(path.join(l1, 'gone.key'));
  const told = await go(l1, l2);
  assert.deepEqual([...['quiet.key', 'seen.key', 'new.key'].map((name) => read(l2, name)), has(l2, 'gone.key')], ['local 1', 'local 2', 'local 3', false]);
  assert.deepEqual([told.only, read(told.kept, 'gone.key'), read(told.kept, 'new.key')], [['gone.key'], 'local 4', 'local 3']);

  // ---- links in what only this computer has ----
  const [k1, k2, shared] = ['links a', 'links b', 'shared'].map((name) => path.join(root, name));
  put(k1, 'code', '1'); put(shared, 'model.bin', 'big'); put(k2, 'code', '0');
  const leaving = async (from: string, to: string, exclude = ['local']): Promise<string> => {
    const parcelTo = path.join(root, 'parcels', String(parcels += 1));
    const [one, two] = [(await survey(mine, from, exclude))!, (await survey(theirs, to, exclude))!];
    await pack(mine, from, { exclude, have: haveOf(toWire(two)), seal: one.seal, into: parcelTo });
    return (await unpack(theirs, to, { from: parcelTo, expect: two.seal, exclude })).kept;
  };
  put(k2, 'local/prefs', 'p'); put(k2, 'local/deep/own.txt', 'own');
  fs.symlinkSync(shared, path.join(k2, 'local', 'models'), 'junction'); fs.symlinkSync(path.join(k2, 'local', 'deep'), path.join(k2, 'local', 'inner'), 'junction');
  await leaving(k1, k2);
  assert.deepEqual([read(k2, 'code'), read(k2, 'local/prefs'), read(k2, 'local/models/model.bin'), read(k2, 'local/inner/own.txt'), read(shared, 'model.bin')], ['1', 'p', 'big', 'own', 'big']);
  assert.deepEqual((await survey(theirs, k2, ['local']))!.kept.map((item) => item.only), [[]]);
  // What had no place is told until someone puts it back, whatever kind it is.
  const [o1, o2, away] = ['only a', 'only b', 'conf/local'].map((name, i) => (i < 2 ? path.join(root, name) : name));
  const onlyThere = async (): Promise<string[]> => (await survey(theirs, o2, [away]))!.kept[0].only;
  put(o1, 'conf', 'a file now'); put(o2, 'conf/local/deep/own.txt', 'own'); fs.symlinkSync(shared, path.join(o2, 'conf', 'local', 'models'), 'junction');
  const displaced = await leaving(o1, o2, [away]);
  assert.deepEqual(await onlyThere(), [away]);
  fs.rmSync(path.join(o2, 'conf')); put(o2, 'conf/local/deep/own.txt', 'own');
  assert.deepEqual(await onlyThere(), [away], 'the link in it is not back yet');
  fs.symlinkSync(shared, path.join(o2, 'conf', 'local', 'models'), 'junction'); put(o2, 'conf/local/more', 'since then');
  assert.deepEqual(await onlyThere(), []);
  put(o2, 'conf/local/deep/own.txt', 'new');
  assert.deepEqual([await onlyThere(), read(displaced, 'conf/local/deep/own.txt')], [[away], 'own']);

  // ---- a name for its own folder that an earlier move had ----
  const [h1, h2] = ['had a', 'had b'].map((name) => path.join(root, name)); put(h1, 'f', 'new'); put(h2, 'f', 'only old');
  const hadKept = await leaving(h1, h2);
  const { randomBytes } = crypto, { mkdir } = fs.promises; let taken = 0;
  (crypto as any).randomBytes = (size: number) => (size === 4 && taken < 3 ? Buffer.from(path.basename(path.dirname(hadKept)), 'hex') : randomBytes(size));
  (fs.promises as any).mkdir = async (dir: string, options?: any) => { try { return await mkdir(dir, options); } catch (error: any) { if (error.code === 'EEXIST' && dir === path.dirname(hadKept)) taken += 1; throw error; } };
  try { await go(h1, path.join(root, 'had c')); } finally { (crypto as any).randomBytes = randomBytes; (fs.promises as any).mkdir = mkdir; }
  assert.equal(taken, 3, 'the name was never offered');
  assert.deepEqual([read(hadKept, 'f'), (await survey(theirs, h2, ['local']))!.kept.length], ['only old', 1]);

  // ---- other working folders of its Git repository stay, and go on with it when it comes back ----
  const [w1, w2, side, busy] = ['tree a', 'tree b', 'tree side', 'tree busy'].map((name) => path.join(root, name));
  const inner = path.join(w1, '.trees', 'inner');
  small(w1); for (const [name, at] of [['side', side], ['busy', busy], ['inner', inner]]) git(w1, 'worktree', 'add', '-q', '-b', name, at);
  put(side, 'x', 'staged'); git(side, 'add', 'x'); put(side, 'new', 'not added'); put(inner, 'x', 'inner work');
  const { OTHER_FOLDER } = await import('./project-move');
  assert.deepEqual((await survey(mine, w1))!.left.filter((item) => item.reason === OTHER_FOLDER).map((item) => item.path).sort(), ['.trees/inner', side, busy].sort());
  await go(w1, w2);
  assert.deepEqual([git(w2, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), has(w2, '.trees/inner'), has(w2, '.git/worktrees')], ['busy\ninner\nmain\nside', false, false]);
  // There one branch goes on, and the project ends up on another one that a folder here is on.
  const was = git(busy, 'rev-parse', 'HEAD');
  git(w2, 'checkout', '-q', 'busy'); put(w2, 'x', 'done there'); git(w2, 'commit', '-qam', 'there'); git(w2, 'checkout', '-q', 'inner');
  // Work in one of them does not stop while the project comes back.
  const lfs = (dir: string, data: string): string => { const id = crypto.createHash('sha256').update(data).digest('hex'); put(dir, `.git/lfs/objects/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`, data); return `.git/lfs/objects/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`; };
  // Newer versions of Git can write a relative path there.
  const kept2 = path.resolve(git(busy, 'rev-parse', '--absolute-git-dir'));
  put(kept2, 'gitdir', `${path.relative(kept2, path.join(busy, '.git')).replace(/\\/g, '/')}\n`);
  let late = 0, large = '';
  const returned = await go(w2, w1, { check: () => { put(side, 'late', `late ${late += 1}`); git(side, 'add', 'late'); large = lfs(w1, `large ${late}`); } });
  // Told by every look after it, so a lost answer hides nothing.
  assert.deepEqual(returned.detached.sort(), [busy, inner].sort());
  assert.equal(read(w1, large), `large ${late}`);
  assert.deepEqual([git(side, 'symbolic-ref', 'HEAD'), git(side, 'status', '--porcelain'), git(side, 'show', ':late'), git(side, 'show', ':x')], ['refs/heads/side', 'A  late\nM  x\n?? new', `late ${late}`, 'staged']);
  assert.deepEqual([git(busy, 'rev-parse', 'HEAD'), git(busy, 'status', '--porcelain'), git(w1, 'log', '-1', '--format=%s', 'busy')], [was, '', 'there']);
  assert.deepEqual([read(inner, 'x'), git(inner, 'status', '--porcelain'), git(w1, 'symbolic-ref', 'HEAD')], ['inner work', 'M x', 'refs/heads/inner']);
  git(side, 'commit', '-qm', 'goes on');
  assert.equal(git(w1, 'log', '-1', '--format=%s', 'side'), 'goes on');
  assert.equal(git(w1, 'fsck', '--connectivity-only', '--no-dangling'), '');
  git(busy, 'checkout', '-q', 'busy');
  assert.deepEqual((await survey(theirs, w1))!.kept[0].detached, [inner], 'one that is on a branch again');

  // ---- one that cannot go on with what comes stops it, and everything stays ----
  const stays = async (code: string): Promise<void> => { const now = [history(w1), history(side), read(inner, 'x')]; await refused(go(w2, w1), code); assert.deepEqual([history(w1), history(side), read(inner, 'x')], now); };
  await go(w1, w2);
  put(side, 'x', 'side x'); git(side, 'commit', '-qam', 'side x'); await go(w1, w2);
  assert.throws(() => git(side, 'rebase', 'busy'));
  put(w2, 'keep', 'newer there');
  await stays('unfinished');
  git(side, 'rebase', '--abort');
  git(side, 'checkout', '-q', '--orphan', 'topic'); git(w2, 'branch', 'topic');
  await stays('branch_taken');
  git(side, 'checkout', '-q', '-f', 'side');
  put(w2, '.trees/inner/ordinary', 'a file');
  await stays('folder_taken');
  fs.rmSync(path.join(w2, '.trees'), { recursive: true });
  await go(w2, w1);
  assert.deepEqual([read(w1, 'keep'), read(inner, 'x'), git(side, 'symbolic-ref', 'HEAD')], ['newer there', 'inner work', 'refs/heads/side']);
  // The same branch for this disk, with another capital.
  if (git(w1, 'config', '--default', 'false', '--get', 'core.ignorecase') === 'true') {
    git(side, 'checkout', '-q', '--orphan', 'Fresh'); git(w2, 'checkout', '-q', '-b', 'fresh');
    await stays('branch_taken');
    git(side, 'checkout', '-q', '-f', 'side'); git(w2, 'checkout', '-q', 'inner'); git(w2, 'branch', '-qD', 'fresh');
    // Only written otherwise there. Git finds it by its exact name once it packs them.
    const at = git(side, 'rev-parse', 'HEAD');
    git(w2, 'branch', '-m', 'side', 'between'); git(w2, 'branch', '-m', 'between', 'Side');
    assert.ok((await go(w2, w1)).detached.includes(side));
    git(w1, 'pack-refs', '--all');
    assert.equal(git(side, 'rev-parse', 'HEAD'), at);
    git(w1, 'branch', '-m', 'Side', 'between'); git(w1, 'branch', '-m', 'between', 'side'); git(side, 'checkout', '-q', 'side'); await go(w1, w2);
  }
  // Told by the name it has now.
  git(w2, 'checkout', '-q', 'side'); assert.ok((await go(w2, w1)).detached.includes(side));
  git(w1, 'worktree', 'move', side, `${side} 2`);
  assert.ok((await survey(theirs, w1))!.kept[0].detached.includes(`${side} 2`));
  // One in a folder that is left out: that folder stays whole, or the move stops.
  const [x1, x2] = ['out a', 'out b'].map((name) => path.join(root, name)), within = path.join(x1, 'trees', 'side');
  small(x1); git(x1, 'worktree', 'add', '-q', '-b', 'topic', within); put(within, 'x', 'staged'); git(within, 'add', 'x'); put(within, 'x', 'working');
  put(x2, 'x', 'older'); await leaving(x1, x2, ['trees']); put(x2, 'x', 'back'); await leaving(x2, x1, ['trees']);
  const intact = (): void => assert.deepEqual([read(within, 'x'), git(within, 'show', ':x'), git(within, 'symbolic-ref', 'HEAD')], ['working', 'staged', 'refs/heads/topic']);
  intact();
  put(x2, 'trees/README.md', 'beside it'); git(x2, 'add', '-Af'); git(x2, 'commit', '-qm', 'readme');
  await refused(leaving(x2, x1, ['trees']), 'folder_taken');
  intact();
  // Removed while the new one was built: Git does not know it any more.
  const [r1, r2, gone] = ['removed a', 'removed b', 'removed side'].map((name) => path.join(root, name));
  small(r1); git(r1, 'worktree', 'add', '-q', '-b', 'topic', gone); await go(r1, r2); put(r2, 'x', 'back');
  const moves = path.join(root, '.prometheus-moves');
  await go(r2, r1, { check: () => { if (has(gone, '.git') && fs.readdirSync(moves).some((name) => has(moves, `${name}/new/.git/worktrees`))) git(r1, 'worktree', 'remove', '--force', gone); } });
  assert.equal(has(gone, '.git'), false);
  git(r1, 'switch', '-q', 'topic');
  // The project was put somewhere else, with a link in its old place.
  const [m1, m2, m3] = ['link old', 'link new', 'link there'].map((name) => path.join(root, name));
  small(m1); git(m1, 'worktree', 'add', '-q', '-b', 'topic', path.join(m1, 'in')); fs.renameSync(m1, m2); fs.symlinkSync(m2, m1, 'junction');
  assert.deepEqual((await survey(mine, m2))!.left.filter((item) => item.reason === OTHER_FOLDER).map((item) => item.path), ['in']);
  await go(m2, m3); put(m3, 'x', 'back'); await go(m3, m2);
  assert.deepEqual([read(m2, 'x'), git(path.join(m2, 'in'), 'status', '--porcelain', '--branch')], ['back', '## topic']);

  // ---- a repository inside it that only got capitals ----
  const [n1, n2] = [path.join(root, 'nest a'), path.join(root, 'nest b')];
  put(n1, 'readme', 'x'); small(path.join(n1, 'Library'));
  await go(n1, n2);
  git(path.join(n1, 'Library'), 'config', 'user.note', 'mine'); put(n1, 'Library/.env', 'local');
  fs.renameSync(path.join(n2, 'Library'), path.join(n2, 'LIBRARY')); put(n2, 'LIBRARY/x', 'changed');
  await go(n2, n1);
  assert.deepEqual([fs.readdirSync(n1).sort(), git(path.join(n1, 'LIBRARY'), 'config', 'user.note'), read(n1, 'LIBRARY/x'), read(n1, 'LIBRARY/.env')], [['LIBRARY', 'readme'], 'mine', 'changed', 'local']);

  // ---- large files Git LFS keeps ----
  const [e1, e2] = [path.join(root, 'lfs a'), path.join(root, 'lfs b')];
  small(e1); const one = lfs(e1, 'large one');
  await go(e1, e2);
  assert.equal(read(e2, one), 'large one');
  put(e1, 'image.raw', 'large one'); const two = lfs(e1, 'large two');
  await go(e1, e2);
  assert.deepEqual([read(e2, 'image.raw'), read(e2, two)], ['large one', 'large two']);
  // Half a download is not that file.
  put(e2, two, 'large'); put(e1, 'x', 'and more');
  await go(e1, e2);
  assert.equal(read(e2, two), 'large two');
  const { holds } = await import('./project-move');
  const third = lfs(e1, 'large three');
  assert.equal(holds(toWire((await survey(theirs, e2))!), toWire((await survey(mine, e1))!)), false, 'a missing large file counted as there');
  await go(e1, e2);
  assert.equal(read(e2, third), 'large three');

  // ---- only which files can be run changed ----
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(e1, 'keep'), 0o755);
    assert.equal(holds(toWire((await survey(theirs, e2))!), toWire((await survey(mine, e1))!)), false);
    await go(e1, e2);
    assert.ok(fs.statSync(path.join(e2, 'keep')).mode & 0o100);
  }

  // ---- the program dies halfway: the next look puts it back ----
  /** Dies right before the rename that fits, in `work`. */
  const die = (work: string, when: string): void => {
    const child = `const m=require(${JSON.stringify(path.join(__dirname, 'project-move.ts'))});const fs=require('fs');const real=fs.promises.rename;fs.promises.rename=async(from,to)=>{const d=${JSON.stringify(d)};if(${when})process.exit(9);return real(from,to)};const shop={temp:${JSON.stringify(theirs.temp)}};(${work}).then(()=>process.exit(0),(e)=>{console.error(e);process.exit(1)})`;
    assert.throws(() => execFileSync(process.execPath, ['--import', 'tsx', '-e', child], { cwd: path.join(__dirname, '..', '..', '..'), stdio: 'pipe' }), (error: any) => error.status === 9 || assert.fail(String(error.stderr || 'it did not die')));
  };
  const unpacking = `m.unpack(shop,d0,{from:${JSON.stringify(into)},expect:${JSON.stringify(there.seal)}})`.replace('d0', () => JSON.stringify(d));
  const looking = `m.survey(shop,${JSON.stringify(d)})`;
  // The older folder is aside, and the new one has all but its place. The look that puts it back dies too, twice.
  again(); die(unpacking, 'to===d');
  assert.equal(fs.existsSync(d), false);
  die(looking, 'to===d'); die(looking, 'to===d');
  for (let i = 0; i < 2; i += 1) { await survey(theirs, d); assert.deepEqual([...seen(d), heavy()], [...old, true]); }
  assert.equal(fs.existsSync(yard), false);
  // The owner puts it back by hand, or takes it somewhere else.
  again(); die(unpacking, 'to===d');
  const [work] = fs.readdirSync(yard).filter((name) => name !== '.gitignore');
  fs.renameSync(path.join(yard, work, 'old'), d);
  for (let i = 0; i < 2; i += 1) { await survey(theirs, d); assert.deepEqual([...seen(d), heavy()], [...old, true]); }
  // The new one is there, and what is too much to copy is not in it yet.
  again(); die(unpacking, "to.endsWith('node_modules')");
  for (let i = 0; i < 2; i += 1) {
    const { kept } = (await survey(theirs, d))!;
    assert.deepEqual([...seen(d), heavy(), kept.map((item) => item.only)], [...wanted, true, [['node_modules']]], 'what is only in the kept folder is not told');
  }
  // The new one is there, and only the word of it is missing. What is saved in it now stays.
  again(); die(unpacking, "to.endsWith('move.json')&&fs.existsSync(d)&&fs.existsSync(require('path').join(to,'..','old'))");
  assert.deepEqual(seen(d), wanted);
  put(d, 'after.txt', 'saved after');
  for (let i = 0; i < 2; i += 1) { await survey(theirs, d); assert.equal(read(d, 'after.txt'), 'saved after'); }
  // It died, and someone made another folder with that name: neither is touched, and the older one comes back when that is gone.
  again(); die(unpacking, 'to===d'); put(d, 'other.txt', 'mine');
  for (let i = 0; i < 2; i += 1) await survey(theirs, d).then(() => assert.fail('it chose one'), (error) => assert.equal(error.code, 'two_folders', error.message));
  assert.deepEqual(all(d), { 'other.txt': all(d)['other.txt'] });
  fs.renameSync(d, path.join(root, 'other project'));
  await survey(theirs, d);
  assert.deepEqual(seen(d), old);
  again();
  await go(c, d);
  assert.deepEqual(seen(d), wanted);

  // ---- a package that was altered, or asks for more than it may ----
  const alter = (change: (value: any) => void) => (dir: string): void => { const file = path.join(dir, 'project.json'); const value = JSON.parse(fs.readFileSync(file, 'utf8')); change(value); fs.writeFileSync(file, JSON.stringify(value)); };
  const e = path.join(root, 'e');
  for (const change of [
    (value: any) => { value.state.files[0].path = '../out'; }, (value: any) => { value.state.files[0].path = '.git/hooks/pre-commit'; }, (value: any) => { value.state.files[0].path = '.env'; },
    (value: any) => { value.state.repos[0].settings.push(['core.fsmonitor', 'x']); }, (value: any) => { value.state.repos[0].settings.push(['remote.x.url', 'ext::sh -c x']); }, (value: any) => { value.state.repos[0].settings.push(['remote.x.url', '--upload-pack=x']); },
    (value: any) => { value.state.repos[0].refs['refs/heads/../../x'] = '0'.repeat(40); }, (value: any) => { value.state.repos[0].path = '../x'; }, (value: any) => { value.packs[0] = '../x'; }, (value: any) => { value.state.digest = 'x'; },
  ]) await refused(go(c, e, { spoil: alter(change) }), 'bad_manifest');
  await assert.rejects(go(c, e, { spoil: (dir) => { const file = path.join(dir, 'files-0.bin'); const data = fs.readFileSync(file); data[0] ^= 1; fs.writeFileSync(file, data); } }), /arrived altered/);
  await assert.rejects(go(c, e, { spoil: (dir) => { const file = path.join(dir, 'git-0.pack'); const data = fs.readFileSync(file); data[data.length - 30] ^= 1; fs.writeFileSync(file, data); } }));
  await refused(go(c, e, { check: () => { throw Object.assign(new Error('no'), { code: 'ended' }); } }), 'ended');
  assert.equal(fs.existsSync(e), false, 'a refused package left a folder');

  // ---- what cannot be moved whole says why ----
  git(c, 'checkout', '-q', 'main', '-f'); put(c, 'x', 'one side'); git(c, 'commit', '-qam', 'side');
  assert.throws(() => git(c, 'merge', 'two'));
  await refused(survey(mine, c), 'unfinished');
  git(c, 'merge', '--abort');
  const linked = path.join(root, 'linked'); git(c, 'worktree', 'add', '-q', linked);
  await refused(survey(mine, linked), 'linked_repo');
  // One of another project inside this one has its history somewhere else.
  const around = path.join(root, 'around'); put(around, 'a', 'a'); git(c, 'worktree', 'add', '-q', path.join(around, 'in'));
  await refused(survey(mine, around), 'linked_repo');
  fs.rmSync(linked, { recursive: true, force: true });
  assert.deepEqual((await survey(mine, c))!.left.map((item) => item.path), [path.join(around, 'in')], 'one that is gone still counted');
  // A shallow clone stays one, a project without Git needs none, and an empty folder is nothing.
  const shallow = path.join(root, 'shallow'); execFileSync('git', ['clone', '-q', '--depth', '1', `file://${c.replace(/\\/g, '/')}`, shallow], { stdio: 'pipe' });
  await go(shallow, path.join(root, 'shallow there'));
  assert.equal(git(path.join(root, 'shallow there'), 'rev-list', '--count', 'HEAD'), '1');
  const bare = path.join(root, 'plain'); put(bare, 'a/b.txt', 'text');
  await go(bare, path.join(root, 'plain there'));
  assert.deepEqual(all(path.join(root, 'plain there')), all(bare));
  const fresh = path.join(root, 'fresh'); fs.mkdirSync(fresh); git(fresh, 'init', '-q', '-b', 'trunk'); put(fresh, 'first.txt', '1');
  await go(fresh, path.join(root, 'fresh there'));
  assert.equal(git(path.join(root, 'fresh there'), 'symbolic-ref', 'HEAD'), 'refs/heads/trunk');
  fs.mkdirSync(path.join(root, 'nothing'));
  assert.equal(await survey(mine, path.join(root, 'nothing')), null);
}

/** Two computers, a project and its chats, through the tools a model calls. */
async function chats(): Promise<void> {
  const { getConfig } = await import('../../config/config');
  const { getApprovalQueue } = await import('../verification-flow');
  const { resolveApprovalDecision } = await import('../approval-actions');
  const { attachComputers, computersRouter, getComputerHome, stopComputers } = await import('./runtime');
  const { Executor } = await import('./executor');
  const { executeTool } = await import('../agents-runtime/subagent-executor');
  const { attachSessionToProject, createProject, getProject, listProjects } = require('../projects/project-store') as typeof import('../projects/project-store');
  const { addMessage, flushSession } = require('../session') as typeof import('../session');
  const { finishLiveRuntime, registerLiveRuntime } = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
  const app = (await import('express')).default();
  app.use(computersRouter);
  const server = http.createServer(app);
  const sockets = attachComputers(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  getConfig().updateConfig({ ...(getConfig().getConfig() as any), workspace: { path: workspace }, computers: { enabled: true, endpoint } } as any);
  const answer = async (yes = true): Promise<any> => { const card = await until('a card', () => getApprovalQueue().listPending().find((record) => record.approvalKind === 'remote_computer') as any); resolveApprovalDecision(yes ? { approvalId: card.id, decision: 'approved', ownerVerified: true } : { approvalId: card.id, decision: 'rejected' }); return card.remoteComputer; };
  const chat = (id: string): string => { addMessage(id, { role: 'user', content: 'hello', timestamp: Date.now() } as any); flushSession(id); return id; };
  const { workspaceNow } = require('./move') as typeof import('./move');
  // As the chat pipeline does: a chat of a project has its folder as its workspace.
  const tool = (session: string, name: string, args: object): Promise<any> => executeTool(name, args, workspaceNow(session), {} as any, session);
  const move = (session: string, args: object): Promise<any> => tool(session, 'computer_ops', { action: 'move_project', ...args });
  const home = await getComputerHome();
  const executor = new Executor({ dir: path.join(root, 'program'), log: () => {}, watchdog: { command: process.execPath, args: ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.exit())'] } });
  await executor.start({ endpoint, homeKey: home.homeKey, joinId: home.createJoin({ chatId: 'default', name: 'Studio', endpoint }).id });
  assert.equal((await answer()).type, 'join');
  await until('it to be online', () => home.list()[0]?.online);
  const { id } = home.list()[0];

  const here = path.join(workspace, 'games', 'my game');
  const there = path.join(person, 'prometheus-projects', 'my game');
  game(here);
  const project = createProject('My Game', here);
  for (const name of ['chat_game', 'chat_two']) attachSessionToProject(project.id, chat(name));
  chat('chat_other');

  // ---- the owner's no changes nothing, and work in progress is not split ----
  const no = move('chat_game', { computer: 'Studio' });
  assert.match((await answer(false)).title, /^Let your chats use Studio\?$/);
  assert.match((await no).result, /not_approved/);
  registerLiveRuntime({ id: 'run', kind: 'main_chat', label: 'x', sessionId: 'chat_two', startedAt: Date.now() } as any);
  assert.match((await move('chat_game', { computer: 'Studio' })).result, /Another chat of this project is working now/);
  const { listLiveRuntimes } = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
  for (const run of listLiveRuntimes()) finishLiveRuntime(run.id);
  assert.deepEqual([getProject(project.id)!.workspacePath, fs.existsSync(there)], [here, false]);

  // ---- "move it to my Studio", and the same chat works there ----
  const before = { files: all(here), git: history(here) };
  const going = move('chat_game', { computer: 'Studio' });
  await answer();
  const moved = await going;
  assert.equal(moved.error, false, moved.result);
  assert.match(moved.result, /^My Game now lives on Studio, in [\s\S]*2 chats stay on this gateway[\s\S]*passwords or keys: \.env\.[\s\S]*makes its own: node_modules\./);
  assert.deepEqual([getProject(project.id)!.place, getProject(project.id)!.workspacePath], [{ computer: id, folder: there }, undefined]);
  const { '.env': secret, ...rest } = before.files;
  assert.deepEqual([all(there), history(there)], [rest, before.git]);
  assert.deepEqual([all(here), history(here)], [before.files, before.git], 'the folder it left changed');
  assert.match((await tool('chat_two', 'workspace_read', { action: 'read', path: 'src/game.js' })).result, /speed = 3/);
  assert.match((await tool('chat_game', 'workspace_edit', { action: 'write', path: 'src/game.js', content: 'let speed = 9;\n' })).result, /Replaced/);
  assert.deepEqual([read(there, 'src/game.js'), read(here, 'src/game.js')], ['let speed = 9;\n', 'let speed = 3;\n']);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'run', command: 'git -c user.name=T -c user.email=t@example.com commit -qam faster' })).result, /succeeded/);
  assert.match((await move('chat_game', { computer: 'Studio' })).result, /already on Studio/);
  assert.doesNotMatch((await tool('chat_other', 'computer_ops', { action: 'list' })).result, /moving-|on its way/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'program', 'projects')), [], 'the package stayed there');
  assert.deepEqual(fs.readdirSync(path.join(root, '.prometheus', 'computers', 'moves')).filter((name) => /^(parcel|scratch)/.test(name)), []);

  // ---- something runs there: first that ends ----
  const server2 = await tool('chat_game', 'workspace_run', { action: 'start', command: 'node -e "setInterval(()=>{},1000)"' });
  const [, runId] = /run=([0-9a-f-]{36})/.exec(server2.result)!;
  assert.match((await move('chat_other', { project: 'my game', computer: 'main' })).result, /Something still runs in the project folder/);
  await tool('chat_game', 'workspace_run', { action: 'kill', runId });

  // ---- and back, from another chat, by its name ----
  const back = await move('chat_other', { project: 'my game', computer: 'main' });
  assert.equal(back.error, false, back.result);
  assert.match(back.result, /now lives on this main computer[\s\S]*Only what changed was copied/);
  assert.deepEqual([getProject(project.id)!.place, getProject(project.id)!.workspacePath], [undefined, here]);
  assert.deepEqual([all(here), history(here)], [{ ...all(there), '.env': secret }, history(there)]);
  assert.equal(read(here, 'src/game.js'), 'let speed = 9;\n');

  // ---- both sides changed: it stops, names the file, and the owner chooses ----
  put(here, 'src/game.js', 'here\n'); put(there, 'src/game.js', 'there\n');
  const both = await move('chat_game', { computer: 'Studio' });
  assert.match(both.result, /conflict\): The project changed on both computers[\s\S]*src\/game\.js/);
  assert.deepEqual([read(here, 'src/game.js'), read(there, 'src/game.js'), getProject(project.id)!.workspacePath], ['here\n', 'there\n', here]);
  const chosen = await move('chat_game', { computer: 'Studio', on_conflict: 'home' });
  assert.equal(chosen.error, false, chosen.result);
  assert.equal(read(there, 'src/game.js'), 'here\n');
  const [, kept] = /as it was there before is kept in (.+)\.\n/.exec(chosen.result)!;
  assert.equal(read(kept, 'src/game.js'), 'there\n', 'the other version was lost');
  // Only the folder it left has something new. That can be newer work or another thing: the owner says.
  put(here, 'src/game.js', 'newer here\n');
  assert.match((await move('chat_game', { computer: 'main' })).result, /conflict\): The older folder .+ changed since the project left it/);
  assert.deepEqual(getProject(project.id)!.place, { computer: id, folder: there });
  assert.match((await move('chat_game', { computer: 'main', on_conflict: 'home' })).result, /goes on with the version there, as chosen/);
  assert.deepEqual([read(here, 'src/game.js'), read(there, 'src/game.js'), workspaceNow('chat_game')], ['newer here\n', 'here\n', here]);
  // The same turn goes on in the project, not in the workspace around it.
  put(workspace, 'old name.txt', 'the wrong place\n');
  assert.match((await tool('chat_game', 'workspace_read', { action: 'read', path: 'old name.txt' })).result, /moves/);

  // ---- the owner chose, and the line dropped before anything was sent: it is still a conflict ----
  put(there, 'src/game.js', 'there again\n');
  const io = fs.promises as any, rename = io.rename;
  const requests = Object.getPrototypeOf((home as any).placeOn(id).connection.requests), send = requests.ask;
  requests.ask = async function (kind: string, ...rest: any[]) { if (kind === 'move.unpack') throw new Error('the line dropped'); return send.call(this, kind, ...rest); };
  assert.match((await move('chat_game', { computer: 'Studio', on_conflict: 'home' }).finally(() => { requests.ask = send; })).result, /the line dropped/);
  put(here, 'src/game.js', 'and newer here\n');
  assert.match((await move('chat_game', { computer: 'Studio' })).result, /conflict\)/);
  assert.equal(read(there, 'src/game.js'), 'there again\n');
  // The folder there goes away right after it was filled: the project stays here.
  requests.ask = async function (kind: string, ...rest: any[]) { const answer = await send.call(this, kind, ...rest); if (kind === 'move.unpack') fs.rmSync(there, { recursive: true, force: true }); return answer; };
  assert.match((await move('chat_game', { computer: 'Studio', on_conflict: 'home' }).finally(() => { requests.ask = send; })).result, /Something else changed the folder/);
  assert.equal(getProject(project.id)!.workspacePath, here);
  assert.equal((await move('chat_game', { computer: 'Studio' })).error, false);

  const { mustNotBeMoving, takeMoveLock } = require('./move-lock') as typeof import('./move-lock');
  // ---- stopped while the folder here is made: it stays as it was, and the project where it was ----
  put(there, 'src/game.js', 'not here yet\n');
  { const stop = new AbortController(), cp = io.cp, was = [all(here), history(here)];
    io.cp = async (...args: any[]) => { stop.abort(); return cp.apply(fs.promises, args); };
    const stopped = await executeTool('computer_ops', { action: 'move_project', computer: 'main' }, workspace, { abortSignal: { signal: stop.signal } } as any, 'chat_game').finally(() => { io.cp = cp; });
    assert.equal(stopped.error, true, stopped.result);
    // The answer to a stop does not wait for the step that is under way.
    await until('it to let go', () => { try { takeMoveLock().release(); return true; } catch { return false; } });
    assert.deepEqual([all(here), history(here), getProject(project.id)!.place], [...was, { computer: id, folder: there }]); }

  // ---- one at a time, also for a Prometheus that is just being replaced ----
  const locking = `const l=require(${JSON.stringify(path.join(__dirname, 'move-lock.ts'))}).takeMoveLock();l.reserve({computer:'',folder:${JSON.stringify(path.join(workspace, 'taken'))}});console.log('held');setInterval(()=>{},1000)`;
  put(root, 'holder.cjs', locking);
  const holder = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'holder.cjs')], { cwd: path.join(__dirname, '..', '..', '..'), stdio: ['ignore', 'pipe', 'inherit'], env: process.env });
  let said = ''; holder.stdout.on('data', (data) => { said += data; });
  await until('it to hold the lock', () => /^held$/m.test(said));
  assert.match((await move('chat_game', { computer: 'main' })).result, /Another move is going on/);
  // Nobody settles where it goes to, or inside that.
  assert.throws(() => createProject('Late', path.join(workspace, 'taken', 'child')), /being moved into that folder/);
  mustNotBeMoving(path.join(workspace, 'other'));
  // It dies: its lock dies with it, at once.
  holder.kill('SIGKILL'); await new Promise((resolve) => holder.once('exit', resolve));
  mustNotBeMoving(path.join(workspace, 'taken', 'child'));
  const free = takeMoveLock(); assert.throws(() => takeMoveLock(), /Another move is going on/); free.release();

  // ---- a folder belongs to one project ----
  assert.match((await move('chat_other', { folder: 'games/my game', computer: 'Studio' })).result, /My Game is already on Studio/, 'the folder it left became a second project');
  assert.match((await move('chat_other', { project: 'games/my game', computer: 'Studio' })).result, /My Game is already on Studio/, 'the folder it left became a second project');
  const twin = path.join(workspace, 'twin'); put(twin, 'a.txt', 'a'); createProject('Twin', twin);
  assert.match((await move('chat_other', { project: 'Twin', computer: 'Studio', to_folder: there })).result, /taken\): The folder .+ belongs to the project My Game/);
  // Nor can a project without a folder take the one of another, also not through a link.
  const lost = createProject('Lost'); attachSessionToProject(lost.id, chat('chat_lost'));
  const link = path.join(workspace, 'link'); fs.symlinkSync(twin, link, 'junction');
  for (const folder of ['twin', 'link']) assert.match((await move('chat_lost', { folder, computer: 'Studio' })).result, /taken\): The folder .+ belongs to the project Twin/);
  // Its folder there belongs to another project now: it can go to a new one.
  assert.equal((await move('chat_other', { project: 'Twin', computer: 'Studio' })).error, false);
  assert.equal((await move('chat_other', { project: 'Twin', computer: 'main' })).error, false);
  const squatter = createProject('Squatter', { computer: id, folder: path.join(person, 'prometheus-projects', 'twin') });
  assert.match((await move('chat_other', { project: 'Twin', computer: 'Studio' })).result, /taken\): .+ belongs to the project Squatter/);
  assert.equal((await move('chat_other', { project: 'Twin', computer: 'Studio', to_folder: path.join(person, 'prometheus-projects', 'twin 2') })).error, false);
  assert.equal((await move('chat_other', { project: 'Twin', computer: 'main' })).error, false);
  assert.equal(squatter.place!.folder, path.join(person, 'prometheus-projects', 'twin'));
  // A memory search in one of its chats leaves an index open in the folder. Windows would not replace the folder then.
  const { closeRecallIndex, getRecallDb } = require('../memory-index/recall-index') as typeof import('../memory-index/recall-index');
  const searched = path.join(workspace, 'searched'); put(searched, 'a.txt', 'a'); const searchedProject = createProject('Searched', searched);
  assert.ok(getRecallDb(searched), 'no memory index');
  assert.equal((await move('chat_other', { project: 'Searched', computer: 'Studio' })).error, false);
  put(path.join(person, 'prometheus-projects', 'searched'), 'a.txt', 'b');
  getRecallDb(searched)!.exec("INSERT OR REPLACE INTO recall_meta(key, value) SELECT key, value FROM recall_meta LIMIT 1");
  const found = await move('chat_other', { project: 'Searched', computer: 'main', on_conflict: 'computer' }).finally(() => closeRecallIndex(searched));
  assert.equal(found.error, false, found.result);
  assert.equal(read(searched, 'a.txt'), 'b');
  (require('../projects/project-store') as typeof import('../projects/project-store')).deleteProject(searchedProject.id);
  // A link that leads somewhere else in the middle of it.
  const [alias, one, two] = ['alias', 'one', 'two'].map((name) => path.join(person, name));
  for (const dir of [one, two]) fs.mkdirSync(dir);
  fs.symlinkSync(one, alias, 'junction');
  requests.ask = async function (kind: string, ...rest: any[]) { const answer = await send.call(this, kind, ...rest); if (kind === 'move.survey' && fs.realpathSync(alias) === fs.realpathSync(one)) { fs.rmSync(alias, { recursive: true }); fs.symlinkSync(two, alias, 'junction'); } return answer; };
  assert.match((await move('chat_other', { project: 'Twin', computer: 'Studio', to_folder: alias }).finally(() => { requests.ask = send; })).result, /leads to another folder now/);
  assert.equal(listProjects().find((item) => item.name === 'Twin')!.workspacePath, twin);
  // The folder it left is gone altogether: coming back makes it again.
  fs.renameSync(here, path.join(workspace, 'games', 'put aside'));
  const whole = await move('chat_other', { project: 'my game', computer: 'main' });
  assert.equal(whole.error, false, whole.result);
  assert.deepEqual([all(here), history(here)], [all(there), history(there)]);
  // Another project lives inside the older folder: that would go away with it.
  const { updateProject } = require('../projects/project-store') as typeof import('../projects/project-store');
  const child = createProject('Child', { computer: id, folder: path.join(there, 'notes') });
  put(here, 'src/game.js', 'once more\n');
  assert.match((await move('chat_game', { computer: 'Studio' })).result, /taken\): .+ has a folder in it where another project lives: Child/);
  updateProject(child.id, { workspacePath: '' });

  // ---- a folder that is no project yet, a name that is taken, and what is no project ----
  const site = path.join(workspace, 'site'); put(site, 'index.html', '<h1>hi</h1>');
  put(person, 'prometheus-projects/site/other.txt', 'someone else');
  assert.match((await move('chat_other', { project: 'site', computer: 'Studio' })).result, /exists\): There is already a folder/);
  assert.equal(listProjects().length, 5, 'a project was made for a move that did not happen');
  const other = path.join(person, 'prometheus-projects', 'site 2');
  const moves = await Promise.all([move('chat_other', { project: 'site', computer: 'Studio', to_folder: other }), move('chat_other', { project: 'site', computer: 'Studio', to_folder: other })]);
  // Either caller can acquire the lock first. Exactly one must be refused.
  assert.equal(moves.filter(item => item.error).length, 1);
  const [second, twice] = moves.sort((a, b) => Number(a.error) - Number(b.error));
  assert.match(twice.result, /Another move is going on/);
  assert.equal(second.error, false, second.result);
  assert.deepEqual([read(other, 'index.html'), listProjects().find((item) => item.name === 'site')?.place?.folder], ['<h1>hi</h1>', other]);
  assert.match((await move('chat_other', { computer: 'Studio' })).result, /no_project/);
  assert.match((await move('chat_other', { project: 'nothing like it', computer: 'Studio' })).result, /There is no project or folder/);
  assert.match((await move('chat_other', { project: '.', computer: 'Studio' })).result, /whole workspace/);
  assert.match((await move('chat_other', { project: root, computer: 'Studio' })).result, /outside the folders|whole workspace/);
  for (const folder of [person, path.join(root, 'program', 'x'), path.parse(root).root]) assert.match((await move('chat_game', { computer: 'Studio', to_folder: folder })).result, /failed/);
  const bare = createProject('No folder'); attachSessionToProject(bare.id, chat('chat_bare'));
  assert.match((await move('chat_bare', { computer: 'Studio' })).result, /has no folder linked/);

  // ---- saved here while the last look is there: that goes along too ----
  put(here, 'late.txt', 'before');
  { let looks = 0;
    requests.ask = async function (kind: string, ...rest: any[]) { const seenThere = await send.call(this, kind, ...rest); if (kind === 'move.survey' && (looks += 1) === 3) put(here, 'late.txt', 'saved late'); return seenThere; };
    const late = await move('chat_game', { computer: 'Studio' }).finally(() => { requests.ask = send; });
    assert.equal(late.error, false, late.result);
    assert.equal(read(there, 'late.txt'), 'saved late'); }

  // ---- and the folder there is still that folder at the very end ----
  assert.equal((await move('chat_game', { computer: 'main' })).error, false);
  { let looks = 0; const aside = path.join(person, 'aside');
    requests.ask = async function (kind: string, ...rest: any[]) { const seenThere = await send.call(this, kind, ...rest); if (kind === 'move.survey' && (looks += 1) === 2) { fs.renameSync(there, aside); put(there, 'x.txt', 'another project'); } return seenThere; };
    const replaced = await move('chat_game', { computer: 'Studio' }).finally(() => { requests.ask = send; });
    assert.match(replaced.result, /was moved or replaced just now/);
    assert.equal(getProject(project.id)!.workspacePath, here);
    fs.rmSync(there, { recursive: true }); fs.renameSync(aside, there); }
  assert.equal((await move('chat_game', { computer: 'Studio' })).error, false);
  // ---- a large file that Git LFS gets while the last look is there ----
  assert.equal((await move('chat_game', { computer: 'main' })).error, false);
  { let looks = 0; const id2 = crypto.createHash('sha256').update('large').digest('hex'), name = `.git/lfs/objects/${id2.slice(0, 2)}/${id2.slice(2, 4)}/${id2}`;
    requests.ask = async function (kind: string, ...rest: any[]) { const seenThere = await send.call(this, kind, ...rest); if (kind === 'move.survey' && (looks += 1) === 2) put(here, name, 'large'); return seenThere; };
    const fetched = await move('chat_game', { computer: 'Studio' }).finally(() => { requests.ask = send; });
    assert.equal(fetched.error, false, fetched.result);
    assert.equal(read(there, name), 'large'); }
  // An empty folder as well, although both sides were the same.
  assert.equal((await move('chat_game', { computer: 'main' })).error, false);
  { let looks = 0;
    requests.ask = async function (kind: string, ...rest: any[]) { const seenThere = await send.call(this, kind, ...rest); if (kind === 'move.survey' && (looks += 1) === 1) fs.mkdirSync(path.join(here, 'sessions')); return seenThere; };
    const emptied = await move('chat_game', { computer: 'Studio' }).finally(() => { requests.ask = send; });
    assert.equal(emptied.error, false, emptied.result);
    assert.ok(has(there, 'sessions')); }

  // ---- what has no place in the new folder is told, also when the answer of the first try was lost ----
  assert.equal((await move('chat_game', { computer: 'main' })).error, false);
  put(there, 'conf/.env', 'only there'); put(here, 'conf', 'a file now');
  requests.ask = async function (kind: string, ...rest: any[]) { const answered = await send.call(this, kind, ...rest); if (kind === 'move.unpack') throw new Error('the line dropped'); return answered; };
  assert.match((await move('chat_game', { computer: 'Studio' }).finally(() => { requests.ask = send; })).result, /the line dropped/);
  const retold = await move('chat_game', { computer: 'Studio' });
  const [, where] = /Only in (.+), and not in the project now: conf\/\.env\. Tell the owner/.exec(retold.result) || assert.fail(retold.result);
  assert.equal(read(where, 'conf/.env'), 'only there');
  assert.match(retold.result, /earlier versions of the folder are kept in .+\.prometheus-moves\. Nothing deletes them by itself/);
  fs.rmSync(path.join(there, 'conf')); fs.rmSync(path.join(there, 'late.txt'));
  // Put back, or changed again, while the last look is here: the answer says what is so at the end.
  for (const [text, told] of [['only there', false], ['another', true]] as const) {
    assert.equal((await move('chat_game', { computer: 'main' })).error, false);
    let looks = 0;
    requests.ask = async function (kind: string, ...rest: any[]) { const seenThere = await send.call(this, kind, ...rest); if (kind === 'move.survey' && (looks += 1) === 1) put(there, 'conf/.env', text); return seenThere; };
    const end = await move('chat_game', { computer: 'Studio' }).finally(() => { requests.ask = send; });
    assert.equal(end.error, false, end.result);
    assert.equal(/not in the project now: conf\/\.env/.test(end.result), told, end.result);
  }
  fs.rmSync(path.join(there, 'conf'), { recursive: true });
  assert.equal((await move('chat_game', { computer: 'main' })).error, false);

  // ---- nothing that can go along: said before anything is done ----
  const hollow = path.join(workspace, 'hollow'); put(hollow, '.env', 'x');
  assert.match((await move('chat_other', { project: 'hollow', computer: 'Studio' })).result, /empty\): There is nothing in the project folder .+ that can go along, only \.env/);
  assert.equal(has(person, 'prometheus-projects/hollow'), false);

  // ---- files that keep changing during the move, and a line that drops: it stays where it was ----
  put(here, 'a-change.txt', '0');
  const writing = setInterval(() => put(here, 'a-change.txt', String(Math.random())), 5);
  const never = await move('chat_game', { computer: 'Studio' }).finally(() => clearInterval(writing));
  assert.equal(never.error, true, never.result);
  assert.equal(getProject(project.id)!.workspacePath, here);
  put(here, 'art/big.bin', crypto.randomBytes(12 * 1024 * 1024));
  const cut = move('chat_game', { computer: 'Studio' });
  await until('data on its way', () => (executor as any).projects.receiving);
  (executor as any).ws.terminate();
  assert.equal((await cut).error, true);
  assert.equal(getProject(project.id)!.workspacePath, here);
  await until('it to be back', () => home.list()[0].online && (executor as any).ready);
  const again = await move('chat_game', { computer: 'Studio' });
  assert.equal(again.error, false, again.result);
  assert.deepEqual(all(there), all(here));

  // It was all there when the line dropped, only the word of it was lost: that is no conflict later.
  assert.equal((await move('chat_game', { computer: 'main' })).error, false);
  put(here, 'src/game.js', 'sent just before\n');
  io.rename = async (from: string, to: string) => { if (to === there) { (executor as any).ws.terminate(); await new Promise((resolve) => setTimeout(resolve, 100)); } return rename(from, to); };
  assert.equal((await move('chat_game', { computer: 'Studio' })).error, true);
  await until('it to finish there', () => has(there, 'src/game.js')).finally(() => { io.rename = rename; });
  assert.deepEqual([read(there, 'src/game.js'), getProject(project.id)!.workspacePath], ['sent just before\n', here]);
  await until('it to be back', () => home.list()[0].online && (executor as any).ready);
  put(here, 'src/game.js', 'and changed after\n');
  const after = await move('chat_game', { computer: 'Studio' });
  assert.equal(after.error, false, after.result);
  assert.equal(read(there, 'src/game.js'), 'and changed after\n');

  // ---- with the button in the app: first what goes and stays, then the move, and a choice when both changed ----
  const { lookBeforeMove, moveFor, startMove } = require('./move-page') as typeof import('./move-page');
  const source = () => { const { place, workspacePath } = getProject(project.id)!; return place || { computer: '', folder: workspacePath! }; };
  const press = async (computer: string, keep?: 'from' | 'to', seen = source()) => { const going = startMove(home, project.id, computer, { keep, folder: '', source: seen }); assert.equal(startMove(home, project.id, computer, { folder: '', source: seen }), going, 'pressed twice, it moved twice'); return until('the move to end', () => { const now = moveFor(project.id)!; return now.state === 'running' ? null : now; }, 90_000); };
  const untouched = [all(here), history(here), all(there), history(there)];
  const wayBack = await lookBeforeMove(home, project.id, 'main', '') as any;
  assert.deepEqual([wayBack.from, wayBack.folder, wayBack.git, wayBack.chats, wayBack.files > 5], [there, here, true, 2, true]);
  assert.deepEqual([[all(here), history(here), all(there), history(there)], getProject(project.id)!.place], [untouched, { computer: id, folder: there }], 'looking changed something');
  // It got another folder since the owner looked: that one was never shown.
  const another = await press('main', undefined, { computer: id, folder: path.join(person, 'another') });
  assert.deepEqual([another.state, another.code, getProject(project.id)!.place], ['failed', 'source_changed', { computer: id, folder: there }]);
  assert.deepEqual(wayBack.source, source());
  const returned = await press('main');
  assert.deepEqual([returned.state, returned.done?.folder, returned.done?.from, getProject(project.id)!.workspacePath], ['done', here, there, here], returned.error);
  put(here, '.env', 'KEY=again'); put(here, 'node_modules/x/index.js', 'x');
  const { stays } = await lookBeforeMove(home, project.id, id, '') as any;
  assert.ok(stays.secret.names.includes('.env') && stays.made.names.includes('node_modules'), JSON.stringify(stays));
  put(here, 'src/game.js', 'page here\n'); put(there, 'src/game.js', 'page there\n');
  const torn = await press(id);
  assert.deepEqual([torn.state, torn.canChoose, /src\/game\.js/.test(torn.differs!), getProject(project.id)!.workspacePath], ['conflict', true, true, here], torn.error);
  assert.equal((await press(id, 'to')).state, 'done');
  assert.deepEqual([read(there, 'src/game.js'), read(here, 'src/game.js'), getProject(project.id)!.place], ['page there\n', 'page here\n', { computer: id, folder: there }]);
  put(here, 'src/game.js', 'newer page here\n');
  assert.equal((await press('main')).state, 'conflict');
  const taken = await press('main', 'from');
  assert.deepEqual([taken.state, read(here, 'src/game.js'), read(taken.done!.kept, 'src/game.js')], ['done', 'page there\n', 'newer page here\n']);
  // It stands under the yes for the owner's chats, and never asks for that itself.
  // Taken away right after the button was pressed, it is not asked for again.
  { const mkdir = io.mkdir; let off!: () => void; const isOff = new Promise<void>((resolve) => { off = resolve; });
    io.mkdir = async (dir: string, ...args: any[]) => { if (path.basename(String(dir)) === 'moves') await isOff; return mkdir.call(fs.promises, dir, ...args); };
    const pressed = press(id);
    await home.setDevice(id, { chats: false }, { owner: true }).finally(() => { io.mkdir = mkdir; off(); });
    const stopped = await pressed;
    assert.deepEqual([stopped.state, stopped.code, getApprovalQueue().listPending().length, home.list()[0].chats, getProject(project.id)!.workspacePath], ['failed', 'chats_off', 0, false, here]); }
  await refused(lookBeforeMove(home, project.id, id, ''), 'chats_off');
  assert.throws(() => startMove(home, project.id, id, { folder: '', source: source() }), /Turn that on in Computers first/);
  assert.equal(getApprovalQueue().listPending().length, 0);

  // ---- a schedule or an agent cannot do it ----
  const { moveProject } = await import('./move');
  await refused(moveProject(home, { caller: { kind: 'schedule', id: 'x', label: 'x', chatId: 'x' }, sessionId: 'x', computer: 'main', project: 'My Game', folder: '', toFolder: '' }), 'main_chat_only');

  await executor.close();
  sockets.close();
  await stopComputers();
  await new Promise((resolve) => server.close(resolve));
}

(async () => {
  try {
    // "folders" or "chats" runs one half. "quick" fails only the first step of each kind.
    if (!process.argv.includes('chats')) { await folders(); console.log('folders ok'); }
    if (!process.argv.includes('folders')) await chats();
    console.log('PASS: a project moves to another computer and back, whole or not at all.');
  } finally { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }); } catch { /* the system cleans its temporary folder */ } }
  process.exit(0);
})().catch((error) => { console.error(error); if (process.env.GITHUB_ACTIONS) console.log(`::error title=move::${String(error?.stack || error).slice(0, 3_000).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`); process.exit(1); });
