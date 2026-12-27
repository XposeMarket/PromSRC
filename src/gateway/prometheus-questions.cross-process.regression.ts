// Two gateway processes share questions.json during a warm restart: the draining
// host owns the waiting turn and creates the card, the replacement serves the UI
// and Telegram. Each process is modelled by its own PrometheusQuestionQueue.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fork } from 'node:child_process';
import { once } from 'node:events';

const child = process.send && process.argv[2] === 'park';
const root = child ? process.argv[3] : fs.mkdtempSync(path.join(os.tmpdir(), 'pq-cross-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');
delete process.env.PROMETHEUS_APP_DATA_DIR;
delete process.env.PROMETHEUS_RUNTIME_DIR;

async function main() {
  const { PrometheusQuestionQueue, createPrometheusQuestionPayload } = await import('./prometheus-questions');
  const payload = () => createPrometheusQuestionPayload({ sessionId: 'recovery', questions: [{id: 'one', label: 'Resume?'}] });
  if (child) {
    const queue = new PrometheusQuestionQueue();
    const card = queue.create(payload());
    assert(queue.park(card.id, 'before-kill'));
    assert(queue.submit(card.id, [{ id: 'one', text: 'once' }]));
    process.send!(card.id);
    setTimeout(() => process.exit(2), 30000);
    await new Promise(() => {}); // parent kills this writer before any resumption
  }
  const storePath = path.join(root, '.prometheus', 'questions.json');
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const week = 8 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(storePath, JSON.stringify({ questions: [{ id: 'stale', sessionId: 's-old', status: 'pending', createdAt: new Date(Date.now() - week).toISOString(), questions: [{ id: 'q', label: 'Old?' }] }] }));

  const replacement = new PrometheusQuestionQueue(); // booted first
  assert.equal(replacement.get('stale')?.status, 'expired', 'week-old pending cards are swept on boot');

  const host = new PrometheusQuestionQueue(); // draining gateway, still running the turn
  const card = host.create(createPrometheusQuestionPayload({ sessionId: 's1', questions: [{ id: 'when', label: 'When?', options: ['Now', 'Later'] }] }));

  // Bug 1: the replacement's boot snapshot never saw this card (mobile list empty, Telegram/web submit 404).
  assert.ok(replacement.listPending().some((q) => q.id === card.id), 'replacement lists a card the host created after it booted');
  assert.ok(replacement.get(card.id), 'replacement can look the card up by id');

  let answered: any = null;
  host.onResolve(card.id, (payload) => { answered = payload; });
  const submitted = replacement.submit(card.id, [{ id: 'when', selected: ['Now'] }], '', 'telegram');
  assert.equal(submitted?.status, 'answered');

  // Bug 2: the host's waiter must notice an answer written by the other process.
  host.syncFromDisk(true);
  assert.deepEqual(answered?.answers?.[0]?.selected, ['Now'], 'host waiter resolves from the replacement answer');

  // Bug 3: a write from either process must not drop the other's records.
  const other = host.create(createPrometheusQuestionPayload({ sessionId: 's2', questions: [{ id: 'x', label: 'X?' }] }));
  replacement.create(createPrometheusQuestionPayload({ sessionId: 's3', questions: [{ id: 'y', label: 'Y?' }] }));
  const onDisk = JSON.parse(fs.readFileSync(storePath, 'utf-8')).questions.map((q: any) => q.id);
  assert.ok(onDisk.includes(other.id), 'replacement write keeps the host card');
  assert.ok(onDisk.includes(card.id), 'answered card survives');
  const fresh = host.create(createPrometheusQuestionPayload({ sessionId: 's4', questions: [{ id: 'z', label: 'Z?' }] }));
  assert.equal(replacement.cancel(fresh.id)?.status, 'cancelled', 'direct cancel sees a card created since boot without a prior list');
  const answeredElsewhere = host.create(createPrometheusQuestionPayload({ sessionId: 's5', questions: [{ id: 'q', label: 'Q?' }] }));
  const parked = host.create(createPrometheusQuestionPayload({ sessionId: 's6', questions: [{ id: 'q', label: 'Resume?' }] }));
  assert.ok(host.park(parked.id, 'runtime-6'));
  assert.equal(replacement.get(parked.id)?.status, 'pending');
  assert.ok(host.submit(parked.id, [{ id: 'q', text: 'first' }]));
  assert.equal(replacement.submit(parked.id, [{ id: 'q', text: 'second' }]), null);
  const boot = new PrometheusQuestionQueue();
  assert.equal(boot.get(parked.id)?.answers?.[0].text, 'first');
  await boot.drainResumes(async () => 'retry');
  const receipts = new Set<string>();
  for (let i = 0; i < 2; i++) await new PrometheusQuestionQueue().drainResumes(async (row, key) => {
    assert.equal(row.sessionId, 's6');
    assert.equal(row.parkedRuntimeId, 'runtime-6');
    assert.equal(receipts.has(key), false);
    receipts.add(key);
    return 'admitted';
  });
  assert.equal(receipts.size, 1);
  let unexpected = 0;
  let deliveries = 0;
  for (const writer of [host, replacement]) {
    const late = host.create(createPrometheusQuestionPayload({ sessionId: 'late', questions: [{ id: 'q', label: 'Late?' }] }));
    assert.ok(host.park(late.id, 'late-host'));
    host.onResolve(late.id, () => { deliveries++; });
    writer.submit(late.id, [{ id: 'q', text: 'yes' }]);
    host.syncFromDisk(true);
    const reboot = new PrometheusQuestionQueue();
    reboot.onResolve(late.id, () => assert.fail('second waiter'));
    await reboot.drainResumes(async () => { unexpected++; return 'retry'; });
  }
  assert.equal(deliveries, 2);
  const moved = host.create(createPrometheusQuestionPayload({ sessionId: 'moved', questions: [{ id: 'q', label: 'Continue?' }] }));
  host.park(moved.id, 'old');
  host.submit(moved.id, [{ id: 'q', text: 'yes' }]);
  const { evaluateRestartReplay } = await import('./chat/restart-replay-guard');
  await replacement.drainResumes(async (row, key) => {
    const at = Date.parse(row.resolvedAt!);
    assert.equal(evaluateRestartReplay({ interruptedAt: at, clientRequestId: key }, [{ role: 'user', timestamp: at + 5000, content: 'new task' }]).replay, false);
    return 'terminal';
  });
  assert.equal(new PrometheusQuestionQueue().get(moved.id)?.resumeOwner, 'terminal');
  await new PrometheusQuestionQueue().drainResumes(async () => { unexpected++; return 'retry'; });
  assert.equal(unexpected, 0, 'no duplicate waiter or terminal retry');

  assert.equal(replacement.get(answeredElsewhere.id)?.status, 'pending');
  host.submit(answeredElsewhere.id, [{ id: 'q', text: 'yes' }], '', 'web');
  assert.equal(replacement.cancel(answeredElsewhere.id), null, 'stale local pending cannot overwrite an answer');
  assert.equal(replacement.get(answeredElsewhere.id)?.status, 'answered');
  const rename = fs.renameSync;
  const locked = () => Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  let failures = 1;
  fs.renameSync = (from, to) => {
    if (to === storePath && failures > 0) { failures--; throw locked(); }
    rename(from, to);
  };
  try {
    const retry = host.create(payload());
    assert.equal(failures, 0);
    assert(host.park(retry.id, 'waiter'));
    let delivered = 0;
    host.onResolve(retry.id, () => { delivered++; });
    failures = 1;
    assert(replacement.submit(retry.id, [{id:'one', text:'saved'}]));
    assert.equal(failures, 0);
    failures = 50;
    host.syncFromDisk(true);
    assert.equal(delivered, 0);
    assert(host.hasResolveCallback(retry.id), 'failed durable claim keeps waiter');
    assert(!new PrometheusQuestionQueue().get(retry.id)?.resumeAdmitted);
    failures = 0;
    host.syncFromDisk(); host.syncFromDisk(true);
    assert.equal(delivered, 1);
    assert(new PrometheusQuestionQueue().get(retry.id)?.resumeAdmitted);
    assert(!host.hasResolveCallback(retry.id));
  } finally { fs.renameSync = rename; }

  const before = fs.readFileSync(storePath);
  const read = fs.readFileSync;
  try {
    fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: []) => {
      if (file === storePath) throw locked();
      return read(file, ...args);
    }) as typeof fs.readFileSync;
    assert.throws(() => host.create(payload()), /sharing violation/);
  } finally { fs.readFileSync = read; }
  assert.deepEqual(fs.readFileSync(storePath), before);
  assert(!fs.readdirSync(path.dirname(storePath)).some(name => name.includes('.corrupt-')));
  fs.writeFileSync(storePath, '{torn');
  const freshQueue = new PrometheusQuestionQueue();
  const afterDamage = freshQueue.create(payload());
  const backup = fs.readdirSync(path.dirname(storePath)).find(name => name.startsWith('questions.json.corrupt-'));
  assert(backup);
  assert.equal(fs.readFileSync(path.join(path.dirname(storePath), backup), 'utf8'), '{torn');
  assert.equal(new PrometheusQuestionQueue().get(afterDamage.id)?.status, 'pending');

  const writer = fork(__filename, ['park', root], { stdio: ['ignore','inherit','inherit','ipc'] });
  const exited = once(writer, 'exit');
  const id = await Promise.race([once(writer,'message').then(([value]) => value), exited.then(() => assert.fail('writer exited before saving'))]);
  assert(writer.kill('SIGKILL'));
  await exited;
  const attempts: string[] = [];
  for (const outcome of ['retry', 'admitted', 'admitted'] as const) {
    await new PrometheusQuestionQueue().drainResumes(async (row, key) => {
      assert.equal(row.id, id); assert.equal(row.answers?.[0].text, 'once');
      attempts.push(key); return outcome;
    });
  }
  assert.deepEqual(attempts, [`question-resume-${id}`, `question-resume-${id}`], 'one refused attempt, one accepted, no further delivery');
  console.log('PASS writer killed after answer: one retry, one admission, no replay');
  console.log('prometheus questions cross-process regression passed');
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
