import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { storageFilePath } from '../storage/storage-paths';
import type { GoalScan, GoalRow } from './hub-goals';

// One cold transcript at a time. Never send history, tool output or attachments to the gateway.
if (parentPort && workerData?.kind === 'hub-goal-scan') {
  const { root, ids, empty, metrics } = workerData as GoalScan;
  const rows = new Map<string, GoalRow>();
  const negative = new Map<string, string>();
  for (const id of ids) {
    try {
      const file = storageFilePath(root, id, '.json', 'session id');
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      if (empty.get(id) === key) { negative.set(id, key); continue; }
      const raw = fs.readFileSync(file, 'utf8');
      // Native session JSON uses literal field names; be conservative on escaped keys.
      if (!/"(?:mainChatGoal|goalCompletionReport)"\s*:\s*\{|"mainChatGoalHistory"\s*:\s*\[\s*[^\s\]]|\\u[\da-f]{4}/i.test(raw)) {
        negative.set(id, key);
        continue;
      }
      const data = JSON.parse(raw);
      const reports = new Map<string, Record<string, number>>();
      for (const message of metrics && Array.isArray(data?.history) ? data.history : []) {
        const report = message?.goalCompletionReport;
        const goalId = String(report?.goalId || '').trim();
        if (!goalId) continue;
        reports.set(goalId, Object.fromEntries(['elapsedMs', 'totalTokens', 'totalCostMicros', 'startedAt', 'completedAt']
          .map(field => [field, Math.max(0, Number(report[field] || 0))])));
      }
      if (!data?.mainChatGoal && !data?.mainChatGoalHistory?.length && metrics && !reports.size) negative.set(id, key);
      else rows.set(id, { mainChatGoal: data.mainChatGoal, mainChatGoalHistory: data.mainChatGoalHistory, reports });
    } catch { /* A missing, unsafe or torn transcript does not hide the remaining goals. */ }
    finally { parentPort.postMessage('progress'); }
  }
  parentPort.postMessage({ rows, negative });
}
