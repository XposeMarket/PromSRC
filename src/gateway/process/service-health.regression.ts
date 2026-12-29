import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { probeServiceHealth, serviceVerdict } from './service-health';

async function main() {
  const server = http.createServer((req, res) => {
    res.writeHead(Number(new URL(req.url || '/', 'http://x').searchParams.get('status')) || 404);
    res.end('body');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const verdict = async (url: string, asked: boolean) => serviceVerdict('running', await probeServiceHealth(url, asked, 3000));
  try {
    assert.equal(await verdict(`${base}?status=200`, false), 'running_and_healthy');
    // Only a port was given: no page at "/" says nothing about health.
    assert.equal(await verdict(base, false), 'running_and_responding');
    // A WebSocket-only service, also when its URL was named.
    assert.equal(await verdict(`${base}?status=426`, false), 'running_and_responding');
    const upgrade = await probeServiceHealth(`${base}?status=426`, true, 3000);
    assert.equal(serviceVerdict('running', upgrade), 'running_and_responding');
    assert.equal(upgrade.healthy, false);
    assert.match(String(upgrade.note), /WebSocket/);
    // Real problems stay problems.
    assert.equal(await verdict(base, true), 'running_but_unhealthy', 'a named health URL that is missing');
    assert.equal(await verdict(`${base}?status=500`, false), 'running_but_unhealthy');
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  const down = await probeServiceHealth(base, false, 3000);
  assert.equal(serviceVerdict('running', down), 'running_but_unhealthy');
  assert.ok(down.error);
  assert.equal(serviceVerdict('running', null), 'running_unprobed');
  assert.equal(serviceVerdict('exited', { healthy: true, url: '', latency_ms: 0 }), 'process_exited');
  console.log('service-health regression: ok');
}

main().catch((error) => { console.error(error); process.exit(1); });
