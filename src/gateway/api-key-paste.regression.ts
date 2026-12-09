import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectApiKeyProvider, isPureSecretMask, normalizeLlmApiKeys, normalizePastedApiKey } from '../auth/api-key-normalize.js';
import { mergeProviderAccountMaps, resolveAnthropicKeyTarget, shouldAddAnthropicKeyAccount } from './provider-accounts.js';
import { loadTokens, storeSetupToken } from '../auth/anthropic-oauth.js';
import { checkOpenAIApiKey } from '../auth/openai-api-key-check.js';
import { resolveAnthropicKeyAuthType } from '../auth/anthropic-key-probe.js';

// Regression for "my Claude and OpenAI API keys don't work in Prometheus"
// (2026-12-09): pasted keys arrived with phone/copy junk or appended to the
// stored-key mask, mobile had no Anthropic key field, an API key would have
// replaced the Claude subscription token, and the desktop OpenAI Test button
// called a route that did not exist.

const ANT = 'sk-ant-api03-AbCdEf_123-xyz';
const OAT = 'sk-ant-oat01-ZyXwVu_987-abc';
const OAI = 'sk-proj-AbC123_def-456';

// ── normalizePastedApiKey ────────────────────────────────────────────────────
assert.equal(normalizePastedApiKey(`  ${OAI}\n`), OAI);
assert.equal(normalizePastedApiKey(`"${OAI}"`), OAI);
assert.equal(normalizePastedApiKey(`\u201C${OAI}\u201D`), OAI, 'smart quotes from iOS');
assert.equal(normalizePastedApiKey(`Bearer ${OAI}`), OAI);
assert.equal(normalizePastedApiKey(`OPENAI_API_KEY=${OAI}`), OAI);
assert.equal(normalizePastedApiKey(`export ANTHROPIC_API_KEY="${ANT}"`), ANT);
assert.equal(normalizePastedApiKey(`x-api-key: ${ANT}`), ANT);
assert.equal(normalizePastedApiKey(`sk-proj-AbC123\n_def-456`), OAI, 'soft line break inside a long key');
assert.equal(normalizePastedApiKey(`\u200B${OAI}\uFEFF`), OAI, 'zero-width characters');
assert.equal(normalizePastedApiKey(`••••••••${OAI}`), OAI, 'paste appended to the stored-key mask');
assert.equal(normalizePastedApiKey('••••••••'), '••••••••', 'pure mask means keep the stored key');
assert.equal(normalizePastedApiKey('vault:llm.openai.api_key'), 'vault:llm.openai.api_key');
assert.equal(normalizePastedApiKey('env:OPENAI_API_KEY'), 'env:OPENAI_API_KEY');
assert.equal(normalizePastedApiKey('AbCdEf123=='), 'AbCdEf123==', 'base64 key ending in = is not cut');
assert.equal(normalizePastedApiKey(''), '');
assert.equal(normalizePastedApiKey(undefined), '');
assert.equal(isPureSecretMask('••••••••'), true);
assert.equal(isPureSecretMask(`••${OAI}`), false);
assert.equal(detectApiKeyProvider(ANT), 'anthropic');
assert.equal(detectApiKeyProvider(OAI), 'openai');
assert.equal(detectApiKeyProvider('xai-abc'), 'xai');

// ── normalizeLlmApiKeys covers top-level and per-account keys, no mutation ──
{
  const input = {
    provider: 'anthropic',
    providers: {
      openai: { api_key: ` "${OAI}" `, accounts: { default: { id: 'default', api_key: `••••••••${OAI}` } } },
      xai: { api_key: '••••••••' },
    },
  };
  const out: any = normalizeLlmApiKeys(input);
  assert.equal(out.providers.openai.api_key, OAI);
  assert.equal(out.providers.openai.accounts.default.api_key, OAI);
  assert.equal(out.providers.xai.api_key, '••••••••');
  assert.equal(input.providers.openai.api_key, ` "${OAI}" `, 'input not mutated');
}

// ── storeSetupToken normalizes and stores both Anthropic formats ────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-api-key-paste-'));
  try {
    assert.deepEqual(storeSetupToken(dir, `"${ANT}"\n`, 'key_acct'), { success: true });
    const stored = loadTokens(dir, 'key_acct');
    assert.equal(stored?.access_token, ANT);
    assert.equal(stored?.auth_type, 'api_key');

    assert.deepEqual(storeSetupToken(dir, ` ${OAT} `, 'sub_acct'), { success: true });
    assert.equal(loadTokens(dir, 'sub_acct')?.auth_type, 'setup_token');

    const wrong = storeSetupToken(dir, OAI, 'other');
    assert.equal(wrong.success, false);
    assert.match(String(wrong.error), /OpenAI key/, 'an OpenAI key pasted under Anthropic says so');
    assert.equal(loadTokens(dir, 'other'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── An API key never overwrites a Claude subscription in the same slot ─────
assert.equal(shouldAddAnthropicKeyAccount({ isApiKey: true, existingAuthType: 'setup_token' }), true);
assert.equal(shouldAddAnthropicKeyAccount({ isApiKey: true, existingAuthType: null }), false, 'empty slot: store in place');
assert.equal(shouldAddAnthropicKeyAccount({ isApiKey: true, existingAuthType: 'api_key' }), false, 'replacing an old key in place');
assert.equal(shouldAddAnthropicKeyAccount({ isApiKey: false, existingAuthType: 'setup_token' }), false, 'new setup-token re-connects the subscription');
assert.equal(shouldAddAnthropicKeyAccount({ isApiKey: false, existingAuthType: null, addAccount: true }), true);

// ── Target account resolution (legacy single-account stays unscoped) ───────
assert.deepEqual(resolveAnthropicKeyTarget({}, ''), { targetId: '', hasAccountsMap: false });
assert.deepEqual(resolveAnthropicKeyTarget({ model: 'claude-opus-5-5' }, undefined), { targetId: '', hasAccountsMap: false });
assert.deepEqual(
  resolveAnthropicKeyTarget({ defaultAccountId: 'default', accounts: { default: { id: 'default' }, b: { id: 'b' } } }, ''),
  { targetId: 'default', hasAccountsMap: true },
);
assert.deepEqual(
  resolveAnthropicKeyTarget({ defaultAccountId: 'gone', accounts: { b: { id: 'b' } } }, ''),
  { targetId: 'b', hasAccountsMap: true },
);
assert.equal(resolveAnthropicKeyTarget({ accounts: { b: {} } }, 'explicit').targetId, 'explicit');

// ── A stale Settings Save cannot drop an account added elsewhere ────────────
{
  const current = {
    default: { id: 'default', label: 'Main', authType: 'setup_token', status: 'connected' },
    anthropic_api_key_x1: { id: 'anthropic_api_key_x1', label: 'Claude API key', authType: 'api_key', status: 'connected' },
  };
  const staleIncoming = { default: { id: 'default', label: 'Main (renamed)' } };
  const merged = mergeProviderAccountMaps(current, staleIncoming)!;
  assert.deepEqual(Object.keys(merged).sort(), ['anthropic_api_key_x1', 'default']);
  assert.equal(merged.default.label, 'Main (renamed)');
  assert.equal(merged.default.authType, 'setup_token', 'per-account fields merge');
  assert.equal(current.default.label, 'Main', 'current not mutated');
  assert.equal(mergeProviderAccountMaps(current, undefined), undefined);
  assert.deepEqual(mergeProviderAccountMaps(undefined, { a: { id: 'a' } }), { a: { id: 'a' } });
}

// ── OpenAI key check (backs Test Connection / Refresh Models) ──────────────
async function openAIKeyCheckCases(): Promise<void> {
  const seen: string[] = [];
  const fakeFetch = (async (url: string, init: any) => {
    seen.push(`${url} ${init?.headers?.Authorization}`);
    const auth = String(init?.headers?.Authorization || '');
    if (auth === `Bearer ${OAI}`) return new Response(JSON.stringify({ data: [{ id: 'gpt-b' }, { id: 'gpt-a' }] }), { status: 200 });
    if (auth === 'Bearer sk-proj-broke') return new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429 });
    return new Response(JSON.stringify({ error: { message: 'Incorrect API key' } }), { status: 401 });
  }) as unknown as typeof fetch;
  const ok = await checkOpenAIApiKey({ pasted: `Bearer ${OAI}\n`, fetchImpl: fakeFetch });
  assert.deepEqual(ok, { success: true, models: ['gpt-a', 'gpt-b'] });
  assert.equal(seen[0], `https://api.openai.com/v1/models Bearer ${OAI}`, 'pasted key normalized before the request');
  const stored = await checkOpenAIApiKey({ pasted: '••••••••', storedKey: OAI, endpoint: 'https://proxy.test/v1/', fetchImpl: fakeFetch });
  assert.equal(stored.success, true, 'masked field tests the stored key');
  assert.match(seen[1], /^https:\/\/proxy\.test\/v1\/models /);
  assert.match(String((await checkOpenAIApiKey({ pasted: 'sk-proj-bad', fetchImpl: fakeFetch })).error), /rejected the key \(401\)/);
  assert.match(String((await checkOpenAIApiKey({ pasted: 'sk-proj-broke', fetchImpl: fakeFetch })).error), /no quota or credits/);
  assert.match(String((await checkOpenAIApiKey({ pasted: ANT, fetchImpl: fakeFetch })).error), /Anthropic key/);
  assert.match(String((await checkOpenAIApiKey({ pasted: '', fetchImpl: fakeFetch })).error), /Paste an OpenAI API key/);
}

// ── Surface wiring (desktop + mobile) ───────────────────────────────────────
{
  const root = process.cwd();
  const router = fs.readFileSync(path.join(root, 'src/gateway/routes/settings.router.ts'), 'utf8');
  assert.match(router, /router\.post\('\/api\/openai\/models'/, 'desktop OpenAI Test/Refresh route exists');
  assert.match(router, /normalizeLlmApiKeys\(req\.body\?\.llm\)/, 'provider save normalizes pasted keys');
  // Phones open the same SettingsPage (mobile-router hands settings deep links
  // to the desktop document), so these fields cover both surfaces.
  const desktop = fs.readFileSync(path.join(root, 'web-ui/src/pages/SettingsPage.js'), 'utf8');
  assert.match(desktop, /function addAnthropicFallbackKey\(/);
  assert.match(desktop, /addAccount: true/);
  const html = fs.readFileSync(path.join(root, 'web-ui/index.html'), 'utf8');
  assert.match(html, /id="settings-anthropic-fallback-key"/);
}

// ── Anthropic keys without an sk-ant- prefix are verified, not rejected ────
async function anthropicProbeCases(): Promise<void> {
  const USER_KEY = 'sk-user-AbC123_plan-key';
  const SUB_KEY = 'sk-user-sub-Bearer-only';
  const calls: string[] = [];
  const fakeFetch = (async (url: string, init: any) => {
    const h = init?.headers || {};
    calls.push(`${url} ${h['x-api-key'] ? 'x-api-key' : 'bearer'}`);
    if (h['x-api-key'] === USER_KEY) return new Response('{}', { status: 200 });
    if (h.Authorization === `Bearer ${SUB_KEY}`) return new Response('{}', { status: 200 });
    return new Response('{}', { status: 401 });
  }) as unknown as typeof fetch;
  assert.deepEqual(await resolveAnthropicKeyAuthType(ANT, { fetchImpl: fakeFetch }), { authType: 'api_key' });
  assert.deepEqual(await resolveAnthropicKeyAuthType(OAT, { fetchImpl: fakeFetch }), { authType: 'setup_token' });
  assert.equal(calls.length, 0, 'known prefixes need no network call');
  assert.deepEqual(await resolveAnthropicKeyAuthType(USER_KEY, { fetchImpl: fakeFetch }), { authType: 'api_key' });
  assert.match(calls[0], /^https:\/\/api\.anthropic\.com\/v1\/models\?limit=1 x-api-key$/);
  assert.deepEqual(await resolveAnthropicKeyAuthType(SUB_KEY, { fetchImpl: fakeFetch }), { authType: 'setup_token' });
  // Plan-issued "sk-ant-user-..." keys (Raul, 2026-12-09) are sk-ant- but neither api nor oat: probe, don't guess.
  const ANT_USER = 'sk-ant-user01-PlanKey_xyz';
  const ANT_USER_SUB = 'sk-ant-user01-BearerOnly';
  const antUserFetch = (async (_url: string, init: any) => {
    const h = init?.headers || {};
    if (h['x-api-key'] === ANT_USER) return new Response('{}', { status: 200 });
    if (h.Authorization === `Bearer ${ANT_USER_SUB}`) return new Response('{}', { status: 429 });
    return new Response('{}', { status: 401 });
  }) as unknown as typeof fetch;
  assert.deepEqual(await resolveAnthropicKeyAuthType(ANT_USER, { fetchImpl: antUserFetch }), { authType: 'api_key' });
  assert.deepEqual(await resolveAnthropicKeyAuthType(ANT_USER_SUB, { fetchImpl: antUserFetch }), { authType: 'setup_token' });
  assert.equal(storeSetupToken(fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-user-')), ANT_USER).success, false, 'unverified sk-ant-user is not stored blind');
  const bad = await resolveAnthropicKeyAuthType(OAI, { fetchImpl: fakeFetch });
  assert.equal(bad.authType, undefined);
  assert.match(String(bad.error), /rejected this key \(401\/401\).*OpenAI API/);
  assert.match(String((await resolveAnthropicKeyAuthType('xai-abc', { fetchImpl: fakeFetch })).error), /xAI key/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-api-key-probe-'));
  try {
    assert.deepEqual(storeSetupToken(dir, USER_KEY, 'plan', 'api_key'), { success: true });
    assert.equal(loadTokens(dir, 'plan')?.auth_type, 'api_key', 'verified non-sk-ant key is stored');
    assert.equal(loadTokens(dir, 'plan')?.access_token, USER_KEY);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

openAIKeyCheckCases()
  .then(() => anthropicProbeCases())
  .then(() => console.log('api-key-paste regression: OK'))
  .catch((err) => { console.error(err); process.exit(1); });
