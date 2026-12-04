import fs from 'fs';
import { detectEolStyle, enforceEolStyle, type EolStyle } from '../gateway/dev-source-patchset';

/**
 * `git apply` runs the target through the user's git EOL conversion. Git for
 * Windows ships `core.autocrlf=true` in its system gitconfig, so an LF file
 * patched outside a repository (or in one without .gitattributes) comes back
 * with every line ending rewritten to CRLF. CRLF files survive because git
 * converts them back on write. The fix keeps git's tolerant matching and
 * restores each target's own line-ending style after the apply.
 *
 * Rules, per target file:
 * - existed with pure LF or pure CRLF endings: restore that style;
 * - mixed endings (or bare CR): leave git's output untouched;
 * - new file, or an existing file with no line ending yet: follow the patch
 *   text (LF unless the patch itself carries CRLF, in which case untouched).
 * Binary files (NUL bytes) are never rewritten.
 */
export interface PatchEolTarget {
  absPath: string;
  style: EolStyle;
}

function readTextBytes(absPath: string): string | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) return null;
    // latin1 is a lossless 1:1 byte mapping, so rewriting EOL bytes cannot
    // disturb any UTF-8 sequence (CR/LF never occur inside one).
    return buf.toString('latin1');
  } catch {
    return null;
  }
}

export function capturePatchEolStyles(absPaths: string[], patchText: string): PatchEolTarget[] {
  const patchStyle: EolStyle = String(patchText || '').includes('\r\n') ? 'mixed' : 'lf';
  const out: PatchEolTarget[] = [];
  for (const absPath of absPaths) {
    const exists = fs.existsSync(absPath);
    if (exists) {
      const text = readTextBytes(absPath);
      if (text === null) continue;
      const style = detectEolStyle(text);
      out.push({ absPath, style: style === 'none' ? patchStyle : style });
    } else {
      out.push({ absPath, style: patchStyle });
    }
  }
  return out;
}

/** Returns the absolute paths whose line endings were restored. */
export function restorePatchEolStyles(targets: PatchEolTarget[]): string[] {
  const restored: string[] = [];
  for (const target of targets) {
    if (target.style !== 'lf' && target.style !== 'crlf') continue;
    const text = readTextBytes(target.absPath);
    if (text === null) continue;
    const next = enforceEolStyle(text, target.style);
    if (next === text) continue;
    fs.writeFileSync(target.absPath, Buffer.from(next, 'latin1'));
    restored.push(target.absPath);
  }
  return restored;
}
