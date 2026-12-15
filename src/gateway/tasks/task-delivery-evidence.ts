import { findTaskBySessionId, getEvidenceBusSnapshot, loadTask, upsertEvidenceByKey, type EvidenceEntry, type TaskRecord } from './task-store';

/**
 * delivery_send updates sent by a task run belong to that task, not to a chat.
 * Before this, they were saved into the run's private session and the desktop
 * invented an empty "Delivered update" chat for every one of them.
 */
export const DELIVERY_EVIDENCE_TITLE = 'Delivered update';

export function deliveryEvidenceKey(messageId: string): string {
  return `delivery:${String(messageId || '').trim()}`;
}

/** The task whose run sent a delivery from this session, or null for ordinary chats. */
export function resolveDeliveryTask(sessionId: string): TaskRecord | null {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const direct = /^task_(.+)$/.exec(sid);
  if (direct) {
    try { return loadTask(direct[1]) || null; } catch { return null; }
  }
  // Scheduled runs execute in a shared job/agent/team session. Only the live
  // scheduled run owns a delivery; a finished run or a task that a main chat
  // merely spawned never captures that chat's own deliveries.
  try {
    const task = findTaskBySessionId(sid);
    if (task && task.scheduleId && task.status === 'running') return task;
  } catch { /* lookup is best-effort */ }
  return null;
}

export interface DeliveryEvidenceInput {
  messageId: string;
  text?: string;
  files?: string[];
  channels?: string[];
  errors?: string[];
}

export function formatDeliveryEvidence(input: DeliveryEvidenceInput): string {
  const text = String(input.text || '').trim();
  const files = Array.from(new Set((input.files || []).map((f) => String(f || '').trim()).filter(Boolean)));
  const channels = Array.from(new Set((input.channels || []).map((c) => String(c || '').trim()).filter(Boolean)));
  const errors = (input.errors || []).map((e) => String(e || '').trim()).filter(Boolean);
  const meta: string[] = [];
  if (files.length) meta.push(`Files: ${files.join(', ')}`);
  meta.push(`Sent via: ${channels.length ? channels.join(', ') : 'nothing (failed)'}`);
  if (errors.length) meta.push(`Errors: ${errors.join('; ')}`);
  const metaBlock = meta.map((line) => `_${line.replace(/_/g, '\\_')}_`).join('  \n');
  // Keep the metadata even when the text is long: trim the text, not the footer.
  const room = Math.max(0, 1000 - metaBlock.length - 4);
  const body = text.length > room ? `${text.slice(0, Math.max(0, room - 3)).trimEnd()}...` : text;
  return body ? `${body}\n\n${metaBlock}` : metaBlock;
}

/** Multi-file batches arrive one file at a time; keep one row per batch. */
const batchFiles = new Map<string, string[]>();

export function recordTaskDeliveryEvidence(
  task: Pick<TaskRecord, 'id' | 'currentStepIndex'>,
  input: DeliveryEvidenceInput & { batchId?: string; batchCount?: number },
): EvidenceEntry {
  let files = input.files || [];
  const batchId = String(input.batchId || '').trim();
  if (batchId) {
    const mapKey = `${task.id}:${batchId}`;
    files = [...(batchFiles.get(mapKey) || []), ...files];
    if (Number(input.batchCount || 0) > 0 && files.length >= Number(input.batchCount)) batchFiles.delete(mapKey);
    else batchFiles.set(mapKey, files);
    if (batchFiles.size > 200) batchFiles.delete(batchFiles.keys().next().value as string);
  }
  return upsertEvidenceByKey(task.id, {
    stepIndex: Math.max(0, Number(task.currentStepIndex || 0)),
    category: 'delivery',
    key: deliveryEvidenceKey(input.messageId),
    value: formatDeliveryEvidence({ ...input, files }),
  });
}

/**
 * Read-only backfill: deliveries saved in a task session before they were
 * recorded as evidence. Skips anything the bus already has, so each shows once.
 */
export function taskSessionDeliveryEvidence(history: any[], existingKeys: Set<string>): any[] {
  const rows: any[] = [];
  const seen = new Set<string>();
  for (const message of Array.isArray(history) ? history : []) {
    if (!message || message.messageKind !== 'delivery') continue;
    const messageId = String(message.messageId || '').trim();
    if (messageId && (existingKeys.has(deliveryEvidenceKey(messageId)) || seen.has(messageId))) continue;
    if (messageId) seen.add(messageId);
    const files = (Array.isArray(message.files) ? message.files : [])
      .map((file: any) => String(file?.fileName || file?.name || '').trim())
      .filter(Boolean);
    const value = formatDeliveryEvidence({
      messageId,
      text: String(message.content || ''),
      files,
      channels: [String(message.channel || 'web')],
    });
    const t = Number(message.timestamp || 0) || undefined;
    rows.push({ id: messageId || `delivery-history:${rows.length}`, category: 'delivery', title: DELIVERY_EVIDENCE_TITLE, t, content: value, value });
  }
  return rows;
}

/** Bus entries + backfilled history deliveries for the Tasks Evidence tab. */
export function taskDeliveryBackfill(taskId: string, history: any[] | null | undefined): any[] {
  if (!history?.length) return [];
  const keys = new Set((getEvidenceBusSnapshot(taskId)?.entries || [])
    .filter((entry) => entry.category === 'delivery' && entry.key)
    .map((entry) => String(entry.key)));
  return taskSessionDeliveryEvidence(history, keys);
}
