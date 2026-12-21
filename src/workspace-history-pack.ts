import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { WorkspaceSnapshotRecord } from './workspace-history';

// This release only stages. Never unlink originals: older installations need content at its old path.
const legacy = /^snap_[0-9TZ-]+_terminal_baseline_[0-9a-f]{10}$/;
const limit = 512 * 1024;
function checked(root: string, file: string, max: number) {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('Invalid history path');
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const item = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!item) return undefined;
    if (item.isSymbolicLink() || (current !== file && !item.isDirectory())) throw Error('Unsafe history path');
    if (current === file) {
      if (!item.isFile() || item.nlink !== 1 || item.size > max) throw Error('Unsafe history file');
      return item;
    }
  }
}
function locations(workspace: string, m: WorkspaceSnapshotRecord) {
  const root = path.resolve(m.workspacePath);
  if (path.relative(path.resolve(workspace), root)) throw Error('Wrong workspace');
  const history = path.join(root, '.prometheus', 'history');
  const dir = path.join(history, 'snapshots', m.id);
  const relative = path.relative(root, m.targetPath);
  if (!legacy.test(m.id) || m.operation !== 'terminal_baseline' || !path.isAbsolute(m.workspacePath) ||
      !relative || relative.startsWith('..') || path.isAbsolute(relative) || /^\.prometheus([\\/]|$)/i.test(relative) ||
      m.manifestPath !== path.join(dir, 'manifest.json') || m.contentPath !== path.join(dir, 'content') ||
      m.kind !== 'file' || !m.existed || m.capped || !m.sha256 || !/^[a-f0-9]{64}$/.test(m.sha256) ||
      !Number.isSafeInteger(m.sizeBytes) || m.sizeBytes < 0 || m.sizeBytes > limit) throw Error('Ineligible snapshot');
  return { root, content: m.contentPath, blob: path.join(history, 'file-pack-v1', m.sha256) };
}
function verify(root: string, file: string, m: WorkspaceSnapshotRecord) {
  const stat = checked(root, file, limit);
  if (!stat || stat.size !== m.sizeBytes || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== m.sha256)
    throw Error('Missing or damaged history payload');
  return stat;
}

/** A missing legacy payload may be served only from a verified same-workspace copy. */
export function snapshotPayload(workspace: string, m: WorkspaceSnapshotRecord): string {
  if (!m.contentPath) throw Error('Missing snapshot path');
  if (m.kind !== 'file' || !legacy.test(m.id) || m.sizeBytes > limit || m.capped || !m.existed ||
      path.basename(m.contentPath) !== 'content' || path.basename(path.dirname(m.contentPath)) !== m.id) return m.contentPath;
  const { root, blob, content } = locations(workspace, m);
  const file = checked(root, content, limit) ? content : blob;
  verify(root, file, m);
  return file;
}

/** Offline maintenance only. Existing destinations are verified, never replaced. Repeating a stopped pass is safe. */
export async function stageHistory(workspace: string, action: 'stage' | 'rehydrate', signal?: AbortSignal) {
  const root = path.resolve(workspace);
  const dir = path.join(root, '.prometheus', 'history', 'snapshots');
  checked(root, path.join(dir, 'probe'), 0);
  const counts = { copied: 0, reused: 0, protected: 0, failed: 0, stopped: false };
  for await (const entry of await fs.promises.opendir(dir)) {
    if (signal?.aborted) { counts.stopped = true; break; }
    if (!entry.isDirectory() || !legacy.test(entry.name)) { counts.protected++; continue; }
    try {
      const manifest = path.join(dir, entry.name, 'manifest.json');
      if (!checked(root, manifest, 65536)) throw Error('Missing manifest');
      const m: WorkspaceSnapshotRecord = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (m.id !== entry.name) throw Error('Wrong snapshot ID');
      if (m.kind !== 'file' || m.capped || m.sizeBytes > limit) { counts.protected++; continue; }
      const { content, blob } = locations(root, m);
      const [from, to] = action === 'stage' ? [content, blob] : [blob, content];
      const existing = checked(root, to, limit);
      if (existing) {
        verify(root, to, m);
        if (action === 'stage' && (verify(root, from, m).mode & 0o777) !== (existing.mode & 0o777)) throw Error('Mode mismatch');
        counts.reused++;
        continue;
      }
      verify(root, from, m);
      const volume = fs.statfsSync(dir);
      if (volume.bavail * volume.bsize < 1024 ** 3 + m.sizeBytes) { counts.stopped = true; break; }
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      // Publish an independent, verified copy without ever replacing a concurrent writer.
      const temp = fs.mkdtempSync(path.join(path.dirname(to), '.packing-'));
      const copy = path.join(temp, 'payload');
      try {
        fs.copyFileSync(from, copy, fs.constants.COPYFILE_EXCL);
        verify(root, copy, m);
        fs.linkSync(copy, to);
      } finally {
        fs.rmSync(copy, { force: true });
        fs.rmdirSync(temp);
      }
      verify(root, to, m);
      counts.copied++;
    } catch (error) {
      counts.failed++;
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') { counts.stopped = true; break; }
    }
  }
  return counts;
}
