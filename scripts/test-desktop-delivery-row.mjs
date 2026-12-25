// Desktop delivery rows mirror the gateway's durable row, and a new chat draft
// drops the previous chat's composer chrome (goal strip, busy placeholder).
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deliveryMergeKey,
  deliveryRowMessageId,
  dropVerifiedLegacyDeliveryCopies,
  isLegacyInlineDeliveryRow,
  mergeDeliveryRowFiles,
  upsertDesktopDeliveryRow,
} from '../web-ui/src/features/chat/runtime/desktop-delivery-row.js';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 1. A 4-image batch becomes ONE keyed row with file paths, never data URLs.
const history = [{ role: 'user', content: 'send pics' }];
const ref = history;
const base = { sessionId: 's1', target: 'web', text: 'Before and after', batchId: 'delivery_1_abc', batchCount: 4, mimeType: 'image/png', imageDataUrl: 'data:image/png;base64,AAAA', timestamp: 100 };
for (let i = 0; i < 4; i += 1) {
  const result = upsertDesktopDeliveryRow(history, { ...base, batchIndex: i, attachmentPath: `C:/w/shot${i}.png`, fileName: `shot${i}.png` });
  assert.equal(result.created, i === 0);
}
assert.equal(history, ref, 'history array identity is kept for the running turn');
assert.equal(history.length, 2);
const row = history[1];
assert.equal(row.messageId, 'delivery_delivery_1_abc', 'same id the gateway writes');
assert.equal(row.messageKind, 'delivery');
assert.equal(row.channelLabel, 'delivery');
assert.equal(row.content, 'Before and after');
assert.equal(row.files.length, 4);
assert.deepEqual(row.canvasFiles, ['C:/w/shot0.png', 'C:/w/shot1.png', 'C:/w/shot2.png', 'C:/w/shot3.png']);
assert.equal(row.files[0].kind, 'image');
assert.ok(!/data:/.test(JSON.stringify(row)), 'no inline image data in the row');
assert.equal(isLegacyInlineDeliveryRow(row), false);

// Replaying the same event is idempotent.
upsertDesktopDeliveryRow(history, { ...base, batchIndex: 2, attachmentPath: 'C:/w/shot2.png' });
assert.equal(history.length, 2);
assert.equal(history[1].files.length, 4);

// 2. Explicit gateway id + exact persisted text win.
assert.equal(deliveryRowMessageId({ messageId: 'delivery_77', batchId: 'b' }), 'delivery_77');
const single = [];
upsertDesktopDeliveryRow(single, { messageId: 'delivery_77', text: 'File ready: /abs/x.pdf', historyText: 'File ready: x.pdf', attachmentPath: '/abs/x.pdf', mimeType: 'application/pdf' });
assert.equal(single[0].content, 'File ready: x.pdf');
assert.equal(single[0].files[0].kind, 'file');
assert.equal(upsertDesktopDeliveryRow([], { text: '' }), null);

// 3. Legacy fabricated rows are recognised (and only those).
const legacy = { role: 'assistant', channel: 'web', channelLabel: 'delivery', content: 'Shot\n\n![Shot](data:image/png;base64,iVBORw0KGgo=)' };
assert.equal(isLegacyInlineDeliveryRow(legacy), true);
assert.equal(isLegacyInlineDeliveryRow({ ...legacy, messageId: 'delivery_1' }), false);
assert.equal(isLegacyInlineDeliveryRow({ ...legacy, channelLabel: undefined }), false, 'a normal answer with an inline image is kept');
assert.equal(isLegacyInlineDeliveryRow({ ...legacy, role: 'user' }), false);

// 4. ChatPage wiring.
const chat = readPageSource(path.join(root, 'web-ui/src/pages/ChatPage.js'));
const draft = chat.slice(chat.indexOf('function setDraftChatSession('), chat.indexOf('function isAssistantLikeMessage('));
assert.match(draft, /renderMainGoalStrip\(\)/, 'new chat hides the previous chat goal strip');
assert.match(draft, /updateQueuedPromptUI\(\)/, 'new chat resets the busy composer placeholder');
const delivery = chat.slice(chat.indexOf("wsEventBus.on('delivery_notification'"), chat.indexOf("wsEventBus.on('vision_injected'"));
assert.match(delivery, /upsertDesktopDeliveryRow\(sess\.history, msg\)/);
assert.doesNotMatch(delivery, /imageDataUrl/, 'desktop never inlines the delivered image');
assert.doesNotMatch(chat, /isLegacyInlineDeliveryRow\(/, 'the client never drops a legacy row without checking for its keyed counterpart');
assert.match(chat.slice(chat.indexOf('function historyForServer('), chat.indexOf('async function syncActiveSessionHistoryToServer(')), /dropVerifiedLegacyDeliveryCopies\(/, 'covered copies never synced back');
assert.match(chat.slice(chat.indexOf('function normalizeStoredSession('), chat.indexOf('function normalizeStoredSession(') + 600), /dropVerifiedLegacyDeliveryCopies\(/, 'cache hydration drops covered copies');
assert.match(chat, /dropVerifiedLegacyDeliveryCopies\(mergeServerAndLocalHistory\(/, 'a cached copy is dropped once its keyed row merges in');

// 5. Delivery identity, not caption, decides merges.
const a = { role: 'assistant', messageKind: 'delivery', messageId: 'delivery_A', content: 'Screenshot', timestamp: 1000 };
const b = { ...a, messageId: 'delivery_B', timestamp: 1500 };
assert.notEqual(deliveryMergeKey(a), deliveryMergeKey(b), 'same caption, different deliveries stay apart');
assert.equal(deliveryMergeKey(a), deliveryMergeKey({ ...a, content: 'Screenshot (edited caption)' }), 'one delivery with caption variants stays one row');
assert.equal(deliveryMergeKey({ role: 'assistant', content: 'Screenshot' }), '');
// Slice the real ChatPage key functions and run them with the real helper.
const sliceFn = (name) => {
  const start = chat.indexOf(`function ${name}(`);
  let depth = 0;
  for (let i = chat.indexOf('{', start); i < chat.length; i += 1) {
    if (chat[i] === '{') depth += 1;
    else if (chat[i] === '}' && --depth === 0) return chat.slice(start, i + 1);
  }
  throw new Error(`no ${name}`);
};
const keys = new Function('deliveryMergeKey', `
  const manualCompactMergeKey = () => '';
  const isManualCompactRow = () => false;
  const isAssistantLikeMessage = (m) => m && (m.role === 'assistant' || m.role === 'ai');
  ${sliceFn('chatMessageMergeKey')}
  ${sliceFn('assistantContentMergeKey')}
  return { chatMessageMergeKey, assistantContentMergeKey };
`)(deliveryMergeKey);
assert.notEqual(keys.assistantContentMergeKey(a), keys.assistantContentMergeKey(b), 'ChatPage content key keeps same-caption deliveries apart');
assert.notEqual(keys.chatMessageMergeKey(a), keys.chatMessageMergeKey(b), 'ChatPage row key keeps same-caption deliveries apart');
assert.equal(keys.assistantContentMergeKey(a), keys.assistantContentMergeKey({ ...a, content: 'Other caption' }), 'ChatPage folds one delivery id');
assert.equal(keys.assistantContentMergeKey({ role: 'assistant', content: 'Hi' }), 'assistant|Hi', 'ordinary answers unchanged');
const addOrMerge = sliceFn('mergeServerAndLocalHistory');
assert.match(addOrMerge, /source === 'server' && deliveryMergeKey\(msg\)\) richer\.content = msg\.content/, 'the gateway caption wins on merge');
assert.match(sliceFn('mergeChatMessageMetadata'), /mergeDeliveryRowFiles\(target, source\)/);

// 6. Partial batch reconnect: client saw items 2-3, server has 0-3; files union.
const file = (i) => ({ kind: 'image', path: `C:/w/b${i}.png` });
const local = { ...a, messageId: 'delivery_batch', files: [file(2), file(3)], canvasFiles: ['C:/w/b2.png', 'C:/w/b3.png'], deliveryBatchCount: 4 };
const server = { ...a, messageId: 'delivery_batch', files: [0, 1, 2, 3].map(file), canvasFiles: [0, 1, 2, 3].map((i) => `C:/w/b${i}.png`), deliveryBatchCount: 4 };
mergeDeliveryRowFiles(local, server);
assert.deepEqual(local.files.map((f) => f.path).sort(), [0, 1, 2, 3].map((i) => `C:/w/b${i}.png`));
assert.equal(local.canvasFiles.length, 4);
assert.equal(mergeDeliveryRowFiles({ ...a }, { ...b, files: [file(9)] }).files, undefined, 'different deliveries never share files');
// Later batch event carries the saved (merged) caption: it replaces a stale one.
const late = [{ ...local, content: 'File ready: b2.png' }];
upsertDesktopDeliveryRow(late, { messageId: 'delivery_batch', batchId: 'batch', historyText: 'Before and after', attachmentPath: 'C:/w/b3.png', mimeType: 'image/png' });
assert.equal(late[0].content, 'Before and after');
assert.equal(late.length, 1);
// A different id with the same batch id never folds into this row.
const other = [{ ...local, deliveryBatchId: 'batch' }];
upsertDesktopDeliveryRow(other, { messageId: 'delivery_other', batchId: 'batch', text: 'x', attachmentPath: 'C:/w/x.png', mimeType: 'image/png' });
assert.equal(other.length, 2, 'messageId wins over a shared batch id');

// 7. Cache: covered copies drop, sole copies stay.
const legacyRow = (ts) => ({ role: 'assistant', channel: 'web', channelLabel: 'delivery', content: 'Screenshot\n\n![Screenshot](data:image/png;base64,AAAA)', timestamp: ts });
const keyedRow = { ...a, files: [file(0)], canvasFiles: ['C:/w/b0.png'], timestamp: 1000 };
assert.equal(dropVerifiedLegacyDeliveryCopies([keyedRow, legacyRow(1002)]).length, 1);
assert.equal(dropVerifiedLegacyDeliveryCopies([legacyRow(1002)]).length, 1, 'sole copy kept');
assert.equal(dropVerifiedLegacyDeliveryCopies([keyedRow, legacyRow(1002), legacyRow(1003)]).length, 3, 'two copies of one image are ambiguous: both kept');
const once = dropVerifiedLegacyDeliveryCopies([keyedRow, legacyRow(1002), legacyRow(1003)]);
assert.equal(dropVerifiedLegacyDeliveryCopies(once).length, once.length, 'cache re-hydration never hides more');
assert.equal(dropVerifiedLegacyDeliveryCopies([{ ...keyedRow, files: [], canvasFiles: ['C:/w/a.pdf'] }, legacyRow(1002)]).length, 2, 'a PDF delivery covers no image copy');

console.log('desktop delivery rows + new-chat composer reset: ok');
