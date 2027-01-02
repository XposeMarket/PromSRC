/**
 * Exact saved-file snapshots: what Home sends, what the executor writes, and
 * which files a job changed. Bytes are never normalised. Both sides validate
 * every path, because each side treats the other's list as untrusted input.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { ComputerError, LIMITS, sha256, type FileEntry } from './protocol';

export type Snapshot = {
  files: FileEntry[];
  omitted: Array<{ path: string; reason: string }>;
  data: Map<string, Buffer>;
};

const MOST_BACK = `at most ${LIMITS.returnedFiles} files and ${LIMITS.returnedBytes / 1048576} MB come back from one job`;

export const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn', '.venv', '__pycache__', '.cache', '.next', '.aws', '.ssh', '.gnupg', '.prometheus', '.prometheus-moves']);
const SECRET_FILES = /^(\.env(\..+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|vault\.(key|enc)|vault\.key\.enc|credentials(\.json)?|cookies(\.sqlite)?|.+\.(pem|key|p12|pfx|keystore|jks|mobileprovision))$/i;
const ENV_TEMPLATE = /^\.env\.(example|sample|template)$/i;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export function secretName(name: string): boolean {
  return SECRET_FILES.test(name) && !ENV_TEMPLATE.test(name);
}

/** '' when the relative path is safe to create on Windows, macOS and Linux. */
export function pathProblem(relative: string): string {
  if (typeof relative !== 'string' || !relative || relative.length > 400) return 'is empty or too long';
  if (relative.startsWith('/') || /[\\:*?"<>|\x00-\x1f\x7f]/.test(relative)) return 'uses characters that are not portable';
  if (/\p{Surrogate}/u.test(relative)) return 'is not readable text';
  for (const part of relative.split('/')) {
    if (!part || part === '.' || part === '..') return 'leaves its folder';
    if (/[. ]$/.test(part)) return 'ends with a dot or space';
    if (WINDOWS_RESERVED.test(part)) return 'uses a reserved name';
  }
  return '';
}

export function validateFiles(files: FileEntry[], limits: { files: number; bytes: number }): void {
  if (!Array.isArray(files) || files.length > limits.files) throw new ComputerError('too_many_files', `A job can carry at most ${limits.files} files.`);
  const seen = new Map<string, string>();
  const dirs = new Set<string>();
  let total = 0;
  for (const file of files) {
    const problem = pathProblem(file?.path);
    if (problem) throw new ComputerError('unsafe_path', `"${String(file?.path).slice(0, 200)}" ${problem}.`);
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.sha256) || typeof file.exec !== 'boolean') {
      throw new ComputerError('bad_manifest', `The file list entry for "${file.path}" is invalid.`);
    }
    total += file.size;
    const key = file.path.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new ComputerError('name_collision', `"${file.path}" and "${seen.get(key)}" are the same name on some computers.`);
    seen.set(key, file.path);
    for (let at = key.lastIndexOf('/'); at > 0; at = key.lastIndexOf('/', at - 1)) dirs.add(key.slice(0, at));
  }
  for (const [key, name] of seen) if (dirs.has(key)) throw new ComputerError('name_collision', `"${name}" is both a file and a folder.`);
  if (total > limits.bytes) throw new ComputerError('too_large', `A job can carry at most ${Math.round(limits.bytes / 1048576)} MB.`);
}

function git(root: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.fsmonitor=false', '-C', root, ...args], { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 30_000 }, (error, stdout) => resolve(error ? null : stdout));
  });
}

type Listing = { paths: string[]; omitted: Snapshot['omitted']; gitExec: Map<string, boolean> | null };

export async function walk(root: string, most = LIMITS.files * 4): Promise<Pick<Listing, 'paths' | 'omitted'>> {
  const paths: string[] = [];
  const omitted: Snapshot['omitted'] = [];
  const stack = [''];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of await fs.promises.readdir(path.join(root, dir), { withFileTypes: true })) {
      const relative = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) omitted.push({ path: relative, reason: 'link' });
      else if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) omitted.push({ path: `${relative}/`, reason: 'not copied' });
        else stack.push(relative);
      } else if (entry.isFile()) paths.push(relative);
      else omitted.push({ path: relative, reason: 'not a regular file' });
      if (paths.length > most) throw new ComputerError('too_many_files', `This folder has more than ${most} files. Pick some with "paths", or leave folders out with "exclude".`);
    }
  }
  return { paths, omitted };
}

export async function listFiles(root: string, most?: number): Promise<Listing> {
  const listed = await git(root, ['ls-files', '-z', '-co', '--exclude-standard']);
  // Empty also means a folder that a surrounding repository ignores, which says nothing about its files.
  if (!listed) return { ...(await walk(root, most)), gitExec: null };
  const gitExec = new Map<string, boolean>();
  for (const row of (await git(root, ['ls-files', '-z', '-s']) || '').split('\0')) {
    const match = /^(\d{6}) [a-f0-9]+ \d\t([\s\S]+)$/.exec(row);
    if (match) gitExec.set(match[2], match[1] === '100755');
  }
  return { paths: [...new Set(listed.split('\0').filter(Boolean))], omitted: [], gitExec };
}

const inside = (relative: string, wanted: string[]): boolean => !wanted.length || wanted.some((want) => relative === want || relative.startsWith(`${want}/`));
const cleanPath = (value: string): string => String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/**
 * Reads the saved files under `root`. Throws instead of quietly changing
 * anything: links, unportable names, an edit during the read, or a script whose
 * executable bit cannot be known.
 */
export async function captureSnapshot(rootInput: string, options: { paths?: string[]; executable?: string[] } = {}): Promise<Snapshot> {
  const root = await fs.promises.realpath(rootInput).catch(() => { throw new ComputerError('no_folder', `Folder not found: ${rootInput}`); });
  if (!(await fs.promises.stat(root)).isDirectory()) throw new ComputerError('no_folder', `Not a folder: ${rootInput}`);
  const wanted = (options.paths || []).map(cleanPath).filter((item) => item && item !== '.');
  const declared = new Set((options.executable || []).map(cleanPath));
  const listing = await listFiles(root);
  const omitted = listing.omitted.filter((item) => inside(cleanPath(item.path), wanted));
  const link = omitted.find((item) => item.reason === 'link');
  if (link) throw new ComputerError('link', `"${link.path}" is a link. Links are not sent; pass "paths" to pick files without it.`);

  const data = new Map<string, Buffer>();
  const files: FileEntry[] = [];
  const seen: Array<{ file: string; mtimeMs: number; size: number }> = [];
  let total = 0;
  for (const relative of listing.paths.filter((item) => inside(item, wanted)).sort()) {
    if (relative.split('/').slice(0, -1).some((part) => SKIP_DIRS.has(part.toLowerCase()))) { omitted.push({ path: relative, reason: 'not copied' }); continue; }
    if (secretName(path.posix.basename(relative))) { omitted.push({ path: relative, reason: 'may hold secrets' }); continue; }
    const file = path.join(root, relative);
    const stat = await fs.promises.lstat(file).catch(() => null);
    if (!stat) { omitted.push({ path: relative, reason: 'deleted' }); continue; }
    if (stat.isSymbolicLink()) throw new ComputerError('link', `"${relative}" is a link. Links are not sent; pass "paths" to pick files without it.`);
    if (!stat.isFile()) { omitted.push({ path: relative, reason: 'not a regular file' }); continue; }
    // A linked parent folder would read outside the chosen folder.
    if (!(await fs.promises.realpath(file)).startsWith(root + path.sep)) throw new ComputerError('link', `"${relative}" is reached through a link.`);
    total += stat.size;
    if (files.length >= LIMITS.files) throw new ComputerError('too_many_files', `A job can carry at most ${LIMITS.files} files. Pass "paths" to pick some.`);
    if (total > LIMITS.bytes) throw new ComputerError('too_large', `A job can carry at most ${LIMITS.bytes / 1048576} MB. Pass "paths" to pick some files.`);
    const bytes = await fs.promises.readFile(file);
    const posix = process.platform !== 'win32';
    const known = listing.gitExec?.get(relative);
    const modeFrom: FileEntry['modeFrom'] = declared.has(relative) ? 'declared' : posix ? 'posix' : known !== undefined ? 'git' : 'none';
    if (modeFrom === 'none' && bytes.length > 1 && bytes[0] === 0x23 && bytes[1] === 0x21) {
      throw new ComputerError('mode_unknown', `"${relative}" is a script, and this computer cannot tell whether it should be executable. List it in "executable", or run "git add" on it with the right mode.`);
    }
    const exec = modeFrom === 'declared' || (modeFrom === 'posix' ? (stat.mode & 0o100) !== 0 : known === true);
    const hash = sha256(bytes);
    data.set(hash, bytes);
    files.push({ path: relative, size: bytes.length, sha256: hash, exec, modeFrom });
    seen.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  if (!files.length) throw new ComputerError('empty', wanted.length ? 'None of the requested paths hold files that can be sent.' : 'This folder has no files to send.');
  for (const item of seen) {
    const now = await fs.promises.lstat(item.file).catch(() => null);
    if (!now || now.mtimeMs !== item.mtimeMs || now.size !== item.size) throw new ComputerError('changed', `"${path.relative(root, item.file)}" changed while it was being read. Nothing was sent; try again.`);
  }
  validateFiles(files, LIMITS);
  return { files, omitted, data };
}

/** Writes files into an existing folder. Refuses to replace or follow anything already there. */
export async function writeFiles(dir: string, files: FileEntry[], data: Map<string, Buffer>): Promise<void> {
  for (const file of files) {
    const target = path.join(dir, ...file.path.split('/'));
    const bytes = data.get(file.sha256);
    if (!bytes || bytes.length !== file.size || sha256(bytes) !== file.sha256) throw new ComputerError('hash_mismatch', `"${file.path}" arrived altered.`);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, bytes, { flag: 'wx', mode: file.exec ? 0o755 : 0o644 });
    if (process.platform !== 'win32') await fs.promises.chmod(target, file.exec ? 0o755 : 0o644);
  }
}

/** What a finished job added, changed or deleted, compared with what it was given. */
export async function collectChanges(dir: string, files: FileEntry[]): Promise<{
  changes: Array<FileEntry & { kind: 'added' | 'modified' }>;
  deleted: string[];
  notReturned: Array<{ path: string; reason: string }>;
  data: Map<string, Buffer>;
}> {
  const before = new Map(files.map((file) => [file.path, file]));
  const { paths, omitted } = await walk(dir);
  const notReturned = omitted.map((item) => ({ path: item.path, reason: item.reason }));
  const changes: Array<FileEntry & { kind: 'added' | 'modified' }> = [];
  const data = new Map<string, Buffer>();
  let total = 0;
  for (const relative of paths.sort()) {
    const old = before.get(relative);
    before.delete(relative);
    const file = path.join(dir, relative);
    const stat = await fs.promises.lstat(file);
    const problem = pathProblem(relative);
    if (problem) { notReturned.push({ path: relative, reason: problem }); continue; }
    if (!old && secretName(path.posix.basename(relative))) { notReturned.push({ path: relative, reason: 'may hold secrets' }); continue; }
    if (stat.size > LIMITS.returnedBytes) { notReturned.push({ path: relative, reason: `${Math.ceil(stat.size / 1048576)} MB, and ${MOST_BACK}` }); continue; }
    const bytes = await fs.promises.readFile(file);
    const hash = sha256(bytes);
    const exec = process.platform === 'win32' ? Boolean(old?.exec) : (stat.mode & 0o100) !== 0;
    if (old && old.sha256 === hash && old.exec === exec) continue;
    if (changes.length >= LIMITS.returnedFiles || total + bytes.length > LIMITS.returnedBytes) { notReturned.push({ path: relative, reason: `the others came first, and ${MOST_BACK}` }); continue; }
    total += bytes.length;
    data.set(hash, bytes);
    changes.push({ path: relative, size: bytes.length, sha256: hash, exec, modeFrom: process.platform === 'win32' ? 'none' : 'posix', kind: old ? 'modified' : 'added' });
  }
  return { changes, deleted: [...before.keys()], notReturned: notReturned.slice(0, 200), data };
}
