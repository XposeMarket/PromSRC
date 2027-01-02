/**
 * Gateway side of the in-app browser abilities: key chords that are shortcuts
 * (Ctrl+A, Ctrl+Shift+K) are allowed while typing and submit/edit keys stay
 * out of chords; browser_act(action:"drag") and
 * browser_session(action:"viewport") reach the desktop app with the right
 * payload and read back plainly.
 * Run: npx tsx src/gateway/browser/inhouse-abilities.regression.ts
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { browserClickInHouse, browserDragInHouse, browserSnapshotInHouse, browserViewportInHouse, nativeChordRefusal, validatedNativeKeyOptions } from './inhouse-actions';
import { inHouseSessions, sessions } from './state';
import { isPasteChord, pasteKeyRefusal } from './key-chords';
import * as browserSessions from './sessions';
import { browserDrag, browserPressKey } from '../browser-tools';
import { normalizeBrowserWrapperTool } from '../agents-runtime/wrapper-normalizers';
import { getBrowserToolDefinitions } from './definitions';
import { boundedBrowserSnapshot, renderInAppSnapshotRows } from './snapshot-format';
import { browserSnapshotDelta } from './watch';

// PR #1086 Astra r1: non-fatal so a run on the pre-fix commit lists each failing r1 check.
const r1Failures: string[] = [];
async function checkR1(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); console.log(`ok - ${label}`); }
  catch (error: any) { r1Failures.push(label); console.log(`not ok - ${label}: ${String(error?.message || error).split('\n')[0]}`); }
}

async function main() {
  // --- chords -----------------------------------------------------------------
  assert.equal(nativeChordRefusal(['Control', 'a']), '', 'Ctrl+A is a shortcut');
  assert.equal(nativeChordRefusal(['Control', 'Shift', 'k']), '', 'Ctrl+Shift+K is a shortcut');
  assert.equal(nativeChordRefusal(['Meta', 'KeyC']), '');
  assert.equal(nativeChordRefusal(['Alt', 'Digit1']), '');
  assert.equal(nativeChordRefusal(['Shift', 'Tab']), '', 'no letters: allowed as before');
  assert.match(nativeChordRefusal(['Shift', 'a']), /needs Control, Alt or Meta/, 'Shift+a would be typing');
  assert.match(nativeChordRefusal(['Control', 'Enter']), /cannot be part of a chord/, 'Ctrl+Enter often sends: keep it on the checked key path');
  assert.match(nativeChordRefusal(['Control', 'Backspace']), /cannot be part of a chord/);
  // paste would put the user's clipboard into the page: refused in chords and sequence steps
  for (const keys of [['Control', 'v'], ['Meta', 'KeyV'], ['Cmd', 'v'], ['Ctrl', 'Shift', 'v'], ['Shift', 'Insert']]) {
    assert.match(nativeChordRefusal(keys), /paste shortcuts \(Ctrl\+V, Cmd\+V, Shift\+Insert\)/, `refuse ${keys.join('+')}`);
  }
  assert.match(String(validatedNativeKeyOptions({ sequence: [{ keys: ['Control', 'a'] }, { keys: ['Meta', 'v'] }] })), /^sequence: paste shortcuts/);
  assert.match(String(validatedNativeKeyOptions({ sequence: [{ key: 'Insert', keys: ['Shift'] }] })), /^sequence: paste shortcuts/);
  assert.match(String(validatedNativeKeyOptions({ keys: ['Control', 'v'] })), /^keys: paste shortcuts/);
  // Ctrl+C / Ctrl+X / Ctrl+A / Ctrl+Z stay allowed; Ctrl+Insert (copy) is not a paste.
  for (const keys of [['Control', 'a'], ['Control', 'c'], ['Control', 'x'], ['Control', 'z'], ['Control', 'Insert']]) {
    assert.equal(nativeChordRefusal(keys), '', `allow ${keys.join('+')}`);
  }

  // One shared paste helper: the Playwright `key` string path refuses the same chords.
  for (const key of ['Control+V', 'Meta+v', 'ctrl+v', 'Control+Shift+V', 'ControlOrMeta+V', 'Shift+Insert']) {
    assert.match(pasteKeyRefusal(key), /paste shortcuts/, `refuse key ${key}`);
  }
  for (const key of ['Control+A', 'Control+C', 'Enter', 'v', 'Control+Insert', 'Shift+Tab']) {
    assert.equal(pasteKeyRefusal(key), '', `allow key ${key}`);
  }
  assert.equal(isPasteChord(['Meta', 'KeyV']), true);
  let pwPresses = 0;
  sessions.set('pw-key-chat', { page: { keyboard: { press: async () => { pwPresses += 1; } }, url: () => 'http://127.0.0.1/' } } as any);
  for (const key of ['Control+V', 'Meta+V', 'Shift+Insert']) {
    assert.match(await browserPressKey('pw-key-chat', key), /^ERROR: key: paste shortcuts .* No input sent\.$/, `Playwright key path refuses ${key}`);
  }
  assert.equal(pwPresses, 0, 'nothing reached the page');

  await checkR1('[r1-F4] physical modifier spellings cannot bypass the paste-chord check', async () => {
    for (const key of ['ControlLeft+V', 'ControlRight+v', 'MetaLeft+KeyV', 'MetaRight+v', 'OSLeft+v', 'OSRight+V', 'ControlLeft+ShiftLeft+V', 'ShiftLeft+Insert', 'ShiftRight+Insert']) {
      assert.match(pasteKeyRefusal(key), /paste shortcuts/, `refuse key ${key}`);
    }
    for (const keys of [['ControlLeft', 'v'], ['MetaRight', 'KeyV'], ['OSLeft', 'v'], ['ShiftLeft', 'Insert']]) {
      assert.match(nativeChordRefusal(keys), /paste shortcuts/, `refuse chord ${keys.join('+')}`);
    }
    for (const key of ['ControlLeft+C', 'ControlRight+A', 'ShiftLeft+Tab', 'MetaLeft+KeyC']) {
      assert.equal(pasteKeyRefusal(key), '', `allow key ${key}`);
    }
    for (const key of ['ControlLeft+V', 'MetaRight+V', 'ShiftLeft+Insert']) {
      assert.match(await browserPressKey('pw-key-chat', key), /^ERROR: key: paste shortcuts .* No input sent\.$/, `Playwright key path refuses ${key}`);
    }
    assert.equal(pwPresses, 0, 'nothing reached the page');
  });
  sessions.delete('pw-key-chat');

  await checkR1('[r1-F6] an approved Playwright drag returns the post-drag observation, not only an element count', async () => {
    const page: any = {
      mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
      waitForTimeout: async () => {},
      url: () => 'http://127.0.0.1/board.html',
      title: async () => 'Board fixture',
      evaluate: async () => ({ elements: [{ ref: 1, tag: 'button', role: 'button', name: 'Drop zone after drag', isInput: false }], diagnostics: { scanned: 1, included: 1, hidden: 0, unlabeled_non_input: 0, unnamed_input_included: 0 }, modalOpen: false, modalLabel: '' }),
      frames: () => [],
      mainFrame: () => null,
    };
    sessions.set('pw-drag-chat', { sessionId: 'pw-drag-chat', page, lastSnapshot: '', lastSnapshotAt: 0, lastPageUrl: '', lastPageTitle: '', consoleEntries: [], injectedStaticContext: {} } as any);
    try {
      const out = await browserDrag('pw-drag-chat', { from_x: 5, from_y: 5, to_x: 50, to_y: 5, observe: 'snapshot' });
      assert.match(out, /^Dragged from \(5, 5\) to \(50, 5\)/);
      assert.match(out, /Drop zone after drag/, 'the snapshot itself is returned');
    } finally { sessions.delete('pw-drag-chat'); }
  });

  assert.deepEqual(validatedNativeKeyOptions({ keys: ['Control', 'a'] }), { keys: ['Control', 'a'] });
  assert.match(String(validatedNativeKeyOptions({ keys: ['a', 'b'] })), /^keys: a letter or digit/);
  assert.deepEqual(validatedNativeKeyOptions({ sequence: [{ keys: ['Control', 'a'] }, { keys: ['Control', 'c'] }] }),
    { sequence: [{ keys: ['Control', 'a'] }, { keys: ['Control', 'c'] }] });
  assert.match(String(validatedNativeKeyOptions({ sequence: [{ keys: ['Control', 'a'] }, { key: 'Enter' }] })), /^sequence: Enter, Space/);

  // --- wrapper + schema ---------------------------------------------------------
  assert.deepEqual(normalizeBrowserWrapperTool('browser_session', { action: 'viewport', mobile: true }), { name: 'browser_viewport', args: { mobile: true } });
  assert.deepEqual(normalizeBrowserWrapperTool('browser_act', { action: 'drag', from_ref: 3, to_ref: 9 }), { name: 'browser_drag', args: { from_ref: 3, to_ref: 9 } });
  const session = getBrowserToolDefinitions().find((d: any) => d?.function?.name === 'browser_session');
  assert.match(session.function.description, /new_tab requires an existing session/);
  assert.match(getBrowserToolDefinitions().find(d => d.function.name === 'browser_act').function.description, /click_and_download requires a numeric ref/);
  const secret = 'GOCSPX-' + 'synthetic'.repeat(3);
  const row = { ref: 2, role: 'button', name: `Copy ${secret}` };
  const rendered = renderInAppSnapshotRows({ elements: [row, { ref: 3, role: 'button', name: 'Next photo' }] });
  assert.match(rendered.text, /@2 \[button\] Copy \[redacted\]/);
  assert.match(rendered.text, /@3 \[button\] Next photo/);
  assert.equal(rendered.elements[0].name, row.name, 'dispatch still verifies the original target');
  assert.doesNotMatch(boundedBrowserSnapshot(`client_secret=synthetic123\nCopy ${secret}`), /synthetic/);
  assert.doesNotMatch(boundedBrowserSnapshot(`Copy secret: ${'abcdef01'.repeat(5)}`), /abcdef01/);
  const firstRow = '[@1] button "Sign in"';
  const lastSnapshot = boundedBrowserSnapshot(`URL: https://example.test/login?password=\n\n${firstRow}\n[@2] textbox "User" [INPUT]`);
  sessions.set('pw-empty-password', { lastSnapshot } as any);
  try {
    assert.equal(browserSessions.getPlaywrightRefLabel('pw-empty-password', 1), 'button "Sign in"', 'an empty credential cannot consume the next row');
  } finally { sessions.delete('pw-empty-password'); }
  const props = session.function.parameters.properties;
  assert.ok(props.action.enum.includes('viewport'));
  for (const key of ['width', 'height', 'zoom']) assert.equal(props[key].type, 'number');
  for (const key of ['mobile', 'reset']) assert.equal(props[key].type, 'boolean');

  // --- fake desktop-app RPC -------------------------------------------------------
  const server = http.createServer();
  const requests: Array<{ route: string; body: any }> = [];
  server.on('request', (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const route = String(req.url || '').replace(/^\//, '');
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ route, body });
      const reply = (result: any) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result })); };
      if (route === 'drag') {
        return reply(body.from?.ref === 3
          ? { ok: true, from: { x: 10, y: 20, label: '@3' }, to: { x: 300, y: 20, label: '@9' }, method: 'html5', dropped: true }
          : { ok: true, from: { x: 5, y: 5, label: '(5, 5)' }, to: { x: 155, y: 5, label: '(155, 5)' }, method: 'pointer', moves: 12, warning: 'The page did not receive the press; check the start point.' });
      }
      if (route === 'snapshot') {
        if (body.sessionId === 'private-label') return reply({ tabId: 't1', snapshot: row.name, elements: [row] });
        return reply({ url: 'http://127.0.0.1/compose.html', title: 'Compose', snapshot: 'Page: Compose\nURL: http://127.0.0.1/compose.html\nElements (3):\n@1 [button] Continue\n@2 [button] Send\n@3 [div] Card B',
          elements: [{ ref: 1, role: 'button', tag: 'button', name: 'Continue', isInput: false }, { ref: 2, role: 'button', tag: 'button', name: 'Send', isInput: false }, { ref: 3, role: 'div', tag: 'div', name: 'Card B', isInput: false }],
          // Completeness facts Electron's snapshot carries: an empty point is trusted only on a complete read.
          viewportWidth: 1280, viewportHeight: 800, framesScanned: 0,
          // Electron names the view that captured this reply (the chat's active tab, t1).
          tabId: 't1' });
      }
      if (route === 'state') return reply({ sessionId: body.sessionId, attached: true, url: 'http://127.0.0.1/compose.html', title: 'Compose', activeTabId: 't1', tabs: [{ id: 't1', url: 'http://127.0.0.1/compose.html', title: 'Compose', active: true }] });
      if (route === 'click') return reply({ ok: true, role: 'button', name: 'Continue' });
      if (route === 'viewport') return reply({ ok: true, summary: body.mobile ? 'The page is 390x844 CSS px (phone emulation, touch on).' : 'The page is 967x797 CSS px. It follows the browser panel on screen (967x797).' });
      return reply({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = `http://127.0.0.1:${(server.address() as any).port}`;
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'test-token';
    inHouseSessions.set('chat-1', { sessionId: 'chat-1', profileId: 'main', url: '', title: '', activeTabId: 't1', tabs: [], lastSnapshot: '', lastSnapshotAt: 0, createdAt: 0, updatedAt: 0 });

    inHouseSessions.set('private-label', { ...inHouseSessions.get('chat-1')!, sessionId: 'private-label' });
    try {
      for (const observe of [browserSnapshotInHouse, browserSnapshotDelta]) {
        const result = await observe('private-label');
        assert.match(result, /Copy \[redacted\]/);
        assert.doesNotMatch(result + inHouseSessions.get('private-label')?.lastSnapshot, /synthetic/);
      }
    } finally { inHouseSessions.delete('private-label'); }

    const mixed = normalizeBrowserWrapperTool('browser_act', { action: 'sequence', actions: [{ action: 'click', ref: 1 }, { action: 'type', text: 'Paris' }] });
    assert.equal(mixed?.name, 'browser_action_sequence');
    assert.equal(getBrowserToolDefinitions().find(d => d.function.name === 'browser_act').function.parameters.properties.actions.maxItems, 12);
    const { runBrowserSequence } = await import('./action-sequence');
    const { handleBrowserDesktopTool } = await import('../agents-runtime/handlers/browser-desktop');
    const sid = 'mixed-browser';
    inHouseSessions.set(sid, { ...inHouseSessions.get('chat-1')!, sessionId: sid });
    await browserSnapshotInHouse(sid);
    const run = (actions: any[], before = (_name: string) => {}) => runBrowserSequence(sid, { actions }, (name, args, guard) => {
      before(name);
      return handleBrowserDesktopTool({ name, args, sessionId: sid, deps: { browserSequenceGuard: guard }, broadcastBrowserStatus: async () => {}, maybeBroadcastBrowserStatus: async () => {} } as any);
    }, () => false);
    const [click, type] = mixed!.args.actions;
    const start = requests.length;
    for (const bad of [[click], Array(13).fill(click), [click, { action: 'key', key: 'Enter' }], [click, { ...type, text: 'Austin\n' }], [click, { ...type, text: '\r' }], [click, { ...click, ref: 99 }], [click, { ...type, approval_id: 'unused' }], [click, { action: 'sequence' }]]) {
      assert.equal((await run(bad)).error, true);
    }
    assert.equal(requests.length, start, 'validate even the last step before any input');
    const success = await run([click, type]);
    assert.equal(success.error, false, success.result);
    assert.match(success.result, /2\/2 browser steps completed/);
    assert.equal(requests.slice(start).filter(r => r.route === 'snapshot').length, 1);
    const boundary = requests.length;
    assert.equal((await run([{ ...click, ref: 2 }, type])).error, true, 'Send still requires its own approval');
    assert.ok(requests.slice(boundary).every(r => r.route === 'state'));
    const changed = await run([click, type], name => { if (name === 'browser_type') inHouseSessions.get(sid)!.activeTabId = 'other'; });
    assert.match(changed.result, /1\/2 steps confirmed/);
    assert.equal(requests.at(-1)?.route, 'state');
    inHouseSessions.delete(sid);

    // Drag: refs (bound to a structured snapshot), then coordinates.
    browserSessions.rememberInAppSnapshotElements('chat-1', { tabId: 't1', url: 'http://127.0.0.1/board.html',
      elements: [{ ref: 3, role: 'div', name: 'Card' }, { ref: 9, role: 'div', name: 'Done' }] });
    assert.equal(await browserDragInHouse('chat-1', { ref: 3 }, { ref: 9 }, { observe: 'none' }),
      'Dragged from @3 to @9 (HTML5 drag-and-drop; the page accepted the drop).');
    assert.deepEqual(requests.at(-1)?.body.from, { ref: 3 });
    assert.equal(await browserDragInHouse('chat-1', { x: 5, y: 5 }, { x: 155, y: 5 }, { steps: 500, observe: 'none' }),
      'Dragged from (5, 5) to (155, 5) (pointer drag, 12 moves).\nWARNING: The page did not receive the press; check the start point.');
    assert.equal(requests.at(-1)?.body.steps, 80, 'steps are capped');
    const before = requests.length;
    assert.match(await browserDragInHouse('chat-1', {}, { ref: 9 }), /^ERROR: the drag start needs a ref/);
    assert.equal(requests.length, before, 'nothing is sent for a bad request');
    assert.match(await browserDragInHouse('no-session', { ref: 1 }, { ref: 2 }), /No in-house browser session/);

    // Viewport: report, then phone.
    assert.equal(await browserViewportInHouse('chat-1', {}), 'The page is 967x797 CSS px. It follows the browser panel on screen (967x797).');
    assert.deepEqual(requests.at(-1)?.body, { sessionId: 'chat-1', policy: requests.at(-1)?.body.policy });
    assert.equal(await browserViewportInHouse('chat-1', { mobile: true }), 'Viewport set. The page is 390x844 CSS px (phone emulation, touch on).');
    assert.equal(requests.at(-1)?.body.mobile, true);
    assert.match(await browserViewportInHouse('chat-1', { width: Number.NaN }), /^ERROR: width must be a number/);

    const S: any = browserSessions;
    await checkR1('[r1-F2] an in-app snapshot records Electron\'s structured elements for the gate', async () => {
      inHouseSessions.set('chat-2', { sessionId: 'chat-2', profileId: 'main', url: '', title: '', activeTabId: 't1', tabs: [], lastSnapshot: '', lastSnapshotAt: 0, createdAt: 0, updatedAt: 0 });
      assert.doesNotMatch(await browserSnapshotInHouse('chat-2'), /^ERROR/);
      assert.equal(S.getBrowserRefLabel('chat-2', 2), 'button "Send"');
      assert.ok(S.getInAppSnapshotGeneration('chat-2') > 0);
    });
    await checkR1('[r1-F1] in-app ref click/drag carry the gated element to Electron and refuse a replaced snapshot', async () => {
      const gen = S.getInAppSnapshotGeneration('chat-2');
      assert.match(await browserClickInHouse('chat-2', { ref: 1, selector: '#other' }, { observe: 'none', snapshotGeneration: gen } as any), /^Clicked @1/);
      const body = requests.at(-1)?.body;
      assert.equal(requests.at(-1)?.route, 'click');
      assert.equal('selector' in body, false, 'the gated ref wins over a selector (the unused selector is not sent)');
      assert.deepEqual(body.expect?.targets, [{ ref: 1, role: 'button', name: 'Continue', isInput: false, frame: '' }]);
      assert.equal(body.expect?.url, 'http://127.0.0.1/compose.html');
      assert.match(await browserDragInHouse('chat-2', { ref: 1 }, { ref: 3 }, { observe: 'none', snapshotGeneration: gen } as any), /^Dragged/);
      assert.deepEqual(requests.at(-1)?.body.expect?.targets.map((t: any) => t.name), ['Continue', 'Card B']);
      const sent = requests.length;
      assert.match(await browserClickInHouse('chat-2', 1, { observe: 'none', snapshotGeneration: gen + 1000 } as any), /^ERROR: STALE \(observe again\): Click refused: a newer browser snapshot.*No click was sent/);
      assert.match(await browserDragInHouse('chat-2', { ref: 1 }, { ref: 9 }, { observe: 'none', snapshotGeneration: gen } as any), /^ERROR: STALE \(observe again\): @9 is not in the browser snapshot rows you were shown/);
      // PR A: a drag onto a final action (Send) is manual only, before any input.
      assert.match(await browserDragInHouse('chat-2', { ref: 1 }, { ref: 2 }, { observe: 'none', snapshotGeneration: gen } as any), /^ERROR: BLOCKED \(manual only\): Prometheus stopped at button "Send"\. Drag it yourself/);
      assert.equal(requests.length, sent, 'nothing reached Electron');
    });
    await checkR1('[r2-F1] every in-app ref click/drag sends a complete binding, or nothing at all', async () => {
      const gen = S.getInAppSnapshotGeneration('chat-2');
      assert.match(await browserClickInHouse('chat-2', 1, { observe: 'none', snapshotGeneration: gen } as any), /^Clicked @1/);
      assert.deepEqual(requests.at(-1)?.body.expect, { url: 'http://127.0.0.1/compose.html', tabId: 't1', generation: gen, targets: [{ ref: 1, role: 'button', name: 'Continue', isInput: false, frame: '' }] });
      assert.match(await browserClickInHouse('chat-2', 3, { observe: 'none' } as any), /^Clicked @3/, 'ungated callers bind to the latest snapshot');
      assert.equal(requests.at(-1)?.body.expect?.generation, gen);
      const beforeSend = requests.length;
      assert.match(await browserClickInHouse('chat-2', 2, { observe: 'none' } as any), /^ERROR: BLOCKED \(manual only\): Prometheus stopped at button "Send"/, 'ungated callers pass the same gate');
      assert.equal(requests.length, beforeSend, 'no press');
      // No structured snapshot for this session (e.g. after a gateway restart): refused, even when approved.
      inHouseSessions.set('chat-3', { sessionId: 'chat-3', profileId: 'main', url: '', title: '', activeTabId: 't1', tabs: [], lastSnapshot: '@1 [button] Send', lastSnapshotAt: 0, createdAt: 0, updatedAt: 0 });
      const sent = requests.length;
      assert.match(await browserClickInHouse('chat-3', 1, { observe: 'none' } as any), /^ERROR: STALE \(observe again\): @1 is not in the browser snapshot rows you were shown.*Nothing was sent/);
      assert.match(await browserDragInHouse('chat-3', { ref: 1 }, { x: 5, y: 5 }, { observe: 'none' } as any), /^ERROR: STALE \(observe again\): @1 is not in the browser snapshot rows/);
      assert.equal(requests.length, sent, 'nothing reached Electron');
    });
    await checkR1('[r1-F1/#1088] a recovered session (no gateway mapping yet) adopts Electron\'s tab and its snapshot works', async () => {
      // e.g. after a gateway restart: no in-house mapping exists until recovery reads Electron's state.
      assert.equal(inHouseSessions.has('chat-4'), false);
      assert.doesNotMatch(await browserSnapshotInHouse('chat-4'), /^ERROR/);
      assert.equal(S.getBrowserRefLabel('chat-4', 2), 'button "Send"');
      const gen = S.getInAppSnapshotGeneration('chat-4');
      assert.match(await browserClickInHouse('chat-4', 1, { observe: 'none', snapshotGeneration: gen } as any), /^Clicked @1/);
      assert.equal(requests.at(-1)?.body.expect?.tabId, 't1');
    });
    await checkR1('[r2-F3] a Playwright ref drag is refused while the gate is on; nothing reaches the page', async () => {
      let moves = 0;
      const page: any = { mouse: { move: async () => { moves += 1; }, down: async () => { moves += 1; }, up: async () => { moves += 1; } }, waitForTimeout: async () => {}, url: () => 'http://127.0.0.1/' };
      sessions.set('pw-refdrag-chat', { sessionId: 'pw-refdrag-chat', page, lastSnapshot: '[@3] button "Card"\n[@4] button "Send"' } as any);
      const prior = process.env.PROMETHEUS_FINAL_ACTION_GATE;
      process.env.PROMETHEUS_FINAL_ACTION_GATE = 'enforce';
      try {
        assert.match(await browserDrag('pw-refdrag-chat', { from_ref: 3, to_ref: 4, observe: 'none' } as any), /^ERROR: BLOCKED \(manual only\): browser_drag by from_ref\/to_ref is refused.*Nothing was sent/);
        assert.match(await browserDrag('pw-refdrag-chat', { from_x: 1, from_y: 1, to_ref: 4, observe: 'none' } as any), /^ERROR: BLOCKED \(manual only\): browser_drag by from_ref/);
        assert.equal(moves, 0, 'no pointer input');
      } finally {
        if (prior === undefined) delete process.env.PROMETHEUS_FINAL_ACTION_GATE; else process.env.PROMETHEUS_FINAL_ACTION_GATE = prior;
        sessions.delete('pw-refdrag-chat');
      }
    });
    if (r1Failures.length) throw new Error(`${r1Failures.length} r1 check(s) failed: ${r1Failures.join('; ')}`);
    console.log('in-app browser abilities gateway regression passed');
  } finally {
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
