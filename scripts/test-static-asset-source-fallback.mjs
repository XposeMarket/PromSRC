// Source-mode gateways (no generated/public-web-ui) must serve the public artwork URLs that
// markup hard-codes (/static/assets/prometheus-one/p1-mark-ring.png etc.) from web-ui/src/assets,
// without exposing any other source path under /static and without beating packaged roots.
// Portable: bundles the helper with esbuild into a temp dir and checks a temp source-only fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const repo = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-static-asset-'));
try {
  const outfile = path.join(tmp, 'helper.mjs');
  await build({ entryPoints: [path.join(repo, 'src/gateway/core/static-asset-source-fallback.ts')], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'silent' });
  const { resolveStaticAssetSourceFallback } = await import(pathToFileURL(outfile).href);

  // Source-only fixture: web-ui/src/assets + a non-asset source file; no generated/public-web-ui.
  const webUiRoot = path.join(tmp, 'fixture', 'web-ui');
  const mark = path.join(webUiRoot, 'src', 'assets', 'prometheus-one', 'p1-mark-ring.png');
  fs.mkdirSync(path.dirname(mark), { recursive: true });
  fs.writeFileSync(mark, 'PNG');
  fs.writeFileSync(path.join(webUiRoot, 'src', 'secret.js'), 'x');
  fs.writeFileSync(path.join(webUiRoot, 'index.html'), '<img src="/static/assets/prometheus-one/p1-mark-ring.png">');

  // Before the fix only web-ui/static/* was tried: that path does not exist in a source tree.
  assert.equal(fs.existsSync(path.join(webUiRoot, 'static', 'assets', 'prometheus-one', 'p1-mark-ring.png')), false);

  const hit = resolveStaticAssetSourceFallback('/static/assets/prometheus-one/p1-mark-ring.png', webUiRoot);
  assert.equal(hit, path.resolve(mark), 'P1 mark resolves to web-ui/src/assets in source mode');
  assert.equal(fs.readFileSync(hit, 'utf8'), 'PNG');

  for (const bad of [
    '/static/assets/../secret.js',
    '/static/assets/../../index.html',
    '/static/assets/..\\secret.js',
    '/static/assets/%2e%2e/secret.js'.replace('%2e%2e', '..'),
    '/static/secret.js',
    '/static/styles/app.css',
    '/src/assets/prometheus-one/p1-mark-ring.png',
    '/static/assets/',
    '/static/assets/a\0b.png',
  ]) {
    assert.equal(resolveStaticAssetSourceFallback(bad, webUiRoot), null, `must not resolve ${JSON.stringify(bad)}`);
  }

  // Wiring: fallback is source-mode only and pushed after the packaged/public candidates.
  const server = fs.readFileSync(path.join(repo, 'src/gateway/core/server.ts'), 'utf8');
  const branch = server.slice(server.indexOf("} else if (pathname.startsWith('/static/')) {"), server.indexOf("} else if (pathname.startsWith('/assets/')) {"));
  assert.ok(branch.length > 0, '/static/ branch present');
  const pub = branch.indexOf('push(publicRoot, pathname)');
  const fallback = branch.indexOf('resolveStaticAssetSourceFallback(pathname, webUiRoot)');
  assert.ok(pub >= 0 && fallback > pub, 'packaged public root stays first; source fallback is last');
  assert.match(branch, /webUiRoot === publicRoot \? null/, 'fallback disabled when serving the packaged build');
  console.log('static asset source fallback: P1 mark served from web-ui/src/assets in source mode; traversal and non-asset paths rejected; packaged priority kept: OK');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
