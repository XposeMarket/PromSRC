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
  AWAY_MS, BlobReceiver, ComputerError, HANDSHAKE_MS, HOME_FEATURES, JOIN_TTL_MS, LEASE_MS, LIMITS, PROTOCOL,
  blobFrames, canonicalJson, checkCode, deniedCommand, deviceIdFor, isNonce, jobDigest, nonce, sha256, sign, verify,
  type Descriptor, type Health, type JobGrant, type JobSpec, type KeyPair, type Receipt, type Transcript,
} from './protocol';
import { AGENT_CONTROL_MS, ControlDesk, type ControlSurface } from './control-home';
import { mono } from './executor';
import { writeJson } from './json-file';
import { Pipes, PortDesk, isPort, pipeId, type OpenPort } from './ports';
import { HashCache, indexDigest, indexProject, pinRoot, sameRoot, type Left, type Root } from './project-index';
import { SeenOutput } from './output';
import { bringBack, copyToComputer, type BringResult, type CopyResult, type OnConflict, type Wire } from './project-sync';
import { isParcel } from './projects';
import { Requests } from './requests';
import { captureSnapshot, pathProblem, validateFiles, writeFiles, type Snapshot } from './snapshot';
import { Workflows, type ActiveIds, type Caller, type Operation, type SavedWorkflow, type Workflow } from './workflows';

const usesChatApproval = ({ kind }: Pick<Caller, 'kind'>): boolean => kind === 'chat' || kind === 'helper';


export type Device = { id: string; key: string; name: string; endpoint: string; descriptor: Descriptor; joinedAt: number; epoch: number; lastSeenAt: number; removedAt?: number;
  /** What the owner wants it for, in their own words. It guides the choice of a computer and gives no permission. */
  note?: string;
  /** Joined, but the owner does not want work there for now. */
  paused?: boolean;
};
/** `waiting` is for its turn, `copying` is project files going out, `returning` is results coming back. */
export type JobState = 'awaiting_approval' | 'waiting' | 'copying' | 'returning' | 'sending' | 'running' | 'stopping' | 'disconnected' | 'unknown' | 'finished';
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
  /** Its log could not be saved there, so output.log holds only what was seen here while it ran. */
  seenOnly?: boolean;
  /** Only in the process that ends: the restarted Prometheus looks after it, and this is what its records say. */
  movedOn?: 'handed over' | 'running' | 'stopping' | 'out of reach';
  light?: boolean;
  /** How long it goes on there without contact. Absent when it stops with the lease. */
  awayMs?: number;
  /** It takes text while it runs. */
  interactive?: boolean;
  project?: { id: string; label: string };
  /** The real folder there it runs in, for a project that lives on that computer. */
  place?: string;
  copy?: CopyResult;
  /** The project as it really was there when the command started. Differs from inputDigest when files changed only there. */
  ranDigest?: string;
  /** Files to bring back when it ends, and how that went. */
  bring?: string[]; brought?: BringResult; bringError?: string;
  caller?: { kind: Caller['kind']; label: string };
  workflowId?: string;
  progress?: string;
};
/** A folder on this computer that is kept in step with one on another computer. */
export type ProjectRef = { root: string; label: string; include?: string[]; exclude?: string[] };
type SavedProject = { root: string; label: string; include?: string[]; exclude?: string[] };
type Join = { id: string; chatId: string; name: string; endpoint: string; expiresAt: number; claimedBy?: string;
  /** The one key this code is for, already approved by the owner's phone that read it from that computer. */
  deviceKey?: string;
  /** The name on the owner's approval card, while that card is open. */
  asking?: string };
type Connection = { ws: WebSocket; id: string; device: Device; online: boolean; closing: boolean; renewedAt: number; requests: Requests; pipes: Pipes; offeredAt?: number; incoming: { receipt: Receipt; blobs: BlobReceiver } | null };
type Live = { data: Map<string, Buffer>; seen: SeenOutput };
/** The owner let one chat use one computer, for as long as the program there keeps running. */
/** `since` is the same object while one yes follows another without a gap. After a gap it is a new one, and nothing from before counts under it. */
type Access = { since: object; instanceId: string; mono: number; wall: number; timer: NodeJS.Timeout };

export type ApprovalCard = { type: 'join' | 'chat' | 'chats' | 'clear' | 'job' | 'workflow' | 'control'; chatId: string; title: string; summary: string; detail: string; facts: string[]; files?: string[];
  note?: string;
  /** Who asked, when that is not a chat with the owner. */
  from?: string };
export type HomeOptions = {
  stateFile: string;
  resultsDir: string;
  keys: KeyPair;
  name: string;
  /** Resolves true only for an approval that carried owner proof. */
  requestApproval: (card: ApprovalCard, signal: AbortSignal) => Promise<boolean>;
  audit?: (event: string, details: Record<string, unknown>) => void;
  /** Something moved for this chat: the owner answered, or file data arrived or left. */
  progress?: (chatId: string) => void;
  /** This chat now waits for a busy computer, at most this long. Returns what to call when that is over. */
  waiting?: (chatId: string, ms: number) => () => void;
  onOutput?: (job: Job, text: string) => void;
  /** Which approved workflows count. Kept where no file edit or tool can reach. */
  activeWorkflows?: ActiveIds;
  /** Which computers there are, or what they are for, may have changed. */
  onComputers?: (computers: Array<{ id: string; name: string; note?: string }>) => void;
  /** The program that can see and use the screen of that kind of computer. */
  screenHelper?: (descriptor: Descriptor) => { data: Buffer; sha256: string } | null;
  /** The program other computers should be running. */
  program?: () => { data: Buffer; sha256: string } | null;
  /** Tests shorten these. */
  awayMs?: number;
  graceMs?: number;
  accessMs?: number;
  screenMs?: number;
};

export type JobRequest = {
  chatId: string; computer: string; command: string; purpose?: string; maxMinutes?: number;
  folder?: string; sourceLabel?: string; paths?: string[]; executable?: string[]; signal?: AbortSignal;
  /** Who is asking. A main chat when not set. */
  caller?: Caller;
  /** Runs in this project's folder on that computer, after bringing it up to date. Used instead of `folder`. */
  project?: ProjectRef; onConflict?: OnConflict; allowDeletes?: boolean; bring?: string[];
  /** Runs in this real folder there, where a project of that computer lives. Used instead of `folder` and `project`. */
  place?: string;
  /** Throws when `place` is no longer where that project lives. Asked again until the command leaves. */
  still?: () => void;
  light?: boolean; waitMs?: number;
  /** Keeps its input open for `sendInput`. */
  interactive?: boolean;
};
type Ask = { op: Operation; command?: string; force?: boolean; minutes: number; project?: { id: string; label: string }; title: string; summary: string; detail: string; facts: string[]; files?: string[] };

const MAX_WAITING_CONNECTIONS = 20;
export const ACCESS_MS = 8 * 60 * 60_000;
export type PlaceLook = { folder: string; branch: string; rules: Array<{ name: string; text: string }> };
const PLACE_CHATS_ONLY = 'Only a chat with the owner can work in a project that lives on another computer. A schedule or agent uses computer_ops there, with an approved workflow.';
/** One thing being done under an approval. Taking that approval away ends it, wherever it has got to. */
type Pending = { chatId: string; deviceId: string; workflowId?: string; screen?: boolean; bringing?: boolean; abort: AbortController; ended: () => boolean };
/** Throws when what was approved no longer holds. Asked again before each step that cannot be undone. */
type Permit = { workflow?: SavedWorkflow; check: () => void };
const ON_DEVICE: JobState[] = ['sending', 'running', 'stopping'];
export const HANDED_OVER = 'Prometheus restarted while this turn was running, and other computers now belong to the new one. Nothing was done. Finish this turn and go on in the next one, which may ask the owner again.';
const pair = (chatId: string, deviceId: string): string => JSON.stringify([chatId, deviceId]);
const clip = (value: unknown, max: number): string => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max);
const SHOWN_FILES = 500;
/** An update that was not taken is offered again after this long. */
const OFFER_AGAIN_MS = 10 * 60_000;
/** Longer than a Home that ends can go on. A stop left for it is thrown away after this. */
const STOP_KEPT_MS = 24 * 60 * 60_000;
const duration = (ms: number): string => (ms < 60_000 ? `${ms / 1000} seconds` : `${Number((ms / 60_000).toFixed(2))} minutes`).replace(/^1 (second|minute)s$/, '1 $1');
export const megabytes = (bytes: number): string => (bytes < 1024 ? `${bytes} bytes` : bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

/** The other computer describes itself, so this is display text only and is never trusted for a decision. */
function cleanDescriptor(raw: any): Descriptor {
  const tools: Record<string, string> = {};
  for (const name of ['node', 'npm', 'git', 'python', 'python3', 'ffmpeg', 'swift', 'xcodebuild']) if (raw?.tools?.[name]) tools[name] = clip(raw.tools[name], 60).replace(/[^\w.+() -]/g, '');
  return {
    name: clip(raw?.name, 60) || 'Computer', host: clip(raw?.host, 120) || undefined, platform: ['darwin', 'win32', 'linux'].includes(raw?.platform) ? raw.platform : 'unknown', osVersion: clip(raw?.osVersion, 40),
    arch: clip(raw?.arch, 12), shell: clip(raw?.shell, 80), cpus: Number(raw?.cpus) || 0, memoryGb: Number(raw?.memoryGb) || 0, tools,
    instanceId: /^[a-f0-9-]{36}$/.test(String(raw?.instanceId)) ? raw.instanceId : '',
    gpu: (Array.isArray(raw?.gpu) ? raw.gpu.slice(0, 4) : []).map((name: unknown) => clip(name, 60)).filter(Boolean),
    features: (Array.isArray(raw?.features) ? raw.features.slice(0, 20) : []).map(String).filter((name: string) => /^[a-z]+\/\d{1,3}$/.test(name)),
    chats: /^([A-Za-z]:\\|\/)[^\x00-\x1f]{1,400}$/.test(String(raw?.chats)) ? String(raw.chats) : undefined,
    program: /^[a-f0-9]{64}$/.test(String(raw?.program)) ? raw.program : undefined,
    declined: (Array.isArray(raw?.declined) ? raw.declined.slice(0, 20) : []).map(String).filter((hash: string) => /^[a-f0-9]{64}$/.test(hash)),
  };
}

function cleanHealth(raw: any): Health {
  const number = (value: unknown, most: number): number => Math.min(most, Math.max(0, Number(value) || 0));
  return {
    cpuLoad: number(raw?.cpuLoad, 1), freeMemoryGb: number(raw?.freeMemoryGb, 4_096), freeDiskGb: number(raw?.freeDiskGb, 1_000_000), at: Date.now(),
    battery: raw?.battery && typeof raw.battery === 'object' ? { percent: number(raw.battery.percent, 100), charging: raw.battery.charging === true } : null,
    locked: typeof raw?.locked === 'boolean' ? raw.locked : null,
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
    project: raw.project && typeof raw.project === 'object' ? {
      changed: (Array.isArray(raw.project.changed) ? raw.project.changed.slice(0, 500) : []).filter((file) => pathProblem(file?.path) === '').map((file) => ({ path: file.path, size: Number(file.size) || 0, kind: file.kind === 'modified' ? 'modified' as const : 'added' as const })),
      deleted: list(raw.project.deleted).filter((name) => pathProblem(name) === ''), more: Number(raw.project.more) || 0,
    } : undefined,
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
  /** Set when the last write is done. Another Home may own the same records from then on. */
  private retired = false;
  /** A restarted Prometheus takes over. This one only sees running jobs to their end. */
  handedOver = false;
  /** Aborted when this Home stops taking work: open cards close, and nothing they answered counts. */
  private readonly over = new AbortController();
  private readonly sockets = new Set<WebSocket>();
  private projects: Record<string, SavedProject> = {};
  private readonly caches = new Map<string, HashCache>();
  private readonly health = new Map<string, Health>();
  private readonly pending = new Set<Pending>();
  /** Throws once the yes an interactive job was started under is over. A later yes never opens it again. */
  private readonly typing = new Map<string, () => void>();
  /** Jobs that began under an earlier Home. That one may still hold their computer, or a turn that wants them stopped. */
  private inherited = new Set<string>();
  /** Written into the records, so the Home that ends can tell what the new one says from what it wrote itself. */
  private readonly writer = crypto.randomUUID();
  private stopWatch: NodeJS.Timeout | null = null;
  /** What a running job was allowed under, asked again before its results are fetched. Not kept over a restart. */
  private readonly permits = new Map<string, () => void>();
  private readonly desk = new ControlDesk((deviceId, session) => this.closeSession(deviceId, session));
  private readonly ports = new PortDesk();
  /** One copy at a time per project and computer. */
  private readonly turns = new Map<string, Promise<unknown>>();
  workflows: Workflows;

  /** The approvals that count: workflows, and computers all chats may use. */
  private readonly ids: ActiveIds;

  constructor(private readonly options: HomeOptions) {
    let ids: string[] = [];
    this.ids = options.activeWorkflows || { get: () => ids, set: (next) => { ids = next; } };
    this.workflows = this.makeWorkflows([]);
  }

  private makeWorkflows(saved: SavedWorkflow[]): Workflows { return new Workflows(saved, this.options.keys, this.ids); }

  async load(): Promise<void> {
    let raw: string;
    try { raw = await fs.promises.readFile(this.options.stateFile, 'utf8'); } catch (error: any) { if (error?.code === 'ENOENT') return; throw error; }
    // An unreadable file must not look like "no computers and no unknown jobs".
    const saved = JSON.parse(raw) as { devices: Device[]; jobs: Job[]; workflows?: SavedWorkflow[]; projects?: Record<string, SavedProject> };
    this.workflows = this.makeWorkflows(saved.workflows || []);
    this.projects = saved.projects || {};
    this.devices = new Map(saved.devices.map((device) => [device.id, device]));
    // Older records list the chats that once used a computer. Which chats belong there follows from their project.
    for (const device of saved.devices) delete (device as { chats?: unknown }).chats;
    this.announce();
    // All of them first: settling one saves the whole list.
    for (const job of saved.jobs) this.jobs.set(job.id, job);
    for (const job of saved.jobs) {
      // A restart never carries an approval over.
      if (job.state === 'awaiting_approval') this.settle(job, { state: 'finished', notRun: 'Prometheus restarted before this was approved.' });
      else if (job.state === 'waiting' || job.state === 'copying') this.settle(job, { state: 'finished', notRun: 'Prometheus restarted before this was sent.' });
      else if (job.state === 'returning') this.settle(job, { state: 'finished', bringError: 'Prometheus restarted while files were coming back. They are still on that computer.' });
      else if ([...ON_DEVICE, 'disconnected'].includes(job.state)) this.lost(job);
    }
    // Also those the owner stopped waiting for: a stop for one may still be on its way.
    this.inherited = new Set([...this.jobs.values()].filter((job) => this.maybeRunning(job) || (job.clearedAt && !job.receipt)).map((job) => job.id));
    for (const name of await fs.promises.readdir(this.stopsDir).catch(() => [] as string[])) {
      const file = path.join(this.stopsDir, name);
      if (Date.now() - (await fs.promises.stat(file).catch(() => ({ mtimeMs: 0 }))).mtimeMs > STOP_KEPT_MS) await fs.promises.rm(file, { force: true });
    }
    if ([...this.jobs.values()].some((job) => this.maybeRunning(job))) { this.watchStops(); await this.save(); }
  }

  get lifetime(): AbortSignal { return this.over.signal; }

  private async ask(card: ApprovalCard, signal: AbortSignal = new AbortController().signal): Promise<boolean> {
    this.stillMine();
    const yes = await this.options.requestApproval(card, AbortSignal.any([signal, this.over.signal]));
    this.stillMine();
    return yes && !this.over.signal.aborted;
  }

  private announce(): void { this.options.onComputers?.([...this.devices.values()].filter((device) => !device.removedAt).map(({ id, name, note }) => ({ id, name, note }))); }

  private save(): Promise<void> {
    if (this.retired) {
      const refused = Promise.reject(new ComputerError('ended', 'Using other computers was turned off or restarted, so this was not saved.'));
      refused.catch(() => { /* callers that depend on it await it */ });
      return refused;
    }
    this.announce();
    // Only jobs whose ending is settled are ever dropped.
    const settled = [...this.jobs.values()].filter((job) => job.state === 'finished' || job.clearedAt).sort((a, b) => b.createdAt - a.createdAt);
    // Every command of a chat that works there is a job too. They must not push the others out.
    for (const job of [...settled.filter((item) => !item.place).slice(200), ...settled.filter((item) => item.place).slice(200)]) {
      this.jobs.delete(job.id);
      void fs.promises.rm(path.join(this.options.resultsDir, job.id), { recursive: true, force: true }).catch(() => { /* left on disk */ });
    }
    const body = JSON.parse(JSON.stringify({ v: 1, writer: this.writer, devices: [...this.devices.values()], jobs: [...this.jobs.values()], workflows: this.workflows.all(), projects: this.projects }));
    const next = this.saving.catch(() => { /* reported to its own caller */ }).then(() => writeJson(this.options.stateFile, body));
    this.saving = next;
    next.catch(() => { /* callers that depend on it await it */ });
    return next;
  }

  // ---- what callers can see ------------------------------------------------

  list(): Array<Device & { online: boolean; chats: boolean; blockedBy: Job | null; running: Job[]; outOfReach: Job[]; health: Health | null; screen: { label: string; since: number } | null }> {
    return [...this.devices.values()].filter((device) => !device.removedAt).map((device) => ({
      ...device, online: this.online(device.id) !== null, chats: Boolean(this.trust(device.id)), blockedBy: this.blocker(device.id), running: this.running(device.id), outOfReach: this.outOfReach(device.id),
      health: this.online(device.id) ? this.health.get(device.id) || null : null, screen: this.desk.holder(device.id),
    }));
  }
  job(id: string): Job | null {
    const wanted = String(id || '').trim().toLowerCase();
    const exact = this.jobs.get(wanted);
    if (exact || wanted.length < 8) return exact || null;
    const matches = [...this.jobs.values()].filter((job) => job.id.startsWith(wanted));
    return matches.length === 1 ? matches[0] : null;
  }
  recentJobs(limit = 30): Job[] { return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit); }
  liveOutput(id: string): string { return this.live.get(id)?.seen.text() || ''; }
  /** What it printed since `from`, and where that ends. */
  outputSince(id: string, from: number): { text: string; end: number } {
    const seen = this.live.get(id)?.seen;
    return seen && seen.end > from ? { text: seen.text(from), end: seen.end } : { text: '', end: from };
  }
  hasOpenJoin(id?: string): boolean {
    const now = Date.now();
    return id === undefined ? [...this.joins.values()].some((join) => join.expiresAt > now) : (this.joins.get(id)?.expiresAt || 0) > now;
  }
  /** Codes a computer can still join with. */
  openJoins(): string[] { const now = Date.now(); return [...this.joins.values()].filter((join) => join.expiresAt > now && !join.claimedBy).map((join) => join.id); }
  /** Computers whose approval card is open now. Names only: never the join code or the check code, which the owner compares. */
  waitingJoins(): Array<{ name: string; expiresAt: number }> {
    const now = Date.now();
    return [...this.joins.values()].flatMap((join) => (join.asking && join.expiresAt > now ? [{ name: join.asking, expiresAt: join.expiresAt }] : []));
  }
  get homeKey(): string { return this.options.keys.publicKey; }
  get name(): string { return this.options.name; }
  joinEndpoint(id: string): string { return this.joins.get(id)?.endpoint || ''; }

  /** The computer that holds this key, once it has joined. */
  withKey(key: string): Device | null { const device = this.devices.get(deviceIdFor(key)); return device && !device.removedAt ? device : null; }

  /** Exact id or unique name. Never falls back to another computer. */
  find(wanted: string, ending = false): Device {
    if (!ending) this.stillMine();
    const text = String(wanted || '').trim();
    const active = [...this.devices.values()].filter((device) => !device.removedAt);
    if (!text) throw new ComputerError('no_target', `Say which computer: ${active.map((device) => (device.note ? `${device.name} (for: ${device.note})` : device.name)).join(', ') || 'none have joined yet'}. Work on this computer does not need this tool.`);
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
  /** Running there, or it may be: contact was lost and it has not said how it ended. */
  private maybeRunning(job: Job): boolean { return [...ON_DEVICE, 'disconnected'].includes(job.state) || (job.state === 'unknown' && !job.receipt && !job.clearedAt); }
  /** Jobs that may still run on a computer nobody can reach now. */
  outOfReach(deviceId: string): Job[] { return [...this.jobs.values()].filter((job) => job.deviceId === deviceId && !ON_DEVICE.includes(job.state) && this.maybeRunning(job)); }
  private running(deviceId: string): Job[] { return [...this.jobs.values()].filter((job) => job.deviceId === deviceId && ['copying', 'returning', ...ON_DEVICE].includes(job.state)); }

  // ---- each computer --------------------------------------------------------

  deviceName(id: string): string { return this.devices.get(id)?.name || 'a removed computer'; }

  private readonly limits = new Map<string, number>();
  /** Grows with every limit the owner sets. A yes to a card from before the last one does not lift it. */
  limited(deviceId: string): number { return this.limits.get(deviceId) || 0; }

  /** Every limit this change would lift, in the words the owner reads. */
  lifts(device: Device, change: { paused?: boolean; chats?: boolean }): string[] {
    return [...(device.paused && change.paused === false ? ['let work run there again'] : []), ...(change.chats === true && !this.trust(device.id) ? ['let all your chats run commands and change files there'] : [])];
  }
  liftCard(device: Device, lifting: string[]): Omit<ApprovalCard, 'chatId'> {
    return { type: 'clear', title: `Change ${device.name}?`, summary: `This would ${lifting.join(' and ')}.`, detail: lifting.join('\n'),
      facts: this.trust(device.id) || lifting.some((item) => item.includes('chats')) ? ['All your app chats and their temporary helpers may work there until you turn it off. Schedules and saved agents still need their own approval.', this.trustFacts(device)[0]] : ['Your chats, and each schedule and agent, still need your approval.'] };
  }

  /** A pause takes effect at once. Lifting it needs the owner. `lifting` is what the owner already said yes to. */
  async setDevice(wanted: string, change: { paused?: boolean; chats?: boolean; name?: string; note?: string }, by: { owner: true; lifting?: string[]; asked?: number } | { chatId: string; signal?: AbortSignal }): Promise<Device> {
    const device = this.find(wanted);
    const asked = 'owner' in by ? by.asked ?? this.limited(device.id) : this.limited(device.id);
    let agreed = 'owner' in by ? by.lifting : [];
    if (!('owner' in by)) {
      const lifting = this.lifts(device, change);
      if (lifting.length && !await this.ask({ ...this.liftCard(device, lifting), chatId: by.chatId }, by.signal)) throw new ComputerError('not_approved', 'The owner did not approve it, so nothing changed.');
      agreed = lifting;
    }
    // A limit set while the card was open was not on it.
    const lifted = this.lifts(device, change);
    if (device.removedAt || (lifted.length && this.limited(device.id) !== asked) || (agreed && lifted.some((item) => !agreed!.includes(item)))) throw new ComputerError('changed', `${device.name} changed after you were asked, so nothing was done. Try again.`);
    if (change.name !== undefined) {
      const name = clip(change.name, 60);
      if (!name || [...this.devices.values()].some((other) => other !== device && !other.removedAt && other.name.toLowerCase() === name.toLowerCase())) throw new ComputerError('bad_name', 'Choose a name no other computer has.');
      device.name = name;
    }
    if (change.note !== undefined) device.note = clip(change.note, 300) || undefined;
    if (change.paused !== undefined) device.paused = change.paused || undefined;
    // Before the first wait, so nothing slips in between.
    if (change.paused || change.chats === false) this.limits.set(device.id, this.limited(device.id) + 1);
    if (change.paused) { this.haltPlaces(device); this.endControl(device.id); this.ports.close((item) => item.deviceId === device.id); }
    const noChats = change.chats === false ? this.endTrust(device) : null;
    if (change.chats === true) this.giveTrust(device);
    await this.save();
    await noChats;
    if (device.paused) {
      this.endPending((item) => item.deviceId === device.id, `Cancelled: the owner paused ${device.name}.`);
      await Promise.all([...this.jobs.values()].filter((job) => job.deviceId === device.id && (job.state === 'copying' || job.state === 'returning' || this.maybeRunning(job))).map((job) => this.cancel(job.id)));
    }
    this.options.audit?.('computer_changed', { computer: device.name, id: device.id, ...change });
    return device;
  }

  // ---- which chats may use a computer --------------------------------------

  /**
   * Set while the owner lets all chats of the app work on that computer. Kept with the approved
   * workflows, where no file edit or tool can reach, so it outlives a restart. Each yes has its own
   * name: what was asked for under an earlier one does not count under a later one.
   */
  private trust(deviceId: string): string { return this.ids.get().find((id) => id.startsWith(`chats:${deviceId}:`)) || ''; }
  private giveTrust(device: Device): void {
    if (this.trust(device.id)) return;
    this.ids.set([...this.ids.get(), `chats:${device.id}:${crypto.randomUUID()}`]);
    this.options.audit?.('computer_chats_allowed', { computer: device.name, id: device.id });
  }
  private dropTrust(deviceId: string): void { if (this.trust(deviceId)) this.ids.set(this.ids.get().filter((id) => !id.startsWith(`chats:${deviceId}:`))); }
  /** What a chat asked for in a project there and is not done yet changes nothing any more. */
  private haltPlaces(device: Device, chat = ''): void {
    if (device.descriptor.features?.includes('place/1')) void this.online(device.id)?.requests.ask('place.halt', { chat }).catch(() => { /* the end of the connection stops it too */ });
  }
  /** Takes effect at once for every chat, also one that came in over a messenger, and stops what they run there. */
  private async endTrust(device: Device): Promise<void> {
    this.dropTrust(device.id);
    this.haltPlaces(device);
    for (const key of [...this.access.keys()]) { const [chatId, deviceId] = JSON.parse(key); if (deviceId === device.id) this.forgetAccess(chatId, deviceId); }
    this.ports.close((item) => item.deviceId === device.id);
    this.endPending((item) => item.deviceId === device.id && !item.workflowId && !item.screen, `Cancelled: the owner turned off chats on ${device.name}.`);
    this.options.audit?.('computer_chats_ended', { computer: device.name, id: device.id });
    await Promise.all([...this.jobs.values()].filter((job) => job.deviceId === device.id && (!job.caller || usesChatApproval(job.caller)) && (['awaiting_approval', 'waiting', 'copying'].includes(job.state) || this.maybeRunning(job))).map((job) => this.cancel(job.id)));
  }
  /** What to ask before each step while this chat may work there for at least `ms`, or null when it needs the owner first. */
  private yes(caller: Caller, device: Device, ms = 1): (() => void) | null {
    const trust = caller.own ? this.trust(device.id) : '';
    if (trust) return () => { if (this.trust(device.id) !== trust) throw new ComputerError('ended', `The owner turned off chats on ${device.name}.`); };
    return this.accessLeft(caller.id, device.id) >= ms ? this.accessCheck(caller.id, device) : null;
  }
  /** The open card that asks for all chats, by computer, and how it was answered. 'gone' means nobody did. */
  private readonly asking = new Map<string, Promise<'yes' | 'no' | 'gone'>>();
  mayChat(caller: Caller, deviceId: string): boolean { const device = this.devices.get(deviceId); return Boolean(device && !device.removedAt && this.yes(caller, device)); }

  /** Milliseconds left for this chat on this computer, or 0. Both clocks count, so neither sleep nor a changed clock extends it. */
  accessLeft(chatId: string, deviceId: string): number {
    const access = this.access.get(pair(chatId, deviceId));
    if (!access) return 0;
    const device = this.devices.get(deviceId);
    const left = (this.options.accessMs ?? ACCESS_MS) - Math.max(mono() - access.mono, Date.now() - access.wall);
    if (left > 0 && device && !device.removedAt && device.descriptor.instanceId === access.instanceId) return left;
    // Once over it stays over, whatever a clock says next.
    this.expire(chatId, deviceId);
    return 0;
  }

  private forgetAccess(chatId: string, deviceId: string): void {
    clearTimeout(this.access.get(pair(chatId, deviceId))?.timer);
    this.access.delete(pair(chatId, deviceId));
  }

  /** The time is up, whoever notices it first. What this chat runs there ends with it. */
  private expire(chatId: string, deviceId: string): void {
    this.forgetAccess(chatId, deviceId);
    this.ports.close((item) => item.chatId === chatId && item.deviceId === deviceId);
    void this.stopFor(chatId, deviceId, ['waiting', 'copying']).catch(() => { /* the job keeps its own time limit */ });
  }

  /** Throws once the yes that counts now is over, also when there has been another one since. */
  private accessCheck(chatId: string, device: Device): () => void {
    const current = (): object | null => (this.accessLeft(chatId, device.id) ? this.access.get(pair(chatId, device.id))!.since : null);
    const since = current();
    return () => { if (!since || current() !== since) throw new ComputerError('ended', `The time this chat could use ${device.name} ran out.`); };
  }

  private allow(chatId: string, device: Device, instanceId: string): void {
    const since = this.accessLeft(chatId, device.id) ? this.access.get(pair(chatId, device.id))!.since : {};
    this.forgetAccess(chatId, device.id);
    // Sending files takes time too, so a job can still be running when the time is up. It stops then.
    const timer = setTimeout(() => this.expire(chatId, device.id), this.options.accessMs ?? ACCESS_MS);
    timer.unref();
    this.access.set(pair(chatId, device.id), { since, instanceId, mono: mono(), wall: Date.now(), timer });
    this.options.audit?.('computer_chat_allowed', { computer: device.name, id: device.id, chatId });
  }

  /** What runs there or may still run, and jobs in one of `before`, which have not started. */
  private stopFor(chatId: string, deviceId: string, before: JobState[]): Promise<Job[]> {
    return Promise.all([...this.jobs.values()].filter((job) => job.chatId === chatId && job.deviceId === deviceId && (before.includes(job.state) || this.maybeRunning(job))).map((job) => this.cancel(job.id)));
  }

  /** Takes effect at once, also for jobs still being prepared or waiting for a yes, and stops what this chat is running there. */
  async endAccess(chatId: string, wanted: string): Promise<{ device: Device; had: boolean; stopping: Job | null }> {
    const device = this.find(wanted, true);
    const commands = this.accessLeft(chatId, device.id) > 0;
    this.forgetAccess(chatId, device.id);
    this.ports.close((item) => item.chatId === chatId && item.deviceId === device.id);
    const had = this.endControl(device.id, chatId) || commands;
    this.haltPlaces(device, chatId);
    this.endings.set(pair(chatId, device.id), (this.endings.get(pair(chatId, device.id)) || 0) + 1);
    this.endPending((item) => item.chatId === chatId && item.deviceId === device.id, `Cancelled: this chat stopped using ${device.name}.`);
    this.options.audit?.('computer_chat_ended', { computer: device.name, id: device.id, chatId });
    const stopped = await this.stopFor(chatId, device.id, ['awaiting_approval', 'waiting', 'copying']);
    return { device, had, stopping: stopped.find((job) => job.approvedAt) || null };
  }

  // ---- joining -------------------------------------------------------------

  /**
   * A join code only lets a computer ask. It is not a credential: the owner still
   * approves that computer's own key by comparing the check code on both screens.
   */
  createJoin(input: { chatId: string; name?: string; endpoint: string; deviceKey?: string }): Join {
    this.stillMine();
    const now = Date.now();
    for (const [id, join] of this.joins) if (join.expiresAt <= now) this.joins.delete(id);
    if (this.joins.size >= 5) throw new ComputerError('too_many', 'There are already 5 open join codes. Wait for one to expire.');
    const alphabet = 'ACDEFGHJKMNPQRTUVWXY3479';
    const id = Array.from({ length: 12 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    const join: Join = { id, chatId: input.chatId, name: clip(input.name, 60), endpoint: input.endpoint, expiresAt: now + JOIN_TTL_MS, deviceKey: input.deviceKey };
    this.joins.set(id, join);
    return join;
  }

  /** One connection, from first byte to close. Everything before `proof` is untrusted. */
  accept(ws: WebSocket): void {
    if (this.over.signal.aborted || this.handshakes >= MAX_WAITING_CONNECTIONS) { ws.close(1013, 'busy'); return; }
    this.sockets.add(ws);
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
    ws.on('close', () => { this.sockets.delete(ws); clearTimeout(timer); clearInterval(beat); settled(); gone.abort(); if (connection) this.disconnected(connection); });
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
        // A program that started again is not the one that was approved. What was open for it closes now.
        for (const key of [...this.access.keys()]) { const [chatId, deviceId] = JSON.parse(key); if (deviceId === id) this.accessLeft(chatId, deviceId); }
        await this.save();
        if (device.removedAt) { reply({ t: 'revoked' }); ws.close(4001, 'removed'); return; }
        if (this.over.signal.aborted) { ws.terminate(); return; }
        connection = { ws, id: transcript.connectionId, device, online: false, closing: false, renewedAt: Date.now(), incoming: null,
          requests: new Requests({ ws, connectionId: transcript.connectionId, device: { id, key: device.key, name: device.name, platform: descriptor.platform }, instanceId: descriptor.instanceId, epoch: device.epoch, homePrivateKey: this.options.keys.privateKey }),
          pipes: new Pipes({ send: (message) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); }, sendFrame: (frame) => { if (ws.readyState === WebSocket.OPEN) ws.send(frame); }, buffered: () => ws.bufferedAmount, cut: () => ws.terminate() }) };
        this.connections.set(id, connection);
        step = 'ready';
        reply({ t: 'ready', epoch: device.epoch, homeName: this.options.name, features: HOME_FEATURES });
      })().catch((error) => {
        if (!(error instanceof ComputerError)) console.warn('[computers] connection closed:', error?.message || error);
        ws.terminate();
      });
    });
  }

  private async approveJoin(id: string, transcript: Transcript, descriptor: Descriptor, reply: (message: object) => void, gone: AbortSignal): Promise<Device | null> {
    const join = this.joins.get(transcript.joinId);
    if (!join || join.expiresAt <= Date.now() || join.endpoint !== transcript.endpoint || (join.claimedBy && join.claimedBy !== id) || (join.deviceKey && join.deviceKey !== transcript.deviceKey)) return null;
    join.claimedBy = id;
    const taken = new Set([...this.devices.values()].filter((device) => !device.removedAt).map((device) => device.name.toLowerCase()));
    const base = join.name || descriptor.name;
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} ${n}`;
    const code = checkCode(transcript);
    reply({ t: 'waiting' });
    // The card closes when the code expires, so a late yes cannot use it.
    const expired = AbortSignal.timeout(Math.max(1, join.expiresAt - Date.now()));
    // The handshake proved it holds this key, and the owner gave Home this key for it.
    const known = join.deviceKey === transcript.deviceKey;
    if (!known) join.asking = name;
    const approved = known || await this.ask({
      type: 'join', chatId: join.chatId, title: `Add ${name}?`, note: `Only if ${name} shows this same code.`,
      summary: `Approve only if ${name} shows the same check code: ${code}`,
      detail: code,
      facts: [
        `System: ${descriptor.osVersion || descriptor.platform}, ${descriptor.arch}`,
        'Approvals: One yes covers all your app chats and their temporary helpers until revoked. Channel chats, schedules, saved agents and screen access ask separately',
        'Access: Same as the person signed in there, not sandboxed',
        'Updates: Prometheus keeps its program there up to date from this computer',
      ],
    }, AbortSignal.any([gone, expired])).finally(() => { join.asking = undefined; });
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

  /** Takes effect here at once. An unreachable computer cannot reconnect, and stops what it runs when its time without contact is over. */
  async remove(wanted: string): Promise<{ device: Device; stopping: Job | null; reachable: boolean }> {
    const device = this.find(wanted);
    const there = [...this.jobs.values()].filter((job) => job.deviceId === device.id && this.maybeRunning(job));
    const stopping = there[0] || null;
    device.removedAt = Date.now();
    this.endPending((item) => item.deviceId === device.id, `Cancelled: ${device.name} was removed.`);
    for (const job of there) { job.stopRequested = true; if (this.inherited.has(job.id)) await this.leaveStop(job.id); }
    this.endControl(device.id);
    this.ports.close((item) => item.deviceId === device.id);
    this.workflows.remove((grant) => grant.deviceId === device.id);
    this.dropTrust(device.id);
    await this.save();
    this.options.audit?.('computer_removed', { computer: device.name, id: device.id });
    const connection = this.connections.get(device.id);
    let told = false;
    if (connection) {
      connection.closing = true;
      told = this.send(connection, { t: 'revoked' });
      // Left open briefly for the stopped job's result. No lease is given in that time.
      setTimeout(() => connection.ws.terminate(), stopping ? 20_000 : 2_000).unref();
    }
    return { device, stopping, reachable: told };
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
      if (connection.pipes.receive(raw)) return;
      // No waiting before this point: parts must be taken in the order they arrive.
      if (connection.incoming?.blobs.wants(raw)) {
        connection.incoming.blobs.push(raw);
        if (connection.incoming.blobs.complete) await this.complete(connection);
      } else connection.requests.receive(raw);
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
    } else if (message.t === 'pipe') connection.pipes.control(message);
    else if (message.t === 'status') this.reconcile(connection, message);
    else if (message.t === 'op_result' || message.t === 'op_part') await connection.requests.answer(message);
    else if (message.t === 'health') { this.health.set(deviceId, cleanHealth(message.health)); this.offerUpdate(connection); }
    else if (message.t === 'update_ready') await this.sendUpdate(connection, message.sha256);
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
      if (!job || !live || typeof message.text !== 'string') return;
      const fresh = live.seen.add(message.text, Number.isSafeInteger(message.end) ? Number(message.end) : undefined);
      if (fresh) this.options.onOutput?.(job, fresh);
    } else if (message.t === 'leave') await this.remove(deviceId);
  }

  /** Only when nothing runs there and no chat is using it, because a restart ends both. */
  private offerUpdate(connection: Connection): void {
    const { device } = connection;
    const program = this.options.program?.();
    if (Date.now() - (connection.offeredAt || 0) < OFFER_AGAIN_MS || !program || !device.descriptor.program || device.descriptor.program === program.sha256 || !device.descriptor.features?.includes('update/1') || device.descriptor.declined?.includes(program.sha256)) return;
    if (this.handedOver || this.running(device.id).length || [...this.pending].some((item) => item.deviceId === device.id) || [...this.access.keys()].some((key) => JSON.parse(key)[1] === device.id)) return;
    connection.offeredAt = Date.now();
    const grant = { v: 1, deviceId: device.id, connectionId: connection.id, sha256: program.sha256, size: program.data.length };
    this.send(connection, { t: 'update', grant, sig: sign(this.options.keys.privateKey, 'update', grant) });
    this.options.audit?.('computer_update_sent', { computer: device.name, id: device.id, program: program.sha256 });
  }

  private async sendUpdate(connection: Connection, hash: unknown): Promise<void> {
    const program = this.options.program?.();
    if (connection.offeredAt && program && program.sha256 === hash) await connection.requests.sendExpected(program.sha256, program.data);
  }

  private async sendFiles(connection: Connection, job: Job, live: Live): Promise<void> {
    for (const [hash, bytes] of live.data) {
      for (const frame of blobFrames(bytes, hash)) {
        while (connection.ws.bufferedAmount > 1024 * 1024 && connection.ws.readyState === WebSocket.OPEN) await new Promise((resolve) => setTimeout(resolve, 20));
        if (connection.ws.readyState !== WebSocket.OPEN || job.state !== 'running') return;
        connection.ws.send(frame);
      }
    }
    live.data.clear();
    this.letGo();
  }

  /** After a reconnect, compares what each side believes about unfinished jobs. */
  private reconcile(connection: Connection, message: any): void {
    const known = new Set(Array.isArray(message.known) ? message.known.slice(0, 5_000).map(String) : []);
    const running = new Map<string, string>((Array.isArray(message.jobs) ? message.jobs.slice(0, 20) : [message.running]).filter(Boolean).map((item: any) => [String(item.jobId), String(item.digest)]));
    for (const job of this.jobs.values()) {
      if (job.deviceId !== connection.device.id || !['sending', 'running', 'stopping', 'disconnected', 'unknown'].includes(job.state) || job.receipt) continue;
      if (running.get(job.id) === job.digest && !job.clearedAt) {
        this.clearGrace(job.id);
        job.state = job.stopRequested ? 'stopping' : 'running';
        // A restarted Home has none. What the job printed last follows right after this.
        if (!this.live.has(job.id)) this.live.set(job.id, { data: new Map(), seen: new SeenOutput(LIMITS.logBytes) });
        this.changed(job.id);
        void this.save();
        if (job.stopRequested) this.send(connection, { t: 'cancel', jobId: job.id });
      } else if (message.complete === true && !known.has(job.id)) this.settle(job, { state: 'finished', notRun: `The connection dropped before ${connection.device.name} accepted it.` });
      // Otherwise its receipt is on the way, or that computer cannot say and it stays unknown.
    }
    for (const id of running.keys()) if (!['running', 'stopping'].includes(this.jobs.get(id)?.state || '')) this.send(connection, { t: 'cancel', jobId: id });
  }

  // ---- results -------------------------------------------------------------

  private async startReceipt(connection: Connection, message: any, job: Job | null): Promise<void> {
    if (!job || !verify(connection.device.key, 'receipt', message.receipt, message.sig) || message.receipt.v !== 1 || message.receipt.digest !== job.digest) throw new ComputerError('protocol', 'bad receipt');
    if (this.finishing.has(job.id)) return;
    const receipt = cleanReceipt(message.receipt);
    if (job.receipt || !job.approvedAt) { this.confirm(connection, job.id); return; }
    if (receipt.log && (!Number.isSafeInteger(receipt.log.size) || receipt.log.size < 0 || receipt.log.size > LIMITS.logBytes + 1_024 || !/^[a-f0-9]{64}$/.test(receipt.log.sha256))) throw new ComputerError('protocol', 'bad log');
    try { validateFiles(receipt.changes, { files: LIMITS.returnedFiles, bytes: LIMITS.returnedBytes }); } catch (error) {
      // The result still counts; only the files are not trusted.
      receipt.notReturned = [...(receipt.notReturned || []).slice(0, 50), { path: '*', reason: `returned files were rejected: ${error instanceof Error ? error.message : ''}` }];
      receipt.changes = [];
    }
    const expected = new Map([...(receipt.log ? [receipt.log] : []), ...receipt.changes].map((item) => [item.sha256, item]));
    // File data and connections to ports share the line, so one name can never mean both.
    if ([...expected.keys()].some((hash) => connection.pipes.has(hash))) throw new ComputerError('protocol', 'bad receipt');
    connection.incoming = { receipt, blobs: new BlobReceiver([...expected.values()]) };
    if (connection.incoming.blobs.complete) await this.complete(connection);
  }

  private async complete(connection: Connection): Promise<void> {
    const incoming = connection.incoming!;
    connection.incoming = null;
    let { receipt } = incoming;
    const { blobs } = incoming;
    const job = this.jobs.get(receipt.jobId)!;
    if (!job.receipt) {
      if (this.finishing.has(job.id)) return;
      this.finishing.add(job.id);
      let dir = path.join(this.options.resultsDir, job.id);
      try {
        // Its receipt is written last. With one for this job there, that result is whole, and someone may be using it: a restarted
        // Home gets it twice, and the second time files may be missing over there. The first one stays.
        const saved = await fs.promises.readFile(path.join(dir, 'receipt.json'), 'utf8').then((text) => JSON.parse(text)).catch(() => null);
        if (saved?.jobDigest === job.digest && saved.receipt?.jobId === job.id) receipt = await this.addKept(job, receipt, saved, dir, blobs);
        else {
          // An attempt that was cut off, or a folder someone changed. It is moved aside, because it may hold someone's work.
          // When something there is open and it cannot be moved, this result gets a folder of its own.
          if ((await fs.promises.readdir(dir).catch(() => [])).length) await fs.promises.rename(dir, `${dir}-earlier-${Date.now()}`).catch(() => { dir = `${dir}-${Date.now()}`; });
          await fs.promises.mkdir(path.join(dir, 'files'), { recursive: true });
          if (receipt.log) await fs.promises.writeFile(path.join(dir, 'output.log'), blobs.done.get(receipt.log.sha256)!);
          else if (this.liveOutput(job.id)) { await fs.promises.writeFile(path.join(dir, 'output.log'), this.liveOutput(job.id)); job.seenOnly = true; }
          await writeFiles(path.join(dir, 'files'), receipt.changes, blobs.done);
          await fs.promises.writeFile(path.join(dir, 'receipt.json'), JSON.stringify({ computer: job.ranOn, command: job.command, inputDigest: job.inputDigest, jobDigest: job.digest, seenOnly: job.seenOnly, receipt }, null, 2));
        }
      } catch (error) {
        console.warn('[computers] could not save a job result:', error instanceof Error ? error.message : error);
        throw error;
      } finally { this.finishing.delete(job.id); }
      const uncertain = receipt.state === 'unknown' || receipt.stopConfirmed === false;
      const bring = !uncertain && !!receipt.project && !!job.project && !!job.bring?.length && !job.clearedAt;
      if (bring && !this.handedOver) {
        this.clearGrace(job.id);
        Object.assign(job, { state: 'returning', receipt, resultDir: dir, notRun: undefined, progress: 'bringing files back' });
        this.live.delete(job.id);
        await this.save();
        void this.bringResults(connection, job, path.join(dir, 'files'));
      } else {
        this.settle(job, { state: uncertain ? 'unknown' : 'finished', receipt, resultDir: dir, notRun: undefined, ...(bring ? { bringError: `Prometheus restarted meanwhile. The files are still on ${job.deviceName}; use "bring" in the next turn.` } : {}) });
        await this.saving;
      }
    }
    this.confirm(connection, job.id);
  }

  /**
   * The signed receipt says how the job ended. The folder that is here already may
   * only add files it still holds, checked by their content, and gets those it lacks.
   */
  private async addKept(job: Job, receipt: Receipt, saved: any, dir: string, blobs: BlobReceiver): Promise<Receipt> {
    const holds = async (name: string, item: any): Promise<boolean> => typeof item?.sha256 === 'string' && await fs.promises.readFile(path.join(dir, ...name.split('/'))).then((bytes) => bytes.length === item.size && sha256(bytes) === item.sha256, () => false);
    const changes = [...receipt.changes];
    for (const file of Array.isArray(saved.receipt.changes) ? saved.receipt.changes.slice(0, LIMITS.returnedFiles) : []) {
      if (pathProblem(file?.path) === '' && !changes.some((item) => item.path === file.path) && await holds(`files/${file.path}`, file)) changes.push(file);
    }
    const files = path.join(dir, 'files');
    const missing: Receipt['notReturned'] = [];
    for (const file of receipt.changes) {
      if (await holds(`files/${file.path}`, file)) continue;
      const taken = await fs.promises.lstat(path.join(files, ...file.path.split('/'))).catch(() => null);
      const failed = taken ? 'a different file is already in its place here' : await writeFiles(files, [file], blobs.done).then(() => '', () => 'could not be saved here');
      if (!failed) continue;
      changes.splice(changes.indexOf(file), 1);
      missing.push({ path: file.path, reason: failed });
    }
    let log = receipt.log || (await holds('output.log', saved.receipt.log) ? saved.receipt.log : null);
    if (receipt.log && !await holds('output.log', receipt.log)) {
      await fs.promises.rename(path.join(dir, 'output.log'), path.join(dir, `output-earlier-${Date.now()}.log`)).catch(() => { /* there was none, or it is open and stays */ });
      const saved = await fs.promises.writeFile(path.join(dir, 'output.log'), blobs.done.get(receipt.log.sha256)!, { flag: 'wx' }).then(() => true, () => false);
      if (!saved) { log = null; missing.push({ path: 'output.log', reason: 'a different file is in its place here' }); }
    }
    // A log that came and found another file in its place is not what was seen here.
    job.seenOnly = !receipt.log && !log && saved.seenOnly === true ? true : undefined;
    const here = new Set([...changes.map((file) => file.path), ...(log ? ['output.log'] : [])]);
    return { ...receipt, log, changes, notReturned: [...receipt.notReturned.filter((item) => !here.has(item.path)), ...missing] };
  }

  /** After a handover the other computer keeps its result, and gives it to the new Home, which owns the records. */
  private confirm(connection: Connection, jobId: string): void { if (!this.handedOver) this.send(connection, { t: 'receipt_ack', jobId }); }

  private async bringResults(connection: Connection, job: Job, dir: string): Promise<void> {
    const item = this.begin(job.chatId, job.deviceId);
    item.workflowId = job.workflowId;
    item.bringing = true;
    const permitted = this.permits.get(job.id);
    this.permits.delete(job.id);
    const check = (): void => {
      if (item.abort.signal.aborted) throw item.abort.signal.reason;
      if (!permitted) throw new ComputerError('ended', 'Prometheus restarted meanwhile, so the approval for this job is over.');
      permitted();
    };
    try {
      const brought = await this.inTurn(job.deviceId, job.project!.id, () => { check(); return bringBack(connection.requests.forComputer(), { id: job.project!.id }, job.bring!, { dir, check }); });
      this.settle(job, { state: 'finished', brought });
    } catch (error) {
      this.settle(job, { state: 'finished', bringError: `${error instanceof Error ? error.message : String(error)} The files are still on ${job.deviceName}.` });
    } finally { item.done(); }
  }

  private settle(job: Job, change: Partial<Job>): void {
    this.clearGrace(job.id);
    Object.assign(job, change, { finishedAt: Date.now(), progress: undefined });
    // Output seen before a lost connection is worth keeping until the real log arrives.
    if (job.state === 'finished' || job.receipt) { this.live.delete(job.id); this.typing.delete(job.id); }
    this.options.audit?.('computer_job_ended', { id: job.id, chatId: job.chatId, computer: job.deviceName, state: job.state, result: job.receipt?.state || job.notRun || 'unknown' });
    void this.save();
    this.changed(job.id);
    this.letGo();
  }

  /**
   * A restart lets running turns finish in this process, while the new one is
   * already the owner's Prometheus. So this one starts nothing more, writes the
   * records a last time, and lets go of each computer. That computer connects to
   * the new one by itself, with what it runs, so the new one can stop it. A turn
   * that waits here for a job reads its ending from the records. A program that
   * cannot go on without contact is kept until its job is over.
   */
  async handOver(): Promise<void> {
    if (this.handedOver || this.closed) return;
    this.handedOver = true;
    this.joins.clear();
    // Closes every open card, and nothing new gets one.
    this.over.abort(new ComputerError('restarting', HANDED_OVER));
    this.endPending((item) => !item.bringing, HANDED_OVER);
    this.ports.close(() => true);
    for (const id of this.devices.keys()) this.desk.end(id);
    const unsent = (): Job[] => [...this.jobs.values()].filter((job) => ['awaiting_approval', 'waiting', 'copying'].includes(job.state));
    for (let i = 0; i < 40 && unsent().length; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    // A copy may still wait for an answer from there. Its command was never sent, and its line closes below.
    for (const job of unsent()) this.settle(job, { state: 'finished', notRun: HANDED_OVER });
    for (let last: Promise<void> | null = null; last !== this.saving;) { last = this.saving; await last.catch(() => { /* reported to its caller */ }); }
    this.retired = true;
    this.letGo();
    // Those already out of reach are the new one's too.
    for (const job of this.jobs.values()) if (!ON_DEVICE.includes(job.state) && this.maybeRunning(job)) void this.follow(job);
    // It may be asked to stop what still hangs on a line this one keeps.
    this.watchStops();
  }

  private stillMine(): void { if (this.handedOver) throw new ComputerError('restarting', HANDED_OVER); }

  private letGo(): void {
    if (!this.handedOver || !this.retired) return;
    // One whose files are still on their way needs the line that carries them.
    const stays = (job: Job): boolean => !job.awayMs || !['running', 'stopping'].includes(job.state) || Boolean(this.live.get(job.id)?.data.size);
    const kept = new Set([...this.connections.values()].filter(({ device }) => this.running(device.id).some(stays)).map(({ ws }) => ws));
    for (const ws of this.sockets) if (!kept.has(ws)) ws.close(1012, 'restarting');
  }

  /** Follows a job in the records of the Home that took over, so a turn that waits here learns what is known there, and no more. */
  private async follow(job: Job): Promise<void> {
    if (job.movedOn) return;
    this.clearGrace(job.id);
    job.state = 'disconnected';
    job.movedOn = 'handed over';
    for (; !this.closed; await new Promise((resolve) => setTimeout(resolve, 1_000).unref())) {
      const records = await fs.promises.readFile(this.options.stateFile, 'utf8').then((text) => JSON.parse(text) as { writer?: string; jobs: Job[] }, () => null);
      const now = records?.writer === this.writer ? undefined : records?.jobs.find((item) => item.id === job.id);
      if (!now) continue;
      if (now.state === 'finished' || now.receipt || now.clearedAt) {
        Object.assign(job, now, { movedOn: undefined });
        this.changed(job.id);
        return;
      }
      job.movedOn = now.state === 'running' || now.state === 'stopping' ? now.state : 'out of reach';
      const state = now.state === 'unknown' ? 'unknown' : 'disconnected';
      if (job.state !== state) { job.state = state; this.changed(job.id); }
    }
  }

  private get stopsDir(): string { return path.join(path.dirname(this.options.stateFile), 'stops'); }

  /** For the other Home, during a restart. Both look there every second, and each acts on a job whose computer it holds. */
  private async leaveStop(id: string): Promise<void> {
    await fs.promises.mkdir(this.stopsDir, { recursive: true });
    await fs.promises.writeFile(path.join(this.stopsDir, id), '');
  }

  private watchStops(): void {
    if (this.stopWatch) return;
    const over = (): boolean => (this.handedOver ? ![...this.jobs.values()].some((job) => ON_DEVICE.includes(job.state)) : ![...this.inherited].some((id) => { const job = this.jobs.get(id); return job && this.maybeRunning(job); }));
    const look = async (): Promise<void> => {
      for (const name of await fs.promises.readdir(this.stopsDir).catch(() => [] as string[])) {
        if (this.closed) return;
        const job = this.jobs.get(name);
        if (this.handedOver) { if (job && ON_DEVICE.includes(job.state) && !job.stopRequested) await this.cancel(name); continue; }
        // Only for jobs from before. It stays until that computer said how the job ended, because the earlier Home may
        // hold the line to it, also when the owner stopped waiting for its ending.
        if (job && this.inherited.has(name) && this.maybeRunning(job)) { if (!job.stopRequested) await this.cancel(name); }
        // One nobody here knows any more, because its record was dropped as old, is left for the other Home.
        else if (job && (!this.inherited.has(name) || job.receipt || job.notRun)) await fs.promises.rm(path.join(this.stopsDir, name), { force: true });
      }
      if (over() && this.stopWatch) { clearInterval(this.stopWatch); this.stopWatch = null; }
    };
    this.stopWatch = setInterval(() => void look().catch((error) => console.warn('[computers] could not read a stop request:', error?.message || error)), 1_000);
    this.stopWatch.unref();
  }

  private changed(id: string): void { for (const wake of [...(this.waiters.get(id) || [])]) wake(); }
  private clearGrace(id: string): void { clearTimeout(this.graceTimers.get(id)); this.graceTimers.delete(id); }

  /** The job goes on there for a while, then that computer stops it. Until it reports back, how it ended is not known. */
  private lost(job: Job): void {
    job.state = 'disconnected';
    this.clearGrace(job.id);
    const timer = setTimeout(() => { if (job.state === 'disconnected') this.settle(job, { state: 'unknown' }); }, this.options.graceMs ?? Math.max(LEASE_MS, job.awayMs || 0) + 10_000);
    timer.unref();
    this.graceTimers.set(job.id, timer);
  }

  private disconnected(connection: Connection): void {
    if (this.connections.get(connection.device.id) !== connection) return;
    this.connections.delete(connection.device.id);
    connection.requests.close();
    connection.pipes.closeAll();
    // The other side closed its session with the line. The next use starts a new one.
    this.desk.letGo(connection.device.id);
    for (const job of this.jobs.values()) {
      if (job.deviceId !== connection.device.id || !ON_DEVICE.includes(job.state)) continue;
      if (this.retired && !this.closed) void this.follow(job); else this.lost(job);
      this.changed(job.id);
    }
    if (!this.closed) void this.save();
  }

  // ---- jobs ----------------------------------------------------------------

  private ready(device: Device, light = false): Connection {
    if (device.paused) throw new ComputerError('paused', `The owner paused ${device.name}. Nothing was run, and it was not run on this computer instead.`);
    const blocked = this.blocker(device.id);
    if (blocked) {
      if (blocked.state === 'disconnected') throw new ComputerError('outcome_pending', `${device.name} lost contact while job ${blocked.id.slice(0, 8)} was running. ${blocked.awayMs ? `The job goes on there for up to ${duration(blocked.awayMs)} without contact, and` : 'It'} reports by itself when the connection is back. Nothing else was run, there or here.`);
      throw new ComputerError('outcome_pending', `Job ${blocked.id.slice(0, 8)} on ${device.name} has no confirmed ending, so nothing else will run there yet. If it does not report back by itself, check that computer, then use action "clear" with that job_id.`);
    }
    const connection = this.online(device.id);
    if (!connection) throw new ComputerError('offline', `${device.name} is offline. Nothing was run, and it was not run on this computer instead.`);
    const running = this.running(device.id);
    const inTheWay = !device.descriptor.features?.includes('jobs/2') || running.length >= LIMITS.jobs ? running[0] : light ? null : running.find((job) => !job.light);
    if (inTheWay) throw new ComputerError('busy', `${device.name} is already running job ${inTheWay.id.slice(0, 8)}${inTheWay.purpose ? ` (${inTheWay.purpose.slice(0, 80)})` : ''}.`);
    return connection;
  }

  private async inTurn<T>(deviceId: string, projectId: string, work: () => Promise<T>): Promise<T> {
    const key = pair(deviceId, projectId);
    const next = (this.turns.get(key) || Promise.resolve()).catch(() => { /* reported to its caller */ }).then(work);
    this.turns.set(key, next);
    return next;
  }

  // ---- the screen and a browser there ---------------------------------------

  /**
   * One look, click or key press. It needs its own yes: a chat that may run
   * commands there may still not watch the screen. A chat's yes lasts as long as
   * one for commands. For anyone else it is for this run, an hour at most.
   * `deliver` gets the answer and a check to ask until it has been handed over.
   */
  async control<T>(input: { caller: Caller; computer: string; surface: ControlSurface; params: Record<string, unknown>; purpose?: string; signal?: AbortSignal; deliver: (answer: any, check: () => void) => Promise<T> }): Promise<T> {
    const device = this.find(input.computer);
    const { caller, surface, params } = input;
    const reach = (): Connection => {
      if (device.paused) throw new ComputerError('paused', `The owner paused ${device.name}. Nothing was done there.`);
      const connection = this.online(device.id);
      if (!connection) throw new ComputerError('offline', `${device.name} is offline. Nothing was done, there or here.`);
      return connection;
    };
    reach();
    if (!device.descriptor.features?.includes('control/1')) throw new ComputerError('old_program', `${device.name} runs an older version of the Prometheus program. It updates itself when it is not busy. Try again in a few minutes.`);
    const owner = this.desk.owner(caller, input.signal);
    const item = this.begin(caller.chatId, device.id, input.signal);
    item.screen = true;
    try {
      const { signal } = item.abort;
      const standing = (): void => {
        if (signal.aborted) throw signal.reason instanceof ComputerError ? signal.reason : new ComputerError('cancelled', 'Cancelled.');
        if (item.ended()) throw new ComputerError('ended', `Cancelled: this chat stopped using ${device.name}.`);
        reach();
      };
      let allowed = this.desk.check(owner, device);
      if (!allowed) {
        const { instanceId } = device.descriptor;
        const isChat = caller.kind === 'chat';
        const ms = isChat ? this.options.accessMs ?? ACCESS_MS : Math.min(AGENT_CONTROL_MS, this.options.accessMs ?? ACCESS_MS);
        const approved = await this.ask({
          type: 'control', chatId: caller.chatId, title: isChat ? `Use ${device.name}’s screen in this chat?` : `Let ${caller.label} use ${device.name}’s screen?`,
          note: `${isChat ? `For ${ms / 3_600_000} hours. Prom` : 'Until this run ends, one hour at most. It'} can see everything on it, click and type.`, summary: clip(input.purpose, 300) || `See and use the screen and a browser on ${device.name}.`,
          detail: `Screen, mouse, keyboard and a separate browser window on ${device.name}`, from: isChat ? undefined : caller.label,
          facts: [
            'Access: Same as the person signed in there, not sandboxed. It can open apps too.',
            'Pictures: Screen images go to the model this chat uses',
            'Browser: Its own window starts empty and signed out, and is deleted afterwards. Prom does not fill in passwords there.',
            `To pause: Use the mouse or keyboard on ${device.name}`,
            `To stop: Settings > Computers, or tell Prom to stop using ${device.name}. Stopping Prometheus there or restarting it here also ends it.`,
            this.trustFacts(device)[1],
          ],
        }, signal);
        standing();
        if (!approved) throw new ComputerError('not_approved', 'It was not approved, so nothing was seen or done there.');
        this.options.progress?.(caller.chatId);
        if (device.descriptor.instanceId !== instanceId) throw new ComputerError('restarted', `${device.name} restarted after you were asked, so that approval no longer applies.`);
        this.desk.allow(owner, caller.chatId, device, ms);
        allowed = this.desk.check(owner, device)!;
        this.options.audit?.('computer_screen_allowed', { computer: device.name, id: device.id, chatId: caller.chatId, by: isChat ? undefined : caller.label });
      }
      const held = this.desk.take(owner, caller.chatId, caller.kind === 'chat' ? 'A chat' : caller.label, device);
      const check = (): void => { standing(); allowed!(); held.check(); };
      // Stopping the turn stops what it is doing there, also what already waits in line there.
      signal.addEventListener('abort', held.drop, { once: true });
      try {
        check();
        this.options.audit?.('computer_screen_used', { computer: device.name, id: device.id, chatId: caller.chatId, action: `${surface} ${String(params.do)}` });
        const helper = surface === 'screen' ? this.options.screenHelper?.(device.descriptor) || null : null;
        const who = caller.kind === 'chat' ? 'A Prometheus chat' : caller.label;
        const send = (): Promise<any> => reach().requests.ask(`control.${surface}`, { ...params, who, helper: helper?.sha256, session: held.session }, { timeoutMs: this.options.screenMs ?? 90_000, check });
        const whole = async (): Promise<any> => {
          try { return await send(); } catch (error: any) { if (!helper || error?.code !== 'need_helper') throw error; }
          await reach().requests.ask('control.helper', { sha256: helper!.sha256, data: helper!.data.toString('base64'), session: held.session }, { timeoutMs: this.options.screenMs ?? 120_000, check });
          return send();
        };
        const answer = await whole().catch((error) => {
          // Ended there by itself, or no answer in time: what still waits there must not be done later, when nobody expects it.
          if (error?.code === 'ended' || error?.code === 'no_answer') held.drop();
          standing();
          throw error;
        });
        this.options.progress?.(caller.chatId);
        check();
        return await input.deliver(answer, check);
      } finally { signal.removeEventListener('abort', held.drop); held.done(); }
    } finally { item.done(); }
  }

  /** Lets others have the screen. The yes stays. */
  releaseControl(caller: Caller, deviceId: string, signal?: AbortSignal): boolean { return this.desk.letGo(deviceId, this.desk.owner(caller, signal)); }

  /** Takes the screen and the yes away, also from a request that still waits for one. Done here when it returns. */
  endControl(deviceId: string, chatId?: string): boolean {
    const had = this.desk.end(deviceId, chatId);
    this.endPending((item) => item.screen === true && item.deviceId === deviceId && (chatId === undefined || item.chatId === chatId), 'The use of that screen was stopped.');
    return had;
  }

  /** The other computer closes what was opened for that session. If it cannot be told, it does so because the line is down. */
  private closeSession(deviceId: string, session: string): void {
    const connection = this.connections.get(deviceId);
    if (connection?.device.descriptor.features?.includes('control/1')) void connection.requests.ask('control.end', { session }, { timeoutMs: 20_000 }).catch(() => { /* see above */ });
  }

  // ---- projects ------------------------------------------------------------

  private async projectFor(ref: ProjectRef): Promise<{ id: string; root: string; pinned: Root; label: string; include?: string[]; exclude?: string[]; cache: HashCache }> {
    const pinned = await pinRoot(ref.root);
    const { root } = pinned;
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const slug = path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
    const id = `${slug}-${sha256(key).slice(0, 10)}`;
    const saved = this.projects[id];
    const next: SavedProject = { root, label: ref.label, include: ref.include ?? saved?.include, exclude: ref.exclude ?? saved?.exclude };
    if (canonicalJson(saved) !== canonicalJson(next)) { this.projects[id] = next; await this.save(); }
    let cache = this.caches.get(id);
    if (!cache) this.caches.set(id, cache = new HashCache(path.join(path.dirname(this.options.stateFile), 'projects', `${id}.json`)));
    return { id, pinned, ...next, cache };
  }

  private needsProjects(device: Device): void {
    if (!device.descriptor.features?.includes('projects/1')) throw new ComputerError('old_program', `${device.name} runs an older version of the Prometheus program that cannot keep project folders. Add it again to update it.`);
  }

  private endPending(match: (item: Pending) => boolean, reason: string): void { for (const item of this.pending) if (match(item)) item.abort.abort(new ComputerError('ended', reason)); }

  private begin(chatId: string, deviceId: string, signal?: AbortSignal): Pending & { done: () => void } {
    const abort = new AbortController();
    const outside = (): void => abort.abort(new ComputerError('cancelled', 'Cancelled.'));
    signal?.addEventListener('abort', outside, { once: true });
    if (signal?.aborted) outside();
    const key = pair(chatId, deviceId);
    const endings = this.endings.get(key);
    const item: Pending = { chatId, deviceId, abort, ended: () => this.endings.get(key) !== endings };
    this.pending.add(item);
    if (this.over.signal.aborted) abort.abort(this.over.signal.reason);
    return Object.assign(item, { done: () => { this.pending.delete(item); signal?.removeEventListener('abort', outside); } });
  }

  /**
   * Null when the owner said no. A chat needs the owner's yes for that computer. A
   * schedule or agent needs an approved workflow. Without one, this one request
   * goes to the owner. The permit is asked again later, because an approval can be
   * taken away, run out or stop fitting while a copy or a queue takes its time.
   */
  private async authorize(caller: Caller, device: Device, ask: Ask, item: Pending): Promise<Permit | null> {
    const { signal } = item.abort;
    const { instanceId } = device.descriptor;
    const request = { op: ask.op, deviceId: device.id, projectId: ask.project?.id, command: ask.command, minutes: ask.minutes, force: ask.force };
    const standing = (): void => {
      if (signal.aborted) throw signal.reason instanceof ComputerError ? signal.reason : new ComputerError('cancelled', 'Cancelled.');
      if (this.devices.get(device.id)?.removedAt) throw new ComputerError('removed', `${device.name} was removed.`);
      if (device.paused) throw new ComputerError('paused', `The owner paused ${device.name}.`);
      if (item.ended()) throw new ComputerError('ended', `Cancelled: this chat stopped using ${device.name}.`);
    };
    standing();
    // Deleting a project folder is never part of a general yes.
    const general = ask.op !== 'forget';
    let why = '';
    if (usesChatApproval(caller)) {
      // No job may outlast the approval it runs under.
      const allowed = general ? this.yes(caller, device, Math.max(1, ask.minutes * 60_000)) : null;
      if (allowed) return { check: () => { standing(); allowed(); } };
      if (caller.asks === false) throw new ComputerError('chats_off', `Your chats may not work on ${device.name} now. Turn that on in Computers first.`);
    } else {
      const found = this.workflows.match(caller, request);
      if ('workflow' in found) {
        const { id } = found.workflow.grant;
        item.workflowId = id;
        return {
          workflow: found.workflow,
          check: () => {
            standing();
            const now = this.workflows.match(caller.again?.() ?? caller, request);
            if (!('workflow' in now) || now.workflow.grant.id !== id) throw new ComputerError('ended', `The approval for this workflow no longer covers it. ${'why' in now ? now.why : ''}`.trim());
          },
        };
      }
      why = found.why;
    }
    const whole = usesChatApproval(caller) && general;
    if (whole && caller.own) {
      // Another chat is asking the same already. Its answer counts for this one too.
      const asked = this.asking.get(device.id);
      if (asked) {
        const answer = await Promise.race([asked, new Promise<'gone'>((resolve) => { if (signal.aborted) resolve('gone'); signal.addEventListener('abort', () => resolve('gone'), { once: true }); })]);
        standing();
        return answer === 'no' ? null : this.authorize(caller, device, ask, item);
      }
    }
    const card = this.ask({
      type: !whole ? 'job' : caller.own ? 'chats' : 'chat', chatId: caller.chatId, title: ask.title, summary: ask.summary, detail: ask.detail, files: ask.files, from: caller.kind === 'chat' ? undefined : caller.label,
      note: whole ? (caller.own ? 'All your app chats, until you turn it off' : `For ${ACCESS_MS / 3_600_000} hours, with your full access there`) : `One request from ${caller.label}`,
      facts: whole ? ask.facts : [`Asked by ${caller.label}. This approval is for this one request.`, ...(why ? [why] : []), ...ask.facts],
    }, signal);
    if (whole && caller.own) {
      const answer = card.then((yes) => (yes ? 'yes' as const : signal.aborted ? 'gone' as const : 'no' as const), (error) => (error?.code === 'not_answered' ? 'no' as const : 'gone' as const));
      this.asking.set(device.id, answer);
      void answer.then(() => { if (this.asking.get(device.id) === answer) this.asking.delete(device.id); });
    }
    const approved = await card;
    if (!approved) { if (signal.aborted) standing(); return null; }
    this.options.progress?.(caller.chatId);
    // The computer may have dropped, restarted or been removed while the card was open.
    standing();
    const same = (): void => {
      if (!this.online(device.id)) throw new ComputerError('offline', `${device.name} went offline before this could start.`);
      if (device.descriptor.instanceId !== instanceId) throw new ComputerError('restarted', `${device.name} restarted after you were asked, so that approval no longer applies.`);
    };
    same();
    if (whole && caller.own) this.giveTrust(device); else if (whole) this.allow(caller.id, device, instanceId);
    const allowed = whole ? this.yes(caller, device) : undefined;
    return { check: () => { standing(); same(); allowed?.(); } };
  }

  /** The most it can be. An older program there stops after 30 seconds. */
  private get awayFact(): string { return `If contact with that computer is lost, a command that is already running goes on there for up to ${duration(this.options.awayMs ?? AWAY_MS)}, then it is stopped.`; }
  private chatTitle(caller: Caller, device: Device): string { return `Let ${caller.own ? 'your chats' : 'this chat'} use ${device.name}?`; }
  private chatFacts(caller: Caller, device: Device): string[] {
    if (caller.own) return [
      `Until you turn this off, all your chats in the Prometheus app and their temporary helpers can run commands on ${device.name}, read and change files there, and copy project folders both ways, without asking again. That can replace or remove files on both computers; the old ones are kept in a trash or backup folder.`,
      `To turn it off, use Settings > Computers, or tell Prom. Schedules, saved agents and the screen of ${device.name} still need their own approval.`,
      this.awayFact,
    ];
    return [
      `Covers: More commands on ${device.name} and files sent there, without asking again`,
      'Projects: It can copy your project folders there and bring files back. That can replace or remove files on both computers; the old ones are kept in a trash or backup folder.',
      `To stop: Tell Prom to stop using ${device.name}, or stop Prometheus there. Restarting Prometheus also ends it, but a command that is already running may finish.`,
      this.awayFact,
    ];
  }
  /** An older program there stops with the lease. */
  private awayMs(device: Device): number | undefined { return device.descriptor.features?.includes('away/1') ? this.options.awayMs ?? AWAY_MS : undefined; }
  private trustFacts(device: Device): string[] {
    const { osVersion, arch, instanceId } = device.descriptor;
    return ['Access: Same as the person signed in there, not sandboxed', `Computer: ${osVersion} ${arch}, computer ${device.id}, session ${instanceId.slice(0, 8)}`];
  }

  /** Copies, brings back or removes a project without running a command. */
  private async withProject<T>(input: { caller: Caller; computer: string; project: ProjectRef; op: Operation; force?: boolean; what: string; detail: string; facts?: string[]; signal?: AbortSignal }, work: (connection: Connection, project: Awaited<ReturnType<ComputerHome['projectFor']>>, check: () => void) => Promise<T>): Promise<T> {
    const device = this.find(input.computer);
    this.ready(device, true);
    this.needsProjects(device);
    const item = this.begin(input.caller.chatId, device.id, input.signal);
    try {
      const project = await this.projectFor(input.project);
      const whole = usesChatApproval(input.caller) && input.op !== 'forget';
      const permit = await this.authorize(input.caller, device, {
        op: input.op, force: input.force, minutes: 0, project, title: whole ? this.chatTitle(input.caller, device) : `${input.what} ${device.name}?`, summary: `${input.what} ${device.name}.`, detail: input.detail,
        facts: [...(input.facts || []), ...(whole ? this.chatFacts(input.caller, device) : []), ...this.trustFacts(device)],
      }, item);
      if (!permit) throw new ComputerError('not_approved', 'It was not approved, so nothing was copied or changed.');
      return await this.inTurn(device.id, project.id, async () => {
        // Its turn may come much later than the yes.
        permit.check();
        await sameRoot(project.pinned);
        if (permit.workflow) this.workflows.used(permit.workflow, '', `${input.op} ${project.label}`);
        // The folder check above takes a moment, and an approval can end in a moment.
        permit.check();
        return work(this.ready(device, true), project, permit.check);
      });
    } finally { item.done(); }
  }

  async copyProject(input: { caller: Caller; computer: string; project: ProjectRef; onConflict?: OnConflict; allowDeletes?: boolean; signal?: AbortSignal }): Promise<CopyResult & { left: Left; bytes: number }> {
    const force = input.onConflict === 'home' || input.allowDeletes === true;
    return this.withProject({
      ...input, op: 'copy', force, what: `Copy the project ${input.project.label} to`, detail: input.project.label,
      facts: force ? ['Files: It may replace files that changed only there, or remove many. Those go to that project\'s trash folder there for 14 days.'] : [],
    }, async (connection, project, check) => {
      const { root, index, omitted, bytes } = await indexProject(project.root, project.cache, project);
      const result = await copyToComputer(connection.requests.forComputer(), { id: project.id, name: project.label, root, index }, { onConflict: input.onConflict, allowDeletes: input.allowDeletes, check, progress: () => this.options.progress?.(input.caller.chatId) });
      this.options.audit?.('computer_project_copied', { computer: connection.device.name, id: connection.device.id, chatId: input.caller.chatId, project: project.label, written: result.written, deleted: result.deleted, bytes: result.sentBytes });
      return { ...result, left: omitted, bytes };
    });
  }

  private newResults(): string { return path.join(this.options.resultsDir, `from-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${crypto.randomBytes(2).toString('hex')}`); }

  /** Into a new results folder, or into the project itself where nothing newer is ever replaced. */
  async bringFiles(input: { caller: Caller; computer: string; project: ProjectRef; paths: string[]; intoProject?: boolean; signal?: AbortSignal }): Promise<BringResult & { dir: string }> {
    if (!input.paths.length) throw new ComputerError('no_paths', 'Say which files or folders to bring back in "paths".');
    return this.withProject({
      ...input, op: input.intoProject ? 'bring_home' : 'bring', what: `Bring files from ${input.project.label} ${input.intoProject ? 'into the project here' : 'to a results folder here'}, from`, detail: input.paths.join('\n'),
      facts: [input.intoProject ? 'Files: It replaces files in the project on this computer, unless they changed here since. Replaced ones are kept in a backup folder.' : 'Files: They go to a new folder under computer-jobs. Nothing here is replaced.'],
    }, async (connection, project, check) => {
      const dir = this.newResults();
      await fs.promises.mkdir(dir, { recursive: true });
      const result = await bringBack(connection.requests.forComputer(), { id: project.id }, input.paths, {
        dir, check, progress: () => this.options.progress?.(input.caller.chatId), project: input.intoProject ? {
          root: project.pinned, cache: project.cache, conflictDir: path.join(dir, 'conflicts'),
          // A file is moved to the backup in one step, which only works on the same disk.
          backupDir: (await pinRoot(dir)).id.split(':')[0] === project.pinned.id.split(':')[0] ? path.join(dir, 'replaced') : path.join(project.root, '.prometheus', 'replaced-by-computer'),
        } : undefined,
      });
      this.options.audit?.('computer_files_brought', { computer: connection.device.name, id: connection.device.id, chatId: input.caller.chatId, project: project.label, saved: result.saved.length, conflicts: result.conflicts.length, bytes: result.bytes });
      return { ...result, dir };
    });
  }

  /** Always its own yes, also in a chat that may already use that computer. */
  async forgetProject(input: { caller: Caller; computer: string; project: ProjectRef; signal?: AbortSignal }): Promise<void> {
    await this.withProject({
      ...input, op: 'forget', what: `Delete the copy of ${input.project.label} on`, detail: `${input.project.label}\non ${this.find(input.computer).name}`,
      facts: ['Deletes: That whole folder for good, with files that exist only there and its trash folder. The project on this computer stays.'],
    }, (connection, project, check) => connection.requests.ask('project.forget', { id: project.id }, { timeoutMs: 10 * 60_000, check }));
  }

  private placeOn(wanted: string): { device: Device; connection: Connection } {
    const device = this.find(wanted);
    if (device.paused) throw new ComputerError('paused', `The owner paused ${device.name}. Nothing was done there.`);
    const connection = this.online(device.id);
    if (!connection) throw new ComputerError('offline', `${device.name} is offline. Nothing was done, there or here.`);
    if (!device.descriptor.features?.includes('place/1')) throw new ComputerError('old_program', `${device.name} runs an older version of the Prometheus program. It updates itself when it is not busy. Try again in a few minutes.`);
    return { device, connection };
  }

  /** One step in the folder of a project that lives there: its files, a search, or what a chat should know first. */
  async inPlace(input: { caller: Caller; computer: string; folder: string; kind: 'file' | 'look'; params?: object; what: string; signal?: AbortSignal }): Promise<any> {
    return this.withPlace(input, async ({ wire, check }) => {
      const answer = await wire.op(`place.${input.kind}`, { ...input.params, folder: input.folder, chat: input.caller.chatId }, { check });
      // What was read goes nowhere once the yes is over.
      check();
      return answer;
    });
  }

  /** Single files of a project that lives there, into a new results folder here. */
  async bringFromPlace(input: { caller: Caller; computer: string; folder: string; paths: string[]; still: () => void; signal?: AbortSignal }): Promise<BringResult & { dir: string }> {
    if (!input.paths.length) throw new ComputerError('no_paths', 'Say which files to bring back in "paths".');
    return this.withPlace({ ...input, what: `Bring files here:\n${input.paths.join('\n')}` }, async (there) => {
      const { wire } = there;
      const check = (): void => { there.check(); input.still(); };
      const dir = this.newResults();
      const result: BringResult & { dir: string } = { saved: [], same: 0, conflicts: [], left: [], bytes: 0, backup: '', dir };
      for (const name of new Set(input.paths.map((item) => item.replace(/\\/g, '/').replace(/^(\.\/)+/, '')))) {
        const problem = pathProblem(name);
        if (problem) { result.left.push({ path: name, reason: problem }); continue; }
        check();
        try {
          const { data } = await wire.op('place.file', { do: 'get', args: { path: name }, folder: input.folder, chat: input.caller.chatId }, { check });
          check();
          const bytes = Buffer.from(String(data), 'base64');
          await fs.promises.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
          await fs.promises.writeFile(path.join(dir, name), bytes, { flag: 'wx' });
          result.saved.push(name);
          result.bytes += bytes.length;
        } catch (error) {
          // One that cannot come leaves the others alone.
          if (!(error instanceof ComputerError) || !['not_found', 'too_large', 'secret', 'outside'].includes(error.code)) throw error;
          result.left.push({ path: name, reason: error.message });
        }
      }
      return result;
    });
  }

  /** Steps in a folder there under one yes, which `check` asks again before each of them. */
  async withPlace<T>(input: { caller: Caller; computer: string; folder: string; what: string; signal?: AbortSignal }, work: (there: { wire: Wire; check: () => void }) => Promise<T>): Promise<T> {
    const { caller, folder } = input;
    if (caller.kind !== 'chat') throw new ComputerError('main_chat_only', PLACE_CHATS_ONLY);
    const { device } = this.placeOn(input.computer);
    const item = this.begin(caller.chatId, device.id, input.signal);
    try {
      const permit = await this.authorize(caller, device, {
        op: 'place', minutes: 0, title: this.chatTitle(caller, device), summary: `Work in ${folder} on ${device.name}.`, detail: input.what, facts: [...this.chatFacts(caller, device), ...this.trustFacts(device)],
      }, item);
      if (!permit) throw new ComputerError('not_approved', 'It was not approved, so nothing was read or changed there.');
      const stop = (): void => this.haltPlaces(device, caller.chatId);
      item.abort.signal.addEventListener('abort', stop, { once: true });
      try { return await work({ wire: this.placeOn(device.id).connection.requests.forComputer(), check: permit.check }); } finally { item.abort.signal.removeEventListener('abort', stop); }
    } finally { item.done(); }
  }

  /** What a chat should know about its folder, when it may work there already. Never asks the owner and never waits long. */
  async lookQuietly(caller: Caller, computer: string, folder: string): Promise<PlaceLook | null> {
    const device = this.devices.get(computer);
    const check = this.handedOver || !device || device.removedAt ? null : this.yes(caller, device);
    if (!check) return null;
    const look = await this.placeOn(computer).connection.requests.ask('place.look', { folder }, { timeoutMs: 5_000, check });
    check();
    return look;
  }

  /** For the owner's own pages: checks a folder, or shows the folders in one. */
  async checkPlace(computer: string, folder: string): Promise<PlaceLook> { return this.placeOn(computer).connection.requests.ask('place.look', { folder }, { timeoutMs: 15_000 }); }
  /** A new empty folder for a project. */
  async makePlace(computer: string, folder: string): Promise<string> {
    const { device, connection } = this.placeOn(computer);
    if (!device.descriptor.features?.includes('make/1')) throw new ComputerError('old_program', `${device.name} runs an older version of the Prometheus program. It updates itself when it is not busy. Try again in a few minutes.`);
    return String((await connection.requests.ask('place.make', { folder }, { timeoutMs: 15_000 })).folder);
  }
  async foldersOn(computer: string, folder: string): Promise<object> { return this.placeOn(computer).connection.requests.ask('place.folders', { folder }, { timeoutMs: 15_000 }); }

  /** What is kept there. Names and counts only, so it needs no approval. A computer that just fell asleep still counts as online, so this does not wait long. */
  async projectsOn(wanted: string): Promise<Array<{ id: string; label: string; usedAt: number; files: number }>> {
    const device = this.find(wanted);
    const connection = this.online(device.id);
    if (!connection || !device.descriptor.features?.includes('projects/1')) return [];
    const { projects } = await connection.requests.ask('project.list', {}, { timeoutMs: 4_000 });
    return (Array.isArray(projects) ? projects.slice(0, 200) : []).filter((item: any) => !isParcel(String(item?.id))).map((item: any) => ({ id: clip(item?.id, 80), label: this.projects[String(item?.id)]?.label || clip(item?.name, 120), usedAt: Number(item?.usedAt) || 0, files: Number(item?.files) || 0 }));
  }

  // ---- a port of that computer, opened here --------------------------------

  /** Under the chat's yes for commands there, which already reach everything on that computer's localhost. */
  async openPort(input: { caller: Caller; computer: string; port: number; purpose?: string; signal?: AbortSignal }): Promise<{ open: OpenPort; listening: boolean }> {
    const { caller, port } = input;
    if (caller.kind !== 'chat') throw new ComputerError('main_chat_only', 'Only a chat with the owner can open a port of another computer here.');
    if (!isPort(port)) throw new ComputerError('bad_port', 'Give the port number the server there listens on, for example 5173.');
    const device = this.find(input.computer);
    const usable = (): void => {
      if (device.removedAt) throw new ComputerError('removed', `${device.name} was removed.`);
      if (device.paused) throw new ComputerError('paused', `The owner paused ${device.name}. Nothing was opened.`);
    };
    const reach = (): Connection => {
      usable();
      const connection = this.online(device.id);
      if (!connection) throw new ComputerError('offline', `${device.name} is offline. Nothing was opened.`);
      return connection;
    };
    reach();
    if (!device.descriptor.features?.includes('ports/1')) throw new ComputerError('old_program', `${device.name} runs an older version of the Prometheus program. It updates itself when it is not busy. Try again in a few minutes.`);
    const item = this.begin(caller.chatId, device.id, input.signal);
    let permit: Permit | null;
    let listening: boolean;
    try {
      permit = await this.authorize(caller, device, {
        op: 'port', minutes: 0, title: this.chatTitle(caller, device), summary: clip(input.purpose, 300) || `Open a page or server that runs on ${device.name}.`, detail: `Port ${port} of ${device.name}, opened on this computer only`,
        facts: [...this.chatFacts(caller, device), ...this.trustFacts(device)],
      }, item);
      if (!permit) throw new ComputerError('not_approved', 'It was not approved, so nothing was opened.');
      ({ listening } = await reach().requests.ask('port.open', { port }, { timeoutMs: 20_000, check: permit.check }));
      permit.check();
    } finally { item.done(); }
    // Stopping the turn that opened it does not close it. The end of the chat's yes does.
    const allowed = this.yes(caller, device);
    const check = (): void => { this.stillMine(); if (!allowed) throw new ComputerError('ended', `This chat may no longer use ${device.name}.`); allowed(); if (item.ended()) throw new ComputerError('ended', `This chat stopped using ${device.name}.`); usable(); };
    const open = await this.ports.open({
      deviceId: device.id, chatId: caller.chatId, port, check,
      connect: async (socket) => {
        const connection = reach();
        const stream = pipeId();
        const pipe = connection.pipes.add(stream, socket);
        try { await connection.requests.ask('port.open', { port, stream }, { timeoutMs: 20_000, check }); } catch (error) { connection.pipes.drop(stream, true); throw error; }
        pipe.start();
      },
    });
    this.options.audit?.('computer_port_opened', { computer: device.name, id: device.id, chatId: caller.chatId, port, local: open.local });
    return { open, listening: listening === true };
  }

  openPorts(): OpenPort[] { return this.ports.list(); }

  /** By the id from the list, or by the port there or here. A chat closes its own; the owner's page any. */
  closePort(wanted: string, chatId?: string, computer?: string): OpenPort {
    const text = String(wanted || '').trim();
    const deviceId = computer ? this.find(computer, true).id : undefined;
    const mine = this.ports.list().filter((item) => (chatId === undefined || item.chatId === chatId) && (deviceId === undefined || item.deviceId === deviceId));
    // The port there is what a chat knows. The one here only counts when no port there fits.
    const found = [(item: OpenPort) => item.id === text, (item: OpenPort) => String(item.port) === text, (item: OpenPort) => String(item.local) === text]
      .map((fits) => mine.filter(fits)).find((fitting) => fitting.length) || [];
    const one = found.length === 1 ? found[0] : null;
    if (!one) throw new ComputerError(found.length ? 'ambiguous' : 'not_found', found.length ? 'That port is open for more than one computer. Name the computer too.' : 'No such port is open.');
    this.ports.close((item) => item.id === one.id);
    this.options.audit?.('computer_port_closed', { computer: this.deviceName(one.deviceId), id: one.deviceId, port: one.port });
    return one;
  }

  // ---- approved workflows --------------------------------------------------

  /** Asks the owner to let one schedule or agent work in one project on one computer until it is removed. */
  async approveWorkflow(input: { by: string; workflow: { kind: 'schedule' | 'agent'; id: string; label: string; digest: string; about: string; when?: string }; computer: string; project: ProjectRef; commands: string[]; minutes: number; signal?: AbortSignal }): Promise<Workflow | null> {
    const device = this.find(input.computer);
    const project = await this.projectFor(input.project);
    const { workflow } = input;
    const commands = input.commands.map((command) => command.replace(/\r\n/g, '\n').trim()).filter(Boolean).slice(0, 20);
    for (const command of commands) { const denied = deniedCommand(command); if (denied) throw new ComputerError('not_allowed', denied); }
    if (!workflow.digest) throw new ComputerError('not_found', 'That schedule or agent could not be read, so it cannot be approved.');
    if (!Number.isFinite(input.minutes) || input.minutes <= 0 || input.minutes > LIMITS.maxMinutes) throw new ComputerError('bad_limit', `max_minutes must be between 1 and ${LIMITS.maxMinutes}.`);
    const approved = await this.ask({
      type: 'workflow', chatId: input.by, title: `Let ${workflow.label} use ${device.name} on its own?`,
      note: workflow.when ? `${workflow.when}, until you turn it off` : 'Until you turn it off',
      summary: `Until you remove this, it can run in the project ${project.label} on ${device.name} without asking.`,
      detail: commands.length ? commands.join('\n') : 'Any command in that project folder',
      facts: [
        `Who: The ${workflow.kind} "${workflow.label}". ${clip(workflow.about, 20_000)}`,
        `Project: ${project.label}`,
        `Limit: ${duration(input.minutes * 60_000)} per run`, this.awayFact,
        commands.length ? 'Files: Before a command, the project is copied there. Files it names as results come back to a new folder under computer-jobs. It may not copy or fetch anything else.' : 'Files: It may also copy the project there, and fetch files from it to a new folder under computer-jobs.',
        `Ends if: Its instructions, the computer or the project change.${workflow.kind === 'schedule' ? ' Changing when it runs does not end it.' : ''}`,
        'Still asks: To publish, push, deploy or send. A script it runs could do more than its name says, so approve only work you trust.',
        ...this.trustFacts(device),
      ],
    }, input.signal);
    this.stillMine();
    if (!approved || this.devices.get(device.id)?.removedAt) return null;
    const { grant, replaced } = this.workflows.add({ kind: workflow.kind, callerId: workflow.id, callerLabel: clip(workflow.label, 120), callerDigest: workflow.digest, deviceId: device.id, deviceName: device.name, projectId: project.id, projectLabel: project.label, commands, maxMinutes: input.minutes });
    await Promise.all(replaced.map((id) => this.endWorkflow(id)));
    await this.save();
    this.options.audit?.('computer_workflow_approved', { ...grant, chatId: input.by });
    return grant;
  }

  private async endWorkflow(id: string): Promise<void> {
    this.endPending((item) => item.workflowId === id, 'Cancelled: the approval for this workflow was removed or replaced.');
    await Promise.all([...this.jobs.values()].filter((job) => job.workflowId === id && job.state !== 'finished').map((job) => this.cancel(job.id)));
  }

  /** Takes effect at once, also for work still waiting or copying, and stops what it is running. */
  async revokeWorkflow(id: string): Promise<Workflow> {
    this.stillMine();
    const grant = this.workflows.find(id);
    this.workflows.remove((item) => item.id === grant.id);
    await this.save();
    await this.endWorkflow(grant.id);
    this.options.audit?.('computer_workflow_removed', { id: grant.id, computer: grant.deviceName, caller: grant.callerLabel });
    return grant;
  }

  /**
   * Gets approval if it is needed, waits for a turn if asked to, brings the project
   * up to date, then sends the job. Resolves once it is on its way or will not run.
   */
  async submit(request: JobRequest): Promise<Job> {
    const device = this.find(request.computer);
    const caller: Caller = request.caller || { kind: 'chat', id: request.chatId, chatId: request.chatId, label: 'This chat' };
    const command = String(request.command || '').replace(/\r\n/g, '\n').trim();
    const denied = deniedCommand(command);
    if (denied) throw new ComputerError('not_allowed', denied);
    const most = device.descriptor.features?.includes('jobs/2') ? LIMITS.maxMinutes : 60;
    const minutes = request.maxMinutes ?? 10;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > most) throw new ComputerError('bad_limit', `max_minutes must be between 1 and ${most}.`);
    const light = request.light === true;
    if (request.interactive) {
      // What is typed later was never on an approval card, so only the chat the owner is in may do it.
      if (caller.kind !== 'chat') throw new ComputerError('main_chat_only', 'Only a chat with the owner can start a command that takes input.');
      if (!device.descriptor.features?.includes('input/1')) throw new ComputerError('old_program', `${device.name} runs an older version of the Prometheus program. It updates itself when it is not busy. Try again in a few minutes.`);
    }
    // A chat has the owner in it, and is stopped when it stays silent for longer than this.
    const waitMs = Math.min((caller.kind === 'chat' ? 30 : 240) * 60_000, Math.max(0, request.waitMs || 0));
    const free = (): Connection | null => { try { return this.ready(device, light); } catch (error) { if (waitMs > 0 && error instanceof ComputerError && error.code === 'busy') return null; throw error; } };
    free();
    if (request.project) this.needsProjects(device);
    if (request.place !== undefined) {
      if (caller.kind !== 'chat') throw new ComputerError('main_chat_only', PLACE_CHATS_ONLY);
      this.placeOn(device.id);
    }
    // From here on, taking the approval away reaches this job wherever it has got to.
    const item = this.begin(request.chatId, device.id, request.signal);
    try { return await this.prepareAndSend({ request, device, caller, command, minutes, light, waitMs, free }, item); } finally { item.done(); }
  }

  private async prepareAndSend({ request, device, caller, command, minutes, light, waitMs, free }: {
    request: JobRequest; device: Device; caller: Caller; command: string; minutes: number; light: boolean; waitMs: number; free: () => Connection | null;
  }, item: Pending): Promise<Job> {
    const { abort } = item;
    const project = request.project ? await this.projectFor(request.project) : null;
    const source = project ? await indexProject(project.root, project.cache, project) : null;
    const snapshot: Snapshot = !project && request.folder ? await captureSnapshot(request.folder, { paths: request.paths, executable: request.executable }) : { files: [], omitted: source?.omitted || [], data: new Map() };
    if (item.ended()) throw new ComputerError('ended', `This chat stopped using ${device.name}, so this was not run.`);
    free();
    const inputDigest = source ? indexDigest(source.index) : sha256(canonicalJson(snapshot.files));
    const fileCount = source ? source.index.size : snapshot.files.length;
    const totalBytes = source ? source.bytes : snapshot.files.reduce((sum, file) => sum + file.size, 0);
    const label = clip(project?.label || request.sourceLabel || '', 300);
    const maxRuntimeMs = Math.max(1_000, Math.round(minutes * 60_000));
    const job: Job = {
      id: crypto.randomUUID(), deviceId: device.id, deviceName: device.name, instanceId: device.descriptor.instanceId, chatId: request.chatId, command, purpose: clip(request.purpose, 300), source: label,
      digest: '', inputDigest, ranOn: structuredClone(device.descriptor), fileCount, totalBytes, omitted: snapshot.omitted.slice(0, 500), maxRuntimeMs, state: 'awaiting_approval', createdAt: Date.now(),
      light: light || undefined, awayMs: this.awayMs(device), interactive: request.interactive || undefined, project: project ? { id: project.id, label } : undefined, place: request.place, bring: project && request.bring?.length ? request.bring : undefined, caller: { kind: caller.kind, label: caller.label },
    };
    this.jobs.set(job.id, job);
    this.aborts.set(job.id, abort);
    await this.save();
    this.options.audit?.('computer_job_requested', { id: job.id, chatId: job.chatId, computer: device.name, command, files: fileCount, input: inputDigest, project: project?.id, by: caller.kind === 'chat' ? undefined : caller.label });

    const notRun = (reason: string): Job => { this.settle(job, { state: 'finished', notRun: reason }); return job; };
    try {
      const secrets = snapshot.omitted.filter((item) => item.reason === 'may hold secrets').length;
      const without = secrets ? `, leaves out ${secrets} that may hold secrets` : '';
      const sends = source ? `copies the project ${label} (${fileCount} files, ${megabytes(totalBytes)}${without}) to a folder kept on ${device.name}, sending only what changed,`
        : request.place !== undefined ? `runs in the folder ${request.place} on ${device.name}`
        : fileCount ? `sends ${fileCount} file${fileCount === 1 ? '' : 's'} (${megabytes(totalBytes)})${label ? ` from ${label}` : ''}${without},` : 'sends no files';
      const names = source ? [...source.index.keys()] : snapshot.files.map((file) => file.path);
      const [trust, where] = this.trustFacts(device);
      const given = await this.authorize(caller, device, {
        op: 'run', force: Boolean(project) && (request.onConflict === 'home' || request.allowDeletes === true), command, minutes: maxRuntimeMs / 60_000, project: job.project, title: usesChatApproval(caller) ? this.chatTitle(caller, device) : `Run this once on ${device.name}?`, summary: job.purpose || `Run commands on ${device.name}.`, detail: command,
        facts: [
          ...(usesChatApproval(caller) ? this.chatFacts(caller, device) : []), trust,
          `This command: ${sends[0].toUpperCase()}${sends.slice(1)} and stops after ${duration(maxRuntimeMs)}`, ...(usesChatApproval(caller) ? [] : [this.awayFact]), where, `Files fingerprint ${inputDigest.slice(0, 16)}`,
        ],
        files: names.length > SHOWN_FILES ? [...names.slice(0, SHOWN_FILES), `and ${names.length - SHOWN_FILES} more`] : names,
      }, item);
      if (!given) return notRun('It was not approved.');
      const permit: Permit = { ...given, check: () => { given.check(); request.still?.(); } };
      // Known from the first moment, so removing the workflow finds this job while it still waits.
      job.workflowId = permit.workflow?.grant.id;
      job.approvedAt = Date.now();

      let connection = free();
      const over = connection ? undefined : this.options.waiting?.(job.chatId, waitMs);
      try {
        for (const until = mono() + waitMs; !connection; connection = free()) {
          permit.check();
          if (mono() >= until) return notRun(`${device.name} stayed busy for the whole wait.`);
          job.state = 'waiting';
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      } finally { over?.(); }
      // Claims its place in the same step as the check above, so two jobs cannot both think it is free.
      permit.check();
      job.state = project ? 'copying' : 'sending';
      const { instanceId } = connection.device.descriptor;
      let revision = '';
      if (project && source) {
        const link = connection;
        const copy = await this.inTurn(device.id, project.id, async () => {
          permit.check();
          await sameRoot(project.pinned);
          permit.check();
          return copyToComputer(link.requests.forComputer(), { id: project.id, name: label, root: source.root, index: source.index }, {
            onConflict: request.onConflict, forJob: true, allowDeletes: request.allowDeletes, check: permit.check,
            progress: (sent, total) => { job.progress = `copied ${megabytes(sent)} of ${megabytes(total)}`; this.options.progress?.(job.chatId); },
          });
        });
        job.copy = copy;
        revision = copy.revision;
        job.ranDigest = revision;
        if (this.online(device.id) !== connection) return notRun(`The connection to ${device.name} dropped before the command was sent.`);
      }
      permit.check();
      const spec: JobSpec = {
        v: 1, jobId: job.id, deviceId: device.id, instanceId, sessionId: request.chatId, command, purpose: job.purpose, maxRuntimeMs, capabilities: ['files', 'terminal'], source: label,
        files: snapshot.files, omitted: job.omitted, project: project ? { id: project.id, revision } : undefined, folder: request.place, light: light || undefined, awayMs: job.awayMs, interactive: job.interactive ? true : undefined,
      };
      Object.assign(job, { state: 'sending', instanceId, digest: jobDigest(spec), progress: undefined });
      if (permit.workflow) this.workflows.used(permit.workflow, job.id, command);
      if (job.bring) this.permits.set(job.id, permit.check);
      this.live.set(job.id, { data: snapshot.data, seen: new SeenOutput(LIMITS.logBytes) });
      if (job.interactive) this.typing.set(job.id, permit.check);
      // On disk before it leaves, so a crash here is seen as "may have run".
      try { await this.save(); } catch (error) { return notRun(`The job could not be recorded, so it was not sent: ${error instanceof Error ? error.message : String(error)}`); }
      if (job.stopRequested) return notRun('Cancelled before it was sent.');
      try { permit.check(); } catch (error) { return notRun(error instanceof Error ? error.message : String(error)); }
      const grant: JobGrant = { v: 1, jobId: job.id, deviceId: device.id, instanceId, epoch: connection.device.epoch, connectionId: connection.id, digest: job.digest };
      if (!this.send(connection, { t: 'job', spec, grant, sig: sign(this.options.keys.privateKey, 'job', grant) })) this.lost(job);
      const accepted = setTimeout(() => { if (job.state === 'sending') connection!.ws.terminate(); }, 30_000);
      accepted.unref();
      return job;
    } catch (error) {
      if (!['awaiting_approval', 'waiting', 'copying'].includes(job.state)) throw error;
      return notRun(error instanceof Error ? error.message : String(error));
    } finally {
      this.aborts.delete(job.id);
    }
  }

  /** Waits until the job ends or its state becomes unknown, up to `ms`. */
  async wait(id: string, ms: number, signal?: AbortSignal): Promise<Job> {
    const job = this.jobs.get(id)!;
    const over = (): boolean => job.state === 'finished' || job.state === 'unknown';
    if (over() || ms <= 0 || signal?.aborted) return job;
    await new Promise<void>((resolve) => {
      const waiters = this.waiters.get(id) || new Set();
      this.waiters.set(id, waiters);
      const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', done); waiters.delete(check); if (!waiters.size) this.waiters.delete(id); resolve(); };
      const check = (): void => { if (over()) done(); };
      const timer = setTimeout(done, ms);
      waiters.add(check);
      signal?.addEventListener('abort', done, { once: true });
    });
    return job;
  }

  /** Types into a running job of this chat. Resolves once that computer has passed it on, with the place its output had reached before. */
  async sendInput(input: { caller: Caller; jobId: string; text: string; end?: boolean; signal?: AbortSignal }): Promise<{ job: Job; from: number }> {
    const { caller, text, end } = input;
    const job = this.job(input.jobId);
    if (!job) throw new ComputerError('not_found', 'No such job.');
    if (caller.kind !== 'chat' || job.chatId !== caller.id) throw new ComputerError('not_yours', 'Only the chat that started that job can type into it.');
    if (!job.interactive) throw new ComputerError('not_interactive', 'That job was not started to take input. Start it again with interactive true.');
    const denied = text.trim() ? deniedCommand(text) : '';
    if (denied) throw new ComputerError('not_allowed', denied);
    if (!text && !end) throw new ComputerError('no_input', 'Say what to type in "input", or set end_input.');
    const device = this.devices.get(job.deviceId)!;
    const item = this.begin(caller.chatId, device.id, input.signal);
    try {
      const allowed = this.typing.get(job.id) || ((): void => { throw new ComputerError('ended', 'The approval that job was started under is over, so nothing more can be typed into it. Stop it and start it again.'); });
      const connection = this.connections.get(device.id);
      const check = (): void => {
        if (item.abort.signal.aborted) throw item.abort.signal.reason;
        if (item.ended()) throw new ComputerError('ended', `This chat stopped using ${device.name}.`);
        if (job.state !== 'running') throw new ComputerError('not_running', job.state === 'disconnected' ? `${device.name} lost contact. Try again when it is back.` : 'That job is not running any more.');
        allowed();
        if (device.paused) throw new ComputerError('paused', `The owner paused ${device.name}.`);
      };
      check();
      if (!connection) throw new ComputerError('offline', `${device.name} is offline.`);
      const from = this.live.get(job.id)?.seen.end || 0;
      await connection.requests.ask('job.input', { jobId: job.id, text, end: end || undefined }, { timeoutMs: 20_000, check });
      this.options.audit?.('computer_job_input', { id: job.id, chatId: caller.chatId, computer: device.name, characters: text.length, end });
      return { job, from };
    } finally { item.done(); }
  }

  /** Waits until a job has printed something after `from` and is quiet again, or ended, or up to `ms`. */
  async settledOutput(id: string, from: number, ms: number): Promise<{ text: string; end: number }> {
    const over = Date.now() + ms;
    for (let last = from; ;) {
      const now = this.outputSince(id, from);
      if ((now.end > from && now.end === last) || Date.now() >= over || !['running', 'stopping'].includes(this.jobs.get(id)?.state || '')) return now;
      last = now.end;
      await new Promise((resolve) => setTimeout(resolve, Math.min(400, Math.max(1, over - Date.now()))));
    }
  }

  /** Waits until a new job runs and has printed something, ended, or `ms` are over. */
  async settledStart(id: string, ms: number): Promise<void> {
    const over = Date.now() + ms;
    while (Date.now() < over && this.jobs.get(id)?.state === 'sending') await new Promise((resolve) => setTimeout(resolve, 100));
    await this.settledOutput(id, 0, over - Date.now());
  }

  /** Asks for a stop. The job counts as stopped only when the computer confirms it. */
  async cancel(id: string): Promise<Job> {
    const job = this.job(id);
    if (!job) throw new ComputerError('not_found', 'No such job.');
    if (['awaiting_approval', 'waiting', 'copying'].includes(job.state)) { this.aborts.get(job.id)?.abort(new ComputerError('cancelled', 'Cancelled.')); return this.wait(job.id, 5_000); }
    // One that is only out of sight may still be running. It is told as soon as it is back.
    if (job.state === 'finished' || job.state === 'returning' || (job.state === 'unknown' && (job.receipt || job.clearedAt))) return job;
    job.stopRequested = true;
    const connection = this.connections.get(job.deviceId);
    if (connection && job.state !== 'disconnected' && job.state !== 'unknown') {
      job.state = 'stopping';
      this.send(connection, { t: 'cancel', jobId: job.id });
    }
    // Around a restart the other Home may be the one that can reach that computer, or that keeps the records.
    if (this.handedOver || this.inherited.has(job.id)) await this.leaveStop(job.id);
    await this.save().catch((error) => { if (!this.handedOver) throw error; });
    return job;
  }

  /** The owner has checked the other computer and accepts that the outcome will stay unknown. */
  async clear(id: string, chatId: string, signal?: AbortSignal): Promise<boolean> {
    const job = this.job(id);
    if (!job) throw new ComputerError('not_found', 'No such job.');
    if (job.state !== 'unknown' || job.clearedAt) throw new ComputerError('not_needed', 'That job is not blocking anything.');
    const approved = await this.ask({
      type: 'clear', chatId, title: `Use ${job.deviceName} again?`, note: `The last job may still be running. Check ${job.deviceName} first.`,
      summary: `It is not known how job ${job.id.slice(0, 8)} ended. Approve only after checking that computer.`,
      detail: job.command, facts: ['Last job: Parts of it may have run, and something it started may still be running.'],
    }, signal);
    if (!approved || job.state !== 'unknown') return job.state !== 'unknown';
    job.clearedAt = Date.now();
    await this.save();
    this.options.audit?.('computer_job_cleared', { id: job.id, chatId, computer: job.deviceName });
    return true;
  }

  /** Ends everything everywhere and gives the other computers a moment to confirm it. */
  async stopAll(): Promise<void> {
    const reason = 'Cancelled: using other computers was turned off.';
    this.over.abort(new ComputerError('ended', reason));
    this.joins.clear();
    // Computers still asking to join.
    const joined = new Set([...this.connections.values()].map((connection) => connection.ws));
    for (const ws of this.sockets) if (!joined.has(ws)) ws.terminate();
    this.endPending(() => true, reason);
    this.ports.close(() => true);
    for (const access of this.access.values()) clearTimeout(access.timer);
    this.access.clear();
    for (const device of this.devices.values()) this.dropTrust(device.id);
    // One that cannot be reached now is told when it comes back, and stops by itself when its lease runs out.
    for (const job of this.jobs.values()) if (job.state === 'unknown' && !job.receipt) { job.stopRequested = true; if (this.inherited.has(job.id)) await this.leaveStop(job.id); }
    const active = [...this.jobs.values()].filter((job) => !['finished', 'unknown'].includes(job.state));
    await Promise.all(active.map((job) => this.cancel(job.id)));
    await Promise.all(active.filter((job) => job.state !== 'disconnected').map((job) => this.wait(job.id, 15_000)));
    await this.save();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.stopWatch) clearInterval(this.stopWatch);
    this.over.abort(new ComputerError('ended', 'Cancelled: Prometheus is stopping.'));
    this.endPending(() => true, 'Cancelled: Prometheus is stopping.');
    this.ports.close(() => true);
    for (const connection of this.connections.values()) { connection.requests.close(); connection.pipes.closeAll(); }
    for (const ws of this.sockets) ws.terminate();
    for (const timer of this.graceTimers.values()) clearTimeout(timer);
    for (const access of this.access.values()) clearTimeout(access.timer);
    this.access.clear();
    // Results being written now are finished first, and so is every save they cause.
    for (let i = 0; i < 100 && this.finishing.size; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    for (let last: Promise<void> | null = null; last !== this.saving;) { last = this.saving; await last.catch(() => { /* reported to its caller */ }); }
    this.retired = true;
  }
}
