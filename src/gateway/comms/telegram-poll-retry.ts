/** Decides how long Telegram polling waits after a failure, and what is worth logging. */

const BASE_MS = 2_000;
const MAX_MS = 60_000;
/** Shorter: this ends the moment the other program stops, and until then messages wait. */
const CONFLICT_MAX_MS = 30_000;
const REPEAT_LOG_MS = 10 * 60_000;

export interface TelegramPollProblem {
  kind: 'conflict' | 'rate_limited' | 'unauthorized' | 'error';
  message: string;
  /** For the settings page. */
  summary: string;
  since: number;
}

export class TelegramApiError extends Error {
  constructor(message: string, readonly code?: number, readonly retryAfterSec?: number) {
    super(message);
  }
}

/** The error part of a Bot API reply. */
export function telegramApiError(prefix: string, data: any): TelegramApiError {
  const retryAfter = Number(data?.parameters?.retry_after);
  return new TelegramApiError(
    `${prefix}${data?.description || 'unknown error'}`,
    Number(data?.error_code) || undefined,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
  );
}

const SUMMARIES: Record<TelegramPollProblem['kind'], string> = {
  conflict: 'Another program is using this bot token, so messages may go there instead',
  rate_limited: 'Telegram asked to slow down, retrying soon',
  unauthorized: 'Telegram rejected the bot token',
  error: 'Cannot reach Telegram, retrying',
};

function kindOf(error: any): TelegramPollProblem['kind'] {
  if (error?.code === 409) return 'conflict';
  if (error?.code === 429) return 'rate_limited';
  // 404 is what the Bot API answers to a malformed token.
  if (error?.code === 401 || error?.code === 404) return 'unauthorized';
  return 'error';
}

export class TelegramPollRetry {
  private failures = 0;
  private lastLogAt = 0;
  private suppressed = 0;
  problem: TelegramPollProblem | null = null;

  constructor(private readonly log: Pick<Console, 'log' | 'error'> = console) {}

  /** Records a failure and returns how long to wait before the next try. */
  failed(error: any, now: number = Date.now()): number {
    const kind = kindOf(error);
    const message = String(error?.message || error || 'unknown error');
    const changed = this.problem?.kind !== kind;
    this.problem = { kind, message, summary: SUMMARIES[kind], since: changed ? now : this.problem!.since };
    this.failures = changed ? 1 : this.failures + 1;
    const backoff = Math.min(kind === 'conflict' ? CONFLICT_MAX_MS : MAX_MS, BASE_MS * 2 ** Math.min(this.failures - 1, 10));
    // Telegram says when it will listen again. Asking sooner only prolongs the limit.
    const waitMs = Math.max(backoff, (Number(error?.retryAfterSec) || 0) * 1000);
    if (changed || now - this.lastLogAt >= REPEAT_LOG_MS) {
      const repeats = this.suppressed ? ` (${this.suppressed} more like this)` : '';
      const hint = kind === 'conflict' ? ` ${SUMMARIES.conflict}.` : '';
      this.log.error(`[Telegram] Polling problem: ${message}.${hint}${repeats} Next try in ${Math.round(waitMs / 1000)}s.`);
      this.lastLogAt = now;
      this.suppressed = 0;
    } else this.suppressed += 1;
    return waitMs;
  }

  succeeded(now: number = Date.now()): void {
    if (this.problem) this.log.log(`[Telegram] Polling works again after ${Math.round((now - this.problem.since) / 1000)}s.`);
    this.failures = 0;
    this.lastLogAt = 0;
    this.suppressed = 0;
    this.problem = null;
  }
}
