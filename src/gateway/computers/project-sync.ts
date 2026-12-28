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
import { replaceFile } from './json-file';
import {
  BLOCK_BYTES, blockSize, blocksOf, readFull, readIndex, safeTarget, toTrash, writeIndex, type Entry, type HashCache, type Index,
} from './project-index';
import { ComputerError, sha256 } from './protocol';

export type Conflict = { path: string; reason: string };
export type OnConflict = 'stop' | 'home' | 'computer';
export type Plan = {
  writes: Index; expects: Record<string, string>; deletes: Array<{ path: string; expect: string }>;
  /** Already the same on both sides, but not yet recorded as agreed. */
  adopt: Index;
  /** Gone on both sides. */
  forget: string[];
  /** Changed only on the other computer. Left alone until brought back. */
  waiting: string[];
  conflicts: Conflict[];
};

export function planCopy(home: Index, base: Index, there: Index, options: { onConflict?: OnConflict; modes?: boolean } = {}): Plan {
  const plan: Plan = { writes: new Map(), expects: {}, deletes: [], adopt: new Map(), forget: [], waiting: [], conflicts: [] };
  const write = (name: string, entry: Entry, over: Entry | undefined): void => { plan.writes.set(name, entry); if (over) plan.expects[name] = over.sha256; };
  for (const name of [...new Set([...home.keys(), ...base.keys()])].sort()) {
    const mine = home.get(name);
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

/** Many files disappearing at once is more often a wrong folder than an intention. */
export const tooManyDeletes = (plan: Plan, base: Index): boolean => plan.deletes.length > Math.max(25, Math.floor(base.size / 5));

export type Wire = {
  op: (kind: string, params: object, options?: { timeoutMs?: number }) => Promise<any>;
  /** Sends one block. Waits while the connection is behind. */
  sendBlock: (hash: string, data: Buffer) => Promise<void>;
  /** Asks for blocks and hands each one over once, checked. */
  fetchBlocks: (id: string, want: Array<{ path: string; at: number; size: number; sha256: string }>, take: (sha256: string, data: Buffer) => Promise<void>) => Promise<void>;
  posix: boolean;
};

export type CopyResult = { written: number; deleted: number; sentBytes: number; totalFiles: number; waiting: string[]; revision: string };

export async function copyToComputer(wire: Wire, project: { id: string; name: string; root: string; index: Index }, options: { onConflict?: OnConflict; allowDeletes?: boolean; progress?: (sent: number, total: number) => void } = {}): Promise<CopyResult> {
  const seen = await wire.op('project.look', { id: project.id, name: project.name, names: [...project.index.keys()] }, { timeoutMs: 30 * 60_000 });
  const base = readIndex(seen.base);
  const plan = planCopy(project.index, base, readIndex(seen.current), { onConflict: options.onConflict, modes: wire.posix });
  if (plan.conflicts.length) {
    const shown = plan.conflicts.slice(0, 15).map((item) => `${item.path} (${item.reason})`).join(', ');
    throw new ComputerError('conflict', `${plan.conflicts.length} file${plan.conflicts.length === 1 ? ' is' : 's are'} in conflict, so nothing was copied: ${shown}${plan.conflicts.length > 15 ? ' and more' : ''}. Bring the other computer's version back to compare, or repeat with on_conflict "home" (the other version goes to that project's trash folder) or "computer" (it is left as it is).`);
  }
  if (tooManyDeletes(plan, base) && !options.allowDeletes) {
    throw new ComputerError('many_deletes', `This would remove ${plan.deletes.length} of ${base.size} files there, for example ${plan.deletes.slice(0, 5).map((item) => item.path).join(', ')}. If that is right, repeat with allow_deletes true.`);
  }
  if (!plan.writes.size && !plan.deletes.length && !plan.adopt.size && !plan.forget.length) {
    return { written: 0, deleted: 0, sentBytes: 0, totalFiles: base.size, waiting: plan.waiting, revision: String(seen.revision || '') };
  }
  const ready = await wire.op('project.prepare', { id: project.id, writes: writeIndex(plan.writes), expects: plan.expects, deletes: plan.deletes, adopt: writeIndex(plan.adopt), forget: plan.forget }, { timeoutMs: 30 * 60_000 });
  const need = new Set<string>(Array.isArray(ready.need) ? ready.need : []);
  let sent = 0;
  for (const [name, entry] of plan.writes) {
    const wanted = blocksOf(entry).map((hash, at) => ({ hash, at })).filter((item) => need.has(item.hash));
    if (!wanted.length) continue;
    const handle = await fs.promises.open(path.join(project.root, ...name.split('/')), 'r');
    try {
      for (const { hash, at } of wanted) {
        const data = await readFull(handle, Buffer.allocUnsafe(blockSize(entry, at)), at * BLOCK_BYTES);
        if (sha256(data) !== hash) throw new ComputerError('changed', `"${name}" changed while it was being sent. Try again; what was already sent is kept.`);
        await wire.sendBlock(hash, data);
        need.delete(hash);
        sent += data.length;
        options.progress?.(sent, Number(ready.sending) || sent);
      }
    } finally { await handle.close(); }
  }
  if (need.size) throw new ComputerError('bad_manifest', 'The other computer asked for data that is not part of this project.');
  const done = await wire.op('project.commit', { id: project.id, transfer: ready.transfer }, { timeoutMs: 30 * 60_000 });
  return { written: plan.writes.size, deleted: plan.deletes.length, sentBytes: sent, totalFiles: Number(done.files) || project.index.size, waiting: plan.waiting, revision: String(done.revision || '') };
}

export type BringResult = { saved: string[]; same: number; conflicts: Conflict[]; left: Array<{ path: string; reason: string }>; bytes: number; backup: string };

/**
 * Brings files back. `into` is either a new folder, where nothing can be
 * replaced, or the Home project itself, where a file is replaced only while
 * Home's copy is still the one that computer started from.
 */
export async function bringBack(wire: Wire, project: { id: string }, paths: string[], into: { dir: string; project?: { root: string; cache: HashCache; conflictDir: string; backupDir: string } }): Promise<BringResult> {
  const seen = await wire.op('project.describe', { id: project.id, paths }, { timeoutMs: 30 * 60_000 });
  const files = readIndex(seen.files);
  const base = readIndex(seen.base);
  const left = (Array.isArray(seen.left) ? seen.left.slice(0, 200) : []).map((item: any) => ({ path: String(item?.path).slice(0, 400), reason: String(item?.reason).slice(0, 100) }));
  const result: BringResult = { saved: [], same: 0, conflicts: [], left, bytes: 0, backup: '' };
  const targets: Array<{ name: string; entry: Entry; root: string; replace: string | null }> = [];
  const agreed: Index = new Map();
  for (const [name, entry] of files) {
    if (!into.project) { targets.push({ name, entry, root: into.dir, replace: null }); continue; }
    await safeTarget(into.project.root, name);
    const mine = await into.project.cache.entry(into.project.root, name);
    if (mine?.sha256 === entry.sha256) { result.same += 1; agreed.set(name, { ...entry, exec: mine.exec }); continue; }
    if (mine && mine.sha256 !== base.get(name)?.sha256) {
      result.conflicts.push({ path: name, reason: base.has(name) ? 'changed on both computers' : 'different files with the same name' });
      targets.push({ name, entry, root: into.project.conflictDir, replace: null });
    } else targets.push({ name, entry, root: into.project.root, replace: mine?.sha256 ?? null });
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
    await wire.fetchBlocks(project.id, want, async (hash, data) => {
      for (const place of places.get(hash) || []) {
        const out = await fs.promises.open(path.join(staged, String(place.target)), 'r+');
        try { await out.write(data, 0, data.length, place.at * BLOCK_BYTES); } finally { await out.close(); }
      }
      result.bytes += data.length;
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const [i, { name, entry, root, replace }] of targets.entries()) {
      const from = path.join(staged, String(i));
      const whole = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(from)) whole.update(chunk as Buffer);
      if (whole.digest('hex') !== entry.sha256) throw new ComputerError('hash_mismatch', `"${name}" arrived altered.`);
      await fs.promises.mkdir(root, { recursive: true });
      const target = await safeTarget(root, name);
      const inProject = into.project && root === into.project.root;
      if (inProject) {
        // Edited here while the files were on their way.
        const now = (await into.project!.cache.entry(root, name))?.sha256 ?? null;
        if (now !== replace) {
          result.conflicts.push({ path: name, reason: 'changed here while it was being brought back' });
          const aside = await safeTarget(into.project!.conflictDir, name).catch(() => path.join(into.project!.conflictDir, ...name.split('/')));
          await fs.promises.mkdir(path.dirname(aside), { recursive: true });
          await replaceFile(from, aside);
          continue;
        }
        if (replace !== null) { result.backup = path.join(into.project!.backupDir, stamp); await toTrash(root, result.backup, name); }
      }
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await replaceFile(from, target);
      if (process.platform !== 'win32') await fs.promises.chmod(target, entry.exec ? 0o755 : 0o644);
      if (inProject) agreed.set(name, entry);
      if (inProject || !into.project) result.saved.push(name);
    }
  } finally { await fs.promises.rm(staged, { recursive: true, force: true }); }
  if (into.project && agreed.size) await wire.op('project.agree', { id: project.id, files: writeIndex(agreed) });
  return result;
}
