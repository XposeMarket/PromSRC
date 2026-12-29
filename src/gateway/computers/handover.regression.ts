/**
 * A restart that lets running turns finish: two Homes over the same records, one
 * ending and one new, with real executors and processes.
 * Run: npx tsx src/gateway/computers/handover.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Executor } from './executor';
import { ComputerHome, type ApprovalCard, type HomeOptions } from './home';
import { generateKeys } from './protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-handover-'));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, check: () => T, ms = 60_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) { const value = check(); if (value) return value as NonNullable<T>; if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`); await pause(25); }
}
const code = (expected: string) => (error: any): boolean => { assert.equal(error?.code, expected, error?.message); return true; };

(async () => {
  const cards: ApprovalCard[] = [];
  let answer: () => boolean | Promise<boolean> = () => true;
  const options: HomeOptions = {
    stateFile: path.join(root, 'state', 'home.json'), resultsDir: path.join(root, 'results'), keys: generateKeys(), name: 'Home', graceMs: 300,
    requestApproval: async (card, signal) => { cards.push(card); return Promise.race([answer(), new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }))]); },
  };
  const before = new ComputerHome(options);
  await before.load();
  // Whoever owns the port gets the new connections.
  let current = before;
  const server = http.createServer(), sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => current.accept(ws)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const executors: Executor[] = [];
  for (const name of ['Busy', 'Idle']) {
    const executor = new Executor({ dir: path.join(root, name), log: () => {}, onEnd: () => {}, watchdog: { command: process.execPath, args: [...process.execArgv, path.join(__dirname, 'executor-cli.ts'), '__watchdog'] }, renewMs: 300 });
    executors.push(executor);
    await executor.start({ endpoint, homeKey: options.keys.publicKey, joinId: before.createJoin({ chatId: 'chat', name, endpoint }).id });
  }
  const online = (home: ComputerHome, name: string): boolean => home.list().find((device) => device.name === name)?.online === true;
  await until('both online', () => online(before, 'Busy') && online(before, 'Idle'));

  // A real project with a result to bring, a job that goes on through the restart, and one still waiting for a yes.
  const project = path.join(root, 'game'), go = path.join(root, 'go'), runs = path.join(root, 'runs');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'build.js'), `const fs=require('fs');fs.appendFileSync(${JSON.stringify(runs)},'x');console.log('building');const t=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(go)}))return;clearInterval(t);fs.writeFileSync('built.txt','done');console.log('built')},50)`);
  const job = await before.submit({ chatId: 'chat', computer: 'Busy', command: 'node build.js', project: { root: project, label: 'game' }, bring: ['built.txt'] } as any);
  await until('it to run', () => fs.existsSync(runs));
  await until('its state', () => before.job(job.id)?.state === 'running');
  answer = () => new Promise(() => { /* never answered */ });
  const late = before.submit({ chatId: 'other', computer: 'Idle', command: 'echo late' }).then((made) => before.wait(made.id, 10_000)).catch((error) => error);
  await until('its card', () => cards.at(-1)?.chatId === 'other');

  await before.handOver();
  const saved = fs.readFileSync(options.stateFile, 'utf8');
  const after = new ComputerHome(options);
  await after.load();
  current = after;
  await until('the idle computer to come over', () => online(after, 'Idle'));
  assert.equal(online(before, 'Idle'), false);
  assert.equal(online(before, 'Busy'), true, 'a computer with a running job was dropped');
  assert.notEqual((await late as any).receipt?.state, 'succeeded', 'something new was started');

  // The old one starts nothing, changes nothing, and says why.
  answer = () => true;
  await assert.rejects(before.submit({ chatId: 'chat', computer: 'Busy', command: 'echo more' }), code('restarting'));
  assert.throws(() => before.createJoin({ chatId: 'chat', endpoint }), code('restarting'));
  await assert.rejects(before.remove('Idle'), code('restarting'));

  // The new one works with the idle computer, and writes records the old one must not touch.
  const mine = await after.wait((await after.submit({ chatId: 'chat', computer: 'Idle', command: 'echo hello' })).id, 60_000);
  assert.equal(mine.receipt?.state, 'succeeded');
  await pause(500);
  assert.equal(after.job(job.id)?.state, 'unknown', 'this checks nothing unless the new one lost sight of the job');

  // The job ends normally for the turn that waits for it, and then once for the new one.
  fs.writeFileSync(go, '');
  const seen = await before.wait(job.id, 60_000);
  assert.deepEqual([seen.state, seen.receipt?.state], ['finished', 'succeeded']);
  assert.match(String(seen.bringError), /restarted meanwhile/);
  assert.match(fs.readFileSync(path.join(seen.resultDir!, 'output.log'), 'utf8'), /built/);
  await until('the busy computer to come over', () => online(after, 'Busy'));
  const known = await until('its result', () => { const now = after.job(job.id); return now?.state === 'finished' ? now : null; });
  assert.equal(known.receipt?.state, 'succeeded');
  assert.equal(fs.readFileSync(runs, 'utf8'), 'x', 'it ran twice');
  assert.equal(after.list().find((device) => device.name === 'Busy')?.blockedBy, null, 'the job blocks that computer');
  assert.equal((await after.wait((await after.submit({ chatId: 'chat', computer: 'Busy', command: 'echo again' })).id, 60_000)).receipt?.state, 'succeeded');

  await before.close();
  await pause(200);
  const now = JSON.parse(fs.readFileSync(options.stateFile, 'utf8'));
  assert.ok(now.jobs.some((item: any) => item.id === mine.id && item.receipt), 'the old one wrote over the records');
  assert.ok(!JSON.parse(saved).jobs.some((item: any) => ['waiting', 'copying', 'awaiting_approval'].includes(item.state)), 'it handed over before what waited had ended');

  // Told to stop while it is only being seen to its end.
  fs.rmSync(go);
  const long = await after.submit({ chatId: 'chat', computer: 'Busy', command: 'node build.js', project: { root: project, label: 'game' } } as any);
  await until('it to run again', () => fs.readFileSync(runs, 'utf8') === 'xx');
  await until('its state again', () => after.job(long.id)?.state === 'running');
  await after.handOver();
  await after.cancel(long.id);
  assert.equal((await after.wait(long.id, 60_000)).receipt?.state, 'cancelled');
  const third = new ComputerHome(options);
  await third.load();
  current = third;
  await until('both to come over', () => online(third, 'Busy') && online(third, 'Idle'));
  assert.equal((await until('its ending', () => { const item = third.job(long.id); return item?.receipt ? item : null; })).receipt?.state, 'cancelled');

  await Promise.all(executors.map((executor) => executor.close()));
  await after.close(); await third.close();
  for (const client of sockets.clients) client.terminate();
  server.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  console.log('ok - a restart hands other computers over without losing, repeating or blocking work');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
