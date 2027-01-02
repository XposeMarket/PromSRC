import assert from 'node:assert/strict';
import express from 'express';
import cors from 'cors';
import { buildGatewayCorsOptions } from '../gateway-auth';
import { createServer } from './server';

async function main(): Promise<void> {
  const app = express();
  app.use((req, res, next) => cors(buildGatewayCorsOptions(req))(req, res, next));
  app.get('/api/system-stats', (_req, res) => { res.json({ paired: true }); });
  const expected = {
    contextBuild: { active: 1, queued: 2, maxConcurrency: 2 },
    postTurn: { active: false, queued: 3 },
    sessionPersistence: { active: true, pending: 4 },
  };
  const { server } = createServer(app, 0, '127.0.0.1', undefined, undefined, () => expected);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/status`);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.deepEqual(body.gatewayQueues, expected);
    assert.equal(body.fastPath, true);
    const origin = 'https://phone-a.example.ts.net';
    const paired = await fetch(`http://127.0.0.1:${address.port}/api/system-stats`, {
      headers: { Origin: origin, 'X-Pairing-Token': 'test-device' },
    });
    assert.equal(paired.headers.get('access-control-allow-origin'), origin);
    assert.deepEqual(await paired.json(), { paired: true });
    const healthResponse = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    assert.equal(healthResponse.status, 200);
    const health = await healthResponse.json() as any;
    assert.equal(health.pid, process.pid);
    assert.equal(health.processStartedAt, Number(process.env.PROMETHEUS_GATEWAY_PROCESS_STARTED_AT || 0));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  console.log('server status fast-path regression passed');
}

void main();
