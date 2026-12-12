import fs from 'node:fs';
import path from 'node:path';
import { isPathInWorkspace } from '../../tools/workspace-context';

/** Canvas serves relative URLs from the configured workspace, not the worker cwd. */
export function backgroundMedia(text: string, cwd: string | undefined, root: string): string {
  if (!cwd || !text.includes('![') || !path.isAbsolute(cwd)) return text;
  const prefix = path.relative(root, cwd);
  if (!prefix || path.isAbsolute(prefix) || prefix.split(path.sep)[0] === '..' || !isPathInWorkspace(root, cwd)) return text;
  let remaining = 32;
  let fence = '';
  return text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      return line;
    }
    if (fence || !line.includes('![')) return line;
    return line.replace(/`[^`]*`|(!\[[^\]\n]{0,1024}\]\()([^()\n<>?#:%]{1,2048}\.(?:png|jpe?g|webp|gif|avif|bmp|mp4|webm|mov))\)/gi,
      (original, start: string, name: string) => {
        if (!name || remaining-- <= 0) return original;
        const local = name.replace(/\\/g, '/');
        if (local.startsWith('/') || local.split('/').includes('..')) return original;
        try {
          const file = path.resolve(cwd, local);
          // Existing canvas URLs win. Never search other projects by basename.
          if (fs.statSync(path.resolve(root, local), { throwIfNoEntry: false })?.isFile()
            || !isPathInWorkspace(cwd, file) || !fs.statSync(file).isFile()) return original;
          return start + path.relative(root, file).split(path.sep).join('/') + ')';
        } catch { return original; }
      });
  }).join('\n');
}
