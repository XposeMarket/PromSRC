import fs from 'fs';
import path from 'path';

export type ScreenshotSaveResult =
  | { ok: true; relPath: string; absPath: string; bytes: number }
  | { ok: false; error: string };

/**
 * Write a captured screenshot to a workspace file (browser_observe and
 * desktop_screen `save_path`). Agents need proof screenshots as files, and
 * with no way to save one they shelled out to headless Chrome or a PowerShell
 * screen grab (harness bench 2026-11-30: ~30 s and 2-3 extra calls per task).
 * The path must stay inside the workspace and outside .prometheus; the file
 * extension is corrected to match the real image format.
 */
export function saveScreenshotToWorkspace(
  workspacePath: string,
  requested: unknown,
  image: Buffer | null | undefined,
  mimeType?: string,
): ScreenshotSaveResult {
  const raw = String(requested ?? '').trim();
  if (!raw) return { ok: false, error: 'save_path is empty' };
  if (!image || !image.length) return { ok: false, error: 'the capture is empty' };
  const root = path.resolve(workspacePath || process.cwd());
  let abs = path.resolve(path.isAbsolute(raw) ? raw : path.join(root, raw));
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: `save_path must be a file inside the workspace (got ${raw})` };
  }
  if (/^\.prometheus(?:\/|$)/i.test(rel)) return { ok: false, error: 'save_path cannot be inside .prometheus' };
  // Lexical containment is not enough: a junction/symlink inside the workspace
  // could redirect the write. Check the physical path of the nearest existing
  // ancestor and refuse an existing link at the destination itself.
  try {
    const realRoot = fs.realpathSync.native(root);
    let probe = path.dirname(abs);
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    const realRel = path.relative(realRoot, fs.realpathSync.native(probe)).replace(/\\/g, '/');
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) return { ok: false, error: `save_path resolves outside the workspace (got ${raw})` };
    if (/^\.prometheus(?:\/|$)/i.test(realRel)) return { ok: false, error: 'save_path cannot be inside .prometheus' };
  } catch (err: any) {
    return { ok: false, error: `could not resolve save_path: ${err?.message || err}` };
  }
  const actualExt = mimeType === 'image/jpeg' ? '.jpg' : '.png';
  const ext = path.extname(abs).toLowerCase();
  if (!['.png', '.jpg', '.jpeg'].includes(ext)) abs += actualExt;
  else if ((ext === '.png') !== (actualExt === '.png')) abs = abs.slice(0, -ext.length) + actualExt;
  try {
    if (fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) return { ok: false, error: 'save_path is a link; refusing to write through it' };
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, image);
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
  return { ok: true, absPath: abs, relPath: path.relative(root, abs).replace(/\\/g, '/'), bytes: image.length };
}
