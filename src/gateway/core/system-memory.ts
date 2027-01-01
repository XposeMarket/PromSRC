/** System telemetry only. Never use the desktop estimate to make scheduling or restart decisions. */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { getWin32DesktopHelperClient } from '../desktop-platform-win32-helper';

const exec = promisify(execFile);
const GiB = 1024 ** 3;
const sampleWindowMs = 3_000;
type Pressure = 'normal' | 'warning' | 'critical';
interface MemoryStats {
  memory_percent: number;
  memory_used_gb: number;
  memory_total_gb: number;
  memory_basis?: 'mac_vm' | 'mac_including_cache' | 'windows_available';
  memory_pressure?: Pressure;
  app_rss_mb?: number;
}

function usage(total: number, used: number): MemoryStats {
  return {
    memory_percent: total > 0 ? used / total * 100 : 0,
    memory_used_gb: used / GiB,
    memory_total_gb: total / GiB,
  };
}

// Estimate app + wired + compressed physical memory. Inactive pages overlap
// other categories; subtracting them (or all file-backed pages) double counts.
export function macUsedBytes(text: string, total: number): number | undefined {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = (name: string) => Number(new RegExp(`^${name}:[ \\t]+(\\d+)\\.?[ \\t]*$`, 'm').exec(text)?.[1]);
  const anonymous = pages('Anonymous pages');
  const purgeable = pages('Pages purgeable');
  const wired = pages('Pages wired down');
  const compressed = pages('Pages occupied by compressor');
  const used = (anonymous - purgeable + wired + compressed) * size;
  if (!(size === 4096 || size === 16384) || purgeable > anonymous || !Number.isSafeInteger(used) || used <= 0 || used > total) return;
  return used;
}

function pressureLevel(text: string): Pressure | undefined {
  switch (text.trim()) {
    case '1': return 'normal';
    case '2': return 'warning';
    case '4': return 'critical';
    default: return undefined;
  }
}

// Sum resident sizes only for this desktop's tree. A stale/inherited PID
// must not turn a standalone gateway's readout into another app's usage.
export function appRssMb(text: string, root: number, gateway: number): number | undefined {
  if (!Number.isSafeInteger(root) || root <= 1) return;
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const line of text.split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!row) continue;
    const [, pid, parent, kb] = row.map(Number);
    rss.set(pid, kb);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(pid);
  }
  if (!rss.has(root)) return;
  const tree = new Set([root]);
  let kb = 0;
  for (const pid of tree) {
    kb += rss.get(pid) || 0;
    for (const child of children.get(pid) || []) tree.add(child);
  }
  if (tree.has(gateway) && Number.isSafeInteger(kb) && kb > 0) return kb / 1024;
}

async function probe(file: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec(file, args, { encoding: 'utf8', timeout: 750, maxBuffer: 256 * 1024, env: { LC_ALL: 'C' } });
    return stdout;
  } catch { return ''; }
}

interface WindowsSample { lowMemory?: boolean | null; workingSetBytes?: number }

async function probeWindows(rootPid: number, gatewayPid: number): Promise<WindowsSample> {
  const helper = getWin32DesktopHelperClient();
  if (!helper.available) return {};
  // Reuse the desktop transport. Do not launch PowerShell or wait on a busy
  // screen capture indefinitely just to show the System popover.
  return helper.call<WindowsSample>('system_memory', { rootPid, gatewayPid }, AbortSignal.timeout(750));
}

/** Coalesce concurrent clients and cache failures too. No timer or polling while idle. */
export function createSystemMemoryMeter({
  platform = process.platform, total = os.totalmem, free = os.freemem,
  electron = Number(process.env.PROMETHEUS_ELECTRON_PID), gateway = process.pid,
  run = probe, windows = probeWindows, now = () => performance.now(),
} = {}) {
  let pending: Promise<MemoryStats> | undefined;
  let expires = 0;
  async function sample(): Promise<MemoryStats> {
    const bytes = total();
    if (platform === 'win32') {
      // On Windows libuv reports available physical RAM, including standby
      // pages. It already excludes reclaimable cache from the used figure.
      const stats: MemoryStats = { ...usage(bytes, bytes - free()), memory_basis: 'windows_available' };
      const root = Number.isSafeInteger(electron) && electron > 1 && electron <= 0xffffffff ? electron : 0;
      try {
        const { lowMemory, workingSetBytes } = await windows(root, gateway);
        if (typeof lowMemory === 'boolean') stats.memory_pressure = lowMemory ? 'warning' : 'normal';
        if (root && workingSetBytes && Number.isSafeInteger(workingSetBytes) && workingSetBytes > 0) {
          stats.app_rss_mb = workingSetBytes / (1024 ** 2);
        }
      } catch { /* Legacy, busy or missing helper: keep RAM and gateway RSS. */ }
      return stats;
    }
    if (platform !== 'darwin') return usage(bytes, bytes - free());
    const [vm, pressure, processes] = await Promise.all([
      run('/usr/bin/vm_stat', []),
      run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']),
      electron > 1 ? run('/bin/ps', ['-xo', 'pid=,ppid=,rss=']) : '',
    ]);
    const used = macUsedBytes(vm, bytes);
    return {
      ...usage(bytes, used ?? bytes - free()),
      memory_basis: used == null ? 'mac_including_cache' : 'mac_vm',
      memory_pressure: pressureLevel(pressure),
      app_rss_mb: appRssMb(processes, electron, gateway),
    };
  }
  return function read(): Promise<MemoryStats> {
    if (platform !== 'darwin' && platform !== 'win32') return sample();
    if (!pending || now() >= expires) {
      expires = Infinity;
      pending = sample().finally(() => { expires = now() + sampleWindowMs; });
    }
    return pending;
  };
}

export const readSystemMemory = createSystemMemoryMeter();
