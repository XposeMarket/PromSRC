/**
 * Project folders on the computer that runs jobs. Each one is a full working
 * folder that stays between jobs, so installed packages and build caches stay too.
 *
 *   <projects>/<id>/files   the project; jobs run here
 *   <projects>/<id>/state   what was last agreed with Home, hashes, received blocks
 *   <projects>/<id>/trash   files a copy replaced or removed, by date
 *
 * Every change names the content it expects to replace. If a file is not what
 * Home believed, nothing is written.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { readJson, replaceFile, writeJson } from './json-file';
import {
  BLOCK_BYTES, HashCache, blockSize, blocksOf, indexDigest, readEntry, readFull, readIndex, safeTarget, toTrash, writeIndex,
  type Entry, type Index,
} from './project-index';
import { ComputerError, sha256 } from './protocol';
import { SKIP_DIRS, pathProblem, secretName, walk } from './snapshot';

const TRASH_DAYS = 14;
const SPARE_BYTES = 2 * 1024 ** 3;
const LISTED = 500;

type Info = { v: 1; id: string; name: string; createdAt: number; usedAt: number };
type Write = Entry & { path: string; expect: string | null };
type Transfer = { id: string; writes: Write[]; deletes: Array<{ path: string; expect: string }>; forget: string[]; adopt: Index; need: Map<string, { size: number; got: number; parts: Buffer[] }>; local: Map<string, { path: string; at: number; size: number }>; queue: Promise<void> };
type Project = { id: string; dir: string; files: string; info: Info; base: Index; cache: HashCache; transfer: Transfer | null };
export type Stamp = Map<string, string>;
export type ProjectChanges = { changed: Array<{ path: string; size: number; kind: 'added' | 'modified' }>; deleted: string[]; more: number };

export const isProjectId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,70}$/.test(value);
const names = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.map((name) => { const problem = pathProblem(name); if (problem) throw new ComputerError('unsafe_path', `"${String(name).slice(0, 200)}" ${problem}.`); return name as string; });
};

export class ProjectStore {
  private readonly open = new Map<string, Project>();
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(private readonly dir: string, private readonly inUse: (id: string) => boolean = () => false) {}

  /** One change at a time per project. */
  private turn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(id) || Promise.resolve()).catch(() => { /* reported to its caller */ }).then(work);
    this.turns.set(id, next);
    return next;
  }

  private async load(id: unknown, create?: string): Promise<Project> {
    if (!isProjectId(id)) throw new ComputerError('bad_project', 'The project id is invalid.');
    const ready = this.open.get(id);
    if (ready) return ready;
    const dir = path.join(this.dir, id);
    let info = await readJson<Info>(path.join(dir, 'state', 'project.json'));
    if (!info) {
      if (create === undefined) throw new ComputerError('no_project', 'This project has not been copied to that computer yet.');
      if (await fs.promises.lstat(dir).catch(() => null)) throw new ComputerError('bad_project', `"${dir}" already exists and was not made by Prometheus.`);
      info = { v: 1, id, name: create.slice(0, 120), createdAt: Date.now(), usedAt: Date.now() };
      await fs.promises.mkdir(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
      await writeJson(path.join(dir, 'state', 'project.json'), info);
    }
    const files = await fs.promises.realpath(path.join(dir, 'files'));
    if (files !== path.join(await fs.promises.realpath(dir), 'files')) throw new ComputerError('link', 'The project folder on that computer was replaced by a link.');
    const base = readIndex((await readJson<unknown[]>(path.join(dir, 'state', 'base.json'))) || []);
    const project: Project = { id, dir, files, info, base, cache: new HashCache(path.join(dir, 'state', 'hashes.json')), transfer: null };
    this.open.set(id, project);
    return project;
  }

  /** The folder a job runs in. Waits for a copy that is being put in place, then checks the job was made for this copy. */
  enter(id: string, revision: string): Promise<string> {
    return this.turn(id, async () => {
      const project = await this.load(id);
      if (indexDigest(project.base) !== revision) throw new ComputerError('stale', 'The project there changed after this job was made. Try again.');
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

  /** What was last agreed, and what these files are now. */
  look(params: any): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id, String(params.name || params.id));
      const current: Index = new Map();
      for (const name of new Set([...project.base.keys(), ...names(params.names)])) {
        const entry = await project.cache.entry(project.files, name);
        if (entry) current.set(name, entry);
      }
      await project.cache.save({ has: (name) => current.has(name) || project.base.has(name) });
      return { base: writeIndex(project.base), current: writeIndex(current), revision: indexDigest(project.base), freeBytes: await this.free() };
    });
  }

  private async free(): Promise<number> {
    const stat = await fs.promises.statfs(await fs.promises.realpath(this.dir));
    return stat.bavail * stat.bsize;
  }

  private async expectNow(project: Project, name: string, expect: string | null): Promise<void> {
    await safeTarget(project.files, name);
    const now = (await project.cache.entry(project.files, name))?.sha256 ?? null;
    if (now !== expect) throw new ComputerError('changed', `"${name}" changed on that computer while files were being copied. Nothing was replaced; try again.`);
  }

  /** Checks a planned change and says which blocks have to be sent. Nothing in the project changes yet. */
  prepare(params: any): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      if (this.inUse(project.id)) throw new ComputerError('busy', 'A heavy job is running in this project, so its files are not changed now.');
      const planned = readIndex(params.writes);
      const expects = params.expects && typeof params.expects === 'object' ? params.expects : {};
      const writes: Write[] = [...planned].map(([name, entry]) => ({ path: name, ...entry, expect: typeof expects[name] === 'string' ? expects[name] : null }));
      const deletes = names((params.deletes || []).map((row: any) => row?.path)).map((name, i) => ({ path: name, expect: String(params.deletes[i].expect) }));
      const adopt = readIndex(params.adopt || []);
      for (const item of [...writes, ...deletes]) await this.expectNow(project, item.path, item.expect);
      for (const [name, entry] of adopt) await this.expectNow(project, name, entry.sha256);

      const total = writes.reduce((sum, item) => sum + item.size, 0);
      if (total + SPARE_BYTES > await this.free()) throw new ComputerError('no_space', `That computer does not have enough free space: this needs ${Math.ceil(total / 1024 ** 3)} GB plus 2 GB spare.`);

      const local: Transfer['local'] = new Map();
      for (const name of project.base.keys()) {
        const entry = await project.cache.entry(project.files, name);
        if (entry) blocksOf(entry).forEach((hash, at) => local.set(hash, { path: name, at, size: blockSize(entry, at) }));
      }
      const need: Transfer['need'] = new Map();
      let sending = 0;
      for (const item of writes) {
        for (const [at, hash] of blocksOf(item).entries()) {
          if (local.has(hash) || need.has(hash)) continue;
          const size = blockSize(item, at);
          // Left from a copy that was cut off.
          const held = await fs.promises.stat(this.block(project, hash)).catch(() => null);
          if (held?.size === size) continue;
          need.set(hash, { size, got: 0, parts: [] });
          sending += size;
        }
      }
      project.transfer = { id: crypto.randomUUID(), writes, deletes, forget: names(params.forget), adopt, need, local, queue: Promise.resolve() };
      await fs.promises.mkdir(path.join(project.dir, 'state', 'blocks'), { recursive: true });
      return { transfer: project.transfer.id, need: [...need.keys()], sending, total };
    });
  }

  private block(project: Project, hash: string): string { return path.join(project.dir, 'state', 'blocks', hash); }

  /** True when a transfer was waiting for this data. */
  receive(frame: Buffer): boolean {
    const hash = frame.subarray(0, 32).toString('hex');
    for (const project of this.open.values()) {
      const transfer = project.transfer;
      const want = transfer?.need.get(hash);
      if (!transfer || !want) continue;
      const chunk = Buffer.from(frame.subarray(32));
      want.got += chunk.length;
      if (!chunk.length || want.got > want.size) { project.transfer = null; throw new ComputerError('unexpected_data', 'Received more file data than declared.'); }
      want.parts.push(chunk);
      if (want.got < want.size) return true;
      const data = Buffer.concat(want.parts);
      transfer.need.delete(hash);
      if (sha256(data) !== hash) { project.transfer = null; throw new ComputerError('hash_mismatch', 'File data arrived altered.'); }
      const file = this.block(project, hash);
      transfer.queue = transfer.queue.then(async () => {
        await fs.promises.writeFile(`${file}.part`, data);
        await replaceFile(`${file}.part`, file);
      });
      transfer.queue.catch(() => { /* reported by commit */ });
      return true;
    }
    return false;
  }

  /** Writes received data to disk before more is accepted, so memory stays small. */
  async settle(): Promise<void> { await Promise.all([...this.open.values()].map((project) => project.transfer?.queue.catch(() => { /* reported by commit */ }))); }

  commit(params: any): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      const transfer = project.transfer;
      if (!transfer || transfer.id !== params.transfer) throw new ComputerError('stale', 'That copy is no longer in progress. Start it again.');
      await transfer.queue;
      if (transfer.need.size) throw new ComputerError('incomplete', `${transfer.need.size} parts did not arrive. Start the copy again; what arrived is kept.`);
      if (this.inUse(project.id)) throw new ComputerError('busy', 'A heavy job started in this project, so its files were not changed.');
      project.transfer = null;
      // Everything is put together and checked first. Only then does anything in the project move.
      const staged = path.join(project.dir, 'state', 'staged');
      await fs.promises.rm(staged, { recursive: true, force: true });
      await fs.promises.mkdir(staged, { recursive: true });
      for (const [i, item] of transfer.writes.entries()) await this.assemble(project, transfer, item, path.join(staged, String(i)));
      for (const item of [...transfer.writes, ...transfer.deletes]) await this.expectNow(project, item.path, item.expect);

      const trash = path.join(project.dir, 'trash', new Date().toISOString().replace(/[:.]/g, '-'));
      for (const [i, item] of transfer.writes.entries()) {
        const target = await safeTarget(project.files, item.path);
        if (item.expect !== null) await toTrash(project.files, trash, item.path);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await replaceFile(path.join(staged, String(i)), target);
        project.base.set(item.path, this.entryOf(item));
      }
      for (const item of transfer.deletes) { await toTrash(project.files, trash, item.path); project.base.delete(item.path); }
      for (const name of transfer.forget) project.base.delete(name);
      for (const [name, entry] of transfer.adopt) project.base.set(name, entry);
      await project.cache.written(project.files, transfer.writes);
      await project.cache.save({ has: (name) => project.base.has(name) });
      await this.saveBase(project);
      await fs.promises.rm(path.join(project.dir, 'state', 'blocks'), { recursive: true, force: true });
      await fs.promises.rm(staged, { recursive: true, force: true });
      await this.pruneTrash(project);
      return { revision: indexDigest(project.base), written: transfer.writes.length, deleted: transfer.deletes.length, files: project.base.size };
    });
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
        if (secretName(path.posix.basename(name))) { left.push({ path: name, reason: 'may hold secrets' }); return; }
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
    if (secretName(path.posix.basename(name)) || !Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(size) || size < 0 || size > BLOCK_BYTES) throw new ComputerError('bad_manifest', 'That part of a file cannot be read.');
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
  forget(params: any): Promise<object> {
    return this.turn(params?.id, async () => {
      const project = await this.load(params.id);
      if (this.inUse(project.id)) throw new ComputerError('busy', 'A job is running in this project.');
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
