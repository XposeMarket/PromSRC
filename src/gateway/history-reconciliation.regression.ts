import assert from 'node:assert/strict';

import { mergeHistoryWithExistingMessageMetadata, repairReappendedAssistantRows } from './history-reconciliation';

const requestId = 'mobile_session_request_1';
const userAt = 10_002;
const existing = [
  { role: 'user', content: 'Earlier user message', timestamp: 8_000, clientRequestId: 'earlier-request' },
  { role: 'assistant', content: 'Earlier Prometheus reply', timestamp: 9_000, clientRequestId: 'earlier-request' },
  { role: 'user', content: 'Hi', timestamp: userAt, clientRequestId: requestId },
  { role: 'assistant', content: 'Hey Raul. What are we working on?', timestamp: 14_900 },
];
const mobileSnapshot = [
  { role: 'user', content: 'Hi', timestamp: userAt, _clientRequestId: requestId },
  {
    role: 'assistant',
    content: 'Hey Raul. What are we working on?',
    timestamp: userAt + 1,
    workStartedAt: 10_000,
    workEndedAt: 14_800,
    _clientRequestId: requestId,
    processEntries: [{ type: 'info', content: 'Request received.' }],
  },
];

const merged = mergeHistoryWithExistingMessageMetadata(existing, mobileSnapshot, { preserveAllExisting: true });
assert.deepEqual(merged.map((message) => message.role), ['user', 'assistant', 'user', 'assistant']);
assert.equal(merged[0].content, 'Earlier user message', 'a shorter mobile snapshot must not erase earlier user turns');
assert.equal(merged[1].content, 'Earlier Prometheus reply', 'a shorter mobile snapshot must not erase earlier assistant turns');
assert.equal(merged.filter((message) => message.role === 'assistant' && message._clientRequestId === requestId).length, 1, 'canonical and optimistic assistant echoes must collapse');
assert.equal(merged[3]._clientRequestId, requestId);
assert.equal(merged[3].processEntries?.length, 1, 'mobile process metadata must survive canonical reconciliation');

console.log('history reconciliation mobile assistant echo regression passed');

const groupedReplies = [
  { role: 'user', content: 'First', timestamp: 100, clientRequestId: 'one', messageId: 'mobile-request:one:user' },
  { role: 'user', content: 'First', timestamp: 100, clientRequestId: 'one' },
  { role: 'assistant', content: 'First answer', timestamp: 300, clientRequestId: 'one' },
  { role: 'assistant', content: 'Second answer', timestamp: 300, clientRequestId: 'two' },
  { role: 'assistant', content: 'Third answer', timestamp: 300, clientRequestId: 'three' },
  { role: 'user', content: 'Second', timestamp: 200, clientRequestId: 'two', messageId: 'mobile-request:two:user' },
  { role: 'user', content: 'Second', timestamp: 200, clientRequestId: 'two' },
  { role: 'user', content: 'Third', timestamp: 201, clientRequestId: 'three' },
];
const repaired = mergeHistoryWithExistingMessageMetadata(groupedReplies, [
  { role: 'user', content: 'Second', timestamp: 900, _clientRequestId: 'two' },
], { preserveAllExisting: true });
assert.deepEqual(repaired.map((row) => `${row.role}:${row.content}`), [
  'user:First', 'assistant:First answer',
  'user:Second', 'assistant:Second answer',
  'user:Third', 'assistant:Third answer',
]);
assert.equal(repaired[2].timestamp, 200, 'mobile clock must not replace canonical server time');
assert.equal(repaired[2].messageId, undefined, 'temporary runtime ID must not replace canonical identity');
const canonicalUser = mergeHistoryWithExistingMessageMetadata(
  [{ role: 'user', content: 'Prompt', timestamp: 50, clientRequestId: 'canonical' }],
  [{ role: 'user', content: 'Prompt', timestamp: 55, clientRequestId: 'canonical', messageId: 'mobile-request:canonical:user' }],
  { preserveAllExisting: true },
);
assert.equal(canonicalUser.length, 1);
assert.equal(canonicalUser[0].messageId, undefined, 'a temporary mobile runtime ID must never become durable');

const repeated = mergeHistoryWithExistingMessageMetadata([
  { role: 'user', content: 'Yes', timestamp: 1000 },
  { role: 'user', content: 'Yes', timestamp: 2000 },
], [{ role: 'user', content: 'Yes', timestamp: 3000 }], { preserveAllExisting: true });
assert.equal(repeated.length, 3, 'identical text sent at different times represents distinct turns');
const corrected = mergeHistoryWithExistingMessageMetadata(
  [{ role: 'assistant', messageId: 'mobile-request:repair:assistant', content: 'New answer\n\nOld answer', body: { text: 'New answer\n\nOld answer' } }],
  [{ role: 'assistant', messageId: 'mobile-request:repair:assistant', content: 'New answer', body: { text: 'New answer' } }],
  { preferIncomingContent: true },
);
assert.equal(corrected.length, 1);
assert.equal(corrected[0].content, 'New answer', 'explicit transcript repair must replace corrupted durable text');
assert.equal(corrected[0].body.text, 'New answer');
const duplicateRepair = mergeHistoryWithExistingMessageMetadata([
  { role: 'assistant', _clientRequestId: 'repair', workEndedAt: 500, content: 'New answer', processEntries: [{ type: 'info' }] },
  { role: 'assistant', _clientRequestId: 'repair', workEndedAt: 500, content: 'New answer\n\nOld answer', processEntries: [{ type: 'info' }, { type: 'tool' }] },
], [
  { role: 'assistant', _clientRequestId: 'repair', workEndedAt: 500, content: 'New answer', body: { text: 'New answer' } },
], { preferIncomingContent: true });
assert.equal(duplicateRepair.length, 1, 'repair must not append the old corrupted row as a server-only artifact');
assert.equal(duplicateRepair[0].content, 'New answer');
assert.equal(duplicateRepair[0].processEntries?.length, 2, 'repair must retain the richer saved trace');
const traceRepair = mergeHistoryWithExistingMessageMetadata(
  [{ role: 'assistant', messageId: 'trace-row', content: 'Answer', processEntries: [{ id: 'own' }, { id: 'foreign' }], liveTraceEntries: [{ id: 'foreign-live' }] }],
  [{ role: 'assistant', messageId: 'trace-row', content: 'Answer', processEntries: [{ id: 'own' }], liveTraceEntries: [] }],
  { preferIncomingContent: true, preferIncomingTrace: true },
);
assert.deepEqual(traceRepair[0].processEntries, [{ id: 'own' }], 'explicit trace repair must remove copied tools');
assert.deepEqual(traceRepair[0].liveTraceEntries, []);
const ownershipRepair = mergeHistoryWithExistingMessageMetadata([
  { role: 'user', content: 'First prompt', timestamp: 1 },
  { role: 'assistant', content: 'First answer', timestamp: 2, _clientRequestId: 'first', processEntries: [{ id: 'first-tool' }] },
  { role: 'user', content: 'Second prompt', timestamp: 3 },
  {
    role: 'assistant', content: 'Second answer', timestamp: 4, _clientRequestId: 'second',
    processEntries: [{ id: 'first-tool' }, { id: 'second-tool' }],
    liveTraceEntries: [{ id: 'first-tool' }, { id: 'second-live' }],
  },
], [
  { role: 'user', content: 'First prompt', timestamp: 1 },
  { role: 'assistant', content: 'First answer', timestamp: 2, _clientRequestId: 'first', processEntries: [{ id: 'first-tool' }] },
  { role: 'user', content: 'Second prompt', timestamp: 3 },
  {
    role: 'assistant', content: 'Second answer', timestamp: 4, _clientRequestId: 'second',
    processEntries: [{ id: 'first-tool' }, { id: 'second-tool' }],
    liveTraceEntries: [{ id: 'first-tool' }, { id: 'second-live' }],
  },
], { preserveAllExisting: true });
assert.deepEqual(ownershipRepair[3].processEntries?.map((entry: any) => entry.id), ['second-tool'],
  'a stale mobile sync must not attach an earlier turn’s tool to the next answer');
assert.deepEqual(ownershipRepair[3].liveTraceEntries?.map((entry: any) => entry.id), ['second-live']);
console.log('history reconciliation order, dedupe, and repeat regressions passed');

// Desktop snapshot rows omit the request id the durable server row carries.
// The server copy used to be re-appended at the end: old replies showed up
// after newer turns and three assistant messages appeared in a row.
const desktopServer = [
  { role: 'user', content: 'Q1', timestamp: 1_000, clientRequestId: 'web:s:1' },
  { role: 'assistant', content: 'A1', timestamp: 2_000, clientRequestId: 'web:s:1', processEntries: [{ id: 't1' }] },
  { role: 'user', content: 'Q2', timestamp: 3_000, clientRequestId: 'web:s:2' },
  { role: 'assistant', content: 'A2', timestamp: 4_000, clientRequestId: 'web:s:2', processEntries: [{ id: 't2' }] },
];
const desktopSnapshot = [
  { role: 'user', content: 'Q1', timestamp: 1_000 },
  { role: 'assistant', content: 'A1', timestamp: 2_000, processEntries: [{ id: 't1' }] },
  { role: 'user', content: 'Q2', timestamp: 3_000 },
  { role: 'assistant', content: 'A2', timestamp: 4_000, processEntries: [{ id: 't2' }] },
  { role: 'user', content: 'Q3', timestamp: 5_000 },
];
const desktopMerged = mergeHistoryWithExistingMessageMetadata(desktopServer, desktopSnapshot);
assert.deepEqual(
  desktopMerged.map((m) => `${m.role}:${m.content}`),
  ['user:Q1', 'assistant:A1', 'user:Q2', 'assistant:A2', 'user:Q3'],
  'desktop snapshot without request ids must not re-append server replies after newer turns',
);
assert.equal(desktopMerged[3].clientRequestId, 'web:s:2', 'server request id is adopted by the matching desktop row');
const desktopAgain = mergeHistoryWithExistingMessageMetadata(desktopMerged, desktopSnapshot);
assert.equal(desktopAgain.length, 5, 'repeat saves stay stable');
console.log('history reconciliation desktop snapshot regression passed');

// Transcripts already damaged by the re-append bug heal on the next save.
{
  const damaged = [
    { role: 'user', content: 'Q1', timestamp: 1_000_000 },
    { role: 'assistant', content: 'Answer one is long enough to count', timestamp: 1_060_000 },
    { role: 'user', content: 'Q2', timestamp: 2_000_000 },
    { role: 'assistant', content: 'Answer two is long enough to count', timestamp: 2_060_000 },
    { role: 'user', content: 'Q3', timestamp: 9_000_000 },
    { role: 'assistant', content: 'Answer one is long enough to count', timestamp: 1_070_000, clientRequestId: 'r1', processEntries: [{ id: 'e1' }] },
    { role: 'assistant', content: 'Stray old error reply text here', timestamp: 1_500_000 },
    { role: 'assistant', content: 'Answer three is long enough too', timestamp: 9_060_000 },
  ];
  const healed = repairReappendedAssistantRows(damaged);
  assert.deepEqual(healed.map((m: any) => m.content), [
    'Q1', 'Answer one is long enough to count', 'Stray old error reply text here',
    'Q2', 'Answer two is long enough to count', 'Q3', 'Answer three is long enough too',
  ]);
  assert.equal((healed[1] as any).processEntries.length, 1, 'metadata from the dropped copy is kept');
  const clean = damaged.slice(0, 4);
  assert.equal(repairReappendedAssistantRows(clean), clean, 'healthy history is returned untouched');
}

{
  // A phone that missed a stream chunk saves a copy with a hole in it. It must
  // not become a second reply, and one saved earlier is dropped.
  const answer = Array.from({ length: 60 }, (_, i) => `Line ${i}: a different sentence of the final answer.`).join('\n');
  const holed = answer.slice(0, 900) + answer.slice(1300, 2000);
  const prompt = { role: 'user', content: 'Explain', timestamp: 1_000, clientRequestId: 'holed' };
  const row = (content: string, extra: any = {}) => ({
    role: 'assistant', content, body: { text: content }, timestamp: 1_010, workEndedAt: 5_000, _clientRequestId: 'holed', ...extra,
  });
  const bound = { timestamp: 5_000, clientRequestId: 'holed', taskTurnRuntimeId: 'run', taskTurnStreamId: 'stream' };
  for (const final of [row(answer, { timestamp: 5_000 }), row(answer, bound)]) {
    for (const [stored, sent] of [[[prompt, final], row(holed)], [[prompt, final, row(holed)], row(holed)], [[prompt, final, row(holed)], row(answer)]] as any[]) {
      for (const preserveAllExisting of [true, false]) {
        const merged = mergeHistoryWithExistingMessageMetadata(stored, [prompt, sent], { preserveAllExisting });
        assert.deepEqual(merged.map((m: any) => m.content), ['Explain', answer]);
        assert.equal(merged[1].body.text, answer);
        assert.equal(merged[1].taskTurnRuntimeId, (final as any).taskTurnRuntimeId, 'the task run stays attached');
      }
    }
  }
  const count = (copy: any) => mergeHistoryWithExistingMessageMetadata([prompt, row(answer, bound)], [prompt, copy], { preserveAllExisting: true }).length;
  assert.equal(count(row(holed, { workEndedAt: 4_000 })), 3, 'another part of the turn is kept');
  assert.equal(count(row(holed, { workflowPart: 'before_interruption', messageId: 'steer:before' })), 3, 'a steer segment is kept');
  assert.equal(count(row(`${holed} And something the answer never said, kept as its own reply.`)), 3, 'different text is kept');
  const rows = (saved: string, copy: string) => mergeHistoryWithExistingMessageMetadata([prompt, row(saved, bound), row(copy)], [prompt], { preserveAllExisting: true }).length;
  const [a, b] = ['A', 'B'].map((letter) => letter.repeat(200));
  assert.equal(rows(answer, `${answer.slice(0, 500)}\n\n---\n\n${answer.slice(500, 900)}${answer.slice(1300, 2000)}`), 2, 'the stream keeps divider lines the saved answer drops');
  assert.equal(rows(`${a}BBB!`, `${a}!`), 3, 'a short leftover is not proof');
  assert.equal(rows(`${'A'.repeat(32)}Z${'A'.repeat(40)}C${b}`, `${'A'.repeat(40)}${b}`), 2, 'a repeated passage is matched where it fits');
  assert.equal(rows(`X${'A'.repeat(199)}B!${'B'.repeat(32)}`, `X${'A'.repeat(199)}${'B'.repeat(32)}`), 2, 'a run may overshoot the gap');
  for (const note of ['[Stopped by user]', 'Restart Context Packet', '[Interrupted by gateway restart]']) {
    assert.equal(rows(`${note}\n${answer}`, `${note}\n${holed}`), 3, `${note} rows are kept`);
  }
  console.log('history reconciliation damaged-copy regression passed');
}

{
  // A whole turn displaced to the top of the chat moves back to its time slot,
  // and nothing is dropped.
  const min = 60_000;
  const displaced = [
    { role: 'user', content: 'late prompt', timestamp: 100 * min },
    { role: 'assistant', content: 'late reply that belongs near the end', timestamp: 103 * min },
    { role: 'user', content: 'first prompt', timestamp: 1 * min },
    { role: 'assistant', content: 'first reply for the first prompt', timestamp: 2 * min },
    { role: 'user', content: 'second prompt', timestamp: 50 * min },
    { role: 'assistant', content: 'second reply for the second prompt', timestamp: 51 * min },
  ];
  const healed = repairReappendedAssistantRows(displaced);
  assert.deepEqual(healed.map((m: any) => m.content), [
    'first prompt', 'first reply for the first prompt',
    'second prompt', 'second reply for the second prompt',
    'late prompt', 'late reply that belongs near the end',
  ]);
  console.log('history reconciliation displaced-turn regression passed');
}
