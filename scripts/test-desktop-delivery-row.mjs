// Desktop delivery rows mirror the gateway's durable row, and a new chat draft
// drops the previous chat's composer chrome (goal strip, busy placeholder).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deliveryRowMessageId,
  isLegacyInlineDeliveryRow,
  upsertDesktopDeliveryRow,
} from '../web-ui/src/features/chat/runtime/desktop-delivery-row.js';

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
const chat = fs.readFileSync(path.join(root, 'web-ui/src/pages/ChatPage.js'), 'utf8');
const draft = chat.slice(chat.indexOf('function setDraftChatSession('), chat.indexOf('function isAssistantLikeMessage('));
assert.match(draft, /renderMainGoalStrip\(\)/, 'new chat hides the previous chat goal strip');
assert.match(draft, /updateQueuedPromptUI\(\)/, 'new chat resets the busy composer placeholder');
const delivery = chat.slice(chat.indexOf("wsEventBus.on('delivery_notification'"), chat.indexOf("wsEventBus.on('vision_injected'"));
assert.match(delivery, /upsertDesktopDeliveryRow\(sess\.history, msg\)/);
assert.doesNotMatch(delivery, /imageDataUrl/, 'desktop never inlines the delivered image');
assert.match(chat, /!isInternalChatMessage\(m\) && !isLegacyInlineDeliveryRow\(m\)/, 'legacy rows hidden on load');
assert.match(chat.slice(chat.indexOf('function historyForServer('), chat.indexOf('async function syncActiveSessionHistoryToServer(')), /isLegacyInlineDeliveryRow/, 'legacy rows never synced back');

console.log('desktop delivery rows + new-chat composer reset: ok');
