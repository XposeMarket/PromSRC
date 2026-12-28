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
  app.use(createComputersPageRouter(surface));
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

  await call('paired_device', '/api/computers/self/prepare', {});
  const again = await call('paired_device', '/api/computers/self/prepare', {});
  const invite = await call('paired_device', '/api/computers/link', { deviceKey: again.deviceKey, name: 'Laptop' });
  const joined = await call('paired_device', '/api/computers/self/join', { ...invite, name: 'Laptop' });
  assert.equal(joined.success, true, joined.error);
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

  // ---- leaving from that computer's own side ----
  const left = await call('none', '/api/computers/self/leave', {});
  assert.deepEqual([left.self.joined, fs.existsSync(path.join(other, 'identity.json'))], [false, false]);
  await until('Home to see it leave', async () => !(await page()).computers.length);

  await stopComputers();
  sockets.close();
  server.close();
  if (process.platform === 'win32') execFileSync('cmd', ['/c', 'exit 0']);
  await until('the test folders to be free', () => { try { fs.rmSync(root, { recursive: true, force: true }); return true; } catch { return false; } });
  console.log('ok - the Computers page: owner-only changes, linking from a phone, limits, leaving');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
