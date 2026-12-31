/**
 * A port of another computer, opened on this one: what listens there on its own
 * localhost answers here on 127.0.0.1. Bytes travel over the connection that
 * computer already has with Home, so nothing new is reachable from outside.
 *
 * `Pipes` is the same on both sides. It carries many TCP connections over one
 * WebSocket. Each side sends at most WINDOW bytes the other has not passed on yet,
 * so a slow reader never fills memory or holds up anything else on the line. Both
 * sides count a little extra for each piece, so many tiny ones are held back too.
 */
import crypto from 'crypto';
import net from 'net';
import { CHUNK_BYTES, ComputerError } from './protocol';

const WINDOW = 1024 * 1024;
const LINE_FULL = 1024 * 1024;
/** Far more than every connection together can leave waiting. Whoever lets it come to this does not read. */
const LINE_DEAD = 64 * 1024 * 1024;
export const MOST_PIPES = 200;
const PIECE = 64;
/** A closed connection whose last data nobody takes for this long is cut. */
const STALLED_MS = 10 * 60_000;

type Pipe = { socket: net.Socket; tag: Buffer; started: boolean; sent: number; passedOn: number; got: number; owed: number;
  /** The other side knows it is over. What it sent before that may still be on its way out here. */
  told: boolean; retry?: NodeJS.Timeout };
type Link = { send: (message: object) => void; sendFrame: (frame: Buffer) => void; buffered: () => number; cut: () => void };

export const isPort = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= 65_535;
export const isPipeId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const pipeId = (): string => crypto.randomBytes(32).toString('hex');

export class Pipes {
  private readonly open = new Map<string, Pipe>();
  constructor(private readonly link: Link) {}

  get size(): number { return this.open.size; }
  has(id: string): boolean { return this.open.has(id); }

  /** Takes over a socket. Nothing is read from it before `start`, so the other side is ready first. */
  add(id: string, socket: net.Socket): { start: () => void } {
    if (this.open.size >= MOST_PIPES) throw new ComputerError('too_many', 'Too many connections are open to that computer.');
    if (this.open.has(id)) throw new ComputerError('protocol', 'That connection already exists.');
    const pipe: Pipe = { socket, tag: Buffer.from(id, 'hex'), started: false, sent: 0, passedOn: 0, got: 0, owed: 0, told: false };
    this.open.set(id, pipe);
    socket.pause();
    socket.on('error', () => { /* close follows */ });
    socket.on('data', (chunk: Buffer) => {
      if (pipe.told) return;
      for (let at = 0; at < chunk.length; at += CHUNK_BYTES) {
        const piece = chunk.subarray(at, at + CHUNK_BYTES);
        this.link.sendFrame(Buffer.concat([pipe.tag, piece]));
        pipe.sent += piece.length + PIECE;
      }
      this.flow(id, pipe);
    });
    socket.on('end', () => { if (this.open.get(id) === pipe && !pipe.told) this.link.send({ t: 'pipe', id, end: true }); });
    socket.on('close', () => {
      clearTimeout(pipe.retry);
      if (this.open.get(id) !== pipe) return;
      this.open.delete(id);
      if (!pipe.told) this.link.send({ t: 'pipe', id, gone: true });
    });
    if (socket.destroyed) this.open.delete(id);
    return {
      start: () => {
        if (this.open.get(id) !== pipe) return;
        pipe.started = true;
        // Says that it exists here now. A side that gave it up meanwhile answers that it is over.
        if (!pipe.told) this.link.send({ t: 'pipe', id, got: 0 });
        this.flow(id, pipe);
      },
    };
  }

  /** Reads on only while the other side keeps up and the line is free. */
  private flow(id: string, pipe: Pipe): void {
    if (!pipe.started || pipe.told || this.open.get(id) !== pipe) return;
    if (pipe.sent - pipe.passedOn >= WINDOW) { pipe.socket.pause(); return; }
    if (this.link.buffered() > LINE_FULL) {
      pipe.socket.pause();
      // One look at a time, however many answers come in meanwhile.
      pipe.retry ||= setTimeout(() => { pipe.retry = undefined; this.flow(id, pipe); }, 20);
      return;
    }
    pipe.socket.resume();
  }

  /** True when this data belongs to one of these connections. */
  receive(frame: Buffer): boolean {
    const id = frame.subarray(0, 32).toString('hex');
    const pipe = this.open.get(id);
    if (!pipe) return false;
    const data = Buffer.from(frame.subarray(32));
    const cost = data.length + PIECE;
    // More than was allowed, nothing at all, or data after the end: the other side does not keep to the rules.
    if (!data.length || pipe.told || pipe.owed + cost > WINDOW * 2) { this.drop(id, true); return true; }
    pipe.owed += cost;
    pipe.socket.write(data, () => {
      pipe.got += cost;
      pipe.owed -= cost;
      if (this.open.get(id) === pipe && !pipe.told) this.link.send({ t: 'pipe', id, got: pipe.got });
    });
    return true;
  }

  control(message: any): void {
    if (!isPipeId(message?.id)) return;
    const pipe = this.open.get(message.id);
    // The other side still has one that is over here, for example because it was given up while that side was connecting.
    if (!pipe) {
      if (message.gone === true) return;
      if (this.link.buffered() > LINE_DEAD) this.link.cut();
      else this.link.send({ t: 'pipe', id: message.id, gone: true });
      return;
    }
    if (pipe.told) return;
    if (message.gone === true) this.finish(pipe);
    else if (message.end === true) pipe.socket.end();
    else if (Number.isSafeInteger(message.got) && message.got > pipe.passedOn && message.got <= pipe.sent) { pipe.passedOn = message.got; this.flow(message.id, pipe); }
  }

  /** Closed over there. What already arrived still goes out here, for as long as someone takes it. It counts as open until then. */
  private finish(pipe: Pipe): void {
    pipe.told = true;
    clearTimeout(pipe.retry);
    pipe.socket.setTimeout(STALLED_MS, () => pipe.socket.destroy());
    pipe.socket.resume();
    pipe.socket.destroySoon();
  }

  drop(id: string, tell: boolean): void {
    const pipe = this.open.get(id);
    if (!pipe) return;
    this.open.delete(id);
    clearTimeout(pipe.retry);
    if (tell && !pipe.told) this.link.send({ t: 'pipe', id, gone: true });
    pipe.told = true;
    pipe.socket.destroy();
  }

  closeAll(): void { for (const id of [...this.open.keys()]) this.drop(id, false); }
}

/** Connects to what listens on this computer's own localhost, on either kind of address. */
export async function connectLocal(port: number, timeoutMs = 5_000): Promise<net.Socket | null> {
  for (const host of ['127.0.0.1', '::1']) {
    const socket = await new Promise<net.Socket | null>((resolve) => {
      const trying: net.Socket = net.connect({ host, port, allowHalfOpen: true });
      const no = (): void => { trying.destroy(); resolve(null); };
      trying.setTimeout(timeoutMs, no);
      trying.on('error', no);
      trying.once('connect', () => { trying.setTimeout(0); trying.pause(); resolve(trying); });
    });
    if (socket) return socket;
  }
  return null;
}

/** `port` is on the other computer, `local` the one that answers here. */
export type OpenPort = { id: string; deviceId: string; chatId: string; port: number; local: number; since: number };
type Listening = OpenPort & { server: net.Server; sockets: Set<net.Socket>; check: () => void };

/** The ports of other computers that are open here. In memory only. */
export class PortDesk {
  private readonly ports = new Map<string, Listening>();
  /** One at a time, so two requests for the same port share it and the limit holds. */
  private turn: Promise<unknown> = Promise.resolve();
  constructor(private readonly most = 10) {}

  /** Those whose approval still counts. One that does not is closed on the way. */
  list(): OpenPort[] {
    this.close((item) => { try { (item as Listening).check(); return false; } catch { return true; } });
    return [...this.ports.values()].map(({ id, deviceId, chatId, port, local, since }) => ({ id, deviceId, chatId, port, local, since }));
  }

  /** `check` throws once what was approved is over. `connect` carries one connection to the other computer. */
  open(want: { deviceId: string; chatId: string; port: number; check: () => void; connect: (socket: net.Socket) => Promise<void> }): Promise<OpenPort> {
    const next = this.turn.catch(() => { /* reported to its caller */ }).then(() => this.openNow(want));
    this.turn = next;
    return next;
  }

  private async openNow(want: Parameters<PortDesk['open']>[0]): Promise<OpenPort> {
    want.check();
    const same = this.list().find((item) => item.deviceId === want.deviceId && item.chatId === want.chatId && item.port === want.port);
    if (same) return same;
    if (this.ports.size >= this.most) throw new ComputerError('too_many', `${this.most} ports of other computers are open here already. Close one first.`);
    const sockets = new Set<net.Socket>();
    const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
      sockets.add(socket);
      socket.on('error', () => { /* close follows */ });
      socket.on('close', () => sockets.delete(socket));
      try { want.check(); } catch { socket.destroy(); return; }
      want.connect(socket).catch(() => socket.destroy());
    });
    const local = await this.listen(server, want.port);
    const item: Listening = { id: crypto.randomBytes(4).toString('hex'), deviceId: want.deviceId, chatId: want.chatId, port: want.port, local, since: Date.now(), server, sockets, check: want.check };
    // The approval may have ended while the port was being opened.
    try { want.check(); } catch (error) { server.close(); throw error; }
    this.ports.set(item.id, item);
    return item;
  }

  /**
   * The same number where possible, because pages often name their own port. Never
   * one something already answers on: Windows would let this take its visitors.
   */
  private async listen(server: net.Server, port: number): Promise<number> {
    const on = (wanted: number): Promise<boolean> => new Promise((resolve) => {
      const no = (): void => resolve(false);
      server.once('error', no);
      server.listen(wanted, '127.0.0.1', () => { server.off('error', no); resolve(true); });
    });
    const taken = port < 1_024 || await connectLocal(port, 500).then((socket) => { socket?.destroy(); return Boolean(socket); });
    if ((taken || !await on(port)) && !await on(0)) throw new ComputerError('failed', 'No port could be opened on this computer.');
    return (server.address() as net.AddressInfo).port;
  }

  /** Done when it returns: nothing new gets in, and open connections are cut. */
  close(match: (item: OpenPort) => boolean): OpenPort[] {
    const gone = [...this.ports.values()].filter(match);
    for (const item of gone) {
      this.ports.delete(item.id);
      item.server.close();
      for (const socket of item.sockets) socket.destroy();
    }
    return gone;
  }
}
