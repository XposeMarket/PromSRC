import path from 'path';
import { RuntimeWorkerBroker } from './runtime-worker-broker';
import type {
  TerminalWorkspaceChangeResult,
  TerminalWorkspaceTrackerInput,
} from '../coding/terminal-change-tracker';

export interface ManagedTerminalWorkspaceTracker {
  workspacePath: string;
  finalize(): Promise<TerminalWorkspaceChangeResult | null>;
}

type Broker = Pick<RuntimeWorkerBroker, 'run' | 'ref' | 'unref' | 'shutdown'>;

/** A worker owns its baselines. Serialize IPC per worker, not across the entire
 * gateway. Reserve a slot synchronously, before awaiting begin, and keep both
 * ends of the lease on the same worker even if other commands finish first. */
export function terminalTrackerPool(makeBroker: (index: number) => Broker) {
  const lanes = Array.from({ length: 3 }, (_, index) => ({
    broker: makeBroker(index), index, leases: 0, pending: 0,
    queue: Promise.resolve() as Promise<unknown>, idle: undefined as NodeJS.Timeout | undefined,
  }));
  return async (input: TerminalWorkspaceTrackerInput): Promise<ManagedTerminalWorkspaceTracker | null> => {
    const runId = String(input.runId || '').trim();
    if (!runId) return null;
    // A fourth begin has no affinity yet. Wait for the first free worker rather
    // than committing it to a queue that may be blocked until its deadline.
    while (lanes.every(item => item.pending > 0)) await Promise.race(lanes.map(item => item.queue));
    const lane = lanes.reduce((best, item) => item.pending < best.pending ||
      (item.pending === best.pending && item.leases < best.leases) ? item : best);
    if (lane.idle) clearTimeout(lane.idle);
    lane.leases++;
    const release = () => {
      if (--lane.leases) return;
      lane.broker.unref();
      // Only the original warm slot lives indefinitely. Never retire an idle
      // broker while a quiet long-running shell still needs its baseline.
      if (lane.index) {
        lane.idle = setTimeout(() => {
          if (!lane.leases) void lane.broker.shutdown().catch(() => undefined);
        }, 30_000);
        lane.idle.unref();
      }
    };
    function serial<T>(kind: string, payload: unknown): Promise<T> {
      lane.pending++;
      const next = lane.queue.then(() => {
        lane.broker.ref();
        return lane.broker.run<T>(kind, payload);
      }).finally(() => { lane.pending--; });
      lane.queue = next.catch(() => undefined);
      return next;
    }
    let workspacePath: string;
    try {
      const result = await serial<{ active: boolean; workspacePath?: string }>('begin', { runId, input });
      if (!result?.active) { release(); return null; }
      workspacePath = path.resolve(result.workspacePath || input.workspacePath);
    } catch (error) {
      release();
      console.warn(`[ProcessSupervisor] workspace baseline unavailable for ${runId}:`, error instanceof Error ? error.message : error);
      return null;
    }
    let finalized = false;
    return {
      workspacePath,
      async finalize() {
        if (finalized) return null;
        finalized = true;
        try {
          return await serial<TerminalWorkspaceChangeResult | null>('finalize', { runId });
        } finally { release(); }
      },
    };
  };
}

// Construction is cheap: RuntimeWorkerBroker forks lazily on the first job.
export const createManagedTerminalWorkspaceTracker = terminalTrackerPool(index => new RuntimeWorkerBroker({
  name: index ? `terminal-workspace-${index + 1}` : 'terminal-workspace',
  entryBasename: 'terminal-workspace-worker',
  defaultJobTimeoutMs: 120_000,
  maxMessageBytes: 8 * 1024 * 1024,
  idleTtlMs: 0,
}));
