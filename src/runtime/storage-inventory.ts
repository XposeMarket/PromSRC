import fs from 'node:fs/promises';
import path from 'node:path';

const groups = ['workspace', 'history', 'conversations', 'diagnostics', 'backups', 'browser', 'browserCache', 'runtime'] as const;
type Group = typeof groups[number];
export type StorageRoots = { workspace: string; runtime: string; browser: string };

export function newInventory() {
  return {
    bytes: Object.fromEntries(groups.map(key => [key, 0])) as Record<Group, number>,
    files: 0, skipped: 0, shared: 0, available: null as number | null, total: null as number | null,
    oldestHistory: null as number | null, finishedAt: null as number | null,
  };
}

function category(group: Group, relative: string): Group {
  const [first, second, third] = relative.split(path.sep);
  if (group === 'browser') {
    if (['ShaderCache', 'GrShaderCache', 'GraphiteDawnCache'].includes(second) ||
        (second === 'Default' && ['Cache', 'GPUCache', 'Code Cache', 'DawnGraphiteCache'].includes(third))) return 'browserCache';
    return group;
  }
  if (group === 'workspace' && first !== '.prometheus') return first === 'audit' ? 'diagnostics' : group;
  const name = first === '.prometheus' ? second : first;
  if (name === 'history') return 'history';
  if (['sessions', 'chats', 'memory', 'conversations'].includes(name)) return 'conversations';
  if (['logs', 'processes', 'tool-observations', 'audit', 'prompt-manifests'].includes(name)) return 'diagnostics';
  if (['backups', 'migration-backups', 'storage-migration'].includes(name)) return 'backups';
  return 'runtime';
}

// Metadata only. Bound open handles and memory even on a history tree with
// hundreds of thousands of children. Never accept roots from a request.
export async function scanInventory(roots: StorageRoots, result: ReturnType<typeof newInventory>, signal: AbortSignal) {
  const shared = new Set<string>();
  const paths = new Map<string, Group>();
  for (const [key, value] of Object.entries(roots)) {
    if (!path.isAbsolute(value) || paths.has(path.resolve(value))) { result.skipped++; continue; }
    paths.set(path.resolve(value), key as Group);
  }
  const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  const boundaries = new Set(Array.from(paths.keys(), normalize));
  try {
    const volume = await fs.statfs(roots.workspace);
    result.available = volume.bavail * volume.bsize;
    result.total = volume.blocks * volume.bsize;
  } catch { result.skipped++; }
  for (const [root, group] of paths) {
    if (signal.aborted) return;
    if (root === path.parse(root).root) { result.skipped++; continue; }
    let device: bigint;
    try {
      if (normalize(await fs.realpath(root)) !== normalize(root)) { result.skipped++; continue; }
      device = (await fs.lstat(root, { bigint: true })).dev;
    } catch (err: any) { if (err.code !== 'ENOENT' || group !== 'browser') result.skipped++; continue; }
    async function visit(dir: string, depth: number): Promise<void> {
      if (depth > 48) { result.skipped++; return; }
      try {
        const entries = await fs.opendir(dir, { bufferSize: 64 });
        for await (const entry of entries) {
          if (signal.aborted) return;
          const file = path.join(dir, entry.name);
          if (boundaries.has(normalize(file))) continue;
          try {
            if (entry.isSymbolicLink()) { result.skipped++; continue; }
            const info = await fs.lstat(file, { bigint: true });
            if (info.dev !== device || info.isSymbolicLink()) { result.skipped++; continue; }
            if (info.isDirectory()) { await visit(file, depth + 1); continue; }
            if (!info.isFile()) { result.skipped++; continue; }
            if (info.nlink > 1n) {
              const id = `${device}:${info.ino}`;
              if (shared.has(id)) { result.shared++; continue; }
              shared.add(id);
            }
            const key = category(group, path.relative(root, file));
            result.bytes[key] += Number(info.size);
            if (key === 'history') result.oldestHistory = Math.min(result.oldestHistory ?? Infinity, Number(info.mtimeMs));
            result.files++;
          } catch { result.skipped++; }
        }
      } catch { result.skipped++; }
    }
    await visit(root, 0);
  }
  if (!signal.aborted) result.finishedAt = Date.now();
}
