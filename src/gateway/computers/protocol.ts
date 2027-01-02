/**
 * Wire contract shared by Home (the gateway) and an executor (the computer that
 * runs approved jobs). Kept free of gateway imports: it is bundled into the
 * single file the other computer downloads.
 *
 * TLS gives confidentiality. The Ed25519 keys here prove who is talking, and are
 * pinned at join time, so a rotated TLS certificate never changes who is trusted.
 */
import crypto from 'crypto';
import type WebSocket from 'ws';
import { promisify } from 'util';
import zlib from 'zlib';

export const PROTOCOL = 'prometheus-computer/1';
export const CONNECT_PATH = '/api/computers/connect';
/** The executor takes nothing new, and lets go of the screen, this long after its last renewal was sent. */
export const LEASE_MS = 30_000;
/** A command that is already running goes on this long without contact, then it is stopped there. */
export const AWAY_MS = 15 * 60_000;
export const RENEW_MS = 10_000;
export const HANDSHAKE_MS = 10_000;
export const JOIN_TTL_MS = 15 * 60_000;
export const CHUNK_BYTES = 256 * 1024;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const LIMITS = {
  files: 5_000,
  bytes: 64 * 1024 * 1024,
  returnedFiles: 200,
  returnedBytes: 16 * 1024 * 1024,
  logBytes: 2 * 1024 * 1024,
  commandChars: 8_000,
  maxMinutes: 240,
  /** At once on one computer: one heavy job, and this many in all. */
  jobs: 5,
} as const;

/** What a computer can do beyond plain jobs. Home asks for nothing a computer did not name. */
export const FEATURES = ['projects/1', 'jobs/2', 'update/1', 'control/1', 'away/1', 'input/1', 'ports/1', 'place/1', 'chats/1', 'move/1', 'make/1'] as const;

/** What Home says it understands, in its first message. Without a name here, the program does what an older Home expects. */
export const HOME_FEATURES = ['output/1'] as const;

export type FileEntry = {
  path: string;
  size: number;
  sha256: string;
  /** Owner-executable. `modeFrom` says how that is known; it is never guessed. */
  exec: boolean;
  modeFrom: 'posix' | 'git' | 'declared' | 'none';
};

export type JobSpec = {
  v: 1;
  jobId: string;
  deviceId: string;
  /** The executor process the owner approved. A restarted executor needs a new approval. */
  instanceId: string;
  sessionId: string;
  command: string;
  purpose: string;
  maxRuntimeMs: number;
  capabilities: ['files', 'terminal'];
  source: string;
  files: FileEntry[];
  omitted: Array<{ path: string; reason: string }>;
  /** Runs in this project's own folder there, at exactly this copy, instead of a new empty folder. */
  project?: { id: string; revision: string };
  /** Runs in this real folder there, where a project of that computer lives. */
  folder?: string;
  /** Light jobs, such as a local server or a quick check, may run beside others. Absent means heavy. */
  light?: true;
  /** How long it may go on without contact with Home. Absent means it stops with the lease. */
  awayMs?: number;
  /** Text can be typed into it while it runs. */
  interactive?: true;
};

/** One short request, such as comparing a project. Signed for one connection and used once, in order. */
export type OpGrant = { v: 1; seq: number; kind: string; deviceId: string; instanceId: string; epoch: number; connectionId: string; params: string };

export type JobGrant = { v: 1; jobId: string; deviceId: string; instanceId: string; epoch: number; connectionId: string; digest: string };

export type ReceiptState = 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'timed_out' | 'refused' | 'unknown';
export type Receipt = {
  v: 1;
  jobId: string;
  digest: string;
  state: ReceiptState;
  detail: string;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  /** False when something the job started may still be running. */
  stopConfirmed: boolean;
  log: { sha256: string; size: number; truncated: boolean } | null;
  changes: Array<FileEntry & { kind: 'added' | 'modified' }>;
  deleted: string[];
  notReturned: Array<{ path: string; reason: string }>;
  /** For a job in a project folder: what it touched there. The files stay there until they are brought back. */
  project?: { changed: Array<{ path: string; size: number; kind: 'added' | 'modified' }>; deleted: string[]; more: number };
};

export type Descriptor = {
  name: string;
  /** What the computer calls itself, whatever name it has here. */
  host?: string;
  platform: string;
  osVersion: string;
  arch: string;
  shell: string;
  cpus: number;
  memoryGb: number;
  tools: Record<string, string>;
  instanceId: string;
  gpu?: string[];
  /** The folder there for chats that are in no project. */
  chats?: string;
  features?: string[];
  /** Fingerprint of the program it runs. */
  program?: string;
  /** Versions that did not work there. They are not offered again. */
  declined?: string[];
};

/** Changes while a computer is on. `null` means it could not tell. */
export type Health = { cpuLoad: number; freeMemoryGb: number; freeDiskGb: number; battery: { percent: number; charging: boolean } | null; locked: boolean | null; at: number };

export type KeyPair = { publicKey: string; privateKey: string };

export class ComputerError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

export function generateKeys(): KeyPair {
  const pair = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
}

/** Key order never changes a digest or a signature. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const sha256 = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
export const jobDigest = (spec: JobSpec): string => sha256(canonicalJson(spec));
export const nonce = (): string => crypto.randomBytes(32).toString('base64url');
export const isNonce = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export const deviceIdFor = (publicKey: string): string => `pc_${sha256(publicKey).slice(0, 24)}`;

type SignDomain = 'home-hello' | 'device-hello' | 'job' | 'receipt' | 'op' | 'op-result' | 'update' | 'workflow';
const signedBytes = (domain: SignDomain, value: unknown): Buffer => Buffer.from(`${PROTOCOL}\0${domain}\0${canonicalJson(value)}`, 'utf8');

export function sign(privateKey: string, domain: SignDomain, value: unknown): string {
  const key = crypto.createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), type: 'pkcs8', format: 'der' });
  return crypto.sign(null, signedBytes(domain, value), key).toString('base64url');
}

export function verify(publicKey: string, domain: SignDomain, value: unknown, signature: unknown): boolean {
  if (typeof signature !== 'string' || !signature) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64url'), type: 'spki', format: 'der' });
    return key.asymmetricKeyType === 'ed25519' && crypto.verify(null, signedBytes(domain, value), key, Buffer.from(signature, 'base64url'));
  } catch { return false; }
}

/** What both sides sign. Fresh nonces from each side make a recorded handshake useless. */
export type Transcript = {
  protocol: string;
  connectionId: string;
  endpoint: string;
  homeKey: string;
  deviceKey: string;
  deviceNonce: string;
  homeNonce: string;
  joinId: string;
};

const CODE_ALPHABET = 'ACDEFGHJKMNPQRTUVWXY3479';
/**
 * Short code shown on both computers. It covers both keys and both nonces, and
 * Home picks its nonce after the device has committed to a key, so a matching
 * code cannot be searched for offline.
 */
export function checkCode(transcript: Transcript): string {
  const hash = crypto.createHash('sha256').update(`${PROTOCOL}\0check-code\0${canonicalJson(transcript)}`).digest();
  let code = '';
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[hash.readUInt16BE(i * 2) % CODE_ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** TLS is required everywhere except this same computer (tests and local development). */
export function normalizeEndpoint(raw: string): string {
  let url: URL;
  try { url = new URL(String(raw || '').trim()); } catch { throw new ComputerError('bad_endpoint', 'The Home address is not a valid URL.'); }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new ComputerError('bad_endpoint', 'The Home address must be only scheme, host and port.');
  }
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ComputerError('insecure_endpoint', 'Another computer can only join over HTTPS.');
  }
  // It goes into a line the owner pastes into a shell, and URL accepts ; & and ( in a host.
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(url.origin)) throw new ComputerError('bad_endpoint', 'The Home address has characters a host name cannot have.');
  return url.origin;
}

// Binary frames carry file bytes: 32-byte content hash, then a chunk of that content.
export function* blobFrames(data: Buffer, hash: string): Generator<Buffer> {
  const head = Buffer.from(hash, 'hex');
  for (let at = 0; at < data.length; at += CHUNK_BYTES) yield Buffer.concat([head, data.subarray(at, at + CHUNK_BYTES)]);
}

/** Collects expected contents by hash. Anything unexpected, oversized or altered is an error. */
export class BlobReceiver {
  private readonly parts = new Map<string, { size: number; got: number; chunks: Buffer[] }>();
  readonly done = new Map<string, Buffer>();

  constructor(expected: Array<{ sha256: string; size: number }>) {
    for (const item of expected) {
      if (item.size === 0) this.done.set(item.sha256, Buffer.alloc(0));
      else this.parts.set(item.sha256, { size: item.size, got: 0, chunks: [] });
    }
  }

  get complete(): boolean { return this.parts.size === 0; }

  wants(frame: Buffer): boolean { return this.parts.has(frame.subarray(0, 32).toString('hex')); }

  push(frame: Buffer): void {
    const hash = frame.subarray(0, 32).toString('hex');
    const part = this.parts.get(hash);
    if (!part || frame.length <= 32) throw new ComputerError('unexpected_data', 'Received file data that was not part of this job.');
    const chunk = Buffer.from(frame.subarray(32));
    part.got += chunk.length;
    if (part.got > part.size) throw new ComputerError('unexpected_data', 'Received more file data than declared.');
    part.chunks.push(chunk);
    if (part.got < part.size) return;
    const data = Buffer.concat(part.chunks);
    if (sha256(data) !== hash) throw new ComputerError('hash_mismatch', 'A file arrived altered.');
    this.parts.delete(hash);
    this.done.set(hash, data);
  }
}

/** File data for one copy carries this instead of the bare hash, so it can never be taken for another copy's data. */
export const blockTag = (transfer: string, hash: string): string => sha256(`${transfer}:${hash}`);

const PART_CHARS = 1024 * 1024;
/** Bytes of text, the same on both sides. Room for 30,000 files with the longest names there can be. */
const MOST_BYTES = 128 * 1024 * 1024;
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip) as (data: Buffer, options: zlib.ZlibOptions) => Promise<Buffer>;

/**
 * Long lists travel compressed, and in parts when they do not fit one message.
 * The text itself is what gets signed. Packing happens before a request gets its
 * number, so requests still leave in order.
 */
export async function packText(text: string): Promise<string[]> {
  if (text.length < 64 * 1024) return [`t${text}`];
  if (Buffer.byteLength(text) > MOST_BYTES) throw new ComputerError('too_many_files', 'This list of files is too long to send. Leave folders out with "exclude".');
  const packed = `z${(await gzip(text)).toString('base64')}`;
  const parts: string[] = [];
  for (let at = 0; at < packed.length; at += PART_CHARS) parts.push(packed.slice(at, at + PART_CHARS));
  return parts;
}

/** Puts parts back together. Holds only a few unfinished ones, and never more than the limit. */
export class TextParts {
  private readonly held = new Map<number, string[]>();
  /** Every message but the last carries `more`. Null until the last one arrived. */
  add(message: { seq: number; body: unknown; more?: boolean }): string | null {
    if (typeof message.body !== 'string' || !Number.isSafeInteger(message.seq)) throw new ComputerError('protocol', 'A message was not readable.');
    const parts = this.held.get(message.seq) || [];
    parts.push(message.body);
    if (parts.reduce((sum, part) => sum + part.length, 0) > MOST_BYTES * 1.4 || this.held.size > 16) throw new ComputerError('protocol', 'A message was too long.');
    if (message.more) { this.held.set(message.seq, parts); return null; }
    this.held.delete(message.seq);
    return parts.join('');
  }
  drop(seq: number): void { this.held.delete(seq); }
  clear(): void { this.held.clear(); }
}
/** A local write can enter a large kernel buffer without reaching the peer.
 * Pace bulk parts behind a matching pong so renewals and small requests can
 * pass between them. A pong never grants or extends a lease. */
export function lineFree(ws: WebSocket): Promise<boolean> {
  if (ws.readyState !== ws.OPEN) return Promise.resolve(false);
  return new Promise((resolve) => {
    const tag = crypto.randomBytes(12);
    const finish = (ok: boolean): void => {
      clearTimeout(timeout);
      ws.off('close', closed);
      ws.off('pong', pong);
      resolve(ok);
    };
    const closed = (): void => finish(false);
    const pong = (data: Buffer): void => { if (tag.equals(data)) finish(true); };
    const timeout = setTimeout(closed, LEASE_MS);
    ws.once('close', closed);
    ws.on('pong', pong);
    try { ws.ping(tag); } catch { closed(); }
  });
}
export async function unpackText(body: string): Promise<string> {
  if (body[0] === 't') return body.slice(1);
  if (body[0] !== 'z') throw new ComputerError('protocol', 'A message was not readable.');
  return (await gunzip(Buffer.from(body.slice(1), 'base64'), { maxOutputLength: MOST_BYTES })).toString('utf8');
}

/**
 * Commands neither side will run remotely, checked at Home and again on the
 * executor. The owner still sees and approves the exact command; this only
 * removes elevation and whole-machine damage, which a job card cannot bound.
 * It is not a sandbox: a job runs with the signed-in user's own access.
 */
export function deniedCommand(command: string): string {
  const text = String(command || '').toLowerCase().replace(/\\\r?\n/g, ' ');
  if (!text.trim()) return 'The command is empty.';
  if (text.length > LIMITS.commandChars) return 'The command is too long.';
  // The owner must be able to see exactly what they approve.
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(text)) return 'The command contains hidden characters.';
  if (/(^|[\s;&|(`'"])(sudo|su|doas|runas|gsudo)(\s|$)/.test(text) || /with administrator privileges|-verb\s+runas/.test(text)) {
    return 'Administrator access is not available to remote jobs.';
  }
  if (/\brm\s+(-[a-z-]+\s+)*(--\s+)?["']?(\/|~|\$home|\$\{home\})\/?\*?["']?(\s|$|[;&|])/.test(text)) return 'This would delete the whole disk or home folder.';
  if (/\b(mkfs(\.\w+)?|diskutil\s+(erase|partition|apfs\s+delete)\w*|format-volume|clear-disk)\b/.test(text) || /\bdd\b[^;&|]*\bof=\/dev\//.test(text)) return 'This would erase a disk.';
  if (/(^|[\s;&|(])(shutdown|reboot|halt|poweroff|restart-computer|stop-computer)(\s|$)/.test(text)) return 'This would restart or shut down the computer.';
  if (/\b(csrutil|spctl\s+--master-disable|nvram)\b/.test(text)) return 'This would change system security settings.';
  if (text.replace(/\s/g, '').includes(':(){:|:&};:')) return 'This would exhaust the computer.';
  return '';
}
