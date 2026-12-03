// Named subagent end-of-turn file cards (source chat mobile_mx7ntquj_14jzd2).
// Delegated/scheduled completion rows in agent-chats/<id>.json carry the exact
// metadata.taskId of their run, and that run's task_<id> session records the
// native fileChanges + checkpoint. Before this fix the agent chat never showed
// them (0 of 119 pr_steward rows had a card). Covers: interleaved A/B agents,
// two turns of one agent, no-edit run, ownership, assignment rows, duplicates,
// multi-round labeling, the read budget, and that reads never persist.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig } from '../../config/config';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-task-cards-'));
const config = getConfig() as any;
config.getConfigDir = () => path.join(dir, 'config');
config.getWorkspacePath = () => path.join(dir, 'workspace');
fs.mkdirSync(path.join(dir, 'config', 'sessions'), { recursive: true });

const card = (file: string, checkpointId: string, extra: Record<string, any> = {}) => ({
  summary: { fileCount: 1, insertions: 2, deletions: 1 },
  files: [{ path: `C:/ws/${file}`, displayPath: file, status: 'modified', insertions: 2, deletions: 1, diffPreview: '@@ secret diff body @@' }],
  generatedAt: 1,
  checkpoint: { id: checkpointId, createdAt: 1, snapshotCount: 1, restoreSnapshotIds: [`snap_${checkpointId}`], path: `.prometheus/history/checkpoints/${checkpointId}.json` },
  ...extra,
});
const round = (fileChanges: any, text = 'round done') => ({ role: 'assistant', content: text, timestamp: 2, ...(fileChanges ? { fileChanges } : {}) });

const histories: Record<string, any[]> = {
  task_A1: [{ role: 'user', content: 'do A1', timestamp: 1 }, round(card('a1.ts', 'ckpt_A1'))],
  task_B1: [{ role: 'user', content: 'do B1', timestamp: 1 }, round(card('b1.ts', 'ckpt_B1'))],
  task_A2: [{ role: 'user', content: 'do A2', timestamp: 1 }, round(card('a2.ts', 'ckpt_A2'))],
  task_A3: [{ role: 'user', content: 'read only', timestamp: 1 }, round(null, 'nothing changed')],
  task_A4: [round(card('r1.ts', 'ckpt_R1')), round(null), round(card('r2.ts', 'ckpt_R2'))],
};
const tasks: Record<string, any> = {
  A1: { id: 'A1', subagentProfile: 'agent_a' },
  B1: { id: 'B1', subagentProfile: 'agent_b' },
  A2: { id: 'A2', subagentProfile: 'agent_a' },
  A3: { id: 'A3', subagentProfile: 'agent_a' },
  A4: { id: 'A4', subagentProfile: 'agent_a' },
};
const owns = (agentId: string, task: any) => String(task?.subagentProfile || '') === agentId;
let historyReads: string[] = [];
const deps = {
  loadTask: (id: string) => tasks[id] || null,
  ownsTask: owns,
  readHistory: (sid: string) => { historyReads.push(sid); return histories[sid] || null; },
};
const completion = (id: string, taskId: string, extra: Record<string, any> = {}) => ({
  id, role: 'agent', content: `finished ${taskId}`, ts: 10,
  metadata: { source: 'main_agent_dispatch', taskId, success: true, ...extra },
});
const assignment = (id: string, taskId: string) => ({ id, role: 'user', content: `assignment ${taskId}`, ts: 5, metadata: { source: 'main_agent_dispatch', taskId } });

async function main(): Promise<void> {
  const mod = await import('./agent-chat-task-file-changes');
  const { hydrateAgentChatTaskFileChanges, taskFileChangesFromHistory, readTaskSessionFileChanges, isTaskCompletionMessage, ownedTaskFileChanges, HYDRATE_MAX_TASKS } = mod;
  const cardOf = (m: any) => m?.metadata?.fileChanges || null;

  // 1. Interleaved A/B: each completion gets exactly its own run's card.
  {
    const rows = [assignment('ua1', 'A1'), assignment('ub1', 'B1'), completion('ca1', 'A1'), completion('cb1', 'B1')];
    const outA = hydrateAgentChatTaskFileChanges('agent_a', rows, deps);
    assert.equal(cardOf(outA[2]).checkpoint.id, 'ckpt_A1');
    assert.equal(cardOf(outA[2]).files[0].displayPath, 'a1.ts');
    assert.equal(cardOf(outA[3]), null, 'agent A view must not show B\'s run card');
    const outB = hydrateAgentChatTaskFileChanges('agent_b', rows, deps);
    assert.equal(cardOf(outB[3]).checkpoint.id, 'ckpt_B1');
    assert.equal(cardOf(outB[2]), null, 'agent B view must not show A\'s run card');
    assert.equal(cardOf(outA[0]), null, 'assignment row never inherits its run result');
    assert.equal(cardOf(outA[1]), null);
    assert.ok(!JSON.stringify(cardOf(outA[2])).includes('secret diff body'), 'diff bodies are not shipped in history');
    assert.equal(cardOf(outA[2]).files[0].diffPreviewOmitted, true);
  }

  // 2. Two turns of one agent: each completion keeps its own card, never the other's / the latest.
  {
    const rows = [assignment('u1', 'A1'), completion('c1', 'A1'), assignment('u2', 'A2'), completion('c2', 'A2')];
    const out = hydrateAgentChatTaskFileChanges('agent_a', rows, deps);
    assert.equal(cardOf(out[1]).checkpoint.id, 'ckpt_A1');
    assert.equal(cardOf(out[3]).checkpoint.id, 'ckpt_A2');
  }

  // 3. No edits: no card, no Undo.
  {
    const out = hydrateAgentChatTaskFileChanges('agent_a', [completion('c3', 'A3')], deps);
    assert.equal(cardOf(out[0]), null);
    assert.equal(taskFileChangesFromHistory(histories.task_A3), null);
  }

  // 4. Never by time / latest / parent: rows without a task id, unknown or foreign tasks, wrong roles.
  {
    historyReads = [];
    const rows = [
      { id: 'n1', role: 'agent', content: 'no task id', ts: 10, metadata: { source: 'subagent_chat', success: true } },
      completion('n2', 'UNKNOWN'),
      completion('n3', 'B1'),
      { id: 'n4', role: 'agent', content: 'reminder', ts: 10, metadata: { source: 'timer', taskId: 'A1', success: true } },
      { id: 'n5', role: 'agent', content: 'no success flag', ts: 10, metadata: { source: 'main_agent_dispatch', taskId: 'A1' } },
      { id: 'n6', role: 'agent', content: 'streaming', ts: 10, metadata: { source: 'main_agent_dispatch', taskId: 'A1', success: true, pending: true } },
      { id: 'n7', role: 'system', content: 'sys', ts: 10, metadata: { source: 'main_agent_dispatch', taskId: 'A1', success: true } },
      { id: 'n8', role: 'agent', content: 'recovery', ts: 10, metadata: { source: 'task_recovery', taskId: 'A1', success: true } },
      completion('n9', '../etc'),
    ];
    const out = hydrateAgentChatTaskFileChanges('agent_a', rows, deps);
    out.forEach((m, i) => assert.equal(cardOf(m), null, `row ${rows[i].id} must stay without a card`));
    assert.ok(!historyReads.includes('task_B1'), 'a foreign task session is never read');
    assert.equal(isTaskCompletionMessage(rows[0]), false);
    assert.equal(isTaskCompletionMessage(completion('x', 'A1', { source: 'schedule' })), true);
  }

  // 5. Same task id on two completion rows is ambiguous: neither gets a card.
  {
    const out = hydrateAgentChatTaskFileChanges('agent_a', [completion('d1', 'A1'), completion('d2', 'A1')], deps);
    assert.equal(cardOf(out[0]), null);
    assert.equal(cardOf(out[1]), null);
  }

  // 6. An existing recorded card (direct chat / completion-time write) is never replaced.
  {
    const own = card('direct.ts', 'ckpt_direct');
    const out = hydrateAgentChatTaskFileChanges('agent_a', [completion('e1', 'A2', { fileChanges: own })], deps);
    assert.equal(cardOf(out[0]).checkpoint.id, 'ckpt_direct');
  }

  // 7. Several recorded rounds: one labeled group per round with its own checkpoint; no merged list.
  {
    const fc = taskFileChangesFromHistory(histories.task_A4)!;
    assert.equal(fc.files, undefined, 'rounds are never merged into one file list');
    assert.equal(fc.checkpoint, undefined, 'no top-level checkpoint for several rounds');
    // Real ordinals: the no-edit round 2 still counts.
    assert.deepEqual(fc.groups.map((g: any) => [g.label, g.round, g.fileChanges.checkpoint.id, g.fileChanges.files[0].displayPath]), [
      ['Round 1 of 3', 1, 'ckpt_R1', 'r1.ts'],
      ['Round 3 of 3', 3, 'ckpt_R2', 'r2.ts'],
    ]);
  }

  // 8. Bounded work: newest completions first, at most HYDRATE_MAX_TASKS lookups.
  {
    for (let i = 0; i < HYDRATE_MAX_TASKS + 4; i++) {
      tasks[`M${i}`] = { id: `M${i}`, subagentProfile: 'agent_a' };
      histories[`task_M${i}`] = [round(card(`m${i}.ts`, `ckpt_M${i}`))];
    }
    historyReads = [];
    const rows = Array.from({ length: HYDRATE_MAX_TASKS + 4 }, (_, i) => completion(`m${i}`, `M${i}`));
    const out = hydrateAgentChatTaskFileChanges('agent_a', rows, deps);
    assert.equal(historyReads.length, HYDRATE_MAX_TASKS);
    assert.equal(cardOf(out[out.length - 1]).checkpoint.id, `ckpt_M${HYDRATE_MAX_TASKS + 3}`);
    assert.equal(cardOf(out[0]), null, 'oldest rows past the budget stay as they were (Runs view loads them on demand)');
  }

  // 9. Runs detail: owner-checked single lookup.
  {
    assert.equal(ownedTaskFileChanges('agent_a', 'A1', deps)!.checkpoint.id, 'ckpt_A1');
    assert.equal(ownedTaskFileChanges('agent_a', 'B1', deps), null);
    assert.equal(ownedTaskFileChanges('agent_b', 'A1', deps), null);
  }

  // 10. Real file peek: reads only task_<id>.json, honours the byte budget, never writes ("reopen").
  {
    const sessions = path.join(dir, 'config', 'sessions');
    const real = path.join(sessions, 'task_REAL.json');
    fs.writeFileSync(real, JSON.stringify({ id: 'task_REAL', history: histories.task_A1 }));
    fs.writeFileSync(path.join(sessions, 'subagent_chat_agent_a.json'), JSON.stringify({ id: 'subagent_chat_agent_a', history: [round(card('home.ts', 'ckpt_home'))] }));
    const before = fs.readFileSync(real, 'utf-8');
    assert.equal(readTaskSessionFileChanges('REAL')!.checkpoint.id, 'ckpt_A1');
    assert.equal(readTaskSessionFileChanges('MISSING'), null, 'no fallback to the agent home session or any other session');
    assert.equal(readTaskSessionFileChanges('NEW', undefined, { bytesLeft: 10 }), null);
    fs.writeFileSync(path.join(sessions, 'task_BIG.json'), JSON.stringify({ history: histories.task_A2 }));
    assert.equal(readTaskSessionFileChanges('BIG', undefined, { bytesLeft: 10 }), null, 'over-budget file is skipped');
    assert.equal(readTaskSessionFileChanges('BIG', undefined, { bytesLeft: 1_000_000 })!.checkpoint.id, 'ckpt_A2');
    // Without a budget the per-file cap still applies (no unbounded sync read).
    const huge = path.join(sessions, 'task_HUGE.json');
    fs.writeFileSync(huge, JSON.stringify({ history: histories.task_A2, pad: 'x'.repeat(mod.TASK_SESSION_PEEK_MAX_BYTES) }));
    assert.equal(readTaskSessionFileChanges('HUGE'), null, 'over-cap file is never parsed');
    fs.unlinkSync(huge);
    tasks.REAL = { id: 'REAL', subagentProfile: 'agent_a' };
    const out = hydrateAgentChatTaskFileChanges('agent_a', [completion('r', 'REAL')], { loadTask: deps.loadTask, ownsTask: owns });
    assert.equal(cardOf(out[0]).checkpoint.id, 'ckpt_A1');
    assert.equal(fs.readFileSync(real, 'utf-8'), before, 'reading never rewrites the task session');
    assert.deepEqual(fs.readdirSync(sessions).sort(), ['subagent_chat_agent_a.json', 'task_BIG.json', 'task_REAL.json']);
  }

  console.log('agent-chat-task-file-changes regression: ok');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
