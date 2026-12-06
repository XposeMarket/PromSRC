import assert from 'node:assert/strict';
import { TaskLiveViews } from './task-live-view';
async function test() {
  const active = new Set(['r1', 'r2']);
  const v = new TaskLiveViews((id) => active.has(id));
  const deny = (s: string) => s;
  v.bind('r1', 'one', 'phone');
  assert.equal(v.get('one', 'phone'), undefined);
  let complete!: () => void;
  const task = v.agent(
    'one',
    'browser_open',
    () =>
      new Promise<string>((ok) => {
        complete = () => ok('done');
      }),
    deny,
  );
  const r = v.get('one', 'phone')!;
  assert(r);
  assert.equal(v.get('one', 'wrong'), undefined);
  assert.equal(v.get('two', 'phone'), undefined);
  assert.throws(() => v.take(r));
  const waiting = v.takeWhenIdle(r, () => {});
  assert.equal(r.held, false);
  assert.match(await v.agent('one', 'browser_click', async () => assert.fail(), deny), /phone has control/);
  await assert.rejects(v.input(r, async () => assert.fail()));
  complete();
  await Promise.all([task, waiting]);
  assert(r.held, 'one tap grants control after current operation finishes');
  let clicks = 0;
  await v.input(r, async () => {
    clicks++;
  });
  assert.equal(clicks, 1);
  assert.match(
    await v.agent('other', 'desktop_click', async () => assert.fail(), deny),
    /phone has control/,
  );
  assert.equal(v.get('one', 'phone'), r);
  assert(r.held, 'reconnect does not silently hand back');
  let finish!: () => void;
  const input = v.input(
    r,
    () =>
      new Promise<void>((ok) => {
        finish = ok;
      }),
  );
  assert.throws(() => v.release(r));
  await assert.rejects(v.input(r, async () => assert.fail()));
  finish();
  await input;
  v.release(r);
  assert.match(
    await v.agent('one', 'browser_click', async () => assert.fail(), deny),
    /Observe/,
  );
  await v.agent('one', 'browser_snapshot', async () => 'ok', deny);
  await v.agent('one', 'desktop_screenshot', async () => 'ok', deny);
  assert.equal(r.surface, 'desktop');
  assert.deepEqual([...r.seen], ['browser', 'desktop']);
  active.delete('r1');
  assert.equal(v.get('one', 'phone'), undefined);
  assert.throws(() => v.take(r));
  await assert.rejects(v.input(r, async () => assert.fail()));
  console.log(
    'PASS device/run isolation, in-flight exclusion, watching, takeover, disconnect, handback, recapture, end-of-run revocation',
  );
}
test().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
