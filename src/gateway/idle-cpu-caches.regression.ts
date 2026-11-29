// Nov 28 2026 live CPU profile: the gateway thread was busy 28% of a quiet minute re-reading
// the same files. These checks pin each cache to "same answer, no re-read of unchanged files".
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-cpu-caches-'));
const realReadFileSync = fs.readFileSync;
const realNow = Date.now;
let reads: string[] = [];
(fs as any).readFileSync = (...args: any[]) => { reads.push(String(args[0])); return (realReadFileSync as any)(...args); };
const readsUnder = (dir: string) => reads.filter((file) => path.resolve(file).startsWith(path.resolve(dir))).length;

async function usageWindowTotals() {
  const idx = await import('../providers/model-usage-index');
  const file = path.join(root, 'model-usage.jsonl');
  const now = realNow();
  const month = new Date(now); month.setDate(1); month.setHours(0, 0, 0, 0);
  const cutoff = month.getTime();
  const row = (at: number, accountId: string, totalTokens: number) => JSON.stringify({ timestamp: new Date(at).toISOString(), provider: 'p', accountId, sessionId: 's', totalTokens }) + '\n';
  // A row appended late with an earlier timestamp still counts in its own slot.
  fs.writeFileSync(file, row(cutoff - 86_400_000, 'a', 1000) + row(cutoff + 1, 'a', 5) + row(now, 'b', 7) + row(cutoff + 2, 'a', 3) + row(cutoff - 1, 'a', 900));
  const scan = async (since: number) => {
    const sums = new Map<string, number[]>();
    await idx.scanRecentUsage(file, since - 40 * 86_400_000, (e: any) => {
      if (!(Date.parse(e.timestamp) >= since)) return;
      const s = sums.get(e.accountId) || [0, 0]; s[0] += e.totalTokens; s[1] += 1; sums.set(e.accountId, s);
    });
    return [...sums].map(([accountId, [tokens, calls]]) => [accountId, tokens, calls]).sort();
  };
  const indexed = await idx.readIndexedUsageTotalsSince(file, cutoff, now);
  assert.ok(indexed, 'aligned month cutoff is answered from the index');
  assert.deepEqual(indexed!.map((t) => [t.accountId, t.totalTokens, t.calls]).sort(), await scan(cutoff), 'index sums equal a full scan');
  assert.equal(await idx.readIndexedUsageTotalsSince(file, cutoff + 1, now), null, 'unaligned cutoff falls back to the scan');
  assert.equal(await idx.readIndexedUsageTotalsSince(file, now - 90 * 86_400_000 - ((now - 90 * 86_400_000) % idx.USAGE_SLOT_MS), now), null, 'cutoff older than slot retention falls back');
  // Appending parses only the new bytes and the sum moves.
  const parse = JSON.parse; let parsed = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { parsed++; return parse(...args); }) as typeof JSON.parse;
  try {
    fs.appendFileSync(file, row(now, 'b', 10));
    const next = await idx.readIndexedUsageTotalsSince(file, cutoff, now);
    assert.deepEqual(next!.find((t) => t.accountId === 'b')?.totalTokens, 17);
  } finally { JSON.parse = parse; }
  assert.ok(parsed <= 1, `an append re-parses only the new row (${parsed})`);
  console.log('PASS usage window totals: index == scan, fallbacks, incremental append');
}

async function brainCapsules() {
  const brain = await import('./brain/brain-continuity');
  const dir = path.join(root, 'ws', 'Brain', 'context-capsules', '2026-11-28');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date(realNow());
  const capsule = (id: string, summary: string) => ({
    id, threadKey: id, kind: 'active_work', priority: 'high', status: 'in_progress', createdAt: new Date(realNow() - 1000).toISOString(),
    expiresAt: new Date(realNow() + 86_400_000).toISOString(), summary, facts: [], nextUsefulAction: 'next', relevance: { projects: [], triggers: [], surfaces: [] },
    evidence: [], lastValidatedAt: new Date(realNow()).toISOString(), verificationRequired: false,
  });
  const first = path.join(dir, '01-capsules.json');
  fs.writeFileSync(first, JSON.stringify([capsule('alpha', 'alpha summary')]));
  const ws = path.join(root, 'ws');
  assert.deepEqual(brain.loadActiveBrainThoughtCapsules(ws, now).map((c) => c.id), ['alpha']);
  reads = [];
  for (let i = 0; i < 5; i++) brain.loadActiveBrainThoughtCapsules(ws, now);
  assert.equal(readsUnder(dir), 0, 'repeat calls do not re-read unchanged capsule files');
  fs.writeFileSync(path.join(dir, '02-capsules.json'), JSON.stringify([capsule('beta', 'beta summary')]));
  assert.deepEqual(brain.loadActiveBrainThoughtCapsules(ws, now).map((c) => c.id).sort(), ['alpha', 'beta'], 'a new file shows up at once (folder mtime)');
  assert.equal(readsUnder(dir), 1, 'only the new file is read');
  // In-place rewrite (same folder entries, no folder mtime change): seen on the very next call.
  fs.writeFileSync(first, JSON.stringify([capsule('alpha', 'alpha rewritten, longer')]));
  reads = [];
  assert.equal(brain.loadActiveBrainThoughtCapsules(ws, now).find((c) => c.id === 'alpha')?.summary, 'alpha rewritten, longer', 'an in-place rewrite is never stale');
  assert.equal(readsUnder(dir), 1, 'only the rewritten file is read');
  // Same-size rewrite is still noticed (mtime moves).
  const sameSize = JSON.stringify([capsule('alpha', 'alpha rewritten, LONGER')]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.writeFileSync(first, sameSize);
  assert.equal(brain.loadActiveBrainThoughtCapsules(ws, now).find((c) => c.id === 'alpha')?.summary, 'alpha rewritten, LONGER');
  fs.rmSync(path.join(dir, '02-capsules.json'));
  assert.deepEqual(brain.loadActiveBrainThoughtCapsules(ws, now).map((c) => c.id), ['alpha'], 'a removed file disappears at once');
  console.log('PASS brain capsules: cached, new/removed files immediate, rewrites revalidated');
}

async function receipts() {
  const receipt = await import('../runtime/context-receipt');
  const dir = path.join(root, 'rc', 'audit', 'context-receipts');
  fs.mkdirSync(dir, { recursive: true });
  const id = (n: number) => `rpm_${1700000000000 + n}_aaaaaaaaaaaaaaaa_bbbbbb`;
  const put = (n: number, sessionId: string, gatewayTurnId: string) => fs.writeFileSync(path.join(dir, `${id(n)}.json`), JSON.stringify({ version: 1, manifestId: id(n), timestamp: new Date().toISOString(), sessionId, gatewayTurnId, sections: [] }));
  for (let n = 0; n < 50; n++) put(n, 'other', `t${n}`);
  put(50, 'me', 'turn-1');
  const rc = path.join(root, 'rc');
  assert.equal(receipt.recordContextReceiptOutcome({ sessionId: 'me', gatewayTurnId: 'turn-1', status: 'completed', response: 'ok' }, rc).joined, 1);
  put(51, 'me', 'turn-2');
  reads = [];
  assert.equal(receipt.recordContextReceiptOutcome({ sessionId: 'me', gatewayTurnId: 'turn-2', status: 'completed', response: 'ok' }, rc).joined, 1);
  const receiptReads = reads.filter((file) => file.startsWith(dir) && !file.endsWith('settings.json'));
  assert.ok(receiptReads.length <= 3, `second turn reads only new/joined receipts, not all 52 (${receiptReads.length})`);
  // Same file name rewritten with a different turn (disk-only fixture) is noticed via mtime/size.
  put(0, 'me', 'turn-3');
  assert.equal(receipt.recordContextReceiptOutcome({ sessionId: 'me', gatewayTurnId: 'turn-3', status: 'completed', response: 'ok' }, rc).joined, 1);
  console.log('PASS context receipts: turn-end join re-reads only changed files');
}

async function plannedRuns() {
  const { PlannedChatRunStore } = await import('./tasks/planned-chat-runs');
  const dir = path.join(root, 'planned');
  fs.mkdirSync(dir, { recursive: true });
  const write = (runtimeId: string, title: string) => fs.writeFileSync(path.join(dir, `${crypto.createHash('sha256').update(runtimeId).digest('hex')}.json`), JSON.stringify({
    id: `chat-plan:${runtimeId}`, sourceKind: 'planned_chat', runtimeId, ownerPid: 0, sessionId: `s-${runtimeId}`, title, status: 'completed', createdAt: 1, updatedAt: 2,
    runtimeProgress: { source: 'declared', activeIndex: 0, updatedAt: 2, items: [{ text: 'a', status: 'done' }, { text: 'b', status: 'done' }] },
  }));
  for (let n = 0; n < 40; n++) write(`r${n}`, `run ${n}`);
  const store = new PlannedChatRunStore(dir, 1, () => false);
  assert.equal(store.list(new Set()).length, 40);
  write('r7', 'renamed run 7, longer title');
  reads = [];
  Date.now = () => realNow() + 11_000; // past the rows cache max age
  try {
    const rows = store.list(new Set());
    assert.equal(rows.find((r: any) => r.runtimeId === 'r7')?.title, 'renamed run 7, longer title');
  } finally { Date.now = realNow; }
  assert.equal(readsUnder(dir), 1, 'only the changed record is read again');
  console.log('PASS planned chat runs: expired cache re-reads only changed records');
}

async function secretGuard() {
  const { containsRecognizableSecret, payloadContainsRecognizableSecret } = await import('../security/secret-format-guard');
  const hits = ['sk-ant-' + 'a'.repeat(20), 'sk-' + 'A'.repeat(24), 'ghp_' + 'b'.repeat(32), 'github_pat_' + 'c'.repeat(42), 'xai-' + 'd'.repeat(32), 'AIza' + 'e'.repeat(35), 'xoxb-' + 'f'.repeat(12), 'vercel_pat_' + 'g'.repeat(22)];
  for (const secret of hits) {
    assert.equal(containsRecognizableSecret(`note ${secret} end`), true, secret.slice(0, 8));
    assert.equal(containsRecognizableSecret(`note ${secret} end`), true, 'stateless on repeat');
  }
  for (const miss of ['sk-short', 'ghp_short', 'high right sight', 'xai-abc', 'my-sk-' + 'a'.repeat(10)]) assert.equal(containsRecognizableSecret(miss), false, miss);
  assert.equal(payloadContainsRecognizableSecret({ history: [{ content: 'fine' }, { content: hits[2] }] }), true);
  const big = { history: Array.from({ length: 400 }, (_, i) => ({ role: 'assistant', content: 'x'.repeat(4000) + i })) };
  const start = performance.now();
  assert.equal(payloadContainsRecognizableSecret(big), false);
  console.log(`PASS secret guard: same answers, 1.6 MB payload in ${Math.round(performance.now() - start)} ms`);
}

async function commentary() {
  const { buildDurableCommentaryContext } = await import('./context/commentary-context');
  const message: any = { role: 'assistant', content: 'done', liveTraceEntries: [{ type: 'tool', action: 'read', text: 'read file a' }, { type: 'result', action: 'read', text: 'ok' }] };
  const first = buildDurableCommentaryContext(message);
  assert.ok(first.includes('read file a'));
  const replace = String.prototype.replace; let rebuilt = 0;
  String.prototype.replace = function (this: string, ...args: any[]) { rebuilt++; return (replace as any).apply(this, args); } as any;
  let again: string;
  try { again = buildDurableCommentaryContext(message); } finally { String.prototype.replace = replace; }
  assert.equal(again, first, 'memoized result is identical');
  assert.equal(rebuilt, 0, 'an unchanged stored message is not rebuilt');
  message.liveTraceEntries.push({ type: 'result', action: 'grep', text: 'found 3' });
  assert.ok(buildDurableCommentaryContext(message).includes('found 3'), 'appended entry invalidates');
  message.liveTraceEntries[message.liveTraceEntries.length - 1].text = 'found 3 matches in 2 files';
  assert.ok(buildDurableCommentaryContext(message).includes('found 3 matches in 2 files'), 'in-place edit of the last entry invalidates');
  message.visibleReasoningSummary = 'summary now';
  assert.ok(buildDurableCommentaryContext(message).includes('summary now'), 'changed summary invalidates');
  assert.notEqual(buildDurableCommentaryContext(message, 400), undefined, 'other limit computed separately');
  console.log('PASS durable commentary: memoized per message, invalidated by any input change');
}

(async () => {
  try {
    await usageWindowTotals();
    await brainCapsules();
    await receipts();
    await plannedRuns();
    await secretGuard();
    await commentary();
    console.log('PASS idle-cpu caches');
  } finally {
    (fs as any).readFileSync = realReadFileSync;
    Date.now = realNow;
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exit(1); });
