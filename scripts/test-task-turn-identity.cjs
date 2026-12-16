// #1294 desk round 1: a task turn binds only through a proven saved identity.
// Equal answers across turns never trade rows, edited/omitted/conflicting steers
// never yield a finished turn, server privacy markers survive every sync, and the
// cold (pre-sync) selector fails closed. Runs against an isolated data dir.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (process.argv[2] !== '--fixture') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-turn-identity-'));
  try {
    const child = require('node:child_process').spawnSync(process.execPath, ['--require', 'tsx/cjs', __filename, '--fixture'], {
      stdio: 'inherit', timeout: 90000,
      env: { ...process.env, PROMETHEUS_DATA_DIR: root, PROMETHEUS_WORKSPACE_DIR: root, APPDATA: root, HOME: root, USERPROFILE: root } });
    assert.ifError(child.error); assert.equal(child.status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
} else {
  const { mergeHistoryWithExistingMessageMetadata: merge } = require('../src/gateway/history-reconciliation');
  const { linkedTurnMessages: link } = require('../src/gateway/tasks/task-turn-link');
  const strip = ({ taskTurnRuntimeId, taskTurnStreamId, ...r }) => r;
  const bind = (rt) => ({ taskTurnRuntimeId: rt, taskTurnStreamId: 'st-' + rt });
  const A = { sessionId: 's', runtimeId: 'A' }, B = { sessionId: 's', runtimeId: 'B' };
  const MODES = [];
  for (const preserveAllExisting of [false, true]) for (const preferIncomingTrace of [false, true]) MODES.push({ preserveAllExisting, preferIncomingTrace });
  const ids = (rows) => rows && rows.map((r) => r.messageId);
  const leak = (rows) => !!rows && rows.some((r) => r.messageId === 'b1' || r.clientRequestId === 'rB'
    || (r.liveTraceEntries || []).some((t) => t.text === 'B trace') || (r.processEntries || []).some((t) => t.text === 'B work'));

  // P1: equal answers in two turns. a1 has no request id; b1 has rB and B's trace.
  for (const answer of ['Done.', 'All done, the deploy finished and the checks are green.']) {
    const uA = { ...bind('A'), role: 'user', content: 'first task', messageId: 'uA', timestamp: 1000 };
    const a1 = { ...bind('A'), role: 'assistant', content: answer, messageId: 'a1', timestamp: 2000 };
    const uB = { ...bind('B'), role: 'user', content: 'second task', messageId: 'uB', clientRequestId: 'rB', timestamp: 3000 };
    const b1 = { ...bind('B'), role: 'assistant', content: answer, messageId: 'b1', clientRequestId: 'rB', timestamp: 4000,
      liveTraceEntries: [{ id: 'tB', text: 'B trace' }], processEntries: [{ id: 'pB', text: 'B work' }] };
    for (const o of MODES) {
      const mode = `${JSON.stringify(o)} '${answer.slice(0, 12)}'`;
      for (const incoming of [[uB, b1], [uB, { ...b1, messageId: undefined }], [uA, a1, uB, b1], [uA, { ...a1, messageId: 'desk-a' }, uB, b1]]) {
        let saved = [uA, a1, uB, b1];
        for (const sync of [1, 2]) {
          saved = merge(saved, incoming.map(strip), o);
          const label = `${mode} incoming=${ids(incoming).join(',')} sync=${sync}`;
          const pickedA = link(A, 's', saved, { requireFinal: true });
          assert.equal(leak(pickedA), false, 'runtime A never gets B row/request/trace ' + label);
          if (o.preserveAllExisting || incoming.length === 4) {
            if (pickedA) assert.deepEqual(ids(pickedA)[0], 'uA', label);
          }
          const pickedB = link(B, 's', saved, { requireFinal: true });
          if (pickedB) {
            assert.equal(pickedB.at(-1).clientRequestId, 'rB', 'B final is b1 ' + label);
            assert.equal(pickedB.some((r) => r.messageId === 'a1'), false, label);
          }
          // Exact identities must keep both turns linked when the copy carries them.
          if (incoming.length === 4 && incoming[1] === a1 && incoming[3] === b1 && o.preserveAllExisting) {
            assert.deepEqual(ids(pickedA), ['uA', 'a1'], 'exact keys keep A ' + label);
            assert.deepEqual(ids(pickedB), ['uB', 'b1'], 'exact keys keep B ' + label);
          }
        }
      }
      // Steward repro exactly: preserve sync of only [uB,b1] keeps both turns intact.
      if (o.preserveAllExisting) {
        let saved = [uA, a1, uB, b1];
        for (const sync of [1, 2]) {
          saved = merge(saved, [uB, b1].map(strip), o);
          assert.deepEqual(ids(link(A, 's', saved, { requireFinal: true })), ['uA', 'a1'], 'A intact ' + mode + ' sync ' + sync);
          assert.deepEqual(ids(link(B, 's', saved, { requireFinal: true })), ['uB', 'b1'], 'B intact ' + mode + ' sync ' + sync);
          assert.equal(saved.find((r) => r.messageId === 'a1').clientRequestId, undefined, 'a1 never takes rB ' + mode);
        }
      }
    }
  }

  // A text echo with no merge key binds only when it is the sole possible source.
  // Saved B before A, so the newest text match is A's a1: it must not take rB.
  {
    const uB = { ...bind('B'), role: 'user', content: 'second task', messageId: 'uB', clientRequestId: 'rB', timestamp: 1000 };
    const b1 = { ...bind('B'), role: 'assistant', content: 'Done.', messageId: 'b1', clientRequestId: 'rB', timestamp: 1500 };
    const uA = { ...bind('A'), role: 'user', content: 'first task', messageId: 'uA', timestamp: 1800 };
    const a1 = { ...bind('A'), role: 'assistant', content: 'Done.', messageId: 'a1', timestamp: 2000 };
    const echo = { role: 'assistant', content: 'Done.', clientRequestId: 'rB', timestamp: 1600 };
    for (const o of MODES) {
      let saved = [uB, b1, uA, a1];
      for (const sync of [1, 2]) {
        saved = merge(saved, [uB, echo, uA].map(strip), o);
        const label = `echo ${JSON.stringify(o)} sync=${sync}`;
        assert.equal(leak(link(A, 's', saved)), false, 'ambiguous echo never binds to A ' + label);
        assert.equal(saved.some((r) => r.taskTurnRuntimeId === 'A' && r.clientRequestId === 'rB'), false, label);
      }
    }
    // A unique echo still proves its saved row (desktop copy, other id, same request).
    const out = merge([uB, b1], [strip(uB), { ...echo, messageId: 'desk-b' }]);
    assert.deepEqual(link(B, 's', out, { requireFinal: true })?.map((r) => r.clientRequestId), ['rB', 'rB'], 'unique echo keeps binding');
  }

  // P2: an edited, omitted or conflicting steer never yields a finished [prompt, final].
  const u = { ...bind('A'), role: 'user', content: 'do it', messageId: 'u', timestamp: 100 };
  const s = { ...bind('A'), role: 'user', content: 'use the blue one', messageId: 'chat-steer:e1', steerEventId: 'e1',
    workflowPart: 'interruption', workflowStreamId: 'st-A', workflowBoundarySeq: 2, timestamp: 110 };
  const f = { ...bind('A'), role: 'assistant', content: 'Used the blue one.', messageId: 'f', clientRequestId: 'r1',
    workflowPart: 'interruption_response', workflowStreamId: 'st-A', timestamp: 120 };
  const full = [u, s, f];
  assert.deepEqual(ids(link(A, 's', merge(full, full.map(strip)), { requireFinal: true })), ['u', 'chat-steer:e1', 'f'], 'clean sync stays linked');
  const edited = { ...s, content: 'use the red one' };
  const conflict = { ...s, messageId: 'local-steer', content: 'use the red one' };
  const cases = {
    'edited steer (preferIncomingContent)': [u, edited, f],
    'omitted steer': [u, f],
    'conflicting unbound copy after': [u, s, conflict, f],
    'conflicting unbound copy before': [u, conflict, s, f],
    'system copy of the steer': [u, s, { ...s, messageId: 'sys-copy', channel: 'system' }, f],
  };
  for (const [name, incoming] of Object.entries(cases)) {
    for (const o of MODES) for (const preferIncomingContent of [false, true]) {
      const opts = { ...o, preferIncomingContent };
      let saved = full;
      for (const sync of [1, 2]) {
        saved = merge(saved, incoming.map(strip), opts);
        const label = `${name} ${JSON.stringify(opts)} sync=${sync}`;
        const picked = link(A, 's', saved, { requireFinal: true });
        if (name === 'omitted steer' && opts.preserveAllExisting) {
          // Preserve mode keeps the saved steer, so the turn is still complete.
          assert.deepEqual(ids(picked), ['u', 'chat-steer:e1', 'f'], label);
          continue;
        }
        if (name === 'edited steer (preferIncomingContent)' && !preferIncomingContent) {
          assert.deepEqual(picked && picked.map((r) => r.content), ['do it', 'use the blue one', 'Used the blue one.'], 'saved text wins ' + label);
          continue;
        }
        assert.equal(picked, null, 'no finished turn without its saved correction: ' + label);
        if (/copy/.test(name)) {
          // The stored rows themselves fail closed, not just this selector.
          assert.equal(saved.some((r) => r.taskTurnRuntimeId === 'A'), false, 'conflicting copy unbinds the stored turn ' + label);
        }
      }
    }
  }
  // Omitted final keeps a partial live turn (prompt + steer) but never a terminal one.
  const noFinal = merge(full, [u, s].map(strip));
  assert.deepEqual(ids(link(A, 's', noFinal)), ['u', 'chat-steer:e1'], 'proven prefix stays partial');
  assert.equal(link(A, 's', noFinal, { requireFinal: true }), null);

  // Visibility: private/internal markers (top level and nested) survive every sync.
  for (const marker of [{ presentationKind: 'private' }, { visibility: 'internal' }, { extra: { visibility: 'private' } },
    { extra: { presentationKind: 'internal', note: 'kept' } }, { reasoningKind: 'private' }]) {
    const pf = { ...f, ...marker };
    for (const o of MODES) {
      let saved = [u, s, pf];
      for (const sync of [1, 2]) {
        saved = merge(saved, [u, s, { ...strip(pf), presentationKind: undefined, visibility: undefined, reasoningKind: undefined, extra: { note: 'client' } }], o);
        const label = `${JSON.stringify(marker)} ${JSON.stringify(o)} sync=${sync}`;
        const row = saved.find((r) => r.messageId === 'f');
        for (const [k, v] of Object.entries(marker)) {
          if (k === 'extra') for (const [nk, nv] of Object.entries(v)) { if (nk !== 'note') assert.equal(row.extra?.[nk], nv, 'nested marker kept ' + label); }
          else assert.equal(row[k], v, 'marker kept ' + label);
        }
        assert.equal(link(A, 's', saved, { requireFinal: true }), null, 'private final never selected ' + label);
      }
    }
    // A client copy can never add a private marker to a public bound row either way.
    const out = merge([u, s, f], [u, s, { ...strip(f), presentationKind: 'private' }]);
    assert.equal(out.find((r) => r.messageId === 'f').presentationKind, undefined, 'client cannot add a marker');
  }
  // Saved duplicates differing only by a marker are a conflict, not one row.
  for (const o of MODES) {
    const out = merge([u, s, { ...s, presentationKind: 'private' }, f], [u, s, f].map(strip), o);
    assert.equal(out.some((r) => r.taskTurnRuntimeId === 'A'), false, 'marker-only duplicate unbinds ' + JSON.stringify(o));
    const nested = merge([u, s, { ...s, extra: { visibility: 'internal' } }, f], [u, s, f].map(strip), o);
    assert.equal(nested.some((r) => r.taskTurnRuntimeId === 'A'), false, 'nested marker duplicate unbinds ' + JSON.stringify(o));
  }

  // Cold path: no sync, conflicting copies beside a public steer fail closed.
  assert.deepEqual(ids(link(A, 's', full, { requireFinal: true })), ['u', 'chat-steer:e1', 'f']);
  assert.equal(link(A, 's', [u, s, { ...s, messageId: 'sys', channel: 'system' }, f], { requireFinal: true }), null, 'bound system copy');
  assert.equal(link(A, 's', [u, { ...strip(s), channel: 'system' }, s, f], { requireFinal: true }), null, 'unbound system copy first');
  assert.equal(link(A, 's', [u, s, strip(conflict), f], { requireFinal: true }), null, 'unbound edited copy');
  assert.equal(link(A, 's', [u, s, { ...s, ...bind('B') }, f], { requireFinal: true }), null, 'copy bound to another run');
  assert.equal(link(A, 's', [u, s, { ...f, presentationKind: 'private', messageId: 'f' }, f].filter((r, i) => i !== 3), { requireFinal: true }), null, 'private final cold');
  assert.deepEqual(ids(link(A, 's', [u, s, strip(s), f], { requireFinal: true })), ['u', 'chat-steer:e1', 'f'], 'identical unbound copy stays linked');

  // Persistence: real session store, replaceHistory + flushSession, reread from disk.
  const session = require('../src/gateway/session');
  const id = 'fixture_turn_identity';
  session.getSession(id);
  session.replaceHistory(id, [
    { ...bind('A'), role: 'user', content: 'first task', messageId: 'uA', timestamp: 1000 },
    { ...bind('A'), role: 'assistant', content: 'Done.', messageId: 'a1', timestamp: 2000 },
    { ...bind('B'), role: 'user', content: 'second task', messageId: 'uB', clientRequestId: 'rB', timestamp: 3000 },
    { ...bind('B'), role: 'assistant', content: 'Done.', messageId: 'b1', clientRequestId: 'rB', timestamp: 4000,
      liveTraceEntries: [{ id: 'tB', text: 'B trace' }], presentationKind: 'public' },
  ]);
  assert.equal(session.flushSession(id), true);
  for (const sync of [1, 2]) {
    const stored = session.getSession(id).history;
    const merged = merge(stored, stored.slice(2).map(strip), { preserveAllExisting: true });
    session.replaceHistory(id, merged);
    assert.equal(session.flushSession(id), true);
    const disk = JSON.parse(fs.readFileSync(session.getSessionPath(id), 'utf8')).history;
    assert.deepEqual(ids(link(A, 's', disk, { requireFinal: true })), ['uA', 'a1'], 'A survives flush/reload sync ' + sync);
    assert.deepEqual(ids(link(B, 's', disk, { requireFinal: true })), ['uB', 'b1'], 'B survives flush/reload sync ' + sync);
    assert.equal(disk.find((r) => r.messageId === 'b1').liveTraceEntries[0].text, 'B trace');
    assert.equal(disk.find((r) => r.messageId === 'a1').liveTraceEntries, undefined, 'A never gets B trace on disk');
  }
  console.log('PASS #1294 task-turn identity: equal answers x2 lengths x4 modes x2 syncs, edited/omitted/conflicting/system steers, private+nested markers, cold selector, flush/reload');
  process.exit(0);
}
