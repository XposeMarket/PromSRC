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
Object.assign(process.env, { PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: workspace });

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
  const { PlaceFiles, foldersIn, lookAt, openFolder } = await import('./place-files');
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
  assert.deepEqual([seen.folders.map((item: any) => [item.name, item.git]), seen.parent], [[['my game', false]], root]);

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
  assert.deepEqual(await lookAt(there, own), { folder: there, branch: 'main', rules: [{ name: 'AGENTS.md', text: 'Use tabs here.' }] });
}

/** Two computers, a project and its chats, through the tools a model calls. */
async function chats(): Promise<void> {
  const { getConfig } = await import('../../config/config');
  const { getApprovalQueue } = await import('../verification-flow');
  const { resolveApprovalDecision } = await import('../approval-actions');
  const { attachComputers, computersRouter, getComputerHome, stopComputers } = await import('./runtime');
  const { createComputersPageRouter, chatsByComputer } = await import('./routes');
  const projectsRouter = (await import('../routes/projects.router')).router;
  const { Executor } = await import('./executor');
  const { executeTool } = await import('../agents-runtime/subagent-executor');
  const { executePrometheusThreadOps } = await import('../threads/thread-ops');
  const { placeContext } = await import('./place');
  const { attachSessionToProject } = await import('../projects/project-store');
  const { addMessage, flushSession } = require('../session') as typeof import('../session');
  const express = (await import('express')).default;
  const cm = getConfig();
  const app = express();
  app.use(express.json(), computersRouter, createComputersPageRouter((req: any) => ({ surface: req.headers['x-test-surface'] || 'none' })), projectsRouter);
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
  assert.deepEqual(listed.folders.map((item: any) => [item.name, item.git]), [['my game', true]]);
  const made = await call('desktop', '/api/projects', { name: 'My game', workspacePath: { computer: 'Studio', folder: there } });
  assert.deepEqual([made.status, made.place, made.workspacePath], [201, { computer: id, folder: there, name: 'Studio' }, undefined]);
  assert.equal((await call('desktop', '/api/projects', { name: 'No', workspacePath: { computer: 'Studio', folder: path.join(there, 'gone') } })).status, 400);
  attachSessionToProject(made.id, chat('chat_game'));
  attachSessionToProject(made.id, chat('telegram_5'));
  chat('chat_other');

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

  // ---- the usual tools work there, under their names, and never here ----
  const wrote = await tool('chat_game', 'workspace_edit', { action: 'write', path: 'notes/plan.md', content: 'jump higher\n' });
  assert.deepEqual([wrote.error, read('notes/plan.md'), fs.readdirSync(workspace).includes('notes')], [false, 'jump higher\n', false]);
  assert.deepEqual(wrote.extra.place, { computer: id, folder: there });
  assert.match((await tool('chat_game', 'workspace_read', { action: 'search', pattern: 'jump' })).result, /notes\/plan\.md:1: jump higher/);
  assert.match((await tool('chat_game', 'read_file', { filename: 'notes/plan.md' })).result, /jump higher/, 'an older tool name read this computer');
  assert.match((await tool('chat_game', 'workspace_git', { action: 'status' })).result, /notes\//);
  assert.match((await tool('chat_game', 'workspace_git', { action: 'commit', message: 'x' })).result, /Use workspace_run there/);
  const ran = await tool('chat_game', 'workspace_run', { action: 'run', command: 'node -p "process.cwd()"' });
  assert.deepEqual([ran.error, ran.result.includes(there)], [false, true], ran.result);
  assert.ok((await tool('chat_game', 'workspace_run', { action: 'run', command: 'node -p "process.cwd()"', cwd: 'src' })).result.includes(path.join(there, 'src')));
  const bad = await tool('chat_game', 'workspace_run', { action: 'run', command: 'node -e "process.exit(3)"' });
  assert.deepEqual([bad.error, /exit 3/.test(bad.result)], [true, true]);
  const literal = await tool('chat_game', 'workspace_run', { action: 'run', program: 'node', argv: ['-p', '1+1'], command: '' });
  assert.match(literal.result, /\n2$/);

  // A server: started, followed, typed into and stopped.
  const server2 = await tool('chat_game', 'workspace_run', { action: 'start', stdin: true, command: 'node -e "console.log(\'up\');process.stdin.on(\'data\',d=>console.log(\'got \'+d))"' });
  const [, runId] = /run=([0-9a-f-]{36})/.exec(server2.result)!;
  assert.match(server2.result, /up[\s\S]*still running/);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'submit', runId, data: 'jump' })).result, /got jump/);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'status', runId })).result, /running/);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'kill', runId })).result, /stopped, confirmed/);

  // Full paths in this computer's workspace are still this computer, and a file can go across.
  fs.writeFileSync(path.join(workspace, 'attached.txt'), 'from the owner');
  assert.match((await tool('chat_game', 'workspace_read', { action: 'read', path: path.join(workspace, 'attached.txt') })).result, /from the owner/);
  await tool('chat_game', 'workspace_edit', { action: 'copy', source: path.join(workspace, 'attached.txt'), destination: 'docs/attached.txt' });
  assert.equal(read('docs/attached.txt'), 'from the owner');
  const back = await tool('chat_game', 'workspace_edit', { action: 'copy', source: 'picture.png', destination: path.join(workspace, 'picture.png') });
  assert.equal(back.error, false, back.result);
  assert.equal(fs.readFileSync(path.join(workspace, 'picture.png')).length, 6);
  assert.match((await tool('chat_game', 'workspace_edit', { action: 'copy', source: 'picture.png', destination: path.join(root, 'picture.png') })).result, /outside/);

  // A chat outside the project works here, as always.
  await onThisOne(tool('chat_other', 'workspace_edit', { action: 'write', path: 'here.txt', content: 'x' }));
  assert.deepEqual([fs.existsSync(path.join(workspace, 'here.txt')), fs.existsSync(path.join(there, 'here.txt'))], [true, false]);

  // ---- who the yes covers ----
  const messenger = tool('telegram_5', 'workspace_read', { action: 'exists', path: 'AGENTS.md' });
  assert.match((await answer(false)).title, /^Let this chat use Studio\?$/, 'a chat from outside the app went along with the others');
  assert.equal((await messenger).error, true);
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
  const elsewhere = path.join(root, 'other computer', 'second');
  fs.mkdirSync(elsewhere);
  const second = await threads({ action: 'create_project', title: 'Second', computer: 'Studio', workspace: elsewhere });
  assert.deepEqual([second.project.computer, second.project.folder], ['Studio', elsewhere]);
  assert.deepEqual([...(await chatsByComputer(id)).only!].sort(), ['chat_game', session.id, 'telegram_5'].sort(), 'the phone lists other chats for this computer');
  assert.match((await tool('chat_other', 'computer_ops', { action: 'list' })).result, /your chats may work there[\s\S]*Project "My game" lives there/);

  // ---- a restart there keeps the yes; it is never done here instead ----
  await executor.close();
  await until('it to be offline', () => !home.list()[0].online);
  const away = await tool('chat_game', 'workspace_edit', { action: 'write', path: 'away.txt', content: 'x' });
  assert.deepEqual([away.error, /offline/.test(away.result), fs.existsSync(path.join(workspace, 'away.txt'))], [true, true, false]);
  assert.match((await tool('chat_game', 'workspace_run', { action: 'run', command: 'echo hi' })).result, /offline/);
  assert.match(await placeContext('chat_game'), /OFFLINE/);
  executor = await start();
  assert.match((await tool('chat_game', 'workspace_read', { action: 'read', path: 'notes/plan.md' })).result, /jump higher/);
  assert.equal(pending(), undefined, 'a restart there asked again');

  // ---- turning it off stops what runs, at once, and turning it on needs the owner ----
  const long = await tool('chat_game', 'workspace_run', { action: 'start', command: 'node -e "setInterval(()=>{},1000)"' });
  const [, longId] = /run=([0-9a-f-]{36})/.exec(long.result)!;
  assert.equal((await call('none', `/api/computers/${id}`, { chats: false })).status, 200);
  assert.equal((await home.wait(longId, 15_000)).receipt?.state, 'cancelled');
  assert.equal((await call('desktop', '/api/computers')).computers[0].chats, false);
  const again = tool('chat_game', 'workspace_read', { action: 'exists', path: 'AGENTS.md' });
  await answer(false);
  assert.equal((await again).error, true);
  const wanted = await call('desktop', `/api/computers/${id}`, { chats: true });
  assert.deepEqual([wanted.status, home.list()[0].chats], [202, false]);
  await answer();
  await until('it to be on', () => home.list()[0].chats);
  assert.equal((await tool('chat_game', 'workspace_read', { action: 'exists', path: 'AGENTS.md' })).error, false);
  // Paused means nothing at all, also with that yes.
  await call('none', `/api/computers/${id}`, { paused: true });
  assert.match((await tool('chat_game', 'workspace_read', { action: 'exists', path: 'AGENTS.md' })).result, /paused/);

  // ---- the way back: a project can leave the computer, and the feature can go off ----
  cm.updateConfig({ ...(cm.getConfig() as any), computers: { enabled: false, endpoint } } as any);
  const off = await tool('chat_game', 'workspace_edit', { action: 'write', path: 'off.txt', content: 'x' });
  assert.deepEqual([off.error, fs.existsSync(path.join(workspace, 'off.txt'))], [true, false], 'it was done here instead');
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
