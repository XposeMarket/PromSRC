import os from 'node:os';
import { envInt } from '../../runtime/env-number';

/** Only for restartable, on-demand helpers. The interactive model, automatic
 * recall and context builder have separate first-token latency requirements. */
export function defaultHelperIdleMs(
  installed = os.totalmem(),
  limit = Number((process as { constrainedMemory?: () => number | undefined }).constrainedMemory?.() ?? 0),
): number {
  const bytes = Number.isFinite(limit) && limit > 0 ? Math.min(installed, limit) : installed;
  return bytes > 0 && bytes <= 8 * 1024 ** 3 ? 90_000 : 0;
}

export function helperIdleMs(name: string): number {
  // Zero retains the old always-warm policy; avoid subsecond restart loops.
  const ms = envInt(name, defaultHelperIdleMs(), 0, 30 * 60_000);
  return ms > 0 ? Math.max(1_000, ms) : 0;
}
