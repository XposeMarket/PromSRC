import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectApiKeyProvider, isPureSecretMask, normalizeLlmApiKeys, normalizePastedApiKey, normalizePastedSecret } from '../auth/api-key-normalize.js';
import { mergeProviderAccountMaps, pickFreeAccountId, resolveAnthropicKeyTarget, resolveAnthropicReadAccount, shouldAddAnthropicKeyAccount } from './provider-accounts.js';
import { clearTokens, isConnected as anthropicIsConnected, loadTokens, saveTokens, storeSetupToken } from '../auth/anthropic-oauth.js';
import { anthropicSignIn, disconnectAnthropic, pasteAnthropicKey, type AnthropicKeyPasteDeps } from './routes/anthropic-key-route.js';
import { checkOpenAIApiKey } from '../auth/openai-api-key-check.js';
import { resolveAnthropicKeyAuthType } from '../auth/anthropic-key-probe.js';
import { readPageSource } from '../../scripts/lib/page-source.cjs';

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

// ── Custom / local endpoints accept arbitrary secrets: only lossless clean-up ─
{
  const VALID_CUSTOM = ['mykey:abcdef123', 'apitoken:S3cr3tValue', 'abcSecret=xyz', 'dGVzdKEY==', 'p@ss w0rd', '*abc123', 'sk-abc123;'];
  const input = {
    provider: 'my_local',
    providers: {
      my_local: { api_key: '', accounts: {} as Record<string, any> },
      openai: { api_key: `OPENAI_API_KEY="${OAI}"` },
      anthropic: { api_key: `Bearer ${ANT}\n` },
      xai: { api_key: '••••••••xai-AbC\n123' },
      gemini: { api_key: ' "AIzaSyFakeKey_123" ' },
      perplexity: { api_key: 'pplx-Fake123;' },
    },
  };
  VALID_CUSTOM.forEach((key, i) => { input.providers.my_local.accounts[`a${i}`] = { id: `a${i}`, api_key: key }; });
  input.providers.my_local.api_key = 'mykey:abcdef123';
  const out: any = normalizeLlmApiKeys(input);
  assert.equal(out.providers.my_local.api_key, 'mykey:abcdef123');
  VALID_CUSTOM.forEach((key, i) => assert.equal(out.providers.my_local.accounts[`a${i}`].api_key, key, `custom key kept verbatim: ${key}`));
  // Known providers still get the full clean-up.
  assert.equal(out.providers.openai.api_key, OAI);
  assert.equal(out.providers.anthropic.api_key, ANT);
  assert.equal(out.providers.xai.api_key, 'xai-AbC123');
  assert.equal(out.providers.gemini.api_key, 'AIzaSyFakeKey_123');
  assert.equal(out.providers.perplexity.api_key, 'pplx-Fake123');
  // The lossless subset: trim, zero-width, matching quotes, UI mask prefix.
  assert.equal(normalizePastedSecret('  "p@ss w0rd"\n'), 'p@ss w0rd');
  assert.equal(normalizePastedSecret(`\u200Bmykey:abc\uFEFF`), 'mykey:abc');
  assert.equal(normalizePastedSecret('••••••••abcSecret=xyz'), 'abcSecret=xyz');
  assert.equal(normalizePastedSecret('••••••••'), '••••••••', 'pure mask kept');
  assert.equal(normalizePastedSecret('"abc'), '"abc', 'unmatched quote kept');
  // Env-assignment stripping is uppercase shell style only, even for known providers.
  assert.equal(normalizePastedApiKey('dGVzdKEY=='), 'dGVzdKEY==');
  assert.equal(normalizePastedApiKey('abcSecret=xyz'), 'abcSecret=xyz');
  assert.equal(normalizePastedApiKey('apitoken:S3cr3tValue'), 'apitoken:S3cr3tValue');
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
assert.equal(shouldAddAnthropicKeyAccount({ isApiKey: true, existingAuthType: [undefined, 'setup_token'] }), true, 'subscription in any written slot');
assert.equal(shouldAddAnthropicKeyAccount({ isApiKey: true, existingAuthType: ['api_key', null] }), false);

// ── Target account resolution (legacy single-account stays unscoped) ───────
assert.deepEqual(resolveAnthropicKeyTarget({}, ''), { targetId: '', storeIds: [''], hasAccountsMap: false });
assert.deepEqual(resolveAnthropicKeyTarget({ model: 'claude-opus-5-5' }, undefined), { targetId: '', storeIds: [''], hasAccountsMap: false });
assert.deepEqual(
  resolveAnthropicKeyTarget({ defaultAccountId: 'default', accounts: { default: { id: 'default' }, b: { id: 'b' } } }, ''),
  { targetId: 'default', storeIds: ['default'], hasAccountsMap: true },
);
assert.deepEqual(
  resolveAnthropicKeyTarget({ defaultAccountId: 'gone', accounts: { b: { id: 'b' } } }, ''),
  { targetId: 'b', storeIds: ['b'], hasAccountsMap: true },
);
assert.equal(resolveAnthropicKeyTarget({ accounts: { b: {} } }, 'explicit').targetId, 'explicit');
// The Connect field always sends an accountId ('default' on legacy installs):
// with no accounts map the subscription is READ from the unscoped slot, and a
// replacing paste is WRITTEN to the "default" slot (status card, post-Save
// runtime) and the unscoped slot (pre-Save runtime).
assert.deepEqual(resolveAnthropicKeyTarget({ model: 'claude-opus-5-5' }, 'default'), { targetId: '', storeIds: ['default', ''], hasAccountsMap: false });
assert.deepEqual(resolveAnthropicKeyTarget({ accounts: { default: { id: 'default' } } }, 'default'), { targetId: 'default', storeIds: ['default'], hasAccountsMap: true });

// ── New account ids never reuse a live or removed account's slot ───────────
assert.equal(pickFreeAccountId('anthropic_api_key_abcde', {}), 'anthropic_api_key_abcde');
assert.equal(pickFreeAccountId('anthropic_api_key_abcde', { accounts: { anthropic_api_key_abcde: {} } }), 'anthropic_api_key_abcde_2');
assert.equal(
  pickFreeAccountId('anthropic_api_key_abcde', { accounts: { anthropic_api_key_abcde: {} }, removed_account_ids: ['anthropic_api_key_abcde_2'] }),
  'anthropic_api_key_abcde_3',
);
assert.equal(pickFreeAccountId('x', { removed_account_ids: ['x'] }), 'x_2', 'tombstoned id is not reused');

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
  // Settings → Save (desktop and phone) posts llm to /api/settings/bulk.
  const bulk = router.slice(router.indexOf("router.post('/api/settings/bulk'"));
  assert.ok(bulk.length < router.length, 'bulk route exists');
  assert.match(
    bulk.slice(0, bulk.indexOf('router.', 10)),
    /migrateAccountSecretsToVault\(normalizeLLMAccounts\(sanitizeLLMConfig\(normalizeLlmApiKeys\(body\.llm\)\)\)\)/,
    'bulk Save normalizes pasted keys before the vault migration',
  );
  // The setup-token route body lives in anthropic-key-route.ts.
  assert.match(router, /router\.post\('\/api\/auth\/anthropic\/setup-token', async \(req, res\) => \{\r?\n  const reply = await pasteAnthropicKey\(req\.body, anthropicKeyDeps\(\)\)/, 'setup-token route delegates to pasteAnthropicKey');
  assert.match(router, /router\.post\('\/api\/auth\/anthropic\/cli\/start'[^]{0,200}?= anthropicSignIn\([^]{0,200}?startAnthropicCliConnect\(CONFIG_DIR_PATH, accountId, save\)/, 'CLI handoff saves to the account chosen at the start');
  assert.match(router, /router\.post\('\/api\/auth\/anthropic\/disconnect', \(req, res\) => \{\r?\n  disconnectAnthropic\(/, 'disconnect clears what sign-in wrote');
  assert.match(router, /storeSetupToken: anthropicStoreSetupToken,/, 'route passes the lazily required anthropic-oauth helpers');
  const keyRoute = fs.readFileSync(path.join(root, 'src/gateway/routes/anthropic-key-route.ts'), 'utf8');
  assert.match(keyRoute, /pickFreeAccountId\(deps\.slugAccountId\('anthropic'/, 'new Anthropic account id avoids live and removed ids');
  assert.match(keyRoute, /if \(!probe\.authType\) return \{ status: 200, body: \{ success: false, error: probe\.error \} \};/, 'an unverified key (probe error) is never stored');
  // Phones open the same SettingsPage (mobile-router hands settings deep links
  // to the desktop document), so these fields cover both surfaces.
  const desktop = readPageSource(path.join(root, 'web-ui/src/pages/SettingsPage.js'));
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
  const bad = await resolveAnthropicKeyAuthType('sk-AbC123legacyFormat', { fetchImpl: fakeFetch });
  assert.equal(bad.authType, undefined);
  assert.match(String(bad.error), /rejected this key \(401\/401\).*OpenAI API/);
  // Clear OpenAI-only prefixes stop before contacting Anthropic.
  for (const openAIKey of [OAI, 'sk-svcacct-Fake_1', 'sk-admin-Fake_2']) {
    const callsBefore: number = calls.length;
    const early = await resolveAnthropicKeyAuthType(openAIKey, { fetchImpl: fakeFetch });
    assert.equal(early.authType, undefined);
    assert.match(String(early.error), /OpenAI API instead/);
    assert.equal(calls.length, callsBefore, `no Anthropic call for ${openAIKey.slice(0, 10)}`);
  }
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

// ── Probe status handling: only 2xx/429 authenticate, 401/403 try the next style ─
async function anthropicProbeStatusCases(): Promise<void> {
  const KEY = 'sk-user-StatusProbe_1';
  const stub = (statuses: number[]) => {
    const seen: string[] = [];
    const impl = (async (_url: string, init: any) => {
      seen.push(init?.headers?.['x-api-key'] ? 'x-api-key' : 'bearer');
      return new Response('{}', { status: statuses[Math.min(seen.length - 1, statuses.length - 1)] });
    }) as unknown as typeof fetch;
    return { impl, seen };
  };
  let s = stub([200]);
  assert.deepEqual(await resolveAnthropicKeyAuthType(KEY, { fetchImpl: s.impl }), { authType: 'api_key' });
  s = stub([401, 200]);
  assert.deepEqual(await resolveAnthropicKeyAuthType(KEY, { fetchImpl: s.impl }), { authType: 'setup_token' });
  assert.deepEqual(s.seen, ['x-api-key', 'bearer']);
  s = stub([429]);
  assert.deepEqual(await resolveAnthropicKeyAuthType(KEY, { fetchImpl: s.impl }), { authType: 'api_key' }, '429 = authenticated but rate limited');
  for (const status of [500, 529, 408, 400, 404, 302]) {
    s = stub([status]);
    const r = await resolveAnthropicKeyAuthType(KEY, { fetchImpl: s.impl });
    assert.equal(r.authType, undefined, `HTTP ${status} must not count as authenticated`);
    const wording = status >= 500 || status === 408 ? 'Anthropic is unavailable right now' : 'Anthropic could not verify this key';
    assert.match(String(r.error), new RegExp(`${wording} \\(HTTP ${status}\\)`));
    assert.equal(s.seen.length, 1, `HTTP ${status} stops without trying another style`);
    if (status < 500 && status !== 408) {
      assert.match(String(r.error), /could not verify this key/, `HTTP ${status} says the key could not be verified`);
      assert.doesNotMatch(String(r.error), /try again in a minute/i, `HTTP ${status} is not a transient outage`);
    } else {
      assert.match(String(r.error), /Try again in a minute/, `HTTP ${status} is transient`);
    }
  }
  s = stub([403, 503]);
  assert.match(String((await resolveAnthropicKeyAuthType(KEY, { fetchImpl: s.impl })).error), /HTTP 503/);
  const timeout = (async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; }) as unknown as typeof fetch;
  assert.match(String((await resolveAnthropicKeyAuthType(KEY, { fetchImpl: timeout, timeoutMs: 2500 })).error), /within 2\.5s/);
}

// ── Connect on a legacy single-account install (no accounts map) ────────────
// The Connect field always sends accountId 'default'; the status card reads
// only the "default" slot and the next Settings Save makes the runtime read it.
async function legacyConnectCases(): Promise<void> {
  const legacyDeps = (dir: string) => {
    let raw: any = { llm: { provider: 'anthropic', providers: { anthropic: { model: 'claude-opus-5-5' } } } };
    let changed = 0;
    const deps: AnthropicKeyPasteDeps = {
      configDir: dir,
      config: { getConfig: () => raw, updateConfig: (patch: any) => { raw = { ...raw, ...patch }; } },
      loadTokens, saveTokens: saveTokens as AnthropicKeyPasteDeps['saveTokens'], clearTokens, storeSetupToken,
      // Same shape as settings.router normalizeProviderAccountBlock on a legacy block.
      normalizeAccountBlock: (_p, cfg) => ({ ...cfg, accounts: cfg.accounts || { default: { id: 'default', label: 'Claude account', authType: 'setup_token', status: 'connected' } }, defaultAccountId: cfg.defaultAccountId || 'default' }),
      slugAccountId: (p, label = '') => `${p}_${label || 'account'}_t1`,
      onAccountsChanged: () => { changed += 1; },
    };
    return { deps, config: () => raw, changed: () => changed };
  };

  // A saved accounts map writes ONE slot. A provider-wide status check and
  // the catalog previously read the empty legacy slot even after a real sign-in.
  const scopedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-scoped-status-'));
  try {
    const t = legacyDeps(scopedDir);
    const cfg = t.config().llm.providers.anthropic;
    cfg.accounts = { other: { id: 'other' }, default: { id: 'default' } };
    cfg.defaultAccountId = 'default';
    const reply = await pasteAnthropicKey({ token: OAT, accountId: 'default' }, t.deps);
    assert.equal(reply.body.success, true);
    const connected = (id?: string) => anthropicIsConnected(scopedDir, resolveAnthropicReadAccount(cfg, id));
    assert.equal(loadTokens(scopedDir), null, 'no extra legacy copy');
    assert.equal(connected(), true);
    assert.equal(connected(' default '), true);
    assert.equal(connected('other'), false);
    assert.equal(connected('missing'), false);
    cfg.defaultAccountId = 'other';
    assert.equal(connected(), false, 'never silently switch to a different account');
    assert.equal(connected('default'), true);
    cfg.defaultAccountId = 'constructor';
    assert.equal(resolveAnthropicReadAccount(cfg), 'other', 'ignore inherited properties when resolving a stale default');
    assert.equal(resolveAnthropicReadAccount({}), undefined);
    assert.equal(resolveAnthropicReadAccount({}, 'default'), 'default');
  } finally {
    fs.rmSync(scopedDir, { recursive: true, force: true });
  }

  // Browser approval takes minutes: the credential goes to the account that was the default at the start.
  const signInDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-sign-in-'));
  try {
    const t = legacyDeps(signInDir);
    const cfg = t.config().llm.providers.anthropic;
    const stored = (id?: string) => loadTokens(signInDir, id)?.access_token;
    cfg.accounts = { a: { id: 'a' }, b: { id: 'b' } };
    cfg.defaultAccountId = 'a';
    const signIn = anthropicSignIn('', t.deps);
    assert.equal(signIn.accountId, 'a');
    cfg.defaultAccountId = 'b';
    assert.equal(await signIn.save(OAT), true);
    assert.deepEqual([stored('a'), stored('b'), stored()], [OAT, undefined, undefined], 'a new default does not redirect the sign-in');
    assert.equal(t.changed(), 1);
    disconnectAnthropic('', t.deps);
    assert.equal(stored('a'), OAT, 'disconnecting the default leaves other accounts signed in');
    disconnectAnthropic('a', t.deps);
    assert.equal(stored('a'), undefined);
    const late = anthropicSignIn('a', t.deps);
    delete cfg.accounts.a;
    cfg.removed_account_ids = ['a'];
    assert.equal(await late.save(OAT), false);
    assert.deepEqual([stored('a'), stored('b')], [undefined, undefined], 'a removed account gets nothing, and nobody else does');
    // Before an accounts list exists, "default" has two copies. Signing out takes both.
    for (const id of ['', 'default']) {
      const legacy = legacyDeps(signInDir);
      assert.equal(await anthropicSignIn(id, legacy.deps).save(OAT), true);
      assert.deepEqual([stored('default'), stored()], [OAT, OAT]);
      disconnectAnthropic(id, legacy.deps);
      assert.deepEqual([stored('default'), stored()], [undefined, undefined], 'signed out everywhere');
    }
  } finally {
    fs.rmSync(signInDir, { recursive: true, force: true });
  }

  // Setup-token via Connect: readable from the "default" slot (status connected).
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-legacy-connect-'));
  try {
    const OLD_OAT = 'sk-ant-oat01-Old_Subscription_1';
    assert.deepEqual(storeSetupToken(dir, OLD_OAT), { success: true });
    const t = legacyDeps(dir);
    const reply = await pasteAnthropicKey({ token: OAT, accountId: 'default' }, t.deps);
    assert.deepEqual(reply, { status: 200, body: { success: true } });
    assert.equal(loadTokens(dir, 'default')?.access_token, OAT, 'Connect token lands in the default slot');
    assert.equal(anthropicIsConnected(dir, 'default'), true, 'status?accountId=default shows connected');
    assert.equal(loadTokens(dir)?.access_token, OAT, 'unscoped slot (pre-Save runtime) has the new token too');
    assert.equal(t.config().llm.providers.anthropic.accounts, undefined, 'a replacing Connect adds no account');
    assert.equal(t.changed(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // API key via Connect while the unscoped slot holds a subscription: separate account.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-legacy-key-'));
  try {
    assert.deepEqual(storeSetupToken(dir, OAT), { success: true });
    const t = legacyDeps(dir);
    const reply = await pasteAnthropicKey({ token: ANT, accountId: 'default' }, t.deps);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.success, true);
    assert.equal(reply.body.addedAsFallback, true);
    const newId = reply.body.accountId;
    assert.equal(newId, 'anthropic_api_key_t1');
    assert.equal(loadTokens(dir, newId)?.access_token, ANT);
    assert.equal(loadTokens(dir)?.access_token, OAT, 'subscription untouched in the unscoped slot');
    assert.equal(loadTokens(dir)?.auth_type, 'setup_token');
    assert.equal(loadTokens(dir, 'default')?.access_token, OAT, 'legacy copy keeps the synthesized default on the subscription');
    const anth = t.config().llm.providers.anthropic;
    assert.deepEqual(Object.keys(anth.accounts).sort(), ['anthropic_api_key_t1', 'default']);
    assert.equal(anth.defaultAccountId, 'default');
    assert.equal(t.changed(), 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Legacy install, subscription ONLY in the "default" slot (written there by an
  // earlier Connect): an API key pasted on "default" must not overwrite it.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-legacy-default-sub-'));
  try {
    assert.deepEqual(storeSetupToken(dir, OAT, 'default'), { success: true });
    assert.equal(loadTokens(dir), null, 'precondition: unscoped slot empty');
    const t = legacyDeps(dir);
    const reply = await pasteAnthropicKey({ token: ANT, accountId: 'default' }, t.deps);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.success, true);
    assert.equal(reply.body.addedAsFallback, true, 'API key added as a separate fallback account');
    assert.equal(loadTokens(dir, 'default')?.access_token, OAT, 'subscription in the default slot unchanged');
    assert.equal(loadTokens(dir, 'default')?.auth_type, 'setup_token');
    assert.equal(loadTokens(dir, reply.body.accountId)?.access_token, ANT, 'API key stored in its own slot');
    assert.notEqual(reply.body.accountId, 'default');
    assert.equal(loadTokens(dir)?.access_token === ANT, false, 'API key not written to the unscoped slot');
    assert.equal(t.config().llm.providers.anthropic.defaultAccountId, 'default', 'subscription stays the default');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Legacy install, subscription ONLY in the unscoped slot: same result.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-legacy-unscoped-sub-'));
  try {
    assert.deepEqual(storeSetupToken(dir, OAT), { success: true });
    assert.equal(loadTokens(dir, 'default'), null, 'precondition: default slot empty');
    const t = legacyDeps(dir);
    const reply = await pasteAnthropicKey({ token: ANT, accountId: 'default' }, t.deps);
    assert.equal(reply.body.addedAsFallback, true);
    assert.equal(loadTokens(dir)?.access_token, OAT, 'subscription in the unscoped slot unchanged');
    assert.equal(loadTokens(dir, 'default')?.access_token, OAT, 'default slot resolves the subscription, not the key');
    assert.equal(loadTokens(dir, reply.body.accountId)?.access_token, ANT);
    assert.equal(t.config().llm.providers.anthropic.defaultAccountId, 'default');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Second slot write fails: the first slot is rolled back and a 500 is returned.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-legacy-split-write-'));
  try {
    const OLD_KEY = 'sk-ant-api03-Old_Key_1';
    assert.deepEqual(storeSetupToken(dir, OLD_KEY), { success: true });
    const t = legacyDeps(dir);
    for (const failMode of ['result', 'throw'] as const) {
      t.deps.storeSetupToken = (d, tok, id, at) => {
        if (!id) {
          if (failMode === 'throw') throw new Error('vault locked');
          return { success: false, error: 'vault locked' };
        }
        return storeSetupToken(d, tok, id, at as any);
      };
      const reply = await pasteAnthropicKey({ token: OAT, accountId: 'default' }, t.deps);
      assert.equal(reply.status, 500, `${failMode}: split write answers 500`);
      assert.equal(reply.body.success, false);
      assert.match(String(reply.body.error), /vault locked/);
      assert.equal(loadTokens(dir, 'default'), null, `${failMode}: default slot rolled back to empty`);
      assert.equal(loadTokens(dir)?.access_token, OLD_KEY, `${failMode}: unscoped slot unchanged`);
    }
    // Rollback restores a prior value too (not only clears).
    assert.deepEqual(storeSetupToken(dir, OLD_KEY, 'default'), { success: true });
    const reply = await pasteAnthropicKey({ token: OAT, accountId: 'default' }, t.deps);
    assert.equal(reply.status, 500);
    assert.equal(loadTokens(dir, 'default')?.access_token, OLD_KEY, 'default slot restored to its prior token');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Multi-account install: Connect on "default" writes only that slot.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ant-multi-connect-'));
  try {
    const t = legacyDeps(dir);
    t.config().llm.providers.anthropic.accounts = { default: { id: 'default' }, b: { id: 'b' } };
    assert.deepEqual((await pasteAnthropicKey({ token: OAT, accountId: 'default' }, t.deps)).body, { success: true });
    assert.equal(loadTokens(dir, 'default')?.access_token, OAT);
    assert.equal(loadTokens(dir), null, 'multi-account installs do not touch the unscoped slot');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

openAIKeyCheckCases()
  .then(() => legacyConnectCases())
  .then(() => anthropicProbeCases())
  .then(() => anthropicProbeStatusCases())
  .then(() => console.log('api-key-paste regression: OK'))
  .catch((err) => { console.error(err); process.exit(1); });
