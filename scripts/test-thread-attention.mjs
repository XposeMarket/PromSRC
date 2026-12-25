// Regression: thread attention model (desktop sidebar) + server snooze wake rule.
// Run: node scripts/test-thread-attention.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(pathToFileURL(path.join(root, 'web-ui/src/features/chat/thread-attention.js')).href);
const {
  classifyAttention, groupAttention, pickNextAttention, isEmptyNewChat, returnedAgo,
  attentionCountLabel, registerUndo, runLastUndo, hasPendingUndo, resetAttentionClock, FINISH_GRACE_MS,
} = mod;

const T = 1_800_000_000_000;

// 1. Classification + reasons.
resetAttentionClock();
assert.equal(classifyAttention({ id: 'a', needsYou: true, attentionReason: 'approval', attentionAt: T }, { now: T }).reason, 'approval');
assert.equal(classifyAttention({ id: 'b', needsYou: true, attentionReason: 'weird' }, { now: T }).reason, 'question', 'unknown reason falls back to question');
assert.equal(classifyAttention({ id: 'c', unread: true, lastMessageAt: T }, { now: T }).state, 'ready');
assert.equal(classifyAttention({ id: 'd', snoozed: true, needsYou: true }, { now: T }).state, 'snoozed', 'server-decided snooze wins');
assert.equal(classifyAttention({ id: 'e' }, { now: T }).state, 'idle');

// 2. Two-second finish grace: a run that just stopped still reads as working; needs-you skips it.
resetAttentionClock();
classifyAttention({ id: 'w' }, { working: true, now: T });
const justStopped = classifyAttention({ id: 'w', unread: true }, { working: false, now: T + 500 });
assert.equal(justStopped.state, 'working');
assert.ok(justStopped.graceRemainingMs > 0 && justStopped.graceRemainingMs <= FINISH_GRACE_MS);
assert.equal(classifyAttention({ id: 'w', unread: true }, { working: false, now: T + FINISH_GRACE_MS + 1 }).state, 'ready');
classifyAttention({ id: 'q' }, { working: true, now: T });
assert.equal(classifyAttention({ id: 'q', needsYou: true }, { working: false, now: T + 100 }).state, 'needs', 'questions skip the grace');

// 3. Grouping order: needs/ready newest return first; working keeps start order (no jumping).
resetAttentionClock();
const sessions = [
  { id: 'n1', needsYou: true, attentionAt: T - 5000 },
  { id: 'n2', needsYou: true, attentionAt: T - 1000 },
  { id: 'r1', unread: true, lastMessageAt: T - 3000 },
  { id: 'w1' }, { id: 'w2' },
  { id: 'i1' },
];
classifyAttention({ id: 'w2' }, { working: true, now: T - 9000 });
classifyAttention({ id: 'w1' }, { working: true, now: T - 2000 });
const g = groupAttention(sessions, { isWorking: (s) => s.id.startsWith('w'), now: T });
assert.deepEqual(g.needs.map((e) => e.session.id), ['n2', 'n1']);
assert.deepEqual(g.ready.map((e) => e.session.id), ['r1']);
assert.deepEqual(g.working.map((e) => e.session.id), ['w2', 'w1']);
assert.equal(attentionCountLabel('needs', g.needs.length), '2 need you');
assert.equal(attentionCountLabel('needs', 1), '1 needs you');
assert.equal(attentionCountLabel('ready', g.ready.length), '1 unread');
assert.equal(attentionCountLabel('working', 1), '1 working');

// 4. Next: needs before ready, skipping the open chat.
assert.equal(pickNextAttention(sessions, 'n2', { isWorking: (s) => s.id.startsWith('w'), now: T }).id, 'n1');
assert.equal(pickNextAttention([{ id: 'r', unread: true }], 'r'), null);

// 5. Empty "New chat" rows.
assert.equal(isEmptyNewChat({ id: 'x', title: 'New chat', messageCount: 0 }), true);
assert.equal(isEmptyNewChat({ id: 'x', title: 'New chat', messageCount: 0 }, 'x'), false, 'the open chat stays');
assert.equal(isEmptyNewChat({ id: 'x', title: 'New chat', messageCount: 2 }), false);
assert.equal(isEmptyNewChat({ id: 'x', title: 'New chat', pinnedAt: T }), false);
assert.equal(returnedAgo(T - 6 * 60_000, T), 'back 6m');

// 5b. The server snapshot recovers missed replies as well as remote reads.
const readSess = { id: 's', unread: true, ...mod.attentionFieldsFromServer({ mobileLastReadAt: T, lastAssistantAt: T - 1 }) };
mod.applySharedReadState(readSess, 'other');
assert.equal(readSess.unread, false, 'read on another device clears unread');
const newerReply = { id: 's2', unread: false, ...mod.attentionFieldsFromServer({ mobileLastReadAt: T - 5, lastAssistantAt: T }) };
mod.applySharedReadState(newerReply, 'other');
assert.equal(newerReply.unread, true, 'a desktop that missed the event sees the newer reply');

// 6. Undo registry.
let undone = 0;
registerUndo('x', () => { undone += 1; }, { now: T, ttlMs: 1000 });
assert.equal(hasPendingUndo(T + 10), true);
assert.equal(await runLastUndo(T + 10), true);
assert.equal(undone, 1);
assert.equal(await runLastUndo(T + 20), false, 'undo runs once');
registerUndo('y', () => { undone += 1; }, { now: T, ttlMs: 1000 });
assert.equal(await runLastUndo(T + 5000), false, 'expired undo does nothing');

// 7. Server wake rule + routes (source contract; the gateway module needs a full runtime to import).
const routes = fs.readFileSync(path.join(root, 'src/gateway/routes/chat/sessions.ts'), 'utf8');
// session-snooze.ts is dependency-free TypeScript; strip types and evaluate it.
const snoozeSrc = fs.readFileSync(path.join(root, 'src/gateway/session-snooze.ts'), 'utf8');
const ts = await import('typescript');
const js = ts.default.transpileModule(snoozeSrc, { compilerOptions: { module: ts.default.ModuleKind.CommonJS } }).outputText;
const cjs = { exports: {} };
// eslint-disable-next-line no-new-func
new Function('module', 'exports', js)(cjs, cjs.exports);
const { isSnoozeInForce } = cjs.exports;
const snooze = { at: T, until: null, ackKey: 'q:1' };
assert.equal(isSnoozeInForce(snooze, { reason: 'question', key: 'q:1' }, T), true, 'the same question does not wake it');
assert.equal(isSnoozeInForce(snooze, { reason: 'question', key: 'q:2' }, T), false, 'a new question wakes it');
assert.equal(isSnoozeInForce(snooze, { reason: 'failed', key: 'f:9' }, T), false, 'a failure wakes it');
assert.equal(isSnoozeInForce(snooze, undefined, T), true, 'a finished run alone does not wake it');
assert.equal(isSnoozeInForce({ at: T, until: T + 10 }, undefined, T + 20), false, 'timed snooze expires');
for (const route of ['/snooze', '/unsnooze', '/read']) assert.ok(routes.includes(`router.post('/api/sessions/:id${route}'`), `route ${route}`);
const session = fs.readFileSync(path.join(root, 'src/gateway/session.ts'), 'utf8');
assert.ok(/msg\.role === 'user' && session\.snooze\) session\.snooze = undefined/.test(session), 'replying clears snooze');
assert.ok((session.match(/snooze: normalizeSessionSnooze\(/g) || []).length >= 4, 'snooze survives every load/summary path');

const slim = fs.readFileSync(path.join(root, 'src/gateway/routes/perf-projections.ts'), 'utf8');
for (const field of ['attentionReason', 'attentionAt', 'snoozed']) assert.ok((slim.match(new RegExp(field, 'g')) || []).length >= 2, `slim session list keeps ${field}`);

await import('./test-thread-attention-boundaries.mjs');
console.log('thread-attention: all checks passed');
