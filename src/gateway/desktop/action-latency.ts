/**
 * Pure latency helpers for the native desktop action loop.
 *
 * No Windows, helper or PowerShell imports live here, so the scheduling and
 * source-selection rules can be regression-tested on any platform. Callers in
 * interaction-context.ts / window-mid.ts inject the real capture, delay and
 * monitor sources.
 */
import type { DesktopMonitorInfo } from './state.js';

// ─── Monitor lookup ─────────────────────────────────────────────────────────

/**
 * PowerShell `@(x) | ConvertTo-Json` unrolls a one-element array into a bare
 * object, so a single-monitor host returned `{...}` and the monitor list came
 * back empty. Accept an array, a lone object, or nothing.
 */
export function coerceJsonArray(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return [raw];
  return [];
}

export type DesktopMonitorSource = 'context_cache' | 'helper' | 'powershell';

/**
 * Pick the cheapest trustworthy monitor list:
 *   1. a fresh (<= DESKTOP_CONTEXT_CACHE_MS) desktop context that has monitors,
 *   2. the native helper (protocol v4 desktopContext, EnumDisplayMonitors order
 *      == Screen.AllScreens order, so monitor indices are unchanged),
 *   3. the original PowerShell Screen.AllScreens probe.
 * An empty or failing source falls through; cancellation is rethrown.
 */
export async function resolveMonitorsFromSources(sources: {
  cached?: () => DesktopMonitorInfo[] | null | undefined;
  helper?: () => Promise<DesktopMonitorInfo[] | null | undefined>;
  powershell: () => Promise<DesktopMonitorInfo[]>;
  isCancellation?: (error: unknown) => boolean;
}): Promise<{ monitors: DesktopMonitorInfo[]; source: DesktopMonitorSource }> {
  const cached = sources.cached?.();
  if (cached && cached.length > 0) {
    return { monitors: cached.map((m) => ({ ...m })), source: 'context_cache' };
  }
  if (sources.helper) {
    try {
      const fromHelper = await sources.helper();
      if (fromHelper && fromHelper.length > 0) return { monitors: fromHelper, source: 'helper' };
    } catch (error) {
      if (sources.isCancellation?.(error)) throw error;
      // Fall through to PowerShell.
    }
  }
  return { monitors: await sources.powershell(), source: 'powershell' };
}

// ─── Background action verification ─────────────────────────────────────────

export type BackgroundVerification = 'window_changed' | 'no_visible_change' | 'capture_unavailable';

/** Early fresh sample: most posted/UIA actions repaint within one or two frames. */
export const BACKGROUND_VERIFY_EARLY_MS = 70;
/** Baseline first check (default settleMs) and its floor. */
export const BACKGROUND_VERIFY_SETTLE_MS = 220;
export const BACKGROUND_VERIFY_SETTLE_FLOOR_MS = 80;
/** Baseline late re-check after an unchanged first check. */
export const BACKGROUND_VERIFY_LATE_MS = 350;
/** Skip the early sample when it would land this close to the settle check. */
const EARLY_SAMPLE_MIN_GAP_MS = 40;

export interface BackgroundVerifySample {
  stage: 'early' | 'settle' | 'late';
  atMs: number;
  /** true = differs from before, false = identical, null = capture unavailable. */
  changed: boolean | null;
}

/**
 * Decide whether a window visibly changed after a background action.
 *
 * `before` MUST be a fresh fingerprint captured immediately before the action
 * (never a cached frame), so an "early" difference can only come from frames
 * produced after the action was dispatched.
 *
 * Schedule (all deadlines relative to `actedAt`):
 *   early  at min(earlyMs, settle - gap)   -> changed? done (fast path)
 *   settle at settle (baseline first check) -> changed? done; null -> capture_unavailable
 *   late   settle-sample end + lateMs      -> baseline second chance
 * The settle and late samples happen exactly when the baseline took them, so
 * slow repaints and strict no-op detection keep their original deadlines. A
 * null early sample never counts as a change.
 */
export async function verifyBackgroundWindowChange(opts: {
  before: string;
  sample: () => Promise<string | null>;
  /** Abortable delay; rejects on cancellation. */
  delay: (ms: number) => Promise<void>;
  now: () => number;
  actedAt: number;
  settleMs?: number;
  earlyMs?: number;
  lateMs?: number;
}): Promise<{ verification: BackgroundVerification; samples: BackgroundVerifySample[]; decidedAtMs: number; stage: BackgroundVerifySample['stage'] }> {
  const settle = Math.max(BACKGROUND_VERIFY_SETTLE_FLOOR_MS, Number.isFinite(Number(opts.settleMs)) ? Number(opts.settleMs) : BACKGROUND_VERIFY_SETTLE_MS);
  const early = Math.max(0, Number.isFinite(Number(opts.earlyMs)) ? Number(opts.earlyMs) : BACKGROUND_VERIFY_EARLY_MS);
  const late = Math.max(0, Number.isFinite(Number(opts.lateMs)) ? Number(opts.lateMs) : BACKGROUND_VERIFY_LATE_MS);
  const samples: BackgroundVerifySample[] = [];
  const waitUntil = async (deadline: number) => {
    const remaining = deadline - opts.now();
    // Always go through delay (even 0) so cancellation is observed between samples.
    await opts.delay(Math.max(0, Math.ceil(remaining)));
  };
  const take = async (stage: BackgroundVerifySample['stage']) => {
    const fp = await opts.sample();
    const changed = fp == null ? null : fp !== opts.before;
    samples.push({ stage, atMs: Math.round(opts.now() - opts.actedAt), changed });
    return changed;
  };
  const done = (verification: BackgroundVerification, stage: BackgroundVerifySample['stage']) => ({
    verification,
    samples,
    stage,
    decidedAtMs: Math.round(opts.now() - opts.actedAt),
  });

  if (early + EARLY_SAMPLE_MIN_GAP_MS <= settle) {
    await waitUntil(opts.actedAt + early);
    if ((await take('early')) === true) return done('window_changed', 'early');
  }
  await waitUntil(opts.actedAt + settle);
  const settled = await take('settle');
  if (settled === null) return done('capture_unavailable', 'settle');
  if (settled) return done('window_changed', 'settle');
  // Some apps repaint on their next frame; give one more short chance,
  // measured from the end of the settle sample exactly like the baseline.
  await waitUntil(opts.now() + late);
  const last = await take('late');
  if (last === null) return done('capture_unavailable', 'late');
  return done(last ? 'window_changed' : 'no_visible_change', 'late');
}

/** Strict mode rejects posted input that produced no visible change. */
export function rejectsIgnoredPostedInput(input: {
  verification: string;
  method?: string;
  verifyMode: string;
}): boolean {
  const posted = String(input.method || '').startsWith('post_') || input.method === 'edit_message';
  return input.verification === 'no_visible_change' && posted && input.verifyMode === 'strict';
}
