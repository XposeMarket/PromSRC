/**
 * Moving a project from one computer to another. Both sides run this code.
 *
 *   survey   what a folder holds: its files, and of each Git repository in it the
 *            branches, position, staged changes and stashes
 *   pack     only what the other side does not have yet, as a few big files
 *   unpack   builds the folder from that, or brings an older one up to date
 *
 * Git's data travels as objects and names, never as files of .git: a hook or a
 * setting from another computer must not start to run here. An older folder is
 * changed with a journal, so a failure or a crash halfway puts back what was there.
 */
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { readJson, writeJson } from './json-file';
import { HashCache, PROJECT_LIMITS, type Entry, type Index, type Left } from './project-index';
import { ComputerError, canonicalJson, sha256 } from './protocol';
import { hashFile, installNew, nameKey, noting, protectedPath, putBack, safeTarget, takeAside } from './safe-files';
import { pathProblem } from './snapshot';

const PART_BYTES = 1024 ** 3;
const SPARE_BYTES = 2 * 1024 ** 3;
const KEPT_DAYS = 14;
const HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;
const REF = /^refs\/(?:heads|tags|remotes|notes)\/[^\s\x00-\x1f\x7f~^:?*[\\]+$/;
/** Settings that say where a repository belongs. Nothing here can name a program to run. */
const SETTING = /^(?:remote\.[^\x00-\x1f]+\.(?:url|pushurl|fetch|tagopt)|branch\.[^\x00-\x1f]+\.(?:remote|merge|rebase))$/;
const ADDRESS = /^(?:https?|ssh|git):\/\/[^\s-][^\s]*$|^[\w.-]+@[\w.-]+:[^\s-][^\s]*$/i;
const UNFINISHED: Array<[string, string]> = [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_LOG', 'bisect']];

export type Repo = {
  /** Its folder in the project. Empty for the project itself. */
  path: string;
  format: 'sha1' | 'sha256';
  /** A branch as "ref: refs/heads/main", or one commit. */
  head: string;
  refs: Record<string, string>;
  /** What is staged, as a tree. Null without an index. */
  index: string | null;
  /** Newest first. */
  stash: Array<{ id: string; message: string }>;
  shallow: string[];
  /** Tracked, and deleted in the folder. */
  missing: string[];
  /** Tracked, and not sent as a file: links, and what may hold secrets but was committed. They come out of Git there. */
  fromGit: string[];
  /** Of those, the ones changed since. The change stays behind. */
  held: string[];
  settings: Array<[string, string]>;
  ignore: string;
  /** How Git treats line ends there. Another answer here would show every file as changed. */
  lines: { autocrlf: string; eol: string };
  person: { name: string; email: string };
  /** Large files Git LFS keeps beside the repository, by their content. */
  lfs: Record<string, number>;
};
export type State = { files: Index; repos: Repo[]; left: Left; digest: string; bytes: number };
/** The same without what only matters inside one computer. */
export type WireState = Omit<State, 'files'> & { files: Array<Entry & { path: string }> };
/** What the other side has already. */
export type Have = { contents: string[]; repos: Array<{ path: string; tips: string[]; shallow: string[] }> };
type Content = { sha256: string; size: number; part: number; at: number };
type Package = { v: 1; state: WireState; contents: Content[]; packs: string[] };
type Check = () => void;
type Scratch = { dir: string; count: number };
type JournalRepo = Pick<Repo, 'path' | 'head' | 'refs' | 'stash' | 'shallow' | 'fromGit'> & { made: boolean; index: string };
type Journal = { v: 1; pid: number; at: number; files: Array<{ path: string; old: string | null; new: string | null }>; repos: JournalRepo[] };

const exists = (file: string): Promise<boolean> => fs.promises.lstat(file).then(() => true, () => false);
const inside = (at: string, name: string): string => (at ? `${at}/${name}` : name);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---- git -------------------------------------------------------------------

type GitOptions = { input?: string; from?: string; to?: string; env?: NodeJS.ProcessEnv };
/** Always on exactly this repository, whatever surrounds it, and without running anything it brought along. */
async function run(root: string, args: string[], options: GitOptions = {}): Promise<{ code: number; out: string; err: string }> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!/^GIT_/i.test(name)) env[name] = value;
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' }, options.env);
  const from = options.from ? await fs.promises.open(options.from, 'r') : null;
  const to = options.to ? await fs.promises.open(options.to, 'w') : null;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.longpaths=true', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '--git-dir', path.join(root, '.git'), '--work-tree', root, ...args],
        { cwd: root, env, windowsHide: true, stdio: [from ? from.fd : 'pipe', to ? to.fd : 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout?.on('data', (data) => out.push(data));
      child.stderr?.on('data', (data) => { if (err.length < 200) err.push(data); });
      child.on('error', (error: any) => reject(error?.code === 'ENOENT' ? new ComputerError('no_git', 'This project has a Git history, and Git is not installed on this computer. Install Git first.') : error));
      child.on('close', (code) => resolve({ code: code ?? 1, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }));
      if (child.stdin) { child.stdin.on('error', () => { /* it says why itself */ }); child.stdin.end(options.input ?? ''); }
    });
  } finally { await from?.close(); await to?.close(); }
}
async function git(root: string, args: string[], options: GitOptions = {}): Promise<string> {
  const { code, out, err } = await run(root, args, options);
  if (code) throw new ComputerError('git', `Git could not do "${args[0]}" in ${path.basename(root)}: ${err.trim().slice(0, 400) || `it ended with ${code}`}`);
  return out;
}
const setting = async (root: string, name: string): Promise<string> => (await run(root, ['config', '--get', name])).out.trim();
const list = (text: string): string[] => text.split('\0').filter(Boolean);

/** Without the name and password some addresses hold. */
function address(value: string): string {
  try { const url = new URL(value); if (/^https?:$/.test(url.protocol) && (url.username || url.password)) { url.username = ''; url.password = ''; return url.toString(); } } catch { /* not that kind */ }
  return value;
}

const tipsOf = (repo: Pick<Repo, 'refs' | 'head' | 'stash'>): string[] => [...new Set([...Object.values(repo.refs), ...(HEX.test(repo.head) ? [repo.head] : []), ...repo.stash.map((item) => item.id)])];

async function surveyRepo(root: string, at: string, places: string[], files: Index, left: Left, scratch: Scratch): Promise<Repo> {
  const dir = path.join(root, at);
  const own = path.join(dir, '.git');
  const shown = at || 'This project';
  for (const [name, what] of UNFINISHED) if (await exists(path.join(own, name))) throw new ComputerError('unfinished', `${shown} is in the middle of a ${what}. Finish or abort it first, then move the project.`);
  const branch = await run(dir, ['symbolic-ref', '-q', 'HEAD']);
  const refs: Record<string, string> = {};
  for (const row of (await git(dir, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)'])).split('\n')) {
    const [id, name, link] = row.split(' ');
    if (id && !link && REF.test(name)) refs[name] = id;
  }
  const repo: Repo = {
    path: at, format: (await git(dir, ['rev-parse', '--show-object-format'])).trim() === 'sha256' ? 'sha256' : 'sha1',
    head: branch.code ? (await git(dir, ['rev-parse', 'HEAD'])).trim() : `ref: ${branch.out.trim()}`, refs, index: null, stash: [],
    shallow: (await fs.promises.readFile(path.join(own, 'shallow'), 'utf8').catch(() => '')).split('\n').filter(Boolean).sort(), missing: [], fromGit: [], held: [], settings: [],
    ignore: (await fs.promises.readFile(path.join(own, 'info', 'exclude'), 'utf8').catch(() => '')).slice(0, 64_000),
    lines: { autocrlf: await setting(dir, 'core.autocrlf') || 'false', eol: await setting(dir, 'core.eol') || 'native' },
    person: { name: await setting(dir, 'user.name'), email: await setting(dir, 'user.email') }, lfs: {},
  };
  if (!(await run(dir, ['rev-parse', '-q', '--verify', 'refs/stash'])).code) {
    repo.stash = (await git(dir, ['reflog', 'show', '--format=%H%x09%gs', 'refs/stash'])).split('\n').filter(Boolean).map((row) => ({ id: row.split('\t')[0], message: row.slice(row.indexOf('\t') + 1).slice(0, 500) }));
  }

  // Where "Readme" and "README" are one file, Git goes on with the name it knew.
  const real = new Map((await setting(dir, 'core.ignorecase')) === 'true' ? [...files.keys()].map((file) => [nameKey(file), file]) : []);
  for (const row of list(await git(dir, ['ls-files', '-s', '-t', '-z']))) {
    const [tag, mode, , stage] = row.slice(0, row.indexOf('\t')).split(' ');
    const name = row.slice(row.indexOf('\t') + 1);
    const full = inside(at, name);
    if (stage !== '0') throw new ComputerError('unfinished', `${full} has changes that still have to be merged. Finish that first, then move the project.`);
    // One repository added inside another. Its own history goes along by itself.
    if (mode === '160000' && places.includes(full)) continue;
    if (mode === '160000') throw new ComputerError('submodule', `${full} is a Git submodule. Projects with submodules cannot be moved yet.`);
    const problem = pathProblem(name);
    if (problem) throw new ComputerError('unsafe_path', `"${full.slice(0, 200)}" ${problem} on some computers. Rename it first, then move the project.`);
    const there = files.has(full) ? full : real.get(nameKey(full)) ?? full;
    const entry = files.get(there);
    // A link is a file with its target in it on Windows, and a real link elsewhere. Git makes the right one.
    if (entry && mode !== '120000') { if (process.platform === 'win32') entry.exec = mode === '100755'; continue; }
    files.delete(there);
    if (await isFile(dir, name)) repo.fromGit.push(name);
    else if (tag === 'S') throw new ComputerError('sparse', `${shown} has only some of its files checked out (sparse checkout). Check out all of them first, then move the project.`);
    else repo.missing.push(name);
  }
  if (repo.fromGit.length) {
    const come = new Set(repo.fromGit.map((name) => inside(at, name)));
    for (let i = left.length - 1; i >= 0; i -= 1) if (come.has(left[i].path)) left.splice(i, 1);
    const changed = new Set(list(await git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z'])));
    repo.held = repo.fromGit.filter((name) => changed.has(name));
    left.push(...repo.held.map((name) => ({ path: inside(at, name), reason: 'its latest change; the staged version went along' })));
  }

  // Worked out beside the repository, so looking never writes into it.
  const index = path.join(own, 'index');
  if (await exists(index)) {
    const copy = path.join(scratch.dir, `index-${scratch.count += 1}`);
    await fs.promises.copyFile(index, copy);
    repo.index = (await git(dir, ['write-tree'], { env: { ...beside(own, scratch), GIT_INDEX_FILE: copy } })).trim();
  }

  for (const row of list(await git(dir, ['config', '--local', '--null', '--list']))) {
    const cut = row.indexOf('\n');
    const [name, value] = cut < 0 ? [row, ''] : [row.slice(0, cut), row.slice(cut + 1)];
    if (!SETTING.test(name)) continue;
    const isAddress = /\.(url|pushurl)$/.test(name);
    const sent = isAddress ? address(value) : value;
    if (isAddress && !ADDRESS.test(sent)) left.push({ path: `${at ? `${at}: ` : ''}${name}`, reason: 'an address that only works on that computer' });
    else {
      if (sent !== value) left.push({ path: `${at ? `${at}: ` : ''}${name}`, reason: 'the sign-in in this address' });
      repo.settings.push([name, sent]);
    }
  }
  // Only settings of a remote that goes along.
  const known = new Set(repo.settings.filter(([name]) => name.endsWith('.url')).map(([name]) => name.slice('remote.'.length, -'.url'.length)));
  repo.settings = repo.settings.filter(([name]) => !name.startsWith('remote.') || known.has(name.slice('remote.'.length, name.lastIndexOf('.'))));

  const large = path.join(own, 'lfs', 'objects');
  for (const entry of await fs.promises.readdir(large, { recursive: true, withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
    if (entry.isFile() && SHA256.test(entry.name)) repo.lfs[entry.name] = (await fs.promises.stat(lfsFile(dir, entry.name))).size;
  }
  return repo;
}
/** As Git sees it: a folder with that name, or the same place through a link, is not that file. */
async function isFile(dir: string, name: string): Promise<boolean> {
  const file = path.join(dir, ...name.split('/'));
  if (!await fs.promises.lstat(file).then((stat) => !stat.isDirectory(), () => false)) return false;
  return nameKey(await fs.promises.realpath(path.dirname(file))) === nameKey(path.dirname(file));
}
const lfsFile = (dir: string, id: string): string => path.join(dir, '.git', 'lfs', 'objects', id.slice(0, 2), id.slice(2, 4), id);
const beside = (own: string, scratch: Scratch): NodeJS.ProcessEnv => ({ GIT_OBJECT_DIRECTORY: path.join(scratch.dir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(own, 'objects') });

// ---- what is in a folder ---------------------------------------------------

/** Everything a project has, also what Git ignores: art, builds and saves belong to it. What each computer makes for itself stays. */
async function walkAll(root: string, exclude: string[]): Promise<{ names: string[]; repos: string[]; left: Left }> {
  const names: string[] = [];
  const repos: string[] = [];
  const left: Left = [];
  const out = new Set(exclude.map(nameKey));
  const stack = [''];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of await fs.promises.readdir(path.join(root, dir), { withFileTypes: true })) {
      const name = inside(dir, entry.name);
      if (entry.name.toLowerCase() === '.git') {
        if (!entry.isDirectory()) throw new ComputerError('linked_repo', `${dir || 'This project'} is a linked worktree or a submodule of another Git repository, so its history is not in it. Move the main folder of that repository instead.`);
        repos.push(dir);
        continue;
      }
      const blocked = protectedPath(entry.name);
      if (out.has(nameKey(name))) left.push({ path: name, reason: 'left out as asked' });
      else if (blocked) { if (entry.name.toLowerCase() !== '.prometheus') left.push({ path: name, reason: blocked }); }
      else if (entry.isSymbolicLink()) left.push({ path: name, reason: 'link' });
      else if (entry.isDirectory()) stack.push(name);
      else if (!entry.isFile()) left.push({ path: name, reason: 'not a regular file' });
      else if (pathProblem(name)) left.push({ path: name, reason: pathProblem(name) });
      else names.push(name);
    }
    if (names.length > PROJECT_LIMITS.files) {
      const count = new Map<string, number>();
      for (const name of names) { const top = name.split('/').slice(0, 2).join('/'); count.set(top, (count.get(top) || 0) + 1); }
      const most = [...count].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name);
      throw new ComputerError('too_many_files', `This project has more than ${PROJECT_LIMITS.files} files, most of them in ${most.join(', ')}. If the other computer can make some of these itself, repeat with them in "exclude".`);
    }
  }
  return { names: names.sort(), repos: repos.sort(), left };
}

/** Branches a program fetches by itself, and how files are marked, do not count as a change. */
const digestOf = (files: Index, repos: Repo[]): string => sha256(canonicalJson({
  files: [...files].map(([name, entry]) => [name, entry.sha256]).sort(([a], [b]) => (a < b ? -1 : 1)),
  repos: repos.map(({ path: at, head, refs, index, stash, shallow, missing }) => ({ at, head, index, shallow, stash: stash.map((item) => item.id), missing: [...missing].sort(), refs: Object.fromEntries(Object.entries(refs).filter(([name]) => !name.startsWith('refs/remotes/'))) })),
}));

const cleanExclude = (names: unknown): string[] => (Array.isArray(names) ? names : []).map((name) => String(name).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean).map((name) => { if (pathProblem(name)) throw new ComputerError('unsafe_path', `"${name.slice(0, 200)}" in exclude ${pathProblem(name)}.`); return name; });

async function surveyWith(root: string, cache: HashCache, exclude: string[], scratch: Scratch): Promise<State> {
  const { names, repos: places, left } = await walkAll(root, exclude);
  const files: Index = new Map();
  const seen = new Map<string, string>();
  let bytes = 0;
  for (const name of names) {
    const key = nameKey(name);
    if (seen.has(key)) throw new ComputerError('name_collision', `"${name}" and "${seen.get(key)}" are the same name on some computers.`);
    seen.set(key, name);
    const entry = await cache.entry(root, name);
    if (!entry) continue;
    if (entry.size > PROJECT_LIMITS.fileBytes) { left.push({ path: name, reason: 'too large' }); continue; }
    files.set(name, entry);
    bytes += entry.size;
    if (bytes > PROJECT_LIMITS.bytes) throw new ComputerError('too_large', 'This project is larger than 60 GB. Use "exclude" to leave folders out.');
  }
  await cache.save(files);
  const repos: Repo[] = [];
  for (const at of places) repos.push(await surveyRepo(root, at, places, files, left, scratch));
  return { files, repos, left, digest: digestOf(files, repos), bytes };
}

async function withScratch<T>(dir: string, work: (scratch: Scratch) => Promise<T>): Promise<T> {
  const own = path.join(dir, `scratch-${crypto.randomBytes(4).toString('hex')}`);
  await fs.promises.mkdir(path.join(own, 'objects'), { recursive: true });
  try { return await work({ dir: own, count: 0 }); } finally { await fs.promises.rm(own, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* only temporary */ }); }
}

const turns = new Map<string, Promise<unknown>>();
/** One at a time per folder. */
function inTurn<T>(folder: string, work: () => Promise<T>): Promise<T> {
  const key = nameKey(folder);
  const next = (turns.get(key) || Promise.resolve()).catch(() => { /* reported to its caller */ }).then(work);
  turns.set(key, next);
  void next.catch(() => { /* reported to its caller */ }).then(() => { if (turns.get(key) === next) turns.delete(key); });
  return next;
}

/** `temp` is where this program keeps its own things. */
export type Workshop = { temp: string };
const cacheFor = ({ temp }: Workshop, root: string): HashCache => new HashCache(path.join(temp, 'hashes', `${sha256(nameKey(root)).slice(0, 24)}.json`));
/** Null when there is nothing in the folder, or no folder. */
export function survey(shop: Workshop, root: string, exclude: unknown = []): Promise<State | null> {
  return inTurn(root, async () => {
    if (!await exists(root) || !(await fs.promises.readdir(root)).length) return null;
    await recover(root);
    return withScratch(shop.temp, (scratch) => surveyWith(root, cacheFor(shop, root), cleanExclude(exclude), scratch));
  });
}
const rows = (files: Index): WireState['files'] => [...files].map(([name, { size, sha256: hash, exec }]) => ({ path: name, size, sha256: hash, exec }));
export const toWire = (state: State): WireState => ({ ...state, files: rows(state.files) });
export const haveOf = (state: WireState | null): Have => ({
  contents: state ? [...new Set([...state.files.map((file) => file.sha256), ...state.repos.flatMap((repo) => Object.keys(repo.lfs))])] : [],
  repos: (state?.repos || []).map((repo) => ({ path: repo.path, tips: tipsOf(repo), shallow: repo.shallow })),
});

// ---- packing ---------------------------------------------------------------

async function enoughRoom(dir: string, bytes: number): Promise<void> {
  const stat = await fs.promises.statfs(dir);
  if (bytes + SPARE_BYTES > stat.bavail * stat.bsize) throw new ComputerError('no_space', `There is not enough free space: this needs ${(bytes / 1024 ** 3).toFixed(1)} GB for a moment, plus 2 GB spare.`);
}

/** Copies one part of a file and says what it really was. */
async function copyPart(from: { file: string; at: number; size: number }, write: (data: Buffer) => Promise<void>, check: Check): Promise<string> {
  const hash = crypto.createHash('sha256');
  const handle = await fs.promises.open(from.file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let done = 0; done < from.size;) {
      check();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, from.size - done), from.at + done);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      await write(buffer.subarray(0, bytesRead));
      done += bytesRead;
    }
  } finally { await handle.close(); }
  return hash.digest('hex');
}

/** Puts into `into` what is missing on the other side. The folder must still be as it was seen: `digest`. */
export function pack(shop: Workshop, root: string, input: { exclude?: unknown; have: Have; digest: string; into: string; check?: Check }): Promise<string[]> {
  const check = input.check || (() => { /* nothing ends it early */ });
  return inTurn(root, () => withScratch(shop.temp, async (scratch) => {
    const state = await surveyWith(root, cacheFor(shop, root), cleanExclude(input.exclude), scratch);
    if (state.digest !== input.digest) throw new ComputerError('changed', 'Files in the project changed just now. Try again when nothing is writing there.');
    const has = new Set(input.have.contents);
    const need = new Map<string, { file: string; size: number }>();
    for (const [name, entry] of state.files) if (!has.has(entry.sha256)) need.set(entry.sha256, { file: path.join(root, name), size: entry.size });
    for (const repo of state.repos) for (const [id, size] of Object.entries(repo.lfs)) if (!has.has(id) && !need.has(id)) need.set(id, { file: lfsFile(path.join(root, repo.path), id), size });
    await fs.promises.mkdir(input.into, { recursive: true });
    await enoughRoom(input.into, [...need.values()].reduce((sum, item) => sum + item.size, 0));

    const packs: string[] = [];
    for (const [i, repo] of state.repos.entries()) {
      check();
      const dir = path.join(root, repo.path);
      const wanted = [...tipsOf(repo), ...(repo.index ? [repo.index] : [])];
      const theirs = input.have.repos.find((item) => item.path === repo.path);
      // With another cut in the history, what they have says nothing about what is behind it.
      const known = theirs && canonicalJson(theirs.shallow) === canonicalJson(repo.shallow) ? theirs.tips.filter((id) => HEX.test(id)) : [];
      const found = known.length ? (await git(dir, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${known.join('\n')}\n` })).split('\n').filter((row) => / (commit|tag)$/.test(row)).map((row) => row.split(' ')[0]) : [];
      const name = `git-${i}.pack`;
      if (wanted.length) await git(dir, ['pack-objects', '--revs', '--stdout', '--thin', '--delta-base-offset', '-q'], { input: `${wanted.join('\n')}\n${found.map((id) => `^${id}\n`).join('')}`, to: path.join(input.into, name), env: beside(path.join(dir, '.git'), scratch) });
      packs.push(wanted.length ? name : '');
    }

    const contents: Content[] = [];
    let [part, at] = [0, 0];
    let out: fs.promises.FileHandle | null = null;
    try {
      for (const [hash, { file, size }] of need) {
        if (!out || (at && at + size > PART_BYTES)) { await out?.close(); if (out) part += 1; at = 0; out = await fs.promises.open(path.join(input.into, `files-${part}.bin`), 'w'); }
        const target = out;
        if (await copyPart({ file, at: 0, size }, async (data) => { await target.write(data); }, check) !== hash) throw new ComputerError('changed', `"${path.basename(file)}" changed while it was being read. Try again when nothing is writing there.`);
        contents.push({ sha256: hash, size, part, at });
        at += size;
      }
    } finally { await out?.close(); }
    await writeJson(path.join(input.into, 'project.json'), { v: 1, state: toWire(state), contents, packs } satisfies Package);
    return ['project.json', ...packs.filter(Boolean), ...Array.from({ length: need.size ? part + 1 : 0 }, (_, i) => `files-${i}.bin`)];
  }));
}

// ---- reading a package, which is another computer's word -----------------------

const bad = (what: string): ComputerError => new ComputerError('bad_manifest', `The project arrived with ${what} that cannot be right, so nothing was changed.`);
const array = (value: unknown, most: number, what: string): any[] => { if (!Array.isArray(value) || value.length > most) throw bad(`a list of ${what}`); return value; };
const name = (value: unknown): string => { if (pathProblem(value as string)) throw bad(`the name "${String(value).slice(0, 100)}"`); return value as string; };

function readFiles(raw: unknown): Index {
  const files: Index = new Map();
  const seen = new Set<string>();
  for (const row of array(raw, PROJECT_LIMITS.files, 'files')) {
    const file = name(row?.path);
    if (protectedPath(file) || seen.has(nameKey(file)) || !Number.isSafeInteger(row.size) || row.size < 0 || row.size > PROJECT_LIMITS.fileBytes || !SHA256.test(row.sha256) || typeof row.exec !== 'boolean') throw bad(`the file "${file.slice(0, 100)}"`);
    seen.add(nameKey(file));
    files.set(file, { size: row.size, sha256: row.sha256, exec: row.exec });
  }
  return files;
}

function readRepo(raw: any): Repo {
  const at = raw?.path === '' ? '' : name(raw?.path);
  if (at && protectedPath(at)) throw bad('a repository');
  const text = (value: unknown, most: number): string => String(value ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').slice(0, most);
  const refs: Record<string, string> = {};
  for (const [ref, id] of Object.entries(raw.refs || {})) { if (!REF.test(ref) || ref.includes('..') || !HEX.test(String(id))) throw bad('a branch'); refs[ref] = String(id); }
  const head = String(raw.head);
  if (!HEX.test(head) && !(head.startsWith('ref: refs/heads/') && REF.test(head.slice(5)) && !head.includes('..'))) throw bad('a position');
  if (raw.index !== null && !HEX.test(raw.index)) throw bad('staged changes');
  const inRepo = (value: unknown): string[] => array(value, 200_000, 'files').map(name);
  const lfs: Record<string, number> = {};
  for (const [id, size] of Object.entries(raw.lfs || {})) { if (!SHA256.test(id) || !Number.isSafeInteger(size)) throw bad('a large file'); lfs[id] = Number(size); }
  return {
    path: at, format: raw.format === 'sha256' ? 'sha256' : 'sha1', head, refs, index: raw.index, lfs,
    stash: array(raw.stash, 1_000, 'stashes').map((item) => { if (!HEX.test(item?.id)) throw bad('a stash'); return { id: item.id, message: text(item.message, 500).replace(/\n/g, ' ') }; }),
    shallow: array(raw.shallow, 100_000, 'commits').map((id) => { if (!HEX.test(id)) throw bad('a commit'); return id; }), missing: inRepo(raw.missing), fromGit: inRepo(raw.fromGit), held: inRepo(raw.held),
    settings: array(raw.settings, 5_000, 'settings').map(([key, value]) => { if (!SETTING.test(key) || /[\x00-\x1f]/.test(value) || (/\.(url|pushurl)$/.test(key) && !ADDRESS.test(value))) throw bad('a setting'); return [String(key), String(value)]; }),
    ignore: String(raw.ignore || '').slice(0, 64_000),
    lines: { autocrlf: /^(true|false|input)$/.test(raw.lines?.autocrlf) ? raw.lines.autocrlf : 'false', eol: /^(lf|crlf|native)$/.test(raw.lines?.eol) ? raw.lines.eol : 'native' },
    person: { name: text(raw.person?.name, 200), email: text(raw.person?.email, 200) },
  };
}

async function readPackage(from: string): Promise<{ files: Index; repos: Repo[]; digest: string; contents: Map<string, Content>; packs: string[] }> {
  const raw = await readJson<Package>(path.join(from, 'project.json'));
  if (raw?.v !== 1) throw bad('a list');
  const files = readFiles(raw.state?.files);
  const repos = array(raw.state?.repos, 200, 'repositories').map(readRepo);
  if (new Set(repos.map((repo) => nameKey(repo.path))).size !== repos.length) throw bad('a repository twice');
  const contents = new Map<string, Content>();
  for (const item of array(raw.contents, PROJECT_LIMITS.files * 2, 'contents')) {
    if (!SHA256.test(item?.sha256) || ![item.size, item.part, item.at].every((n) => Number.isSafeInteger(n) && n >= 0)) throw bad('contents');
    contents.set(item.sha256, item);
  }
  const packs = array(raw.packs, 200, 'packs').map((item, i) => { if (item !== '' && item !== `git-${i}.pack`) throw bad('a pack'); return item as string; });
  const digest = digestOf(files, repos);
  if (packs.length !== repos.length || digest !== raw.state.digest) throw bad('a fingerprint');
  return { files, repos, digest, contents, packs };
}

// ---- building the folder there ---------------------------------------------

type Found = { file: string; at: number; size: number };
/** Writes one content to a new file, and only if it is exactly that. */
async function place(source: Found, hash: string, target: string, exec: boolean, check: Check): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const out = await fs.promises.open(target, 'wx', exec ? 0o755 : 0o644);
  try { if (await copyPart(source, async (data) => { await out.write(data); }, check) !== hash) throw new ComputerError('hash_mismatch', `"${path.basename(target)}" arrived altered.`); } finally { await out.close(); }
  if (process.platform !== 'win32') await fs.promises.chmod(target, exec ? 0o755 : 0o644);
}

const refLines = (now: Record<string, string>, wanted: Record<string, string>): { gone: string; set: string } => ({
  gone: Object.entries(now).filter(([ref]) => !(ref in wanted)).map(([ref, id]) => `delete ${ref} ${id}\n`).join(''),
  set: Object.entries(wanted).filter(([ref, id]) => now[ref] !== id).map(([ref, id]) => `update ${ref} ${id} ${now[ref] || '0'.repeat(id.length)}\n`).join(''),
});

/** Points names at commits that are all there already. */
async function pointTo(dir: string, now: Pick<Repo, 'refs' | 'stash'>, wanted: Pick<Repo, 'head' | 'refs' | 'stash'>): Promise<void> {
  const { gone, set } = refLines(now.refs, wanted.refs);
  // First what goes: "a" can become "a/b".
  if (gone) await git(dir, ['update-ref', '--no-deref', '--stdin'], { input: gone });
  if (set) await git(dir, ['update-ref', '--no-deref', '--stdin'], { input: set });
  if (HEX.test(wanted.head)) await git(dir, ['update-ref', '--no-deref', 'HEAD', wanted.head]);
  else await git(dir, ['symbolic-ref', 'HEAD', wanted.head.slice(5)]);
  if (canonicalJson(now.stash.map((item) => item.id)) === canonicalJson(wanted.stash.map((item) => item.id))) return;
  if (now.stash.length) await git(dir, ['update-ref', '-d', 'refs/stash']);
  for (const { id, message } of [...wanted.stash].reverse()) await git(dir, ['stash', 'store', '-m', message || 'stash', id]);
}

async function setShallow(dir: string, ids: string[]): Promise<void> {
  const file = path.join(dir, '.git', 'shallow');
  if (ids.length) await fs.promises.writeFile(file, `${ids.join('\n')}\n`); else await fs.promises.rm(file, { force: true });
}

/** The objects, checked, before any name points at them. */
async function takeObjects(dir: string, repo: Repo, file: string, fresh: boolean): Promise<void> {
  if (!file) return;
  await git(dir, ['index-pack', '--stdin', '--fix-thin'], { from: file });
  const tips = [...tipsOf(repo), ...(repo.index ? [repo.index] : [])];
  await git(dir, ['rev-list', '--objects', '--quiet', '--stdin', ...(fresh ? [] : ['--not', '--all'])], { input: `${tips.join('\n')}\n` });
}

async function settings(dir: string, repo: Repo, fresh: boolean): Promise<void> {
  const known = new Set(fresh ? [] : list((await run(dir, ['config', '--local', '--null', '--name-only', '--list'])).out));
  for (const [key, value] of repo.settings) if (!known.has(key)) await git(dir, ['config', '--local', '--add', key, value]);
  if ((await setting(dir, 'core.autocrlf') || 'false') !== repo.lines.autocrlf) await git(dir, ['config', '--local', 'core.autocrlf', repo.lines.autocrlf]);
  if ((await setting(dir, 'core.eol') || 'native') !== repo.lines.eol) await git(dir, ['config', '--local', 'core.eol', repo.lines.eol]);
  for (const key of ['name', 'email'] as const) if (repo.person[key] && !await setting(dir, `user.${key}`)) await git(dir, ['config', '--local', `user.${key}`, repo.person[key]]);
  if (Object.keys(repo.lfs).length) await run(dir, ['lfs', 'install', '--local']);
}

async function setIndex(dir: string, tree: string | null): Promise<void> {
  if (tree) await git(dir, ['read-tree', tree]); else await fs.promises.rm(path.join(dir, '.git', 'index'), { force: true });
}
/** So the first look at it is not slow, and no file seems changed only because its time is new. */
const refresh = (dir: string): Promise<unknown> => run(dir, ['update-index', '-q', '--refresh']);
const init = async (dir: string, repo: Repo): Promise<void> => {
  await fs.promises.mkdir(dir, { recursive: true });
  await git(dir, ['init', '-q', '--template=', `--object-format=${repo.format}`]);
  await fs.promises.mkdir(path.join(dir, '.git', 'info'), { recursive: true });
  if (repo.ignore.trim()) await fs.promises.writeFile(path.join(dir, '.git', 'info', 'exclude'), repo.ignore);
};

/** `expect` is what the folder there must still hold, or null when there must be nothing. Answers where replaced files are kept. */
export function unpack(shop: Workshop, root: string, input: { from: string; expect: string | null; exclude?: unknown; check?: Check }): Promise<{ kept: string }> {
  const check = input.check || (() => { /* nothing ends it early */ });
  return inTurn(root, async () => {
    const wanted = await readPackage(input.from);
    const exclude = cleanExclude(input.exclude);
    const fromPackage = (hash: string): Found | null => { const item = wanted.contents.get(hash); return item ? { file: path.join(input.from, `files-${item.part}.bin`), at: item.at, size: item.size } : null; };
    if (input.expect === null) { await buildNew(shop, root, wanted, input.from, exclude, fromPackage, check); return { kept: '' }; }
    return bringUpToDate(shop, root, wanted, input.from, input.expect, exclude, fromPackage, check);
  });
}
type Wanted = Awaited<ReturnType<typeof readPackage>>;

async function same(shop: Workshop, root: string, exclude: string[], digest: string, cache: HashCache): Promise<void> {
  const now = await withScratch(shop.temp, (scratch) => surveyWith(root, cache, exclude, scratch));
  if (now.digest !== digest) throw new ComputerError('not_same', 'The finished copy is not exactly the project that was sent, so it was not used.');
}

/** Beside its place, and moved there in one step when all of it is right. */
async function buildNew(shop: Workshop, root: string, wanted: Wanted, from: string, exclude: string[], find: (hash: string) => Found | null, check: Check): Promise<void> {
  const parent = path.dirname(root);
  await fs.promises.mkdir(parent, { recursive: true });
  const leftover = new RegExp(`^${path.basename(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.arriving-[0-9a-f]{8}$`);
  for (const old of await fs.promises.readdir(parent)) if (leftover.test(old)) await fs.promises.rm(path.join(parent, old), { recursive: true, force: true, maxRetries: 5 });
  await enoughRoom(parent, [...wanted.files.values()].reduce((sum, entry) => sum + entry.size, 0));
  const dir = `${root}.arriving-${crypto.randomBytes(4).toString('hex')}`;
  await fs.promises.mkdir(dir);
  try {
    for (const [i, repo] of wanted.repos.entries()) {
      check();
      const at = path.join(dir, repo.path);
      await init(at, repo);
      await setShallow(at, repo.shallow);
      await takeObjects(at, repo, wanted.packs[i] && path.join(from, wanted.packs[i]), true);
    }
    const put = async (hash: string, target: string, exec: boolean): Promise<void> => {
      const source = find(hash);
      if (!source) throw new ComputerError('incomplete', `"${path.basename(target)}" did not arrive.`);
      await place(source, hash, target, exec, check);
    };
    for (const [file, entry] of wanted.files) await put(entry.sha256, path.join(dir, ...file.split('/')), entry.exec);
    for (const repo of wanted.repos) {
      const at = path.join(dir, repo.path);
      for (const id of Object.keys(repo.lfs)) await put(id, lfsFile(at, id), false);
      await settings(at, repo, true);
      await pointTo(at, { refs: {}, stash: [] }, repo);
      await setIndex(at, repo.index);
      if (repo.fromGit.length) await git(at, ['checkout-index', '-z', '--stdin'], { input: repo.fromGit.join('\0') });
      await refresh(at);
    }
    await same(shop, dir, exclude, wanted.digest, new HashCache(path.join(shop.temp, 'hashes', `${path.basename(dir).slice(-8)}.json`)));
    check();
    for (let attempt = 0; ; attempt += 1) {
      try {
        // Only an empty folder goes. Anything that came in meanwhile makes this fail.
        await fs.promises.rmdir(root).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
        await fs.promises.rename(dir, root);
        break;
      } catch (error: any) {
        if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') throw new ComputerError('exists', `There is something in ${root} now, so the project was not put there.`);
        // Windows refuses while a virus scanner still reads the new files.
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt >= 60) throw error;
        await pause(250);
      }
    }
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10 }).catch(() => { /* the next try removes it */ });
    throw error;
  } finally { await fs.promises.rm(path.join(shop.temp, 'hashes', `${path.basename(dir).slice(-8)}.json`), { force: true }); }
}

const workOf = (root: string): string => path.join(root, '.prometheus', 'move');

async function dropEmpty(root: string, file: string): Promise<void> {
  for (let dir = path.dirname(file); dir !== root && dir.startsWith(root + path.sep); dir = path.dirname(dir)) if (!await fs.promises.rmdir(dir).then(() => true, () => false)) return;
}

/** What is there stays there until each new file is ready, and what is replaced is kept for a while. */
async function bringUpToDate(shop: Workshop, root: string, wanted: Wanted, from: string, expect: string, exclude: string[], find: (hash: string) => Found | null, check: Check): Promise<{ kept: string }> {
  await recover(root);
  const cache = cacheFor(shop, root);
  const now = await withScratch(shop.temp, (scratch) => surveyWith(root, cache, exclude, scratch));
  if (now.digest !== expect) throw new ComputerError('changed', 'Files in the folder there changed just now, so nothing was replaced. Try again.');
  const lost = now.repos.find((repo) => !wanted.repos.some((item) => item.path === repo.path));
  if (lost) throw new ComputerError('lost_history', `${lost.path || 'The project'} has a Git history there, but no longer on the computer it comes from. Nothing was replaced.`);

  const work = path.join(workOf(root), new Date().toISOString().replace(/[:.]/g, '-'));
  // First of all, so Git never shows this program's own folder as something new.
  await fs.promises.mkdir(path.join(root, '.prometheus'), { recursive: true });
  await fs.promises.writeFile(path.join(root, '.prometheus', '.gitignore'), '*\n', { flag: 'wx' }).catch((error) => { if (error?.code !== 'EEXIST') throw error; });
  await fs.promises.mkdir(path.join(work, 'old'), { recursive: true });
  const here = new Map([...now.files].map(([file, entry]) => [entry.sha256, { file: path.join(root, file), at: 0, size: entry.size }]));
  const writes = [...wanted.files].filter(([file, entry]) => now.files.get(file)?.sha256 !== entry.sha256);
  const deletes = [...now.files.keys()].filter((file) => !wanted.files.has(file));
  const journal: Journal = { v: 1, pid: process.pid, at: Date.now(), files: [...deletes.map((file) => ({ path: file, old: now.files.get(file)!.sha256, new: null })), ...writes.map(([file, entry]) => ({ path: file, old: now.files.get(file)?.sha256 ?? null, new: entry.sha256 }))], repos: [] };
  const saved = path.join(work, 'journal.json');
  try {
    await enoughRoom(root, writes.reduce((sum, [, entry]) => sum + entry.size, 0));
    for (const [i, [file, entry]] of writes.entries()) {
      const source = find(entry.sha256) || here.get(entry.sha256);
      if (!source) throw new ComputerError('incomplete', `"${file}" did not arrive.`);
      await place(source, entry.sha256, path.join(work, 'new', String(i)), entry.exec, check);
    }
    for (const repo of wanted.repos) {
      const old = now.repos.find((item) => item.path === repo.path);
      if (old) await fs.promises.copyFile(path.join(root, repo.path, '.git', 'index'), path.join(work, `index-${journal.repos.length}`)).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
      journal.repos.push({ path: repo.path, made: !old, index: old?.index ? `index-${journal.repos.length}` : '', head: old?.head || '', refs: old?.refs || {}, stash: old?.stash || [], shallow: old?.shallow || [], fromGit: old?.fromGit || [] });
    }
    check();
  } catch (error) { await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* nothing was changed */ }); throw error; }

  // From here on a crash is undone by the next look at this folder.
  await writeJson(saved, journal);
  let changedFiles = false;
  try {
    for (const [i, item] of journal.files.entries()) {
      if (item.new !== null) continue;
      const target = await safeTarget(root, item.path);
      const was = await takeAside(target, path.join(work, 'old', String(i)));
      if (was?.sha256 !== item.old) throw new ComputerError('changed', `"${item.path}" was changed by someone else just now, so nothing was replaced.`);
      changedFiles = true;
      await dropEmpty(root, target);
    }
    for (const [i, item] of journal.files.entries()) {
      if (item.new === null) continue;
      const target = await safeTarget(root, item.path);
      if (item.old !== null) {
        const was = await takeAside(target, path.join(work, 'old', String(i)));
        if (was?.sha256 !== item.old) throw new ComputerError('changed', `"${item.path}" was changed by someone else just now, so nothing was replaced.`);
        changedFiles = true;
      }
      if (!await installNew(path.join(work, 'new', String(i - deletes.length)), target)) throw new ComputerError('exists', `There is another "${item.path}" there that is not part of the project, so nothing was replaced.`);
    }
    if (process.platform !== 'win32') for (const [file, entry] of wanted.files) if (now.files.get(file)?.sha256 === entry.sha256 && now.files.get(file)!.exec !== entry.exec) await fs.promises.chmod(path.join(root, file), entry.exec ? 0o755 : 0o644);
    for (const [i, repo] of wanted.repos.entries()) {
      const at = path.join(root, repo.path);
      const old = now.repos.find((item) => item.path === repo.path);
      if (!old) await init(at, repo);
      const recut = canonicalJson(old?.shallow || []) !== canonicalJson(repo.shallow);
      if (recut) await setShallow(at, repo.shallow);
      await takeObjects(at, repo, wanted.packs[i] && path.join(from, wanted.packs[i]), !old || recut);
      for (const [id, size] of Object.entries(repo.lfs)) {
        const target = lfsFile(at, id);
        const source = find(id) || here.get(id);
        if (!await exists(target) && source) await place({ ...source, size }, id, target, false, check);
      }
      await settings(at, repo, !old);
      if (old) await keepCommits(at, old, repo, path.basename(work));
      const before = old?.fromGit.length ? await staged(at, old.fromGit) : new Map<string, string>();
      await pointTo(at, old || { refs: {}, stash: [] }, repo);
      await setIndex(at, repo.index);
      await fromGit(at, repo, before, new Set(old?.held || []), root, work, journal, saved);
      await refresh(at);
    }
    await same(shop, root, exclude, wanted.digest, cache);
  } catch (error) {
    // What cannot be put back now is put back by the next look at this folder.
    throw noting(error, await undo(root, work, journal).catch((failed) => [` Putting back what was there did not finish (${String(failed?.message || failed)}). It goes on the next time this project is moved.`]));
  }
  await fs.promises.rename(saved, path.join(work, 'done.json'));
  // It is done. Tidying up cannot make it fail any more.
  try {
    if (changedFiles) await fs.promises.writeFile(path.join(work, 'files.json'), JSON.stringify(journal.files.map((item, i) => ({ path: item.path, kept: item.old === null ? null : `old/${i}` })), null, 1));
    await fs.promises.rm(path.join(work, 'new'), { recursive: true, force: true });
    for (const day of await fs.promises.readdir(workOf(root))) if (Date.now() - (await fs.promises.stat(path.join(workOf(root), day))).mtimeMs > KEPT_DAYS * 86_400_000) await fs.promises.rm(path.join(workOf(root), day), { recursive: true, force: true });
  } catch { /* the next move tidies up */ }
  return { kept: changedFiles ? work : '' };
}

/** Commits only this folder had stay reachable, so Git never throws them away. */
async function keepCommits(dir: string, old: Repo, repo: Repo, stamp: string): Promise<void> {
  const names = [...Object.entries(old.refs), ...(HEX.test(old.head) ? [['HEAD', old.head]] : []), ...old.stash.map((item, i) => [`stash/${i}`, item.id])];
  const tips = tipsOf(repo);
  for (const [ref, id] of names) {
    if (tips.includes(id)) continue;
    const { code, out } = await run(dir, ['rev-list', '--max-count=1', '--stdin'], { input: `${id}\n${tips.map((tip) => `^${tip}\n`).join('')}` });
    if (!code && out.trim()) await git(dir, ['update-ref', `refs/prometheus/before-move/${stamp.toLowerCase()}/${ref.replace(/^refs\//, '')}`, id]);
  }
}

async function staged(dir: string, files: string[]): Promise<Map<string, string>> {
  const wanted = new Set(files);
  return new Map(list(await git(dir, ['ls-files', '-s', '-z'])).map((row) => [row.slice(row.indexOf('\t') + 1), row.split(' ')[1]] as const).filter(([file]) => wanted.has(file)));
}

/** Tracked files that do not travel as files. One the owner changed here stays as it is. */
async function fromGit(dir: string, repo: Repo, before: Map<string, string>, held: Set<string>, root: string, work: string, journal: Journal, saved: string): Promise<void> {
  const after = await staged(dir, repo.fromGit);
  const wanted: string[] = [];
  for (const file of new Set([...repo.fromGit, ...before.keys()])) {
    const target = path.join(dir, ...file.split('/'));
    const there = await isFile(dir, file);
    if (there && (held.has(file) || before.get(file) === after.get(file))) continue;
    if (there) {
      if ((await fs.promises.lstat(target)).isSymbolicLink()) await fs.promises.rm(target);
      else {
        // Written down first, so it can be put back.
        const at = journal.files.push({ path: inside(repo.path, file), old: (await hashFile(target)).sha256, new: null }) - 1;
        await writeJson(saved, journal);
        await takeAside(target, path.join(work, 'old', String(at)));
      }
    }
    if (after.has(file)) wanted.push(file);
  }
  if (wanted.length) await git(dir, ['checkout-index', '-z', '--stdin'], { input: wanted.join('\0') });
}

/** Back to what the journal says was there. Safe to repeat from any point. Answers what is kept under another name, because someone saved a newer file. */
async function undo(root: string, work: string, journal: Journal): Promise<string[]> {
  for (const [i, item] of journal.files.entries()) {
    const target = path.join(root, ...item.path.split('/'));
    if (item.old !== null && !await exists(path.join(work, 'old', String(i)))) continue;
    // Only what this put there goes, never what someone saved since.
    const hash = await fs.promises.lstat(target).then((stat) => (stat.isFile() ? hashFile(target).then((found) => found.sha256) : ''), () => '');
    if (hash && (hash === item.new || (item.new === null && journal.repos.length))) { await takeAside(target, path.join(work, 'undone', String(i))); await dropEmpty(root, target); }
  }
  const problems: string[] = [];
  for (const [i, item] of journal.files.entries()) {
    const kept = path.join(work, 'old', String(i));
    if (item.old !== null && await exists(kept)) problems.push(await putBack(kept, path.join(root, ...item.path.split('/')), item.path));
  }
  for (const repo of journal.repos) {
    const dir = path.join(root, repo.path);
    if (repo.made) { if (await exists(path.join(dir, '.git'))) await fs.promises.rename(path.join(dir, '.git'), path.join(work, `git-${crypto.randomBytes(3).toString('hex')}`)); continue; }
    await setShallow(dir, repo.shallow);
    const refs: Record<string, string> = {};
    for (const row of (await git(dir, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)'])).split('\n')) { const [id, ref, link] = row.split(' '); if (id && !link && REF.test(ref)) refs[ref] = id; }
    const stash = (await run(dir, ['reflog', 'show', '--format=%H', 'refs/stash'])).out.split('\n').filter(Boolean).map((id) => ({ id, message: '' }));
    await pointTo(dir, { refs, stash }, repo);
    if (repo.index) { await fs.promises.copyFile(path.join(work, repo.index), path.join(dir, '.git', 'index')); } else await setIndex(dir, null);
    const gone: string[] = [];
    for (const file of repo.fromGit) if (!await exists(path.join(dir, ...file.split('/')))) gone.push(file);
    if (gone.length) await git(dir, ['checkout-index', '-z', '--stdin'], { input: gone.join('\0') });
  }
  await fs.promises.rename(path.join(work, 'journal.json'), path.join(work, 'undone.json'));
  return problems.filter(Boolean);
}

/** Finishes what a crash left half done. */
async function recover(root: string): Promise<void> {
  for (const name of await fs.promises.readdir(workOf(root)).catch(() => [] as string[])) {
    const work = path.join(workOf(root), name);
    const journal = await readJson<Journal>(path.join(work, 'journal.json'));
    if (!journal) continue;
    if (journal.pid !== process.pid && alive(journal.pid)) throw new ComputerError('busy', 'This folder is being updated by a move right now. Try again in a minute.');
    await undo(root, work, journal);
  }
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } }
