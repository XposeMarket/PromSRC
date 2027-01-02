/**
 * The side that runs jobs. It dials out to one pinned Home, never listens, and
 * runs a job only when Home's key signed exactly that job for this process and
 * this connection. It has no model access and never sees Home's settings.
 */
import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StringDecoder } from 'string_decoder';
import WebSocket from 'ws';
import { Control } from './control';
import { readHealth } from './health';
import { readJson, writeJson } from './json-file';
import { LiveOutput } from './output';
import {
  AWAY_MS, BlobReceiver, CONNECT_PATH, ComputerError, FEATURES, TextParts, HANDSHAKE_MS, LEASE_MS, LIMITS, MAX_FRAME_BYTES, PROTOCOL, RENEW_MS,
  blobFrames, blockTag, checkCode, deniedCommand, deviceIdFor, generateKeys, isNonce, jobDigest, lineFree, nonce, normalizeEndpoint, packText, sha256, sign, unpackText, verify,
  type Descriptor, type JobGrant, type JobSpec, type KeyPair, type OpGrant, type Receipt, type ReceiptState, type Transcript,
} from './protocol';
import { PlaceFiles, chatsFolder, folderToBe, foldersIn, makeFolder, openFolder } from './place-files';
import { pack, survey, toWire, unpack } from './project-move';
import { Pipes, connectLocal, isPipeId, isPort } from './ports';
import { ProjectStore, isProjectId, type Stamp } from './projects';
import { collectChanges, validateFiles, writeFiles } from './snapshot';
import { detectGpu, detectTools, jobEnv, jobShell, osVersion, startOf, stopTree, type Root } from './processes';

type Identity = { v: 1; keys: KeyPair; endpoint: string; homeKey: string; name: string; enrolled: boolean };
type LedgerEntry = { jobId: string; digest: string; state: 'accepted' | 'running' | 'done'; receipt?: Receipt; acked?: boolean; at: number };
type ActiveJob = {
  spec: JobSpec; digest: string; blobs: BlobReceiver; child: ChildProcess | null; root: Root | null; startedMono: number;
  stop: { state: ReceiptState; detail: string } | null; log: LogBuffer; live: LiveOutput; flush?: NodeJS.Timeout; phase: 'admitting' | 'receiving' | 'starting' | 'finishing';
  watchdog: ChildProcess | null; wake: () => void; done: Promise<void>;
  /** The project folder as it was when the job started. */
  before: Stamp | null;
};

export type ExecutorOptions = {
  dir: string;
  /** Command that starts the watchdog: called with the job's process id and start time. */
  watchdog: { command: string; args: string[] };
  log?: (line: string) => void;
  onEnd?: (reason: 'revoked' | 'denied' | 'refused' | 'updated') => void;
  onReady?: () => void;
  /** Puts Home's version of this program in place. Without it, this computer does not offer to be updated. */
  install?: (program: Buffer) => Promise<void>;
  /** Fingerprint of the running program. */
  program?: string;
  /** Versions that were tried here and did not work. */
  declined?: string[];
  /** Where project folders go. Beside the other files when not set. */
  projectsDir?: string;
  /** Tests put their own screen here. */
  control?: Pick<Control, 'perform' | 'end' | 'shutDown' | 'active'>;
  /** Tests shorten this. It can only be made stricter than the protocol's limit. */
  leaseMs?: number;
  renewMs?: number;
};

export const mono = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/** Keeps the start and the end of long output; the middle is what gets dropped. */
class LogBuffer {
  private head: Buffer[] = [];
  private tail: Buffer[] = [];
  private headSize = 0;
  private tailSize = 0;
  dropped = 0;
  constructor(private readonly limit: number) {}
  append(chunk: Buffer): void {
    const room = Math.floor(this.limit / 4) - this.headSize;
    if (room > 0) { this.head.push(chunk.subarray(0, room)); this.headSize += Math.min(room, chunk.length); chunk = chunk.subarray(room); }
    if (!chunk.length) return;
    this.tail.push(chunk);
    this.tailSize += chunk.length;
    const most = this.limit - Math.floor(this.limit / 4) - 100;
    while (this.tailSize > most) {
      const extra = Math.min(this.tailSize - most, this.tail[0].length);
      this.tail[0] = this.tail[0].subarray(extra);
      if (!this.tail[0].length) this.tail.shift();
      this.tailSize -= extra;
      this.dropped += extra;
    }
  }
  bytes(): Buffer {
    return Buffer.concat([...this.head, ...(this.dropped ? [Buffer.from(`\n[... ${this.dropped} bytes left out ...]\n`)] : []), ...this.tail]);
  }
}

export class Executor {
  private identity: Identity | null = null;
  private descriptor: Descriptor | null = null;
  private readonly instanceId = crypto.randomUUID();
  private ws: WebSocket | null = null;
  private ready = false;
  private ended = false;
  private epoch = 0;
  private connectionId = '';
  private readonly jobs = new Map<string, ActiveJob>();
  private readonly projects: ProjectStore;
  private readonly places: PlaceFiles;
  private readonly control: Pick<Control, 'perform' | 'end' | 'shutDown' | 'active'>;
  private lastOp = 0;
  private working = 0;
  /** Results being sent or waiting their turn. */
  private results = 0;
  private update: BlobReceiver | null = null;
  private updating = false;
  private unwritten = 0;
  private readonly parts = new TextParts();
  /** Connections from Home to a port of this computer. They end with the line that carries them. */
  private readonly pipes = new Pipes({
    send: (message) => { this.send(message); }, sendFrame: (frame) => { if (this.ready && this.ws?.readyState === WebSocket.OPEN) this.ws.send(frame); }, buffered: () => this.ws?.bufferedAmount || 0, cut: () => this.ws?.terminate(),
  });
  /** One result at a time on the wire. */
  private sending: Promise<void> = Promise.resolve();
  /** And one long answer at a time. Short ones go in between its parts. */
  private answering: Promise<void> = Promise.resolve();
  private readonly timers = new Set<NodeJS.Timeout>();
  private retry = 0;
  /** This Home knows where a piece of output belongs, so it can be sent again. */
  private placesOutput = false;
  private renewals = new Map<number, { mono: number; wall: number }>();
  private renewalSeq = 0;
  private lease = { mono: 0, wall: 0 };
  private heard = 0;
  private readonly leaseMs: number;

  constructor(private readonly options: ExecutorOptions) {
    this.leaseMs = Math.min(options.leaseMs ?? LEASE_MS, LEASE_MS);
    this.control = options.control || new Control(this.file('control'), (line) => this.log(line));
    this.places = new PlaceFiles(options.dir);
    this.projects = new ProjectStore(options.projectsDir || this.file('projects'), (id, by) => [...this.jobs.values()].some((job) => (by === 'any' || !job.spec.light) && job.spec.project?.id === id));
  }

  /** Commands and messages are shown in a terminal, so control characters are removed. */
  private log(line: string): void { (this.options.log || console.log)(line.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')); }
  private file(...parts: string[]): string { return path.join(this.options.dir, ...parts); }
  private get workshop(): { temp: string } { return { temp: this.file('moves') }; }
  private jobDir(jobId: string): string { return this.file('jobs', jobId); }
  get deviceId(): string { return this.identity ? deviceIdFor(this.identity.keys.publicKey) : ''; }
  get connected(): boolean { return this.ready; }
  /** Something here would be cut off by stopping now: a job, a request from Home, or files on their way in or out. */
  get busy(): boolean { return this.occupied || (this.ws?.bufferedAmount || 0) > 0; }
  private get occupied(): boolean { return this.jobs.size > 0 || this.working > 0 || this.projects.receiving || this.results > 0 || this.control.active || this.pipes.size > 0; }

  async start(join?: { endpoint: string; homeKey: string; joinId: string; name?: string; keys?: KeyPair }): Promise<void> {
    const saved = await readJson<Identity>(this.file('identity.json'));
    if (join) {
      if (saved?.enrolled) throw new ComputerError('already_joined', `This computer already belongs to ${saved.endpoint}. Run "leave" first.`);
      this.identity = {
        v: 1, keys: join.keys || generateKeys(), endpoint: normalizeEndpoint(join.endpoint), homeKey: join.homeKey, enrolled: false,
        name: String(join.name || os.hostname().replace(/\.local$/i, '')).slice(0, 60),
      };
    } else {
      if (!saved?.enrolled) throw new ComputerError('not_joined', 'This computer has not joined a Prometheus Home yet.');
      this.identity = saved;
    }
    this.descriptor = {
      name: this.identity.name, host: os.hostname().replace(/\.local$/i, ''), platform: process.platform, osVersion: await osVersion(), arch: process.arch, shell: jobShell().shell,
      cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 1073741824), tools: await detectTools(), instanceId: this.instanceId,
      gpu: await detectGpu(), chats: chatsFolder(), features: FEATURES.filter((name) => name !== 'update/1' || this.options.install), program: this.options.program, declined: this.options.declined,
    };
    await this.reconcileLedger();
    this.every(1_000, () => this.checkLease());
    this.every(this.options.renewMs ?? RENEW_MS, () => this.renew());
    this.every(30_000, () => void this.sendHealth());
    this.connect(join?.joinId || '');
  }

  private every(ms: number, task: () => void): void { this.timers.add(setInterval(task, ms)); }

  // ---- connection ----------------------------------------------------------

  private connect(joinId: string): void {
    if (this.ended || !this.identity) return;
    const identity = this.identity;
    const deviceNonce = nonce();
    let transcript: Transcript | null = null;
    let proven = false;
    const ws = new WebSocket(`${identity.endpoint.replace(/^http/, 'ws')}${CONNECT_PATH}`, { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: HANDSHAKE_MS, perMessageDeflate: false });
    this.ws = ws;
    const giveUp = setTimeout(() => { if (!proven) ws.terminate(); }, HANDSHAKE_MS * 2);
    ws.on('open', () => ws.send(JSON.stringify({
      t: 'hello', protocols: [PROTOCOL], deviceKey: identity.keys.publicKey, deviceNonce, endpoint: identity.endpoint, joinId, descriptor: this.descriptor,
    })));
    ws.on('message', (raw, binary) => {
      if (this.ws !== ws) return;
      this.heard = mono();
      try {
        if (binary) { if (this.ready) this.receiveBlob(raw as Buffer); return; }
        const message = JSON.parse(String(raw));
        if (message.t === 'challenge' && !transcript) {
          if (message.protocol !== PROTOCOL || message.homeKey !== identity.homeKey || !isNonce(message.homeNonce) || typeof message.connectionId !== 'string') {
            throw new ComputerError('wrong_home', 'The computer that answered is not the Home this one joined. Nothing was sent to it.');
          }
          const claimed: Transcript = {
            protocol: PROTOCOL, connectionId: message.connectionId, endpoint: identity.endpoint, homeKey: identity.homeKey,
            deviceKey: identity.keys.publicKey, deviceNonce, homeNonce: message.homeNonce, joinId,
          };
          if (!verify(identity.homeKey, 'home-hello', claimed, message.sig)) throw new ComputerError('wrong_home', 'Home could not prove its identity.');
          transcript = claimed;
          proven = true;
          ws.send(JSON.stringify({ t: 'proof', sig: sign(identity.keys.privateKey, 'device-hello', claimed) }));
          return;
        }
        if (!transcript) return;
        if (message.t === 'waiting') {
          this.log(`\nCheck code: ${checkCode(transcript)}\nApprove this computer in Prometheus only if it shows the same code. Waiting...`);
        } else if (message.t === 'ready' && Number.isSafeInteger(message.epoch)) {
          this.placesOutput = Array.isArray(message.features) && message.features.includes('output/1');
          void this.becomeReady(transcript, message.epoch, String(message.homeName || 'Home')).catch((error) => this.fail(error));
        } else if (message.t === 'denied') {
          this.log(String(message.message || 'Home declined this computer.').slice(0, 300));
          if (message.final === true) void this.end('denied');
        } else if (message.t === 'revoked') {
          this.log('Home removed this computer. Stopping any work and forgetting that Home.');
          void this.end('revoked');
        } else if (this.ready) this.handle(message);
      } catch (error) { this.fail(error); }
    });
    ws.on('error', (error) => { if (this.ws === ws && this.retry === 0) this.log(`Connection problem: ${error.message}`); });
    ws.on('close', () => {
      clearTimeout(giveUp);
      if (this.ws !== ws) return;
      if (this.ready) this.log('Disconnected from Home. Trying again...');
      this.ready = false;
      // Files only ever arrive on the connection that carried the job.
      for (const job of this.jobs.values()) if (job.phase === 'admitting' || job.phase === 'receiving') this.stopJob(job, 'refused', 'The connection dropped before the files arrived.');
      this.update = null;
      this.parts.clear();
      this.projects.abandon();
      this.pipes.closeAll();
      // Home gives out a new session after a break, so nothing from before can be picked up by someone else.
      this.control.end();
      if (this.ended) return;
      // Spread a little, so several computers do not all come back in the same moment.
      const wait = Math.min(1_000 * 2 ** this.retry, 15_000) * (0.8 + Math.random() * 0.4);
      this.retry += 1;
      const timer = setTimeout(() => { this.timers.delete(timer); this.connect(identity.enrolled ? '' : joinId); }, wait);
      this.timers.add(timer);
    });
  }

  private fail(error: unknown): void {
    this.log(`Stopped talking to Home: ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof ComputerError && error.code === 'wrong_home' && !this.identity?.enrolled) { void this.end('refused'); return; }
    this.ws?.terminate();
  }

  private async becomeReady(transcript: Transcript, epoch: number, homeName: string): Promise<void> {
    if (!this.identity!.enrolled) {
      this.identity!.enrolled = true;
      await writeJson(this.file('identity.json'), this.identity);
    }
    // By file name, so a record that cannot be read still counts as a job that got here.
    const known = await this.ledgerIds().catch(() => null);
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.epoch = epoch;
    this.connectionId = transcript.connectionId;
    this.lastOp = 0;
    this.places.reset();
    this.ready = true;
    this.retry = 0;
    this.heard = mono();
    this.renewals.clear();
    // Always the first message, so Home settles older jobs before sending a new one.
    const running = [...this.jobs.values()].map((job) => ({ jobId: job.spec.jobId, digest: job.digest }));
    this.send({ t: 'status', running: running[0] || null, jobs: running, known: known?.slice(0, 5_000) ?? [], complete: known !== null && known.length <= 5_000 });
    for (const job of this.jobs.values()) { if (this.placesOutput) job.live.again(); this.showOutput(job); }
    this.renew();
    this.log(`Connected to ${homeName}. Work you approve can run here while this program runs.`);
    this.options.onReady?.();
    void this.sendHealth();
    for (const entry of await this.ledger()) if (entry.state === 'done' && !entry.acked) await this.sendReceipt(entry);
  }

  private send(message: object): boolean {
    if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  // ---- lease ---------------------------------------------------------------

  private renew(): void {
    if (!this.ready) return;
    this.renewalSeq += 1;
    this.renewals.set(this.renewalSeq, { mono: mono(), wall: Date.now() });
    if (this.renewals.size > 20) this.renewals.delete(this.renewals.keys().next().value!);
    this.send({ t: 'renew', seq: this.renewalSeq, epoch: this.epoch });
  }

  /** Counts from when the renewal was sent. The wall clock catches sleep on systems whose monotonic clock pauses. */
  private away(): number { return Math.max(mono() - this.lease.mono, Date.now() - this.lease.wall); }
  private leaseExpired(): boolean { return this.away() > this.leaseMs; }

  private checkLease(): void {
    // A connection that went silent is dropped so a fresh one can be made.
    if (this.ready && mono() - this.heard > this.leaseMs) this.ws?.terminate();
    if (!this.leaseExpired()) return;
    this.control.end();
    this.pipes.closeAll();
    for (const job of this.jobs.values()) {
      // Only a command that has started may go on. Nothing begins without contact.
      if (!job.child || this.away() > Math.max(this.leaseMs, Math.min(job.spec.awayMs || 0, AWAY_MS))) this.stopJob(job, job.child ? 'interrupted' : 'refused', job.child ? 'Home was out of reach for too long, so this computer stopped the job.' : 'Home was out of reach before the command could start.');
    }
  }

  // ---- messages ------------------------------------------------------------

  private handle(message: any): void {
    if (message.t === 'lease') {
      const sent = this.renewals.get(message.seq);
      if (!sent || message.epoch !== this.epoch) return;
      // Time that was already over stays over, also when this computer slept through it.
      this.checkLease();
      this.lease = sent;
      this.renewals.delete(message.seq);
    } else if (message.t === 'job') void this.admit(message.spec, message.grant, message.sig).catch((error) => this.refuse(message?.spec?.jobId, error));
    else if (message.t === 'cancel') { const job = this.jobs.get(String(message.jobId)); if (job) this.stopJob(job, 'cancelled', 'Stopped from Home.'); }
    else if (message.t === 'pipe') this.pipes.control(message);
    else if (message.t === 'op_part') this.parts.add(message);
    else if (message.t === 'op') void this.op(message);
    else if (message.t === 'update') this.startUpdate(message);
    else if (message.t === 'receipt_ack' && typeof message.jobId === 'string') {
      void this.acknowledged(message.jobId).catch((error) => this.log(`Could not update a job record: ${error.message}`));
    }
  }

  private refuse(jobId: unknown, error: unknown): void {
    const reason = error instanceof ComputerError ? error : new ComputerError('failed', error instanceof Error ? error.message : String(error));
    this.log(`Refused a job: ${reason.message}`);
    this.send({ t: 'refused', jobId: String(jobId || ''), code: reason.code, message: reason.message.slice(0, 500) });
  }

  private async admit(spec: JobSpec, grant: JobGrant, signature: unknown): Promise<void> {
    if (!verify(this.identity!.homeKey, 'job', grant, signature)) throw new ComputerError('bad_signature', 'The job was not signed by Home.');
    if (grant.v !== 1 || spec?.v !== 1 || grant.jobId !== spec.jobId || grant.digest !== jobDigest(spec)) throw new ComputerError('altered', 'The job does not match what was approved.');
    if (grant.deviceId !== this.deviceId || spec.deviceId !== this.deviceId || grant.instanceId !== this.instanceId || spec.instanceId !== this.instanceId) {
      throw new ComputerError('wrong_target', 'The job was approved for a different computer or an earlier session of this one.');
    }
    if (grant.epoch !== this.epoch || grant.connectionId !== this.connectionId) throw new ComputerError('stale', 'The job belongs to an earlier connection.');
    if (!/^[a-f0-9-]{36}$/.test(spec.jobId)) throw new ComputerError('altered', 'The job id is invalid.');
    if (this.updating) throw new ComputerError('busy', 'It is updating itself. Try again in a minute.');
    if (this.jobs.size >= LIMITS.jobs || this.jobs.has(spec.jobId) || (!spec.light && [...this.jobs.values()].some((job) => !job.spec.light))) throw new ComputerError('busy', 'Another job is running.');
    if (this.leaseExpired()) throw new ComputerError('stale', 'Home has not confirmed this connection yet.');
    if (JSON.stringify(spec.capabilities) !== '["files","terminal"]') throw new ComputerError('unsupported', 'This computer only runs file and terminal jobs.');
    if (!Number.isSafeInteger(spec.maxRuntimeMs) || spec.maxRuntimeMs < 1_000 || spec.maxRuntimeMs > LIMITS.maxMinutes * 60_000) throw new ComputerError('altered', 'The time limit is invalid.');
    const denied = deniedCommand(spec.command);
    if (denied) throw new ComputerError('not_allowed', denied);
    validateFiles(spec.files, LIMITS);
    if ((spec.light !== undefined && spec.light !== true) || (spec.interactive !== undefined && spec.interactive !== true) || (spec.awayMs !== undefined && !(Number.isSafeInteger(spec.awayMs) && spec.awayMs > 0 && spec.awayMs <= AWAY_MS))) throw new ComputerError('altered', 'The job type is invalid.');
    if (spec.project && (!isProjectId(spec.project.id) || !/^[a-f0-9]{64}$/.test(spec.project.revision) || spec.files.length)) throw new ComputerError('altered', 'The project is invalid.');
    if (spec.folder !== undefined && (typeof spec.folder !== 'string' || spec.project || spec.files.length)) throw new ComputerError('altered', 'The folder is invalid.');

    let wake = (): void => {};
    const finished = new Promise<void>((resolve) => { wake = resolve; });
    // Claimed before the first await, so a second job cannot slip in.
    const job: ActiveJob = {
      spec, digest: grant.digest, blobs: new BlobReceiver(spec.files), child: null, root: null, startedMono: mono(),
      stop: null, log: new LogBuffer(LIMITS.logBytes), live: new LiveOutput(), phase: 'admitting', watchdog: null, wake, done: finished, before: null,
    };
    this.jobs.set(spec.jobId, job);
    try {
      if ((await this.ledgerIds()).includes(spec.jobId)) throw new ComputerError('replay', 'This job was already run.');
      await this.record({ jobId: spec.jobId, digest: grant.digest, state: 'accepted', at: Date.now() });
    } catch (error) {
      // Refused before anything ran, so this computer is free again.
      this.jobs.delete(spec.jobId);
      wake();
      throw error;
    }
    this.log(`\nJob ${spec.jobId.slice(0, 8)}: ${spec.command}`);
    job.phase = 'receiving';
    if (job.stop) { await this.finish(job, null, null, true); return; }
    this.send({ t: 'accepted', jobId: spec.jobId });
    this.runWhenComplete(job);
  }

  private receiveBlob(frame: Buffer): void {
    if (this.pipes.receive(frame)) return;
    if (this.update?.wants(frame)) { this.update.push(frame); if (this.update.complete) void this.finishUpdate(); return; }
    for (const job of this.jobs.values()) {
      if (job.phase !== 'receiving' || !job.blobs.wants(frame)) continue;
      try { job.blobs.push(frame); } catch (error) { this.stopJob(job, 'refused', error instanceof Error ? error.message : String(error)); return; }
      this.runWhenComplete(job);
      return;
    }
    // Files already on their way when a job or a copy was stopped are dropped.
    if (!this.projects.receive(frame)) return;
    this.unwritten += frame.length;
    if (this.unwritten < 16 * 1024 * 1024) return;
    // Wait for the disk before taking more, so a big project does not pile up in memory.
    const ws = this.ws;
    ws?.pause();
    void this.projects.settle().finally(() => { this.unwritten = 0; ws?.resume(); });
  }

  private runWhenComplete(job: ActiveJob): void {
    if (this.jobs.get(job.spec.jobId) !== job || job.phase !== 'receiving' || job.stop || !job.blobs.complete) return;
    job.phase = 'starting';
    void this.execute(job).catch(async (error) => {
      // Once a process was started, "it never ran" would not be true.
      job.stop ||= { state: job.root ? 'interrupted' : 'refused', detail: error instanceof Error ? error.message : String(error) };
      await this.finish(job, null, null, !job.root || await stopTree(job.root));
    });
  }

  // ---- running -------------------------------------------------------------

  private async execute(job: ActiveJob): Promise<void> {
    const { project, folder } = job.spec;
    const work = folder !== undefined ? await openFolder(folder, this.options.dir) : project ? await this.projects.enter(project.id, project.revision) : path.join(this.jobDir(job.spec.jobId), 'work');
    if (project) job.before = await this.projects.stamp(project.id);
    else if (folder === undefined) {
      await fs.promises.mkdir(work, { recursive: true, mode: 0o700 });
      await writeFiles(work, job.spec.files, job.blobs.done);
    }
    await this.record({ jobId: job.spec.jobId, digest: job.digest, state: 'running', at: Date.now() });
    if (this.leaseExpired()) job.stop ||= { state: 'refused', detail: 'Home was out of reach before the command could start.' };
    if (job.stop) { await this.finish(job, null, null, true); return; }

    const { shell, args } = jobShell();
    const startedAt = Date.now();
    job.startedMono = mono();
    const child = spawn(shell, args(job.spec.command), { cwd: work, env: jobEnv(), detached: process.platform !== 'win32', stdio: [job.spec.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    job.child = child;
    child.stdin?.on('error', () => { /* it closed its input or ended */ });
    if (child.pid) {
      const root: Root = { pid: child.pid, startedAt };
      job.root = root;
      job.watchdog = this.startWatchdog(job, root);
      void startOf(child.pid).then((at) => { if (at !== null && child.exitCode === null && child.signalCode === null) root.startedAt = at; });
    }
    for (const stream of [child.stdout!, child.stderr!]) {
      const decoder = new StringDecoder('utf8');
      stream.on('data', (chunk: Buffer) => {
        job.log.append(chunk);
        job.live.add(decoder.write(chunk));
        this.showOutput(job);
      });
      stream.on('error', () => { /* the pipe closes with the process */ });
    }
    const limit = setTimeout(() => this.stopJob(job, 'timed_out', `Reached the approved limit of ${Math.round(job.spec.maxRuntimeMs / 60_000 * 10) / 10} min.`), job.spec.maxRuntimeMs);
    const ended = await new Promise<{ code: number | null; signal: string | null; error?: Error }>((resolve) => {
      child.once('error', (error) => resolve({ code: null, signal: null, error }));
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(limit);
    if (ended.error) throw new ComputerError('no_shell', `Could not start the shell: ${ended.error.message}`);
    // Anything the command left in the background ends with the job.
    job.root!.endedAt = Date.now();
    const confirmed = await stopTree(job.root!);
    await Promise.race([
      Promise.all([child.stdout!, child.stderr!].map((stream) => stream.closed || stream.destroyed ? null : new Promise((resolve) => stream.once('close', resolve)))),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    await this.finish(job, ended.code, ended.signal, confirmed);
  }

  /** Sends what is new, a few times a second. A job that prints faster than the line can carry skips the middle here, never in its log. */
  private showOutput(job: ActiveJob): void {
    job.flush ||= setTimeout(() => {
      job.flush = undefined;
      if (this.jobs.get(job.spec.jobId) !== job || !this.ready) return;
      if ((this.ws?.bufferedAmount || 0) < 1024 * 1024) {
        const piece = job.live.next(128 * 1024);
        if (!piece) return;
        this.send({ t: 'output', jobId: job.spec.jobId, ...piece });
      }
      this.showOutput(job);
    }, 100);
  }

  private async input(params: any): Promise<object> {
    const job = this.jobs.get(String(params.jobId));
    if (!job || job.stop || job.phase !== 'starting' || !job.child) throw new ComputerError('not_running', 'That job is not running any more.');
    const { stdin } = job.child;
    if (!job.spec.interactive || !stdin) throw new ComputerError('not_interactive', 'That job was not started to take input.');
    if (typeof params.text !== 'string' || params.text.length > LIMITS.commandChars) throw new ComputerError('too_long', 'That is too much text at once.');
    const denied = params.text.trim() ? deniedCommand(params.text) : '';
    if (denied) throw new ComputerError('not_allowed', denied);
    if (!stdin.writable) throw new ComputerError('input_closed', 'It does not take input any more.');
    if (params.text) await new Promise<void>((resolve, reject) => stdin.write(params.text, (error) => (error ? reject(new ComputerError('input_closed', 'It does not take input any more.')) : resolve())));
    if (params.end === true) stdin.end();
    return {};
  }

  /** If this process dies, its end of the pipe closes and the watchdog stops the job. */
  private startWatchdog(job: ActiveJob, root: Root): ChildProcess {
    const watchdog = spawn(this.options.watchdog.command, [...this.options.watchdog.args, String(root.pid), String(root.startedAt)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, env: jobEnv() });
    watchdog.on('error', () => this.stopJob(job, 'interrupted', 'Could not start the safety watchdog, so the job was stopped.'));
    watchdog.stdin?.on('error', () => { /* it already finished */ });
    watchdog.unref();
    return watchdog;
  }

  private stopJob(job: ActiveJob, state: ReceiptState, detail: string): void {
    if (this.jobs.get(job.spec.jobId) !== job || job.stop) return;
    job.stop = { state, detail };
    this.log(detail);
    if (job.root) {
      // Normally the exit handler finishes the job. If that cannot be confirmed, end the shell itself,
      // which needs no process list, and report the doubt instead of waiting forever.
      void stopTree(job.root).catch(() => false).then(async (stopped) => {
        if (stopped) return;
        job.child?.kill('SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        await this.finish(job, null, null, false);
      });
    } else if (job.phase === 'receiving') void this.finish(job, null, null, true);
    // While admitting or starting, that step sees the stop and finishes the job itself.
  }

  private async finish(job: ActiveJob, exitCode: number | null, signal: string | null, stopConfirmed: boolean): Promise<void> {
    if (this.jobs.get(job.spec.jobId) !== job || job.phase === 'finishing') return;
    job.phase = 'finishing';
    clearTimeout(job.flush);
    // The log may not make it. What was printed last is shown in any case.
    for (let piece = job.live.next(128 * 1024); piece; piece = job.live.next(128 * 1024)) this.send({ t: 'output', jobId: job.spec.jobId, ...piece });
    job.watchdog?.stdin?.end('done');
    const dir = this.jobDir(job.spec.jobId);
    const ran = job.root !== null;
    const log = job.log.bytes();
    const receipt: Receipt = {
      v: 1, jobId: job.spec.jobId, digest: job.digest,
      state: job.stop?.state ?? (exitCode === 0 ? 'succeeded' : 'failed'),
      detail: job.stop?.detail ?? (exitCode === 0 ? '' : signal ? `Ended by ${signal}.` : `Exited with code ${exitCode}.`),
      exitCode, signal, durationMs: ran ? mono() - job.startedMono : 0, stopConfirmed,
      log: log.length ? { sha256: sha256(log), size: log.length, truncated: job.log.dropped > 0 } : null,
      changes: [], deleted: [], notReturned: [],
    };
    try {
      const out = path.join(dir, 'out');
      // What cannot be saved here cannot be sent, and a result that names it could never be delivered.
      if (receipt.log) {
        await fs.promises.mkdir(out, { recursive: true, mode: 0o700 }).then(() => fs.promises.writeFile(path.join(out, receipt.log!.sha256), log))
          .catch((error) => { receipt.log = null; receipt.notReturned.push({ path: 'output.log', reason: `could not be saved there: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200) }); });
      }
      await fs.promises.mkdir(out, { recursive: true, mode: 0o700 });
      if (ran && job.spec.project) receipt.project = await this.projects.changes(job.spec.project.id, job.before || new Map());
      else if (ran && job.spec.folder === undefined) {
        const found = await collectChanges(path.join(dir, 'work'), job.spec.files);
        for (const [hash, bytes] of found.data) await fs.promises.writeFile(path.join(out, hash), bytes);
        Object.assign(receipt, { changes: found.changes, deleted: found.deleted, notReturned: [...receipt.notReturned, ...found.notReturned] });
      }
    } catch (error) {
      receipt.notReturned = [...receipt.notReturned, { path: '*', reason: `could not read the results: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200) }];
      receipt.changes = [];
    }
    const entry: LedgerEntry = { jobId: job.spec.jobId, digest: job.digest, state: 'done', receipt, at: Date.now() };
    await this.record(entry).catch((error) => this.log(`Could not save the job record: ${error.message}`));
    this.log(`Job ${job.spec.jobId.slice(0, 8)} ${receipt.state}${receipt.detail ? `: ${receipt.detail}` : ''}`);
    this.jobs.delete(job.spec.jobId);
    await this.sendReceipt(entry);
    job.wake();
  }

  // ---- short requests ------------------------------------------------------

  private async sendHealth(): Promise<void> {
    if (!this.ready) return;
    const health = await readHealth(this.options.projectsDir || this.options.dir).catch(() => null);
    if (health) this.send({ t: 'health', health });
  }

  private async op(message: any): Promise<void> {
    this.working += 1;
    try { await this.answer(message); } finally { this.working -= 1; }
  }

  /** Same checks as a job: Home's key, this process, this connection, never twice. */
  private async answer(message: any): Promise<void> {
    const grant = message.grant as OpGrant;
    const { connectionId, ws } = this;
    let ok = true;
    let text: string;
    try {
      if (!verify(this.identity!.homeKey, 'op', grant, message.sig) || grant.v !== 1) throw new ComputerError('bad_signature', 'The request was not signed by Home.');
      if (grant.deviceId !== this.deviceId || grant.instanceId !== this.instanceId || grant.epoch !== this.epoch || grant.connectionId !== connectionId || !(grant.seq > this.lastOp)) throw new ComputerError('stale', 'The request belongs to an earlier connection.');
      this.lastOp = grant.seq;
      if (this.leaseExpired()) throw new ComputerError('stale', 'Home has not confirmed this connection yet.');
      const params = await unpackText(this.parts.add({ ...message, more: false })!);
      if (sha256(params) !== grant.params) throw new ComputerError('altered', 'The request does not match its signature.');
      if (this.updating) throw new ComputerError('busy', 'It is updating itself. Try again in a minute.');
      const alive = (): void => { if (this.connectionId !== connectionId || this.ws !== ws || !this.ready) throw new ComputerError('stale', 'The request belongs to an earlier connection.'); };
      alive();
      text = JSON.stringify(await this.perform(grant.kind, JSON.parse(params), ws!, alive, grant.seq) ?? {});
    } catch (error) {
      ok = false;
      text = JSON.stringify({ code: error instanceof ComputerError ? error.code : 'failed', message: (error instanceof Error ? error.message : String(error)).slice(0, 1_000) });
    }
    const bodies = await packText(text).catch(() => { ok = false; text = JSON.stringify({ code: 'too_many_files', message: 'The list of files is too long to send.' }); return [`t${text}`]; });
    if (this.connectionId !== connectionId) return;
    const last = bodies.pop()!;
    if (bodies.length) {
      const parts = this.answering.then(async () => {
        for (const body of bodies) {
          if (this.connectionId !== connectionId) return;
          this.send({ t: 'op_part', seq: grant?.seq, body, more: true });
          if (!await lineFree(ws!)) { ws?.terminate(); return; }
        }
      });
      this.answering = parts;
      await parts;
      if (this.connectionId !== connectionId || ws?.readyState !== WebSocket.OPEN) return;
    }
    this.send({ t: 'op_result', seq: grant?.seq, ok, body: last, sig: sign(this.identity!.keys.privateKey, 'op-result', { connectionId, seq: grant?.seq, ok, result: sha256(text) }) });
  }

  private async perform(kind: string, params: any, ws: WebSocket, alive: () => void, seq: number): Promise<unknown> {
    switch (kind) {
      case 'project.look': return this.projects.look(params);
      case 'project.prepare': return this.projects.prepare(params, alive);
      case 'project.abandon': return this.projects.drop(params);
      case 'project.commit': return this.projects.commit(params, alive);
      case 'project.describe': return this.projects.describe(params);
      case 'project.agree': return this.projects.agree(params);
      case 'project.forget': return this.projects.forget(params, alive);
      case 'project.list': return { projects: await this.projects.list() };
      case 'project.read': {
        for (const item of Array.isArray(params.want) ? params.want : []) {
          const data = await this.projects.read(params.id, item.path, item.at, item.size, item.sha256);
          if (!await this.sendBytes(data, blockTag(String(params.batch), item.sha256), ws)) throw new ComputerError('offline', 'The connection dropped.');
        }
        return {};
      }
      case 'place.look': return this.places.look(params.folder);
      case 'place.halt': this.places.halt(seq, String(params.chat || '')); return {};
      case 'place.folders': return foldersIn(params.folder);
      case 'place.make': alive(); return { folder: await makeFolder(params.folder, this.options.dir) };
      case 'place.file': alive(); return this.places.perform(params, seq, () => { alive(); if (this.leaseExpired()) throw new ComputerError('stale', 'Home has not confirmed this connection lately.'); });
      case 'move.survey': { const folder = await folderToBe(params.folder, this.options.dir); const state = await survey(this.workshop, folder, params.exclude); return { folder, state: state && toWire(state) }; }
      case 'move.pack': {
        const folder = await openFolder(params.folder, this.options.dir);
        return { files: await pack(this.workshop, folder, { exclude: params.exclude, have: params.have, seal: String(params.seal), into: await this.projects.parcel(String(params.id), true), check: alive }) };
      }
      case 'move.unpack': {
        const folder = await folderToBe(params.folder, this.options.dir);
        return unpack(this.workshop, folder, { from: await this.projects.parcel(String(params.id)), expect: params.expect === null ? null : String(params.expect), exclude: params.exclude, check: () => { alive(); if (this.leaseExpired()) throw new ComputerError('stale', 'Home has not confirmed this connection lately.'); } });
      }
      case 'job.input': alive(); return this.input(params);
      case 'port.open': return this.openPort(params, alive);
      default:
        if (kind.startsWith('control.')) return this.control.perform(kind, params, () => { alive(); if (this.leaseExpired()) throw new ComputerError('stale', 'Home has not confirmed this connection lately.'); });
        throw new ComputerError('unsupported', 'This computer does not know that request. Update the program there.');
    }
  }

  /** One connection to what listens on this computer's own localhost. Without `stream` it only says whether something does. */
  private async openPort(params: any, alive: () => void): Promise<object> {
    if (!isPort(params.port) || (params.stream !== undefined && !isPipeId(params.stream))) throw new ComputerError('bad_request', 'That is not a port.');
    const socket = await connectLocal(params.port);
    if (params.stream === undefined) { socket?.destroy(); return { listening: Boolean(socket) }; }
    if (!socket) throw new ComputerError('no_server', `Nothing answers on port ${params.port} there.`);
    try {
      alive();
      if (this.leaseExpired()) throw new ComputerError('stale', 'Home has not confirmed this connection lately.');
      this.pipes.add(params.stream, socket).start();
    } catch (error) { socket.destroy(); throw error; }
    return {};
  }

  /** Only ever on the connection that asked. */
  private async sendBytes(bytes: Buffer, tag: string, ws = this.ws): Promise<boolean> {
    for (const frame of blobFrames(bytes, tag)) {
      while ((ws?.bufferedAmount || 0) > 1024 * 1024 && ws?.readyState === WebSocket.OPEN) await new Promise((resolve) => setTimeout(resolve, 10));
      if (!this.ready || ws !== this.ws || ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(frame);
    }
    return true;
  }

  // ---- Home's version of this program --------------------------------------

  private startUpdate(message: any): void {
    const { grant } = message;
    if (!this.options.install || this.occupied || this.updating || !verify(this.identity!.homeKey, 'update', grant, message.sig)
      || grant.deviceId !== this.deviceId || grant.connectionId !== this.connectionId || !Number.isSafeInteger(grant.size) || grant.size < 1 || grant.size > 8 * 1024 * 1024 || this.options.declined?.includes(grant.sha256)) return;
    this.update = new BlobReceiver([{ sha256: grant.sha256, size: grant.size }]);
    this.send({ t: 'update_ready', sha256: grant.sha256 });
  }

  private async finishUpdate(): Promise<void> {
    const program = [...this.update!.done.values()][0];
    this.update = null;
    // Work that began while it was on its way comes first. Home offers it again later.
    if (this.occupied || this.ended) return;
    this.updating = true;
    try {
      await this.options.install!(program);
      this.log('Home sent its version of this program. Restarting with it.');
      await this.close('This computer is updating.');
      this.options.onEnd?.('updated');
    } catch (error) {
      this.updating = false;
      this.log(`The version Home sent was not used: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---- records -------------------------------------------------------------

  private record(entry: LedgerEntry): Promise<void> { return writeJson(this.file('ledger', `${entry.jobId}.json`), entry); }

  private async ledgerIds(): Promise<string[]> {
    const names = await fs.promises.readdir(this.file('ledger')).catch((error) => { if (error?.code === 'ENOENT') return [] as string[]; throw error; });
    return names.filter((name) => /^[a-f0-9-]{36}\.json$/.test(name)).map((name) => name.slice(0, -5));
  }

  /** Readable records only. Home learns of the others by id and keeps their outcome unknown. */
  private async ledger(): Promise<LedgerEntry[]> {
    const entries = await Promise.all((await this.ledgerIds()).map((id) => readJson<LedgerEntry>(this.file('ledger', `${id}.json`)).catch(() => { this.log(`The record of job ${id.slice(0, 8)} cannot be read.`); return null; })));
    return entries.filter((entry): entry is LedgerEntry => Boolean(entry?.jobId)).sort((a, b) => a.at - b.at);
  }

  /** A job without a result means an earlier run of this program ended abruptly. Its outcome is unknown, never guessed. */
  private async reconcileLedger(): Promise<void> {
    const entries = await this.ledger();
    for (const entry of entries) {
      if (entry.state === 'done') {
        if (entry.acked && Date.now() - entry.at > 30 * 86_400_000) await fs.promises.rm(this.file('ledger', `${entry.jobId}.json`), { force: true });
        continue;
      }
      const started = entry.state === 'running';
      await this.record({
        ...entry, state: 'done', receipt: {
          v: 1, jobId: entry.jobId, digest: entry.digest, state: started ? 'unknown' : 'refused',
          detail: started ? 'The program on this computer closed before the job finished. It may have done part of its work.' : 'The program on this computer closed before the job started.',
          exitCode: null, signal: null, durationMs: 0, stopConfirmed: !started, log: null, changes: [], deleted: [], notReturned: [],
        },
      });
    }
  }

  private sendReceipt(entry: LedgerEntry): Promise<void> {
    this.results += 1;
    this.sending = this.sending.then(() => this.sendReceiptNow(entry)).catch(() => { /* sent again after reconnecting */ }).finally(() => { this.results -= 1; });
    return this.sending;
  }

  /** Only what can really be read here, as it was. One missing file must not hold back how the job ended. */
  private async deliverable(entry: LedgerEntry): Promise<{ receipt: Receipt; data: Map<string, Buffer> }> {
    const receipt = entry.receipt!;
    const data = new Map<string, Buffer>();
    const there = async (item: { sha256: string; size: number }): Promise<boolean> => {
      if (!item.size || data.has(item.sha256)) return true;
      const bytes = await fs.promises.readFile(path.join(this.jobDir(entry.jobId), 'out', item.sha256)).catch(() => null);
      if (!bytes || bytes.length !== item.size || sha256(bytes) !== item.sha256) return false;
      data.set(item.sha256, bytes);
      return true;
    };
    const lost: Receipt['notReturned'] = [];
    const log = receipt.log && await there(receipt.log) ? receipt.log : null;
    if (receipt.log && !log) lost.push({ path: 'output.log', reason: 'could not be read there' });
    const changes: Receipt['changes'] = [];
    for (const file of receipt.changes) if (await there(file)) changes.push(file); else lost.push({ path: file.path, reason: 'could not be read there' });
    return { receipt: lost.length ? { ...receipt, log, changes, notReturned: [...receipt.notReturned, ...lost] } : receipt, data };
  }

  private async sendReceiptNow(entry: LedgerEntry): Promise<void> {
    if (!entry.receipt) return;
    const { receipt, data } = await this.deliverable(entry);
    if (!this.send({ t: 'receipt', receipt, sig: sign(this.identity!.keys.privateKey, 'receipt', receipt) })) return;
    for (const [hash, bytes] of data) if (!await this.sendBytes(bytes, hash)) return;
  }

  private async acknowledged(jobId: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/.test(jobId)) return;
    const entry = await readJson<LedgerEntry>(this.file('ledger', `${jobId}.json`));
    if (!entry || entry.state !== 'done') return;
    await this.record({ ...entry, acked: true });
    await fs.promises.rm(this.jobDir(jobId), { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* cleaned on leave */ });
  }

  // ---- ending --------------------------------------------------------------

  /** Orderly stop: ends the running job, records what happened, then disconnects. */
  async close(detail = 'Prometheus was stopped on that computer.'): Promise<void> {
    if (this.ended) return;
    const control = this.control.shutDown();
    this.pipes.closeAll();
    const running = [...this.jobs.values()];
    for (const job of running) this.stopJob(job, 'cancelled', detail);
    await Promise.race([Promise.all(running.map((job) => job.done)), new Promise((resolve) => setTimeout(resolve, 15_000))]);
    await control;
    this.ended = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    this.ready = false;
    const ws = this.ws;
    ws?.close();
    setTimeout(() => ws?.terminate(), 500).unref();
  }

  private async end(reason: 'revoked' | 'denied' | 'refused'): Promise<void> {
    if (this.ended) return;
    await this.close('Home removed this computer.');
    // Before onEnd, which closes the program.
    if (reason === 'revoked') await forgetHome(this.options.dir).catch((error) => this.log(`Could not remove everything: ${error.message}`));
    this.options.onEnd?.(reason);
  }

  /** Tells Home this computer is leaving, then forgets it. */
  async leave(): Promise<boolean> {
    const told = this.send({ t: 'leave' });
    await new Promise((resolve) => setTimeout(resolve, told ? 500 : 0));
    await this.close();
    await forgetHome(this.options.dir);
    return told;
  }
}

/** Removes only what this program created. */
export async function forgetHome(dir: string): Promise<void> {
  for (const name of ['identity.json', 'prepared.json', 'jobs', 'ledger', 'control']) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 5 });
}
