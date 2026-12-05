import assert from 'node:assert/strict';
import express from 'express';
import { createTaskLiveRouter } from '../src/gateway/routes/task-live.router';
import { TaskLiveViews } from '../src/gateway/task-live-view';
import { loadSharp } from '../src/image-generation/sharp-loader';
async function test() {
  let running = true,
    secret = false,
    revoked = false,
    duringCapture = () => {};
  const inputs: any[] = [];
  const views = new TaskLiveViews(() => running);
  views.bind('run', 'chat', 'handset');
  await views.agent(
    'chat',
    'desktop_screenshot',
    async () => 'ok',
    () => 'blocked',
  );
  const bytes = await (loadSharp() as any)({
    create: { width: 20, height: 10, channels: 3, background: 'white' },
  })
    .png()
    .toBuffer();
  const app = express();
  app.use(
    express.json(),
    createTaskLiveRouter({
      views,
      owner: (t) =>
        !revoked && t === 'paired'
          ? 'handset'
          : t === 'other'
            ? 'different'
            : undefined,
      privateNow: () => secret,
      grab: async () => {
        duringCapture();
        return {
          bytes,
          target: 'fixture-window',
          bounds: { left: -100, top: 20, width: 101, height: 51 },
        };
      },
      deliver: async (_sid, _f, input, valid) => {
        valid();
        inputs.push(input);
      },
    }),
  );
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((ok) => srv.once('listening', ok));
  const origin = `http://127.0.0.1:${(srv.address() as any).port}`;
  const call = (a: string, b: object = {}, token = 'paired', o = origin) =>
    fetch(origin + '/' + a, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        origin: o,
        'x-pairing-token': token,
      },
      body: JSON.stringify({
        sessionId: 'chat',
        run: 'run',
        surface: 'desktop',
        ...b,
      }),
    });
  try {
    assert.equal((await call('frame', {}, '')).status, 403);
    assert.equal(
      (await call('frame', {}, 'paired', 'https://other.invalid')).status,
      403,
    );
    assert.equal((await call('frame', {}, 'other')).status, 409);
    assert.equal((await call('frame', { run: 'old' })).status, 409);
    assert.equal((await call('frame', { surface: 'browser' })).status, 409);
    const response = await call('frame');
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    const frame = ((await response.json()) as any).id;
    assert(frame);
    const input = { kind: 'click', x: 0.5, y: 0.5, frame };
    assert.equal((await call('input', input)).status, 409);
    assert.equal((await call('take', { frame })).status, 200);
    assert.equal((await call('input', { ...input, x: 1.5 })).status, 409);
    assert.equal((await call('input', input)).status, 200);
    assert.deepEqual(inputs, [{ kind: 'click', x: -50, y: 45 }]);
    assert.equal((await call('input', input)).status, 409);
    duringCapture = () => {
      secret = true;
    };
    const hidden = await call('frame');
    assert.equal(hidden.status, 409);
    assert(!/base64/.test(await hidden.text()));
    assert.equal((await call('release')).status, 200);
    secret = false;
    duringCapture = () => {
      revoked = true;
    };
    assert.equal((await call('frame')).status, 409);
    assert.equal((await call('state')).status, 403);
    revoked = false;
    running = false;
    assert.deepEqual(await (await call('state')).json(), { active: false });
    console.log(
      'PASS paired HTTP flow, cross-origin/device/run refusals, mapping, no-store, read-only watch, replay, protected capture and mid-frame revocation',
    );
  } finally {
    srv.close();
    srv.closeAllConnections();
  }
}
test().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
