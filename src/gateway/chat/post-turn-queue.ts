export interface PostTurnJob {
  sessionId: string;
  label: string;
  lane?: 'title';
  run: () => Promise<void> | void;
}

export interface PostTurnQueueStatus {
  queued: number;
  active: boolean;
  oldestQueuedAt?: number;
  completed: number;
  failed: number;
}

type QueuedPostTurnJob = PostTurnJob & { queuedAt: number };
interface Lane { queue: QueuedPostTurnJob[]; scheduled: boolean; active: boolean }
const normal: Lane = { queue: [], scheduled: false, active: false };
// Model-backed naming must not delay stop hooks or attaching process entries to a reply.
const titles: Lane = { queue: [], scheduled: false, active: false };
const lanes = [normal, titles];
const idleWaiters = new Set<() => void>();
let completed = 0;
let failed = 0;

function isIdle(): boolean {
  return lanes.every(lane => !lane.active && !lane.scheduled && !lane.queue.length);
}

function scheduleDrain(lane: Lane): void {
  if (lane.scheduled || lane.active) return;
  lane.scheduled = true;
  setImmediate(() => {
    lane.scheduled = false;
    void drainQueue(lane);
  });
}

async function drainQueue(lane: Lane): Promise<void> {
  lane.active = true;
  try {
    while (lane.queue.length) {
      const job = lane.queue.shift()!;
      try {
        await job.run();
        completed += 1;
      } catch (error: any) {
        failed += 1;
        console.warn(`[post-turn] ${job.label} failed for ${job.sessionId}:`, String(error?.message || error));
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    lane.active = false;
    if (isIdle()) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }
  }
}

export function enqueuePostTurnJob(job: PostTurnJob): void {
  const lane = job.lane === 'title' ? titles : normal;
  lane.queue.push({ ...job, sessionId: String(job.sessionId || '').trim() || 'unknown', label: String(job.label || '').trim() || 'post_turn', queuedAt: Date.now() });
  scheduleDrain(lane);
}

export function getPostTurnQueueStatus(): PostTurnQueueStatus {
  const times = lanes.flatMap(lane => lane.queue[0] ? [lane.queue[0].queuedAt] : []);
  return {
    queued: normal.queue.length + titles.queue.length,
    active: lanes.some(lane => lane.active),
    oldestQueuedAt: times.length ? Math.min(...times) : undefined,
    completed,
    failed,
  };
}

export function flushPostTurnJobs(): Promise<void> {
  if (isIdle()) return Promise.resolve();
  return new Promise<void>((resolve) => { idleWaiters.add(resolve); });
}
