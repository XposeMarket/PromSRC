import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve('.');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-process-health-'));
const portFile = path.join(fixture, 'listener.json');
fs.writeFileSync(path.join(fixture, 'server.js'), `const http = require('http'), fs = require('fs');
const listen = (status, body) => new Promise((resolve) => { const server = http.createServer((req,res)=>{res.writeHead(status,{'content-type':'text/plain'});res.end(body)}); server.listen(0,'127.0.0.1',()=>status ? resolve(server.address().port) : (resolve(server.address().port), server.close())); });
Promise.all([listen(200,'healthy'),listen(426),listen(503),listen(0)]).then(([port,upgradePort,errorPort,closedPort])=>{fs.writeFileSync('listener.tmp',JSON.stringify({port,upgradePort,errorPort,closedPort,pid:process.pid}));fs.renameSync('listener.tmp','listener.json')});`);

const supervisorModule = await import(pathToFileURL(path.join(root, 'dist/gateway/process/supervisor.js')).href);
const executor = await import(pathToFileURL(path.join(root, 'dist/gateway/agents-runtime/subagent-executor.js')).href);
const supervisor = supervisorModule.getProcessSupervisor();
const run = await supervisor.spawn({ command: 'node server.js', cwd: fixture, mode: 'background', captureOutput: true });
try {
  let payload;
  // Login shell startup can be slow on a cold Mac. This is separate from
  // the short process_wait budget exercised after the server is listening.
  const startupDeadline = Date.now() + 30_000;
  let port, upgradePort, errorPort, closedPort, pid;
  while (!port && Date.now() < startupDeadline) {
    if (fs.existsSync(portFile)) {
      ({ port, upgradePort, errorPort, closedPort, pid } = JSON.parse(fs.readFileSync(portFile, 'utf8')));
      break;
    }
    if (supervisor.get(run.runId)?.state === 'exited') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(port && pid, `fixture failed to start: ${supervisor.log(run.runId, 1000).stderr}`);
  const deadline = Date.now() + 5_000;
  do {
    const status = await executor.executeTool('process_status', { runId: run.runId, port, health_url: `http://127.0.0.1:${port}/` }, root, {}, 'workspace_health_test');
    payload = JSON.parse(status.result);
    if (payload.verdict === 'running_and_healthy' && (payload.listening_socket || process.platform !== 'win32')) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  assert.equal(payload.verdict, 'running_and_healthy');
  assert.equal(payload.service_health.status, 200);
  const canProbe = process.platform === 'win32' ||
    spawnSync(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN']).status === 0;
  if (canProbe || payload.listening_socket) assert.deepEqual(payload.listening_socket, { LocalAddress: '127.0.0.1', LocalPort: port, OwningProcess: pid });
  assert.equal(payload.process.command, 'node server.js');
  assert.ok('stderr' in payload.recent_output);
  const verdict = async (args) => JSON.parse((await executor.executeTool('process_status', { runId: run.runId, ...args }, root, {}, 'workspace_health_test')).result).verdict;
  assert.equal(await verdict({ port: upgradePort }), 'running_and_listening', 'a WebSocket-only port answers 426');
  assert.equal(await verdict({ port: upgradePort, health_url: `http://127.0.0.1:${upgradePort}/` }), 'running_but_unhealthy', 'an explicit health URL is still judged');
  assert.equal(await verdict({ port: errorPort }), 'running_but_unhealthy', 'a server error is not healthy');
  assert.equal(await verdict({ port: closedPort }), 'running_but_unhealthy', 'nothing listening');
  const waitStarted = Date.now();
  const boundedWait = await executor.executeTool('process_wait', { runId: run.runId, timeoutMs: 1000 }, root, {}, 'workspace_health_test');
  assert.equal(boundedWait.error, false);
  assert.equal(boundedWait.extra?.stillRunning, true, 'a long-running process yields a status instead of hanging the agent');
  assert.ok(Date.now() - waitStarted < 2500, 'process_wait respects the requested short wait');
  console.log('PASS: supervised process liveness and HTTP service-health contract');
} finally {
  run.cancel('manual_cancel');
  await run.wait();
  fs.rmSync(fixture, { recursive: true, force: true });
}
