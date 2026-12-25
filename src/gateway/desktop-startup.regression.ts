import assert from 'node:assert/strict';
import http from 'node:http';
import { getDesktopStartup, setDesktopStartup } from './desktop-startup';
import { resolveToolCapabilityMetadata } from './tool-capabilities';

async function main(): Promise<void> {
  delete process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL;
  const headless = await getDesktopStartup();
  assert.equal(headless.supported, false);
  assert.match(headless.reason, /desktop app/);
  await assert.rejects(setDesktopStartup(true), /desktop app/);

  let enabled = false;
  let supported = true;
  let outdated = false;
  const writes: unknown[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      assert.equal(req.url, '/login-startup');
      res.setHeader('content-type', 'application/json');
      if (outdated) { res.statusCode = 404; res.end(JSON.stringify({ error: 'Unknown native browser RPC route.' })); return; }
      if ('enabled' in body) { writes.push(body.enabled); enabled = body.enabled; }
      res.end(JSON.stringify({ ok: true, result: { supported, enabled, reason: supported ? '' : 'Separate instance.' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = `http://127.0.0.1:${(server.address() as any).port}`;
  process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'test-token';
  try {
    assert.equal((await getDesktopStartup()).enabled, false);
    assert.deepEqual(writes, [], 'reading never writes');
    assert.equal((await setDesktopStartup(true)).enabled, true);
    assert.equal((await setDesktopStartup(false)).enabled, false);
    for (const bad of ['true', 1, undefined, null]) await assert.rejects(setDesktopStartup(bad), /true or false/);
    assert.deepEqual(writes, [true, false]);

    supported = false;
    await assert.rejects(setDesktopStartup(true), /Separate instance/);
    assert.deepEqual(writes, [true, false], 'an unsupported desktop is never asked to change');

    outdated = true;
    await assert.rejects(getDesktopStartup(), /reopen Prometheus/);
  } finally {
    server.close();
  }

  assert.equal(resolveToolCapabilityMetadata('startup_setting', undefined, { action: 'get' }).readOnly, true);
  assert.equal(resolveToolCapabilityMetadata('startup_setting', undefined, { action: 'set', enabled: true }).readOnly, false);
  console.log('desktop startup regression passed');
}

main().catch((error) => { console.error(error); process.exit(1); });
