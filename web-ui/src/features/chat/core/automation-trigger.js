// Presentation only: the scheduler and timer runner keep their original instructions.
export function automationTriggerLabel(row, sessionId) {
  if (row?.role !== 'user') return '';
  const text = String(row.body?.text ?? row.content ?? '');
  const label = (kind, title) => `⏰ ${kind}${title?.trim() ? `: ${title.trim().slice(0, 160)}` : ''}`;
  if (String(sessionId || '').startsWith('auto_')) {
    const job = /^\[Automated Task: ([^\r\n]*)\]\r?\nRun: [^\r\n]+\r?\n\r?\n/.exec(text);
    if (job) return label('Scheduled Job', job[1]);
  }
  if (row.channelLabel === 'timer' && /^\s*\[Timer fired\]/i.test(text)) {
    const fields = text.replace(/\r\n/g, '\n');
    const end = fields.lastIndexOf('\nTimer id: ');
    const start = fields.lastIndexOf('\nTimer label: ', end);
    const title = start >= 0 && end > start ? fields.slice(start + '\nTimer label: '.length, end).replace(/\s+/g, ' ') : '';
    return label('Timer', title);
  }
  return '';
}

// Display only: keep delivery timestamps for ordering. Older jobs stored just
// the local firing clock in the Run header; never infer an instant from it.
export function scheduledTriggerClock(row, format) {
  if (row.channelLabel === 'timer') return '';
  if (row.workStartedAt) return format(row.workStartedAt);
  const legacy = /^\[Automated Task: [^\r\n]*\]\r?\nRun: [^\r\n]*?\s(0?[1-9]|1[0-2]):([0-5]\d)\s(AM|PM)\r?\n/.exec(row.body?.text ?? row.content);
  if (!legacy) return '';
  const hour = Number(legacy[1]) % 12 + (legacy[3] === 'PM' ? 12 : 0);
  return format(new Date(2000, 0, 1, hour, Number(legacy[2])).getTime());
}
