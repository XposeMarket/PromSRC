import { getConfig } from '../config/config';

// Bump when rates or matching rules change: this also invalidates indexed totals.
const CLAUDE_V2 = '2026-12-claude-5x-v2';
export const MODEL_PRICING_VERSION = '2026-12-claude-5x-v3';

export interface ResolvedModelPricing {
  provider: string;
  model: string;
  inputMicrosPerToken: number;
  outputMicrosPerToken: number;
  reasoningMicrosPerToken: number;
  cacheReadMicrosPerToken: number;
  cacheWriteMicrosPerToken: number;
  source: 'config' | 'built_in_estimate' | 'fallback_estimate' | 'local';
  pricingVersion: string;
}

export interface ModelUsageCostEstimate {
  inputCostMicros: number;
  outputCostMicros: number;
  reasoningCostMicros: number;
  cacheReadCostMicros: number;
  cacheWriteCostMicros: number;
  totalCostMicros: number;
  pricingSource: string;
  pricingVersion: string;
}

type PricingRule = {
  provider?: RegExp;
  model: RegExp;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  source?: ResolvedModelPricing['source'];
  /** Correct pre-v2 estimates for this model on read. */
  repriced?: boolean;
};

// Rates are USD per 1M tokens. Because cost is stored in micro-dollars,
// the per-token micro-dollar rate has the same numeric value.
const BUILT_IN_RULES: PricingRule[] = [
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-6\.3-astra(?:-|$)/i, input: 8, output: 40, cacheRead: 0.40, cacheWrite: 10 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-6\.2-astra(?:-|$)/i, input: 8, output: 40, cacheRead: 0.40, cacheWrite: 10 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-6\.2-sol(?:-|$)/i, input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 },
  { provider: /^openai$/i, model: /^gpt-6\.1-terra(?:-|$)/i, input: 1, output: 5, cacheRead: 0.05 },
  { provider: /^openai_codex$/i, model: /^gpt-6\.1-terra(?:-|$)/i, input: 1, output: 5, cacheRead: 0.05 },
  { provider: /^(ollama|llama_cpp|lm_studio)$/i, model: /.*/, input: 0, output: 0, source: 'local' },

  { provider: /^(openai|openai_codex)$/i, model: /^gpt-6-astra(?:-|$)/i, input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 12.50 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-6(?:\.1)?-sol(?:-|$)/i, input: 2.00, output: 10.00, cacheRead: 0.20, cacheWrite: 2.50 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-6-luna(?:-|$)/i, input: 0.10, output: 0.50, cacheRead: 0.01 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-5\.5/i, input: 5.00, output: 30.00, cacheRead: 0.50 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-5\.4-nano/i, input: 0.20, output: 1.25, cacheRead: 0.020 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-5\.4-mini/i, input: 0.75, output: 4.50, cacheRead: 0.075 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-5\.4/i, input: 2.50, output: 15.00, cacheRead: 0.25 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-5-nano/i, input: 0.05, output: 0.40, cacheRead: 0.005 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-5-mini/i, input: 0.25, output: 2.00, cacheRead: 0.025 },
  { provider: /^(openai|openai_codex)$/i, model: /(?:mini|spark)/i, input: 0.25, output: 2.00, cacheRead: 0.025 },
  { provider: /^(openai|openai_codex)$/i, model: /(?:nano)/i, input: 0.10, output: 0.40, cacheRead: 0.010 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-4\.1/i, input: 2.00, output: 8.00, cacheRead: 0.50 },
  { provider: /^(openai|openai_codex)$/i, model: /^gpt-5/i, input: 1.25, output: 10.00, cacheRead: 0.125 },
  { provider: /^(openai|openai_codex)$/i, model: /^o[134]/i, input: 2.50, output: 10.00, cacheRead: 1.25 },

  // Official 5.2 rates; precede the legacy Fable family fallback.
  { provider: /^anthropic$/i, model: /^claude-(?:fable|mythos)-5-2(?:-|$)/i, input: 8.00, output: 40.00, cacheRead: 0.20, cacheWrite: 10.00 },
  { provider: /^anthropic$/i, model: /fable/i, input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 12.50 },
  // Official rates, platform.claude.com/docs/en/about-claude/pricing (Dec 2026).
  // Must precede the legacy /opus/ and /sonnet/ fallbacks (Opus 4/4.1, Sonnet 4.x prices).
  // Version 2 added these rates but initially missed the 5.6 model IDs.
  { provider: /^anthropic$/i, model: /opus-5[-.][56](?:-|$)/i, input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00, repriced: true },
  { provider: /^anthropic$/i, model: /opus-5(?:$|-\d{8}|-latest)/i, input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25, repriced: true },
  { provider: /^anthropic$/i, model: /sonnet-5[-.][56](?:-|$)/i, input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50, repriced: true },
  { provider: /^anthropic$/i, model: /sonnet-5(?:$|-\d{8}|-latest)/i, input: 2.00, output: 10.00, cacheRead: 0.20, cacheWrite: 2.50, repriced: true },
  { provider: /^anthropic$/i, model: /opus-4[-.]5(?:-|$)/i, input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25, repriced: true },
  { provider: /^anthropic$/i, model: /opus-4-(6|7|8)|opus-4\.(6|7|8)/i, input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25 },
  { provider: /^anthropic$/i, model: /opus/i, input: 15.00, output: 75.00, cacheRead: 1.50, cacheWrite: 18.75 },
  { provider: /^anthropic$/i, model: /sonnet/i, input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 3.75 },
  // Haiku 5.5 short-prompt tier (<=100K): $0.10/$0.50. Long prompts bill $0.50/$2.50.
  { provider: /^anthropic$/i, model: /haiku-5|haiku-5\.5/i, input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
  { provider: /^anthropic$/i, model: /haiku/i, input: 1.00, output: 5.00, cacheRead: 0.10, cacheWrite: 1.25 },

  { provider: /^xai$/i, model: /^(grok-build-0\.1|grok-code-fast)/i, input: 1.00, output: 2.00, cacheRead: 0.20 },
  { provider: /^xai$/i, model: /^grok-4\.5/i, input: 2.00, output: 6.00, cacheRead: 0.20 },
  { provider: /^xai$/i, model: /^grok-4\.6/i, input: 2.00, output: 6.00, cacheRead: 0.20 },
  { provider: /^xai$/i, model: /^grok-4\.7/i, input: 2.00, output: 6.00, cacheRead: 0.20 },
  { provider: /^xai$/i, model: /^grok-4\.(?:3|20)|^grok-latest/i, input: 1.25, output: 2.50, cacheRead: 0.20 },
  { provider: /^xai$/i, model: /grok/i, input: 1.25, output: 2.50, cacheRead: 0.20 },
  // Gemini 4, paid tier (ai.google.dev/gemini-api/docs/pricing, Nov 2026). Carbon and Argon double on Dec 1 2026
  // (00:00 Pacific); the rate is picked when the gateway starts.
  { provider: /^gemini$/i, model: /^gemini-4-neon/i, input: 3.00, output: 15.00, cacheRead: 0.15 },
  { provider: /^gemini$/i, model: /^gemini-4-(?:carbon|argon)/i, ...(Date.now() < Date.UTC(2026, 11, 1, 8) ? { input: 2.00, output: 10.00, cacheRead: 0.10 } : { input: 4.00, output: 20.00, cacheRead: 0.20 }) },
  { provider: /^gemini$/i, model: /^gemini-4-hydrogen/i, input: 1.50, output: 7.50, cacheRead: 0.075 },
  { provider: /^gemini$/i, model: /flash|lite/i, input: 0.35, output: 1.05 },
  { provider: /^gemini$/i, model: /pro/i, input: 1.25, output: 10.00 },
  { provider: /^perplexity$/i, model: /.*/, input: 1.00, output: 1.00 },
];

function normalizeProvider(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

function normalizeModel(value: unknown): string {
  return String(value || '').trim();
}

function normalizeRate(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Price inputs for one read: the built-in table version plus a detached, deep-frozen
 * copy of the config price overrides, and the signature derived from those same bytes.
 * A ledger scan takes one snapshot and prices every row from it, so a config change
 * during the scan can never mix two price sets into one cached sum.
 */
export interface ModelPricingSnapshot {
  readonly version: string;
  readonly overrides: Readonly<Record<string, unknown>>;
  readonly signature: string;
}

function readLiveOverrideModels(): any {
  const cfg = getConfig().getConfig() as any;
  const pricing = cfg?.usage_pricing || cfg?.model_pricing || cfg?.pricing;
  return pricing?.models || pricing?.model_prices || {};
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) deepFreeze((value as any)[key]);
  }
  return value;
}

let lastSnapshot: ModelPricingSnapshot | null = null;

/** Reads the config overrides once; the result never changes and shares nothing with config. */
export function getPricingSnapshot(): ModelPricingSnapshot {
  let json = '';
  try { json = JSON.stringify(readLiveOverrideModels()) || ''; } catch { /* no config: built-in prices only */ }
  const signature = `${MODEL_PRICING_VERSION}\u0000${json}`;
  // Snapshots are deep-frozen, so an unchanged config reuses the last one instead of re-parsing.
  if (lastSnapshot?.signature === signature) return lastSnapshot;
  let overrides: Record<string, unknown> = {};
  try {
    const parsed = json ? JSON.parse(json) : {};
    if (parsed && typeof parsed === 'object') overrides = parsed;
  } catch { /* unparseable: built-in prices only */ }
  lastSnapshot = Object.freeze({ version: MODEL_PRICING_VERSION, overrides: deepFreeze(overrides), signature });
  return lastSnapshot;
}

function readConfigPricing(provider: string, model: string, snapshot?: ModelPricingSnapshot): Partial<ResolvedModelPricing> | null {
  try {
    const models: any = snapshot ? snapshot.overrides : readLiveOverrideModels();
    const raw =
      models?.[`${provider}/${model}`]
      || models?.[`${provider}:${model}`]
      || models?.[model]
      || models?.[provider]?.[model]
      || null;
    if (!raw || typeof raw !== 'object') return null;
    const rates = raw.per_million_usd || raw.usd_per_million || raw;
    const input = normalizeRate(rates.input ?? rates.input_usd_per_million ?? rates.prompt);
    const output = normalizeRate(rates.output ?? rates.output_usd_per_million ?? rates.completion);
    if (input == null && output == null) return null;
    return {
      inputMicrosPerToken: input ?? output ?? 0,
      outputMicrosPerToken: output ?? input ?? 0,
      reasoningMicrosPerToken: normalizeRate(rates.reasoning ?? rates.reasoning_usd_per_million) ?? output ?? input ?? 0,
      cacheReadMicrosPerToken: normalizeRate(rates.cache_read ?? rates.cached_input ?? rates.cacheRead) ?? input ?? output ?? 0,
      cacheWriteMicrosPerToken: normalizeRate(rates.cache_write ?? rates.cache_creation ?? rates.cacheWrite) ?? input ?? output ?? 0,
      source: 'config',
    };
  } catch {
    return null;
  }
}

/**
 * Identifies everything a stored row's read-time cost depends on besides the row
 * itself: the built-in table version and the user/config price overrides. Caches of
 * summed costs (the usage index, window totals) rebuild when it changes. Scans use
 * getPricingSnapshot() so the signature and every row's price come from one read.
 */
export function modelPricingSignature(): string {
  return getPricingSnapshot().signature;
}

function isLocalProvider(provider: string): boolean {
  return /^(ollama|llama_cpp|lm_studio)$/i.test(provider);
}

function findBuiltInRule(provider: string, model: string): PricingRule | null {
  return BUILT_IN_RULES.find((rule) => {
    if (rule.provider && !rule.provider.test(provider)) return false;
    return rule.model.test(model);
  }) || null;
}

/** With `snapshot`, prices come only from it (no config read). */
export function resolveModelPricing(providerValue: unknown, modelValue: unknown, snapshot?: ModelPricingSnapshot): ResolvedModelPricing {
  const provider = normalizeProvider(providerValue) || 'unknown';
  const model = normalizeModel(modelValue) || 'unknown';
  const configured = readConfigPricing(provider, model, snapshot);
  if (configured) {
    const input = configured.inputMicrosPerToken ?? 0;
    const output = configured.outputMicrosPerToken ?? input;
    return {
      provider,
      model,
      inputMicrosPerToken: input,
      outputMicrosPerToken: output,
      reasoningMicrosPerToken: configured.reasoningMicrosPerToken ?? output,
      cacheReadMicrosPerToken: configured.cacheReadMicrosPerToken ?? input,
      cacheWriteMicrosPerToken: configured.cacheWriteMicrosPerToken ?? input,
      source: 'config',
      pricingVersion: MODEL_PRICING_VERSION,
    };
  }

  const rule = findBuiltInRule(provider, model);
  if (rule) {
    return {
      provider,
      model,
      inputMicrosPerToken: rule.input,
      outputMicrosPerToken: rule.output,
      reasoningMicrosPerToken: rule.reasoning ?? rule.output,
      cacheReadMicrosPerToken: rule.cacheRead ?? rule.input,
      cacheWriteMicrosPerToken: rule.cacheWrite ?? rule.input,
      source: rule.source || 'built_in_estimate',
      pricingVersion: MODEL_PRICING_VERSION,
    };
  }

  if (isLocalProvider(provider)) {
    return {
      provider,
      model,
      inputMicrosPerToken: 0,
      outputMicrosPerToken: 0,
      reasoningMicrosPerToken: 0,
      cacheReadMicrosPerToken: 0,
      cacheWriteMicrosPerToken: 0,
      source: 'local',
      pricingVersion: MODEL_PRICING_VERSION,
    };
  }

  return {
    provider,
    model,
    inputMicrosPerToken: 1.00,
    outputMicrosPerToken: 5.00,
    reasoningMicrosPerToken: 5.00,
    cacheReadMicrosPerToken: 1.00,
    cacheWriteMicrosPerToken: 1.00,
    source: 'fallback_estimate',
    pricingVersion: MODEL_PRICING_VERSION,
  };
}

function normalizeTokenCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function roundMicros(tokens: number, microsPerToken: number): number {
  if (!Number.isFinite(tokens) || !Number.isFinite(microsPerToken) || tokens <= 0 || microsPerToken <= 0) return 0;
  return Math.max(0, Math.round(tokens * microsPerToken));
}

function cacheReadIsIncludedInInput(provider: string): boolean {
  return /^(openai|openai_codex|xai|gemini|perplexity)$/i.test(provider);
}

interface UsageCostInput {
  provider: unknown;
  model: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
  cacheWrite1hTokens?: unknown;
}

export function estimateModelUsageCost(input: UsageCostInput, snapshot?: ModelPricingSnapshot): ModelUsageCostEstimate {
  return calculateCost(input, resolveModelPricing(input.provider, input.model, snapshot));
}

function calculateCost(input: UsageCostInput, pricing: ResolvedModelPricing): ModelUsageCostEstimate {
  const inputTokens = normalizeTokenCount(input.inputTokens);
  if (pricing.source === 'built_in_estimate' && /^(openai|openai_codex)$/.test(pricing.provider) && /^gpt-6\.(?:1-terra|2-(?:astra|sol)|3-astra)(?:-|$)/i.test(pricing.model)) {
    const long = inputTokens > 272000;
    pricing.inputMicrosPerToken *= (long ? 2 : 1);
    pricing.cacheReadMicrosPerToken *= (long ? 2 : 1);
    if (/^gpt-6\.[23]-/.test(pricing.model)) pricing.cacheWriteMicrosPerToken *= (long ? 2 : 1);
    pricing.outputMicrosPerToken *= (long ? 1.5 : 1);
    pricing.reasoningMicrosPerToken *= (long ? 1.5 : 1);
  }
  const outputTokens = normalizeTokenCount(input.outputTokens);
  // OpenAI reports reasoning inside output. Allocate it to its own price
  // bucket once, even when the configured reasoning and output rates differ.
  const inclusive = pricing.provider === 'openai' || pricing.provider === 'openai_codex';
  const reasoningTokens = Math.min(normalizeTokenCount(input.reasoningTokens), inclusive ? outputTokens : Infinity);
  const billableOutputTokens = inclusive ? outputTokens - reasoningTokens : outputTokens;
  const cacheReadTokens = normalizeTokenCount(input.cacheReadTokens);
  const cacheWriteTokens = normalizeTokenCount(input.cacheWriteTokens);
  const billableInputTokens = cacheReadIsIncludedInInput(pricing.provider)
    ? Math.max(0, inputTokens - cacheReadTokens)
    : inputTokens;
  const inputCostMicros = roundMicros(billableInputTokens, pricing.inputMicrosPerToken);
  const outputCostMicros = roundMicros(billableOutputTokens, pricing.outputMicrosPerToken);
  const reasoningCostMicros = roundMicros(reasoningTokens, pricing.reasoningMicrosPerToken);
  const cacheReadCostMicros = roundMicros(cacheReadTokens, pricing.cacheReadMicrosPerToken);
  const cacheWrite1hTokens = pricing.provider === 'anthropic'
    ? Math.min(cacheWriteTokens, normalizeTokenCount(input.cacheWrite1hTokens)) : 0;
  const cacheWriteCostMicros = roundMicros(cacheWriteTokens - cacheWrite1hTokens, pricing.cacheWriteMicrosPerToken)
    + roundMicros(cacheWrite1hTokens, 2 * pricing.inputMicrosPerToken);
  const totalCostMicros = inputCostMicros
    + outputCostMicros
    + reasoningCostMicros
    + cacheReadCostMicros
    + cacheWriteCostMicros;
  return {
    inputCostMicros,
    outputCostMicros,
    reasoningCostMicros,
    cacheReadCostMicros,
    cacheWriteCostMicros,
    totalCostMicros,
    pricingSource: pricing.source,
    pricingVersion: pricing.pricingVersion,
  };
}

export function estimateContextCostMicros(tokensValue: unknown, provider: unknown, model: unknown): number {
  const tokens = normalizeTokenCount(tokensValue);
  const pricing = resolveModelPricing(provider, model);
  return roundMicros(tokens, pricing.inputMicrosPerToken);
}

interface UsageCostRow extends Partial<UsageCostInput> {
  actualModel?: unknown;
  totalCostMicros?: unknown;
  pricingVersion?: unknown;
  pricingSource?: unknown;
}

function rowNeedsRepricing(row: UsageCostRow, model: unknown, version: string, snapshot?: ModelPricingSnapshot): boolean {
  if (version === (snapshot?.version ?? MODEL_PRICING_VERSION)) return false;
  const provider = normalizeProvider(row.provider);
  const name = normalizeModel(model);
  if (!findBuiltInRule(provider, name)?.repriced || readConfigPricing(provider, name, snapshot)) return false;
  if (version !== CLAUDE_V2) return true;

  // Both correct and incorrect 5.6 rows carry v2. Only repair a provable match
  // for the old family fallback, including per-component rounding and 1h writes.
  const family = /(?:^|-)(opus|sonnet)-5[-.]6(?:-|$)/i.exec(name)?.[1].toLowerCase();
  if (!family || row.pricingSource !== 'built_in_estimate') return false;
  const input = family === 'opus' ? 15 : 3;
  const legacy = calculateCost({ ...row, provider, model: name }, {
    provider, model: name, source: 'built_in_estimate', pricingVersion: CLAUDE_V2,
    inputMicrosPerToken: input, outputMicrosPerToken: input * 5, reasoningMicrosPerToken: input * 5,
    cacheReadMicrosPerToken: input / 10, cacheWriteMicrosPerToken: input * 1.25,
  });
  return Number(row.totalCostMicros) === legacy.totalCostMicros;
}

/** Keep stored costs unless a known built-in pricing correction applies. Never rewrite history. */
function storedUsageCost(row: UsageCostRow, snapshot?: ModelPricingSnapshot): number | null {
  const stored = Number(row?.totalCostMicros);
  const version = String(row?.pricingVersion || '');
  const model = String(row?.actualModel || '').trim() || row?.model;
  // Rows without a version stamp carry a cost from elsewhere (e.g. imported ledgers): keep it.
  const hasStored = row?.totalCostMicros !== undefined && row?.totalCostMicros !== null && Number.isFinite(stored) && stored >= 0;
  // A row priced from a user/config override keeps that cost, even after the override is removed.
  if (hasStored && String(row?.pricingSource || '') === 'config') return Math.round(stored);
  if (hasStored && (!version || !rowNeedsRepricing(row, model, version, snapshot))) return Math.round(stored);
  return null;
}

function estimateRow(row: UsageCostRow, snapshot?: ModelPricingSnapshot) {
  return estimateModelUsageCost({ ...row, provider: row.provider, model: normalizeModel(row.actualModel) || row.model }, snapshot);
}

export function usageRowCostMicros(row: UsageCostRow, snapshot?: ModelPricingSnapshot): number {
  return storedUsageCost(row, snapshot) ?? estimateRow(row, snapshot).totalCostMicros;
}

/** Hub breakdowns must use the same price decision as account and window totals. */
export function usageRowCostBreakdown(row: UsageCostRow & Partial<ModelUsageCostEstimate>, snapshot: ModelPricingSnapshot) {
  const stored = storedUsageCost(row, snapshot);
  const estimate = estimateRow(row, snapshot);
  if (stored === null) return estimate;
  const component = (value: number | undefined, fallback: number) => normalizeTokenCount(value ?? fallback);
  return {
    totalCostMicros: stored,
    inputCostMicros: component(row.inputCostMicros, estimate.inputCostMicros),
    outputCostMicros: component(row.outputCostMicros, estimate.outputCostMicros),
    reasoningCostMicros: component(row.reasoningCostMicros, estimate.reasoningCostMicros),
    cacheReadCostMicros: component(row.cacheReadCostMicros, estimate.cacheReadCostMicros),
    cacheWriteCostMicros: component(row.cacheWriteCostMicros, estimate.cacheWriteCostMicros),
  };
}

export function costMicrosToUsd(microsValue: unknown): number {
  const micros = Number(microsValue);
  return Number.isFinite(micros) ? micros / 1_000_000 : 0;
}
