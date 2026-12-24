/** Splits a stored `provider/model` executor route into chat overrides. */
export function splitExecutorProviderRef(ref?: string): { modelOverride?: string; providerOverride?: string } {
  const raw = String(ref || '').trim();
  if (!raw) return {};
  const slashIdx = raw.indexOf('/');
  if (slashIdx > 0) {
    const providerOverride = raw.slice(0, slashIdx).trim();
    const modelOverride = raw.slice(slashIdx + 1).trim();
    return {
      providerOverride: providerOverride || undefined,
      modelOverride: modelOverride || undefined,
    };
  }
  return { modelOverride: raw };
}
