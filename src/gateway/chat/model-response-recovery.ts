/**
 * A Codex `response.completed` with no text and no tool calls (after the adapter's
 * own single same-request retry) is a missing answer, not a transport failure.
 * Only that strictly proven class, direct or serialized through the model-call
 * worker (`providerCode` + allowlisted diagnostics), is normalized to an empty
 * response so the caller's existing ModelResponseRecovery budget handles it.
 * Aborts, partial visible text, other Codex classes, and other providers return null.
 */
export function recoverableEmptyCompletionResponse(
  error: unknown,
  options: { aborted?: boolean; visiblePartialText?: string } = {},
): { content: string; tool_calls: [] } | null {
  if (options.aborted || String(options.visiblePartialText || '').trim()) return null;
  const err = error as any;
  if (!err || typeof err !== 'object' || err.name === 'AbortError') return null;
  const codex = err.code === 'CODEX_INCOMPLETE_STREAM' || err.providerCode === 'CODEX_INCOMPLETE_STREAM';
  const diagnostics = err.diagnostics;
  if (!codex || !diagnostics || typeof diagnostics !== 'object') return null;
  if (diagnostics.failureClass !== 'empty_completion' || diagnostics.sawCompleted !== true) return null;
  if (Number(diagnostics.toolCallCount || 0) > 0 || Number(diagnostics.finalTextChars || 0) > 0) return null;
  return { content: '', tool_calls: [] };
}

/** Append a recovery nudge without replaying tools or inserting an empty assistant turn. */
export function appendRecoveryTurn(messages: any[], response: { content?: unknown } | undefined, prompt: string): void {
  // Keep partial visible text, but never insert an empty assistant turn or
  // fabricate a tool result for a call that was not executed.
  if (String(response?.content || '').trim()) messages.push({ role: 'assistant', content: response!.content });
  messages.push({ role: 'user', content: prompt });
}

/** A missing answer is not evidence that the user's task is finished. */
export class ModelResponseRecovery {
  private consecutive = 0;
  private total = 0;
  private tokenLimitHits = 0;

  /**
   * Output-token ceiling for the next main-chat model call. It used to be a
   * blind 16,384 for every Claude model (4,096 elsewhere) while Haiku/Opus/
   * Sonnet 5.x support 128k: a whole-file write ran 60-80 s, hit the cap, was
   * thrown away and redone in 250-line chunks (harness bench 2026-11-30:
   * 306 s lost across 4 Haiku tasks). Use the model's real limit from its
   * context profile (which honors a configured max_output_tokens override),
   * with a first-attempt ceiling, and never below the old floor for models
   * whose limit is unknown.
   */
  outputBudget(
    provider: string,
    model: string,
    profile?: { maxOutputTokens?: number; maxOutputSource?: string } | null,
    contextRoom?: number,
  ): number {
    const anthropic = provider === 'anthropic' || /^claude-/.test(model);
    const modelMax = Math.floor(Number(profile?.maxOutputTokens) || 0);
    const grow = 2 ** this.tokenLimitHits;
    // What the fixed budget used to send. It stays the floor where the real
    // limit is only a table default or heuristic, so nothing gets smaller.
    const legacy = anthropic ? Math.min(32_768, 16_384 * grow) : 4_096;
    let budget: number;
    if (anthropic) {
      const ceiling = Math.max(16_384, modelMax);
      const first = Math.min(ceiling, 64_000);
      budget = Math.min(Math.max(ceiling, 32_768), first * grow);
    } else if (modelMax <= 0) {
      budget = Math.min(32_768, 4_096 * grow);
    } else {
      const ceiling = Math.max(4_096, modelMax);
      budget = Math.min(ceiling, Math.min(ceiling, 32_768) * grow);
    }
    // Never request more than the context budget keeps free for generation
    // (window minus the compaction input budget), beyond what the old fixed
    // budget already requested. Prompt + output cannot outgrow the window.
    const room = Math.floor(Number(contextRoom) || 0);
    if (room > 0) budget = Math.min(budget, Math.max(room, legacy));
    // An explicit limit (configured max_output_tokens or the provider's own
    // model metadata) is a hard ceiling on every attempt.
    if (modelMax > 0 && (profile?.maxOutputSource === 'config_override' || profile?.maxOutputSource === 'provider_metadata')) budget = Math.min(budget, modelMax);
    return Math.max(1, budget);
  }

  inspect(response: { content?: unknown; tool_calls?: unknown[] }, stopReason?: string, aborted = false, incompleteCause?: string) {
    if (aborted || stopReason === 'refusal') return { action: 'accept' as const };
    if (response.tool_calls?.length) {
      this.consecutive = 0;
      return { action: 'accept' as const };
    }
    const incomplete = ['max_tokens', 'incomplete_stream'].includes(stopReason || '');
    if (String(response.content || '').trim() || stopReason === 'model_context_window_exceeded') {
      if (!incomplete) {
        this.consecutive = 0;
        return { action: 'accept' as const };
      }
    }
    if (this.consecutive >= 2 || this.total >= 6) return { action: 'exhausted' as const, reason: stopReason || 'empty_response', ...(incompleteCause ? { cause: incompleteCause } : {}) } as { action: 'exhausted'; reason: string; cause?: string };
    this.consecutive++;
    this.total++;
    if (stopReason === 'max_tokens') this.tokenLimitHits++;
    return {
      action: 'retry' as const,
      attempt: this.consecutive,
      reason: stopReason || 'empty_response',
      cause: incompleteCause,
      prompt: [
        stopReason === 'incomplete_stream' && (incompleteCause === 'invalid_tool_json' || incompleteCause === 'tool_block_unterminated')
          ? 'Your previous tool call arrived with invalid or truncated JSON arguments, so it was NOT executed. Do not resend the same long inline command. Put long or quote/backslash-heavy commands into a small script file (one short write call), then run that file with a short command. Keep each tool call compact.'
          : stopReason === 'max_tokens'
          ? 'Your previous response hit the output token limit. If you attempted a large tool call or file write, its arguments may have been cut off and the call was NOT executed. Do not repeat that oversized call in one piece. The next response has a larger budget: write the file in 2-4 large parts (create it with the first part, then append the rest), each comfortably under half of what you just attempted. Do not split it into many small edits.'
          : stopReason === 'incomplete_stream'
            ? 'Your previous response stream was interrupted before completion. Any unfinished tool call was NOT executed; use a short next action instead of repeating a large output.'
            : 'The previous model response did not finish the active request. Tools remain available.',
        'Continue the already-authorized task from the completed tool results. Do not repeat completed actions.',
        'Take the next necessary action, or give the final answer if the task is actually complete.',
        'Do not ask the user to say go or continue merely because this response needed recovery.',
      ].join(' '),
    };
  }
}
