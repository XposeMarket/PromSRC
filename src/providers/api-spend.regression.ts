// API-key spend per account + OpenAI key connect on Test.
// Run: npx tsx src/providers/api-spend.regression.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-api-spend-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_APP_DATA_DIR = root;
  process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, '.prometheus');
  process.env.PROMETHEUS_DISABLE_USAGE_AWARENESS_REFRESH = '1';

  try {
    // Configure the two Claude accounts before any module reads (and caches) config.
    const { getConfig } = await import('../config/config');
    getConfig().updateConfig({ llm: { provider: 'anthropic', providers: { anthropic: {
      model: 'claude-opus-5-5', defaultAccountId: 'default',
      accounts: {
        default: { id: 'default', label: 'Main', authType: 'setup_token', status: 'connected' },
        claude_key: { id: 'claude_key', label: 'Claude API key', authType: 'api_key', status: 'connected' },
      },
    } } } } as any);

    // ── 1. Claude 5.x list prices (platform.claude.com pricing, Dec 2026) ──
    const pricing = await import('./model-pricing');
    const rate = (model: string) => {
      const r = pricing.resolveModelPricing('anthropic', model);
      return [r.inputMicrosPerToken, r.outputMicrosPerToken, r.cacheReadMicrosPerToken, r.cacheWriteMicrosPerToken];
    };
    assert.deepEqual(rate('claude-opus-5-5'), [4, 20, 0.2, 5], 'Opus 5.5 must not fall through to the Opus 4 price');
    assert.deepEqual(rate('claude-opus-5-5-20260922'), [4, 20, 0.2, 5]);
    assert.deepEqual(rate('claude-opus-5'), [5, 25, 0.5, 6.25]);
    assert.deepEqual(rate('claude-opus-4-5'), [5, 25, 0.5, 6.25]);
    assert.deepEqual(rate('claude-opus-4-1'), [15, 75, 1.5, 18.75], 'legacy Opus 4.1 keeps its price');
    assert.deepEqual(rate('claude-sonnet-5-5'), [2, 10, 0.1, 2.5]);
    assert.deepEqual(rate('claude-sonnet-5'), [2, 10, 0.2, 2.5]);
    assert.deepEqual(rate('claude-sonnet-4-6'), [3, 15, 0.3, 3.75]);

    // ── 2. Rows priced under an older table are repriced; current/foreign costs are kept ──
    const opusRow = { provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 2, outputTokens: 482, cacheReadTokens: 124379, cacheWriteTokens: 569, cacheWrite1hTokens: 0 };
    const expected = Math.round(2 * 4 + 482 * 20 + 124379 * 0.2 + 569 * 5);
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 233418, pricingVersion: '2026-09-astra-estimates-v1' }), expected, 'old-table row repriced (was $0.233, now ~$0.037)');
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 1234, pricingVersion: pricing.MODEL_PRICING_VERSION }), 1234);
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 99 }), 99, 'unversioned stored cost (imported ledger) is trusted');
    assert.equal(pricing.usageRowCostMicros(opusRow), expected, 'row without cost is estimated');

    // ── 3. Billing kind + attribution of rows without an account id ──
    const limits = await import('./provider-usage-limits');
    assert.equal(limits.accountBilling('anthropic', 'api_key'), 'api');
    assert.equal(limits.accountBilling('anthropic', 'setup_token'), 'subscription');
    assert.equal(limits.accountBilling('openai_codex', 'oauth'), 'subscription');
    assert.equal(limits.accountBilling('openai', 'api_key'), 'api');
    assert.equal(limits.accountBilling('xai', 'oauth'), 'subscription');
    assert.equal(limits.accountBilling('xai', 'api_key'), 'api');
    assert.equal(limits.usageRowMatchesAccount('', 'default', 'default'), true, 'legacy row counts toward the default account');
    assert.equal(limits.usageRowMatchesAccount('', 'claude_key', 'default'), false, 'legacy row never lands on the API-key account');
    assert.equal(limits.usageRowMatchesAccount('claude_key', 'claude_key', 'default'), true);
    assert.equal(limits.usageRowMatchesAccount('anything', undefined, 'default'), true, 'single-account providers match every row');

    // ── 4. Ledger → window cost sums → per-account spend ──
    const usage = await import('./model-usage');
    usage.resetModelUsageIndexForTests();
    const logPath = path.join(root, '.prometheus', 'model-usage.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const now = new Date().toISOString();
    const lastYear = new Date(Date.now() - 400 * 86400000).toISOString();
    const rows = [
      // Subscription history (no account id, old price table).
      { timestamp: now, provider: 'anthropic', model: 'claude-opus-5-5', accountId: '', callType: 'chat', ...opusRow, totalTokens: 125432, source: 'provider', totalCostMicros: 233418, pricingVersion: '2026-09-astra-estimates-v1' },
      // API-key account, today, current table.
      { timestamp: now, provider: 'anthropic', model: 'claude-opus-5-5', accountId: 'claude_key', callType: 'chat', inputTokens: 1000, outputTokens: 1000, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2000, source: 'provider', totalCostMicros: 24000, pricingVersion: pricing.MODEL_PRICING_VERSION },
      // API-key account, long ago: lifetime only.
      { timestamp: lastYear, provider: 'anthropic', model: 'claude-opus-5-5', accountId: 'claude_key', callType: 'chat', inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1, source: 'provider', totalCostMicros: 1000000, pricingVersion: pricing.MODEL_PRICING_VERSION },
    ];
    fs.writeFileSync(logPath, rows.map((row) => JSON.stringify(row) + '\n').join(''));
    const month = await usage.readModelUsageTotalsSince(limits.usageMonthStartMs());
    const today = await usage.readModelUsageTotalsSince(limits.usageDayStartMs());
    const lifetime = await usage.readModelUsageLifetimeTotals();
    assert.equal(month.find((t) => t.accountId === 'claude_key')?.costMicros, 24000, 'window totals carry cost');
    assert.equal(month.find((t) => t.accountId === '')?.costMicros, expected, 'window totals reprice old rows');
    const keySpend = limits.internalSpend('anthropic', month, today, lifetime, 'claude_key', 'default');
    assert.deepEqual(keySpend, { today_usd: 0.024, month_usd: 0.024, total_usd: 1.024, estimated: true });
    const subSpend = limits.internalSpend('anthropic', month, today, lifetime, 'default', 'default');
    assert.equal(subSpend.month_usd, expected / 1e6, 'unattributed history belongs to the default (subscription) account');
    assert.equal(limits.internalTokens('anthropic', month, 'default', lifetime, 'default').total, 125432);
    assert.equal(limits.internalTokens('anthropic', month, 'claude_key', lifetime, 'default').total, 2001);

    // ── 5. /api/usage/limits shape: API-key account gets spend, never the subscription's windows ──
    const result = await limits.getProviderUsageLimits(['anthropic']);
    const keyEntry = result.providers.find((p) => p.account_id === 'claude_key');
    const subEntry = result.providers.find((p) => p.account_id === 'default');
    assert.ok(keyEntry && subEntry, `both Claude accounts are listed: ${JSON.stringify(result.providers.map((p) => p.account_id || '(unnamed)'))}`);
    assert.equal(keyEntry!.billing, 'api');
    assert.deepEqual(keyEntry!.windows, [], 'API-key account must not show subscription windows');
    assert.equal(keyEntry!.error, null, 'API-key account is not told to connect subscription usage tracking');
    assert.equal(keyEntry!.spend.month_usd, 0.024);
    assert.equal(subEntry!.billing, 'subscription');

    // ── 6. OpenAI key: saved only when fresh, into the right account, never displacing a working default ──
    const { saveVerifiedOpenAIKey, isFreshPastedKey } = await import('../gateway/routes/openai-key-save');
    assert.equal(isFreshPastedKey(''), false);
    assert.equal(isFreshPastedKey('••••••••'), false, 'the stored-key mask is not a new key');
    assert.equal(isFreshPastedKey('vault:llm.openai.accounts.default.api_key'), false);
    assert.equal(isFreshPastedKey('  "sk-proj-abc123"\n'), true);
    const makeDeps = (openai: any) => {
      let cfg: any = { llm: { provider: 'anthropic', providers: { openai } } };
      const vault = new Map<string, string>();
      let resets = 0;
      return {
        vault, get cfg() { return cfg; }, get resets() { return resets; },
        deps: {
          config: { getConfig: () => cfg, updateConfig: (patch: any) => { cfg = { ...cfg, ...patch }; } },
          vault: { set: (k: string, v: string) => { vault.set(k, v); } },
          normalizeAccountBlock: (_id: string, block: any) => ({ ...block, accounts: block.accounts || { default: { id: 'default', label: 'OpenAI API account', authType: 'api_key' } }, defaultAccountId: block.defaultAccountId || 'default' }),
          onAccountsChanged: () => { resets += 1; },
        },
      };
    };
    // Raul's live shape: an empty "default" OpenAI account with no key.
    const a = makeDeps({ model: 'gpt-4.1', api_key: '', defaultAccountId: 'default', accounts: { default: { id: 'default', label: 'OpenAI API account', authType: 'api_key', status: 'connected' } } });
    const saved = saveVerifiedOpenAIKey(' sk-proj-abc123 ', '', '', a.deps);
    assert.deepEqual(saved, { saved: true, accountId: 'default', label: 'OpenAI API account' });
    assert.equal(a.vault.get('llm.openai.accounts.default.api_key'), 'sk-proj-abc123', 'key stored in the vault, normalized');
    const savedAccount = a.cfg.llm.providers.openai.accounts.default;
    assert.equal(savedAccount.api_key, 'vault:llm.openai.accounts.default.api_key', 'config holds only a vault reference');
    assert.equal(savedAccount.status, 'connected');
    assert.equal(a.cfg.llm.provider, 'anthropic', 'saving a key never switches the main chat provider');
    assert.equal(a.resets, 1);
    // A second account while the default already has a key: default stays.
    const b = makeDeps({ defaultAccountId: 'default', accounts: { default: { id: 'default', label: 'Work', authType: 'api_key', api_key: 'vault:llm.openai.accounts.default.api_key' } } });
    saveVerifiedOpenAIKey('sk-proj-second', 'openai_side', 'Side project', b.deps);
    assert.equal(b.cfg.llm.providers.openai.defaultAccountId, 'default', 'a working default key is never displaced');
    assert.equal(b.cfg.llm.providers.openai.accounts.openai_side.label, 'Side project');
    assert.equal(b.vault.get('llm.openai.accounts.default.api_key'), undefined, 'other account keys are untouched');
    // Nothing is written for a mask or a bad account id.
    const c = makeDeps({});
    assert.equal(saveVerifiedOpenAIKey('••••••••', '', '', c.deps).saved, false);
    assert.equal(saveVerifiedOpenAIKey('sk-proj-x', '../../evil', '', c.deps).saved, false);
    assert.equal(c.vault.size, 0);
    assert.equal(c.resets, 0);

    // ── 7. Wiring checks: adapter reports the serving account; the route only saves verified fresh keys ──
    const adapter = fs.readFileSync(path.join(__dirname, 'anthropic-adapter.ts'), 'utf8');
    assert.match(adapter, /noteAnthropicAccountServed\(accountId\);[\s\S]{0,300}result\.usage = \{ \.\.\.\(result\.usage \|\| \{\}\), accountId \}/, 'anthropic chat() records the account that served the call');
    const client = fs.readFileSync(path.join(__dirname, '..', 'agents', 'ollama-client.ts'), 'utf8');
    assert.equal((client.match(/if \(!usage\.accountId\) usage\.accountId = getProviderRuntimeIdentity\(activeProvider\)\?\.accountId \|\| '';/g) || []).length, 2, 'chat and generate rows fall back to the resolved account');
    const router = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'routes', 'settings.router.ts'), 'utf8');
    assert.match(router, /if \(result\.success && req\.body\?\.save === true && isFreshPastedKey\(req\.body\?\.api_key\)\)/, 'save only after a successful check of a fresh key');

    console.log('api-spend regression: OK');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp cleanup best effort */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
