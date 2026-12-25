/** The OpenAI image models, offered through both the API key and the Codex login. Add a model here once. */

export const DEFAULT_MODEL = 'gpt-image-2.5-flare-medium';

export const DEFAULT_API_MODEL = 'gpt-image-2';

export const MODEL_IDS = [
  'gpt-image-2.5-flare-low',
  'gpt-image-2.5-flare-medium',
  'gpt-image-2.5-flare-high',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst-medium',
  'gpt-image-2.5-sunburst-high',
  'gpt-image-2.5-sunburst',
  'gpt-image-2-low',
  'gpt-image-2-medium',
  'gpt-image-2-high',
  'gpt-image-2',
  'gpt-image-1.5',
  'gpt-image-1',
  'gpt-image-1-mini',
] as const;

export const MODEL_METADATA: Record<string, { apiModel: string; quality?: 'low' | 'medium' | 'high' }> = {
  'gpt-image-2.5-flare-low': { apiModel: 'gpt-image-2.5-flare', quality: 'low' },
  'gpt-image-2.5-flare-medium': { apiModel: 'gpt-image-2.5-flare', quality: 'medium' },
  'gpt-image-2.5-flare-high': { apiModel: 'gpt-image-2.5-flare', quality: 'high' },
  'gpt-image-2.5-flare': { apiModel: 'gpt-image-2.5-flare' },
  'gpt-image-2.5-sunburst-medium': { apiModel: 'gpt-image-2.5-sunburst', quality: 'medium' },
  'gpt-image-2.5-sunburst-high': { apiModel: 'gpt-image-2.5-sunburst', quality: 'high' },
  'gpt-image-2.5-sunburst': { apiModel: 'gpt-image-2.5-sunburst' },
  'gpt-image-2-low': { apiModel: DEFAULT_API_MODEL, quality: 'low' },
  'gpt-image-2-medium': { apiModel: DEFAULT_API_MODEL, quality: 'medium' },
  'gpt-image-2-high': { apiModel: DEFAULT_API_MODEL, quality: 'high' },
  'gpt-image-2': { apiModel: DEFAULT_API_MODEL },
  'gpt-image-1.5': { apiModel: 'gpt-image-1.5' },
  'gpt-image-1': { apiModel: 'gpt-image-1' },
  'gpt-image-1-mini': { apiModel: 'gpt-image-1-mini' },
};

export function coerceModelId(value?: string): string | undefined {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return undefined;
  return MODEL_METADATA[raw] ? raw : undefined;
}

export function resolveApiModelForRequest(model: string, requestedModel: string | undefined, background: string): { model: string; apiModel: string; explicitUnsupportedTransparent: boolean } {
  const meta = MODEL_METADATA[model] || MODEL_METADATA[DEFAULT_MODEL];
  const explicitRequested = Boolean(String(requestedModel || '').trim());
  // gpt-image-2.5 supports transparent output natively and gpt-image-2 has it
  // in preview (OpenAI API reference, Sept 2026), so never swap models for alpha.
  void explicitRequested; void background;
  return { model, apiModel: meta.apiModel, explicitUnsupportedTransparent: false };
}
