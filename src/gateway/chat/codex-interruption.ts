// Connected agents are deliberately never auto-replayed. Both clients fold
// restart checkpoints into a subsequent answer, which may never arrive.
// Project only after pagination so the stored rows and cursor keys stay intact.
export function codexInterruptionRows(page: any[], history: any[], agentId?: string): any[] {
  const checkpoint = (row: any) => row?.role === 'assistant'
    && row.messageKind === 'restart_checkpoint' && row.restartContinuity?.phase === 'suspended';
  if (agentId !== 'codex' || !page.some(checkpoint)) return page;
  const replacements = new Map<any, string>();
  let last: any;
  let update = '';
  for (const row of history) {
    if (row?.role === 'user') {
      last = undefined;
      update = '';
    } else if (checkpoint(row)) {
      if (last) replacements.delete(last);
      last = row;
      // Never surface checkpoint content, tool output or reasoning summaries.
      if (Array.isArray(row.processEntries)) {
        for (const entry of row.processEntries) {
          if (entry?.type === 'preamble' && typeof entry.text === 'string' && entry.text.trim()) {
            update = entry.text.trim();
          }
        }
      }
      replacements.set(row, update);
    } else if (last && row?.role === 'assistant' && !row.messageKind && String(row.content || '').trim()) {
      replacements.delete(last);
      last = undefined;
      update = '';
    }
  }
  return page.map(row => {
    if (!replacements.has(row)) return row;
    const text = replacements.get(row);
    return {
      role: 'assistant', timestamp: row.timestamp,
      ...(row.clientRequestId ? { clientRequestId: row.clientRequestId } : {}),
      content: (text ? text + '\n\n' : '') + 'The gateway restarted before Codex finished. Send “continue” to resume this chat.',
      externalAgent: { agentId: 'codex', status: 'interrupted' },
    };
  });
}
