// Named subagent end-of-turn file cards (source chat mobile_mx7ntquj_14jzd2).
// Delegated/scheduled completion rows in agent-chats/<id>.json carry the exact
// metadata.taskId of their run, and that run's task_<id> session records the
// native fileChanges + checkpoint. Before this fix the agent chat never showed
// them (0 of 119 pr_steward rows had a card). Covers: interleaved A/B agents,
// two turns of one agent, no-edit run, ownership, assignment rows, duplicates,
// multi-round labeling, the read budget, and that reads never persist; plus
// the scheduled-run Runs fallback, compact persisted cards, the non-creating
// bounded task lookup, and duplicates counted over the full retained history.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig } from '../../config/config';

// Child mode (case 19): the parent passes its temp dir so the child reads the same config.
const dir = process.env.ATC_FIFO_CHILD_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-task-cards-'));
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
  if (process.env.ATC_FIFO_CHILD === '1') {
    // Child of case 19: only the bounded FIFO reads, then the results on stdout.
    const childMod = await import('./agent-chat-task-file-changes');
    const fifoPath = String(process.env.ATC_FIFO_CHILD_PATH || '');
    process.stdout.write(`${JSON.stringify({
      session: childMod.readTaskSessionFileChanges('FIFO'),
      task: childMod.boundedTaskLoader(() => fifoPath)('FIFO'),
    })}\n`);
    return;
  }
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

  const { runDetailFileChanges, compactFileChangesCard, countTaskCompletions, boundedTaskLoader, FILE_CARD_MAX_FILES } = mod;

  // 11. Runs detail of a scheduled run (no task_<id> session): the card persisted
  // on the single completion row of exactly this task id; never the latest turn.
  {
    const sched = (id: string, taskId: string, fc: any, extra: Record<string, any> = {}) => ({
      id, agentId: 'agent_a', role: 'agent', content: `scheduled ${taskId}`, ts: 20,
      metadata: { source: 'schedule', taskId, success: true, ...(fc ? { fileChanges: fc } : {}) }, ...extra,
    });
    const chat = [
      sched('s1', 'S1', card('sched.ts', 'ckpt_S1')),
      { id: 'latest', agentId: 'agent_a', role: 'agent', content: 'latest direct turn', ts: 99, metadata: { source: 'subagent_chat', success: true, fileChanges: card('latest.ts', 'ckpt_latest') } },
    ];
    const opts = (rows: any[]) => ({ chatHistory: () => rows, readHistory: deps.readHistory });
    const fc = runDetailFileChanges('agent_a', { id: 'S1' }, opts(chat))!;
    assert.equal(fc.checkpoint.id, 'ckpt_S1');
    assert.equal(fc.files[0].diffPreviewOmitted, true, 'served compact');
    assert.ok(!JSON.stringify(fc).includes('secret diff body'));
    assert.equal(runDetailFileChanges('agent_a', { id: 'S2' }, opts(chat)), null, 'no completion row for this task: never the latest turn');
    assert.equal(runDetailFileChanges('agent_a', { id: 'S1' }, opts([...chat, sched('s1b', 'S1', card('dup.ts', 'ckpt_dup'))])), null, 'two completion rows: ambiguous');
    assert.equal(runDetailFileChanges('agent_a', { id: 'S1' }, opts([sched('s1', 'S1', card('x.ts', 'ckpt_x'), { agentId: 'agent_b' })])), null, 'row owned by another agent');
    assert.equal(runDetailFileChanges('agent_a', { id: 'S1' }, opts([{ ...sched('s1', 'S1', card('x.ts', 'ckpt_x')), role: 'user' }])), null, 'not a completion row');
    // The task session wins when it recorded edits.
    assert.equal(runDetailFileChanges('agent_a', { id: 'A1' }, opts([sched('a1', 'A1', card('row.ts', 'ckpt_row'))]))!.checkpoint.id, 'ckpt_A1');
    let chatReads = 0;
    runDetailFileChanges('agent_a', { id: 'A1' }, { chatHistory: () => { chatReads++; return []; }, readHistory: deps.readHistory });
    assert.equal(chatReads, 0, 'chat history is only read when the task session gives nothing');
  }

  // 12. Compaction for persisted completion rows: no diff bodies, capped files,
  // summary + checkpoint kept, groups compacted, never throws.
  {
    const many = card('first.ts', 'ckpt_many', { summary: { fileCount: 250, insertions: 500, deletions: 250 } });
    many.files = Array.from({ length: 250 }, (_, i) => ({ path: `C:/ws/f${i}.ts`, displayPath: `f${i}.ts`, status: 'modified', insertions: 2, deletions: 1, diffPreview: 'x'.repeat(1000) }));
    const compact = compactFileChangesCard(many)!;
    assert.equal(compact.files.length, FILE_CARD_MAX_FILES);
    assert.equal(compact.omittedFileCount, 250 - FILE_CARD_MAX_FILES);
    assert.equal(compact.summary.fileCount, 250, 'summary preserved');
    assert.equal(compact.checkpoint.id, 'ckpt_many', 'checkpoint preserved');
    assert.ok(compact.files.every((f: any) => f.diffPreviewOmitted === true && !('diffPreview' in f)));
    const grouped = compactFileChangesCard({ groups: [{ id: 'g1', label: 'Round 1 of 2', fileChanges: card('g.ts', 'ckpt_g') }, { id: 'g2', fileChanges: { files: [] } }] })!;
    assert.equal(grouped.groups.length, 1);
    assert.equal(grouped.groups[0].fileChanges.checkpoint.id, 'ckpt_g');
    assert.equal(grouped.groups[0].fileChanges.files[0].diffPreviewOmitted, true);
    assert.equal(compactFileChangesCard(null), null);
    assert.equal(compactFileChangesCard({ files: [] }), null);
    const hostile = { get files() { throw new Error('boom'); } };
    assert.equal(compactFileChangesCard(hostile), null, 'never throws into completion delivery');
  }

  // 13. Chat-path ownership lookup is non-creating and bounded.
  {
    const { peekTaskFilePath } = await import('../tasks/task-store');
    const tasksDir = path.join(dir, 'config', 'tasks');
    assert.equal(fs.existsSync(tasksDir), false);
    const loader = boundedTaskLoader(peekTaskFilePath);
    assert.equal(peekTaskFilePath('REAL'), null, 'no tasks dir: no path');
    const out = hydrateAgentChatTaskFileChanges('agent_a', [completion('r', 'REAL')], { loadTask: loader, ownsTask: owns });
    assert.equal(cardOf(out[0]), null, 'missing task file: no card');
    assert.equal(fs.existsSync(tasksDir), false, 'a chat read never creates the tasks directory');
    fs.mkdirSync(tasksDir);
    fs.writeFileSync(path.join(tasksDir, 'REAL.json'), JSON.stringify({ subagentProfile: 'agent_a' }));
    const ok = hydrateAgentChatTaskFileChanges('agent_a', [completion('r', 'REAL')], { loadTask: loader, ownsTask: owns });
    assert.equal(cardOf(ok[0]).checkpoint.id, 'ckpt_A1', 'existing owned record: card');
    const budget = { bytesLeft: 5 };
    assert.equal(loader('REAL', budget), null, 'record over the shared budget is skipped');
    const roomy = { bytesLeft: 1_000_000 };
    assert.equal(loader('REAL', roomy)!.id, 'REAL');
    assert.ok(roomy.bytesLeft < 1_000_000, 'record bytes are charged to the budget');
    fs.writeFileSync(path.join(tasksDir, 'FAT.json'), JSON.stringify({ subagentProfile: 'agent_a', pad: 'x'.repeat(mod.TASK_RECORD_PEEK_MAX_BYTES) }));
    assert.equal(loader('FAT'), null, 'over-cap record is never parsed');
    assert.equal(loader('../etc'), null);
  }

  // 14. Duplicate detection spans the full retained history, not the page.
  {
    const full = [completion('old', 'A1'), assignment('u', 'A2'), completion('new', 'A1')];
    const page = full.slice(-1);
    const out = hydrateAgentChatTaskFileChanges('agent_a', page, { ...deps, completionCounts: countTaskCompletions(full) });
    assert.equal(cardOf(out[0]), null, 'an older completion of the same task outside the page makes it ambiguous');
    const single = hydrateAgentChatTaskFileChanges('agent_a', page, { ...deps, completionCounts: countTaskCompletions([completion('new', 'A1')]) });
    assert.equal(cardOf(single[0]).checkpoint.id, 'ckpt_A1');
  }

  // 15. Grouped cards share ONE file budget across rounds; each kept round keeps
  // its checkpoint and its own omittedFileCount; later rounds are dropped and counted.
  {
    const roundCard = (n: number, count: number) => {
      const c: any = card(`r${n}.ts`, `ckpt_round${n}`, { summary: { fileCount: count, insertions: count, deletions: 0 } });
      c.files = Array.from({ length: count }, (_, i) => ({ path: `C:/ws/r${n}_${i}.ts`, displayPath: `r${n}_${i}.ts`, status: 'modified', insertions: 1, deletions: 0 }));
      return c;
    };
    const two = compactFileChangesCard({ groups: [
      { id: 'g1', label: 'Round 1 of 2', round: 1, fileChanges: roundCard(1, 150) },
      { id: 'g2', label: 'Round 2 of 2', round: 2, fileChanges: roundCard(2, 150) },
    ] })!;
    const listed = two.groups.reduce((sum: number, g: any) => sum + g.fileChanges.files.length, 0);
    assert.equal(listed, FILE_CARD_MAX_FILES, 'one shared budget across all round groups');
    assert.deepEqual(two.groups.map((g: any) => [g.id, g.label, g.fileChanges.checkpoint.id, g.fileChanges.files.length, g.fileChanges.omittedFileCount]), [
      ['g1', 'Round 1 of 2', 'ckpt_round1', 150, undefined],
      ['g2', 'Round 2 of 2', 'ckpt_round2', 50, 100],
    ]);
    assert.equal(two.groups[1].fileChanges.summary.fileCount, 150, 'round summary preserved');
    assert.equal(two.omittedGroupCount, undefined, 'no round dropped');
    const three = compactFileChangesCard({ groups: [
      { id: 'g1', fileChanges: roundCard(1, 150) },
      { id: 'g2', fileChanges: roundCard(2, 150) },
      { id: 'g3', fileChanges: roundCard(3, 30) },
    ] })!;
    assert.deepEqual(three.groups.map((g: any) => g.id), ['g1', 'g2']);
    assert.equal(three.omittedGroupCount, 1, 'rounds past the budget are dropped and counted');
    assert.equal(three.omittedFileCount, 30, 'files of dropped rounds are counted at the top level');
  }

  // 16. Bounded reads use ONE descriptor: content that grows past the cap after
  // the size check is never read in full / parsed (no stat-then-reopen).
  {
    const sessions = path.join(dir, 'config', 'sessions');
    const tasksDir = path.join(dir, 'config', 'tasks');
    const realStat = fs.statSync;
    const realFstat = fs.fstatSync;
    let grow: { file: string; text: string } | null = null;
    const growAfterCheck = () => { if (grow) { const g = grow; grow = null; fs.writeFileSync(g.file, g.text); } };
    (fs as any).statSync = (...args: any[]) => { const out = (realStat as any)(...args); growAfterCheck(); return out; };
    (fs as any).fstatSync = (...args: any[]) => { const out = (realFstat as any)(...args); growAfterCheck(); return out; };
    try {
      const raceSession = path.join(sessions, 'task_RACE.json');
      fs.writeFileSync(raceSession, JSON.stringify({ history: [] }));
      grow = { file: raceSession, text: JSON.stringify({ history: histories.task_A2, pad: 'x'.repeat(mod.TASK_SESSION_PEEK_MAX_BYTES) }) };
      assert.equal(readTaskSessionFileChanges('RACE'), null, 'session grown over the cap after the size check is never parsed');
      const raceTask = path.join(tasksDir, 'RACE.json');
      fs.writeFileSync(raceTask, JSON.stringify({}));
      grow = { file: raceTask, text: JSON.stringify({ subagentProfile: 'agent_a', pad: 'x'.repeat(mod.TASK_RECORD_PEEK_MAX_BYTES) }) };
      assert.equal(boundedTaskLoader(() => raceTask)('RACE'), null, 'record grown over the cap after the size check is never parsed');
      fs.unlinkSync(raceSession);
      fs.unlinkSync(raceTask);
    } finally {
      (fs as any).statSync = realStat;
      (fs as any).fstatSync = realFstat;
    }
    // Over-cap valid JSON is refused outright.
    const fat = path.join(tasksDir, 'FAT2.json');
    fs.writeFileSync(fat, JSON.stringify({ subagentProfile: 'agent_a', pad: 'x'.repeat(mod.TASK_RECORD_PEEK_MAX_BYTES) }));
    assert.equal(boundedTaskLoader(() => fat)('FAT2'), null, 'over-cap record is never parsed');
    fs.unlinkSync(fat);
  }

  // 17. Runs detail chat peek is read-only: a legacy (pre trace-compaction,
  // unversioned) chat file, in both the primary and the legacy workspace dir,
  // is byte-identical after a Runs detail read, and no file is created.
  {
    const { peekAgentChatRows } = mod;
    const primaryDir = path.join(dir, 'config', 'agent-chats');
    const legacyDir = path.join(dir, 'workspace', '.prometheus', 'agent-chats');
    fs.mkdirSync(primaryDir, { recursive: true });
    fs.mkdirSync(legacyDir, { recursive: true });
    const trace = [{ type: 'tool', content: 'x'.repeat(5000), image: `data:image/png;base64,${'A'.repeat(4000)}` }];
    const legacyRow = (id: string, taskId: string, ckpt: string) => ({
      id, agentId: 'agent_l', role: 'agent', content: `scheduled ${taskId}`, ts: 30, processEntries: trace,
      metadata: { source: 'schedule', taskId, success: true, processEntries: trace, fileChanges: card(`${taskId}.ts`, ckpt) },
    });
    const primaryFile = path.join(primaryDir, 'agent_l.json');
    const legacyFile = path.join(legacyDir, 'agent_l.json');
    fs.writeFileSync(primaryFile, JSON.stringify({ agentId: 'agent_l', messages: [legacyRow('l1', 'L1', 'ckpt_L1')] }, null, 2));
    fs.writeFileSync(legacyFile, JSON.stringify({ agentId: 'agent_l', messages: [legacyRow('l1', 'L1', 'ckpt_L1'), legacyRow('l2', 'L2', 'ckpt_L2')] }, null, 2));
    const beforePrimary = fs.readFileSync(primaryFile);
    const beforeLegacy = fs.readFileSync(legacyFile);
    const beforeEntries = fs.readdirSync(primaryDir).sort();
    // Same provider the GET /api/agents/:id/runs/:taskId route uses.
    const runsRead = (taskId: string) => runDetailFileChanges('agent_l', { id: taskId }, { chatHistory: () => peekAgentChatRows('agent_l') });
    assert.equal(runsRead('L1')!.checkpoint.id, 'ckpt_L1', 'row in both files counts once (deduped by id)');
    assert.equal(runsRead('L2')!.checkpoint.id, 'ckpt_L2', 'legacy-dir-only row is found');
    assert.ok(fs.readFileSync(primaryFile).equals(beforePrimary), 'legacy-format primary chat file is byte-identical after a Runs read');
    assert.ok(fs.readFileSync(legacyFile).equals(beforeLegacy), 'legacy workspace chat file is byte-identical after a Runs read');
    assert.deepEqual(fs.readdirSync(primaryDir).sort(), beforeEntries, 'no backup/tmp/migrated file is created');
    // Missing, unparseable and oversized chat files give no rows.
    assert.deepEqual(peekAgentChatRows('agent_missing'), []);
    fs.writeFileSync(path.join(primaryDir, 'agent_bad.json'), '{not json');
    assert.deepEqual(peekAgentChatRows('agent_bad'), []);
    fs.writeFileSync(path.join(primaryDir, 'agent_big.json'), JSON.stringify({ messages: [legacyRow('b1', 'B9', 'ckpt_B9')], pad: 'x'.repeat(mod.HYDRATE_MAX_BYTES) }));
    assert.deepEqual(peekAgentChatRows('agent_big'), [], 'oversized chat file is never parsed');
  }

  const manyFiles = (tag: string, count: number) => {
    const c: any = card(`${tag}.ts`, `ckpt_${tag}`, { summary: { fileCount: count, insertions: count, deletions: 0 } });
    c.files = Array.from({ length: count }, (_, i) => ({ path: `C:/ws/${tag}_${i}.ts`, displayPath: `${tag}_${i}.ts`, status: 'modified', insertions: 1, deletions: 0, diffPreview: 'd' }));
    return c;
  };

  // 18. Real task session with two 150-file rounds: ONE shared 200-file budget
  // across the rounds (not 200 per round), both round checkpoints kept, the
  // 100 omitted files counted.
  {
    const sessions = path.join(dir, 'config', 'sessions');
    fs.writeFileSync(path.join(sessions, 'task_WIDE.json'), JSON.stringify({ id: 'task_WIDE', history: [
      { role: 'user', content: 'go', timestamp: 1 }, round(manyFiles('w1', 150)), round(manyFiles('w2', 150)),
    ] }));
    const fc = readTaskSessionFileChanges('WIDE')!;
    const listed = fc.groups.reduce((sum: number, g: any) => sum + g.fileChanges.files.length, 0);
    assert.ok(listed <= FILE_CARD_MAX_FILES, `at most ${FILE_CARD_MAX_FILES} files listed across rounds (got ${listed})`);
    assert.deepEqual(fc.groups.map((g: any) => [g.round, g.label, g.id, g.fileChanges.checkpoint.id]), [
      [1, 'Round 1 of 2', 'ckpt_w1', 'ckpt_w1'],
      [2, 'Round 2 of 2', 'ckpt_w2', 'ckpt_w2'],
    ]);
    const omitted = Number(fc.omittedFileCount || 0) + fc.groups.reduce((sum: number, g: any) => sum + Number(g.fileChanges.omittedFileCount || 0), 0);
    assert.equal(listed + omitted, 300);
    assert.equal(omitted, 100, 'omitted counts add up to 100');
    fs.unlinkSync(path.join(sessions, 'task_WIDE.json'));
  }

  // 19. Bounded reads refuse non-files without throwing or blocking: a directory
  // at the session path, and (POSIX) a FIFO that has no writer.
  {
    const sessions = path.join(dir, 'config', 'sessions');
    const dirPath = path.join(sessions, 'task_DIRX.json');
    fs.mkdirSync(dirPath);
    assert.equal(readTaskSessionFileChanges('DIRX'), null, 'directory session path: null');
    assert.equal(boundedTaskLoader(() => dirPath)('DIRX'), null, 'directory task path: null');
    fs.rmdirSync(dirPath);
    if (process.platform === 'win32') {
      console.log('  FIFO case skipped on win32');
    } else {
      const { execFileSync, spawnSync } = await import('node:child_process');
      const fifo = path.join(sessions, 'task_FIFO.json');
      execFileSync('mkfifo', [fifo]);
      // No writer exists for this FIFO. A blocking open would wait forever, so the
      // reads run in a child process under a hard timeout: a regression fails here.
      try {
        const started = Date.now();
        const child = spawnSync(process.execPath, [...process.execArgv, path.resolve(process.argv[1])], {
          env: { ...process.env, ATC_FIFO_CHILD: '1', ATC_FIFO_CHILD_DIR: dir, ATC_FIFO_CHILD_PATH: fifo },
          encoding: 'utf-8',
          timeout: 10_000,
          windowsHide: true,
        });
        assert.equal(child.error, undefined, `FIFO child must finish within the hard timeout: ${child.error?.message ?? 'ok'}`);
        assert.equal(child.status, 0, `FIFO child exit status (stderr: ${child.stderr})`);
        const lines = String(child.stdout).trim().split('\n');
        assert.deepEqual(JSON.parse(lines[lines.length - 1]), { session: null, task: null }, 'FIFO session and task paths: null');
        assert.ok(Date.now() - started < 10_000, 'a FIFO never blocks the open');
      } finally {
        fs.unlinkSync(fifo);
      }
    }
  }

  // 20. Re-compacting an already compacted card keeps its earlier omitted totals.
  {
    const flat = compactFileChangesCard(manyFiles('flat', 250))!;
    assert.equal(flat.omittedFileCount, 50);
    assert.equal(compactFileChangesCard(flat)!.omittedFileCount, 50, 'flat: unchanged on a no-op re-compaction');
    const tighter = compactFileChangesCard(flat, 100)!;
    assert.equal(tighter.files.length, 100);
    assert.equal(tighter.omittedFileCount, 150, 'flat: earlier 50 + newly omitted 100');
    const grouped = compactFileChangesCard({ groups: [
      { id: 'g1', fileChanges: manyFiles('x1', 150) },
      { id: 'g2', fileChanges: manyFiles('x2', 150) },
      { id: 'g3', fileChanges: manyFiles('x3', 30) },
    ] })!;
    assert.deepEqual([grouped.omittedGroupCount, grouped.omittedFileCount], [1, 30]);
    const again = compactFileChangesCard(grouped)!;
    assert.deepEqual([again.omittedGroupCount, again.omittedFileCount], [1, 30], 'grouped: earlier totals survive re-compaction');
    const tight = compactFileChangesCard(grouped, 100)!;
    assert.deepEqual(tight.groups.map((g: any) => [g.id, g.fileChanges.files.length, g.fileChanges.omittedFileCount]), [['g1', 100, 50]]);
    assert.equal(tight.omittedGroupCount, 2, 'grouped: earlier dropped round + newly dropped round');
    assert.equal(tight.omittedFileCount, 30 + 150, 'grouped: earlier 30 + dropped round (50 listed + 100 already omitted)');
  }

  // 22. A dropped group whose fileChanges is an already-grouped card: the omitted
  // count recorded on its NESTED group is counted too (30 listed + 20 nested = 50).
  {
    const nested = compactFileChangesCard({ groups: [
      { id: 'n1', fileChanges: manyFiles('k1', 150) },
      { id: 'n2', fileChanges: { groups: [{ id: 'n2a', fileChanges: { ...manyFiles('k2', 30), omittedFileCount: 20 } }] } },
    ] }, 150)!;
    assert.deepEqual([nested.groups.map((g: any) => g.id), nested.omittedGroupCount, nested.omittedFileCount], [['n1'], 1, 50],
      'nested omittedFileCount of a dropped grouped round is counted');
  }

  // 21. ID-less legacy chat rows from different tasks never collapse into one.
  {
    const { peekAgentChatRows } = mod;
    const primaryDir = path.join(dir, 'config', 'agent-chats');
    const idless = (taskId: string) => ({ agentId: 'agent_n', role: 'agent', content: 'done', ts: 40, metadata: { source: 'schedule', taskId, success: true } });
    fs.writeFileSync(path.join(primaryDir, 'agent_n.json'), JSON.stringify({ agentId: 'agent_n', messages: [idless('N1'), idless('N2'), idless('N1')] }));
    const rows = peekAgentChatRows('agent_n');
    assert.deepEqual(rows.map((r: any) => r.metadata.taskId), ['N1', 'N2'], 'different task ids both survive; same task still deduped');
  }

  console.log('agent-chat-task-file-changes regression: ok');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => { if (process.env.ATC_FIFO_CHILD_DIR) return; try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
