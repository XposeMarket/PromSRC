import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { retrieveMemoryAtoms } from './memory-atoms.js';
import { retrieveHybridMemoryAtoms } from './memory-atoms-hybrid.js';

// The message and project text were split into words again for every saved
// memory, on the gateway's main thread, each time the context meter refreshed.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-query-once-'));
const topics = ['garden watering', 'piano practice', 'bicycle repair', 'bread baking'];
const lines = Array.from({ length: 40 }, (_, i) => `- Note ${i}: ${topics[i % 4]} plan for week number${i} keeps the browser schedule steady.`);
fs.writeFileSync(path.join(root, 'MEMORY.md'), `# MEMORY.md\n\n## browser_schedule\n${lines.join('\n')}\n`);

const marker = 'zzprojecttext';
const original = String.prototype.toLowerCase;
let reads = 0;
async function main(): Promise<void> {
try {
  retrieveMemoryAtoms(root, 'warm the cache first');
  String.prototype.toLowerCase = function (this: string) {
    if (this.length > 1000 && String(this).includes(marker)) reads += 1;
    return original.call(this);
  };
  const result = retrieveMemoryAtoms(root, 'piano practice plan', { additionalContext: `${marker} browser schedule `.repeat(50) });
  String.prototype.toLowerCase = original;
  assert.equal(reads, 1, 'the project text is read once, not once per memory');
  assert.ok(result.direct.length > 0);
  assert.ok(result.direct.every((hit) => /piano practice/.test(hit.atom.rawText)), 'the matching memories still win');
  // Supporting text still helps: the entity and section matches raise the score.
  const plain = retrieveMemoryAtoms(root, 'piano practice plan');
  assert.ok(result.direct[0].score > plain.direct[0].score, 'project text still counts');

  // The other scorer builds the prompt. It read the whole message several times for every memory, and a
  // long pasted message froze the gateway for 12 seconds.
  const options = { embeddingProvider: null } as const;
  await retrieveHybridMemoryAtoms(root, 'warm the cache first', options);
  const question = `piano practice plan ${marker} ${'unrelated filler sentence '.repeat(60)}`;
  reads = 0;
  String.prototype.toLowerCase = function (this: string) {
    if (this.length > 1000 && String(this).includes(marker)) reads += 1;
    return original.call(this);
  };
  await retrieveHybridMemoryAtoms(root, question, options);
  String.prototype.toLowerCase = original;
  assert.ok(reads <= 2, `the message was read ${reads} times for 40 memories`);
  const hybrid = await retrieveHybridMemoryAtoms(root, 'piano practice plan', options);
  assert.ok(hybrid.direct.length > 0 && hybrid.direct.every((hit) => /piano practice/.test(hit.atom.rawText)), 'the matching memories still win');
  console.log('PASS memory lookup reads the question and project text once');
} finally {
  String.prototype.toLowerCase = original;
  fs.rmSync(root, { recursive: true, force: true });
}
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
