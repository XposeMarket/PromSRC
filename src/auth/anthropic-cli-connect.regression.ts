// Synthetic CLI only. No browser, credentials, shell profile or network access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-cli-flow-'));
  const old = { ...process.env };
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_APP_DATA_DIR = root;
  process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
  process.env.PROMETHEUS_CLAUDE_CLI = process.execPath;
  const cli = await import('./anthropic-cli-connect.js');
  const pty = require('node-pty');
  const original = pty.spawn;
  const value = 'sk-ant-oat01-' + 'F'.repeat(61) + '-_qa';
  const title = 'Your OAuth token (valid for 1 year):\r\n';
  const end = '\r\nStore this token securely. You will not see it again.';
  const paint = `${title}\x1b[33m${value.slice(0, 7)}\x1b[0m${value.slice(7, 24)}\r\n  ${value.slice(24, 47)}\x1b[1B\x1b[1G${value.slice(47)}\x1b[0m${end}`;
  const saved: string[] = [];
  const save = async (candidate: string) => { saved.push(candidate); return true; };
  const status = cli.getAnthropicCliConnectStatus;
  const writes: string[] = [];
  let emit = (_chunk: string) => {};
  let exit = (_event: { exitCode: number }) => {};
  try {
    assert.equal(cli.extractSetupToken(paint), value);
    assert.equal(cli.extractSetupToken(value + end), value);
    assert.equal(cli.extractSetupToken(title + value.slice(0, 60), false), null);
    assert.equal(cli.extractSetupToken(title + value.slice(0, 60)), null);
    assert.equal(cli.extractSetupToken(title + value + '\n' + value + end), null);
    assert.equal(cli.extractSetupToken(title + 'short' + end), null);
    assert.equal(cli.extractSetupToken(`\x1b]8;;https://example.test/${value}\x07prompt\x1b]8;;\x07`), null);
    assert.equal(cli.extractSetupToken('sk-ant-api' + 'd'.repeat(80)), null);
    pty.spawn = (_file: string, args: string[], opts: {env: {BROWSER: string}}) => {
      assert.deepEqual(args, ['setup-token']);
      fs.writeFileSync(path.join(path.dirname(opts.env.BROWSER), 'auth-url.txt'), 'https://claude.com/cai/oauth/authorize?state=fixture');
      return {
        onData: (fn: typeof emit) => { emit = fn; }, onExit: (fn: typeof exit) => { exit = fn; },
        write: (s: string) => writes.push(s), kill: () => {},
      };
    };
    const start = (persist = save) => cli.startAnthropicCliConnect(root, 'default', persist);
    start();
    assert.throws(() => cli.startAnthropicCliConnect(root, 'other', save), /Another Claude/);
    emit('https://claude.com/cai/oauth/authorize?redirect_uri=%');
    emit('20\r\n');
    await wait(360);
    assert.equal(status().state, 'awaiting_browser');
    cli.submitAnthropicCliCode('sample#state');
    assert.deepEqual(writes, ['sample#state']);
    await wait(180);
    assert.deepEqual(writes, ['sample#state', '\r']);
    for (let i = 0; i < paint.length; i += 7) emit(paint.slice(i, i + 7));
    exit({ exitCode: 0 });
    await wait(0);
    assert.equal(status().state, 'connected');
    assert.equal(status().authUrl, null);
    assert.deepEqual(saved, [value]);
    assert(!JSON.stringify(status()).includes(value));
    start();
    const oldEmit = emit, oldExit = exit;
    cli.cancelAnthropicCliConnect();
    oldEmit(paint); oldExit({ exitCode: 0 });
    assert.equal(status().state, 'cancelled');
    start();
    oldEmit(paint); oldExit({ exitCode: 0 });
    exit({ exitCode: 0 });
    assert.equal(status().state, 'failed');
    assert.doesNotMatch(String(status().error), /subscription is required/i);
    assert.equal(saved.length, 1);
    start(async () => { throw new Error(value); });
    emit(paint); exit({ exitCode: 0 });
    await wait(0);
    assert.equal(status().state, 'failed');
    assert(!JSON.stringify(status()).includes(value));
    start(); emit(paint); await wait(310); exit({ exitCode: 0 });
    assert.equal(status().state, 'connected');
    assert.deepEqual(saved, [value, value]);
    console.log('PASS Claude CLI: framed and legacy output, incomplete/ambiguous frames, code input, stale/cancelled PTY, vault failure, exactly-once save');
  } finally {
    cli.cancelAnthropicCliConnect();
    pty.spawn = original;
    process.env = old;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
