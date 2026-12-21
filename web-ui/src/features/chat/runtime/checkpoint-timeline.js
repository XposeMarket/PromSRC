import { normalizeRecoveredTraceEntries } from './recovered-trace.js';
import { applyToolActivityEvent } from '../../../tool-activity.js';

function rowKey(entry) {
  const activity = entry?.activity;
  if (activity) return JSON.stringify([activity.kind, activity.callId || activity.stepNum || activity.action]);
  return JSON.stringify([entry?.type === 'compaction' ? 'compaction' : 'prose', String(entry?.text || '').trim()]);
}

// The checkpoint has the ordered public journal, including pre-restart work.
// Frame replay has richer tool details but does not retain token-level narration.
// Use shared rows as anchors; never substitute checkpoint copies for live rows.
export function restoreCheckpointTimeline(live, run, sessionId, steer = null) {
  const records = run?.checkpoint?.processEntries;
  if (run?.sessionId !== sessionId || !Array.isArray(records) || !records.length) return live;
  const journal = [];
  for (const row of normalizeRecoveredTraceEntries(records.filter(entry => {
    if (steer && !(Number(entry?.streamSeq) > Number(steer.workflowBoundarySeq))) return false;
    const hidden = [entry?.visibility, entry?.extra?.visibility].some(value =>
      ['private', 'internal'].includes(String(value || '').trim().toLowerCase()));
    return !hidden && entry?.extra?.source !== 'direct_response';
  }))) {
    const extra = row.extra || {};
    if (['tool_call', 'tool_result'].includes(extra.event) && row.type !== 'compaction') {
      if (!extra.action && !extra.toolName) continue;
      const result = extra.event === 'tool_result';
      applyToolActivityEvent(journal, result ? 'result' : 'call', {
        ...extra, action: extra.action || extra.toolName, callId: extra.toolCallId || extra.callId,
        ...(result ? { result: extra.result ?? row.text, ok: row.type !== 'error' && !extra.error } : {}),
      });
    } else if (row.type === 'compaction' || (['think', 'preamble'].includes(row.type)
      && ['user', 'summary', 'visible'].includes(extra.visibility) && row.text)) journal.push(row);
  }
  const byKey = new Map();
  live.forEach((row, i) => {
    const key = rowKey(row);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(i);
  });
  const merged = [];
  let cursor = 0, added = false;
  for (const row of journal) {
    const matches = byKey.get(rowKey(row));
    if (!matches?.length) { merged.push(row); added = true; continue; }
    const i = matches.shift();
    while (cursor <= i) merged.push(live[cursor++]);
  }
  return added ? merged.concat(live.slice(cursor)) : live;
}
