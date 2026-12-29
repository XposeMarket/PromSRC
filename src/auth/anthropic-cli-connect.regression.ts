// Synthetic CLI only. No browser, credentials, shell profile or network access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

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
  async function settled() {
    for (let i = 0; i < 100 && !status().finishedAt; i++) await wait(10);
    assert.ok(status().finishedAt, 'terminal drain did not settle');
  }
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
    // A window left on an older sign-in cannot feed or stop this one.
    assert.match(String(cli.submitAnthropicCliCode(value, 'claude_older').error), /replaced/);
    assert.equal(cli.cancelAnthropicCliConnect('claude_older').state, 'awaiting_browser');
    assert.deepEqual([saved, writes], [[], []]);
    cli.submitAnthropicCliCode('sample#state', String(status().id));
    assert.deepEqual(writes, ['sample#state']);
    await wait(180);
    assert.deepEqual(writes, ['sample#state', '\r']);
    for (let i = 0; i < paint.length; i += 7) emit(paint.slice(i, i + 7));
    exit({ exitCode: 0 });
    await settled();
    assert.equal(status().state, 'connected');
    assert.equal(status().authUrl, null);
    assert.deepEqual(saved, [value]);
    assert(!JSON.stringify(status()).includes(value));
    start();
    const oldEmit = emit, oldExit = exit;
    cli.cancelAnthropicCliConnect(String(status().id));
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
    await settled();
    assert.equal(status().state, 'failed');
    assert(!JSON.stringify(status()).includes(value));
    start(); emit(paint); await wait(310); exit({ exitCode: 0 });
    assert.equal(status().state, 'connected');
    assert.deepEqual(saved, [value, value]);
    // Ink keeps cells already painted on an earlier screen, even inside the
    // credential and anchors. The final set of writes alone is NOT the text.
    const prior = ['Authorizing', ' '.repeat(10) + title[10], ' '.repeat(24) + value[24], '    e'].join('\r\n');
    const edit = (row: number, line: string, keep: number) =>
      `\x1b[${row};1H${line.slice(0, keep)}\x1b[${keep + 2}G${line.slice(keep + 1)}\x1b[K`;
    const redraw = '\x1b[1;1H✓ Long-lived authentication token created successfully!\x1b[K'
      + edit(2, title.trim(), 10) + edit(3, value, 24) + edit(4, end.trim(), 4);
    const replay = async (first: string, last: string, code = 0) => {
      start(); emit(first);
      for (let i = 0; i < last.length; i += 3) emit(last.slice(i, i + 3));
      exit({ exitCode: code }); // race the final asynchronous terminal write
      await settled();
      assert(!JSON.stringify(status()).includes(value.slice(0,20)));
      return status().state;
    };
    assert.equal(await replay(prior, redraw), 'connected');
    assert.deepEqual(saved, [value, value, value], 'the skipped character survives');
    assert.equal(await replay(prior.replace(value[24], ' '), redraw), 'failed', 'a real hole must not be removed');
    assert.equal(await replay(prior, redraw, 1), 'failed');
    assert.equal(await replay('', title + value + '\r\n'), 'failed');
    assert.equal(await replay('', title + value + '\r\n' + value + end), 'failed');
    assert.equal(await replay('', title + value + end + '\x1b[2J\x1b[HCancelled'), 'failed', 'erased frames never fall back to raw bytes');
    assert.equal(await replay('', value + '\r\n'), 'connected', 'legacy plain token at clean exit');
    assert.deepEqual(saved, [value, value, value, value]);
    assert.equal(await replay('', value + '\r\n\r\nDone\r\n'), 'connected');
    assert.equal(saved.pop(), value, 'a status word after a blank row is not part of the legacy credential');
    start(); emit(prior + redraw); cli.cancelAnthropicCliConnect(); exit({exitCode:0}); await wait(20);
    assert.equal(status().state, 'cancelled'); assert.equal(saved.length, 4);

    // Two windows of the UI against the one sign-in the gateway can run.
    const routes: Record<string, (body: any) => unknown> = {
      start: (body) => cli.startAnthropicCliConnect(root, body.accountId, save),
      status: () => status(),
      cancel: (body) => cli.cancelAnthropicCliConnect(body.id),
    };
    Object.assign(globalThis, {
      window: { open: () => {} },
      fetch: async (url: string, init: any) => {
        const reply = (httpStatus: number, body: unknown) => ({ ok: httpStatus < 400, status: httpStatus, json: async () => body });
        try { return reply(200, routes[url.split('/').pop()!](init.body ? JSON.parse(init.body) : {})); }
        catch (error: any) { return reply(500, { success: false, error: error.message }); }
      },
    });
    const openWindow = (name: string) => {
      const copy = path.join(root, `window-${name}.mjs`); // its own module, so its own state
      fs.copyFileSync(path.resolve('web-ui/src/onboarding/claude-connect.js'), copy);
      return import(pathToFileURL(copy).href);
    };
    const [a, b] = [await openWindow('a'), await openWindow('b')];
    assert.notEqual(a.cancelClaudeConnect, b.cancelClaudeConnect, 'separate windows');
    const first = { cancelled: false };
    const firstRun = a.connectClaudeOneClick({ accountId: 'one', signal: first });
    await wait(20);
    const firstId = status().id;
    await assert.rejects(b.connectClaudeOneClick({ accountId: 'two' }), /Another Claude/);
    assert.match((await b.submitClaudeCode(value)).error, /No Claude sign-in/);
    await b.cancelClaudeConnect();
    assert.deepEqual([status().id, status().finishedAt], [firstId, null], 'a refused window cannot end the sign-in of another');
    // Cancel, then connect again before the first loop has noticed.
    first.cancelled = true;
    await a.cancelClaudeConnect();
    const second = { cancelled: false };
    const secondRun = a.connectClaudeOneClick({ accountId: 'one', signal: second });
    assert.equal((await firstRun).state, 'cancelled');
    assert.notEqual(status().id, firstId);
    assert.equal(status().finishedAt, null, 'the retry survives the end of the cancelled attempt');
    second.cancelled = true;
    await a.cancelClaudeConnect();
    assert.equal((await secondRun).state, 'cancelled');
    console.log('PASS Claude CLI: terminal diff repaints, cursor gaps, wrapped fields, drain/exit race, erased frames, legacy, stale/cancelled PTY, exactly-once save, two windows');
  } finally {
    cli.cancelAnthropicCliConnect();
    pty.spawn = original;
    process.env = old;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
