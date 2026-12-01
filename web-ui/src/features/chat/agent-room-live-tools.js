import { coalesceToolActivityEntries } from '../../tool-activity.js';
import { applyRoomFrame, roomProseMessage } from './agent-room-prose.js';

// Observational only: a checkpoint must never take ownership of the composer,
// stop button, local SSE reader, or the persisted message list.
export function createRoomToolObserver(collection, api) {
  let current;
  function reset() { clearTimeout(current?.timer); current = undefined; }
  function observe(owner, mounted, repaint) {
    if (current?.owner === owner) return current.runs;
    reset();
    const state = current = { owner, runs: [], signature: '[]' };
    const visible = () => current === state && mounted();
    state.mounted = visible;
    state.repaint = repaint;
    state.refresh = read;
    let generation = 0;
    async function read() {
      const request = ++generation;
      clearTimeout(state.timer);
      if (!visible()) { if (current === state) reset(); return; }
      let delay = 2000;
      try {
        const data = await api(`/api/${collection}/${encodeURIComponent(owner)}/chat/stream?view=live-tools`);
        if (!visible() || request !== generation) return;
        if (!Array.isArray(data?.runs)) return;
        const signature = JSON.stringify(data.runs);
        if (signature !== state.signature) {
          state.signature = signature;
          state.runs = data.runs.map(run => ({ ...run, feed: state.runs.find(r=>r.id===run.id)?.feed, entries: coalesceToolActivityEntries(run.entries) }));
          repaint();
        }
        if (!data.runs.length) delay = 12000;
      } catch { delay = 5000; }
      finally {
        if (request !== generation) return;
        if (visible()) state.timer = setTimeout(read, delay);
        else if (current === state) reset();
      }
    }
    // The transcript is generated before its element is attached.
    state.timer = setTimeout(read, 0);
    return state.runs;
  }
  return { reset, observe, refresh: () => current?.refresh(), taskFrame(msg) {
    const state = current;
    const run = state?.runs.find(r=>r.id === msg.taskId && !r.direct);
    if (!run || !state.mounted() || !msg.data?.roomProseSeq) return;
    if (applyRoomFrame(run.feed ||= {},msg.eventType,msg.data) && !state.paint) {
      state.paint = requestAnimationFrame(()=>{ state.paint=0; if(state.mounted()) state.repaint(); });
    }
  } };
}

function activityKey(row) {
  const a = row?.activity;
  if (!a) return '';
  return JSON.stringify([a.kind, a.callId || a.stepNum || a.action]);
}

// Keep the rich live copy wherever the snapshot overlaps. Match occurrences,
// not just tool names: two consecutive reads are two calls, not one.
function withMissingTools(message, recovered) {
  const live = message.liveTraceEntries || [];
  const positions = new Map();
  live.forEach((row, i) => {
    const key = activityKey(row);
    if (key) { if (!positions.has(key)) positions.set(key, []); positions.get(key).push(i); }
  });
  let cursor = 0;
  const merged = [];
  for (const row of recovered) {
    const i = positions.get(activityKey(row))?.shift();
    if (i === undefined) merged.push(row);
    else while (cursor <= i) merged.push(live[cursor++]);
  }
  return { ...message, liveTraceEntries: merged.concat(live.slice(cursor)) };
}

export function joinRoomToolSnapshots(messages, history, runs, decorate) {
  // The dispatched USER prompt also carries taskId; it starts the run, not finishes it.
  const settled = new Set(history.filter(m => m.role === 'assistant').flatMap(m => [m.metadata?.taskId, m.metadata?.runId, m.metadata?.streamId]).filter(Boolean));
  for (let i=messages.length-1; i>=0; i--) {
    const m=messages[i];
    if (!m.localSse && settled.has(m.roomRunId)) messages.splice(i,1);
    else if (m.streaming) messages[i]=roomProseMessage(m,m.roomProse);
  }
  for (const run of runs) {
    if ((!run.entries.length && !run.prose?.seq) || settled.has(run.id)) continue;
    const i = messages.findIndex(m => m.roomRunId === run.id || (m.roomDirect && run.direct && (!m.roomRunId || m.localSse)));
    if (i >= 0) {
      if (messages[i].streaming && !messages[i].localSse) messages[i] = roomProseMessage(withMissingTools(messages[i], run.entries),run.prose,messages[i].roomTail);
      continue;
    }
    messages.push(roomProseMessage({ id: `room_live_${run.id}`, role: 'assistant', streaming: true, _backgroundAgentLive: true,
      timestamp: run.startedAt, workStartedAt: run.startedAt, liveTraceEntries: run.entries, ...decorate(run) },run.prose,run.feed?.roomTail));
  }
}
