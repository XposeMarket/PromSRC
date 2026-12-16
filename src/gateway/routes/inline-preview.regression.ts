import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { once } from 'node:events';
import { loadSharp } from '../../image-generation/sharp-loader';
import { resolveRuntimeBinary } from '../../runtime/dependencies';
import { serveInlinePreview } from './inline-preview';

async function main() {
  const folder = await mkdtemp(join(tmpdir(), 'inline-preview-'));
  const file = join(folder, 'example.png');
  const movie = join(folder, 'example.mp4');
  const sharp = loadSharp();
  const write = (r: number) => sharp({create: {width: 1400, height: 800, channels: 3, background:{r,g:40,b:70}}}).png().toFile(file);
  const app = express();
  app.get('/', async (req,res) => {
    if (req.headers.authorization !== 'test') { res.sendStatus(401); return; }
    await serveInlinePreview(req.query.video ? movie : file, req, res);
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/?preview=`;
    const get = (size: string, etag = '', authorization = 'test') => fetch(url + size, {headers:{authorization, 'if-none-match': etag}});
    await write(120);
    const original = await readFile(file);
    const results = await Promise.all(Array.from({length: 8}, () => get('640')));
    const tag = results[0].headers.get('etag');
    assert.ok(tag);
    for (const result of results) {
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('content-type'), 'image/webp');
      assert.equal(result.headers.get('etag'), tag);
      assert.match(result.headers.get('cache-control')!, /^private, no-cache, must-revalidate$/);
      assert.equal((await sharp(Buffer.from(await result.arrayBuffer())).metadata()).width, 640);
    }
    assert.equal((await get('640', tag)).status, 304);
    assert.equal((await get('640', tag, 'invalid')).status, 401);
    assert.equal((await get('480', tag)).status, 200);
    assert.equal((await get('6400')).status, 415);
    assert.equal((await get('poster')).status, 415);
    assert.deepEqual(await readFile(file), original);
    await write(20);
    const replaced = await get('640', tag);
    assert.equal(replaced.status, 200);
    assert.notEqual(replaced.headers.get('etag'), tag);
    await writeFile(file, '<svg/>');
    assert.equal((await get('640')).status, 415);
    await rm(file);
    assert.equal((await get('640', tag)).status, 415);
    execFileSync(resolveRuntimeBinary('ffmpeg'), ['-loglevel','error','-f','lavfi','-i','color=blue:s=720x480:d=0.3','-threads','1','-vcodec','mpeg4',movie]);
    const before = await readFile(movie);
    const frame = await get('poster&video=1');
    assert.equal(frame.status, 200);
    assert.equal(frame.headers.get('content-type'), 'image/jpeg');
    assert.equal((await sharp(Buffer.from(await frame.arrayBuffer())).metadata()).width, 640);
    assert.deepEqual(await readFile(movie), before);
    console.log('PASS: WebP, concurrent variants, revalidation, denial, replacement, unsupported/deleted sources, poster, originals');
  } finally {
    server.close();
    await rm(folder, { recursive:true, force:true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
