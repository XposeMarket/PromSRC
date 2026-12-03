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
import { browserDragInHouse, browserViewportInHouse, nativeChordRefusal, validatedNativeKeyOptions } from './inhouse-actions';
import { inHouseSessions, sessions } from './state';
import { isPasteChord, pasteKeyRefusal } from './key-chords';
import { browserPressKey } from '../browser-tools';
import { normalizeBrowserWrapperTool } from '../agents-runtime/wrapper-normalizers';
import { getBrowserToolDefinitions } from './definitions';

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
  sessions.delete('pw-key-chat');

  assert.deepEqual(validatedNativeKeyOptions({ keys: ['Control', 'a'] }), { keys: ['Control', 'a'] });
  assert.match(String(validatedNativeKeyOptions({ keys: ['a', 'b'] })), /^keys: a letter or digit/);
  assert.deepEqual(validatedNativeKeyOptions({ sequence: [{ keys: ['Control', 'a'] }, { keys: ['Control', 'c'] }] }),
    { sequence: [{ keys: ['Control', 'a'] }, { keys: ['Control', 'c'] }] });
  assert.match(String(validatedNativeKeyOptions({ sequence: [{ keys: ['Control', 'a'] }, { key: 'Enter' }] })), /^sequence: Enter, Space/);

  // --- wrapper + schema ---------------------------------------------------------
  assert.deepEqual(normalizeBrowserWrapperTool('browser_session', { action: 'viewport', mobile: true }), { name: 'browser_viewport', args: { mobile: true } });
  assert.deepEqual(normalizeBrowserWrapperTool('browser_act', { action: 'drag', from_ref: 3, to_ref: 9 }), { name: 'browser_drag', args: { from_ref: 3, to_ref: 9 } });
  const session = getBrowserToolDefinitions().find((d: any) => d?.function?.name === 'browser_session');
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
      if (route === 'viewport') return reply({ ok: true, summary: body.mobile ? 'The page is 390x844 CSS px (phone emulation, touch on).' : 'The page is 967x797 CSS px. It follows the browser panel on screen (967x797).' });
      return reply({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = `http://127.0.0.1:${(server.address() as any).port}`;
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'test-token';
    inHouseSessions.set('chat-1', { sessionId: 'chat-1', profileId: 'main', url: '', title: '', activeTabId: 't1', tabs: [], lastSnapshot: '', lastSnapshotAt: 0, createdAt: 0, updatedAt: 0 });

    // Drag: refs, then coordinates.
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
    console.log('in-app browser abilities gateway regression passed');
  } finally {
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
