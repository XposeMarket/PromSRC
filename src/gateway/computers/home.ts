/**
 * Home side of remote jobs: which computers may run them, which chats the owner
 * let use them, and what is known about how each job ended.
 *
 * Two rules shape this file. Nothing runs unless the owner let that chat use that
 * computer, for a limited time. And an outcome Home cannot confirm is reported as
 * unknown and blocks that computer until it is reconciled, never guessed or retried.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import WebSocket from 'ws';
import {
  BlobReceiver, ComputerError, HANDSHAKE_MS, JOIN_TTL_MS, LEASE_MS, LIMITS, PROTOCOL,
  blobFrames, canonicalJson, checkCode, deniedCommand, deviceIdFor, isNonce, jobDigest, nonce, sha256, sign, verify,
  type Descriptor, type JobGrant, type JobSpec, type KeyPair, type Receipt, type Transcript,
} from './protocol';
import { captureSnapshot, pathProblem, validateFiles, writeFiles, type Snapshot } from './snapshot';
import { mono, writeJson } from './executor';

export type Device = { id: string; key: string; name: string; endpoint: string; descriptor: Descriptor; joinedAt: number; epoch: number; lastSeenAt: number; removedAt?: number };
export type JobState = 'awaiting_approval' | 'sending' | 'running' | 'stopping' | 'disconnected' | 'unknown' | 'finished';
export type Job = {
  id: string; deviceId: string; deviceName: string; instanceId: string; chatId: string; command: string; purpose: string; source: string; digest: string;
  /** Fingerprint of the sent files alone, so two jobs can be compared by input. */
  inputDigest: string;
  /** The computer as it was when this job was approved, not as it is now. */
  ranOn: Descriptor;
  fileCount: number; totalBytes: number; omitted: Snapshot['omitted']; maxRuntimeMs: number; state: JobState; createdAt: number; approvedAt?: number; finishedAt?: number;
  stopRequested?: boolean;
  /** Set when the job never ran: declined, expired, or refused by the other computer. */
  notRun?: string;
  receipt?: Receipt; resultDir?: string; clearedAt?: number;
};
type Join = { id: string; chatId: string; name: string; endpoint: string; expiresAt: number; claimedBy?: string };
type Connection = { ws: WebSocket; id: string; device: Device; online: boolean; closing: boolean; renewedAt: number; incoming: { receipt: Receipt; blobs: BlobReceiver } | null };
type Live = { spec: JobSpec; data: Map<string, Buffer>; output: string };
/** The owner let one chat use one computer, for as long as the program there keeps running. */
type Access = { instanceId: string; mono: number; wall: number; timer: NodeJS.Timeout };

export type ApprovalCard = { type: 'join' | 'chat' | 'clear'; chatId: string; title: string; summary: string; detail: string; facts: string[]; files?: string[] };
export type HomeOptions = {
  stateFile: string;
  resultsDir: string;
  keys: KeyPair;
  name: string;
  /** Resolves true only for an approval that carried owner proof. */
  requestApproval: (card: ApprovalCard, signal: AbortSignal) => Promise<boolean>;
  audit?: (event: string, details: Record<string, unknown>) => void;
  onOutput?: (job: Job, text: string) => void;
  /** Tests shorten these. */
  graceMs?: number;
  accessMs?: number;
};

export type JobRequest = {
  chatId: string; computer: string; command: string; purpose?: string; maxMinutes?: number;
  folder?: string; sourceLabel?: string; paths?: string[]; executable?: string[]; signal?: AbortSignal;
};

const MAX_WAITING_CONNECTIONS = 20;
export const ACCESS_MS = 8 * 60 * 60_000;
const pair = (chatId: string, deviceId: string): string => JSON.stringify([chatId, deviceId]);
const clip = (value: unknown, max: number): string => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max);
const SHOWN_FILES = 500;
const duration = (ms: number): string => (ms < 60_000 ? `${ms / 1000} seconds` : `${Number((ms / 60_000).toFixed(2))} minutes`).replace(/^1 (second|minute)s$/, '1 $1');
export const megabytes = (bytes: number): string => (bytes < 1024 ? `${bytes} bytes` : bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

/** The other computer describes itself, so this is display text only and is never trusted for a decision. */
function cleanDescriptor(raw: any): Descriptor {
  const tools: Record<string, string> = {};
  for (const name of ['node', 'npm', 'git', 'python', 'python3', 'swift', 'xcodebuild']) if (raw?.tools?.[name]) tools[name] = clip(raw.tools[name], 60).replace(/[^\w.+() -]/g, '');
  return {
    name: clip(raw?.name, 60) || 'Computer', platform: ['darwin', 'win32', 'linux'].includes(raw?.platform) ? raw.platform : 'unknown', osVersion: clip(raw?.osVersion, 40),
    arch: clip(raw?.arch, 12), shell: clip(raw?.shell, 80), cpus: Number(raw?.cpus) || 0, memoryGb: Number(raw?.memoryGb) || 0, tools,
    instanceId: /^[a-f0-9-]{36}$/.test(String(raw?.instanceId)) ? raw.instanceId : '',
  };
}

/** Signed by the other computer, but still its own words: shown to people and models, never trusted as instructions or paths. */
function cleanReceipt(raw: Receipt): Receipt {
  const list = (value: unknown): any[] => (Array.isArray(value) ? value.slice(0, 200) : []);
  const states: Receipt['state'][] = ['succeeded', 'failed', 'cancelled', 'interrupted', 'timed_out', 'refused', 'unknown'];
  return {
    ...raw, state: states.includes(raw.state) ? raw.state : 'unknown', detail: clip(raw.detail, 300), signal: raw.signal ? clip(raw.signal, 20) : null,
    exitCode: Number.isSafeInteger(raw.exitCode) ? raw.exitCode : null, durationMs: Number(raw.durationMs) || 0, stopConfirmed: raw.stopConfirmed === true,
    changes: Array.isArray(raw.changes) ? raw.changes.map((file) => ({ ...file, kind: file?.kind === 'modified' ? 'modified' as const : 'added' as const })) : [],
    deleted: list(raw.deleted).filter((name) => pathProblem(name) === ''), notReturned: list(raw.notReturned).map((item) => ({ path: clip(item?.path, 200), reason: clip(item?.reason, 200) })),
  };
}

export class ComputerHome {
  private devices = new Map<string, Device>();
  private jobs = new Map<string, Job>();
  private joins = new Map<string, Join>();
  private connections = new Map<string, Connection>();
  private live = new Map<string, Live>();
  /** By chat and computer. Never written to disk, so no file can grant it and a restart ends it. */
  private access = new Map<string, Access>();
  /** How often each chat stopped using a computer, so a job asked for before that cannot still go out. */
  private endings = new Map<string, number>();
  private waiters = new Map<string, Set<() => void>>();
  private aborts = new Map<string, AbortController>();
  private graceTimers = new Map<string, NodeJS.Timeout>();
  private saving: Promise<void> = Promise.resolve();
  /** Jobs whose result is being written now, so a repeated copy of it is ignored. */
  private finishing = new Set<string>();
  private handshakes = 0;
  private closed = false;

  constructor(private readonly options: HomeOptions) {}

  async load(): Promise<void> {
    let raw: string;
    try { raw = await fs.promises.readFile(this.options.stateFile, 'utf8'); } catch (error: any) { if (error?.code === 'ENOENT') return; throw error; }
    // An unreadable file must not look like "no computers and no unknown jobs".
    const saved = JSON.parse(raw) as { devices: Device[]; jobs: Job[] };
    this.devices = new Map(saved.devices.map((device) => [device.id, device]));
    // All of them first: settling one saves the whole list.
    for (const job of saved.jobs) this.jobs.set(job.id, job);
    for (const job of saved.jobs) {
      // A restart never carries an approval over.
      if (job.state === 'awaiting_approval') this.settle(job, { state: 'finished', notRun: 'Prometheus restarted before this was approved.' });
      else if (['sending', 'running', 'stopping', 'disconnected'].includes(job.state)) this.lost(job);
    }
  }

  private save(): Promise<void> {
    // Only jobs whose ending is settled are ever dropped.
    const settled = [...this.jobs.values()].filter((job) => job.state === 'finished' || job.clearedAt).sort((a, b) => b.createdAt - a.createdAt);
    for (const job of settled.slice(200)) {
      this.jobs.delete(job.id);
      void fs.promises.rm(path.join(this.options.resultsDir, job.id), { recursive: true, force: true }).catch(() => { /* left on disk */ });
    }
    const body = JSON.parse(JSON.stringify({ v: 1, devices: [...this.devices.values()], jobs: [...this.jobs.values()] }));
    const next = this.saving.catch(() => { /* reported to its own caller */ }).then(() => writeJson(this.options.stateFile, body));
    this.saving = next;
    next.catch(() => { /* callers that depend on it await it */ });
    return next;
  }

  // ---- what callers can see ------------------------------------------------

  list(): Array<Device & { online: boolean; blockedBy: Job | null; running: Job | null }> {
    return [...this.devices.values()].filter((device) => !device.removedAt).map((device) => ({
      ...device, online: this.online(device.id) !== null, blockedBy: this.blocker(device.id), running: this.running(device.id),
    }));
  }
  job(id: string): Job | null {
    const wanted = String(id || '').trim().toLowerCase();
    const exact = this.jobs.get(wanted);
    if (exact || wanted.length < 8) return exact || null;
    const matches = [...this.jobs.values()].filter((job) => job.id.startsWith(wanted));
    return matches.length === 1 ? matches[0] : null;
  }
  liveOutput(id: string): string { return this.live.get(id)?.output || ''; }
  hasOpenJoin(id?: string): boolean {
    const now = Date.now();
    return id === undefined ? [...this.joins.values()].some((join) => join.expiresAt > now) : (this.joins.get(id)?.expiresAt || 0) > now;
  }
  get homeKey(): string { return this.options.keys.publicKey; }
  joinEndpoint(id: string): string { return this.joins.get(id)?.endpoint || ''; }

  /** Exact id or unique name. Never falls back to another computer. */
  find(wanted: string): Device {
    const text = String(wanted || '').trim();
    const active = [...this.devices.values()].filter((device) => !device.removedAt);
    if (!text) throw new ComputerError('no_target', `Say which computer: ${active.map((device) => device.name).join(', ') || 'none have joined yet'}.`);
    const byId = active.find((device) => device.id === text);
    if (byId) return byId;
    const named = active.filter((device) => device.name.toLowerCase() === text.toLowerCase());
    if (named.length === 1) return named[0];
    throw new ComputerError(named.length ? 'ambiguous' : 'not_found', named.length ? `More than one computer is called "${text}". Use its id.` : `No computer called "${clip(text, 60)}" has joined. Nothing was run on this one instead.`);
  }

  private online(deviceId: string): Connection | null {
    const connection = this.connections.get(deviceId);
    return connection?.online && !connection.closing ? connection : null;
  }
  private unresolved(job: Job): boolean { return !job.clearedAt && (job.state === 'unknown' || job.state === 'disconnected'); }
  private blocker(deviceId: string): Job | null { return [...this.jobs.values()].find((job) => job.deviceId === deviceId && this.unresolved(job)) || null; }
  private running(deviceId: string): Job | null { return [...this.jobs.values()].find((job) => job.deviceId === deviceId && ['sending', 'running', 'stopping'].includes(job.state)) || null; }

  // ---- which chats may use a computer --------------------------------------

  /** Milliseconds left for this chat on this computer, or 0. Both clocks count, so neither sleep nor a changed clock extends it. */
  accessLeft(chatId: string, deviceId: string): number {
    const access = this.access.get(pair(chatId, deviceId));
    if (!access) return 0;
    const device = this.devices.get(deviceId);
    const left = (this.options.accessMs ?? ACCESS_MS) - Math.max(mono() - access.mono, Date.now() - access.wall);
    if (left > 0 && device && !device.removedAt && device.descriptor.instanceId === access.instanceId) return left;
    // Once over it stays over, whatever a clock says next.
    this.forgetAccess(chatId, deviceId);
    return 0;
  }

  private forgetAccess(chatId: string, deviceId: string): void {
    clearTimeout(this.access.get(pair(chatId, deviceId))?.timer);
    this.access.delete(pair(chatId, deviceId));
  }

  private allow(chatId: string, device: Device, instanceId: string): void {
    this.forgetAccess(chatId, device.id);
    // Sending files takes time too, so a job can still be running when the time is up. It stops then.
    const timer = setTimeout(() => {
      this.forgetAccess(chatId, device.id);
      void this.stopFor(chatId, device.id, ['sending', 'running', 'disconnected']).catch(() => { /* the job keeps its own time limit */ });
    }, this.options.accessMs ?? ACCESS_MS);
    timer.unref();
    this.access.set(pair(chatId, device.id), { instanceId, mono: mono(), wall: Date.now(), timer });
    this.options.audit?.('computer_chat_allowed', { computer: device.name, id: device.id, chatId });
  }

  private stopFor(chatId: string, deviceId: string, states: JobState[]): Promise<Job[]> {
    return Promise.all([...this.jobs.values()].filter((job) => job.chatId === chatId && job.deviceId === deviceId && states.includes(job.state)).map((job) => this.cancel(job.id)));
  }

  /** Takes effect at once, also for jobs still being prepared or waiting for a yes, and stops what this chat is running there. */
  async endAccess(chatId: string, wanted: string): Promise<{ device: Device; had: boolean; stopping: Job | null }> {
    const device = this.find(wanted);
    const had = this.accessLeft(chatId, device.id) > 0;
    this.forgetAccess(chatId, device.id);
    this.endings.set(pair(chatId, device.id), (this.endings.get(pair(chatId, device.id)) || 0) + 1);
    this.options.audit?.('computer_chat_ended', { computer: device.name, id: device.id, chatId });
    const stopped = await this.stopFor(chatId, device.id, ['awaiting_approval', 'sending', 'running', 'stopping', 'disconnected']);
    return { device, had, stopping: stopped.find((job) => job.approvedAt) || null };
  }

  // ---- joining -------------------------------------------------------------

  /**
   * A join code only lets a computer ask. It is not a credential: the owner still
   * approves that computer's own key by comparing the check code on both screens.
   */
  createJoin(input: { chatId: string; name?: string; endpoint: string }): Join {
    const now = Date.now();
    for (const [id, join] of this.joins) if (join.expiresAt <= now) this.joins.delete(id);
    if (this.joins.size >= 5) throw new ComputerError('too_many', 'There are already 5 open join codes. Wait for one to expire.');
    const alphabet = 'ACDEFGHJKMNPQRTUVWXY3479';
    const id = Array.from({ length: 12 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    const join: Join = { id, chatId: input.chatId, name: clip(input.name, 60), endpoint: input.endpoint, expiresAt: now + JOIN_TTL_MS };
    this.joins.set(id, join);
    return join;
  }

  /** One connection, from first byte to close. Everything before `proof` is untrusted. */
  accept(ws: WebSocket): void {
    if (this.closed || this.handshakes >= MAX_WAITING_CONNECTIONS) { ws.close(1013, 'busy'); return; }
    this.handshakes += 1;
    let waiting = true;
    const settled = (): void => { if (waiting) { waiting = false; this.handshakes -= 1; } };
    const timer = setTimeout(() => ws.terminate(), HANDSHAKE_MS);
    // Keeps proxies from dropping a quiet connection, and drops one that stopped renewing.
    const beat = setInterval(() => {
      if (connection && !connection.closing && Date.now() - connection.renewedAt > LEASE_MS + 5_000) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 20_000);
    const gone = new AbortController();
    let step: 'hello' | 'proof' | 'approval' | 'ready' = 'hello';
    let transcript: Transcript | null = null;
    let descriptor: Descriptor | null = null;
    let connection: Connection | null = null;
    const reply = (message: object): void => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };
    const deny = (message: string, final: boolean): void => { reply({ t: 'denied', message, final }); ws.close(4003, 'denied'); };

    ws.on('error', () => { /* close follows */ });
    ws.on('close', () => { clearTimeout(timer); clearInterval(beat); settled(); gone.abort(); if (connection) this.disconnected(connection); });
    ws.on('message', (raw, binary) => {
      void (async () => {
        if (step === 'ready' && connection) { await this.receive(connection, raw as Buffer, binary); return; }
        if (binary || (raw as Buffer).length > 64 * 1024 || step === 'approval') throw new ComputerError('protocol', 'unexpected message');
        const message = JSON.parse(String(raw));
        if (step === 'hello') {
          if (message.t !== 'hello' || !isNonce(message.deviceNonce) || typeof message.deviceKey !== 'string' || message.deviceKey.length > 200) throw new ComputerError('protocol', 'bad hello');
          if (!Array.isArray(message.protocols) || !message.protocols.includes(PROTOCOL)) { deny('This computer runs a version Home cannot work with. Join again to update it.', true); return; }
          descriptor = cleanDescriptor(message.descriptor);
          transcript = {
            protocol: PROTOCOL, connectionId: crypto.randomUUID(), endpoint: clip(message.endpoint, 300), homeKey: this.options.keys.publicKey,
            deviceKey: message.deviceKey, deviceNonce: message.deviceNonce, homeNonce: nonce(), joinId: clip(message.joinId, 40),
          };
          step = 'proof';
          reply({ t: 'challenge', protocol: PROTOCOL, connectionId: transcript.connectionId, homeKey: transcript.homeKey, homeNonce: transcript.homeNonce, sig: sign(this.options.keys.privateKey, 'home-hello', transcript) });
          return;
        }
        if (message.t !== 'proof' || !transcript || !descriptor || !verify(transcript.deviceKey, 'device-hello', transcript, message.sig)) throw new ComputerError('protocol', 'bad proof');
        clearTimeout(timer);
        if (!descriptor.instanceId) throw new ComputerError('protocol', 'bad descriptor');
        const id = deviceIdFor(transcript.deviceKey);
        let device = this.devices.get(id);
        if (device?.removedAt) { reply({ t: 'revoked' }); ws.close(4001, 'removed'); return; }
        if (!device) {
          step = 'approval';
          device = await this.approveJoin(id, transcript, descriptor, reply, gone.signal) || undefined;
          if (!device) { deny('Home did not approve this computer. Ask for a new join command to try again.', true); return; }
        } else if (device.endpoint !== transcript.endpoint) { deny('This computer joined at a different Home address. Run "leave", then join again.', true); return; }
        if (ws.readyState !== WebSocket.OPEN) return;
        settled();
        this.connections.get(id)?.ws.terminate();
        device.epoch += 1;
        device.lastSeenAt = Date.now();
        device.descriptor = { ...descriptor, name: device.name };
        await this.save();
        if (device.removedAt) { reply({ t: 'revoked' }); ws.close(4001, 'removed'); return; }
        connection = { ws, id: transcript.connectionId, device, online: false, closing: false, renewedAt: Date.now(), incoming: null };
        this.connections.set(id, connection);
        step = 'ready';
        reply({ t: 'ready', epoch: device.epoch, homeName: this.options.name });
      })().catch((error) => {
        if (!(error instanceof ComputerError)) console.warn('[computers] connection closed:', error?.message || error);
        ws.terminate();
      });
    });
  }

  private async approveJoin(id: string, transcript: Transcript, descriptor: Descriptor, reply: (message: object) => void, gone: AbortSignal): Promise<Device | null> {
    const join = this.joins.get(transcript.joinId);
    if (!join || join.expiresAt <= Date.now() || join.endpoint !== transcript.endpoint || (join.claimedBy && join.claimedBy !== id)) return null;
    join.claimedBy = id;
    const taken = new Set([...this.devices.values()].filter((device) => !device.removedAt).map((device) => device.name.toLowerCase()));
    const base = join.name || descriptor.name;
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} ${n}`;
    const code = checkCode(transcript);
    reply({ t: 'waiting' });
    // The card closes when the code expires, so a late yes cannot use it.
    const expired = AbortSignal.timeout(Math.max(1, join.expiresAt - Date.now()));
    const approved = await this.options.requestApproval({
      type: 'join', chatId: join.chatId, title: `Let ${name} run jobs?`,
      summary: `Approve only if ${name} shows the same check code: ${code}`,
      detail: code,
      facts: [
        `${descriptor.osVersion || descriptor.platform}, ${descriptor.arch}`,
        'Each chat still needs your approval before it can run anything there.',
        'Jobs run as the person signed in on that computer, with their access. They are not sandboxed.',
      ],
    }, AbortSignal.any([gone, expired]));
    if (!approved || gone.aborted || join.expiresAt <= Date.now() || this.joins.get(join.id) !== join || join.claimedBy !== id) {
      // Declined codes are spent. A dropped connection may try again until the code expires.
      if (!gone.aborted) this.joins.delete(join.id);
      return null;
    }
    this.joins.delete(join.id);
    const device: Device = { id, key: transcript.deviceKey, name, endpoint: join.endpoint, descriptor, joinedAt: Date.now(), epoch: 0, lastSeenAt: Date.now() };
    this.devices.set(id, device);
    await this.save();
    this.options.audit?.('computer_joined', { computer: name, id, chatId: join.chatId });
    return device;
  }

  /** Takes effect here at once. An unreachable computer stops within its 30 second lease and cannot reconnect. */
  async remove(wanted: string): Promise<{ device: Device; stopping: Job | null; reachable: boolean }> {
    const device = this.find(wanted);
    const stopping = this.running(device.id) || [...this.jobs.values()].find((job) => job.deviceId === device.id && job.state === 'disconnected') || null;
    device.removedAt = Date.now();
    for (const job of this.jobs.values()) if (job.deviceId === device.id && job.state === 'awaiting_approval') this.aborts.get(job.id)?.abort();
    if (stopping) stopping.stopRequested = true;
    await this.save();
    this.options.audit?.('computer_removed', { computer: device.name, id: device.id });
    const connection = this.connections.get(device.id);
    if (connection) {
      connection.closing = true;
      this.send(connection, { t: 'revoked' });
      // Left open briefly for the stopped job's result. No lease is given in that time.
      setTimeout(() => connection.ws.terminate(), stopping ? 20_000 : 2_000).unref();
    }
    return { device, stopping, reachable: Boolean(connection) };
  }

  // ---- messages from a joined computer ------------------------------------

  private send(connection: Connection, message: object): boolean {
    if (connection.ws.readyState !== WebSocket.OPEN) return false;
    connection.ws.send(JSON.stringify(message));
    return true;
  }

  private async receive(connection: Connection, raw: Buffer, binary: boolean): Promise<void> {
    if (this.connections.get(connection.device.id) !== connection) return;
    if (binary) {
      if (!connection.incoming) return;
      connection.incoming.blobs.push(raw);
      if (connection.incoming.blobs.complete) await this.complete(connection);
      return;
    }
    const message = JSON.parse(String(raw));
    const deviceId = connection.device.id;
    connection.device.lastSeenAt = Date.now();
    const mine = (id: unknown): Job | null => { const job = this.jobs.get(String(id)); return job?.deviceId === deviceId ? job : null; };
    if (message.t === 'receipt') { await this.startReceipt(connection, message, mine(message.receipt?.jobId)); return; }
    if (connection.closing) return;
    if (message.t === 'renew') {
      if (message.epoch !== connection.device.epoch || !Number.isSafeInteger(message.seq)) return;
      this.send(connection, { t: 'lease', seq: message.seq, epoch: message.epoch });
      connection.renewedAt = Date.now();
      connection.online = true;
    } else if (message.t === 'status') this.reconcile(connection, message);
    else if (message.t === 'accepted') {
      const job = mine(message.jobId);
      const live = job && this.live.get(job.id);
      if (job?.stopRequested) { this.send(connection, { t: 'cancel', jobId: job.id }); return; }
      if (!job || !live || job.state !== 'sending') return;
      job.state = 'running';
      void this.save();
      this.changed(job.id);
      await this.sendFiles(connection, job, live);
    } else if (message.t === 'refused') {
      const job = mine(message.jobId);
      if (job?.state === 'sending' || job?.state === 'stopping') this.settle(job, { state: 'finished', notRun: `${connection.device.name} refused it: ${clip(message.message, 300)}` });
    } else if (message.t === 'output') {
      const job = mine(message.jobId);
      const live = job && this.live.get(job.id);
      if (!job || !live || typeof message.text !== 'string' || live.output.length > LIMITS.logBytes) return;
      live.output += message.text;
      this.options.onOutput?.(job, message.text);
    } else if (message.t === 'leave') await this.remove(deviceId);
  }

  private async sendFiles(connection: Connection, job: Job, live: Live): Promise<void> {
    for (const [hash, bytes] of live.data) {
      for (const frame of blobFrames(bytes, hash)) {
        while (connection.ws.bufferedAmount > 4 * 1024 * 1024) await new Promise((resolve) => setTimeout(resolve, 20));
        if (connection.ws.readyState !== WebSocket.OPEN || job.state !== 'running') return;
        connection.ws.send(frame);
      }
    }
    live.data.clear();
  }

  /** After a reconnect, compares what each side believes about unfinished jobs. */
  private reconcile(connection: Connection, message: any): void {
    const known = new Set(Array.isArray(message.known) ? message.known.slice(0, 5_000).map(String) : []);
    const runningId = String(message.running?.jobId || '');
    for (const job of this.jobs.values()) {
      if (job.deviceId !== connection.device.id || !['sending', 'running', 'stopping', 'disconnected', 'unknown'].includes(job.state) || job.receipt) continue;
      if (runningId === job.id && message.running.digest === job.digest && !job.clearedAt) {
        this.clearGrace(job.id);
        job.state = job.stopRequested ? 'stopping' : 'running';
        this.changed(job.id);
        void this.save();
        if (job.stopRequested) this.send(connection, { t: 'cancel', jobId: job.id });
      } else if (message.complete === true && !known.has(job.id)) this.settle(job, { state: 'finished', notRun: `The connection dropped before ${connection.device.name} accepted it.` });
      // Otherwise its receipt is on the way, or that computer cannot say and it stays unknown.
    }
    if (runningId && !['running', 'stopping'].includes(this.jobs.get(runningId)?.state || '')) this.send(connection, { t: 'cancel', jobId: runningId });
  }

  // ---- results -------------------------------------------------------------

  private async startReceipt(connection: Connection, message: any, job: Job | null): Promise<void> {
    if (!job || !verify(connection.device.key, 'receipt', message.receipt, message.sig) || message.receipt.v !== 1 || message.receipt.digest !== job.digest) throw new ComputerError('protocol', 'bad receipt');
    if (this.finishing.has(job.id)) return;
    const receipt = cleanReceipt(message.receipt);
    if (job.receipt || !job.approvedAt) { this.send(connection, { t: 'receipt_ack', jobId: job.id }); return; }
    if (receipt.log && (!Number.isSafeInteger(receipt.log.size) || receipt.log.size < 0 || receipt.log.size > LIMITS.logBytes + 1_024 || !/^[a-f0-9]{64}$/.test(receipt.log.sha256))) throw new ComputerError('protocol', 'bad log');
    try { validateFiles(receipt.changes, { files: LIMITS.returnedFiles, bytes: LIMITS.returnedBytes }); } catch (error) {
      // The result still counts; only the files are not trusted.
      receipt.notReturned = [...(receipt.notReturned || []).slice(0, 50), { path: '*', reason: `returned files were rejected: ${error instanceof Error ? error.message : ''}` }];
      receipt.changes = [];
    }
    const expected = new Map([...(receipt.log ? [receipt.log] : []), ...receipt.changes].map((item) => [item.sha256, item]));
    connection.incoming = { receipt, blobs: new BlobReceiver([...expected.values()]) };
    if (connection.incoming.blobs.complete) await this.complete(connection);
  }

  private async complete(connection: Connection): Promise<void> {
    const incoming = connection.incoming!;
    connection.incoming = null;
    const { receipt, blobs } = incoming;
    const job = this.jobs.get(receipt.jobId)!;
    if (!job.receipt) {
      if (this.finishing.has(job.id)) return;
      this.finishing.add(job.id);
      const dir = path.join(this.options.resultsDir, job.id);
      try {
        // Rebuilt from scratch if an earlier attempt was cut off.
        await fs.promises.rm(dir, { recursive: true, force: true });
        await fs.promises.mkdir(path.join(dir, 'files'), { recursive: true });
        if (receipt.log) await fs.promises.writeFile(path.join(dir, 'output.log'), blobs.done.get(receipt.log.sha256)!);
        await writeFiles(path.join(dir, 'files'), receipt.changes, blobs.done);
        await fs.promises.writeFile(path.join(dir, 'receipt.json'), JSON.stringify({ computer: job.ranOn, command: job.command, inputDigest: job.inputDigest, jobDigest: job.digest, receipt }, null, 2));
      } catch (error) {
        console.warn('[computers] could not save a job result:', error instanceof Error ? error.message : error);
        throw error;
      } finally { this.finishing.delete(job.id); }
      const uncertain = receipt.state === 'unknown' || receipt.stopConfirmed === false;
      this.settle(job, { state: uncertain ? 'unknown' : 'finished', receipt, resultDir: dir, notRun: undefined });
      await this.saving;
    }
    this.send(connection, { t: 'receipt_ack', jobId: job.id });
  }

  private settle(job: Job, change: Partial<Job>): void {
    this.clearGrace(job.id);
    Object.assign(job, change, { finishedAt: Date.now() });
    // Output seen before a lost connection is worth keeping until the real log arrives.
    if (job.state === 'finished' || job.receipt) this.live.delete(job.id);
    this.options.audit?.('computer_job_ended', { id: job.id, chatId: job.chatId, computer: job.deviceName, state: job.state, result: job.receipt?.state || job.notRun || 'unknown' });
    void this.save();
    this.changed(job.id);
  }

  private changed(id: string): void { for (const wake of [...(this.waiters.get(id) || [])]) wake(); }
  private clearGrace(id: string): void { clearTimeout(this.graceTimers.get(id)); this.graceTimers.delete(id); }

  /** The executor stops itself when its lease runs out. Until it reports back, how the job ended is not known. */
  private lost(job: Job): void {
    job.state = 'disconnected';
    this.clearGrace(job.id);
    const timer = setTimeout(() => { if (job.state === 'disconnected') this.settle(job, { state: 'unknown' }); }, this.options.graceMs ?? LEASE_MS + 10_000);
    timer.unref();
    this.graceTimers.set(job.id, timer);
  }

  private disconnected(connection: Connection): void {
    if (this.connections.get(connection.device.id) !== connection) return;
    this.connections.delete(connection.device.id);
    for (const job of this.jobs.values()) if (job.deviceId === connection.device.id && ['sending', 'running', 'stopping'].includes(job.state)) { this.lost(job); this.changed(job.id); }
    if (!this.closed) void this.save();
  }

  // ---- jobs ----------------------------------------------------------------

  private ready(device: Device): Connection {
    const blocked = this.blocker(device.id);
    if (blocked) {
      throw new ComputerError('outcome_pending', `Job ${blocked.id.slice(0, 8)} on ${device.name} has no confirmed ending, so nothing else will run there yet. If it does not report back by itself, check that computer, then use action "clear" with that job_id.`);
    }
    const running = this.running(device.id);
    if (running) throw new ComputerError('busy', `${device.name} is already running job ${running.id.slice(0, 8)}.`);
    const connection = this.online(device.id);
    if (!connection) throw new ComputerError('offline', `${device.name} is offline. Nothing was run, and it was not run on this computer instead.`);
    return connection;
  }

  /** Snapshot, ask the owner unless this chat may already use that computer, then send. Resolves once the job is on its way or will not run. */
  async submit(request: JobRequest): Promise<Job> {
    const device = this.find(request.computer);
    const command = String(request.command || '').replace(/\r\n/g, '\n').trim();
    const denied = deniedCommand(command);
    if (denied) throw new ComputerError('not_allowed', denied);
    const minutes = request.maxMinutes ?? 10;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > LIMITS.maxMinutes) throw new ComputerError('bad_limit', `max_minutes must be between 1 and ${LIMITS.maxMinutes}.`);
    this.ready(device);
    const endings = this.endings.get(pair(request.chatId, device.id));
    const ended = (): boolean => this.endings.get(pair(request.chatId, device.id)) !== endings;
    const snapshot: Snapshot = request.folder ? await captureSnapshot(request.folder, { paths: request.paths, executable: request.executable }) : { files: [], omitted: [], data: new Map() };
    if (ended()) throw new ComputerError('ended', `This chat stopped using ${device.name}, so this was not run.`);
    const ranOn = structuredClone(this.ready(device).device.descriptor);
    const { instanceId } = ranOn;
    const spec: JobSpec = {
      v: 1, jobId: crypto.randomUUID(), deviceId: device.id, instanceId, sessionId: request.chatId, command, purpose: clip(request.purpose, 300),
      maxRuntimeMs: Math.max(1_000, Math.round(minutes * 60_000)), capabilities: ['files', 'terminal'], source: clip(request.sourceLabel || '', 300),
      files: snapshot.files, omitted: snapshot.omitted.slice(0, 500),
    };
    const digest = jobDigest(spec);
    const inputDigest = sha256(canonicalJson(spec.files));
    const totalBytes = snapshot.files.reduce((sum, file) => sum + file.size, 0);
    const job: Job = {
      id: spec.jobId, deviceId: device.id, deviceName: device.name, instanceId, chatId: request.chatId, command, purpose: spec.purpose, source: spec.source, digest, inputDigest, ranOn,
      fileCount: spec.files.length, totalBytes, omitted: spec.omitted, maxRuntimeMs: spec.maxRuntimeMs, state: 'awaiting_approval', createdAt: Date.now(),
    };
    const abort = new AbortController();
    this.jobs.set(job.id, job);
    this.aborts.set(job.id, abort);
    await this.save();
    this.options.audit?.('computer_job_requested', { id: job.id, chatId: job.chatId, computer: device.name, command, files: job.fileCount, digest });

    const outside = (): void => abort.abort();
    request.signal?.addEventListener('abort', outside, { once: true });
    if (request.signal?.aborted) abort.abort();
    // No job may outlast the approval it runs under.
    const allowed = this.accessLeft(request.chatId, device.id) >= spec.maxRuntimeMs;
    let approved = false;
    try {
      const secrets = snapshot.omitted.filter((item) => item.reason === 'may hold secrets').length;
      approved = !abort.signal.aborted && (allowed || await this.options.requestApproval({
        type: 'chat', chatId: request.chatId, title: `Let this chat use ${device.name}?`,
        summary: spec.purpose || `Run commands on ${device.name}.`,
        detail: command,
        facts: [
          `For ${ACCESS_MS / 3_600_000} hours, this chat can run more commands on ${device.name} and send it files without asking again.`,
          `To end it sooner, tell Prom to stop using ${device.name}, or close its Terminal window. Restarting Prometheus also ends it, but a command that is already running may finish.`,
          `Commands run as the person signed in on ${device.name}, with their access. They are not sandboxed.`,
          `This first command ${job.fileCount ? `sends ${job.fileCount} file${job.fileCount === 1 ? '' : 's'} (${megabytes(totalBytes)})${spec.source ? ` from ${spec.source}` : ''}${secrets ? `, leaves out ${secrets} that may hold secrets` : ''},` : 'sends no files'} and stops after ${duration(spec.maxRuntimeMs)}.`,
          `${ranOn.osVersion} ${ranOn.arch}, computer ${device.id}, session ${instanceId.slice(0, 8)}`,
          `Files fingerprint ${inputDigest.slice(0, 16)}, job fingerprint ${digest.slice(0, 16)}`,
        ],
        files: spec.files.length > SHOWN_FILES ? [...spec.files.slice(0, SHOWN_FILES).map((file) => file.path), `and ${spec.files.length - SHOWN_FILES} more`] : spec.files.map((file) => file.path),
      }, abort.signal));
    } finally {
      this.aborts.delete(job.id);
      request.signal?.removeEventListener('abort', outside);
    }
    if (!approved || abort.signal.aborted || ended()) {
      this.settle(job, { state: 'finished', notRun: abort.signal.aborted || ended() ? 'Cancelled before it was approved.' : 'It was not approved.' });
      return job;
    }
    job.approvedAt = Date.now();
    // The computer may have dropped, restarted or been removed while the card was open.
    let connection: Connection;
    try {
      if (this.devices.get(device.id)?.removedAt) throw new ComputerError('removed', `${device.name} was removed.`);
      connection = this.ready(device);
      if (connection.device.descriptor.instanceId !== instanceId) throw new ComputerError('restarted', `${device.name} restarted after you were asked, so that approval no longer applies.`);
      if (allowed && !this.accessLeft(request.chatId, device.id)) throw new ComputerError('ended', `The time this chat could use ${device.name} ran out.`);
    } catch (error) {
      this.settle(job, { state: 'finished', notRun: error instanceof Error ? error.message : String(error) });
      return job;
    }
    if (!allowed) this.allow(request.chatId, device, instanceId);
    job.state = 'sending';
    this.live.set(job.id, { spec, data: snapshot.data, output: '' });
    // On disk before it leaves, so a crash here is seen as "may have run".
    try { await this.save(); } catch (error) {
      this.settle(job, { state: 'finished', notRun: `The job could not be recorded, so it was not sent: ${error instanceof Error ? error.message : String(error)}` });
      return job;
    }
    if (job.stopRequested) { this.settle(job, { state: 'finished', notRun: 'Cancelled before it was sent.' }); return job; }
    const grant: JobGrant = { v: 1, jobId: job.id, deviceId: device.id, instanceId, epoch: connection.device.epoch, connectionId: connection.id, digest };
    if (!this.send(connection, { t: 'job', spec, grant, sig: sign(this.options.keys.privateKey, 'job', grant) })) this.lost(job);
    const accepted = setTimeout(() => { if (job.state === 'sending') connection.ws.terminate(); }, 30_000);
    accepted.unref();
    return job;
  }

  /** Waits until the job ends or its state becomes unknown, up to `ms`. */
  async wait(id: string, ms: number): Promise<Job> {
    const job = this.jobs.get(id)!;
    const over = (): boolean => job.state === 'finished' || job.state === 'unknown';
    if (over() || ms <= 0) return job;
    await new Promise<void>((resolve) => {
      const waiters = this.waiters.get(id) || new Set();
      this.waiters.set(id, waiters);
      const done = (): void => { clearTimeout(timer); waiters.delete(check); if (!waiters.size) this.waiters.delete(id); resolve(); };
      const check = (): void => { if (over()) done(); };
      const timer = setTimeout(done, ms);
      waiters.add(check);
    });
    return job;
  }

  /** Asks for a stop. The job counts as stopped only when the computer confirms it. */
  async cancel(id: string): Promise<Job> {
    const job = this.job(id);
    if (!job) throw new ComputerError('not_found', 'No such job.');
    if (job.state === 'awaiting_approval') { this.aborts.get(job.id)?.abort(); return this.wait(job.id, 2_000); }
    if (['finished', 'unknown'].includes(job.state)) return job;
    job.stopRequested = true;
    const connection = this.connections.get(job.deviceId);
    if (connection && job.state !== 'disconnected') {
      job.state = 'stopping';
      this.send(connection, { t: 'cancel', jobId: job.id });
    }
    await this.save();
    return job;
  }

  /** The owner has checked the other computer and accepts that the outcome will stay unknown. */
  async clear(id: string, chatId: string, signal?: AbortSignal): Promise<boolean> {
    const job = this.job(id);
    if (!job) throw new ComputerError('not_found', 'No such job.');
    if (job.state !== 'unknown' || job.clearedAt) throw new ComputerError('not_needed', 'That job is not blocking anything.');
    const approved = await this.options.requestApproval({
      type: 'clear', chatId, title: `Allow new jobs on ${job.deviceName}?`,
      summary: `It is not known how job ${job.id.slice(0, 8)} ended. Approve only after checking that computer.`,
      detail: job.command, facts: ['Parts of it may have run, and something it started may still be running.'],
    }, signal || new AbortController().signal);
    if (!approved || job.state !== 'unknown') return job.state !== 'unknown';
    job.clearedAt = Date.now();
    await this.save();
    this.options.audit?.('computer_job_cleared', { id: job.id, chatId, computer: job.deviceName });
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const abort of this.aborts.values()) abort.abort();
    for (const connection of this.connections.values()) connection.ws.terminate();
    for (const timer of this.graceTimers.values()) clearTimeout(timer);
    for (const access of this.access.values()) clearTimeout(access.timer);
    this.access.clear();
    await this.saving.catch(() => { /* reported to its caller */ });
  }
}
