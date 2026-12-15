import fs from 'node:fs';
import { digest } from './journal';
export interface Cursor {
  generation: string;
  offset: number;
  gap: boolean;
}
interface Reference {
  offset: number;
  length: number;
  skills: string[];
  origin: 'unknown';
  version: string;
}
// A legacy partition is never a human label. Caller must separately authorize a scan.
// Byte offsets, not line counts, are the durable checkpoint; discard the prior
// generation on any modification, including same-size replacement or truncation.
export function scanPartition(file: string, previous?: Cursor, maxBytes = 65536) {
  const refs: Reference[] = [];
  const cursor: Cursor = { generation: '', offset: 0, gap: false };
  const generation = (s: fs.Stats) => digest([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) throw Error('not a partition');
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    cursor.generation = generation(stat);
    if (previous) {
      if (
        previous.generation !== cursor.generation ||
        !Number.isSafeInteger(previous.offset) ||
        previous.offset < 0 ||
        previous.offset > stat.size
      )
        cursor.gap = true;
      else Object.assign(cursor, previous);
    }
    const buffer = Buffer.alloc(Math.min(stat.size - cursor.offset, Math.max(256, Math.min(65536, maxBytes))));
    const n = fs.readSync(fd, buffer, 0, buffer.length, cursor.offset);
    let pos = 0;
    while (pos < n) {
      const end = buffer.indexOf(10, pos);
      if (end === -1 || end >= n) {
        if (!pos || cursor.offset + n - pos === stat.size) {
          cursor.gap = true;
          cursor.offset += n - pos;
        }
        break;
      }
      try {
        const raw = buffer.toString('utf8', pos, end),
          r = JSON.parse(raw);
        if (!r.turnId || !Array.isArray(r.offered) || !Array.isArray(r.read) || !/^\w{64}$/.test(r.requestHash))
          throw Error('invalid');
        const skills = [...new Set<string>([...r.read, ...r.offered.map((o: any) => o.id)])];
        if (skills.some((id) => typeof id !== 'string' || !/^[-\w.]{1,128}$/.test(id))) throw Error('invalid');
        refs.push({
          offset: cursor.offset,
          length: end - pos,
          skills,
          origin: 'unknown',
          version: digest([file, raw]),
        });
      } catch {
        cursor.gap = true;
      }
      cursor.offset += end - pos + 1;
      pos = end + 1;
    }
    if (generation(fs.statSync(file)) !== cursor.generation) cursor.gap = true;
    return { refs, cursor, complete: !cursor.gap && cursor.offset === stat.size };
  } catch {
    cursor.gap = true;
    return { refs: [], cursor, complete: false };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
