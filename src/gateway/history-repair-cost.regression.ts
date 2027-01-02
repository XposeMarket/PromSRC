import assert from 'node:assert/strict';
import { repairReappendedAssistantRows } from './history-reconciliation';

// Opening a chat compares every reply with every earlier one. It used to rewrite both full texts for each
// pair before looking at ids and times: about a second on a long chat, and once a two-minute freeze.
const HOUR = 60 * 60_000;
const start = 1_800_000_000_000;
const body = (n: number): string => `Reply number ${n}. ${`Some words   about step ${n}.\n`.repeat(400)}`;
const chat: any[] = [];
for (let i = 0; i < 150; i += 1) {
  chat.push({ role: 'user', content: `question ${i}`, timestamp: start + i * HOUR });
  chat.push({ role: 'assistant', content: body(i), timestamp: start + i * HOUR + 1_000 });
}
const total = chat.reduce((sum, row) => sum + row.content.length, 0);

const original = String.prototype.replace;
let read = 0;
String.prototype.replace = function (this: string, ...args: any[]) {
  read += this.length;
  return (original as any).apply(this, args);
} as any;
let same: any[];
try { same = repairReappendedAssistantRows(chat); } finally { String.prototype.replace = original; }
assert.deepEqual(same, chat, 'a healthy chat is left alone');
assert.ok(read < total * 5, `read ${Math.round(read / total)} times the chat's text to compare its replies`);

// What counts as the same reply has not changed.
const repair = (second: any): number => repairReappendedAssistantRows([
  { role: 'user', content: 'q1', timestamp: start },
  { role: 'assistant', content: body(1), timestamp: start + 1_000, clientRequestId: 'r1' },
  { role: 'user', content: 'q2', timestamp: start + 60_000 },
  { role: 'assistant', timestamp: start + 61_000, ...second },
]).length;
assert.equal(repair({ content: body(1) }), 3, 'an exact repeat is folded');
assert.equal(repair({ content: `\n  ${body(1).replace(/ {3}/g, ' ')}  ` }), 3, 'a repeat with other spacing is folded');
assert.equal(repair({ content: `${' '.repeat(500)}${body(1)}` }), 3, 'leading space does not hide a repeat');
assert.equal(repair({ content: `${body(1)} One more line.` }), 4, 'a longer reply with the same start is kept');
assert.equal(repair({ content: body(1), clientRequestId: 'r2' }), 4, 'another request is another reply');
assert.equal(repair({ content: body(1), timestamp: start + HOUR }), 4, 'the same words much later are another reply');
assert.equal(repair({ content: body(1), timestamp: 0 }), 3, 'a copy without a time is folded');
console.log('PASS repairing a chat reads its replies once, not once per pair');
