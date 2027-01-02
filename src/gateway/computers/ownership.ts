import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

/** A transfer journal contains no messages, credentials, filenames or authority.
 * It belongs to one authenticated account on one gateway. Store operations must
 * be idempotent across a crash between an operation and the following receipt. */
export type Handoff = {
  version: 1; id: string; source: string; destination: string;
  kind: 'project' | 'chat'; subject: string; epoch: number; digest: string;
};
export type Inventory = { key: string; bytes: number; sha256: string }[];
export function inventoryDigest(entries: Inventory): string {
  const seen = new Set<string>();
  if (!entries.length) throw new Error('Empty inventory');
  const rows = entries.map(({ key, bytes, sha256 }) => {
    const folded = key.normalize('NFC').toLowerCase();
    if (!key || seen.has(folded) || !Number.isSafeInteger(bytes) || bytes < 0 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid or conflicting inventory');
    seen.add(folded);
    return JSON.stringify([key, bytes, sha256]);
  });
  return createHash('sha256').update(JSON.stringify(rows.sort())).digest('hex');
}
export function preview(subject: Omit<Handoff, 'version' | 'id' | 'digest'>, inventory: Inventory): Handoff {
  return checked({ ...subject, version: 1, id: randomUUID(), digest: inventoryDigest(inventory) });
}
function checked(p: Handoff): Handoff {
  if (p.version !== 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(p.id)
    || !['chat', 'project'].includes(p.kind) || !/^[a-f0-9]{64}$/.test(p.digest)
    || !Number.isSafeInteger(p.epoch + 1) || p.epoch < 0 || p.source === p.destination
    || ![p.source, p.destination, p.subject].every(s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(s))) throw new Error('Invalid transfer identity');
  return { version: 1, id: p.id, source: p.source, destination: p.destination, kind: p.kind, subject: p.subject, epoch: p.epoch, digest: p.digest };
}
function syncDirectory(dir: string) {
  if (process.platform === 'win32') return; // Node does not expose directory handles for FlushFileBuffers.
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
type Phase = 'requested' | 'frozen' | 'prepared' | 'retired' | 'active' | 'cancelled' | 'forwarded';
function read(file: string): string | undefined {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}
/** Install a fully flushed, immutable decision without replacing a concurrent decision. */
function record(file: string, value: string) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(temp, file); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || read(file) !== value) throw new Error('Conflicting transfer decision', { cause: e });
    }
    syncDirectory(path.dirname(file));
  } finally { fs.rmSync(temp, { force: true }); }
}
export interface SourceStore {
  // Fence all member writes and drain already admitted writes before returning.
  freeze(plan: Handoff): void;
  inventory(plan: Handoff): Inventory;
  release(plan: Handoff): void;
  // The old epoch must never be made writable again, including after restart.
  retire(plan: Handoff): void;
}
export interface DestinationStore {
  stage(plan: Handoff): void;
  inventory(plan: Handoff): Inventory;
  activate(plan: Handoff): void;
  discard(plan: Handoff): void;
}
/** The caller supplies a peer already authenticated and authorized for this exact
 * offer. A journal file or a running-command grant is not a commit credential. */
export class OwnershipJournal {
  constructor(private readonly root: string, readonly gateway: string) {}
  private dir(plan: Handoff) {
    const p = checked(plan);
    if (this.gateway !== p.source && this.gateway !== p.destination) throw new Error('Wrong gateway');
    return path.join(this.root, p.id);
  }
  private check(p: Handoff, role: 'source' | 'destination') {
    const dir = this.dir(p);
    if (this.gateway !== p[role]) throw new Error('Wrong transfer role');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    syncDirectory(this.root);
    record(path.join(dir, 'offer'), JSON.stringify(checked(p)));
  }
  status(p: Handoff): Phase | undefined {
    const dir = this.dir(p);
    const offer = read(path.join(dir, 'offer'));
    if (offer === undefined) return undefined;
    if (offer !== JSON.stringify(checked(p))) throw new Error('Transfer offer changed');
    const decision = read(path.join(dir, 'decision'));
    if (decision === 'cancelled') return 'cancelled';
    if (decision === 'retired') return read(path.join(dir, 'ack')) === 'forwarded' ? 'forwarded' : 'retired';
    if (decision === 'active') return 'active';
    if (decision !== undefined) throw new Error('Unreadable transfer decision');
    if (read(path.join(dir, 'prepared')) === p.digest) return 'prepared';
    if (read(path.join(dir, 'frozen')) === p.digest) return 'frozen';
    return 'requested';
  }
  private mark(p: Handoff, name: string, value: string) { record(path.join(this.dir(p), name), value); }
  private verify(p: Handoff, store: SourceStore | DestinationStore) {
    if (inventoryDigest(store.inventory(p)) !== p.digest) throw new Error('Transfer contents changed');
  }
  start(p: Handoff, source: SourceStore) {
    this.check(p, 'source');
    if (this.status(p) !== 'requested') throw new Error('Transfer already started');
    source.freeze(p);
    this.verify(p, source);
    this.mark(p, 'frozen', p.digest);
  }
  prepare(p: Handoff, target: DestinationStore) {
    this.check(p, 'destination');
    if (this.status(p) === 'requested') {
      target.stage(p);
      this.verify(p, target);
      this.mark(p, 'prepared', p.digest);
    }
    if (this.status(p) !== 'prepared') throw new Error('Destination not prepared');
    this.verify(p, target);
  }
  cancel(p: Handoff, source: Pick<SourceStore, 'release'>) {
    this.check(p, 'source');
    this.mark(p, 'decision', 'cancelled');
    source.release(p);
  }
  discard(p: Handoff, target: Pick<DestinationStore, 'discard'>, source: OwnershipJournal) {
    this.check(p, 'destination');
    if (source.gateway !== p.source || source.status(p) !== 'cancelled') throw new Error('Cancellation not confirmed');
    this.mark(p, 'decision', 'cancelled');
    target.discard(p);
  }
  /** Invoked only after the transport verifies the peer's receipt for this exact offer. */
  acceptReceipt(p: Handoff, phase: 'prepared' | 'retired' | 'active' | 'cancelled', store: SourceStore | DestinationStore) {
    const sending = phase === 'prepared' || phase === 'active';
    this.check(p, sending ? 'source' : 'destination');
    const state = this.status(p);
    if (phase === 'prepared' && state === 'frozen') {
      this.verify(p, store);
      this.mark(p, 'decision', 'retired');
      (store as SourceStore).retire(p);
    } else if (phase === 'retired' && state === 'prepared') {
      this.verify(p, store);
      (store as DestinationStore).activate(p);
      this.mark(p, 'decision', 'active');
    } else if (phase === 'active' && state === 'retired') {
      this.mark(p, 'ack', 'forwarded');
    } else if (phase === 'cancelled' && state !== 'active') {
      this.mark(p, 'decision', 'cancelled');
      (store as DestinationStore).discard(p);
    } else throw new Error('Unexpected peer receipt');
  }
  resume(p: Handoff, source: SourceStore, peer: OwnershipJournal, target: DestinationStore) {
    this.check(p, 'source');
    if (peer.gateway !== p.destination) throw new Error('Wrong peer');
    if (this.status(p) === 'requested') this.start(p, source);
    if (this.status(p) === 'cancelled') { this.cancel(p, source); peer.discard(p, target, this); return; }
    if (this.status(p) === 'forwarded') return;
    if (this.status(p) === 'frozen') {
      peer.prepare(p, target);
      this.verify(p, source);
      this.mark(p, 'decision', 'retired');
    }
    if (this.status(p) !== 'retired') throw new Error('Retirement not confirmed');
    source.retire(p);
    if (peer.status(p) !== 'active') {
      if (peer.status(p) !== 'prepared') throw new Error('Missing prepared destination');
      peer.verify(p, target);
      target.activate(p);
      peer.mark(p, 'decision', 'active');
    }
    this.mark(p, 'ack', 'forwarded');
  }
}
