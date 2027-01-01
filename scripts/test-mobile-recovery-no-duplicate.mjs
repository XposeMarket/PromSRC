// Every reconnect (WS snapshot or run recovery) must reuse the live assistant
// row, even when the connection gap froze it, instead of pushing a second row
// and replaying the whole tool stream into it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  canReviveRecoveryTurn, currentSteerIndex, foldDuplicateLiveRows, hasLiveContent, isAdoptedRunCurrent, resolveRecoverySteer, reviveRecoveryTurn, uncoveredJournal,
} from '../web-ui/src/mobile/mobile-restart-continuity.js';

const cid = 'sess_abc_req1';
const user = { role: 'user', _clientRequestId: cid, content: 'go' };
const frozen = { role: 'ai', streaming: false, workEndedAt: 5, workDurationMs: 4, _clientRequestId: cid,
  body: { text: '' }, processEntries: [{ type: 'tool' }], liveTraceEntries: [{ type: 'tool' }] };
assert.equal(canReviveRecoveryTurn([user, frozen], frozen, cid), true, 'frozen owned row is revived');
assert.equal(canReviveRecoveryTurn([user, frozen], frozen, ''), true, 'snapshot without request id still revives the trailing unfinished row');
reviveRecoveryTurn(frozen);
assert.equal(frozen.streaming, true);
assert.equal(frozen.workEndedAt, undefined);

const done = { role: 'ai', streaming: false, _pmFinalReceived: true, _clientRequestId: cid, body: { text: 'answer' } };
assert.equal(canReviveRecoveryTurn([user, done], done, cid), false, 'a finished answer is never revived');
const serverFinal = { role: 'ai', streaming: false, _pmServerAuthoredFinal: true, body: { text: 'x' } };
assert.equal(canReviveRecoveryTurn([user, serverFinal], serverFinal, ''), false);
const stopped = { role: 'ai', streaming: false, _pmAbortAcknowledged: true, _clientRequestId: cid };
assert.equal(canReviveRecoveryTurn([user, stopped], stopped, cid), false, 'stopped turns stay stopped');

const old = { role: 'ai', streaming: false, _clientRequestId: 'other', body: { text: '' } };
assert.equal(canReviveRecoveryTurn([user, old], old, cid), false, 'another request never adopts this row');
const older = { role: 'ai', streaming: false, _clientRequestId: cid, body: { text: '' } };
assert.equal(canReviveRecoveryTurn([older, { role: 'user' }], older, cid), false, 'a row before a newer user turn is not revived');
const historyAnswer = { role: 'ai', streaming: false, workEndedAt: 9, body: { text: 'previous reply' } };
assert.equal(canReviveRecoveryTurn([user, historyAnswer], historyAnswer, ''), false, 'a completed history reply without identity is not revived');
const before = { role: 'ai', streaming: false, workflowPart: 'before_interruption', _clientRequestId: cid };
assert.equal(canReviveRecoveryTurn([user, before], before, cid), false, 'steer before-rows stay frozen');
const errored = { role: 'ai', streaming: false, workEndedAt: 9, errorPresentation: { kind: 'network' }, body: { text: 'Connection lost' } };
assert.equal(canReviveRecoveryTurn([user, errored], errored, ''), true, 'a connection-error row is revived, not duplicated');

const cachedReply = { role: 'ai', streaming: false, body: { text: 'previous reply' } };
assert.equal(canReviveRecoveryTurn([user, cachedReply], cachedReply, ''), false, 'a cached reply without workEndedAt/identity is never revived and wiped');
assert.equal(canReviveRecoveryTurn([user, cachedReply], cachedReply, 'stuck_other_req'), false, 'a stale runtime of another request cannot adopt a cached reply');

// A Goal chat with an old steer: every refresh picked the old steered reply as
// the live row and pushed another "Working for..." row under the real one.
{
  const steer = (id) => ({ role: 'user', workflowPart: 'interruption', workflowGroupId: `chat_steer_${id}`, content: 'steer' });
  const reply = (id, extra) => ({ role: 'ai', workflowPart: 'interruption_response', workflowGroupId: `chat_steer_${id}`, streaming: false, ...extra });
  const ended = { body: { text: 'Paused.' }, workEndedAt: 9 };
  const goalLive = { role: 'ai', streaming: true, messageKind: 'goal_turn', liveTraceEntries: [{ type: 'tool' }] };
  const resume = { role: 'user', content: '/goal resume' };
  const ack = { role: 'ai', streaming: false, _pmFinalReceived: true, body: { text: 'Resumed main-chat goal.' } };
  assert.equal(currentSteerIndex([steer('a'), reply('a', ended), resume, ack, goalLive]), -1, 'a steer from an earlier turn is not the live boundary');
  assert.equal(currentSteerIndex([steer('a'), reply('a', ended), goalLive]), -1, 'the next Goal turn owns the live row once the steered reply ended');
  assert.equal(currentSteerIndex([resume, steer('a')]), 1, 'a steer without a reply yet is the boundary');
  assert.equal(currentSteerIndex([resume, steer('a'), reply('a')]), 1, 'an unfinished steered reply is the boundary');
  assert.equal(currentSteerIndex([resume, steer('a'), reply('a', ended)]), 1, 'a steered reply with nothing after it keeps its boundary');
  assert.equal(currentSteerIndex([steer('a'), reply('a', ended), { role: 'ai', streaming: true, body: { text: '' } }]), 0, 'an empty stray row does not end the steer');

  assert.equal(resolveRecoverySteer([steer('a'), reply('a', ended), resume, ack, goalLive]), null);
  const frozenSource = { role: 'ai', workflowPart: 'before_interruption', workflowGroupId: 'chat_steer_a', _clientRequestId: cid };
  const steered = [user, frozenSource, steer('a')];
  const resumed = resolveRecoverySteer(steered, cid);
  assert.equal(resumed.source, frozenSource);
  assert.equal(resumed.reply, steered[3], 'a live steer without a reply gets one row, after the steer');
  assert.equal(resolveRecoverySteer(steered, cid).reply, steered[3], 'the next refresh reuses that row');
  assert.equal(steered.length, 4);
  assert.equal(resolveRecoverySteer([user, frozenSource, steer('a'), reply('a')], 'other_request'), null, 'another request never adopts it');

  const copy = () => ({ role: 'ai', streaming: true, liveTraceEntries: [{ id: 1 }, { id: 2 }] });
  const merged = [];
  const keep = copy();
  const richer = { ...copy(), liveTraceEntries: [1, 2, 3] };
  const thread = [resume, ack, copy(), richer, keep];
  assert.equal(foldDuplicateLiveRows(thread, keep, (target, source) => merged.push(source)), 2);
  assert.deepEqual(thread, [resume, ack, keep], 'one live row is left, the finished reply stays');
  assert.equal(merged.length, 2, 'every copy is merged before it is removed, whatever its size');
  for (const other of [
    { ...copy(), _clientRequestId: 'other' }, { ...copy(), questionRequest: { id: 'q' } },
    { ...copy(), messageKind: 'delivery' }, { ...copy(), _voiceWorkerLocalTurn: true },
    { ...copy(), workflowPart: 'before_interruption' }, { ...copy(), body: { text: 'a different reply' } }, copy(),
  ].map((row, i, all) => (i === all.length - 1 ? [row, resume] : [row]))) {
    const live = { ...copy(), _clientRequestId: cid, body: { text: 'this reply' } };
    const rows = [user, ...other, live];
    assert.equal(foldDuplicateLiveRows(rows, live), 0, 'rows that are not copies of this turn stay');
  }

  // The run journal and the stream replay carry the same tool calls.
  const call = (id, type = 'tool') => ({ type, extra: { toolCallId: id } });
  const frame = (id, seq, type = 'tool_call') => ({ seq, type, data: { toolCallId: id } });
  const note = (text) => ({ type: 'think', content: text, extra: {} });
  const journal = [note('start'), call('a'), call('a', 'result'), note('mid'), call('b'), note('late')];
  const full = [frame('a', 1), frame('a', 2, 'tool_result'), frame('b', 3)];
  assert.deepEqual(uncoveredJournal(journal, {}, []), journal, 'without a replay the whole journal is used');
  assert.deepEqual(uncoveredJournal(journal, {}, full), [], 'a full replay needs no journal');
  assert.deepEqual(uncoveredJournal(journal, {}, [frame('b', 40)]), journal.slice(0, 4), 'a replay that starts at b keeps everything before it');
  assert.deepEqual(uncoveredJournal(journal, {}, [frame('z', 1)]), journal, 'activity from before a restart is kept in full');
  const painted = { liveTraceEntries: [call('a')] };
  assert.deepEqual(uncoveredJournal([call('a'), call('a', 'result'), note('mid')], painted, []), [call('a', 'result'), note('mid')], 'a painted call does not cover its result or what followed');
  const split = [call('a'), note('mid'), call('b')];
  assert.deepEqual(uncoveredJournal(split, painted, [frame('b', 40)]), [note('mid')], 'split sources do not cover the gap');
  assert.deepEqual(uncoveredJournal(split, {}, [frame('a', 38), frame('b', 40)]), [note('mid')], 'missing replay frames preserve narration');
  assert.deepEqual(uncoveredJournal(split, { liveTraceEntries: split }, []), [], 'one row covers both sides');


  // The next Goal turn runs, but no row of it has arrived yet.
  const doneSteer = [{ ...steer('a'), workflowStreamId: 's1' }, reply('a', { ...ended, _pmFinalReceived: true })];
  assert.equal(currentSteerIndex(doneSteer, { streamId: 's2' }), -1, 'another stream is another turn');
  assert.equal(currentSteerIndex([steer('a'), reply('a', ended)], { startedAt: 20 }), -1, 'a reply that ended before the run started is not its row');
  assert.equal(currentSteerIndex(doneSteer, { streamId: 's1', startedAt: 1 }), 0, 'the same run keeps its steer');
  assert.equal(currentSteerIndex([{ ...steer('a'), workflowStreamId: 's1' }, reply('a')], { streamId: 's2' }), 0, 'an unfinished steered reply survives a restart');

  const foreign = [user, frozenSource, steer('a')];
  assert.equal(resolveRecoverySteer(foreign, 'other_request'), null);
  assert.equal(foreign.length, 3, 'a request that does not own the steer adds no row');

  assert.equal(hasLiveContent({ streaming: true, body: { text: '' }, liveTraceEntries: [1] }), true);
  assert.equal(hasLiveContent({ streaming: true, body: { text: '' }, liveTraceEntries: [] }), false);

  // Recovery awaits the replay; the turn may end and another one start meanwhile.
  const goalRun = { clientRequestId: '', runtimeId: 'r1', streamId: 's1' };
  assert.equal(isAdoptedRunCurrent(goalRun, { ...goalRun }), true);
  assert.equal(isAdoptedRunCurrent(goalRun, { clientRequestId: 'new', runtimeId: 'r2' }), false, 'a new message replaced the Goal turn');
  assert.equal(isAdoptedRunCurrent(goalRun, { clientRequestId: '', runtimeId: 'r2' }), false, 'the next Goal turn replaced it');
  assert.equal(isAdoptedRunCurrent(goalRun, { clientRequestId: '', streamId: 's2' }), false);
  assert.equal(isAdoptedRunCurrent({ clientRequestId: 'q', runtimeId: 'r1' }, { clientRequestId: 'q', runtimeId: 'r2' }), true, 'a restart keeps the request');

  const page = readFileSync(new URL('../web-ui/src/mobile/mobile-chat-page-runtime.js', import.meta.url), 'utf8');
  assert.match(page, /status\?\.active \? resolveRecoverySteer\(activeThread/, 'recovery must scope steers to the running turn');
  assert.match(page, /_mergeMobileAssistantTurnDetails,[^}]*\} from '\.\/chat\/history\/merge\.js'/, 'the fold needs its merge helper; recovery swallows a missing import');
  assert.match(page, /foldDuplicateLiveRows\(activeThread, aiTurn[^\n]*\n\s*const hasLocalLiveHistory = hasLiveContent\(aiTurn\)/, 'the folded row must count as local history, or the replay resets it');
  assert.match(page, /activeRunKind !== 'main_chat_goal'\s*\|\| \(!!status\?\.stream\?\.streamId/, 'a /goal acknowledgement must not close the running Goal turn');
}

console.log('mobile recovery no-duplicate: ok');
