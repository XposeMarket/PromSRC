// Public reasoning levels. Terra 6.1 natively supports `none`; other models
// retain the legacy none/minimal -> low normalization.
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

export interface ReasoningCapability {
  efforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  thinkingMode?: 'adaptive' | 'manual';
  /**
   * Anthropic only: true when the model accepts `output_config.effort`
   * natively. Independent of thinkingMode: Opus 4.5 is manual-thinking AND
   * effort-native; Sonnet 4.5 / Haiku 4.5 are manual-thinking only, so their
   * advertised efforts are a thinking-budget hint the adapter translates.
   */
  nativeEffort?: boolean;
}

const MODEL_CAPABILITY_PROVIDERS = new Set(['openai', 'openai_codex', 'anthropic', 'perplexity', 'xai']);

const OPENAI_MODERN: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
const OPENAI_56: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_ULTRA: ReasoningEffort[] = [...OPENAI_56, 'ultra'];
const OPENAI_GPT5: ReasoningEffort[] = ['low', 'medium', 'high'];
const OPENAI_54_PRO: ReasoningEffort[] = ['medium', 'high', 'xhigh'];
const OPENAI_O_SERIES: ReasoningEffort[] = ['low', 'medium', 'high'];
const CLAUDE_BASE: ReasoningEffort[] = ['low', 'medium', 'high'];

function slug(model: string): string {
  const value = String(model || '').trim().toLowerCase();
  return value.includes('/') ? value.split('/').filter(Boolean).pop() || value : value;
}

/**
 * Providers whose model settings are governed by this capability policy.
 *
 * `ultra` remains a valid internal Ollama thinking hint. It is also a
 * supported effort for Codex GPT-5.6 Sol/Terra, but not for GPT-6 Astra,
 * GPT-5.6 Luna (or the direct OpenAI provider). Callers that persist hosted
 * provider settings should use this predicate before treating a value as
 * invalid so custom/local providers can keep their own vocabulary.
 */
export function hasReasoningCapabilityPolicy(provider: string): boolean {
  return MODEL_CAPABILITY_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

/** Documentation-driven provider/model reasoning capability policy. */
export function getReasoningCapability(provider: string, model: string): ReasoningCapability {
  const id = String(provider || '').trim().toLowerCase();
  const name = slug(model);

  if ((id === 'openai' || id === 'openai_codex') && /^gpt-6\.1-terra(?:-|$)/.test(name)) {
    return { efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' };
  }

  if (id === 'openai_codex') {
    if (name === 'gpt-6.3-astra') return { efforts: [...OPENAI_56, 'persistent'], defaultEffort: 'medium' };
    // ChatGPT (web backend): efforts carry ChatGPT modes, see
    // chatgpt-web/chatgpt-web-models.ts (low=Instant ... ultra=Pro).
    if (name === 'chatgpt') return { efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high' };
    if (/^gpt-6(?:\.[123])?-(?:astra|sol|luna)(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: /^gpt-6-astra/.test(name) ? 'low' : 'medium' };
    // Codex exposes model-specific effort levels. Luna is the fast 5.6
    // variant and does not advertise Ultra; Sol/Terra do.
    if (/^gpt-5\.6-(?:sol|terra)(?:-|$)/.test(name)) return { efforts: [...CODEX_ULTRA], defaultEffort: 'medium' };
    if (/^gpt-5\.6(?:-luna)?(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: 'medium' };
    if (/^gpt-5\.5(?:-|$)/.test(name)) return { efforts: [...OPENAI_MODERN], defaultEffort: 'medium' };
    // gpt-5.4-pro accepts only medium/high/xhigh; must precede the generic gpt-5.4 rule.
    if (/^gpt-5\.4-pro(?:-\d{4}-\d{2}-\d{2})?$/.test(name)) return { efforts: [...OPENAI_54_PRO], defaultEffort: 'medium' };
    if (/^gpt-5\.(?:[234])(?:-|$)/.test(name)) return { efforts: [...OPENAI_MODERN], defaultEffort: 'low' };
    // gpt-5-pro accepts only high effort; must precede the generic gpt-5 rule.
    if (/^gpt-5-pro(?:-|$)/.test(name)) return { efforts: ['high'], defaultEffort: 'high' };
    if (/^gpt-5(?:-(?:mini|nano|pro))?(?:-|$)/.test(name)) return { efforts: [...OPENAI_GPT5], defaultEffort: 'medium' };
    if (/^o(?:1|3|4-mini)(?:-|$)/.test(name)) return { efforts: [...OPENAI_O_SERIES], defaultEffort: 'medium' };
    return { efforts: [] };
  }

  if (id === 'openai') {
    if (/^gpt-6(?:\.[123])?-(?:astra|sol|luna)(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: /^gpt-6-astra/.test(name) ? 'low' : 'medium' };
    if (/^gpt-5\.6(?:-(?:sol|terra|luna))?(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: 'medium' };
    if (/^gpt-5\.5(?:-|$)/.test(name)) return { efforts: [...OPENAI_MODERN], defaultEffort: 'medium' };
    // gpt-5.4-pro accepts only medium/high/xhigh; must precede the generic gpt-5.4 rule.
    if (/^gpt-5\.4-pro(?:-\d{4}-\d{2}-\d{2})?$/.test(name)) return { efforts: [...OPENAI_54_PRO], defaultEffort: 'medium' };
    if (/^gpt-5\.(?:[234])(?:-|$)/.test(name)) return { efforts: [...OPENAI_MODERN], defaultEffort: 'low' };
    // gpt-5-pro accepts only high effort; must precede the generic gpt-5 rule.
    if (/^gpt-5-pro(?:-|$)/.test(name)) return { efforts: ['high'], defaultEffort: 'high' };
    if (/^gpt-5(?:-(?:mini|nano|pro))?(?:-|$)/.test(name)) return { efforts: [...OPENAI_GPT5], defaultEffort: 'medium' };
    if (/^o(?:1|3|4-mini)(?:-|$)/.test(name)) return { efforts: [...OPENAI_O_SERIES], defaultEffort: 'medium' };
    return { efforts: [] };
  }

  if (id === 'anthropic') {
    const effortCapable = /^claude-(?:fable-5|mythos-(?:5|preview)|opus-(?:5|4-(?:5|6|7|8))|sonnet-(?:5|4-6)|haiku-5)(?:-|$)/.test(name);
    if (!effortCapable) {
      const manual = /^claude-(?:haiku-4-5|sonnet-4-5|opus-4-[01])(?:-|$)/.test(name);
      if (manual) {
        // Manual-budget models have no native `effort` knob, but callers
        // (background_spawn, task-runner, settings) still pass low/medium/high
        // as a thinking hint. Accept the base levels so a Sonnet 4.5 / Haiku
        // 4.5 spawn on "medium" is not rejected outright; the adapter maps
        // them onto a thinking budget instead of `output_config.effort`.
        return { efforts: [...CLAUDE_BASE], defaultEffort: 'medium', thinkingMode: 'manual', nativeEffort: false };
      }
      return { efforts: [], nativeEffort: false };
    }
    const efforts = [...CLAUDE_BASE];
    if (/^claude-(?:fable-5|mythos-5|opus-(?:5|4-(?:7|8))|sonnet-5)(?:-|$)/.test(name)) efforts.push('xhigh');
    if (!/^claude-opus-4-5(?:-|$)/.test(name)) efforts.push('max');
    // Opus 4.5 keeps manual thinking budgets but still accepts native effort.
    const thinkingMode = /^claude-opus-4-5(?:-|$)/.test(name) ? 'manual' : 'adaptive';
    const defaultEffort: ReasoningEffort = /^claude-(?:opus-5-[56]|sonnet-5-6|haiku-5-5)(?:-|$)/.test(name) ? 'medium' : 'high';
    return { efforts, defaultEffort, thinkingMode, nativeEffort: true };
  }

  if (id === 'perplexity') return { efforts: ['low', 'medium', 'high'] };
  if (id === 'xai') {
    // Same model list as shouldSendReasoningEffort in openai-compat-adapter.ts: other Grok slugs
    // (non-reasoning, composer, build, 4.20 reasoning) never receive an effort, so offer none.
    if (!/^(?:grok-latest$|grok-4\.(?:3|5|6|7)(?:-|$)|grok-4\.20-multi-agent(?:-|$)|grok-3-mini(?:-|$))/.test(name)) return { efforts: [] };
    return {
      // docs.x.ai: xhigh is available on grok-4.6 and later (+ 4.20 multi-agent).
      efforts: /^(?:grok-4\.(?:6|7)(?:-|$)|grok-4\.20-multi-agent(?:-|$))/.test(name)
        ? ['low', 'medium', 'high', 'xhigh']
        : ['low', 'medium', 'high'],
      defaultEffort: 'high',
    };
  }

  return { efforts: [] };
}

export function normalizeReasoningEffort(provider: string, model: string, value: unknown): ReasoningEffort | undefined {
  const rawValue = String(value || '').trim().toLowerCase().replace(/^extra[-_ ]high$/, 'xhigh');
  // Older saved routes used these as a disabled/minimal level. Keep them
  // recoverable without allowing either value back into the public contract.
  if (rawValue === 'none' && getReasoningCapability(provider, model).efforts.includes('none')) return 'none';
  const raw = (rawValue === 'none' || rawValue === 'minimal' ? 'low' : rawValue) as ReasoningEffort;
  if (!raw) return undefined;
  const capability = getReasoningCapability(provider, model);
  return capability.efforts.includes(raw) ? raw : undefined;
}

// Perplexity is deliberately absent: its capability rule lists efforts for every
// slug, so an explicit none there keeps meaning think=false.
const EXPLICIT_NONE_PROVIDERS = new Set(['openai', 'openai_codex', 'xai']);

/**
 * Providers whose adapters turn an explicit effort "none" into the model's own
 * effort (`'none'` where the model lists it, else the lowest supported level)
 * instead of omitting reasoning. Elsewhere "none" keeps meaning think=false.
 */
export function acceptsExplicitNoneEffort(provider: string): boolean {
  return EXPLICIT_NONE_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

/**
 * Resolve a requested think mode against the provider of one specific call.
 * A requested 'none' becomes 'none' only for providers that accept it, else
 * think=false. Re-run this per attempt: a fallback to another provider must
 * not inherit the decision made for the first one.
 */
export function resolveThinkForProvider<T>(requested: T, provider: string): T | 'none' | false {
  if (requested !== 'none') return requested;
  return acceptsExplicitNoneEffort(provider) ? 'none' : false;
}

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

/**
 * Lowest effort this model actually lists (`'none'` when listed). Undefined for
 * unknown/unlisted models, which must then receive no effort field at all.
 */
export function lowestReasoningEffort(provider: string, model: string): ReasoningEffort | undefined {
  const efforts: string[] = getReasoningCapability(provider, model).efforts;
  return EFFORT_ORDER.find((effort) => effort !== 'persistent' && efforts.includes(effort)) as ReasoningEffort | undefined;
}

export function supportsFastSpeed(provider: string, model: string): boolean {
  const id = String(provider || '').trim().toLowerCase();
  const name = slug(model);
  // Fast mode supports Fable/Mythos 5.2 and Opus 5 / 5.5 (dated snapshots too).
  // Opus 4.7, 4.8 and 5.6 reject `speed` with a 400.
  if (id === 'anthropic') return /^claude-(?:(?:fable|mythos)-5-2|opus-5(?:-5)?)(?:-\d{6,}.*|$)/.test(name);
  if (id === 'openai' || id === 'openai_codex') {
    if (/^gpt-6\.1-terra(?:-|$)/.test(name)) return true;
    return /^(?:gpt-6(?:\.[123])?-(?:astra|sol|luna)|gpt-5\.6(?:-(?:sol|terra|luna))?|gpt-5\.5|gpt-5\.4(?:-mini)?|gpt-5\.2|gpt-5\.1|gpt-5(?:-mini)?|gpt-4\.1(?:-mini|-nano)?|gpt-4o(?:-mini)?|o3|o4-mini)(?:-\d{4}.*|$)/.test(name);
  }
  return false;
}

/**
 * OpenAI families that speak the Responses API with reasoning items. New
 * gpt-N(.M)-* families default in, so they never silently fall back.
 */
export function isOpenAIResponsesFamily(model: string): boolean {
  return /^(?:o\d|codex|gpt-5|gpt-[6-9](?:\.\d+)?-)/.test(String(model || '').trim().toLowerCase());
}

/** GPT-6+ reasoning families: tool calls must go through Responses. */
export function requiresOpenAIResponses(model: string): boolean {
  return /^gpt-[6-9](?:\.\d+)?-/.test(String(model || '').trim().toLowerCase());
}

/**
 * GPT-6.2+ on the Responses API appends top-level `instructions` AFTER `input`,
 * so it is no longer part of the cached prefix (and is read after the
 * conversation). Reusable instructions must travel as a leading `developer`
 * input item instead. Future families default to the new behavior. Those models
 * also reject `service_tier: 'flex'`.
 */
export function appendsInstructionsAfterInput(model: string): boolean {
  return /^gpt-(?:6\.(?:[2-9]|[1-9]\d)|(?:[7-9]|[1-9]\d)(?:\.\d+)?)(?:-|$)/.test(slug(model));
}

export function normalizeSpeed(provider: string, model: string, value: unknown): 'standard' | 'fast' {
  return String(value || '').trim().toLowerCase() === 'fast' && supportsFastSpeed(provider, model) ? 'fast' : 'standard';
}
