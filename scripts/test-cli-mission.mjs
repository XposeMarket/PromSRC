import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'prom cli mission '));
const bin = fileURLToPath(new URL('../bin/prometheus.js', import.meta.url));
let stream = '';
let request;
const server = http.createServer(async (req, res) => {
  if (req.url === '/api/health') return res.end('{}');
  let body = '';
  for await (const chunk of req) body += chunk;
  request = JSON.parse(body);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(stream);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const options = { cwd: directory, timeout: 30000, env: { ...process.env,
  PROMETHEUS_DATA_DIR: directory, PROMETHEUS_RUNTIME_DIR: path.join(directory, 'runtime'),
  PROMETHEUS_WORKSPACE_DIR: directory, PROMETHEUS_GATEWAY_PORT: String(server.address().port) } };
const run = () => {
  const result = promisify(execFile)(process.execPath, [bin, 'agent', 'inspect this repo'], options);
  result.child.stdin.end();
  return result;
};
try {
  stream = 'event: final\r\ndata: {"text":"Finished"}\r\n\r\ndata: {"type":"done"}\r\n\r\n';
  assert.match((await run()).stdout, /Finished/);
  assert.equal(request.workspacePath, directory);
  assert.equal(request.message, 'inspect this repo');
  for (stream of ['event: tool_result\ndata: {"result":"preliminary read"}\n\nevent: final\ndata: {"text":"Partial result"}\n\nevent: done\ndata: {"success":false}\n\n', 'data: {"type":"error","message":"provider failure"}\n\n',
    'event: final\ndata: {"text":"unfinished"}\n\n', 'event: done\ndata: {"success":false}\n\n']) {
    await assert.rejects(run(), { code: 1 });
  }
  console.log('CLI mission regression passed');
} finally {
  server.close();
  await rm(directory, { recursive: true, force: true });
}
