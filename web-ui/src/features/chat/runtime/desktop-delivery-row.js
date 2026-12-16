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
  const rowId = cleanString(row.messageId);
  if (messageId && rowId) return rowId === messageId;
  return !!batchId && cleanString(row.deliveryBatchId) === batchId;
}

/** Merge identity for a keyed delivery row: its gateway id, never its caption. */
export function deliveryMergeKey(row) {
  if (!row || typeof row !== 'object') return '';
  if (row.role !== 'assistant' && row.role !== 'ai') return '';
  if (cleanString(row.messageKind) !== 'delivery') return '';
  const id = cleanString(row.messageId);
  return id ? `delivery|${id}` : '';
}

/** Union the delivered files of two copies of one keyed delivery row. */
export function mergeDeliveryRowFiles(target, source) {
  if (!deliveryMergeKey(target) || deliveryMergeKey(target) !== deliveryMergeKey(source)) return target;
  const key = (file) => cleanString(file?.path || file?.absPath || file?.workspacePath || file?.name || (typeof file === 'string' ? file : ''));
  const files = [...(Array.isArray(target.files) ? target.files : []), ...(Array.isArray(source.files) ? source.files : [])];
  const seen = new Set();
  const mergedFiles = files.filter((file) => {
    const k = key(file);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (mergedFiles.length) target.files = mergedFiles;
  const canvas = [...new Set([...(Array.isArray(target.canvasFiles) ? target.canvasFiles : []), ...(Array.isArray(source.canvasFiles) ? source.canvasFiles : [])]
    .map((file) => cleanString(file)).filter(Boolean))];
  if (canvas.length) target.canvasFiles = canvas;
  const count = Math.max(Number(target.deliveryBatchCount || 0), Number(source.deliveryBatchCount || 0));
  if (count) target.deliveryBatchCount = count;
  return target;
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
    // historyText is the gateway's saved row text (merged batch caption), so it
    // wins over whatever an earlier event painted.
    if (cleanString(event.historyText)) existing.content = cleanString(event.historyText);
    else if (!cleanString(existing.content) && text) existing.content = text;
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

// Mirror of verifiedLegacyDeliveryCopies in src/gateway/history-reconciliation.ts
// (scripts/test-desktop-delivery-row.mjs runs both on the same fixtures).
const INLINE_DATA_IMAGE_ALL = new RegExp(INLINE_DATA_IMAGE.source, 'gi');
const LEGACY_DELIVERY_FALLBACK_TEXT = 'Screenshot/image delivered in Prometheus.';
const LEGACY_COPY_EXACT_WINDOW_MS = 10 * 60_000;
const LEGACY_COPY_LOOSE_WINDOW_MS = 2 * 60_000;

function keyedDeliveryImageCapacity(row) {
  if (!deliveryMergeKey(row)) return 0;
  const files = Array.isArray(row.files) ? row.files : [];
  const images = files.filter((file) => file && (file.kind === 'image' || /^image\//i.test(String(file.mimeType || '')))).length;
  return images || (Array.isArray(row.canvasFiles) ? row.canvasFiles.filter(Boolean).length : 0);
}

/**
 * Legacy copies a keyed delivery row provably covers (close in time,
 * compatible caption, an unclaimed image file). A legacy row with no such
 * counterpart is the only record of that delivery and is kept.
 */
export function verifiedLegacyDeliveryCopies(history) {
  const rows = Array.isArray(history) ? history : [];
  const copies = new Set();
  const legacy = rows.filter(isLegacyInlineDeliveryRow);
  if (!legacy.length) return copies;
  const keyed = rows
    .map((row) => ({ row, capacity: keyedDeliveryImageCapacity(row), ts: Number(row?.timestamp) || 0, text: String(row?.content || '').trim() }))
    .filter((entry) => entry.capacity > 0 && entry.ts > 0);
  if (!keyed.length) return copies;
  const candidates = legacy.map((row) => ({
    row,
    ts: Number(row.timestamp) || 0,
    text: String(row.content || '').replace(INLINE_DATA_IMAGE_ALL, '').trim(),
  })).filter((entry) => entry.ts > 0);
  for (const pass of ['exact', 'loose']) {
    for (const copy of candidates) {
      if (copies.has(copy.row)) continue;
      let best = null;
      let bestGap = Number.POSITIVE_INFINITY;
      for (const entry of keyed) {
        if (entry.capacity <= 0) continue;
        const gap = Math.abs(copy.ts - entry.ts);
        const exact = copy.text === entry.text
          || ((!copy.text || copy.text === LEGACY_DELIVERY_FALLBACK_TEXT) && entry.text.startsWith('File ready:'));
        const ok = pass === 'exact'
          ? exact && gap <= LEGACY_COPY_EXACT_WINDOW_MS
          : gap <= LEGACY_COPY_LOOSE_WINDOW_MS && Number(entry.row.deliveryBatchCount || 0) > 1;
        if (ok && gap < bestGap) { best = entry; bestGap = gap; }
      }
      if (!best) continue;
      best.capacity -= 1;
      copies.add(copy.row);
    }
  }
  return copies;
}

export function dropVerifiedLegacyDeliveryCopies(history) {
  const rows = Array.isArray(history) ? history : [];
  const copies = verifiedLegacyDeliveryCopies(rows);
  return copies.size ? rows.filter((row) => !copies.has(row)) : rows;
}
