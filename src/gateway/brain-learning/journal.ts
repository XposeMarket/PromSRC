import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileAtomicSync } from '../state-file-quarantine';

export const DAY = 86400000;
// Identifies admissions made by this process. After a restart no earlier admission can receive its receipt.
export const BOOT = randomUUID();
// A foreign boot alone does not prove abandonment: during a warm handoff the
// previous gateway may still finish its admissions. Only a dead writer's are reclaimed.
function predecessorAlive(pid?: number) {
  if (!Number.isSafeInteger(pid) || pid! <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid!, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const lanes = ['memory', 'skills', 'workflow'] as const;
export type Lane = (typeof lanes)[number];
export type Mode = 'off' | 'observe' | 'approved';
export type Outcome = 'failed' | 'pending' | 'verified' | 'unknown';
export type Benefit =
  | 'mixed'
  | 'observed_success'
  | 'repeated_failure'
  | 'inconclusive'
  | 'no_opportunity'
  | 'superseded';
export function outcome(r: { status: string; id?: string; verified?: boolean }): Outcome {
  if (r.status === 'failed') return 'failed';
  if (!r.id) return 'unknown';
  if (r.status === 'pending') return 'pending';
  return r.status === 'executed' && r.verified === true ? 'verified' : 'unknown';
}
export function follow(results: Outcome[]): Benefit {
  if (!results.length) return 'no_opportunity';
  if (results.includes('verified') && results.includes('failed')) return 'mixed';
  if (results.some((x) => x === 'pending' || x === 'unknown')) return 'inconclusive';
  return results.includes('verified') ? 'observed_success' : 'repeated_failure';
}
export function screen(check: { source: boolean; target: boolean; authority: boolean; behavior: boolean | null }) {
  if (!check.source || !check.target || !check.authority) return 'hard_block';
  return check.behavior === true ? 'pass' : check.behavior === false ? 'regression' : 'inconclusive';
}
export interface Receipt {
  proposal?: string;
  offered: string[];
  read: string[];
  errors: string[];
  outcome: Outcome;
  recovered?: boolean;
  /** Tool names whose intended effect failed and was never retried successfully. */
  unresolved?: string[];
  partial?: boolean;
  routingUnknown?: boolean;
  model?: string;
  duration?: number;
  tools?: number;
}
export interface Admission {
  session: string;
  stamp: number;
  message: string;
  turn: string;
  task: string;
  origin: string;
}
export interface Episode {
  id: string;
  session: string;
  stamp: number;
  version: string;
  task: string;
  gen: string;
  at: number;
  purposes: Lane[];
  receipt?: Receipt;
  inspected?: boolean;
  boot?: string;
  pid?: number;
  labels?: Record<string, 'relevant' | 'irrelevant'>;
}
export interface Case {
  id: string;
  lane: Lane;
  key: string;
  sources: string[];
  gen: string;
  at: number;
  kind: string;
  target?: string;
  phase:
    | 'open'
    | 'declined'
    | 'snoozed'
    | 'blocked'
    | 'saved'
    | 'pending'
    | 'undone'
    | 'conflict'
    | 'uncertain'
    | 'resolved';
  until?: number;
  version?: string;
  effect?: string;
  observations?: Array<{ event: string; result: Outcome }>;
}
export interface Operation {
  id: string;
  caseId: string;
  before: string;
  after: string;
  at: number;
  action: 'apply' | 'undo';
  state: 'prepared' | 'committed' | 'verified' | 'conflict' | 'uncertain';
  target: string;
  artifact: string;
  item?: string;
  archive?: string;
  date?: string;
  family?: string;
  proof?: string;
  previous?: string[];
  matcher?: string[];
  dependencies?: string[];
}
export interface State {
  schema: 1;
  scope: string;
  gen: string;
  mode: Mode;
  enabled: Lane[];
  events: Episode[];
  cases: Case[];
  operations: Operation[];
  coldResult?: string;
  cursor: number;
  inspected: number;
  gaps: number;
  cold: number;
  rotation: number;
  deferred: number;
  lastReview: number;
  lastPrompt: number;
  dispatch?: { at: number; gen: string; state: 'reserved' | 'invalid' | 'complete' | 'uncertain' };
}
// Small, installation-private index. No prompts, output text, candidate bodies, secrets or authority tokens.
// Writes are synchronous inside one gateway and never span a model call, index refresh, or remote action.
export class Journal {
  readonly file: string;
  readonly scope: string;
  constructor(
    root: string,
    owner: string,
    readonly clock: () => number = Date.now,
  ) {
    if (!owner) throw Error('Missing owner');
    this.scope = digest([path.resolve(root), owner]);
    this.file = path.join(root, 'brain-learning-v1', this.scope + '.json');
  }
  fingerprint(value: unknown) {
    return digest([this.scope, value]);
  }
  private load(): State {
    if (!fs.existsSync(this.file))
      return {
        schema: 1,
        scope: this.scope,
        gen: this.fingerprint('initial'),
        mode: 'off',
        enabled: [],
        events: [],
        cases: [],
        operations: [],
        cursor: 0,
        inspected: 0,
        gaps: 0,
        cold: 0,
        rotation: 0,
        deferred: 0,
        lastReview: 0,
        lastPrompt: 0,
      };
    if (!fs.lstatSync(path.dirname(this.file)).isDirectory()) throw Error('Unsafe journal path');
    const stat = fs.lstatSync(this.file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw Error('Invalid learning store');
    const s: State = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (
      s.schema !== 1 ||
      s.scope !== this.scope ||
      !['off', 'observe', 'approved'].includes(s.mode) ||
      !Array.isArray(s.operations) ||
      !Array.isArray(s.events) ||
      !Array.isArray(s.cases)
    )
      throw Error('Invalid learning store');
    return s;
  }
  private sweep(s: State) {
    const cutoff = this.clock() - 30 * DAY;
    s.events = s.events.filter((e) => e.at > cutoff && e.purposes?.length);
    const live = new Set(s.events.map((e) => e.id));
    s.cases = s.cases.filter(
      (c) =>
        c.at > cutoff &&
        c.sources.every((id) => live.has(id)) &&
        !s.operations.find((op) => op.id === c.effect)?.dependencies?.some((id) => !live.has(id)),
    );
    for (const c of s.cases) if (c.observations) c.observations = c.observations.filter((o) => live.has(o.event));
    const retained = new Set(s.cases.map((c) => c.id));
    s.operations = s.operations.filter(
      (o) => retained.has(o.caseId) || o.state === 'prepared' || o.state === 'committed',
    );
    for (const op of s.operations)
      if (!retained.has(op.caseId)) {
        delete op.previous;
        delete op.matcher;
        delete op.dependencies;
      }
  }
  view() {
    const s = this.load();
    this.sweep(s);
    return s;
  }
  transact<T>(fn: (s: State) => T): T {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink()) throw Error('Unsafe journal path');
    const lock = this.file + '.lock';
    // Never steal a live process's lock. A dead local writer left a complete pre- or post-rename file.
    if (fs.existsSync(lock)) {
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0)
        try {
          process.kill(pid, 0);
        } catch (e: any) {
          if (e.code === 'ESRCH') fs.unlinkSync(lock);
        }
    }
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    try {
      const prior = fs.existsSync(this.file) ? fs.readFileSync(this.file, 'utf8') : undefined;
      const s = this.view(),
        result = fn(s);
      const data = JSON.stringify(s);
      if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw Error('Learning capacity exceeded');
      if (data !== prior) writeFileAtomicSync(this.file, data);
      return result;
    } finally {
      fs.unlinkSync(lock);
    }
  }
  configure(mode: Mode, enabled: Lane[], expected?: string) {
    if (
      !['off', 'observe', 'approved'].includes(mode) ||
      !Array.isArray(enabled) ||
      enabled.some((l) => !lanes.includes(l))
    )
      throw Error('Invalid mode');
    this.transact((s) => {
      if (expected !== undefined && s.gen !== expected) throw Error('Stale settings');
      s.mode = mode;
      s.enabled = mode === 'off' ? [] : [...new Set(enabled)];
      s.gen = randomUUID();
      // A lane added later never acquires prior evidence. Disabling drops
      // that purpose, including its labels, derived text and undo links.
      s.events = s.events.filter((e) => e.receipt);
      for (const e of s.events) {
        e.purposes = e.purposes.filter((l) => s.enabled.includes(l));
        if (!e.purposes.includes('skills')) {
          delete e.labels;
          e.receipt!.read = [];
          e.receipt!.offered = [];
          e.receipt!.routingUnknown = true;
        }
        if (!e.purposes.includes('workflow')) delete e.receipt!.proposal;
        if (!e.purposes.some((l) => l !== 'memory')) {
          e.receipt!.errors = [];
          delete e.receipt!.recovered;
          delete e.receipt!.unresolved;
        }
      }
      s.cases = s.cases.filter(
        (c) => s.enabled.includes(c.lane) && c.phase !== 'open' && c.phase !== 'blocked' && c.phase !== 'snoozed',
      );
      this.sweep(s);
      if (mode === 'off') {
        s.events = [];
        s.cases = [];
        s.inspected = s.cold = s.gaps = s.deferred = s.cursor = s.lastReview = 0;
        delete s.coldResult;
        this.sweep(s);
      }
      for (const c of s.cases) c.gen = s.gen;
      for (const e of s.events) {
        e.gen = s.gen;
        e.inspected = false;
      }
    });
  }
  /**
   * Admissions from an earlier process have no terminal receipt and never will.
   * Record them as unknown, count each as a gap and make them evictable so they
   * stop holding capacity. The transaction also persists retention expiry.
   */
  reconcile(boot: string = BOOT) {
    if (!fs.existsSync(this.file)) return 0;
    return this.transact((s) => {
      let abandoned = 0;
      for (const e of s.events)
        if (!e.receipt && e.boot !== boot && !predecessorAlive(e.pid)) {
          e.receipt = { offered: [], read: [], errors: [], outcome: 'unknown', partial: true, routingUnknown: true };
          e.inspected = true;
          s.gaps++;
          abandoned++;
        }
      return abandoned;
    });
  }
  /** Applies reconcile and on-disk expiry to every scope in this store, including inactive ones. */
  static maintain(root: string, clock: () => number = Date.now, boot: string = BOOT) {
    const dir = path.join(root, 'brain-learning-v1');
    let names: string[] = [];
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) return;
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const j: Journal = Object.create(Journal.prototype);
      Object.assign(j, { file: path.join(dir, name), scope: name.slice(0, -5), clock });
      try {
        j.reconcile(boot);
      } catch {
        /* Locked or invalid store: retry on the next maintenance tick. */
      }
    }
  }
  revoke(session: string) {
    if (!fs.existsSync(this.file)) return;
    this.transact((s) => {
      s.events = s.events.filter((e) => e.session !== session);
      this.sweep(s);
    });
  }
  admit(input: Admission): string | undefined {
    if (
      input.origin !== 'owner' ||
      !input.task ||
      !input.turn ||
      !input.session ||
      input.session.length > 256 ||
      !input.message.trim() ||
      input.message.length > 32000 ||
      this.view().mode === 'off'
    )
      return;
    return this.transact((s) => {
      const task = this.fingerprint([input.session, input.task]);
      if (s.mode === 'off' || !s.enabled.length || s.events.some((e) => e.task === task)) return;
      if (s.events.length >= 384) {
        const pinned = new Set(
          s.cases.flatMap((c) => [
            ...c.sources,
            ...(s.operations.find((op) => op.id === c.effect)?.dependencies || []),
            ...(c.observations || []).map((o) => o.event),
          ]),
        );
        const evict = s.events.findIndex((e) => e.inspected && !pinned.has(e.id));
        if (evict < 0) {
          s.gaps++;
          return;
        }
        s.events.splice(evict, 1);
        s.gaps++;
      }
      const id = this.fingerprint([input.turn, task, s.gen]);
      s.events.push({
        id,
        purposes: [...s.enabled],
        session: input.session,
        stamp: input.stamp,
        task,
        version: this.fingerprint(input.message),
        at: this.clock(),
        gen: s.gen,
        boot: BOOT,
        pid: process.pid,
      });
      return id;
    });
  }
  finish(id: string, receipt: Receipt) {
    this.transact((s) => {
      const row = s.events.find((e) => e.id === id);
      if (!row || row.receipt || row.gen !== s.gen || s.mode === 'off') return;
      const ids = (items: string[]) => [...new Set(items.filter((x) => /^[\w.-]{1,80}$/.test(x)))].slice(0, 10);
      if (!row.purposes.includes('skills')) receipt = { ...receipt, offered: [], read: [], routingUnknown: true };
      if (!row.purposes.includes('workflow')) receipt = { ...receipt, proposal: undefined };
      if (!row.purposes.some((l) => l !== 'memory')) receipt = { ...receipt, errors: [], unresolved: [], recovered: false };
      row.receipt = {
        offered: ids(receipt.offered),
        read: ids(receipt.read),
        errors: ids(receipt.errors),
        unresolved: receipt.unresolved ? ids(receipt.unresolved) : undefined,
        outcome: receipt.outcome,
        recovered: !!receipt.recovered && !(receipt.unresolved || []).length,
        routingUnknown: !!receipt.routingUnknown,
        partial:
          !!receipt.partial ||
          [receipt.offered, receipt.read, receipt.errors, receipt.unresolved || []].some((x) => new Set(x).size > ids(x).length),
        proposal: /^prop_\d{13}_[0-9a-f]{6}$/.test(receipt.proposal || '') ? receipt.proposal : undefined,
        duration: receipt.duration,
        tools: receipt.tools,
        model: receipt.model ? this.fingerprint(receipt.model) : undefined,
      };
      if (row.receipt.partial) s.gaps++;
    });
  }
}
