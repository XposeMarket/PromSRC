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
import { HANDED_OVER, ComputerHome, type ApprovalCard, type HomeOptions } from './home';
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
  let active: string[] = [];
  const options: HomeOptions = {
    activeWorkflows: { get: () => active, set: (ids) => { active = ids; } },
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
  for (const name of ['Busy', 'Idle', 'Copying', 'Old']) {
    const executor = new Executor({ dir: path.join(root, name), log: () => {}, onEnd: () => {}, watchdog: { command: process.execPath, args: [...process.execArgv, path.join(__dirname, 'executor-cli.ts'), '__watchdog'] }, renewMs: 300 });
    executors.push(executor);
    await executor.start({ endpoint, homeKey: options.keys.publicKey, joinId: before.createJoin({ chatId: 'chat', name, endpoint }).id });
  }
  const online = (home: ComputerHome, name: string): boolean => home.list().find((device) => device.name === name)?.online === true;
  await until('all online', () => ['Busy', 'Idle', 'Copying', 'Old'].every((name) => online(before, name)));
  // One runs a program that cannot go on without contact.
  const old = executors[3] as any;
  old.descriptor.features = old.descriptor.features.filter((name: string) => name !== 'away/1');
  old.ws.terminate();
  await until('it to say so', () => { const device = before.list().find((item) => item.name === 'Old')!; return device.online && !device.descriptor.features!.includes('away/1'); });

  // A real project with a result to bring, a job that goes on through the restart, and one still waiting for a yes.
  const project = path.join(root, 'game'), go = path.join(root, 'go'), runs = path.join(root, 'runs');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'build.js'), `const fs=require('fs');fs.appendFileSync(${JSON.stringify(runs)},'x');console.log('building');const t=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(go)}))return;clearInterval(t);fs.writeFileSync('built.txt','done');console.log('built')},50)`);
  const job = await before.submit({ chatId: 'chat', computer: 'Busy', command: 'node build.js', project: { root: project, label: 'game' }, bring: ['built.txt'] } as any);
  await until('it to run', () => fs.existsSync(runs));
  await until('its state', () => before.job(job.id)?.state === 'running');
  const oldGo = path.join(root, 'old-go');
  const kept = await before.submit({ chatId: 'chat', computer: 'Old', command: `node -e "setInterval(()=>{if(require('fs').existsSync('${oldGo.replace(/\\/g, '/')}'))process.exit(0)},50)"` });
  await until('it to run on the old one', () => before.job(kept.id)?.state === 'running');
  const gone = await before.submit({ chatId: 'chat', computer: 'Idle', command: 'node -e "setInterval(()=>{},1000)"', light: true });
  await until('it to run', () => before.job(gone.id)?.state === 'running');
  // That line stays with the old one, so a stop from the new one must find its way there.
  const halted = await before.submit({ chatId: 'chat', computer: 'Old', command: 'node -e "setInterval(()=>{},1000)"', light: true });
  await until('it to run too', () => before.job(halted.id)?.state === 'running');
  // One more waits for its turn there, and one is stuck in a copy that never gets an answer.
  const queued = before.submit({ chatId: 'chat', computer: 'Busy', command: 'echo queued', waitMs: 60_000 } as any).catch((error) => error);
  await until('it to queue', () => before.recentJobs().some((item) => item.state === 'waiting'));
  (executors[2] as any).projects.look = () => new Promise(() => { /* no answer */ });
  const stuck = before.submit({ chatId: 'chat', computer: 'Copying', command: 'echo stuck', project: { root: project, label: 'game' } } as any).catch((error) => error);
  await until('it to copy', () => before.recentJobs().some((item) => item.state === 'copying'));
  const flow = (label: string): any => ({ by: 'chat', workflow: { kind: 'schedule', id: `job_${label}`, label, digest: 'd'.repeat(64), about: '' }, computer: 'Idle', project: { root: project, label: 'game' }, commands: [], minutes: 5 });
  const grant = (await before.approveWorkflow(flow('nightly')))!;
  answer = () => new Promise(() => { /* never answered */ });
  const asked = before.approveWorkflow(flow('late')).catch((error) => error);
  await until('its card', () => /late/.test(cards.at(-1)?.title || ''));
  const late = before.submit({ chatId: 'other', computer: 'Idle', command: 'echo late' }).then((made) => before.wait(made.id, 10_000)).catch((error) => error);
  await until('its card', () => cards.at(-1)?.chatId === 'other');

  const held = [...active];
  // One was out of reach before the restart began.
  const idle = executors[1] as any, connect = idle.connect.bind(idle);
  let away = true;
  idle.connect = (join: string) => { if (away) setTimeout(() => idle.connect(join), 100); else connect(join); };
  idle.ws.terminate();
  await until('it to be out of reach', () => ['disconnected', 'unknown'].includes(before.job(gone.id)!.state));

  await before.handOver();
  const saved = fs.readFileSync(options.stateFile, 'utf8');
  const after = new ComputerHome(options);
  await after.load();
  current = after;
  // What the new one knows is what the old one says, and a stop asked for there reaches the job through the new one.
  assert.notEqual(before.job(gone.id)?.movedOn, 'running', 'it took its own last record for what the new one knows');
  await until('the old one to follow', () => before.job(gone.id)?.movedOn === 'out of reach');
  assert.equal((await before.cancel(gone.id)).stopRequested, true);
  await until('the new one to know of the stop', () => after.job(gone.id)?.stopRequested);
  assert.equal(after.job(gone.id)?.receipt, undefined);
  away = false;
  assert.equal((await until('its ending', () => { const item = before.job(gone.id); return item?.receipt ? item : null; })).receipt?.state, 'cancelled');
  await until('the idle computer to come over', () => online(after, 'Idle'));
  assert.equal(online(before, 'Idle'), false);
  // The new one has the running job too, so it can show and stop it.
  await until('the busy one with its job', () => online(after, 'Busy') && after.job(job.id)?.state === 'running');
  await until('what it prints', () => /building/.test(after.liveOutput(job.id)));
  assert.equal(online(before, 'Busy'), false);
  await until('the old one to know', () => before.job(job.id)?.movedOn === 'running');
  assert.deepEqual([online(before, 'Old'), online(after, 'Old')], [true, false], 'a job that cannot go on without contact lost it');
  await until('the one that was being copied to', () => online(after, 'Copying'));
  for (const work of [late, queued, stuck]) assert.ok(!(await work as any).receipt, 'something new was started');
  assert.equal((await asked as any).code, 'restarting', 'a card stayed open');
  for (const item of before.recentJobs()) assert.ok([job.id, kept.id, halted.id].includes(item.id) || item.state === 'finished', `a job was left ${item.state}`);

  // Also when the owner gives up on its ending in the same moment.
  answer = () => true;
  await until('the new one to lose sight of it', () => after.job(halted.id)?.state === 'unknown');
  assert.equal((await after.cancel(halted.id)).stopRequested, true);
  assert.equal(await after.clear(halted.id, 'chat'), true);
  assert.equal((await before.wait(halted.id, 60_000)).receipt?.state, 'cancelled', 'the new one could not stop it');
  assert.equal(before.job(kept.id)?.state, 'running', 'it stopped the wrong one');
  // A stop left for a job that began here means nothing.
  answer = () => true;
  const own = await after.submit({ chatId: 'chat', computer: 'Idle', command: 'node -e "setInterval(()=>{},1000)"' });
  await until('it to run here', () => after.job(own.id)?.state === 'running');
  fs.mkdirSync(path.join(root, 'state', 'stops'), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'stops', own.id), '');
  await until('it to be thrown away', () => !fs.existsSync(path.join(root, 'state', 'stops', own.id)));
  assert.equal(after.job(own.id)?.stopRequested, undefined, 'a file stopped a job that never moved');
  await after.cancel(own.id);
  await after.wait(own.id, 60_000);

  // The old one starts nothing, changes nothing, and says why.
  answer = () => true;
  await assert.rejects(before.submit({ chatId: 'chat', computer: 'Old', command: 'echo more' }), code('restarting'));
  assert.throws(() => before.createJoin({ chatId: 'chat', endpoint }), code('restarting'));
  await assert.rejects(before.remove('Idle'), code('restarting'));
  const shown = cards.length;
  await assert.rejects(before.revokeWorkflow(grant.id), code('restarting'));
  await assert.rejects(before.approveWorkflow(flow('other')), code('restarting'));
  assert.deepEqual([active, cards.length], [held, shown], 'the old one changed the approvals or opened a card');
  assert.match(HANDED_OVER, /next one/);

  // The new one works with the idle computer, and writes records the old one must not touch.
  const mine = await after.wait((await after.submit({ chatId: 'chat', computer: 'Idle', command: 'echo hello' })).id, 60_000);
  assert.equal(mine.receipt?.state, 'succeeded');
  await pause(500);
  assert.equal(after.job(job.id)?.state, 'running');

  // The job ends for the turn that waits for it in the old one too.
  fs.writeFileSync(go, '');
  const seen = await before.wait(job.id, 60_000);
  assert.deepEqual([seen.state, seen.receipt?.state], ['finished', 'succeeded']);
  assert.match(String(seen.bringError), /restarted meanwhile/);
  assert.match(fs.readFileSync(path.join(seen.resultDir!, 'output.log'), 'utf8'), /built/);
  // Someone may be working with what the turn was given.
  fs.writeFileSync(path.join(seen.resultDir!, 'files', 'notes.txt'), 'mine');
  const known = await until('its result', () => { const now = after.job(job.id); return now?.state === 'finished' ? now : null; });
  assert.equal(known.receipt?.state, 'succeeded');
  assert.equal(fs.readFileSync(path.join(known.resultDir!, 'files', 'notes.txt'), 'utf8'), 'mine', 'the result was thrown away and built again');
  assert.equal(fs.readFileSync(runs, 'utf8'), 'x', 'it ran twice');
  assert.equal(after.list().find((device) => device.name === 'Busy')?.blockedBy, null, 'the job blocks that computer');
  assert.equal((await after.wait((await after.submit({ chatId: 'chat', computer: 'Busy', command: 'echo again' })).id, 60_000)).receipt?.state, 'succeeded');

  // The one that stayed: its result reaches its turn, and then the new one, once.
  fs.writeFileSync(oldGo, '');
  assert.equal((await before.wait(kept.id, 60_000)).receipt?.state, 'succeeded');
  await until('the old program to come over', () => online(after, 'Old'));
  assert.equal((await until('its result', () => { const now = after.job(kept.id); return now?.state === 'finished' ? now : null; })).receipt?.state, 'succeeded');

  await before.close();
  await pause(200);
  const now = JSON.parse(fs.readFileSync(options.stateFile, 'utf8'));
  assert.ok(now.jobs.some((item: any) => item.id === mine.id && item.receipt), 'the old one wrote over the records');
  assert.ok(!JSON.parse(saved).jobs.some((item: any) => ['waiting', 'copying', 'awaiting_approval'].includes(item.state)), 'it handed over before what waited had ended');

  // Its turn in the old one is stopped after the computer has moved on.
  fs.rmSync(go);
  const long = await after.submit({ chatId: 'chat', computer: 'Busy', command: 'node build.js', project: { root: project, label: 'game' } } as any);
  await until('it to run again', () => fs.readFileSync(runs, 'utf8') === 'xx');
  await until('its state again', () => after.job(long.id)?.state === 'running');
  await after.handOver();
  const third = new ComputerHome(options);
  await third.load();
  current = third;
  await until('both to come over', () => online(third, 'Busy') && online(third, 'Idle') && third.job(long.id)?.state === 'running');
  assert.equal((await after.cancel(long.id)).stopRequested, true);
  assert.equal((await until('its ending in the old one', () => { const item = after.job(long.id); return item?.receipt ? item : null; })).receipt?.state, 'cancelled');
  assert.equal((await until('its ending', () => { const item = third.job(long.id); return item?.receipt ? item : null; })).receipt?.state, 'cancelled');

  await Promise.all(executors.map((executor) => executor.close()));
  await after.close(); await third.close();
  for (const client of sockets.clients) client.terminate();
  server.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  console.log('ok - a restart hands other computers over without losing, repeating or blocking work');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
