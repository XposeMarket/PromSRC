import crypto from 'node:crypto';
import fs from 'node:fs';

// Redaction rules are compiled into the store module. Proof never crosses
// a module lifetime or a process boundary, and is never read from disk.
//
// Generation format: dev:identity:size:mtimeNs:ctimeNs. The identity is the
// inode where the filesystem has one. Some network/virtual drives report
// inode 0; there the identity falls back to content evidence: the leading
// commitId every cooperating writer publishes, or for a file without one a
// hash of its bytes. A missing inode must not make the registry unwritable.
export const generationHooks = { stat: (file: string) => fs.statSync(file, { bigint: true }) };
export function registryGeneration(file: string): string | undefined {
  try {
    const s = generationHooks.stat(file);
    if (!s.isFile() || !s.mtimeNs || !s.ctimeNs) return undefined;
    const identity = s.ino ? String(s.ino) : contentEvidence(file);
    return `${s.dev}:${identity}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (e: any) { return e?.code === 'ENOENT' ? 'missing' : undefined; }
}

function contentEvidence(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(64);
    const count = fs.readSync(fd, head, 0, head.length, 0);
    const commit = /^\{"commitId":"([0-9a-f-]{36})"/.exec(head.toString('utf8', 0, count))?.[1];
    if (commit) return `c${commit}`;
  } finally { fs.closeSync(fd); }
  return `h${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
}

// Rename can change ctime. Verify that the destination is our own temp
// file before advancing proof, not a replacement published by another writer.
export function publishedGeneration(temp: string | undefined, file: string): string | undefined {
  if (!temp || temp === 'missing') return undefined;
  const current = registryGeneration(file);
  return current && current.slice(0, current.lastIndexOf(':')) === temp.slice(0, temp.lastIndexOf(':')) ? current : undefined;
}
