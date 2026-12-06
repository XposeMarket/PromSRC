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
