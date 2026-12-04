import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectEolStyle, enforceEolStyle, type EolStyle } from '../gateway/dev-source-patchset';

const git = promisify(execFile);
const noFollow = fs.constants.O_NOFOLLOW || 0;

function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// undefined: absent (use the patch style); null: not eligible for conversion.
function readRegular(root: string, file: string) {
  if (!inside(root, file)) return null;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) return null;
  const real = fs.realpathSync.native(file);
  if (!inside(root, real)) return null;
  const fd = fs.openSync(real, fs.constants.O_RDONLY | noFollow);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return null;
    const buf = fs.readFileSync(fd);
    // NUL also excludes UTF-32 BOMs; UTF-16 BOMs need not contain a NUL.
    if (buf.includes(0) || (buf.length >= 2 && [0xfeff, 0xfffe].includes(buf.readUInt16BE(0)))) return null;
    return { real, stat, text: buf.toString('latin1') }; // lossless byte mapping
  } finally { fs.closeSync(fd); }
}

function records(output: string) {
  return output.split('\0').filter(Boolean).map(record => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error('Unexpected git apply --numstat record');
    return { binary: match[1] === '-', name: match[3] };
  });
}

export async function capturePatchEolStyles(cwd: string, applyArgs: string[], patchText: string) {
  const root = fs.realpathSync.native(cwd);
  const opts = { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' as const };
  // Unlike git diff, git apply's numstat names only the postimage. Reverse
  // numstat names the preimage and reverses the order of the patch records.
  const [forward, reverse, top] = await Promise.all([
    git('git', ['apply', '--numstat', '-z', ...applyArgs], opts),
    git('git', ['apply', '-R', '--numstat', '-z', ...applyArgs], opts),
    git('git', ['rev-parse', '--show-toplevel'], opts).then(r => r.stdout.replace(/\r?\n$/, ''), () => root),
  ]);
  const dest = records(forward.stdout), src = records(reverse.stdout).reverse();
  if (src.length !== dest.length) throw new Error('Git returned inconsistent patch path lists');
  const fallback = patchText.includes('\r\n') ? 'mixed' : 'lf';
  const styles = new Map<string, EolStyle>();
  for (const [i, entry] of dest.entries()) {
    const file = path.resolve(top, entry.name);
    styles.delete(file);
    if (entry.binary || !inside(root, file)) continue;
    const before = readRegular(root, path.resolve(top, src[i].name));
    if (before === null) continue;
    const style = before && detectEolStyle(before.text);
    styles.set(file, !style || style === 'none' ? fallback : style);
  }
  return { root, styles };
}

export function restorePatchEolStyles({ root, styles }: Awaited<ReturnType<typeof capturePatchEolStyles>>): string {
  const failures: string[] = [];
  for (const [file, style] of styles) {
    if (style !== 'lf' && style !== 'crlf') continue;
    try {
      const current = readRegular(root, file);
      if (!current) continue;
      const next = enforceEolStyle(current.text, style);
      if (next === current.text) continue;
      const temp = path.join(path.dirname(current.real), `.patch-eol-${randomUUID()}`);
      const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
      try {
        try {
          fs.writeFileSync(fd, Buffer.from(next, 'latin1'));
          fs.fchmodSync(fd, current.stat.mode & 0o777);
        } finally { fs.closeSync(fd); }
        // Rename replaces the directory entry; it never opens the target for writing.
        if (fs.realpathSync.native(file) !== current.real) throw new Error('target changed during restore');
        fs.renameSync(temp, current.real);
      } catch (err) {
        fs.rmSync(temp, { force: true });
        throw err;
      }
    } catch (err) { failures.push(`${path.relative(root, file)}: ${(err as Error).message}`); }
  }
  return failures.length ? `Patch applied; EOL restore failed for ${failures.join('; ')}` : '';
}
