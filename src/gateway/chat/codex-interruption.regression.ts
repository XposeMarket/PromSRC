import assert from 'node:assert/strict';
import { codexInterruptionRows as project } from './codex-interruption';
const user = { role: 'user' };
const first = { role: 'assistant', messageKind: 'restart_checkpoint', timestamp: 1,
  restartContinuity: { phase: 'suspended' }, content: 'internal',
  processEntries: [{ type: 'preamble', text: 'Visible progress' }, { type: 'tool', text: 'private' }] };
const second = { ...first, processEntries: [], timestamp: 2, visibleReasoningSummary: 'private' };
const history = [user, first, second, user];
const result = project(history, history, 'codex');
assert.equal(result[1], first);
assert.match(result[2].content, /^Visible progress/);
assert.doesNotMatch(JSON.stringify(result[2]), /private|internal/);
assert.equal(result[2].externalAgent.status, 'interrupted');
assert.equal(project([first], history, 'codex')[0], first);
assert.deepEqual(project([second], history, 'codex')[0], result[2]);
assert.equal(project(history, history, 'other'), history);
assert.equal(project([second], [second, { role: 'assistant', content: 'Done' }], 'codex')[0], second);
assert.match(project([second], [second], 'codex')[0].content, /^The gateway restarted/);
assert.equal(second.content, 'internal');
