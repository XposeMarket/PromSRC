import { checksThinkingPrefix } from './anthropic-tool-continuation';
import type { ProviderContextEdits } from './LLMProvider';

/**
 * Claude's server-side tool-result clearing (context editing) is a BACKSTOP in
 * Prometheus. Prometheus's own mid-workflow compaction owns long-turn context
 * and always runs below this trigger (see midWorkflowTriggerTokens in
 * gateway/routes/chat/pipeline/compaction.ts). Clearing only fires if a
 * compaction was missed or failed, and every clearing is reported back
 * (parseAppliedContextEdits) so it is never silent.
 *
 * Server-side editing is used instead of client-side pruning because, on
 * models with preserved thinking, client edits to earlier rounds would
 * invalidate the replayed thinking blocks; server edits never do.
 */

/** Most recent tool uses Claude keeps verbatim when the backstop fires. */
export const TOOL_CLEARING_KEEP = 12;
/** Results the model loaded for the whole task; never cleared. */
export const TOOL_CLEARING_EXCLUDE = ['skill_read', 'skill_resource_read', 'memory_read_record', 'tool_result_read'];

/**
 * Input size at which Claude's tool-result clearing fires for this model and
 * window, or 0 when Prometheus does not enable it (non-5.5-family model,
 * PROMETHEUS_TOOL_RESULT_ELISION=0, or config context.tool_result_elision=false).
 */
export function anthropicToolClearingTriggerTokens(model: string, windowTokens: number, config?: any): number {
  if (!checksThinkingPrefix(String(model || ''))) return 0;
  if (process.env.PROMETHEUS_TOOL_RESULT_ELISION === '0' || config?.context?.tool_result_elision === false) return 0;
  const window = Math.floor(Number(windowTokens) || 0);
  return window > 0 ? Math.max(50_000, Math.floor(window * 0.45)) : 0;
}

/** The context_management edit sent with tool requests when clearing is enabled. */
export function anthropicToolClearingEdit(triggerTokens: number) {
  return {
    type: 'clear_tool_uses_20250919',
    trigger: { type: 'input_tokens', value: triggerTokens },
    keep: { type: 'tool_uses', value: TOOL_CLEARING_KEEP },
    // Clearing rewrites the cached prompt prefix, so only clear an amount worth a cache write.
    clear_at_least: { type: 'input_tokens', value: Math.max(10_000, Math.floor(triggerTokens * 0.1)) },
    exclude_tools: TOOL_CLEARING_EXCLUDE,
  };
}

/** Sum Claude's `context_management.applied_edits` report; undefined when nothing was cleared. */
export function parseAppliedContextEdits(contextManagement: any): ProviderContextEdits | undefined {
  const edits = Array.isArray(contextManagement?.applied_edits) ? contextManagement.applied_edits : [];
  let clearedToolUses = 0;
  let clearedInputTokens = 0;
  for (const edit of edits) {
    clearedToolUses += Math.max(0, Math.floor(Number(edit?.cleared_tool_uses) || 0));
    clearedInputTokens += Math.max(0, Math.floor(Number(edit?.cleared_input_tokens) || 0));
  }
  return clearedToolUses > 0 || clearedInputTokens > 0 ? { clearedToolUses, clearedInputTokens } : undefined;
}
