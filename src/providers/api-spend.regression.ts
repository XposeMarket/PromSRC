// API-key spend per account (Settings + Hub usage cards). Synthetic data only.
// Run: npx tsx src/providers/api-spend.regression.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPageSource } from '../../scripts/lib/page-source.cjs';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-api-spend-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_APP_DATA_DIR = root;
  process.env.PROMETHEUS_RUNTIME_DIR = path.join(root, '.prometheus');
  process.env.PROMETHEUS_DISABLE_USAGE_AWARENESS_REFRESH = '1';

  try {
    // Configure the two Claude accounts before any module reads (and caches) config.
    const { getConfig } = await import('../config/config');
    const claudeConfig = (defaultAccountId: string, extra: Record<string, unknown> = {}) => ({ llm: { provider: 'anthropic', providers: { anthropic: {
      model: 'claude-opus-5-5', defaultAccountId,
      accounts: {
        default: { id: 'default', label: 'Main', authType: 'setup_token', status: 'connected' },
        claude_key: { id: 'claude_key', label: 'Claude API key', authType: 'api_key', status: 'connected' },
      },
    } } }, ...extra } as any);
    getConfig().updateConfig(claudeConfig('default'));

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
    assert.deepEqual(rate('claude-opus-4-6'), [5, 25, 0.5, 6.25]);
    assert.deepEqual(rate('claude-opus-4-1'), [15, 75, 1.5, 18.75], 'legacy Opus 4.1 keeps its price');
    assert.deepEqual(rate('claude-sonnet-5-5'), [2, 10, 0.1, 2.5]);
    assert.deepEqual(rate('claude-sonnet-5'), [2, 10, 0.2, 2.5]);
    assert.deepEqual(rate('claude-sonnet-4-6'), [3, 15, 0.3, 3.75]);

    // ── 2. [Astra #3] Only rows whose rate changed in this table are repriced ──
    const OLD = '2026-09-astra-estimates-v1';
    const opusRow = { provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 2, outputTokens: 482, cacheReadTokens: 124379, cacheWriteTokens: 569, cacheWrite1hTokens: 0 };
    const expected = Math.round(2 * 4 + 482 * 20 + 124379 * 0.2 + 569 * 5);
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 233418, pricingVersion: OLD }), expected, 'old-table Opus 5.5 row repriced (was $0.233, now ~$0.037)');
    for (const model of ['claude-opus-5', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-opus-4-5']) {
      assert.notEqual(pricing.usageRowCostMicros({ ...opusRow, model, totalCostMicros: 777, pricingVersion: OLD }), 777, `${model}: rate changed in this table, so old rows are repriced`);
    }
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 1234, pricingVersion: pricing.MODEL_PRICING_VERSION }), 1234, 'current-table row keeps its stored cost');
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 99 }), 99, 'unversioned stored cost (imported ledger) is trusted');
    assert.equal(pricing.usageRowCostMicros(opusRow), expected, 'row without cost is estimated');
    // Unrelated rows keep the cost they were written with, even under the old table.
    const unrelated: Array<[string, string]> = [
      ['anthropic', 'claude-opus-4-6'], ['anthropic', 'claude-opus-4-1'], ['anthropic', 'claude-sonnet-4-6'],
      ['anthropic', 'claude-haiku-4-5'], ['openai', 'gpt-5.4'], ['xai', 'grok-4.3'], ['gemini', 'gemini-4-neon'],
    ];
    for (const [provider, model] of unrelated) {
      assert.equal(pricing.usageRowCostMicros({ ...opusRow, provider, model, totalCostMicros: 4321, pricingVersion: OLD }), 4321, `${provider}/${model}: unchanged rate, stored cost kept`);
    }
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, model: 'claude-sonnet-4-6', actualModel: 'claude-opus-5-5', totalCostMicros: 4321, pricingVersion: OLD }), expected, 'actualModel decides (served by Opus 5.5)');
    // A user/config price override for the model: the row keeps its stored cost.
    getConfig().updateConfig({ usage_pricing: { models: { 'anthropic/claude-opus-5-5': { input: 4, output: 20 } } } } as any);
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 233418, pricingVersion: OLD }), 233418, 'config-priced model keeps its stored cost');
    getConfig().updateConfig({ usage_pricing: { models: { 'anthropic/claude-opus-5-5': null } } } as any);
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 233418, pricingVersion: OLD }), expected, 'override removed: repriced again');
    // A row priced from a config override keeps its stored cost after the override is gone.
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 5555, pricingVersion: OLD, pricingSource: 'config' }), 5555, 'config-priced row keeps its cost after override removal');
    assert.equal(pricing.usageRowCostMicros({ ...opusRow, totalCostMicros: 5555, pricingVersion: pricing.MODEL_PRICING_VERSION, pricingSource: 'config' }), 5555);

    // The initial 5.6 rollout and corrected writer shared the same v2 stamp.
    const v2 = '2026-12-claude-5x-v2';
    const legacy56 = { provider: 'anthropic', model: 'claude-opus-5-6', pricingSource: 'built_in_estimate', pricingVersion: v2,
      inputTokens: 100, outputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 12, cacheWrite1hTokens: 4, totalCostMicros: 2670 };
    const sonnet56 = { ...legacy56, actualModel: 'claude-sonnet-5.6-20261222', totalCostMicros: 534 };
    assert.notEqual(pricing.getPricingSnapshot().version, v2);
    assert.equal(pricing.usageRowCostMicros(legacy56), 692);
    assert.equal(pricing.usageRowCostMicros(sonnet56), 346);
    const breakdown = pricing.usageRowCostBreakdown({ ...legacy56, inputCostMicros: 1500, cacheWriteCostMicros: 270 }, pricing.getPricingSnapshot());
    assert.deepEqual([breakdown.inputCostMicros, breakdown.outputCostMicros, breakdown.cacheReadCostMicros, breakdown.cacheWriteCostMicros, breakdown.totalCostMicros], [400, 200, 20, 72, 692]);
    for (const change of [{ pricingSource: 'config' }, { pricingSource: undefined }, { pricingVersion: undefined },
      { model: 'claude-opus-5-5' }, { model: 'claude-opus-5-60' }, { actualModel: 'claude-sonnet-5' },
      { pricingVersion: pricing.MODEL_PRICING_VERSION }, { totalCostMicros: 2671 }, { totalCostMicros: 692 }]) {
      const kept = { ...legacy56, ...change };
      assert.equal(pricing.usageRowCostMicros(kept), kept.totalCostMicros);
    }
    // ── 3. [Astra #5] Billing kind: only Anthropic/OpenAI/xAI API keys are 'api' ──
    const limits = await import('./provider-usage-limits');
    assert.equal(limits.accountBilling('anthropic', 'api_key'), 'api');
    assert.equal(limits.accountBilling('anthropic', 'setup_token'), 'subscription');
    assert.equal(limits.accountBilling('openai_codex', 'oauth'), 'subscription');
    assert.equal(limits.accountBilling('openai', 'api_key'), 'api');
    assert.equal(limits.accountBilling('openai', undefined), 'api');
    assert.equal(limits.accountBilling('xai', 'oauth'), 'subscription');
    assert.equal(limits.accountBilling('xai', 'api_key'), 'api');
    for (const local of ['ollama', 'llama_cpp', 'lm_studio', 'lmstudio', 'llamacpp']) {
      assert.equal(limits.accountBilling(local, 'api_key'), 'local', `${local} is a local runtime, never an API key`);
      assert.equal(limits.accountBilling(local), 'local');
    }
    for (const other of ['gemini', 'perplexity', 'opencode']) {
      assert.notEqual(limits.accountBilling(other, 'api_key'), 'api', `${other} gets no API key badge`);
    }

    // ── 4. [Astra #1] Untagged rows never land on a named account ──
    assert.equal(limits.usageRowMatchesAccount('', 'default'), false, 'untagged row does not follow the default account');
    assert.equal(limits.usageRowMatchesAccount('', 'claude_key'), false);
    assert.equal(limits.usageRowMatchesAccount('claude_key', 'claude_key'), true);
    assert.equal(limits.usageRowMatchesAccount('anything', undefined), true, 'single-account providers match every row');
    assert.equal(limits.usageRowMatchesAccount('', undefined), true);

    const usage = await import('./model-usage');
    usage.resetModelUsageIndexForTests();
    const logPath = path.join(root, '.prometheus', 'model-usage.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const now = new Date().toISOString();
    const lastYear = new Date(Date.now() - 400 * 86400000).toISOString();
    const row = (extra: Record<string, unknown>) => ({ timestamp: now, provider: 'anthropic', model: 'claude-opus-5-5', callType: 'chat', inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, source: 'provider', pricingVersion: pricing.MODEL_PRICING_VERSION, ...extra });
    const rows = [
      // Untagged history (no account id, old price table).
      { ...row({ accountId: '', ...opusRow, totalTokens: 125432 }), totalCostMicros: 233418, pricingVersion: OLD },
      // Subscription account, tagged.
      row({ accountId: 'default', totalTokens: 10, totalCostMicros: 5000 }),
      // API-key account, today, current table.
      row({ accountId: 'claude_key', inputTokens: 1000, outputTokens: 1000, totalTokens: 2000, totalCostMicros: 24000 }),
      // API-key account, long ago: lifetime only.
      row({ timestamp: lastYear, accountId: 'claude_key', totalTokens: 1, totalCostMicros: 1000000 }),
    ];
    fs.writeFileSync(logPath, rows.map((r) => JSON.stringify(r) + '\n').join(''));
    const month = await usage.readModelUsageTotalsSince(limits.usageMonthStartMs());
    const today = await usage.readModelUsageTotalsSince(limits.usageDayStartMs());
    const lifetime = await usage.readModelUsageLifetimeTotals();
    assert.equal(month.find((t) => t.accountId === 'claude_key')?.costMicros, 24000, 'window totals carry cost');
    assert.equal(month.find((t) => t.accountId === '')?.costMicros, expected, 'window totals reprice old Opus 5.5 rows');

    const spendFor = (accountId: string, defaultAccountId: string) => limits.internalSpend('anthropic', month, today, lifetime, accountId, defaultAccountId);
    assert.deepEqual(spendFor('claude_key', 'default'), { today_usd: 0.024, month_usd: 0.024, total_usd: 1.024, unattributed_usd: 0, estimated: true });
    assert.deepEqual(spendFor('default', 'default'), { today_usd: 0.005, month_usd: 0.005, total_usd: 0.005, unattributed_usd: expected / 1e6, estimated: true }, 'untagged history is reported once, separately, on the default entry');
    // Switching the default must not move spend between cards: totals stay, only the untagged line moves.
    assert.deepEqual(spendFor('claude_key', 'claude_key'), { today_usd: 0.024, month_usd: 0.024, total_usd: 1.024, unattributed_usd: expected / 1e6, estimated: true });
    assert.deepEqual(spendFor('default', 'claude_key'), { today_usd: 0.005, month_usd: 0.005, total_usd: 0.005, unattributed_usd: 0, estimated: true });
    const single = limits.internalSpend('anthropic', month, today, lifetime, undefined, undefined);
    assert.equal(single.unattributed_usd, 0, 'single-account provider: untagged rows are already in the totals');
    assert.equal(single.month_usd, (expected + 5000 + 24000) / 1e6);
    assert.equal(limits.internalTokens('anthropic', month, 'default', lifetime).total, 10, 'untagged tokens are not added to the default account');
    assert.equal(limits.internalTokens('anthropic', month, 'claude_key', lifetime).total, 2001);

    // ── 5. /api/usage/limits shape: API-key account gets spend, never the subscription's windows ──
    const result = await limits.getProviderUsageLimits(['anthropic']);
    const keyEntry = result.providers.find((p) => p.account_id === 'claude_key');
    const subEntry = result.providers.find((p) => p.account_id === 'default');
    assert.ok(keyEntry && subEntry, `both Claude accounts are listed: ${JSON.stringify(result.providers.map((p) => p.account_id || '(unnamed)'))}`);
    assert.equal(keyEntry!.billing, 'api');
    assert.deepEqual(keyEntry!.windows, [], 'API-key account must not show subscription windows');
    assert.equal(keyEntry!.error, null, 'API-key account is not told to connect subscription usage tracking');
    assert.equal(keyEntry!.spend.month_usd, 0.024);
    assert.equal(keyEntry!.spend.unattributed_usd, 0);
    assert.equal(subEntry!.billing, 'subscription');
    assert.equal(subEntry!.spend.month_usd, 0.005);
    assert.equal(subEntry!.spend.unattributed_usd, expected / 1e6, 'untagged usage reported on the default account entry');
    getConfig().updateConfig(claudeConfig('claude_key'));
    const switched = await limits.getProviderUsageLimits(['anthropic']);
    const keyAfter = switched.providers.find((p) => p.account_id === 'claude_key')!;
    const subAfter = switched.providers.find((p) => p.account_id === 'default')!;
    assert.equal(keyAfter.spend.month_usd, 0.024, 'changing the default does not move spend onto the API-key card');
    assert.equal(subAfter.spend.month_usd, 0.005);
    assert.equal(keyAfter.spend.unattributed_usd, expected / 1e6);
    assert.equal(subAfter.spend.unattributed_usd, 0);
    getConfig().updateConfig(claudeConfig('default'));

    // ── 5b. [Astra] Adding/removing a config override invalidates indexed costs ──
    // Cached reads (usage index, window totals) must match a fresh read with no manual reset.
    const snapshot = async () => {
      const r = await limits.getProviderUsageLimits(['anthropic']);
      const m = await usage.readModelUsageTotalsSince(limits.usageMonthStartMs());
      const d = await usage.readModelUsageTotalsSince(limits.usageDayStartMs());
      const life = await usage.readModelUsageLifetimeTotals();
      return {
        spend: Object.fromEntries(r.providers.map((p) => [p.account_id || '', p.spend])),
        month: Object.fromEntries(m.map((t) => [t.accountId, t.costMicros])),
        today: Object.fromEntries(d.map((t) => [t.accountId, t.costMicros])),
        lifetime: Object.fromEntries(life.map((t) => [t.accountId, t.totalCostMicros])),
      };
    };
    const fresh = async () => { usage.resetModelUsageIndexForTests(); return snapshot(); };
    const before = await snapshot();
    assert.equal(before.month[''], expected);
    // Warm the 15-second window-total cache for this exact cutoff, then change pricing.
    const monthStart = limits.usageMonthStartMs();
    assert.equal((await usage.readModelUsageTotalsSince(monthStart)).find((t) => t.accountId === '')?.costMicros, expected);
    getConfig().updateConfig({ usage_pricing: { models: { 'anthropic/claude-opus-5-5': { input: 4, output: 20 } } } } as any);
    assert.equal((await usage.readModelUsageTotalsSince(monthStart)).find((t) => t.accountId === '')?.costMicros, 233418, 'window-total cache misses after a pricing change');
    const withOverride = await snapshot();
    assert.equal(withOverride.month[''], 233418, 'override added: indexed month cost no longer repriced');
    assert.equal(withOverride.today[''], 233418, 'override added: indexed today cost no longer repriced');
    assert.equal(withOverride.lifetime[''], 233418, 'override added: indexed lifetime cost no longer repriced');
    assert.equal(withOverride.spend.default.unattributed_usd, 0.233418);
    assert.deepEqual(withOverride, await fresh(), 'override added: cached totals match a fresh read');
    getConfig().updateConfig({ usage_pricing: { models: { 'anthropic/claude-opus-5-5': null } } } as any);
    const removed = await snapshot();
    assert.deepEqual(removed, before, 'override removed: totals return to built-in pricing');
    assert.deepEqual(removed, await fresh(), 'override removed: cached totals match a fresh read');
    assert.equal(removed.spend.claude_key.total_usd, 1.024, 'unrelated account totals unchanged');

    const mixed = [legacy56, sonnet56].map((item) => row({ ...item, accountId: 'default', totalTokens: 222 }));
    const original = mixed.map((item) => JSON.stringify(item) + '\n').join('');
    fs.writeFileSync(logPath, original);
    const repaired = await fresh();
    assert.equal(repaired.today.default, 1038);
    assert.equal(repaired.lifetime.default, 1038);
    getConfig().updateConfig({ usage_pricing: { models: { 'anthropic/claude-opus-5-6': { input: 1 } } } } as any);
    assert.equal((await snapshot()).month.default, 2670 + 346);
    getConfig().updateConfig({ usage_pricing: { models: { 'anthropic/claude-opus-5-6': null } } } as any);
    assert.deepEqual(await snapshot(), repaired);
    assert.equal(fs.readFileSync(logPath, 'utf8'), original);

    // ── 5c. [Astra race] One immutable pricing snapshot prices a whole multi-chunk scan ──
    // Two identical repriceable Opus 5.5 rows, one per 64 KiB chunk. The override flips
    // after the first chunk is processed (just before the second chunk read). Each scan
    // must price both rows the same way: 800 (built-in, 2 x 100 x $4/M) or 3400 (override
    // keeps the stored 1700 each), never the mixed 2100 that would then sit in the cache.
    const BUILT_IN = 800, OVERRIDE = 3400;
    const raceRow = JSON.stringify({ timestamp: new Date().toISOString(), provider: 'anthropic', accountId: 'race', model: 'claude-opus-5-5', callType: 'chat', inputTokens: 100, outputTokens: 0, totalTokens: 100, totalCostMicros: 1700, pricingVersion: OLD });
    const CHUNK = 64 * 1024;
    fs.writeFileSync(logPath, raceRow.padEnd(CHUNK - 1) + '\n' + raceRow + '\n');
    const setOverride = (on: boolean) => getConfig().updateConfig({ usage_pricing: { models: { 'anthropic/claude-opus-5-5': on ? { input: 4, output: 20 } : null } } } as any);
    const realOpen = fs.promises.open;
    let flipTo: boolean | null = null;
    let flipped = 0;
    (fs.promises as any).open = async function (this: unknown, file: fs.PathLike, ...args: any[]) {
      const handle = await (realOpen as any).call(this, file, ...args);
      if (String(file) !== logPath || flipTo === null) return handle;
      const read = handle.read.bind(handle);
      let reads = 0;
      handle.read = async (...readArgs: any[]) => {
        if (++reads === 2 && flipTo !== null) { setOverride(flipTo); flipped++; }
        return read(...readArgs);
      };
      return handle;
    };
    const raceCost = (totals: Array<{ accountId: string; costMicros?: number; totalCostMicros?: number }>) => {
      const t = totals.find((x) => x.accountId === 'race');
      return t?.costMicros ?? t?.totalCostMicros;
    };
    let unaligned = Date.now() - 3_600_000;
    if (unaligned % (15 * 60_000) === 0) unaligned += 1;
    const reads = {
      lifetime: async () => raceCost(await usage.readModelUsageLifetimeTotals()),
      month: async () => raceCost(await usage.readModelUsageTotalsSince(limits.usageMonthStartMs())),
      scan: async () => raceCost(await usage.readModelUsageTotalsSince(unaligned)), // unaligned: ledger window scan, not the index
    };
    try {
      for (const start of [false, true]) {
        for (const [name, read] of Object.entries(reads)) {
          setOverride(start);
          usage.resetModelUsageIndexForTests();
          flipTo = !start;
          flipped = 0;
          const raced = await read();
          flipTo = null;
          assert.equal(flipped, 1, `${name}: override flipped mid-scan`);
          assert.ok(raced === BUILT_IN || raced === OVERRIDE, `${name} (start override=${start}): mid-scan flip must not mix prices, got ${raced}`);
          // Restore the starting config: the cached read must equal a fresh read.
          setOverride(start);
          const cached = await read();
          usage.resetModelUsageIndexForTests();
          const freshRead = await read();
          assert.equal(cached, freshRead, `${name} (start override=${start}): cached read after restore equals a fresh read`);
          assert.equal(freshRead, start ? OVERRIDE : BUILT_IN);
        }
      }
    } finally {
      (fs.promises as any).open = realOpen;
      flipTo = null;
      setOverride(false);
      usage.resetModelUsageIndexForTests();
    }
    // The snapshot is detached from config and immutable.
    setOverride(true);
    const priced = pricing.getPricingSnapshot();
    assert.ok(Object.isFrozen(priced) && Object.isFrozen(priced.overrides) && Object.isFrozen((priced.overrides as any)['anthropic/claude-opus-5-5']), 'snapshot is deep-frozen');
    assert.equal(priced.signature, pricing.modelPricingSignature(), 'modelPricingSignature() is the snapshot signature');
    setOverride(false);
    assert.equal(pricing.usageRowCostMicros(JSON.parse(raceRow), priced), 1700, 'a snapshot keeps its prices after config changes');
    assert.equal(pricing.usageRowCostMicros(JSON.parse(raceRow)), 400, 'no snapshot: current config');
    assert.notEqual(pricing.getPricingSnapshot().signature, priced.signature);
    // Every scan-path caller passes the snapshot: no per-row config read remains.
    for (const rel of ['model-usage-index.ts', 'model-usage.ts']) {
      const text = readPageSource(path.join(__dirname, rel));
      const calls = text.match(/usageRowCostMicros\([^)]*\)/g) || [];
      assert.ok(calls.length > 0 && calls.every((c) => /,\s*\w+\)$/.test(c)), `${rel}: usageRowCostMicros callers pass the pricing snapshot: ${calls.join(' | ')}`);
    }


    // ── 6. [Astra #2] generate() after account failover reports the account that served it ──
    const { AnthropicAdapter } = await import('./anthropic-adapter');
    const adapter: any = Object.create(AnthropicAdapter.prototype);
    const tried: string[] = [];
    adapter.accountCandidates = () => ['first', 'second'];
    adapter.chatOnAccount = async (accountId: string) => {
      tried.push(accountId);
      if (accountId === 'first') throw Object.assign(new Error('API error 429'), { status: 429, accountFailover: true });
      return { message: { role: 'assistant', content: 'ok' }, usage: { inputTokens: 3, outputTokens: 4, source: 'provider' } };
    };
    const generated = await adapter.generate('hi', 'claude-opus-5-5', {});
    assert.deepEqual(tried, ['first', 'second']);
    assert.equal(generated.response, 'ok');
    assert.equal(generated.usage?.accountId, 'second', 'generate usage carries the serving account after failover');
    assert.equal(generated.usage?.inputTokens, 3, 'generate passes the provider-reported usage through');
    assert.equal(usage.normalizeUsage(generated.usage, {}).accountId, 'second', 'the usage row keeps that account');
    const chatted = await adapter.chat([{ role: 'user', content: 'hi' }], 'claude-opus-5-5', {});
    assert.equal(chatted.usage?.accountId, 'second', 'chat() stamps the serving account too');
    const client = fs.readFileSync(path.join(__dirname, '..', 'agents', 'ollama-client.ts'), 'utf8');
    assert.equal((client.match(/if \(!usage\.accountId\) usage\.accountId = getProviderRuntimeIdentity\(activeProvider\)\?\.accountId \|\| '';/g) || []).length, 2, 'chat and generate rows fall back to the resolved account only when the adapter did not report one');

    // ── 7. [Astra #4] Metered cards keep the monthly budget gauge; untagged line renders ──
    const cardSource = fs.readFileSync(path.join(__dirname, '..', '..', 'web-ui', 'src', 'components', 'provider-usage-card.js'), 'utf8')
      .replace(/^import \{ escHtml \} from '..\/utils.js';$/m, "const escHtml = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' })[c]);");
    assert.ok(!/from '..\/utils.js'/.test(cardSource), 'card import stubbed for node');
    const cardFile = path.join(root, 'provider-usage-card.mjs');
    fs.writeFileSync(cardFile, cardSource);
    const { renderProviderUsageCard } = await import(pathToFileURL(cardFile).href);
    const budget = { limit_tokens: 1_000_000, used_tokens: 250_000, used_percent: 25 };
    const spend = { today_usd: 0.5, month_usd: 3, total_usd: 9, unattributed_usd: 0, estimated: true };
    const metered = renderProviderUsageCard({ provider: 'openai', label: 'OpenAI', billing: 'api', windows: [], budget, spend, tokens: {} });
    assert.match(metered, /Monthly budget/, 'metered card renders the budget gauge');
    assert.match(metered, /250K \/ 1\.0M tokens/, 'metered card renders the budget limit');
    assert.match(metered, /\$3\.00/, 'metered card still renders spend');
    assert.match(metered, /API key<\/span>/);
    const meteredWithWindows = renderProviderUsageCard({ provider: 'xai', label: 'xAI', billing: 'api', windows: [{ label: 'Monthly credits', used_percent: 10, reset_at: null }], budget, spend, tokens: {} });
    assert.match(meteredWithWindows, /Monthly credits[\s\S]*Monthly budget[\s\S]*\$3\.00/, 'windows, budget and spend all render');
    assert.doesNotMatch(renderProviderUsageCard({ provider: 'openai', billing: 'api', windows: [], budget: null, spend, tokens: {} }), /Monthly budget/);
    const local = renderProviderUsageCard({ provider: 'ollama', label: 'Ollama (local)', billing: 'local', windows: [], budget, spend, tokens: {} });
    assert.doesNotMatch(local, /API key<\/span>/, 'local runtime gets no API key badge');
    assert.match(local, /Monthly budget/);
    const subCard = renderProviderUsageCard({ provider: 'anthropic', label: 'Claude', billing: 'subscription', account_id: 'default', windows: [], budget: null, spend: { ...spend, unattributed_usd: 0.037 }, tokens: {} });
    assert.match(subCard, /Earlier untagged usage <b>\$0\.04<\/b>/, 'untagged usage shows as its own line on the default card');
    assert.doesNotMatch(renderProviderUsageCard({ provider: 'anthropic', billing: 'api', windows: [], budget: null, spend, tokens: {} }), /Earlier untagged usage/);
    assert.match(renderProviderUsageCard({ provider: 'anthropic', billing: 'api', windows: [], budget: null, spend: { ...spend, unattributed_usd: 1.5 }, tokens: {} }), /Earlier untagged usage <b>\$1\.50<\/b>/);

    // ── 8. Credential persistence is out of scope: Test stays read-only ──
    const repo = path.join(__dirname, '..', '..');
    assert.equal(fs.existsSync(path.join(repo, 'src', 'gateway', 'routes', 'openai-key-save.ts')), false);
    assert.equal(fs.existsSync(path.join(repo, 'web-ui', 'src', 'settings', 'openai-key-connect.js')), false);
    for (const rel of ['src/gateway/routes/settings.router.ts', 'web-ui/src/pages/SettingsPage.js', 'web-ui/src/mobile/mobile-settings.js']) {
      const text = readPageSource(path.join(repo, rel));
      assert.doesNotMatch(text, /save:\s*true|openai-key-save|openai-key-connect/, `${rel}: no credential write on Test`);
    }

    console.log('api-spend regression: OK');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp cleanup best effort */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
