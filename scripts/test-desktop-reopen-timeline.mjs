import assert from 'node:assert/strict';
import { restoreCheckpointTimeline as restore } from '../web-ui/src/features/chat/runtime/checkpoint-timeline.js';
import { applyToolActivityEvent } from '../web-ui/src/tool-activity.js';

const sid = 'desktop-test';
const prose = (content, event = 'token_narration_boundary', extra = {}) => ({ type: 'think', content, extra: {
  event, source: 'agent_thought', visibility: 'user', reasoningKind: 'full_thought', ...extra,
} });
const tool = (id, result = false) => ({ type: result ? 'result' : 'tool', content: result ? 'found' : 'Preparing workspace_read',
  extra: { event: result ? 'tool_result' : 'tool_call', toolName: 'workspace_read', toolCallId: id } });
const first = 'First I will check the desktop restore path.';
const second = 'The saved timeline is intact. I will compare the renderer.';
const run = { sessionId: sid, checkpoint: { processEntries: [prose(first), tool('old'), tool('old', true),
  prose('must stay hidden', 'token_narration_boundary', { visibility: 'private' }), prose(second), tool('new')] } };
const live = [];
applyToolActivityEvent(live, 'call', { toolCallId: 'new', action: 'workspace_read', args: { path: 'renderer.js' } });
const restored = restore(live, run, sid);
const labels = rows => rows.map(r => r.activity ? `${r.activity.kind}:${r.activity.callId}` : r.text);
assert.deepEqual(labels(restored), [first, 'operation:old', 'result:old', second, 'operation:new']);
assert.equal(restored.at(-1), live[0], 'the running tool keeps its full interactive row');
assert.equal(restore(restored, run, sid), restored, 'second reconnect adds nothing');
assert.equal(restore(live, run, 'unrelated-session'), live);
assert.deepEqual(labels(restore([], run, sid)), labels(restored), 'checkpoint-only, before the first resumed frame');
const fullTools = restored.filter(r => r.activity);
assert.deepEqual(labels(restore(fullTools, run, sid)), labels(restored), 'same stream: missing narration splits existing calls');
const summaryRun = {sessionId: sid, checkpoint: {processEntries: [tool('old'), prose('Checking the ', 'reasoning_summary_delta', {reasoningKind:'summary',source:'reasoning_summary'}), prose('second file.', 'reasoning_summary_delta', {reasoningKind:'summary',source:'reasoning_summary'}), tool('new')]}};
assert.deepEqual(labels(restore([], summaryRun, sid)), ['operation:old','Checking the second file.','operation:new']);
console.log('desktop reopen timeline: cold, resumed, checkpoint-only, repeated recovery, visibility, summary and live identity passed');
