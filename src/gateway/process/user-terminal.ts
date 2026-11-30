// User-owned interactive terminals (the right-panel Terminal tab).
//
// A user terminal is an ordinary supervised pty run with `owner: 'user'` and
// `interactive: true`: it runs the person's own login shell instead of a
// wrapped one-shot command. Three rules keep it safe:
//   1. Only a direct request from this computer can open one or type into one
//      (never a phone through Tailscale Funnel or any other reverse proxy).
//   2. Prom may read a user terminal and type into it only from the SAME chat
//      that opened it; typing still goes through the command approval gate
//      (process_submit is a COMMAND tool) and is recorded as agent input so the
//      terminal can mark it "Prom ran this".
//   3. Prom can never close a user terminal; the person does that.
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { getConfig } from '../../config/config';
import type { ProcessRunRecord, ProcessInteractiveShell } from './types';

let cachedShell: Promise<ProcessInteractiveShell> | null = null;

// Microsoft Store installs (WindowsApps\pwsh.exe) are 0-byte app-execution
// aliases: stat() fails on them but lstat() works and CreateProcess runs them.
function isExecutableFile(candidate: string): boolean {
  try { return fs.statSync(candidate).isFile(); } catch { /* maybe an app alias */ }
  try { return !fs.lstatSync(candidate).isDirectory(); } catch { return false; }
}

function findOnPath(names: string[], env: NodeJS.ProcessEnv): string | null {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  const separator = process.platform === 'win32' ? ';' : ':';
  for (const dir of String(env[pathKey] || '').split(separator)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function readPwshVersion(exe: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
      { windowsHide: true, timeout: 4000, encoding: 'utf8' },
      (error, stdout) => resolve(error ? '' : String(stdout || '').trim()));
  });
}

async function detectInteractiveShell(env: NodeJS.ProcessEnv): Promise<ProcessInteractiveShell> {
  if (process.platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const pwsh = findOnPath(['pwsh.exe'], env)
      || [path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'), path.join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe')]
        .find(isExecutableFile)
      || null;
    if (pwsh) {
      const version = await readPwshVersion(pwsh);
      const shortVersion = version.split('.').slice(0, 2).join('.');
      // pwsh 7 prints a one-line "PowerShell 7.x.y" banner; keep it.
      return { shell: pwsh, args: [], kind: 'powershell', label: shortVersion ? `PowerShell ${shortVersion}` : 'PowerShell 7', short: 'pwsh' };
    }
    const systemRoot = env.SystemRoot || env.windir || 'C:\\Windows';
    const legacy = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return { shell: fs.existsSync(legacy) ? legacy : 'powershell.exe', args: ['-NoLogo'], kind: 'powershell', label: 'Windows PowerShell', short: 'powershell' };
  }
  const preferred = String(env.SHELL || '').trim();
  const shell = [preferred, '/bin/zsh', '/bin/bash', '/bin/sh']
    .find((candidate) => { try { return !!candidate && fs.statSync(candidate).isFile(); } catch { return false; } }) || '/bin/sh';
  const short = path.basename(shell);
  return { shell, args: ['-l'], kind: 'bash', label: short, short };
}

/** The person's own shell: pwsh 7 when installed, else Windows PowerShell; $SHELL on macOS/Linux. Cached per gateway run. */
export function resolveInteractiveShell(env: NodeJS.ProcessEnv = process.env): Promise<ProcessInteractiveShell> {
  if (!cachedShell) {
    cachedShell = detectInteractiveShell(env).catch(() => ({
      shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh',
      args: process.platform === 'win32' ? ['-NoLogo'] : [],
      kind: process.platform === 'win32' ? 'powershell' as const : 'bash' as const,
      label: process.platform === 'win32' ? 'Windows PowerShell' : 'sh',
      short: process.platform === 'win32' ? 'powershell' : 'sh',
    }));
  }
  return cachedShell;
}

/** The chat's project folder when it exists, otherwise the workspace. */
export function resolveTerminalCwd(requested: unknown): string {
  const candidate = String(requested || '').trim();
  if (candidate) {
    try {
      const resolved = path.resolve(candidate);
      if (fs.statSync(resolved).isDirectory()) return resolved;
    } catch { /* fall back to the workspace */ }
  }
  return path.resolve(String(getConfig().getWorkspacePath() || process.cwd()));
}

export function clampTerminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
  const c = Math.floor(Number(cols));
  const r = Math.floor(Number(rows));
  return {
    cols: Number.isFinite(c) ? Math.max(20, Math.min(500, c)) : 120,
    rows: Number.isFinite(r) ? Math.max(4, Math.min(300, r)) : 30,
  };
}

export function isUserTerminal(record: Pick<ProcessRunRecord, 'owner'> | null | undefined): boolean {
  return record?.owner === 'user';
}

/**
 * Why an agent tool may not touch this run, or null when it may.
 * Prom's own runs are unchanged. A user terminal is readable and typeable
 * only from the chat that opened it, and never closable by Prom.
 */
export function agentProcessAccessError(
  record: ProcessRunRecord | null | undefined,
  sessionId: string | undefined,
  toolName: string,
): string | null {
  if (!record || !isUserTerminal(record)) return null;
  const owned = !!record.sessionId && String(record.sessionId).trim() === String(sessionId || '').trim();
  if (!owned) {
    return `${record.runId} is a terminal the user opened in another chat. Prom can only read or type into the user's terminals from the chat they belong to.`;
  }
  if (toolName === 'process_kill') {
    return `${record.runId} is the user's own terminal. Prom can read it and type into it (with approval) but cannot close it; ask the user to close the tab instead.`;
  }
  return null;
}

/** Drop other chats' user terminals from an agent-facing run list and label the rest. */
export function filterRunsForAgent(runs: ProcessRunRecord[], sessionId: string | undefined): Array<ProcessRunRecord & { ownerLabel?: string }> {
  const sid = String(sessionId || '').trim();
  return runs
    .filter((run) => !isUserTerminal(run) || (!!sid && String(run.sessionId || '').trim() === sid))
    .map((run) => isUserTerminal(run)
      ? { ...run, ownerLabel: "user's terminal in this chat: readable with process_log; typing uses process_submit and needs approval" }
      : run);
}
