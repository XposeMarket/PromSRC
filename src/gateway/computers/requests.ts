/**
 * Short signed requests from Home to one connected computer, and file data in
 * both directions. Everything belongs to one connection: when it drops, every
 * open request fails, and nothing is sent again by itself.
 */
import crypto from 'crypto';
import type WebSocket from 'ws';
import { ComputerError, TextParts, blobFrames, blockTag, lineFree, packText, sha256, sign, unpackText, verify, type OpGrant } from './protocol';
import type { Wire } from './project-sync';

type Open = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Taking = { hash: string; size: number; got: number; parts: Buffer[]; take: (data: Buffer) => void };

const BATCH_BYTES = 32 * 1024 * 1024;

export class Requests {
  private seq = 0;
  /** Counts down, so a long request has a name for its parts before it has its number. */
  private partsId = 0;
  private sending: Promise<unknown> = Promise.resolve();
  private readonly open = new Map<number, Open>();
  /** By tag, which names the batch that asked, so two batches never share data. */
  private readonly taking = new Map<string, Taking>();
  private readonly parts = new TextParts();
  private closed = false;

  constructor(private readonly link: {
    ws: WebSocket; connectionId: string; device: { id: string; key: string; name: string; platform: string }; instanceId: string; epoch: number; homePrivateKey: string;
  }) {}

  /** `check` runs in the same step as sending, so nothing can be withdrawn in between. */
  async ask(kind: string, params: object, options: { timeoutMs?: number; check?: () => void } = {}): Promise<any> {
    const { ws, device, connectionId, instanceId, epoch, homePrivateKey } = this.link;
    const text = JSON.stringify(params);
    const bodies = await packText(text);
    const last = bodies.pop()!;
    const parts = bodies.length ? await this.sendParts(bodies, options.check) : undefined;
    try {
      if (this.closed || ws.readyState !== ws.OPEN) throw this.dropped();
      options.check?.();
    } catch (error) { this.dropParts(parts); throw error; }
    // Numbered and sent in one step, so requests arrive in the order of their numbers.
    const seq = (this.seq += 1);
    const grant: OpGrant = { v: 1, seq, kind, deviceId: device.id, instanceId, epoch, connectionId, params: sha256(text) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.open.delete(seq);
        this.parts.drop(seq);
        reject(new ComputerError('no_answer', `${device.name} did not answer in time. What it did is not known; look at it before trying again.`));
      }, options.timeoutMs ?? 60_000);
      this.open.set(seq, { resolve, reject, timer });
      ws.send(JSON.stringify({ t: 'op', seq: parts ?? seq, grant, sig: sign(homePrivateKey, 'op', grant), body: last }));
    });
  }

  /** All but the last part, one long request at a time. Short ones go in between, so a long one only gets its number when its parts have gone. */
  private sendParts(bodies: string[], check?: () => void): Promise<number> {
    const { ws } = this.link;
    const id = (this.partsId -= 1);
    const sent = this.sending.then(async () => {
      try {
        for (const body of bodies) {
          if (this.closed || ws.readyState !== ws.OPEN) throw this.dropped();
          check?.();
          ws.send(JSON.stringify({ t: 'op_part', seq: id, body, more: true }));
          if (!await lineFree(ws)) throw this.dropped();
        }
      } catch (error) { this.dropParts(id); throw error; }
      return id;
    });
    this.sending = sent.catch(() => { /* its caller hears of it */ });
    return sent;
  }

  /**
   * The other side keeps the parts of a request until its last one. This ends one
   * that was withdrawn with a request that cannot be carried out: it is for
   * nothing, and what was sent does not match its signature. Every version of the
   * program refuses it and forgets the parts. Nobody waits for that answer.
   */
  private dropParts(id: number | undefined): void {
    const { ws, device, instanceId, epoch, connectionId, homePrivateKey } = this.link;
    if (id === undefined || ws.readyState !== ws.OPEN) return;
    const grant: OpGrant = { v: 1, seq: (this.seq += 1), kind: 'withdrawn', deviceId: device.id, instanceId, epoch, connectionId, params: sha256('') };
    ws.send(JSON.stringify({ t: 'op', seq: id, grant, sig: sign(homePrivateKey, 'op', grant), body: '' }));
  }

  async answer(message: any): Promise<void> {
    const { device, connectionId } = this.link;
    // A long answer may take its time as long as it keeps coming, and others may wait behind it.
    if (message.t === 'op_part') for (const { timer } of this.open.values()) timer.refresh();
    if (!this.open.has(message.seq)) return;
    const body = this.parts.add({ ...message, more: message.t === 'op_part' });
    if (body === null) return;
    const text = await unpackText(body);
    const waiting = this.open.get(message.seq);
    if (!waiting) return;
    if (!verify(device.key, 'op-result', { connectionId, seq: message.seq, ok: message.ok === true, result: sha256(text) }, message.sig)) throw new ComputerError('protocol', 'bad answer');
    this.open.delete(message.seq);
    clearTimeout(waiting.timer);
    const value = JSON.parse(text);
    if (message.ok === true) waiting.resolve(value);
    else waiting.reject(new ComputerError(String(value?.code || 'failed').slice(0, 40), `${device.name}: ${String(value?.message || 'It failed.').replace(/[\x00-\x1f]/g, ' ').slice(0, 600)}`));
  }

  /** True when this data was asked for. */
  receive(frame: Buffer): boolean {
    const tag = frame.subarray(0, 32).toString('hex');
    const item = this.taking.get(tag);
    if (!item) return false;
    const chunk = Buffer.from(frame.subarray(32));
    item.got += chunk.length;
    if (!chunk.length || item.got > item.size) throw new ComputerError('unexpected_data', 'Received more file data than asked for.');
    item.parts.push(chunk);
    if (item.got < item.size) return true;
    this.taking.delete(tag);
    const data = Buffer.concat(item.parts);
    if (sha256(data) !== item.hash) throw new ComputerError('hash_mismatch', 'File data arrived altered.');
    item.take(data);
    return true;
  }

  private dropped(): ComputerError { return new ComputerError('offline', `The connection to ${this.link.device.name} dropped.`); }

  close(): void {
    this.closed = true;
    for (const waiting of this.open.values()) { clearTimeout(waiting.timer); waiting.reject(this.dropped()); }
    this.open.clear();
    this.taking.clear();
    this.parts.clear();
  }

  /** Sends bytes whose bare hash the other side already expects, such as a newer version of its program. */
  async sendExpected(hash: string, data: Buffer): Promise<void> { await this.push(hash, data); }

  /** `check` runs in the same step as sending each piece, after any wait for a slow line. */
  private async push(tag: string, data: Buffer, check?: () => void): Promise<void> {
    const { ws } = this.link;
    for (const frame of blobFrames(data, tag)) {
      // Kept short, so lease answers are never stuck behind file data on a slow line.
      while (ws.bufferedAmount > 1024 * 1024 && ws.readyState === ws.OPEN) await new Promise((resolve) => setTimeout(resolve, 10));
      if (this.closed || ws.readyState !== ws.OPEN) throw this.dropped();
      check?.();
      ws.send(frame);
    }
  }

  /** What copying a project needs from this connection. Files can be marked executable everywhere except Windows. */
  forComputer(): Wire {
    return {
      posix: this.link.device.platform !== 'win32',
      op: (kind, params, options) => this.ask(kind, params, options),
      sendBlock: (transfer, hash, data, check) => this.push(blockTag(transfer, hash), data, check),
      fetchBlocks: async (id, want, take, check) => {
        for (let at = 0; at < want.length;) {
          const batch: typeof want = [];
          for (let bytes = 0; at < want.length && batch.length < 2_000 && (!batch.length || bytes + want[at].size <= BATCH_BYTES); at += 1) { batch.push(want[at]); bytes += want[at].size; }
          let writing: Promise<void> = Promise.resolve();
          const name = crypto.randomUUID();
          for (const item of batch) {
            this.taking.set(blockTag(name, item.sha256), { hash: item.sha256, size: item.size, got: 0, parts: [], take: (data) => { writing = writing.then(() => take(item.sha256, data)); writing.catch(() => { /* awaited below */ }); } });
          }
          try {
            await this.ask('project.read', { id, batch: name, want: batch }, { timeoutMs: 30 * 60_000, check });
            await writing;
            if (batch.some((item) => this.taking.has(blockTag(name, item.sha256)))) throw new ComputerError('incomplete', `${this.link.device.name} did not send every part.`);
          } finally { for (const item of batch) this.taking.delete(blockTag(name, item.sha256)); }
        }
      },
    };
  }
}
