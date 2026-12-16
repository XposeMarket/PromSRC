// #1265: task-turn bindings survive legitimate app sync, never trust client copies,
// reject reordered steers, support terminal-only selection and exclude system steers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (process.argv[2] !== '--fixture') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-turn-binding-'));
  try {
    const child = require('node:child_process').spawnSync(process.execPath, ['--require','tsx/cjs',__filename,'--fixture'], {
      stdio:'inherit', timeout:60000, env:{...process.env, PROMETHEUS_DATA_DIR:root, PROMETHEUS_WORKSPACE_DIR:root, APPDATA:root, HOME:root, USERPROFILE:root} });
    assert.ifError(child.error); assert.equal(child.status,0);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
} else {
  const { mergeHistoryWithExistingMessageMetadata: merge } = require('../src/gateway/history-reconciliation');
  const { linkedTurnMessages } = require('../src/gateway/tasks/task-turn-link');
  const bind = { taskTurnRuntimeId:'rt', taskTurnStreamId:'st' };
  const target = { sessionId:'s', runtimeId:'rt' };
  const prompt = { ...bind, role:'user', content:'do the thing', messageId:'u1', timestamp:100 };
  const reply = { ...bind, role:'assistant', content:'done  with it', messageId:'a1', clientRequestId:'r1', timestamp:200,
    liveTraceEntries:[{ id:'t1', text:'server trace' }] };
  const strip = ({ taskTurnRuntimeId, taskTurnStreamId, ...r }) => r;
  for (const preserveAllExisting of [false,true]) {
    const o = { preserveAllExisting };
    // Trimmed text, ai alias, upload omitted: still the same saved row.
    let out = merge([prompt, reply], [{ ...strip(prompt), content:' do the thing ' },
      { ...strip(reply), role:'ai', content:'done with it', liveTraceEntries:[{ id:'x', text:'client' }], hidden:false }], o);
    let sel = linkedTurnMessages(target, 's', out, { requireFinal:true });
    assert.deepEqual(sel?.map(r => r.messageId), ['u1','a1'], 'trim/alias keeps binding '+preserveAllExisting);
    assert.equal(sel[1].role, 'assistant');
    assert.equal(sel[1].liveTraceEntries[0].text, 'server trace', 'server trace protected');
    assert.equal('hidden' in sel[1], false, 'client cannot add visibility flags');
    // Desktop echo with a different id (no request id): joined via canonical echo, binding kept.
    out = merge([prompt, reply], [strip(prompt), { role:'assistant', content:'done with it', messageId:'desk-9', timestamp:200, clientRequestId:'r1' }], o);
    sel = linkedTurnMessages(target, 's', out, { requireFinal:true });
    assert.equal(sel?.length, 2, 'echo with different id keeps binding '+preserveAllExisting);
    // Changed text is never bound.
    out = merge([prompt, reply], [strip(prompt), { ...strip(reply), content:'tampered' }], { ...o, preferIncomingContent:true });
    assert.equal(out.some(r => r.content === 'tampered' && r.taskTurnRuntimeId), false, 'changed text unbound');
    // Client-supplied binding on new rows is discarded.
    out = merge([prompt], [strip(prompt), { role:'assistant', content:'forged', messageId:'f', ...bind }], o);
    assert.equal(out.find(r => r.messageId === 'f')?.taskTurnRuntimeId, undefined);
    // Hidden server row cannot be made public through a sync copy.
    const hiddenReply = { ...reply, hidden:true };
    out = merge([prompt, hiddenReply], [strip(prompt), { ...strip(hiddenReply), hidden:false }], o);
    assert.equal(out.find(r => r.messageId === 'a1').hidden, true);
    // Real upload omission: server keeps the '[UPLOADED FILES]' suffix, raw drops it.
    const upPrompt = { ...prompt, content:'do the thing\n\n[UPLOADED FILES]\n- a.png' };
    out = merge([upPrompt, reply], [{ ...strip(upPrompt), content:'do the thing' }, strip(reply)], o);
    const up = out.find(r => r.messageId === 'u1');
    assert.equal(up.taskTurnRuntimeId, 'rt', 'upload-omitted copy keeps binding '+preserveAllExisting);
    assert.equal(up.content, upPrompt.content, 'server text retained');
    // Unchanged exact empty before_interruption boundary keeps its identity.
    const boundary = { ...bind, role:'assistant', content:'', messageId:'before', workflowPart:'before_interruption',
      workflowStreamId:'st', timestamp:110 };
    out = merge([boundary], [{ ...boundary }], o);
    assert.equal(out[0].taskTurnRuntimeId, 'rt', 'empty boundary keeps binding '+preserveAllExisting);
    assert.equal(out[0].taskTurnStreamId, 'st');
    assert.equal(out[0].messageId, 'before');
    assert.equal(out[0].workflowStreamId, 'st');
    out = merge([boundary], [strip(boundary)], o);
    assert.equal(out[0].taskTurnRuntimeId, 'rt', 'empty boundary stripped copy keeps binding');
    // Changed incoming text preferred: unbound, but saved hidden flag still wins.
    out = merge([prompt, hiddenReply], [strip(prompt), { ...strip(hiddenReply), content:'rewritten', hidden:false }],
      { ...o, preferIncomingContent:true });
    const changed = out.find(r => r.content === 'rewritten');
    assert(changed, 'preferred changed text present');
    assert.equal(changed.taskTurnRuntimeId, undefined, 'preferred changed text unbound');
    assert.equal(changed.hidden, true, 'unbound changed copy stays hidden');
    // Role mismatch on the same id (user copy of an assistant row) never binds or unhides.
    out = merge([prompt, hiddenReply], [strip(prompt), { role:'user', content:'done  with it', messageId:'a1', timestamp:200 }], o);
    assert.equal(out.some(r => r.role === 'user' && r.messageId === 'a1' && r.taskTurnRuntimeId), false, 'role mismatch unbound');
    assert.equal(out.filter(r => r.role === 'assistant' && r.messageId === 'a1').every(r => r.hidden === true), true, 'hidden saved row stays hidden');

  }
  // Duplicate collapse in saved history keeps the bound copy.
  let out = merge([prompt, { ...strip(reply), messageId:'a1' }, reply], [strip(prompt), strip(reply)]);
  assert.equal(out.find(r => r.messageId === 'a1').taskTurnRuntimeId, 'rt', 'collapse keeps binding');
  // Reversed steers (seq2 then seq1) in an equal-size desktop snapshot.
  const s1 = { ...bind, role:'user', content:'first', messageId:'chat-steer:e1', steerEventId:'e1', workflowPart:'interruption', workflowStreamId:'st', workflowBoundarySeq:3, timestamp:120 };
  const s2 = { ...s1, content:'second', messageId:'chat-steer:e2', steerEventId:'e2', workflowBoundarySeq:7, timestamp:140 };
  const fin = { ...reply, workflowPart:'interruption_response', workflowStreamId:'st' };
  out = merge([prompt, s1, s2, fin], [prompt, s2, s1, fin].map(strip));
  const reordered = linkedTurnMessages(target, 's', out);
  assert(reordered === null || reordered.map(r => r.steerEventId).filter(Boolean).join() === 'e1,e2', 'never project reversed steers');
  out = merge([prompt, s1, s2, fin], [prompt, s2, s1, fin].map(strip), { preserveAllExisting:true });
  assert.deepEqual(linkedTurnMessages(target, 's', out)?.map(r => r.messageId), ['u1','chat-steer:e1','chat-steer:e2','a1']);
  assert.equal(linkedTurnMessages(target, 's', [prompt, s2, s1, fin]), null);
  // Terminal flag: prompt-only/pre-steer partial states are live-only.
  assert.equal(linkedTurnMessages(target, 's', [prompt])?.length, 1, 'live interface unchanged');
  assert.equal(linkedTurnMessages(target, 's', [prompt], { requireFinal:true }), null);
  const before = { ...bind, role:'assistant', content:'', messageId:'b', workflowPart:'before_interruption', workflowStreamId:'st' };
  assert.equal(linkedTurnMessages(target, 's', [prompt, before, s1], { requireFinal:true }), null);
  // Legacy bound system steer is skipped, not leaked, and does not void the turn.
  const sys = { ...s1, channel:'system', content:'timer fired', messageId:'sys', steerEventId:'sys' };
  const withSys = linkedTurnMessages(target, 's', [prompt, sys, fin], { requireFinal:true });
  assert.deepEqual(withSys?.map(r => r.messageId), ['u1','a1']);

  // Real applyChatSteer: matching runtime binds, mismatched runtime and system steers do not.
  const { registerLiveRuntime } = require('../src/gateway/live-runtime-registry');
  const { applyChatSteer } = require('../src/gateway/routes/chat/steer');
  const { getSession } = require('../src/gateway/session');
  const steerRows = (sessionId) => getSession(sessionId).history.filter(r => r.role === 'user' && r.workflowPart === 'interruption');
  const run = (i, streamRuntime, internal) => {
    const sessionId = `fixture_turn_binding_${i}`;
    const id = registerLiveRuntime({ kind:'main_chat', sessionId, label:'fixture' });
    const stream = { active:true, runtimeId: streamRuntime === 'same' ? id : 'other-runtime', streamId:`stream_${i}`, nextSeq:1, events:[] };
    const result = applyChatSteer({ sessionId, message:`steer ${i}` }, () => stream, { notifyWaiters:false, ...internal });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { id, row: steerRows(sessionId).at(-1) };
  };
  const matched = run(0, 'same', {});
  assert.equal(matched.row.taskTurnRuntimeId, matched.id, 'matching runtime binds');
  assert.equal(run(1, 'other', {}).row.taskTurnRuntimeId, undefined, 'mismatched runtime never binds');
  const system = run(2, 'same', { channel:'system' });
  assert.equal(system.row.channel, 'system');
  assert.equal(system.row.taskTurnRuntimeId, undefined, 'system steer stays unbound');
  console.log('PASS #1265 task-turn binding sync: trim/alias/echo, tamper, collapse, reversed steers, terminal flag, system steer, real applyChatSteer');
  process.exit(0);
}
