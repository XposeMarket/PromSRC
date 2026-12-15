/** Server-only selector. Never serialize these raw history objects: the view must project public fields. */
export function linkedTurnMessages(target: {sessionId: string; runtimeId: string}, sessionId: string, history: readonly any[]): any[] | null {
  if (!target.sessionId || target.sessionId !== sessionId || !target.runtimeId) return null;
  const rows: any[] = [];
  let stream = '', final = false;
  const steers = new Set<string>();
  for (const row of history) {
    if (row?.taskTurnRuntimeId !== target.runtimeId) continue;
    if (final || !row.taskTurnStreamId || (stream && stream !== row.taskTurnStreamId)) return null;
    stream = row.taskTurnStreamId;
    if (row.workflowStreamId && row.workflowStreamId !== stream) return null;
    if (row.channel === 'system' || row.messageKind || row.interruptionCheckpoint) return null;
    if (!rows.length) {
      if (row.role !== 'user' || row.workflowPart || row.steerEventId) return null;
    } else if (row.role === 'user') {
      if (row.workflowPart !== 'interruption' || !row.steerEventId || steers.has(row.steerEventId)) return null;
      steers.add(row.steerEventId);
    } else if (row.role === 'assistant' || row.role === 'ai') {
      if (row.workflowPart && !['before_interruption','interruption_response'].includes(row.workflowPart)) return null;
      final = row.workflowPart !== 'before_interruption';
    } else return null;
    rows.push(row);
  }
  return rows.length ? rows : null;
}
