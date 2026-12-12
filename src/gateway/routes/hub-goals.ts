import { Worker } from 'node:worker_threads';
import {
  getLoadedSession, getSessionStorageDirectory, listMainChatGoalRecords, listSessionSummaries,
  normalizeMainChatGoalHistory, type Session,
} from '../session';

type Metrics = Record<string, number>;
export type GoalRow = Pick<Session, 'mainChatGoal' | 'mainChatGoalHistory'> & { reports: Map<string, Metrics> };
export type GoalScan = { kind: 'hub-goal-scan'; root: string; ids: string[]; empty: Map<string, string> };
type Result = { rows: Map<string, GoalRow>; negative: Map<string, string> };
let empty = new Map<string, string>();
let pending: ReturnType<typeof collect> | undefined;

function scan(workerData: GoalScan): Promise<Result> {
  if (!workerData.ids.length) return Promise.resolve({ rows: new Map(), negative: new Map() });
  return new Promise((resolve, reject) => {
    const entry = require.resolve('./hub-goal-worker');
    const worker = new Worker(entry, {
      workerData,
      execArgv: entry.endsWith('.ts') ? ['--require', require.resolve('tsx/cjs')] : [],
    });
    const timer = setTimeout(() => { reject(new Error('Goal scan timed out')); void worker.terminate(); }, 60_000);
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => { clearTimeout(timer); reject(new Error('Goal scan exited without a result')); });
  });
}

async function collect() {
  const summaries = listSessionSummaries();
  // Same 250-session history window as listMainChatGoalRecords. Older current
  // goals are indexed too and still need their completion metrics.
  const candidates = summaries.filter((row, i) => i < 250 || row.mainChatGoal);
  const ids = candidates.map(row => row.id).filter(id => !getLoadedSession(id));
  const { rows, negative } = await scan({ kind: 'hub-goal-scan', root: getSessionStorageDirectory(), ids, empty });
  empty = negative; // Only stat fingerprints; never retain transcripts or goal content between polls.
  for (const [id, row] of rows) row.mainChatGoalHistory = normalizeMainChatGoalHistory(row.mainChatGoalHistory, id);
  for (const { id } of candidates) {
    const live = getLoadedSession(id);
    if (!live) continue;
    const reports = new Map<string, Metrics>();
    for (const message of live.history) {
      const report = message.goalCompletionReport;
      const goalId = String(report?.goalId || '').trim();
      if (!report || !goalId) continue;
      reports.set(goalId, Object.fromEntries(['elapsedMs', 'totalTokens', 'totalCostMicros', 'startedAt', 'completedAt']
        .map(field => [field, Math.max(0, Number((report as any)[field] || 0))])));
    }
    rows.set(id, { mainChatGoal: live.mainChatGoal, mainChatGoalHistory: live.mainChatGoalHistory, reports });
  }
  const records = listMainChatGoalRecords({ projection: { summaries, rows } });
  const goals = records.map(goal => ({ ...goal, goalMetrics: rows.get(goal.sessionId)?.reports.get(goal.id.trim()) ?? null }));
  return { goals, records };
}

export function readHubGoals() {
  return pending ??= collect().finally(() => { pending = undefined; });
}
