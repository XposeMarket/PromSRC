// Module hooks half of observe.cjs: logs every ESM file node resolves. Runs on node's hooks thread.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let fd = null;
let dir = '';
const seen = new Set();
export function initialize(data) { dir = data.dir; }
function log(url) {
  if (!dir || !String(url).startsWith('file:') || seen.has(url)) return;
  seen.add(url);
  try {
    if (fd === null) fd = fs.openSync(path.join(dir, `${process.pid}-esm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`), 'a');
    const line = Buffer.from(`R\t${fileURLToPath(url)}\n`);
    if (fs.writeSync(fd, line) !== line.length) throw new Error('short write');
  } catch {
    // Same rule as observe.cjs: without its "whole" marker the observation is never used.
    try { fs.unlinkSync(path.join(dir, 'whole')); } catch (error) { if (error.code !== 'ENOENT') process.kill(process.pid, 'SIGKILL'); }
  }
}
export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  log(result.url);
  return result;
}
export async function load(url, context, next) {
  log(url);
  return next(url, context);
}
