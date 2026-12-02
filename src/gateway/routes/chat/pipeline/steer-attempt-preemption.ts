/**
 * Attempt-only provider preemption for explicit foreground user steers.
 *
 * A human Steer accepted for this exact main-chat runtime cancels the provider
 * request that is still generating, so the replacement request (old history +
 * the steer) can start right away. Only the provider attempt is cancelled: the
 * turn, its route, history, approvals and Stop signal are untouched.
 *
 * Eligible routes are deliberately narrow: native Anthropic Messages and native
 * OpenAI Codex Responses. ChatGPT web (tools run through the MCP bridge while
 * the call is in flight), switch_model helper rounds (they can fall back to a
 * second route), local watchdog rounds, budgeted runs and every other provider
 * keep the existing scheduled handoff: the steer is applied on the next round.
 *
 * Rollback: PROMETHEUS_STEER_ATTEMPT_PREEMPTION=0 disables it without dropping
 * input (steers stay queued and are drained at the next round as before).
 */
import {
  hasPendingForegroundUserSteer,
  onForegroundUserSteer,
} from '../../../live-runtime-registry';
import { getModelCallWorkerPoolStatus } from '../../../process/model-call-worker-pool';

// Public text of an interrupted attempt's raw token stream, by the same rule as
// the main-chat stream buffer: once inside a think block, further openers are
// ignored until a closer arrives, so a quoted opener inside unfinished thinking
// cannot re-expose private text. Tags match on the original string (no
// lowercased copy, so Unicode case expansion cannot shift offsets); stray
// closers and a trailing half-streamed opener the user never saw are dropped.
export function publicPartialText(raw: string): string {
  let out = '';
  let rest = String(raw || '');
  while (rest) {
    const open = rest.search(/<think>/i);
    if (open < 0) { out += rest; break; }
    out += rest.slice(0, open);
    const after = rest.slice(open + '<think>'.length);
    const close = after.search(/<\/think>/i);
    if (close < 0) break;
    rest = after.slice(close + '</think>'.length);
  }
  out = out.replace(/<\/think>/gi, '');
  const halfTag = out.match(/<(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i);
  if (halfTag && halfTag.index !== undefined) out = out.slice(0, halfTag.index);
  return out.trim();
}

export type SteerPreemptionRoute = 'anthropic_messages' | 'codex_responses';

export interface SteerPreemptionRouteInput {
  runtimeId?: string;
  executionMode?: string;
  providerId?: string;
  /** `id` of the provider instance that will actually serve the call. */
  providerInstanceId?: string;
  model?: string;
  routeSource?: string;
  chatGPTWebModel: boolean;
  chatgptBridgeActive: boolean;
  watchdogActive: boolean;
  budgeted: boolean;
  supervisionLoop: boolean;
  directSubagentChat: boolean;
}

export type SteerPreemptionRouteDecision =
  | { route: SteerPreemptionRoute; reason?: undefined }
  | { route: null; reason: string };

const ROUTE_PROVIDER: Record<SteerPreemptionRoute, string> = {
  anthropic_messages: 'anthropic',
  codex_responses: 'openai_codex',
};

/** Routes enabled by PROMETHEUS_STEER_ATTEMPT_PREEMPTION (default: both). */
export function enabledSteerPreemptionRoutes(env: NodeJS.ProcessEnv = process.env): Set<SteerPreemptionRoute> {
  const raw = String(env.PROMETHEUS_STEER_ATTEMPT_PREEMPTION ?? '1').trim().toLowerCase();
  if (!raw || ['0', 'off', 'false', 'no', 'disabled'].includes(raw)) return new Set();
  const all = Object.keys(ROUTE_PROVIDER) as SteerPreemptionRoute[];
  if (['1', 'on', 'true', 'yes', 'enabled', 'all'].includes(raw)) return new Set(all);
  const wanted = new Set(raw.split(/[\s,]+/).filter(Boolean));
  return new Set(all.filter((route) => wanted.has(route) || wanted.has(ROUTE_PROVIDER[route])));
}

export function classifySteerPreemptionRoute(
  input: SteerPreemptionRouteInput,
  env: NodeJS.ProcessEnv = process.env,
): SteerPreemptionRouteDecision {
  if (!String(input.runtimeId || '').trim()) return { route: null, reason: 'no_runtime' };
  if ((input.executionMode || 'interactive') !== 'interactive') return { route: null, reason: 'not_interactive' };
  if (input.supervisionLoop || input.directSubagentChat) return { route: null, reason: 'not_foreground_chat' };
  if (input.budgeted) return { route: null, reason: 'budgeted_run' };
  if (input.watchdogActive) return { route: null, reason: 'local_watchdog' };
  if (input.routeSource === 'turn_override') return { route: null, reason: 'helper_route_fallback' };
  const providerId = String(input.providerId || '').trim();
  // The served instance must be the native adapter itself, not an
  // Anthropic-compatible third party or an unresolved default.
  if (!providerId || String(input.providerInstanceId || '').trim() !== providerId) {
    return { route: null, reason: 'unverified_provider_instance' };
  }
  let route: SteerPreemptionRoute;
  if (providerId === 'anthropic') route = 'anthropic_messages';
  else if (providerId === 'openai_codex') {
    if (input.chatGPTWebModel || input.chatgptBridgeActive) return { route: null, reason: 'tool_executing_bridge' };
    route = 'codex_responses';
  } else return { route: null, reason: 'unsupported_provider' };
  if (!enabledSteerPreemptionRoutes(env).has(route)) return { route: null, reason: 'disabled' };
  return { route };
}

export class SteerAttemptPreemptedError extends Error {
  readonly code = 'STEER_ATTEMPT_PREEMPTED';
  constructor(readonly attemptId: string, readonly beforeDispatch: boolean) {
    super('Provider attempt superseded by a user steer.');
    this.name = 'SteerAttemptPreemptedError';
  }
}

export function isSteerAttemptPreempted(error: unknown): error is SteerAttemptPreemptedError {
  return error instanceof SteerAttemptPreemptedError;
}

/** How often a saturated-at-wake attempt re-checks the worker queue while its steer is still pending. */
export const STEER_SATURATION_RETRY_MS = 100;

export interface SteerPreemptionDeps {
  subscribe: (runtimeId: string, listener: () => void) => () => void;
  hasPending: (runtimeId: string) => boolean;
  /** Worker saturation keeps the scheduled handoff instead of a cancel+requeue. */
  isSaturated: () => boolean;
  now: () => number;
}

const defaultDeps: SteerPreemptionDeps = {
  subscribe: onForegroundUserSteer,
  hasPending: hasPendingForegroundUserSteer,
  isSaturated: () => {
    try {
      const status = getModelCallWorkerPoolStatus();
      return status.enabled && status.queued > 0;
    } catch { return false; }
  },
  now: () => Date.now(),
};

/**
 * One provider request. Passive attempts (ineligible routes) change nothing:
 * they keep the turn's own signal and accept every event.
 */
export class ProviderAttempt {
  readonly signal: AbortSignal | undefined;
  readonly startedAt: number;
  preempted = false;
  beforeDispatch = true;
  private settled = false;
  private closed = false;
  private readonly controller: AbortController | null;
  private unsubscribe: (() => void) | null = null;
  private rejectRace: ((error: Error) => void) | null = null;
  private armedRuntimeId = '';
  private saturationRetry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly id: string,
    readonly route: SteerPreemptionRoute | null,
    private readonly turnSignal: AbortSignal | undefined,
    private readonly deps: SteerPreemptionDeps,
    private readonly onPreempt: (attempt: ProviderAttempt) => void,
  ) {
    this.startedAt = deps.now();
    this.controller = route ? new AbortController() : null;
    this.signal = this.controller
      ? (turnSignal ? AbortSignal.any([turnSignal, this.controller.signal]) : this.controller.signal)
      : turnSignal;
  }

  /** Subscribe last: the registry runs a synchronous pending check. */
  arm(runtimeId: string): void {
    if (!this.controller) return;
    this.armedRuntimeId = runtimeId;
    try {
      this.unsubscribe = this.deps.subscribe(runtimeId, () => this.preempt());
    } catch {
      this.unsubscribe = null; // a wake failure must never fail the turn
    }
  }

  /** False once this attempt is superseded or closed: late deltas, tool events and results are dropped. */
  acceptsEvents(): boolean {
    return !this.controller || (!this.preempted && !this.closed);
  }

  preempt(): boolean {
    if (!this.controller || this.preempted || this.settled || this.closed) return false;
    if (this.turnSignal?.aborted) return false; // Stop wins; never steer through Stop.
    if (!this.beforeDispatch && this.deps.isSaturated()) {
      // A momentary queue blip must not cost the whole held response: keep
      // re-checking while the steer is still pending and this attempt is open.
      this.retryWhenUnsaturated();
      return false;
    }
    this.clearSaturationRetry();
    this.preempted = true;
    try { this.onPreempt(this); } catch { /* telemetry only */ }
    const error = new SteerAttemptPreemptedError(this.id, this.beforeDispatch);
    try { this.controller.abort(error); } catch { /* listeners are best effort */ }
    this.rejectRace?.(error);
    return true;
  }

  /**
   * Resolve with the provider result only if this attempt is still current.
   * A preempted attempt rejects immediately; its eventual success or failure
   * (including a normal completion that raced the abort) is discarded.
   */
  race<T>(work: () => Promise<T>): Promise<T> {
    if (!this.controller) return work();
    if (this.preempted) return Promise.reject(new SteerAttemptPreemptedError(this.id, true));
    this.beforeDispatch = false;
    let promise: Promise<T>;
    try { promise = work(); } catch (error) { promise = Promise.reject(error); }
    return new Promise<T>((resolve, reject) => {
      // Handlers are attached first so a superseded call never leaves an
      // unhandled rejection behind.
      promise.then(
        (value) => {
          if (this.preempted) return;
          this.settled = true;
          resolve(value);
        },
        (error) => {
          if (this.preempted) return;
          this.settled = true;
          reject(error);
        },
      );
      if (this.preempted) reject(new SteerAttemptPreemptedError(this.id, false));
      else this.rejectRace = reject;
    });
  }

  private retryWhenUnsaturated(): void {
    if (this.saturationRetry || this.closed || this.settled || this.preempted) return;
    const timer = setTimeout(() => {
      this.saturationRetry = null;
      if (this.closed || this.settled || this.preempted) return;
      if (this.armedRuntimeId && !this.deps.hasPending(this.armedRuntimeId)) return;
      this.preempt();
    }, STEER_SATURATION_RETRY_MS);
    (timer as { unref?: () => void }).unref?.();
    this.saturationRetry = timer;
  }

  private clearSaturationRetry(): void {
    if (this.saturationRetry) clearTimeout(this.saturationRetry);
    this.saturationRetry = null;
  }

  dispose(): void {
    this.closed = true;
    this.clearSaturationRetry();
    this.rejectRace = null;
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    try { unsubscribe?.(); } catch { /* already gone */ }
  }
}

/** Per-turn bookkeeping: bounds repeat restarts and splices preserved partial text. */
export class SteerPreemptionTurn {
  preemptions = 0;
  disabledReason = '';
  private attemptSeq = 0;
  private awaitingDrain = false;
  private emptyDrains = 0;
  private pendingPartial: { index: number; text: string } | null = null;
  replacementRound = false;

  constructor(
    readonly runtimeId: string,
    readonly turnId: string,
    readonly maxPreemptions = 6,
    private readonly deps: SteerPreemptionDeps = defaultDeps,
  ) {}

  begin(input: {
    route: SteerPreemptionRoute | null;
    turnSignal?: AbortSignal;
    onPreempt?: (attempt: ProviderAttempt) => void;
  }): ProviderAttempt {
    this.attemptSeq += 1;
    const eligible = !!input.route && !!this.runtimeId && !this.disabledReason && this.preemptions < this.maxPreemptions;
    const attempt = new ProviderAttempt(
      `${this.turnId}:a${this.attemptSeq}`,
      eligible ? input.route : null,
      input.turnSignal,
      this.deps,
      (preempted) => {
        this.preemptions += 1;
        input.onPreempt?.(preempted);
      },
    );
    if (eligible) attempt.arm(this.runtimeId);
    return attempt;
  }

  /**
   * Record a superseded attempt. The visible partial (never reasoning or tool
   * calls) is spliced in front of the steer that superseded it, so the model
   * sees what the user saw and the history stays user-terminated.
   */
  notePreempted(visibleText: string, messageCount: number): void {
    this.awaitingDrain = true;
    this.replacementRound = true;
    // The replacement model sees only what the user saw: inline think blocks in
    // raw token text (including one still open at the preempt) are dropped.
    // A preempt can also land mid-tag: publicPartialText drops a half-streamed opener.
    const text = publicPartialText(String(visibleText || ''));
    this.pendingPartial = text ? { index: messageCount, text } : null;
  }

  /** Call right after the round-start steer drain. */
  afterDrain(messages: Array<{ role: string; content?: unknown }>, drained: number): void {
    if (!this.awaitingDrain) {
      this.replacementRound = false;
      return;
    }
    this.awaitingDrain = false;
    const partial = this.pendingPartial;
    this.pendingPartial = null;
    if (drained <= 0) {
      // Pending check and exact-runtime drain disagree: stop preempting this
      // turn after a second empty drain instead of spinning.
      this.emptyDrains += 1;
      if (this.emptyDrains >= 2) this.disabledReason = 'empty_drain';
      return;
    }
    this.emptyDrains = 0;
    if (partial && partial.index <= messages.length) {
      messages.splice(partial.index, 0, {
        role: 'assistant',
        content: `${partial.text}\n\n[Reply interrupted: the user sent the message below before this reply finished.]`,
      });
    }
  }

}
