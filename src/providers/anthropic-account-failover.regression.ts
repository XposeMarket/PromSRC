import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AnthropicAdapter, ANTHROPIC_OVERLOAD_MAX_RETRIES } from './anthropic-adapter';
import { saveTokens } from '../auth/anthropic-oauth';
import {
  anthropicAccountCooldownUntil,
  isAnthropicAccountFailure,
  noteAnthropicAccountFailure,
  orderAnthropicAccountCandidates,
  resetAnthropicAccountCooldowns,
} from './anthropic-account-failover';

// Dec 1 2026: Settings let a user connect several Claude accounts, but the
// adapter only ever used the selected one, so a 5-hour limit stopped work even
// with a second account connected. Codex/OpenAI/xAI already fail over.

const MODEL = 'claude-opus-5-5';
const USAGE_429 = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: "This request would exceed your account's rate limit. Please try again later." } });
const INVALID_400 = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'messages.0: bad input' } });
const OVERLOAD = '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
const API_500 = '{"type":"error","error":{"type":"api_error","message":"Internal server error"}}';
const EXTRA_USAGE = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: "You're out of extra usage. Add more at claude.ai/settings/usage and keep going." } });

// 1. Which failures move to the next account.
assert.equal(isAnthropicAccountFailure(429, USAGE_429), true, 'usage/rate limit');
assert.equal(isAnthropicAccountFailure(401, ''), true, 'auth');
assert.equal(isAnthropicAccountFailure(400, EXTRA_USAGE, true), true, 'out of extra usage');
assert.equal(isAnthropicAccountFailure(400, INVALID_400), false, 'a bad request never burns other accounts');
assert.equal(isAnthropicAccountFailure(529, OVERLOAD), false, 'overload is Anthropic capacity');
assert.equal(isAnthropicAccountFailure(500, OVERLOAD), false, 'overloaded_error body on a 500');
// Server and transient errors belong to Anthropic, not the account: they stay put.
assert.equal(isAnthropicAccountFailure(500, API_500), false, 'plain 500 api_error');
assert.equal(isAnthropicAccountFailure(503, ''), false, '503');
assert.equal(isAnthropicAccountFailure(408, ''), false, '408');
assert.equal(isAnthropicAccountFailure(409, ''), false, '409');
// Account-owned: limits, auth and billing move.
assert.equal(isAnthropicAccountFailure(429, ''), true, '429');
assert.equal(isAnthropicAccountFailure(401, ''), true, '401');
assert.equal(isAnthropicAccountFailure(402, ''), true, '402');
assert.equal(isAnthropicAccountFailure(403, ''), true, '403');
assert.equal(isAnthropicAccountFailure(400, 'You are out of usage credits'), true, 'a 400 that says the account is out of usage');

// 2. Cooldown comes from the rejection's own reset headers.
const now = 1_800_000_000_000;
const in5h = Math.floor(now / 1000) + 5 * 3600;
assert.equal(anthropicAccountCooldownUntil(429, { 'anthropic-ratelimit-unified-5h-status': 'rejected', 'anthropic-ratelimit-unified-5h-reset': String(in5h) }, now), in5h * 1000);
assert.equal(anthropicAccountCooldownUntil(429, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': new Date(now + 7_200_000).toISOString() }, now), now + 7_200_000);
assert.equal(anthropicAccountCooldownUntil(429, { 'retry-after': '20' }, now), now + 20_000);
assert.equal(anthropicAccountCooldownUntil(429, { 'anthropic-ratelimit-unified-5h-status': 'allowed', 'anthropic-ratelimit-unified-5h-reset': String(in5h) }, now), now + 60_000, 'an allowed window is not the reason');
assert.equal(anthropicAccountCooldownUntil(401, {}, now), now + 5 * 60_000);

// 3. Cooling accounts move last (never dropped) and come back once ready.
resetAnthropicAccountCooldowns();
noteAnthropicAccountFailure('acct-a', 429, {}, now);
assert.deepEqual(orderAnthropicAccountCandidates(['acct-a', 'acct-b'], now + 1), ['acct-b', 'acct-a']);
assert.deepEqual(orderAnthropicAccountCandidates(['acct-a', 'acct-b'], now + 61_000), ['acct-a', 'acct-b']);
resetAnthropicAccountCooldowns();

function storedAccountCandidatesUseVaultPresenceWithoutReads(): void {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-anthropic-account-candidates-'));
  try {
    const tokens = (accountId: string) => ({
      access_token: `sk-ant-oat-${accountId}`,
      stored_at: Date.now(),
      auth_type: 'setup_token' as const,
    });
    saveTokens(configDir, tokens('acct-a'), 'acct-a');
    saveTokens(configDir, tokens('acct-b'), 'acct-b');

    const auditPath = path.join(configDir, 'vault', 'vault-audit.log');
    const auditBeforeSelection = fs.readFileSync(auditPath, 'utf8');
    const realAdapter: any = new AnthropicAdapter({
      configDir,
      accountId: 'acct-a',
      accountIds: ['acct-a', 'acct-missing', 'acct-b'],
    });

    assert.deepEqual(
      realAdapter.accountCandidates(),
      ['acct-a', 'acct-b'],
      'real vault-backed candidate selection includes stored accounts and excludes missing ones',
    );

    const selectionAudit = fs.readFileSync(auditPath, 'utf8').slice(auditBeforeSelection.length);
    assert.equal(
      /\|\s*GET(?:_FAIL)?\s*\|/.test(selectionAudit),
      false,
      'vault presence checks must not decrypt tokens or emit GET audit entries',
    );
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

storedAccountCandidatesUseVaultPresenceWithoutReads();

function adapter(accounts: string[], configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-anthropic-failover-'))): any {
  const instance: any = new AnthropicAdapter({ configDir, accountId: accounts[0], accountIds: accounts });
  instance.accountConnected = () => true;
  instance.buildHeaders = (_model: string, _thinking: boolean, _fast: boolean, _tokens: unknown, accountId?: string) => ({
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    Authorization: `Bearer ${accountId}`,
  });
  return instance;
}

function limited(): Response {
  return new Response(USAGE_429, { status: 429, headers: {
    'anthropic-ratelimit-unified-5h-status': 'rejected',
    'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600),
  } });
}

function okToolCall(): Response {
  return new Response(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: MODEL,
    content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_1', name: 'workspace_read', input: { action: 'list' } }],
    stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function okStream(): Response {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function main() {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const seen: string[] = [];
  const route = (byAccount: Record<string, () => Response>) => {
    globalThis.fetch = (async (_url: unknown, init: any) => {
      const account = String(init?.headers?.Authorization || '').replace(/^Bearer /, '');
      seen.push(account);
      return (byAccount[account] || okToolCall)();
    }) as typeof fetch;
  };
  const user = [{ role: 'user', content: 'hi' }] as any;
  try {
    // 4. Account A is at its limit: account B answers, and the replay is stamped with B.
    resetAnthropicAccountCooldowns();
    const pool = adapter(['acct-a', 'acct-b']);
    route({ 'acct-a': limited, 'acct-b': okToolCall });
    const first = await pool.chat(user, MODEL);
    assert.deepEqual(seen.splice(0), ['acct-a', 'acct-b']);
    assert.equal(first.message.content, 'ok');
    assert.equal(first.message.providerReplay?.account, 'acct-b', 'thinking/tool replay belongs to the account that answered');

    // 5. While A cools down, later calls go straight to B (no repeated 429).
    const second = await pool.chat(user, MODEL);
    assert.deepEqual(seen.splice(0), ['acct-b']);
    assert.equal(second.message.providerReplay?.account, 'acct-b');

    // 6. Replay from B is native only when the request goes to B.
    const history = [
      { role: 'user', content: 'hi' },
      { ...first.message },
      { role: 'tool', tool_call_id: 'toolu_1', name: 'workspace_read', content: 'files' },
    ] as any;
    const onB = await pool.buildMessages(history, false, MODEL, 'acct-b');
    const onA = await pool.buildMessages(history, false, MODEL, 'acct-a');
    const assistantOf = (built: any) => built.messages.find((m: any) => m.role === 'assistant');
    assert.equal(assistantOf(onB).content, first.message.providerReplay.blocks, 'native blocks reused on the same account');
    assert.notEqual(assistantOf(onA).content, first.message.providerReplay.blocks, 'never replay another account\'s blocks');

    // 7. Streaming: A limited, B streams; the caller only ever sees B's text.
    resetAnthropicAccountCooldowns();
    route({ 'acct-a': limited, 'acct-b': okStream });
    let tokens = '';
    const streamed = await pool.chat(user, MODEL, { onToken: (t: string) => { tokens += t; } });
    assert.deepEqual(seen.splice(0), ['acct-a', 'acct-b']);
    assert.equal(tokens, 'hello');
    assert.equal(streamed.message.content, 'hello');

    // 8. A bad request stays on the selected account.
    resetAnthropicAccountCooldowns();
    route({ 'acct-a': () => new Response(INVALID_400, { status: 400 }) });
    await assert.rejects(pool.chat(user, MODEL), /API error 400/);
    assert.deepEqual(seen.splice(0), ['acct-a']);

    // 8b. A plain Anthropic 500 stays on account A: B is not tried, and A is not put on cooldown.
    resetAnthropicAccountCooldowns();
    route({ 'acct-a': () => new Response(API_500, { status: 500 }), 'acct-b': okToolCall });
    await assert.rejects(pool.chat(user, MODEL), /API error 500/);
    assert.deepEqual(seen.splice(0), ['acct-a'], 'a 500 never moves to another account');
    route({ 'acct-a': okToolCall, 'acct-b': okToolCall });
    await pool.chat(user, MODEL);
    assert.deepEqual(seen.splice(0), ['acct-a'], 'A is not cooling down after a 500');

    // 9. Every account limited: each is tried once, then the limit error surfaces as before.
    resetAnthropicAccountCooldowns();
    route({ 'acct-a': limited, 'acct-b': limited });
    await assert.rejects(pool.chat(user, MODEL), (err: any) => err.status === 429 && /API error 429/.test(err.message));
    assert.deepEqual(seen.splice(0), ['acct-a', 'acct-b']);

    // 10. Overload is retried on the same account (existing backoff), never moved.
    resetAnthropicAccountCooldowns();
    (globalThis as any).setTimeout = (fn: () => void) => originalSetTimeout(fn, 0);
    route({ 'acct-a': () => new Response(OVERLOAD, { status: 529 }) });
    await assert.rejects(pool.chat(user, MODEL), /529/);
    assert.deepEqual(seen.splice(0), Array(ANTHROPIC_OVERLOAD_MAX_RETRIES + 1).fill('acct-a'));
    (globalThis as any).setTimeout = originalSetTimeout;

    // 11. One connected account: unchanged behavior, the 429 surfaces after one call.
    resetAnthropicAccountCooldowns();
    const single = adapter(['acct-a']);
    route({ 'acct-a': limited });
    await assert.rejects(single.chat(user, MODEL), /API error 429/);
    assert.deepEqual(seen.splice(0), ['acct-a']);

    // 12. A configured but disconnected account is skipped, not tried.
    resetAnthropicAccountCooldowns();
    const partial = adapter(['acct-a', 'acct-gone', 'acct-b']);
    partial.accountConnected = (id: string) => id !== 'acct-gone';
    route({ 'acct-a': limited, 'acct-b': okToolCall });
    await partial.chat(user, MODEL);
    assert.deepEqual(seen.splice(0), ['acct-a', 'acct-b']);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as any).setTimeout = originalSetTimeout;
    resetAnthropicAccountCooldowns();
  }
  console.log('anthropic account failover regression: ok');
}

main().catch((err) => { console.error(err); process.exit(1); });
