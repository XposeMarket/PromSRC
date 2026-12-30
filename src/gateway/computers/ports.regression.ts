/**
 * A port of another computer opened here, over real sockets: whole pages and big
 * transfers, slow readers, lost connections, and everyone who may not.
 * Run: npx tsx src/gateway/computers/ports.regression.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Executor } from './executor';
import { ComputerHome, type ApprovalCard, type HomeOptions } from './home';
import { PortDesk, Pipes, pipeId } from './ports';
import { generateKeys, sha256 } from './protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-ports-'));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) { const value = await check(); if (value) return value as NonNullable<T>; if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`); await pause(25); }
}
const code = (expected: string) => (error: any): boolean => { assert.equal(error?.code, expected, error?.message); return true; };
const listen = (server: net.Server, port = 0): Promise<number> => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
/** Everything a connection gets until the other side ends it. Null when it got nothing or was cut. */
const talk = (port: number, send: Buffer | string, half = false): Promise<Buffer | null> => new Promise((resolve) => {
  const parts: Buffer[] = [];
  const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }, () => { if (half) socket.end(send); else socket.write(send); });
  socket.on('data', (chunk) => parts.push(chunk));
  socket.on('end', () => { socket.end(); resolve(parts.length ? Buffer.concat(parts) : null); });
  socket.on('error', () => resolve(null));
  socket.on('close', () => resolve(null));
});

(async () => {
  const cards: ApprovalCard[] = [];
  const options: HomeOptions = {
    stateFile: path.join(root, 'state', 'home.json'), resultsDir: path.join(root, 'results'), keys: generateKeys(), name: 'Home', graceMs: 1_000,
    requestApproval: async (card) => { cards.push(card); return true; },
  };
  const home = new ComputerHome(options);
  await home.load();
  const server = http.createServer(), sockets = new WebSocketServer({ noServer: true });
  let cutOff = false;
  server.on('upgrade', (req, socket, head) => { if (cutOff) socket.destroy(); else sockets.handleUpgrade(req, socket, head, (ws) => home.accept(ws)); });
  const endpoint = `http://127.0.0.1:${await listen(server)}`;
  const executor = new Executor({ dir: path.join(root, 'pc'), log: () => {}, watchdog: { command: process.execPath, args: [...process.execArgv, path.join(__dirname, 'executor-cli.ts'), '__watchdog'] }, renewMs: 300 });
  await executor.start({ endpoint, homeKey: options.keys.publicKey, joinId: home.createJoin({ chatId: 'chat', name: 'PC', endpoint }).id });
  const online = (): boolean => home.list()[0]?.online === true;
  await until('it to be online', online);
  const caller = (id = 'chat', kind = 'chat'): any => ({ kind, id, chatId: id, label: `this ${kind}` });
  const open = (port: number, who = caller()) => home.openPort({ caller: who, computer: 'PC', port });

  // A site there: a page, a big download, and an upload that is measured.
  const big = crypto.randomBytes(24 * 1024 * 1024);
  const site = http.createServer((req, res) => {
    if (req.url === '/big') { res.end(big); return; }
    if (req.method === 'POST') { const hash = crypto.createHash('sha256'); req.on('data', (chunk) => hash.update(chunk)); req.on('end', () => res.end(hash.digest('hex'))); return; }
    res.end(`<h1>Hello ${req.headers.host}</h1>`);
  });
  const there = await listen(site);

  // The first use asks, like a command would, and says what it is.
  const { open: port, listening } = await open(there);
  assert.deepEqual([cards.length, cards[1].type, listening], [2, 'chat', true]);
  assert.match(cards[1].detail, new RegExp(`Port ${there} of PC, opened on this computer only`));
  assert.notEqual(port.local, there, 'it took a port something here already answers on');
  const url = `http://127.0.0.1:${port.local}`;
  assert.equal(await (await fetch(url)).text(), `<h1>Hello 127.0.0.1:${port.local}</h1>`);
  assert.equal(sha256(Buffer.from(await (await fetch(`${url}/big`)).arrayBuffer())), sha256(big), 'a big download arrived altered');
  assert.equal(await (await fetch(url, { method: 'POST', body: big })).text(), sha256(big), 'a big upload arrived altered');
  assert.deepEqual((await Promise.all(Array.from({ length: 40 }, () => fetch(url).then((res) => res.text())))).filter((text) => text.startsWith('<h1>Hello')).length, 40);
  assert.equal((await open(there)).open.id, port.id, 'the same port was opened twice');
  assert.equal(cards.length, 2, 'it asked again');

  // Servers that speak first, and clients that close their half before the answer comes.
  const first = net.createServer((socket) => { socket.on('error', () => {}); socket.end('ready\n'); });
  assert.equal(String(await talk((await open(await listen(first))).open.local, '')), 'ready\n');
  const echo = net.createServer({ allowHalfOpen: true }, (socket) => { const parts: Buffer[] = []; socket.on('error', () => {}); socket.on('data', (chunk) => parts.push(chunk)); socket.on('end', () => socket.end(Buffer.concat(parts))); });
  const echoed = await talk((await open(await listen(echo))).open.local, big.subarray(0, 5_000_000), true);
  assert.ok(echoed?.equals(big.subarray(0, 5_000_000)), `an answer after a half close was cut to ${echoed?.length} bytes`);

  // Someone who does not read holds up nobody, and does not fill memory.
  const lazy = net.connect({ port: port.local, host: '127.0.0.1' });
  lazy.on('error', () => {});
  lazy.pause();
  lazy.write('GET /big HTTP/1.1\r\nHost: x\r\n\r\n');
  await pause(1_000);
  const pipes = (): any[] => [...(executor as any).pipes.open.values()];
  assert.ok(pipes().every((pipe) => pipe.sent - pipe.passedOn <= 1024 * 1024 + 256 * 1024), 'more was sent than the other side can take');
  assert.ok(pipes().some((pipe) => pipe.sent > pipe.passedOn), 'this checks nothing unless one is waiting');
  assert.match(await (await fetch(url)).text(), /Hello/);
  lazy.destroy();
  await until('its connection there to close', () => !pipes().some((pipe) => pipe.sent > pipe.passedOn));

  // A program over there that does not keep to the rules cannot fill memory or keep this one busy.
  {
    const told: any[] = [];
    let line = 0, looks = 0, cuts = 0;
    const pipes = new Pipes({ send: (message) => told.push(message), sendFrame: () => {}, buffered: () => { looks += 1; return line; }, cut: () => { cuts += 1; } });
    const stuck = (): any => { const socket = new net.Socket(); (socket as any).write = () => false; return socket; };
    const id = pipeId(), tag = Buffer.from(id, 'hex');
    pipes.add(id, stuck()).start();
    assert.equal(pipes.receive(tag), true);
    assert.deepEqual([pipes.size, told.at(-1)], [0, { t: 'pipe', id, gone: true }], 'an empty piece was queued');
    const tiny = pipeId(), one = Buffer.concat([Buffer.from(tiny, 'hex'), Buffer.from('x')]);
    pipes.add(tiny, stuck()).start();
    let taken = 0;
    while (pipes.has(tiny) && taken < 100_000) { pipes.receive(one); taken += 1; }
    assert.ok(taken < 40_000, `${taken} tiny pieces were queued`);
    const busy = pipeId();
    line = 9e9;
    const socket = stuck();
    pipes.add(busy, socket).start();
    for (let i = 0; i < 1_000; i += 1) socket.emit('data', Buffer.from('ab'));
    looks = 0;
    for (let got = 1; got <= 5_000; got += 1) pipes.control({ t: 'pipe', id: busy, got });
    const asked = looks;
    await pause(300);
    assert.ok(looks - asked < 40, `${looks - asked} looks at a full line in 0.3 seconds`);
    // Given up here while the other side was still connecting: told so as soon as that side has it. A goodbye gets no answer.
    const late = pipeId();
    line = 0;
    told.length = 0;
    pipes.control({ t: 'pipe', id: late, got: 0 });
    pipes.control({ t: 'pipe', id: late, gone: true });
    assert.deepEqual(told, [{ t: 'pipe', id: late, gone: true }]);
    // One that asks on and on without reading the answers loses the whole line, instead of filling memory.
    line = 65 * 1024 * 1024;
    pipes.control({ t: 'pipe', id: late, got: 0 });
    assert.deepEqual([told.length, cuts], [1, 1]);
    pipes.closeAll();
    // Two requests at once share one port, and the limit counts those on their way.
    const desk = new PortDesk(1);
    const want = (port: number): any => ({ deviceId: 'd', chatId: 'c', port, check: () => {}, connect: async () => {} });
    const [a, b, more] = await Promise.allSettled([desk.open(want(41_999)), desk.open(want(41_999)), desk.open(want(42_001))]);
    assert.equal((a as any).value.id, (b as any).value.id, 'the same port was opened twice');
    assert.equal((more as any).reason?.code, 'too_many');
    desk.close(() => true);
  }

  // The end of a download reaches a slow reader, also after the server closed its side. Until then it counts as open.
  const closer = net.createServer((socket) => { socket.on('error', () => {}); socket.end(big.subarray(0, 700_000)); });
  const closing = (await open(await listen(closer))).open;
  const slow = net.connect({ port: closing.local, host: '127.0.0.1', allowHalfOpen: true });
  slow.pause();
  slow.end();
  await pause(1_500);
  const rest: Buffer[] = [];
  slow.on('data', (chunk) => rest.push(chunk));
  slow.resume();
  await new Promise((resolve) => slow.on('end', resolve));
  assert.ok(Buffer.concat(rest).equals(big.subarray(0, 700_000)), 'the end of an answer was cut');

  // Nothing listens there: said so, and a visitor is turned away instead of left waiting.
  const free = net.createServer();
  const empty = await listen(free);
  await new Promise((resolve) => free.close(resolve));
  const none = await open(empty);
  assert.equal(none.listening, false);
  assert.equal(none.open.local, empty, 'the same number was free here');
  assert.equal(await talk(none.open.local, 'x'), null);

  // A lost connection cuts what is open. The port works again when it is back.
  const waiting = net.createServer((socket) => { socket.on('error', () => {}); });
  const { open: held } = await open(await listen(waiting));
  const stuck = talk(held.local, 'hello');
  await until('it to arrive there', () => pipes().length > 0);
  cutOff = true;
  for (const client of sockets.clients) client.terminate();
  assert.equal(await stuck, null, 'a visitor was left waiting on a dead line');
  await until('the other side to let go', () => pipes().length === 0);
  assert.equal(await talk(port.local, 'GET / HTTP/1.0\r\n\r\n'), null);
  cutOff = false;
  await until('it to be back', online);
  assert.match(await (await fetch(url)).text(), /Hello/, 'the port did not come back with the connection');

  // Access ends while the other computer is still connecting: no connection is left there.
  const slowConnect = (executor as any).openPort.bind(executor);
  let reached!: () => void, go!: () => void;
  const connecting = new Promise<void>((resolve) => { reached = resolve; }), going = new Promise<void>((resolve) => { go = resolve; });
  (executor as any).openPort = async (params: any, alive: () => void) => { if (params.stream) { reached(); await going; } return slowConnect(params, alive); };
  const visitor = talk(held.local, 'hello');
  await connecting;
  assert.equal(home.closePort(String(held.port), 'chat').id, held.id);
  for (let i = 0; i < 1_100; i += 1) (executor as any).pipes.control({ t: 'pipe', id: pipeId(), gone: true });
  await pause(300);
  go();
  assert.equal(await visitor, null);
  await pause(500);
  assert.equal(pipes().filter((pipe) => pipe.socket.remotePort === held.port).length, 0, 'a connection nobody waits for was left open there');
  (executor as any).openPort = slowConnect;

  // Who may not.
  await assert.rejects(open(there, caller('job', 'schedule')), code('main_chat_only'));
  await assert.rejects(open(0), code('bad_port'));
  await assert.rejects(open(70_000), code('bad_port'));
  assert.throws(() => home.closePort(port.id, 'someone else'), code('not_found'));
  options.requestApproval = async () => false;
  await assert.rejects(open(there, caller('another')), code('not_approved'));
  options.requestApproval = async () => true;

  // Every way it ends. Nothing answers afterwards.
  const closed = async (local: number): Promise<void> => { assert.equal(await talk(local, 'GET / HTTP/1.0\r\n\r\n'), null, 'it still answers'); };
  assert.equal(home.closePort(String(there), 'chat').id, port.id);
  await closed(port.local);
  const second = (await open(there)).open;
  // The number of one port there may be the number of another one here. The port there is meant.
  const { open: other } = await open(second.local);
  assert.equal(home.closePort(String(second.local), 'chat', 'PC').id, other.id);
  await home.endAccess('chat', 'PC');
  await closed(second.local);
  assert.deepEqual(home.openPorts(), []);
  // Kept for tests from now on, also for one that was already asked for.
  const asked = assert.rejects(open(there), code('tests_only'));
  await home.setDevice('PC', { testsOnly: true }, { owner: true });
  await asked;
  await assert.rejects(open(there), code('tests_only'));
  const test = (await home.openPort({ caller: caller(), computer: 'PC', port: there, task: 'test' })).open;
  assert.match(await (await fetch(`http://127.0.0.1:${test.local}`)).text(), /Hello/);
  assert.equal(home.closePort(String(there), 'chat', 'PC').id, test.id);
  await home.setDevice('PC', { testsOnly: false }, { owner: true, lifting: ['let it take all kinds of work, not only tests'] });
  const third = (await open(there)).open;
  await home.setDevice('PC', { paused: true }, { owner: true });
  await closed(third.local);
  await assert.rejects(open(there), code('paused'));
  await home.setDevice('PC', { paused: false }, { owner: true, lifting: ['let work run there again'] });
  const fourth = (await open(there)).open;
  const access = [...(home as any).access.values()][0];
  access.wall -= 9 * 3_600_000;
  await closed(fourth.local);
  assert.deepEqual(home.openPorts(), [], 'one whose approval ran out is still listed');
  // The program there started again: what was open for the one before closes by itself.
  const sixth = (await open(there)).open;
  (executor as any).instanceId = crypto.randomUUID();
  (executor as any).descriptor.instanceId = (executor as any).instanceId;
  const { epoch } = home.list()[0];
  (executor as any).ws.terminate();
  await until('it to be back as a new one', () => online() && home.list()[0].epoch > epoch);
  assert.equal((home as any).ports.ports.size, 0, 'it waits for someone to look');
  await closed(sixth.local);
  const fifth = (await open(there)).open;
  await home.handOver();
  await closed(fifth.local);

  await executor.close();
  await home.close();
  for (const item of [site, first, echo, waiting, closer, server]) item.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  console.log('ok - a port of another computer opens here, whole, only for the chat that may, and closes every way it should');
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
