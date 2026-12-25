// Background worker diffs belong to the worker, not the parent chat turn.
// Behavioral checks for the shared ownership helpers plus wiring contracts on
// both surfaces (desktop ChatPage/send runtime, mobile page/renderer runtime).
import assert from 'node:assert/strict';
import { readPageSource } from './lib/page-source.cjs';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};

const {
  parentOwnedFileChanges,
  isParentOwnedFileChangeGroup,
  isAgentOwnedChatSession,
  transcriptFileChanges,
} = await import('../web-ui/src/features/chat/core/file-change-ownership.js');
const { createBackgroundFileChangesLoader, backgroundRecordWithOwnFileChanges, cardFileChanges } = await import('../web-ui/src/features/chat/core/background-file-changes.js');
const { archiveBackgroundAgentRound, backgroundAgentRecordToMessage } = await import('../web-ui/src/features/chat/core/background-agent-work.js');
const { backgroundAgentFollowUpThreadHistory } = await import('../web-ui/src/features/chat/core/desktop-background-agent-work.js');

const changes = (file, checkpointId) => ({
  summary: { fileCount: 1, insertions: 3, deletions: 1 },
  files: [{ path: file, displayPath: file, status: 'modified', insertions: 3, deletions: 1, diffPreview: '@@ diff body' }],
  ...(checkpointId ? { checkpoint: { id: checkpointId, snapshotCount: 2 } } : {}),
});
const workerGroup = (id, name, file) => ({
  id: `bg_${id}`, source: `background:${id}`, label: `${name} edits`,
  fileChanges: changes(file, `turn_background_${id}_cp`),
});
const restoreIds = (payload) => {
  const owned = parentOwnedFileChanges(payload);
  if (!owned) return [];
  return (Array.isArray(owned.groups) ? owned.groups.map((group) => group.fileChanges) : [owned])
    .map((data) => data?.checkpoint?.id).filter(Boolean);
};

// 1. Native flat parent payload is preserved by identity (files + own checkpoint).
const native = changes('src/parent.ts', 'turn_parent_cp');
assert.equal(parentOwnedFileChanges(native), native);
assert.equal(parentOwnedFileChanges(null), null);
assert.equal(parentOwnedFileChanges({ files: [] }), null);

// 2. Worker-only legacy grouped payload (the reported row: 5 workers, zero main) has no parent card.
const workerOnly = { groups: [
  workerGroup('bg_a', 'Hermes', 'a.ts'), workerGroup('bg_b', 'Nyx', 'b.ts'), workerGroup('bg_c', 'Atlas', 'c.ts'),
  workerGroup('bg_d', 'Artemis', 'd.ts'), workerGroup('bg_e', 'Athena', 'e.ts'),
] };
assert.equal(parentOwnedFileChanges(workerOnly), null, 'worker-only payload renders no parent card');
assert.deepEqual(restoreIds(workerOnly), [], 'no phantom Restore on a worker-only row');

// 3. Mixed legacy payload: main keeps its own files + checkpoint, workers drop out.
const mainData = changes('src/main.ts', 'turn_parent_main');
const mixed = { groups: [workerGroup('bg_a', 'Hermes', 'a.ts'), { id: 'main', source: 'main', label: 'Main agent edits', fileChanges: mainData }, workerGroup('bg_b', 'Nyx', 'b.ts')] };
assert.equal(parentOwnedFileChanges(mixed), mainData, 'lone main group collapses back to its own payload');
assert.deepEqual(restoreIds(mixed), ['turn_parent_main'], 'checkpoint chosen by source, not by array position');

// 4. Top-level checkpoint belongs only to the main group, never to index 0.
const topLevel = { checkpoint: { id: 'turn_parent_top' }, groups: [workerGroup('bg_a', 'Hermes', 'a.ts'), { id: 'main', source: 'main', fileChanges: changes('m.ts') }] };
assert.deepEqual(restoreIds(topLevel), ['turn_parent_top']);
const topLevelWorkerOnly = { checkpoint: { id: 'turn_parent_top' }, groups: [{ ...workerGroup('bg_a', 'Hermes', 'a.ts'), fileChanges: changes('a.ts') }] };
assert.equal(parentOwnedFileChanges(topLevelWorkerOnly), null, 'a top-level checkpoint is never handed to a worker group');

// 5. Unknown and conflicting groups refuse a phantom Restore.
for (const group of [
  { source: 'subagent:x', fileChanges: changes('x.ts', 'cp_x') },
  { id: 'bg_legacy', fileChanges: changes('y.ts', 'cp_y') },
  { source: 'main', id: 'bg_conflict', fileChanges: changes('z.ts', 'cp_z') },
  { source: 'background:bg_q', id: 'main', fileChanges: changes('q.ts', 'cp_q') },
  { fileChanges: changes('n.ts', 'cp_n') },
]) {
  assert.equal(isParentOwnedFileChangeGroup(group), false, JSON.stringify({ source: group.source, id: group.id }));
  assert.deepEqual(restoreIds({ groups: [group] }), []);
}

// 6. Multi-parent / multi-worker: each parent row keeps only its own data.
const parents = [
  { fileChanges: { groups: [{ id: 'main', source: 'main', fileChanges: changes('p1.ts', 'turn_p1') }, workerGroup('bg_a', 'Hermes', 'a.ts')] } },
  { fileChanges: changes('p2.ts', 'turn_p2') },
  { fileChanges: { groups: [workerGroup('bg_a', 'Hermes', 'a.ts'), workerGroup('bg_b', 'Nyx', 'b.ts')] } },
];
assert.deepEqual(parents.map((row) => restoreIds(row.fileChanges)), [['turn_p1'], ['turn_p2'], []]);
assert.equal(JSON.stringify(parents.map((row) => parentOwnedFileChanges(row.fileChanges))).includes('a.ts'), false);

// 7. The worker's own side-sheet answer carries its own card once finished.
const workerRecord = { id: 'bg_a', sessionId: 'chat-1', status: 'completed', result: 'done', fileChanges: changes('a.ts', 'turn_bg_a') };
assert.equal(backgroundAgentRecordToMessage(workerRecord).fileChanges, workerRecord.fileChanges);
assert.equal(backgroundAgentRecordToMessage({ ...workerRecord, status: 'running' }).fileChanges, null, 'no card while running');

// 8. Follow-up rounds keep their own execution's changes (card-sized, bounded).
// Archived rounds keep no diff copy in client storage (looked up per execution, see 9).
const rounds = archiveBackgroundAgentRound({ id: 'bg_a', status: 'completed', result: 'root', fileChanges: changes('root.ts', 'turn_root') });
assert.equal(rounds[0].fileChanges, undefined, 'no diff payload persisted in the round archive');
const history = backgroundAgentFollowUpThreadHistory({ id: 'bg_a', rounds: [{ ...rounds[0], fileChanges: cardFileChanges(changes('root.ts', 'turn_root')) }], followUpRound: 1, executionId: 'bg_r1', roundPrompt: 'next?' });
assert.equal(history.find((row) => row.role === 'ai')?.fileChanges?.checkpoint?.id, 'turn_root', 'desktop renders the root round card in the root round');
assert.equal(cardFileChanges({ files: Array.from({ length: 500 }, (_, i) => ({ path: `f${i}` })) }).files.length, 200);

// 8b. Owner-round grouped payloads (named-agent run UI: groups keyed by checkpoint id,
// 'Round N' labels) are NOT parent rows: the parent filter rejects them, so the
// general renderers must only apply it at the parent-turn boundary.
const ownerRounds = { groups: [
  { id: 'turn_round_1', label: 'Round 1', fileChanges: changes('r1.ts', 'turn_round_1') },
  { id: 'turn_round_2', label: 'Round 2', fileChanges: changes('r2.ts', 'turn_round_2') },
] };
assert.equal(parentOwnedFileChanges(ownerRounds), null, 'as a legacy parent row it would show nothing');

// 9. Cold/legacy loader: exact execution + owner, bounded, single-flight, retry after transient failure.
{
  let clock = 1000;
  const calls = [];
  const responses = new Map([
    ['bg_root', { success: true, status: { id: 'bg_root', spawnerSessionId: 'chat-1', fileChanges: changes('root.ts', 'turn_root') } }],
    ['bg_r1', { success: true, status: { id: 'bg_r1', spawnerSessionId: 'chat-1', fileChanges: changes('r1.ts', 'turn_r1') } }],
    ['bg_other', { success: true, status: { id: 'bg_other', spawnerSessionId: 'chat-OTHER', fileChanges: changes('o.ts', 'turn_o') } }],
    ['bg_mismatch', { success: true, status: { id: 'bg_root', spawnerSessionId: 'chat-1', fileChanges: changes('m.ts', 'turn_m') } }],
  ]);
  let failNext = true;
  const loaded = [];
  const loader = createBackgroundFileChangesLoader({
    now: () => clock,
    maxEntries: 4,
    fetchStatus: async (id) => {
      calls.push(id);
      if (id === 'bg_flaky' && failNext) { failNext = false; throw Object.assign(new Error('offline'), { status: 0 }); }
      if (id === 'bg_flaky') return { status: { id, spawnerSessionId: 'chat-1', fileChanges: changes('f.ts', 'turn_f') } };
      if (id === 'bg_gone') throw Object.assign(new Error('not found'), { status: 404 });
      return responses.get(id);
    },
    onLoaded: (id) => loaded.push(id),
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const record = { id: 'bg_root', sessionId: 'chat-1', status: 'completed', executionId: 'bg_r1', followUpRound: 1,
    rounds: [{ executionId: 'bg_root', round: 0, status: 'completed' }] };
  assert.equal(backgroundRecordWithOwnFileChanges(record, loader), record, 'first pass only schedules lookups');
  backgroundRecordWithOwnFileChanges(record, loader);
  await settle();
  assert.deepEqual(calls.sort(), ['bg_r1', 'bg_root'], 'one request per execution, no storm on re-render');
  const resolved = backgroundRecordWithOwnFileChanges(record, loader);
  assert.equal(resolved.fileChanges.checkpoint.id, 'turn_r1', 'current round uses its own execution');
  assert.equal(resolved.rounds[0].fileChanges.checkpoint.id, 'turn_root', 'archived root round uses its own execution');
  assert.equal(resolved.fileChanges.files[0].diffPreview, undefined, 'cache holds card-sized data only');
  assert.equal(record.fileChanges, undefined, 'source record is never mutated');
  assert.deepEqual(loaded.sort(), ['bg_r1', 'bg_root']);

  for (const id of ['bg_other', 'bg_mismatch', 'bg_gone']) loader.ensure(id, 'chat-1');
  await settle();
  assert.equal(loader.ensure('bg_other', 'chat-1'), null, 'other parent session refused');
  assert.equal(loader.ensure('bg_mismatch', 'chat-1'), null, 'status for a different execution refused');
  assert.equal(loader.ensure('bg_gone', 'chat-1'), null);
  const before = calls.length;
  loader.ensure('bg_gone', 'chat-1');
  await settle();
  assert.equal(calls.length, before, '404 is definitive, no refetch');
  assert.ok(loader.size <= 4, 'cache is bounded');

  loader.ensure('bg_flaky', 'chat-1');
  await settle();
  loader.ensure('bg_flaky', 'chat-1');
  await settle();
  assert.equal(calls.filter((id) => id === 'bg_flaky').length, 1, 'transient failure waits for the cooldown');
  clock += 31_000;
  loader.ensure('bg_flaky', 'chat-1');
  await settle();
  assert.equal(loader.ensure('bg_flaky', 'chat-1')?.checkpoint?.id, 'turn_f', 'a later opening recovers');
  assert.equal(backgroundRecordWithOwnFileChanges({ id: 'bg_x', sessionId: 'chat-1', status: 'running' }, loader).fileChanges, undefined, 'running records never fetch');
}

// 10. Wiring: no surface merges worker lanes into the parent or rewrites history on late done.
const read = (file) => readPageSource(new URL(`../${file}`, import.meta.url));
const desktop = read('web-ui/src/pages/ChatPage.js');
const desktopSend = read('web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js');
const mobilePage = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
const mobileRenderer = read('web-ui/src/mobile/mobile-chat-renderer-runtime.js');
const mobilePages = read('web-ui/src/mobile/mobile-pages.js');
for (const [name, source] of Object.entries({ desktop, desktopSend, mobilePage, mobileRenderer, mobilePages })) {
  assert.doesNotMatch(source, /mergeFileChangesWithBackground|BackgroundFileChangeGroups|_mergeMobileLatestAssistantBackgroundFileChanges/, `${name} must not merge worker diffs into the parent`);
  assert.doesNotMatch(source, /index === 0 \? checkpoint/, `${name} must not assign a checkpoint by position`);
}
assert.equal((desktopSend.match(/fileChanges: parentOwnedFileChanges\(finalFileChanges\)/g) || []).length, 2, 'desktop commit + stop store only own edits');
assert.match(mobilePage, /targetAiTurn\.fileChanges = parentOwnedFileChanges\(targetAiTurn\.fileChanges\)/);
const doneHandler = mobilePage.slice(mobilePage.indexOf('const onBackgroundSpawnDone'), mobilePage.indexOf('const onAppHide'));
assert.doesNotMatch(doneHandler, /updateMobileChatSessionHistory|fileChanges/, 'late worker done never writes parent history');
// Parent filter only at the parent boundary; other callers (owner rounds, worker sheet) render as-is.
assert.match(desktop, /function renderFileChanges\(fileChanges, options = \{\}\) \{[\s\S]{0,400}const payload = options\.parentTurn \? parentOwnedFileChanges\(fileChanges\) : fileChanges;/);
assert.doesNotMatch(mobilePages, /parentOwnedFileChanges/, 'the general mobile renderer stays unfiltered (owner rounds, worker sheet)');
assert.match(desktop, /renderFileChanges\(msg\.fileChanges, \{ parentTurn: !isAgentOwnedChatSession\(options\.sessionId\) \}\)/, 'desktop parent transcript filters; agent transcripts do not');

// Transcript scope: named subagent / team / worker transcripts keep owner Round groups; parent sessions filter.
for (const sid of ['subagent_chat_agent_1', 'team_chat_t1', 'background:bg_1', 'prom_bot_group_g1']) assert.equal(isAgentOwnedChatSession(sid), true, sid);
for (const sid of ['mobile_mx7ntquj_14jzd2', 'chat_123', '', undefined, 'x_subagent_chat_1', 'Subagent_chat_spoof']) assert.equal(isAgentOwnedChatSession(sid), false, String(sid));
const namedRounds = { groups: [
  { id: 'turn_round_1', label: 'Round 1', fileChanges: changes('src/a.ts', 'turn_round_1') },
  { id: 'turn_round_2', label: 'Round 2', fileChanges: changes('src/b.ts', 'turn_round_2') },
] };
assert.equal(transcriptFileChanges(namedRounds, 'subagent_chat_agent_1'), namedRounds, 'named subagent Round groups render as-is');
assert.equal(transcriptFileChanges(namedRounds, 'team_chat_t1'), namedRounds);
assert.equal(transcriptFileChanges(namedRounds, 'mobile_parent'), null, 'unknown groups on a parent row: no card, no Restore');
const legacyWorkerOnly = { checkpoint: { id: 'turn_top' }, groups: [workerGroup('a', 'Hermes', 'src/w1.ts'), workerGroup('b', 'Nyx', 'src/w2.ts')] };
assert.equal(transcriptFileChanges(legacyWorkerOnly, 'mobile_parent'), null, 'legacy worker-only parent row stays hidden');
const legacyMixed = { checkpoint: { id: 'turn_main' }, groups: [workerGroup('a', 'Hermes', 'src/w1.ts'), { id: 'main', source: 'main', label: 'Main', fileChanges: changes('src/main.ts') }] };
assert.deepEqual(transcriptFileChanges(legacyMixed, 'chat_123').files.map((f) => f.path), ['src/main.ts']);
assert.equal(transcriptFileChanges(legacyMixed, 'chat_123').checkpoint.id, 'turn_main');
assert.match(read('web-ui/src/mobile/mobile-chat-message-renderer.js'), /_renderMobileFileChanges\(sheet\?\.agentId \? m\.fileChanges : transcriptFileChanges\(m\.fileChanges, __pmChat\.activeSessionId\), \{ expanded: Boolean\(sheet\?\.agentId\) \}\)/, 'mobile parent transcript filters and collapses; worker sheet stays expanded and unfiltered');
assert.doesNotMatch(mobileRenderer, /_renderMobileFileChanges\(parentOwned/, 'worker bubble never applies the parent filter');
for (const source of [desktop, mobilePages]) assert.match(source, /checkpoint: group\.id === 'main' \? checkpoint : null/, 'top-level checkpoint only for main');
assert.match(desktop, /backgroundRecordWithOwnFileChanges\(sourceRecord, desktopBackgroundFileChanges\)/);
assert.match(desktop, /\/api\/background\/\$\{encodeURIComponent\(executionId\)\}\/status/);
assert.match(mobileRenderer, /fetchStatus: \(executionId\) => loadMobileBackgroundStatus\(executionId\)/);
assert.match(mobileRenderer, /backgroundRecordWithOwnFileChanges\(_mobileBackgroundAgentDetailRecord\(id, sessionId, normalizeTrace, buildMessage\), _mobileBackgroundFileChanges\)/);
assert.match(mobilePage, /fileChanges: round\.fileChanges \|\| null/, 'mobile follow-up rounds render their own card');
assert.match(mobilePage, /fileChanges: running \? null : \(record\?\.fileChanges \|\| null\)/);

console.log('background file-change ownership: ok');
