import type { LiveRuntimeSnapshot } from '../live-runtime-registry';
import { runtimeRoomProse } from '../live-runtime-registry';
import { readRoomProse } from '../chat/room-prose';
import { buildDurableChatTraceFromFrames } from '../durable-chat-trace';
import { sanitizeProcessEntryForUi } from './chat/shared';

type Frame = { seq: number; type: string; at: number; data: Record<string, any> };
type Retained = { active: boolean; streamId: string; startedAt: number; events: Frame[] };
const toolEvents = new Set(['tool_call', 'tool_progress', 'tool_result']);
function visible(row: any) {
  return ![row?.visibility, row?.extra?.visibility].some(v => ['private', 'internal'].includes(String(v || '').toLowerCase()));
}

// Read-only projection for a late-joining transcript. Never send full runtime
// records (recovery prompts, session history, or another agent's checkpoint).
export function agentChatLiveTools(retained: Retained | undefined | null, runtimes: LiveRuntimeSnapshot[], owns: (r: LiveRuntimeSnapshot) => boolean, lookup = runtimeRoomProse) {
  const runs = [];
  let directRuntimeId = '';
  if (retained?.active) {
    directRuntimeId = String(retained.events.find(f => f.type === 'runtime_registered')?.data?.runtimeId || '');
    const frames = retained.events.filter(f => toolEvents.has(f.type) && visible(f.data)).slice(-320);
    runs.push({ id: retained.streamId, direct: true, startedAt: retained.startedAt, prose: readRoomProse(retained), entries: buildDurableChatTraceFromFrames(frames, retained.streamId) || [] });
  }
  for (const r of runtimes) {
    if (r.status !== 'running' || r.abortRequestedAt || r.completedAt || r.id === directRuntimeId || !owns(r)) continue;
    const trace = r.checkpoint?.liveTraceEntries;
    const entries = (Array.isArray(trace) ? trace : []).filter(row => visible(row) && (toolEvents.has(row?.extra?.event) || ['tool','result','skill'].includes(row?.type))).slice(-320);
    const prose = lookup(r.id);
    const streamId = prose?.id || entries.find(row => row?.streamId)?.streamId;
    if (retained?.active && (streamId === retained.streamId || (r.kind === 'subagent' && !r.taskId && ['web','mobile'].includes(r.source || '') && r.sessionId === `subagent_chat_${r.agentId}`))) continue;
    runs.push({ id: String(r.taskId || streamId || r.id), agentId: r.agentId, manager: r.kind === 'team_manager', startedAt: r.startedAt, prose, entries });
  }
  return { success: true, runs: runs.map(run => ({ ...run, entries: run.entries.map(entry => sanitizeProcessEntryForUi(entry, { textLimit: 1500, extraLimit: 1500 })) })) };
}
