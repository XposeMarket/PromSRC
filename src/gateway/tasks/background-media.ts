import fs from 'node:fs';
import path from 'node:path';
import { isPathInWorkspace } from '../../tools/workspace-context';

// Pair each backtick run with the next run of the same length. Unmatched runs are literal.
function outsideSpans(text: string, rewrite: (s: string) => string): string {
  const runs = Array.from(text.matchAll(/`+/g));
  const next = new Map<number, number>();
  const ends = runs.map(() => -1);
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i][0].length;
    ends[i] = next.get(length) ?? -1;
    next.set(length, i);
  }
  let start = 0, out = '';
  for (let i = 0; i < runs.length; i++) {
    if (ends[i] < 0) continue;
    const open = runs[i].index;
    i = ends[i];
    const end = runs[i].index! + runs[i][0].length;
    out += rewrite(text.slice(start, open)) + text.slice(open, end);
    start = end;
  }
  return out + rewrite(text.slice(start));
}

/** Canvas serves relative URLs from the configured workspace, not the worker cwd. */
export function backgroundMedia(text: string, cwd: string | undefined, root: string): string {
  if (!cwd || !text.includes('![') || !path.isAbsolute(cwd)) return text;
  const prefix = path.relative(root, cwd);
  if (!prefix || path.isAbsolute(prefix) || prefix.split(path.sep)[0] === '..' || !isPathInWorkspace(root, cwd)) return text;
  let repairs = 0, probes = 0;
  const image = /(!\[[^\]\n]{0,1024}\]\()(?:<([^<>\r\n]{1,2048})>|([^()<>\s]{1,2048}))([ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?\)/g;
  const rewrite = (s: string) => s.replace(image, (original, start: string, angle: string | undefined, bare: string, title = '') => {
    const raw = angle ?? bare;
    if (repairs >= 32 || probes >= 128 || /[?#:]/.test(raw)) return original;
    try {
      const local = decodeURIComponent(raw).replace(/\\/g, '/');
      if (/^\/|:/.test(local) || local.split('/').includes('..') || !/\.(?:png|jpe?g|webp|gif|avif|bmp|mp4|webm|mov)$/i.test(local)) return original;
      probes++;
      const file = path.resolve(cwd, local);
      if (fs.statSync(path.resolve(root, local), { throwIfNoEntry: false })?.isFile()
        || !isPathInWorkspace(cwd, file) || !fs.statSync(file).isFile()) return original;
      const url = path.relative(root, file).split(path.sep).map(encodeURIComponent).join('/').replace(/\(/g, '%28').replace(/\)/g, '%29');
      repairs++;
      return start + url + title + ')';
    } catch { return original; }
  });

  // Fences and paragraph breaks bound inline spans. Leave fenced bytes untouched.
  let fence = '', start = 0, out = '';
  for (const m of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)|^(?<!\r)[ \t]*\r?$/gm)) {
    const [line, marker, tail] = m;
    if (fence) {
      if (!marker?.startsWith(fence) || tail.trim()) continue;
      out += text.slice(start, m.index! + line.length);
      fence = '';
    } else {
      if (marker?.startsWith('`') && tail.includes('`')) continue;
      out += outsideSpans(text.slice(start, m.index), rewrite) + line;
      fence = marker ?? '';
    }
    start = m.index! + line.length;
  }
  return out + (fence ? text.slice(start) : outsideSpans(text.slice(start), rewrite));
}
