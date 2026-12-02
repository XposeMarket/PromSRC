/**
 * Whole-machine CPU use (0-100) for /api/system-stats.
 *
 * Computed from os.cpus() tick deltas between readings. The baseline is taken
 * when the module loads (gateway boot), so the first reading is real instead
 * of 0. Readings closer together than MIN_WINDOW_MS reuse the last value:
 * a few milliseconds of ticks is noise, and several UI clients poll at once.
 */
import os from 'os';

type CpuTimes = { idle: number; total: number; at: number };
type CpuInfo = { times: Record<string, number> };

const MIN_WINDOW_MS = 250;

export function createSystemCpuMeter(readCpus: () => CpuInfo[] = os.cpus, now: () => number = Date.now) {
  const sample = (): CpuTimes => {
    let idle = 0;
    let total = 0;
    for (const cpu of readCpus() || []) {
      for (const value of Object.values(cpu.times || {})) total += Number(value) || 0;
      idle += Number(cpu.times?.idle) || 0;
    }
    return { idle, total, at: now() };
  };
  let previous = sample();
  let lastPercent = 0;
  return function readPercent(): number {
    const current = sample();
    if (current.at - previous.at < MIN_WINDOW_MS) return lastPercent;
    const totalDiff = current.total - previous.total;
    const idleDiff = current.idle - previous.idle;
    previous = current;
    if (totalDiff > 0) lastPercent = Math.max(0, Math.min(100, Math.round(100 * (1 - idleDiff / totalDiff))));
    return lastPercent;
  };
}

/** Shared meter used by the raw fast path and the Express route. */
export const readSystemCpuPercent = createSystemCpuMeter();
