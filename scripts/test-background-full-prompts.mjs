// Background-agent sheets show each assignment in full (desktop + mobile).
// Lanes rebuilt from a status poll or local storage only knew the 160-char
// promptPreview, so follow-up prompts rendered cut mid-word ("... In yo").
// The UI status route now carries the full prompt; the sheet upgrades only
// text that is a strict prefix of it, once per execution.
import assert from 'node:assert/strict';
import {
  BACKGROUND_PROMPT_LOOKUP_MIN_CHARS,
  backgroundRecordWithFullPrompts,
  createBackgroundPromptLoader,
  isFullerBackgroundPrompt,
  preferFullBackgroundPrompt,
} from '../web-ui/src/features/chat/core/background-full-prompts.js';
import { readPageSource } from './lib/page-source.cjs';

const read = (file) => readPageSource(new URL(`../${file}`, import.meta.url));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const ROOT_FULL = 'Review every open PR in the Activity lane. '.repeat(8).trim();
const ROUND1_FULL = 'Main Prom merged #1288, #1284, #1299, #1267, #1281, #1287, #1291, #1295, #1298, #1268, #1244, #1197 into main. #1289 (a6e7be44e) now has a merge conflict. In your worktree, rebase it onto main and report the new head.';
const ROUND2_FULL = 'Different task, same rules (own isolated worktree under C:\\Users\\rafel\\promsrc-pr, never the live checkout, no merge/close/deploy). Raul approved #1283 and Main Prom merged it; verify #1285 still applies cleanly.';
const preview = (text) => text.slice(0, 160);

// 1. Prefix rules.
assert.equal(isFullerBackgroundPrompt(ROUND1_FULL, preview(ROUND1_FULL)), true);
assert.equal(isFullerBackgroundPrompt(ROUND1_FULL, `${preview(ROUND1_FULL)}…`), true, 'a trailing ellipsis is not text');
assert.equal(isFullerBackgroundPrompt(ROUND1_FULL, ROUND1_FULL), false, 'same text is not fuller');
assert.equal(isFullerBackgroundPrompt(ROUND2_FULL, preview(ROUND1_FULL)), false, 'a different prompt is never swapped in');
assert.equal(preferFullBackgroundPrompt(ROUND1_FULL, preview(ROUND1_FULL)), ROUND1_FULL, 'a later preview never replaces the full text');
assert.equal(preferFullBackgroundPrompt(preview(ROUND1_FULL), ROUND1_FULL), ROUND1_FULL, 'the full text replaces a preview');
assert.equal(preferFullBackgroundPrompt('old ask', 'new ask'), 'new ask', 'unrelated text still updates');
assert.equal(preferFullBackgroundPrompt('kept', ''), 'kept');

// 2. Loader + record: root task, current round and archived rounds all upgrade.
{
  const calls = [];
  const loaded = [];
  const statuses = {
    bg_root: { id: 'bg_root', spawnerSessionId: 'chat-1', prompt: ROOT_FULL },
    bg_r1: { id: 'bg_r1', spawnerSessionId: 'chat-1', prompt: ROUND1_FULL },
    bg_r2: { id: 'bg_r2', spawnerSessionId: 'chat-1', prompt: ROUND2_FULL },
  };
  const loader = createBackgroundPromptLoader({
    fetchStatus: async (id) => { calls.push(id); return { success: true, status: statuses[id] }; },
    onLoaded: (id) => loaded.push(id),
  });
  const record = {
    id: 'bg_root', sessionId: 'chat-1', status: 'running', task: preview(ROOT_FULL),
    executionId: 'bg_r2', followUpRound: 2, roundPrompt: preview(ROUND2_FULL),
    rounds: [
      { executionId: 'bg_root', round: 0, prompt: '' },
      { executionId: 'bg_r1', round: 1, prompt: preview(ROUND1_FULL) },
    ],
  };
  assert.equal(backgroundRecordWithFullPrompts(record, loader), record, 'first pass only schedules lookups');
  backgroundRecordWithFullPrompts(record, loader);
  await settle();
  assert.deepEqual(calls.sort(), ['bg_r1', 'bg_r2', 'bg_root'], 'one request per execution, no storm on re-render');
  assert.deepEqual(loaded.sort(), ['bg_r1', 'bg_r2', 'bg_root'], 'each arrival repaints the sheet');
  const full = backgroundRecordWithFullPrompts(record, loader);
  assert.equal(full.task, ROOT_FULL, 'root assignment is complete');
  assert.equal(full.roundPrompt, ROUND2_FULL, 'current follow-up is complete');
  assert.equal(full.rounds[1].prompt, ROUND1_FULL, 'archived follow-up is complete');
  assert.equal(full.rounds[0], record.rounds[0], 'the root round has no prompt row');
  assert.equal(record.roundPrompt, preview(ROUND2_FULL), 'source record is never mutated');

  // Short prompts are complete already: no request at all.
  const shortRecord = { id: 'bg_s', sessionId: 'chat-1', task: 'Short task.', executionId: 'bg_s2', followUpRound: 1, roundPrompt: 'Which file?' };
  assert.equal(backgroundRecordWithFullPrompts(shortRecord, loader), shortRecord);
  await settle();
  assert.ok(!calls.includes('bg_s') && !calls.includes('bg_s2'), `text under ${BACKGROUND_PROMPT_LOOKUP_MIN_CHARS} chars never fetches`);
}

// 3. Ownership, 404 and transient failure.
{
  let clock = 1000;
  const calls = [];
  let failNext = true;
  const loader = createBackgroundPromptLoader({
    now: () => clock,
    fetchStatus: async (id) => {
      calls.push(id);
      if (id === 'bg_gone') throw Object.assign(new Error('not found'), { status: 404 });
      if (id === 'bg_flaky' && failNext) { failNext = false; throw Object.assign(new Error('offline'), { status: 0 }); }
      if (id === 'bg_other') return { status: { id, spawnerSessionId: 'chat-OTHER', prompt: ROUND1_FULL } };
      if (id === 'bg_mismatch') return { status: { id: 'bg_root', spawnerSessionId: 'chat-1', prompt: ROUND1_FULL } };
      if (id === 'bg_old_gateway') return { status: { id, spawnerSessionId: 'chat-1', promptPreview: preview(ROUND1_FULL) } };
      return { status: { id, spawnerSessionId: 'chat-1', prompt: ROUND1_FULL } };
    },
  });
  for (const id of ['bg_other', 'bg_mismatch', 'bg_gone', 'bg_old_gateway', 'bg_flaky']) loader.ensure(id, 'chat-1');
  await settle();
  assert.equal(loader.ensure('bg_other', 'chat-1'), null, 'another chat\'s execution is refused');
  assert.equal(loader.ensure('bg_mismatch', 'chat-1'), null, 'a status for a different execution is refused');
  assert.equal(loader.ensure('bg_old_gateway', 'chat-1'), null, 'an older gateway without the prompt leaves the preview');
  const before = calls.length;
  loader.ensure('bg_gone', 'chat-1');
  await settle();
  assert.equal(calls.length, before, '404 is final');
  loader.ensure('bg_flaky', 'chat-1');
  await settle();
  assert.equal(calls.filter((id) => id === 'bg_flaky').length, 1, 'a transient failure waits for the cooldown');
  clock += 31_000;
  loader.ensure('bg_flaky', 'chat-1');
  await settle();
  assert.equal(loader.ensure('bg_flaky', 'chat-1'), ROUND1_FULL, 'a later opening recovers');
}

// 4. Gateway: the UI status route carries the full prompt; tool polls stay preview-only.
const runner = read('src/gateway/tasks/task-runner.ts');
const router = read('src/gateway/routes/tasks.router.ts');
const uiStatus = runner.slice(runner.indexOf('export function backgroundUiStatus('), runner.indexOf('const TOOL_PAYLOAD_MAX_FILE_CHANGES'));
assert.match(uiStatus, /_ephemeralBackgroundRuns\.get\(id\)\?\.prompt/, 'live executions return their prompt');
assert.match(uiStatus, /readBackgroundExecutions\(\)\.find\(\(item\) => item\.id === id\)\?\.record\?\.prompt/, 'durable executions return their prompt');
assert.match(uiStatus, /prompt: prompt\.slice\(0, UI_STATUS_PROMPT_MAX_CHARS\)/);
const statusRoute = router.slice(router.indexOf("router.get('/api/background/:id/status'"), router.indexOf("router.get('/api/background/:id/progress'"));
assert.match(statusRoute, /backgroundUiStatus\(/, 'the sheet\'s status route uses the UI status');
assert.doesNotMatch(statusRoute, /\bbackgroundStatus\(/);
const publicStatus = runner.slice(runner.indexOf('function backgroundPublicStatus('), runner.indexOf('export const backgroundProgress'));
assert.doesNotMatch(publicStatus, /\bprompt: rec\.prompt\b/, 'tool polls keep promptPreview only');

// 5. Wiring on both surfaces.
const mobileRenderer = read('web-ui/src/mobile/mobile-chat-renderer-runtime.js');
const desktop = read('web-ui/src/pages/ChatPage.js');
assert.match(mobileRenderer, /backgroundRecordWithFullPrompts\(\s*backgroundRecordWithOwnFileChanges\(_mobileBackgroundAgentDetailRecord\(id, sessionId, normalizeTrace, buildMessage\), _mobileBackgroundFileChanges\),\s*_mobileBackgroundPrompts,\s*\)/);
assert.match(mobileRenderer, /createBackgroundPromptLoader\(\{\s*fetchStatus: \(executionId\) => loadMobileBackgroundStatus\(executionId\)/);
assert.match(desktop, /backgroundRecordWithFullPrompts\(backgroundRecordWithOwnFileChanges\(sourceRecord, desktopBackgroundFileChanges\), desktopBackgroundPrompts\)/);
assert.match(desktop, /const signature = .*desktopBackgroundPrompts\.version/, 'a completed prompt fetch invalidates the open detail pane');

assert.match(desktop, /existing\.roundPrompt = preferFullBackgroundPrompt\(existing\.roundPrompt, incomingTask\)/, 'desktop never overwrites a full follow-up prompt with a capped copy');

console.log('background full prompts: ok');
