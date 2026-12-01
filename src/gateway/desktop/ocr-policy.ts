/**
 * Desktop OCR policy.
 *
 * Full-screen OCR costs ~5 s per capture on Windows (measured 5.1-5.2 s with
 * OCR vs 0.18 s without, Nov 30 2026 harness benchmark). A vision model reads
 * the attached image directly, and buildDesktopScreenshotContent() forwards OCR
 * text only to models WITHOUT vision, so on a vision model the OCR was computed
 * and thrown away on every screenshot, twice per click with capture_after.
 *
 * Default: run OCR only when the active primary model cannot see images.
 * An explicit per-call choice (skip_ocr / skipOcr / ocr) always wins, and
 * PROMETHEUS_DESKTOP_OCR=always|never overrides the default for operators.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
const routedVision = new AsyncLocalStorage<boolean>();
export function withDesktopVision<T>(vision: boolean, run: () => T): T { return routedVision.run(vision, run); }

/** Tri-state per-call OCR choice: true = skip, false = run, undefined = policy default. */
export function desktopOcrChoiceFromArgs(args: Record<string, any> | null | undefined): boolean | undefined {
  if (!args || typeof args !== 'object') return undefined;
  if (args.skip_ocr === true || args.skipOcr === true || args.ocr === false) return true;
  if (args.ocr === true || args.skip_ocr === false || args.skipOcr === false) return false;
  return undefined;
}

export function shouldSkipDesktopOcr(explicitSkip?: boolean, supportsVision?: () => boolean): boolean {
  if (explicitSkip === true) return true;
  if (explicitSkip === false) return false;
  const mode = String(process.env.PROMETHEUS_DESKTOP_OCR || '').trim().toLowerCase();
  if (mode === 'always') return false;
  if (mode === 'never') return true;
  try {
    if (supportsVision) return supportsVision() === true;
    const route = routedVision.getStore();
    if (route !== undefined) return route;
    // Lazy: vision-chat reads config; desktop modules must stay import-light.
    const { primarySupportsVision } = require('../vision-chat') as typeof import('../vision-chat');
    return primarySupportsVision() === true;
  } catch {
    // Unknown capability: keep OCR so a text-only model is never left blind.
    return false;
  }
}
