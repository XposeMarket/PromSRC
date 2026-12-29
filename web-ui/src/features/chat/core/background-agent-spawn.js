// A background agent spawn or follow-up as its own beat in the chat timeline:
// what the tool call says, and where that execution stands now.
import { backgroundAgentLaneExecutionId } from './background-agent-work.js';

const ACTION = /^background_(ops|spawn|follow_up)$/;
const STATES = {
  completed: 'Done', failed: 'Failed', error: 'Failed', timed_out: 'Timed out', stopped: 'Stopped', cancelled: 'Stopped', canceled: 'Stopped',
};
// A cached "running" copy this old, that the gateway does not know, is a lost final frame.
const STALE_RUNNING_MS = 10 * 60 * 1000;

/** The spawn carried by a tool trace entry, or null for every other entry. */
export function agentSpawnFromEntry(entry) {
  const call = entry?.activity || entry?.extra;
  const tool = ACTION.exec(call?.action || '');
  const args = call?.args;
  if (!tool || !args || typeof args !== 'object') return null;
  const kind = tool[1] === 'ops' ? args.action : tool[1];
  const prompt = String((kind === 'spawn' ? args.prompt : kind === 'follow_up' ? args.message || args.prompt : '') || '').replace(/\s+/g, ' ').trim();
  if (!prompt) return null;
  // Saved results are cut off mid-JSON, so read the leading fields instead of parsing.
  const result = String(call.result || '');
  const field = (name) => new RegExp(`"${name}":\\s*"?([^",}]+)`).exec(result)?.[1] || '';
  const executionId = /^bg_/.test(field('id')) ? field('id') : '';
  const failed = !executionId && (entry.type === 'error' || call.ok === false || /"ok":\s*false/.test(result));
  return {
    executionId,
    rootId: field('conversationId') || String((kind === 'follow_up' && args.background_id) || '') || executionId,
    provider: args.provider || field('providerId'),
    model: args.model || field('model'),
    reasoningEffort: args.reasoning_effort || '',
    prompt,
    startedAt: Number(field('startedAt')) || Number(entry.time) || 0,
    failed,
  };
}

function executionRecord(record, executionId) {
  if (!record) return null;
  if (backgroundAgentLaneExecutionId(record) === executionId) return record;
  return (Array.isArray(record.rounds) ? record.rounds : []).find((round) => round?.executionId === executionId) || null;
}

/**
 * Where one execution stands. `lane` is the live stream, `work` this device's
 * saved copy, `run` the gateway's record. A finished copy always wins: the
 * others may simply not have heard yet. Unknown stays unknown, never "Done".
 */
export function agentSpawnState(spawn, { lane = null, work = null, run = null } = {}, now = Date.now()) {
  if (spawn?.failed) return { key: 'failed', label: 'Failed', ms: 0 };
  const id = spawn?.executionId;
  const live = id ? executionRecord(lane, id) : null;
  let saved = id ? executionRecord(work, id) : null;
  const known = (record) => STATES[String(record?.status || '').toLowerCase()];
  if (saved && !live && !run && !known(saved) && now - Number(work.updatedAt || 0) > STALE_RUNNING_MS) saved = null;
  const records = [live, run, saved].filter(Boolean);
  if (!records.length) return { key: 'unknown', label: '', ms: 0 };
  const startedAt = Math.min(...[spawn.startedAt, ...records.map((record) => record.startedAt)].map(Number).filter((at) => at > 0));
  const span = (end) => (Number.isFinite(startedAt) && end > startedAt ? end - startedAt : 0);
  const done = records.find(known);
  if (!done) return { key: 'running', label: 'Running', ms: span(now) };
  const label = /^aborted by operator/i.test(done.error || '') ? 'Stopped' : known(done);
  return { key: label === 'Done' ? 'done' : label === 'Stopped' ? 'stopped' : 'failed', label, ms: span(Number(done.completedAt) || 0) };
}

export function agentDurationLabel(ms) {
  const seconds = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
  if (!seconds) return '';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
