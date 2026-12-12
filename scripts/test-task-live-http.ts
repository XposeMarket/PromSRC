import assert from 'node:assert/strict';
import express from 'express';
import { createTaskLiveRouter } from '../src/gateway/routes/task-live.router';
import { TaskLiveViews } from '../src/gateway/task-live-view';
import { rememberLivePoint, liveCursor } from '../src/gateway/browser/task-live-cursor';
import { loadSharp } from '../src/image-generation/sharp-loader';
async function test() {
  let running = true,
    secret = false,
    revoked = false,
    desktopAllowed = false,
    duringDelivery = () => {},
    duringCapture = () => {};
  const inputs: any[] = [];
  const views = new TaskLiveViews(() => running);
  views.bind('run', 'chat', 'handset');
  await views.agent(
    'chat',
    'browser_snapshot',
    async () => 'ok',
    () => 'blocked',
  );
  const pixels = (background: string) => (loadSharp() as any)({
    create: { width: 20, height: 10, channels: 3, background },
  }).png().toBuffer();
  const [browserPixels, desktopPixels] = await Promise.all([pixels('white'), pixels('navy')]);
  const app = express();
  app.use(
    express.json(),
    createTaskLiveRouter({
      views,
      access: (t) => {
        const device = !revoked && t === 'paired' ? 'handset' : t === 'other' ? 'different' : undefined;
        return device ? { device, covers: s => s === 'browser' || (s === 'desktop' && desktopAllowed) } : undefined;
      },
      privateNow: () => secret,
      grab: async (_r, surface) => {
        duringCapture();
        return {
          bytes: surface === 'desktop' ? desktopPixels : browserPixels,
          target: 'fixture-window',
          bounds: { left: -100, top: 20, width: 101, height: 51 },
        };
      },
      deliver: async (_sid, _f, input, valid) => {
        await Promise.resolve();
        duringDelivery();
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
        surface: 'browser',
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
    views.bind('desk-run', 'desk-chat', 'handset');
    await views.agent('desk-chat', 'desktop_list_windows', async () => 'ok', () => 'blocked');
    const desk = { sessionId: 'desk-chat', run: 'desk-run', surface: 'desktop' };
    assert.deepEqual(await (await call('state', desk)).json(), { active: false, reason: 'desktop_not_enabled' });
    assert.deepEqual(await (await call('state', desk, 'other')).json(), { active: false });
    desktopAllowed = true;
    assert.equal((await call('frame', desk)).status, 200);
    // One device token, one task, two different pictures, and no second handoff or approval.
    await views.agent('desk-chat', 'browser_snapshot', async () => 'ok', () => 'blocked');
    const browser = { ...desk, surface: 'browser' };
    const browserShot = await (await call('frame', browser)).json() as any;
    const desktopShot = await (await call('frame', desk)).json() as any;
    assert.match(browserShot.image, /^data:image\/jpeg;base64,/);
    assert.match(desktopShot.image, /^data:image\/jpeg;base64,/);
    assert.notEqual(browserShot.image, desktopShot.image);
    assert.equal((await call('take', { ...desk, frame: desktopShot.id })).status, 200);
    assert.equal((await call('input', { ...browser, frame: desktopShot.id, kind: 'click', x: .5, y: .5 })).status, 409);
    assert.equal((await call('input', { ...desk, frame: desktopShot.id, kind: 'click', x: .5, y: .5 })).status, 200);
    assert.deepEqual(inputs.pop(), { kind: 'click', x: -50, y: 45 });
    const pending = await (await call('frame', desk)).json() as any;
    duringDelivery = () => { desktopAllowed = false; };
    const pendingClick = { ...desk, frame: pending.id, kind: 'click', x: .5, y: .5 };
    assert.equal((await call('input', pendingClick)).status, 409, 'withdrawn grant blocks in-flight input');
    assert.equal(inputs.length, 0);
    duringDelivery = () => {};
    desktopAllowed = true;
    assert.equal((await call('input', pendingClick)).status, 409, 'regrant does not revive a consumed frame');
    duringCapture = () => { desktopAllowed = false; };
    const withdrawn = await call('frame', desk);
    assert.equal(withdrawn.status, 409);
    assert(!/base64/.test(await withdrawn.text()), 'no desktop pixels after revocation during capture');
    duringCapture = () => {};
    assert.deepEqual((await (await call('state', browser)).json() as any).surfaces, ['browser']);
    assert.equal((await call('frame', browser)).status, 200, 'browser sharing survives desktop revocation');
    assert.equal((await call('release', desk)).status, 200, 'handback does not require the withdrawn surface');
    // No desktop tool has run in the browser chat. The PC-issued grant works here as well.
    desktopAllowed = true;
    assert.deepEqual(((await (await call('state')).json()) as any).surfaces, ['browser', 'desktop']);
    assert.equal((await call('frame', {surface: 'desktop'})).status, 200);
    desktopAllowed = false;
    const state = await (await call('state')).json();
    assert.deepEqual(state, { active: true, run: 'run', surface: 'browser', surfaces: ['browser'], held: false });
    assert.deepEqual(await (await call('state', {}, 'other')).json(), { active: false });
    assert.equal((await call('frame', { surface: 'desktop' })).status, 409);
    desktopAllowed = true;
    assert.equal((await call('frame', { surface: 'desktop' })).status, 200);
    desktopAllowed = false;
    const response = await call('frame');
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    const frame = ((await response.json()) as any).id;
    await views.agent('chat','browser_click', async () => { rememberLivePoint('chat','fixture-window',{x:50.5,y:25.5}); return 'ok'; }, ()=>'blocked');
    assert.deepEqual((await (await call('frame')).json() as any).cursor,{x:0.5,y:0.5});
    const r=views.get('chat','handset')!;
    const clock=Date.now, size={width:101,height:51};
    try { Date.now=()=>clock()+60000; assert.deepEqual(liveCursor(r,'fixture-window',size),{x:.5,y:.5},'a stationary pointer must not expire'); } finally {Date.now=clock;}
    assert.equal(liveCursor(r,'different-page',size),null); assert.equal(liveCursor(r,'fixture-window',size),null,'never resurrect a previous page point');
    const key=await (await call('frame',{reuseImage:true})).json() as any;
    assert.match(key.image,/^data:image/);
    const delta=await (await call('frame',{reuseImage:true,frame:key.id})).json() as any;
    assert(delta.unchanged && !delta.image && delta.id!==key.id,'stationary watcher only needs updated metadata');
    const miss=await (await call('frame',{reuseImage:true,frame:'wrong'})).json() as any;
    assert.match(miss.image,/^data:image/,'unknown receipt always gets a keyframe');
    assert(frame);
    const input = { kind: 'click', x: 0.5, y: 0.5, frame };
    assert.equal((await call('input', input)).status, 409);
    const latest = (await (await call('frame')).json() as any).id;
    assert.notEqual(latest, frame);
    assert.equal((await call('take', { frame })).status, 200, 'refresh racing the displayed frame cannot break takeover');
    assert.equal((await call('input', input)).status, 409, 'no old-frame input even while held');
    const controlled = await (await call('frame')).json() as any;
    assert.equal(controlled.cursor,null);
    const still = await (await call('frame')).json() as any;
    assert.equal(controlled.id,still.id,'a pixel-identical held frame keeps its input ID');
    input.frame = still.id;
    assert.equal((await call('input', { ...input, x: 1.5 })).status, 409);
    assert.equal((await call('input', input)).status, 200);
    assert.deepEqual(inputs, [{ kind: 'click', x: -50, y: 45 }]);
    assert.equal((await call('input', input)).status, 409);
    const swipeFrame = (await (await call('frame')).json() as any).id;
    const scroll = {frame: swipeFrame, kind:'scroll', x:.5, y:.5, dx:0, dy:.5};
    assert.equal((await call('input', {...scroll,dy:2})).status,409);
    assert.equal((await call('input',scroll, 'other')).status,409);
    assert.equal((await call('input',scroll)).status,200);
    assert.deepEqual(inputs.at(-1),{kind:'scroll',x:-50,y:45,dx:0,dy:26});
    assert.equal((await call('input',scroll)).status,409,'swipes are single use');
    duringCapture = () => {
      secret = true;
    };
    const hidden = await call('frame');
    assert.equal(hidden.status, 409);
    assert(!/base64/.test(await hidden.text()));
    assert.equal((await call('input', input)).status, 409);
    secret = false;
    duringCapture = () => {
      revoked = true;
    };
    assert.equal((await call('frame')).status, 409);
    assert.equal((await call('state')).status, 403);
    assert.equal((await call('release')).status, 403);
    assert(views.held('chat'), 'Unpairing during takeover must leave Prom paused');
    revoked = false;
    assert.equal((await call('release')).status, 200);
    assert(!views.held('chat'));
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
