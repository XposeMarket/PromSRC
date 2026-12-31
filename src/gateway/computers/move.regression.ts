/**
 * A project moves to another computer and back: files, Git history, staged and
 * unfinished changes, stashes and chats, without secrets. What changed on both
 * sides stops it, and a failure or crash at any step leaves everything as it was.
 * Run: npx tsx src/gateway/computers/move.regression.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const history = (dir: string): string => [git(dir, 'status', '--porcelain=v1', '--branch'), git(dir, 'log', '--exclude=refs/prometheus/*', '--all', '--oneline', '--decorate=full'), git(dir, 'diff'), git(dir, 'diff', '--cached'), git(dir, 'stash', 'list', '--format=%H %gs'), git(dir, 'for-each-ref', '--exclude=refs/prometheus/', '--format=%(refname) %(objectname)')].join('\n--\n');
/** Every file below, without what each computer keeps for itself. */
const all = (dir: string): Record<string, string> => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replace(/\\/g, '/')).filter((name) => !/(^|\/)(\.git|\.prometheus|node_modules)\//.test(name)).sort().map((name) => [name, crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, name))).digest('hex')]));

async function until<T>(what: string, check: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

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
  const go = async (from: string, to: string, options: { spoil?: (dir: string) => void; check?: () => void } = {}): Promise<{ kept: string; names: string[]; bytes: number }> => {
    const into = path.join(root, 'parcels', String(parcels += 1));
    const state = (await survey(mine, from))!;
    const there = await survey(theirs, to);
    const names = await pack(mine, from, { have: haveOf(there && toWire(there)), digest: state.digest, into });
    options.spoil?.(into);
    const bytes = names.reduce((sum, name) => sum + fs.statSync(path.join(into, name)).size, 0);
    const done = await unpack(theirs, to, { from: into, expect: there?.digest ?? null, check: options.check });
    assert.equal((await survey(theirs, to))!.digest, state.digest);
    return { ...done, names, bytes };
  };

  // ---- a new folder there is the same project, without what must stay ----
  const before = { files: all(a), git: history(a), index: fs.readFileSync(path.join(a, '.git', 'index')) };
  const state = (await survey(mine, a))!;
  assert.deepEqual([history(a), fs.readFileSync(path.join(a, '.git', 'index')).equals(before.index)], [before.git, true], 'looking changed the repository');
  assert.deepEqual(state.left.filter((item) => item.reason !== 'the sign-in in this address').map((item) => item.path).sort(), ['.env', 'node_modules']);
  await go(a, b);
  const { '.env': secret, ...rest } = before.files;
  assert.ok(secret);
  assert.deepEqual(all(b), rest);
  assert.equal(history(b), before.git);
  assert.equal(history(path.join(b, 'tools', 'maker')), history(path.join(a, 'tools', 'maker')));
  assert.deepEqual([git(b, 'config', 'remote.origin.url'), git(b, 'config', 'branch.main.merge'), git(b, 'config', 'core.autocrlf')], ['https://example.com/game.git', 'refs/heads/main', 'false']);
  assert.throws(() => git(b, 'config', 'core.fsmonitor'), 'a setting that runs a program came along');
  assert.deepEqual([has(b, '.git/hooks/post-checkout'), has(b, 'hook-ran'), has(a, 'hook-ran')], [false, false, false]);
  assert.deepEqual(fs.readdirSync(path.dirname(b)), ['my game'], 'something was left beside it');
  assert.equal(git(b, 'fsck', '--connectivity-only', '--no-dangling'), '');
  assert.ok(!fs.readdirSync(path.join(root, 'parcels', '1')).some((name) => fs.readFileSync(path.join(root, 'parcels', '1', name)).includes('token123')), 'the sign-in was in the package');

  // ---- only what changed goes back, and what it does not know there stays ----
  git(b, 'stash', 'drop', '-q');
  git(b, 'add', '-A'); git(b, 'commit', '-qm', 'more there');
  git(b, 'branch', '-qD', 'feature/jump'); git(b, 'branch', 'feature'); git(b, 'checkout', '-q', '-b', 'next');
  fs.renameSync(path.join(b, 'old name.txt'), path.join(b, 'Old Name.txt'));
  put(b, 'src/game.js', 'let speed = 4;\n');
  fs.rmSync(path.join(b, 'notes'), { recursive: true }); put(b, 'notes', 'now a file');
  fs.rmSync(path.join(b, 'empty.txt')); put(b, 'empty.txt/inside.md', 'now a folder');
  put(b, 'art/new.png', crypto.randomBytes(1_000));
  put(b, 'cert.pem', 'a key someone committed\nand replaced\n'); git(b, 'add', 'cert.pem'); git(b, 'commit', '-qm', 'cert');
  const back = await go(b, a);
  assert.ok(back.bytes < 60_000, `everything was sent again: ${back.bytes} bytes`);
  assert.deepEqual([all(a), history(a)], [{ ...all(b), '.env': secret }, history(b)]);
  assert.deepEqual([read(a, '.env'), read(a, 'node_modules/x/index.js'), git(a, 'config', 'remote.origin.url')], ['KEY=secret-value', 'x', 'https://someone:token123@example.com/game.git']);
  assert.equal(read(a, 'cert.pem'), 'a key someone committed\nand replaced\n');
  assert.ok(back.kept && fs.readdirSync(path.join(back.kept, 'old')).some((name) => fs.readFileSync(path.join(back.kept, 'old', name), 'utf8') === 'let speed = 3;\n'), 'what was replaced was not kept');
  assert.equal(git(a, 'status', '--porcelain').includes('.prometheus'), false);
  assert.ok(git(a, 'for-each-ref', '--format=%(refname)', 'refs/prometheus').includes('feature/jump'), 'commits only this side had can be thrown away');
  assert.ok(has(a, '.git/hooks/post-checkout') && !has(a, 'hook-ran'));

  // ---- an older folder that changed meanwhile is not touched ----
  const stale = (await survey(theirs, a))!.digest;
  put(a, 'src/game.js', 'mine\n');
  const parcel = path.join(root, 'parcels', 'stale');
  await pack(mine, b, { have: { contents: [], repos: [] }, digest: (await survey(mine, b))!.digest, into: parcel });
  await refused(unpack(theirs, a, { from: parcel, expect: stale }), 'changed');
  assert.equal(read(a, 'src/game.js'), 'mine\n');
  await refused(unpack(theirs, a, { from: parcel, expect: null }), 'exists');
  await refused(pack(mine, b, { have: { contents: [], repos: [] }, digest: 'x', into: path.join(root, 'parcels', 'x') }), 'changed');

  // ---- one failure at every step: all of it, or exactly what was there ----
  const [c, d] = [path.join(root, 'c'), path.join(root, 'd')];
  const small = (dir: string): void => { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false'); put(dir, 'keep', 'same'); put(dir, 'x', 'old x'); put(dir, 'dir/y', 'old y'); put(dir, 'key.pem', 'old'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one'); put(dir, 'x', 'stashed'); git(dir, 'stash', '-q'); };
  small(c);
  await go(c, d);
  git(c, 'checkout', '-q', '-b', 'two'); put(c, 'x', 'new x'); fs.rmSync(path.join(c, 'dir'), { recursive: true }); put(c, 'dir', 'file now'); put(c, 'key.pem', 'new'); put(c, 'z', 'z'); git(c, 'add', '-A'); git(c, 'commit', '-qm', 'two'); git(c, 'stash', 'drop', '-q'); put(c, 'z', 'zz');
  const base = path.join(root, 'd as it was');
  fs.cpSync(d, base, { recursive: true });
  const [old, wanted] = [[all(base), history(base)], [all(c), history(c)]];
  const io = fs.promises as any;
  let steps = 0;
  const into = path.join(root, 'parcels', 'steps');
  const [from, there] = [(await survey(mine, c))!, (await survey(theirs, d))!];
  await pack(mine, c, { have: haveOf(toWire(there)), digest: from.digest, into });
  for (const step of ['rename', 'link', 'copyFile', 'writeFile', 'mkdir', 'open']) {
    for (let nth = 1, reached = true; reached; nth += 1) {
      fs.rmSync(d, { recursive: true, force: true }); fs.cpSync(base, d, { recursive: true });
      const real = io[step];
      let calls = 0;
      reached = false;
      io[step] = async (...args: any[]) => { calls += 1; if (calls === nth) { reached = true; throw Object.assign(new Error('disk error'), { code: 'EIO' }); } return real.apply(fs.promises, args); };
      let failed = false;
      try { await unpack(theirs, d, { from: into, expect: there.digest }); } catch { failed = true; } finally { io[step] = real; }
      if (reached) steps += 1;
      // The next look finishes undoing what one error alone could not.
      await survey(theirs, d);
      const now = [all(d), history(d)];
      assert.deepEqual(now, failed ? old : wanted, `${step} ${nth}: half of it stayed`);
    }
  }
  assert.ok(steps > 40, `only ${steps} steps were tried`);

  // ---- the program dies halfway: the next look puts it back ----
  fs.rmSync(d, { recursive: true, force: true }); fs.cpSync(base, d, { recursive: true });
  const child = `const m=require(${JSON.stringify(path.join(__dirname, 'project-move.ts'))});const fs=require('fs');let n=0;const real=fs.promises.link;fs.promises.link=async(...a)=>{n+=1;if(n===2)process.exit(9);return real.apply(fs.promises,a)};m.unpack({temp:${JSON.stringify(theirs.temp)}},${JSON.stringify(d)},{from:${JSON.stringify(into)},expect:${JSON.stringify(there.digest)}}).then(()=>process.exit(0),(e)=>{console.error(e);process.exit(1)})`;
  assert.throws(() => execFileSync(process.execPath, ['--import', 'tsx', '-e', child], { cwd: path.join(__dirname, '..', '..', '..'), stdio: 'pipe' }), (error: any) => error.status === 9 || assert.fail(String(error.stderr)));
  assert.notDeepEqual(all(d), old[0], 'it died before it changed anything, so this proves nothing');
  await survey(theirs, d);
  assert.deepEqual([all(d), history(d)], old);
  await go(c, d);
  assert.deepEqual([all(d), history(d)], wanted);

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
  assert.deepEqual(fs.readdirSync(root).filter((name) => /arriving/.test(name)), []);

  // ---- what cannot be moved whole says why ----
  git(c, 'checkout', '-q', 'main', '-f'); put(c, 'x', 'one side'); git(c, 'commit', '-qam', 'side');
  assert.throws(() => git(c, 'merge', 'two'));
  await refused(survey(mine, c), 'unfinished');
  git(c, 'merge', '--abort');
  const linked = path.join(root, 'linked'); git(c, 'worktree', 'add', '-q', linked);
  await refused(survey(mine, linked), 'linked_repo');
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
  const tool = (session: string, name: string, args: object): Promise<any> => executeTool(name, args, workspace, {} as any, session);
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
  assert.match(moved.result, /^My Game now lives on Studio, in [\s\S]*2 chats went along[\s\S]*passwords or keys: \.env\.[\s\S]*makes its own: node_modules\./);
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
  const [, kept] = /kept for 14 days in (.+)\.\n/.exec(chosen.result)!;
  assert.ok(fs.readdirSync(path.join(kept, 'old')).some((name) => read(path.join(kept, 'old'), name) === 'there\n'), 'the other version was lost');
  // Only the folder it left has something new: that is what it goes on with.
  put(here, 'src/game.js', 'newer here\n');
  assert.match((await move('chat_game', { computer: 'main' })).result, /The folder there had newer files/);
  assert.deepEqual([read(here, 'src/game.js'), read(there, 'src/game.js')], ['newer here\n', 'here\n']);

  // ---- a folder that is no project yet, a name that is taken, and what is no project ----
  const site = path.join(workspace, 'site'); put(site, 'index.html', '<h1>hi</h1>');
  put(person, 'prometheus-projects/site/other.txt', 'someone else');
  assert.match((await move('chat_other', { project: 'site', computer: 'Studio' })).result, /exists\): There is already a folder/);
  assert.equal(listProjects().length, 1, 'a project was made for a move that did not happen');
  const other = path.join(person, 'prometheus-projects', 'site 2');
  const second = await move('chat_other', { project: 'site', computer: 'Studio', to_folder: other });
  assert.equal(second.error, false, second.result);
  assert.deepEqual([read(other, 'index.html'), listProjects().find((item) => item.name === 'site')?.place?.folder], ['<h1>hi</h1>', other]);
  assert.match((await move('chat_other', { computer: 'Studio' })).result, /no_project/);
  assert.match((await move('chat_other', { project: 'nothing like it', computer: 'Studio' })).result, /There is no project or folder/);
  assert.match((await move('chat_other', { project: '.', computer: 'Studio' })).result, /whole workspace/);
  assert.match((await move('chat_other', { project: root, computer: 'Studio' })).result, /outside the folders|whole workspace/);
  for (const folder of [person, path.join(root, 'program', 'x'), path.parse(root).root]) assert.match((await move('chat_game', { computer: 'Studio', to_folder: folder })).result, /failed/);
  const bare = createProject('No folder'); attachSessionToProject(bare.id, chat('chat_bare'));
  assert.match((await move('chat_bare', { computer: 'Studio' })).result, /has no folder linked/);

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
  assert.deepEqual(all(there), (({ '.env': _, ...files }) => files)(all(here)));

  // It was all there when the line dropped, only the word of it was lost: that is no conflict later.
  assert.equal((await move('chat_game', { computer: 'main' })).error, false);
  put(here, 'src/game.js', 'sent just before\n');
  const io = fs.promises as any, rename = io.rename;
  io.rename = async (from: string, to: string) => { if (String(to).startsWith(there) && String(to).endsWith('done.json')) { (executor as any).ws.terminate(); await new Promise((resolve) => setTimeout(resolve, 100)); } return rename(from, to); };
  assert.equal((await move('chat_game', { computer: 'Studio' }).finally(() => { io.rename = rename; })).error, true);
  assert.deepEqual([read(there, 'src/game.js'), getProject(project.id)!.workspacePath], ['sent just before\n', here]);
  await until('it to be back', () => home.list()[0].online && (executor as any).ready);
  put(here, 'src/game.js', 'and changed after\n');
  const after = await move('chat_game', { computer: 'Studio' });
  assert.equal(after.error, false, after.result);
  assert.equal(read(there, 'src/game.js'), 'and changed after\n');

  // ---- a schedule or an agent cannot do it ----
  const { moveProject } = await import('./move');
  await refused(moveProject(home, { caller: { kind: 'schedule', id: 'x', label: 'x', chatId: 'x' }, sessionId: 'x', workspace, computer: 'main', project: 'My Game', folder: '', toFolder: '' }), 'main_chat_only');

  await executor.close();
  sockets.close();
  await stopComputers();
  await new Promise((resolve) => server.close(resolve));
}

(async () => {
  try {
    // "chats" alone runs the second half.
    if (!process.argv.includes('chats')) { await folders(); console.log('folders ok'); }
    await chats();
    console.log('PASS: a project moves to another computer and back, whole or not at all.');
  } finally { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }); } catch { /* the system cleans its temporary folder */ } }
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
