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

function records(output: Buffer) {
  // Split losslessly first: an invalid UTF-8 name must not alias a real U+FFFD name.
  return output.toString('latin1').split('\0').filter(Boolean).map(record => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error('Unexpected git apply --numstat record');
    const raw = Buffer.from(match[3], 'latin1'), name = raw.toString('utf8');
    return { binary: match[1] === '-', name: Buffer.compare(raw, Buffer.from(name)) === 0 ? name : null };
  });
}

function parentIdentity(file: string) {
  const dir = path.dirname(file);
  try {
    const stat = fs.lstatSync(dir, { bigint: true }), real = fs.realpathSync.native(dir);
    if (stat.isDirectory() && !path.relative(dir, real)) return { real, dev: stat.dev, ino: stat.ino };
  } catch { /* Missing or inaccessible is not a validated parent. */ }
}

const parentChanged = 'applied; EOL restore skipped (parent changed)';
type Targets = { root: string; styles: Map<string, EolStyle>; parents: Map<string, ReturnType<typeof parentIdentity>>; warning?: string };

export async function capturePatchEolStyles(cwd: string, applyArgs: string[], patchText: string): Promise<Targets> {
  try {
    return await discover(cwd, applyArgs, patchText);
  } catch {
    return { root: cwd, styles: new Map(), parents: new Map(), warning: 'applied; EOL restore skipped (discovery failed)' };
  }
}

async function discover(cwd: string, applyArgs: string[], patchText: string): Promise<Targets> {
  const root = fs.realpathSync.native(cwd);
  const opts = { cwd, windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' as const };
  // Unlike git diff, git apply's numstat names only the postimage. Reverse
  // numstat names the preimage and reverses the order of the patch records.
  const [forward, reverse, top] = await Promise.all([
    git('git', ['apply', '--numstat', '-z', ...applyArgs], opts),
    git('git', ['apply', '-R', '--numstat', '-z', ...applyArgs], opts),
    git('git', ['rev-parse', '--show-toplevel'], opts).then(r => r.stdout.toString().replace(/\r?\n$/, ''), err => {
      if (err.code === 128 && /not a git repository/i.test(String(err.stderr))) return root;
      throw err;
    }),
  ]);
  const dest = records(forward.stdout), src = records(reverse.stdout).reverse();
  if (src.length !== dest.length) throw new Error('Git returned inconsistent patch path lists');
  const fallback = patchText.includes('\r\n') ? 'mixed' : 'lf';
  const styles = new Map<string, EolStyle>(), parents: Targets['parents'] = new Map();
  for (const [i, entry] of dest.entries()) {
    if (entry.name === null) continue;
    const file = path.resolve(top, entry.name), source = src[i].name;
    styles.delete(file);
    if (source === null || entry.binary || !inside(root, file)) continue;
    const parent = parentIdentity(file);
    if (!parent) return { root, styles: new Map(), parents, warning: parentChanged };
    parents.set(file, parent);
    const before = readRegular(root, path.resolve(top, source));
    if (before === null) continue;
    const style = before && detectEolStyle(before.text);
    styles.set(file, !style || style === 'none' ? fallback : style);
  }
  return { root, styles, parents };
}

export function restorePatchEolStyles({ root, styles, parents, warning }: Targets): string {
  if (warning) return warning;
  const failures: string[] = [];
  for (const [file, style] of styles) {
    if (style !== 'lf' && style !== 'crlf') continue;
    const saved = parents.get(file);
    const sameParent = () => {
      const now = parentIdentity(file);
      return saved && now && saved.real === now.real && saved.dev === now.dev && saved.ino === now.ino;
    };
    try {
      if (!sameParent()) return parentChanged;
      const current = readRegular(root, file);
      if (!current) continue;
      const next = enforceEolStyle(current.text, style);
      if (next === current.text) continue;
      if (path.relative(file, current.real)) return parentChanged;
      const temp = path.join(path.dirname(file), `.patch-eol-${randomUUID()}`);
      if (!sameParent()) return parentChanged;
      const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
      let created: fs.BigIntStats | undefined, installed = false;
      try {
        try {
          created = fs.fstatSync(fd, { bigint: true });
          if (!sameParent()) return parentChanged;
          fs.writeFileSync(fd, Buffer.from(next, 'latin1'));
          fs.fchmodSync(fd, current.stat.mode & 0o777);
        } finally { fs.closeSync(fd); }
        if (fs.realpathSync.native(file) !== current.real) throw new Error('target changed during restore');
        if (!sameParent()) return parentChanged;
        fs.renameSync(temp, file);
        installed = true;
      } finally {
        if (!installed && sameParent() && created) {
          const found = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
          if (found?.dev === created.dev && found.ino === created.ino) fs.unlinkSync(temp);
        }
      }
    } catch (err) {
      if (!sameParent()) return parentChanged;
      failures.push(`${path.relative(root, file)}: ${(err as Error).message}`);
    }
  }
  return failures.length ? `Patch applied; EOL restore failed for ${failures.join('; ')}` : '';
}
