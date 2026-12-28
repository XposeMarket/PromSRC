/**
 * Short signed requests from Home to one connected computer, and file data in
 * both directions. Everything belongs to one connection: when it drops, every
 * open request fails, and nothing is sent again by itself.
 */
import type WebSocket from 'ws';
import { ComputerError, blobFrames, packText, sha256, sign, unpackText, verify, type OpGrant } from './protocol';
import type { Wire } from './project-sync';

type Open = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Taking = { size: number; got: number; parts: Buffer[]; take: (data: Buffer) => void };

const BATCH_BYTES = 32 * 1024 * 1024;

export class Requests {
  private seq = 0;
  private readonly open = new Map<number, Open>();
  private readonly taking = new Map<string, Taking>();
  private closed = false;

  constructor(private readonly link: {
    ws: WebSocket; connectionId: string; device: { id: string; key: string; name: string; platform: string }; instanceId: string; epoch: number; homePrivateKey: string;
  }) {}

  ask(kind: string, params: object, options: { timeoutMs?: number } = {}): Promise<any> {
    const { ws, device, connectionId, instanceId, epoch, homePrivateKey } = this.link;
    if (this.closed || ws.readyState !== ws.OPEN) return Promise.reject(this.dropped());
    const seq = (this.seq += 1);
    const text = JSON.stringify(params);
    const grant: OpGrant = { v: 1, seq, kind, deviceId: device.id, instanceId, epoch, connectionId, params: sha256(text) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.open.delete(seq);
        reject(new ComputerError('no_answer', `${device.name} did not answer in time. What it did is not known; look at it before trying again.`));
      }, options.timeoutMs ?? 60_000);
      this.open.set(seq, { resolve, reject, timer });
      ws.send(JSON.stringify({ t: 'op', grant, sig: sign(homePrivateKey, 'op', grant), ...packText(text) }));
    });
  }

  answer(message: any): void {
    const { device, connectionId } = this.link;
    const waiting = this.open.get(message.seq);
    if (!waiting) return;
    const text = unpackText(message);
    if (!verify(device.key, 'op-result', { connectionId, seq: message.seq, ok: message.ok === true, result: sha256(text) }, message.sig)) throw new ComputerError('protocol', 'bad answer');
    this.open.delete(message.seq);
    clearTimeout(waiting.timer);
    const value = JSON.parse(text);
    if (message.ok === true) waiting.resolve(value);
    else waiting.reject(new ComputerError(String(value?.code || 'failed').slice(0, 40), `${device.name}: ${String(value?.message || 'It failed.').replace(/[\x00-\x1f]/g, ' ').slice(0, 600)}`));
  }

  /** True when this data was asked for. */
  receive(frame: Buffer): boolean {
    const hash = frame.subarray(0, 32).toString('hex');
    const item = this.taking.get(hash);
    if (!item) return false;
    const chunk = Buffer.from(frame.subarray(32));
    item.got += chunk.length;
    if (!chunk.length || item.got > item.size) throw new ComputerError('unexpected_data', 'Received more file data than asked for.');
    item.parts.push(chunk);
    if (item.got < item.size) return true;
    this.taking.delete(hash);
    const data = Buffer.concat(item.parts);
    if (sha256(data) !== hash) throw new ComputerError('hash_mismatch', 'File data arrived altered.');
    item.take(data);
    return true;
  }

  private dropped(): ComputerError { return new ComputerError('offline', `The connection to ${this.link.device.name} dropped.`); }

  close(): void {
    this.closed = true;
    for (const waiting of this.open.values()) { clearTimeout(waiting.timer); waiting.reject(this.dropped()); }
    this.open.clear();
    this.taking.clear();
  }

  /** What copying a project needs from this connection. Files can be marked executable everywhere except Windows. */
  forComputer(): Wire {
    return {
      posix: this.link.device.platform !== 'win32',
      op: (kind, params, options) => this.ask(kind, params, options),
      sendBlock: async (hash, data) => {
        const { ws } = this.link;
        for (const frame of blobFrames(data, hash)) {
          // Kept short, so lease answers are never stuck behind file data on a slow line.
          while (ws.bufferedAmount > 1024 * 1024 && ws.readyState === ws.OPEN) await new Promise((resolve) => setTimeout(resolve, 10));
          if (this.closed || ws.readyState !== ws.OPEN) throw this.dropped();
          ws.send(frame);
        }
      },
      fetchBlocks: async (id, want, take) => {
        for (let at = 0; at < want.length;) {
          const batch: typeof want = [];
          for (let bytes = 0; at < want.length && batch.length < 2_000 && (!batch.length || bytes + want[at].size <= BATCH_BYTES); at += 1) { batch.push(want[at]); bytes += want[at].size; }
          let writing: Promise<void> = Promise.resolve();
          for (const item of batch) {
            this.taking.set(item.sha256, { size: item.size, got: 0, parts: [], take: (data) => { writing = writing.then(() => take(item.sha256, data)); writing.catch(() => { /* awaited below */ }); } });
          }
          try {
            await this.ask('project.read', { id, want: batch }, { timeoutMs: 30 * 60_000 });
            await writing;
            if (batch.some((item) => this.taking.has(item.sha256))) throw new ComputerError('incomplete', `${this.link.device.name} did not send every part.`);
          } finally { for (const item of batch) this.taking.delete(item.sha256); }
        }
      },
    };
  }
}
