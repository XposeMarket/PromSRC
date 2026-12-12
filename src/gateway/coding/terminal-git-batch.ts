import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { lockFreeGitReadOptions } from '../../runtime/git-read';

const BATCH_BYTES = 4 * 1024 * 1024;

function git(root: string, args: string[], input: string, maxBuffer: number): Buffer {
  const invocation = lockFreeGitReadOptions(args);
  return execFileSync('git', invocation.args, {
    cwd: root, env: invocation.env, input, maxBuffer, timeout: 15_000, windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
}

/** Query even missing paths together. Only ask for the contents of bounded blobs.
 * Paths never enter argv. Newlines are not representable in the line protocol;
 * leave them (and unrecognized replies) to the original single-path reader. */
export function visitHeadBlobs(root: string, head: string, paths: string[], maxBytes: number,
  readOne: (file: string) => Buffer | null, visit: (file: string, bytes: Buffer) => void): void {
  const single = (file: string) => { const bytes = readOne(file); if (bytes) visit(file, bytes); };
  if (paths.length < 2) { paths.forEach(single); return; }
  const safe = paths.filter(file => !/[\r\n]/.test(file));
  for (const file of paths) if (/[\r\n]/.test(file)) single(file);
  for (let i = 0; i < safe.length; i += 1024) {
    const files = safe.slice(i, i + 1024);
    const specs = files.map(file => `${head}:${file}`);
    let lines: string[];
    try {
      lines = git(root, ['cat-file', '--batch-check'], specs.join('\n') + '\n', BATCH_BYTES).toString('utf8').split('\n');
      if (lines.pop() !== '' || lines.length !== files.length) throw new Error('Incomplete batch-check');
    } catch { files.forEach(single); continue; }
    let group: { file: string; oid: string; size: number }[] = [];
    let total = 0;
    const flush = () => {
      if (!group.length) return;
      const contents: Buffer[] = [];
      try {
        const response = git(root, ['cat-file', '--batch'], group.map(item => item.oid).join('\n') + '\n', total + 100 * group.length);
        let offset = 0;
        for (const { oid, size } of group) {
          const header = `${oid} blob ${size}\n`;
          if (response.toString('ascii', offset, offset + header.length) !== header) throw new Error('Unexpected blob');
          offset += header.length;
          if (response[offset + size] !== 10) throw new Error('Incomplete blob');
          contents.push(response.subarray(offset, offset + size));
          offset += size + 1;
        }
      } catch { contents.length = 0; }
      group.forEach(({ file }, j) => contents[j] ? visit(file, contents[j]) : single(file));
      group = [];
      total = 0;
    };
    lines.forEach((line, j) => {
      if (line === `${specs[j]} missing`) return;
      const match = /^([a-f0-9]{40}|[a-f0-9]{64}) blob (\d+)$/.exec(line);
      if (!match) { single(files[j]); return; }
      const size = Number(match[2]);
      if (size > maxBytes) return;
      if (total + size > BATCH_BYTES) flush();
      group.push({ file: files[j], oid: match[1], size });
      total += size;
    });
    flush();
  }
}

export interface DiffInput { display: string; before: Buffer | null; after: Buffer | null }

/** Same Git diff as a pair of temp files, but numbered pairs let Git produce all
 * hunks in one invocation. Real paths (including control characters) never appear
 * in the framing. A line of file content always starts with a diff prefix. */
export function batchDiffs(pairs: DiffInput[], limit: number): Map<number, string> {
  const parsed = new Map<number, string>();
  if (pairs.length < 2) return parsed;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prometheus-terminal-diffs-'));
  try {
    for (const side of ['before', 'after'] as const) {
      fs.mkdirSync(path.join(dir, side));
      pairs.forEach((pair, i) => fs.writeFileSync(path.join(dir, side, String(i)), pair[side] || Buffer.alloc(0)));
    }
    let raw = '';
    try {
      git(dir, ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-renames', '--no-ext-diff', '--no-color',
        '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '--', 'before', 'after'], '', BATCH_BYTES * 4);
    } catch (e) {
      const error = e as { status?: number; stdout?: Buffer; code?: string };
      if (error.status !== 1 || error.code || !Buffer.isBuffer(error.stdout)) return parsed;
      raw = error.stdout.toString('utf8').replace(/\r\n/g, '\n');
    }
    for (const part of raw.split(/(?:^|(?<=\n))diff --git /).slice(1)) {
      const header = /^a\/before\/(\d+) b\/after\/\1\n/.exec(part);
      if (!header) return new Map();
      const index = Number(header[1]);
      const pair = pairs[index];
      if (!pair || parsed.has(index)) return new Map();
      if (Buffer.byteLength(part) > limit) continue;
      const body = part.slice(header[0].length).replace(/^index [^\n]*\n/, '')
        .replace(/^--- a\/before\/\d+\n\+\+\+ b\/after\/\d+\n/, () => `--- a/${pair.display}\n+++ b/${pair.display}\n`);
      parsed.set(index, body.trimEnd() + '\n');
    }
    return parsed;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
