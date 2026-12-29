import path from 'path';
import { RuntimeWorkerBroker } from './runtime-worker-broker';
import { helperIdleMs } from './idle-helper-policy';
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
export function terminalTrackerPool(
  makeBroker: (index: number) => Broker,
  primaryIdleMs = helperIdleMs('PROMETHEUS_TERMINAL_PRIMARY_IDLE_TTL_MS'),
) {
  const lanes = Array.from({ length: 3 }, (_, index) => ({
    broker: makeBroker(index), index, leases: 0, pending: 0,
    queue: Promise.resolve() as Promise<unknown>, idle: undefined as NodeJS.Timeout | undefined,
  }));
  type Lane = typeof lanes[number];
  // Set iteration is FIFO, with constant-time removal for cancelled waiters.
  const waiters = new Set<(lane: Lane) => void>();
  return async (input: TerminalWorkspaceTrackerInput, signal?: AbortSignal): Promise<ManagedTerminalWorkspaceTracker | null> => {
    const runId = String(input.runId || '').trim();
    if (!runId || signal?.aborted) return null;
    const free = lanes.reduce((best, item) => item.pending < best.pending ||
      (item.pending === best.pending && item.leases < best.leases) ? item : best);
    if (!free.pending) return begin(free, input, runId);
    return new Promise(resolve => {
      const abort = () => { waiters.delete(admit); resolve(null); };
      const admit = (lane: Lane) => {
        signal?.removeEventListener('abort', abort);
        // Reserve synchronously so a new arrival cannot steal the handoff.
        resolve(begin(lane, input, runId));
      };
      waiters.add(admit);
      signal?.addEventListener('abort', abort, { once: true });
    });
  };

  async function begin(lane: Lane, input: TerminalWorkspaceTrackerInput, runId: string): Promise<ManagedTerminalWorkspaceTracker | null> {
    if (lane.idle) clearTimeout(lane.idle);
    lane.leases++;
    const release = () => {
      if (--lane.leases) return;
      lane.broker.unref();
      // A quiet shell still owns its baseline between begin and finalize.
      // Only the pool knows when the last lease ends; broker TTL stays off.
      const delay = lane.index ? 30_000 : primaryIdleMs;
      if (delay > 0) {
        lane.idle = setTimeout(() => {
          lane.idle = undefined;
          if (!lane.leases) void lane.broker.shutdown().catch(() => undefined);
        }, delay);
        lane.idle.unref();
      }
    };
    function serial<T>(kind: string, payload: unknown): Promise<T> {
      lane.pending++;
      const next = lane.queue.then(() => {
        lane.broker.ref();
        return lane.broker.run<T>(kind, payload);
      }).finally(() => {
        if (--lane.pending === 0) {
          const nextWaiter = waiters.values().next().value;
          if (nextWaiter) { waiters.delete(nextWaiter); nextWaiter(lane); }
        }
      });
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
  }
}

// Construction is cheap: RuntimeWorkerBroker forks lazily on the first job.
export const createManagedTerminalWorkspaceTracker = terminalTrackerPool(index => new RuntimeWorkerBroker({
  name: index ? `terminal-workspace-${index + 1}` : 'terminal-workspace',
  entryBasename: 'terminal-workspace-worker',
  defaultJobTimeoutMs: 120_000,
  maxMessageBytes: 8 * 1024 * 1024,
  idleTtlMs: 0,
}));
