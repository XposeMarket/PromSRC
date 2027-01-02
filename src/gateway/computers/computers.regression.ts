/**
 * Remote jobs end to end over real sockets with real processes: what must
 * happen, and everything that must not. Run: npx tsx src/gateway/computers/computers.regression.ts
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { Executor } from './executor';
import { ACCESS_MS, ComputerHome, type ApprovalCard, type HomeOptions, type Job } from './home';
import {
  CONNECT_PATH, PROTOCOL, canonicalJson, checkCode, deniedCommand, deviceIdFor, generateKeys, jobDigest, nonce, normalizeEndpoint, sha256, sign, verify,
  type JobGrant, type JobSpec, type OpGrant, type Transcript,
} from './protocol';
import { LiveOutput, SeenOutput } from './output';
import { pickJobProcesses, stopTree } from './processes';
import { Requests } from './requests';
import { captureSnapshot, collectChanges, pathProblem, validateFiles, writeFiles } from './snapshot';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-computers-'));
const cli = path.join(__dirname, 'executor-cli.ts');
const node = process.execPath.includes(' ') ? (process.platform === 'win32' ? `& "${process.execPath}"` : `"${process.execPath}"`) : process.execPath;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let folders = 0;
const folder = (files: Record<string, string | Buffer> = {}): string => {
  const dir = path.join(root, `f${folders += 1}`);
  for (const [name, data] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), data); }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
/** Generous, because this suite also runs beside others on busy machines. A pass never waits this long. */
const SLOW = 120_000;
async function until<T>(what: string, check: () => T | Promise<T>, ms = SLOW): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await pause(25);
  }
}
const code = (expected: string) => (error: any): boolean => { assert.equal(error?.code, expected, error?.message); return true; };

/** Home behind a TCP relay, so a test can cut the network without either side closing politely. */
class Bench {
  cards: ApprovalCard[] = [];
  answer: (card: ApprovalCard) => boolean | Promise<boolean> = () => true;
  home!: ComputerHome;
  options: HomeOptions;
  private server = http.createServer();
  private sockets = new WebSocketServer({ noServer: true });
  private relay = net.createServer((client) => this.join(client));
  private links = new Set<net.Socket>();
  private stalled = false;
  /** Bytes a second the line can carry, each way. 0 is as fast as it goes. */
  speed = 0;
  endpoint = '';
  executors: Executor[] = [];
  dir = folder();

  constructor(options: Partial<HomeOptions> = {}) {
    this.options = {
      stateFile: path.join(this.dir, 'state', 'home.json'), resultsDir: path.join(this.dir, 'results'), keys: generateKeys(), name: 'Test Home', graceMs: 1_000,
      requestApproval: async (card, signal) => {
        this.cards.push(card);
        const stopped = new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
        return Promise.race([Promise.resolve(this.answer(card)), stopped]);
      },
      ...options,
    };
    this.server.on('upgrade', (req, socket, head) => {
      assert.equal(req.url, CONNECT_PATH);
      this.sockets.handleUpgrade(req, socket, head, (ws) => this.home.accept(ws));
    });
  }
  private join(client: net.Socket): void {
    if (this.stalled) { client.destroy(); return; }
    const up = net.connect((this.server.address() as net.AddressInfo).port, '127.0.0.1');
    for (const socket of [client, up]) { this.links.add(socket); socket.on('error', () => {}); socket.on('close', () => { this.links.delete(socket); client.destroy(); up.destroy(); }); }
    const line = (): Transform => new Transform({ transform: (chunk, _encoding, done) => { if (this.speed) setTimeout(done, chunk.length / this.speed * 1_000, null, chunk); else done(null, chunk); } });
    client.pipe(line()).pipe(up); up.pipe(line()).pipe(client);
  }
  async start(): Promise<this> {
    this.home = new ComputerHome(this.options);
    await this.home.load();
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => this.relay.listen(0, '127.0.0.1', resolve));
    this.endpoint = `http://127.0.0.1:${(this.relay.address() as net.AddressInfo).port}`;
    return this;
  }
  /** A new Home process over the same saved state. */
  async restartHome(): Promise<void> { await this.home.close(); this.cut(); this.home = new ComputerHome(this.options); await this.home.load(); }
  cut(): void { for (const socket of this.links) socket.destroy(); }
  offline(value: boolean): void { this.stalled = value; if (value) this.cut(); }
  get clients(): Set<WebSocket> { return this.sockets.clients; }
  get online(): boolean { return this.home.list()[0]?.online === true; }

  async add(name = 'Mac', options: { leaseMs?: number; renewMs?: number } = {}): Promise<{ executor: Executor; lines: string[]; dir: string; ended: string[] }> {
    const lines: string[] = [];
    const ended: string[] = [];
    const dir = folder();
    const executor = new Executor({ dir, log: (line) => lines.push(line), onEnd: (reason) => ended.push(reason), watchdog: { command: process.execPath, args: [...process.execArgv, cli, '__watchdog'] }, renewMs: 300, ...options });
    this.executors.push(executor);
    await executor.start({ endpoint: this.endpoint, homeKey: this.options.keys.publicKey, joinId: this.home.createJoin({ chatId: 'chat', name, endpoint: this.endpoint }).id });
    await until(`${name} online`, () => this.home.list().find((device) => device.name === name)?.online);
    return { executor, lines, dir, ended };
  }
  run(command: string, more: Record<string, unknown> = {}): Promise<Job> { return this.home.submit({ chatId: 'chat', computer: 'Mac', command, ...more }); }
  async stop(): Promise<void> {
    await Promise.all(this.executors.map((executor) => executor.close()));
    await this.home.close();
    this.cut();
    for (const client of this.sockets.clients) client.terminate();
    this.server.close(); this.relay.close();
  }
}

/** Writes a growing file for as long as it is alive, from a grandchild of the job's shell. */
const ticker = (file: string): Record<string, string> => ({
  'child.js': `const fs=require('fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(file)},'x'),50);`,
  'parent.js': "require('child_process').spawn(process.execPath,['child.js'],{stdio:'inherit'});console.log('started');setInterval(()=>{},1000);",
});
const size = (file: string): number => { try { return fs.statSync(file).size; } catch { return 0; } };
async function assertStopped(file: string): Promise<void> { const before = size(file); await pause(500); assert.equal(size(file), before, 'a process from the job is still running'); }

const tests: Array<[string, () => Promise<void> | void]> = [
  ['keys, digests and check codes', () => {
    const keys = generateKeys();
    assert.equal(canonicalJson({ b: 1, a: [undefined, { d: 1, c: undefined }] }), '{"a":[null,{"d":1}],"b":1}');
    const signature = sign(keys.privateKey, 'job', { a: 1, b: 2 });
    assert.ok(verify(keys.publicKey, 'job', { b: 2, a: 1 }, signature));
    assert.ok(!verify(keys.publicKey, 'receipt', { a: 1, b: 2 }, signature), 'a signature for one purpose works for another');
    assert.ok(!verify(generateKeys().publicKey, 'job', { a: 1, b: 2 }, signature));
    const transcript: Transcript = { protocol: PROTOCOL, connectionId: 'c', endpoint: 'https://home', homeKey: 'h', deviceKey: 'd', deviceNonce: nonce(), homeNonce: nonce(), joinId: 'j' };
    assert.match(checkCode(transcript), /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.notEqual(checkCode(transcript), checkCode({ ...transcript, deviceKey: 'other' }));
    assert.equal(normalizeEndpoint('https://home.example:8443/'), 'https://home.example:8443');
    for (const bad of ['http://home.example', 'http://192.168.1.5:3000', 'ws://127.0.0.1', 'https://user:pw@home.example', 'https://home.example/path', 'https://home;whoami.example', 'https://a&b.example', 'https://$(id).example', 'nope']) assert.throws(() => normalizeEndpoint(bad), bad);
  }],

  ['commands that are never sent', () => {
    for (const bad of ['', 'sudo ls', 'npm ci && sudo -n true', 'echo a; su root', 'rm -rf /', 'rm -rf ~', 'rm -r -f "$HOME"', 'rm -rf /*', 'diskutil eraseDisk JHFS+ x disk2', 'dd if=/dev/zero of=/dev/disk2', 'shutdown -h now', 'csrutil disable', 'Start-Process cmd -Verb RunAs', 'echo safe\u202e; evil', 'echo a\u200bb', 'echo a\rrm -r b', 'echo \x1b[2K', 'x'.repeat(8_001)]) assert.ok(deniedCommand(bad), bad.slice(0, 40));
    for (const fine of ['npm ci && npm test', 'rm -rf ./dist node_modules', 'rm -rf build/', 'echo "pseudo"', 'swift build', 'git status', 'node summary.js']) assert.equal(deniedCommand(fine), '', fine);
  }],

  ['snapshots are exact, and refuse instead of guessing', async () => {
    const crlf = Buffer.from('one\r\ntwo\n\0\xff', 'latin1');
    const dir = folder({ 'a.txt': crlf, 'src/b.js': 'b', '.env': 'KEY=1', '.env.example': 'KEY=', 'certs/server.pem': 'x', 'node_modules/x/index.js': 'x', '.npmrc': 'token', 'empty.txt': '' });
    const shot = await captureSnapshot(dir);
    assert.deepEqual(shot.files.map((file) => file.path), ['.env.example', 'a.txt', 'empty.txt', 'src/b.js']);
    assert.ok(shot.data.get(sha256(crlf))!.equals(crlf));
    assert.deepEqual(shot.omitted.map((item) => item.path).sort(), ['.env', '.npmrc', 'certs/server.pem', 'node_modules/']);
    assert.deepEqual((await captureSnapshot(dir, { paths: ['src'] })).files.map((file) => file.path), ['src/b.js']);
    await assert.rejects(captureSnapshot(dir, { paths: ['nope'] }), code('empty'));
    await assert.rejects(captureSnapshot(path.join(dir, 'missing')), code('no_folder'));

    const script = folder({ 'run.sh': '#!/bin/sh\necho hi\n' });
    if (process.platform === 'win32') {
      await assert.rejects(captureSnapshot(script), code('mode_unknown'));
      const declared = await captureSnapshot(script, { executable: ['run.sh'] });
      assert.deepEqual([declared.files[0].exec, declared.files[0].modeFrom], [true, 'declared']);
    } else {
      fs.chmodSync(path.join(script, 'run.sh'), 0o755);
      assert.equal((await captureSnapshot(script)).files[0].exec, true);
      const copy = folder();
      const sent = await captureSnapshot(script);
      await writeFiles(copy, sent.files, sent.data);
      assert.ok(fs.statSync(path.join(copy, 'run.sh')).mode & 0o100, 'the executable bit was lost');
    }

    const outside = folder({ 'secret.txt': 'outside' });
    const linked = folder({ 'ok.txt': 'ok' });
    fs.symlinkSync(outside, path.join(linked, 'link'), 'junction');
    await assert.rejects(captureSnapshot(linked), code('link'));
  }],

  ['file lists from the other side are not trusted', async () => {
    for (const bad of ['../x', '/etc/passwd', 'C:/x', 'a\\b', 'a/../b', 'a//b', 'con', 'aux.txt', 'x.', 'x ', 'a:b', 'a\nb', '']) assert.ok(pathProblem(bad), JSON.stringify(bad));
    for (const fine of ['a.txt', 'src/deep/er/file.name.ts', '.github/workflows/x.yml', 'caf\u00e9/\u65e5\u672c.txt', 'console.log']) assert.equal(pathProblem(fine), '', fine);
    const entry = (name: string) => ({ path: name, size: 1, sha256: 'a'.repeat(64), exec: false, modeFrom: 'posix' as const });
    const limits = { files: 10, bytes: 100 };
    assert.throws(() => validateFiles([entry('A.txt'), entry('a.txt')], limits), code('name_collision'));
    assert.throws(() => validateFiles([entry('caf\u00e9'), entry('cafe\u0301')], limits), code('name_collision'));
    assert.throws(() => validateFiles([entry('a'), entry('a/b')], limits), code('name_collision'));
    assert.throws(() => validateFiles([{ ...entry('big'), size: 101 }], limits), code('too_large'));
    assert.throws(() => validateFiles([{ ...entry('neg'), size: -1 }], limits), code('bad_manifest'));
    const target = folder({ 'keep.txt': 'mine' });
    const data = Buffer.from('new');
    await assert.rejects(writeFiles(target, [{ ...entry('keep.txt'), size: 3, sha256: sha256(data) }], new Map([[sha256(data), data]])), 'an existing file was replaced');
    assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'mine');
    const changed = await collectChanges(target, []);
    assert.deepEqual(changed.changes.map((file) => [file.path, file.kind]), [['keep.txt', 'added']]);
  }],

  ['only the job\'s own processes are stopped, and doubt is never called stopped', async () => {
    const row = (pid: number, ppid: number, pgid: number, startedAt: number) => ({ pid, ppid, pgid, startedAt });
    const pick = (rows: ReturnType<typeof row>[], root: { pid: number; startedAt: number; endedAt?: number }): number[] => pickJobProcesses(rows, root, 1).sort((a, b) => a - b);
    const t = 1_000_000;
    // A child in the group whose own child moved to another group, and that one's child.
    assert.deepEqual(pick([row(50, 9, 50, t), row(51, 50, 50, t), row(52, 51, 52, t + 5), row(53, 52, 53, t + 9), row(99, 9, 99, t)], { pid: 50, startedAt: t }), [50, 51, 52, 53]);
    // The shell ended; what it left in the background keeps starting things.
    assert.deepEqual(pick([row(51, 1, 50, t), row(54, 51, 50, t + 90_000)], { pid: 50, startedAt: t, endedAt: t + 1_000 }), [51, 54]);
    // Its number now belongs to someone else's program, which has children of its own.
    const other = [row(50, 9, 50, t + 60_000), row(60, 50, 50, t + 61_000)];
    assert.deepEqual(pick(other, { pid: 50, startedAt: t }), []);
    assert.deepEqual(pick(other, { pid: 50, startedAt: t, endedAt: t + 1_000 }), []);
    // Windows keeps a dead parent's number: older processes and later strangers are not ours, a real orphan is.
    assert.deepEqual(pick([row(70, 50, 0, t - 90_000), row(71, 50, 0, t + 90_000), row(72, 50, 0, t + 500)], { pid: 50, startedAt: t, endedAt: t + 1_000 }), [72]);
    assert.equal(await stopTree({ pid: 999_999, startedAt: t }, async () => null), false, 'no process list was taken as proof');
    assert.equal(await stopTree({ pid: 999_999, startedAt: t }, async () => []), true);
  }],

  ['joining needs the owner, and both screens show one code', async () => {
    const bench = await new Bench().start();
    let shown = '';
    let asking: Array<{ name: string; expiresAt: number }> = [];
    const card0 = () => bench.cards[0];
    bench.answer = async (card) => { assert.equal(card.type, 'join'); assert.equal(bench.home.list().length, 0, 'joined before approval'); shown = card.detail; asking = bench.home.waitingJoins(); await pause(100); return true; };
    const { lines, dir } = await bench.add();
    assert.equal(asking.length, 1, 'the computer waiting for the owner was not listed');
    assert.ok(card0().title.includes(asking[0].name), 'the list and the card name different computers');
    assert.deepEqual(Object.keys(asking[0]).sort(), ['expiresAt', 'name'], 'the list carries more than a name');
    assert.deepEqual(bench.home.waitingJoins(), [], 'an answered request is still listed');
    assert.ok(lines.join('\n').includes(`Check code: ${shown}`), 'the codes differ');
    assert.ok(!fs.readFileSync(bench.options.stateFile, 'utf8').includes(bench.options.keys.privateKey));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'identity.json')).mode & 0o077, 0, 'others can read the key');

    const attempt = async (joinId: string, homeKey = bench.options.keys.publicKey): Promise<string[]> => {
      const ended: string[] = [];
      const executor = new Executor({ dir: folder(), log: () => {}, onEnd: (reason) => ended.push(reason), watchdog: { command: process.execPath, args: [] } });
      bench.executors.push(executor);
      await executor.start({ endpoint: bench.endpoint, homeKey, joinId });
      await until('the attempt to end', () => ended.length);
      return ended;
    };
    const cards = bench.cards.length;
    assert.deepEqual(await attempt('MADEUPCODE12'), ['denied']);
    assert.deepEqual(await attempt(bench.home.createJoin({ chatId: 'chat', endpoint: 'https://elsewhere.example' }).id), ['denied'], 'a code for another address worked');
    assert.deepEqual(await attempt(bench.home.createJoin({ chatId: 'chat', endpoint: bench.endpoint }).id, generateKeys().publicKey), ['refused'], 'it trusted a different Home');
    assert.equal(bench.cards.length, cards, 'a bad attempt reached the owner');
    bench.answer = () => false;
    const declined = bench.home.createJoin({ chatId: 'chat', endpoint: bench.endpoint });
    assert.deepEqual(await attempt(declined.id), ['denied']);
    bench.answer = () => true;
    assert.deepEqual(await attempt(declined.id), ['denied'], 'a declined code worked again');
    const late = bench.home.createJoin({ chatId: 'chat', endpoint: bench.endpoint });
    bench.answer = async () => { late.expiresAt = Date.now() - 1; return true; };
    assert.deepEqual(await attempt(late.id), ['denied'], 'a yes after the code expired still joined it');
    assert.equal(bench.home.list().length, 1);
    await bench.stop();
  }],

  ['an approved job runs elsewhere and its results come back', async () => {
    const bench = await new Bench().start();
    const { dir } = await bench.add();
    process.env.PROM_TEST_API_KEY = 'must-not-travel';
    const source = folder({ 'in.txt': 'hello\r\n', 'gone.txt': 'x', 'job.js': `const fs=require('fs');console.log('KEY='+(process.env.PROM_TEST_API_KEY||'none'));console.error('to stderr');fs.appendFileSync('in.txt','more');fs.writeFileSync('new/../made.txt','made');fs.writeFileSync('.env','S=1');fs.unlinkSync('gone.txt');console.log(process.cwd());` });
    fs.mkdirSync(path.join(source, 'new')); fs.writeFileSync(path.join(source, 'new', 'k.txt'), 'k');
    const job = await bench.home.wait((await bench.run(`${node} job.js`, { folder: source, purpose: 'Check it', sourceLabel: 'demo' })).id, SLOW);
    delete process.env.PROM_TEST_API_KEY;
    assert.equal(job.state, 'finished', JSON.stringify(job));
    assert.deepEqual([job.receipt!.state, job.receipt!.exitCode, job.receipt!.stopConfirmed], ['succeeded', 0, true]);
    const log = fs.readFileSync(path.join(job.resultDir!, 'output.log'), 'utf8');
    assert.match(log, /KEY=none/, 'an environment value reached the job');
    assert.match(log, /to stderr/);
    assert.ok(log.includes(path.join('jobs', job.id, 'work')), 'it did not run in its own folder');
    assert.deepEqual(job.receipt!.changes.map((file) => [file.path, file.kind]), [['in.txt', 'modified'], ['made.txt', 'added']]);
    assert.deepEqual(job.receipt!.deleted, ['gone.txt']);
    assert.deepEqual(job.receipt!.notReturned, [{ path: '.env', reason: 'may hold secrets' }]);
    assert.equal(fs.readFileSync(path.join(job.resultDir!, 'files', 'in.txt'), 'utf8'), 'hello\r\nmore');
    assert.equal(fs.readFileSync(path.join(source, 'in.txt'), 'utf8'), 'hello\r\n', 'the original changed');
    assert.ok(fs.existsSync(path.join(source, 'gone.txt')));
    const card = bench.cards.at(-1)!;
    assert.deepEqual([card.type, card.detail, card.summary], ['chat', `${node} job.js`, 'Check it']);
    assert.deepEqual([card.title, card.note], ['Let this chat use Mac?', 'For 8 hours, with your full access there']);
    assert.match(card.facts[0], /^Covers: More commands on Mac and files sent there, without asking again/);
    assert.match(card.facts.join(' '), new RegExp(`4 files.*demo.*10 minutes.*${job.deviceId}.*${job.inputDigest.slice(0, 16)}`));
    assert.deepEqual(card.files, ['gone.txt', 'in.txt', 'job.js', 'new/k.txt']);
    const twin = await bench.home.wait((await bench.run('echo other', { folder: source })).id, SLOW);
    assert.equal(twin.inputDigest, job.inputDigest, 'the same files have different fingerprints');
    assert.notEqual(twin.digest, job.digest);
    bench.home.list()[0].descriptor.tools.node = '0.0.0';
    assert.notEqual(job.ranOn.tools.node, '0.0.0', 'an old result changed with the computer');
    await until('the job folder to be removed', () => !fs.existsSync(path.join(dir, 'jobs', job.id)));

    // What is too big to come back says how big it is and how much can.
    const big = folder({ 'big.js': "const fs=require('fs');fs.writeFileSync('a.bin',Buffer.alloc(17*1048576));fs.writeFileSync('b.bin',Buffer.alloc(9*1048576));fs.writeFileSync('c.bin',Buffer.alloc(8*1048576));" });
    const heavy = await bench.home.wait((await bench.run(`${node} big.js`, { folder: big })).id, SLOW);
    const most = 'at most 200 files and 16 MB come back from one job';
    assert.deepEqual([heavy.receipt!.changes.map((file) => file.path), heavy.receipt!.notReturned], [['b.bin'], [{ path: 'a.bin', reason: `17 MB, and ${most}` }, { path: 'c.bin', reason: `the others came first, and ${most}` }]]);

    const failed = await bench.home.wait((await bench.run(`${node} -e "process.exit(3)"`)).id, SLOW);
    assert.deepEqual([failed.receipt!.state, failed.receipt!.exitCode], ['failed', 3]);
    const slow = await bench.home.wait((await bench.run(`${node} -e "setInterval(()=>{},1000)"`, { maxMinutes: 0.02, chatId: 'slow' })).id, SLOW);
    assert.equal(slow.receipt!.state, 'timed_out');
    assert.ok(bench.cards.at(-1)!.facts.includes('This command: Sends no files and stops after 1.2 seconds'), bench.cards.at(-1)!.facts.join(' '));

    // The other computer cannot write its record: refused, nothing run, and free again afterwards.
    const ledger = path.join(dir, 'ledger');
    fs.renameSync(ledger, `${ledger}.away`);
    fs.writeFileSync(ledger, 'not a folder');
    assert.match((await bench.home.wait((await bench.run('echo no')).id, SLOW)).notRun!, /refused/);
    fs.rmSync(ledger);
    fs.renameSync(`${ledger}.away`, ledger);
    assert.equal((await bench.home.wait((await bench.run('echo ok')).id, SLOW)).receipt!.state, 'succeeded', 'it stayed busy');
    await bench.stop();
  }],

  ['nothing runs without a yes, on the wrong computer, or on this one instead', async () => {
    const bench = await new Bench().start();
    const mark = path.join(root, 'must-not-exist');
    const write = `${node} -e "require('fs').writeFileSync('${mark.replace(/\\/g, '/')}','x')"`;
    await assert.rejects(bench.run(write), code('not_found'));
    const { executor } = await bench.add();
    bench.answer = () => false;
    const declined = await bench.run(write);
    assert.deepEqual([declined.state, declined.receipt, /not approved/.test(declined.notRun!)], ['finished', undefined, true]);
    await assert.rejects(bench.home.submit({ chatId: 'chat', computer: '', command: write }), code('no_target'));
    await assert.rejects(bench.home.submit({ chatId: 'chat', computer: 'Macbook', command: write }), code('not_found'));
    await assert.rejects(bench.run('sudo ls'), code('not_allowed'));
    await assert.rejects(bench.run(write, { maxMinutes: 241 }), code('bad_limit'));

    // Goes away while the card is open: the yes no longer applies.
    bench.answer = async () => { await executor.close(); await until('offline', () => !bench.online); return true; };
    const late = await bench.run(write);
    assert.match(late.notRun!, /offline/);
    const cards = bench.cards.length;
    await assert.rejects(bench.run(write), code('offline'));
    assert.equal(bench.cards.length, cards, 'the owner was asked about an offline computer');
    const abort = new AbortController();
    bench.answer = () => true;
    await bench.add('Second');
    bench.answer = () => new Promise(() => {});
    const waiting = bench.home.submit({ chatId: 'chat', computer: 'Second', command: write, signal: abort.signal });
    await until('the card', () => bench.cards.at(-1)?.type === 'chat' && bench.cards.length === cards + 2);
    abort.abort();
    assert.match((await waiting).notRun!, /Cancelled/);
    assert.ok(!fs.existsSync(mark), 'a job ran');
    await bench.stop();
  }],

  ['one yes covers one chat on one computer, for 8 hours or until it is ended', async () => {
    const bench = await new Bench().start();
    const { executor, dir } = await bench.add();
    await bench.add('Second');
    const { id } = bench.home.find('Mac');
    const cards = (): number => bench.cards.filter((card) => card.type === 'chat').length;
    const ok = async (chatId: string, asked: number, computer = 'Mac', more = {}): Promise<void> => {
      const before = cards();
      const job = await bench.home.wait((await bench.run('echo ok', { chatId, computer, ...more })).id, SLOW);
      assert.deepEqual([job.state, job.receipt?.state, cards() - before], ['finished', 'succeeded', asked], `${chatId} on ${computer}`);
    };
    await ok('a', 1);
    await ok('a', 0);
    await ok('b', 1);
    await ok('a', 1, 'Second');
    assert.ok(bench.home.accessLeft('a', id) > ACCESS_MS - 600_000);
    assert.equal(bench.home.accessLeft('c', id), 0);

    // A no gives nothing, and does not take away what another chat has.
    bench.answer = () => false;
    assert.match((await bench.run('echo no', { chatId: 'c' })).notRun!, /not approved/);
    assert.equal(bench.home.accessLeft('c', id), 0);
    await ok('a', 0);
    bench.answer = () => true;

    // A job must end within the time that is left. A changed clock or sleep never adds time.
    const access = (bench.home as any).access.get(JSON.stringify(['a', id]));
    access.mono -= bench.home.accessLeft('a', id) - 300_000; // Five minutes left from now, however slow this machine is.
    access.wall += 10 * ACCESS_MS;
    await ok('a', 0, 'Mac', { maxMinutes: 1 });
    await ok('a', 1, 'Mac', { maxMinutes: 10 });
    const over = (bench.home as any).access.get(JSON.stringify(['a', id]));
    over.wall -= ACCESS_MS;
    assert.equal(bench.home.accessLeft('a', id), 0);
    over.wall += ACCESS_MS;
    assert.equal(bench.home.accessLeft('a', id), 0, 'a changed clock brought it back');
    await ok('a', 1);

    // Ending it stops what that chat is running there, and leaves other chats alone.
    const long = await bench.run(`${node} -e "setInterval(()=>{},1000)"`, { chatId: 'a' });
    assert.equal((await bench.home.endAccess('b', 'Mac')).stopping, null);
    assert.equal(long.stopRequested, undefined, 'another chat stopped it');
    const ended = await bench.home.endAccess('a', 'Mac');
    assert.deepEqual([ended.had, ended.stopping?.id], [true, long.id]);
    assert.equal((await bench.home.wait(long.id, SLOW)).receipt!.state, 'cancelled');
    await ok('a', 1);

    // Ending it also wins against jobs still being prepared, being saved or waiting for a yes.
    const preparing = bench.run('echo no', { chatId: 'late', folder: folder({ 'x.txt': 'x' }) });
    const refused = assert.rejects(preparing, code('ended'));
    await bench.home.endAccess('late', 'Mac');
    await refused;
    const home = bench.home as any;
    const save = home.save;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    home.save = () => { home.save = save; return gate.then(() => save.call(home)); };
    const saving = bench.run('echo no', { chatId: 'late' });
    await bench.home.endAccess('late', 'Mac');
    release();
    const asked = cards();
    assert.match((await saving).notRun!, /Cancelled/);
    assert.equal(cards(), asked, 'it still asked');
    const answers: Array<(yes: boolean) => void> = [];
    bench.answer = () => new Promise((resolve) => { answers.push(resolve); });
    const waiting = [bench.run('echo no', { chatId: 'late' }), bench.run('echo no', { chatId: 'late' })];
    await until('both cards', () => answers.length === 2);
    const ending = bench.home.endAccess('late', 'Mac');
    for (const answer of answers) answer(true);
    for (const job of await Promise.all(waiting)) assert.match(job.notRun!, /Cancelled/);
    await ending;
    assert.equal(bench.home.accessLeft('late', id), 0);
    bench.answer = () => true;
    await ok('late', 1);

    // The same program reconnecting after a short drop is still the computer that was approved.
    bench.answer = async () => {
      bench.cut();
      await until('the drop', () => !bench.home.list().find((device) => device.id === id)!.online);
      await until('the reconnect', () => bench.home.list().find((device) => device.id === id)!.online);
      return true;
    };
    await ok('dropped', 1);
    bench.answer = () => true;

    // Closing the program there ends it, and so does restarting Home. Nothing on disk can bring it back.
    await executor.close();
    const again = new Executor({ dir, log: () => {}, renewMs: 300, watchdog: { command: process.execPath, args: [...process.execArgv, cli, '__watchdog'] } });
    bench.executors.push(again);
    await until('offline', () => !bench.home.list().find((device) => device.id === id)!.online);
    await again.start();
    await until('online again', () => bench.home.list().find((device) => device.id === id)!.online);
    await ok('a', 1);
    await bench.restartHome();
    await until('online after the restart', () => bench.home.list().find((device) => device.id === id)!.online);
    await ok('a', 1);
    assert.ok(!('access' in JSON.parse(fs.readFileSync(bench.options.stateFile, 'utf8'))));
    await bench.home.remove('Mac');
    assert.equal(bench.home.accessLeft('a', id), 0);
    await bench.stop();

    // When the time is up, a job that is still running is stopped.
    const brief = await new Bench({ accessMs: 10_000 }).start();
    await brief.add();
    const overrun = await brief.home.wait((await brief.run(`${node} -e "setInterval(()=>{},1000)"`)).id, SLOW);
    assert.deepEqual([overrun.state, overrun.receipt!.state], ['finished', 'cancelled']);
    assert.equal(brief.home.accessLeft('chat', overrun.deviceId), 0);
    // Also when something else notices it before the timer does, as after this computer slept.
    const slept = await brief.run(`${node} -e "setInterval(()=>{},1000)"`);
    await until('it to run', () => slept.state === 'running');
    (brief.home as any).access.get(JSON.stringify(['chat', slept.deviceId])).wall -= 60_000;
    assert.equal(brief.home.accessLeft('chat', slept.deviceId), 0);
    assert.equal(slept.stopRequested, true, 'its time ran out and it goes on');
    assert.equal((await brief.home.wait(slept.id, SLOW)).receipt?.state, 'cancelled');
    await brief.stop();
  }],

  ['stopping a job ends everything it started', async () => {
    const bench = await new Bench().start();
    await bench.add();
    const file = path.join(root, 'ticks-cancel');
    const job = await bench.run(`${node} parent.js`, { folder: folder(ticker(file)) });
    await until('the grandchild', () => size(file) > 2);
    await assert.rejects(bench.run('echo second'), code('busy'));
    const requested = await bench.home.cancel(job.id);
    assert.equal(requested.state, 'stopping', 'it claimed to be stopped before the computer confirmed');
    const done = await bench.home.wait(job.id, SLOW);
    assert.deepEqual([done.state, done.receipt!.state, done.receipt!.stopConfirmed], ['finished', 'cancelled', true]);
    await assertStopped(file);
    const next = await bench.home.wait((await bench.run('echo again')).id, SLOW);
    assert.equal(next.receipt!.state, 'succeeded');

    // Cancelled right after the yes, before the job has left.
    const mark = path.join(root, 'cancelled-in-time');
    const seen = new Set((JSON.parse(fs.readFileSync(bench.options.stateFile, 'utf8')).jobs as Job[]).map((item) => item.id));
    bench.answer = () => { setImmediate(() => { for (const item of (bench.home as any).jobs.values()) if (!seen.has(item.id)) void bench.home.cancel(item.id); }); return true; };
    const early = await bench.home.wait((await bench.run(`${node} -e "setTimeout(()=>require('fs').writeFileSync('${mark.replace(/\\/g, '/')}','x'),1500)"`, { chatId: 'early' })).id, SLOW);
    assert.ok(early.notRun || early.receipt!.state === 'cancelled', JSON.stringify(early));
    await pause(1_800);
    assert.ok(!fs.existsSync(mark), 'a cancelled job kept running');

    // A failed save after the yes must not send the job or leave the computer stuck.
    bench.answer = () => { const home = bench.home as any; const save = home.save; home.save = () => { home.save = save; return Promise.reject(new Error('disk full')); }; return true; };
    assert.match((await bench.run('echo no', { chatId: 'full disk' })).notRun!, /disk full/);
    bench.answer = () => true;
    assert.equal((await bench.home.wait((await bench.run('echo ok')).id, SLOW)).receipt!.state, 'succeeded');
    await bench.stop();
  }],

  ['a short drop is survived; a long one stops the job and blocks new ones until it is explained', async () => {
    const bench = await new Bench({ graceMs: 1_500, awayMs: 3_000 }).start();
    await bench.add('Mac', { leaseMs: 3_000 });
    const short = await bench.run(`${node} -e "setTimeout(()=>console.log('survived'),2500)"`);
    await until('running', () => short.state === 'running');
    await pause(300);
    bench.cut();
    await until('the end', () => short.state === 'finished');
    assert.equal(short.receipt!.state, 'succeeded');

    const file = path.join(root, 'ticks-lease');
    await until('online', () => bench.online);
    const job = await bench.run(`${node} parent.js`, { folder: folder(ticker(file)) });
    await until('the grandchild', () => size(file) > 2);
    bench.offline(true);
    await until('unknown', () => job.state === 'unknown');
    assert.equal(job.receipt, undefined);
    await assert.rejects(bench.run('echo no'), code('outcome_pending'));
    await until('the job to stop by itself', async () => { const before = size(file); await pause(400); return size(file) === before; });
    bench.offline(false);
    await until('the report', () => job.state === 'finished');
    assert.deepEqual([job.receipt!.state, job.receipt!.stopConfirmed], ['interrupted', true]);
    await until('online', () => bench.online);
    assert.equal((await bench.home.wait((await bench.run('echo ok')).id, SLOW)).receipt!.state, 'succeeded');
    await bench.stop();
  }],

  ['a running job outlives a long drop, shows what it printed meanwhile, and still takes a stop', async () => {
    const bench = await new Bench({ awayMs: 600_000 }).start();
    const { executor } = await bench.add('Mac', { leaseMs: 1_500 });
    const job = await bench.run(`${node} -e "let i=0;setInterval(()=>console.log('line '+(i++)+';'),100)"`);
    const lines = (home = bench.home): number[] => [...home.liveOutput(job.id).matchAll(/line (\d+);/g)].map((found) => Number(found[1]));
    const whole = (home = bench.home): void => { const seen = lines(home); assert.deepEqual(seen, seen.map((_, i) => seen[0] + i), 'output was lost or came twice'); };
    await until('its first lines', () => lines().length > 3);
    bench.offline(true);
    await until('its ending to be unknown', () => job.state === 'unknown');
    await assert.rejects(bench.run('echo no'), code('outcome_pending'));
    await pause(2_500);
    assert.equal((executor as any).jobs.size, 1, 'it was stopped with the lease');
    const before = lines().length;
    bench.offline(false);
    await until('it to run again', () => job.state === 'running');
    await until('what it printed meanwhile', () => lines().length > before + 25);
    whole();
    assert.equal(lines()[0], 0);

    // A restarted Home finds the job, and shows what it prints from there on.
    await bench.restartHome();
    const again = bench.home.job(job.id)!;
    await until('the new Home to see it', () => again.state === 'running' && lines().length > 5);
    whole();
    assert.deepEqual(bench.home.list()[0].outOfReach, []);

    // Told to stop while nobody can reach it: it hears that first when it is back, and does not go on.
    bench.offline(true);
    await until('unknown again', () => again.state === 'unknown');
    assert.equal((await bench.home.cancel(job.id)).stopRequested, true);
    assert.equal(again.state, 'unknown', 'it claimed to be stopped');
    assert.deepEqual(bench.home.list()[0].outOfReach.map((item) => [item.id, item.stopRequested]), [[job.id, true]]);
    assert.equal(JSON.parse(fs.readFileSync(bench.options.stateFile, 'utf8')).jobs.find((item: Job) => item.id === job.id).stopRequested, true, 'a restart would forget the stop');
    bench.offline(false);
    await until('the stop', () => again.receipt);
    assert.deepEqual([again.state, again.receipt!.state, again.receipt!.stopConfirmed], ['finished', 'cancelled', true]);
    await bench.stop();
  }],

  ['multipart sends cannot fill an invisible transport queue ahead of renewals', async () => {
    const { EventEmitter } = await import('node:events');
    const frames: string[] = [];
    const probes: Buffer[] = [];
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1, readyState: 1, bufferedAmount: 0,
      send: (text: string) => frames.push(JSON.parse(text).t), ping: (tag: Buffer) => probes.push(tag),
    });
    const requests = new Requests({ ws: ws as unknown as WebSocket, connectionId: 'c', device: { id: 'd', key: '', name: 'Mac', platform: 'darwin' }, instanceId: 'i', epoch: 1, homePrivateKey: generateKeys().privateKey });
    const sending = (requests as any).sendParts(['first', 'second']);
    await pause(0);
    ws.emit('pong', Buffer.from('unrelated'));
    await pause(0);
    assert.deepEqual(frames, ['op_part'], 'local socket acceptance is not peer drainage');
    ws.emit('pong', probes[0]);
    await pause(0);
    assert.equal(frames.length, 2);
    ws.readyState = 3;
    ws.emit('close');
    await assert.rejects(sending);
    assert.equal(ws.listenerCount('pong') + ws.listenerCount('close'), 0);
    requests.close();
  }],

  ['a large file on a slow line goes both ways without losing the connection', async () => {
    const bench = await new Bench().start();
    const { lines } = await bench.add('Mac', { leaseMs: 3_000 });
    const there = fs.realpathSync(folder({ 'small.txt': 'small' }));
    const data = crypto.randomBytes(8 * 1024 * 1024);
    fs.writeFileSync(path.join(there, 'large.bin'), data);
    const place = (action: string, args: object, signal?: AbortSignal): Promise<any> => bench.home.inPlace({ caller: { kind: 'chat', chatId: 'chat' } as any, computer: 'Mac', folder: there, kind: 'file', params: { do: action, args }, what: action, signal });
    await place('exists', { path: 'small.txt' });
    bench.speed = 2 * 1024 * 1024;
    const meanwhile = async (long: Promise<any>): Promise<any> => {
      let over = false;
      const done = long.finally(() => { over = true; });
      done.catch(() => {});
      await pause(1_000);
      assert.match((await place('read', { path: 'small.txt' })).text, /small/);
      assert.equal(over, false, 'a short request waited for a large file');
      return done;
    };
    assert.equal(sha256(Buffer.from((await meanwhile(place('get', { path: 'large.bin' }))).data, 'base64')), sha256(data));
    await meanwhile(place('put', { path: 'back.bin', data: data.toString('base64') }));
    assert.equal(sha256(fs.readFileSync(path.join(there, 'back.bin'))), sha256(data));
    // Stopped while it is on its way: it is not carried out, and the next one is.
    const stop = new AbortController();
    const stopped = place('put', { path: 'stopped.bin', data: data.toString('base64') }, stop.signal);
    stopped.catch(() => {});
    await pause(1_500);
    stop.abort(new Error('stopped'));
    await assert.rejects(stopped);
    bench.speed = 0;
    await place('put', { path: 'next.bin', data: data.toString('base64') });
    assert.deepEqual(fs.readdirSync(there).sort(), ['back.bin', 'large.bin', 'next.bin', 'small.txt']);
    assert.equal((bench.executors[0] as any).parts.held.size, 0, 'parts of a stopped request were kept');
    assert.ok(!lines.some((line) => /Disconnected/.test(line)), 'the connection dropped');
    await bench.stop();
  }],

  ['an answer that stops halfway is forgotten, and one that keeps coming holds up the others', async () => {
    const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} } as any;
    const requests = new Requests({ ws, connectionId: 'c', device: { id: 'd', key: '', name: 'Mac', platform: 'darwin' }, instanceId: 'i', epoch: 1, homePrivateKey: generateKeys().privateKey });
    const part = (seq: number): Promise<void> => requests.answer({ t: 'op_part', seq, body: 'zx' });
    for (let seq = 1; seq <= 20; seq += 1) {
      const late = requests.ask('x', {}, { timeoutMs: 20 });
      await pause(0);
      await part(seq);
      await assert.rejects(late, code('no_answer'));
      await part(seq);
    }
    assert.equal((requests as any).parts.held.size, 0, 'parts of answers nobody waits for were kept');
    let over = 0;
    for (const asked of [requests.ask('long', {}, { timeoutMs: 400 }), requests.ask('behind it', {}, { timeoutMs: 400 })]) asked.catch(() => { over += 1; });
    for (let i = 0; i < 12; i += 1) { await pause(100); await part(21); }
    assert.equal(over, 0, 'one was given up while the line was busy');
    await until('both to be given up once nothing comes', () => over === 2);
    requests.close();
  }],

  ['nothing starts without contact, and time that ran out is not given back', async () => {
    const bench = await new Bench({ awayMs: 4_000 }).start();
    await bench.add('Mac', { leaseMs: 1_500 });
    const executor = bench.executors[0] as any;
    const mark = path.join(root, 'started-late');
    // Getting the files ready takes longer than the lease.
    const record = executor.record.bind(executor);
    let held = false;
    executor.record = async (entry: any) => { if (entry.state === 'running') { held = true; bench.offline(true); await until('the lease to run out', () => executor.leaseExpired()); } return record(entry); };
    const late = await bench.run(`${node} -e "require('fs').writeFileSync('${mark.replace(/\\/g, '/')}','x')"`);
    await until('it to give up', () => held && executor.jobs.size === 0);
    executor.record = record;
    bench.offline(false);
    await until('its report', () => late.receipt || late.notRun);
    assert.deepEqual([late.receipt?.state, fs.existsSync(mark)], ['refused', false]);

    // Asleep for too long: the first message after waking must not hide it.
    await until('online', () => bench.online);
    const asleep = await bench.run(`${node} -e "setInterval(()=>{},1000)"`);
    await until('it to run', () => asleep.state === 'running' && [...executor.jobs.values()][0]?.child);
    executor.checkLease = ((check) => function (this: any) { return check.call(this); })(executor.checkLease);
    executor.lease = { mono: executor.lease.mono, wall: Date.now() - 60_000 };
    executor.renewals.set(-1, { mono: 0, wall: Date.now() });
    executor.handle({ t: 'lease', seq: -1, epoch: executor.epoch });
    assert.equal((await bench.home.wait(asleep.id, SLOW)).receipt?.state, 'interrupted');
    await bench.stop();
  }],

  ['live output: pieces fit together, and long output keeps its start and end', () => {
    const live = new LiveOutput(10);
    live.add('abc');
    assert.deepEqual(live.next(2), { text: 'ab', end: 2 });
    assert.deepEqual(live.next(9), { text: 'c', end: 3 });
    assert.equal(live.next(9), null);
    live.again();
    assert.deepEqual(live.next(9), { text: 'abc', end: 3 });
    live.add('0123456789ABCDEFGHIJ');
    assert.deepEqual(live.next(99), { text: 'ABCDEFGHIJ', end: 23 }, 'it kept more than it should, or lost count');
    const seen = new SeenOutput(400_000);
    assert.equal(seen.add('abcde', 5), 'abcde');
    assert.equal(seen.add('cdefg', 7), 'fg', 'a repeated part was taken again');
    assert.equal(seen.add('abc', 3), '');
    assert.equal(seen.add('xyz', 12), 'xyz');
    assert.match(seen.text(), /^abcdefg\n\[\.\.\. 2 characters not shown here.*\]\nxyz$/);
    assert.match(seen.text(7), /^\n\[\.\.\. 2 characters.*\]\nxyz$/, 'a gap moved what came after it');
    assert.equal(seen.text(9), 'xyz');
    assert.equal(seen.text(10), 'yz');
    assert.equal(seen.add('old program'), 'old program');
    for (let i = 0; i < 60; i += 1) seen.add(`${i}:`.padEnd(50_000, '.'));
    const text = seen.text();
    assert.ok(text.length < 600_000 && text.startsWith('abcdefg') && /\n59:\.+$|59:\.+$/.test(text), 'the start or the end is gone');
    assert.equal(text.split('characters not shown').length, 3, 'one gap for each hole');
  }],

  ['a chat can type into its own running job, and nobody else can', async () => {
    const bench = await new Bench().start();
    await bench.add();
    const chat = { kind: 'chat' as const, id: 'chat', chatId: 'chat', label: 'this chat' };
    const source = folder({ 'ask.js': "const r=require('readline').createInterface({input:process.stdin});console.log('Name?');r.on('line',(l)=>console.log('Hello '+l));r.on('close',()=>{console.log('bye');process.exit(0)});" });
    const job = await bench.run(`${node} ask.js`, { folder: source, interactive: true });
    await bench.home.settledStart(job.id, SLOW);
    assert.match(bench.home.liveOutput(job.id), /Name\?/);
    const { from } = await bench.home.sendInput({ caller: chat, jobId: job.id, text: 'Ra\u00fal \u2713\n' });
    assert.equal((await bench.home.settledOutput(job.id, from, SLOW)).text.trim(), 'Hello Ra\u00fal \u2713');
    await assert.rejects(bench.home.sendInput({ caller: { ...chat, id: 'other', chatId: 'other' }, jobId: job.id, text: 'x\n' }), code('not_yours'));
    await assert.rejects(bench.home.sendInput({ caller: { ...chat, kind: 'schedule' }, jobId: job.id, text: 'x\n' }), code('not_yours'));
    await assert.rejects(bench.home.sendInput({ caller: chat, jobId: job.id, text: 'sudo ls\n' }), code('not_allowed'));
    await assert.rejects(bench.home.sendInput({ caller: chat, jobId: job.id, text: '' }), code('no_input'));
    await bench.home.sendInput({ caller: chat, jobId: job.id, text: '', end: true });
    const done = await bench.home.wait(job.id, SLOW);
    assert.deepEqual([done.receipt?.state, /bye/.test(fs.readFileSync(path.join(done.resultDir!, 'output.log'), 'utf8'))], ['succeeded', true]);
    await assert.rejects(bench.home.sendInput({ caller: chat, jobId: job.id, text: 'x\n' }), code('not_running'));

    const plain = await bench.run(`${node} -e "setInterval(()=>{},1000)"`);
    await until('it to run', () => plain.state === 'running');
    await assert.rejects(bench.home.sendInput({ caller: chat, jobId: plain.id, text: 'x\n' }), code('not_interactive'));
    await bench.home.cancel(plain.id);
    await bench.home.wait(plain.id, SLOW);
    await assert.rejects(bench.run('echo no', { interactive: true, caller: { kind: 'schedule', id: 's', chatId: 'chat', label: 'a schedule' } }), code('main_chat_only'));

    // What was typed is checked over there too.
    const direct = await bench.run(`${node} ask.js`, { folder: source, interactive: true });
    await bench.home.settledStart(direct.id, SLOW);
    const link = (bench.home as any).connections.values().next().value;
    await assert.rejects(link.requests.ask('job.input', { jobId: direct.id, text: 'sudo ls\n' }), code('not_allowed'));
    // A later yes is for later work. It never opens a job from before again.
    await bench.restartHome();
    await until('the job to be seen again', () => bench.home.job(direct.id)?.state === 'running');
    await assert.rejects(bench.home.sendInput({ caller: chat, jobId: direct.id, text: 'x\n' }), code('ended'));
    assert.equal((await bench.home.wait((await bench.run('echo ok', { light: true })).id, SLOW)).receipt?.state, 'succeeded');
    await assert.rejects(bench.home.sendInput({ caller: chat, jobId: direct.id, text: 'x\n' }), code('ended'));
    await bench.home.cancel(direct.id);
    await bench.home.wait(direct.id, SLOW);

    const open = await bench.run(`${node} ask.js`, { folder: source, interactive: true });
    await until('it to run', () => open.state === 'running');
    await bench.home.endAccess('chat', 'Mac');
    await assert.rejects(bench.home.sendInput({ caller: chat, jobId: open.id, text: 'x\n' }), 'it typed after the chat stopped using that computer');
    await bench.stop();
  }],

  ['a result that cannot be saved there still says how the job ended', async () => {
    const bench = await new Bench().start();
    const { dir } = await bench.add();
    const job = await bench.run(`${node} -e "console.log('printed');setTimeout(()=>{},1500)"`);
    await until('it to run', () => job.state === 'running');
    // Stands in for a full disk: the folder for results cannot be made.
    fs.writeFileSync(path.join(dir, 'jobs', job.id, 'out'), 'in the way');
    const done = await bench.home.wait(job.id, 30_000);
    assert.deepEqual([done.state, done.receipt?.state, done.receipt?.log], ['finished', 'succeeded', null], JSON.stringify(done.receipt));
    assert.ok(done.receipt!.notReturned.some((item) => item.path === 'output.log'), 'it did not say that the output is missing');
    assert.match(fs.readFileSync(path.join(done.resultDir!, 'output.log'), 'utf8'), /printed/, 'what was seen while it ran is gone');
    assert.equal(done.seenOnly, true);

    // A file that was altered or lost there after the job must not hold back the ending, or replace a result that is here already.
    const executor = bench.executors[0] as any;
    const send = executor.sendReceipt.bind(executor);
    let entry: any;
    executor.sendReceipt = async (item: any) => { entry ||= item; return entry === item ? undefined : send(item); };
    const kept = await bench.run(`${node} -e "require('fs').writeFileSync('a.txt','one');require('fs').writeFileSync('b.txt','two')"`);
    await until('its end there', () => entry);
    const out = path.join(dir, 'jobs', kept.id, 'out');
    const one = fs.readdirSync(out).find((name) => name === sha256('one'))!;
    fs.writeFileSync(path.join(out, one), 'eno');
    await send(entry);
    const seen = await bench.home.wait(kept.id, SLOW);
    assert.deepEqual([seen.receipt?.changes.map((file) => file.path), seen.receipt?.notReturned.map((file) => file.path)], [['b.txt'], ['a.txt']]);
    executor.sendReceipt = send;

    // The same result again, as a restarted Home gets it. The folder stays and only what it really holds is added; how it ended is what was signed.
    const home = bench.home as any;
    const twice = await bench.home.wait((await bench.run(`${node} -e "require('fs').writeFileSync('c.txt','three')"`)).id, SLOW);
    const folderOf = twice.resultDir!;
    fs.writeFileSync(path.join(folderOf, 'files', 'mine.txt'), 'mine');
    const saved = JSON.parse(fs.readFileSync(path.join(folderOf, 'receipt.json'), 'utf8'));
    fs.writeFileSync(path.join(folderOf, 'receipt.json'), JSON.stringify({ ...saved, seenOnly: true, receipt: { ...saved.receipt, stopConfirmed: true, state: 'succeeded', changes: [...saved.receipt.changes, { ...saved.receipt.changes[0], path: 'invented.txt' }] } }));
    const signed = { ...twice.receipt!, state: 'interrupted' as const, stopConfirmed: false, log: null, changes: [], notReturned: [{ path: 'c.txt', reason: 'could not be read there' }] };
    Object.assign(twice, { receipt: undefined, resultDir: undefined, state: 'running' });
    home.live.set(twice.id, { data: new Map(), seen: new SeenOutput(1_000) });
    await home.complete({ ws: { readyState: 3 }, incoming: { receipt: signed, blobs: { done: new Map() } }, device: bench.home.list()[0] });
    assert.deepEqual([twice.state, twice.receipt!.state, twice.receipt!.stopConfirmed], ['unknown', 'interrupted', false], 'a file in the workspace changed how it ended');
    assert.deepEqual([twice.receipt!.changes.map((file) => file.path), twice.receipt!.notReturned, twice.seenOnly], [['c.txt'], [], true]);
    assert.equal(fs.readFileSync(path.join(folderOf, 'files', 'mine.txt'), 'utf8'), 'mine');
    // Whole this time, but one file here was changed and the log is gone: the change stays and is named, the log is put back.
    const again = async (receipt: any, blobs: Buffer[]): Promise<void> => {
      Object.assign(twice, { receipt: undefined, resultDir: undefined, state: 'running' });
      await home.complete({ ws: { readyState: 3 }, incoming: { receipt, blobs: { done: new Map(blobs.map((bytes) => [sha256(bytes), bytes])) } }, device: bench.home.list()[0] });
    };
    const logged = Buffer.from('printed\n');
    const whole = { ...signed, state: 'succeeded' as const, stopConfirmed: true, notReturned: [], log: { sha256: sha256(logged), size: logged.length, truncated: false }, changes: saved.receipt.changes };
    fs.writeFileSync(path.join(folderOf, 'files', 'c.txt'), 'edited');
    fs.rmSync(path.join(folderOf, 'output.log'), { force: true });
    await again(whole, [logged, Buffer.from('three')]);
    assert.deepEqual([twice.receipt!.changes, twice.receipt!.notReturned.map((file) => file.path)], [[], ['c.txt']]);
    assert.deepEqual([fs.readFileSync(path.join(folderOf, 'files', 'c.txt'), 'utf8'), fs.readFileSync(path.join(folderOf, 'output.log'), 'utf8')], ['edited', 'printed\n']);
    // A log that is held open and cannot be moved stays as it is, and is not called ours.
    fs.writeFileSync(path.join(folderOf, 'output.log'), 'my notes');
    const record = path.join(folderOf, 'receipt.json');
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), seenOnly: true }));
    const move = fs.promises.rename;
    (fs.promises as any).rename = async (from: string, to: string) => { if (/output\.log$/.test(from) || from === folderOf) throw Object.assign(new Error('in use'), { code: 'EPERM' }); return move(from, to); };
    await again(whole, [logged, Buffer.from('three')]);
    assert.deepEqual([fs.readFileSync(path.join(folderOf, 'output.log'), 'utf8'), twice.receipt!.log, twice.receipt!.notReturned.map((file) => file.path)], ['my notes', null, ['c.txt', 'output.log']]);
    assert.equal(twice.seenOnly, undefined, 'someone else\'s file was shown as its output');
    fs.writeFileSync(path.join(folderOf, 'receipt.json'), '{ cut');
    await again(whole, [logged, Buffer.from('three')]);
    (fs.promises as any).rename = move;
    assert.notEqual(twice.resultDir, folderOf);
    assert.deepEqual([fs.readFileSync(path.join(folderOf, 'output.log'), 'utf8'), fs.readFileSync(path.join(twice.resultDir!, 'output.log'), 'utf8')], ['my notes', 'printed\n']);
    // A folder whose record cannot be read is moved aside, never deleted.
    fs.writeFileSync(path.join(folderOf, 'receipt.json'), '{ cut');
    await again(whole, [logged, Buffer.from('three')]);
    assert.equal(fs.readFileSync(path.join(folderOf, 'files', 'c.txt'), 'utf8'), 'three');
    const aside = fs.readdirSync(path.dirname(folderOf)).find((name) => name.startsWith(`${twice.id}-earlier-`))!;
    assert.equal(fs.readFileSync(path.join(path.dirname(folderOf), aside, 'files', 'mine.txt'), 'utf8'), 'mine');

    // Its result arrives while a stop is being written down: finished stays finished.
    Object.assign(twice, { receipt: undefined, resultDir: undefined, state: 'running', stopRequested: undefined });
    home.inherited.add(twice.id);
    const leave = home.leaveStop;
    home.leaveStop = async () => { await again(whole, [logged, Buffer.from('three')]); };
    await bench.home.cancel(twice.id);
    home.leaveStop = leave;
    assert.deepEqual([twice.state, twice.receipt?.state], ['finished', 'succeeded'], 'a late stop took the ending back');
    assert.equal((await bench.home.wait((await bench.run('echo ok')).id, SLOW)).receipt!.state, 'succeeded', 'that computer stayed blocked');
    await bench.stop();
  }],

  ['a crash on the other computer stops the job and is reported as unknown', async () => {
    const bench = await new Bench().start();
    const dir = folder();
    const start = (args: string[]): { child: ChildProcess; text: () => string } => {
      let text = '';
      const child = spawn(process.execPath, [...process.execArgv, cli, ...args], { env: { ...process.env, PROMETHEUS_COMPUTER_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => { text += chunk; });
      return { child, text: () => text };
    };
    const join = bench.home.createJoin({ chatId: 'chat', name: 'Mac', endpoint: bench.endpoint });
    const first = start(['join', '--home', bench.endpoint, '--key', bench.options.keys.publicKey, '--code', join.id]);
    await until('online', () => bench.online).catch((error) => { throw new Error(`${error.message}\n${first.text()}`); });
    const second = start(['run']);
    await until('the second copy to refuse', () => second.child.exitCode !== null);
    assert.match(second.text(), /already running/);

    const file = path.join(root, 'ticks-crash');
    const job = await bench.run(`${node} parent.js`, { folder: folder(ticker(file)) });
    await until('the grandchild', () => size(file) > 2);
    // The program itself, not the supervisor that starts it again.
    const answer = await new Promise<string>((resolve, reject) => {
      let text = '';
      const name = sha256(dir).slice(0, 16);
      const socket: net.Socket = net.connect(process.platform === 'win32' ? `\\\\.\\pipe\\prometheus-computer-${name}` : `/tmp/prometheus-computer-${process.getuid!()}-${name}.sock`, () => socket.write('status\n'));
      socket.on('data', (chunk: Buffer) => { text += chunk; }).on('close', () => resolve(text)).on('error', reject);
    });
    process.kill(JSON.parse(answer).pid, 'SIGKILL');
    await until('the watchdog to stop the job', async () => { const before = size(file); await pause(500); return size(file) === before; });
    await until('the report, after it started again by itself', () => job.receipt);
    assert.deepEqual([job.state, job.receipt!.state], ['unknown', 'unknown'], 'an unknown ending was reported as known');
    await until('online', () => bench.online);
    await assert.rejects(bench.run('echo no'), code('outcome_pending'));
    bench.answer = () => false;
    assert.equal(await bench.home.clear(job.id, 'chat'), false);
    await assert.rejects(bench.run('echo no'), code('outcome_pending'));
    bench.answer = () => true;
    assert.equal(await bench.home.clear(job.id, 'chat'), true);
    assert.equal((await bench.home.wait((await bench.run('echo ok')).id, SLOW)).receipt!.state, 'succeeded');
    first.child.kill();
    await bench.stop();
  }],

  ['a record the other computer cannot read is unknown, not "never ran"', async () => {
    const bench = await new Bench().start();
    const { executor, dir } = await bench.add('Mac', { leaseMs: 1_500 });
    const file = path.join(root, 'ticks-unreadable');
    const job = await bench.run(`${node} parent.js`, { folder: folder(ticker(file)) });
    await until('the grandchild', () => size(file) > 2);
    bench.offline(true);
    await until('unknown', () => job.state === 'unknown');
    await executor.close();
    fs.writeFileSync(path.join(dir, 'ledger', `${job.id}.json`), '{ cut o');
    bench.offline(false);
    const lines: string[] = [];
    const again = new Executor({ dir, log: (line) => lines.push(line), renewMs: 300, watchdog: { command: process.execPath, args: [...process.execArgv, cli, '__watchdog'] } });
    bench.executors.push(again);
    await again.start();
    await until('online', () => bench.online);
    // A late confirmation for that job must not end the program.
    for (const client of bench.clients) client.send(JSON.stringify({ t: 'receipt_ack', jobId: job.id }));
    await until('the unreadable record to be noticed', () => lines.some((line) => line.includes('Could not update a job record')));
    assert.deepEqual([job.state, job.notRun], ['unknown', undefined]);
    await assert.rejects(bench.run('echo no'), code('outcome_pending'));
    await bench.stop();
  }],

  ['restarting Home keeps the truth and never keeps an approval', async () => {
    const bench = await new Bench({ graceMs: 20_000 }).start();
    await bench.add();
    const finishing = await bench.run(`${node} -e "setTimeout(()=>console.log('done'),2500)"`);
    await until('running', () => finishing.state === 'running');
    await bench.restartHome();
    const restored = bench.home.job(finishing.id)!;
    assert.equal(restored.state, 'disconnected');
    await until('the report', () => restored.receipt);
    assert.deepEqual([restored.state, restored.receipt!.state], ['finished', 'succeeded']);

    await until('online', () => bench.online);
    bench.answer = () => new Promise(() => {});
    void bench.run('echo waiting').catch(() => {});
    const waiting = await until('the request to be saved', () => JSON.parse(fs.readFileSync(bench.options.stateFile, 'utf8')).jobs.find((job: Job) => job.state === 'awaiting_approval'));
    const saved = fs.readFileSync(bench.options.stateFile);
    const cancelled = bench.home.job(waiting.id)!;
    await bench.home.close();
    await until('the old Home to finish saving', () => cancelled.state === 'finished');
    await bench.home.close();
    fs.writeFileSync(bench.options.stateFile, saved); // as if the process had died with the card open
    bench.home = new ComputerHome(bench.options);
    await bench.home.load();
    assert.match(bench.home.job(waiting.id)!.notRun!, /restarted before/);

    // A stop left for the Home that ends is kept over one more restart, also when the owner stopped waiting for that job.
    const stops = path.join(path.dirname(bench.options.stateFile), 'stops');
    const ended = bench.home.job(finishing.id)!;
    await bench.home.close();
    fs.writeFileSync(bench.options.stateFile, JSON.stringify({ v: 1, devices: JSON.parse(saved.toString()).devices, jobs: [{ ...ended, id: 'cleared', state: 'unknown', receipt: undefined, clearedAt: 5 }, { ...ended, id: 'open', state: 'unknown', receipt: undefined, clearedAt: undefined }, { ...ended, id: 'reported' }] }));
    fs.mkdirSync(stops, { recursive: true });
    for (const name of ['cleared', 'dropped', 'old', 'reported']) fs.writeFileSync(path.join(stops, name), '');
    fs.utimesSync(path.join(stops, 'old'), new Date(0), new Date(0));
    const third = new ComputerHome(bench.options);
    await third.load();
    await until('it to look', () => !fs.existsSync(path.join(stops, 'reported')));
    assert.deepEqual(fs.readdirSync(stops).sort(), ['cleared', 'dropped'], 'a stop was thrown away before anyone could act on it');
    await third.close();
    fs.writeFileSync(bench.options.stateFile, JSON.stringify({ v: 1, devices: JSON.parse(saved.toString()).devices, jobs: [ended] }));
    bench.home = new ComputerHome(bench.options);
    await bench.home.load();

    // An unknown ending survives any number of restarts and any amount of newer history.
    const done = bench.home.job(finishing.id)!;
    const many = Array.from({ length: 230 }, (_, i) => ({ ...done, id: crypto.randomUUID(), createdAt: 2_000 + i }));
    const states = [{ ...done, id: 'w', state: 'awaiting_approval', receipt: undefined, createdAt: 9_000 }, ...many, { ...done, id: 'u', state: 'unknown', receipt: undefined, createdAt: 1 }, { ...done, id: 'r', state: 'running', receipt: undefined, createdAt: 2 }];
    await bench.home.close();
    fs.writeFileSync(bench.options.stateFile, JSON.stringify({ v: 1, devices: JSON.parse(saved.toString()).devices, jobs: states }));
    for (let i = 0; i < 2; i += 1) {
      const next = new ComputerHome(bench.options);
      await next.load();
      await next.close();
      const kept = JSON.parse(fs.readFileSync(bench.options.stateFile, 'utf8')).jobs;
      assert.ok(kept.some((job: Job) => job.id === 'u' && job.state === 'unknown'), 'an unknown ending was forgotten');
      assert.ok(kept.some((job: Job) => job.id === 'r'), 'an active job was forgotten');
      assert.ok(kept.length <= 203, 'old history is never dropped');
    }

    fs.writeFileSync(bench.options.stateFile, '{ broken');
    await assert.rejects(new ComputerHome(bench.options).load(), 'an unreadable record looked like an empty one');
    fs.writeFileSync(bench.options.stateFile, saved);
    await bench.stop();
  }],

  ['a removed computer stops, forgets its key and cannot return', async () => {
    const bench = await new Bench().start();
    const { ended, dir } = await bench.add();
    const file = path.join(root, 'ticks-remove');
    const job = await bench.run(`${node} parent.js`, { folder: folder(ticker(file)) });
    await until('the grandchild', () => size(file) > 2);
    const identity = fs.readFileSync(path.join(dir, 'identity.json'));
    const removed = await bench.home.remove('mac');
    assert.equal(removed.stopping!.id, job.id);
    assert.equal(bench.home.list().length, 0);
    await assert.rejects(bench.run('echo no'), code('not_found'));
    await until('it to let go', () => ended.includes('revoked') && !fs.existsSync(path.join(dir, 'identity.json')));
    await assertStopped(file);
    assert.equal((await bench.home.wait(job.id, 10_000)).receipt!.state, 'cancelled');

    const copy = folder({ 'identity.json': identity });
    const back = new Executor({ dir: copy, log: () => {}, onEnd: (reason) => ended.push(`copy:${reason}`), watchdog: { command: process.execPath, args: [] } });
    bench.executors.push(back);
    await back.start();
    await until('the saved key to be refused', () => ended.includes('copy:revoked'));
    assert.equal(bench.home.list().length, 0);
    await bench.stop();
  }],

  ['the other computer checks every job itself', async () => {
    // A Home that holds the right key but misbehaves after the handshake.
    const keys = generateKeys();
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => server.once('listening', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const heard: any[] = [];
    let peer!: WebSocket;
    let transcript!: Transcript;
    let instanceId = '';
    server.on('connection', (ws) => {
      peer = ws;
      ws.on('message', (raw, binary) => {
        if (binary) return;
        const message = JSON.parse(String(raw));
        if (message.t === 'hello') {
          instanceId = message.descriptor.instanceId;
          transcript = { protocol: PROTOCOL, connectionId: 'conn-1', endpoint, homeKey: keys.publicKey, deviceKey: message.deviceKey, deviceNonce: message.deviceNonce, homeNonce: nonce(), joinId: message.joinId };
          ws.send(JSON.stringify({ t: 'challenge', protocol: PROTOCOL, connectionId: 'conn-1', homeKey: keys.publicKey, homeNonce: transcript.homeNonce, sig: sign(keys.privateKey, 'home-hello', transcript) }));
        } else if (message.t === 'proof') { assert.ok(verify(transcript.deviceKey, 'device-hello', transcript, message.sig)); ws.send(JSON.stringify({ t: 'ready', epoch: 7, homeName: 'x' })); }
        else if (message.t === 'renew') ws.send(JSON.stringify({ t: 'lease', seq: message.seq, epoch: 7 }));
        else heard.push(message);
      });
    });
    const executor = new Executor({ dir: folder(), log: () => {}, renewMs: 200, watchdog: { command: process.execPath, args: [...process.execArgv, cli, '__watchdog'] } });
    await executor.start({ endpoint, homeKey: keys.publicKey, joinId: 'ANY' });
    await until('ready', () => executor.connected);
    await pause(300);
    const deviceId = deviceIdFor(transcript.deviceKey);
    const make = (spec: Partial<JobSpec> = {}, grant: Partial<JobGrant> = {}): { t: string; spec: JobSpec; grant: JobGrant; sig: string } => {
      const full: JobSpec = { v: 1, jobId: crypto.randomUUID(), deviceId, instanceId, sessionId: 's', command: 'echo ok', purpose: '', maxRuntimeMs: 60_000, capabilities: ['files', 'terminal'], source: '', files: [], omitted: [], ...spec };
      const signed: JobGrant = { v: 1, jobId: full.jobId, deviceId, instanceId, epoch: 7, connectionId: 'conn-1', digest: jobDigest(full), ...grant };
      return { t: 'job', spec: full, grant: signed, sig: sign(keys.privateKey, 'job', signed) };
    };
    const refusal = async (message: any): Promise<string> => { heard.length = 0; peer.send(JSON.stringify(message)); return (await until('an answer', () => heard.find((item) => ['refused', 'accepted'].includes(item.t)))).code || 'accepted'; };
    const altered = make(); altered.spec.command = 'echo changed';
    assert.equal(await refusal(altered), 'altered');
    const longer = make(); longer.spec.maxRuntimeMs += 1;
    assert.equal(await refusal(longer), 'altered');
    assert.equal(await refusal({ ...make(), sig: sign(generateKeys().privateKey, 'job', make().grant) }), 'bad_signature');
    assert.equal(await refusal(make({}, { epoch: 6 })), 'stale');
    assert.equal(await refusal(make({}, { connectionId: 'conn-0' })), 'stale');
    assert.equal(await refusal(make({ deviceId: 'pc_other' })), 'wrong_target');
    assert.equal(await refusal(make({ instanceId: crypto.randomUUID() })), 'wrong_target');
    assert.equal(await refusal(make({ command: 'sudo id' })), 'not_allowed');
    assert.equal(await refusal(make({ maxRuntimeMs: 4 * 3_600_000 + 1 })), 'altered');
    assert.equal(await refusal(make({ capabilities: ['files', 'terminal', 'desktop'] as any })), 'unsupported');
    assert.equal(await refusal(make({ files: [{ path: '../../escape', size: 1, sha256: 'a'.repeat(64), exec: false, modeFrom: 'posix' }] })), 'unsafe_path');
    assert.equal(await refusal(make({ jobId: '../../ledger' })), 'altered');
    assert.equal(await refusal(make({ project: { id: '../x', revision: 'a'.repeat(64) } })), 'altered');
    assert.equal(await refusal(make({ light: 'yes' as any })), 'altered');
    for (const awayMs of [0, -1, 15 * 60_000 + 1, 'x' as any]) assert.equal(await refusal(make({ awayMs })), 'altered', `it may go on for ${awayMs}`);

    // Short requests are held to the same rules: this Home, this connection, unchanged, and once.
    let seq = 0;
    const op = (kind: string, params: object, grant: Partial<OpGrant> = {}, signer = keys.privateKey): any => {
      const text = JSON.stringify(params);
      const signed: OpGrant = { v: 1, seq: seq += 1, kind, deviceId, instanceId, epoch: 7, connectionId: 'conn-1', params: sha256(text), ...grant };
      return { t: 'op', seq: signed.seq, grant: signed, sig: sign(signer, 'op', signed), body: `t${text}` };
    };
    const reply = async (message: any): Promise<string> => { heard.length = 0; peer.send(JSON.stringify(message)); const got = await until('a reply', () => heard.find((item) => item.t === 'op_result')); return got.ok ? 'ok' : JSON.parse(got.body.slice(1)).code; };
    const listed = op('project.list', {});
    assert.equal(await reply(listed), 'ok');
    assert.equal(await reply(listed), 'stale', 'a request ran twice');
    assert.equal(await reply(op('project.list', {}, {}, generateKeys().privateKey)), 'bad_signature');
    assert.equal(await reply(op('project.list', {}, { connectionId: 'conn-0' })), 'stale');
    assert.equal(await reply(op('project.list', {}, { instanceId: 'x' })), 'stale');
    assert.equal(await reply({ ...op('project.forget', { id: 'a' }), body: 't{"id":"b"}' }), 'altered');
    assert.equal(await reply(op('shell', { command: 'id' })), 'unsupported');
    for (const id of ['../..', '', 'A/B', '.']) assert.equal(await reply(op('project.look', { id, names: [] })), 'bad_project', id);
    assert.equal(await reply(op('project.look', { id: 'demo', names: ['../../identity.json'] })), 'unsafe_path');
    assert.equal(await reply(op('project.describe', { id: 'demo', paths: ['../state/base.json'] })), 'unsafe_path');
    const good = make();
    assert.equal(await refusal(good), 'accepted');
    await until('the result', () => heard.find((item) => item.t === 'receipt'));
    assert.equal(await refusal(good), 'replay', 'an approved job ran twice');
    // This Home does not say that it can place output, so nothing is sent twice.
    const spoken = make({ command: `${node} -e "console.log('on'+'ce');setInterval(()=>{},1000)"` });
    assert.equal(await refusal(spoken), 'accepted');
    const said = (): number => heard.filter((item) => item.t === 'output' && item.text.includes('once')).length;
    await until('its output', () => said());
    const old = peer;
    old.terminate();
    await until('it to come back', () => peer !== old && heard.some((item) => item.t === 'status' && item.jobs.some((job: any) => job.jobId === spoken.spec.jobId)));
    await pause(500);
    assert.equal(said(), 1, 'an older Home would show it twice');
    await executor.close();
    for (const client of server.clients) client.terminate();
    server.close();
  }],

  ['the same digest is signed by Home and checked against what was approved', () => {
    const spec = { v: 1, jobId: 'j', deviceId: 'd', instanceId: 'i', sessionId: 's', command: 'a', purpose: '', maxRuntimeMs: 1, capabilities: ['files', 'terminal'], source: '', files: [], omitted: [] } as JobSpec;
    for (const change of [{ command: 'b' }, { deviceId: 'e' }, { instanceId: 'k' }, { maxRuntimeMs: 2 }, { files: [{ path: 'x', size: 0, sha256: '', exec: false, modeFrom: 'git' }] }]) assert.notEqual(jobDigest(spec), jobDigest({ ...spec, ...change } as JobSpec));
  }],
];

(async () => {
  const only = process.argv[2];
  const chosen = tests.filter(([name]) => !only || name.includes(only));
  const run = async ([name, test]: (typeof tests)[number]): Promise<void> => {
    const started = Date.now();
    await test();
    console.log(`ok - ${name} (${Date.now() - started} ms)`);
  };
  // Replacing an fs function changes it for every case, so a case that does that runs alone.
  const alone = chosen.filter(([, test]) => /\bpromises\.\w+ ?= ?[^=]/.test(String(test)));
  for (const one of alone) await run(one);
  // The others have their own Home, folders and ports, and mostly wait.
  const left = chosen.filter((one) => !alone.includes(one));
  await Promise.all([1, 2, 3].map(async () => { for (let next = left.shift(); next; next = left.shift()) await run(next); }));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
