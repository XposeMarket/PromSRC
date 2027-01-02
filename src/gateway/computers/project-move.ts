/**
 * Moving a project from one computer to another. Both sides run this code.
 *
 *   survey   what a folder holds: its files, and of each Git repository in it the
 *            branches, position, staged changes and stashes
 *   pack     only what the other side does not have yet, as a few big files
 *   unpack   builds the whole folder beside its place, compares it, and swaps it in
 *
 * Git's data travels as objects and names, never as files of .git: a hook or a
 * setting from another computer must not start to run here. An older folder is
 * never changed: it is set aside in one step, checked once more, and kept until
 * the owner has it deleted. The new one appears only when nothing is left to do, and from then on it
 * is the owner's: nothing takes it back or removes it.
 */
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { readJson, writeJson } from './json-file';
import { HashCache, PROJECT_LIMITS, pinRoot, sameRoot, type Entry, type Index, type Left } from './project-index';
import { ComputerError, canonicalJson, sha256 } from './protocol';
import { hashFile, nameKey, noting, protectedPath } from './safe-files';
import { pathProblem } from './snapshot';

/** More than a copy for commands may hold: a move is rare, and sends a few big files. */
const MOST_FILES = 100_000;
const PART_BYTES = 1024 ** 3;
const SPARE_BYTES = 2 * 1024 ** 3;
/** Local files are copied while nobody can reach the folder, so not more than this. */
const COPY_BYTES = 200 * 1024 ** 2;
/** Many small files, which take long to copy. */
const SPARE = /(^|\/)(node_modules|\.venv|__pycache__|\.cache|\.next)$/i;
const HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;
/** Every name but Git's own notes about work in progress, and what an earlier move kept. */
const REF = /^refs\/(?!(?:prometheus|bisect|rewritten|worktree)\/)[^\s\x00-\x1f\x7f~^:?*[\\/]+\/[^\s\x00-\x1f\x7f~^:?*[\\]+$/;
/** Settings that say where a repository belongs. Nothing here can name a program to run. */
const SETTING = /^(?:remote\.[^\x00-\x1f]+\.(?:url|pushurl|fetch|tagopt)|branch\.[^\x00-\x1f]+\.(?:remote|merge|rebase))$/;
const ADDRESS = /^(?:https?|ssh|git):\/\/[^\s-][^\s]*$|^[\w.-]+@[\w.-]+:[^\s-][^\s]*$/i;
const UNFINISHED: Array<[string, string]> = [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_LOG', 'bisect']];

/** Why another folder of the same repository ("git worktree") is not in a project. It goes on where it is. */
export const OTHER_FOLDER = 'another working folder of its Git repository';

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
  /** Added without content ("git add -N"), and marked as not to be looked at. A tree cannot say that. */
  marks: { intent: string[]; assumed: string[]; skipped: string[] };
  settings: Array<[string, string]>;
  ignore: string;
  /** How Git treats line ends there. Another answer here would show every file as changed. */
  lines: { autocrlf: string; eol: string };
  person: { name: string; email: string };
  /** Large files Git LFS keeps beside the repository, by their content. */
  lfs: Record<string, number>;
};
export type State = { files: Index; repos: Repo[]; left: Left; digest: string; bytes: number;
  /** The digest and which files can be run. Only for comparing a folder with itself, later. */
  seal: string;
  /** Which files can be run. Null on Windows, which does not know. */
  modes: string | null;
  /** Folders with nothing in them. */
  empty: string[];
  /** Which folder on the disk this was. Another one can have its name later. */
  id: string;
  /** Earlier versions of this folder, newest first. Nothing removes them but the owner. */
  kept: Kept[];
  /** This program's own folders. */
  own: string[] };
/** The same without what only matters inside one computer. */
export type WireState = Omit<State, 'files' | 'own'> & { files: Array<Entry & { path: string }> };
/** What the other side has already. */
export type Have = { contents: string[]; repos: Array<{ path: string; tips: string[]; shallow: string[] }> };
type Content = { sha256: string; size: number; part: number; at: number };
type Package = { v: 1; state: WireState; contents: Content[]; packs: string[] };
type Check = () => void;
type Scratch = { dir: string; count: number };
/** What only the older folder has. */
type Local = { name: string; to: string };
/** Another working folder that this move took off its branch: its repository, and Git's name for it. The folder itself can get another name. */
type Detached = { repo: string; name: string };
/** `heavy`: too much to copy, so it moves over when the new folder is in its place. `behind`: has no place there. */
type Note = { v: 1; root: string; pid: number; at: number; phase: 'building' | 'aside' | 'done'; heavy: Local[]; behind: string[]; detached: Detached[] };
/** A folder set aside by a move, what is only in there, and other working folders that are on no branch since then. */
export type Kept = { folder: string; only: string[]; detached: string[] };

/** Null when it is not there. Any other failure is one: a file that cannot be read is not a file that is gone. */
const ifThere = <T>(work: Promise<T>): Promise<T | null> => work.catch((error) => { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null; throw error; });
const exists = async (file: string): Promise<boolean> => Boolean(await ifThere(fs.promises.lstat(file)));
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

const sameRepo = (a: { path: string }) => (b: { path: string }): boolean => nameKey(a.path) === nameKey(b.path);

/** Every other working folder a repository has, by Git's name for it. Also those that are gone. `place` is where its .git belongs. */
async function otherFolders(own: string, place: string): Promise<Array<{ name: string; folder: string }>> {
  const found: Array<{ name: string; folder: string }> = [];
  for (const name of await ifThere(fs.promises.readdir(path.join(own, 'worktrees'))) || []) {
    const link = (await ifThere(fs.promises.readFile(path.join(own, 'worktrees', name, 'gitdir'), 'utf8')) || '').trim();
    if (link) found.push({ name, folder: path.dirname(path.resolve(place, 'worktrees', name, link)) });
  }
  return found;
}
/** The place of `file` in `folder`, or null outside it. */
function placeIn(folder: string, file: string): string | null {
  const name = path.relative(folder, file);
  return path.isAbsolute(name) || name.split(path.sep)[0] === '..' ? null : name.split(path.sep).join('/');
}
/** Whether what a .git file in `dir` names is kept by a repository of this project, also when it says so through a link on the way. */
async function isOwn(root: string, home: string, dir: string, link: string): Promise<boolean> {
  const kept = /(^|\/)\.git\/worktrees\/[^/]+$/i;
  const at = path.resolve(home, dir, link);
  if (kept.test(placeIn(home, at) || '')) return true;
  const real = await ifThere(fs.promises.realpath(at));
  return Boolean(real && kept.test(placeIn(await fs.promises.realpath(root), real) || ''));
}

/** `home` is where the folder belongs. It can be aside for a moment, and Git's own links name that place. */
async function surveyRepo(root: string, home: string, at: string, places: string[], files: Index, left: Left, scratch: Scratch, cache: HashCache): Promise<{ repo: Repo; large: string[] }> {
  const dir = path.join(root, at);
  const own = path.join(dir, '.git');
  const shown = at || 'This project';
  if (await exists(path.join(own, 'index.lock'))) throw new ComputerError('busy', `Git is working in ${shown === 'This project' ? 'this project' : shown} right now. Try again when it is done. If nothing runs there, delete .git/index.lock first.`);
  for (const [name, what] of UNFINISHED) if (await exists(path.join(own, name))) throw new ComputerError('unfinished', `${shown} is in the middle of a ${what}. Finish or abort it first, then move the project.`);
  // Those inside the project were seen on the way through it.
  for (const { folder } of await otherFolders(own, path.join(home, at, '.git'))) {
    const real = await exists(path.join(folder, '.git')) ? await fs.promises.realpath(folder) : '';
    if (real && placeIn(home, real) === null) left.push({ path: real, reason: OTHER_FOLDER });
  }
  const branch = await run(dir, ['symbolic-ref', '-q', 'HEAD']);
  const refs: Record<string, string> = {};
  for (const row of (await git(dir, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)'])).split('\n')) {
    const [id, name, link] = row.split(' ');
    if (id && !link && REF.test(name)) refs[name] = id;
  }
  const repo: Repo = {
    path: at, format: (await git(dir, ['rev-parse', '--show-object-format'])).trim() === 'sha256' ? 'sha256' : 'sha1',
    head: branch.code ? (await git(dir, ['rev-parse', 'HEAD'])).trim() : `ref: ${branch.out.trim()}`, refs, index: null, stash: [],
    shallow: (await ifThere(fs.promises.readFile(path.join(own, 'shallow'), 'utf8')) || '').split('\n').filter(Boolean).sort(), missing: [], fromGit: [], held: [], marks: { intent: [], assumed: [], skipped: [] }, settings: [],
    ignore: (await ifThere(fs.promises.readFile(path.join(own, 'info', 'exclude'), 'utf8')) || '').slice(0, 64_000),
    lines: { autocrlf: await setting(dir, 'core.autocrlf') || 'false', eol: await setting(dir, 'core.eol') || 'native' },
    person: { name: await setting(dir, 'user.name'), email: await setting(dir, 'user.email') }, lfs: {},
  };
  if (!(await run(dir, ['rev-parse', '-q', '--verify', 'refs/stash'])).code) {
    repo.stash = (await git(dir, ['reflog', 'show', '--format=%H%x09%gs', 'refs/stash'])).split('\n').filter(Boolean).map((row) => ({ id: row.split('\t')[0], message: row.slice(row.indexOf('\t') + 1).slice(0, 500) }));
  }

  const tracked = list(await git(dir, ['ls-files', '-s', '-v', '-z']));
  const unmerged = tracked.find((row) => row.slice(0, row.indexOf('\t')).split(' ')[3] !== '0');
  if (unmerged) throw new ComputerError('unfinished', `${inside(at, unmerged.slice(unmerged.indexOf('\t') + 1))} has changes that still have to be merged. Finish that first, then move the project.`);
  // Worked out beside the repository, so looking never writes into it.
  const index = path.join(own, 'index');
  if (await exists(index)) {
    const copy = path.join(scratch.dir, `index-${scratch.count += 1}`);
    await fs.promises.copyFile(index, copy);
    repo.index = (await git(dir, ['write-tree'], { env: { ...beside(own, scratch), GIT_INDEX_FILE: copy } })).trim();
  }
  const staged = new Set(repo.index ? list(await git(dir, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', repo.index], { env: beside(own, scratch) })) : []);

  // Where "Readme" and "README" are one file, Git goes on with the name it knew.
  const real = new Map((await setting(dir, 'core.ignorecase')) === 'true' ? [...files.keys()].map((file) => [nameKey(file), file]) : []);
  for (const row of tracked) {
    const [tag, mode] = row.split(' ');
    const name = row.slice(row.indexOf('\t') + 1);
    const full = inside(at, name);
    // One repository added inside another. Its own history goes along by itself.
    if (mode === '160000' && places.includes(full)) continue;
    if (mode === '160000') throw new ComputerError('submodule', `${full} is a Git submodule. Projects with submodules cannot be moved yet.`);
    const problem = pathProblem(name);
    if (problem) throw new ComputerError('unsafe_path', `"${full.slice(0, 200)}" ${problem} on some computers. Rename it first, then move the project.`);
    const there = files.has(full) ? full : real.get(nameKey(full)) ?? full;
    const entry = files.get(there);
    if (!staged.has(name)) { if (entry) repo.marks.intent.push(name); continue; }
    if (tag === 'h' || tag === 's') repo.marks.assumed.push(name);
    if (/^s$/i.test(tag) && (entry || await isFile(dir, name))) repo.marks.skipped.push(name);
    // A link is a file with its target in it on Windows, and a real link elsewhere. Git makes the right one.
    if (entry && mode !== '120000') { if (process.platform === 'win32') entry.exec = mode === '100755'; continue; }
    files.delete(there);
    if (await isFile(dir, name)) repo.fromGit.push(name);
    else if (/^s$/i.test(tag)) throw new ComputerError('sparse', `${shown} has only some of its files checked out (sparse checkout). Check out all of them first, then move the project.`);
    else repo.missing.push(name);
  }
  if (repo.fromGit.length) {
    const come = new Set(repo.fromGit.map((name) => inside(at, name)));
    for (let i = left.length - 1; i >= 0; i -= 1) if (come.has(left[i].path)) left.splice(i, 1);
    const changed = new Set(list(await git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z'])));
    // Git says nothing about files it was told not to look at.
    const quiet = repo.fromGit.filter((name) => !changed.has(name) && (repo.marks.assumed.includes(name) || repo.marks.skipped.includes(name)));
    const plain: string[] = [];
    for (const name of quiet) if ((await fs.promises.lstat(path.join(dir, ...name.split('/')))).isFile()) plain.push(name);
    if (plain.length) {
      const ids = (await git(dir, ['hash-object', '--stdin-paths'], { input: `${plain.join('\n')}\n` })).split('\n');
      const held = new Map(tracked.map((row) => [row.slice(row.indexOf('\t') + 1), row.split(' ')[2]]));
      for (const [i, name] of plain.entries()) if (held.get(name) !== ids[i]) changed.add(name);
    }
    repo.held = repo.fromGit.filter((name) => changed.has(name));
    left.push(...repo.held.map((name) => ({ path: inside(at, name), reason: 'its latest change; the staged version went along' })));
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
  const kept: string[] = [];
  for (const entry of await ifThere(fs.promises.readdir(large, { recursive: true, withFileTypes: true })) || []) {
    if (!entry.isFile() || !SHA256.test(entry.name)) continue;
    const name = inside(at, `.git/lfs/objects/${entry.name.slice(0, 2)}/${entry.name.slice(2, 4)}/${entry.name}`);
    const found = await cache.entry(root, name);
    if (!found) continue;
    kept.push(name);
    // Its name says what must be in it.
    if (found.sha256 === entry.name) repo.lfs[entry.name] = found.size; else left.push({ path: name, reason: 'a damaged download of Git LFS' });
  }
  return { repo, large: kept };
}
/** As Git sees it: a folder with that name, or the same place through a link, is not that file. */
async function isFile(dir: string, name: string): Promise<boolean> {
  const file = path.join(dir, ...name.split('/'));
  const stat = await ifThere(fs.promises.lstat(file));
  if (!stat || stat.isDirectory()) return false;
  return nameKey(await fs.promises.realpath(path.dirname(file))) === nameKey(path.dirname(file));
}
const lfsFile = (dir: string, id: string): string => path.join(dir, '.git', 'lfs', 'objects', id.slice(0, 2), id.slice(2, 4), id);
const beside = (own: string, scratch: Scratch): NodeJS.ProcessEnv => ({ GIT_OBJECT_DIRECTORY: path.join(scratch.dir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(own, 'objects') });

// ---- what is in a folder ---------------------------------------------------

/** Everything a project has, also what Git ignores: art, builds and saves belong to it. What each computer makes for itself stays. */
async function walkAll(root: string, home: string, others: string[], exclude: string[]): Promise<{ names: string[]; repos: string[]; left: Left; empty: string[]; own: string[] }> {
  const names: string[] = [];
  const empty: string[] = [];
  const own: string[] = [];
  const repos: string[] = [];
  const left: Left = [];
  const out = new Set(exclude.map(nameKey));
  const stack = [''];
  while (stack.length) {
    const dir = stack.pop()!;
    const entries = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true });
    if (!entries.length && dir && !pathProblem(dir)) empty.push(dir);
    const link = dir ? entries.find((entry) => entry.name.toLowerCase() === '.git' && entry.isFile()) : undefined;
    if (link) {
      const to = /^gitdir: (.+)/.exec(await fs.promises.readFile(path.join(root, dir, link.name), 'utf8'))?.[1].trim() || '';
      if (to && (others.includes(dir) || await isOwn(root, home, dir, to))) { left.push({ path: dir, reason: OTHER_FOLDER }); continue; }
    }
    for (const entry of entries) {
      const name = inside(dir, entry.name);
      if (entry.name.toLowerCase() === '.git') {
        if (!entry.isDirectory()) throw new ComputerError('linked_repo', `${dir || 'This project'} is a linked worktree or a submodule of another Git repository, so its history is not in it. Move the main folder of that repository instead.`);
        repos.push(dir);
        continue;
      }
      const blocked = protectedPath(entry.name);
      if (out.has(nameKey(name))) left.push({ path: name, reason: 'left out as asked' });
      else if (/^\.prometheus/i.test(entry.name)) own.push(name);
      else if (blocked) left.push({ path: name, reason: blocked });
      else if (entry.isSymbolicLink()) left.push({ path: name, reason: 'link' });
      else if (entry.isDirectory()) stack.push(name);
      else if (!entry.isFile()) left.push({ path: name, reason: 'not a regular file' });
      else if (pathProblem(name)) left.push({ path: name, reason: pathProblem(name) });
      else names.push(name);
    }
    if (names.length > MOST_FILES) {
      const count = new Map<string, number>();
      for (const name of names) { const top = name.split('/').slice(0, 2).join('/'); count.set(top, (count.get(top) || 0) + 1); }
      const most = [...count].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name);
      throw new ComputerError('too_many_files', `This project has more than ${MOST_FILES} files, most of them in ${most.join(', ')}. If the other computer can make some of these itself, repeat with them in "exclude".`);
    }
  }
  return { names: names.sort(), repos: repos.sort(), left, empty: empty.sort(), own };
}

/** Branches a program fetches by itself, and how files are marked, do not count as a change. */
const digestOf = (files: Index, repos: Repo[]): string => sha256(canonicalJson({
  files: [...files].map(([name, entry]) => [name, entry.sha256]).sort(([a], [b]) => (a < b ? -1 : 1)),
  repos: repos.map(({ path: at, head, refs, index, stash, shallow, missing, marks }) => ({ at, head, index, shallow, marks: Object.values(marks).map((names) => [...names].sort()), stash: stash.map((item) => item.id), missing: [...missing].sort(), refs: Object.fromEntries(Object.entries(refs).filter(([name]) => !name.startsWith('refs/remotes/'))) })),
}));

const modesOf = (files: Index): string => sha256([...files].filter(([, entry]) => entry.exec).map(([name]) => name).sort().join('\n'));
type Compared = { digest: string; modes: string | null; repos: Repo[] };
const hasLarge = (a: Repo[], b: Repo[]): boolean => b.every((repo) => { const own = a.find(sameRepo(repo))?.lfs || {}; return Object.keys(repo.lfs).every((id) => id in own); });
/** Whether `a` is everything `b` is. Windows cannot tell which files can be run, so there that does not count. */
export const holds = (a: Compared, b: Compared): boolean => a.digest === b.digest && (a.modes === null || b.modes === null || a.modes === b.modes) && hasLarge(a.repos, b.repos);

const cleanExclude = (names: unknown): string[] => (Array.isArray(names) ? names : []).map((name) => String(name).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean).map((name) => { if (pathProblem(name)) throw new ComputerError('unsafe_path', `"${name.slice(0, 200)}" in exclude ${pathProblem(name)}.`); return name; });

/** `others` are working folders in it that were known before it was set aside. */
async function surveyWith(root: string, cache: HashCache, exclude: string[], scratch: Scratch, home = root, others: string[] = []): Promise<State> {
  const { names, repos: places, left, empty, own } = await walkAll(root, home, others, exclude);
  const files: Index = new Map();
  const seen = new Map<string, string>();
  let bytes = 0;
  for (const name of names) {
    const key = nameKey(name);
    if (seen.has(key)) throw new ComputerError('name_collision', `"${name}" and "${seen.get(key)}" are the same name on some computers.`);
    seen.set(key, name);
    const entry = await cache.entry(root, name);
    if (!entry) {
      if (await exists(path.join(root, ...name.split('/')))) throw new ComputerError('changed', `"${name}" could not be read. Try again.`);
      continue;
    }
    if (entry.size > PROJECT_LIMITS.fileBytes) { left.push({ path: name, reason: 'too large' }); continue; }
    files.set(name, entry);
    bytes += entry.size;
    if (bytes > PROJECT_LIMITS.bytes) throw new ComputerError('too_large', 'This project is larger than 60 GB. Use "exclude" to leave folders out.');
  }
  const known = new Set(files.keys());
  const repos: Repo[] = [];
  for (const at of places) {
    const { repo, large } = await surveyRepo(root, home, at, places, files, left, scratch, cache);
    repos.push(repo);
    for (const name of large) known.add(name);
  }
  await cache.save(known);
  const [digest, modes] = [digestOf(files, repos), process.platform === 'win32' ? null : modesOf(files)];
  return { files, repos, left, empty, own, id: '', kept: [], digest, modes, seal: sha256(`${digest} ${modes ?? ''}`), bytes };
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
    await recover(root);
    if (!(await ifThere(fs.promises.readdir(root)))?.length) return null;
    const pinned = await pinRoot(root);
    const state = await withScratch(shop.temp, (scratch) => surveyWith(root, cacheFor(shop, root), cleanExclude(exclude), scratch));
    state.id = pinned.id;
    state.kept = await keptOf(root);
    // It can be renamed or replaced while it is looked at.
    await sameRoot(pinned);
    return state;
  });
}
const rows = (files: Index): WireState['files'] => [...files].map(([name, { size, sha256: hash, exec }]) => ({ path: name, size, sha256: hash, exec }));
export const toWire = ({ own: _own, ...state }: State): WireState => ({ ...state, files: rows(state.files) });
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

/** Puts into `into` what is missing on the other side. The folder must still be as it was seen: `seal`. */
export function pack(shop: Workshop, root: string, input: { exclude?: unknown; have: Have; seal: string; into: string; check?: Check }): Promise<string[]> {
  const check = input.check || (() => { /* nothing ends it early */ });
  return inTurn(root, () => withScratch(shop.temp, async (scratch) => {
    const state = await surveyWith(root, cacheFor(shop, root), cleanExclude(input.exclude), scratch);
    if (state.seal !== input.seal) throw new ComputerError('changed', 'Files in the project changed just now. Try again when nothing is writing there.');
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
      const theirs = input.have.repos.find(sameRepo(repo));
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
  for (const row of array(raw, MOST_FILES, 'files')) {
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
    marks: { intent: inRepo(raw.marks?.intent), assumed: inRepo(raw.marks?.assumed), skipped: inRepo(raw.marks?.skipped) },
    settings: array(raw.settings, 5_000, 'settings').map(([key, value]) => { if (!SETTING.test(key) || /[\x00-\x1f]/.test(value) || (/\.(url|pushurl)$/.test(key) && !ADDRESS.test(value))) throw bad('a setting'); return [String(key), String(value)]; }),
    ignore: String(raw.ignore || '').slice(0, 64_000),
    lines: { autocrlf: /^(true|false|input)$/.test(raw.lines?.autocrlf) ? raw.lines.autocrlf : 'false', eol: /^(lf|crlf|native)$/.test(raw.lines?.eol) ? raw.lines.eol : 'native' },
    person: { name: text(raw.person?.name, 200), email: text(raw.person?.email, 200) },
  };
}

async function readPackage(from: string): Promise<{ files: Index; repos: Repo[]; digest: string; modes: string | null; empty: string[]; contents: Map<string, Content>; packs: string[] }> {
  const raw = await readJson<Package>(path.join(from, 'project.json'));
  if (raw?.v !== 1) throw bad('a list');
  const files = readFiles(raw.state?.files);
  const repos = array(raw.state?.repos, 200, 'repositories').map(readRepo);
  if (new Set(repos.map((repo) => nameKey(repo.path))).size !== repos.length) throw bad('a repository twice');
  const contents = new Map<string, Content>();
  for (const item of array(raw.contents, MOST_FILES * 2, 'contents')) {
    if (!SHA256.test(item?.sha256) || ![item.size, item.part, item.at].every((n) => Number.isSafeInteger(n) && n >= 0)) throw bad('contents');
    contents.set(item.sha256, item);
  }
  const packs = array(raw.packs, 200, 'packs').map((item, i) => { if (item !== '' && item !== `git-${i}.pack`) throw bad('a pack'); return item as string; });
  const digest = digestOf(files, repos);
  if (packs.length !== repos.length || digest !== raw.state.digest) throw bad('a fingerprint');
  const empty = array(raw.state.empty, MOST_FILES, 'folders').map(name);
  if (empty.some((dir) => protectedPath(dir))) throw bad('a folder');
  return { files, repos, digest, modes: raw.state.modes === null ? null : modesOf(files), empty, contents, packs };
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
async function takeObjects(dir: string, repo: Repo, file: string): Promise<void> {
  if (file) await git(dir, ['index-pack', '--stdin', '--fix-thin'], { from: file });
  const tips = [...tipsOf(repo), ...(repo.index ? [repo.index] : [])];
  if (tips.length) await git(dir, ['rev-list', '--objects', '--quiet', '--stdin'], { input: `${tips.join('\n')}\n` });
}

async function settings(dir: string, repo: Repo, fresh: boolean): Promise<void> {
  const known = new Set(fresh ? [] : list((await run(dir, ['config', '--local', '--null', '--name-only', '--list'])).out));
  for (const [key, value] of repo.settings) if (!known.has(key)) await git(dir, ['config', '--local', '--add', key, value]);
  if ((await setting(dir, 'core.autocrlf') || 'false') !== repo.lines.autocrlf) await git(dir, ['config', '--local', 'core.autocrlf', repo.lines.autocrlf]);
  if ((await setting(dir, 'core.eol') || 'native') !== repo.lines.eol) await git(dir, ['config', '--local', 'core.eol', repo.lines.eol]);
  for (const key of ['name', 'email'] as const) if (repo.person[key] && !await setting(dir, `user.${key}`)) await git(dir, ['config', '--local', `user.${key}`, repo.person[key]]);
  // Its hooks go into this repository, whatever is set for all of them.
  if (Object.keys(repo.lfs).length) await run(dir, ['-c', `core.hooksPath=${path.join(dir, '.git', 'hooks')}`, 'lfs', 'install', '--local']);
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

/** What a tree cannot say about the files in it. */
async function mark(dir: string, { intent, assumed, skipped }: Repo['marks']): Promise<void> {
  if (intent.length) await git(dir, ['--literal-pathspecs', 'add', '-N', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: intent.join('\0') });
  if (assumed.length) await git(dir, ['update-index', '-z', '--assume-unchanged', '--stdin'], { input: `${assumed.join('\0')}\0` });
  if (skipped.length) await git(dir, ['update-index', '-z', '--skip-worktree', '--stdin'], { input: `${skipped.join('\0')}\0` });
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

// ---- putting it in place -----------------------------------------------------

const yardOf = (root: string): string => path.join(path.dirname(root), '.prometheus-moves');
const save = (work: string, note: Note): Promise<void> => writeJson(path.join(work, 'move.json'), note);
const remove = (dir: string): Promise<void> => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10 });

/** One step on the same disk, to a place where nothing is. Windows refuses while a virus scanner reads new files, or a program works in the folder. */
async function shift(from: string, to: string, attempts = 40): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await fs.promises.rename(from, to); } catch (error: any) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      if (attempt >= attempts) throw new ComputerError('in_use', `A program still uses ${from}, so it could not be replaced. Close editors, terminals and programs that have it open, then try again.`);
      await pause(250);
    }
  }
}

async function weigh(dir: string): Promise<number> {
  let bytes = 0;
  for (const entry of await fs.promises.readdir(dir, { recursive: true, withFileTypes: true })) if (entry.isFile()) bytes += (await ifThere(fs.promises.lstat(path.join(entry.parentPath, entry.name))))?.size || 0;
  return bytes;
}

type Wanted = Awaited<ReturnType<typeof readPackage>>;
/** The whole project in a new folder: from the package, and from the older folder what is the same there. */
async function build(shop: Workshop, dir: string, wanted: Wanted, from: string, root: string, now: State | null, exclude: string[], stamp: string, check: Check): Promise<void> {
  const here = new Map<string, Found>();
  for (const [file, entry] of now?.files || []) here.set(entry.sha256, { file: path.join(root, ...file.split('/')), at: 0, size: entry.size });
  for (const repo of now?.repos || []) for (const [id, size] of Object.entries(repo.lfs)) if (!here.has(id)) here.set(id, { file: lfsFile(path.join(root, repo.path), id), at: 0, size });
  const put = async (hash: string, target: string, exec: boolean): Promise<void> => {
    const item = wanted.contents.get(hash);
    const source = item ? { file: path.join(from, `files-${item.part}.bin`), at: item.at, size: item.size } : here.get(hash);
    if (!source) throw new ComputerError('incomplete', `"${path.basename(target)}" did not arrive.`);
    await place(source, hash, target, exec, check);
  };
  const olds = wanted.repos.map((repo) => now?.repos.find(sameRepo(repo)));
  await fs.promises.mkdir(dir);
  for (const [i, repo] of wanted.repos.entries()) {
    check();
    const at = path.join(dir, repo.path);
    // Its hooks, settings and older commits are this computer's own: they come from the folder that was here.
    if (olds[i]) await fs.promises.cp(path.join(root, olds[i]!.path, '.git'), path.join(at, '.git'), { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE, filter: (name) => !/\.lock$|fsmonitor--daemon/.test(path.basename(name)) });
    else await init(at, repo);
    if (canonicalJson(olds[i]?.shallow || []) !== canonicalJson(repo.shallow)) await setShallow(at, repo.shallow);
    await takeObjects(at, repo, wanted.packs[i] && path.join(from, wanted.packs[i]));
  }
  for (const [file, entry] of wanted.files) {
    const target = path.join(dir, ...file.split('/'));
    const was = now?.files.get(file);
    await put(entry.sha256, target, entry.exec || (wanted.modes === null && was?.exec === true));
    // A file that did not change keeps its time, so nothing is built again for it.
    if (was?.sha256 === entry.sha256) { const stat = await ifThere(fs.promises.lstat(path.join(root, ...file.split('/')))); if (stat) { await fs.promises.utimes(target, stat.atime, stat.mtime); if (!(stat.mode & 0o200)) await fs.promises.chmod(target, stat.mode); } }
  }
  for (const name of wanted.empty) await fs.promises.mkdir(path.join(dir, ...name.split('/')), { recursive: true });
  for (const [i, repo] of wanted.repos.entries()) {
    for (const id of Object.keys(repo.lfs)) {
      if (id in (olds[i]?.lfs || {})) continue;
      await fs.promises.rm(lfsFile(path.join(dir, repo.path), id), { force: true });
      await put(id, lfsFile(path.join(dir, repo.path), id), false);
    }
  }
  for (const [i, repo] of wanted.repos.entries()) {
    check();
    const at = path.join(dir, repo.path);
    const old = olds[i];
    await settings(at, repo, !old);
    if (old) await keepCommits(at, old, repo, stamp);
    await pointTo(at, old || { refs: {}, stash: [] }, repo);
    await setIndex(at, repo.index);
    if (repo.fromGit.length) await git(at, ['checkout-index', '-z', '--stdin'], { input: repo.fromGit.join('\0') });
    await mark(at, repo.marks);
    await refresh(at);
  }
  const cache = path.join(shop.temp, 'hashes', `building-${stamp}.json`);
  try {
    const built = await withScratch(shop.temp, (scratch) => surveyWith(dir, new HashCache(cache), exclude, scratch, root));
    if (!holds(built, wanted)) throw new ComputerError('not_same', 'The finished copy is not exactly the project that was sent, so it was not used.');
  } finally { await fs.promises.rm(cache, { force: true }); }
}

/**
 * `expect` is the seal of what the folder there must still hold, or null when there must be nothing.
 * Answers where the older folder is kept. A survey says what is only in there.
 */
export function unpack(shop: Workshop, root: string, input: { from: string; expect: string | null; exclude?: unknown; check?: Check }): Promise<{ kept: string }> {
  const check = input.check || (() => { /* nothing ends it early */ });
  return inTurn(root, async () => {
    await recover(root);
    const wanted = await readPackage(input.from);
    const exclude = cleanExclude(input.exclude);
    const look = (dir: string, others?: string[]): Promise<State> => withScratch(shop.temp, (scratch) => surveyWith(dir, cacheFor(shop, root), exclude, scratch, root, others));
    const changed = (): ComputerError => new ComputerError('changed', 'Files in the folder there changed just now, so nothing was replaced. Try again.');
    const occupied = Boolean((await ifThere(fs.promises.readdir(root)))?.length);
    if (input.expect === null && occupied) throw new ComputerError('exists', `There is something in ${root} now, so the project was not put there.`);
    const now = input.expect !== null && occupied ? await look(root) : null;
    if (input.expect !== null && now?.seal !== input.expect) throw changed();
    const lost = now?.repos.find((repo) => !wanted.repos.some(sameRepo(repo)));
    if (lost) throw new ComputerError('lost_history', `${lost.path || 'The project'} has a Git history there, but no longer on the computer it comes from. Nothing was replaced.`);
    if (now) await foldersCanStay(root, root, now, wanted);

    const work = await ownPlace(yardOf(root));
    const stamp = path.basename(work);
    const [old, fresh] = [path.join(work, 'old'), path.join(work, 'new')];
    const note: Note = { v: 1, root, pid: process.pid, at: Date.now(), phase: 'building', heavy: [], behind: [], detached: [] };
    try {
      await fs.promises.writeFile(path.join(yardOf(root), '.gitignore'), IGNORE, { flag: 'wx' }).catch((error) => { if (error?.code !== 'EEXIST') throw error; });
      await save(work, note);
      let bytes = [...wanted.files.values()].reduce((sum, entry) => sum + entry.size, 0) + await weigh(input.from);
      for (const repo of now?.repos || []) bytes += await weigh(path.join(root, repo.path, '.git'));
      await enoughRoom(work, bytes);
      await build(shop, fresh, wanted, input.from, root, now, exclude, stamp, check);
      if (now) await foldersCanStay(root, root, now, wanted, fresh);
      check();
      note.phase = 'aside';
      await save(work, note);
      if (now) {
        await shift(root, old);
        // Nobody can reach either folder by its name now. What was saved until this moment counts.
        const was = await look(old, innerFolders(now));
        if (was.seal !== input.expect) throw changed();
        await foldersCanStay(old, root, was, wanted, fresh);
        for (const repo of was.repos) note.detached.push(...await carryFolders(old, fresh, root, repo, wanted.repos.find(sameRepo(repo))!));
        const locals = await localsOf(old, was, wanted);
        note.heavy = locals.heavy;
        note.behind = [...locals.behind, ...await copyLocals(root, old, fresh, locals.over, locals.copy)];
        await save(work, note);
      }
      await expose(root, work);
    } catch (error) { throw await giveBack(root, work, note, error); }

    // It is done. Nothing after this can make it fail any more, and what is not done is told by every survey.
    for (const item of note.heavy) await bringOver(old, root, item).catch(() => { /* it stays in the kept folder */ });
    await (now ? save(work, { ...note, phase: 'done' }) : tidy(root, work)).catch(() => { /* the next look does it */ });
    return { kept: now ? old : '' };
  });
}

const IGNORE = '*\n';

/** A folder nobody had before. One that is there can be an earlier version of some project. */
async function ownPlace(yard: string): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const work = path.join(yard, crypto.randomBytes(4).toString('hex'));
    await fs.promises.mkdir(yard, { recursive: true });
    try { await fs.promises.mkdir(work); return work; } catch (error: any) {
      // Taken; or another move just removed the empty yard.
      if (!['EEXIST', 'ENOENT'].includes(error?.code) || attempt >= 20) throw error;
    }
  }
}

/** The new folder at its place. This is the last step of a move. */
async function expose(root: string, work: string): Promise<void> {
  // Only an empty folder goes. Anything that came in meanwhile stays.
  await ifThere(fs.promises.rmdir(root)).catch(() => { /* seen in the next line */ });
  if (await exists(root)) throw twoFolders(root, work, await exists(path.join(work, 'old')));
  await shift(path.join(work, 'new'), root);
}

const twoFolders = (root: string, work: string, had: boolean): ComputerError => (had
  ? new ComputerError('two_folders', `A move was interrupted, and there is another folder at ${root} now. What was there before is in ${path.join(work, 'old')}. Put the folder at ${root} somewhere else and try again: then the one from before comes back.`)
  : new ComputerError('exists', `There is something in ${root} now, so the project was not put there.`));

/** Everything as it was. The new folder never appeared, so nothing in it is anyone's work. */
async function giveBack(root: string, work: string, note: Note, error: unknown): Promise<unknown> {
  const old = path.join(work, 'old');
  try { await undo(root, work, note); return error; } catch {
    // The next look at this folder does what could not be done now.
    return await exists(old).catch(() => true) && (error as ComputerError)?.code !== 'two_folders' ? noting(error, [` What was in ${root} is in ${old} for the moment; the next move puts it back.`]) : error;
  }
}
async function undo(root: string, work: string, note: Note): Promise<void> {
  const [old, fresh] = [path.join(work, 'old'), path.join(work, 'new')];
  if (await exists(old)) {
    await ifThere(fs.promises.rmdir(root)).catch(() => { /* seen in the next line */ });
    if (await exists(root)) throw twoFolders(root, work, true);
    await shift(old, root);
  }
  await tidy(root, work);
}

/** Other working folders inside the project. */
const innerFolders = (state: State): string[] => state.left.filter((item) => item.reason === OTHER_FOLDER && !path.isAbsolute(item.path)).map((item) => item.path);
/** The branch a working folder is on, also one without a commit yet. Empty when it is on none. */
const branchOf = async (own: string, name: string): Promise<string> => /^ref: (refs\/heads\/.+)/.exec(await ifThere(fs.promises.readFile(path.join(own, 'worktrees', name, 'HEAD'), 'utf8')) || '')?.[1].trim() || '';
/** The name a branch has here. "Topic" and "topic" are one branch where they are one file. */
async function branchNames(dir: string): Promise<(refs: Record<string, string>, ref: string) => string> {
  const one = (await setting(dir, 'core.ignorecase')) === 'true';
  return (refs, ref) => (ref in refs ? ref : one && ref ? Object.keys(refs).find((name) => nameKey(name) === nameKey(ref)) || '' : '');
}

/** Other working folders go on with what comes here. One that cannot stops the move, before anything is replaced. `at` is where the older project is now, `fresh` the finished new one. */
async function foldersCanStay(at: string, home: string, was: State, wanted: Wanted, fresh = ''): Promise<void> {
  const inners = new Set(innerFolders(was));
  for (const repo of was.repos) {
    const next = wanted.repos.find(sameRepo(repo))!;
    const own = path.join(at, repo.path, '.git');
    const named = await branchNames(path.join(at, repo.path));
    for (const { name, folder } of await otherFolders(own, path.join(home, repo.path, '.git'))) {
      const inner = placeIn(home, folder);
      if (!await exists(path.join(inner === null ? folder : path.join(at, inner), '.git'))) continue;
      if (inner !== null) inners.add(inner);
      // Ending one of these sets the branch it began on, whatever is on that branch by then.
      for (const [file, what] of UNFINISHED) if (/^(rebase|bisect)$/.test(what) && await exists(path.join(own, 'worktrees', name, file))) throw new ComputerError('unfinished', `${folder}, another working folder of this project's Git repository, is in the middle of a ${what}. Finish or abort it there first, then move the project. Nothing was replaced.`);
      const ref = await branchOf(own, name);
      if (ref && !named(repo.refs, ref) && named({ ...next.refs, [next.head.replace(/^ref: /, '')]: '' }, ref)) throw new ComputerError('branch_taken', `${folder}, another working folder of this project's Git repository, is on a new branch "${ref.slice('refs/heads/'.length)}" without a commit, and the project comes with a branch of that name. Commit there or give that branch another name, then move the project. Nothing was replaced.`);
    }
  }
  // One in something that stays here as a whole goes along with that, or not at all.
  const whole = (name: string): string => [...was.left.map((item) => item.path), ...was.own].find((item) => nameKey(`${name}/`).startsWith(nameKey(`${item}/`))) || name;
  if (fresh) for (const name of inners) if (!await isFree(fresh, whole(name))) throw new ComputerError('folder_taken', `The project comes with files in ${whole(name)}, where another working folder of its Git repository is on this computer. Move that one with "git worktree move", or rename the folder where the project is now, then move the project. Nothing was replaced.`);
}

/** What Git keeps of each is taken as it is now, because work in them did not stop while the new one was built. */
async function carryFolders(old: string, fresh: string, root: string, was: Repo, repo: Repo): Promise<Detached[]> {
  const [from, to] = [path.join(old, was.path, '.git'), path.join(fresh, repo.path, '.git')];
  await remove(path.join(to, 'worktrees'));
  if (!await exists(path.join(from, 'worktrees'))) return [];
  await fs.promises.cp(path.join(from, 'worktrees'), path.join(to, 'worktrees'), { recursive: true, verbatimSymlinks: true, filter: (name) => !/\.lock$/.test(name) });
  for (const store of ['objects', 'lfs/objects']) {
    // An index names a pack only when all of it is there.
    const names = (await ifThere(fs.promises.readdir(path.join(from, store), { recursive: true })) || []).map((name) => name.split(path.sep).join('/')).filter((name) => /^(?:(?:[0-9a-f]{2}\/){1,2}[0-9a-f]{38,64}|pack\/pack-[^/]+)$/.test(name)).sort((a, b) => Number(a.endsWith('.idx')) - Number(b.endsWith('.idx')));
    for (const name of names) {
      if (await exists(path.join(to, store, name))) continue;
      await fs.promises.mkdir(path.dirname(path.join(to, store, name)), { recursive: true });
      await fs.promises.copyFile(path.join(from, store, name), path.join(to, store, name));
    }
  }
  const detached: Detached[] = [];
  const named = await branchNames(path.join(fresh, repo.path));
  for (const { name } of await otherFolders(from, path.join(root, was.path, '.git'))) {
    const ref = await branchOf(to, name);
    const id = was.refs[named(was.refs, ref)];
    // On a branch that is another one now, or is written otherwise, all its files would look changed. On one that the project itself is on, both would write it.
    if (!id || (repo.refs[ref] === id && !named({ [repo.head.replace(/^ref: /, '')]: '' }, ref))) continue;
    await git(path.join(fresh, repo.path), ['update-ref', '--no-deref', `worktrees/${name}/HEAD`, id]);
    detached.push({ repo: repo.path, name });
  }
  return detached;
}

/** What to do with everything that is only in the older folder, or is another there. */
async function localsOf(old: string, was: State, wanted: Wanted): Promise<{ over: Local[]; copy: Local[]; heavy: Local[]; behind: string[] }> {
  const result = { over: [] as Local[], copy: [] as Local[], heavy: [] as Local[], behind: [] as string[] };
  const names = (pick: (repo: Repo) => string[]): Set<string> => new Set(wanted.repos.flatMap((repo) => pick(repo).map((name) => nameKey(inside(repo.path, name)))));
  const [fromGit, missing] = [names((repo) => repo.fromGit), names((repo) => repo.missing)];
  const moved = was.repos.flatMap((repo) => { const now = wanted.repos.find(sameRepo(repo)); return now && now.path !== repo.path ? [[`${repo.path}/`, `${now.path}/`]] : []; });
  for (const name of new Set([...was.left.map((item) => item.path), ...was.own])) {
    // Another working folder beside the project.
    if (path.isAbsolute(name)) continue;
    const stat = await ifThere(fs.promises.lstat(path.join(old, ...name.split('/'))));
    if (!stat) continue;
    const [before, after] = moved.find(([start]) => name.startsWith(start)) || ['', ''];
    const item = { name, to: after + name.slice(before.length) };
    // Git has a version of it, and this computer its own: that one stays in use here.
    if (fromGit.has(nameKey(name))) { if (stat.isFile()) result.over.push(item); else result.behind.push(name); }
    // The project has it no more. It is not brought back, and not kept secret either.
    else if (missing.has(nameKey(name))) result.behind.push(name);
    else if (!stat.isSymbolicLink() && (SPARE.test(name) || (stat.isDirectory() ? await weigh(path.join(old, ...name.split('/'))) : stat.size) > COPY_BYTES)) result.heavy.push(item);
    else result.copy.push(item);
  }
  return result;
}

/** Whether something can go to `name` in a folder: nothing is there, and no link leads away from it. */
async function isFree(root: string, name: string): Promise<boolean> {
  const to = path.join(root, ...name.split('/'));
  if (await exists(to)) return false;
  for (let at = path.dirname(to); at !== root; at = path.dirname(at)) { const stat = await ifThere(fs.promises.lstat(at)); if (stat && !stat.isDirectory()) return false; }
  return true;
}

/** Copies, so the older folder stays whole and the new one can be thrown away until it is in its place. Answers what has none. */
async function copyLocals(root: string, old: string, fresh: string, over: Local[], copy: Local[]): Promise<string[]> {
  const behind: string[] = [];
  for (const item of over) {
    const to = path.join(fresh, ...item.to.split('/'));
    if (await isFile(fresh, item.to) && (await fs.promises.lstat(to)).isFile()) await fs.promises.copyFile(path.join(old, ...item.name.split('/')), to);
    else behind.push(item.name);
  }
  for (const item of copy) {
    const to = path.join(fresh, ...item.to.split('/'));
    if (!await isFree(fresh, item.to)) { behind.push(item.name); continue; }
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await copyOne(root, old, item.name, to, behind);
  }
  return behind;
}

/** One item with all in it. Links stay links; one that cannot be made goes to `behind`. */
async function copyOne(root: string, old: string, name: string, to: string, behind: string[]): Promise<void> {
  const from = path.join(old, ...name.split('/'));
  const stat = await fs.promises.lstat(from);
  if (stat.isDirectory()) {
    await fs.promises.mkdir(to);
    for (const entry of await fs.promises.readdir(from)) await copyOne(root, old, `${name}/${entry}`, path.join(to, entry), behind);
  } else if (stat.isSymbolicLink()) {
    const link = await fs.promises.readlink(from);
    // Windows lets everyone make junctions to folders, and only some accounts other links. One into the project itself leads nowhere just now.
    const target = path.resolve(path.dirname(path.join(root, ...name.split('/'))), link);
    const within = path.relative(root, target);
    const now = within === '' || (!within.startsWith('..') && !path.isAbsolute(within)) ? path.join(old, within) : target;
    const junction = process.platform === 'win32' && await fs.promises.stat(now).then((found) => found.isDirectory(), () => false);
    if (!await (junction ? fs.promises.symlink(target, to, 'junction') : fs.promises.symlink(link, to)).then(() => true, () => false)) behind.push(name);
  } else if (stat.isFile()) {
    await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
    await fs.promises.utimes(to, stat.atime, stat.mtime);
  } else behind.push(name);
}

/** In one step, and never over something that is there. */
async function bringOver(old: string, root: string, item: Local): Promise<boolean> {
  const [from, to] = [path.join(old, ...item.name.split('/')), path.join(root, ...item.to.split('/'))];
  if (!await isFree(root, item.to)) return false;
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  // A folder cannot replace one with something in it. A file could, so it gets a second name first.
  if ((await fs.promises.lstat(from)).isDirectory()) await shift(from, to, 8);
  else { await fs.promises.link(from, to); await fs.promises.rm(from, { force: true }).catch(() => { /* only a second name */ }); }
  return true;
}

/** Whether something of `kept` is not in `used`, or is another there. More in `used` is no loss. */
async function onlyIn(kept: string, used: string): Promise<boolean> {
  const [one, two] = [await ifThere(fs.promises.lstat(kept)), await ifThere(fs.promises.lstat(used))];
  if (!one) return false;
  if (one.isSymbolicLink()) return !two?.isSymbolicLink() || await fs.promises.readlink(kept) !== await fs.promises.readlink(used);
  if (one.isDirectory()) {
    if (!two?.isDirectory()) return true;
    for (const name of await fs.promises.readdir(kept)) if (await onlyIn(path.join(kept, name), path.join(used, name))) return true;
    return false;
  }
  return !(one.isFile() && two?.isFile() && one.size === two.size && (await hashFile(kept)).sha256 === (await hashFile(used)).sha256);
}

/** What is only in the folders that were set aside here. */
async function keptOf(root: string): Promise<Kept[]> {
  const kept: Array<Kept & { at: number }> = [];
  for (const { work, note } of await notes(root)) {
    const folder = path.join(work, 'old');
    if (nameKey(note.root) !== nameKey(root) || !await exists(folder)) continue;
    const only: string[] = [];
    for (const name of [...note.behind, ...note.heavy.map((item) => item.name)]) if (await onlyIn(path.join(folder, ...name.split('/')), path.join(root, ...name.split('/')))) only.push(name);
    const detached: string[] = [];
    for (const item of note.detached) {
      const own = path.join(root, item.repo, '.git');
      const found = (await otherFolders(own, own)).find((other) => other.name === item.name);
      if (found && !await branchOf(own, item.name)) detached.push(found.folder);
    }
    kept.push({ folder, only, detached, at: note.at });
  }
  return kept.sort((a, b) => b.at - a.at).map(({ folder, only, detached }) => ({ folder, only, detached }));
}

/** Only for a move that has nothing to keep. */
async function tidy(root: string, work: string): Promise<void> {
  await remove(path.join(work, 'new'));
  await remove(work);
  const yard = yardOf(root);
  if ((await fs.promises.readdir(yard)).some((name) => name !== '.gitignore') || await fs.promises.readFile(path.join(yard, '.gitignore'), 'utf8') !== IGNORE) return;
  await fs.promises.rm(path.join(yard, '.gitignore'), { force: true });
  await fs.promises.rmdir(yard);
}

async function notes(root: string): Promise<Array<{ work: string; note: Note }>> {
  const found: Array<{ work: string; note: Note }> = [];
  for (const name of await ifThere(fs.promises.readdir(yardOf(root))) || []) {
    const work = path.join(yardOf(root), name);
    const note = /^[0-9a-f]{8}$/.test(name) ? await readJson<Note>(path.join(work, 'move.json')) : null;
    if (note?.v === 1 && [note.heavy, note.behind, note.detached].every(Array.isArray)) found.push({ work, note });
  }
  return found;
}

/** Finishes what a crash left half done. Where the new folder is says how far it came, so this can be repeated. */
async function recover(root: string): Promise<void> {
  for (const { work, note } of await notes(root)) {
    if (nameKey(note.root) !== nameKey(root) || note.phase === 'done') continue;
    // Another program with that number after two hours is not the one that wrote this.
    if (note.pid !== process.pid && Date.now() - note.at < 2 * 3_600_000 && alive(note.pid)) throw new ComputerError('busy', 'This folder is being updated by a move right now. Try again in a minute.');
    // The new folder appeared: only the word of it is missing.
    if (await exists(path.join(work, 'old')) && !await exists(path.join(work, 'new'))) await save(work, { ...note, phase: 'done' });
    else await undo(root, work, note);
  }
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } }
