/**
 * Using the screen and a browser of another computer: who may, for how long, and
 * what stops it. Real sockets, the real queue and safety checks on the other side,
 * and a real browser when one is installed. Only the native helper is played here.
 * Run: npx tsx src/gateway/computers/control.regression.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Control, type ScreenHelper } from './control';
import { Browser, findBrowser, type Page } from './control-browser';
import { parseKeys } from './control-input';
import { Executor } from './executor';
import { ComputerHome, type ApprovalCard, type HomeOptions } from './home';
import { generateKeys, sha256 } from './protocol';
import type { Caller } from './workflows';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-control-'));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, check: () => unknown): Promise<void> { for (const end = Date.now() + 60_000; !check(); await pause(20)) if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`); }
const code = (expected: string) => (error: any): boolean => { assert.equal(error?.code, expected, error?.message); return true; };
const chat = (id: string): Caller => ({ kind: 'chat', id, chatId: id, label: 'this chat' });
const agent: Caller = { kind: 'agent', id: 'scout', chatId: 'subagent_chat_scout', label: 'the agent "Scout"' };

/** The computer as the helper would see it. */
class Desk {
  did: string[] = [];
  locked: boolean | null = false;
  /** When a person, or this program, last touched something. NaN when the system does not say. */
  touched = 0;
  windows = [{ handle: 7, title: 'Game', processName: 'game', left: 100, top: 50, width: 400, height: 300 }];
  front = 7;
  cursor = 1;
  hold: Promise<void> | null = null;
  open = 0;
  on: (() => void) | null = null;
  helper = (): ScreenHelper => {
    const desk = this;
    desk.open += 1;
    let dead = false;
    return {
      get dead() { return dead; },
      close: () => { if (!dead) { dead = true; desk.open -= 1; desk.did.push('closed'); } },
      call: async (method, params: any) => {
        if (dead) throw new Error('closed');
        if (method === 'desktop_context') return { windows: desk.windows, activeWindow: { handle: desk.front } };
        if (method === 'user_input_state') return { cursor: desk.cursor };
        if (method === 'capture') return { pngBase64: Buffer.from('png').toString('base64'), bounds: { left: 0, top: 0, width: 800, height: 600 } };
        desk.did.push(`${method} ${params.x ?? params.handle ?? ''}`.trim());
        desk.touched = Date.now();
        desk.on?.();
        await desk.hold;
        return { ok: true, focused: true };
      },
    };
  };
}

async function permissions(): Promise<void> {
  const cards: ApprovalCard[] = [];
  let answer: () => boolean | Promise<boolean> = () => true;
  const helper = { data: Buffer.from('helper'), sha256: sha256('helper') };
  const options: HomeOptions = {
    stateFile: path.join(root, 'state', 'home.json'), resultsDir: path.join(root, 'results'), keys: generateKeys(), name: 'Home', graceMs: 1_000, screenMs: 3_000, screenHelper: () => helper,
    requestApproval: async (card, signal) => { cards.push(card); return card.type === 'join' || Promise.race([answer(), new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }))]); },
  };
  let home = new ComputerHome(options);
  await home.load();
  const server = http.createServer(), sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => home.accept(ws)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const desk = new Desk();
  const control = new Control(path.join(root, 'pc', 'control'), () => {}, { platform: 'win32', helper: desk.helper, locked: async () => desk.locked, idle: async () => Date.now() - desk.touched, notify: false, stillMs: 250 });
  const executor = new Executor({ dir: path.join(root, 'pc'), log: () => {}, watchdog: { command: process.execPath, args: ['-e', ''] }, renewMs: 200, leaseMs: 10_000, control });
  await executor.start({ endpoint, homeKey: options.keys.publicKey, joinId: home.createJoin({ chatId: 'chat', name: 'PC', endpoint }).id });
  const online = (): boolean => home.list()[0]?.online === true;
  await until('it to join', online);
  await pause(500);
  cards.length = 0;
  type More = { signal?: AbortSignal; task?: any; deliver?: (answer: any, check: () => void) => Promise<any> };
  const use = (caller: Caller, params: object = { do: 'see' }, more: More = {}): Promise<any> => home.control({ caller, computer: 'PC', surface: 'screen', params: params as any, deliver: async (value) => value, ...more });
  const click = { do: 'click', x: 10, y: 10 };
  const { id } = home.list()[0];

  // A yes for commands is not a yes for the screen.
  await home.wait((await home.submit({ chatId: 'one', computer: 'PC', command: 'echo hi' })).id, 60_000);
  assert.deepEqual(cards.map((card) => card.type), ['chat']);
  answer = () => false;
  await assert.rejects(use(chat('one'), click), code('not_approved'));
  assert.deepEqual([desk.did, cards.at(-1)?.type], [[], 'control'], 'something happened without a yes');
  assert.match(cards.at(-1)!.facts[0], /^For 8 hours, it can see everything on that screen/);
  answer = () => true;
  assert.equal((await use(chat('one'))).windows[0].title, 'Game');
  await use(chat('one'), click);
  assert.deepEqual([desk.did, cards.length], [['click 10'], 3], 'one yes must cover the next actions');

  // The person there comes first, also when they touch it while Prom does something, and doubt counts as no.
  desk.touched = Date.now();
  const person = setInterval(() => { desk.touched = Date.now(); }, 50);
  await assert.rejects(use(chat('one'), click), code('person_active'));
  clearInterval(person);
  const began = Date.now();
  desk.touched = began;
  await use(chat('one'), { do: 'key', keys: 'a' });
  assert.ok(Date.now() - began >= 250, 'it did not wait for the computer to be still');
  assert.equal(desk.did.pop(), 'press_key');
  desk.touched = NaN;
  await assert.rejects(use(chat('one'), click), code('unsure'));
  desk.touched = 0;
  for (const [state, expected] of [[true, 'locked'], [null, 'unsure']] as const) { desk.locked = state; await assert.rejects(use(chat('one'), click), code(expected)); }
  desk.locked = false;
  // A click counted in the picture of one window is only for that window, where it was.
  const from = { id: 7, bounds: { left: 100, top: 50, width: 400, height: 300 } };
  desk.front = 8;
  await assert.rejects(use(chat('one'), { ...click, from }), code('stale'));
  desk.front = 7;
  await assert.rejects(use(chat('one'), { ...click, from: { ...from, bounds: { ...from.bounds, left: 90 } } }), code('stale'));
  // It locks itself, or something covers the place, while waiting for the computer to be still.
  desk.touched = Date.now();
  const locks = assert.rejects(use(chat('one'), click), code('locked'));
  setTimeout(() => { desk.locked = true; }, 100);
  await locks;
  desk.locked = false;
  desk.touched = Date.now();
  const covered = assert.rejects(use(chat('one'), { ...click, x: 150, y: 100, from }), code('stale'));
  setTimeout(() => desk.windows.unshift({ handle: 9, title: 'Late', processName: 'late', left: 0, top: 0, width: 200, height: 200 }), 100);
  await covered;
  desk.windows.shift();
  // Long text stops where someone gets in the way.
  desk.on = () => { desk.cursor += 1; };
  await assert.rejects(use(chat('one'), { do: 'type', text: 'x'.repeat(250) }), code('person_active'));
  assert.equal(desk.did.pop(), 'type_text');
  // From one dialog to another. Dialogs are not in the list of windows.
  desk.front = 70;
  desk.on = () => { desk.front = 71; };
  await assert.rejects(use(chat('one'), { do: 'type', text: 'x'.repeat(250) }), code('person_active'));
  assert.equal(desk.did.pop(), 'type_text');
  desk.on = null;
  desk.front = 0;
  await assert.rejects(use(chat('one'), { do: 'type', text: 'x'.repeat(250) }), code('unsure'));
  desk.front = 7;
  desk.windows.unshift({ handle: 9, title: 'On top', processName: 'top', left: 0, top: 0, width: 200, height: 200 });
  await assert.rejects(use(chat('one'), { ...click, x: 150, y: 100, from }), code('stale'), 'a click went to the window that covers it');
  desk.windows.shift();
  assert.deepEqual(desk.did, ['click 10'], 'something was clicked anyway');
  await use(chat('one'), { ...click, x: 120, y: 60, from });

  // No answer in time: what waits there is dropped, and the next use starts clean.
  let free!: () => void;
  desk.hold = new Promise((resolve) => { free = resolve; });
  const slow = [use(chat('one'), { ...click, x: 1 }), pause(50).then(() => use(chat('one'), { ...click, x: 2 }))].map((work) => assert.rejects(work, /did not answer|stopped/));
  await Promise.all(slow);
  desk.hold = null;
  free();
  await pause(700);
  assert.ok(!desk.did.includes('click 2'), 'a click nobody waited for was done later');
  await use(chat('one'));
  // Also when that happens right after the helper was sent.
  home.releaseControl(chat('one'), id);
  fs.rmSync(path.join(root, 'pc', 'control', 'tools'), { recursive: true, force: true });
  desk.hold = new Promise((resolve) => { free = resolve; });
  const first1 = use(chat('one'), { ...click, x: 3 }).then(() => assert.fail('answered'), (error) => error);
  await until('the click after the helper came', () => desk.did.includes('click 3'));
  const behind = use(chat('one'), { ...click, x: 4 }).then(() => assert.fail('answered'), (error) => error);
  assert.match((await first1).message, /did not answer|stopped/);
  await until('it to let go', () => desk.open === 0);
  desk.hold = null;
  free();
  await behind;
  await pause(500);
  assert.ok(!desk.did.includes('click 4'));
  await use(chat('one'));

  // One mouse, one chat. Letting go keeps the yes.
  const asked = cards.length;
  await assert.rejects(use(chat('two')), code('screen_busy'));
  assert.equal(home.list()[0].screen?.label, 'A chat');
  assert.equal(home.releaseControl(chat('two'), id), false, 'a chat let go of a screen it did not have');
  assert.equal(desk.open, 1);
  assert.equal(home.releaseControl(chat('one'), id), true);
  await until('the helper to close', () => desk.open === 0);
  await use(chat('two'));
  home.releaseControl(chat('two'), id);
  await use(chat('one'));
  assert.equal(cards.length, asked + 1, 'letting go must not take the yes away');
  home.releaseControl(chat('one'), id);

  // An agent's yes is for one run. The next run has the same chat id and must ask again.
  const [first, second] = [new AbortController(), new AbortController()];
  await use(agent, { do: 'see' }, { signal: first.signal });
  await use(agent, { do: 'see' }, { signal: first.signal });
  assert.deepEqual([cards.length, cards.at(-1)?.from, /this run/.test(cards.at(-1)!.facts[0])], [asked + 2, 'the agent "Scout"', true]);
  home.releaseControl(agent, id, first.signal);
  answer = () => false;
  await assert.rejects(use(agent, { do: 'see' }, { signal: second.signal }), code('not_approved'));
  await assert.rejects(use({ ...chat(agent.chatId) }), code('not_approved'), 'a yes for an agent counted for its chat');
  answer = () => true;

  // Ending reaches what is being done and what waits in line there.
  const endings: Array<[string, () => unknown]> = [
    ['the Stop button', () => home.endControl(id)], ['ending the chat', () => home.endAccess('one', 'PC')], ['pausing', () => home.setDevice('PC', { paused: true }, { owner: true })],
    ['tests only', () => home.setDevice('PC', { testsOnly: true }, { owner: true })], ['stopping the turn', () => turn.abort()],
  ];
  let turn = new AbortController();
  for (const [name, end] of endings) {
    turn = new AbortController();
    await use(chat('one'), { do: 'see' }, { signal: turn.signal });
    desk.did.length = 0;
    let go!: () => void;
    desk.hold = new Promise((resolve) => { go = resolve; });
    const running = [use(chat('one'), { ...click, x: 1 }, { signal: turn.signal }), use(chat('one'), { ...click, x: 2 }, { signal: turn.signal })].map((work) => work.then(() => assert.fail(`${name}: an answer was given`), (error) => error));
    await until('the first click', () => desk.did.includes('click 1'));
    await end();
    await until(`${name} to reach that computer`, () => desk.did.includes('closed'));
    go();
    desk.hold = null;
    for (const error of await Promise.all(running)) assert.notEqual(error.code, 'ERR_ASSERTION', error.message);
    await pause(700);
    assert.ok(!desk.did.includes('click 2'), `${name}: a click still waiting there was done`);
    assert.equal(home.list()[0].screen, null);
    const before: number = cards.length;
    const { paused, testsOnly } = home.find('PC');
    if (paused || testsOnly) await home.setDevice('PC', { paused: false, testsOnly: false }, { owner: true, lifting: home.lifts(home.find('PC'), { paused: false, testsOnly: false }) });
    await use(chat('one'));
    assert.equal(cards.length, before + (name === 'stopping the turn' ? 0 : 1), `${name}: the yes is not as it should be`);
  }

  // A card that is still open when the owner stops it is worth nothing afterwards.
  home.endControl(id);
  let yes!: (value: boolean) => void;
  answer = () => new Promise<boolean>((resolve) => { yes = resolve; });
  const late = assert.rejects(use(chat('one'), click), code('ended'));
  await pause(100);
  home.endControl(id);
  yes(true);
  await late;
  const limited = assert.rejects(use(chat('one'), click), /ended|stopped|kept for tests/);
  await pause(100);
  await home.setDevice('PC', { testsOnly: true }, { owner: true });
  yes(true);
  await limited;
  answer = () => true;
  await assert.rejects(use(chat('one')), code('tests_only'));
  await use(chat('one'), { do: 'see' }, { task: 'test' });
  await home.setDevice('PC', { testsOnly: false }, { owner: true, lifting: home.lifts(home.find('PC'), { testsOnly: false }) });

  // A picture that is being prepared is not handed over once the yes is gone.
  await use(chat('one'));
  await assert.rejects(use(chat('one'), { do: 'see' }, { deliver: async (_value, check) => { check(); home.endControl(id); check(); } }), code('ended'));

  // A new line, and a new Home, start clean: nothing from before is picked up again.
  await use(chat('one'));
  for (const client of sockets.clients) client.terminate();
  await until('it to let go', () => desk.open === 0);
  await until('it to come back', online);
  await pause(300);
  await use(chat('one'));
  assert.equal(desk.open, 1, 'a chat could not go on after a short drop');
  await home.close();
  await until('it to let go of the old Home', () => desk.open === 0);
  home = new ComputerHome(options);
  await home.load();
  await until('it to find the new Home', online);
  answer = () => false;
  await pause(500);
  await assert.rejects(use(chat('one')), code('not_approved'));
  answer = () => true;
  await use(chat('one'));
  await home.remove('PC');
  await assert.rejects(use(chat('one')), code('not_found'));
  await executor.close();
  assert.equal(desk.open, 0, 'something was left open when the program ended');
  await assert.rejects(control.perform('control.screen', { do: 'see', session: crypto.randomUUID() }, () => {}), code('ended'));
  await home.close();
  server.close();
  for (const client of sockets.clients) client.terminate();
}

const FORM = '<input type="password" aria-label="Inner secret" value="hunter3">';
const PAGE = `<!doctype html><title>Shop</title><style>body{margin:0}a,button,input,iframe{position:absolute;left:20px;height:30px}</style>
<input aria-label="Name" style="top:10px"><input type="password" aria-label="Secret" value="hunter2" style="top:60px"><button style="top:110px" onclick="document.title='Hello '+document.querySelector('input').value;console.error('button broke')">Greet</button>
<a href="/two" target="_blank" style="top:160px">New tab</a><button style="top:210px" onclick="alert('sure?')">Ask</button><p style="position:absolute;top:260px">Welcome text</p><iframe src="/form" style="top:300px;height:60px"></iframe>`;
const TRAP = '<!doctype html><title>Trap</title><input id=a style="position:absolute;top:10px;left:20px" value="old"><div id=h></div><script>const r=h.attachShadow({mode:"open"});r.innerHTML="<input type=password>";a.addEventListener("select",()=>r.firstChild.focus());a.select=()=>r.firstChild.focus()</script>';
const TURN = '<!doctype html><title>Turn</title><input id=a style="position:absolute;top:10px;left:20px" value="old"><script>a.select=()=>{a.type="password"}</script>';
const HOP = '<!doctype html><title>Hop</title><form onsubmit="document.title=\'Sent one\';return false"><input id=a style="position:absolute;top:10px;left:20px"></form><form onsubmit="document.title=\'Sent other\';return false"><input id=b style="position:absolute;top:60px;left:20px"></form><script>a.addEventListener("input",()=>{if(a.value!=="stay")b.focus()})</script>';
const GAME = '<!doctype html><title>Game</title><script>window.keys=[];document.cookie="seen=1;max-age=9999";addEventListener("keydown",e=>keys.push(e.code+":"+e.key));addEventListener("keyup",e=>keys.push("up"))</script>';

async function browser(): Promise<void> {
  if (!findBrowser()) { console.log('skipped the browser part: no browser of the Chromium family is installed'); return; }
  let cookie = '';
  const server = http.createServer((req, res) => { if (req.url === '/game') cookie = String(req.headers.cookie || ''); res.setHeader('content-type', 'text/html'); res.end(req.url === '/two' ? '<title>Second</title>two' : req.url === '/form' ? FORM : req.url === '/game' ? GAME : req.url === '/trap' ? TRAP : req.url === '/turn' ? TURN : req.url === '/hop' ? HOP : PAGE); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
  const dir = path.join(root, 'profiles');
  const left = path.join(dir, `browser-${crypto.randomUUID()}`);
  fs.mkdirSync(left, { recursive: true });
  Browser.clean(dir);
  await until('an old profile to be removed', () => !fs.existsSync(left));
  const it = new Browser(dir);
  let over = false;
  const act = (params: object, one = it): Promise<Page> => one.perform(params, () => { if (over) throw new Error('over'); }) as Promise<Page>;
  try {
    await assert.rejects(act({ do: 'see' }), code('not_open'));
    await assert.rejects(act({ do: 'open', url: 'file:///etc/passwd', hidden: true }), code('bad_request'));
    let page = await act({ do: 'open', url, hidden: true, width: 900, height: 600 });
    const ref = (name: string): number => page.items.find((item) => item.name === name)!.ref;
    assert.deepEqual([page.title, page.bounds.width, /Welcome text/.test(page.text)], ['Shop', 900, true]);
    assert.ok(Buffer.from(page.image, 'base64').length > 1_000);
    assert.ok(!/hunter/.test(JSON.stringify(page.items)), 'a password was read out');
    await act({ do: 'type', ref: ref('Name'), text: 'Ana é' });
    page = await act({ do: 'click', ref: ref('Greet') });
    assert.deepEqual([page.title, page.problems], ['Hello Ana é', ['Console: button broke']]);
    // No way into a password field: typing, single keys, inside a frame, or by script.
    await assert.rejects(act({ do: 'type', ref: ref('Secret'), text: 'x' }), code('password_field'));
    await assert.rejects(act({ do: 'key', keys: 'a' }), code('password_field'));
    await act({ do: 'key', keys: 'tab' });
    await act({ do: 'click', x: 60, y: 325 });
    await assert.rejects(act({ do: 'type', text: 'x' }), code('password_field'));
    await assert.rejects(act({ do: 'run', script: 'document.querySelector("[type=password]").value' }), code('password_field'));
    page = await act({ do: 'see' });
    const { x, y } = page.items.find((item) => item.name === 'Ask')!;
    page = await act({ do: 'click', x, y });
    assert.match(page.problems.join(), /sure\?/, 'a dialog blocked the page');
    page = await act({ do: 'click', ref: ref('New tab') });
    assert.equal(page.title, 'Second', 'a new tab was not followed');
    await assert.rejects(act({ do: 'click', ref: 40 }), code('stale'));
    await act({ do: 'open', url: `${url}game`, hidden: true });
    await act({ do: 'key', keys: 'shift+w', hold_ms: 100 });
    assert.equal((await act({ do: 'run', script: 'keys' })).result, '["KeyW:W","up"]');
    over = true;
    await assert.rejects(act({ do: 'key', keys: 'x' }), /over/);
    over = false;
    assert.equal((await act({ do: 'run', script: 'keys.length' })).result, '2', 'a key was pressed after the end');
    // Pages that try to lead the cursor into a password field, or keep one out of plain sight.
    await act({ do: 'open', url: `${url}trap`, hidden: true });
    await assert.rejects(act({ do: 'type', x: 60, y: 25, text: 'x', replace: true }), /password|moved the cursor/);
    await assert.rejects(act({ do: 'run', script: '1' }), code('password_field'));
    await act({ do: 'open', url: `${url}turn`, hidden: true });
    await assert.rejects(act({ do: 'type', x: 60, y: 25, text: 'x', replace: true }), code('password_field'));
    // Enter is only for the field that was typed in.
    await act({ do: 'open', url: `${url}hop`, hidden: true });
    await assert.rejects(act({ do: 'type', x: 60, y: 25, text: 'go', submit: true }), code('stale'));
    assert.equal((await act({ do: 'see' })).title, 'Hop', 'Enter went to another form');
    assert.equal((await act({ do: 'type', x: 60, y: 25, text: 'stay', replace: true, submit: true })).title, 'Sent one');
    await act({ do: 'open', url: `${url}game`, hidden: true });
    await assert.rejects(act({ do: 'type', text: 'x' }), code('no_field'));
    await act({ do: 'open', url, hidden: true, width: 900, height: 600 });
    page = await act({ do: 'type', ref: 1, text: 'one' });
    page = await act({ do: 'type', ref: 1, text: 'two', replace: true });
    assert.equal(page.items[0].value, 'two');
    // One that was already told to stop is waited for too.
    await act({ do: 'close' });
    await it.close();
    assert.equal(fs.readdirSync(dir).length, 0, 'closing did not wait for the profile to be deleted');
    await assert.rejects(act({ do: 'see' }), code('not_open'));
    await until('the profile to be deleted', () => fs.readdirSync(dir).length === 0);
    const next = new Browser(dir);
    try { await act({ do: 'open', url: `${url}game`, hidden: true }, next); assert.equal(cookie, '', 'the next session was not signed out'); } finally { await next.close(); }
    await until('the second profile to be deleted', () => fs.readdirSync(dir).length === 0);
  } finally { await it.close(); server.close(); }
}

(async () => {
  assert.deepEqual(parseKeys('Ctrl+Shift+S'), { key: 's', modifiers: ['ctrl', 'shift'] });
  assert.deepEqual(parseKeys('ctrl++'), { key: '+', modifiers: ['ctrl'] });
  assert.deepEqual(parseKeys('Return'), { key: 'enter', modifiers: [] });
  for (const bad of ['', 'ctrl+', 'boo+s']) assert.throws(() => parseKeys(bad), bad);
  await permissions();
  console.log('ok - the screen needs its own yes, belongs to one caller, and every ending reaches it');
  await browser();
  console.log('ok - a real page is opened, read, clicked and typed into, and leaves nothing behind');
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => { /* the system clears it */ });
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
