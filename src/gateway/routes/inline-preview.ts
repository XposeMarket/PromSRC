import { stat, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extname } from 'node:path';
import { loadSharp } from '../../image-generation/sharp-loader';
import { resolveRuntimeBinary } from '../../runtime/dependencies';

// Only called AFTER normal inline authorization and path resolution. No disk
// derivatives, raw request URLs, tokens, or caller-supplied encoder options.
const run = promisify(execFile);
const widths = new Set(['240', '480', '640', '960', '1280']);
const videos = new Set(['.mp4', '.mov', '.m4v', '.webm']);
const stills = new Set(['.jpeg', '.jpg', '.webp', '.png', '.avif']);
const MAX_BYTES = 32 * 1024 * 1024;
type Preview = { bytes: Buffer; etag: string; type: string };
const cache = new Map<string, Preview>();
const pending = new Map<string, Promise<Preview>>();
let used = 0;
let busy = 0;
const waiting: Array<() => void> = [];

async function limited<T>(job: () => Promise<T>): Promise<T> {
  if (busy < 2) busy++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try { return await job(); } finally {
    const next = waiting.shift();
    if (next) next(); else busy--;
  }
}

async function version(file: string) {
  const s = await stat(file, { bigint: true });
  if (!s.isFile() || !s.size) throw new Error('No source file');
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

async function poster(file: string, ext: string, width: number) {
  // Pin the input demuxer; never interpret a playlist, remote URL or sidecar.
  const { stdout } = await run(resolveRuntimeBinary('ffmpeg'), [
    '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
    '-f', ext === '.webm' ? 'matroska' : 'mov', '-threads', '1', '-i', file,
    '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn', '-filter_threads', '1',
    // Select a representative frame, not a black fade-in. Scale before
    // buffering, sample at most 12 frames, and keep very short clips usable.
    '-vf', `select=not(mod(n\\,4)),scale=${width}:${width * 2}:force_original_aspect_ratio=decrease,thumbnail=12`,
    '-threads', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { encoding: 'buffer', timeout: 8000, maxBuffer: 3 * 1024 * 1024, windowsHide: true });
  if (!stdout.length) throw new Error('No frame');
  return stdout;
}

async function still(file: string, width: number) {
  const handle = await open(file, 'r');
  let source: Buffer;
  try {
    const { size } = await handle.stat();
    if (size > MAX_BYTES) throw new Error('Large source');
    source = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(source, offset, size - offset, offset);
      if (!bytesRead) throw new Error('Source changed');
      offset += bytesRead;
    }
  } finally { await handle.close(); }
  // Only feed known raster containers to a decoder, even for renamed files.
  if (!(source[0] === 0xff && source[1] === 0xd8 && source[2] === 0xff) &&
      !source.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      !(source.toString('ascii', 0, 4) === 'RIFF' && source.toString('ascii', 8, 12) === 'WEBP') &&
      !/^ftypavi[fs]$/.test(source.toString('ascii', 4, 12))) throw new Error('Not a raster');
  const image = loadSharp()(source, { limitInputPixels: 40_000_000 });
  const info = await image.metadata();
  if ((info.pages || 1) > 1) throw new Error('Preserve animated media');
  return image.rotate().resize({ width, height: width * 2, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 84, effort: 3 }).toBuffer();
}

async function getPreview(file: string, variant: string): Promise<Preview> {
  const ext = extname(file).toLowerCase();
  const video = variant === 'poster';
  if (video ? !videos.has(ext) : !widths.has(variant) || !stills.has(ext)) throw new Error('Unsupported preview');
  const revision = await version(file);
  const key = JSON.stringify([file, revision, variant]);
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  const existing = pending.get(key);
  if (existing) return existing;
  if (pending.size >= 24) throw new Error('Preview queue full');
  const task = limited(async () => {
    const bytes = video ? await poster(file, ext, 640) : await still(file, Number(variant));
    if (revision !== await version(file)) throw new Error('Source changed');
    const etag = `"${createHash('sha256').update(bytes).digest('hex')}"`;
    const result = { bytes, etag, type: video ? 'image/jpeg' : 'image/webp' };
    if (bytes.length <= MAX_BYTES) {
      cache.set(key, result);
      used += bytes.length;
      while (used > MAX_BYTES || cache.size > 256) {
        const [oldest, value] = cache.entries().next().value!;
        used -= value.bytes.length;
        cache.delete(oldest);
      }
    }
    return result;
  });
  pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}

export async function serveInlinePreview(file: string, req: any, res: any) {
  try {
    const preview = await getPreview(file, String(req.query.preview));
    if (res.destroyed) return;
    res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
    res.setHeader('ETag', preview.etag);
    res.setHeader('Content-Type', preview.type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers['if-none-match'] === preview.etag) return res.status(304).end();
    res.setHeader('Content-Length', preview.bytes.length);
    res.end(preview.bytes);
  } catch {
    // Never return an entire movie as an image. A still may retry its original.
    if (!res.destroyed && !res.headersSent) res.set('Cache-Control', 'no-store').status(415).end();
  }
}
