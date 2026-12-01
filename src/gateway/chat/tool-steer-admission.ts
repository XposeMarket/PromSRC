/**
 * Stale tool admission and passive-wait steering for an active chat runtime.
 *
 * An explicit foreground user steer (signalled by the live runtime registry
 * for one runtime id) makes the old model response's *unstarted* tool calls
 * stale. This module owns the decisions only:
 *  - admission is checked synchronously at the last safe moment before a call
 *    (or a parallel group member) starts; once refused, the round stays
 *    refused (latch) so later calls cannot slip through;
 *  - already started calls are never cancelled and keep their real results;
 *  - every refused provider tool id gets an explicit "not run" tool result so
 *    provider tool-call/tool-result pairing stays clean;
 *  - a passive background wait can yield to a steer without cancelling the
 *    child or starting a consuming join that would be orphaned.
 * Background results, timers, watches and other runtimes never count: the
 * registry's foreground-steer signal is the only input.
 */

export const STEER_NOT_RUN_REASON = 'user_steered';

export interface ForegroundSteerSignal {
  readonly runtimeId: string;
  /** Synchronous: an accepted foreground user steer is waiting for this runtime. */
  hasPending(): boolean;
  /** Subscribe to steer acceptance; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

export interface ForegroundSteerSignalDeps {
  hasPending: (runtimeId: string) => boolean;
  subscribe: (runtimeId: string, listener: () => void) => () => void;
}

const NOOP_UNSUBSCRIBE = () => { /* nothing subscribed */ };

/** Runtime-less turns (no live runtime id) are never steer-interruptible. */
export function createForegroundSteerSignal(runtimeId: unknown, deps: ForegroundSteerSignalDeps): ForegroundSteerSignal {
  const id = String(runtimeId || '').trim();
  return {
    runtimeId: id,
    hasPending: () => {
      if (!id) return false;
      try { return deps.hasPending(id) === true; } catch { return false; }
    },
    subscribe: (listener) => {
      if (!id) return NOOP_UNSUBSCRIBE;
      try { return deps.subscribe(id, listener) || NOOP_UNSUBSCRIBE; } catch { return NOOP_UNSUBSCRIBE; }
    },
  };
}

export interface ToolSteerAdmission {
  /** True when the call may start now. False latches for the rest of the round. */
  admit(): boolean;
  /** True once any call of this round was refused because of a steer. */
  readonly stopped: boolean;
  /** Number of provider tool ids answered with a not-run result. */
  readonly skipped: number;
  /** Count a refused call that has been answered with a not-run result. */
  recordSkip(): void;
}

/**
 * After this many consecutive discarded rounds in which a steer stayed pending
 * through the inbox drain (never reached the model), the turn fails CLOSED:
 * it stops with STEER_UNDRAINED_STOP_TEXT. Gating is never relaxed; an
 * obsolete tool is never started just to break the livelock.
 */
export const MAX_STEER_UNDRAINED_DISCARD_ROUNDS = 3;

export const STEER_UNDRAINED_STOP_TEXT = 'Stopped without running the proposed tools: your latest steer is still queued but could not be '
  + 'delivered to the model. No discarded tool was run and nothing new was completed. This turn did not consume your queued '
  + 'message; send a new message or retry to continue from it.';

/** One admission latch per model response (tool round). Never bypassable. */
export function createToolSteerAdmission(signal: ForegroundSteerSignal): ToolSteerAdmission {
  let stopped = false;
  let skipped = 0;
  return {
    admit() {
      if (stopped) return false;
      if (signal.hasPending()) {
        stopped = true;
        return false;
      }
      return true;
    },
    get stopped() { return stopped; },
    get skipped() { return skipped; },
    recordSkip() { skipped += 1; },
  };
}

export function buildSteerNotRunToolContent(toolName: string): string {
  const name = String(toolName || 'tool').trim() || 'tool';
  return `[NOT RUN: ${STEER_NOT_RUN_REASON}] ${name} was not started because the user sent a new instruction before it began. `
    + 'No action was taken and no result exists. This is neither a success nor a failure. Follow the user\'s latest message.';
}

export interface SteerNotRunToolMessage {
  role: 'tool';
  tool_name: string;
  tool_call_id?: string;
  content: string;
}

/** Provider pairing for a proposal that will not run for a non-steer reason. */
export function buildNotRunToolMessage(toolName: string, toolCallId: string, reason: string, because: string): SteerNotRunToolMessage {
  const name = String(toolName || 'tool').trim() || 'tool';
  const id = String(toolCallId || '').trim();
  return {
    role: 'tool',
    tool_name: name,
    tool_call_id: id || undefined,
    content: `[NOT RUN: ${reason}] ${name} was not started because ${because}. No action was taken and no result exists. This is neither a success nor a failure.`,
  };
}

export function buildSteerNotRunToolMessage(toolName: string, toolCallId: string): SteerNotRunToolMessage {
  const id = String(toolCallId || '').trim();
  return {
    role: 'tool',
    tool_name: String(toolName || 'unknown'),
    tool_call_id: id || undefined,
    content: buildSteerNotRunToolContent(toolName),
  };
}

function visibleAssistantText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (part && typeof part === 'object' && part.type === 'text' ? String(part.text || '') : ''))
      .join('')
      .trim();
  }
  return '';
}

/**
 * No effect of `response` was admitted: drop its tool proposals entirely
 * instead of pairing them, so the provider sees no orphan tool ids. Visible
 * text (already streamed to the user) is kept as a plain assistant message;
 * private reasoning and incomplete tool calls are never replayed.
 * Returns false (and changes nothing) unless `response` is the newest message.
 */
export function discardUnadmittedToolProposals(messages: any[], response: unknown): boolean {
  if (!Array.isArray(messages) || !messages.length || messages[messages.length - 1] !== response) return false;
  messages.pop();
  const text = visibleAssistantText((response as any)?.content);
  if (text) messages.push({ role: 'assistant', content: text });
  return true;
}

export type PassiveWaitOutcome = 'settled' | 'steered';

/**
 * Race a passive (non-consuming) settle promise against a foreground steer.
 * Subscribe first, then check, so a steer accepted in between is not missed.
 * The listener is always removed. Losing the race never cancels `settle`.
 */
export function waitForSettleOrForegroundSteer(
  settle: Promise<unknown>,
  signal: ForegroundSteerSignal,
): Promise<PassiveWaitOutcome> {
  return new Promise<PassiveWaitOutcome>((resolve) => {
    let done = false;
    let unsubscribe: () => void = NOOP_UNSUBSCRIBE;
    const finish = (outcome: PassiveWaitOutcome) => {
      if (done) return;
      done = true;
      try { unsubscribe(); } catch { /* listener cleanup is best effort */ }
      resolve(outcome);
    };
    unsubscribe = signal.subscribe(() => finish('steered'));
    if (done) { try { unsubscribe(); } catch { /* already resolved */ } return; }
    if (signal.hasPending()) { finish('steered'); return; }
    settle.then(() => finish('settled'), () => finish('settled'));
  });
}

export type PassiveJoinOutcome<T> = { steered: true } | { steered: false; value: T };

/**
 * Passive background wait: wait without consuming until every run settles,
 * then run the consuming `join` (which now returns immediately). A steer
 * yields before `join` is ever called, so no orphan join merges results
 * behind the turn and the children keep running to their own completion.
 */
export async function joinBackgroundUnlessSteered<T>(input: {
  backgroundIds: readonly string[];
  waitSettled: (backgroundId: string) => Promise<unknown>;
  join: () => Promise<T>;
  signal: ForegroundSteerSignal;
}): Promise<PassiveJoinOutcome<T>> {
  const settle = Promise.all(input.backgroundIds.map((id) => input.waitSettled(id)));
  const outcome = await waitForSettleOrForegroundSteer(settle, input.signal);
  if (outcome === 'steered') return { steered: true };
  return { steered: false, value: await input.join() };
}
