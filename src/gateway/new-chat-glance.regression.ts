import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildNewChatGlance, readGlanceName, readGlanceUsage, resetGlanceUsageCacheForTests, GLANCE_RUNNING_FRESH_MS, GLANCE_USAGE_FRESH_MS } from './new-chat-glance';

const now = Date.UTC(2026, 10, 20, 2, 0, 0);

// Running: only fresh "running" rows count; stale leftovers and other statuses drop out; newest first, max 3.
const glance = buildNewChatGlance({
  now,
  tasks: [
    { id: 'a', status: 'running', title: 'Old run', lastProgressAt: now - 60_000 * 5, modelRef: { providerId: 'anthropic' } },
    { id: 'b', status: 'running', title: '  Newest\n run  ', lastProgressAt: now - 1_000, modelRef: { providerId: 'openai_codex' } },
    { id: 'stale', status: 'running', title: 'Wedged since last week', lastProgressAt: now - GLANCE_RUNNING_FRESH_MS - 1 },
    { id: 'q', status: 'queued', title: 'Queued', lastProgressAt: now },
    { id: 'c', status: 'running', title: 'Third', updatedAt: new Date(now - 60_000).toISOString() },
    { id: 'd', status: 'running', title: 'Fourth', startedAt: now - 120_000 },
  ],
  needsYou: [
    { kind: 'team_escalation', source: 'X Growth Engine', createdAt: new Date(now - 86_400_000 * 5).toISOString() },
    { kind: 'paused_agent_run', createdAt: new Date(now - 3_600_000).toISOString() },
  ],
  usage: [
    { provider: 'anthropic', account_id: 'other', windows: [{ used_percent: 10 }] },
    { provider: 'anthropic', account_id: 'default', windows: [{ used_percent: 3, reset_at: 'r5h' }, { used_percent: 84, reset_at: 'rweek' }] },
    { provider: 'openai_codex', label: 'OpenAI · ChatGPT / Codex', windows: [{ used_percent: 57 }] },
    { provider: 'xai', windows: [] },
    { provider: 'custom', label: 'Local · Box', windows: [{ used_percent: 'n/a' }] },
  ],
  name: 'Raul',
});
assert.deepEqual(glance.activeGoals, []);
const goals = ['active', 'paused', 'done', 'blocked', 'cleared', 'active'].map((status, i) => ({
  status, sessionId: `chat${i}`, current: i !== 5, goal: 'Build\nthis', privateState: 'not for the glance',
}));
assert.deepEqual(buildNewChatGlance({ tasks: [], needsYou: [], usage: [], goals }).activeGoals,
  [{ sessionId: 'chat0', title: 'Build this' }]);
assert.equal(glance.runningCount, 4);
assert.deepEqual(glance.running.map((r) => r.id), ['b', 'c', 'd']);
assert.equal(glance.running[0].title, 'Newest run');
assert.equal(glance.running[0].provider, 'openai_codex');
assert.equal(glance.needsYou.count, 2);
assert.equal(glance.needsYou.oldestAt, now - 86_400_000 * 5);
assert.equal(glance.needsYou.firstLabel, 'X Growth Engine');
assert.deepEqual(glance.usage, [
  { provider: 'anthropic', label: 'Claude', leftPercent: 16, resetAt: 'rweek' },
  { provider: 'openai_codex', label: 'ChatGPT', leftPercent: 43, resetAt: '' },
]);
assert.equal(glance.name, 'Raul');

// Quiet day: nothing running, nothing waiting, no usage rows.
const quiet = buildNewChatGlance({ tasks: [], needsYou: [], usage: [], now });
assert.equal(quiet.runningCount, 0);
assert.equal(quiet.needsYou.count, 0);
assert.equal(quiet.needsYou.oldestAt, 0);
assert.equal(quiet.needsYou.firstLabel, '');
assert.deepEqual(quiet.usage, []);
assert.equal(quiet.recentProject, null);

// Recent project: newest activity wins (project update or its newest chat); unnamed projects are skipped.
const withProjects = buildNewChatGlance({ tasks: [], needsYou: [], usage: [], now, projects: [
  { id: 'p1', name: 'Roblox Studio', updatedAt: now - 86_400_000, sessions: [{ updatedAt: now - 60_000 }] },
  { id: 'p2', name: '  Prometheus\n', updatedAt: now - 3_600_000, sessions: [] },
  { id: 'p3', name: '', updatedAt: now },
] });
assert.deepEqual(withProjects.recentProject, { id: 'p1', name: 'Roblox Studio' });

// Name: onboarding "Preferred name" wins; memory-tagged "Name" bullet works; missing file is ''.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glance-'));
try {
  assert.equal(readGlanceName(dir), '');
  fs.writeFileSync(path.join(dir, 'USER.md'), '# User\n- [m:hsmg9] Name: Raul\n');
  assert.equal(readGlanceName(dir), 'Raul');
  fs.writeFileSync(path.join(dir, 'USER.md'), '## identity\n- Name: Raul <!-- m:hsmg9 -->\n- **Preferred name:** Rafa\n');
  assert.equal(readGlanceName(dir), 'Rafa');
  fs.writeFileSync(path.join(dir, 'USER.md'), '- Username: nope\n- Platform: Windows\n');
  assert.equal(readGlanceName(dir), '');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Usage on the landing: never waits on the loader once anything is cached; stale -> one background refresh.
async function usageCases(): Promise<void> {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  resetGlanceUsageCacheForTests();
  let calls = 0;
  const rowsA = [{ provider: 'anthropic', windows: [{ used_percent: 10 }] }];
  const rowsB = [{ provider: 'anthropic', windows: [{ used_percent: 20 }] }];
  let next: any[] = rowsA;
  const loader = async () => { calls += 1; return next; };
  const t0 = Date.now();

  assert.deepEqual(await readGlanceUsage(loader, { now: t0 }), rowsA, 'first read waits for a fast loader');
  assert.equal(calls, 1);
  assert.deepEqual(await readGlanceUsage(loader, { now: t0 + 1_000 }), rowsA, 'fresh read is served from cache');
  assert.equal(calls, 1, 'fresh read never calls the loader');

  next = rowsB;
  let resolveSlow!: (rows: any[]) => void;
  const slowLoader = () => { calls += 1; return new Promise<any[]>((resolve) => { resolveSlow = resolve; }); };
  const staleAt = Date.now() + GLANCE_USAGE_FRESH_MS + 1;
  const started = Date.now();
  const [s1, s2] = await Promise.all([readGlanceUsage(slowLoader, { now: staleAt }), readGlanceUsage(slowLoader, { now: staleAt })]);
  assert.ok(Date.now() - started < 200, 'stale read answers without waiting for the refresh');
  assert.deepEqual([s1, s2], [rowsA, rowsA], 'stale read returns the cached rows');
  assert.equal(calls, 2, 'concurrent stale reads start exactly one refresh');
  resolveSlow(rowsB);
  await tick(); await tick();
  assert.deepEqual(await readGlanceUsage(loader, { now: Date.now() }), rowsB, 'the refreshed rows are served next');

  const failing = async () => { calls += 1; throw new Error('provider down'); };
  await readGlanceUsage(failing, { now: Date.now() + GLANCE_USAGE_FRESH_MS * 3 });
  await tick(); await tick();
  assert.deepEqual(await readGlanceUsage(loader, { now: Date.now() }), rowsB, 'a failed refresh keeps the last rows');

  resetGlanceUsageCacheForTests();
  let lateResolve!: (rows: any[]) => void;
  const late = () => new Promise<any[]>((resolve) => { lateResolve = resolve; });
  const firstStarted = Date.now();
  assert.deepEqual(await readGlanceUsage(late, { firstWaitMs: 30 }), [], 'first-ever read gives up after firstWaitMs');
  assert.ok(Date.now() - firstStarted < 1_000);
  lateResolve(rowsA);
  await tick(); await tick();
  assert.deepEqual(await readGlanceUsage(loader, { now: Date.now() }), rowsA, 'the late first load still lands for the next read');
}

// A pending promise with nothing else alive lets Node exit with code 0 before the cases finish;
// that must never read as a pass.
let usageCasesFinished = false;
process.on('exit', () => {
  if (!usageCasesFinished && !process.exitCode) {
    console.error('new-chat glance regression exited before the usage cases finished');
    process.exitCode = 1;
  }
});
usageCases().then(() => {
  usageCasesFinished = true;
  console.log('new-chat glance regression passed');
}).catch((error) => {
  usageCasesFinished = true;
  console.error(error);
  process.exitCode = 1;
});
