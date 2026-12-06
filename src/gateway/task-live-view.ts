// Ephemeral grant for the paired handset that started this exact HTTP chat turn.
import { inCuaRun, clearCuaPoint } from './cua-pointer';
import { withLiveCursor, clearLivePoint } from './browser/task-live-cursor';
// Never store frames, typed text or pairing credentials in task or chat history.
export type LiveSurface = 'browser' | 'desktop';
export interface LiveRun {
  id: string;
  sid: string;
  device: string;
  seen: Set<LiveSurface>;
  surface: LiveSurface;
  held: boolean;
  fresh: boolean;
}
export class TaskLiveViews {
  private runs = new Map<string, LiveRun>();
  private busy = 0;
  private humanInput = false;
  private waiting?: LiveRun;
  // A one-tap handoff reserves the next idle point; never interrupt native input.
  async takeWhenIdle(r: LiveRun, valid: () => void) {
    if (this.waiting || [...this.runs.values()].some(x => x !== r && x.held))
      throw Error('Another handoff is active.');
    this.waiting = r;
    const until = Date.now() + 3500;
    try {
      while (this.busy || this.humanInput) {
        valid();
        if (Date.now() >= until) throw Error('Still busy.');
        await new Promise(ok => setTimeout(ok, 75));
      }
      valid(); this.take(r);
    } finally { this.waiting = undefined; }
  }
  held(sid: string) {
    const r = this.runs.get(sid);
    return !!r?.held && this.active(r.id);
  }
  async waitForHandback(sid: string, cancelled: () => boolean) {
    while (this.held(sid) && !cancelled())
      await new Promise((ok) => setTimeout(ok, 150));
  }
  constructor(private active: (id: string) => boolean) {}
  prune() {
    for (const [sid, r] of this.runs)
      if (!this.active(r.id)) this.runs.delete(sid);
  }
  bind(id: string, sid: string, device: string) {
    this.prune();
    this.runs.set(sid, {
      id,
      sid,
      device,
      seen: new Set(),
      surface: 'browser',
      held: false,
      fresh: false,
    });
  }
  get(sid: string, device: string) {
    this.prune();
    const r = this.runs.get(sid);
    return r?.device === device && r.seen.size ? r : undefined;
  }
  async agent<T>(
    sid: string,
    name: string,
    run: () => Promise<T>,
    deny: (why: string) => T,
  ): Promise<T> {
    this.prune();
    if (this.waiting || this.humanInput || [...this.runs.values()].some((r) => r.held))
      return deny(
        'The phone has control. Wait for Hand back to Prom; do not use another input path.',
      );
    const r = this.runs.get(sid);
    const surface = name.startsWith('desktop_') ? 'desktop' : 'browser';
    if (r) {
      if (
        r.fresh &&
        ![
          'browser_snapshot',
          'browser_vision_screenshot',
          'desktop_screenshot',
          'desktop_window_screenshot',
        ].includes(name)
      )
        return deny(
          'The phone handed back control. Observe the current screen before acting.',
        );
      r.surface = surface;
      r.seen.add(surface);
    }
    this.busy++;
    try {
      const out = await inCuaRun(r, surface, () => r && surface === 'browser' ? withLiveCursor(r, run) : run());
      if (r?.fresh && !(out as any)?.error) r.fresh = false;
      return out;
    } finally {
      this.busy--;
    }
  }
  take(r: LiveRun) {
    this.prune();
    if (
      this.runs.get(r.sid) !== r ||
      this.busy ||
      this.humanInput ||
      [...this.runs.values()].some((x) => x !== r && x.held)
    )
      throw Error('Wait for the current action to finish, then tap Take over.');
    clearLivePoint(r);
    clearCuaPoint(r);
    r.held = true;
  }
  release(r: LiveRun) {
    if (this.humanInput) throw Error('Wait for your input to finish.');
    if (r.held) {
      r.held = false;
      r.fresh = true;
    }
  }
  async input(r: LiveRun, fn: () => Promise<void>) {
    this.prune();
    if (this.runs.get(r.sid) !== r || !r.held || this.humanInput)
      throw Error('No exclusive control.');
    this.humanInput = true;
    try {
      await fn();
    } finally {
      this.humanInput = false;
    }
  }
}
import { getLiveRuntime } from './live-runtime-registry';
const slot = Symbol.for('prometheus.task-live.v1');
const host = globalThis as typeof globalThis & { [slot]?: TaskLiveViews };
export const taskLiveViews = (host[slot] ??= new TaskLiveViews((id) => {
  const r = getLiveRuntime(id);
  return !!r && !r.abortRequestedAt;
}));

import { verifyDeviceToken } from './pairing/pairing-store';
export function bindOriginatingHandset(
  id: string,
  sid: string,
  token?: string,
  // Only from authenticated queue metadata; never from the chat request body.
  verifiedQueueDeviceId?: string,
) {
  const deviceId = verifiedQueueDeviceId || (token && verifyDeviceToken(token)?.id);
  if (deviceId) taskLiveViews.bind(id, sid, deviceId);
}
