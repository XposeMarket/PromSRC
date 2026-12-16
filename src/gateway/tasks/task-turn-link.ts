export interface LinkedTurnOptions {
  /** Finished task runs must end on a final assistant row; prompt-only or pre-steer-only turns are partial. */
  requireFinal?: boolean;
}

// Keep the selector's readable keys and reconciliation's copy proof in lockstep.
export const TURN_PROTECTED_FIELDS = ['taskTurnRuntimeId', 'taskTurnStreamId', 'workflowPart', 'workflowStreamId',
  'workflowGroupId', 'workflowBoundarySeq', 'steerEventId', 'clientSteerId', 'messageKind',
  'interruptionCheckpoint', 'channel', 'liveTraceEntries', 'liveTraceCompacted', 'liveTraceTotalCount',
  'visibility', 'private', 'hidden', 'internal', 'reasoningKind'] as const;
export const TURN_COPY_FIELDS = ['role', 'content', ...TURN_PROTECTED_FIELDS] as const;
type SelectorRow = Partial<Record<typeof TURN_COPY_FIELDS[number], any>>;

/**
 * Server-only selector. Never serialize these raw history objects: the view must project public fields.
 *
 * Partial states (live callers, default): a prompt-only turn, or a turn whose last bound row is a steer or a
 * `before_interruption` segment, is returned as-is because the run is still streaming. Pass `requireFinal`
 * for terminal runs so those partial shapes return null instead of a misleading finished transcript.
 *
 * System-channel steers (timers/automation) are not part of the user's turn: their rows are skipped, never
 * returned, and never invalidate the surrounding turn. Nonstandard goal acknowledgements and blocked-followup
 * rows (interactive-turn) are deliberately not bound and therefore never selected here.
 */
export function linkedTurnMessages(target: {sessionId: string; runtimeId: string}, sessionId: string,
  history: readonly any[], options: LinkedTurnOptions = {}): any[] | null {
  if (!target.sessionId || target.sessionId !== sessionId || !target.runtimeId) return null;
  const rows: any[] = [];
  let stream = '', final = false, lastSteerSeq = -1;
  const steers = new Set<string>();
  for (const row of history as readonly SelectorRow[]) {
    if (row?.taskTurnRuntimeId !== target.runtimeId) continue;
    if (!row.taskTurnStreamId || (stream && stream !== row.taskTurnStreamId)) return null;
    if (row.workflowStreamId && row.workflowStreamId !== row.taskTurnStreamId) return null;
    // Exclude system steers (and legacy bound system boundaries) without leaking them.
    if (row.channel === 'system') continue;
    if (final) return null;
    stream = row.taskTurnStreamId;
    if (row.messageKind || row.interruptionCheckpoint) return null;
    if (!rows.length) {
      if (row.role !== 'user' || row.workflowPart || row.steerEventId) return null;
    } else if (row.role === 'user') {
      if (row.workflowPart !== 'interruption' || !row.steerEventId || steers.has(row.steerEventId)) return null;
      // Server order is the boundary order. A reordered client snapshot (seq2 before seq1) is rejected.
      const seq = Number(row.workflowBoundarySeq);
      if (Number.isFinite(seq) && row.workflowBoundarySeq !== undefined) {
        if (seq < lastSteerSeq) return null;
        lastSteerSeq = seq;
      }
      steers.add(row.steerEventId);
    } else if (row.role === 'assistant' || row.role === 'ai') {
      if (row.workflowPart && !['before_interruption','interruption_response'].includes(row.workflowPart)) return null;
      final = row.workflowPart !== 'before_interruption';
    } else return null;
    rows.push(row);
  }
  if (!rows.length) return null;
  if (options.requireFinal && !final) return null;
  return rows;
}
