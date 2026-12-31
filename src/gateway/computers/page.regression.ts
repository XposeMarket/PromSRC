/**
 * The Computers page: what each caller may change, adding a computer with its
 * pairing code, and an owner's phone linking two it is paired with, with the real program.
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
// Its folder for chats belongs in the test too.
process.env.HOME = process.env.USERPROFILE = path.join(root, 'person');
fs.mkdirSync(process.env.HOME);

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
  app.use((await import('../routes/pairing.router')).router);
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

  // ---- the pairing code a phone would use adds a computer: a yes on each side, and no token for anyone ----
  const { readCode } = await import('./pair');
  const link = (origin: string, expiresAt = Date.now() + 60_000): string => `${origin}/?pair=${Buffer.from(JSON.stringify({ audience: 'prometheus-mobile-pairing', origin, challenge: 'c0de', expiresAt, name: 'Laptop' })).toString('base64url')}#mobile/pair`;
  assert.deepEqual(readCode(link('https://g5.example')), { code: 'c0de', origin: 'https://g5.example', name: 'Laptop' });
  assert.deepEqual(readCode(' PAIR-7K2M-9QXD ', 'https://g5.example/'), { code: 'PAIR-7K2M-9QXD', origin: 'https://g5.example', name: '' });
  for (const [given, address, code] of [[link('https://g5.example', 1), '', 'expired'], [link('http://192.168.1.5:18789'), '', 'insecure_endpoint'], ['PAIR-7K2M-9QXD', '', 'no_address'], ['', 'https://g5.example', 'bad_code']]) assert.throws(() => readCode(given, address), (error: any) => error.code === code, code);

  const store = require('../pairing/pairing-store') as typeof import('../pairing/pairing-store');
  // The same computer under its other name, so this Home sees another address.
  const there = endpoint.replace('127.0.0.1', 'localhost');
  const claim = (surfaceName = 'paired_device', code = store.createPairingChallenge().humanCode): Promise<any> => call(surfaceName, '/api/computers/pair', { code, address: there });
  const waiting = (): any => store.listPendingRequests().find((request) => request.home);
  assert.equal((await call('paired_device', '/api/computers/pair', { code: store.createPairingChallenge().humanCode, address: endpoint })).code, 'same_computer');
  assert.match((await claim('paired_device', 'PAIR-AAAA-AAAA')).error, /not found or expired/);
  const wants = await claim('desktop');
  assert.deepEqual([wants.status, waiting()], [202, undefined], 'the desktop page went ahead without the owner');
  resolveApprovalDecision({ approvalId: wants.approvalId, decision: 'approved', ownerVerified: true });
  const request = await until('the other computer to be asked', waiting, 5_000).catch(async (error) => { throw new Error(`${error.message} ${JSON.stringify([(await page()).problem, (await page()).pairings])}`); });
  assert.deepEqual([request.home.endpoint, request.home.homeKey, (await page()).pairings.map((item: any) => item.state)], [endpoint, (await getComputerHome()).homeKey, ['waiting']]);
  // Allowing a phone does not allow this, and who did not claim the code hears nothing.
  assert.equal(store.approvePendingRequest(request.id), null, 'it was paired like a phone');
  assert.equal((await fetch(`${there}/api/pairing/poll/${request.id}`)).status, 403);
  const tooEarly = await fetch(`${there}/api/pairing/join/${request.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pairing-Device-Fingerprint': request.deviceFingerprint }, body: '{"joinId":"x"}' });
  assert.equal(tooEarly.status, 409);
  const onlyAsked = await call('desktop', '/api/computers/self/allow', { requestId: request.id });
  assert.deepEqual([onlyAsked.status, waiting()?.id], [202, request.id], 'that computer was opened without its owner');
  resolveApprovalDecision({ approvalId: onlyAsked.approvalId, decision: 'rejected' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(waiting()?.id, request.id);
  assert.equal((await call('paired_device', '/api/computers/self/allow', { requestId: request.id })).success, true);
  const [added] = await until('it to be added', async () => { const now = await page(); return now.pairings.every((item: any) => item.state === 'done') && now.computers[0]?.online && now.computers; });
  assert.deepEqual((await page()).pairings.map((item: any) => item.state), ['done'], 'a phone that waits cannot tell this from one that was stopped');
  assert.deepEqual([added.name, added.chats, added.holdsChats, pending()], [os.hostname(), true, true, undefined], 'the owner has to say yes a third time');
  const again2 = await fetch(`${there}/api/pairing/join/${request.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pairing-Device-Fingerprint': request.deviceFingerprint }, body: '{"joinId":"x"}' });
  assert.equal(again2.status, 409, 'one yes joined twice');
  assert.match((await claim()).error, /already works for a Prometheus/);
  assert.deepEqual(store.listPairedDevices(), [], 'adding a computer gave out a device token');
  // It is this Home itself, so its own chats go on as usual. For another Home they start there.
  const { newChatsStartAt } = await import('./self');
  assert.equal(await newChatsStartAt(), '');
  const switchOn = (enabled: boolean): void => cm.updateConfig({ ...(cm.getConfig() as any), computers: { ...(cm.getConfig() as any).computers, enabled } } as any);
  switchOn(false);
  assert.equal(await newChatsStartAt(), '', 'Home itself takes no chats while other computers are off');
  switchOn(true);
  const identityFile = path.join(other, 'identity.json');
  const identityText = fs.readFileSync(identityFile, 'utf8');
  fs.writeFileSync(identityFile, JSON.stringify({ ...JSON.parse(identityText), homeKey: 'someone-else', endpoint: 'https://dell.example' }));
  assert.match(await newChatsStartAt(), /new chats start there: dell\.example\..*Stop working for it/);
  assert.deepEqual([await newChatsStartAt(Date.now() - 60_000), Boolean(await newChatsStartAt(Date.now() + 60_000))], ['', true], 'only chats from before it joined go on');
  fs.writeFileSync(identityFile, identityText);
  assert.equal((await call('none', '/api/computers/self/leave', {})).self.joined, false);
  await until('Home to see it leave', async () => !(await page()).computers.length);
  assert.equal(await newChatsStartAt(), '');
  // Turned down there, cancelled here, or turned off: nothing goes on.
  await claim();
  store.denyPendingRequest(waiting().id);
  const turnedDown = await until('the no', async () => (await page()).pairings.find((item: any) => item.state === 'failed'));
  assert.match(turnedDown.error, /did not allow it/);
  for (const item of (await page()).pairings) await call('none', `/api/computers/pair/${item.id}/cancel`, {});
  const { pairing } = await claim();
  assert.equal(pairing.state, 'waiting');
  // Asked twice, there is one to allow. Cancelled here, there is none.
  const askedTwice = await claim();
  assert.equal(store.listPendingRequests().filter((item) => item.home).length, 1);
  for (const item of [pairing, askedTwice.pairing]) await call('none', `/api/computers/pair/${item.id}/cancel`, {});
  await until('the other computer to hear of it', () => !waiting());
  await claim();
  await call('none', '/api/computers/enabled', { enabled: false });
  assert.deepEqual((await page()).pairings, undefined === (await page()).pairings ? undefined : []);
  // The yes to add one also turns this on.
  await claim();
  assert.deepEqual([(await page()).enabled, (await page()).pairings.length], [true, 1]);
  await call('none', `/api/computers/pair/${(await page()).pairings[0].id}/cancel`, {});
  for (const left of store.listPendingRequests()) store.denyPendingRequest(left.id);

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
  const first = home.submit({ chatId: 'telegram_1', caller: callerFor('telegram_1'), computer: 'Laptop', command: 'echo hi' });
  const card = await until('the card', pending);
  assert.equal(card.remoteComputer.type, 'chat');
  resolveApprovalDecision({ approvalId: card.id, decision: 'approved', ownerVerified: true });
  assert.equal((await home.wait((await first).id, 30_000)).receipt?.state, 'succeeded');
  await until('its health', async () => (await page()).computers[0].health);
  assert.equal((await page()).jobs[0].result, 'succeeded');

  // ---- limits apply at once; lifting them needs the owner ----
  const { id } = state.computers[0];
  // The phone's list asks which chats belong to a computer. Running something there once does not make a chat one of them.
  const { chatsByComputer } = await import('./routes');
  const used = await chatsByComputer(id);
  assert.deepEqual([used.computers.map((item) => [item.id, item.name, item.host, item.online]), [...used.only!]], [[[id, 'Laptop', os.hostname().replace(/\.local$/i, ''), true]], []]);
  assert.deepEqual([(await chatsByComputer('')).only, [...(await chatsByComputer('pc_unknown')).only!]], [undefined, []], 'an unknown computer was answered with every chat');
  assert.equal((await call('none', `/api/computers/${id}`, { paused: true, note: 'renders' })).status, 200);
  assert.deepEqual([(await page()).computers[0].paused, (await page()).computers[0].note], [true, 'renders']);
  const lift = await call('desktop', `/api/computers/${id}`, { paused: false });
  assert.deepEqual([lift.status, (await page()).computers[0].paused], [202, true]);
  resolveApprovalDecision({ approvalId: lift.approvalId, decision: 'approved', ownerVerified: true });
  await until('it to resume', async () => (await page()).computers[0].paused === false);
  assert.equal((await call('paired_device', `/api/computers/${id}`, { note: '' })).status, 200);
  assert.equal((await page()).computers[0].note, '');
  // A change that lifts the pause waits for the yes as a whole.
  await call('none', `/api/computers/${id}`, { paused: true });
  const resumed = await call('desktop', `/api/computers/${id}`, { paused: false, note: 'games' });
  assert.match(pending().remoteComputer.summary, /let work run there again/);
  assert.equal((await page()).computers[0].note, '', 'part of a change was done before the yes');
  resolveApprovalDecision({ approvalId: resumed.approvalId, decision: 'approved', ownerVerified: true });
  await until('it to resume again', async () => { const [device] = (await page()).computers; return !device.paused && device.note === 'games'; });
  assert.equal((await page()).problem, '');
  const lines = await call('desktop', '/api/computers/invite', { name: 'Mac' });
  assert.match(lines.posix + lines.windows, /^curl .* \| sh.*iex \(irm /);

  // ---- turning it off ends what runs there, and turning it on again finds the same computers ----
  const endless = await home.submit({ chatId: 'telegram_1', caller: callerFor('telegram_1'), computer: 'Laptop', command: 'node -e "setInterval(()=>{},1000)"' });
  await until('it to run', () => endless.state === 'running');
  assert.equal((await call('none', '/api/computers/enabled', { enabled: false })).status, 200);
  assert.deepEqual([endless.receipt?.state, (await page()).computers, home.accessLeft('telegram_1', id)], ['cancelled', [], 0], 'work went on after it was turned off');
  await call('paired_device', '/api/computers/enabled', { enabled: true });
  await until('Laptop to come back', async () => (await page()).computers[0]?.online);
  assert.equal((await getComputerHome()).accessLeft('telegram_1', id), 0);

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
  await call('desktop', `/api/computers/${id}`, { note: 'kept' });
  for (const approvalId of [joinCard.id, resume.approvalId]) resolveApprovalDecision({ approvalId, decision: 'approved', ownerVerified: true });
  await assert.rejects(before.setDevice(id, { paused: false }, { owner: true }), /not saved/);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const saved = JSON.parse(fs.readFileSync(path.join(cm.getConfigDir(), 'computers', 'home.json'), 'utf8'));
  assert.deepEqual([saved.devices.filter((device: any) => !device.removedAt).map((device: any) => [device.name, device.paused, device.note])], [[['Laptop', true, 'kept']]], 'something from before was written over it');
  assert.deepEqual([(await page()).invites, now.hasOpenJoin(invited.id)], [[], false]);
  await guest.close();
  await call('paired_device', `/api/computers/${id}`, { paused: false });
  await until('Laptop to be back', async () => (await page()).computers[0]?.online);

  // A job that was out of reach at that moment is ended when its computer comes back, not continued.
  const far = now.submit({ chatId: 'telegram_1', caller: callerFor('telegram_1'), computer: 'Laptop', command: 'node -e "setInterval(()=>{},1000)"' });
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
    const sent = now.submit({ chatId: 'telegram_1', caller: callerFor('telegram_1'), computer: 'Laptop', command: 'node -e "setInterval(()=>{},1000)"' });
    if (!now.accessLeft('telegram_1', id)) resolveApprovalDecision({ approvalId: (await until('the card', pending)).id, decision: 'approved', ownerVerified: true });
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
