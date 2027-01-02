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
import { asScheduledRun, currentScheduledRun, scheduleDigest, scheduledRunGotInstructions } from '../scheduling/scheduled-run';
import { registerBackgroundSpawnWorkerSession, withWorkerOrigin } from '../chat/tool-dispatch-policy';
import { agentDigest, callerFor, subject, type Workforce } from './caller';
import { Executor } from './executor';
import { ComputerHome, type ApprovalCard, type HomeOptions, type Job } from './home';
import { BLOCK_BYTES, HashCache, indexProject, readIndex, writeIndex, type Index } from './project-index';
import { copyToComputer, planCopy, prepareRequest, tooManyDeletes } from './project-sync';
import { TextParts, blobFrames, blockTag, generateKeys, packText, sha256, sign, unpackText } from './protocol';
import { ProjectStore } from './projects';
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
  async add(name = 'PC', options: Partial<ConstructorParameters<typeof Executor>[0]> = {}): Promise<string> {
    const dir = folder();
    const executor = new Executor({ dir, log: () => {}, watchdog: { command: process.execPath, args: [...process.execArgv, cli, '__watchdog'] }, renewMs: 300, ...options });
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
    const recase = planCopy(index({ README: 'new' }), index({ Readme: 'old' }), index({ Readme: 'old', README: 'old' }));
    assert.deepEqual([[...recase.writes.keys()], recase.renames, recase.expects, recase.deletes], [['README'], { README: 'Readme' }, { README: sha256('old') }, []], 'a rename became a delete');
    assert.equal(planCopy(index({ README: 'new' }), index({ Readme: 'old' }), index({ Readme: 'theirs' })).conflicts.length, 1);
    const few = index({ a: '1', b: '1' });
    assert.equal(tooManyDeletes(planCopy(index({}), few, few), few), true, 'a small project could be emptied by accident');
    const many = index(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${i}`, 'x'])));
    assert.equal(tooManyDeletes(planCopy(index({}), many, many), many), true);
  }],

  ['a chat hears when the owner answers and when file data moves, and nothing else', async () => {
    const bench = new Bench();
    const heard: string[] = [];
    bench.options.progress = (id) => { heard.push(id); };
    await bench.start();
    try {
      const pc = await bench.add();
      heard.length = 0;
      const dir = folder({ 'a.txt': 'a', 'b.txt': 'b' });
      await bench.copy(dir);
      assert.equal(heard.length, 3, 'one answer and two files');
      assert.deepEqual([...new Set(heard)], ['chat']);
      await bench.copy(dir);
      assert.equal(heard.length, 3, 'a copy that moved nothing counted as progress');
      put(there(pc), 'a.txt', 'changed there');
      await bench.home.bringFiles({ caller: chat(), computer: 'PC', project: { root: dir, label: 'p' }, paths: ['a.txt'] });
      assert.equal(heard.length, 4, 'a file that came back did not count');
    } finally { await bench.stop(); }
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
    for (const pair of [['Readme', 'README'], ['a', 'A/b'], ['e\u0301', '\u00e9']]) assert.throws(() => readIndex(pair.map((name) => ({ path: name, ...entry('x') }))), pair.join());
    assert.throws(() => readIndex([{ path: 'big', size: BLOCK_BYTES + 1, sha256: sha256('x'), exec: false }]), 'a big file without its blocks was accepted');

    // A link inside the project does not open what is kept out of it.
    fs.symlinkSync(path.join(dir, '.git'), path.join(dir, 'alias'), 'junction');
    const linked = await indexProject(dir, cache(), { include: ['alias', 'alias/config'] }).catch((error) => { assert.equal(error.code, 'link'); return null; });
    assert.ok(![...linked?.index.keys() ?? []].some((name) => name.startsWith('alias')), 'a link opened .git');
    fs.unlinkSync(path.join(dir, 'alias'));

    // The same size and time with other content must not be missed right after a save.
    const kept = cache();
    put(dir, 'src/a.js', 'one');
    const first = (await indexProject(dir, kept)).index.get('src/a.js')!.sha256;
    const stat = fs.statSync(path.join(dir, 'src/a.js'));
    put(dir, 'src/a.js', 'two');
    fs.utimesSync(path.join(dir, 'src/a.js'), stat.atime, stat.mtime);
    assert.notEqual((await indexProject(dir, kept)).index.get('src/a.js')!.sha256, first, 'a quick second edit was missed');
    // Nor long after, when a tool puts the old time back.
    await pause(200);
    const second = (await indexProject(dir, kept)).index.get('src/a.js')!.sha256;
    await pause(200);
    put(dir, 'src/a.js', 'six');
    fs.utimesSync(path.join(dir, 'src/a.js'), stat.atime, stat.mtime);
    assert.notEqual((await indexProject(dir, kept)).index.get('src/a.js')!.sha256, second, 'an edit with its old time put back was missed');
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
    const { epoch } = bench.home.list()[0];
    bench.cutAfter = BLOCK_BYTES * 3 + 500_000;
    await assert.rejects(bench.copy(dir), code('offline'));
    assert.deepEqual([read(there(pc), 'keep.txt'), fs.existsSync(path.join(there(pc), 'a.bin'))], ['old', false], 'half a copy was put in place');
    await until('it to reconnect', () => bench.online() && bench.home.list()[0].epoch > epoch);
    const rest = await bench.copy(dir);
    assert.ok(rest.sentBytes <= BLOCK_BYTES * 3 + 3, `${rest.sentBytes} bytes were sent again`);
    assert.ok(fs.readFileSync(path.join(there(pc), 'a.bin')).equals(data));
    assert.equal(read(there(pc), 'keep.txt'), 'new');
    await bench.stop();
  }],

  ['a copy asks for the space it really needs, and an update waits for one that is under way', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add('PC', { install: async () => { throw new Error('it was installed'); }, program: 'a'.repeat(64) });
    const executor = bench.executors[0] as any;
    const dir = folder({ 'keep.txt': 'old' });
    await bench.copy(dir);
    // What arrives and what is made from it are both there for a moment, so 6 MB needs 12.
    put(dir, 'a.bin', crypto.randomBytes(6 * 1024 * 1024));
    const spare = 2 * 1024 ** 3;
    executor.projects.free = async () => spare + 9 * 1024 * 1024;
    await assert.rejects(bench.copy(dir), code('no_space'));
    assert.equal(fs.existsSync(path.join(there(pc), 'a.bin')), false);
    executor.projects.free = async () => spare + 13 * 1024 * 1024;
    // Two copies at once cannot both count on the same space.
    const second = folder({ 'b.bin': crypto.randomBytes(6 * 1024 * 1024) });
    const wire = (bench.home as any).connections.values().next().value.requests.forComputer();
    const block = wire.sendBlock;
    const stop = new Error('the approval ended');
    let first = true;
    await assert.rejects(copyToComputer({ ...wire, sendBlock: async (...args: any[]) => {
      if (!first) return block(...args);
      first = false;
      await assert.rejects(bench.copy(dir), code('no_space'), 'the same space was promised twice');
      throw stop;
    } }, { id: 'second-0123456789', name: 'second', root: second, index: (await indexProject(second, new HashCache(path.join(second, '..', 'hashes-second.json')))).index }), stop);
    // Given up on by Home: nothing is under way there any more, and its space is free again.
    await until('it to let go', () => !executor.projects.receiving && executor.projects.promised(null) === 0);
    // Counted until it is really on the disk, and no longer once a copy went quiet.
    const store = executor.projects as any;
    const plan = async (): Promise<any> => store.prepare({ id: 'second-0123456789', writes: [{ path: 'q.bin', size: 5, sha256: sha256('quiet'), exec: false }], deletes: [], forget: [] });
    const { transfer } = await plan();
    assert.equal(store.promised(null), 10);
    const project = store.open.get('second-0123456789');
    let write!: () => void;
    project.transfer.queue = new Promise<void>((resolve) => { write = resolve; });
    for (const frame of blobFrames(Buffer.from('quiet'), blockTag(transfer, sha256('quiet')))) store.receive(frame);
    assert.equal(store.promised(null), 10, 'data that waits for the disk was forgotten');
    write();
    await until('it to be written', () => project.writing === 0);
    assert.equal(store.promised(null), 5);
    // A commit that waits for a slow disk keeps its space, whatever else asks meanwhile.
    let slow!: () => void;
    project.transfer.queue = new Promise<void>((resolve) => { slow = resolve; });
    project.transfer.need.set('missing', { hash: 'x', size: 0, got: 0, parts: [] });
    const waiting = assert.rejects(store.commit({ id: 'second-0123456789', transfer }), code('incomplete'));
    await until('it to wait', () => project.placing);
    project.transfer.at -= 11 * 60_000;
    assert.equal(store.promised(null), 5, 'space was taken from a copy that is being put in place');
    slow();
    await waiting;
    project.transfer.at -= 11 * 60_000;
    assert.deepEqual([store.promised(null), store.receiving], [0, false], 'a copy nobody goes on with keeps its space');
    assert.equal(project.transfer, null, 'space was given away and could be taken back');
    await assert.rejects(store.commit({ id: 'second-0123456789', transfer }), code('stale'), 'it took its space back without asking');
    assert.equal(store.promised(null), 0);

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const commit = executor.projects.commit.bind(executor.projects);
    executor.projects.commit = async (...args: any[]) => { await held; return commit(...args); };
    const copying = bench.copy(dir);
    await until('the copy to be put in place', () => executor.working > 0 && executor.projects.receiving);
    const update = async (): Promise<boolean> => {
      const { deviceId, connectionId } = executor;
      const grant = { v: 1, deviceId, connectionId, sha256: 'b'.repeat(64), size: 10 };
      executor.startUpdate({ grant, sig: sign(bench.options.keys.privateKey, 'update', grant) });
      const taken = executor.update !== null;
      executor.update = null;
      return taken;
    };
    assert.equal(await update(), false, 'an update was taken during a copy');
    release();
    assert.equal((await copying).written, 1);
    await until('it to be idle', () => executor.working === 0);
    assert.equal(await update(), true);
    executor.updating = true;
    await assert.rejects(bench.copy(dir), code('busy'), 'work began under an update');
    executor.updating = false;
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

    // Keeping the other version is fine for a copy, but a job never runs on it.
    assert.deepEqual((await bench.copy(dir, { onConflict: 'computer' })).waiting, ['a.txt']);
    assert.match((await bench.run('echo no', { project: { root: dir, label: 'p' }, onConflict: 'computer' })).notRun || 'IT RAN', /in conflict.*a\.txt.*cannot run on files that changed on both/);
    const forced = await bench.copy(dir, { onConflict: 'home' });
    assert.deepEqual([forced.written, read(remote, 'a.txt'), read(remote, 'c.txt')], [1, 'edited here', 'better']);

    // A wrong or emptied folder must not empty the other computer.
    const many = folder(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`n${i}.txt`, String(i)])));
    await bench.copy(many);
    for (let i = 0; i < 50; i += 1) fs.rmSync(path.join(many, `n${i}.txt`));
    await assert.rejects(bench.copy(many), code('many_deletes'));
    assert.equal((await bench.copy(many, { allowDeletes: true })).deleted, 50);
    await bench.stop();
  }],

  ['a list longer than one message arrives whole, and data for one copy never lands in another', async () => {
    const long = JSON.stringify(Array.from({ length: 30_000 }, (_, i) => ({ path: `${crypto.randomBytes(90).toString('hex')}-${i}.bin`, size: i, sha256: crypto.randomBytes(32).toString('hex'), exec: false })));
    const bodies = await packText(long);
    assert.ok(bodies.length > 1 && bodies.every((body) => body.length < 8 * 1024 * 1024));
    const parts = new TextParts();
    const last = bodies.pop()!;
    for (const body of bodies) assert.equal(parts.add({ seq: 1, body, more: true }), null);
    assert.equal(parts.add({ seq: 2, body: 'tother' }), 'tother', 'two messages were mixed');
    assert.equal(await unpackText(parts.add({ seq: 1, body: last })!), long);
    // The longest plan there can be: every file renamed, with the longest names, in letters that take three bytes each.
    const files = (dir: string): Index => new Map(Array.from({ length: 30_000 }, (_, i) => [`${dir}/${'\u6f22'.repeat(390)}-${i}`, entry(String(i))]));
    const plan = planCopy(files('Art'), files('art'), files('art'));
    assert.equal(Object.keys(plan.renames).length, 30_000);
    const wide = JSON.stringify(prepareRequest('demo', plan));
    assert.equal((await unpackText((await packText(wide)).join(''))).length, wide.length);

    const bench = await new Bench().start();
    const pc = await bench.add();
    const same = crypto.randomBytes(BLOCK_BYTES);
    const dirs = [folder({ 'x.bin': same }), folder({ 'y.bin': same, 'twice.bin': Buffer.concat([same, same, same]) })];
    const sent = await Promise.all(dirs.map((dir) => bench.copy(dir)));
    assert.deepEqual(sent.map((item) => item.sentBytes), [BLOCK_BYTES, BLOCK_BYTES], 'a repeated block was sent more than once');
    for (let round = 0; round < 3; round += 1) {
      const back = await Promise.all(dirs.map((dir) => bench.home.bringFiles({ caller: chat(), computer: 'PC', project: { root: dir, label: 'p' }, paths: fs.readdirSync(dir) })));
      assert.deepEqual(back.map((item) => item.saved.length), [1, 2]);
      assert.ok(fs.readFileSync(path.join(back[1].dir, 'twice.bin')).equals(Buffer.concat([same, same, same])));
    }
    assert.equal(fs.readdirSync(path.join(pc, 'projects')).length, 2);
    await bench.stop();
  }],

  ['a copy that breaks halfway is finished before anything uses the project, and never overwrites a stranger', async () => {
    const dir = folder();
    const stage = async (store: ProjectStore, files: Record<string, string>, expects: Record<string, string>): Promise<any> => {
      const writes = new Map(Object.entries(files).map(([name, text]) => [name, entry(text)]));
      const ready: any = await store.prepare({ id: 'demo', writes: writeIndex(writes).map((row) => ({ ...row, expect: expects[row.path] })), deletes: [], adopt: [], forget: [] });
      for (const text of new Set(Object.values(files))) if (ready.need.includes(sha256(text))) for (const frame of blobFrames(Buffer.from(text), blockTag(ready.transfer, sha256(text)))) store.receive(frame);
      return ready;
    };
    const first = new ProjectStore(dir);
    await first.look({ id: 'demo', name: 'demo', names: [] });
    await first.commit({ id: 'demo', transfer: (await stage(first, { a: 'a1', b: 'b1', c: 'c1' }, {})).transfer });
    const files = path.join(dir, 'demo', 'files');
    const old = { a: sha256('a1'), b: sha256('b1'), c: sha256('c1') };

    const breaking = await stage(first, { a: 'a2', b: 'b2', c: 'c2' }, old);
    const real = { link: fs.promises.link, copyFile: fs.promises.copyFile };
    let links = 0;
    (fs.promises as any).link = async (from: string, to: string) => { links += 1; if (links === 2) throw Object.assign(new Error('disk trouble'), { code: 'EIO' }); return real.link(from, to); };
    await assert.rejects(first.commit({ id: 'demo', transfer: breaking.transfer }), /disk trouble/);
    fs.promises.link = real.link;
    assert.deepEqual([read(files, 'a'), fs.existsSync(path.join(files, 'b')), read(files, 'c')], ['a2', false, 'c1'], 'this test no longer breaks a copy halfway');
    // The next start of the program, and also the same one, finish it first.
    const second = new ProjectStore(dir);
    const { revision }: any = await second.look({ id: 'demo', names: [] });
    assert.deepEqual([read(files, 'a'), read(files, 'b'), read(files, 'c')], ['a2', 'b2', 'c2']);
    assert.equal(await second.enter('demo', revision), fs.realpathSync(files));
    const trash = path.join(dir, 'demo', 'trash');
    const kept = fs.readdirSync(trash).flatMap((day) => fs.readdirSync(path.join(trash, day)).map((name) => read(path.join(trash, day), name)));
    assert.deepEqual(kept.sort(), ['a1', 'b1', 'c1'], 'an older version was lost');

    // Another program writes to the same names at the worst moment.
    const racing = await stage(second, { a: 'a3', fresh: 'mine' }, { a: sha256('a2') });
    fs.promises.link = async (from: any, to: any) => { fs.promises.link = real.link; fs.writeFileSync(path.join(files, 'fresh'), 'theirs'); return real.link(from, to); };
    const raced: any = await second.commit({ id: 'demo', transfer: racing.transfer });
    assert.deepEqual([read(files, 'a'), read(files, 'fresh'), raced.left], ['a3', 'theirs', ['fresh']]);
    const again = await stage(second, { a: 'a4' }, { a: sha256('a3') });
    const rename = fs.promises.rename;
    (fs.promises as any).rename = async (from: string, to: string) => { if (String(from) === path.join(fs.realpathSync(files), 'a')) { fs.promises.rename = rename; fs.writeFileSync(from, 'saved just now'); } return rename(from, to); };
    const late: any = await second.commit({ id: 'demo', transfer: again.transfer });
    fs.promises.rename = rename;
    assert.deepEqual([read(files, 'a'), late.left], ['saved just now', ['a']], 'an edit made during the copy was lost');
    await assert.rejects(second.enter('demo', raced.revision), code('stale'), 'a job would run on files nobody approved');
    // What was left alone is still compared with the last agreed copy, so the next look sees it.
    const after: any = await second.look({ id: 'demo', names: ['a'] });
    const hashIn = (list: any[]): string => list.find((item) => item.path === 'a')?.sha256;
    assert.deepEqual([hashIn(after.base), hashIn(after.changed)], [sha256('a3'), sha256('saved just now')]);

    // Stopped right after someone's edit was moved aside: the next start puts it back.
    const stopped = await stage(second, { c: 'c3' }, { c: sha256('c2') });
    (fs.promises as any).link = async () => { throw Object.assign(new Error('power cut'), { code: 'EIO' }); };
    (fs.promises as any).rename = async (from: string, to: string) => { if (String(from) === path.join(fs.realpathSync(files), 'c')) { fs.promises.rename = rename; fs.writeFileSync(from, 'typed there'); } return rename(from, to); };
    await assert.rejects(second.commit({ id: 'demo', transfer: stopped.transfer }), /power cut/);
    fs.promises.link = real.link;
    fs.promises.rename = rename;
    assert.equal(fs.existsSync(path.join(files, 'c')), false, 'this test no longer stops at that moment');
    const third = new ProjectStore(dir);
    await third.look({ id: 'demo', names: [] });
    assert.equal(read(files, 'c'), 'typed there', 'an edit was left in the trash folder');

    // Stopped after that edit was put back, but before it was noted that it was left alone: it still is.
    const later = await stage(third, { b: 'b3' }, { b: sha256('b2') });
    const { writeFile } = fs.promises;
    (fs.promises as any).rename = async (from: string, to: string) => { if (String(from) === path.join(fs.realpathSync(files), 'b')) { fs.promises.rename = rename; fs.writeFileSync(from, 'typed there too'); } return rename(from, to); };
    (fs.promises as any).writeFile = async (file: any, ...rest: any[]) => { if (String(file).includes('base.json')) throw new Error('power cut'); return (writeFile as any)(file, ...rest); };
    await assert.rejects(third.commit({ id: 'demo', transfer: later.transfer }), /power cut/);
    fs.promises.writeFile = writeFile;
    fs.promises.rename = rename;
    const fourth = new ProjectStore(dir);
    const seen: any = await fourth.look({ id: 'demo', names: [] });
    assert.deepEqual([read(files, 'b'), seen.base.find((item: any) => item.path === 'b').sha256], ['typed there too', sha256('b2')], 'a file that was left alone was noted as copied');

    // The line dropped while the last note before the change was being written: nothing changes, now or at the next start.
    let dropped = false;
    const last = await stage(third, { c: 'c9' }, { c: sha256('typed there') });
    (fs.promises as any).writeFile = async (file: any, ...rest: any[]) => { await (writeFile as any)(file, ...rest); if (String(file).includes('commit.json')) dropped = true; };
    await assert.rejects(third.commit({ id: 'demo', transfer: last.transfer }, () => { if (dropped) throw Object.assign(new Error('gone'), { code: 'stale' }); }), code('stale'));
    fs.promises.writeFile = writeFile;
    assert.equal(dropped, true);
    await new ProjectStore(dir).look({ id: 'demo', names: [] });
    assert.equal(read(files, 'c'), 'typed there', 'a copy was finished for a connection that was gone');

    // A name as long as the disk allows can be replaced like any other.
    const long = 'n'.repeat(process.platform === 'win32' ? 120 : 250);
    await third.commit({ id: 'demo', transfer: (await stage(third, { [long]: 'l1' }, {})).transfer });
    const longer: any = await third.commit({ id: 'demo', transfer: (await stage(third, { [long]: 'l2' }, { [long]: sha256('l1') })).transfer });
    assert.deepEqual([read(files, long), longer.left], ['l2', []]);

    // The line dropped while a request was still being worked on: it starts nothing and changes nothing.
    const gone = (): void => { throw Object.assign(new Error('gone'), { code: 'stale' }); };
    await assert.rejects(third.prepare({ id: 'demo', writes: writeIndex(index({ z: 'z' })), deletes: [], adopt: [], forget: [] }, gone), code('stale'));
    const begun = await stage(third, { z: 'z1' }, {});
    await assert.rejects(third.commit({ id: 'demo', transfer: begun.transfer }, gone), code('stale'));
    await assert.rejects(third.forget({ id: 'demo' }, gone), code('stale'));
    assert.deepEqual([fs.existsSync(path.join(files, 'z')), read(files, long)], [false, 'l2']);

    // The project folder swapped for a link after it was first used.
    const outside = folder({ 'private.txt': 'x' });
    fs.renameSync(files, path.join(dir, 'moved'));
    fs.symlinkSync(outside, files, 'junction');
    await assert.rejects(second.look({ id: 'demo', names: ['private.txt'] }), code('link'));
    await assert.rejects(second.describe({ id: 'demo', paths: ['private.txt'] }), code('link'));
  }],

  ['an edit made here while files come back is never lost', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'a.txt': 'base' });
    await bench.copy(dir);
    put(there(pc), 'a.txt', 'built there');
    put(there(pc), 'new.txt', 'made there');
    put(there(pc), '.git/config', 'token');
    const bring = (paths: string[]) => bench.home.bringFiles({ caller: chat(), computer: 'PC', project: { root: dir, label: 'p' }, paths, intoProject: true });
    const { rename, link } = fs.promises;
    const target = path.join(fs.realpathSync(dir), 'a.txt');
    (fs.promises as any).rename = async (from: string, to: string) => { if (String(from) === target) { fs.promises.rename = rename; fs.writeFileSync(target, 'typed just now'); } return rename(from, to); };
    const first = await bring(['a.txt']);
    fs.promises.rename = rename;
    assert.deepEqual([read(dir, 'a.txt'), first.saved, read(first.dir, 'conflicts/a.txt')], ['typed just now', [], 'built there']);
    // Deleted here at that moment: it stays deleted.
    put(dir, 'a.txt', 'base');
    (fs.promises as any).rename = async (from: string, to: string) => { if (String(from) === target) { fs.promises.rename = rename; fs.rmSync(target); } return rename(from, to); };
    const deleted = await bring(['a.txt']);
    fs.promises.rename = rename;
    assert.deepEqual([fs.existsSync(target), deleted.saved, deleted.conflicts.map((item) => item.path)], [false, [], ['a.txt']], 'a deleted file came back');
    (fs.promises as any).link = async (from: string, to: string) => { if (String(to).endsWith('new.txt')) { fs.promises.link = link; fs.writeFileSync(path.join(dir, 'new.txt'), 'mine'); } return link(from, to); };
    const second = await bring(['new.txt', '.git/config', '.git']);
    fs.promises.link = link;
    assert.deepEqual([read(dir, 'new.txt'), second.conflicts.map((item) => item.path), read(second.dir, 'conflicts/new.txt')], ['mine', ['new.txt'], 'made there']);
    assert.deepEqual(second.left.filter((item) => item.path.startsWith('.git')).length > 0 && !fs.existsSync(path.join(dir, '.git')), true, 'a protected folder travelled');
    await bench.stop();
  }],

  ['a file that only changed upper and lower case survives the copy', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'Readme.md': 'one', 'b.txt': 'b' });
    await bench.copy(dir);
    fs.renameSync(path.join(dir, 'Readme.md'), path.join(dir, 'tmp'));
    fs.renameSync(path.join(dir, 'tmp'), path.join(dir, 'README.md'));
    await bench.copy(dir);
    assert.deepEqual(fs.readdirSync(there(pc)).sort(), ['README.md', 'b.txt']);
    assert.equal(read(there(pc), 'README.md'), 'one');
    assert.deepEqual([(await bench.copy(dir)).written, (await bench.run('echo ok', { project: { root: dir, label: 'p' } })).receipt?.state], [0, 'succeeded']);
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
    assert.match(bench.cards[1].facts.join('\n'), /Copies the project games\/demo \(2 files/);
    assert.deepEqual((await bench.home.projectsOn('PC')).map((item) => item.label), ['games/demo']);
    // Files changed only there are used as they are, and the result says so.
    assert.equal(second.ranDigest, second.inputDigest);
    put(there(pc), 'src.txt', 'other ');
    const mixed = await bench.run(`${node} build.js`, { project, bring: ['dist'] });
    assert.deepEqual([mixed.copy?.waiting, read(path.join(mixed.resultDir!, 'files'), 'dist/out.txt')], [['src.txt'], 'OTHER 3']);
    assert.notEqual(mixed.ranDigest, mixed.inputDigest, 'it claimed to have run the files from here');
    const failed = await bench.run(`${node} build.js`, { project, bring: ['nothing-here'] });
    assert.deepEqual([failed.brought?.saved, failed.brought?.left[0].reason], [[], 'not there']);

    // Deleting that folder is never covered by the chat's general yes, and never happens under a job.
    const cards = bench.cards.length;
    bench.answer = () => false;
    await assert.rejects(bench.home.forgetProject({ caller: chat(), computer: 'PC', project }), code('not_approved'));
    assert.match([bench.cards.at(-1)!.title, ...bench.cards.at(-1)!.facts].join(' '), /Delete the copy of games\/demo on PC\?.*for good/);
    bench.answer = () => true;
    const server = await bench.home.submit({ chatId: 'chat', computer: 'PC', command: `${node} -e "setInterval(()=>{},1000)"`, project, light: true });
    await until('it to run', () => server.state === 'running');
    await assert.rejects(bench.home.forgetProject({ caller: chat(), computer: 'PC', project }), code('busy'));
    await bench.home.cancel(server.id);
    await bench.home.wait(server.id, 60_000);
    await bench.home.forgetProject({ caller: chat(), computer: 'PC', project });
    assert.equal(bench.cards.length, cards + 3);
    assert.deepEqual([fs.readdirSync(path.join(pc, 'projects')), read(dir, 'src.txt')], [[], 'two ']);

    // It fell asleep: the connection still looks open, but nothing answers.
    const { ws } = (bench.home as any).online(bench.home.list()[0].id);
    const { send } = ws;
    ws.send = () => { /* never arrives */ };
    const asked = Date.now();
    await assert.rejects(bench.home.projectsOn('PC'), code('no_answer'));
    assert.ok(Date.now() - asked < 10_000, 'listing the computers waited for one that sleeps');
    ws.send = send;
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
    // With five running a light one is refused too. It says that the number is the reason, and so does one that waited. What the others do stays out of it.
    const more = [];
    for (const name of ['a', 'b', 'c']) more.push(await start(name, { light: true, purpose: `Serve ${name}` }));
    const full = new RegExp(`already runs 5 jobs, and 5 is the most at once, light ones included: ${[heavy, server, ...more].map((job) => job.id.slice(0, 8)).join(', ')}\\. Wait for one to end, or cancel one of yours\\.$`);
    await assert.rejects(start('sixth', { light: true, chatId: 'another' }), full);
    assert.match((await start('sixth', { light: true, waitMs: 1_500 })).notRun || '', new RegExp(`^It waited 1.5 seconds for its turn. PC ${full.source}`));
    for (const job of more) { await bench.home.cancel(job.id); await bench.home.wait(job.id, 60_000); }
    const waits: string[] = [];
    bench.options.waiting = (id, ms) => { waits.push(`${id} ${ms}`); return () => { waits.push('over'); }; };
    const next = start('next', { waitMs: 60_000 });
    await until('it to wait', () => bench.home.recentJobs().some((job) => job.state === 'waiting'));
    put(there(pc), 'stop-heavy', '');
    const waited = await next;
    assert.deepEqual(waits, ['chat 60000', 'over']);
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

  ['ending a chat\'s access, or pausing, reaches work that is still in line', async () => {
    const bench = await new Bench().start();
    const pc = await bench.add();
    const dir = folder({ 'a.txt': 'a' });
    const project = { root: dir, label: 'p' };
    await bench.copy(dir);
    const { id } = bench.home.list()[0];
    for (const end of [() => bench.home.endAccess('chat', 'PC'), () => bench.home.setDevice('PC', { paused: true }, { owner: true })]) {
      await bench.copy(dir);
      put(dir, 'a.txt', String(Math.random()));
      const before = read(there(pc), 'a.txt');
      let release!: () => void;
      const home = bench.home as any;
      const held = home.inTurn(id, fs.readdirSync(path.join(pc, 'projects'))[0], () => new Promise<void>((resolve) => { release = resolve; }));
      const queued = [bench.copy(dir), bench.home.forgetProject({ caller: chat(), computer: 'PC', project }), bench.home.bringFiles({ caller: chat(), computer: 'PC', project, paths: ['a.txt'], intoProject: true })].map((work) => assert.rejects(work, /Cancelled|paused/));
      await until('all three to be in line', () => home.pending.size === 3 && bench.cards.at(-1)?.title.startsWith('Delete'));
      await pause(100);
      await end();
      release();
      await Promise.all([held, ...queued]);
      assert.equal(read(there(pc), 'a.txt'), before);
      await bench.home.setDevice('PC', { paused: false }, { owner: true });
    }
    // Ended in the last moment before something is sent: it is not sent.
    await bench.copy(dir);
    const link = [...(bench.home as any).connections.values()][0];
    const ask = link.requests.ask.bind(link.requests);
    for (const kind of ['project.prepare', 'project.commit']) {
      put(dir, 'a.txt', String(Math.random()));
      const before = read(there(pc), 'a.txt');
      link.requests.ask = (name: string, params: object, options: any) => { const sending = ask(name, params, options); if (name === kind) void bench.home.endAccess('chat', 'PC'); return sending; };
      await assert.rejects(bench.copy(dir), /Cancelled|ended/);
      link.requests.ask = ask;
      assert.equal(read(there(pc), 'a.txt'), before, kind);
    }
    // Ended while file data waits for a slow line: that data is not sent.
    await bench.copy(dir);
    put(dir, 'a.txt', crypto.randomBytes(BLOCK_BYTES));
    let slow = true;
    let looked = 0;
    Object.defineProperty(link.ws, 'bufferedAmount', { configurable: true, get: () => { looked += 1; return slow ? 2 * 1024 * 1024 : 0; } });
    const copying = assert.rejects(bench.copy(dir), /Cancelled|ended/);
    await until('the data to wait', () => looked > 3);
    const sentBefore = bench.sent;
    await bench.home.endAccess('chat', 'PC');
    slow = false;
    await copying;
    await pause(200);
    delete link.ws.bufferedAmount;
    assert.ok(bench.sent - sentBefore < 100_000, `${bench.sent - sentBefore} bytes left after the chat was cut off`);
    // Results are fetched under the yes the job ran with. One that follows without a gap continues it, one after a gap does not.
    put(dir, 'a.txt', 'a');
    const home = bench.home as any;
    for (const gap of [false, true]) {
      const making = await bench.home.submit({ chatId: 'chat', computer: 'PC', command: `${node} -e "setTimeout(()=>require('fs').writeFileSync('made.txt','x'),1500)"`, project, bring: ['made.txt'] });
      await until('it to run', () => making.state === 'running');
      if (gap) home.forgetAccess('chat', id);
      home.allow('chat', home.find('PC'), making.instanceId);
      const ended = await bench.home.wait(making.id, 60_000);
      assert.deepEqual([ended.receipt?.state, fs.existsSync(path.join(ended.resultDir || root, 'files', 'made.txt'))], ['succeeded', !gap]);
    }
    // A yes that comes after the chat was cut off gives nothing back.
    await bench.home.endAccess('chat', 'PC');
    bench.answer = () => { void bench.home.endAccess('chat', 'PC'); return true; };
    await assert.rejects(bench.copy(dir), /Cancelled/);
    assert.equal(bench.home.accessLeft('chat', id), 0);
    await bench.stop();
  }],

  ['a program that is still sending results counts as busy', async () => {
    const bench = await new Bench().start();
    await bench.add();
    const executor = bench.executors[0] as any;
    const { ws } = executor;
    let slow = false;
    Object.defineProperty(ws, 'bufferedAmount', { configurable: true, get: () => (slow ? 2 * 1024 * 1024 : 0) });
    const job = await bench.home.submit({ chatId: 'chat', computer: 'PC', command: `${node} -e "setTimeout(()=>require('fs').writeFileSync('big.bin',Buffer.alloc(3e6,7)),500)"` });
    await until('it to run', () => job.state === 'running');
    slow = true;
    await until('the job to be over there', () => executor.jobs.size === 0);
    Object.defineProperty(ws, 'bufferedAmount', { configurable: true, get: () => (slow ? 2 * 1024 * 1024 : 0) });
    await pause(200);
    assert.deepEqual([executor.results, executor.busy, job.receipt], [1, true, undefined]);
    slow = false;
    assert.equal((await bench.home.wait(job.id, 60_000)).receipt?.state, 'succeeded');
    await until('it to be idle', () => !executor.busy);
    await bench.stop();
  }],

  ['a job whose safety watchdog cannot start is not called "never ran"', async () => {
    const bench = await new Bench().start();
    await bench.add('PC', { watchdog: { command: path.join(root, 'no-such-program'), args: [] } });
    const job = await bench.run(`${node} -e "setTimeout(()=>{},5000)"`);
    assert.deepEqual([job.receipt?.state, job.notRun], ['interrupted', undefined]);
    await bench.stop();
  }],

  ['temporary helpers share app computer approval, not owner powers', async () => {
    const bench = await new Bench().start();
    await bench.add();
    const sid = 'background_bg_1';
    const release = registerBackgroundSpawnWorkerSession(sid);
    const resolve = async (parent: string, from = nobody) => {
      let caller!: Caller;
      await withWorkerOrigin(sid, parent, async () => { caller = callerFor(sid, from); });
      return caller;
    };
    const run = (caller: Caller) => bench.run('echo checked', { caller, chatId: caller.chatId });
    try {
      const helper = await resolve('mobile_parent');
      assert.deepEqual([helper.kind, helper.chatId], ['helper', sid]);
      for (const parent of ['telegram_1', 'subagent_chat_scout', 'cron_job_1', '']) assert.equal((await resolve(parent)).kind, 'other');
      assert.equal((await resolve('prom_child', { ...nobody, channel: () => 'discord' })).kind, 'other');
      assert.equal((await resolve('mobile_parent', { ...nobody, task: () => ({ status: 'running', taskKind: 'scheduled' }) })).kind, 'other');
      bench.cards = [];
      assert.equal((await run(helper)).receipt?.state, 'succeeded');
      assert.deepEqual(bench.cards.map(card => card.type), ['chats']);
      assert.match(bench.cards[0].facts.join(' '), /temporary helpers/);
      bench.answer = () => false;
      assert.equal((await run(callerFor('mobile_parent', nobody))).receipt?.state, 'succeeded');
      assert.equal((await run(helper)).receipt?.state, 'succeeded');
      assert.equal(bench.cards.length, 1);
      assert.match((await run(callerFor(helper.id, nobody))).notRun!, /not approved/);
      await bench.home.setDevice('PC', { chats: false }, { owner: true });
      assert.match((await run(helper)).notRun!, /not approved/);
      assert.equal(bench.cards.at(-1)?.type, 'chats');
    } finally { release(); await bench.stop(); }
    assert.equal((await resolve('mobile_parent')).kind, 'other');
  }],

  ['approved workflows cover exactly what the owner saw', async () => {
    const bench = await new Bench().start();
    await bench.add();
    await bench.add('Other');
    const dir = folder({ 'a.txt': 'a' });
    const other = folder({ 'a.txt': 'a' });
    const project = { root: dir, label: 'games/demo' };
    const job = { id: 'job_1', name: 'Nightly', prompt: 'Build it', schedule: '0 2 * * *' };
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
    assert.equal(card.note, 'Every day at 2:00 AM, until you turn it off');
    bench.answer = () => false;
    bench.cards = [];
    const allowed = await run(nightly());
    assert.deepEqual([allowed.receipt?.state, bench.cards.length, allowed.workflowId], ['succeeded', 0, grant.id]);

    const refused: Array<[string, Promise<Job>, RegExp]> = [
      ['another command', bench.run('echo other', { chatId: 'auto_job_1', caller: nightly(), project }), /outside what was approved/],
      ['more time', run(nightly(), { maxMinutes: 30 }), /outside what was approved/],
      ['replacing what changed there', run(nightly(), { onConflict: 'home' }), /replace or remove files/],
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
      assert.ok(bench.cards.length >= shown, what);
      assert.ok(bench.cards.some((item) => why.test(item.facts.join('\n'))), `${what}: ${why}`);
    }

    // A yes for one command is not a yes for moving files around.
    for (const attempt of [
      () => bench.home.copyProject({ caller: nightly(), computer: 'PC', project }),
      () => bench.home.bringFiles({ caller: nightly(), computer: 'PC', project, paths: ['a.txt'] }),
      () => bench.home.bringFiles({ caller: nightly(), computer: 'PC', project, paths: ['a.txt'], intoProject: true }),
    ]) await assert.rejects(attempt(), code('not_approved'));

    // Taking it away reaches a job that is still waiting for its turn, and so does replacing it with a narrower one.
    const hold = async (end: () => Promise<unknown>, by = nightly()): Promise<void> => {
      bench.answer = () => true;
      const busy = await bench.home.submit({ chatId: 'holder', computer: 'PC', command: `${node} -e "setInterval(()=>{},1000)"` });
      bench.answer = (card) => card.type === 'workflow';
      const queued = run(by, { waitMs: 600_000 });
      await until('it to wait', () => bench.home.recentJobs().some((item) => item.state === 'waiting'));
      await end();
      assert.match((await queued).notRun || 'IT RAN', /removed or replaced|no longer covers/);
      await bench.home.cancel(busy.id);
      await bench.home.wait(busy.id, 60_000);
    };
    const approve = (commands: string[]) => bench.home.approveWorkflow({ by: 'chat', workflow: subject('schedule', 'job_1', { ...nobody, jobs: () => [job] })!, computer: 'PC', project, commands, minutes: 10 });
    await hold(() => approve(['echo other']));
    await approve(['echo built']);
    await hold(() => bench.home.revokeWorkflow(bench.home.workflows.list()[0].grant.id));
    await approve(['echo built']);
    let told = nightly();
    await hold(async () => { told = nightly('changed'); }, { ...nightly(), again: () => told });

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

  ['a schedule is known by its run, and only a chat the owner writes in counts as a chat', async () => {
    const jobs = [{ id: 'job_17_abc', name: 'Flyers', prompt: 'p', subagent_id: 'scout' }];
    const agents = [{ id: 'scout', name: 'Scout' }, { id: 'scout_two', name: 'Second' }];
    const tasks: Record<string, any> = {
      task_1: { scheduleId: 'job_17_abc', status: 'running' }, subagent_chat_scout: { scheduleId: 'job_17_abc', status: 'complete', subagentProfile: 'scout' },
      task_2: { id: 'task_2', subagentProfile: 'scout', status: 'running' }, task_3: { taskKind: 'run_once', status: 'running' }, mobile_old: { scheduleId: 'job_17_abc', status: 'complete' },
    };
    let told = 'be kind';
    const began: Record<string, string> = { task_2: agentDigest(agents[0], told) };
    const from: Workforce = { ...nobody, jobs: () => jobs, agents: () => agents, task: (sid) => tasks[sid] || null, run: currentScheduledRun, instructions: () => told, began: (id) => began[id] };
    const kind = (id: string): string => { const caller = callerFor(id, from); return `${caller.kind}:${caller.id}`; };
    // Outside a run, nothing is that schedule: not its old thread, not the agent's chat afterwards, not a task that says so.
    assert.deepEqual(['auto_job_17_abc', 'cron_job_17_abc_1', 'task_1'].map((id) => callerFor(id, from).kind), ['other', 'other', 'other']);
    assert.deepEqual([kind('subagent_chat_scout'), callerFor('subagent_chat_scout', from).digest], ['agent:scout', undefined], 'a finished run lent its approval to a later talk');
    assert.equal(kind('mobile_old'), 'chat:mobile_old');
    let leftover: (() => unknown) | undefined;
    await asScheduledRun(jobs[0], async () => {
      assert.deepEqual(['cron_job_17_abc_1', 'subagent_chat_scout', 'task_1'].map(kind), Array(3).fill('schedule:job_17_abc'));
      assert.equal(callerFor('cron_job_17_abc_1', from).digest, scheduleDigest(jobs[0]));
      for (const helper of ['background_bg_1', 'mobile_x', 'subagent_chat_scout_two']) assert.notEqual(callerFor(helper, from).kind, 'schedule', helper);
      assert.notEqual(callerFor('mobile_x', from).kind, 'chat', 'a run passed for the owner\'s chat');
      // The saved schedule must still say what this run was told, and the other way round.
      jobs[0].prompt = 'changed';
      assert.equal(callerFor('cron_job_17_abc_1', from).digest, undefined);
      jobs[0].prompt = 'p';
      scheduledRunGotInstructions();
      assert.equal(callerFor('cron_job_17_abc_1', from).digest, undefined, 'extra instructions in its thread went unnoticed');
      const { AsyncResource } = await import('node:async_hooks');
      leftover = AsyncResource.bind(() => currentScheduledRun());
    });
    assert.equal(leftover!(), null, 'something left behind kept the run alive');

    assert.deepEqual(['task_2', 'subagent_scout_two_1700', 'team_dispatch_scout_two_9'].map(kind), ['agent:scout', 'agent:scout_two', 'agent:scout_two']);
    assert.equal(callerFor('task_2', from).digest, agentDigest(agents[0], 'be kind'));
    told = 'be bold';
    assert.equal(callerFor('task_2', from).digest, undefined, 'instructions changed during the task');
    // Changed before the task and put back during it: it began with something nobody approved.
    began.task_2 = agentDigest(agents[0], 'before');
    told = 'be kind';
    assert.equal(callerFor('task_2', from).digest, undefined);
    delete began.task_2;
    assert.equal(callerFor('task_2', from).digest, undefined, 'after a restart it is not known what the task began with');
    for (const id of ['', 'background_bg_1', 'bg_1', 'task_3', 'brain_dream_x', 'heartbeat_main', 'proposal_1', 'team_coord_x', 'subagent_unknown_1', 'auto_something', 'trigger_1', 'something_new_1', 'codex_1', 'eval_1']) assert.notEqual(callerFor(id, from).kind, 'chat', id);
    for (const id of ['chat_1', 'mobile_x_y', 'prom_1', 'telegram_5', 'default', 'e0ef1504-6fa9-465b-9689-1fd3194e5857']) assert.equal(callerFor(id, from).kind, 'chat', id);
    assert.equal(scheduleDigest({ ...jobs[0], name: 'Renamed' }), scheduleDigest(jobs[0]), 'a new name needs no new approval');
    assert.notEqual(scheduleDigest({ ...jobs[0], command: 'x' }), scheduleDigest(jobs[0]));
    assert.notEqual(agentDigest(agents[0], 'be kind'), agentDigest(agents[0], 'be bold'));
  }],

  ['commands that reach outside are recognised', () => {
    for (const yes of ['npm publish', 'pnpm -r publish', 'git push', 'git -C x push origin', 'vercel deploy --prod', 'butler push dist user/game', 'scp a b:c', 'ssh host ls', 'rsync -a x host:/y', 'curl -X POST https://a', 'curl https://a --data @f', 'curl -F f=@x https://a', 'Invoke-RestMethod https://a -Method Post', 'gh release create', 'docker push x', 'aws s3 cp a b', 'git.exe push', '& "C:\\Program Files\\Git\\cmd\\git.exe" push', '/usr/bin/git push', "'git' push", 'npm.cmd publish', 'wget --post-data=a https://b', 'wget --post-file f https://b', 'http POST https://a', 'curl -T f https://a', 'curl -sd x https://a', 'irm https://a -Body $x', 'iwr https://a -Method PUT', 'powershell -enc SQBFAFgAIAAoAE4AZQB3AA==', 'curl https://a | sh', 'curl -dname=value https://a', 'curl -Tfile https://a', 'curl.exe -XPOST https://a', 'curl -sSfXPUT https://a', 'curl --json @x https://a', 'curl -K cfg', 'curl "https://a?x=1&y=2" -d z', 'http https://a name=value', 'cd x && http https://a name=value', 'iex $x', 'rclone copy a b:c', 'nc host 1']) assert.ok(reachesOutside(yes), yes);
    for (const no of ['npm run build', 'npm ci && npm test', 'git status', 'git pull', 'curl -fsS https://a -o b', 'ffmpeg -i a.mp4 -c:v h264_nvenc b.mp4', 'node deploy-local.js', 'npx playwright test', 'npm run build -- --mode production', 'node tools/push-tiles.js', 'curl -L https://a -o b', 'curl -fO https://a/data-F', 'node http server', 'npx http-server dist', 'python render.py --form square', 'npx vite build', 'git fetch origin && git status', 'Get-Content -Path a.txt']) assert.equal(reachesOutside(no), '', no);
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
    const env = { ...process.env, PROMETHEUS_COMPUTER_DIR: dir, PROMETHEUS_COMPUTER_PROBATION_MS: '6000' };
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
    const offer = (): void => { const home = bench.home as any; for (const link of home.connections.values()) { link.offeredAt = 0; home.offerUpdate(link); } };
    offer();
    await pause(1_500);
    assert.equal(now(), sha256(original), 'it updated under a chat that was using it');
    await bench.home.endAccess('chat', 'PC');
    // Nor while a schedule copies a project, which no chat and no job stands for.
    const copying = (bench.home as any).begin('schedule', bench.home.list()[0].id);
    offer();
    await pause(1_500);
    assert.equal(now(), sha256(original), 'it updated in the middle of a copy');
    copying.done();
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

    // It is remembered, and one that runs without ever connecting is a failure too.
    offer();
    await pause(1_500);
    assert.deepEqual([now(), bench.home.list()[0].descriptor.declined], [sha256(newer), [sha256(program)]], 'a version that failed was tried again');
    program = Buffer.concat([Buffer.from("if(process.argv[2]==='__run'){setInterval(()=>{},1000);return}\n"), original]);
    offer();
    await until('it to be tried', () => fs.readFileSync(installed).equals(program));
    // Until it connects again, the list still shows how it was before the try.
    await until('the one before, again', () => now() === sha256(newer) && bench.home.list()[0].descriptor.declined?.length === 2);
    // One that ends by itself, saying it cannot go on, is on probation as well.
    program = Buffer.concat([Buffer.from("if(process.argv[2]==='__run')process.exit(3);\n"), original]);
    offer();
    await until('the one before, a third time', () => now() === sha256(newer) && bench.home.list()[0].descriptor.declined?.length === 3);
    assert.equal(running.exitCode, null);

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

  ['the owner says what a computer is for, and none is a substitute for another', async () => {
    const told: any[] = [];
    const bench = new Bench();
    bench.options.onComputers = (computers) => told.push(computers);
    await bench.start();
    assert.deepEqual(bench.home.list(), [], 'a new Home knows a computer nobody added');
    await bench.add();
    assert.deepEqual(told.at(-1), [{ id: bench.home.list()[0].id, name: 'PC', note: undefined }], 'it came with something the owner did not say');
    await assert.rejects(bench.home.submit({ chatId: 'chat', computer: '', command: 'echo no' } as any), /Say which computer: PC\./);
    await bench.home.setDevice('PC', { note: '  long renders,\nand games ' }, { chatId: 'chat' });
    assert.deepEqual(told.at(-1), [{ id: bench.home.list()[0].id, name: 'PC', note: 'long renders, and games' }]);
    await bench.restartHome();
    assert.equal(bench.home.list()[0].note, 'long renders, and games', 'a restart lost it');
    await assert.rejects(bench.home.submit({ chatId: 'chat', computer: '', command: 'echo no' } as any), /PC \(for: long renders, and games\)/);
    await bench.home.setDevice('PC', { note: '' }, { owner: true });
    assert.equal(bench.home.list()[0].note, undefined);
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
    assert.deepEqual(told.at(-1), []);
    await bench.stop();
  }],
];

const nobody: Workforce = { jobs: () => [], agents: () => [], task: () => null, run: () => null, instructions: () => '', began: () => undefined };

(async () => {
  const only = process.argv[2];
  const chosen = tests.filter(([name]) => !only || name.includes(only));
  const run = async ([name, test]: (typeof tests)[number]): Promise<void> => {
    const at = Date.now();
    await test();
    console.log(`ok - ${name} (${Date.now() - at} ms)`);
  };
  // Replacing an fs function changes it for every case, so a case that does that runs alone.
  const alone = chosen.filter(([, test]) => /\bpromises\.\w+ ?= ?[^=]/.test(String(test)));
  for (const one of alone) await run(one);
  // The others have their own Home, folders and ports, and mostly wait. The longest is near the end, so start there.
  const left = chosen.filter((one) => !alone.includes(one));
  await Promise.all([1, 2, 3].map(async () => { for (let next = left.pop(); next; next = left.pop()) await run(next); }));
  // A computer that was just removed may still be deleting its own files.
  await until('the test folders to be free', () => { try { fs.rmSync(root, { recursive: true, force: true }); return true; } catch { return false; } });
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
