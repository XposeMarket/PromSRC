import { parseProviderModelRef } from '../../agents/model-routing.js';
import { buildDurableCommentaryContext } from '../context/commentary-context.js';
import { captureRoomRuntimeProse, updateLiveRuntimeCheckpoint } from '../live-runtime-registry';

export type TeamProcessEntry = {
  ts?: string;
  type?: string;
  content?: string;
  actor?: string;
  [key: string]: any;
};

/** What one manager or member turn has streamed so far. */
export interface TeamTurnTracker {
  streamId: string;
  startedAt: number;
  stepCount: number;
  thinking: string;
  replyText: string;
  processEntries: TeamProcessEntry[];
  liveTraceEntries: Array<Record<string, any>>;
  traceSeq: number;
  visibleReasoningSummary: string;
}

export function safeTeamPreview(value: any, max = 400): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.slice(0, max);
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return String(value).slice(0, max);
  }
}

export function pushTeamProcessEntry(
  tracker: TeamTurnTracker,
  type: string,
  content: string,
  extra: Record<string, any> = {},
): void {
  const text = String(content || '').trim();
  if (!text) return;
  tracker.processEntries.push({
    ts: new Date().toLocaleTimeString(),
    type,
    content: text,
    ...extra,
  });
  if (tracker.processEntries.length > 12_000) {
    tracker.processEntries.splice(0, tracker.processEntries.length - 12_000);
  }
}

/** Folds one chat stream event into the tracker: reply text, thinking, visible commentary and tool steps. */
export function captureTeamStreamEvent(
  tracker: TeamTurnTracker,
  event: string,
  data: any,
): void {
  if (event === 'token') {
    const chunk = String(data?.text || '');
    if (chunk) tracker.replyText = `${tracker.replyText}${chunk}`;
    return;
  }
  if (event === 'thinking_delta') {
    const chunk = String(data?.thinking || data?.text || '');
    if (chunk) tracker.thinking = `${tracker.thinking}${chunk}`;
    return;
  }
  if (event === 'reasoning_summary_delta' || event === 'reasoning_summary') return;
  if (event === 'token_narration_boundary') {
    const thought = String(data?.text || data?.message || data?.narration || '').trim();
    if (thought) {
      tracker.visibleReasoningSummary = `${tracker.visibleReasoningSummary}\n${thought}`.trim().slice(-4_000);
      pushTeamProcessEntry(tracker, 'preamble', thought, { source: 'agent_thought', visibility: 'user' });
    }
    return;
  }
  if (event === 'thinking' || event === 'agent_thought') {
    const thought = String(data?.thinking || data?.text || '').trim();
    if (!thought) return;
    tracker.thinking = tracker.thinking ? `${tracker.thinking}\n\n${thought}` : thought;
    const visibility = String(data?.visibility || data?.extra?.visibility || '').trim().toLowerCase();
    const source = String(data?.source || data?.extra?.source || '').trim().toLowerCase();
    const isVisible = visibility === 'user' || visibility === 'summary' || visibility === 'visible'
      || source === 'agent_thought' || source === 'agent_progress';
    if (isVisible) {
      tracker.visibleReasoningSummary = `${tracker.visibleReasoningSummary}\n${thought}`.trim().slice(-4_000);
      pushTeamProcessEntry(tracker, 'think', thought, {
        source: data?.source || 'agent_thought',
        visibility: visibility || 'user',
        event: data?.event || event,
        ...(data?.actor ? { actor: data.actor } : {}),
      });
    }
    return;
  }
  if (event === 'info') {
    const info = String(data?.message || '').trim();
    if (!info) return;
    pushTeamProcessEntry(tracker, 'info', info, data?.actor ? { actor: data.actor } : {});
    return;
  }
  if (event === 'progress_state') {
    const items = Array.isArray(data?.items) ? data.items : [];
    const activeIndex = Number(data?.activeIndex ?? -1);
    const activeItem = activeIndex >= 0 ? items[activeIndex] : null;
    const activeText = String(activeItem?.text || '').trim();
    if (activeText) pushTeamProcessEntry(tracker, 'info', activeText);
    return;
  }
  if (event === 'tool_call') {
    tracker.stepCount += 1;
    const toolName = String(data?.action || data?.tool || data?.name || '?').trim() || '?';
    const argsPreview = safeTeamPreview(data?.args || data?.input || {}, 220);
    pushTeamProcessEntry(
      tracker,
      'tool',
      `${toolName}${argsPreview ? ` ${argsPreview}` : ''}`,
      (data?.args && typeof data.args === 'object')
        ? { args: data.args, ...(data?.actor ? { actor: data.actor } : {}) }
        : (data?.actor ? { actor: data.actor } : {}),
    );
    return;
  }
  if (event === 'tool_result') {
    const toolName = String(data?.action || data?.tool || data?.name || '?').trim() || '?';
    const resultText = safeTeamPreview(data?.result ?? data?.output ?? data?.content ?? '', 500);
    pushTeamProcessEntry(
      tracker,
      data?.error === true ? 'error' : 'result',
      `${toolName} => ${resultText || '(no output)'}`,
      data?.actor ? { actor: data.actor } : {},
    );
    return;
  }
  if (event === 'tool_progress') {
    const toolName = String(data?.action || data?.tool || data?.name || '?').trim() || '?';
    const progressMsg = String(data?.message || '').trim();
    if (!progressMsg) return;
    pushTeamProcessEntry(tracker, 'info', `${toolName}: ${progressMsg}`, data?.actor ? { actor: data.actor } : {});
  }
}

/** Keeps a running turn's commentary and tool boundary durable, so a gateway restart recovers the same packet. */
export function persistTeamRuntimeCheckpoint(
  runtimeId: string | undefined,
  tracker: TeamTurnTracker,
  event: string,
  data?: any,
  force = false,
): void {
  if (!runtimeId) return;
  captureRoomRuntimeProse(runtimeId, tracker.streamId, event, data);
  const processEntries = tracker.processEntries.slice(-320);
  const liveTraceEntries = tracker.liveTraceEntries.slice(-320);
  updateLiveRuntimeCheckpoint(runtimeId, {
    event,
    ...(data?.action || data?.tool || data?.name ? { toolName: String(data.action || data.tool || data.name) } : {}),
    ...(data?.result ? { result: String(data.result).slice(0, 1_200) } : {}),
    processEntries,
    liveTraceEntries,
    commentaryContext: buildDurableCommentaryContext({
      processEntries,
      liveTraceEntries,
      visibleReasoningSummary: tracker.visibleReasoningSummary,
    }),
    visibleReasoningSummary: tracker.visibleReasoningSummary.slice(-4_000),
  }, { persist: force });
}

/** Splits a configured `provider/model` route into chat overrides; a bare model keeps the current provider. */
export function parseTeamProviderModel(raw: string): { providerOverride?: string; modelOverride?: string } {
  const v = String(raw || '').trim();
  if (!v) return {};
  const parsed = parseProviderModelRef(v);
  if (parsed) {
    return { providerOverride: parsed.providerId, modelOverride: parsed.model };
  }
  return { modelOverride: v };
}
