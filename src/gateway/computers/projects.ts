/**
 * Project folders on the computer that runs jobs. Each one is a full working
 * folder that stays between jobs, so installed packages and build caches stay too.
 *
 *   <projects>/<id>/files   the project; jobs run here
 *   <projects>/<id>/state   what was last agreed with Home, hashes, received blocks
 *   <projects>/<id>/trash   files a copy replaced or removed, by date
 *
 * Every change names the content it expects to replace. A copy is put together and
 * checked beside the project, written down, and only then moved in. If the
 * program or the computer stops halfway, the next use finishes it first.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { readJson, replaceFile, writeJson } from './json-file';
import { HashCache, blockSize, blocksOf, indexDigest, readEntry, readIndex, writeIndex, type Entry, type Index } from './project-index';
import { ComputerError, blockTag, sha256 } from './protocol';
import { BLOCK_BYTES, installNew, protectedPath, readFull, safeTarget, takeAside } from './safe-files';
import { SKIP_DIRS, pathProblem, walk } from './snapshot';

const TRASH_DAYS = 14;
const SPARE_BYTES = 2 * 1024 ** 3;
const LISTED = 500;
/** A copy that heard nothing for this long is over. It can be started again, and what arrived is kept. */
const QUIET_MS = 10 * 60_000;

type Info = { v: 1; id: string; name: string; createdAt: number; usedAt: number };
/** `from` is the old spelling of a file that only changed upper and lower case. */
type Write = Entry & { path: string; expect: string | null; from?: string };
type Changes = { writes: Write[]; deletes: Array<{ path: string; expect: string }>; forget: string[]; adopt: Array<Entry & { path: string }> };
type Journal = Changes & { v: 1; trash: string };
type Transfer = Omit<Changes, 'adopt'> & { id: string; adopt: Index;
  /** By the tag its data carries, so data for one copy can never land in another. */
  need: Map<string, { hash: string; size: number; got: number; parts: Buffer[] }>; local: Map<string, { path: string; at: number; size: number }>; queue: Promise<void>;
  /** When data last came in for it. */
  at: number };
type Project = { id: string; dir: string; files: string; info: Info; base: Index; cache: HashCache; transfer: Transfer | null;
  /** Room the files of its current copy will take. Counts while that copy is under way. */
  claimed: number;
  /** Received, and not on the disk yet. */
  writing: number;
  /** Its files are being put together now. */
  placing: boolean };
export type Stamp = Map<string, string>;
export type ProjectChanges = { changed: Array<{ path: string; size: number; kind: 'added' | 'modified' }>; deleted: string[]; more: number };

/** A project that moves, packed. Never one of the owner's copies. */
export const isParcel = (id: string): boolean => /^moving-[a-f0-9]{16,40}$/.test(id);
export const isProjectId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,70}$/.test(value);
const names = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.map((name) => { const problem = pathProblem(name); if (problem) throw new ComputerError('unsafe_path', `"${String(name).slice(0, 200)}" ${problem}.`); return name as string; });
};

export class ProjectStore {
  private readonly open = new Map<string, Project>();
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(private readonly dir: string, private readonly inUse: (id: string, by?: 'any') => boolean = () => false) {}

  /** One change at a time per project. */
  private turn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(id) || Promise.resolve()).catch(() => { /* reported to its caller */ }).then(work);
    this.turns.set(id, next);
    return next;
  }

  private async load(id: unknown, create?: string): Promise<Project> {
    if (!isProjectId(id)) throw new ComputerError('bad_project', 'The project id is invalid.');
    const dir = path.join(this.dir, id);
    const ready = this.open.get(id);
    if (ready) { await this.genuine(dir, ready.files); return ready; }
    let info = await readJson<Info>(path.join(dir, 'state', 'project.json'));
    if (!info) {
      if (create === undefined) throw new ComputerError('no_project', 'This project has not been copied to that computer yet.');
      if (await fs.promises.lstat(dir).catch(() => null)) throw new ComputerError('bad_project', `"${dir}" already exists and was not made by Prometheus.`);
      info = { v: 1, id, name: create.slice(0, 120), createdAt: Date.now(), usedAt: Date.now() };
      await fs.promises.mkdir(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
      await writeJson(path.join(dir, 'state', 'project.json'), info);
    }
    const files = await fs.promises.realpath(path.join(dir, 'files'));
    await this.genuine(dir, files);
    const base = readIndex((await readJson<unknown[]>(path.join(dir, 'state', 'base.json'))) || []);
    const project: Project = { id, dir, files, info, base, cache: new HashCache(path.join(dir, 'state', 'hashes.json')), transfer: null, claimed: 0, writing: 0, placing: false };
    const unfinished = await readJson<Journal>(this.journal(project));
    if (unfinished) await this.apply(project, unfinished);
    this.open.set(id, project);
    return project;
  }

  private journal(project: Project): string { return path.join(project.dir, 'state', 'commit.json'); }

  /** Still the folders this program made, and not links to somewhere else. */
  private async genuine(dir: string, files: string): Promise<void> {
    for (const at of [dir, path.join(dir, 'files'), path.join(dir, 'state')]) {
      if (!(await fs.promises.lstat(at).catch(() => null))?.isDirectory()) throw new ComputerError('link', 'The project folder on that computer was moved or replaced by a link.');
    }
    if (files !== path.join(await fs.promises.realpath(dir), 'files')) throw new ComputerError('link', 'The project folder on that computer was moved or replaced by a link.');
  }

  /** The project's files as they really are now, whatever was last agreed. */
  private async revision(project: Project): Promise<string> {
    const now: Index = new Map();
    for (const [name, agreed] of project.base) {
      const entry = await project.cache.entry(project.files, name);
      now.set(name, entry ? { ...entry, exec: process.platform === 'win32' ? agreed.exec : entry.exec } : { size: 0, sha256: 'missing', exec: false });
    }
    return indexDigest(now);
  }

  /** The folder a job runs in. Waits for a copy that is being put in place, then checks the job was made for this copy. */
  enter(id: string, revision: string): Promise<string> {
    return this.turn(id, async () => {
      const project = await this.load(id);
      if (await this.revision(project) !== revision) throw new ComputerError('stale', 'The project there changed after this job was made. Try again.');
      project.info.usedAt = Date.now();
      await writeJson(path.join(project.dir, 'state', 'project.json'), project.info);
      return project.files;
    });
  }

  async list(): Promise<Array<{ id: string; name: string; usedAt: number; files: number; revision: string }>> {
    const found = [];
    for (const id of await fs.promises.readdir(this.dir).catch(() => [] as string[])) {
      if (!isProjectId(id)) continue;
      const project = await this.load(id).catch(() => null);
      if (project) found.push({ id, name: project.info.name, usedAt: project.info.usedAt, files: project.base.size, revision: indexDigest(project.base) });
    }
    return found;
  }

  /** The folder of a package on its way to or from here. `empty` starts a new one. Only for ids made for that. */
  parcel(id: string, empty = false): Promise<string> {
    return this.turn(id, async () => {
      if (!isParcel(id)) throw new ComputerError('bad_project', 'That is not a package of a move.');
      const project = await this.load(id, empty ? 'A project on its way' : undefined);
      if (!empty) return project.files;
      for (const name of await fs.promises.readdir(project.files)) await fs.promises.rm(path.join(project.files, name), { recursive: true, force: true });
      project.base.clear();
      await this.saveBase(project);
      return project.files;
    });
  }

  /** What was last agreed, and what these files are now. */
  look(params: any): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id, String(params.name || params.id));
      const changed: Index = new Map();
      const gone: string[] = [];
      const all = new Set([...project.base.keys(), ...names(params.names)]);
      for (const name of all) {
        const entry = await project.cache.entry(project.files, name);
        const agreed = project.base.get(name);
        if (!entry) gone.push(name);
        else if (agreed?.sha256 !== entry.sha256 || agreed.exec !== entry.exec) changed.set(name, entry);
      }
      await project.cache.save(all);
      // Only what differs from the agreed copy, so a big unchanged project is one list and not two.
      return { base: writeIndex(project.base), changed: writeIndex(changed), gone, revision: await this.revision(project), freeBytes: await this.free() };
    });
  }

  private async free(): Promise<number> {
    const stat = await fs.promises.statfs(await fs.promises.realpath(this.dir));
    return stat.bavail * stat.bsize;
  }

  /** What copies of other projects still need: data on its way, and files made from it. */
  private promised(except: Project): number {
    // Its space is given away here, so it is really over, whatever a clock says later.
    for (const project of this.open.values()) if (project.transfer && !project.placing && !this.moving(project)) this.release(project);
    return [...this.open.values()].filter((project) => project !== except).reduce((sum, project) => sum + project.writing
      + (project.placing || this.moving(project) ? project.claimed + [...project.transfer?.need.values() || []].reduce((more, item) => more + item.size, 0) : 0), 0);
  }

  private moving(project: Project): boolean { return project.transfer !== null && performance.now() - project.transfer.at < QUIET_MS; }

  private async expectNow(project: Project, name: string, expect: string | null): Promise<void> {
    await safeTarget(project.files, name);
    const now = (await project.cache.entry(project.files, name))?.sha256 ?? null;
    if (now !== expect) throw new ComputerError('changed', `"${name}" changed on that computer while files were being copied. Nothing was replaced; try again.`);
  }

  /** Checks a planned change and says which blocks have to be sent. Nothing in the project changes yet. */
  prepare(params: any, alive: () => void = () => {}): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      if (this.inUse(project.id)) throw new ComputerError('busy', 'A heavy job is running in this project, so its files are not changed now.');
      const planned = readIndex(params.writes);
      const rows = new Map<string, any>(params.writes.map((row: any) => [row.path, row]));
      const writes: Write[] = [...planned].map(([name, entry]) => {
        const { expect, from } = rows.get(name);
        return { path: name, ...entry, expect: typeof expect === 'string' ? expect : null, ...(typeof from === 'string' ? { from: names([from])[0] } : {}) };
      });
      const deletes = names((params.deletes || []).map((row: any) => row?.path)).map((name, i) => ({ path: name, expect: String(params.deletes[i].expect) }));
      const adopt = readIndex(params.adopt || []);
      for (const item of writes) await this.expectNow(project, item.from ?? item.path, item.expect);
      for (const item of deletes) await this.expectNow(project, item.path, item.expect);
      for (const [name, entry] of adopt) await this.expectNow(project, name, entry.sha256);

      const total = writes.reduce((sum, item) => sum + item.size, 0);
      const local: Transfer['local'] = new Map();
      for (const name of project.base.keys()) {
        const entry = await project.cache.entry(project.files, name);
        if (entry) blocksOf(entry).forEach((hash, at) => local.set(hash, { path: name, at, size: blockSize(entry, at) }));
      }
      const id = crypto.randomUUID();
      const need: Transfer['need'] = new Map();
      const wanted = new Set<string>();
      let sending = 0;
      for (const item of writes) {
        for (const [at, hash] of blocksOf(item).entries()) {
          if (local.has(hash) || wanted.has(hash)) continue;
          const size = blockSize(item, at);
          // Left from a copy that was cut off.
          const held = await fs.promises.stat(this.block(project, hash)).catch(() => null);
          if (held?.size === size) continue;
          wanted.add(hash);
          need.set(blockTag(id, hash), { hash, size, got: 0, parts: [] });
          sending += size;
        }
      }
      await fs.promises.mkdir(path.join(project.dir, 'state', 'blocks'), { recursive: true });
      const free = await this.free();
      // No waiting from here to the claim below, so two copies cannot both count on the same space.
      // What arrives is kept until the files made from it are complete, so both take space for a moment.
      if (total + sending + this.promised(project) + SPARE_BYTES > free) throw new ComputerError('no_space', `That computer does not have enough free space: this copy needs ${((total + sending) / 1024 ** 3).toFixed(1)} GB for a moment, plus 2 GB spare and what other copies need.`);
      // The connection that asked may be gone by now. Its data will never come.
      alive();
      project.transfer = { id, writes, deletes, forget: names(params.forget), adopt, need, local, queue: Promise.resolve(), at: performance.now() };
      project.claimed = total;
      return { transfer: id, need: [...wanted], sending, total };
    });
  }

  private block(project: Project, hash: string): string { return path.join(project.dir, 'state', 'blocks', hash); }

  /** True when a transfer was waiting for this data. */
  receive(frame: Buffer): boolean {
    const tag = frame.subarray(0, 32).toString('hex');
    for (const project of this.open.values()) {
      const transfer = project.transfer;
      const want = transfer?.need.get(tag);
      if (!transfer || !want) continue;
      // Its space may be promised to another copy by now, so it has to ask again. What arrived is kept.
      if (!this.moving(project)) { this.release(project); return false; }
      transfer.at = performance.now();
      const chunk = Buffer.from(frame.subarray(32));
      want.got += chunk.length;
      if (!chunk.length || want.got > want.size) { this.release(project); throw new ComputerError('unexpected_data', 'Received more file data than declared.'); }
      want.parts.push(chunk);
      if (want.got < want.size) return true;
      const data = Buffer.concat(want.parts);
      const { hash } = want;
      transfer.need.delete(tag);
      if (sha256(data) !== hash) { this.release(project); throw new ComputerError('hash_mismatch', 'File data arrived altered.'); }
      const file = this.block(project, hash);
      project.writing += data.length;
      transfer.queue = transfer.queue.then(async () => {
        await fs.promises.writeFile(`${file}.part`, data);
        await replaceFile(`${file}.part`, file);
      }).finally(() => { project.writing -= data.length; });
      transfer.queue.catch(() => { /* reported by commit */ });
      return true;
    }
    return false;
  }

  get receiving(): boolean { return [...this.open.values()].some((project) => project.placing || this.moving(project)); }

  private release(project: Project): void { project.transfer = null; if (!project.placing) project.claimed = 0; }

  /** Home gave up on this copy. Blocks that arrived stay for the next try. */
  drop(params: any): object {
    const project = [...this.open.values()].find((item) => item.id === params?.id);
    if (project?.transfer && project.transfer.id === params.transfer) this.release(project);
    return {};
  }

  /** The connection that carried them is gone. Blocks that arrived stay on disk for the next try. */
  abandon(): void { for (const project of this.open.values()) if (project.transfer) this.release(project); }

  /** Writes received data to disk before more is accepted, so memory stays small. */
  async settle(): Promise<void> { await Promise.all([...this.open.values()].map((project) => project.transfer?.queue.catch(() => { /* reported by commit */ }))); }

  commit(params: any, alive: () => void = () => {}): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      alive();
      if (project.transfer && !this.moving(project)) this.release(project);
      const transfer = project.transfer;
      if (!transfer || transfer.id !== params.transfer) throw new ComputerError('stale', 'That copy is no longer in progress. Start it again.');
      // From here to the end its space stays its own, however slow the disk is.
      project.placing = true;
      try {
        await transfer.queue;
        if (project.transfer !== transfer) throw new ComputerError('stale', 'That copy was ended meanwhile. Start it again.');
        if (transfer.need.size) throw new ComputerError('incomplete', `${transfer.need.size} parts did not arrive. Start the copy again; what arrived is kept.`);
        if (this.inUse(project.id)) throw new ComputerError('busy', 'A heavy job started in this project, so its files were not changed.');
        project.transfer = null;
        return await this.putInPlace(project, transfer, alive);
      } finally {
        project.placing = false;
        if (project.transfer) project.transfer.at = performance.now(); else project.claimed = 0;
      }
    });
  }

  private async putInPlace(project: Project, transfer: Transfer, alive: () => void): Promise<object> {
    // Everything is put together and checked first. Only then does anything in the project move.
    const staged = path.join(project.dir, 'state', 'staged');
    await fs.promises.rm(staged, { recursive: true, force: true });
    await fs.promises.mkdir(staged, { recursive: true });
    for (const [i, item] of transfer.writes.entries()) await this.assemble(project, transfer, item, path.join(staged, String(i)));
    for (const item of transfer.writes) await this.expectNow(project, item.from ?? item.path, item.expect);
    for (const item of transfer.deletes) await this.expectNow(project, item.path, item.expect);
    const journal: Journal = {
      v: 1, trash: path.join(project.dir, 'trash', new Date().toISOString().replace(/[:.]/g, '-')),
      writes: transfer.writes, deletes: transfer.deletes, forget: transfer.forget, adopt: writeIndex(transfer.adopt),
    };
    // From the moment this is in place the copy is finished, whatever happens to the connection. Before that, nothing is.
    await writeJson(this.journal(project), journal, alive);
    let left: string[];
    // If this fails halfway, the project is read again from disk and finished before anything else uses it.
    try { left = await this.apply(project, journal); } catch (error) { this.open.delete(project.id); throw error; }
    await this.pruneTrash(project);
    return { revision: await this.revision(project), written: transfer.writes.length, deleted: transfer.deletes.length, files: project.base.size, left };
  }

  /**
   * Moves a prepared copy in. Safe to repeat from any point. A file that changed
   * since it was checked is left alone and named, never replaced.
   */
  private async apply(project: Project, journal: Journal): Promise<string[]> {
    const staged = path.join(project.dir, 'state', 'staged');
    const left: string[] = [];
    const kept = (name: string): string => path.join(journal.trash, ...name.split('/'));
    for (const [i, item] of journal.writes.entries()) {
      const from = path.join(staged, String(i));
      const ready = await fs.promises.lstat(from).catch(() => null);
      const target = await safeTarget(project.files, item.path);
      let mine: boolean;
      // Dealt with before an interruption. What is there now tells how: Home's file, or one that was left alone.
      if (!ready) mine = (await project.cache.entry(project.files, item.path))?.sha256 === item.sha256;
      else {
        mine = true;
        const old = await safeTarget(project.files, item.from ?? item.path);
        const was = item.expect === null ? null : await takeAside(old, kept(item.from ?? item.path));
        if (was && was.sha256 !== item.expect) { await installNew(was.kept, was.sha256 === item.sha256 ? target : old); mine = was.sha256 === item.sha256; }
        else if (item.expect !== null && !was) mine = false; // deleted since it was checked
        else if (!await installNew(from, target)) mine = (await project.cache.entry(project.files, item.path))?.sha256 === item.sha256;
        await fs.promises.rm(from, { force: true });
      }
      // Left as it was found, and still compared with what both sides last agreed on.
      if (!mine) { left.push(item.path); continue; }
      if (item.from !== undefined) project.base.delete(item.from);
      project.base.set(item.path, this.entryOf(item));
    }
    for (const item of journal.deletes) {
      const target = await safeTarget(project.files, item.path);
      const was = await takeAside(target, kept(item.path));
      if (was && was.sha256 !== item.expect) { await installNew(was.kept, target); left.push(item.path); } else project.base.delete(item.path);
    }
    for (const name of journal.forget) project.base.delete(name);
    for (const { path: name, ...entry } of journal.adopt) project.base.set(name, entry);
    await project.cache.save({ has: (name) => project.base.has(name) });
    await this.saveBase(project);
    await fs.promises.rm(this.journal(project), { force: true });
    await fs.promises.rm(path.join(project.dir, 'state', 'blocks'), { recursive: true, force: true });
    await fs.promises.rm(staged, { recursive: true, force: true });
    return left;
  }

  private entryOf({ size, sha256: hash, exec, blocks }: Entry): Entry { return { size, sha256: hash, exec, ...(blocks ? { blocks } : {}) }; }
  private saveBase(project: Project): Promise<void> { return writeJson(path.join(project.dir, 'state', 'base.json'), writeIndex(project.base)); }

  private async assemble(project: Project, transfer: Transfer, item: Write, target: string): Promise<void> {
    const whole = crypto.createHash('sha256');
    const out = await fs.promises.open(target, 'wx', item.exec ? 0o755 : 0o644);
    try {
      for (const [at, hash] of blocksOf(item).entries()) {
        const size = blockSize(item, at);
        const own = transfer.local.get(hash);
        const source = await fs.promises.open(own ? await safeTarget(project.files, own.path) : this.block(project, hash), 'r');
        let data: Buffer;
        try { data = await readFull(source, Buffer.allocUnsafe(size), own ? own.at * BLOCK_BYTES : 0); } finally { await source.close(); }
        if (sha256(data) !== hash) throw new ComputerError('changed', `"${item.path}" could not be put together because a file changed meanwhile. Try again.`);
        whole.update(data);
        await out.write(data);
      }
      if (whole.digest('hex') !== item.sha256) throw new ComputerError('hash_mismatch', `"${item.path}" arrived altered.`);
      await out.sync();
    } finally { await out.close(); }
    if (process.platform !== 'win32') await fs.promises.chmod(target, item.exec ? 0o755 : 0o644);
  }

  private async pruneTrash(project: Project): Promise<void> {
    const dir = path.join(project.dir, 'trash');
    for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) {
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > TRASH_DAYS * 86_400_000) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
    }
  }

  // ---- bringing files back -------------------------------------------------

  /** Lists files under the given paths, with hashes. A path may be a file or a folder. */
  describe(params: any): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      const found: Index = new Map();
      const left: Array<{ path: string; reason: string }> = [];
      const add = async (name: string): Promise<void> => {
        const blocked = protectedPath(name);
        if (blocked) { left.push({ path: name, reason: blocked }); return; }
        const problem = pathProblem(name);
        if (problem) { left.push({ path: name, reason: problem }); return; }
        if (found.size >= 5_000) throw new ComputerError('too_many_files', 'That is more than 5000 files. Name a smaller folder.');
        const entry = await project.cache.entry(project.files, name);
        if (entry) found.set(name, entry); else left.push({ path: name, reason: 'not a regular file' });
      };
      for (const wanted of names(params.paths)) {
        const target = await safeTargetOrFolder(project.files, wanted);
        if (!target) { left.push({ path: wanted, reason: 'not there' }); continue; }
        if (target === 'file') { await add(wanted); continue; }
        const inside = await walk(path.join(project.files, ...wanted.split('/')), 5_000);
        for (const name of inside.paths) await add(`${wanted}/${name}`);
        left.push(...inside.omitted.map((item) => ({ path: `${wanted}/${item.path}`, reason: item.reason })));
      }
      return { files: writeIndex(found), base: writeIndex(new Map([...project.base].filter(([name]) => found.has(name)))), left: left.slice(0, 200) };
    });
  }

  /** Reads one block of a file, and refuses if it is no longer the content that was described. */
  async read(id: string, name: string, at: number, size: number, hash: string): Promise<Buffer> {
    const project = await this.load(id);
    if (protectedPath(name) || !Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(size) || size < 0 || size > BLOCK_BYTES) throw new ComputerError('bad_manifest', 'That part of a file cannot be read.');
    const handle = await fs.promises.open(await safeTarget(project.files, name), 'r');
    try {
      const data = await readFull(handle, Buffer.allocUnsafe(size), at * BLOCK_BYTES);
      if (sha256(data) !== hash) throw new ComputerError('changed', `"${name}" changed while it was being sent. Try again.`);
      return Buffer.from(data);
    } finally { await handle.close(); }
  }

  /** Home now holds these exact files, so they are the new agreed copy. */
  agree(params: any): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      for (const row of Array.isArray(params.files) ? params.files.slice(0, 5_000) : []) {
        const name = names([row?.path])[0];
        const entry = readEntry(row, name);
        if ((await project.cache.entry(project.files, name))?.sha256 === entry.sha256) project.base.set(name, entry);
      }
      await this.saveBase(project);
      return { revision: indexDigest(project.base) };
    });
  }

  /** Deletes only a folder this program made. */
  forget(params: any, alive: () => void = () => {}): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      alive();
      if (this.inUse(project.id, 'any')) throw new ComputerError('busy', 'A job is running in this project, so its folder was not deleted.');
      this.open.delete(project.id);
      await fs.promises.rm(project.dir, { recursive: true, force: true, maxRetries: 5 });
      return { removed: true };
    });
  }

  // ---- what a job changed --------------------------------------------------

  /** Size and time of every file, which is enough to see what a job touched without reading it. */
  async stamp(id: string): Promise<Stamp> {
    const project = await this.load(id);
    const stamp: Stamp = new Map();
    const stack = [''];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const item of await fs.promises.readdir(path.join(project.files, dir), { withFileTypes: true }).catch(() => [])) {
        const name = dir ? `${dir}/${item.name}` : item.name;
        if (item.isDirectory()) { if (!SKIP_DIRS.has(item.name.toLowerCase())) stack.push(name); } else if (item.isFile()) {
          const stat = await fs.promises.lstat(path.join(project.files, name)).catch(() => null);
          if (stat) stamp.set(name, `${stat.size}:${stat.mtimeMs}`);
        }
        if (stamp.size > 200_000) return stamp;
      }
    }
    return stamp;
  }

  async changes(id: string, before: Stamp): Promise<ProjectChanges> {
    const after = await this.stamp(id);
    const changed: ProjectChanges['changed'] = [];
    let more = 0;
    for (const [name, mark] of [...after].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (before.get(name) === mark) continue;
      if (changed.length < LISTED && !pathProblem(name)) changed.push({ path: name, size: Number(mark.split(':')[0]), kind: before.has(name) ? 'modified' : 'added' });
      else more += 1;
    }
    const gone = [...before.keys()].filter((name) => !after.has(name) && !pathProblem(name));
    return { changed, deleted: gone.slice(0, LISTED), more: more + Math.max(0, gone.length - LISTED) };
  }
}

async function safeTargetOrFolder(root: string, name: string): Promise<'file' | 'folder' | null> {
  let at = root;
  for (const part of name.split('/')) {
    at = path.join(at, part);
    const stat = await fs.promises.lstat(at).catch(() => null);
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new ComputerError('link', `"${name}" is reached through a link.`);
  }
  const stat = await fs.promises.lstat(at);
  return stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : null;
}
