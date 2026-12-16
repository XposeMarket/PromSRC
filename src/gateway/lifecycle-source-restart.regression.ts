// Real source-mode replacement: the restart launches `node tsx/dist/cli.mjs
// src/gateway/server-v2.ts`. tsx serves from a second Node child, so the PID
// that answers /api/health is NOT the launcher PID. The predecessor must
// confirm the serving process (per-launch identity) and exit cleanly.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

async function run() {
  if (process.argv[2] === 'host') {
    const { gracefulRestart } = await import('./lifecycle');
    await gracefulRestart({ reason: 'repair', title: 'source restart', handoffPolicy: 'never' } as any);
    return;
  }
  const { isLaunchedReplacement } = await import('./lifecycle');
  // Identity rules, independent of timing.
  const launch = { launchId: 'L1', childPid: 100, selfPid: 1 };
  assert.equal(isLaunchedReplacement({ pid: 200, launchId: 'L1' }, { ...launch, mode: 'source' }), true, 'tsx serving child accepted by identity');
  assert.equal(isLaunchedReplacement({ pid: 200 }, { ...launch, mode: 'source' }), false, 'source listener without identity rejected');
  assert.equal(isLaunchedReplacement({ pid: 200, launchId: 'OTHER' }, { ...launch, mode: 'source' }), false, 'foreign launch rejected');
  assert.equal(isLaunchedReplacement({ pid: 100, launchId: 'OTHER' }, { ...launch, mode: 'compiled' }), false);
  assert.equal(isLaunchedReplacement({ pid: 100 }, { ...launch, mode: 'compiled' }), true, 'legacy compiled child accepted by PID');
  assert.equal(isLaunchedReplacement({ pid: 200 }, { ...launch, mode: 'compiled' }), false);
  assert.equal(isLaunchedReplacement({ pid: 1, launchId: 'L1' }, { ...launch, mode: 'source' }), false, 'never this process');
  // A shell launch (`prom gateway start`) has no comparable PID: any listener
  // without our identity, e.g. a foreign gateway that kept the port, is rejected.
  const shell = { launchId: 'L1', childPid: 777, selfPid: 123, mode: 'shell' as const };
  assert.equal(isLaunchedReplacement({ pid: 99999 }, shell), false, 'foreign shell listener without identity rejected');
  assert.equal(isLaunchedReplacement({ pid: 99999, launchId: 'OTHER' }, shell), false);
  assert.equal(isLaunchedReplacement({ pid: 99999, launchId: 'L1' }, shell), true, 'shell replacement accepted by identity');

  const repoModules = path.resolve('node_modules');
  assert.ok(fs.existsSync(path.join(repoModules, 'tsx', 'dist', 'cli.mjs')), 'tsx CLI available');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-restart-'));
  try {
    const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
    const port = (listener.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => listener.close(() => resolve()));
    fs.symlinkSync(repoModules, path.join(root, 'node_modules'), 'junction');
    const entry = path.join(root, 'src', 'gateway', 'server-v2.ts');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    // TypeScript-only syntax proves this really ran through tsx.
    fs.writeFileSync(entry, `import http from 'node:http';
import fs from 'node:fs';
const port: number = Number(process.env.PROMETHEUS_GATEWAY_PORT);
const stop: NodeJS.Timeout = setTimeout(() => process.exit(2), 20000);
http.createServer((req, res) => {
  fs.writeFileSync('served.json', JSON.stringify({ pid: process.pid, ppid: process.ppid }));
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, pid: process.pid, launchId: process.env.PROMETHEUS_GATEWAY_LAUNCH_ID }));
  setTimeout(() => { clearTimeout(stop); process.exit(0); }, 1500);
}).listen(port, '127.0.0.1');
`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PROMETHEUS_') && k !== 'ELECTRON_RUN_AS_NODE'));
    const runHost = async (extra: Record<string, string> = {}) => {
      const host = spawn(process.execPath, ['--import', 'tsx', process.argv[1], 'host'], {
        env: { ...env, PROMETHEUS_APP_ROOT: root, PROMETHEUS_DATA_DIR: root, PROMETHEUS_CONFIG_DIR: path.join(root, '.prometheus'),
          PROMETHEUS_WORKSPACE_DIR: path.join(root, 'workspace'), PROMETHEUS_GATEWAY_PORT: String(port), PROMETHEUS_CLOSE_OLD_TERMINAL_ON_RESTART: '0', ...extra },
        timeout: 60_000,
      });
      let out = ''; for (const stream of [host.stdout, host.stderr]) stream.on('data', d => { out += d; });
      const started = Date.now();
      const [code] = await once(host, 'close');
      return { code, logs: out, ms: Date.now() - started };
    };
    const original = fs.readFileSync(entry, 'utf8');
    // Replacement exits before it ever listens: the predecessor's listener is
    // already closed, so it must exit non-zero with a non-serving outcome,
    // never stay alive as "still serving" for a restart queue to relaunch.
    fs.writeFileSync(entry, `const code: number = 3;\nprocess.exit(code);\n`);
    const early = await runHost();
    assert.equal(early.code, 1, early.logs);
    assert.match(early.logs, /replacement_unconfirmed/, early.logs);
    assert.doesNotMatch(early.logs, /Replacement ready/);
    // Slow readiness: the replacement is alive but not listening before the
    // confirmation deadline. Same outcome; the old process does not linger.
    fs.writeFileSync(entry, `const wait: number = 4000;\nsetTimeout(() => process.exit(0), wait);\n`);
    const slow = await runHost({ PROMETHEUS_RESTART_CONFIRM_TIMEOUT_MS: '1500' });
    assert.equal(slow.code, 1, slow.logs);
    assert.match(slow.logs, /replacement_unconfirmed\): Replacement readiness timed out/, slow.logs);
    assert.ok(slow.ms < 30_000, `predecessor exited after the confirmation deadline, not the default 30 s (${slow.ms} ms)`);
    await new Promise(resolve => setTimeout(resolve, 3000)); // let the slow child finish
    fs.writeFileSync(entry, original);
    const { code: exit, logs } = await runHost();
    assert.equal(exit, 0, logs);
    const ready = /Replacement ready \(serving pid (\d+), launcher pid (\d+)\)/.exec(logs);
    assert.ok(ready, logs);
    const [serving, launcher] = [Number(ready[1]), Number(ready[2])];
    assert.notEqual(serving, launcher, 'tsx launcher PID differs from the serving PID');
    const served = JSON.parse(fs.readFileSync(path.join(root, 'served.json'), 'utf8'));
    assert.equal(served.pid, serving, 'confirmed the process that answered health');
    assert.equal(served.ppid, launcher, 'serving process is the tsx launcher child');
    assert.doesNotMatch(logs, /Manual restart required|timed out/);
    console.log(`PASS source-mode restart confirmed serving pid ${serving} behind tsx launcher ${launcher}; early exit and slow readiness end as replacement_unconfirmed (exit 1)`);
  } finally {
    await new Promise(resolve => setTimeout(resolve, 2000));
    // Remove only the link (never its target) before deleting the temp tree.
    const link = path.join(root, 'node_modules');
    try { fs.rmdirSync(link); } catch { try { fs.unlinkSync(link); } catch { /* absent */ } }
    if (!fs.existsSync(link)) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 16, retryDelay: 100 });
    else console.error('left temp dir with node_modules link in place:', root);
  }
}
void run().catch(e => { console.error(e); process.exitCode = 1; });
