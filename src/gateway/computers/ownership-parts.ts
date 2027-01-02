import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveConfinedStoragePath } from '../storage/storage-paths';
import { inventoryDigest, type Handoff, type Inventory } from './ownership';
import type { Bundle } from './ownership-storage';

export const maxBytes = 128 * 1024 * 1024;
const size = 512 * 1024;
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
// Only numeric slots cross the wire. A slot cannot name a file on either gateway.
export function parts(root: string, plan: Handoff) {
  const dir = resolveConfinedStoragePath(root, `ownership/parts/${plan.id}`);
  const slot = (name: string) => resolveConfinedStoragePath(dir, name);
  function put(name: string, bytes: Buffer) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = slot(name);
    if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes)) return;
    const temp = slot(`${randomUUID()}.tmp`);
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  }
  function validate(manifest: Inventory) {
    if (!Array.isArray(manifest) || manifest.length > 12000 || inventoryDigest(manifest) !== plan.digest) throw Error('Invalid inventory');
    const bytes = manifest.reduce((n, f) => n + f.bytes, 0);
    if (bytes > maxBytes || manifest.some(f => f.key.length > 512)) throw Error('Transfer too large');
    return bytes;
  }
  function metadata() {
    const { manifest, hashes } = JSON.parse(fs.readFileSync(slot('index.json'), 'utf8'));
    const bytes = validate(manifest);
    if (!Array.isArray(hashes) || hashes.length !== Math.ceil(bytes / size) || hashes.some(h => !/^[a-f0-9]{64}$/.test(h))) throw Error('Invalid parts');
    return { manifest: manifest as Inventory, hashes: hashes as string[], bytes };
  }
  function part(index: number, data?: string) {
    const { hashes, bytes } = metadata();
    if (!Number.isInteger(index) || index < 0 || index >= hashes.length) throw Error('Invalid slot');
    const name = `${index}.bin`;
    const block = data === undefined ? fs.readFileSync(slot(name)) : Buffer.from(data, 'base64');
    if (block.length !== Math.min(size, bytes - size * index) || hash(block) !== hashes[index]) throw Error('Corrupt part');
    if (data !== undefined) put(name, block);
    return block;
  }
  return {
    pack(manifest: Inventory, bundle: Bundle) {
      validate(manifest);
      const chunks: string[] = [];
      let block = Buffer.allocUnsafe(size), offset = 0;
      function flush() {
        const data = block.subarray(0, offset);
        put(`${chunks.length}.bin`, data); chunks.push(hash(data)); offset = 0;
      }
      for (const f of manifest) {
        const data = bundle.get(f.key)!;
        for (let i = 0; i < data.length;) {
          const n = data.copy(block, offset, i); i += n; offset += n;
          if (offset === size) flush();
        }
      }
      if (offset) flush();
      const info = { manifest, hashes: chunks };
      put('index.json', Buffer.from(JSON.stringify(info)));
      return info;
    },
    receive(manifest: Inventory, hashes: string[]) {
      const bytes = validate(manifest);
      if (!Array.isArray(hashes) || hashes.length !== Math.ceil(bytes / size) || hashes.some(h => typeof h !== 'string' || !/^[a-f0-9]{64}$/.test(h))) throw Error('Invalid parts');
      put('index.json', Buffer.from(JSON.stringify({ manifest, hashes })));
      return hashes.flatMap((expected, i) => {
        const file = slot(`${i}.bin`);
        return fs.existsSync(file) && hash(fs.readFileSync(file)) === expected ? [] : [i];
      });
    },
    part,
    unpack() {
      const { manifest } = metadata();
      const bundle: Bundle = new Map();
      let block: Buffer = Buffer.alloc(0), offset = 0, index = 0;
      for (const f of manifest) {
        const data = Buffer.allocUnsafe(f.bytes);
        for (let i = 0; i < data.length;) {
          if (offset === block.length) { block = part(index++); offset = 0; }
          const n = block.copy(data, i, offset); offset += n; i += n;
        }
        if (hash(data) !== f.sha256) throw Error('Corrupt record');
        bundle.set(f.key, data);
      }
      return bundle;
    },
    clear() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
