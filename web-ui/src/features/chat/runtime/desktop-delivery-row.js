// Desktop mirror of the delivery row the gateway already saved to the chat
// (src/gateway/delivery-router.ts persistLocalDelivery). The websocket event
// only paints that durable row early; it must look exactly like it so the next
// history refresh merges instead of duplicating.
//
// Older builds pushed one row per image with the whole image inlined as a
// base64 markdown data URL (~150 KB each) and no id. Those rows never matched
// the gateway row, piled up mid-turn, and were then written back to the server
// by the next history sync (a steer), bloating the chat by megabytes.

function cleanString(value) {
  return String(value ?? '').trim();
}

export function deliveryRowMessageId(event = {}) {
  const explicit = cleanString(event.messageId);
  if (explicit) return explicit;
  const batchId = cleanString(event.batchId);
  return batchId ? `delivery_${batchId}` : '';
}

export function deliveryRowFile(event = {}) {
  const path = cleanString(event.attachmentPath);
  if (!path) return null;
  const mimeType = cleanString(event.mimeType);
  const name = cleanString(event.fileName) || path.split(/[\\/]/).pop() || 'Delivered file';
  const kind = mimeType.startsWith('image/') || (!mimeType && cleanString(event.imageDataUrl)) ? 'image' : 'file';
  const batchIndex = Number(event.batchIndex);
  return {
    kind,
    path,
    name,
    fileName: name,
    ...(mimeType ? { mimeType } : {}),
    ...(cleanString(event.batchId) ? { deliveryBatchId: cleanString(event.batchId) } : {}),
    ...(Number.isFinite(batchIndex) ? { deliveryBatchIndex: batchIndex } : {}),
  };
}

function sameDeliveryRow(row, messageId, batchId) {
  if (!row || typeof row !== 'object') return false;
  if (row.role !== 'assistant' && row.role !== 'ai') return false;
  if (messageId && cleanString(row.messageId) === messageId) return true;
  return !!batchId && cleanString(row.deliveryBatchId) === batchId;
}

/**
 * Add the delivery event to `history` in place (same array object: a running
 * turn may hold a reference to it). Batch items fold into one row.
 * Returns { row, created } or null when there is nothing to show.
 */
export function upsertDesktopDeliveryRow(history, event = {}, now = Date.now()) {
  if (!Array.isArray(history)) return null;
  const text = cleanString(event.historyText) || cleanString(event.text) || cleanString(event.caption);
  const file = deliveryRowFile(event);
  if (!text && !file) return null;
  const messageId = deliveryRowMessageId(event);
  const batchId = cleanString(event.batchId);
  const existing = (messageId || batchId)
    ? history.find((row) => sameDeliveryRow(row, messageId, batchId))
    : null;
  if (existing) {
    if (file) {
      const files = Array.isArray(existing.files) ? existing.files : [];
      if (!files.some((entry) => cleanString(entry?.path) === file.path)) existing.files = [...files, file];
      const canvasFiles = Array.isArray(existing.canvasFiles) ? existing.canvasFiles : [];
      if (!canvasFiles.includes(file.path)) existing.canvasFiles = [...canvasFiles, file.path];
    }
    if (!cleanString(existing.content) && text) existing.content = text;
    const count = Number(event.batchCount);
    if (Number.isFinite(count)) existing.deliveryBatchCount = Math.max(Number(existing.deliveryBatchCount || 0), count);
    return { row: existing, created: false };
  }
  const batchIndex = Number(event.batchIndex);
  const batchCount = Number(event.batchCount);
  const row = {
    role: 'assistant',
    content: text || `File ready: ${file.name}`,
    timestamp: Number(event.timestamp) || now,
    channel: cleanString(event.target) || 'web',
    channelLabel: 'delivery',
    messageKind: 'delivery',
    source: cleanString(event.source) || 'delivery',
    ...(messageId ? { messageId } : {}),
    ...(file ? { files: [file], canvasFiles: [file.path] } : {}),
    ...(batchId ? { deliveryBatchId: batchId } : {}),
    ...(Number.isFinite(batchIndex) ? { deliveryBatchIndex: batchIndex } : {}),
    ...(Number.isFinite(batchCount) ? { deliveryBatchCount: batchCount } : {}),
  };
  history.push(row);
  return { row, created: true };
}

const INLINE_DATA_IMAGE = /!\[[^\]]*\]\(data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+\)/i;

/**
 * True for a row an older desktop build fabricated from a delivery event: a
 * delivery-labelled assistant row with no id whose content inlines a base64
 * image. The gateway always keeps its own keyed delivery row for these.
 */
export function isLegacyInlineDeliveryRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.role !== 'assistant' && row.role !== 'ai') return false;
  if (cleanString(row.messageId)) return false;
  if (cleanString(row.channelLabel) !== 'delivery') return false;
  if (cleanString(row.messageKind) && cleanString(row.messageKind) !== 'delivery') return false;
  return INLINE_DATA_IMAGE.test(String(row.content || ''));
}
