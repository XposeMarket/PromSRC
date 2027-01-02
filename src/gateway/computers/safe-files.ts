/**
 * Putting files in place without ever losing one. A file is replaced in two
 * steps that cannot be interrupted halfway: the old one is moved aside and its
 * real content is checked, then the new one goes in only if nothing is there.
 * Whatever another program writes in between wins and is kept.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ComputerError, sha256 } from './protocol';
import { SKIP_DIRS, pathProblem, secretName } from './snapshot';

export const BLOCK_BYTES = 4 * 1024 * 1024;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const random = (): string => crypto.randomBytes(4).toString('hex');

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

/** Folders and names that never travel, in either direction, wherever they are in the path. '' when it may. */
export function protectedPath(name: string): string {
  const parts = name.split('/');
  if (parts.some((part) => SKIP_DIRS.has(part.toLowerCase()))) return 'not copied';
  return parts.some((part) => secretName(part)) ? 'may hold secrets' : '';
}

/** Two names with the same key are one file on Windows and most Macs. */
export const nameKey = (name: string): string => name.normalize('NFC').toLowerCase();

/** Refuses a path that would pass through a link, or that would replace a folder. The root itself is checked too. */
export async function safeTarget(root: string, name: string): Promise<string> {
  const problem = pathProblem(name);
  if (problem) throw new ComputerError('unsafe_path', `"${String(name).slice(0, 200)}" ${problem}.`);
  const top = await fs.promises.lstat(root).catch(() => null);
  if (!top?.isDirectory()) throw new ComputerError('link', 'The project folder was moved or replaced by a link, so nothing was done there.');
  const parts = name.split('/');
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    const stat = await fs.promises.lstat(at).catch((error) => { if (error?.code === 'ENOENT') return null; throw error; });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new ComputerError('link', `"${parts.slice(0, i + 1).join('/')}" is a link, so nothing is read or written through it.`);
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) throw new ComputerError('name_collision', `"${parts.slice(0, i + 1).join('/')}" is not the kind of file expected there.`);
  }
  return path.join(root, ...parts);
}

/**
 * Puts a finished file in place only if nothing is there. False when something is;
 * `from` is then left alone. Once it is in place that stands: a `from` that cannot be
 * removed is only a second name for it. `check` may still refuse until the very step.
 */
export async function installNew(from: string, to: string, check?: () => void): Promise<boolean> {
  const done = async (): Promise<boolean> => { await fs.promises.rm(from, { force: true }).catch(() => { /* in place all the same */ }); return true; };
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  check?.();
  try {
    await fs.promises.link(from, to);
    return await done();
  } catch (error: any) {
    if (error?.code === 'EEXIST') return false;
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EINVAL', 'UNKNOWN'].includes(error?.code)) throw error;
  }
  // This disk has no second names for a file, or it is another disk.
  check?.();
  try { await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL); } catch (error: any) { if (error?.code === 'EEXIST') return false; throw error; }
  return done();
}

/** Back under its own name. When something else is there now, both stay and the answer says where. */
export async function putBack(kept: string, full: string, shown = path.basename(full)): Promise<string> {
  if (await installNew(kept, full).catch(() => false)) return '';
  const at = path.relative(path.dirname(full), kept).split(path.sep).join('/');
  return ` What was in ${shown} before is kept as ${/^\.\.\/|:/.test(at) ? at : path.posix.join(path.posix.dirname(shown), at)}.`;
}

/** The same error, which now also says what was kept where. */
export function noting(error: unknown, left: string[]): unknown {
  if (error instanceof Error) error.message += left.join('');
  return error;
}

/**
 * Moves a file out of the way in one step, to `keep`, and says what was really
 * there. Null when nothing was, unless an interrupted call already moved it: then
 * that one. An older file at `keep` is not replaced: `kept` says where it went.
 * `keep` must be on the same disk. When it cannot be read there, it goes back.
 */
export async function takeAside(target: string, keep: string): Promise<{ sha256: string; kept: string } | null> {
  const taken = await fs.promises.lstat(keep).then(() => true, () => false);
  const nothing = async (): Promise<{ sha256: string; kept: string } | null> => (taken ? { sha256: (await hashFile(keep)).sha256, kept: keep } : null);
  if (!await fs.promises.lstat(target).catch(() => null)) return nothing();
  // Another folder, not a longer name: names can already be as long as the disk allows.
  const free = taken ? path.join(path.dirname(keep), `again-${random()}`, path.basename(keep)) : keep;
  await fs.promises.mkdir(path.dirname(free), { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    try { await fs.promises.rename(target, free); break; } catch (error: any) {
      if (error?.code === 'ENOENT') return nothing();
      if (error?.code === 'EXDEV') throw new ComputerError('other_disk', 'The project and its backup folder are on different disks, so nothing was replaced.');
      // Windows refuses while another program has the file open.
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      if (attempt >= 20) throw new ComputerError('in_use', `"${path.basename(target)}" is open in another program, so it could not be replaced.`);
      await pause(50 * Math.min(attempt + 1, 10));
    }
  }
  try { return { sha256: (await hashFile(free)).sha256, kept: free }; } catch (error) { throw noting(error, [await putBack(free, target)]); }
}

export type Placed = 'done' | 'left';
/**
 * Replaces `target` with the finished file `from`, but only while it still holds
 * `expect` (null: nothing). Otherwise what is there stays, and `from` too.
 */
export async function replaceChecked(from: string, target: string, expect: string | null, keep: string, old = target): Promise<Placed> {
  if (expect !== null) {
    const was = await takeAside(old, keep);
    // Deleted since it was compared: that is a newer decision, so it stands.
    if (!was) return 'left';
    if (was.sha256 !== expect) { await installNew(was.kept, old); return 'left'; }
  }
  return (await installNew(from, target)) ? 'done' : 'left';
}
