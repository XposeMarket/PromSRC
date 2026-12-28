/**
 * The Computers page: what each caller may change, and an owner's phone putting
 * one computer to work for another with the real program.
 * Run: npx tsx src/gateway/computers/page.regression.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-computers-page-'));
const workspace = path.join(root, 'workspace');
const other = path.join(root, 'other computer');
fs.mkdirSync(workspace, { recursive: true });
Object.assign(process.env, { PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: workspace, PROMETHEUS_COMPUTER_DIR: other });
// This test must never change what starts when a real person signs in.
process.env.PROMETHEUS_COMPUTER_NO_AUTOSTART = '1';
process.env.PROMETHEUS_COMPUTER_JOIN_MS = '20000';

async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

(async () => {
  const { buildComputerExecutor } = await import(pathToFileURL(path.join(__dirname, '..', '..', '..', 'scripts', 'build-computer-executor.mjs')).href);
  await buildComputerExecutor();
  const { getConfig } = await import('../../config/config');
  const { getApprovalQueue } = await import('../verification-flow');
  const { resolveApprovalDecision } = await import('../approval-actions');
  const { attachComputers, computersRouter, getComputerHome, stopComputers } = await import('./runtime');
  const { createComputersPageRouter } = await import('./routes');
  const { callerFor } = await import('./caller');
  const express = (await import('express')).default;
  const cm = getConfig();
  const app = express();
  app.use(express.json());
  app.use(computersRouter);
  const surface = (req: any): any => ({ surface: req.headers['x-test-surface'] || 'none' });
  let pageRouter = createComputersPageRouter(surface);
  app.use((req, res, next) => pageRouter(req, res, next));
  const server = http.createServer(app);
  const sockets = attachComputers(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cm.updateConfig({ ...(cm.getConfig() as any), workspace: { path: workspace }, computers: { enabled: false } } as any);

  const call = async (surfaceName: string, route: string, body?: object): Promise<any> => {
    const answer = await fetch(endpoint + route, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Test-Surface': surfaceName }, body: body && JSON.stringify(body) });
    return { status: answer.status, ...(await answer.json() as object) };
  };
  const page = (): Promise<any> => call('desktop', '/api/computers');
  const pending = (): any => getApprovalQueue().listPending().find((record) => record.approvalKind === 'remote_computer');

  // ---- turning it on needs an address and the owner; turning it off needs neither ----
  assert.deepEqual([(await page()).enabled, (await page()).computers], [false, []]);
  assert.equal((await call('paired_device', '/api/computers/enabled', { enabled: true })).code, 'no_endpoint');
  cm.updateConfig({ ...(cm.getConfig() as any), computers: { enabled: false, endpoint } } as any);
  const asked = await call('desktop', '/api/computers/enabled', { enabled: true });
  assert.deepEqual([asked.status, asked.approvalId, (await page()).enabled], [202, pending().id, false], 'the desktop page turned it on without the owner');
  assert.equal(resolveApprovalDecision({ approvalId: asked.approvalId, decision: 'approved', resolvedBy: 'web' }).statusCode, 403);
  resolveApprovalDecision({ approvalId: asked.approvalId, decision: 'approved', ownerVerified: true });
  await until('it to be on', async () => (await page()).enabled);
  await call('none', '/api/computers/enabled', { enabled: false });
  assert.equal((await page()).enabled, false);
  const declined = await call('none', '/api/computers/enabled', { enabled: true });
  resolveApprovalDecision({ approvalId: declined.approvalId, decision: 'rejected' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await page()).enabled, false, 'a no turned it on');
  assert.equal((await call('paired_device', '/api/computers/enabled', { enabled: true })).status, 200);
  assert.equal((await page()).enabled, true);

  // ---- only an owner's phone links, on both ends ----
  for (const who of ['none', 'desktop']) {
    assert.equal((await call(who, '/api/computers/self/prepare', {})).code, 'owner_phone', who);
    assert.equal((await call(who, '/api/computers/link', { deviceKey: 'a'.repeat(60) })).code, 'owner_phone', who);
    assert.equal((await call(who, '/api/computers/self/join', { endpoint, homeKey: 'a', joinId: 'b' })).code, 'owner_phone', who);
  }
  assert.equal((await call('paired_device', '/api/computers/link', { deviceKey: 'x; rm' })).code, 'failed');
  const { deviceKey, name } = await call('paired_device', '/api/computers/self/prepare', {});
  assert.ok(name);
  assert.ok(!JSON.stringify(await page()).includes(deviceKey));

  // A code made for one computer's key does not let another one in.
  const { generateKeys } = await import('./protocol');
  const wrong = await call('paired_device', '/api/computers/link', { deviceKey: generateKeys().publicKey, name: 'Laptop' });
  await assert.rejects((async () => { const answer = await call('paired_device', '/api/computers/self/join', wrong); if (answer.success !== true) throw new Error(answer.error); })());
  assert.deepEqual([(await page()).computers, pending()], [[], undefined]);

  // A Home that cannot be reached: the attempt ends, leaves nothing running, and the next one works.
  const program = path.join(other, 'executor.cjs');
  const status = (): string => execFileSync(process.execPath, [program, 'status'], { encoding: 'utf8' });
  const lost = await call('paired_device', '/api/computers/link', { deviceKey: (await call('paired_device', '/api/computers/self/prepare', {})).deviceKey, name: 'Laptop' });
  assert.match((await call('paired_device', '/api/computers/self/join', { ...lost, endpoint: 'http://127.0.0.1:9' })).error, /could not reach Home/);
  assert.match(status(), /has not joined[\s\S]*is not running/, 'a failed attempt went on by itself');

  await call('paired_device', '/api/computers/self/prepare', {});
  const again = await call('paired_device', '/api/computers/self/prepare', {});
  const invite = await call('paired_device', '/api/computers/link', { deviceKey: again.deviceKey, name: 'Laptop' });
  const joined = await call('paired_device', '/api/computers/self/join', { ...invite, name: 'Laptop' });
  assert.equal(joined.success, true, joined.error);
  // This system refuses starting at sign-in, which must not be told as a full success, or stop what does work.
  assert.deepEqual([joined.self.running, joined.self.background], [true, false]);
  assert.match(joined.self.warning, /works now, but it will not start by itself/);
  await until('Laptop online', async () => (await page()).computers[0]?.online);
  const state = await page();
  assert.deepEqual([state.computers[0].name, state.self.joined, state.self.home, pending()], ['Laptop', true, endpoint, undefined], 'linking asked for a second yes');
  assert.ok(!fs.existsSync(path.join(other, 'prepared.json')), 'the prepared key was left behind');
  assert.equal((await call('paired_device', '/api/computers/self/prepare', {})).code, 'already_joined');
  // Joined is not allowed: the first command still asks.
  const home = await getComputerHome();
  const first = home.submit({ chatId: 'chat_1', caller: callerFor('chat_1'), computer: 'Laptop', command: 'echo hi' });
  const card = await until('the card', pending);
  assert.equal(card.remoteComputer.type, 'chat');
  resolveApprovalDecision({ approvalId: card.id, decision: 'approved', ownerVerified: true });
  assert.equal((await home.wait((await first).id, 30_000)).receipt?.state, 'succeeded');
  await until('its health', async () => (await page()).computers[0].health);
  assert.equal((await page()).jobs[0].result, 'succeeded');

  // ---- limits apply at once; lifting them needs the owner ----
  const { id } = state.computers[0];
  assert.equal((await call('none', `/api/computers/${id}`, { paused: true, testsOnly: true })).status, 200);
  assert.deepEqual([(await page()).computers[0].paused, (await page()).computers[0].testsOnly], [true, true]);
  const lift = await call('desktop', `/api/computers/${id}`, { paused: false });
  assert.deepEqual([lift.status, (await page()).computers[0].paused], [202, true]);
  resolveApprovalDecision({ approvalId: lift.approvalId, decision: 'approved', ownerVerified: true });
  await until('it to resume', async () => (await page()).computers[0].paused === false);
  assert.equal((await call('paired_device', `/api/computers/${id}`, { testsOnly: false })).status, 200);
  assert.equal((await page()).computers[0].testsOnly, false);
  // The card names every limit it would lift, and a limit set while it is open is not lifted by it.
  await call('none', `/api/computers/${id}`, { paused: true, testsOnly: true });
  const both = await call('desktop', `/api/computers/${id}`, { paused: false, testsOnly: false });
  assert.match(pending().remoteComputer.summary, /let work run there again and let it take all kinds of work/);
  resolveApprovalDecision({ approvalId: both.approvalId, decision: 'approved', ownerVerified: true });
  await until('both to be lifted', async () => { const [device] = (await page()).computers; return !device.paused && !device.testsOnly; });
  await call('none', `/api/computers/${id}`, { paused: true });
  const one = await call('desktop', `/api/computers/${id}`, { paused: false, testsOnly: false });
  assert.ok(!/all kinds of work/.test(pending().remoteComputer.summary));
  await call('none', `/api/computers/${id}`, { testsOnly: true });
  resolveApprovalDecision({ approvalId: one.approvalId, decision: 'approved', ownerVerified: true });
  await until('the reason', async () => /changed after you were asked/.test((await page()).problem));
  assert.deepEqual([(await page()).computers[0].paused, (await page()).computers[0].testsOnly], [true, true], 'a yes lifted something its card did not name');
  await call('paired_device', `/api/computers/${id}`, { paused: false, testsOnly: false });
  assert.equal((await page()).problem, '');

  await call('desktop', '/api/computers/rules', { project: 'games', computer: id });
  assert.deepEqual((await page()).rules.map((rule: any) => [rule.project, rule.computer]), [['games', 'Laptop']]);
  await call('desktop', '/api/computers/rules', { project: 'games', remove: true });
  assert.deepEqual((await page()).rules, []);
  assert.equal((await call('desktop', '/api/computers/rules', { project: '../x', computer: id })).status, 409);
  const lines = await call('desktop', '/api/computers/invite', { name: 'Mac' });
  assert.match(lines.posix + lines.windows, /^curl .* \| sh.*iex \(irm /);

  // ---- turning it off ends what runs there, and turning it on again finds the same computers ----
  const endless = await home.submit({ chatId: 'chat_1', caller: callerFor('chat_1'), computer: 'Laptop', command: 'node -e "setInterval(()=>{},1000)"' });
  await until('it to run', () => endless.state === 'running');
  assert.equal((await call('none', '/api/computers/enabled', { enabled: false })).status, 200);
  assert.deepEqual([endless.receipt?.state, (await page()).computers, home.accessLeft('chat_1', id)], ['cancelled', [], 0], 'work went on after it was turned off');
  await call('paired_device', '/api/computers/enabled', { enabled: true });
  await until('Laptop to come back', async () => (await page()).computers[0]?.online);
  assert.equal((await getComputerHome()).accessLeft('chat_1', id), 0);

  // ---- nothing from before it was turned off reaches the time after ----
  const off = () => call('none', '/api/computers/enabled', { enabled: false });
  const on = async (): Promise<any> => { await call('paired_device', '/api/computers/enabled', { enabled: true }); return getComputerHome(); };
  let now: any = await getComputerHome();
  const { Executor } = await import('./executor');
  // A join line, a computer waiting to be let in, and a change waiting for a yes.
  const invited = await call('desktop', '/api/computers/invite', {});
  const guest = new Executor({ dir: path.join(root, 'guest'), log: () => {}, watchdog: { command: process.execPath, args: ['-e', ''] } });
  await guest.start({ endpoint, homeKey: now.homeKey, joinId: now.createJoin({ chatId: 'default', name: 'Guest', endpoint }).id });
  const joinCard = await until('the guest to ask', () => getApprovalQueue().listPending().find((record) => record.remoteComputer?.type === 'join'));
  await call('none', `/api/computers/${id}`, { paused: true });
  const resume = await call('desktop', `/api/computers/${id}`, { paused: false });
  assert.ok((await page()).invites.includes(invited.id));
  await off();
  assert.equal(getApprovalQueue().listPending().length, 0, 'cards stayed open for something that was turned off');
  const before = now;
  now = await on();
  assert.notEqual(now, before);
  await call('desktop', '/api/computers/rules', { project: 'kept', computer: id });
  for (const approvalId of [joinCard.id, resume.approvalId]) resolveApprovalDecision({ approvalId, decision: 'approved', ownerVerified: true });
  await assert.rejects(before.setDevice(id, { paused: false }, { owner: true }), /not saved/);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const saved = JSON.parse(fs.readFileSync(path.join(cm.getConfigDir(), 'computers', 'home.json'), 'utf8'));
  assert.deepEqual([saved.devices.filter((device: any) => !device.removedAt).map((device: any) => [device.name, device.paused]), saved.rules.map((rule: any) => rule.project)], [[['Laptop', true]], ['kept']], 'something from before was written over it');
  assert.deepEqual([(await page()).invites, now.hasOpenJoin(invited.id)], [[], false]);
  await guest.close();
  await call('desktop', '/api/computers/rules', { project: 'kept', remove: true });
  await call('paired_device', `/api/computers/${id}`, { paused: false });
  await until('Laptop to be back', async () => (await page()).computers[0]?.online);

  // A job that was out of reach at that moment is ended when its computer comes back, not continued.
  const far = now.submit({ chatId: 'chat_1', caller: callerFor('chat_1'), computer: 'Laptop', command: 'node -e "setInterval(()=>{},1000)"' });
  resolveApprovalDecision({ approvalId: (await until('the card', pending)).id, decision: 'approved', ownerVerified: true });
  const away = await far;
  await until('it to run', () => away.state === 'running');
  now.connections.get(id).ws.terminate();
  await until('the line to drop', () => away.state === 'disconnected');
  await off();
  now = await on();
  await until('it to be ended', () => now.job(away.id)?.receipt);
  assert.equal(now.job(away.id).receipt.state, 'cancelled');

  // The same right after a restart, before anything has asked for Home. Fresh modules are what a new process has.
  const endlessJob = async (): Promise<any> => {
    const sent = now.submit({ chatId: 'chat_1', caller: callerFor('chat_1'), computer: 'Laptop', command: 'node -e "setInterval(()=>{},1000)"' });
    if (!now.accessLeft('chat_1', id)) resolveApprovalDecision({ approvalId: (await until('the card', pending)).id, decision: 'approved', ownerVerified: true });
    const job = await sent;
    await until('it to run', () => job.state === 'running');
    return job;
  };
  const over = await endlessJob();
  await stopComputers();
  server.removeAllListeners('upgrade');
  for (const name of ['./runtime', './routes']) delete require.cache[require.resolve(name)];
  const fresh = require('./runtime') as typeof import('./runtime');
  pageRouter = (require('./routes') as typeof import('./routes')).createComputersPageRouter(surface);
  await off();
  await call('paired_device', '/api/computers/enabled', { enabled: true });
  now = await fresh.getComputerHome();
  assert.equal(now.job(over.id).stopRequested, true, 'a job from before the restart was forgotten');
  const freshSockets = fresh.attachComputers(server);
  await until('it to be ended too', () => now.job(over.id)?.receipt);
  assert.equal(now.job(over.id).receipt.state, 'cancelled');

  // ---- setting up the start at sign-in does not cut off work ----
  await until('Laptop to be ready', async () => (await page()).computers[0]?.online);
  const working = await endlessJob();
  assert.equal((await call('paired_device', '/api/computers/self/start', {})).self.running, true);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(working.state, 'running', 'work was stopped to set up starting at sign-in');
  await now.cancel(working.id);
  await now.wait(working.id, 30_000);

  // ---- a leave that did not happen is not called done ----
  const good = fs.readFileSync(program);
  fs.writeFileSync(program, 'console.error("it broke"); process.exit(1)');
  const refusedLeave = await call('none', '/api/computers/self/leave', {});
  assert.deepEqual([refusedLeave.success, /still works for that Home.*it broke/.test(refusedLeave.error)], [false, true]);
  fs.writeFileSync(program, good);
  assert.equal((await call('none', '/api/computers/self/start', {})).status, 202, 'starting it needed nobody');
  resolveApprovalDecision({ approvalId: pending().id, decision: 'rejected' });
  assert.equal((await call('paired_device', '/api/computers/self/start', {})).self.running, true);

  // ---- leaving from that computer's own side ----
  process.env.PROMETHEUS_COMPUTER_NO_AUTOSTART = 'unknown';
  await assert.rejects((await import('./autostart')).turnOff(), /did not let this check whether it is still set to start/, 'not being able to look counted as gone');
  process.env.PROMETHEUS_COMPUTER_NO_AUTOSTART = 'stuck';
  const left = await call('none', '/api/computers/self/leave', {});
  assert.match(left.self.warning, /no longer works for that Home\. It is still set to start when you sign in/, 'a login entry that stayed was not mentioned');
  assert.equal((await page()).problem, left.self.warning);
  assert.deepEqual([left.self.joined, fs.existsSync(path.join(other, 'identity.json'))], [false, false]);
  await until('Home to see it leave', async () => !(await page()).computers.length);

  await fresh.stopComputers();
  freshSockets.close();
  sockets.close();
  server.close();
  if (process.platform === 'win32') execFileSync('cmd', ['/c', 'exit 0']);
  await until('the test folders to be free', () => { try { fs.rmSync(root, { recursive: true, force: true }); return true; } catch { return false; } });
  console.log('ok - the Computers page: owner-only changes, linking from a phone, limits, leaving');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
