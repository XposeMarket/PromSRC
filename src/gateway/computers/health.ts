/** What this computer can spare right now. A value it cannot read is null, never a guess. */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import type { Health } from './protocol';

const run = (command: string, args: string[]): Promise<string | null> => new Promise((resolve) => {
  execFile(command, args, { windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout)));
});

type Slow = Pick<Health, 'battery' | 'locked'>;
let slow: { value: Slow; at: number } | null = null;

async function readSlow(): Promise<Slow> {
  if (process.platform === 'win32') {
    // LogonUI runs only while the sign-in or lock screen is shown.
    const text = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$b=Get-CimInstance Win32_Battery | Select-Object -First 1; $l=[bool](Get-Process LogonUI -ErrorAction SilentlyContinue); \"$(if($b){\"$($b.EstimatedChargeRemaining),$($b.BatteryStatus)\"}else{'none'});$l\""]);
    const match = /^(?:(\d+),(\d+)|none);(True|False)/.exec(text?.trim() || '');
    // Status 1 means running on the battery. Every other value means it is plugged in.
    return match ? { battery: match[1] ? { percent: Math.min(100, Number(match[1])), charging: match[2] !== '1' } : null, locked: match[3] === 'True' } : { battery: null, locked: null };
  }
  if (process.platform === 'darwin') {
    const [power, session] = await Promise.all([run('/usr/bin/pmset', ['-g', 'batt']), run('/usr/sbin/ioreg', ['-n', 'Root', '-d1'])]);
    const percent = /(\d+)%/.exec(power || '')?.[1];
    return {
      battery: percent ? { percent: Number(percent), charging: /AC Power/.test(power!) } : null,
      locked: session === null ? null : /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(session),
    };
  }
  return { battery: null, locked: null };
}

/** Read now, not from the last minutes. Null when it cannot be told, and then nothing may be clicked. */
export async function screenLocked(): Promise<boolean | null> {
  if (process.platform === 'win32') {
    const text = await run('tasklist.exe', ['/FI', 'IMAGENAME eq LogonUI.exe', '/NH']);
    return text === null ? null : /LogonUI\.exe/i.test(text);
  }
  if (process.platform !== 'darwin') return null;
  const text = await run('/usr/sbin/ioreg', ['-n', 'Root', '-d1']);
  return text === null ? null : /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(text);
}

/** Free memory as the system counts it. On a Mac, `os.freemem` leaves out memory it would hand over at once. */
async function freeMemory(): Promise<number> {
  if (process.platform === 'darwin') {
    const text = await run('/usr/bin/vm_stat', []);
    const page = Number(/page size of (\d+)/.exec(text || '')?.[1]);
    const pages = ['free', 'inactive', 'speculative', 'purgeable'].map((name) => Number(new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(text || '')?.[1] || 0)).reduce((a, b) => a + b, 0);
    if (page && pages) return page * pages;
  }
  return os.freemem();
}

const cpuTimes = (): { idle: number; total: number } => os.cpus().reduce((sum, cpu) => {
  const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
  return { idle: sum.idle + cpu.times.idle, total: sum.total + total };
}, { idle: 0, total: 0 });

export async function readHealth(dir: string): Promise<Health> {
  const before = cpuTimes();
  if (!slow || Date.now() - slow.at > 120_000) slow = { value: await readSlow(), at: Date.now() };
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = cpuTimes();
  const total = after.total - before.total;
  let at = dir;
  while (!fs.existsSync(at) && at !== os.homedir()) at = os.homedir();
  const disk = await fs.promises.statfs(at);
  const gb = (bytes: number): number => Math.round(bytes / 1024 ** 3 * 10) / 10;
  return {
    cpuLoad: total > 0 ? Math.round((1 - (after.idle - before.idle) / total) * 100) / 100 : 0,
    freeMemoryGb: gb(await freeMemory()), freeDiskGb: gb(disk.bavail * disk.bsize), ...slow.value, at: Date.now(),
  };
}
