/**
 * A project that lives on another computer: its chats read, change, search and
 * run in its real folder there, one yes covers the owner's chats until it is
 * turned off, and nothing is ever done on this computer instead.
 * Run: npx tsx src/gateway/computers/place.regression.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-place-')));
const workspace = path.join(root, 'workspace');
const there = path.join(root, 'other computer', 'my game');
fs.mkdirSync(path.join(there, 'src'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
/** The person signed in on the other computer. */
const person = path.join(root, 'other computer', 'person');
fs.mkdirSync(person);
Object.assign(process.env, { PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: workspace, HOME: person, USERPROFILE: person, PROMETHEUS_COMPUTER_DIR: path.join(root, 'self') });

async function until<T>(what: string, check: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const read = (name: string): string => fs.readFileSync(path.join(there, name), 'utf8');

/** The files part alone, without a connection. */
async function files(): Promise<void> {
  const { PlaceFiles, chatsFolder, foldersIn, openFolder } = await import('./place-files');
  const own = path.join(root, 'program');
  fs.mkdirSync(own);
  const place = new PlaceFiles(own);
  const act = async (action: string, args: object = {}, folder = there): Promise<string> => (await place.perform({ folder, do: action, args }) as any).text;
  const refused = (work: Promise<unknown>, code: string): Promise<void> => assert.rejects(work, (error: any) => { assert.equal(error.code, code, `${error.code}: ${error.message}`); return true; });

  // ---- which folders can be a project ----
  await refused(openFolder(path.parse(root).root, own), 'bad_folder');
  await refused(openFolder(os.homedir(), own), 'bad_folder');
  await refused(openFolder(path.dirname(os.homedir()), own), 'bad_folder');
  await refused(openFolder(own, own), 'bad_folder');
  await refused(openFolder(root, own), 'bad_folder');
  await refused(openFolder('my game', own), 'bad_folder');
  await refused(openFolder(path.join(there, 'nothing'), own), 'no_folder');
  if (process.platform === 'win32') await refused(openFolder(path.join(process.env.SystemRoot!, 'System32'), own), 'bad_folder');
  const seen = await foldersIn(path.join(root, 'other computer')) as any;
  assert.deepEqual([seen.folders.map((item: any) => [item.name, item.git]), seen.parent], [[['my game', false], ['person', false]], root]);
  assert.equal(await openFolder(chatsFolder(), own), path.join(person, 'prometheus-chats'), 'the folder for chats without a project was not made');

  // ---- reading ----
  const crlf = 'one\r\ntwo\r\nthree\r\n';
  fs.writeFileSync(path.join(there, 'win.txt'), crlf);
  fs.writeFileSync(path.join(there, 'src', 'a.js'), Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n'));
  fs.writeFileSync(path.join(there, '.env'), 'KEY=secret-value');
  fs.writeFileSync(path.join(there, 'picture.png'), Buffer.from([0x89, 0x50, 0, 1, 2, 255]));
  assert.equal(await act('read', { path: 'win.txt' }), 'win.txt (3 lines)\n1: one\n2: two\n3: three');
  assert.match(await act('read', { path: 'src/a.js', start_line: 899, num_lines: 50 }), /showing 899-900\)\n899: line 899\n900: line 900$/);
  assert.match(await act('read', { path: 'src/a.js' }), /\[More from line 401\.\]$/);
  assert.match(await act('batch_read', { files: [{ filename: 'win.txt' }, { filename: 'gone.txt' }] }), /1: one[\s\S]*gone\.txt: There is no gone\.txt/);
  await refused(act('read', { path: '.env' }), 'secret');
  await refused(act('read', { path: 'picture.png' }), 'not_text');
  for (const outside of ['../..', path.join(root, 'workspace', 'x.txt'), 'src/../../x']) await refused(act('read', { path: outside }), 'outside');
  assert.match(await act('list', {}), /src\/\n[\s\S]*win\.txt/);
  const found = await act('search', { pattern: 'LINE 90', case_insensitive: true, glob: '*.js' });
  assert.match(found, /^2 matches in 1 file searched\.\nsrc\/a\.js:90: line 90\nsrc\/a\.js:900: line 900$/);
  assert.match(await act('grep', { path: '.', pattern: 'secret-value' }), /^0 matches/, 'a file with secrets was searched');
  assert.equal((await place.perform({ folder: there, do: 'get', args: { path: 'picture.png' } }) as any).data, Buffer.from([0x89, 0x50, 0, 1, 2, 255]).toString('base64'));
  await refused(place.perform({ folder: there, do: 'get', args: { path: '.env' } }), 'secret');

  // ---- a link never leads out ----
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(there, 'way-out'), 'junction');
  await refused(act('write', { path: 'way-out/x.txt', content: 'x' }), 'outside');
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.rmSync(path.join(there, 'way-out'), { recursive: true });

  // ---- changing: line endings stay, and what was there is kept ----
  assert.match(await act('find_replace', { path: 'win.txt', find: 'one\ntwo', replace: 'one\nnew\ntwo' }), /replaced the text\.\n> 1: one\n> 2: new\n> 3: two\n  4: three$/);
  assert.equal(read('win.txt'), 'one\r\nnew\r\ntwo\r\nthree\r\n');
  await act('insert_after', { path: 'win.txt', after_line: 4, content: 'four' });
  await act('replace_lines', { path: 'win.txt', start_line: 1, end_line: 2, new_content: 'ONE' });
  await act('delete_lines', { path: 'win.txt', start_line: 2, end_line: 2 });
  assert.equal(read('win.txt'), 'ONE\r\nthree\r\nfour\r\n');
  const kept = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? kept(path.join(dir, entry.name)) : [fs.readFileSync(path.join(dir, entry.name), 'utf8')]));
  assert.ok(kept(path.join(own, 'replaced')).includes(crlf), 'the first version was not kept');
  await refused(act('find_replace', { path: 'win.txt', find: 'nowhere', replace: '' }), 'no_match');
  await refused(act('find_replace', { path: 'win.txt', find: 'r', replace: '' }), 'several');
  await refused(act('create', { path: 'win.txt', content: '' }), 'exists');
  await refused(act('write', { path: '.env', content: '' }), 'secret');
  await refused(act('replace_lines', { path: 'win.txt', start_line: 3, end_line: 9, new_content: '' }), 'bad_request');
  // The mark some Windows programs put at the start stays, and so does every line end.
  fs.writeFileSync(path.join(there, 'marked.txt'), '\ufeffabc\r\ndef');
  await act('replace_lines', { path: 'marked.txt', start_line: 1, end_line: 1, new_content: 'ABC' });
  await act('find_replace', { path: 'marked.txt', find: '\nd', replace: '\nD' });
  assert.equal(read('marked.txt'), '\ufeffABC\r\nDef');
  fs.writeFileSync(path.join(there, 'mixed.txt'), 'a\r\nb\nc\r\n');
  await act('find_replace', { path: 'mixed.txt', find: 'b', replace: 'B' });
  assert.equal(read('mixed.txt'), 'a\r\nB\nc\r\n');

  // ---- what may hold secrets, and what is Git's own, under every name and tool ----
  for (const [action, source, destination] of [['copy', '.env', 'b'], ['move', '.env', 'b'], ['move', 'win.txt', 'id_rsa']]) await refused(act(action, { source, destination }), 'secret');
  for (const name of ['.git/config', '.git/hooks/pre-commit', 'src/.GIT/x']) { await refused(act('write', { path: name, content: 'x' }), 'git'); await refused(act('read', { path: name }), 'git'); }
  if (process.platform === 'win32') for (const name of ['.env::$DATA', '.env.', 'win.txt:side', 'con']) await refused(act('read', { path: name }), 'unsafe_path');
  assert.equal(read('.env'), 'KEY=secret-value');

  // ---- all or nothing, also when it fails halfway or someone else saves at the same moment ----
  fs.writeFileSync(path.join(there, 'one'), '1'); fs.writeFileSync(path.join(there, 'block'), 'b');
  await assert.rejects(act('patchset', { edits: [{ filename: 'block', op: 'write_file', content: 'changed' }, { filename: 'one', op: 'rename_file', new_path: 'block/two' }] }));
  assert.deepEqual([read('one'), read('block')], ['1', 'b']);
  if (process.platform === 'win32') { await act('patchset', { edits: [{ filename: 'one', op: 'append', content: 'x' }, { filename: 'ONE', op: 'append', content: 'y' }] }); assert.equal(read('one'), '1xy'); }
  const keepOld = (place as any).keepOld.bind(place);
  fs.writeFileSync(path.join(there, 'busy'), 'old');
  (place as any).keepOld = async (full: string) => { await keepOld(full); if (path.basename(full) === 'busy') fs.writeFileSync(full, 'someone else'); };
  await refused(act('patchset', { edits: [{ filename: 'block', op: 'write_file', content: 'changed' }, { filename: 'busy', op: 'append', content: '!' }] }), 'changed');
  (place as any).keepOld = keepOld;
  assert.deepEqual([read('busy'), read('block')], ['someone else', 'b'], 'a version someone else saved was lost, or half a set stayed');
  assert.deepEqual(fs.readdirSync(there).filter((name) => /^\.[0-9a-f]{12}/.test(name)), [], 'something was left behind');
  // The same for a copy over a file someone else saves, and for a folder that may hold secrets.
  (place as any).keepOld = async (full: string) => { await keepOld(full); fs.writeFileSync(full, 'someone else again'); };
  await refused(act('copy', { source: 'block', destination: 'busy', overwrite: true }), 'changed');
  (place as any).keepOld = keepOld;
  assert.equal(read('busy'), 'someone else again');
  await act('copy', { source: 'block', destination: 'busy', overwrite: true });
  await act('move', { source: 'busy', destination: 'one', overwrite: true });
  assert.deepEqual([read('one'), fs.existsSync(path.join(there, 'busy'))], ['b', false]);
  fs.writeFileSync(path.join(there, 'busy'), '');
  fs.mkdirSync(path.join(there, 'credentials')); fs.writeFileSync(path.join(there, 'credentials', 'x'), 'k');
  await refused(act('copy', { source: 'credentials', destination: 'open' }), 'secret');
  await refused(act('diff', { cwd: 'credentials' }), 'secret');
  fs.rmSync(path.join(there, 'credentials'), { recursive: true });
  // Withdrawn halfway through a set: none of it stays.
  let looked = 0;
  await refused(place.perform({ folder: there, do: 'patchset', args: { edits: [{ filename: 'n1', op: 'create_file', content: '1' }, { filename: 'n2', op: 'create_file', content: '2' }] } }, 3, () => { looked += 1; if (looked === 2) place.halt(3); }), 'ended');
  place.reset();
  assert.deepEqual([looked, fs.existsSync(path.join(there, 'n1')), fs.existsSync(path.join(there, 'n2'))], [2, false, false]);
  // At every single moment it can be withdrawn, what was there is back.
  for (const [action, args, moments] of [['patchset', { edits: [{ filename: 'block', op: 'write_file', content: 'new' }, { filename: 'one', op: 'write_file', content: 'new' }] }, 4], ['copy', { source: 'marked.txt', destination: 'one', overwrite: true }, 2], ['move', { source: 'marked.txt', destination: 'one', overwrite: true }, 2]] as const) {
    for (let moment = 1; moment <= moments; moment += 1) {
      const before = ['block', 'one', 'marked.txt'].map(read);
      let at = 0;
      await refused(place.perform({ folder: there, do: action, args }, 3, () => { at += 1; if (at === moment) place.halt(3); }), 'ended');
      place.reset();
      assert.deepEqual(['block', 'one', 'marked.txt'].map(read), before, `${action} at moment ${moment}`);
    }
  }
  // One disk error, or the owner's no, at every single step: it is all done or all as before, and never under another name.
  const io = fs.promises as any;
  const room = path.join(there, 'steps');
  const all = (): Record<string, string> => Object.fromEntries(fs.readdirSync(room, { recursive: true }).map(String).filter((name) => fs.statSync(path.join(room, name)).isFile()).map((name) => [name.replace(/\\/g, '/'), fs.readFileSync(path.join(room, name), 'utf8')]));
  const start = { src: 'mine', dest: 'old', 'dir/in': 'inner' };
  const jobs: Array<[string, Record<string, unknown>, Record<string, string>]> = [
    ['move', { source: 'steps/src', destination: 'steps/dest', overwrite: true }, { dest: 'mine', 'dir/in': 'inner' }],
    ['move', { source: 'steps/src', destination: 'steps/new' }, { new: 'mine', dest: 'old', 'dir/in': 'inner' }],
    ['move', { source: 'steps/dir', destination: 'steps/dir2' }, { src: 'mine', dest: 'old', 'dir2/in': 'inner' }],
    ['copy', { source: 'steps/src', destination: 'steps/dest', overwrite: true }, { ...start, dest: 'mine' }],
    ['copy', { source: 'steps/dir', destination: 'steps/dir2' }, { ...start, 'dir2/in': 'inner' }],
    ['patchset', { edits: [{ filename: 'steps/src', op: 'write_file', content: 'a' }, { filename: 'steps/dest', op: 'write_file', content: 'b' }] }, { ...start, src: 'a', dest: 'b' }],
  ];
  for (const [action, args, after] of jobs) for (const how of ['error', 'no']) for (const step of ['open', 'lstat', 'stat', 'mkdir', 'copyFile', 'writeFile', 'cp', 'link', 'rename', 'rm']) {
    for (let nth = 1, reached = true; reached; nth += 1) {
      fs.rmSync(room, { recursive: true, force: true });
      for (const [name, text] of Object.entries(start)) { fs.mkdirSync(path.dirname(path.join(room, name)), { recursive: true }); fs.writeFileSync(path.join(room, name), text); }
      const real = io[step];
      let calls = 0;
      io[step] = async (...given: unknown[]) => {
        calls += 1;
        if (calls === nth && how === 'error') throw Object.assign(new Error('disk'), { code: 'EIO' });
        const now = calls;
        try { return await real.apply(io, given); } finally { if (now === nth && how === 'no') place.halt(3); }
      };
      let failed = '';
      try { await place.perform({ folder: there, do: action, args }, 3); } catch (error: any) { failed = error.message; } finally { io[step] = real; place.reset(); }
      reached = calls >= nth;
      // Only the step that finishes it, or tidying after it, can be too late for a no.
      if (reached && how === 'no' && !['link', 'rename', 'rm'].includes(step)) assert.ok(failed, `${action} went on after a no at ${step} ${nth}`);
      const now = all();
      // A leftover that the disk refuses to remove is a second name for something, never the only one.
      if (step === 'rm' && how === 'error') for (const name of Object.keys(now)) if (/(^|\/)\.[^/]+\.(new|old|undo)$/.test(name)) delete now[name];
      assert.deepEqual(now, failed ? start : after, `${action} ${how} at ${step} ${nth}: ${failed}`);
    }
  }
  fs.rmSync(room, { recursive: true, force: true });
  // The disk fails just when someone saves the old name again: both versions stay, and the answer says where.
  const open = io.open;
  fs.writeFileSync(path.join(there, 'src-file'), 'mine');
  io.open = async (file: string, ...rest: unknown[]) => { if (!file.endsWith('.new')) return open(file, ...rest); fs.writeFileSync(path.join(there, 'src-file'), 'parallel'); throw Object.assign(new Error('disk.'), { code: 'EIO' }); };
  const said = await act('move', { source: 'src-file', destination: 'dest-file' }).then(() => '', (error) => error.message);
  io.open = open;
  const keptAs = /What was in src-file before is kept as (\.[0-9a-f]+\.new)\./.exec(said)?.[1] || said;
  assert.deepEqual([read('src-file'), read(keptAs), fs.existsSync(path.join(there, 'dest-file'))], ['parallel', 'mine', false]);
  fs.rmSync(path.join(there, keptAs));
  // The same while a set of changes is undone: what someone saved in between is kept, named, and the rest is still undone.
  const [linkNow, openNow] = [io.link, io.open];
  io.link = async (from: string, to: string) => { await linkNow(from, to); if (path.basename(to) === 'set-b') { fs.writeFileSync(to, 'editor 1'); place.halt(3); } };
  io.open = async (file: string, ...rest: unknown[]) => { if (!file.endsWith('-1.undo')) return openNow(file, ...rest); fs.writeFileSync(path.join(there, 'set-b'), 'editor 2'); throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  const undone = await place.perform({ folder: there, do: 'patchset', args: { edits: ['set-a', 'set-b', 'set-c'].map((filename) => ({ filename, op: 'create_file', content: 'mine' })) } }, 3).then(() => '', (error) => error.message);
  Object.assign(io, { link: linkNow, open: openNow }); place.reset();
  const setKept = /set-b could not be undone: .* is kept as (\.[0-9a-f]+-1\.undo)\./.exec(undone)?.[1] || undone;
  assert.deepEqual([read(setKept), read('set-b'), fs.existsSync(path.join(there, 'set-a')), fs.existsSync(path.join(there, 'set-c'))], ['editor 1', 'editor 2', false, false]);
  fs.rmSync(path.join(there, setKept)); fs.rmSync(path.join(there, 'set-b'));
  // Someone saves the file under its old name while it is being moved: that version stays.
  const link = fs.promises.link;
  fs.writeFileSync(path.join(there, 'src-file'), 'mine');
  (fs.promises as any).link = async (from: string, to: string) => { await link(from, to); if (path.basename(to) === 'dest-file') fs.writeFileSync(path.join(there, 'src-file'), 'parallel'); };
  await act('move', { source: 'src-file', destination: 'dest-file' });
  (fs.promises as any).link = link;
  assert.deepEqual([read('src-file'), read('dest-file')], ['parallel', 'mine']);
  fs.rmSync(path.join(there, 'src-file')); fs.rmSync(path.join(there, 'dest-file'));
  // Withdrawn before it is done: nothing changes. What is asked for later does.
  place.halt(5);
  await refused(place.perform({ folder: there, do: 'write', args: { path: 'late', content: 'x' }, chat: 'a' }, 5), 'ended');
  place.halt(9, 'a');
  await refused(place.perform({ folder: there, do: 'mkdir', args: { path: 'late' }, chat: 'a' }, 8), 'ended');
  await place.perform({ folder: there, do: 'write', args: { path: 'late', content: 'x' }, chat: 'b' }, 8);
  place.reset();
  assert.match(await act('move', { source: 'late', destination: 'later', dry_run: true }), /^Nothing was changed/);
  assert.equal(read('late'), 'x');
  for (const name of ['one', 'block', 'busy', 'late', 'marked.txt', 'mixed.txt']) fs.rmSync(path.join(there, name));

  // All of a set, or none of it.
  await refused(act('patchset', { edits: [{ filename: 'new.txt', op: 'create_file', content: 'x' }, { filename: 'win.txt', op: 'find_replace', find: 'nowhere', replace: '' }] }), 'no_match');
  assert.ok(!fs.existsSync(path.join(there, 'new.txt')), 'half a set was written');
  await act('patchset', { edits: [{ filename: 'new.txt', op: 'create_file', content: 'x\n' }, { filename: 'new.txt', op: 'find_replace', find: 'x', replace: 'y' }, { filename: 'win.txt', op: 'rename_file', new_path: 'src/moved.txt' }] });
  assert.deepEqual([read('new.txt'), fs.existsSync(path.join(there, 'win.txt')), read('src/moved.txt')], ['y\n', false, 'ONE\r\nthree\r\nfour\r\n']);
  // Edits at the same moment do not lose each other.
  await Promise.all(Array.from({ length: 12 }, (_, i) => act('append', { path: 'log.txt', content: `${i}\n` })));
  assert.equal(read('log.txt').split('\n').length, 13);
  await act('delete_file', { path: 'log.txt' });
  assert.ok(!fs.existsSync(path.join(there, 'log.txt')));
  await act('copy', { source: 'src', destination: 'lib/src' });
  await act('move', { source: 'lib/src/moved.txt', destination: 'lib/back.txt' });
  assert.deepEqual([fs.existsSync(path.join(there, 'lib/src/a.js')), read('lib/back.txt')], [true, 'ONE\r\nthree\r\nfour\r\n']);
  await refused(act('move', { source: 'lib', destination: 'src' }), 'exists');

  // ---- git, and what a chat should know ----
  const git = (...args: string[]): string => execFileSync('git', ['-C', there, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(there, 'AGENTS.md'), 'Use tabs here.');
  fs.writeFileSync(path.join(there, '.gitignore'), '.env\n');
  git('add', '.'); git('commit', '-q', '-m', 'first');
  fs.appendFileSync(path.join(there, 'new.txt'), 'z\n');
  assert.match(await act('status'), /## main\n M new\.txt/);
  assert.match(await act('diff', { path: 'new.txt' }), /\+z/);
  assert.match(await act('log'), /t: first$/);
  await act('apply_patch', { patch: '--- a/new.txt\n+++ b/new.txt\n@@ -1,2 +1,2 @@\n y\n-z\n+zz\n' });
  assert.equal(read('new.txt').replace(/\r/g, ''), 'y\nzz\n');
  await refused(act('apply_patch', { patch: '--- a/../../x\n+++ b/../../x\n@@ -0,0 +1 @@\n+x\n' }), 'outside');
  await refused(act('apply_patch', { patch: '--- a/new.txt\n+++ b/new.txt\n@@ -1 +1 @@\n-not there\n+x\n' }), 'no_match');
  // A patch reaches exactly the files it names, and none that may hold secrets, however it names them.
  fs.writeFileSync(path.join(there, 'f.txt'), 'one\n'); fs.writeFileSync(path.join(there, 'lib', 'f.txt'), 'one\n');
  await act('apply_patch', { patch: '--- lib/f.txt\n+++ lib/f.txt\n@@ -1 +1 @@\n-one\n+two\n' });
  assert.deepEqual([read('f.txt'), read('lib/f.txt')], ['one\n', 'two\n']);
  await refused(act('apply_patch', { patch: 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-one\n+two\ndiff --git a/.env b/c\nsimilarity index 100%\ncopy from .env\ncopy to c\n' }), 'secret');
  assert.deepEqual([read('f.txt'), fs.existsSync(path.join(there, 'c'))], ['one\n', false]);
  await act('apply_patch', { patch: 'diff --git a/f.txt b/g.txt\nsimilarity index 100%\nrename from f.txt\nrename to g.txt\n' });
  assert.deepEqual([fs.existsSync(path.join(there, 'f.txt')), read('g.txt')], [false, 'one\n']);
  // A rename keeps how the file is written, and a changed line that looks like a header is only a line.
  fs.writeFileSync(path.join(there, 'marked.txt'), '\ufeffabc\r\n');
  await act('apply_patch', { patch: 'diff --git a/marked.txt b/moved.txt\nsimilarity index 100%\nrename from marked.txt\nrename to moved.txt\n' });
  assert.equal(read('moved.txt'), '\ufeffabc\r\n');
  fs.writeFileSync(path.join(there, 'x'), '\ufeffabc\r\n'); fs.writeFileSync(path.join(there, 'y'), 'xyz\n');
  await act('apply_patch', { patch: 'diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\ndiff --git a/y b/x\nsimilarity index 100%\nrename from y\nrename to x\n' });
  assert.deepEqual([read('x'), read('y')], ['xyz\n', '\ufeffabc\r\n']);
  fs.writeFileSync(path.join(there, '.patch'), 'mine'); fs.writeFileSync(path.join(there, 'h'), 'old\n');
  await act('apply_patch', { patch: '--- h\n+++ h\n@@ -1 +1 @@\n-old\n+++ .patch\n--- moved.txt\n+++ moved.txt\n@@ -1 +1 @@\n-abc\n+abcd\n' });
  assert.deepEqual([read('h'), read('.patch'), read('moved.txt')], ['++ .patch\n', 'mine', '\ufeffabcd\r\n']);
  assert.match(await act('preview_patch', { patch: '--- a/g.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n' }), /Nothing was changed/);
  assert.equal(read('g.txt'), 'one\n');
  // Git shows the project's own part of a larger repository, never a file that may hold secrets, and the folder that was asked for.
  git('add', '-f', '.env'); git('commit', '-q', '-m', 'env');
  fs.appendFileSync(path.join(there, '.env'), '-2');
  const changed = await act('diff');
  assert.deepEqual([/secret-value/.test(changed), /not shown because they may hold secrets: \.env/.test(changed)], [false, true]);
  assert.equal(await act('diff', {}, path.join(there, 'src')), 'No differences.');
  fs.mkdirSync(path.join(there, 'nested'));
  execFileSync('git', ['-C', path.join(there, 'nested'), 'init', '-q', '-b', 'inner']);
  assert.match(await act('status', { cwd: 'nested' }), /inner/);
  fs.rmSync(path.join(there, 'nested'), { recursive: true });
  git('checkout', '-q', '--', '.env');
  assert.deepEqual(await place.look(there), { folder: there, branch: 'main', rules: [{ name: 'AGENTS.md', text: 'Use tabs here.' }] });
}

/** Two computers, a project and its chats, through the tools a model calls. */
async function chats(): Promise<void> {
  const { getConfig } = await import('../../config/config');
  const { getApprovalQueue } = await import('../verification-flow');
  const { resolveApprovalDecision } = await import('../approval-actions');
  const { attachComputers, computersRouter, getComputerHome, stopComputers } = await import('./runtime');
  const { createComputersPageRouter, chatsByComputer } = await import('./routes');
  const projectsRouter = (await import('../routes/projects.router')).router;
  const sessionRoutes = (await import('express')).default.Router();
  const { registerSessionsRoutes, registerSessionsDetailRoutes } = await import('../routes/chat/sessions');
  const noDeps: any = { requireSafeSessionParam: (_req: any, _res: any, next: any) => next(), editRerunAbortResetSessions: new Set(), startMainChatGoalRunner: () => {}, broadcastMainChatGoalState: () => {}, storageAwareStatus: () => 500 };
  registerSessionsRoutes(sessionRoutes, noDeps);
  registerSessionsDetailRoutes(sessionRoutes, noDeps);
  const { Executor } = await import('./executor');
  const { executeTool } = await import('../agents-runtime/subagent-executor');
  const { executePrometheusThreadOps } = await import('../threads/thread-ops');
  const { placeContext } = await import('./place');
  const { attachSessionToProject } = require('../projects/project-store') as typeof import('../projects/project-store');
  const { addMessage, flushSession, touchSession } = require('../session') as typeof import('../session');
  const setSessionChannel = (id: string): void => { touchSession(id, { channel: 'telegram' } as any); flushSession(id); };
  const express = (await import('express')).default;
  const cm = getConfig();
  const app = express();
  app.use(express.json(), computersRouter, createComputersPageRouter((req: any) => ({ surface: req.headers['x-test-surface'] || 'none' })), projectsRouter, sessionRoutes);
  app.use((await import('../routes/coding.router')).router);
  const server = http.createServer(app);
  const sockets = attachComputers(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cm.updateConfig({ ...(cm.getConfig() as any), workspace: { path: workspace }, computers: { enabled: true, endpoint } } as any);
  const call = async (surface: string, route: string, body?: object, method = body ? 'POST' : 'GET'): Promise<any> => {
    const answer = await fetch(endpoint + route, { method, headers: { 'Content-Type': 'application/json', 'X-Test-Surface': surface }, body: body && JSON.stringify(body) });
    return { status: answer.status, ...(await answer.json() as object) };
  };
  const pending = (): any => getApprovalQueue().listPending().find((record) => record.approvalKind === 'remote_computer');
  const answer = async (yes = true): Promise<any> => { const card = await until('a card', pending); resolveApprovalDecision(yes ? { approvalId: card.id, decision: 'approved', ownerVerified: true } : { approvalId: card.id, decision: 'rejected' }); return card.remoteComputer; };
  const chat = (id: string): string => { addMessage(id, { role: 'user', content: 'hello', timestamp: Date.now() } as any); flushSession(id); return id; };
  const tool = (session: string, name: string, args: object): Promise<any> => executeTool(name, args, workspace, {} as any, session);

  /** Changing files on this computer has its own approval, which is not what this tests. */
  const onThisOne = async (work: Promise<any>): Promise<any> => {
    const card = await until('this computer to ask', () => getApprovalQueue().listPending().find((record) => record.approvalKind !== 'remote_computer'));
    resolveApprovalDecision({ approvalId: card.id, decision: 'approved' });
    return work;
  };

  const home = await getComputerHome();
  const start = async (): Promise<InstanceType<typeof Executor>> => {
    const executor = new Executor({ dir: path.join(root, 'program 2'), log: () => {}, watchdog: { command: process.execPath, args: ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.exit())'] } });
    const known = home.list().length > 0;
    await executor.start(known ? undefined : { endpoint, homeKey: home.homeKey, joinId: home.createJoin({ chatId: 'default', name: 'Studio', endpoint }).id });
    if (!known) assert.equal((await answer()).type, 'join');
    await until('it to be online', () => home.list()[0]?.online);
    return executor;
  };
  let executor = await start();
  const { id } = home.list()[0];

  // ---- the owner chooses a folder there; nobody else looks around ----
  assert.equal((await call('none', `/api/computers/${id}/folders`)).code, 'owner_only');
  const listed = await call('desktop', `/api/computers/${id}/folders?path=${encodeURIComponent(path.dirname(there))}`);
  assert.deepEqual(listed.folders.map((item: any) => [item.name, item.git]), [['my game', true], ['person', false]]);
  const made = await call('desktop', '/api/projects', { name: 'My game', workspacePath: { computer: 'Studio', folder: there } });
  assert.deepEqual([made.status, made.place, made.workspacePath], [201, { computer: id, folder: there, name: 'Studio' }, undefined]);
  assert.equal((await call('desktop', '/api/projects', { name: 'No', workspacePath: { computer: 'Studio', folder: path.join(there, 'gone') } })).status, 400);
  // A new project can also start there, in a folder that is made for it, or in one of this computer.
  for (const [route, body] of [[`${id}/new-folder`, { name: 'Car' }], ['moves', { projectId: made.id, computer: 'main' }], ['moves/plan', { projectId: made.id, computer: 'main' }]] as const) assert.equal((await call('none', `/api/computers/${route}`, body)).code, 'owner_only', route);
  for (const route of ['this/folders', `moves/${made.id}`]) assert.equal((await call('none', `/api/computers/${route}`)).code, 'owner_only', route);
  assert.deepEqual((await call('desktop', `/api/computers/this/folders?path=${encodeURIComponent(path.dirname(there))}`)).folders.map((item: any) => item.name), ['my game', 'person']);
  const empty = await call('desktop', '/api/computers/Studio/new-folder', { name: ' Car: Museum/../x. ' });
  assert.deepEqual([empty.computer, path.basename(empty.folder), path.basename(path.dirname(empty.folder)), fs.readdirSync(empty.folder)], [id, 'Car- Museum-..-x', 'prometheus-projects', []]);
  const museum = await call('desktop', '/api/projects', { name: 'Car Museum', workspacePath: { computer: empty.computer, folder: empty.folder } });
  assert.equal(museum.status, 201);
  // The same name again, also from two places at once: a folder goes to one project, even while it is empty.
  assert.match((await call('desktop', '/api/computers/Studio/new-folder', { name: 'Car: Museum/../x' })).error, /There is already a folder/);
  fs.renameSync(empty.folder, `${empty.folder} old`);
  assert.match((await call('desktop', '/api/computers/Studio/new-folder', { name: 'Car: Museum/../x' })).error, /The project Car Museum already has the folder/);
  const both = await Promise.all(['desktop', 'paired_device'].map((surface) => call(surface, '/api/computers/Studio/new-folder', { name: 'Twice' })));
  assert.deepEqual(both.map((item) => item.code || 'made').sort(), ['exists', 'made']);
  await call('desktop', `/api/projects/${museum.id}`, undefined, 'DELETE');
  const { descriptor } = home.find(id);
  descriptor.features = descriptor.features!.filter((name) => name !== 'make/1');
  assert.equal((await call('desktop', `/api/computers/${id}/new-folder`, { name: 'Old' })).code, 'old_program');
  descriptor.features.push('make/1');
  attachSessionToProject(made.id, chat('chat_game'));
  attachSessionToProject(made.id, chat('telegram_5'));
  chat('chat_other');

  const branches = async (surface: string) => (await call(surface, '/api/coding/session-metadata?sessionIds=chat_game,telegram_5')).sessions;
  const noBranch = [{ sessionId: 'chat_game', connected: false }, { sessionId: 'telegram_5', connected: false }];
  assert.deepEqual(await branches('desktop'), noBranch);

  // ---- the first use asks once, for all chats of the app ----
  assert.match(await placeContext('chat_game'), /On Studio \([\s\S]*is online now/);
  assert.equal(pending(), undefined, 'the start of a turn asked the owner');
  const no = tool('chat_game', 'workspace_read', { action: 'read', path: 'AGENTS.md' });
  assert.match((await answer(false)).title, /^Let your chats use Studio\?$/);
  assert.deepEqual([(await no).error, /not_approved/.test((await no).result)], [true, true]);
  const first = tool('chat_game', 'workspace_read', { action: 'read', path: 'AGENTS.md' });
  assert.match((await answer()).facts[0], /^Until you turn this off, all your chats/);
  assert.match((await first).result, /1: Use tabs here\./);
  assert.match(await placeContext('chat_game'), /Git branch: main[\s\S]*## AGENTS\.md[\s\S]*Use tabs here\./);
  assert.equal(await placeContext('chat_other'), '');
  for (const surface of ['desktop', 'mobile']) {
    assert.deepEqual(await branches(surface), [
      { sessionId: 'chat_game', connected: true, projectName: 'My game', branch: 'main' },
      noBranch[1],
    ]);
  }
  assert.equal(pending(), undefined, 'sidebar reads must never ask for access');

  // ---- the usual tools work there, under their names, and never here ----
  const wrote = await tool('chat_game', 'workspace_edit', { action: 'write', path: 'notes/plan.md', content: 'jump higher\n' });
  assert.deepEqual([wrote.error, read('notes/plan.md'), fs.readdirSync(workspace).includes('notes')], [false, 'jump higher\n', false]);
  assert.deepEqual(wrote.extra.place, { computer: id, folder: there });
  assert.match((await tool('chat_game', 'workspace_read', { action: 'search', pattern: 'jump' })).result, /notes\/plan\.md:1: jump higher/);
  assert.match((await tool('chat_game', 'read_file', { filename: 'notes/plan.md' })).result, /jump higher/, 'an older tool name read this computer');
  assert.match((await tool('chat_game', 'workspace_git', { action: 'status' })).result, /notes\//);
  assert.match((await tool('chat_game', 'workspace_git', { action: 'commit', message: 'x' })).result, /nothing was done here instead[\s\S]*with git/);
  const ran = await tool('chat_game', 'workspace_run', { action: 'run', command: 'node -p "process.cwd()"' });
  assert.deepEqual([ran.error, ran.result.includes(there)], [false, true], ran.result);
  assert.ok((await tool('chat_game', 'workspace_run', { action: 'run', command: 'node -p "process.cwd()"', cwd: 'src' })).result.includes(path.join(there, 'src')));
  const bad = await tool('chat_game', 'workspace_run', { action: 'run', command: 'node -e "process.exit(3)"' });
  assert.deepEqual([bad.error, /exit 3/.test(bad.result)], [true, true]);
  const literal = await tool('chat_game', 'workspace_run', { action: 'run', program: 'node', argv: ['-p', '1+1'], command: '' });
  assert.match(literal.result, /\n2$/);
  const exact = await tool('chat_game', 'workspace_run', { action: 'run', program: 'node', argv: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a"b', '', 'two words', "it's", 'say "hi" \\', 'end\\'] });
  assert.ok(exact.result.includes(JSON.stringify(['a"b', '', 'two words', "it's", 'say "hi" \\', 'end\\'])), exact.result);
  // Not done under a harmless name, as a dry run, or here because the name is not known there.
  assert.equal((await tool('chat_game', 'workspace_read', { action: 'write', path: 'x1', content: 'x' })).error, true);
  assert.match((await tool('chat_game', 'workspace_edit', { action: 'write', path: 'x1', content: 'x', dry_run: true })).result, /has no dry run/);
  assert.match((await tool('chat_game', 'workspace_edit', { action: 'move', source: 'AGENTS.md', destination: 'x1', dry_run: true })).result, /^Nothing was changed/);
  assert.deepEqual([fs.existsSync(path.join(there, 'x1')), fs.existsSync(path.join(there, 'AGENTS.md'))], [false, true]);
  for (const name of ['run_tests', 'run_formatter', 'run_linter', 'run_typecheck', 'clone_repo', 'validate_file', 'rename_file']) assert.match((await tool('chat_game', name, { command: 'node -v' })).result, /nothing was done here instead/, name);

  // A server: started, followed, typed into and stopped.
  const server2 = await tool('chat_game', 'workspace_run', { action: 'start', stdin: true, command: 'node -e "console.log(\'up\');process.stdin.on(\'data\',d=>console.log(\'got \'+d))"' });
  const [, runId] = /run=([0-9a-f-]{36})/.exec(server2.result)!;
  assert.match(server2.result, /up[\s\S]*still running/);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'submit', runId, data: 'jump' })).result, /got jump/);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'status', runId })).result, /running/);
  // Use the same CommonJS registry and store as the tool executor under tsx.
  const registry = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
  const runtime = registry.registerLiveRuntime({ kind: 'main_chat', label: 'remote', sessionId: 'chat_game' });
  const progress: string[] = [];
  const waiting = executeTool('workspace_run', { action: 'wait', runId, timeout_ms: 3000 }, workspace, {
    sendSSE: (event: string, data: any) => { if (event === 'tool_progress') progress.push(data.message); },
  } as any, 'chat_game');
  registry.addPendingRuntimeSteer(runtime, { sessionId: 'chat_game', message: 'update?' });
  assert.equal((await waiting).extra?.interrupted, true);
  assert.match(progress[0], /Studio: running · \d+:\d\d/);
  registry.consumePendingRuntimeSteersForSession('chat_game', 16, runtime);
  registry.finishLiveRuntime(runtime);
  const abort = new AbortController();
  const observing = executeTool('workspace_run', { action: 'wait', runId, timeout_ms: 3000 }, workspace, { abortSignal: { aborted: false, signal: abort.signal } } as any, 'chat_game');
  abort.abort();
  assert.equal((await observing).extra?.cancelled, true);
  assert.equal(home.job(runId)?.state, 'running');
  const timers = require('../timers/timer-store') as typeof import('../timers/timer-store');
  const wakes = () => timers.listMainChatTimers().filter(t => t.status === 'pending' && t.origin?.processRunId === `remote:${runId}`);
  for (let i = 0; i < 2; i++) assert.match((await tool('chat_game', 'workspace_run', { action: 'wait', runId, wake_on_exit: true })).result, /will wake/);
  assert.equal(wakes().length, 1);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'kill', runId })).result, /stopped, confirmed/);
  assert.equal(wakes().length, 0);
  const wakeJob = await tool('chat_game', 'workspace_run', { action: 'start', command: 'node -e "setTimeout(()=>console.log(987654),500)"', wake_on_exit: true });
  const wakeId = /run=([0-9a-f-]{36})/.exec(wakeJob.result)![1];
  await home.wait(wakeId, 15000);
  const { syncProcessExitWakes } = require('../process/exit-wake') as typeof import('../process/exit-wake');
  syncProcessExitWakes();
  const due = await until('remote wake', () => timers.listMainChatTimers().find(t => t.origin?.processRunId === `remote:${wakeId}` && t.origin.processExited));
  assert.equal(due.sessionId, 'chat_game');
  assert.ok(!due.instruction.includes('987654'));
  assert.match((await tool('chat_game', 'workspace_run', { action: 'wait', runId: wakeId })).result, /987654/);
  assert.equal(timers.listMainChatTimers({ includeDone: true }).find(t => t.id === due.id)?.status, 'cancelled');

  const slow = await tool('chat_game', 'workspace_run', { action: 'run', command: 'node -e "setInterval(()=>{},1000)"', yield_time_ms: 10000 });
  assert.match(slow.result, /will wake/);
  assert.ok(timers.listMainChatTimers().some(t => t.origin?.processRunId === `remote:${slow.extra.runId}`));
  await tool('chat_game', 'workspace_run', { action: 'kill', runId: slow.extra.runId });

  // Losing access outside this chat must still notify the owner, exactly once.
  const external = await tool('chat_game', 'workspace_run', { action: 'start', command: 'node -e "console.log(123456);setInterval(()=>{},1000)"', wake_on_exit: true });
  const externalId = external.extra.runId;
  await home.settledStart(externalId, 5000);
  await home.cancel(externalId);
  assert.equal((await home.wait(externalId, 15000)).receipt?.state, 'cancelled');
  syncProcessExitWakes();
  syncProcessExitWakes();
  const notices = () => timers.listMainChatTimers().filter(t => t.origin?.processRunId === `remote:${externalId}`);
  const stopped = await until('external cancellation wake', () => notices().find(t => t.origin?.processExited));
  assert.equal(notices().length, 1);
  assert.equal(stopped.sessionId, 'chat_game');
  assert.match(stopped.instruction, /was cancelled/);
  assert.ok(!stopped.instruction.includes('123456'));
  await tool('chat_game', 'workspace_run', { action: 'wait', runId: externalId });

  // Stopping the turn stops what it started.
  const stopping = new AbortController();
  const going = await executeTool('workspace_run', { action: 'start', wake_on_exit: true, command: 'node -e "setInterval(()=>{},1000)"' }, workspace, { abortSignal: { aborted: false, signal: stopping.signal } } as any, 'chat_game');
  const goingId = /run=([0-9a-f-]{36})/.exec(going.result)![1];
  await home.settledStart(goingId, 5000);
  assert.match(going.result, /will wake/);
  stopping.abort();
  assert.equal((await home.wait(goingId, 15_000)).receipt?.state, 'cancelled');
  assert.ok(!timers.listMainChatTimers().some(t => t.origin?.processRunId === `remote:${goingId}`));

  // Full paths in this computer's workspace are still this computer, and a file can go across.
  fs.writeFileSync(path.join(workspace, 'attached.txt'), 'from the owner');
  assert.match((await tool('chat_game', 'workspace_read', { action: 'read', path: path.join(workspace, 'attached.txt') })).result, /from the owner/);
  await tool('chat_game', 'workspace_edit', { action: 'copy', source: path.join(workspace, 'attached.txt'), destination: 'docs/attached.txt' });
  assert.equal(read('docs/attached.txt'), 'from the owner');
  const back = await tool('chat_game', 'workspace_edit', { action: 'copy', source: 'picture.png', destination: path.join(workspace, 'picture.png') });
  assert.equal(back.error, false, back.result);
  assert.equal(fs.readFileSync(path.join(workspace, 'picture.png')).length, 6);
  assert.match((await tool('chat_game', 'workspace_edit', { action: 'copy', source: 'picture.png', destination: path.join(root, 'picture.png') })).result, /outside/);
  // A folder that is missing here is made, as for any other copy, but only for a file that arrives, and never through a link.
  const fetchTo = (destination: string, more: object = {}): Promise<any> => tool('chat_game', 'workspace_edit', { action: 'copy', source: 'picture.png', destination, ...more });
  const deep = await fetchTo(path.join(workspace, 'shots', 'new', 'picture.png'));
  assert.equal(deep.error, false, deep.result);
  assert.equal(fs.readFileSync(path.join(workspace, 'shots', 'new', 'picture.png')).length, 6);
  assert.match((await fetchTo(path.join(workspace, 'not', 'picture.png'), { create_dirs: false })).result, /no_folder/);
  assert.match((await fetchTo(path.join(workspace, 'not', 'picture.png'), { source: 'gone.png' })).result, /not_found/);
  assert.equal((await fetchTo(path.join(workspace, 'not', 'here', `${'x'.repeat(300)}.png`))).error, true);
  assert.ok(!fs.existsSync(path.join(workspace, 'not')));
  // It goes away while the file is on its way: made again only when that was allowed.
  const { Requests } = require('./requests') as typeof import('./requests');
  const ask = Requests.prototype.ask;
  fs.mkdirSync(path.join(workspace, 'not'));
  Requests.prototype.ask = async function (this: any, kind: string, ...rest: any[]) { const got = await (ask as any).call(this, kind, ...rest); if (kind === 'place.file') fs.rmSync(path.join(workspace, 'not'), { recursive: true, force: true }); return got; } as any;
  try { assert.match((await fetchTo(path.join(workspace, 'not', 'picture.png'), { create_dirs: false })).result, /no_folder/); } finally { Requests.prototype.ask = ask; }
  assert.ok(!fs.existsSync(path.join(workspace, 'not')));
  fs.mkdirSync(path.join(root, 'elsewhere'));
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(workspace, 'link'), 'junction');
  assert.match((await fetchTo(path.join(workspace, 'link', 'sub', 'picture.png'))).result, /outside/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'elsewhere')), []);
  fs.writeFileSync(path.join(workspace, '.env'), 'HOME=secret');
  assert.match((await tool('chat_game', 'workspace_edit', { action: 'copy', source: path.join(workspace, '.env'), destination: 'plain.txt' })).result, /secret\)/);
  assert.ok(!fs.existsSync(path.join(there, 'plain.txt')));

  // A chat outside the project works here, as always.
  await onThisOne(tool('chat_other', 'workspace_edit', { action: 'write', path: 'here.txt', content: 'x' }));
  assert.deepEqual([fs.existsSync(path.join(workspace, 'here.txt')), fs.existsSync(path.join(there, 'here.txt'))], [true, false]);

  // ---- who the yes covers ----
  const messenger = tool('telegram_5', 'workspace_read', { action: 'exists', path: 'AGENTS.md' });
  assert.match((await answer(false)).title, /^Let this chat use Studio\?$/, 'a chat from outside the app went along with the others');
  assert.equal((await messenger).error, true);
  assert.doesNotMatch(await placeContext('telegram_5'), /Use tabs here/, 'a chat that may not read there was told what is there');
  const { inPlaceOf } = { inPlaceOf: (kind: 'schedule' | 'agent') => home.inPlace({ caller: { kind, id: 'x', label: 'x', chatId: 'x' }, computer: id, folder: there, kind: 'file', params: { do: 'exists', args: { path: '.' } }, what: 'look' }) };
  for (const kind of ['schedule', 'agent'] as const) await assert.rejects(inPlaceOf(kind), /Only a chat with the owner/);
  assert.equal(pending(), undefined);

  // ---- finding, continuing and starting work there from any chat ----
  const turns: Array<{ session: string; text: string }> = [];
  const deps: any = { runInteractiveTurn: async (text: string, session: string) => { turns.push({ session, text }); return { text: 'All jumps work.' }; } };
  const threads = (args: object): Promise<any> => executePrometheusThreadOps('chat_other', args, deps);
  const [project] = (await threads({ action: 'list_projects', computer: 'studio' })).projects;
  assert.deepEqual([project.name, project.computer, project.folder, project.sessionCount], ['My game', 'Studio', there, 2]);
  assert.deepEqual((await threads({ action: 'list', computer: 'Studio' })).sessions.map((item: any) => item.id).sort(), ['chat_game', 'telegram_5']);
  await assert.rejects(threads({ action: 'list', computer: 'Nowhere' }));
  const { session } = await threads({ action: 'create', title: 'Jumps', prompt: 'Check the jumps', launch_mode: 'ping', computer: 'Studio', workspace: there });
  assert.deepEqual([session.project, session.folder, session.workspace], ['My game', there, undefined], 'a second project was made for the same folder');
  await until('its first turn', () => turns.some((turn) => turn.session === session.id && /Check the jumps/.test(turn.text)));
  assert.match((await tool(session.id, 'workspace_read', { action: 'read', path: 'notes/plan.md' })).result, /jump higher/, 'the new chat does not work there');
  // A messenger chat does not get further by asking one of the owner's chats, or by starting a new one.
  const { callerFor } = await import('./caller');
  setSessionChannel('telegram_5');
  const outside = (args: object): Promise<any> => executePrometheusThreadOps('telegram_5', args, deps);
  for (const args of [{ action: 'send', session_id: 'chat_game', message: 'hi' }, { action: 'create', title: 'x', prompt: 'x', launch_mode: 'forget', project_id: made.id }]) {
    const asked = assert.rejects(outside(args), /not approved/);
    assert.match((await answer(false)).title, /^Let this chat use/);
    await asked;
  }
  touchSession('prom_child', { channel: 'telegram' } as any);
  chat('prom_child');
  assert.equal(callerFor('prom_child').own, false);
  assert.equal(callerFor(session.id).own, true);
  // What does not fit together is refused, before anything of it starts.
  const local = (await call('desktop', '/api/projects', { name: 'Here' })).id;
  await assert.rejects(threads({ action: 'create', title: 'x', prompt: 'x', launch_mode: 'forget', project_id: local, computer: 'Studio', workspace: there }), /does not live on Studio/);
  await assert.rejects(threads({ action: 'create', title: 'x', prompt: 'x', launch_mode: 'forget', project_id: local, session_id: session.id }), /already exists outside Here/);
  const before = turns.length;
  await assert.rejects(threads({ action: 'create_many', project_id: made.id, threads: [{ title: 'a', prompt: 'a', launch_mode: 'forget' }, { title: 'b', prompt: 'b', launch_mode: 'nonsense' }] }), /launch_mode/);
  for (const id of ['chat_other', 'chat_elsewhere', 'prom_twice']) {
    if (id === 'chat_elsewhere') chat(id);
    await assert.rejects(threads({ action: 'create_many', project_id: made.id, launch_mode: 'forget', threads: [{ title: 'a', prompt: 'a', ...(id === 'prom_twice' ? { session_id: id } : {}) }, { title: 'b', prompt: 'b', session_id: id }] }));
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(turns.length, before, 'part of a refused set was started');
  const { projectAt } = await import('./place');
  assert.equal(projectAt({ computer: id, folder: '/srv/p/MyRepo' }), null);
  const elsewhere = path.join(root, 'other computer', 'second');
  fs.mkdirSync(elsewhere);
  const second = await threads({ action: 'create_project', title: 'Second', computer: 'Studio', workspace: elsewhere });
  assert.deepEqual([second.project.computer, second.project.folder], ['Studio', elsewhere]);
  assert.deepEqual([...(await chatsByComputer(id)).only!].sort(), ['chat_game', session.id, 'telegram_5'].sort(), 'the phone lists other chats for this computer');
  assert.match((await tool('chat_other', 'computer_ops', { action: 'list' })).result, /your chats may work there[\s\S]*Project "My game" lives there/);

  // ---- naming a project that lives there, from a chat that works here ----
  const ops = (args: { action: string; [key: string]: unknown }): Promise<any> => { const call = tool('chat_other', 'computer_ops', { computer: 'Studio', ...args }); return args.action === 'run' ? call : onThisOne(call); };
  for (const name of ['My game', made.id]) {
    const ran = await ops({ action: 'run', project: name, command: 'node -p "process.cwd()"' });
    assert.equal(ran.error, false, ran.result);
    assert.ok(ran.result.split('Output from')[1]?.includes(there), ran.result);
  }
  const got = await ops({ action: 'bring', project: 'my game', paths: ['notes\\plan.md', './notes/plan.md', 'no/such.md', 'what?.md', 'notes'] });
  assert.equal(got.error, false, got.result);
  const [, landed] = /^Brought back 1 file \([^)]*\) to (\S+): notes\/plan\.md$/m.exec(got.result)!;
  assert.deepEqual(fs.readFileSync(path.join(workspace, landed, 'notes/plan.md')), fs.readFileSync(path.join(there, 'notes/plan.md')));
  assert.match(got.result, /Not brought back: no\/such\.md \([^)]*There is no [^)]*\), what\?\.md \(uses characters that are not portable\), notes \([^)]*Only one file/);
  const jobs = home.recentJobs().length;
  for (const args of [{ action: 'run', command: 'node -p 1', bring_back: ['a'] }, { action: 'bring', paths: ['notes/plan.md'], into_project: true }, { action: 'copy' }]) {
    const no = await ops({ project: 'My game', ...args });
    assert.deepEqual([no.error, /lives on Studio/.test(no.result)], [true, true], no.result);
  }
  assert.equal(home.recentJobs().length, jobs, 'a refused call started a command');
  // A folder here with that name is the one that is meant, and a name nobody has is still an error.
  fs.mkdirSync(path.join(workspace, 'My game'));
  assert.doesNotMatch((await ops({ action: 'bring', project: 'My game', paths: ['notes/plan.md'] })).result, /notes\/plan\.md$/m);
  fs.rmSync(path.join(workspace, 'My game'), { recursive: true });
  assert.match((await ops({ action: 'run', project: 'No such game', command: 'node -p 1' })).result, /no_folder/);
  // A file with that name is not a folder.
  fs.writeFileSync(path.join(workspace, 'My game'), '');
  for (const args of [{ action: 'run', command: 'node -p 1' }, { action: 'bring', paths: ['notes/plan.md'] }]) assert.equal((await ops({ project: 'My game', ...args })).error, false);
  fs.rmSync(path.join(workspace, 'My game'));
  // One that is being handed to another gateway, or moved while the command waited, is left alone.
  const { fence, unfence } = require('./ownership-fence') as typeof import('./ownership-fence');
  const { updateProject } = require('../projects/project-store') as typeof import('../projects/project-store');
  const plan = { id: 'handed-over', kind: 'project', subject: made.id } as unknown as Parameters<typeof fence>[1];
  const count = home.recentJobs().length;
  fence(cm.getConfigDir(), plan, []);
  for (const args of [{ action: 'run', command: 'node -p 1' }, { action: 'bring', paths: ['notes/plan.md'] }]) assert.match((await ops({ project: made.id, ...args })).result, /failed: This item is read-only/);
  unfence(cm.getConfigDir(), plan);
  assert.equal(home.recentJobs().length, count, 'a command ran in a project that is being handed over');
  const holder = await home.submit({ chatId: 'chat_other', caller: callerFor('chat_other'), computer: id, command: 'node -e "setInterval(()=>{},1000)"' });
  for (const change of ['moved', 'handed over']) {
    const queued = ops({ action: 'run', project: made.id, command: 'node -p 1609', wait_for_turn_minutes: 2 });
    await until('it to wait', () => home.recentJobs().some((job) => job.state === 'waiting'));
    if (change === 'moved') updateProject(made.id, { workspacePath: { computer: id, folder: path.join(root, 'other computer', 'elsewhere') } });
    else fence(cm.getConfigDir(), plan, []);
    const late = await queued;
    assert.match(late.result, change === 'moved' ? /did not run\. The project My game does not live in .* any more/ : /did not run\. This item is read-only/);
    assert.doesNotMatch(late.result, /^1609$/m);
    if (change === 'moved') updateProject(made.id, { workspacePath: { computer: id, folder: there } });
    else unfence(cm.getConfigDir(), plan);
  }
  await home.cancel(holder.id);
  await home.wait(holder.id, 60_000);

  // ---- a chat there without a project ----
  const lone = await call('desktop', '/api/sessions', { id: 'prom_lone', computer: 'Studio' });
  assert.deepEqual([lone.status, lone.session.id, lone.session.computer, lone.session.computerName], [200, 'prom_lone', id, 'Studio']);
  assert.equal((await call('desktop', '/api/sessions', { id: 'prom_nowhere', computer: 'Nowhere' })).status, 409);
  assert.equal((await call('desktop', '/api/sessions', { id: 'chat_other', computer: 'Studio' })).code, 'chat_exists', 'a chat from here was moved there');
  const session2 = require('../session') as typeof import('../session');
  assert.deepEqual([session2.sessionExists('prom_nowhere'), session2.getSessionComputer('chat_other')], [false, undefined], 'it was made here instead');
  chat('prom_lone');
  const own = path.join(person, 'prometheus-chats');
  assert.match(await placeContext('prom_lone'), /^## Where this chat works\nOn Studio [\s\S]*"my Downloads" and the like mean Studio/);
  const made2 = await tool('prom_lone', 'workspace_edit', { action: 'write', path: 'list.md', content: 'milk\n' });
  assert.deepEqual([made2.error, fs.readFileSync(path.join(own, 'list.md'), 'utf8'), fs.existsSync(path.join(workspace, 'list.md'))], [false, 'milk\n', false], made2.result);
  assert.ok((await tool('prom_lone', 'workspace_run', { action: 'run', command: 'node -p "process.cwd()"' })).result.includes(own));
  assert.ok((await tool('prom_lone', 'workspace_run', { action: 'run', command: 'node -p "process.cwd()"', cwd: there })).result.includes(there), 'a command could not reach the rest of that computer');
  assert.equal((await tool('prom_lone', 'workspace_read', { action: 'read', path: path.join(there, 'AGENTS.md') })).error, true);
  const names = (await call('desktop', '/api/sessions?limit=50&scope=all&includeAutomated=1')).sessions;
  assert.deepEqual(['prom_lone', 'chat_other', 'chat_game'].map((name) => names.find((item: any) => item.id === name)?.computerName), ['Studio', undefined, 'Studio'], 'the list must identify both standalone and project execution, but not local chats');
  assert.ok((await chatsByComputer(id)).only!.has('prom_lone'), 'the phone does not list it for its computer');
  assert.ok(!(await chatsByComputer('pc_unknown')).only!.has('prom_lone'));
  // It survives being read from disk again, and a side chat works in the same place.
  session2.flushSession('prom_lone');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cm.getConfigDir(), 'sessions', 'prom_lone.json'), 'utf8')).computer, { id, folder: own });
  // The list of chats is read again after a restart, before any of them is opened.
  const cold = "const s = require(process.argv[1]); console.log(JSON.stringify(s.sessionsWithComputer().map((item) => [item.id, item.computer.id])))";
  const after = require('node:child_process').execFileSync(process.execPath, ['--import', 'tsx', '-e', cold, path.join(__dirname, '..', 'session.ts')], { encoding: 'utf8', cwd: process.cwd() });
  assert.deepEqual(JSON.parse(after.trim().split('\n').pop()!), [['prom_lone', id]], 'a restart forgets where a chat works');
  const copied = [{ role: 'user', content: 'What did you do?', timestamp: 1 }];
  assert.equal((await call('desktop', '/api/sessions/side_1/history', { history: copied, from: 'prom_lone' })).success, true);
  assert.match((await tool('side_1', 'workspace_read', { action: 'read', path: 'list.md' })).result, /milk/);
  assert.equal((await call('desktop', '/api/sessions/side_2/history', { history: copied, from: 'chat_other' })).success, true);
  assert.equal(session2.getSessionComputer('side_2'), undefined);
  // Right after a project makes a chat, only the project knows it.
  const parent = await call('desktop', `/api/projects/${made.id}/sessions`, { title: 'New Chat' });
  const parentId = parent.sessionId || parent.session?.id || parent.id;
  assert.equal(session2.sessionExists(parentId), false, 'this no longer checks what it says');
  const child = await call('desktop', '/api/sessions/side_4/history', { history: copied, from: parentId });
  assert.equal(child.success, true, JSON.stringify([child, parentId]));
  assert.equal(session2.getSessionComputer('side_4')?.folder, there);
  const orphan = await call('desktop', '/api/sessions/side_3/history', { history: copied, from: 'prom_deleted' });
  assert.deepEqual([orphan.status, orphan.code, session2.sessionExists('side_3')], [409, 'source_gone', false], 'a copy of a chat that is gone was made here');
  // An agent that works only here is not run here for a chat that works there, also when the message does not name it.
  const { refusedTurn } = await import('./place');
  assert.deepEqual([(await refusedTurn('prom_lone', 'codex'))?.code, await refusedTurn('prom_lone', 'prometheus')], ['agent_not_there', null]);
  session2.setSessionExternalAgent('side_1', { agentId: 'codex', cwd: workspace } as any);
  assert.deepEqual([session2.getSessionExternalAgent('side_1')?.agentId, (await refusedTurn('side_1'))?.code], ['codex', 'agent_not_there']);
  session2.setSessionExternalAgent('side_1', null);
  // Another chat can start one there, and only where it may work itself.
  const alone = (await threads({ action: 'create', title: 'Clean up', prompt: 'Look at Downloads', launch_mode: 'ping', computer: 'Studio' })).session;
  assert.deepEqual([alone.project, alone.computer, alone.folder, alone.workspace], [undefined, 'Studio', own, undefined]);
  const refusedThere = assert.rejects(outside({ action: 'send', session_id: 'prom_lone', message: 'hi' }), /not approved/);
  await answer(false);
  await refusedThere;
  // A project it is moved into decides from then on, in both directions.
  attachSessionToProject(local, 'prom_lone');
  assert.equal(await placeContext('prom_lone'), '');
  attachSessionToProject(made.id, 'prom_lone');
  assert.match((await tool('prom_lone', 'workspace_read', { action: 'read', path: 'notes/plan.md' })).result, /jump higher/);
  assert.equal((await call('desktop', `/api/projects/${made.id}/sessions/prom_lone`, undefined, 'DELETE')).success, true);
  assert.match((await tool('prom_lone', 'workspace_read', { action: 'read', path: 'list.md' })).result, /milk/);
  // A program that has no such folder yet says so instead of starting it somewhere else.
  const { chats: folderThere } = home.list()[0].descriptor;
  home.find(id).descriptor.chats = undefined;
  assert.match((await call('desktop', '/api/sessions', { id: 'prom_old', computer: id })).error, /older version/);
  home.find(id).descriptor.chats = folderThere;
  // Joining another installation neither redirects local chats nor disables them.
  fs.mkdirSync(path.join(root, 'self'), { recursive: true });
  fs.writeFileSync(path.join(root, 'self', 'identity.json'), JSON.stringify({ enrolled: true, homeKey: 'someone-else', endpoint: 'https://dell.example' }));
  assert.equal(await refusedTurn('prom_new'), null, 'first message before session creation');
  assert.equal((await call('desktop', '/api/sessions', { id: 'prom_new' })).status, 200);
  assert.equal((await call('desktop', `/api/projects/${local}/sessions`, {})).status, 201);
  assert.equal((await call('desktop', '/api/sessions/prom_fork/history', { history: copied, from: 'chat_other' })).success, true);
  for (const chatId of ['prom_new', 'prom_fork', 'chat_other']) {
    assert.equal(session2.getSessionComputer(chatId), undefined, chatId);
    assert.equal(await refusedTurn(chatId), null, chatId);
  }
  assert.equal((await refusedTurn('prom_lone', 'codex'))?.code, 'agent_not_there');
  assert.equal((await call('desktop', '/api/sessions', { id: 'chat_other' })).status, 200);
  fs.rmSync(path.join(root, 'self', 'identity.json'));
  assert.equal((await call('desktop', '/api/sessions', { id: 'prom_after_leave' })).status, 200);

  // ---- a restart there keeps the yes; it is never done here instead ----
  await executor.close();
  await until('it to be offline', () => !home.list()[0].online);
  const away = await tool('chat_game', 'workspace_edit', { action: 'write', path: 'away.txt', content: 'x' });
  assert.deepEqual([away.error, /offline/.test(away.result), fs.existsSync(path.join(workspace, 'away.txt'))], [true, true, false]);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'run', command: 'echo hi' })).result, /offline/);
  assert.match(await placeContext('chat_game'), /OFFLINE/);
  assert.deepEqual(await branches('mobile'), noBranch);
  const tooLate = await call('desktop', '/api/sessions', { id: 'prom_late', computer: 'Studio' });
  assert.deepEqual([tooLate.status, tooLate.code, session2.sessionExists('prom_late')], [409, 'offline', false]);
  const saved = await call('desktop', `/api/projects/${made.id}`, { instructions: 'Keep it fast.', workspacePath: { computer: id, folder: there } }, 'PATCH');
  assert.deepEqual([saved.status, saved.instructions, saved.place.folder], [200, 'Keep it fast.', there], 'a project could not be saved while its computer was off');
  executor = await start();
  assert.match((await tool('chat_game', 'workspace_read', { action: 'read', path: 'notes/plan.md' })).result, /jump higher/);
  assert.equal(pending(), undefined, 'a restart there asked again');

  // ---- turning it off stops what runs, at once, and turning it on needs the owner ----
  const long = await tool('chat_game', 'workspace_run', { action: 'start', command: 'node -e "setInterval(()=>{},1000)"' });
  const [, longId] = /run=([0-9a-f-]{36})/.exec(long.result)!;
  assert.equal((await call('none', `/api/computers/${id}`, { chats: false })).status, 200);
  assert.equal((await home.wait(longId, 15_000)).receipt?.state, 'cancelled');
  assert.equal((await call('desktop', '/api/computers')).computers[0].chats, false);
  assert.doesNotMatch(await placeContext('chat_game'), /Use tabs here/, 'what was read there is still told after it was turned off');
  // Two chats that ask at the same time are answered with one card.
  const again = [tool('chat_game', 'workspace_read', { action: 'exists', path: 'AGENTS.md' }), tool(session.id, 'workspace_read', { action: 'exists', path: 'AGENTS.md' })];
  await answer(false);
  assert.deepEqual((await Promise.all(again)).map((item) => item.error), [true, true]);
  assert.equal(pending(), undefined, 'the second chat asked again after a no');
  // A yes to a card from before it was turned off once more does not count.
  const early = await call('desktop', `/api/computers/${id}`, { chats: true });
  await call('none', `/api/computers/${id}`, { chats: false });
  assert.equal(early.status, 202);
  await answer();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(home.list()[0].chats, false, 'an old card turned it on again');
  const wanted = await call('desktop', `/api/computers/${id}`, { chats: true });
  assert.deepEqual([wanted.status, home.list()[0].chats], [202, false]);
  await answer();
  await until('it to be on', () => home.list()[0].chats);
  assert.equal((await tool('chat_game', 'workspace_read', { action: 'exists', path: 'AGENTS.md' })).error, false);
  // Under way when it is turned off: nothing changes there, and nothing arrives here.
  const real = (executor as any).places.perform.bind((executor as any).places);
  let release = (): void => {};
  let started = false;
  (executor as any).places.perform = async (...args: any[]) => { started = true; await new Promise<void>((resolve) => { release = resolve; }); return real(...args); };
  for (const [edit, place, name] of [[{ action: 'write', path: 'too-late.txt', content: 'x' }, there, 'too-late.txt'], [{ action: 'copy', source: 'picture.png', destination: path.join(workspace, 'too-late.png') }, workspace, 'too-late.png']] as const) {
    started = false;
    const work = tool('chat_game', 'workspace_edit', edit);
    await until('it to be under way', () => started);
    await call('none', `/api/computers/${id}`, { chats: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    assert.deepEqual([(await work).error, fs.existsSync(path.join(place, name))], [true, false], name);
    await call('desktop', `/api/computers/${id}`, { chats: true });
    await answer();
    await until('it to be on', () => home.list()[0].chats);
  }
  (executor as any).places.perform = real;
  const look = (executor as any).places.look.bind((executor as any).places);
  (executor as any).places.look = async (folder: string) => { started = true; const found = await look(folder); await new Promise<void>((resolve) => { release = resolve; }); return found; };
  started = false;
  const context = placeContext('chat_game');
  await until('the look to be under way', () => started);
  await call('none', `/api/computers/${id}`, { chats: false });
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  assert.doesNotMatch(await context, /Use tabs here/, 'read after it was turned off');
  (executor as any).places.look = look;
  await call('desktop', `/api/computers/${id}`, { chats: true });
  await answer();
  await until('it to be on', () => home.list()[0].chats);
  // Paused means nothing at all, also with that yes.
  await call('none', `/api/computers/${id}`, { paused: true });
  assert.match((await tool('chat_game', 'workspace_read', { action: 'exists', path: 'AGENTS.md' })).result, /paused/);

  // ---- the way back: a project can leave the computer, and the feature can go off ----
  cm.updateConfig({ ...(cm.getConfig() as any), computers: { enabled: false, endpoint } } as any);
  const off = await tool('chat_game', 'workspace_edit', { action: 'write', path: 'off.txt', content: 'x' });
  assert.deepEqual([off.error, fs.existsSync(path.join(workspace, 'off.txt'))], [true, false], 'it was done here instead');
  assert.equal((await tool('prom_lone', 'workspace_edit', { action: 'write', path: 'off.txt', content: 'x' })).error, true);
  assert.equal((await call('desktop', '/api/sessions', { id: 'prom_off', computer: id })).code, 'disabled');
  assert.equal((await call('desktop', `/api/projects/${made.id}`, { workspacePath: '' }, 'PATCH')).place, undefined);
  assert.equal((await onThisOne(tool('chat_game', 'workspace_edit', { action: 'write', path: 'off.txt', content: 'x' }))).error, false);
  assert.ok(fs.existsSync(path.join(workspace, 'off.txt')));

  await executor.close();
  sockets.close();
  server.close();
  await stopComputers();
}

(async () => {
  await files();
  console.log('ok files of a project on another computer');
  await chats();
  console.log('ok chats that work on another computer');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); }).finally(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* still open */ } });
