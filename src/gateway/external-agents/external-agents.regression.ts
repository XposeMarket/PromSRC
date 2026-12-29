/**
 * Stage 3 live Codex chats: regression test.
 *
 * Every Codex interaction runs against testkit/fake-codex-app-server.mjs. The
 * real `codex` is never launched and no model turn is ever run.
 */
import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const FAKE = path.join(__dirname, 'testkit', 'fake-codex-app-server.mjs');

function hashTree(root: string, skip: (rel: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (skip(rel)) continue;
      if (entry.isDirectory()) walk(full);
      else out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check: () => boolean, ms = 4000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-external-agents-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
  const logFile = path.join(root, 'fake-codex.log');
  const fakeEnv = (mode = 'ready') => ({ ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_LOG: logFile });
  const fakeCommand = () => ({ command: process.execPath, args: [FAKE], source: FAKE });
  const readLog = (): any[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '')
    .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

  const { CodexAdapter, looksLikeMissingThread, mapCodexServerRequest, plainCodexError } = await import('./adapters/codex');
  const requestedId = '01923456-789a-7000-8000-abcdef123456';
  const diagnostic = `thread not found: ${requestedId}`;
  assert.ok(looksLikeMissingThread(diagnostic, requestedId), diagnostic);
  assert.ok(!looksLikeMissingThread(diagnostic, requestedId.toUpperCase()));
  assert.ok(!looksLikeMissingThread(`${diagnostic} metadata`, requestedId));
  // Real Codex 0.163 hands a provider refusal through as JSON text: the chat shows the message inside it, and what to do.
  const refusal = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.", code: 'model_not_found' } });
  assert.strictEqual(plainCodexError(refusal), "The 'gpt-x' model is not supported when using Codex with a ChatGPT account. Choose another model for this chat, or update Codex.");
  assert.strictEqual(plainCodexError('usage limit reached'), 'usage limit reached');
  assert.strictEqual(plainCodexError('{not json'), '{not json');
  const pending = await import('./pending-requests');
  const types = await import('./types');
  const store = await import('./store');

  const adapters: any[] = [];
  const makeAdapter = (mode = 'ready', extra: Record<string, any> = {}) => {
    const adapter = new CodexAdapter({ resolveCommand: fakeCommand, env: fakeEnv(mode), clientVersion: 'test', requestTimeoutMs: 5000, interruptGraceMs: 1500, ...extra });
    adapters.push(adapter);
    return adapter;
  };

  try {
    // ── verify: ready / signed_out / not_installed / start failure / too old ──
    {
      const ready = await makeAdapter('ready').verify();
      assert.strictEqual(ready.status, 'ready');
      assert.strictEqual(ready.version, '0.163.0');
      assert.match(ready.statusText, /^Connected · v0\.163\.0 · ChatGPT Plus$/);
      assert.deepStrictEqual(ready.account, { kind: 'chatgpt', label: 'ChatGPT Plus' });
      assert.ok(!JSON.stringify(ready).includes('someone@example.com'), 'email never leaves the adapter');

      const signedOut = await makeAdapter('signed_out').verify();
      assert.strictEqual(signedOut.status, 'signed_out');
      assert.match(signedOut.statusText, /codex login/);

      const missing = await new CodexAdapter({ resolveCommand: () => null }).verify();
      assert.strictEqual(missing.status, 'not_installed');

      const crash = await makeAdapter('crash_on_start').verify();
      assert.strictEqual(crash.status, 'error');
      assert.match(crash.statusText, /^Couldn't start Codex: /);

      const old = await new CodexAdapter({ resolveCommand: fakeCommand, readVersion: async () => ({ version: '0.10.0', ok: true }) }).verify();
      assert.strictEqual(old.status, 'too_old');
      for (const adapter of adapters) await adapter.shutdown();
    }

    // ── store holds no token or full email ──
    {
      store.setExternalAgentStorePathForTests(path.join(root, 'external-agents.json'));
      store.updateExternalAgentEntry('codex', {
        enabled: true, lastStatus: 'ready', lastStatusText: 'Connected', version: '0.163.0',
        accountKind: 'chatgpt', accountLabel: 'someone@example.com',
        ...( { token: 'sk-abcdefghijklmnopqrstuvwxyz0123456789' } as any),
      });
      const raw = fs.readFileSync(path.join(root, 'external-agents.json'), 'utf8');
      assert.ok(!raw.includes('@'), 'no email on disk');
      assert.ok(!/sk-|token/i.test(raw), 'no token on disk');
      assert.strictEqual(JSON.parse(raw).agents.codex.enabled, true);
    }

    // ── lone surrogate text is cut safely ──
    {
      const bad = `ok\uD83D tail \uDE00 end 😀`;
      const clean = types.sanitizeAgentText(bad);
      assert.strictEqual(clean, 'ok tail  end 😀');
      assert.strictEqual(types.sanitizeAgentText('a😀b', 2), 'a');
    }

    // Review: identity is bound before prompt submission; cancelling at binding sends no prompt.
    {
      const a = makeAdapter();
      fs.writeFileSync(logFile, '');
      const abort = new AbortController();
      let bound = '';
      const result = await a.runTurn({ sessionId: 'bind-stop', cwd: workspace, text: 'must not send', signal: abort.signal,
        emit: () => {}, requestUser: async () => ({ optionId: 'decline' }),
        onSessionBound: (id) => { bound = id; assert.ok(!readLog().some((x) => x.method === 'turn/start')); abort.abort(); },
      });
      assert.ok(bound);
      assert.equal(result.status, 'interrupted');
      assert.ok(!readLog().some((x) => x.method === 'turn/start'));
      await a.shutdown();
    }
    // Unanswered request cards expire on normal completion and process death.
    for (const text of ['PENDING_END', 'PENDING_CRASH']) {
      const a = makeAdapter();
      let seen = false;
      await a.runTurn({ sessionId: text, cwd: workspace, text, signal: new AbortController().signal, emit: () => {},
        requestUser: (card, opts) => { seen = true; return pending.createPendingRequest({ ...card, agentId: 'codex', sessionId: text }, { signal: opts?.signal, cancelResponse: { optionId: 'decline' } }); },
      });
      assert.equal(seen, true);
      assert.equal(pending.listPendingRequests(text).length, 0, 'terminal turn cannot retain answerable cards');
      await a.shutdown();
    }

    // ── first turn: thread/start with ONLY cwd; deltas in order; second turn reuses the thread ──
    const adapter = makeAdapter('ready');
    let threadId = '';
    {
      fs.writeFileSync(logFile, '');
      const events: any[] = [];
      const controller = new AbortController();
      const result = await adapter.runTurn({
        sessionId: 's1', cwd: workspace, text: 'hi', signal: controller.signal,
        emit: (event) => events.push(event),
        requestUser: async () => { throw new Error('no requests expected'); },
      });
      assert.strictEqual(result.status, 'completed');
      assert.strictEqual(result.finalText, 'Hello world');
      assert.strictEqual(result.model, 'fake-model');
      threadId = result.upstreamSessionId;
      assert.ok(threadId.startsWith('thr-'));
      const sent = readLog();
      const init = sent.find((m) => m.method === 'initialize');
      assert.deepStrictEqual(init.params, { clientInfo: { name: 'prometheus', title: 'Prometheus', version: 'test' }, capabilities: { experimentalApi: false } });
      assert.ok(sent.some((m) => m.method === 'initialized' && m.id === undefined));
      const start = sent.find((m) => m.method === 'thread/start');
      assert.deepStrictEqual(Object.keys(start.params), ['cwd'], 'thread/start carries only cwd');
      assert.strictEqual(start.params.cwd, workspace);
      const turn = sent.find((m) => m.method === 'turn/start');
      assert.deepStrictEqual(turn.params, { threadId, input: [{ type: 'text', text: 'hi', text_elements: [] }] });
      for (const forbidden of ['baseInstructions', 'developerInstructions', 'model', 'approvalPolicy', 'sandbox', 'sandboxPolicy', 'effort', 'personality']) {
        assert.ok(!sent.some((m) => m.params && Object.prototype.hasOwnProperty.call(m.params, forbidden)), `never sends ${forbidden}`);
      }
      const order = events.map((e) => e.type === 'text_delta' ? `t:${e.text}` : e.type === 'state' ? `s:${e.phase}` : e.type);
      assert.deepStrictEqual(order, ['s:starting', 's:running', 'item_started', 'item_completed', 'reasoning_delta', 't:Hello', 't: world', 'usage']);
      const done = events.find((e) => e.type === 'item_completed');
      assert.deepStrictEqual({ kind: done.kind, ok: done.ok, exitCode: done.exitCode }, { kind: 'command', ok: true, exitCode: 0 });

      fs.writeFileSync(logFile, '');
      const second = await adapter.runTurn({
        sessionId: 's1', upstreamSessionId: threadId, cwd: workspace, text: 'again', signal: new AbortController().signal,
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      assert.strictEqual(second.upstreamSessionId, threadId);
      const sent2 = readLog();
      assert.ok(!sent2.some((m) => m.method === 'thread/start' || m.method === 'thread/resume'), 'second turn reuses the loaded thread');
      assert.strictEqual(sent2.filter((m) => m.method === 'turn/start').length, 1);
    }

    // ── simulated restart: new process, thread/resume, and NO prompt by itself ──
    {
      await adapter.shutdown();
      assert.strictEqual(adapter.isRunning(), false);
      fs.writeFileSync(logFile, '');
      const restarted = makeAdapter('ready');
      const verified = await restarted.verify(); // a status check after restart must not resend anything
      assert.strictEqual(verified.status, 'ready');
      assert.ok(!readLog().some((m) => m.method === 'turn/start' || m.method === 'thread/resume'), 'restart alone sends no prompt');
      const events: any[] = [];
      const result = await restarted.runTurn({
        sessionId: 's1', upstreamSessionId: threadId, cwd: workspace, text: 'after restart', signal: new AbortController().signal,
        emit: (event) => events.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      assert.strictEqual(result.status, 'completed');
      assert.strictEqual(result.finalText, 'Hello world', 'stale replayed previous-turn events must not hijack the resumed turn');
      assert.notStrictEqual(result.upstreamTurnId, 'turn-previous');
      const sent = readLog();
      const resume = sent.find((m) => m.method === 'thread/resume');
      assert.deepStrictEqual(resume.params, { threadId, excludeTurns: true });
      const turns = sent.filter((m) => m.method === 'turn/start');
      assert.strictEqual(turns.length, 1);
      assert.strictEqual(turns[0].params.input[0].text, 'after restart', 'only the new user message is sent');
      assert.ok(events.some((e) => e.type === 'state' && e.phase === 'resuming'));

      const missing = await restarted.runTurn({
        sessionId: 's1', upstreamSessionId: 'missing-thread', cwd: workspace, text: 'x', signal: new AbortController().signal,
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      assert.strictEqual(missing.upstreamMissing, true);
      assert.match(String(missing.error), /can't find this session/);
      assert.ok(!readLog().some((m) => m.method === 'thread/start'), 'a missing session is never silently replaced');
      const resumeErrors = [];
      for (const [id, diagnostic] of [['bad-config', 'Configured profile not found'], ['bad-metadata', 'missing thread metadata'], ['bad-option', 'unknown thread option']]) {
        const result = await restarted.runTurn({
          sessionId: 's1', upstreamSessionId: id, cwd: workspace, text: 'retry', signal: new AbortController().signal,
          emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
        });
        resumeErrors.push({ diagnostic, error: result.error, status: result.status, upstreamMissing: result.upstreamMissing });
      }
      assert.deepStrictEqual(resumeErrors, resumeErrors.map(({ diagnostic }) => ({ diagnostic, error: diagnostic, status: 'failed', upstreamMissing: undefined })));
      await restarted.shutdown();
    }

    // ── interrupt: turn/interrupt to the same thread+turn, partial text kept ──
    {
      fs.writeFileSync(logFile, '');
      const slow = makeAdapter('ready');
      const controller = new AbortController();
      const events: any[] = [];
      const running = slow.runTurn({
        sessionId: 's2', cwd: workspace, text: 'SLOW please', signal: controller.signal,
        emit: (event) => events.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      await waitFor(() => events.some((e) => e.type === 'text_delta'));
      await assert.rejects(slow.steerTurn('another-session', 'wrong chat'), /No active Codex/);
      await slow.steerTurn('s2', 'change direction');
      const steers = readLog().filter(m => m.method === 'turn/steer');
      assert.strictEqual(steers.length, 1);
      assert.deepStrictEqual(steers[0].params.input, [{ type: 'text', text: 'change direction', text_elements: [] }]);
      await assert.rejects(slow.steerTurn('s2', 'REFUSE'), /steer refused/);
      assert.strictEqual(readLog().filter(m => m.method === 'turn/start').length, 1);
      controller.abort('operator_abort');
      const result = await running;
      await assert.rejects(slow.steerTurn('s2', 'too late'), /No active Codex/);
      assert.strictEqual(result.status, 'interrupted');
      assert.strictEqual(result.finalText, 'partial answer');
      const interrupt = readLog().find((m) => m.method === 'turn/interrupt');
      assert.ok(interrupt, 'turn/interrupt was sent');
      assert.deepStrictEqual(interrupt.params, { threadId: result.upstreamSessionId, turnId: result.upstreamTurnId });
      assert.ok(pidAlive(slow.processId()), 'a confirmed stop with nothing running keeps the app-server warm');
      await slow.shutdown();
    }

    // ── Codex refuses its own configured model and no model was picked: one retry with a listed model, in the same thread ──
    {
      fs.writeFileSync(logFile, '');
      const retried = makeAdapter('ready');
      const events: any[] = [];
      const result = await retried.runTurn({
        sessionId: 's2m', cwd: workspace, text: 'BADMODEL please', signal: new AbortController().signal,
        emit: (event) => events.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      assert.strictEqual(result.status, 'completed');
      assert.strictEqual(result.fallbackModel, 'gpt-6-astra');
      assert.strictEqual(result.model, 'gpt-6-astra');
      const notices = events.filter((e) => e.type === 'notice' && String(e.text).includes("isn't available in this Codex version"));
      assert.strictEqual(notices.length, 1, 'the user is told which model the chat switched to');
      const turns = readLog().filter((m) => m.method === 'turn/start');
      assert.strictEqual(turns.length, 2, 'exactly one retry');
      assert.strictEqual(turns[0].params.model, undefined, 'the first attempt uses the model Codex is configured with');
      assert.strictEqual(turns[1].params.model, 'gpt-6-astra');
      assert.strictEqual(turns[1].params.threadId, result.upstreamSessionId, 'the retry stays in the same thread');
      await retried.shutdown();
    }

    // ── A model the user picked is never swapped out: the refusal is shown with what to do ──
    {
      fs.writeFileSync(logFile, '');
      const refused = makeAdapter('ready');
      const result = await refused.runTurn({
        sessionId: 's2n', cwd: workspace, text: 'BADMODEL please', model: 'refused-model', signal: new AbortController().signal,
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      assert.strictEqual(result.status, 'failed');
      assert.strictEqual(result.fallbackModel, undefined);
      assert.match(String(result.error), /Choose another model for this chat, or update Codex\.$/);
      assert.strictEqual(readLog().filter((m) => m.method === 'turn/start').length, 1, 'no retry');
      await refused.shutdown();
    }

    // ── The one retry starts, then fails: its own error, answer and turn are what the user gets ──
    {
      fs.writeFileSync(logFile, '');
      const retryFails = makeAdapter('ready');
      const result = await retryFails.runTurn({
        sessionId: 's2f', cwd: workspace, text: 'BADMODEL RETRYFAIL please', signal: new AbortController().signal,
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      const turns = readLog().filter((m) => m.method === 'turn/start');
      assert.strictEqual(turns.length, 2, 'exactly one retry');
      assert.strictEqual(turns[1].params.model, 'gpt-6-astra');
      assert.strictEqual(result.status, 'failed');
      assert.match(String(result.error), /retry usage limit with gpt-6-astra/, "the retry's error, not the first attempt's refusal");
      assert.strictEqual(result.finalText, 'retry partial gpt-6-astra');
      assert.strictEqual(result.upstreamTurnId, 'turn-2', "the retry's turn");
      assert.strictEqual(result.fallbackModel, 'gpt-6-astra', 'the retry did work, so the model was accepted');
      await retryFails.shutdown();
    }


    // ── Stop while a command runs: Codex confirms the stop but leaves the command going, so its process tree is ended ──
    {
      const runner = makeAdapter('ready');
      const controller = new AbortController();
      const events: any[] = [];
      const running = runner.runTurn({
        sessionId: 's2r', cwd: workspace, text: 'RUNCMD please', signal: controller.signal,
        emit: (event) => events.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      await waitFor(() => events.some((e) => e.type === 'text_delta'));
      const commandPid = Number(String(events.find((e) => e.type === 'text_delta').text).replace('child=', ''));
      const serverPid = runner.processId();
      assert.ok(pidAlive(commandPid), 'the command is running before Stop');
      controller.abort('operator_abort');
      const result = await running;
      assert.strictEqual(result.status, 'interrupted');
      const next = await runner.runTurn({
        sessionId: 's2r', upstreamSessionId: result.upstreamSessionId, cwd: workspace, text: 'hi there', signal: new AbortController().signal,
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      assert.strictEqual(next.status, 'completed', 'the chat carries on in a new app-server');
      assert.ok(!pidAlive(serverPid), 'the app-server that ran the command is ended');
      // Ending the commands with it needs a process-tree kill, which exists on Windows only.
      if (process.platform === 'win32') assert.ok(!pidAlive(commandPid), 'the command Codex started is ended with it');
      else { try { process.kill(commandPid); } catch { /* already gone */ } }
      await runner.shutdown();
    }

    // ── a stop Codex never confirms: the app-server is ended, not left running behind "Stopped" ──
    {
      const stuck = makeAdapter('ready', { interruptGraceMs: 300 });
      const controller = new AbortController();
      const events: any[] = [];
      const running = stuck.runTurn({
        sessionId: 's2b', cwd: workspace, text: 'STUCK please', signal: controller.signal,
        emit: (event) => events.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      await waitFor(() => events.some((e) => e.type === 'text_delta'));
      const pid = stuck.processId();
      assert.ok(pidAlive(pid), 'app-server is running before Stop');
      controller.abort('operator_abort');
      const result = await running;
      assert.strictEqual(result.status, 'interrupted');
      assert.strictEqual(result.finalText, 'partial answer');
      // The same chat's next message waits until the old process is confirmed gone, then runs on a fresh one.
      const next = await stuck.runTurn({
        sessionId: 's2b', upstreamSessionId: result.upstreamSessionId, cwd: workspace, text: 'hi there', signal: new AbortController().signal,
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      assert.ok(!pidAlive(pid), 'an unconfirmed stop ends the app-server before anything new starts');
      assert.notStrictEqual(stuck.processId(), pid, 'the next message runs on a fresh app-server');
      assert.notStrictEqual(next.status, 'interrupted');
      await stuck.shutdown();
      assert.strictEqual(stuck.isRunning(), false);
    }

    // ── Stop lands just before a command's start is reported: that command still counts as running at Stop ──
    {
      const late = makeAdapter('ready');
      const controller = new AbortController();
      const events: any[] = [];
      const running = late.runTurn({
        sessionId: 's2l', cwd: workspace, text: 'LATECMD please', signal: controller.signal,
        emit: (event) => events.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      await waitFor(() => events.some((e) => e.type === 'text_delta'));
      const serverPid = late.processId();
      controller.abort('operator_abort');
      const result = await running;
      assert.strictEqual(result.status, 'interrupted');
      const started = events.find((e) => e.type === 'text_delta' && String(e.text).includes('child='));
      assert.ok(started, 'the command started after Stop was asked for');
      const commandPid = Number(String(started.text).replace(/^[\s\S]*child=/, ''));
      await waitFor(() => !pidAlive(serverPid));
      if (process.platform === 'win32') await waitFor(() => !pidAlive(commandPid));
      else { try { process.kill(commandPid); } catch { /* already gone */ } }
      await late.shutdown();
    }

    // ── Stop on one chat never ends another chat's turn: each running turn has its own app-server ──
    {
      const pair = makeAdapter('ready', { interruptGraceMs: 300 });
      const turn = (sessionId: string, text: string, signal: AbortSignal, events: any[], upstreamSessionId?: string) => pair.runTurn({
        sessionId, cwd: workspace, text, signal, ...(upstreamSessionId ? { upstreamSessionId } : {}),
        emit: (event) => events.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      const stopStuck = new AbortController();
      const stuckEvents: any[] = [];
      const otherEvents: any[] = [];
      const stuckTurn = turn('iso-a', 'STUCK please', stopStuck.signal, stuckEvents);
      await waitFor(() => stuckEvents.some((e) => e.type === 'text_delta'));
      const otherTurn = turn('iso-b', 'LONG please', new AbortController().signal, otherEvents);
      await waitFor(() => otherEvents.some((e) => e.type === 'text_delta'));
      const [stuckPid, otherPid] = pair.processIds();
      assert.ok(stuckPid && otherPid && stuckPid !== otherPid, 'two chats working at once run in two app-servers');
      stopStuck.abort('operator_abort');
      const stopped = await stuckTurn;
      assert.strictEqual(stopped.status, 'interrupted');
      const other = await otherTurn;
      assert.strictEqual(other.status, 'completed', 'the other chat finishes its turn');
      assert.strictEqual(other.finalText, 'finished fine');
      assert.ok(!other.error);
      assert.ok(pidAlive(otherPid), 'the other chat keeps its app-server');
      // The stopped chat's next message runs once its old process is gone, without touching the other one.
      const again = await turn('iso-a', 'hi there', new AbortController().signal, [], stopped.upstreamSessionId);
      assert.ok(!pidAlive(stuckPid), 'only the stuck chat lost its app-server');
      assert.strictEqual(again.status, 'completed');
      await pair.shutdown();
      assert.strictEqual(pair.isRunning(), false);
      assert.ok(!pidAlive(otherPid), 'shutdown ends every app-server');
    }

    // Switching B → A → B during A's turn must never contend for B's writer.
    {
      const mover = makeAdapter('ready');
      const run = (sessionId: string, text: string, upstreamSessionId?: string) => mover.runTurn({
        sessionId, cwd: workspace, text, signal: new AbortController().signal, ...(upstreamSessionId ? { upstreamSessionId } : {}),
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      const b1 = await run('mv-b', 'hello');
      const first = mover.processIds();
      assert.strictEqual(first.length, 1);
      const a1 = await run('mv-a', 'hello');
      assert.ok(!mover.processIds().includes(first[0]), 'a new chat must not inherit another thread’s writer');
      // A is working when B's next message arrives; B must resume its original thread.
      const longEvents: any[] = [];
      const aLong = mover.runTurn({
        sessionId: 'mv-a', upstreamSessionId: a1.upstreamSessionId, cwd: workspace, text: 'LONG please', signal: new AbortController().signal,
        emit: (event) => longEvents.push(event), requestUser: async () => ({ optionId: 'cancel' }),
      });
      await waitFor(() => longEvents.some((e) => e.type === 'text_delta'));
      const b2 = await run('mv-b', 'hello again', b1.upstreamSessionId);
      assert.strictEqual(b2.status, 'completed');
      assert.strictEqual(b2.upstreamSessionId, b1.upstreamSessionId);
      assert.ok(!pidAlive(first[0]), 'previous writer released before B resumed');
      assert.strictEqual((await aLong).status, 'completed');
      await waitFor(() => !pidAlive(first[0]));
      const now = mover.processIds();
      assert.strictEqual(now.length, 1, 'the process holding an out-of-date copy of chat B is closed after its turn');
      assert.notStrictEqual(now[0], first[0]);
      await mover.shutdown();
    }

    // ── command approval: options = upstream decisions, answer reaches the same JSON-RPC id, no Prometheus grant ──
    {
      const skipNoise = (rel: string) => rel.startsWith('workspace') || rel.endsWith('.log') || rel === 'external-agents.json';
      const before = hashTree(root, skipNoise);
      fs.writeFileSync(logFile, '');
      const approver = makeAdapter('ready');
      const cards: any[] = [];
      const result = await approver.runTurn({
        sessionId: 's3', cwd: workspace, text: 'APPROVAL please', signal: new AbortController().signal,
        emit: () => undefined,
        requestUser: (card, opts) => pending.createPendingRequest(
          { ...card, agentId: 'codex', sessionId: 's3' },
          {
            onRequest: (request) => {
              cards.push(request);
              setTimeout(() => {
                const answered = pending.respondToPendingRequest(request.requestId, { optionId: 'acceptForSession' }, { sessionId: 's3', agentId: 'codex' });
                assert.ok(answered.ok);
              }, 5);
            },
            signal: opts?.signal,
            cancelResponse: opts?.cancelResponse || { optionId: 'cancel' },
          },
        ),
      });
      assert.strictEqual(cards.length, 1);
      assert.deepStrictEqual(cards[0].options.map((o: any) => o.id), ['accept', 'acceptForSession', 'decline', 'cancel']);
      assert.strictEqual(cards[0].detail.command, 'npm test');
      assert.strictEqual(result.finalText, 'decision=acceptForSession');
      const answer = readLog().find((m) => m.id === 'srv-1' && m.method === undefined);
      assert.deepStrictEqual(answer.result, { decision: 'acceptForSession' }, 'answer went to the same upstream request id');
      // Answered twice, unknown id, wrong session: nothing changes.
      assert.strictEqual(pending.respondToPendingRequest(cards[0].requestId, { optionId: 'accept' }).ok, false);
      assert.strictEqual((pending.respondToPendingRequest('nope', { optionId: 'accept' }) as any).status, 404);
      const after = hashTree(root, skipNoise);
      assert.deepStrictEqual(after, before, 'no Prometheus approval/permission store was written');
      await approver.shutdown();
    }

    // ── a request with an option Codex did not offer is refused ──
    {
      const waiting = pending.createPendingRequest(
        { kind: 'command', title: 't', detail: {}, options: [{ id: 'accept', label: 'Allow', kind: 'allow_once' }], agentId: 'codex', sessionId: 's9' },
        { cancelResponse: { optionId: 'cancel' } },
      );
      const listed = pending.listPendingRequests('s9');
      assert.strictEqual(listed.length, 1);
      const bad = pending.respondToPendingRequest(listed[0].requestId, { optionId: 'always_allow' });
      assert.strictEqual((bad as any).status, 400);
      assert.strictEqual((pending.respondToPendingRequest(listed[0].requestId, { optionId: 'accept' }, { sessionId: 'other' }) as any).status, 404);
      assert.strictEqual(pending.cancelPendingRequests({ sessionId: 's9' }), 1);
      assert.deepStrictEqual(await waiting, { optionId: 'cancel' }, 'cancel never picks an allow option');
    }

    // ── unknown server request is declined, not hung ──
    {
      fs.writeFileSync(logFile, '');
      const unknown = makeAdapter('ready');
      const events: any[] = [];
      const result = await unknown.runTurn({
        sessionId: 's4', cwd: workspace, text: 'UNKNOWN thing', signal: new AbortController().signal,
        emit: (event) => events.push(event), requestUser: async () => { throw new Error('must not ask'); },
      });
      assert.strictEqual(result.status, 'completed');
      assert.strictEqual(result.finalText, 'declined-ok');
      assert.ok(events.some((e) => e.type === 'notice' && /declined/.test(e.text)));
      const reply = readLog().find((m) => m.id === 'srv-1' && m.method === undefined);
      assert.strictEqual(reply.error.code, -32601);
      await unknown.shutdown();
    }

    // ── pending requests are cancelled on abort; Codex gets `cancel` ──
    {
      fs.writeFileSync(logFile, '');
      const aborted = makeAdapter('ready');
      const controller = new AbortController();
      let seen = 0;
      const running = aborted.runTurn({
        sessionId: 's5', cwd: workspace, text: 'APPROVAL then stop', signal: controller.signal,
        emit: () => undefined,
        requestUser: (card, opts) => pending.createPendingRequest(
          { ...card, agentId: 'codex', sessionId: 's5' },
          { onRequest: () => { seen += 1; }, signal: opts?.signal, cancelResponse: opts?.cancelResponse || { optionId: 'cancel' } },
        ),
      });
      await waitFor(() => seen === 1);
      assert.strictEqual(pending.listPendingRequests('s5').length, 1);
      controller.abort('operator_abort');
      const result = await running;
      assert.strictEqual(pending.listPendingRequests('s5').length, 0, 'no request left waiting');
      const reply = readLog().find((m) => m.id === 'srv-1' && m.method === undefined);
      assert.deepStrictEqual(reply.result, { decision: 'cancel' });
      assert.ok(['interrupted', 'completed'].includes(result.status));
      await aborted.shutdown();
    }

    // ── mapping: legacy + permissions + question shapes ──
    {
      const legacy = mapCodexServerRequest('execCommandApproval', { conversationId: 't', callId: 'c', approvalId: null, command: ['git', 'status'], cwd: '/r', reason: null, parsedCmd: [] })!;
      assert.strictEqual(legacy.card.detail.command, 'git status');
      assert.deepStrictEqual(legacy.toResult({ optionId: 'denied' }), { decision: { denied: { rejection: 'Declined in Prometheus.' } } });
      assert.deepStrictEqual(legacy.toResult({ optionId: 'bogus' }), { decision: 'abort' });
      const perm = mapCodexServerRequest('item/permissions/requestApproval', { threadId: 't', turnId: 'u', itemId: 'i', environmentId: null, startedAtMs: 0, cwd: '/r', reason: 'net', permissions: { network: { enabled: true }, fileSystem: null } })!;
      assert.deepStrictEqual(perm.toResult({ optionId: 'session' }), { permissions: { network: { enabled: true } }, scope: 'session' });
      assert.deepStrictEqual(perm.toResult({ optionId: 'deny' }), { permissions: {}, scope: 'turn' });
      // The card lists exactly what Allow grants; a grant too large to list can only be declined.
      assert.deepStrictEqual(perm.card.detail.grants, ['Network enabled: true']);
      const fsPerm = mapCodexServerRequest('item/permissions/requestApproval', { threadId: 't', turnId: 'u', itemId: 'i', cwd: '/r', permissions: { network: null, fileSystem: { write: ['C:/outside', 'D:/x'], read: [] } } })!;
      assert.deepStrictEqual(fsPerm.card.detail.grants, ['Files write: C:/outside', 'Files write: D:/x', 'Files read: none']);
      assert.deepStrictEqual(fsPerm.card.options.map((o) => o.id), ['turn', 'session', 'deny']);
      const huge = mapCodexServerRequest('item/permissions/requestApproval', { threadId: 't', turnId: 'u', itemId: 'i', cwd: '/r', permissions: { fileSystem: { write: Array.from({ length: 60 }, (_, i) => `/p/${i}`) } } })!;
      assert.deepStrictEqual(huge.card.options.map((o) => o.id), ['deny']);
      // A path is shown character for character: inner spaces are kept, and one that cannot be shown faithfully is decline-only.
      const spaced = mapCodexServerRequest('item/permissions/requestApproval', { threadId: 't', turnId: 'u', itemId: 'i', cwd: '/r', permissions: { fileSystem: { write: ['C:/My  Files/a'] } } })!;
      assert.deepStrictEqual(spaced.card.detail.grants, ['Files write: C:/My  Files/a']);
      assert.deepStrictEqual(spaced.card.options.map((o) => o.id), ['turn', 'session', 'deny']);
      for (const odd of ['C:/trailing ', ' C:/leading', 'C:/line\nbreak']) {
        const hidden = mapCodexServerRequest('item/permissions/requestApproval', { threadId: 't', turnId: 'u', itemId: 'i', cwd: '/r', permissions: { fileSystem: { write: [odd] } } })!;
        assert.deepStrictEqual(hidden.card.options.map((o) => o.id), ['deny'], `decline-only for ${JSON.stringify(odd)}`);
      }
      assert.match(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web-ui', 'src', 'styles', 'external-agents.css'), 'utf8'), /\.ea-card-grants[^{]*\{[^}]*white-space: pre-wrap/, 'grant lines keep their spaces on screen');
      assert.match(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web-ui', 'src', 'chat', 'external-agent-card.js'), 'utf8'), /<pre class="ea-card-grants">\$\{esc\(grants\.join\('\\n'\)\)\}<\/pre>/, 'the shared card renders every grant line, unaltered');
      const q = mapCodexServerRequest('item/tool/requestUserInput', { threadId: 't', turnId: 'u', itemId: 'i', isBlocking: true, questions: [{ id: 'q1', header: 'Pick', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: '' }] }] })!;
      assert.deepStrictEqual(q.toResult({ optionId: 'submit', answers: { q1: ['A'] } }), { answers: { q1: { answers: ['A'] } } });
      assert.strictEqual(mapCodexServerRequest('item/tool/call', {}), null);
    }

    // ── restart handover: idle processes close now, a running turn finishes first ──
    {
      const old = makeAdapter('ready');
      const turn = (sessionId: string, text: string) => old.runTurn({
        sessionId, cwd: workspace, text, signal: new AbortController().signal,
        emit: () => undefined, requestUser: async () => ({ optionId: 'cancel' }),
      });
      await turn('h1', 'hello');
      const [warm] = old.processIds();
      assert.ok(pidAlive(warm), 'one idle process stays warm without a handover');
      const long = turn('h2', 'LONG one');
      const other = turn('h3', 'hello');
      await waitFor(() => old.processIds().length >= 2);
      await other;
      old.releaseForHandoff();
      const busy = old.processIds();
      assert.strictEqual(busy.length, 1, 'only the busy process is left');
      assert.strictEqual((await long).status, 'completed', 'the running turn finishes');
      await waitFor(() => old.processIds().length === 0 && !pidAlive(warm) && !pidAlive(busy[0]), 6000);
      // A status or model question in progress still gets its answer; its process closes right after.
      const gone = async (agent: any, pids: number[]) => waitFor(() => agent.processIds().length === 0 && pids.every((pid) => !pidAlive(pid)), 6000);
      const seen: number[] = [];
      const ask = async (agent: any) => {
        const asked = agent.listModels({ cwd: workspace });
        const poll = setInterval(() => seen.push(...agent.processIds()), 1);
        try { assert.strictEqual((await asked).models.length, 2); } finally { clearInterval(poll); }
      };
      await ask(old); // asked after the handover
      await gone(old, seen);
      const starting = makeAdapter('ready');
      const early = ask(starting);
      starting.releaseForHandoff(); // its process is still starting
      await early;
      await gone(starting, seen);
      const answering = makeAdapter('ready');
      await answering.verify();
      const inUse = answering.processIds();
      const during = ask(answering);
      answering.releaseForHandoff();
      assert.deepStrictEqual(answering.processIds(), inUse, 'a process answering a question is not ended');
      await during;
      await gone(answering, [...seen, ...inUse]);
      // An agent first used after the handover knows about it too.
      const registry = await import('./registry');
      registry.setExternalAgentAdapterForTests(null);
      registry.releaseExternalAgentsForHandoff();
      assert.strictEqual((registry.getExternalAgentAdapter('codex') as any).handedOver, true);
      registry.setExternalAgentAdapterForTests(null);
      const registrySource = fs.readFileSync(path.join(__dirname, '..', 'server-v2.ts'), 'utf8');
      const hook = registrySource.slice(registrySource.indexOf('stopSchedulersForHandoff: () => {'));
      assert.ok(hook.slice(0, hook.indexOf('return handOverComputers()')).includes('releaseExternalAgentsForHandoff()'), 'the handover calls it');
    }

    // ── shutdown kills the child: no orphan ──
    {
      const live = makeAdapter('ready');
      await live.verify();
      const pid = live.processId();
      assert.ok(pidAlive(pid), 'app-server child is running');
      await live.shutdown();
      await waitFor(() => !pidAlive(pid), 5000);
      assert.strictEqual(live.isRunning(), false);
    }

    await runSessionChecks({ root, workspace, fakeCommand, fakeEnv, readLog, logFile });
    console.log('external-agents regression: ok');
  } finally {
    for (const adapter of adapters) await adapter.shutdown().catch(() => undefined);
    store.setExternalAgentStorePathForTests(null);
  }
}

/** Session binding + turn branch checks (fake app-server only). */
async function runSessionChecks(ctx: Record<string, any>): Promise<void> {
  const { root, workspace, fakeCommand, fakeEnv } = ctx;
  const sessions = await import('../session');
  const store = await import('./store');
  const registry = await import('./registry');
  const runner = await import('./turn-runner');
  const { CodexAdapter } = await import('./adapters/codex');
  store.setExternalAgentStorePathForTests(path.join(root, 'external-agents.json'));
  store.updateExternalAgentEntry('codex', { enabled: true, lastStatus: 'ready', lastStatusText: 'Connected' });
  const adapter = new CodexAdapter({ resolveCommand: fakeCommand, env: fakeEnv('ready'), clientVersion: 'test', requestTimeoutMs: 5000 });
  registry.setExternalAgentAdapterForTests(adapter);

  try {
    // Native session: no binding, never enters the branch, cannot be bound later.
    sessions.getSession('ea_native');
    sessions.addMessage('ea_native', { role: 'user', content: 'hello', timestamp: Date.now() } as any, { disableCompactionCheck: true, disableMemoryFlushCheck: true });
    const nativeBind = runner.bindExternalAgentForRequest('ea_native', null);
    assert.deepStrictEqual(nativeBind, { ok: true, binding: null, created: false });
    assert.strictEqual(sessions.getSessionExternalAgent('ea_native'), undefined);
    const late = runner.bindExternalAgentForRequest('ea_native', { id: 'codex' });
    assert.strictEqual(late.ok, false);
    assert.strictEqual((late as any).code, 'agent_locked');

    // Validation is a dry run: a request that has not been admitted yet never binds the chat.
    sessions.getSession('ea_dry');
    const dry = runner.bindExternalAgentForRequest('ea_dry', { id: 'codex' }, { dryRun: true });
    assert.strictEqual(dry.ok, true);
    assert.strictEqual(sessions.getSessionExternalAgent('ea_dry'), undefined, 'a dry run saves no binding');
    const routerSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'chat.router.ts'), 'utf8');
    const dryAt = routerSource.indexOf('agentRequest, { dryRun: true })');
    const acquireAt = routerSource.indexOf('mainChatTurnCoordinator.tryAcquire(resolvedSessionId)');
    const saveAt = routerSource.indexOf('bindExternalAgentForRequest(resolvedSessionId, agentRequest);');
    assert.ok(dryAt > 0 && acquireAt > dryAt && saveAt > acquireAt, 'the chat route saves the binding only after the turn is admitted');

    // The branch sits before every native step, and the native path still calls handleChat.
    const itSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'chat', 'pipeline', 'interactive-turn.ts'), 'utf8');
    const branchAt = itSource.indexOf('const externalBinding = getSessionExternalAgent(sessionId);');
    assert.ok(branchAt > 0, 'branch present');
    for (const marker of ['captureChatTurnRouteSnapshot(sessionId)', 'handleMainChatGoalCommand(', 'autoAttachChatInputResources(', 'addMessage(sessionId, userMsg', 'handleChat(']) {
      const at = itSource.indexOf(marker);
      assert.ok(at > branchAt, `branch precedes ${marker}`);
    }
    const hcSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'chat', 'pipeline', 'handle-chat.ts'), 'utf8');
    assert.ok(hcSource.includes('const boundAgent = getSessionExternalAgent(String(sessionId'), 'handleChat backstop present');

    // Imported chat + live agent are rejected.
    const imported = sessions.getSession('ea_imported');
    (imported as any).externalImport = { version: 1, source: { provider: 'codex' }, continuation: 'prometheus', sourceResume: 'unsupported', importedAt: new Date().toISOString() };
    const importBind = runner.bindExternalAgentForRequest('ea_imported', { id: 'codex' });
    assert.strictEqual((importBind as any).code, 'imported_chat');
    assert.throws(() => sessions.setSessionExternalAgent('ea_imported', { version: 1, agentId: 'codex', cwd: workspace, boundAt: new Date().toISOString() }));

    // New chat binds on the first message; a different agent later is agent_locked.
    const bind = runner.bindExternalAgentForRequest('ea_codex', { id: 'codex', cwd: workspace });
    assert.ok(bind.ok && bind.created && bind.binding?.agentId === 'codex');
    assert.strictEqual((runner.bindExternalAgentForRequest('ea_codex', { id: 'prometheus' }) as any).code, 'agent_locked');
    assert.ok(runner.bindExternalAgentForRequest('ea_codex', { id: 'codex' }).ok);
    assert.strictEqual((runner.bindExternalAgentForRequest('ea_badcwd', { id: 'codex', cwd: path.join(root, 'nope') }) as any).code, 'bad_cwd');

    // A real turn through the runner: SSE mapping, transcript, binding update.
    const events: Array<[string, any]> = [];
    const binding = sessions.getSessionExternalAgent('ea_codex')!;
    const result = await runner.runExternalAgentTurn({ sessionId: 'ea_codex', message: 'hi there', sendSSE: (e, d) => events.push([e, d]) }, binding);
    assert.strictEqual(result.text, 'Hello world');
    const names = events.map(([e]) => e);
    assert.deepStrictEqual(names.filter((n) => n === 'token').length, 2);
    assert.ok(names.indexOf('tool_call') < names.indexOf('tool_result'));
    const toolCall = events.find(([e]) => e === 'tool_call')![1];
    assert.strictEqual(toolCall.observed, true, 'tool rows are observed (display only)');
    assert.strictEqual(toolCall.external, true);
    const history = sessions.getSession('ea_codex').history;
    assert.strictEqual(history[history.length - 2].role, 'user');
    assert.strictEqual(history[history.length - 1].content, 'Hello world');
    assert.strictEqual((history[history.length - 1] as any).externalAgent.agentId, 'codex');
    const after = sessions.getSessionExternalAgent('ea_codex')!;
    assert.ok(after.upstreamSessionId?.startsWith('thr-'));
    assert.strictEqual(after.lastTurn?.status, 'completed');
    assert.strictEqual(sessions.getSession('ea_codex').title, 'hi there', 'named without a model call');

    // Persisted file carries the binding and nothing from the agent's auth.
    sessions.flushSession('ea_codex');
    const files = fs.readdirSync(root, { recursive: true } as any).map(String).filter((f: string) => /ea_codex\.json$/.test(f));
    assert.ok(files.length >= 1, 'session file written');
    const saved = JSON.parse(fs.readFileSync(path.join(root, files[0]), 'utf8'));
    assert.strictEqual(saved.externalAgent.agentId, 'codex');
    assert.ok(!JSON.stringify(saved).includes('someone@example.com'));

    // Slash commands that drive the native loop are refused with a plain line.
    const slash = await runner.runExternalAgentTurn({ sessionId: 'ea_codex', message: '/goal ship it', sendSSE: () => undefined }, after);
    assert.strictEqual(slash.externalAgent.status, 'refused');
    assert.match(slash.text, /doesn't apply here/);

    // Timers cannot target a bound chat.
    const timers = await import('../timers/timer-create');
    assert.throws(() => timers.createMainChatTimer({ sessionId: 'ea_codex', instruction: 'later', dueAt: new Date(Date.now() + 60_000) }), /connected agent/);

    // Turning the agent off: bound chat stays readable and says so; on again: usable.
    await registry.disableExternalAgent('codex');
    assert.strictEqual(adapter.isRunning(), false, 'idle process closed');
    const off = await runner.runExternalAgentTurn({ sessionId: 'ea_codex', message: 'still there?', sendSSE: () => undefined }, after);
    assert.strictEqual(off.externalAgent.status, 'refused');
    assert.match(off.text, /turned off/);
    assert.strictEqual((runner.bindExternalAgentForRequest('ea_new', { id: 'codex' }) as any).code, 'agent_unavailable');
    assert.ok(sessions.getSessionExternalAgent('ea_codex'), 'binding kept while off');
    const back = await registry.enableExternalAgent('codex');
    assert.strictEqual(back?.status, 'ready');
    const again = await runner.runExternalAgentTurn({ sessionId: 'ea_codex', message: 'back', sendSSE: () => undefined }, sessions.getSessionExternalAgent('ea_codex')!);
    assert.strictEqual(again.externalAgent.status, 'completed');

    // Upstream session missing: explicit message, never silently replaced.
    sessions.setSessionExternalAgent('ea_codex', { ...sessions.getSessionExternalAgent('ea_codex')!, upstreamSessionId: 'missing-1', projectContextHash: 'a'.repeat(64) });
    await adapter.shutdown();
    const missing = await runner.runExternalAgentTurn({ sessionId: 'ea_codex', message: 'x', sendSSE: () => undefined }, sessions.getSessionExternalAgent('ea_codex')!);
    assert.match(missing.text, /can't find this session/);
    assert.strictEqual(sessions.getSessionExternalAgent('ea_codex')!.upstreamSessionId, 'missing-1');
    assert.strictEqual(sessions.getSessionExternalAgent('ea_codex')!.lastTurn?.upstreamMissing, true, 'missing-session recovery survives normalization and reload');
    const fresh = runner.startFreshUpstreamSession('ea_codex')!;
    assert.ok(!fresh.upstreamSessionId, 'fresh only on explicit request');
    assert.equal(fresh.projectContextHash, undefined, 'fresh session needs its own project instructions');
  } finally {
    await adapter.shutdown().catch(() => undefined);
    registry.setExternalAgentAdapterForTests(null);
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
