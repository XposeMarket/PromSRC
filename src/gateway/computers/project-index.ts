/**
 * What is in a project folder, by content. Both computers keep one of these, so
 * only what differs has to travel. Hashes are kept between runs and trusted only
 * while a file's size and time are unchanged.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { writeJson } from './json-file';
import { ComputerError, sha256 } from './protocol';
import { SKIP_DIRS, listFiles, pathProblem, secretName, walk } from './snapshot';

/** Files are sent in blocks this big, each named by its own hash. */
export const BLOCK_BYTES = 4 * 1024 * 1024;
export const PROJECT_LIMITS = { files: 30_000, fileBytes: 8 * 1024 ** 3, bytes: 60 * 1024 ** 3 } as const;

/** `blocks` is present only when a file is bigger than one block. */
export type Entry = { size: number; sha256: string; exec: boolean; blocks?: string[] };
export type Index = Map<string, Entry>;
type Cached = Entry & { mtimeMs: number; hashedAt: number };
type CacheFile = { v: 1; files: Record<string, Cached> };

export const blocksOf = (entry: Entry): string[] => (entry.size === 0 ? [] : entry.blocks ?? [entry.sha256]);
export const blockSize = (entry: Entry, at: number): number => Math.min(BLOCK_BYTES, entry.size - at * BLOCK_BYTES);

/** One fingerprint for a whole project: the same files give the same value on any computer. */
export function indexDigest(index: Index): string {
  return sha256([...index].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, entry]) => `${name}\0${entry.sha256}\0${entry.exec ? 1 : 0}`).join('\n'));
}

export async function hashFile(file: string): Promise<{ size: number; sha256: string; blocks?: string[] }> {
  const whole = crypto.createHash('sha256');
  const blocks: string[] = [];
  let size = 0;
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(BLOCK_BYTES);
    for (;;) {
      const data = await readFull(handle, buffer, size);
      if (!data.length) break;
      size += data.length;
      whole.update(data);
      blocks.push(sha256(data));
      if (data.length < BLOCK_BYTES) break;
    }
  } finally { await handle.close(); }
  return { size, sha256: whole.digest('hex'), ...(blocks.length > 1 ? { blocks } : {}) };
}

/** Reads until the buffer is full or the file ends. A single read may return less. */
export async function readFull(handle: fs.promises.FileHandle, buffer: Buffer, position: number): Promise<Buffer> {
  let got = 0;
  while (got < buffer.length) {
    const { bytesRead } = await handle.read(buffer, got, buffer.length - got, position + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return buffer.subarray(0, got);
}

export class HashCache {
  private files: Record<string, Cached> | null = null;
  constructor(private readonly file: string) {}

  private async load(): Promise<Record<string, Cached>> {
    if (this.files) return this.files;
    // Losing this file only costs time: everything is hashed again.
    const saved = await fs.promises.readFile(this.file, 'utf8').then((text) => JSON.parse(text) as CacheFile, () => null);
    return (this.files = Object.assign(Object.create(null), saved?.v === 1 ? saved.files : {}));
  }

  /** Null when the file is gone or is no longer a plain file. */
  async entry(root: string, name: string, exec?: boolean): Promise<Entry | null> {
    const files = await this.load();
    const target = path.join(root, ...name.split('/'));
    const stat = await fs.promises.lstat(target).catch(() => null);
    if (!stat?.isFile()) { delete files[name]; return null; }
    const mode = exec ?? (process.platform !== 'win32' && (stat.mode & 0o100) !== 0);
    const known = files[name];
    // A file saved in the same moment it was hashed could have changed again without its time moving.
    if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs && stat.mtimeMs < known.hashedAt - 100) {
      return { size: known.size, sha256: known.sha256, exec: mode, ...(known.blocks ? { blocks: known.blocks } : {}) };
    }
    const hashedAt = Date.now();
    const hashed = await hashFile(target);
    const after = await fs.promises.lstat(target).catch(() => null);
    if (!after || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size || hashed.size !== stat.size) throw new ComputerError('changed', `"${name}" changed while it was being read. Try again.`);
    files[name] = { ...hashed, exec: mode, mtimeMs: stat.mtimeMs, hashedAt };
    return { ...hashed, exec: mode };
  }

  /** Files this program just wrote and checked itself, so they need not be read again. */
  async written(root: string, entries: Array<Entry & { path: string }>): Promise<void> {
    const files = await this.load();
    const hashedAt = Date.now();
    for (const { path: name, size, sha256: hash, exec, blocks } of entries) {
      const stat = await fs.promises.lstat(path.join(root, ...name.split('/'))).catch(() => null);
      if (stat?.isFile() && stat.size === size) files[name] = { size, sha256: hash, exec, ...(blocks ? { blocks } : {}), mtimeMs: stat.mtimeMs, hashedAt };
    }
  }

  /** `keep` drops everything else, so the cache does not grow forever. */
  async save(keep?: { has(name: string): boolean }): Promise<void> {
    const files = await this.load();
    if (keep) for (const name of Object.keys(files)) if (!keep.has(name)) delete files[name];
    await writeJson(this.file, { v: 1, files } satisfies CacheFile);
  }
}

export type ProjectOptions = {
  /** Ignored files or folders to send anyway, such as art that is not in git. */
  include?: string[];
  exclude?: string[];
};
export type Left = Array<{ path: string; reason: string }>;

const clean = (value: string): string => String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const under = (name: string, folders: string[]): boolean => folders.some((folder) => name === folder || name.startsWith(`${folder}/`));

/**
 * The files of a Home project that belong on another computer: what git tracks
 * plus new files git would not ignore, or everything when there is no git.
 */
export async function indexProject(rootInput: string, cache: HashCache, options: ProjectOptions = {}): Promise<{ root: string; index: Index; omitted: Left; bytes: number }> {
  const root = await fs.promises.realpath(rootInput).catch(() => { throw new ComputerError('no_folder', `Folder not found: ${rootInput}`); });
  if (!(await fs.promises.stat(root)).isDirectory()) throw new ComputerError('no_folder', `Not a folder: ${rootInput}`);
  const include = (options.include || []).map(clean).filter(Boolean);
  const exclude = (options.exclude || []).map(clean).filter(Boolean);
  for (const name of [...include, ...exclude]) if (name.split('/').includes('..') || path.isAbsolute(name)) throw new ComputerError('unsafe_path', `"${name}" is outside the project folder.`);
  const listing = await listFiles(root, PROJECT_LIMITS.files * 2);
  const omitted: Left = [...listing.omitted];
  const names = new Set(listing.paths);
  for (const extra of include) {
    const stat = await fs.promises.lstat(path.join(root, extra)).catch(() => null);
    if (!stat) throw new ComputerError('no_folder', `"${extra}" is not in this project.`);
    if (stat.isFile()) names.add(extra);
    else if (stat.isDirectory()) {
      const found = await walk(path.join(root, extra), PROJECT_LIMITS.files * 2);
      for (const name of found.paths) names.add(`${extra}/${name}`);
      omitted.push(...found.omitted.map((item) => ({ ...item, path: `${extra}/${item.path}` })));
    }
  }
  const index: Index = new Map();
  const seen = new Map<string, string>();
  let bytes = 0;
  for (const name of [...names].sort()) {
    if (under(name, exclude)) continue;
    const parts = name.split('/');
    if (parts.slice(0, -1).some((part) => SKIP_DIRS.has(part.toLowerCase()))) continue;
    if (secretName(parts[parts.length - 1])) { omitted.push({ path: name, reason: 'may hold secrets' }); continue; }
    const problem = pathProblem(name);
    if (problem) { omitted.push({ path: name, reason: problem }); continue; }
    const target = path.join(root, ...parts);
    const real = await fs.promises.realpath(target).catch(() => null);
    if (!real) continue; // deleted, but still listed by git
    if ((await fs.promises.lstat(target)).isSymbolicLink() || !real.startsWith(root + path.sep)) { omitted.push({ path: name, reason: 'link' }); continue; }
    const key = name.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new ComputerError('name_collision', `"${name}" and "${seen.get(key)}" are the same name on some computers.`);
    seen.set(key, name);
    const entry = await cache.entry(root, name, process.platform === 'win32' ? listing.gitExec?.get(name) === true : undefined);
    if (!entry) continue;
    if (entry.size > PROJECT_LIMITS.fileBytes) { omitted.push({ path: name, reason: 'too large' }); continue; }
    bytes += entry.size;
    index.set(name, entry);
    if (index.size > PROJECT_LIMITS.files) throw new ComputerError('too_many_files', `A project can hold at most ${PROJECT_LIMITS.files} files. Use "exclude" to leave folders out.`);
    if (bytes > PROJECT_LIMITS.bytes) throw new ComputerError('too_large', 'This project is larger than 60 GB. Use "exclude" to leave folders out.');
  }
  await cache.save(index);
  return { root, index, omitted, bytes };
}

const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Both sides treat a list from the other side as untrusted. */
export function readIndex(raw: unknown): Index {
  const index: Index = new Map();
  if (!Array.isArray(raw) || raw.length > PROJECT_LIMITS.files) throw new ComputerError('bad_manifest', 'The file list is invalid.');
  for (const row of raw) {
    const name = row?.path;
    const problem = pathProblem(name);
    if (problem) throw new ComputerError('unsafe_path', `"${String(name).slice(0, 200)}" ${problem}.`);
    index.set(name, readEntry(row, name));
  }
  return index;
}

export function readEntry(row: any, name: string): Entry {
  const { size, exec, blocks } = row || {};
  const count = Math.ceil(size / BLOCK_BYTES);
  if (!Number.isSafeInteger(size) || size < 0 || size > PROJECT_LIMITS.fileBytes || !isHash(row.sha256) || typeof exec !== 'boolean'
    || (count > 1 ? !Array.isArray(blocks) || blocks.length !== count || !blocks.every(isHash) : blocks !== undefined)) {
    throw new ComputerError('bad_manifest', `The file list entry for "${name}" is invalid.`);
  }
  return { size, sha256: row.sha256, exec, ...(count > 1 ? { blocks: [...blocks] } : {}) };
}

export const writeIndex = (index: Index): Array<Entry & { path: string }> => [...index].map(([name, entry]) => ({ path: name, ...entry }));

/** Refuses a path that would pass through a link, or that would replace a folder. */
export async function safeTarget(root: string, name: string): Promise<string> {
  const problem = pathProblem(name);
  if (problem) throw new ComputerError('unsafe_path', `"${String(name).slice(0, 200)}" ${problem}.`);
  const parts = name.split('/');
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    const stat = await fs.promises.lstat(at).catch((error) => { if (error?.code === 'ENOENT') return null; throw error; });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new ComputerError('link', `"${parts.slice(0, i + 1).join('/')}" is a link, so nothing is written through it.`);
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) throw new ComputerError('name_collision', `"${parts.slice(0, i + 1).join('/')}" is not the kind of file expected there.`);
  }
  return path.join(root, ...parts);
}

/** Moves a file aside instead of deleting it. */
export async function toTrash(root: string, trash: string, name: string): Promise<void> {
  const from = await safeTarget(root, name);
  const to = path.join(trash, ...name.split('/'));
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  await fs.promises.rename(from, to).catch(async (error) => {
    if (error?.code !== 'EXDEV') throw error;
    await fs.promises.copyFile(from, to);
    await fs.promises.rm(from);
  });
}
