import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { scanPartition } from './coverage';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-'));
try {
  const file = path.join(dir, 'part.jsonl');
  const data =
    Array.from({ length: 120 }, (_, i) =>
      JSON.stringify({
        v: 2,
        turnId: 'event' + i,
        sessionId: 'chat',
        requestHash: 'a'.repeat(64),
        read: ['invoice'],
        offered: [],
        requestExcerpt: 'PRIVATE',
      }),
    ).join('\n') + '\n';
  fs.writeFileSync(file, data);
  let page = scanPartition(file, undefined, 1024);
  assert(!page.complete);
  let count = page.refs.length;
  for (let n = 0; n < 100 && !page.complete; n++) {
    page = scanPartition(file, page.cursor, 1024);
    count += page.refs.length;
  }
  assert(page.complete);
  assert.equal(count, 120);
  assert(!JSON.stringify(page).includes('PRIVATE'));
  assert.equal(page.refs[0].origin, 'unknown');
  assert(page.refs[0].skills.includes('invoice'));
  fs.appendFileSync(file, 'bad\n');
  assert(!scanPartition(file, page.cursor, 1024).complete);
  fs.writeFileSync(file, data.slice(0, 250));
  assert(scanPartition(file, page.cursor, 1024).cursor.gap);
  assert(!scanPartition(path.join(dir, 'missing')).complete);
  console.log('PASS bounded index resume, legacy unknown, corrupt/missing/replaced partitions');
} finally {
  fs.rmSync(dir, { force: true, recursive: true });
}
