/**
 * Project folders that stay on another computer, several jobs at once, placement
 * and approved workflows, over real sockets with real files and processes.
 * Run: npx tsx src/gateway/computers/projects.regression.ts
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { agentDigest, callerFor, scheduleDigest, subject, type Workforce } from './caller';
import { Executor } from './executor';
import { ComputerHome, type ApprovalCard, type HomeOptions, type Job } from './home';
import { cleanRule, pickRule, type Rule } from './placement';
import { BLOCK_BYTES, HashCache, indexProject, readIndex, type Index } from './project-index';
import { planCopy, tooManyDeletes } from './project-sync';
import { generateKeys, sha256, sign } from './protocol';
import { reachesOutside, type Caller } from './workflows';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-projects-'));
const cli = path.join(__dirname, 'executor-cli.ts');
const node = process.execPath.includes(' ') ? (process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`) : process.execPath;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let folders = 0;
const folder = (files: Record<string, string | Buffer> = {}, name = `f${folders += 1}`): string => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, data] of Object.entries(files)) put(dir, file, data);
  return dir;
};
const put = (dir: string, file: string, data: string | Buffer): void => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), data); };
const read = (dir: string, file: string): string => fs.readFileSync(path.join(dir, file), 'utf8');
async function until<T>(what: string, check: () => T | Promise<T>, ms = 120_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await pause(25);
  }
}
const code = (expected: string) => (error: any): boolean => { assert.equal(error?.code, expected, error?.message); return true; };
const chat = (id = 'chat'): Caller => ({ kind: 'chat', id, chatId: id, label: 'this chat' });

class Bench {
  cards: ApprovalCard[] = [];
  answer: (card: ApprovalCard) => boolean = () => true;
  home!: ComputerHome;
  active: string[] = [];
  dir = folder();
  options: HomeOptions = {
    stateFile: path.join(this.dir, 'state', 'home.json'), resultsDir: path.join(this.dir, 'results'), keys: generateKeys(), name: 'Test Home', graceMs: 1_000,
    requestApproval: async (card) => { this.cards.push(card); return this.answer(card); },
    activeWorkflows: { get: () => this.active, set: (ids) => { this.active = ids; } },
  };
  private server = http.createServer();
  private sockets = new WebSocketServer({ noServer: true });
  private links = new Set<net.Socket>();
  /** Bytes from Home to the other computer, as they crossed the network. */
  sent = 0;
  /** Cuts the line once this many more bytes went out. */
  cutAfter = Infinity;
  private relay = net.createServer((client) => {
    const up = net.connect((this.server.address() as net.AddressInfo).port, '127.0.0.1');
    for (const socket of [client, up]) { this.links.add(socket); socket.on('error', () => {}); socket.on('close', () => { this.links.delete(socket); client.destroy(); up.destroy(); }); }
    up.on('data', (chunk) => { this.sent += chunk.length; this.cutAfter -= chunk.length; if (this.cutAfter < 0) { this.cutAfter = Infinity; this.cut(); } });
    client.pipe(up); up.pipe(client);
  });
  endpoint = '';
  executors: Executor[] = [];

  async start(): Promise<this> {
    this.server.on('upgrade', (req, socket, head) => this.sockets.handleUpgrade(req, socket, head, (ws) => this.home.accept(ws)));
    this.home = new ComputerHome(this.options);
    await this.home.load();
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => this.relay.listen(0, '127.0.0.1', resolve));
    this.endpoint = `http://127.0.0.1:${(this.relay.address() as net.AddressInfo).port}`;
    return this;
  }
  cut(): void { for (const socket of this.links) socket.destroy(); }
  async restartHome(): Promise<void> { await this.home.close(); this.cut(); this.home = new ComputerHome(this.options); await this.home.load(); }
  online(name = 'PC'): boolean { return this.home.list().find((device) => device.name === name)?.online === true; }
  async add(name = 'PC'): Promise<string> {
    const dir = folder();
    const executor = new Executor({ dir, log: () => {}, watchdog: { command: process.execPath, args: [...process.execArgv, cli, '__watchdog'] }, renewMs: 300 });
    this.executors.push(executor);
    await executor.start({ endpoint: this.endpoint, homeKey: this.options.keys.publicKey, joinId: this.home.createJoin({ chatId: 'chat', name, endpoint: this.endpoint }).id });
    await until(`${name} online`, () => this.online(name));
    return dir;
  }
  copy(dir: string, more: object = {}) { return this.home.copyProject({ caller: chat(), computer: 'PC', project: { root: dir, label: path.basename(dir) }, ...more }); }
  async run(command: string, more: Record<string, unknown> = {}): Promise<Job> { const job = await this.home.submit({ chatId: 'chat', computer: 'PC', command, ...more }); return this.home.wait(job.id, 120_000); }
  async stop(): Promise<void> {
    await Promise.all(this.executors.map((executor) => executor.close()));
    await this.home.close();
    this.cut();
    for (const client of this.sockets.clients) client.terminate();
    this.server.close(); this.relay.close();
  }
}
/** The one project folder on the other computer. */
const there = (dir: string): string => path.join(dir, 'projects', fs.readdirSync(path.join(dir, 'projects'))[0], 'files');

const entry = (text: string): { size: number; sha256: string; exec: boolean } => ({ size: text.length, sha256: sha256(text), exec: false });
const index = (files: Record<string, string>): Index => new Map(Object.entries(files).map(([name, text]) => [name, entry(text)]));

const tests: Array<[string, () => Promise<void> | void]> = [
  ['three versions decide what a copy does', () => {
    const base = index({ same: '1', edited: '1', theirs: '1', both: '1', gone: '1', goneButChanged: '1', lost: '1' });
    const home = index({ same: '1', edited: '2', theirs: '1', both: '2', lost: '1', fresh: 'n', clash: 'a', matching: 'm' });
    const other = index({ same: '1', edited: '1', theirs: '3', both: '3', gone: '1', goneButChanged: '9', clash: 'b', matching: 'm' });
    const plan = planCopy(home, base, other);
    assert.deepEqual([...plan.writes.keys()].sort(), ['edited', 'fresh', 'lost']);
    assert.deepEqual(plan.deletes.map((item) => item.path), ['gone']);
    assert.deepEqual(plan.waiting, ['theirs']);
    assert.deepEqual(plan.conflicts.map((item) => item.path).sort(), ['both', 'clash', 'goneButChanged']);
    assert.deepEqual([...plan.adopt.keys()], ['matching']);
    assert.equal(plan.expects.edited, sha256('1'), 'a write must name what it replaces');
    assert.deepEqual(planCopy(home, base, other, { onConflict: 'home' }).conflicts, []);
    assert.deepEqual(planCopy(home, base, other, { onConflict: 'computer' }).waiting.sort(), ['both', 'clash', 'goneButChanged', 'theirs']);
    const many = index(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${i}`, 'x'])));
    assert.equal(tooManyDeletes(planCopy(index({}), many, many), many), true);
  }],

  ['a project index follows git, keeps secrets out and trusts nothing from the other side', async () => {
    const dir = folder({ 'src/a.js': 'a', 'dist/out.js': 'built', 'art/big.png': 'art', '.gitignore': 'dist\nart\n', '.env': 'KEY=1', 'node_modules/x/i.js': 'x', '.prometheus/state.json': '{}' });
    execFileSync('git', ['init', '-q', dir]);
    const cache = (): HashCache => new HashCache(path.join(root, `cache-${folders += 1}.json`));
    assert.deepEqual([...(await indexProject(dir, cache())).index.keys()], ['.gitignore', 'src/a.js']);
    const more = await indexProject(dir, cache(), { include: ['art'], exclude: ['src'] });
    assert.deepEqual([...more.index.keys()], ['.gitignore', 'art/big.png']);
    assert.ok(more.omitted.some((item) => item.path === '.env' && item.reason === 'may hold secrets'));
    await assert.rejects(indexProject(dir, cache(), { include: ['../outside'] }), code('unsafe_path'));
    // A folder that a surrounding repository ignores still has files.
    const inner = path.join(dir, 'dist');
    assert.deepEqual([...(await indexProject(inner, cache())).index.keys()], ['out.js']);
    for (const bad of ['../x', '/etc/x', 'a\\b', 'con', 'a/../b']) assert.throws(() => readIndex([{ path: bad, ...entry('x') }]), bad);
    assert.throws(() => readIndex([{ path: 'big', size: BLOCK_BYTES + 1, sha256: sha256('x'), exec: false }]), 'a big file without its blocks was accepted');

    // The same size and time with other content must not be missed right after a save.
    const kept = cache();
    put(dir, 'src/a.js', 'one');
    const first = (await indexProject(dir, kept)).index.get('src/a.js')!.sha256;
    const stat = fs.statSync(path.join(dir, 'src/a.js'));
    put(dir, 'src/a.js', 'two');
    fs.utimesSync(path.join(dir, 'src/a.js'), stat.atime, stat.mtime);
    assert.notEqual((await indexProject(dir, kept)).index.get('src/a.js')!.sha256, first, 'a quick second edit was missed');
  }],

  ['only changes travel, and only changed blocks of a big file', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const big = crypto.randomBytes(BLOCK_BYTES * 3 + 1_000);
    const dir = folder({ 'src/a.js': 'console.log(1)\r\n', 'art/world.bin': big, 'empty.txt': '', '.env': 'KEY=1' });
    const first = await bench.copy(dir);
    assert.deepEqual([first.written, first.sentBytes], [3, big.length + 16]);
    const remote = there(pc);
    assert.ok(fs.readFileSync(path.join(remote, 'art/world.bin')).equals(big));
    assert.equal(read(remote, 'src/a.js'), 'console.log(1)\r\n', 'line endings changed');
    assert.ok(!fs.existsSync(path.join(remote, '.env')), 'a secret file was sent');
    assert.ok(first.left.some((item) => item.path === '.env'));

    const before = bench.sent;
    const again = await bench.copy(dir);
    assert.deepEqual([again.written, again.sentBytes], [0, 0]);
    assert.ok(bench.sent - before < 100_000, `an unchanged project sent ${bench.sent - before} bytes`);

    // One byte in the middle, and a big file that only moved.
    big[BLOCK_BYTES + 5] ^= 1;
    put(dir, 'art/world.bin', big);
    const one = await bench.copy(dir);
    assert.deepEqual([one.written, one.sentBytes], [1, BLOCK_BYTES]);
    assert.ok(fs.readFileSync(path.join(remote, 'art/world.bin')).equals(big));
    fs.renameSync(path.join(dir, 'art/world.bin'), path.join(dir, 'art/renamed.bin'));
    const moved = await bench.copy(dir);
    assert.deepEqual([moved.written, moved.deleted, moved.sentBytes], [1, 1, 0], 'a renamed file was sent again');
    assert.ok(fs.readFileSync(path.join(remote, 'art/renamed.bin')).equals(big));
    assert.ok(!fs.existsSync(path.join(remote, 'art/world.bin')));
    const trash = path.join(remote, '..', 'trash');
    assert.ok(fs.readdirSync(trash).some((day) => fs.existsSync(path.join(trash, day, 'art/world.bin'))), 'a removed file was not kept in the trash folder');
    await bench.stop();
  }],

  ['a copy that is cut off goes on where it stopped, and changes nothing until it is complete', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'keep.txt': 'old', 'a.bin': crypto.randomBytes(BLOCK_BYTES * 5) });
    fs.rmSync(path.join(dir, 'a.bin'));
    await bench.copy(dir);
    const data = crypto.randomBytes(BLOCK_BYTES * 5);
    put(dir, 'a.bin', data);
    put(dir, 'keep.txt', 'new');
    bench.cutAfter = BLOCK_BYTES * 3 + 500_000;
    await assert.rejects(bench.copy(dir), code('offline'));
    assert.deepEqual([read(there(pc), 'keep.txt'), fs.existsSync(path.join(there(pc), 'a.bin'))], ['old', false], 'half a copy was put in place');
    await until('it to reconnect', () => bench.online());
    const rest = await bench.copy(dir);
    assert.ok(rest.sentBytes <= BLOCK_BYTES * 3 + 3, `${rest.sentBytes} bytes were sent again`);
    assert.ok(fs.readFileSync(path.join(there(pc), 'a.bin')).equals(data));
    assert.equal(read(there(pc), 'keep.txt'), 'new');
    await bench.stop();
  }],

  ['nothing newer is overwritten on either side', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'a.txt': 'base', 'b.txt': 'base', 'c.txt': 'base' });
    await bench.copy(dir);
    const remote = there(pc);
    put(remote, 'a.txt', 'made there');
    put(remote, 'shots/end.png', 'picture');
    const left = await bench.copy(dir);
    assert.deepEqual([left.waiting, read(remote, 'a.txt')], [['a.txt'], 'made there'], 'work done there was overwritten');

    put(dir, 'a.txt', 'edited here');
    put(dir, 'b.txt', 'also edited');
    await assert.rejects(bench.copy(dir), code('conflict'));
    assert.equal(read(remote, 'b.txt'), 'base', 'part of a copy with a conflict was applied');

    // Into a results folder nothing here can be replaced.
    const out = await bench.home.bringFiles({ caller: chat(), computer: 'PC', project: { root: dir, label: 'p' }, paths: ['shots', 'missing.txt'] });
    assert.deepEqual([out.saved, read(out.dir, 'shots/end.png'), out.left[0].reason], [['shots/end.png'], 'picture', 'not there']);
    // Into the project: the conflicting one is kept aside, the others go in.
    put(remote, 'c.txt', 'better');
    const back = await bench.home.bringFiles({ caller: chat(), computer: 'PC', project: { root: dir, label: 'p' }, paths: ['a.txt', 'c.txt', 'shots/end.png'], intoProject: true });
    assert.deepEqual([back.saved.sort(), back.conflicts.map((item) => item.path)], [['c.txt', 'shots/end.png'], ['a.txt']]);
    assert.deepEqual([read(dir, 'a.txt'), read(dir, 'c.txt'), read(back.dir, 'conflicts/a.txt'), read(back.backup, 'c.txt')], ['edited here', 'better', 'made there', 'base']);

    const forced = await bench.copy(dir, { onConflict: 'home' });
    assert.deepEqual([forced.written, read(remote, 'a.txt'), read(remote, 'c.txt')], [2, 'edited here', 'better']);

    // A wrong or emptied folder must not empty the other computer.
    const many = folder(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`n${i}.txt`, String(i)])));
    await bench.copy(many);
    for (let i = 0; i < 50; i += 1) fs.rmSync(path.join(many, `n${i}.txt`));
    await assert.rejects(bench.copy(many), code('many_deletes'));
    assert.equal((await bench.copy(many, { allowDeletes: true })).deleted, 50);
    await bench.stop();
  }],

  ['links there are never written or read through', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'a.txt': 'a' });
    await bench.copy(dir);
    const outside = folder({ 'private.txt': 'private' });
    fs.symlinkSync(outside, path.join(there(pc), 'sub'), 'junction');
    put(dir, 'sub/x.txt', 'x');
    await assert.rejects(bench.copy(dir), code('link'));
    assert.deepEqual(fs.readdirSync(outside), ['private.txt'], 'a file was written through a link');
    await assert.rejects(bench.home.bringFiles({ caller: chat(), computer: 'PC', project: { root: dir, label: 'p' }, paths: ['sub/private.txt'] }), code('link'));
    await bench.stop();
  }],

  ['jobs run in the project folder, keep what is installed, and bring results back', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'build.js': "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.mkdirSync('node_modules/dep',{recursive:true});const n=fs.existsSync('node_modules/dep/n')?1+Number(fs.readFileSync('node_modules/dep/n')):1;fs.writeFileSync('node_modules/dep/n',String(n));fs.writeFileSync('dist/out.txt',fs.readFileSync('src.txt','utf8').toUpperCase()+n);", 'src.txt': 'one ' });
    const project = { root: dir, label: 'games/demo' };
    const first = await bench.run(`${node} build.js`, { project, bring: ['dist'] });
    assert.equal(first.receipt?.state, 'succeeded', JSON.stringify([first.notRun, first.receipt]));
    assert.deepEqual([first.brought?.saved, read(path.join(first.resultDir!, 'files'), 'dist/out.txt')], [['dist/out.txt'], 'ONE 1']);
    assert.deepEqual(first.receipt!.project!.changed.map((file) => file.path), ['dist/out.txt'], 'installed packages were listed as results');
    assert.ok(!fs.existsSync(path.join(dir, 'dist')), 'the project here changed');
    put(dir, 'src.txt', 'two ');
    const second = await bench.run(`${node} build.js`, { project, bring: ['dist'] });
    assert.deepEqual([second.copy?.written, read(path.join(second.resultDir!, 'files'), 'dist/out.txt')], [1, 'TWO 2'], 'the folder did not stay between runs');
    assert.notEqual(second.inputDigest, first.inputDigest);
    assert.equal(bench.cards.length, 2, 'one card to join and one for the chat');
    assert.match(bench.cards[1].facts.join('\n'), /copies the project games\/demo \(2 files/);
    assert.deepEqual((await bench.home.projectsOn('PC')).map((item) => item.label), ['games/demo']);
    const failed = await bench.run(`${node} build.js`, { project, bring: ['nothing-here'] });
    assert.deepEqual([failed.brought?.saved, failed.brought?.left[0].reason], [[], 'not there']);
    await bench.home.forgetProject({ caller: chat(), computer: 'PC', project });
    assert.deepEqual([fs.readdirSync(path.join(pc, 'projects')), read(dir, 'src.txt')], [[], 'two ']);
    await bench.stop();
  }],

  ['one heavy job, light ones beside it, and a turn for those who wait', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'say.js': "console.log('from',process.argv[2]);const t=setInterval(()=>{if(require('fs').existsSync('stop-'+process.argv[2])){clearInterval(t)}},50);" });
    const project = { root: dir, label: 'demo' };
    const start = (name: string, more: object = {}): Promise<Job> => bench.home.submit({ chatId: 'chat', computer: 'PC', command: `${node} say.js ${name}`, project, ...more });
    const heavy = await start('heavy');
    const server = await start('server', { light: true });
    await until('both to print', () => /from heavy/.test(bench.home.liveOutput(heavy.id)) && /from server/.test(bench.home.liveOutput(server.id)));
    assert.ok(!/server/.test(bench.home.liveOutput(heavy.id)), 'output of two jobs was mixed');
    await assert.rejects(start('second'), code('busy'));
    put(dir, 'new.txt', 'x');
    const during = await start('light2', { light: true });
    assert.match(during.notRun || '', /heavy job is running/, 'files changed under a running heavy job');
    fs.rmSync(path.join(dir, 'new.txt'));
    const next = start('next', { waitMs: 60_000 });
    await until('it to wait', () => bench.home.recentJobs().some((job) => job.state === 'waiting'));
    put(there(pc), 'stop-heavy', '');
    const waited = await next;
    await until('its turn', () => /from next/.test(bench.home.liveOutput(waited.id)));
    assert.equal((await bench.home.wait(heavy.id, 10_000)).receipt?.state, 'succeeded');
    await bench.home.cancel(server.id);
    assert.equal((await bench.home.wait(server.id, 60_000)).receipt?.state, 'cancelled');
    assert.equal(waited.state, 'running', 'stopping one job stopped another');
    await bench.home.cancel(waited.id);
    await bench.home.wait(waited.id, 60_000);
    await bench.stop();
  }],

  ['a dropped line stops every job by itself and each one is accounted for', async () => {
    const bench = await new Bench().start();
    await bench.add();
    const jobs = await Promise.all([bench.home.submit({ chatId: 'chat', computer: 'PC', command: `${node} -e "setInterval(()=>{},1000)"` })]);
    jobs.push(await bench.home.submit({ chatId: 'chat', computer: 'PC', command: `${node} -e "setInterval(()=>{},1000)"`, light: true }));
    await until('both to run', () => jobs.every((job) => job.state === 'running'));
    bench.cut();
    await until('it to come back with both still running', () => bench.online() && jobs.every((job) => job.state === 'running'));
    await bench.restartHome();
    await until('Home to find both again', () => bench.online() && jobs.every((job) => bench.home.job(job.id)?.state === 'running'));
    for (const job of jobs) await bench.home.cancel(job.id);
    for (const job of jobs) assert.equal((await bench.home.wait(job.id, 60_000)).receipt?.state, 'cancelled');
    await bench.stop();
  }],

  ['approved workflows cover exactly what the owner saw', async () => {
    const bench = await new Bench().start();
    await bench.add();
    await bench.add('Other');
    const dir = folder({ 'a.txt': 'a' });
    const other = folder({ 'a.txt': 'a' });
    const project = { root: dir, label: 'games/demo' };
    const job = { id: 'job_1', name: 'Nightly', prompt: 'Build it' };
    const nightly = (digest = scheduleDigest(job)): Caller => ({ kind: 'schedule', id: 'job_1', label: 'the schedule "Nightly"', chatId: 'auto_job_1', digest });
    const run = (caller: Caller, more: Record<string, unknown> = {}): Promise<Job> => bench.run('echo built', { chatId: caller.chatId, caller, project, ...more });
    bench.cards = [];
    bench.answer = () => false;

    // Nobody approved it: it asks, and does not run when nobody says yes. A chat's approval does not carry over.
    assert.match((await run(nightly())).notRun!, /not approved/);
    assert.deepEqual([bench.cards[0].type, bench.cards[0].chatId], ['job', 'auto_job_1']);
    bench.answer = () => true;
    assert.equal((await run(nightly())).receipt?.state, 'succeeded');
    bench.answer = () => false;
    assert.match((await run(nightly())).notRun!, /not approved/, 'one yes covered a second run');

    bench.answer = () => true;
    const grant = (await bench.home.approveWorkflow({ by: 'chat', workflow: subject('schedule', 'job_1', { ...nobody, jobs: () => [job] })!, computer: 'PC', project, commands: ['echo built'], minutes: 10 }))!;
    const card = bench.cards.at(-1)!;
    assert.equal(card.type, 'workflow');
    assert.match([card.title, card.detail, ...card.facts].join('\n'), /Nightly[\s\S]*echo built[\s\S]*Build it/);
    bench.answer = () => false;
    bench.cards = [];
    const allowed = await run(nightly());
    assert.deepEqual([allowed.receipt?.state, bench.cards.length, allowed.workflowId], ['succeeded', 0, grant.id]);

    const refused: Array<[string, Promise<Job>, RegExp]> = [
      ['another command', bench.run('echo other', { chatId: 'auto_job_1', caller: nightly(), project }), /outside what was approved/],
      ['more time', run(nightly(), { maxMinutes: 30 }), /outside what was approved/],
      ['another project', run(nightly(), { project: { root: other, label: 'games/other' } }), /different computer or project/],
      ['no project', run(nightly(), { project: undefined }), /different computer or project/],
      ['another computer', run(nightly(), { computer: 'Other' }), /different computer or project/],
      ['changed instructions', run(nightly(scheduleDigest({ ...job, prompt: 'Build it and post it' }))), /instructions changed/],
      ['unreadable instructions', run({ ...nightly(), digest: undefined }), /instructions changed/],
      ['another schedule', run({ ...nightly(), id: 'job_2' }), /not approved this workflow/],
      ['background work', run({ kind: 'other', id: 'job_1', chatId: 'background_1', label: 'background work', digest: nightly().digest }), /one request/],
    ];
    for (const [what, attempt, why] of refused) {
      const shown = bench.cards.length;
      assert.match((await attempt).notRun || 'IT RAN', /not approved/, what);
      assert.ok(bench.cards.length > shown || bench.cards.some((item) => why.test(item.facts.join('\n'))), what);
      assert.ok(bench.cards.some((item) => why.test(item.facts.join('\n'))), `${what}: ${why}`);
    }

    // Any command in the folder, but reaching outside still asks.
    bench.answer = () => true;
    const wide = (await bench.home.approveWorkflow({ by: 'chat', workflow: subject('schedule', 'job_1', { ...nobody, jobs: () => [job] })!, computer: 'PC', project, commands: [], minutes: 10 }))!;
    assert.deepEqual(bench.home.workflows.list().map((item) => item.grant.id), [wide.id], 'the old approval was not replaced');
    bench.answer = () => false;
    bench.cards = [];
    assert.match((await bench.run('git push origin main', { chatId: 'auto_job_1', caller: nightly(), project })).notRun!, /not approved/);
    assert.match(bench.cards[0].facts.join('\n'), /pushes to a remote repository/);

    // It survives a restart. A file edit cannot make one, change one or bring one back.
    const stateFile = bench.options.stateFile;
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    await bench.restartHome();
    await until('PC back', () => bench.online());
    assert.equal((await run(nightly())).receipt?.state, 'succeeded');
    await bench.home.revokeWorkflow(wide.id.slice(0, 8));
    assert.match((await run(nightly())).notRun!, /not approved/, 'a removed approval still worked');
    const own = generateKeys();
    const forged = { ...wide, id: crypto.randomUUID() };
    for (const [what, workflows] of Object.entries({
      'a removed one': saved.workflows,
      'a changed one': [{ ...saved.workflows[0], grant: { ...wide, projectId: 'x' } }],
      'one signed by someone else': [{ grant: forged, sig: sign(own.privateKey, 'workflow', forged), uses: 0, recent: [] }],
    })) {
      await bench.home.close();
      fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), workflows }));
      await bench.restartHome();
      assert.deepEqual(bench.home.workflows.list(), [], what);
    }
    await bench.stop();
  }],

  ['only a chat the owner writes in counts as a chat', () => {
    const jobs = [{ id: 'job_17_abc', name: 'Flyers', prompt: 'p' }];
    const agents = [{ id: 'scout', name: 'Scout' }, { id: 'scout_two', name: 'Second' }];
    const from: Workforce = { ...nobody, jobs: () => jobs, agents: () => agents, task: (sid) => (sid === 'task_1' ? { scheduleId: 'job_17_abc' } : sid === 'task_2' ? { subagentProfile: 'scout' } : sid === 'task_3' ? { taskKind: 'run_once' } : null) };
    const kinds = (ids: string[]): string[] => ids.map((id) => { const caller = callerFor(id, from); return `${caller.kind}:${caller.id}`; });
    assert.deepEqual(kinds(['auto_job_17_abc', 'cron_job_17_abc', 'task_1']), Array(3).fill('schedule:job_17_abc'));
    assert.deepEqual(kinds(['task_2', 'subagent_chat_scout', 'subagent_scout_two_1700', 'team_dispatch_scout_two_9']), ['agent:scout', 'agent:scout', 'agent:scout_two', 'agent:scout_two']);
    for (const id of ['', 'background_bg_1', 'bg_1', 'task_3', 'brain_dream_x', 'heartbeat_main', 'proposal_1', 'team_coord_x', 'subagent_unknown_1', 'auto_something']) assert.notEqual(callerFor(id, from).kind, 'chat', id);
    for (const id of ['chat_1', 'mobile_x_y', 'prom_1', 'telegram_5', 'e0ef1504-6fa9']) assert.equal(callerFor(id, from).kind, 'chat', id);
    assert.equal(scheduleDigest({ ...jobs[0], name: 'Renamed' }), scheduleDigest(jobs[0]), 'a new name needs no new approval');
    assert.notEqual(scheduleDigest({ ...jobs[0], command: 'x' }), scheduleDigest(jobs[0]));
    assert.notEqual(agentDigest(agents[0], 'be kind'), agentDigest(agents[0], 'be bold'));
  }],

  ['commands that reach outside are recognised', () => {
    for (const yes of ['npm publish', 'pnpm -r publish', 'git push', 'git -C x push origin', 'vercel deploy --prod', 'butler push dist user/game', 'scp a b:c', 'ssh host ls', 'rsync -a x host:/y', 'curl -X POST https://a', 'curl https://a --data @f', 'curl -F f=@x https://a', 'Invoke-RestMethod https://a -Method Post', 'gh release create', 'docker push x', 'aws s3 cp a b']) assert.ok(reachesOutside(yes), yes);
    for (const no of ['npm run build', 'npm ci && npm test', 'git status', 'git pull', 'curl -fsS https://a -o b', 'ffmpeg -i a.mp4 -c:v h264_nvenc b.mp4', 'node deploy-local.js', 'npx playwright test']) assert.equal(reachesOutside(no), '', no);
  }],

  ['the installed program updates itself, and goes back when a newer one does not work', async () => {
    const { buildComputerExecutor } = await import(pathToFileURL(path.join(__dirname, '..', '..', '..', 'scripts', 'build-computer-executor.mjs')).href);
    const dir = folder();
    const installed = path.join(dir, 'executor.cjs');
    await buildComputerExecutor(installed);
    const original = fs.readFileSync(installed);
    const bench = new Bench();
    let program = original;
    bench.options.program = () => ({ data: program, sha256: sha256(program) });
    await bench.start();
    const env = { ...process.env, PROMETHEUS_COMPUTER_DIR: dir };
    const { id } = bench.home.createJoin({ chatId: 'chat', name: 'PC', endpoint: bench.endpoint });
    let screen = '';
    const running = spawn(process.execPath, [installed, 'join', '--home', bench.endpoint, '--key', bench.options.keys.publicKey, '--code', id], { env, windowsHide: true });
    for (const stream of [running.stdout, running.stderr]) stream.on('data', (chunk) => { screen += chunk; });
    const now = (): string | undefined => bench.home.list()[0]?.online ? bench.home.list()[0].descriptor.program : undefined;
    await until('it to join', () => now() === sha256(original));
    const status = (): string => execFileSync(process.execPath, [installed, 'status'], { env, encoding: 'utf8' });
    assert.match(status(), /has joined[\s\S]*running and connected[\s\S]*sign-in: no/);

    // Not while a chat is using it, because that would end the chat's approval.
    assert.equal((await bench.run('echo hi')).receipt?.state, 'succeeded');
    const newer = Buffer.concat([original, Buffer.from('\n// newer\n')]);
    program = newer;
    const offer = (): void => { const home = bench.home as any; for (const link of home.connections.values()) { link.offered = false; home.offerUpdate(link); } };
    offer();
    await pause(1_500);
    assert.equal(now(), sha256(original), 'it updated under a chat that was using it');
    await bench.home.endAccess('chat', 'PC');
    offer();
    await until('the newer version', () => now() === sha256(newer));
    assert.ok(fs.readFileSync(installed).equals(newer));

    // One that cannot start is never installed.
    program = Buffer.from('throw new Error("broken")');
    offer();
    await until('it to be turned down', () => /not used/.test(screen));
    assert.equal(now(), sha256(newer));
    // One that starts but cannot connect is taken back.
    program = Buffer.concat([Buffer.from("if(process.argv[2]==='__run')process.exit(1);\n"), original]);
    offer();
    await until('the one before', () => /Going back/.test(screen) && now() === sha256(newer));
    assert.ok(fs.readFileSync(installed).equals(newer));

    // A crash is not the end, and stopping it is.
    const { pid } = JSON.parse(await new Promise<string>((resolve) => { let text = ''; const name = sha256(dir).slice(0, 16); const socket: net.Socket = net.connect(process.platform === 'win32' ? `\\\\.\\pipe\\prometheus-computer-${name}` : `/tmp/prometheus-computer-${process.getuid!()}-${name}.sock`, () => socket.write('status\n')); socket.on('data', (chunk) => { text += chunk; }); socket.on('close', () => resolve(text)); }));
    process.kill(pid, 'SIGKILL');
    await until('offline', () => !now());
    await until('it to come back after a crash', now);
    assert.match(execFileSync(process.execPath, [installed, 'stop'], { env, encoding: 'utf8' }), /Stopping/);
    await until('the end', () => running.exitCode !== null);
    assert.match(status(), /not running/);
    await bench.stop();
  }],

  ['rules choose the place and never a substitute', async () => {
    const rules: Rule[] = [{ project: 'games', deviceId: 'g5' }, { task: 'media', deviceId: 'g5' }, { project: 'games/live-server', deviceId: 'home' }, { task: 'apple', deviceId: 'mac' }];
    const pick = (project: string | undefined, task: any): string | undefined => pickRule(rules, { project, task })?.deviceId;
    assert.deepEqual([pick('games/a', 'build'), pick('Games\\a', 'play'), pick('games/live-server', 'other'), pick('games/a', 'apple'), pick('site', 'media'), pick('site', 'test'), pick('gamesome', 'build')], ['g5', 'g5', 'home', 'mac', 'g5', undefined, undefined]);
    for (const bad of [{}, { project: '../x' }, { project: 'C:/x' }, { task: 'nope' }]) assert.throws(() => cleanRule(bad, 'g5'));

    const bench = await new Bench().start();
    await bench.add();
    const { id } = bench.home.list()[0];
    await bench.home.setRule({ project: 'games', deviceId: id });
    assert.equal(bench.home.place({ project: 'games/a', task: 'build' }).device?.name, 'PC');
    assert.equal(bench.home.place({ project: 'games/a', task: 'build', computer: 'home' }).device, null);
    await bench.restartHome();
    assert.equal(bench.home.place({ project: 'games/a', task: 'build' }).device?.name, 'PC', 'a computer that is off was replaced by another place');
    await until('PC back', () => bench.online());
    await bench.home.setDevice('PC', { paused: true }, { chatId: 'chat' });
    await assert.rejects(bench.run('echo no'), code('paused'));
    bench.answer = () => false;
    await assert.rejects(bench.home.setDevice('PC', { paused: false }, { chatId: 'chat' }), code('not_approved'), 'a chat lifted the owner\'s pause');
    assert.equal(bench.home.list()[0].paused, true);
    await bench.home.setDevice('PC', { paused: false }, { owner: true });
    bench.answer = () => true;
    assert.equal((await bench.run('echo yes')).receipt?.state, 'succeeded');
    await bench.home.remove('PC');
    assert.deepEqual(bench.home.listRules(), []);
    await bench.stop();
  }],
];

const nobody: Workforce = { jobs: () => [], agents: () => [], task: () => null, instructions: () => '' };

(async () => {
  const only = process.argv[2];
  for (const [name, test] of tests) {
    if (only && !name.includes(only)) continue;
    const at = Date.now();
    await test();
    console.log(`ok - ${name} (${Date.now() - at} ms)`);
  }
  // A computer that was just removed may still be deleting its own files.
  await until('the test folders to be free', () => { try { fs.rmSync(root, { recursive: true, force: true }); return true; } catch { return false; } });
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
