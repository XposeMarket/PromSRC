/**
 * The gateway side of remote jobs: who may approve, what is reachable while the
 * feature is off, and the real join command followed by a real job through
 * computer_ops. It runs the exact line the owner pastes on this system.
 * Run: npx tsx src/gateway/computers/gateway.regression.ts
 */
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-computers-gw-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = workspace;

const windows = process.platform === 'win32';
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Everything a command printed. Empty when that program is not on this computer. */
const output = (program: string, args: string[], env = process.env): Promise<string> => new Promise((resolve) => execFile(program, args, { env }, (_error, out, err) => resolve(out + err)));
async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await pause(50);
  }
}

(async () => {
  const { getConfig } = await import('../../config/config');
  const { getApprovalQueue, serializeApprovalForClient } = await import('../verification-flow');
  const { resolveApprovalDecision, takeOwnerVerification } = await import('../approval-actions');
  const { attachComputers, computersRouter, joinScript, requestOwnerApproval, stopComputers } = await import('./runtime');
  const { computerCapabilityExecutor } = await import('./tool');
  const { buildTools } = await import('../tool-builder');
  const { ownerApprovedRequest } = await import('../routes/secure-access.router');
  const { resolveToolCapabilityMetadata } = await import('../tool-capabilities');
  const { getPolicyEngine } = await import('../policy');
  const express = (await import('express')).default;
  const cm = getConfig();
  const set = (computers: object): void => { cm.updateConfig({ ...(cm.getConfig() as any), workspace: { ...(cm.getConfig() as any).workspace, path: workspace }, computers } as any); };
  const offered = (): boolean => (buildTools as any)({ getMCPManager: () => ({ getAllTools: () => [] }) }, new Set()).some((tool: any) => tool.function?.name === 'computer_ops');
  const ops = (args: object, sessionId = 'telegram_1'): Promise<any> => computerCapabilityExecutor.execute({ name: 'computer_ops', args, sessionId, workspacePath: workspace, deps: {} as any });
  const pending = (): any => getApprovalQueue().listPending().find((record) => record.approvalKind === 'remote_computer');

  // ---- only the owner can approve ----
  const card = { type: 'chat' as const, chatId: 'telegram_1', title: 'Run this on Mac?', summary: 's', detail: `echo ${'x'.repeat(7_000)}`, facts: ['f'] };
  const ask = async (): Promise<{ id: string; answer: Promise<boolean>; abort: AbortController }> => {
    const abort = new AbortController();
    const answer = requestOwnerApproval(card, abort.signal);
    return { id: pending().id, answer, abort };
  };
  {
    // The owner answers outside the originating trace. The waiting turn owns
    // the elapsed time, without exposing card contents in the summary.
    const trace = require('../observability/turn-trace') as typeof import('../observability/turn-trace');
    const dir = path.join(root, 'trace-test');
    trace.setTraceDirectory(dir);
    const startedAt = Date.now();
    const result = trace.runInTrace({ sessionId: card.chatId }, async () => {
      try { return await requestOwnerApproval(card, new AbortController().signal); } finally { trace.recordSpan({ kind: 'turn', name: 'test', startedAt, durationMs: Date.now() - startedAt, status: 'ok' }); }
    });
    const id = pending().id;
    await pause(20);
    getApprovalQueue().resolve(id, false, 'policy:timeout');
    await assert.rejects(result, (error: any) => error.code === 'not_answered' && /Nobody answered/.test(error.message), 'a card that ran out looked like a no');
    const file = path.join(dir, 'summaries', 'turns.jsonl');
    const line = await until('the approval summary', () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim());
    const summary = JSON.parse(String(line));
    assert.ok(summary.remoteApprovalWaitMs > 0 && summary.remoteApprovalWaitMs <= summary.durationMs, String(line));
    assert.equal(summary.toolCalls, 0);
    assert.ok(!String(line).includes(id));
    trace.setTraceDirectory(null);
  }
  {
    const { id, answer } = await ask();
    for (const resolvedBy of ['web', 'telegram', 'voice']) {
      const refused = resolveApprovalDecision({ approvalId: id, decision: 'approved', resolvedBy });
      assert.deepEqual([refused.statusCode, refused.code], [403, 'OWNER_APPROVAL_REQUIRED'], resolvedBy);
    }
    assert.equal(resolveApprovalDecision({ approvalId: id, decision: 'approved', grantScope: 'always', ownerVerified: true }).statusCode, 400, 'it could be approved for good');
    assert.equal(getApprovalQueue().update(id, { action: 'something harmless', reason: 'harmless' }), null, 'the card could be rewritten before approval');
    assert.equal(serializeApprovalForClient(getApprovalQueue().get(id)!).remoteComputer.detail, card.detail, 'the owner would see a shortened command');
    assert.equal(resolveApprovalDecision({ approvalId: id, decision: 'approved', ownerVerified: true }).success, true);
    assert.equal(await answer, true);
    assert.equal(takeOwnerVerification(id), false, 'one approval could be used twice');
  }
  {
    // Anything that resolves the queue directly (policies, timeouts, hosts) is not the owner.
    const { id, answer } = await ask();
    getApprovalQueue().resolve(id, true, 'policy:auto');
    assert.equal(await answer, false);
    const cancelled = await ask();
    cancelled.abort.abort();
    assert.equal(await cancelled.answer, false);
    assert.equal(pending(), undefined, 'a cancelled request left its card behind');
    const denied = await ask();
    assert.equal(resolveApprovalDecision({ approvalId: denied.id, decision: 'rejected' }).success, true, 'saying no needs no proof');
    assert.equal(await denied.answer, false);
  }
  {
    const proof = { ownerToken: () => 'a'.repeat(64), deviceTrusted: () => true, verifyDevice: (token: string) => token === 'owner-phone' };
    const request = (headers: object): any => ({ headers: { origin: 'https://home.example', host: 'home.example', ...headers }, socket: { remoteAddress: '127.0.0.1' }, is: () => 'application/json' });
    const cookie = `prom_sa_owner=${'a'.repeat(64)}`;
    assert.equal(ownerApprovedRequest(request({ 'x-pairing-token': 'owner-phone' }), proof), true);
    assert.equal(ownerApprovedRequest(request({ cookie }), proof), true, 'Approve in the desktop window was not enough');
    assert.equal(ownerApprovedRequest(request({ cookie: `prom_sa_owner=${'b'.repeat(64)}` }), proof), false);
    assert.equal(ownerApprovedRequest(request({ cookie, origin: 'https://evil.example' }), proof), false);
    assert.equal(ownerApprovedRequest(request({ 'x-pairing-token': 'other-phone' }), proof), false);
    assert.equal(ownerApprovedRequest(request({}), proof), false, 'a local request with no proof was enough');
    assert.equal(ownerApprovedRequest(request({ 'x-pairing-token': 'owner-phone', origin: 'https://evil.example' }), proof), false);
  }
  assert.equal((resolveToolCapabilityMetadata('computer_ops', undefined, { action: 'remove' }) as any).readOnly === true, false);
  // The audit log must not call a command on another computer "only looking things up".
  assert.match(getPolicyEngine().evaluateAction('main', 'computer_ops', { action: 'run' }).reason, /need the owner's own approval/);

  // ---- the desktop window sends its proof with Approve, and with nothing near it ----
  const { pluginOwnerRoute } = require('../../../electron/plugin-owner-transport.js');
  assert.equal(pluginOwnerRoute('POST', '/api/approvals/0f0e-1/approve'), true);
  for (const other of ['/api/approvals/x', '/api/approvals/x/deny', '/api/approvals/x/approve/more', '/api/approvals/a%2fb/approve']) assert.equal(pluginOwnerRoute('POST', other), false, other);
  // Every desktop card shows the whole command, because the card is all the owner sees.
  (globalThis as any).window ??= {};
  const cardUi = await import(pathToFileURL(path.join(__dirname, '..', '..', '..', 'web-ui', 'src', 'features', 'approvals', 'remote-computer-card.js')).href);
  const shown = cardUi.renderRemoteComputerDetails(cardUi.remoteComputerCard({ approvalKind: 'remote_computer', remoteComputer: { ...card, detail: `${card.detail}<b>`, files: ['a/b.txt'] } }));
  for (const part of [`${card.detail}&lt;b&gt;`, '<li>f</li>', 'a/b.txt']) assert.ok(shown.includes(part), part.slice(0, 40));

  // ---- off means absent ----
  // Built first: the gateway reads the program once, and an older build could be lying here.
  const { buildComputerExecutor } = await import(pathToFileURL(path.join(__dirname, '..', '..', '..', 'scripts', 'build-computer-executor.mjs')).href);
  await buildComputerExecutor();
  const app = express();
  app.use(computersRouter);
  const server = http.createServer(app);
  const sockets = attachComputers(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const status = async (route: string): Promise<number> => (await fetch(endpoint + route)).status;
  const upgrades = (headers: Record<string, string> = {}): Promise<boolean> => new Promise((resolve) => {
    const req = http.request(`${endpoint}/api/computers/connect`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(true); });
    req.on('error', () => resolve(false));
    req.on('response', () => resolve(false));
    req.end();
  });
  set({ enabled: false, endpoint });
  assert.equal(offered(), false);
  assert.match((await ops({ action: 'list' })).result, /turned off/);
  assert.deepEqual([await status('/api/computers/executor.cjs'), await status('/api/computers/join/ABCDEFGHJKMN'), await upgrades()], [404, 404, false]);

  set({ enabled: true, endpoint });
  assert.equal(offered(), true);
  assert.equal(await status('/api/computers/executor.cjs'), 404, 'the program was served with no join code open');
  assert.deepEqual([await upgrades(), await upgrades({ Origin: 'https://evil.example' })], [true, false], 'a web page could connect');
  assert.match((await ops({ action: 'list' })).result, /No other computer has joined/);

  const { evaluateHardToolDeny } = await import('../tool-deny-policy');
  const denied = (command: string): boolean => evaluateHardToolDeny({ toolName: 'run_command', args: { command } } as any).denied;
  for (const fine of ['ls >/dev/null 2>&1', 'cat x > /dev/null', 'echo a >/dev/stderr; true']) assert.equal(denied(fine), false, fine);
  for (const bad of ['cat x > /dev/disk2', 'echo a >/dev/sda', 'cat x >/dev/nullx', 'cat x > /dev/null/../sda']) assert.equal(denied(bad), true, bad);

  // ---- the join script ----
  for (const bad of [{ joinId: "x'; id #" }, { homeKey: '$(id)' }, { bundleHash: '`id`' }, { endpoint: 'http://home.example' }, { endpoint: "https://a.b/'" }]) {
    for (const forWindows of [false, true]) assert.throws(() => joinScript({ endpoint: 'https://home.example', homeKey: 'abc', joinId: 'ABC', bundleHash: 'ab12', windows: forWindows, ...bad }), JSON.stringify(bad));
  }

  // ---- join and run, the way an owner does it ----
  set({ enabled: true, endpoint: 'https://home;whoami.example' });
  const unsafe = await ops({ action: 'add', computer: 'Test Mac' });
  assert.ok(unsafe.error && !unsafe.result.includes('whoami'), 'an address with shell characters reached the line to paste');
  set({ enabled: true, endpoint });
  const added = await ops({ action: 'add', computer: 'Test Mac' });
  assert.equal(added.error, false, added.result);
  const line = /^curl .*$/m.exec(added.result)![0], windowsLine = /^iex .*$/m.exec(added.result)![0];
  const example = { endpoint: 'https://home.example', homeKey: 'a', joinId: 'B', bundleHash: 'c' };
  assert.ok(!/curl -\w*L/.test(line + '\n' + joinScript(example)), 'the download follows redirects');
  assert.match(joinScript({ ...example, windows: true }), /Invoke-WebRequest .*-MaximumRedirection 0 /, 'the download follows redirects');
  if (windows) {
    // The same line, printing what would have run. A redirect's own text must not get that far.
    const printing = windowsLine.replace(/^iex /, "'WOULD RUN ' + ");
    const elsewhere = http.createServer((_req, res) => { res.writeHead(302, { location: endpoint, 'content-type': 'text/plain' }); res.end('REDIRECT-TEXT'); });
    await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
    const redirected = printing.replace(endpoint, `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`);
    assert.match(await output('powershell.exe', ['-NoProfile', '-Command', printing]), /WOULD RUN # Lets a Prometheus Home/);
    for (const shell of ['powershell.exe', 'pwsh.exe']) assert.doesNotMatch(await output(shell, ['-NoProfile', '-Command', redirected]), /WOULD RUN REDIRECT-TEXT/, shell);
    elsewhere.close();
  }
  const joinId = /join\/([A-Z0-9]+)/.exec(line)![1];
  const script = await (await fetch(`${endpoint}/api/computers/join/${joinId.toLowerCase().replace(/(.{4})/g, '$1-')}`)).text();
  assert.match(script, /^#!\/bin\/sh/, 'a hand-typed code did not work');
  assert.equal(await status(`/api/computers/join/ABCDEFGHJKMN/windows`), 404, 'a made-up code worked');
  // On Windows: an account name no batch file can hold, with Node installed for that account only.
  const profile = path.join(root, "O'Brien 李明"), nodeLink = path.join(profile, 'node');
  const dir = windows ? path.join(profile, '.prometheus-computer') : path.join(root, 'other computer');
  const env: NodeJS.ProcessEnv = { ...process.env, PROMETHEUS_COMPUTER_DIR: windows ? '' : dir, PROM_TEST_API_KEY: 'must-not-travel' };
  if (windows) {
    fs.mkdirSync(path.join(profile, 'AppData', 'Local'), { recursive: true }); // without it PowerShell leaves its cache in this repository
    fs.symlinkSync(path.dirname(process.execPath), nodeLink, 'junction');
    const searched = Object.keys(env).find((name) => name.toUpperCase() === 'PATH')!;
    env.USERPROFILE = profile;
    // A newer PowerShell's folder first, as a program it started would pass on: Windows PowerShell then loses some commands.
    const newer = path.join(root, 'newer', 'Microsoft.PowerShell.Utility');
    fs.mkdirSync(newer, { recursive: true });
    fs.writeFileSync(path.join(newer, 'Microsoft.PowerShell.Utility.psd1'), "@{ ModuleVersion = '7.0.0.0'; PowerShellVersion = '7.0'; CompatiblePSEditions = @('Core'); FunctionsToExport = @(); CmdletsToExport = @('Get-FileHash') }");
    const modules = Object.keys(env).find((name) => name.toUpperCase() === 'PSMODULEPATH') || 'PSModulePath';
    env[modules] = `${path.dirname(newer)};${env[modules] || ''}`;
    assert.match(await output('powershell.exe', ['-NoProfile', '-Command', 'Get-FileHash -LiteralPath $PSHOME\\powershell.exe'], env), /Get-FileHash/, 'this setup no longer hides Get-FileHash, so it tests nothing');
    env[searched] = `${nodeLink};${env[searched]}`;
  }
  const saveScript = path.join(root, windows ? 'join.ps1' : 'join.sh');
  fs.writeFileSync(saveScript, joinScript({ endpoint, homeKey: 'abc', joinId, bundleHash: 'abc', windows }));
  const runScript = (): Promise<string> => (windows ? output('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', saveScript], env) : output('sh', [saveScript], env));
  assert.match(await runScript(), /incomplete or altered/);
  assert.deepEqual([fs.readdirSync(dir), pending()], [[], undefined], 'an altered download was installed');

  let screen = '';
  const program: ChildProcess = windows
    ? spawn('powershell.exe', ['-NoProfile', '-Command', windowsLine], { env })
    : spawn('sh', ['-c', line], { env, detached: true });
  for (const stream of [program.stdout!, program.stderr!]) stream.on('data', (chunk) => { screen += chunk; });
  const joinCard = await until('the join card', () => pending() || (program.exitCode !== null && (() => { throw new Error(screen); })()));
  assert.ok(screen.includes(joinCard.remoteComputer.detail) || await until('the code on the other screen', () => screen.includes(joinCard.remoteComputer.detail)));
  const waiting = (await ops({ action: 'list' })).result;
  assert.match(waiting, /"Test Mac" asks to join and waits for the owner/);
  assert.ok(!waiting.includes(joinCard.remoteComputer.detail) && !waiting.includes(joinId), 'the list shows a code');
  assert.equal(resolveApprovalDecision({ approvalId: joinCard.id, decision: 'approved', ownerVerified: true }).success, true);
  await until('it to come online', async () => /Test Mac .*: online/.test((await ops({ action: 'list' })).result));
  for (const route of ['', '/windows']) assert.equal(await status(`/api/computers/join/${joinId}${route}`), 404, 'a used code still works');
  if (windows) assert.match(await output('powershell.exe', ['-NoProfile', '-Command', `${/connect again later, run: (.*)/.exec(screen)![1].trim()} status`], env), /has joined/, 'the command to connect again does not work');
  const installed = fs.statSync(path.join(dir, 'executor.cjs')).mtimeMs;
  assert.match(await runScript(), /already belongs to a Prometheus Home/);
  assert.equal(fs.statSync(path.join(dir, 'executor.cjs')).mtimeMs, installed, 'a refused join replaced the installed program');

  /** Work that runs without the owner never borrows a chat's approval. It asks for each run, and cannot change who may do what. */
  const others = async (): Promise<void> => {
    for (const session of ['auto_job_1_x', 'cron_job_1', 'subagent_x_1', 'background_bg_1', 'task_1']) {
      const attempt = ops({ action: 'run', computer: 'Test Mac', command: 'echo no' }, session);
      let early: any;
      void attempt.then((result) => { early = result; });
      const asked = await until(`${session} to be asked`, () => pending() || (early && (() => { throw new Error(early.result); })()));
      assert.deepEqual([asked.remoteComputer.type, asked.sessionId], ['job', session]);
      assert.equal(resolveApprovalDecision({ approvalId: asked.id, decision: 'approved', resolvedBy: 'web' }).statusCode, 403);
      resolveApprovalDecision({ approvalId: asked.id, decision: 'rejected' });
      assert.match((await attempt).result, /not approved/, session);
      for (const action of ['add', 'remove', 'end', 'allow', 'disallow', 'settings', 'forget', 'clear']) assert.match((await ops({ action, computer: 'Test Mac', project: 'demo', note: 'x', paused: false }, session)).result, /main_chat_only/, `${session} ${action}`);
    }
  };
  const project = path.join(workspace, 'demo');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'test.js'), "const fs=require('fs');console.log('ran on',process.platform,process.arch,'key',process.env.PROM_TEST_API_KEY||'none');fs.writeFileSync('report.json',JSON.stringify({passed:3}));");
  fs.writeFileSync(path.join(project, '.env'), 'SECRET=1');
  await others();
  assert.equal(pending(), undefined);
  assert.match((await ops({ action: 'run', computer: 'Test Mac', command: 'echo no', folder: root })).result, /outside the folders/);
  const running = ops({ action: 'run', computer: 'test mac', command: 'node test.js', folder: 'demo', purpose: 'Run the demo test' });
  const jobCard = await until('the job card', pending);
  assert.deepEqual([jobCard.remoteComputer.type, jobCard.remoteComputer.detail, jobCard.sessionId], ['chat', 'node test.js', 'telegram_1']);
  resolveApprovalDecision({ approvalId: jobCard.id, decision: 'approved', ownerVerified: true });
  const result = await running;
  assert.equal(result.error, false, result.result);
  assert.match(result.result, new RegExp(`on Test Mac: succeeded \\(exit 0\\)[\\s\\S]*demo[\\s\\S]*\\.env \\(may hold secrets\\)[\\s\\S]*report\\.json \\(added[\\s\\S]*ran on ${process.platform} ${process.arch} key none`));
  const jobId = /Job ([a-f0-9-]{36})/.exec(result.result)![1];
  assert.equal(fs.readFileSync(path.join(workspace, 'computer-jobs', jobId, 'files', 'report.json'), 'utf8'), '{"passed":3}');
  assert.equal(fs.existsSync(path.join(project, 'report.json')), false, 'the original folder changed');
  console.log(`\n${result.result}\n`);

  // A chat from a messenger is let in by itself; place.regression.ts has the chats of the app. It goes on without a card. Its helpers, other chats and a chat that ended it do not.
  const second = await ops({ action: 'run', computer: 'Test Mac', command: 'echo again' });
  assert.match(second.result, /succeeded/);
  assert.match((await ops({ action: 'list' })).result, /this chat may use it for 7 h 5\d min more/);
  assert.match((await ops({ action: 'list' }, 'telegram_2')).result, /this chat needs approval to use it/);
  await others();
  assert.match((await ops({ action: 'end', computer: 'Test Mac' })).result, /This chat can no longer use Test Mac/);
  for (const chat of ['telegram_2', 'telegram_1']) {
    const refused = ops({ action: 'run', computer: 'Test Mac', command: 'echo no' }, chat);
    const asked = await until(`${chat} to be asked`, pending);
    assert.equal(resolveApprovalDecision({ approvalId: asked.id, decision: 'approved', resolvedBy: 'web' }).statusCode, 403);
    resolveApprovalDecision({ approvalId: asked.id, decision: 'rejected' });
    assert.match((await refused).result, /not approved/, chat);
  }

  // What each computer is for is what the owner said, and every model sees it. Nothing is assumed before that.
  const seen = (): string => (buildTools as any)({ getMCPManager: () => ({ getAllTools: () => [] }) }, new Set()).find((tool: any) => tool.function?.name === 'computer_ops').function.description;
  assert.match(seen(), /Computers the owner added: "Test Mac"$/);
  assert.match((await ops({ action: 'run', project: 'demo', command: 'echo no' })).result, /Say which computer: Test Mac\. Work on this computer does not need this tool/);
  assert.match((await ops({ action: 'settings', computer: 'Test Mac', note: 'the demo' })).result, /takes work, chats ask first, for: the demo/);
  assert.match(seen(), /added: "Test Mac" for "the demo"$/);
  const { computersNow } = require('./tool-def') as typeof import('./tool-def');
  assert.match(computersNow(), /^Other computers for computer_ops: Test Mac \((Windows|Mac|Linux)\) online\.$/);
  // Many computers with long notes are all there, and a note cannot pass for another computer.
  const { setKnownComputers, knownComputers } = require('./tool-def') as typeof import('./tool-def');
  const before = knownComputers();
  setKnownComputers([...Array.from({ length: 12 }, (_, i) => ({ id: `pc_${i}`, name: `Machine${i}`, note: 'n'.repeat(300) })), { id: 'pc_last', name: 'Last', note: 'x"; "Fake" for "all' }], () => '');
  assert.match(seen(), /"Machine11" for "n{300}"; "Last" for "x\\"; \\"Fake\\" for \\"all"$/);
  setKnownComputers([{ id: 'pc_mac', name: 'Test Mac', note: 'the demo' }], () => '');
  assert.equal(knownComputers(), before);
  // A project folder that stays.
  const kept = ops({ action: 'run', computer: 'Test Mac', project: 'demo', command: 'node test.js', bring_back: ['report.json'], purpose: 'Run the demo test there' });
  const keptCard = await until('the project card', pending);
  assert.match(keptCard.remoteComputer.facts.join('\n'), /copies the project demo \(1 files.*leaves out 1 that may hold secrets/);
  resolveApprovalDecision({ approvalId: keptCard.id, decision: 'approved', ownerVerified: true });
  const keptResult = (await kept).result;
  assert.match(keptResult, /succeeded \(exit 0\)[\s\S]*Project: demo[\s\S]*1 file updated[\s\S]*report\.json \(added[\s\S]*Brought back 1 file/);
  const back = (await ops({ action: 'bring', project: 'demo', computer: 'Test Mac', paths: ['report.json'], into_project: true })).result;
  assert.match(back, /Brought back 1 file .* to demo: report\.json/);
  assert.equal(fs.readFileSync(path.join(project, 'report.json'), 'utf8'), '{"passed":3}');
  assert.match((await ops({ action: 'copy', project: '.', computer: 'Test Mac' })).result, /not the whole workspace/);
  assert.match((await ops({ action: 'list' })).result, /Now: CPU[\s\S]*Copies of projects from here: demo/);

  // Turning it off takes the tool away at once; removing ends the other side.
  assert.match((await ops({ action: 'remove', computer: 'Test Mac' })).result, /was removed/);
  await until('the other computer to forget Home', () => program.exitCode !== null && !fs.existsSync(path.join(dir, 'identity.json')));
  assert.match(screen, /no longer connected/);
  set({ enabled: false, endpoint });
  assert.match((await ops({ action: 'list' })).result, /turned off/);

  await stopComputers();
  sockets.close();
  server.close();
  if (windows) fs.unlinkSync(nodeLink); // only the link, never the Node folder behind it
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log('ok - gateway approvals, join command and computer_ops');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
