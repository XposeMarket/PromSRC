import fs from 'node:fs';

// Redaction rules are compiled into the store module. Proof never crosses
// a module lifetime or a process boundary, and is never read from disk.
export function registryGeneration(file: string): string | undefined {
  try {
    const s = fs.statSync(file, { bigint: true });
    if (!s.isFile() || !s.ino || !s.mtimeNs || !s.ctimeNs) return undefined;
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (e: any) { return e?.code === 'ENOENT' ? 'missing' : undefined; }
}

// Rename can change ctime. Verify that the destination is our own temp
// file before advancing proof, not a replacement published by another writer.
export function publishedGeneration(temp: string | undefined, file: string): string | undefined {
  if (!temp || temp === 'missing') return undefined;
  const current = registryGeneration(file);
  return current && current.slice(0, current.lastIndexOf(':')) === temp.slice(0, temp.lastIndexOf(':')) ? current : undefined;
}
