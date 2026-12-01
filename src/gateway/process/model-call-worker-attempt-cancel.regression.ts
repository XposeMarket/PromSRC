// Isolated proof for attempt-only steer preemption: cancelling one provider
// attempt (composed with, but not aborting, the turn's Stop signal) rejects at
// once, is not retried or re-routed to the direct path, frees the worker for
// the replacement request, and never delivers late output of the old attempt.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate storage before any module that may initialize it is loaded.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-attempt-cancel-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, 'runtime');
delete process.env.PROMETHEUS_STORAGE_LAYOUT;
delete process.env.PROMETHEUS_APP_DATA_DIR;
process.env.PROMETHEUS_MODEL_CALL_WORKERS = '1';
process.env.PROMETHEUS_MODEL_WORKER_COUNT = '1';
process.env.PROMETHEUS_MODEL_WORKER_WARM_SLOTS = '1';
process.env.PROMETHEUS_MODEL_WORKER_TIMEOUT_MS = '60000';
process.env.PROMETHEUS_MODEL_WORKER_CANCEL_GRACE_MS = '200';
process.env.PROMETHEUS_MODEL_WORKER_TEST_HOOKS = '1';

let currentStep = 'start';
process.on('beforeExit', () => {
  console.error(`FAIL: event loop drained while awaiting "${currentStep}"`);
  process.exit(1);
});

type Pool = typeof import('./model-call-worker-pool');
type Request = import('./model-call-worker-protocol').ModelCallChatRequest;

const request = (model: string, testOptions: Record<string, unknown> = {}): Request => ({
  operation: 'chat',
  providerId: '__model_worker_test__',
  model,
  messages: [{ role: 'user', content: model }],
  options: testOptions as Request['options'],
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out during ${currentStep}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function cancelHeldAttempt(pool: Pool, mode: string) {
  currentStep = `held attempt (${mode || 'cooperative'})`;
  const stop = new AbortController();
  const attempt = new AbortController();
  const late: string[] = [];
  let providerStarted = false;
  const before = pool.getModelCallWorkerPoolStatus();
  const held = pool.dispatchModelCallWorker(request('held', { __testDelayMs: 30_000, ...(mode ? { __testMode: mode } : {}) }), {
    onToken: (value) => late.push(`token:${value}`),
    onThinking: (value) => late.push(`thinking:${value}`),
    onModelEvent: (value) => late.push(`event:${value.type}`),
    onWorkerStage: (stage) => { if (stage === 'provider_started') providerStarted = true; },
    signal: AbortSignal.any([stop.signal, attempt.signal]),
    priority: 'interactive',
  });
  await waitFor(() => providerStarted);
  const abortedAt = Date.now();
  attempt.abort(new Error('superseded by steer'));
  let caught: unknown;
  try { await held; } catch (error) { caught = error; }
  assert.ok(Date.now() - abortedAt < 1_000, 'the held attempt rejects without waiting for the provider');
  assert.equal((caught as Error)?.name, 'AbortError');
  assert.equal(caught instanceof pool.ModelCallWorkerError, false, 'never eligible for direct-path fallback');
  assert.equal(pool.shouldSuppressModelCallRetry(caught), true, 'callers must not retry a cancelled attempt');
  assert.equal(stop.signal.aborted, false, 'Stop is untouched');

  currentStep = `replacement (${mode || 'cooperative'})`;
  const replacementStartedAt = Date.now();
  const replacement = await pool.dispatchModelCallWorker(request('replacement'), { priority: 'interactive' }) as { message: { content: string } };
  assert.equal(JSON.parse(replacement.message.content).lastMessage, 'replacement');
  const replacementMs = Date.now() - replacementStartedAt;
  const after = pool.getModelCallWorkerPoolStatus();
  assert.equal(after.cancelled, before.cancelled + 1);
  assert.equal(after.fallbacks, before.fallbacks, 'no direct-path fallback');
  assert.deepEqual(late, [], 'no late deltas or events from the superseded attempt');
  await waitFor(() => pool.getModelCallWorkerPoolStatus().active === 0);
  return replacementMs;
}

async function main() {
  const pool = require('./model-call-worker-pool') as Pool;
  try {
    const samples: number[] = [];
    for (let i = 0; i < 30; i++) samples.push(await cancelHeldAttempt(pool, ''));
    const cooperativeMs = samples.sort((a,b) => a-b)[Math.ceil(samples.length * .95)-1];
    assert.ok(cooperativeMs < 1_000, `p95 replacement completion across 30 warm cooperative worker fixtures: ${cooperativeMs}ms`);
    // A provider that ignores cancel is reclaimed after the bounded grace period.
    const stubbornMs = await cancelHeldAttempt(pool, 'ignore_cancel');

    currentStep = 'direct path pre-abort';
    const { OllamaClient } = require('../../agents/ollama-client') as typeof import('../../agents/ollama-client');
    let directCalls = 0;
    const provider = { id: 'fixture_provider', chat: async () => { directCalls += 1; return { message: { role: 'assistant', content: 'x' } }; } };
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      new OllamaClient().callProviderChatRaw(provider as never, [{ role: 'user', content: 'x' }], 'm', { abortSignal: cancelled.signal }),
      (error: Error) => error.name === 'AbortError',
    );
    assert.equal(directCalls, 0, 'a cancelled attempt never starts a provider request');

    currentStep = 'codex pre-abort';
    const { saveTokens } = require('../../auth/openai-oauth') as typeof import('../../auth/openai-oauth');
    const { OpenAICodexAdapter } = require('../../providers/openai-codex-adapter') as typeof import('../../providers/openai-codex-adapter');
    const authDir = fs.mkdtempSync(path.join(root, 'codex-'));
    saveTokens(authDir, { access_token: 'test-access-token', refresh_token: 'test-refresh-token', expires_at: Date.now() + 3_600_000 });
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => { fetches += 1; throw new Error('network must not be reached'); }) as typeof fetch;
    try {
      await assert.rejects(
        new OpenAICodexAdapter({ configDir: authDir }).chat([{ role: 'user', content: 'hi' }], 'gpt-5.6-sol', { abortSignal: cancelled.signal }),
        /canceled by client/,
      );
    } finally { globalThis.fetch = originalFetch; }
    assert.equal(fetches, 0, 'Codex does not send a request for an already-cancelled attempt');

    console.log(`PASS attempt cancel: no retry/fallback, capacity freed (replacement ${cooperativeMs}ms cooperative, ${stubbornMs}ms after forced reclaim), no late output, pre-abort sends nothing`);
  } finally {
    await pool.shutdownModelCallWorkerPool();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
