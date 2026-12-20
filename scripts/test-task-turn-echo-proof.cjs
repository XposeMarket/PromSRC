// #1294 desk round 2: a text echo never joins or binds a saved task-turn row
// without an independent identity (same request id). Asserts the actual stored
// rows: a distinct server-only reply keeps its own row and trace, another turn's
// answer is never rewritten, and a saved unbound edited/system steer copy keeps
// the turn unfinished after clean and repeated syncs. Isolated data dir.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (process.argv[2] !== '--fixture') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-turn-echo-'));
  try {
    const child = require('node:child_process').spawnSync(process.execPath, ['--require', 'tsx/cjs', __filename, '--fixture'], {
      stdio: 'inherit', timeout: 90000,
      env: { ...process.env, PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: root, APPDATA: root, HOME: root, USERPROFILE: root } });
    assert.ifError(child.error); assert.equal(child.status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
} else {
  const { mergeHistoryWithExistingMessageMetadata: merge, repairReappendedAssistantRows } = require('../src/gateway/history-reconciliation');
  const { linkedTurnMessages: link } = require('../src/gateway/tasks/task-turn-link');
  const strip = ({ taskTurnRuntimeId, taskTurnStreamId, ...r }) => r;
  const bind = (rt) => ({ taskTurnRuntimeId: rt, taskTurnStreamId: 'st-' + rt });
  const A = { sessionId: 's', runtimeId: 'A' }, B = { sessionId: 's', runtimeId: 'B' };
  const MODES = [];
  for (const preserveAllExisting of [false, true]) for (const preferIncomingTrace of [false, true]) MODES.push({ preserveAllExisting, preferIncomingTrace });
  const ids = (rows) => rows && rows.map((r) => r.messageId);
  const bWork = (r) => (r.processEntries || []).some((t) => t.text === 'B work') || (r.liveTraceEntries || []).some((t) => t.text === 'B trace');
  const leaksB = (r) => r.clientRequestId === 'rB' || r.taskTurnRuntimeId === 'B' || bWork(r);
  const row = (rows, id) => rows.filter((r) => r.messageId === id);

  // Verdict P1/P2: saved [uA,a1,uB,b1], b1 server-only (trace, rB). A truncated
  // desktop sync of the first three rows must keep b1 as its own row and never
  // move rB, B work or B's binding onto a1. Both with A plain and A bound.
  for (const answer of ['Done.', 'All done, the deploy finished and the checks are green.']) {
    // Fully unbound long equal replies are the legacy re-append heal's business
    // (repairReappendedAssistantRows), outside task-turn scope: short answer only.
    for (const [aBound, bBound] of [[false, true], [true, true], ...(answer.length < 20 ? [[false, false]] : [])]) {
      const a = aBound ? bind('A') : {};
      const bb = bBound ? bind('B') : {};
      const uA = { ...a, role: 'user', content: 'first', messageId: 'uA', timestamp: 1000 };
      const a1 = { ...a, role: 'assistant', content: answer, messageId: 'a1', timestamp: 2000 };
      const uB = { ...bb, role: 'user', content: 'second', messageId: 'uB', clientRequestId: 'rB', timestamp: 3000 };
      const b1 = { ...bb, role: 'assistant', content: answer, messageId: 'b1', clientRequestId: 'rB', timestamp: 4000,
        processEntries: [{ id: 'pB', text: 'B work' }], liveTraceEntries: [{ id: 'tB', text: 'B trace' }] };
      for (const o of MODES) {
        let saved = [uA, a1, uB, b1];
        for (const sync of [1, 2]) {
          saved = merge(saved, [uA, a1, uB].map(strip), o);
          const label = `truncated aBound=${aBound} bBound=${bBound} ${JSON.stringify(o)} '${answer.slice(0, 8)}' sync=${sync}`;
          assert.equal(row(saved, 'a1').length, 1, 'a1 kept once ' + label);
          assert.equal(leaksB(row(saved, 'a1')[0]), false, 'a1 never gets B request/trace/binding ' + label);
          assert.equal(row(saved, 'b1').length, 1, 'distinct server-only b1 kept ' + label);
          assert.equal(bWork(row(saved, 'b1')[0]), true, 'b1 keeps its own trace ' + label);
          if (bBound) assert.deepEqual(ids(link(B, 's', saved, { requireFinal: true })), ['uB', 'b1'], 'B stays [uB,b1] ' + label);
          const pickedA = link(A, 's', saved, { requireFinal: true });
          if (aBound) assert.deepEqual(ids(pickedA), ['uA', 'a1'], 'A stays [uA,a1] ' + label);
          else assert.equal(pickedA, null, label);
        }
      }
    }
  }

  // The missing-request fixture: no amount of equal text or timing proves identity.
  for (const o of MODES) for (const req of [undefined, 'rB']) {
    const uA = { ...bind('A'), role:'user', messageId:'uA', timestamp:100, content:'first', clientRequestId:'rA' };
    const a1 = { ...bind('A'), role:'assistant', messageId:'a1', timestamp:130, content:'Done.', clientRequestId:'rA', processEntries:[{text:'A work'}] };
    const uB = { ...bind('B'), role:'user', messageId:'uB', timestamp:180, content:'second', clientRequestId:'rB' };
    const b1 = { role:'assistant', messageId:'b1', timestamp:200, content:'Done.', clientRequestId:req, processEntries:[{text:'B work'}] };
    let saved = [uA, a1, uB];
    for (const sync of [1,2]) {
      saved = merge(saved, [uA,uB,b1].map(strip), o);
      assert.deepEqual(ids(link(A,'s',saved,{requireFinal:true})), ['uA','a1']);
      assert.equal(row(saved,'a1')[0].processEntries[0].text,'A work');
      assert.equal(row(saved,'b1').length,1);
      assert.equal(row(saved,'b1')[0].taskTurnRuntimeId,undefined);
      // Once the server saves B, the request-only echo joins B, not A.
      if (req) {
        const stamped = saved.map(r => r.messageId === 'b1' ? {...r,...bind('B')} : r);
        const joined = merge(stamped,[uA,uB,{...b1,messageId:undefined}].map(strip),o);
        assert.deepEqual(ids(link(B,'s',joined,{requireFinal:true})),['uB','b1']);
      }
    }
  }
  // Unidentified copies may only join other unbound rows.
  {
    const uB = { ...bind('B'), role: 'user', content: 'second', messageId: 'uB', clientRequestId: 'rB', timestamp: 3000 };
    const b1 = { ...bind('B'), role: 'assistant', content: 'Done.', messageId: 'b1', clientRequestId: 'rB', timestamp: 4000,
      processEntries: [{ id: 'pB', text: 'B work' }] };
    let saved = [uB, b1];
    for (const sync of [1, 2]) {
      saved = merge(saved, [uB, { role: 'assistant', content: 'Done.', timestamp: 4000 }].map(strip), {});
      assert.equal(saved.filter((r) => r.role === 'assistant').length, 2, 'id-less copy remains separate ' + sync);
      assert.equal(link(B, 's', saved, { requireFinal: true })?.length, 2, 'desktop echo keeps B linked ' + sync);
    }
  }

  // An id-less desktop echo equal to two saved bound answers is ambiguous: it may
  // be represented, but it never binds to either turn.
  {
    const uA = { ...bind('A'), role: 'user', content: 'first', messageId: 'uA', clientRequestId: 'rA', timestamp: 1000 };
    const a1 = { ...bind('A'), role: 'assistant', content: 'Done.', messageId: 'a1', clientRequestId: 'rA', timestamp: 2000, processEntries: [{ text: 'A work' }] };
    const uB = { ...bind('B'), role: 'user', content: 'second', messageId: 'uB', clientRequestId: 'rB', timestamp: 3000 };
    const b1 = { ...bind('B'), role: 'assistant', content: 'Done.', messageId: 'b1', clientRequestId: 'rB', timestamp: 4000, processEntries: [{ text: 'B work' }] };
    const saved = merge([uA, a1, uB, b1], [uA, uB, { role: 'assistant', content: 'Done.', timestamp: 4000 }].map(strip), {});
    for (const turn of [A, B]) {
      const picked = link(turn, 's', saved, { requireFinal: true });
      assert.equal(!!picked && picked.some((r) => !r.messageId), false, 'ambiguous id-less echo never binds ' + turn.runtimeId);
    }
  }

  // Opus P1: saved [uA,a1,uB] (A bound, a1 has no request id) and the incoming
  // snapshot carries B's new answer b1 with the same text. b1 is never joined
  // onto a1: a1 keeps its id, binding and empty trace; b1 is its own row.
  {
    const uA = { ...bind('A'), role: 'user', content: 'prompt', messageId: 'uA', timestamp: 100 };
    const a1 = { ...bind('A'), role: 'assistant', content: 'Done.', messageId: 'a1', timestamp: 130 };
    const uB = { ...bind('B'), role: 'user', content: 'another', messageId: 'uB', clientRequestId: 'rB', timestamp: 180 };
    const b1 = { role: 'assistant', content: 'Done.', clientRequestId: 'rB', messageId: 'b1', timestamp: 200, processEntries: [{ text: 'B work' }] };
    for (const o of [...MODES, { preserveAllExisting: true, preferIncomingContent: true }]) {
      let saved = [uA, a1, uB];
      for (const sync of [1, 2]) {
        saved = merge(saved, [uA, uB, b1].map(strip), o);
        const label = `pending B ${JSON.stringify(o)} sync=${sync}`;
        assert.equal(row(saved, 'b1').length, 1, 'b1 is its own row ' + label);
        assert.equal(bWork(row(saved, 'b1')[0]), true, label);
        assert.notEqual(row(saved, 'b1')[0].taskTurnRuntimeId, 'A', 'b1 never bound to A ' + label);
        const pickedA = link(A, 's', saved, { requireFinal: true });
        assert.equal(!!pickedA && pickedA.some(leaksB), false, 'A never shows B ' + label);
        if (o.preserveAllExisting) {
          assert.equal(row(saved, 'a1').length, 1, label);
          assert.equal(leaksB(row(saved, 'a1')[0]), false, 'a1 untouched ' + label);
          assert.deepEqual(ids(pickedA), ['uA', 'a1'], 'A keeps its own answer ' + label);
        }
      }
    }
  }

  // Opus P2: reverse order [uB,b1,uA,a1] and an id-less echo carrying rB. The echo
  // is b1 (same request id), never the unbound a1: a1 keeps identity and trace.
  {
    const uB = { ...bind('B'), role: 'user', content: 'second', messageId: 'uB', clientRequestId: 'rB', timestamp: 3000 };
    const b1 = { ...bind('B'), role: 'assistant', content: 'Done.', messageId: 'b1', clientRequestId: 'rB', timestamp: 4000,
      processEntries: [{ id: 'pB', text: 'B work' }] };
    const uA = { role: 'user', content: 'first', messageId: 'uA', timestamp: 4500 };
    const a1 = { role: 'assistant', content: 'Done.', messageId: 'a1', timestamp: 4600, processEntries: [{ id: 'pA', text: 'A work' }] };
    const echo = { role: 'assistant', content: 'Done.', clientRequestId: 'rB', timestamp: 4000 };
    for (const o of MODES) for (const incoming of [[uB, echo], [uB, echo, uA, a1]]) {
      let saved = [uB, b1, uA, a1];
      for (const sync of [1, 2]) {
        saved = merge(saved, incoming.map(strip), o);
        const label = `reverse ${JSON.stringify(o)} n=${incoming.length} sync=${sync}`;
        const a = row(saved, 'a1');
        if (o.preserveAllExisting || incoming.length === 4) {
          assert.equal(a.length, 1, label);
          assert.equal(a[0].clientRequestId, undefined, 'a1 never takes rB ' + label);
          assert.equal(bWork(a[0]), false, 'a1 never takes B work ' + label);
          assert.equal((a[0].processEntries || []).some((t) => t.text === 'A work'), true, 'a1 keeps A work ' + label);
        }
        assert.equal(saved.filter((r) => r.role === 'assistant' && bWork(r) && r.messageId !== 'b1' && r.messageId).length, 0, label);
      }
    }
  }

  // Verdict P2: saved same-ID unbound copy (edited, or a system copy) beside a
  // bound steer, in either order. Cold selection fails closed and the turn stays
  // unfinished after a clean sync and a repeated one. Identical copies stay linked.
  {
    const u = { ...bind('A'), role: 'user', messageId: 'u', content: 'prompt', timestamp: 100 };
    const s = { ...bind('A'), role: 'user', messageId: 'chat-steer:e', steerEventId: 'e', workflowPart: 'interruption', content: 'blue', timestamp: 120 };
    const f = { ...bind('A'), role: 'assistant', messageId: 'f', content: 'Done.', timestamp: 130 };
    const cases = [
      ['edited after', [u, s, { ...strip(s), content: 'red' }, f], false],
      ['edited before', [u, { ...strip(s), content: 'red' }, s, f], false],
      ['system before', [u, { ...strip(s), channel: 'system' }, s, f], false],
      ['system after', [u, s, { ...strip(s), channel: 'system' }, f], false],
      ['identical copy', [u, s, strip(s), f], true],
    ];
    for (const [name, saved0, linked] of cases) {
      const cold = link(A, 's', saved0, { requireFinal: true });
      if (!linked) assert.equal(cold, null, 'cold fails closed ' + name);
      for (const o of [...MODES, { preserveAllExisting: true, preferIncomingContent: true }]) {
        let saved = saved0;
        for (const sync of [1, 2]) {
          saved = merge(saved, [u, s, f].map(strip), o);
          const picked = link(A, 's', saved, { requireFinal: true });
          const label = `${name} ${JSON.stringify(o)} sync=${sync}`;
          if (linked) assert.deepEqual(ids(picked), ['u', 'chat-steer:e', 'f'], 'identical copy stays linked ' + label);
          else assert.equal(picked, null, 'conflicting saved copy never finishes the turn ' + label);
        }
      }
    }
  }

  // Opus P3: long re-appended copies, one bound and one unbound, fold only when the
  // request id proves one reply; without that proof both rows stay.
  {
    const text = 'All done, the deploy finished and the checks are green.';
    const bound = { ...bind('A'), role: 'assistant', content: text, messageId: 'x1', clientRequestId: 'rX', timestamp: 2000 };
    const u2 = { role: 'user', content: 'next', messageId: 'u2', timestamp: 3000 };
    const proven = repairReappendedAssistantRows([{ role: 'user', content: 'go', messageId: 'u1', timestamp: 1000 }, bound, u2,
      { role: 'assistant', content: text, messageId: 'x1-copy', clientRequestId: 'rX', timestamp: 2000 }]);
    assert.equal(proven.filter((r) => r.content === text).length, 1, 'proven copy folds');
    assert.equal(proven.find((r) => r.content === text).taskTurnRuntimeId, 'A', 'fold keeps the binding');
    const unproven = repairReappendedAssistantRows([{ role: 'user', content: 'go', messageId: 'u1', timestamp: 1000 }, bound, u2,
      { role: 'assistant', content: text, messageId: 'y1', timestamp: 2000 }]);
    assert.equal(unproven.filter((r) => r.content === text).length, 2, 'unproven copy never folds into a bound row');
  }

  // Persistence: real session store, flush + reread from disk across two syncs.
  const session = require('../src/gateway/session');
  const id = 'fixture_turn_echo_proof';
  session.getSession(id);
  const uA = { ...bind('A'), role: 'user', content: 'prompt', messageId: 'uA', timestamp: 100 };
  const a1 = { ...bind('A'), role: 'assistant', content: 'Done.', messageId: 'a1', timestamp: 130 };
  const uB = { ...bind('B'), role: 'user', content: 'another', messageId: 'uB', clientRequestId: 'rB', timestamp: 180 };
  session.replaceHistory(id, [uA, a1, uB]);
  assert.equal(session.flushSession(id), true);
  for (const sync of [1, 2]) {
    const stored = session.getSession(id).history;
    session.replaceHistory(id, merge(stored, [uA, uB, { role: 'assistant', content: 'Done.', clientRequestId: 'rB', messageId: 'b1',
      timestamp: 200, processEntries: [{ text: 'B work' }] }].map(strip), { preserveAllExisting: true }));
    assert.equal(session.flushSession(id), true);
    const disk = JSON.parse(fs.readFileSync(session.getSessionPath(id), 'utf8')).history;
    assert.deepEqual(ids(link(A, 's', disk, { requireFinal: true })), ['uA', 'a1'], 'A survives flush/reload ' + sync);
    assert.equal(leaksB(disk.find((r) => r.messageId === 'a1')), false, 'a1 on disk never gets B ' + sync);
    assert.equal(bWork(disk.find((r) => r.messageId === 'b1')), true, 'b1 on disk keeps B work ' + sync);
  }
  console.log('PASS #1294 echo proof: truncated server-only reply x2 lengths x A plain/bound x4 modes x2 syncs, pending B answer, reverse id-less echo, saved edited/system steer copies both orders, bound/unbound fold proof, flush/reload');
  process.exit(0);
}
