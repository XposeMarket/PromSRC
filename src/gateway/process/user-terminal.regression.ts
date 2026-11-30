// Regression: user-owned terminals (right-panel Terminal tab).
// Prom may read/type into a user terminal only from the chat that opened it,
// never close it, and never see other chats' user terminals in process lists.
import assert from 'node:assert/strict';
import { agentProcessAccessError, clampTerminalSize, filterRunsForAgent, isUserTerminal } from './user-terminal';
import type { ProcessRunRecord } from './types';

function run(partial: Partial<ProcessRunRecord>): ProcessRunRecord {
  return {
    runId: partial.runId || 'run_x', command: 'cmd', cwd: '.', mode: 'background', state: 'running',
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    stdoutBytes: 0, stderrBytes: 0, outputPreview: '', ...partial,
  };
}

const userA = run({ runId: 'run_userA', owner: 'user', sessionId: 'chat_A', interactive: true, pty: true });
const userB = run({ runId: 'run_userB', owner: 'user', sessionId: 'chat_B', interactive: true, pty: true });
const agentB = run({ runId: 'run_agentB', sessionId: 'chat_B' });

// Prom's own runs keep today's behavior in every chat.
for (const tool of ['process_status', 'process_log', 'process_wait', 'process_submit', 'process_kill']) {
  assert.equal(agentProcessAccessError(agentB, 'chat_A', tool), null, `${tool} on Prom's run stays allowed`);
}
assert.equal(agentProcessAccessError(null, 'chat_A', 'process_log'), null, 'missing runs fall through to the normal not-found path');

// Same chat: read and type allowed, close refused.
for (const tool of ['process_status', 'process_log', 'process_wait', 'process_submit']) {
  assert.equal(agentProcessAccessError(userA, 'chat_A', tool), null, `${tool} allowed in the owning chat`);
}
assert.match(String(agentProcessAccessError(userA, 'chat_A', 'process_kill')), /cannot close it/);

// Other chat (or no chat): everything refused.
for (const tool of ['process_status', 'process_log', 'process_wait', 'process_submit', 'process_kill']) {
  assert.match(String(agentProcessAccessError(userA, 'chat_B', tool)), /another chat/, `${tool} refused from another chat`);
  assert.match(String(agentProcessAccessError(userA, '', tool)), /another chat/, `${tool} refused without a chat`);
}
assert.match(String(agentProcessAccessError(run({ owner: 'user' }), 'chat_A', 'process_log')), /another chat/, 'unowned user terminals are never readable');

// Lists: other chats' user terminals are dropped; same-chat ones are labelled.
const listed = filterRunsForAgent([userA, userB, agentB], 'chat_A');
assert.deepEqual(listed.map((r) => r.runId), ['run_userA', 'run_agentB']);
assert.match(String(listed[0].ownerLabel), /user's terminal/);
assert.equal(listed[1].ownerLabel, undefined);
assert.deepEqual(filterRunsForAgent([userA, userB], '').map((r) => r.runId), []);

assert.equal(isUserTerminal(userA), true);
assert.equal(isUserTerminal(agentB), false);
assert.deepEqual(clampTerminalSize(132, 38), { cols: 132, rows: 38 });
assert.deepEqual(clampTerminalSize(5, 9999), { cols: 20, rows: 300 });
assert.deepEqual(clampTerminalSize('x', undefined), { cols: 120, rows: 30 });

console.log('user-terminal regression: ok');
