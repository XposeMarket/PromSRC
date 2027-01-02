import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseListeningSocket, portAccepts, probeListeningSocket, waitForPort } from './listening-socket';

const port = 17417;
const win = '  TCP    0.0.0.0:17417   127.0.0.1:4000   ESTABLISHED  82\r\n' +
  '  TCP    [::1]:17417     [::]:0   LISTENING  73\r\n';
const expected = { LocalAddress: '::1', LocalPort: port, OwningProcess: 73 };
assert.deepEqual(parseListeningSocket(win, port, true), expected);
assert.deepEqual(parseListeningSocket('p80\nf5\nn*:1741\np73\nf7\nn[::1]:17417\n', port, false), expected);
assert.deepEqual(parseListeningSocket('p42\nf4\nn*:17417\n', port, false),
  { LocalAddress: '*', LocalPort: port, OwningProcess: 42 });
for (const text of ['', 'n*:17417', 'p0\nn*:17417', 'p54\nn127.0.0.1:4242->127.0.0.1:17417', 'p54\nn*:1741']) {
  assert.equal(parseListeningSocket(text, port, false), null);
}
// The real start handler and supervisor, with real processes in a throwaway data folder.
async function checkStartHandler(port: number): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-start-port-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  const { handleMiscTool } = await import('../agents-runtime/handlers/misc');
  fs.writeFileSync(path.join(root, 'server.cjs'), "require('fs').writeFileSync(process.argv[4],'');setTimeout(()=>require('net').createServer().listen(+process.argv[2],'127.0.0.1'),+process.argv[3])");
  const runs: string[] = [];
  let count = 0;
  const call = (name: string, args: Record<string, unknown>, abortSignal?: unknown) => handleMiscTool({
    name, args, workspacePath: root, sessionId: 'start-port-test',
    deps: { normalizeWorkspacePathAliases: (text: string) => text, abortSignal },
    resolveRunCommandCwd: () => ({ cwd: root, displayCwd: '.' }), analyzeRunCommandBoundary: () => ({}), maybeBlockShellTokenPolicy: () => null,
  } as any);
  const start = async (delayMs: number, args: Record<string, unknown>, abortSignal?: unknown) => {
    const began = Date.now();
    const pending = call('start_process', { command: `node server.cjs ${port} ${delayMs} launched-${++count}`, ...args }, abortSignal);
    return { pending: pending.then((done: any) => { if (done.extra?.runId) runs.push(done.extra.runId); return { ...done, ms: Date.now() - began }; }) };
  };
  const kill = async () => { for (const id of runs.splice(0)) await call('process_kill', { runId: id }); };
  try {
    const ready = await (await start(300, { port })).pending;
    assert.match(ready.result, new RegExp(`Listening on port ${port}\\.`));
    assert.equal(await portAccepts(port), true, 'the next call in the block can use the server');
    const taken = await (await start(0, { port })).pending;
    assert.match(taken.result, /already in use/);
    assert.ok(fs.existsSync(path.join(root, 'launched-1')));
    await kill();
    for (let i = 0; i < 100 && await portAccepts(port); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await portAccepts(port), false, 'the first server is gone');
    // Stop while the port is being checked: the command must never launch.
    const before = { aborted: false };
    const early = await start(0, { port }, before); before.aborted = true;
    const cancelled = await early.pending;
    assert.equal(cancelled.error, true); assert.match(cancelled.result, /cancelled before launch/);
    assert.equal(fs.existsSync(path.join(root, `launched-${count}`)), false, 'a stopped start launches nothing');
    // Stop while waiting for the port: return promptly.
    const controller = new AbortController(); setTimeout(() => controller.abort(), 1500);
    const waiting = await (await start(60_000, { port }, { aborted: false, signal: controller.signal })).pending;
    assert.match(waiting.result, /Stopped waiting/); assert.ok(waiting.ms < 5000, `stopped after ${waiting.ms} ms`);
    // No usable port: start returns at once, as before.
    for (const bad of [65536, 1.5, -1, 0, undefined]) {
      const quick = await (await start(60_000, { port: bad })).pending;
      assert.equal(quick.error, false); assert.ok(quick.ms < 5000, `port ${bad} took ${quick.ms} ms`);
      assert.equal(/not a valid port/.test(quick.result), !!bad);
    }
  } finally {
    await kill();
    // A warm shell may still hold the folder on Windows; the OS clears temp.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}
void (async () => {
  for (const invalid of [0, -1, NaN, Infinity, 1.5, 65536]) assert.equal(await probeListeningSocket(invalid), null);
  // workspace_run start waits on this, so a server that binds late is ready for the next call.
  const server = net.createServer();
  const open = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
  assert.equal(await portAccepts(open), true);
  await new Promise((resolve) => server.close(resolve));
  const closedAt = Date.now();
  assert.equal(await portAccepts(open), false);
  console.log(`closed port answered in ${Date.now() - closedAt} ms`);
  const late = net.createServer();
  setTimeout(() => late.listen(open, '127.0.0.1'), 400);
  assert.equal(await waitForPort(open, () => false), 'listening');
  await new Promise((resolve) => late.close(resolve));
  assert.equal(await waitForPort(open, () => true), 'ended');
  assert.equal(await waitForPort(open, () => false, 0), 'timeout');
  await checkStartHandler(open);
  console.log('PASS listening socket records, state filtering, PID matching, invalid ports');
})();
