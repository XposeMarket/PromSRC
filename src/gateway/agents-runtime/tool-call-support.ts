/** Small helpers the executor and more than one tool handler share. */
import path from 'path';

export function hasProvidedArg(args: Record<string, any>, key: string): boolean {
  return args[key] !== undefined && args[key] !== null && args[key] !== '';
}


/**
 * Match a blocked command invocation, not a vocabulary word.
 *
 * Patterns previously had their whitespace stripped, so a multi-token entry
 * could never match and the list had to use bare words like "format". That
 * rejected legitimate work whenever the word appeared in a commit message,
 * a -Pattern argument, or ordinary prose. A multi-word entry is now matched as
 * an ordered token sequence, so "format c:" blocks `format c:` and
 * `format /fs:ntfs c:` while leaving "output format" alone.
 */
export function commandContainsBlockedPattern(command: string, blockedPatterns: string[] | undefined): string | null {
  const cmd = String(command || '').toLowerCase();
  const boundary = '(?:^|[\\s;&|()])';
  const endBoundary = '(?:$|[\\s;&|()])';
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const rawBlocked of blockedPatterns || []) {
    const blocked = String(rawBlocked || '').trim().toLowerCase();
    if (!blocked) continue;
    const parts = blocked.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    // Allow intervening flags between tokens: "format /fs:ntfs c:" still hits
    // the "format c:" entry, while unrelated prose does not.
    const sequence = parts.map(escape).join('(?:[\\s]+[^\\s;&|()]+){0,3}?[\\s]+');
    const pattern = parts.length === 1
      ? `${boundary}${sequence}${endBoundary}`
      : `${boundary}${sequence}`;
    if (new RegExp(pattern, 'i').test(cmd)) {
      return blocked;
    }
  }
  return null;
}

export const devServerProcesses = new Map<string, {
  child: any;
  name: string;
  command: string;
  cwd: string;
  startedAt: number;
  output: string[];
  exitCode?: number | null;
}>();

export function resolveBoundedToolTimeoutMs(args: any, fallbackMs: number, maxMs: number): number {
  const raw = Number(args?.timeout_ms ?? args?.timeoutMs ?? args?.timeout);
  if (!Number.isFinite(raw) || raw <= 0) return fallbackMs;
  return Math.max(5000, Math.min(maxMs, Math.round(raw)));
}

export async function withBoundedToolTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    (timer as any)?.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildPresentedFileArtifact(absPath: string, relPath: string, title?: string): Record<string, any> {
  const ext = path.extname(absPath).replace(/^\./, '').toLowerCase();
  return {
    type: 'file',
    title: String(title || path.basename(absPath) || relPath || 'Presented file'),
    path: relPath,
    status: 'ready',
    summary: ext ? `${ext.toUpperCase()} file ready to view or download.` : 'File ready to view or download.',
  };
}
