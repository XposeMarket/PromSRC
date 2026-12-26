/**
 * schedule-reasoning.ts — per-job reasoning level for scheduled jobs.
 *
 * A job may pin a model route ("provider/model") and, with it, a reasoning level.
 * Levels are model-specific (Grok 4.6 offers low..xhigh, Opus 5.5 low..max, and
 * non-reasoning Grok slugs none), so a level is only stored and applied together
 * with an explicit model. Without one the run uses the owner's normal reasoning
 * (main chat's setting, or the agent's own).
 *
 * Used by createJob/updateJob (so the route, the schedule_job tools and
 * schedule_job_patch share one rule) and by executeJob for the run-time options.
 */
import { getReasoningCapability, type ReasoningEffort } from '../../providers/reasoning-capabilities.js';

function splitRoute(route: unknown): { provider: string; model: string } {
  const raw = String(route ?? '').trim();
  const slash = raw.indexOf('/');
  return slash > 0 ? { provider: raw.slice(0, slash), model: raw.slice(slash + 1) } : { provider: '', model: '' };
}

/**
 * Reasoning levels a job can pin for the route's model; [] when there is no route or nothing to adjust.
 * 'none' is left out: the chat path turns it into "thinking off", which the Codex adapter sends as no
 * effort at all (the provider default), so pinning it would not do what it says.
 */
export function scheduleReasoningLevels(route: unknown): ReasoningEffort[] {
  const { provider, model } = splitRoute(route);
  return provider && model ? getReasoningCapability(provider, model).efforts.filter((level) => level !== 'none' && level !== 'persistent') : [];
}

function normalizeLevel(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/^extra[-_ ]high$/, 'xhigh');
}

/**
 * Validates a requested level against the job's model route. '' (or nothing) clears.
 * Throws an Error with status 400 and a user-facing message when the level is not
 * offered by that model, or when no model is pinned.
 */
export function checkScheduleReasoning(value: unknown, route: unknown): ReasoningEffort | '' {
  const level = normalizeLevel(value);
  if (!level) return '';
  const fail = (message: string) => Object.assign(new Error(message), { status: 400 });
  if (!splitRoute(route).model) throw fail('Pick a model for this job before choosing a reasoning level.');
  const levels = scheduleReasoningLevels(route);
  if (!levels.includes(level as ReasoningEffort)) {
    const model = splitRoute(route).model;
    throw fail(levels.length
      ? `${model} supports these reasoning levels: ${levels.join(', ')}.`
      : `${model} has no adjustable reasoning levels.`);
  }
  return level as ReasoningEffort;
}

/** True when a stored level still applies to the route (used to drop a stale level on a model change). */
export function scheduleReasoningFits(effort: unknown, route: unknown): boolean {
  const level = normalizeLevel(effort);
  return !level || scheduleReasoningLevels(route).includes(level as ReasoningEffort);
}

/**
 * handleChat reasoningOptions for a run. undefined = the model's normal reasoning,
 * which is also what a level the model no longer offers falls back to.
 */
export function scheduleReasoningOptions(route: unknown, effort: unknown): { enabled: true; level: ReasoningEffort } | undefined {
  const level = normalizeLevel(effort);
  if (!level || !scheduleReasoningLevels(route).includes(level as ReasoningEffort)) return undefined;
  return { enabled: true, level: level as ReasoningEffort };
}
