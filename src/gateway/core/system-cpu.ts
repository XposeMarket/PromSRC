/**
 * Whole-machine CPU use (0-100) for /api/system-stats.
 *
 * Computed from os.cpus() tick deltas between readings. The baseline is taken
 * when the module loads (gateway boot), so the first reading is real instead
 * of 0. Readings closer together than MIN_WINDOW_MS reuse the last value
 * without touching the OS: several UI clients poll at once, and os.cpus() is
 * synchronous. On a starved PC one call can block the event loop for seconds,
 * so a slow reading also holds off the next one in proportion to its cost.
 */
import os from 'os';

type CpuTimes = { idle: number; total: number };
type CpuInfo = { times: Record<string, number> };

const MIN_WINDOW_MS = 1_000;
const MAX_WINDOW_MS = 60_000;
/** Keeps the meter under 1% of the event loop's time. */
const COST_FACTOR = 100;

export function createSystemCpuMeter(readCpus: () => CpuInfo[] = os.cpus, now: () => number = () => performance.now()) {
  let nextReadAt = 0;
  const sample = (): CpuTimes => {
    const startedAt = now();
    let idle = 0;
    let total = 0;
    for (const cpu of readCpus() || []) {
      for (const value of Object.values(cpu.times || {})) total += Number(value) || 0;
      idle += Number(cpu.times?.idle) || 0;
    }
    const doneAt = now();
    nextReadAt = doneAt + Math.min(MAX_WINDOW_MS, Math.max(MIN_WINDOW_MS, (doneAt - startedAt) * COST_FACTOR));
    return { idle, total };
  };
  let previous = sample();
  let lastPercent = 0;
  return function readPercent(): number {
    if (now() < nextReadAt) return lastPercent;
    const current = sample();
    const totalDiff = current.total - previous.total;
    const idleDiff = current.idle - previous.idle;
    previous = current;
    if (totalDiff > 0) lastPercent = Math.max(0, Math.min(100, Math.round(100 * (1 - idleDiff / totalDiff))));
    return lastPercent;
  };
}

/** Shared meter used by the raw fast path and the Express route. */
export const readSystemCpuPercent = createSystemCpuMeter();
