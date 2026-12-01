// Stable identity for user rows when the desktop merges local and gateway history.
// The local copy of a turn is stamped after uploads and the gateway copy on
// receipt, so a timestamp-bucket key split one turn in two and appended the
// gateway copy again below later steers. Mirrors the gateway's
// historyMessageMergeKey (src/gateway/history-reconciliation.ts): a Realtime
// Voice exchange id wins (several exchanges can share one request id), then a
// steer's chat-steer: id, then the turn's clientRequestId.
export function userRowIdentity(msg) {
  if (String(msg?.role || '') !== 'user') return '';
  const group = String(msg.workflowGroupId || '').trim();
  const part = String(msg.workflowPart || '').trim();
  if (/^voice_exchange_/.test(group) && /^voice_(?:user|assistant)$/.test(part)) return `voice:${group}|${part}`;
  const messageId = String(msg.messageId || '').trim();
  if (/^chat-steer:/i.test(messageId)) return messageId;
  const requestId = String(msg.clientRequestId || /^mobile-request:(.+):user$/.exec(messageId)?.[1] || '').trim();
  return requestId ? `req:${requestId}` : '';
}

const isEmpty = (value) => value == null || value === '' || (Array.isArray(value) && !value.length);

// Copies every field the kept row lacks (ids, channel, origin, workflow,
// attachments) from the dropped copy; the kept row's own values win.
export function fillMissingRowFields(target, source) {
  if (!target || !source) return target;
  for (const [key, value] of Object.entries(source)) {
    if (!isEmpty(value) && isEmpty(target[key])) target[key] = value;
  }
  return target;
}
