/**
 * A connected harness's own folders/projects, for the new-chat Chat/Project picker and
 * the harness sections under Projects (GET /api/external-agents/:id/folders).
 *
 * Why this module exists (measured Nov 28 2026): the route used to call the synchronous
 * listAgentGroups(), which first ran full-machine import discovery (every agent's history
 * and setup folders, Cursor stores, Downloads). That held the gateway's event loop for
 * ~3 s on an idle PC and 5-12.5 s under load: 20 CPU-profiled stalls between Nov 21 and
 * Nov 28, about 7 of them past the 8 s stall watchdog, which then restarted the gateway.
 * A harness with no history threw before the cache was written, so it rescanned on every
 * poll.
 *
 * This path:
 *  - merges the harness's own project registry (agent-project-registry.ts), so projects
 *    without a readable chat are listed too;
 *  - enumerates only the requested harness's own history, asynchronously, yielding to the
 *    event loop every 24 entries (warmAgentIndex), so no slice blocks for more than ~20 ms;
 *  - shares one scan between concurrent callers;
 *  - after the fresh window, answers instantly with the last result and refreshes in the
 *    background (stale-while-revalidate), so pickers never wait on a rescan;
 *  - caches "no history" (unknown harness, folder missing) the same way as a real result.
 */
import { listAgentGroups, warmAgentIndex, type AgentGroup } from '../imports/import-agents';
import { listRegisteredProjects, mergeAgentProjects } from './agent-project-registry';

export const AGENT_FOLDER_GROUPS_FRESH_MS = 5 * 60_000;

type Scanner = (scanKey: string) => Promise<AgentGroup[]>;

interface Entry {
  at: number;
  groups: AgentGroup[];
}

const entries = new Map<string, Entry>();
const inflight = new Map<string, Promise<AgentGroup[]>>();

async function scanAgentHistory(scanKey: string): Promise<AgentGroup[]> {
  const [history, registered] = await Promise.all([
    // No readable history must not hide the harness's registered projects.
    warmAgentIndex(scanKey).then((listing) => listAgentGroups(scanKey, {}, listing).groups).catch(() => []),
    listRegisteredProjects(scanKey),
  ]);
  return mergeAgentProjects(history, registered);
}

let scanner: Scanner = scanAgentHistory;
let clock: () => number = () => Date.now();

/** Import discovery names Claude Code's history `claude`; every other harness id is its own key. */
export function agentFolderScanKey(agentId: string): string {
  const id = String(agentId || '').trim();
  return id === 'claude-code' ? 'claude' : id;
}

function startScan(scanKey: string): Promise<AgentGroup[]> {
  const running = inflight.get(scanKey);
  if (running) return running;
  const job = (async () => {
    let groups: AgentGroup[] = [];
    try {
      groups = await scanner(scanKey);
    } catch {
      // No readable history for this harness (never used here, unknown id, missing or
      // linked root). The picker still lists project-linked folders.
      groups = [];
    }
    entries.set(scanKey, { at: clock(), groups });
    return groups;
  })().finally(() => {
    if (inflight.get(scanKey) === job) inflight.delete(scanKey);
  });
  inflight.set(scanKey, job);
  return job;
}

/**
 * Folder groups for one harness. The first call for a harness waits for a non-blocking
 * scan; later calls return the cached groups immediately (refreshing in the background
 * once they are older than `AGENT_FOLDER_GROUPS_FRESH_MS`). Never throws.
 */
export function getAgentFolderGroups(agentId: string): Promise<AgentGroup[]> {
  const scanKey = agentFolderScanKey(agentId);
  if (!scanKey) return Promise.resolve([]);
  const cached = entries.get(scanKey);
  if (!cached) return startScan(scanKey);
  if (clock() - cached.at > AGENT_FOLDER_GROUPS_FRESH_MS) void startScan(scanKey);
  return Promise.resolve(cached.groups);
}

/** Test hooks. */
export function resetAgentFolderGroupsForTests(): void {
  entries.clear();
  inflight.clear();
  scanner = scanAgentHistory;
  clock = () => Date.now();
}

export function setAgentFolderGroupsTestHooks(hooks: { scanner?: Scanner; now?: () => number }): void {
  if (hooks.scanner) scanner = hooks.scanner;
  if (hooks.now) clock = hooks.now;
}
