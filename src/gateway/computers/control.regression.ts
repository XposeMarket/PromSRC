/**
 * Using the screen and a browser of another computer: who may, for how long, and
 * what stops it. Real sockets; the browser part drives a real one when installed.
 * Run: npx tsx src/gateway/computers/control.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Browser, findBrowser, type Page } from './control-browser';
import { parseKeys } from './control-input';
import { Executor } from './executor';
import { ComputerHome, type ApprovalCard, type HomeOptions } from './home';
import { ComputerError, generateKeys, sha256 } from './protocol';
import type { Caller } from './workflows';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-control-'));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, check: () => unknown): Promise<void> { for (const end = Date.now() + 60_000; !check(); await pause(20)) if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`); }
const code = (expected: string) => (error: any): boolean => { assert.equal(error?.code, expected, error?.message); return true; };
const chat = (id: string): Caller => ({ kind: 'chat', id, chatId: id, label: 'this chat' });

/** Stands in for the screen itself, and writes down what reached it. */
class Screen {
  did: string[] = [];
  active = false;
  helper = '';
  hold: Promise<void> | null = null;
  async perform(kind: string, params: any, alive: () => void): Promise<unknown> {
    alive();
    if (kind === 'control.helper') { this.helper = params.sha256; this.did.push('helper'); return {}; }
    if (kind === 'control.end') { this.end(); return {}; }
    if (kind === 'control.screen' && params.helper !== this.helper) throw new ComputerError('need_helper', 'not here');
    await this.hold;
    this.did.push(`${kind.slice(8)} ${params.do}`);
    return { image: 'x', bounds: {} };
  }
  end(): void { this.did.push('end'); }
}

async function permissions(): Promise<void> {
  const cards: ApprovalCard[] = [], audit: string[] = [];
  let answer = true;
  const helper = { data: Buffer.from('helper'), sha256: sha256('helper') };
  const options: HomeOptions = {
    stateFile: path.join(root, 'state', 'home.json'), resultsDir: path.join(root, 'results'), keys: generateKeys(), name: 'Home', graceMs: 1_000, screenHelper: () => helper,
    requestApproval: async (card) => { cards.push(card); return card.type === 'join' || answer; }, audit: (event, details) => { audit.push(`${event} ${JSON.stringify(details)}`); },
  };
  let home = new ComputerHome(options);
  await home.load();
  const server = http.createServer(), sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => home.accept(ws)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const screen = new Screen();
  const executor = new Executor({ dir: path.join(root, 'pc'), log: () => {}, watchdog: { command: process.execPath, args: ['-e', ''] }, renewMs: 200, leaseMs: 1_500, control: screen });
  await executor.start({ endpoint, homeKey: options.keys.publicKey, joinId: home.createJoin({ chatId: 'chat', name: 'PC', endpoint }).id });
  const online = (): boolean => home.list()[0]?.online === true;
  await until('it to join', online);
  await pause(500);
  cards.length = 0;
  const use = (caller: Caller, params: object = { do: 'see' }, surface: 'screen' | 'browser' = 'screen'): Promise<any> => home.control({ caller, computer: 'PC', surface, params: params as any });

  // A yes for commands is not a yes for the screen.
  const job = await home.submit({ chatId: 'one', computer: 'PC', command: 'echo hi' });
  await home.wait(job.id, 60_000);
  assert.deepEqual(cards.map((card) => card.type), ['chat']);
  answer = false;
  await assert.rejects(use(chat('one')), code('not_approved'));
  assert.deepEqual([screen.did, cards.at(-1)?.type], [[], 'control'], 'something happened without a yes');
  assert.match(cards.at(-1)!.facts.join(' '), /see everything on that screen.*8 hours|8 hours.*see everything on that screen/);
  answer = true;
  await use(chat('one'));
  await use(chat('one'), { do: 'type', text: 'a private sentence' });
  await use(chat('one'), { do: 'open', url: 'http://localhost' }, 'browser');
  assert.deepEqual(screen.did, ['helper', 'screen see', 'screen type', 'browser open'], 'the helper must arrive once, before the first look');
  assert.equal(cards.length, 3, 'one yes must cover the next actions');
  assert.ok(!audit.join().includes('private sentence'), 'typed text was written down');

  // One mouse, one chat.
  const asked = cards.length;
  await assert.rejects(use(chat('two')), code('screen_busy'));
  assert.equal(cards.length, asked + 1);
  assert.equal(home.list()[0].screen?.label, 'A chat');
  await home.releaseControl('two', home.list()[0].id);
  assert.ok(!screen.did.includes('end'), 'a chat let go of a screen it did not have');
  await home.releaseControl('one', home.list()[0].id);
  assert.equal(screen.did.at(-1), 'end');
  await use(chat('two'));
  await home.releaseControl('two', home.list()[0].id);
  await use(chat('one'));
  assert.equal(cards.length, asked + 1, 'letting go must not take the yes away');

  // Agents and schedules ask for themselves, by name.
  await home.releaseControl('one', home.list()[0].id);
  await use({ kind: 'agent', id: 'scout', chatId: 'run', label: 'the agent "Scout"' });
  assert.deepEqual([cards.at(-1)?.from, /1 hour/.test(cards.at(-1)!.facts[0])], ['the agent "Scout"', true]);

  // Every way of taking it back.
  const { id } = home.list()[0];
  for (const [end, name] of [[() => home.endAccess('one', 'PC'), 'ending'], [() => home.endControl(id), 'the Stop button']] as const) {
    await home.endControl(id);
    await use(chat('one'));
    const before: number = cards.length;
    await end();
    assert.equal(screen.did.at(-1), 'end', `${name} did not reach the computer`);
    answer = false;
    await assert.rejects(use(chat('one')), code('not_approved'));
    assert.equal(cards.length, before + 1, `${name} left the yes in place`);
    answer = true;
  }
  await use(chat('one'));
  let go!: () => void;
  screen.hold = new Promise((resolve) => { go = resolve; });
  const during = use(chat('one'));
  await pause(200);
  await home.setDevice('PC', { paused: true }, { owner: true });
  go();
  await assert.rejects(during, /paused/, 'a picture was shown after the owner paused that computer');
  screen.hold = null;
  await assert.rejects(use(chat('one')), code('paused'));
  await home.setDevice('PC', { paused: false }, { owner: true, lifting: home.lifts(home.find('PC'), { paused: false }) });

  // Without Home, the other computer lets go by itself, and a new Home knows no yes.
  await use(chat('one'));
  screen.did.length = 0;
  await home.close();
  for (const client of sockets.clients) client.terminate();
  await until('it to let go', () => screen.did.includes('end'));
  home = new ComputerHome(options);
  await home.load();
  await until('it to come back', online);
  answer = false;
  await pause(500);
  await assert.rejects(use(chat('one')), code('not_approved'));
  answer = true;
  await home.remove('PC');
  await assert.rejects(use(chat('one')), code('not_found'));
  await executor.close();
  await home.close();
  server.close();
  for (const client of sockets.clients) client.terminate();
}

const PAGE = `<!doctype html><title>Shop</title><style>body{margin:0}a,button,input{position:absolute;left:20px;height:30px}</style>
<input aria-label="Name" style="top:10px"><input type="password" aria-label="Secret" value="hunter2" style="top:60px"><button style="top:110px" onclick="document.title='Hello '+document.querySelector('input').value;console.error('button broke')">Greet</button>
<a href="/two" target="_blank" style="top:160px">New tab</a><button style="top:210px" onclick="alert('sure?')">Ask</button><p style="position:absolute;top:260px">Welcome text</p>
<script>window.keys=[];addEventListener('keydown',e=>keys.push(e.code+':'+e.key));addEventListener('keyup',e=>keys.push('up'))</script>`;

async function browser(): Promise<void> {
  if (!findBrowser()) { console.log('skipped the browser part: no browser of the Chromium family is installed'); return; }
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(req.url === '/two' ? '<title>Second</title>two' : PAGE); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
  const it = new Browser(path.join(root, 'profile'));
  const act = (params: object): Promise<Page> => it.perform(params, () => {}) as Promise<Page>;
  try {
    await assert.rejects(act({ do: 'see' }), code('not_open'));
    await assert.rejects(act({ do: 'open', url: 'file:///etc/passwd', hidden: true }), code('bad_request'));
    let page = await act({ do: 'open', url, hidden: true, width: 900, height: 600 });
    const ref = (name: string): number => page.items.find((item) => item.name === name)!.ref;
    assert.deepEqual([page.title, page.bounds.width, /Welcome text/.test(page.text)], ['Shop', 900, true]);
    assert.ok(Buffer.from(page.image, 'base64').length > 1_000);
    assert.ok(!JSON.stringify(page.items).includes('hunter2'), 'a password was read out');
    await act({ do: 'type', ref: ref('Name'), text: 'Ana é' });
    page = await act({ do: 'click', ref: ref('Greet') });
    assert.deepEqual([page.title, page.problems], ['Hello Ana é', ['Console: button broke']]);
    await assert.rejects(act({ do: 'type', ref: ref('Secret'), text: 'x' }), code('password_field'));
    page = await act({ do: 'click', x: page.items.find((item) => item.name === 'Ask')!.x, y: page.items.find((item) => item.name === 'Ask')!.y });
    assert.match(page.problems.join(), /sure\?/, 'a dialog blocked the page');
    await act({ do: 'run', script: 'document.activeElement.blur(); keys.length = 0' });
    await act({ do: 'key', keys: 'shift+w', hold_ms: 100 });
    assert.equal((await act({ do: 'run', script: 'keys' })).result, '["KeyW:W","up"]');
    page = await act({ do: 'see' });
    page = await act({ do: 'click', ref: ref('New tab') });
    assert.equal(page.title, 'Second', 'a new tab was not followed');
    await assert.rejects(act({ do: 'click', ref: 40 }), code('stale'));
    await act({ do: 'close' });
    await assert.rejects(act({ do: 'see' }), code('not_open'));
  } finally { it.close(); server.close(); await pause(1_500); }
}

(async () => {
  assert.deepEqual(parseKeys('Ctrl+Shift+S'), { key: 's', modifiers: ['ctrl', 'shift'] });
  assert.deepEqual(parseKeys('Return'), { key: 'enter', modifiers: [] });
  for (const bad of ['', 'ctrl+', 'boo+s']) assert.throws(() => parseKeys(bad), bad);
  await permissions();
  console.log('ok - the screen needs its own yes, belongs to one chat, and is let go of');
  await browser();
  console.log('ok - a real page is opened, read, clicked and typed into');
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => { /* the system clears it */ });
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
