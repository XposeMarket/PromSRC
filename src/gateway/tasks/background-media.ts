import fs from 'node:fs';
import path from 'node:path';
import { isPathInWorkspace } from '../../tools/workspace-context';

// Index matching delimiters once per paragraph, so an unmatched opener never
// scans the rest of the paragraph. Only openers interpret backslash escapes.
function spanEnds(text: string): Map<number, number> {
  const runs = Array.from(text.matchAll(/`+/g));
  const next = new Map<number, number>(), ends = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const start = runs[i].index!, length = runs[i][0].length;
    let j = start;
    while (j > 0 && text[j - 1] === '\\') j--;
    const end = next.get(length - (start - j) % 2);
    if (end !== undefined) ends.set(start, end);
    next.set(length, start + length);
  }
  return ends;
}

/** Canvas serves relative URLs from the configured workspace, not the worker cwd. */
export function backgroundMedia(text: string, cwd: string | undefined, root: string): string {
  if (!cwd || text.length > 256 * 1024 || !text.includes('![') || !path.isAbsolute(cwd)) return text;
  const prefix = path.relative(root, cwd);
  if (!prefix || path.isAbsolute(prefix) || prefix.split(path.sep)[0] === '..' || !isPathInWorkspace(root, cwd)) return text;
  let repairs = 0, probes = 0;
  const repair = (raw: string): string | undefined => {
    if (repairs >= 32 || probes >= 128 || /[?#:]/.test(raw)) return;
    try {
      const local = decodeURIComponent(raw).replace(/\\/g, '/');
      if (/^\/|:/.test(local) || local.split('/').includes('..') || !/\.(?:png|jpe?g|webp|gif|avif|bmp|mp4|webm|mov)$/i.test(local)) return;
      probes++;
      const file = path.resolve(cwd, local);
      if (fs.statSync(path.resolve(root, local), { throwIfNoEntry: false })?.isFile()
        || !isPathInWorkspace(cwd, file) || !fs.statSync(file).isFile()) return;
      const url = path.relative(root, file).split(path.sep).map(encodeURIComponent).join('/').replace(/\(/g, '%28').replace(/\)/g, '%29');
      repairs++;
      return url;
    } catch { return; }
  };

  const inline = (s: string) => {
    const ends = spanEnds(s);
    // Consume a whole image before interpreting ticks within its alt/title.
    // Don't retry overlapping alt text at every opener in a run of malformed ![.
    const token = /(!\[(?:(?!!\[)[^\]\n]){0,1024}\]\()(?:(?:<([^<>\r\n]{1,2048})>|([^()<>\s]{1,2048}))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?|([^()<>\r\n]{1,2048}))\)|`+/g;
    let start = 0, out = '', m: RegExpExecArray | null;
    while ((m = token.exec(s))) {
      if (m[0][0] === '`') {
        token.lastIndex = ends.get(m.index) ?? token.lastIndex;
        continue;
      }
      const raw = m[2] ?? m[3] ?? m[4];
      const url = repair(raw);
      if (url === undefined) continue;
      const dest = m.index + m[1].length;
      out += s.slice(start, dest) + url;
      start = dest + raw.length + (m[2] === undefined ? 0 : 2);
    }
    return out + s.slice(start);
  };

  // Fences and paragraph breaks bound inline spans. Leave fenced bytes untouched.
  let fence = '', fenceDepth = 0, start = 0, out = '';
  for (const m of text.matchAll(/^( {0,3}>(?:[ \t]{0,4}>)*[ \t]?)? {0,3}(`{3,}|~{3,})([^\r\n]*)|^(?<!\r)[ \t]*\r?$/gm)) {
    const [line, quote, marker, tail] = m;
    const depth = quote?.match(/>/g)?.length ?? 0;
    if (fence) {
      if (!marker?.startsWith(fence) || depth !== fenceDepth || tail.trim()) continue;
      out += text.slice(start, m.index! + line.length);
      fence = '';
    } else {
      if (marker?.startsWith('`') && tail.includes('`')) continue;
      out += inline(text.slice(start, m.index)) + line;
      fence = marker ?? '';
      fenceDepth = depth;
    }
    start = m.index! + line.length;
  }
  return out + (fence ? text.slice(start) : inline(text.slice(start)));
}
