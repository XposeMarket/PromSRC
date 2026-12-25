import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCPManager, readJsonRpcResponse } from './mcp-manager.js';

const server = `
const events = [];
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  const text = value => reply({ content: [{ type: 'text', text: value }] });
  if (params?.name === 'events') return text(JSON.stringify(events));
  events.push({ id, method, params });
  if (method === 'initialize') reply({ protocolVersion: params.protocolVersion, capabilities: process.argv[2] === 'plain' ? {} : { tasks: { cancel: {}, requests: { tools: { call: {} } } } } });
  if (method === 'tools/list') reply({ tools: ['slow','silent','task','stop'].map((name, i) => ({ name, execution: { taskSupport: ['forbidden','forbidden','required','optional'][i] } })) });
  if (method === 'tools/call' && params.name === 'slow') {
    let progress = 0;
    const timer = setInterval(() => {
      send({ method: 'notifications/progress', params: { progressToken: params._meta.progressToken, progress: ++progress, total: 4, message: 'Rendering' } });
      if (progress === 4) { clearInterval(timer); text('rendered'); }
    }, 5000);
  }
  if (method === 'tools/call' && params.task) reply({ task: { taskId: params.name, status: 'working', pollInterval: 100 } });
  if (method === 'tools/call' && params.name === 'task' && !params.task) text('direct');
  if (method === 'tasks/get') reply({ taskId: params.taskId, status: 'completed' });
  if (method === 'tasks/result') text('finished');
  if (method === 'tasks/cancel') reply({ taskId: params.taskId, status: 'cancelled' });
});`;

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-progress-'));
  const manager = new MCPManager(dir);
  try {
    const script = join(dir, 'slow.cjs');
    writeFileSync(script, server);
    const cfg = { id: 'test', name: 'Test', command: 'node', args: [script], transport: 'stdio' as const, enabled: true, toolTimeoutSec: 8 };
    assert.equal(MCPManager.normalizeConfig({ ...cfg, toolTimeoutSec: 4000 })?.toolTimeoutSec, 3600);
    manager.upsertConfig(cfg);
    const connected = await manager.connect(cfg.id);
    assert.ok(connected.success, connected.error);
    // A server that never declared task support must not be sent task requests, whatever its tools say.
    manager.upsertConfig({ ...cfg, id: 'plain', args: [script, 'plain'] });
    assert.ok((await manager.connect('plain')).success);
    assert.equal((await manager.callTool('plain', 'task', {})).content[0].text, 'direct');
    const messages: string[] = [];
    const start = Date.now();
    const slow = manager.callTool('test', 'slow', {}, { toolCallId: 'row', sendSSE: (event, data) => {
      if (event === 'tool_progress' && data.toolCallId === 'row') messages.push(data.message);
    }});
    const silent = assert.rejects(manager.callTool('test', 'silent', {}), /Request timeout/).then(() => {
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 7800 && elapsed < 11000, `silent timeout after ${elapsed}ms`);
    });
    const task = await manager.callTool('test', 'task', {});
    assert.equal(task.content[0].text, 'finished');
    const stop = new AbortController();
    await assert.rejects(manager.callTool('test', 'stop', {}, {
      abortSignal: { aborted: false, signal: stop.signal }, sendSSE: () => stop.abort(),
    }), /stopped/);
    const [render] = await Promise.all([slow, silent]);
    assert.equal(render.content[0].text, 'rendered');
    assert.deepEqual(messages, ['Rendering 25%', 'Rendering 50%', 'Rendering 75%', 'Rendering 100%']);
    const events = JSON.parse((await manager.callTool('test', 'events', {})).content[0].text!);
    const find = (method: string) => events.find((e: any) => e.method === method);
    assert.ok(find('initialize').params.capabilities.tasks);
    const quiet = events.find((e: any) => e.params.name === 'silent');
    assert.equal(quiet.params.task, undefined);
    assert.equal(find('notifications/cancelled').params.requestId, quiet.id);
    assert.equal(find('tasks/get').params.taskId, 'task');
    assert.equal(find('tasks/result').params.taskId, 'task');
    assert.equal(find('tasks/cancel').params.taskId, 'stop');
    const stream = new Response('data: {"method":"notifications/progress"}\n\ndata: {"id":7,"result":{}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const received: string[] = [];
    assert.equal((await readJsonRpcResponse(stream, Infinity, msg => received.push(msg.method))).id, 7);
    assert.deepEqual(received, ['notifications/progress']);
    console.log('PASS MCP slow progress, concurrent silent cancellation, task result, Stop, SSE framing', Date.now() - start);
  } finally {
    await manager.disconnect('test');
    await manager.disconnect('plain');
    rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
