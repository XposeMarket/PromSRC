import type { ToolCategoryActivationSnapshot } from './session';
import { activateToolCategory, captureToolCategoryActivationState, getActivatedToolCategories } from './session';
import { getRuntimeToolCategoryIds } from '../runtime/tool-category-manifest';
import { canAutoLoadToolCategory, detectStrongToolCategoryIntent } from '../runtime/tool-category-strong-intent';

export interface AutoActivatedToolCategory {
  category: string;
  surfaceToolCountBefore: number;
  surfaceToolCountAfter: number;
  activationStateBefore: ToolCategoryActivationSnapshot;
}

/**
 * Turn-start category loading for chat and voice.
 *
 * Two tiers, deliberately separate:
 *  - [TOOL_CATEGORY_MATCH] hints (prompt-context.ts) come from the broad keyword
 *    router and NEVER change the tool list: their precision on real turns sat at
 *    the base rate (PR #957).
 *  - This function loads only categories the message unambiguously asks to
 *    operate (detectStrongToolCategoryIntent: "open localhost:3000", "a window
 *    titled X", "generate an image of", "switch to Opus"). Loading here instead
 *    of waiting for request_tool_category saves one full model round; a false
 *    load is cheap because an unused category unloads after one turn (warm
 *    retention) and the first-round surface is verified by the caller, which
 *    rolls the activation back if the representative tools are missing.
 *
 * Never loads source-edit or dynamic connector/MCP categories, never re-loads
 * an active category, and loads at most MAX_STRONG_INTENT_CATEGORIES.
 * Callers decide eligibility (interactive main chat without a tool allowlist).
 */
export function autoActivateToolCategories(
  sessionId: string,
  message: string,
  _historyLength: number,
  mark?: (label: string, fields?: Record<string, unknown>) => void,
  options: { strongIntent?: boolean } = {},
): AutoActivatedToolCategory[] {
  // Opt-in per caller: handle-chat verifies the surface and rolls back failed
  // loads. Other callers (realtime voice) keep the old inert behaviour.
  if (options.strongIntent !== true) {
    mark?.('pre_context.toolcats.hint_only', { provisioned: 0 });
    return [];
  }
  let detected: string[] = [];
  try {
    detected = detectStrongToolCategoryIntent(message);
  } catch {
    detected = [];
  }
  if (!detected.length) {
    mark?.('pre_context.toolcats.strong_intent', { provisioned: 0 });
    return [];
  }
  const runtimeCategories = new Set<string>(getRuntimeToolCategoryIds().map(String));
  const active = getActivatedToolCategories(sessionId);
  const activated: AutoActivatedToolCategory[] = [];
  for (const category of detected) {
    if (!runtimeCategories.has(category) || !canAutoLoadToolCategory(category) || active.has(category)) continue;
    const activationStateBefore = captureToolCategoryActivationState(sessionId, category);
    activateToolCategory(sessionId, category, { scope: 'turn' });
    activated.push({ category, surfaceToolCountBefore: 0, surfaceToolCountAfter: 0, activationStateBefore });
  }
  mark?.('pre_context.toolcats.strong_intent', {
    provisioned: activated.length,
    categories: activated.map((entry) => entry.category).join(','),
  });
  return activated;
}
