/**
 * Regression: Accept-Encoding negotiation and service-worker module consistency.
 *
 * 1. ENCODING (src/gateway/core/server.ts)
 *    pickCompressionEncoding() substring-matched `br` and `gzip` with no q-value
 *    parsing. In HTTP, `q=0` means "not acceptable", so `br;q=0, gzip;q=1`
 *    returned brotli - an encoding the client explicitly refused. This imports the
 *    REAL exported function rather than a mirrored copy, so the shipped
 *    negotiation is what gets asserted.
 *
 * 2. MODULE CONSISTENCY (web-ui/service-worker.js)
 *    Cache-first was applied to mutable /src/ and /static/ URLs alongside
 *    content-hashed /build/ URLs. Mutable modules live at stable URLs, so each one
 *    could refresh independently and a load could mix a new importer with an old
 *    dependency; a renamed export then fails the real `import` and the app does not
 *    start. Bumping RELEASE_VERSION does not help because the skew happens within a
 *    single cache generation.
 *
 * 3. LAUNCH COST (src/gateway/core/server.ts)
 *    Every app launch revalidates the whole module graph. Files were compressed
 *    before the 304 check, and compressed even for the desktop app on the same
 *    machine, all on the main thread of a gateway that is still starting.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import zlib from 'node:zlib';
import { pickCompressionEncoding, sendRawFile } from './core/server';

function pick(acceptEncoding?: string): 'br' | 'gzip' | null {
  return pickCompressionEncoding({
    headers: acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding },
  } as unknown as http.IncomingMessage);
}

function assertEncodingNegotiation(): void {
  // Normal negotiation still prefers brotli.
  assert.equal(pick('br, gzip'), 'br', 'brotli is preferred when both are acceptable');
  assert.equal(pick('gzip'), 'gzip', 'gzip is selected when it is the only option');
  assert.equal(pick('gzip, deflate'), 'gzip', 'gzip is selected alongside unsupported encodings');
  assert.equal(pick(''), null, 'an empty Accept-Encoding selects no compression');
  assert.equal(pick(undefined), null, 'an absent Accept-Encoding selects no compression');

  // q=0 means "not acceptable". These are the protocol violations.
  assert.equal(
    pick('br;q=0, gzip;q=1'),
    'gzip',
    'REGRESSION: brotli was selected despite br;q=0. In HTTP q=0 means NOT ACCEPTABLE, so this '
    + 'returns an encoding the client explicitly refused.',
  );
  assert.equal(
    pick('gzip;q=0'),
    null,
    'REGRESSION: gzip was selected despite gzip;q=0',
  );
  assert.equal(
    pick('gzip;q=0, br;q=0'),
    null,
    'REGRESSION: an encoding was selected despite every supported encoding being forbidden',
  );
  assert.equal(pick('*;q=0'), null, 'a wildcard rejection must forbid every encoding');
  assert.equal(
    pick('identity;q=0'),
    null,
    'identity;q=0 names no supported encoding, so nothing is acceptable',
  );

  // Wildcards, spacing and casing.
  assert.equal(pick('*'), 'br', 'a bare wildcard accepts brotli');
  assert.equal(pick('*;q=0, gzip;q=1'), 'gzip', 'an explicit token overrides a wildcard rejection');
  assert.equal(pick('br;q=0, *;q=1'), 'gzip', 'a wildcard must not resurrect an explicitly forbidden encoding');
  assert.equal(pick('  BR ;  Q=1 , gzip'), 'br', 'parsing tolerates whitespace and casing');
  assert.equal(pick('br;q=0.001'), 'br', 'a small positive q-value is still acceptable');
}

function assertServiceWorkerModulePolicy(): void {
  const source = fs.readFileSync(
    path.join(__dirname, '..', '..', 'web-ui', 'service-worker.js'),
    'utf-8',
  );

  const buildBranch = /startsWith\('\/build\/'\)[\s\S]{0,400}?cacheFirstRevalidate/.test(source);
  assert.ok(
    buildBranch,
    'content-hashed /build/ assets should stay cache-first; their URL never changes meaning',
  );

  const mutableBranch = source.match(
    /startsWith\('\/src\/'\)[\s\S]{0,400}?(staleWhileRevalidate|networkFirst|cacheFirstRevalidate)/,
  );
  assert.ok(mutableBranch, 'the service worker must route /src/ explicitly');
  assert.notEqual(
    mutableBranch![1],
    'cacheFirstRevalidate',
    'REGRESSION: mutable /src/ modules are served cache-first. They live at stable URLs, so each '
    + 'module refreshes independently and one load can mix a new importer with an old dependency. '
    + 'A renamed export then fails the real `import` and the app does not start at all.',
  );

  assert.ok(
    /cacheFirstRevalidate\(request, cacheName, event\)|cacheFirstRevalidate\(\s*request,\s*cacheName,\s*event\s*\)/.test(source)
    || /function cacheFirstRevalidate\(request, cacheName, event\)/.test(source),
    'cacheFirstRevalidate must receive the fetch event so it can extend the worker lifetime',
  );
  assert.ok(
    /event\.waitUntil\(settled\)|waitUntil\(revalidate/.test(source),
    'REGRESSION: background revalidation is not attached to event.waitUntil(), so the browser may '
    + 'terminate the worker after respondWith() settles and before the refresh is written.',
  );
}

async function assertLaunchDoesNotCompress(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-launch-'));
  const file = path.join(dir, 'module.js');
  const source = 'export const value = 1; // repeated source text\n'.repeat(400);
  fs.writeFileSync(file, source);
  let compressions = 0;
  const original = zlib.brotliCompressSync;
  zlib.brotliCompressSync = ((...args: Parameters<typeof original>) => { compressions += 1; return original(...args); }) as typeof original;
  const server = http.createServer((req, res) => { if (!sendRawFile(req, res, file)) { res.statusCode = 404; res.end(); } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (headers: Record<string, string>) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: (server.address() as { port: number }).port, path: '/src/module.js', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  const phone = { 'accept-encoding': 'gzip, br', 'x-forwarded-for': '203.0.113.9' };
  const desktop = { 'accept-encoding': 'gzip, br' };
  try {
    const local = await get(desktop);
    assert.equal(local.headers['content-encoding'], undefined, 'the desktop app gets the file as it is on disk');
    assert.equal(local.body.toString('utf8'), source);
    assert.equal(Number(local.headers['content-length']), local.body.length);

    // Validators a browser may hold from either kind of response, on a cold gateway.
    const plainTag = String(local.headers.etag);
    const brTag = plainTag.replace(/"$/, '-br"');
    for (const headers of [desktop, phone]) {
      for (const tag of [plainTag, brTag]) {
        const reply = await get({ ...headers, 'if-none-match': tag });
        assert.equal(reply.status, 304);
        assert.equal(reply.headers.etag, tag, 'a 304 confirms the version the browser holds');
        assert.equal(reply.headers['content-encoding'], undefined);
        assert.equal(reply.body.length, 0);
      }
    }
    assert.equal(compressions, 0, 'REGRESSION: a page load on this machine, or a revalidation, compressed files');

    const remote = await get(phone);
    assert.equal(remote.headers['content-encoding'], 'br', 'phones and tunnels still get compressed files');
    assert.equal(remote.headers.etag, brTag);
    assert.match(String(remote.headers.vary), /Accept-Encoding/);
    assert.equal(zlib.brotliDecompressSync(remote.body).toString('utf8'), source);
    await get(phone);
    assert.equal(compressions, 1, 'and each version is compressed once');

    // A forbidden encoding never matches its validator, and an edit always reloads.
    assert.equal((await get({ 'accept-encoding': 'br;q=0', 'if-none-match': brTag })).status, 200);
    fs.writeFileSync(file, `${source}// edited`);
    assert.equal((await get({ ...desktop, 'if-none-match': plainTag })).status, 200);
  } finally {
    zlib.brotliCompressSync = original;
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  assertEncodingNegotiation();
  assertServiceWorkerModulePolicy();
  await assertLaunchDoesNotCompress();
  console.log('static-encoding-negotiation regression: OK');
}

main().catch((error) => { console.error(error); process.exit(1); });
