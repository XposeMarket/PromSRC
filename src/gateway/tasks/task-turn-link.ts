export interface LinkedTurnOptions {
  /** Finished task runs must end on a final assistant row; prompt-only or pre-steer-only turns are partial. */
  requireFinal?: boolean;
}

// Saved-row kind/visibility a client copy may never clear, bound or not. Mirrors the
// server privacy markers in chat/room-prose.ts (top level and under `extra`).
export const TURN_VISIBILITY_FIELDS = ['messageKind', 'channel', 'visibility', 'private', 'hidden', 'internal',
  'reasoningKind', 'presentationKind'] as const;
export const TURN_NESTED_VISIBILITY_FIELDS = ['visibility', 'reasoningKind', 'presentationKind'] as const;
// Keep the selector's readable keys and reconciliation's copy proof in lockstep.
export const TURN_PROTECTED_FIELDS = ['taskTurnRuntimeId', 'taskTurnStreamId', 'workflowPart', 'workflowStreamId',
  'workflowGroupId', 'workflowBoundarySeq', 'steerEventId', 'clientSteerId',
  'interruptionCheckpoint', 'liveTraceEntries', 'liveTraceCompacted', 'liveTraceTotalCount',
  ...TURN_VISIBILITY_FIELDS] as const;
export const TURN_COPY_FIELDS = ['role', 'content', ...TURN_PROTECTED_FIELDS] as const;
type SelectorRow = Partial<Record<typeof TURN_COPY_FIELDS[number], any>> & { messageId?: any; extra?: any };

const PRIVATE_MARKER = /^(private|internal)$/i;
/** Server-private or hidden rows (room-prose.ts semantics) are never part of a projected turn. */
export function isPrivateTurnRow(row: any): boolean {
  if (!row || row.private === true || row.internal === true || row.hidden === true) return !!row;
  return [row.visibility, row.reasoningKind, row.presentationKind, row.extra?.visibility, row.extra?.reasoningKind,
    row.extra?.presentationKind].some((value) => PRIVATE_MARKER.test(String(value ?? '')));
}

const copyText = (row: any) => String(row?.content || '').replace(/\s+/g, ' ').trim();
const copyRole = (row: any) => row?.role === 'ai' ? 'assistant' : String(row?.role || '');
/** Two rows with one identity are the same message: same role, text and every visibility marker. */
export function sameTurnCopy(a: any, b: any): boolean {
  if (!a || !b || copyRole(a) !== copyRole(b) || copyText(a) !== copyText(b)) return false;
  const same = (x: any, y: any) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  return TURN_VISIBILITY_FIELDS.every((field) => same(a[field], b[field]))
    && TURN_NESTED_VISIBILITY_FIELDS.every((field) => same(a.extra?.[field], b.extra?.[field]));
}

const turnIdentities = (row: any): string[] => {
  const ids: string[] = [];
  if (row?.steerEventId) ids.push('steer:' + row.steerEventId);
  const messageId = String(row?.messageId || '').trim();
  if (messageId) ids.push(copyRole(row) + '|id:' + messageId);
  return ids;
};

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
    // Exclude system steers (and legacy bound system boundaries) and private rows without leaking them.
    if (row.channel === 'system' || isPrivateTurnRow(row)) continue;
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
  // Cold path (no sync ran): any other saved row sharing a selected row's steer or
  // message id that is not the same message (a system, private, unbound or other-run
  // copy) makes the turn unprovable, so fail closed instead of picking one.
  const selected = new Set<any>(rows);
  const byIdentity = new Map<string, any>();
  for (const row of rows) for (const id of turnIdentities(row)) byIdentity.set(id, row);
  for (const other of history) {
    if (!other || typeof other !== 'object' || selected.has(other)) continue;
    for (const id of turnIdentities(other)) {
      const mine = byIdentity.get(id);
      // A copy claimed by another run is a conflict even when its text matches.
      if (mine && (!!other.taskTurnRuntimeId || !sameTurnCopy(mine, other))) return null;
    }
  }
  return rows;
}
