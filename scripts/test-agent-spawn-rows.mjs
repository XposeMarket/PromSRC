// Background agents get their own timeline row, with an honest state.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { agentDurationLabel, agentSpawnFromEntry, agentSpawnState } from '../web-ui/src/features/chat/core/background-agent-spawn.js';

const ID = 'bg_a1000001-aaaa';
const NEXT = 'bg_b2000002-bbbb';
const entry = (args, result = '', extra = {}) => ({ type: 'result', activity: { action: 'background_ops', args, result, ...extra } });

// Which calls become a row.
const spawn = agentSpawnFromEntry(entry({ action: 'spawn', prompt: 'Review\n the fix', model: 'claude-opus-5-5' }, `{"id":"${ID}","state":"queued","prompt":"Revi...`));
assert.equal(spawn.executionId, ID, 'a truncated result still names the agent');
assert.equal(spawn.rootId, ID);
assert.equal(spawn.prompt, 'Review the fix');
const followUp = agentSpawnFromEntry(entry({ action: 'follow_up', background_id: ID, message: 'Check again' },
  `{"ok":true,"id":"${NEXT}","conversationId":"${ID}","startedAt":1000}`));
assert.deepEqual([followUp.rootId, followUp.executionId, followUp.startedAt], [ID, NEXT, 1000]);
assert.ok(agentSpawnFromEntry({ type: 'tool', extra: { action: 'background_spawn', args: { prompt: 'Go' } } }), 'the direct tool counts too');
for (const args of [{ action: 'wait', background_id: ID }, { action: 'steer', background_id: ID, message: 'Faster' }, { action: 'status' }, {}]) {
  assert.equal(agentSpawnFromEntry(entry(args)), null, `${args.action} stays a tool call`);
}
assert.equal(agentSpawnFromEntry({ type: 'result', activity: { action: 'workspace_run', args: { action: 'spawn', prompt: 'x' } } }), null);

// What state it shows.
const now = 10_000_000;
const state = (records, from = spawn) => agentSpawnState(from, records, now);
assert.equal(state({}).key, 'unknown', 'an agent nobody knows is never "Done"');
assert.equal(state({ lane: { id: ID, status: 'running', startedAt: now - 5000 } }).ms, 5000);
assert.equal(state({ lane: { id: ID, status: 'running', startedAt: now - 1000 }, run: { id: ID, status: 'running', startedAt: now - 9000 } }).ms, 9000,
  'a reloaded page keeps the real start time');
assert.equal(state({ lane: { id: ID, status: 'completed', startedAt: 1000, completedAt: 4000 }, run: { id: ID, status: 'running', startedAt: 1000 } }).label, 'Done',
  'a stale gateway copy does not restart a finished agent');
assert.equal(state({ run: { id: ID, status: 'timed_out' } }).label, 'Timed out');
assert.equal(state({ run: { id: ID, status: 'failed', error: 'Aborted by operator.' } }).key, 'stopped');
assert.equal(state({ work: { id: ID, status: 'running', updatedAt: now - 3_600_000 } }).key, 'unknown', 'a lost agent does not run forever');
assert.equal(state({}, agentSpawnFromEntry(entry({ action: 'spawn', prompt: 'Go' }, 'Too many agents', { ok: false }))).key, 'failed');

// A follow-up runs on its own row; the first row keeps its own result.
const lane = { id: ID, executionId: NEXT, status: 'running', startedAt: now - 2000, rounds: [{ executionId: ID, status: 'completed', startedAt: 1000, completedAt: 61_000 }] };
assert.equal(state({ lane }).label, 'Done');
assert.equal(agentDurationLabel(state({ lane }).ms), '1m 0s');
assert.equal(state({ lane }, { ...followUp, startedAt: 0 }).key, 'running');
assert.equal(agentDurationLabel(0), '');
// Two panes can assign the same group ID to different agents. Tick and click both.
const code = readFileSync(new URL('../web-ui/src/pages/chat/background-agents/agent-rows.js', import.meta.url), 'utf8');
const opened = [], rows = [];
const context = {
  window: {}, document: { addEventListener() {}, querySelectorAll: () => rows,
    createElement: () => ({ content: {} }) },
  agentSpawnFromEntry, agentDurationLabel, agentSpawnState, setTimeout() {},
  escHtml: value => String(value).replaceAll('"', '&quot;'),
  agentModelLabel: () => '', renderProviderLogo: () => '', resolveBackgroundAgentIdentity: () => ({ name: 'Agent' }),
  sourceRunSnapshot: { records: [] }, ensureBackgroundSpawnDockMap: () => new Map(),
  findBackgroundAgentWork: id => ({ id, status: 'completed' }),
  openBackgroundAgentDetail: id => opened.push(id), loadSourceRuns() {},
};
runInNewContext(code.replace(/^import .*$/gm, '').replaceAll('export function', 'function'), context);
const ticks = [];
context.patchAgentRow = row => ticks.push(context.rowSpawn(row).rootId);
for (const id of [ID, NEXT]) {
  const html = context.renderAgentRow({ id: 'same', entries: [entry({ action: 'spawn', prompt: id }, JSON.stringify({ id }))] });
  const agentSpawn = html.match(/data-agent-spawn="([^"]+)"/)[1].replaceAll('&quot;', '"');
  rows.push({ dataset: { liveTraceGroup: 'same', agentSpawn } });
}
context.syncAgentRows();
for (const parentElement of rows) context.window.openAgentRow({ parentElement });
assert.deepEqual(ticks, [ID, NEXT]);
assert.deepEqual(opened, [ID, NEXT]);
console.log('agent spawn rows passed');
