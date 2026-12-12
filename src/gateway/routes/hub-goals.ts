import { Worker } from 'node:worker_threads';
import {
  getLoadedSession, getSessionStorageDirectory, listMainChatGoalRecords, listSessionSummaries,
  normalizeMainChatGoalHistory, type Session,
} from '../session';

type Metrics = Record<string, number>;
export type GoalRow = Pick<Session, 'mainChatGoal' | 'mainChatGoalHistory'> & { reports: Map<string, Metrics> };
export type GoalScan = { kind: 'hub-goal-scan'; root: string; ids: string[]; metrics: boolean; empty: Map<string, string> };
type Result = { rows: Map<string, GoalRow>; negative: Map<string, string> };
let empty = new Map<string, string>();
const pending = new Map<boolean, ReturnType<typeof collect>>();

function scan(workerData: GoalScan): Promise<Result> {
  if (!workerData.ids.length) return Promise.resolve({ rows: new Map(), negative: new Map() });
  return new Promise((resolve, reject) => {
    const entry = require.resolve('./hub-goal-worker');
    const worker = new Worker(entry, {
      workerData,
      execArgv: entry.endsWith('.ts') ? ['--require', require.resolve('tsx/cjs')] : [],
    });
    const timer = setTimeout(() => { reject(new Error('Goal scan timed out')); void worker.terminate(); }, 60_000);
    worker.on('message', (message: Result | 'progress') => {
      if (message === 'progress') timer.refresh();
      else { clearTimeout(timer); resolve(message); }
    });
    worker.once('error', reject);
    worker.once('exit', () => { clearTimeout(timer); reject(new Error('Goal scan exited without a result')); });
  });
}

function project(live: Session, metrics: boolean, indexedGoal?: string): GoalRow {
  const { mainChatGoal, mainChatGoalHistory } = live;
  const reports = new Map<string, Metrics>();
  if (metrics && (indexedGoal || mainChatGoal || mainChatGoalHistory?.length)) {
    const wanted = new Set([indexedGoal?.trim(), mainChatGoal?.id.trim(), ...(mainChatGoalHistory ?? []).map(goal => goal.id.trim())]);
    for (const message of live.history) {
      const report = message?.goalCompletionReport;
      const id = String(report?.goalId || '').trim();
      if (!report || !id || !wanted.has(id)) continue;
      const fields = ['elapsedMs', 'totalTokens', 'totalCostMicros', 'startedAt', 'completedAt'] as const;
      reports.set(id, Object.fromEntries(fields.map(key => [key, Math.max(0, Number(report[key] || 0))])));
    }
  }
  return { ...structuredClone({ mainChatGoal, mainChatGoalHistory }), reports };
}

async function collect(metrics: boolean) {
  const summaries = listSessionSummaries();
  // Same 250-session history window as listMainChatGoalRecords. Older current
  // goals are indexed too and still need their completion metrics.
  const candidates = summaries.filter((row, i) => i < 250 || row.mainChatGoal);
  const snapshots = new Map<string, GoalRow>();
  const ids: string[] = [];
  for (const { id, mainChatGoal } of candidates) {
    const live = getLoadedSession(id);
    if (live) snapshots.set(id, project(live, metrics, mainChatGoal?.id));
    else ids.push(id);
  }
  const { rows, negative } = await scan({ kind: 'hub-goal-scan', root: getSessionStorageDirectory(), ids, empty, metrics });
  empty = negative; // Only stat fingerprints; never retain transcripts or goal content between polls.
  for (const [id, row] of rows) row.mainChatGoalHistory = normalizeMainChatGoalHistory(row.mainChatGoalHistory, id);
  for (const { id, mainChatGoal } of candidates) {
    const live = getLoadedSession(id);
    const row = live ? project(live, metrics, mainChatGoal?.id) : snapshots.get(id);
    if (row) rows.set(id, row);
  }
  const records = listMainChatGoalRecords({ projection: { summaries, rows } });
  const goals = records.map(goal => ({ ...goal, goalMetrics: rows.get(goal.sessionId)?.reports.get(goal.id.trim()) ?? null }));
  return { goals, records };
}

export function readHubGoals(metrics = true) {
  const existing = pending.get(true) ?? pending.get(metrics);
  if (existing) return existing;
  const result = collect(metrics).finally(() => { pending.delete(metrics); });
  pending.set(metrics, result);
  return result;
}
