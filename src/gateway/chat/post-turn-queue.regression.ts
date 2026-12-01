import assert from 'node:assert/strict';
import { enqueuePostTurnJob, flushPostTurnJobs, getPostTurnQueueStatus } from './post-turn-queue';

async function main(): Promise<void> {
  const order: string[] = [];
  enqueuePostTurnJob({
    sessionId: 'session-a',
    label: 'first',
    run: async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      order.push('first:end');
    },
  });
  enqueuePostTurnJob({
    sessionId: 'session-b',
    label: 'second',
    run: () => {
      order.push('second');
    },
  });

  assert.equal(order.length, 0, 'post-turn work must not begin in the response-finalization call stack');
  assert.equal(getPostTurnQueueStatus().queued, 2);

  await flushPostTurnJobs();
  assert.deepEqual(order, ['first:start', 'first:end', 'second'], 'post-turn jobs must remain serialized');
  const status = getPostTurnQueueStatus();
  assert.equal(status.queued, 0);
  assert.equal(status.active, false);
  assert.equal(status.completed, 2);
  assert.equal(status.failed, 0);

  let release!: () => void;
  const blocker = new Promise<void>(resolve => { release = resolve; });
  enqueuePostTurnJob({ sessionId: 'a', label: 'auto_title', lane: 'title', run: async () => { order.push('title:start'); await blocker; } });
  enqueuePostTurnJob({ sessionId: 'b', label: 'auto_title', lane: 'title', run: () => { order.push('title:second'); } });
  enqueuePostTurnJob({ sessionId: 'a', label: 'stop_hook', run: () => { order.push('hook'); } });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(order.includes('hook'), 'a slow title must not delay ordinary post-turn jobs');
  assert.ok(!order.includes('title:second'), 'title jobs must remain serialized');
  assert.ok(getPostTurnQueueStatus().active);
  release();
  await flushPostTurnJobs();
  assert.equal(order.at(-1), 'title:second');
  assert.equal(getPostTurnQueueStatus().completed, 5);
  console.log('post-turn queue regression passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
