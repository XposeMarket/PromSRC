import { execFile } from 'child_process';
import path from 'path';

/**
 * The PATH saved in the registry (Machine, then User). The gateway's own PATH is
 * frozen at boot, so a tool installed afterwards (winget install ripgrep) stayed
 * "not recognized" until a full app restart.
 *
 * Starting reg.exe can take seconds on a busy PC, so it never runs on the main
 * thread: callers that can wait await the refresh, the rest use the last value.
 */
const KEYS = ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment'];
const MAX_AGE_MS = 60_000;

function queryRegistryPath(key: string): Promise<string> {
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  return new Promise((resolve, reject) => {
    execFile(reg, ['query', key, '/v', 'Path'], { encoding: 'utf8', timeout: 3000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}
export const commandPathHooks = { query: queryRegistryPath };

const known = KEYS.map(() => '');
let refreshedAt: number | null = null;
let pending: Promise<void> | null = null;

async function refreshKey(key: string, index: number): Promise<void> {
  try {
    const match = (await commandPathHooks.query(key)).match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i);
    known[index] = match ? match[1].trim().replace(/%([^%]+)%/g, (_m, name) => process.env[name] || `%${name}%`) : '';
  } catch { /* keep the last known entries */ }
}

/** Null when the saved PATH was read recently; otherwise the (shared) refresh to await. Never rejects. */
export function refreshWindowsCommandPath(): Promise<void> | null {
  if (refreshedAt !== null && Date.now() - refreshedAt < MAX_AGE_MS) return null;
  return pending ??= Promise.all(KEYS.map(refreshKey)).then(() => {
    refreshedAt = Date.now();
    pending = null;
  });
}

export function lastKnownWindowsCommandPath(): string {
  return known.filter(Boolean).join(';');
}
