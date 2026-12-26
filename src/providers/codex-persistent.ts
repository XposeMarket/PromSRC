import mode from './codex-persistent-wire.json';
import { normalizeReasoningEffort } from './reasoning-capabilities';

const budget = mode.persistent_turn_budget;
export const PERSISTENT_LIMIT_MS = budget.budget_seconds * 1000;
export const persistentClock = {
  type: 'function', function: { name: 'clock__curr_time', description: 'Return the current time in UTC.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } },
};
export function utcClock(ms = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
}

/** Only an explicit selection on this exact, current route can change its timeout. */
export function isPersistentRoute(provider: string, model: string, effort: unknown): boolean {
  return effort === 'persistent' && normalizeReasoningEffort(provider, model, effort) === 'persistent';
}

export function persistentDeadline(start: number, text: string, limitMs = PERSISTENT_LIMIT_MS): number {
  // Match an explicit instruction, never a performance criterion like “respond within 2 seconds”.
  // Browser parity is checked by test-reasoning-capabilities.mjs.
  const durations = /(?:^|[.!?;,:\n(\[–—]|\b(?:and|but|then)\b)\s*(?:please\s+)?(?:stop\s+(?:after|in)|(?:task\s+)?time\s+(?:limit|budget)\s*:?)\s*(\d+(?:\.\d+)?)\s*(h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b/gi;
  let ms = Math.min(PERSISTENT_LIMIT_MS, limitMs);
  for (const match of text.matchAll(durations)) {
    const unit = match[2][0].toLowerCase();
    const seconds = Number(match[1]) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
    if (seconds >= 1) ms = Math.min(ms, Math.floor(seconds) * 1000);
  }
  return start + Math.round(ms);
}

export function remainingPersistentMs(deadline: number | undefined, now = Date.now()): number {
  if (!deadline || !Number.isSafeInteger(deadline) || deadline <= now || deadline > now + PERSISTENT_LIMIT_MS) {
    throw new Error('Persistent deadline missing, invalid or expired. Start a new turn.');
  }
  return deadline - now;
}

// Codex CLI 0.177.4: the public mode is NOT a Responses effort. It disables
// per-request effort and supplies a developer budget plus a configuration update.
export function applyPersistentMode(body: { input: any[]; reasoning?: unknown }, deadline: number, now = Date.now()): void {
  remainingPersistentMs(deadline, now);
  body.reasoning = mode.reasoning;
  const content = [
    `<persistent_mode>\n${mode.persistent_instructions}\n</persistent_mode>`,
    `<developer_instructions>${budget.instructions}</developer_instructions>`,
    'Prometheus override: permission, approval, scope and stop rules always apply. Use only offered tools. clock.curr_time is clock__curr_time. This mode applies only to the current task. The following hard limit supersedes rolling refreshes and the user may shorten it.',
    budget.deadline_template.replace('{{ deadline }}', utcClock(deadline)),
    `<current_time_reminder>It is ${utcClock(now)}.</current_time_reminder>`,
  ].join('\n\n');
  body.input.splice(body.input[0]?.role === 'developer' ? 1 : 0, 0, { role: 'developer', content });
  body.input.push(...mode.updates);
}
