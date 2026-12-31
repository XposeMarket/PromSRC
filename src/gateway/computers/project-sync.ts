/**
 * Home side of copying a project to another computer and bringing files back.
 *
 * Three versions decide everything: Home's file, that computer's file, and the
 * copy both last agreed on. A file changed on one side only can be copied over.
 * A file changed on both sides is a conflict, and a conflict stops the copy.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { blockSize, blocksOf, indexDigest, readIndex, sameRoot, writeIndex, type Entry, type HashCache, type Index, type Root } from './project-index';
import { ComputerError, sha256 } from './protocol';
import { BLOCK_BYTES, installNew, nameKey, protectedPath, readFull, replaceChecked, safeTarget } from './safe-files';

export type Conflict = { path: string; reason: string };
export type OnConflict = 'stop' | 'home' | 'computer';
export type Plan = {
  writes: Index; expects: Record<string, string>;
  /** New name to old name, for a file that only changed upper and lower case. */
  renames: Record<string, string>;
  deletes: Array<{ path: string; expect: string }>;
  /** Already the same on both sides, but not yet recorded as agreed. */
  adopt: Index;
  /** Gone on both sides. */
  forget: string[];
  /** Left alone until brought back: changed only on the other computer, or on both when that one was chosen. */
  waiting: string[];
  conflicts: Conflict[];
};

export function planCopy(home: Index, base: Index, there: Index, options: { onConflict?: OnConflict; modes?: boolean } = {}): Plan {
  const plan: Plan = { writes: new Map(), expects: {}, renames: {}, deletes: [], adopt: new Map(), forget: [], waiting: [], conflicts: [] };
  const write = (name: string, entry: Entry, over: Entry | undefined): void => { plan.writes.set(name, entry); if (over) plan.expects[name] = over.sha256; };
  // "Readme" and "README" are one file on many computers, so that change is a rename and never a delete.
  const homeNames = new Map([...home.keys()].map((name) => [nameKey(name), name]));
  const renamed = new Map<string, string>();
  for (const old of base.keys()) { const now = homeNames.get(nameKey(old)); if (now !== undefined && now !== old && !home.has(old) && !base.has(now)) renamed.set(now, old); }
  const oldNames = new Set(renamed.values());
  for (const name of [...new Set([...home.keys(), ...base.keys()])].sort()) {
    if (oldNames.has(name)) continue;
    const mine = home.get(name);
    const old = renamed.get(name);
    if (mine && old !== undefined) {
      const theirs = there.get(old);
      const known = base.get(old)!;
      if (theirs && theirs.sha256 !== known.sha256 && theirs.sha256 !== mine.sha256 && options.onConflict !== 'home') plan.conflicts.push({ path: name, reason: 'renamed here, changed on the other computer' });
      else { plan.renames[name] = old; write(name, mine, theirs); }
      continue;
    }
    const agreed = base.get(name);
    const theirs = there.get(name);
    if (mine) {
      // Home is where the project lives, so a file missing there is simply put back.
      if (!theirs) write(name, mine, undefined);
      else if (theirs.sha256 === mine.sha256) {
        if (options.modes && theirs.exec !== mine.exec) write(name, mine, theirs);
        else if (agreed?.sha256 !== mine.sha256 || agreed.exec !== mine.exec) plan.adopt.set(name, mine);
      } else if (theirs.sha256 === agreed?.sha256) write(name, mine, theirs);
      else if (mine.sha256 === agreed?.sha256) { if (options.onConflict === 'home') write(name, mine, theirs); else plan.waiting.push(name); }
      else if (options.onConflict === 'home') write(name, mine, theirs);
      else if (options.onConflict === 'computer') plan.waiting.push(name);
      else plan.conflicts.push({ path: name, reason: agreed ? 'changed on both computers' : 'different files with the same name' });
    } else if (!theirs) plan.forget.push(name);
    else if (theirs.sha256 === agreed?.sha256 || options.onConflict === 'home') plan.deletes.push({ path: name, expect: theirs.sha256 });
    else if (options.onConflict === 'computer') plan.waiting.push(name);
    else plan.conflicts.push({ path: name, reason: 'deleted here, changed on the other computer' });
  }
  return plan;
}

/** Many files disappearing at once, or all of them, is more often a wrong folder than an intention. */
export const tooManyDeletes = (plan: Plan, base: Index): boolean => plan.deletes.length > Math.max(25, Math.floor(base.size / 5)) || (plan.deletes.length > 0 && plan.deletes.length === base.size);

export type Wire = {
  /** `check` runs in the same step as sending. */
  op: (kind: string, params: object, options?: { timeoutMs?: number; check?: () => void }) => Promise<any>;
  /** Sends one block of a transfer. Waits while the connection is behind. */
  sendBlock: (transfer: string, hash: string, data: Buffer, check: () => void) => Promise<void>;
  /** Asks for blocks and hands each one over once, checked. */
  fetchBlocks: (id: string, want: Array<{ path: string; at: number; size: number; sha256: string }>, take: (sha256: string, data: Buffer) => Promise<void>, check: () => void) => Promise<void>;
  posix: boolean;
};

export type CopyResult = { written: number; deleted: number; sentBytes: number; totalFiles: number; waiting: string[];
  /** Fingerprint of the files as they really are there, including any that differ from Home. */
  revision: string };

/** Each path once, or twice when it was renamed, so the longest plan there can be still fits in one request. */
export const prepareRequest = (id: string, plan: Plan): object => ({
  id, writes: writeIndex(plan.writes).map((row) => ({ ...row, expect: plan.expects[row.path], from: plan.renames[row.path] })),
  deletes: plan.deletes, adopt: writeIndex(plan.adopt), forget: plan.forget,
});

/** `forJob`: a job runs on Home's files and ones changed only there, so a file changed on both sides stops it, also when that side was chosen. */
export async function copyToComputer(wire: Wire, project: { id: string; name: string; root: string; index: Index }, options: { onConflict?: OnConflict; forJob?: boolean; allowDeletes?: boolean; progress?: (sent: number, total: number) => void; check?: () => void } = {}): Promise<CopyResult> {
  const check = options.check || (() => { /* nothing can end it early */ });
  const seen = await wire.op('project.look', { id: project.id, name: project.name, names: [...project.index.keys()] }, { timeoutMs: 30 * 60_000, check });
  const base = readIndex(seen.base);
  const there: Index = new Map([...base, ...readIndex(seen.changed, 'allow')]);
  for (const name of Array.isArray(seen.gone) ? seen.gone : []) there.delete(name);
  const plan = planCopy(project.index, base, there, { onConflict: options.forJob && options.onConflict === 'computer' ? 'stop' : options.onConflict, modes: wire.posix });
  if (plan.conflicts.length) {
    const shown = plan.conflicts.slice(0, 15).map((item) => `${item.path} (${item.reason})`).join(', ');
    throw new ComputerError('conflict', `${plan.conflicts.length} file${plan.conflicts.length === 1 ? ' is' : 's are'} in conflict, so nothing was copied: ${shown}${plan.conflicts.length > 15 ? ' and more' : ''}. Bring the other computer's version back to compare, or repeat with on_conflict "home" (the other version goes to that project's trash folder)${options.forJob ? '. A job cannot run on files that changed on both' : ' or "computer" (it is left as it is)'}.`);
  }
  if (tooManyDeletes(plan, base) && !options.allowDeletes) {
    throw new ComputerError('many_deletes', `This would remove ${plan.deletes.length} of ${base.size} files there, for example ${plan.deletes.slice(0, 5).map((item) => item.path).join(', ')}. If that is right, repeat with allow_deletes true.`);
  }
  /** Everything there must be Home's file, except the ones knowingly left alone. Anything else is not run on. */
  const sameAsExpected = (revision: string): void => {
    const own = new Set(plan.waiting);
    const expected: Index = new Map(project.index);
    for (const name of own) {
      const agreed = base.get(name);
      const theirs = there.get(name);
      if (agreed && theirs) expected.set(name, { ...theirs, exec: wire.posix ? theirs.exec : agreed.exec }); else expected.delete(name);
    }
    if (indexDigest(expected) !== revision) throw new ComputerError('changed', 'Files on that computer changed during the copy and do not match what was sent. Try again.');
  };
  if (!plan.writes.size && !plan.deletes.length && !plan.adopt.size && !plan.forget.length) {
    sameAsExpected(String(seen.revision || ''));
    return { written: 0, deleted: 0, sentBytes: 0, totalFiles: base.size, waiting: plan.waiting, revision: String(seen.revision || '') };
  }
  check();
  const ready = await wire.op('project.prepare', prepareRequest(project.id, plan), { timeoutMs: 30 * 60_000, check });
  const need = new Set<string>(Array.isArray(ready.need) ? ready.need : []);
  let sent = 0;
  const send = async (): Promise<void> => {
    for (const [name, entry] of plan.writes) {
      const wanted = blocksOf(entry).map((hash, at) => ({ hash, at })).filter((item) => need.has(item.hash));
      if (!wanted.length) continue;
      const handle = await fs.promises.open(await safeTarget(project.root, name), 'r');
      try {
        for (const { hash, at } of wanted) {
          // The same block can appear more than once in a file. Once is enough.
          if (!need.has(hash)) continue;
          check();
          const data = await readFull(handle, Buffer.allocUnsafe(blockSize(entry, at)), at * BLOCK_BYTES);
          if (sha256(data) !== hash) throw new ComputerError('changed', `"${name}" changed while it was being sent. Try again; what was already sent is kept.`);
          await wire.sendBlock(ready.transfer, hash, data, check);
          need.delete(hash);
          sent += data.length;
          options.progress?.(sent, Number(ready.sending) || sent);
        }
      } finally { await handle.close(); }
    }
    if (need.size) throw new ComputerError('bad_manifest', 'The other computer asked for data that is not part of this project.');
    check();
  };
  // Otherwise that computer keeps waiting, and counts as busy. An older one lets go when the line closes.
  let done: any;
  try {
    await send();
    done = await wire.op('project.commit', { id: project.id, transfer: ready.transfer }, { timeoutMs: 30 * 60_000, check });
  } catch (error) {
    void wire.op('project.abandon', { id: project.id, transfer: ready.transfer }, { timeoutMs: 20_000 }).catch(() => { /* see above */ });
    throw error;
  }
  const left = (Array.isArray(done.left) ? done.left.slice(0, 1_000) : []).map(String);
  if (left.length) throw new ComputerError('changed', `${left.length} file${left.length === 1 ? '' : 's'} changed there during the copy and ${left.length === 1 ? 'was' : 'were'} left alone: ${left.slice(0, 10).join(', ')}. The rest was copied. Try again.`);
  sameAsExpected(String(done.revision || ''));
  return { written: plan.writes.size, deleted: plan.deletes.length, sentBytes: sent, totalFiles: Number(done.files) || project.index.size, waiting: plan.waiting, revision: String(done.revision || '') };
}

export type BringResult = { saved: string[]; same: number; conflicts: Conflict[]; left: Array<{ path: string; reason: string }>; bytes: number; backup: string };

/**
 * Brings files back. `into` is either a new folder, where nothing can be
 * replaced, or the Home project itself, where a file is replaced only while
 * Home's copy is still the one that computer started from.
 */
export async function bringBack(wire: Wire, project: { id: string }, paths: string[], into: { dir: string; check?: () => void; progress?: () => void; project?: { root: Root; cache: HashCache; conflictDir: string; backupDir: string } }): Promise<BringResult> {
  const check = into.check || (() => { /* nothing can end it early */ });
  const home = into.project?.root.root || '';
  const seen = await wire.op('project.describe', { id: project.id, paths }, { timeoutMs: 30 * 60_000, check });
  const files = readIndex(seen.files);
  const base = readIndex(seen.base);
  const left = (Array.isArray(seen.left) ? seen.left.slice(0, 200) : []).map((item: any) => ({ path: String(item?.path).slice(0, 400), reason: String(item?.reason).slice(0, 100) }));
  const result: BringResult = { saved: [], same: 0, conflicts: [], left, bytes: 0, backup: '' };
  const targets: Array<{ name: string; entry: Entry; root: string; replace: string | null }> = [];
  const agreed: Index = new Map();
  for (const [name, entry] of files) {
    const blocked = protectedPath(name);
    if (blocked) { left.push({ path: name, reason: blocked }); continue; }
    if (!into.project) { targets.push({ name, entry, root: into.dir, replace: null }); continue; }
    await safeTarget(home, name);
    const mine = await into.project.cache.entry(home, name);
    if (mine?.sha256 === entry.sha256) { result.same += 1; agreed.set(name, { ...entry, exec: mine.exec }); continue; }
    if (mine && mine.sha256 !== base.get(name)?.sha256) {
      result.conflicts.push({ path: name, reason: base.has(name) ? 'changed on both computers' : 'different files with the same name' });
      targets.push({ name, entry, root: into.project.conflictDir, replace: null });
    } else targets.push({ name, entry, root: home, replace: mine?.sha256 ?? null });
  }

  const staged = path.join(into.dir, `.incoming-${crypto.randomBytes(4).toString('hex')}`);
  await fs.promises.mkdir(staged, { recursive: true });
  try {
    const places = new Map<string, Array<{ target: number; at: number }>>();
    const want: Array<{ path: string; at: number; size: number; sha256: string }> = [];
    for (const [i, { name, entry }] of targets.entries()) {
      await fs.promises.writeFile(path.join(staged, String(i)), '');
      blocksOf(entry).forEach((hash, at) => {
        const known = places.get(hash);
        if (known) { known.push({ target: i, at }); return; }
        places.set(hash, [{ target: i, at }]);
        want.push({ path: name, at, size: blockSize(entry, at), sha256: hash });
      });
    }
    check();
    await wire.fetchBlocks(project.id, want, async (hash, data) => {
      for (const place of places.get(hash) || []) {
        const out = await fs.promises.open(path.join(staged, String(place.target)), 'r+');
        try { await out.write(data, 0, data.length, place.at * BLOCK_BYTES); } finally { await out.close(); }
      }
      result.bytes += data.length;
      into.progress?.();
    }, check);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const [i, { name, entry, root, replace }] of targets.entries()) {
      const from = path.join(staged, String(i));
      const whole = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(from)) whole.update(chunk as Buffer);
      if (whole.digest('hex') !== entry.sha256) throw new ComputerError('hash_mismatch', `"${name}" arrived altered.`);
      if (process.platform !== 'win32') await fs.promises.chmod(from, entry.exec ? 0o755 : 0o644);
      check();
      if (into.project && root === home) {
        await sameRoot(into.project.root);
        // Compared once more on the file that is really moved, so an edit made meanwhile is never lost.
        const backup = path.join(into.project.backupDir, stamp);
        const placed = await replaceChecked(from, await safeTarget(home, name), replace, path.join(backup, ...name.split('/')));
        if (placed === 'done') { if (replace !== null) result.backup = backup; agreed.set(name, entry); result.saved.push(name); continue; }
        result.conflicts.push({ path: name, reason: 'changed or deleted here while it was being brought back' });
      }
      const dir = into.project ? into.project.conflictDir : root;
      await fs.promises.mkdir(dir, { recursive: true });
      if (!await installNew(from, await safeTarget(dir, name))) left.push({ path: name, reason: 'another file with that name is already there' });
      else if (!into.project) result.saved.push(name);
    }
  } finally { await fs.promises.rm(staged, { recursive: true, force: true }); }
  // Without this the next copy only compares these files again, so what was brought back still counts.
  if (into.project && agreed.size) await wire.op('project.agree', { id: project.id, files: writeIndex(agreed) }, { check }).catch(() => { /* see above */ });
  return result;
}
