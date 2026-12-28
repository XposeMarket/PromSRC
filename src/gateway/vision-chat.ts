/**
 * Primary-model vision helpers (moved out of orchestration).
 */

import { getConfig } from '../config/config';

export type ModelCapabilities = {
  provider: string;
  model: string;
  hasVision: boolean;
  source: 'model_metadata' | 'provider_flag' | 'known_model' | 'provider_default' | 'unknown';
};

type CapabilityHint = {
  providerId?: string;
  model?: string;
};

const NON_VISION_MODEL_RE = /\b(?:spark|codex-spark)\b/i;
const OLLAMA_VISION_MODEL_RE = /llava|bakllava|moondream|minicpm.?v|qwen.*vl|internvl|phi.*vision|pixtral|cogvlm|granite.*vision|vision/i;
// xAI/Grok vision support: current Grok 4.x and Grok Build model cards list
// Text + Image input. Composer 2.5 Fast rejects raw image inputs on the xAI OAuth
// surface, so route it through sidecar summaries instead of direct image parts.
const XAI_NON_VISION_MODEL_RE = /grok-3|grok-composer/i;
const XAI_VISION_MODEL_RE = /grok-(?:2-vision|4|build(?:-0\.1)?|code-fast(?:-1)?(?:-\d{4})?)/i;

function readConfiguredProviderAndModel(): { provider: string; model: string; providerCfg: any } {
  const cfg = getConfig().getConfig() as any;
  const provider = String(cfg?.llm?.provider || 'ollama').trim() || 'ollama';
  const providerCfg = cfg?.llm?.providers?.[provider] || {};
  const model = String(providerCfg?.model || cfg?.models?.primary || '').trim();
  return { provider, model, providerCfg };
}

function metadataHasVision(raw: any, model: string): boolean | null {
  if (!raw || typeof raw !== 'object') return null;
  const direct = raw?.[model] || raw?.models?.[model] || raw?.modelCapabilities?.[model] || raw?.capabilities?.[model];
  if (direct && typeof direct === 'object') {
    const nested = metadataHasVision(direct, model);
    if (nested != null) return nested;
  }
  const modalities = [
    raw.modalities,
    raw.input_modalities,
    raw.inputModalities,
    raw.inputs,
    raw.input,
    raw.capabilities,
  ].flatMap((value) => Array.isArray(value) ? value : value ? [value] : []);
  const joined = modalities.map((value) => String(value || '').toLowerCase()).join(' ');
  if (/\b(image|vision|visual|multimodal)\b/.test(joined)) return true;
  if (raw.vision === true || raw.hasVision === true || raw.supportsVision === true) return true;
  if (raw.vision === false || raw.hasVision === false || raw.supportsVision === false) return false;
  return null;
}

export function resolvePrimaryModelCapabilities(hint?: CapabilityHint): ModelCapabilities {
  try {
    const configured = readConfiguredProviderAndModel();
    const provider = String(hint?.providerId || configured.provider || 'ollama').trim() || 'ollama';
    const cfg = getConfig().getConfig() as any;
    const providerCfg = cfg?.llm?.providers?.[provider] || configured.providerCfg || {};
    const model = String(hint?.model || providerCfg?.model || configured.model || '').trim();

    if (model && NON_VISION_MODEL_RE.test(model)) {
      return { provider, model, hasVision: false, source: 'known_model' };
    }

    const metadataVision = metadataHasVision(providerCfg, model);
    if (metadataVision != null) {
      return { provider, model, hasVision: metadataVision, source: 'model_metadata' };
    }

    if (providerCfg?.vision === true) return { provider, model, hasVision: true, source: 'provider_flag' };
    if (providerCfg?.vision === false) return { provider, model, hasVision: false, source: 'provider_flag' };

    if (provider === 'ollama') {
      return { provider, model, hasVision: OLLAMA_VISION_MODEL_RE.test(model), source: 'known_model' };
    }

    if (provider === 'xai') {
      if (model && XAI_NON_VISION_MODEL_RE.test(model)) {
        return { provider, model, hasVision: false, source: 'known_model' };
      }
      // grok-4.x / grok-4-* / grok-2-vision are multimodal. A non-grok model id
      // configured under xai (custom endpoint) defaults to vision-capable.
      const hasVision = model ? (XAI_VISION_MODEL_RE.test(model) || !/^grok-/i.test(model)) : true;
      return { provider, model, hasVision, source: 'known_model' };
    }

    if (provider === 'anthropic' || provider === 'openai' || provider === 'openai_codex' || provider === 'gemini') {
      return { provider, model, hasVision: true, source: 'provider_default' };
    }

    return { provider, model, hasVision: false, source: 'unknown' };
  } catch {
    return { provider: 'unknown', model: '', hasVision: false, source: 'unknown' };
  }
}

/** True when images reach the model, directly or through the xAI Composer vision summary. */
export function imagesReachModel(capabilities: ModelCapabilities): boolean {
  return capabilities.hasVision || (capabilities.provider.toLowerCase() === 'xai' && /^grok-composer/i.test(capabilities.model));
}

export function primarySupportsVision(): boolean {
  return resolvePrimaryModelCapabilities().hasVision;
}

export function getPrimaryProvider(): string {
  try {
    const cfg = getConfig().getConfig() as any;
    return cfg?.llm?.provider || 'ollama';
  } catch {
    return 'ollama';
  }
}

/**
 * Build a provider-neutral image part (the canonical `ContentPart` from
 * LLMProvider.ts). Each adapter converts it at request serialization
 * (Anthropic: anthropic-image.ts normalizeAnthropicContent; Codex/OpenAI-compat:
 * input_image). Never pick a provider-specific shape here: the chat's active
 * route can differ from the global provider, and messages outlive mid-turn
 * model switches. A route-specific shape silently dropped images on Codex.
 */
export function buildVisionImagePart(base64: string, mimeType: string = 'image/png'): any {
  return {
    type: 'image_url',
    image_url: {
      url: `data:${mimeType};base64,${base64}`,
      detail: 'high',
    },
  };
}
