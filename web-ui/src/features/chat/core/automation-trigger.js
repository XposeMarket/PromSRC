// Presentation only: the scheduler and timer runner keep their original instructions.
export function automationTriggerLabel(row, sessionId) {
  if (row?.role !== 'user') return '';
  const text = String(row.body?.text ?? row.content ?? '');
  const label = (kind, title) => `⏰ ${kind}${title?.trim() ? `: ${title.trim().slice(0, 160)}` : ''}`;
  if (String(sessionId || '').startsWith('auto_')) {
    const job = /^\[Automated Task: ([^\r\n]*)\]\r?\nRun: [^\r\n]+\r?\n\r?\n/.exec(text);
    if (job) return label('Scheduled Job', job[1]);
  }
  if (/^\[Timer fired\]\r?\nUser asked earlier: /.test(text)) {
    const timer = /\nTimer label: ([^\r\n]*)\r?\nTimer id: [^\r\n]+\r?\nScheduled for: /.exec(text);
    if (timer) return label('Timer', timer[1]);
  }
  return '';
}
