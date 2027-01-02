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

// A message another Prometheus chat sent into this one (goal handoffs and
// supervisor notes). The user did not write it, so chats show it closed.
export function peerChatMessageLabel(row) {
  if (row?.role !== 'user') return '';
  if (!['peer_thread', 'Prometheus managed thread'].includes(row.channelLabel) && row.origin?.source !== 'peer_session') return '';
  return String(row.workflowLabel || '').trim() || 'Message from another chat';
}

// Saved /goal replies repeat the whole objective. Newer gateways already send
// the short form; this keeps older rows readable too. Only the exact command
// headings match, and only up to the first status block, so a real answer that
// follows (or merely looks similar) is never shortened.
export function goalCommandReplyText(text) {
  const value = String(text || '');
  const reply = /^(Started main-chat goal mode\.[^\n]*|(?:Resumed|Revised and resumed|Stopped) main-chat goal\.)\nGoal: ([\s\S]*?)\n(Status: (?:active|stopped)\nTurns: \d+(?:\n[\s\S]*)?)$/.exec(value);
  if (!reply) return value;
  const [, heading, goal, status] = reply;
  if (/^(?:Revised and resumed|Resumed)\b/.test(heading)) {
    const metadata = /^Status: (?:active|stopped)\nTurns: \d+(?:\n(?:Last reason|Blocked|Paused|Failure|Progress summary): [^\n]*)*/;
    return heading + status.replace(metadata, '');
  }
  const line = goal.replace(/\s+/g, ' ').trim();
  const short = line.length > 160 ? `${line.slice(0, 159)}...` : line;
  return `${heading}\nGoal: ${short}\n${status}`;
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
