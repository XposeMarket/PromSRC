// Which composer the desktop paints before the gateway answers. The minimal (harness) composer
// depends on the agent list, which arrives seconds after first paint on a busy gateway; painting
// the legacy composer first and swapping it in later is a visible re-layout on every load.
// The last live decision is remembered and used until the list has loaded.
export const MINIMAL_COMPOSER_KEY = 'prometheus_ea_minimal_composer_v1';

function safeStorage(storage) {
  if (storage) return storage;
  try { return globalThis.localStorage || null; } catch { return null; }
}

/** Remembered decision from the previous visit (false when unknown or storage is blocked). */
export function rememberedMinimalComposer(storage) {
  try { return safeStorage(storage)?.getItem(MINIMAL_COMPOSER_KEY) === '1'; } catch { return false; }
}

/**
 * Before the agent list has loaded, trust the remembered decision (never flip to legacy on a
 * premature render). After it has loaded, use the live answer and remember it.
 */
export function minimalComposerDecision({ agentsLoaded, selectableCount, bound }, storage) {
  if (!agentsLoaded) return rememberedMinimalComposer(storage);
  const wanted = Number(selectableCount) > 0 || !!bound;
  try { safeStorage(storage)?.setItem(MINIMAL_COMPOSER_KEY, wanted ? '1' : '0'); } catch { /* private mode */ }
  return wanted;
}
