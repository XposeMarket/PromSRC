import fs from 'node:fs';
import path from 'node:path';
import { digest } from './journal';
import { writeFileAtomicSync } from '../state-file-quarantine';

export interface Intent {
  id: string;
  expected: string;
  check: () => boolean;
  checkpoint?: (stage: string) => void;
}
export function archiveFor(file: string) {
  return path.join(path.dirname(file), 'memory-archive', path.basename(file, '.md') + '.archive.md');
}
export function readProfile(file: string): string {
  if (!fs.existsSync(file)) return '';
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 8 * 1024 * 1024) throw Error('Unsupported profile file');
  return fs.readFileSync(file, 'utf8');
}
function withProfileLock<T>(file: string, run: () => T): T {
  const lock = file + '.profile-lock';
  if (fs.existsSync(lock)) {
    const pid = Number(readProfile(lock));
    if (pid > 0 && Number.isSafeInteger(pid))
      try {
        process.kill(pid, 0);
      } catch (e: any) {
        if (e.code === 'ESRCH') fs.unlinkSync(lock);
      }
  }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try {
    return run();
  } finally {
    fs.unlinkSync(lock);
  }
}
/** The archive beside a profile file, or ''. A linked directory could belong to another agent. */
export function readArchive(file: string): string {
  const archiveFile = archiveFor(file);
  if (!fs.existsSync(archiveFile)) return '';
  if (fs.lstatSync(path.dirname(archiveFile)).isSymbolicLink()) throw Error('Unsafe archive');
  return readProfile(archiveFile);
}
/** Edits only the archive. A missing or unchanged one is left alone. */
export function rewriteArchive(file: string, edit: (archive: string) => string): void {
  if (!readArchive(file)) return;
  withProfileLock(file, () => {
    const old = readArchive(file),
      next = edit(old);
    if (next !== old) writeFileAtomicSync(archiveFor(file), next);
  });
}
// Gateway profile writers are synchronous under the same per-target lock. Do not
// fall back to copy/unlink: torn writes cannot be reconciled using version hashes.
export function commitProfile(file: string, next: string, archive: string[], intent: Intent) {
  if (Buffer.byteLength(next) > 8 * 1024 * 1024) throw Error('Profile exceeds supported size');
  if (!/^[a-f0-9]{64}$/.test(intent.id) || !intent.check()) throw Error('Invalidated operation');
  return withProfileLock(file, () => {
    const current = readProfile(file),
      hash = digest(current),
      after = digest(next);
    const archiveFile = archiveFor(file),
      marker = `<!-- profile-op:${intent.id}:${after} -->`;
    if (hash !== intent.expected && hash !== after) throw Error('Profile changed');
    if (archive.length) {
      const dir = path.dirname(archiveFile);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(dir).isSymbolicLink()) throw Error('Unsafe archive');
      const old = readProfile(archiveFile);
      if (old.includes(`<!-- profile-op:${intent.id}:`) && !old.includes(marker))
        throw Error('Operation mismatch');
      if (!old.includes(marker)) {
        if (hash !== intent.expected || !intent.check()) throw Error('Archive conflict');
        const header =
          old ||
          `# ${path.basename(file)} archive\n\nReplaced, superseded and deleted memory bullets. Never injected into prompts.\n\n`;
        const history = header + marker + '\n' + archive.join('\n') + '\n';
        if (Buffer.byteLength(history) > 8 * 1024 * 1024) throw Error('Archive exceeds supported size');
        writeFileAtomicSync(archiveFile, history);
      }
      intent.checkpoint?.('archived');
    }
    if (hash !== after) {
      if (!intent.check() || digest(readProfile(file)) !== intent.expected) throw Error('Stale profile');
      writeFileAtomicSync(file, next);
      require('../prompt-profile-snapshot').resetPromptProfileSnapshots();
    }
    intent.checkpoint?.('replaced');
    if (digest(readProfile(file)) !== after) throw Error('Readback conflict');
    intent.checkpoint?.('ack');
    return 'verified';
  });
}
