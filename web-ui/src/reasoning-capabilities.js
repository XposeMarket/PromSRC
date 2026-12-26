export const PERSISTENT_NOTE = 'Keeps working for hours toward a checkable goal. Uses much more of your plan.';
// Browser mirror of src/providers/reasoning-capabilities.ts.
const MODEL_CAPABILITY_PROVIDERS = new Set(['openai', 'openai_codex', 'anthropic', 'perplexity', 'xai']);
const OPENAI_56 = ['low','medium','high','xhigh','max'];
const CODEX_ULTRA = [...OPENAI_56, 'ultra'];

// ChatGPT (openai_codex/chatgpt) has modes, not reasoning levels. The modes
// ride on the existing effort values so every selector and persisted setting
// keeps working; only the labels change. Mirrors
// src/providers/chatgpt-web/chatgpt-web-models.ts.
export const CHATGPT_MODE_LABELS = Object.freeze({
  low: 'Instant',
  medium: 'Thinking Light',
  high: 'Thinking',
  xhigh: 'Thinking Extended',
  max: 'Thinking Heavy',
  ultra: 'Pro',
});
const CHATGPT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function isChatGPTWebModel(model) {
  const raw = String(model || '').trim().toLowerCase();
  const name = raw.includes('/') ? raw.split('/').filter(Boolean).pop() : raw;
  return name === 'chatgpt';
}

export function hasReasoningCapabilityPolicy(provider) {
  return MODEL_CAPABILITY_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

export function reasoningCapability(provider, model) {
  const id = String(provider || '').trim().toLowerCase();
  const raw = String(model || '').trim().toLowerCase();
  const name = raw.includes('/') ? raw.split('/').filter(Boolean).pop() : raw;
  if (id === 'openai_codex') {
    if (name === 'gpt-6.3-astra') return { efforts: [...OPENAI_56, 'persistent'], defaultEffort: 'medium' };
    if (name === 'chatgpt') return { efforts: [...CHATGPT_EFFORTS], defaultEffort: 'high', modes: true };
    if (/^gpt-6\.1-terra(?:-|$)/.test(name)) return { efforts: ['none', ...OPENAI_56], defaultEffort: 'medium' };
    if (/^gpt-6(?:\.[123])?-(?:astra|sol|luna)(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: /^gpt-6-astra/.test(name) ? 'low' : 'medium' };
    if (/^gpt-5\.6-(?:sol|terra)(?:-|$)/.test(name)) return { efforts: [...CODEX_ULTRA], defaultEffort: 'medium' };
    if (/^gpt-5\.6(?:-luna)?(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: 'medium' };
    if (/^gpt-5\.5(?:-|$)/.test(name)) return { efforts: ['low','medium','high','xhigh'], defaultEffort: 'medium' };
    if (/^gpt-5\.(?:[234])(?:-|$)/.test(name)) return { efforts: ['low','medium','high','xhigh'], defaultEffort: 'low' };
    if (/^gpt-5(?:-(?:mini|nano|pro))?(?:-|$)/.test(name)) return { efforts: ['low','medium','high'], defaultEffort: 'medium' };
    if (/^o(?:1|3|4-mini)(?:-|$)/.test(name)) return { efforts: ['low','medium','high'], defaultEffort: 'medium' };
    return { efforts: [] };
  }
  if (id === 'openai') {
    if (/^gpt-6\.1-terra(?:-|$)/.test(name)) return { efforts: ['none', ...OPENAI_56], defaultEffort: 'medium' };
    if (/^gpt-6(?:\.[123])?-(?:astra|sol|luna)(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: /^gpt-6-astra/.test(name) ? 'low' : 'medium' };
    if (/^gpt-5\.6(?:-(?:sol|terra|luna))?(?:-|$)/.test(name)) return { efforts: [...OPENAI_56], defaultEffort: 'medium' };
    if (/^gpt-5\.5(?:-|$)/.test(name)) return { efforts: ['low','medium','high','xhigh'], defaultEffort: 'medium' };
    if (/^gpt-5\.(?:[234])(?:-|$)/.test(name)) return { efforts: ['low','medium','high','xhigh'], defaultEffort: 'low' };
    if (/^gpt-5(?:-(?:mini|nano|pro))?(?:-|$)/.test(name)) return { efforts: ['low','medium','high'], defaultEffort: 'medium' };
    if (/^o(?:1|3|4-mini)(?:-|$)/.test(name)) return { efforts: ['low','medium','high'], defaultEffort: 'medium' };
    return { efforts: [] };
  }
  if (id === 'anthropic') {
    if (!/^claude-(?:fable-5|mythos-(?:5|preview)|opus-(?:5|4-(?:5|6|7|8))|sonnet-(?:5|4-6)|haiku-5)(?:-|$)/.test(name)) {
      const manual = /^claude-(?:haiku-4-5|sonnet-4-5|opus-4-[01])(?:-|$)/.test(name);
      // Manual-budget models accept low/medium/high as a thinking-budget hint
      // (mirrors src/providers/reasoning-capabilities.ts).
      if (manual) return { efforts: ['low','medium','high'], defaultEffort: 'medium', thinkingMode: 'manual', nativeEffort: false };
      return { efforts: [], nativeEffort: false };
    }
    const efforts = ['low','medium','high'];
    if (/^claude-(?:fable-5|mythos-5|opus-(?:5|4-(?:7|8))|sonnet-5)(?:-|$)/.test(name)) efforts.push('xhigh');
    if (!/^claude-opus-4-5(?:-|$)/.test(name)) efforts.push('max');
    return { efforts, defaultEffort: /^claude-(?:opus-5-[56]|sonnet-5-6|haiku-5-5)(?:-|$)/.test(name) ? 'medium' : 'high', thinkingMode: /^claude-opus-4-5(?:-|$)/.test(name) ? 'manual' : 'adaptive', nativeEffort: true };
  }
  if (id === 'perplexity') return { efforts: ['low','medium','high'] };
  // Same model list as shouldSendReasoningEffort in openai-compat-adapter.ts: other Grok slugs
  // (non-reasoning, composer, build, 4.20 reasoning) never receive an effort, so offer none.
  if (id === 'xai' && !/^(?:grok-latest$|grok-4\.(?:3|5|6|7)(?:-|$)|grok-4\.20-multi-agent(?:-|$)|grok-3-mini(?:-|$))/.test(name)) return { efforts: [] };
  // docs.x.ai: xhigh is available on grok-4.6 and later (+ 4.20 multi-agent).
  if (id === 'xai') return { efforts: /^(?:grok-4\.(?:6|7)(?:-|$)|grok-4\.20-multi-agent(?:-|$))/.test(name) ? ['low','medium','high','xhigh'] : ['low','medium','high'], defaultEffort: 'high' };
  return { efforts: [] };
}

export function effortOptions(provider, model, includeDefault = true) {
  const efforts = reasoningCapability(provider, model).efforts;
  return includeDefault ? ['', ...efforts] : efforts.slice();
}

// Shared presentation contract for the mobile and subagent selectors. The
// selectable list contains real model effort levels only; provider-default is
// still available to settings forms that explicitly request includeDefault.
export function reasoningSelectorOptions(provider, model) {
  const options = effortOptions(provider, model, false);
  return options.length ? options : null;
}

export function formatReasoningSelectorLabel(value, provider, model = '') {
  const effort = String(value || '').trim().toLowerCase();
  const id = String(provider || '').trim().toLowerCase();
  if (!effort) return 'Provider default';
  if (id === 'openai_codex' && isChatGPTWebModel(model) && CHATGPT_MODE_LABELS[effort]) return CHATGPT_MODE_LABELS[effort];
  if (effort === 'xhigh' || effort === 'extra_high') return 'Extra High';
  if (effort === 'max') return 'Max';
  if (effort === 'persistent') return 'Persistent ∞';
  if (effort === 'ultra') return 'Ultra';
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function validEffort(provider, model, value) {
  const effort = String(value || '').trim().toLowerCase();
  return !effort || reasoningCapability(provider, model).efforts.includes(effort);
}

export function supportsFastSpeed(provider, model) {
  const id = String(provider || '').trim().toLowerCase();
  const raw = String(model || '').trim().toLowerCase();
  const name = raw.includes('/') ? raw.split('/').filter(Boolean).pop() : raw;
  // Fast mode: Fable/Mythos 5.2 and Opus 5 / 5.5 (Opus 4.7, 4.8 and 5.6 reject it).
  if (id === 'anthropic') return /^claude-(?:(?:fable|mythos)-5-2|opus-5(?:-5)?)(?:-\d{6,}.*|$)/.test(name);
  if (id === 'openai' || id === 'openai_codex') return /^(?:gpt-6(?:\.[123])?-(?:astra|sol|luna)|gpt-5\.6(?:-(?:sol|terra|luna))?|gpt-5\.5|gpt-5\.4(?:-mini)?|gpt-5\.2|gpt-5\.1|gpt-5(?:-mini)?|gpt-4\.1(?:-mini|-nano)?|gpt-4o(?:-mini)?|o3|o4-mini)(?:-\d{4}.*|$)/.test(name);
  return false;
}
