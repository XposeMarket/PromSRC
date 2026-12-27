import fs from 'fs';
import path from 'path';
import { addOrMergeDeliveryMessage, getSession } from './session';
import { broadcastWS, getSessionChannelHint, linkTelegramSession, sendDiscordNotification, sendWhatsAppNotification } from './comms/broadcaster';
import { mobileRouteForSession } from './notifications/session-route';
import { recordTaskDeliveryEvidence, resolveDeliveryTask } from './tasks/task-delivery-evidence';

export type DeliveryTarget = 'origin' | 'telegram' | 'mobile' | 'web' | 'discord' | 'whatsapp' | 'cli' | 'terminal' | 'all';

export interface DeliveryPushMessage {
  title: string;
  body: string;
  url: string;
  tag: string;
  data: Record<string, any>;
}

/** Sends one phone notification; resolves with one result per subscribed device. */
export type DeliveryPushSender = (push: DeliveryPushMessage) => Promise<Array<{ ok: boolean }>>;

export interface DeliveryDeps {
  telegramChannel?: any;
  broadcastWS?: (data: any) => void;
  /** Phone push sender. Defaults to web push to every subscribed device. */
  webPush?: DeliveryPushSender;
  /** Spawner chat of a background_ops worker. Defaults to the live/receipt background registry. */
  resolveBackgroundSpawner?: (backgroundId: string) => string | undefined;
}

interface DeliveryOwner {
  taskId?: string;
  taskTitle?: string;
  sessionTitle?: string;
}

function defaultBackgroundSpawner(backgroundId: string): string | undefined {
  try {
    // Lazy: the background runtime pulls in the whole chat pipeline.
    const runner = require('./tasks/task-runner');
    const status = runner.backgroundStatus?.(backgroundId) || runner.backgroundStatusFromReceipt?.(backgroundId);
    return String(status?.spawnerSessionId || '').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A background_ops worker runs in a private background_<id> session nobody
 * has open. Its "origin" is the chat that spawned it, so deliver there.
 */
function resolveDeliverySessionId(sessionId: string, deps: DeliveryDeps): string {
  const match = /^background_(.+)$/.exec(sessionId);
  if (!match) return sessionId;
  const spawner = String((deps.resolveBackgroundSpawner || defaultBackgroundSpawner)(match[1]) || '').trim();
  return spawner && spawner !== sessionId ? spawner : sessionId;
}

/** A human label for a session the client may not list, so it never shows a bare "Delivered update". */
function deliverySessionTitle(sessionId: string): string {
  try {
    const title = String(getSession(sessionId)?.title || '').trim();
    if (title) return title.slice(0, 120);
  } catch { /* fall through to the id-derived label */ }
  const agent = /^subagent_chat_(.+)$/.exec(sessionId);
  if (agent) return `Agent: ${agent[1].replace(/[_-]+/g, ' ').trim()}`;
  if (/^team_/.test(sessionId)) return 'Team update';
  if (/^(auto_job_|cron_|schedule_)/.test(sessionId)) return 'Scheduled job update';
  return '';
}

export interface DeliveryPayload {
  text?: string;
  caption?: string;
  target?: DeliveryTarget | string;
  sessionId?: string;
  attachmentPath?: string;
  imageBuffer?: Buffer;
  imageBase64?: string;
  mimeType?: string;
  fileName?: string;
  source?: string;
  batchId?: string;
  batchIndex?: number;
  batchCount?: number;
  /** Exact text of the durable history row (set by persistLocalDelivery). */
  historyText?: string;
}

function normalizeTarget(value: unknown): DeliveryTarget {
  const target = String(value || 'origin').trim().toLowerCase();
  if (target === 'cli') return 'terminal';
  if (['origin', 'telegram', 'mobile', 'web', 'discord', 'whatsapp', 'terminal', 'all'].includes(target)) return target as DeliveryTarget;
  return 'origin';
}

function inferOriginChannel(sessionId: string): DeliveryTarget {
  const session = getSession(sessionId);
  const latestUserOrigin = [...(session.history || [])]
    .reverse()
    .find((m: any) => m?.role === 'user' && (m?.origin?.channel || m?.channel));
  const channel = String(latestUserOrigin?.origin?.channel || latestUserOrigin?.channel || session.channel || '').toLowerCase();
  if (channel === 'telegram' || channel === 'discord' || channel === 'whatsapp' || channel === 'mobile' || channel === 'web' || channel === 'terminal') {
    return channel as DeliveryTarget;
  }
  const hint = getSessionChannelHint(sessionId);
  if (hint?.channel === 'telegram' || hint?.channel === 'discord' || hint?.channel === 'whatsapp' || hint?.channel === 'terminal') {
    return hint.channel;
  }
  if (String(sessionId || '').startsWith('telegram_')) return 'telegram';
  if (String(sessionId || '').startsWith('mobile_')) return 'mobile';
  if (String(sessionId || '').startsWith('cli_')) return 'terminal';
  return 'web';
}

function resolveTargets(target: DeliveryTarget, sessionId: string): DeliveryTarget[] {
  const resolved = target === 'origin' ? inferOriginChannel(sessionId) : target;
  if (resolved === 'all') return ['telegram', 'web', 'mobile', 'discord', 'whatsapp'];
  return [resolved];
}

function resolveTelegramChatId(sessionId: string): number | null {
  // The message-level origin is durable across gateway restarts and survives a
  // session being continued from another surface. The in-memory hint remains a
  // quick path, but must not be the only way to recover a Telegram target.
  const session = getSession(sessionId);
  const latestTelegramOrigin = [...(session.history || [])]
    .reverse()
    .find((m: any) => m?.role === 'user' && m?.origin?.channel === 'telegram' && Number.isFinite(Number(m?.origin?.chatId)));
  if (latestTelegramOrigin?.origin?.chatId) return Number(latestTelegramOrigin.origin.chatId);
  const hint = getSessionChannelHint(sessionId);
  if (hint?.channel === 'telegram' && Number.isFinite(Number(hint.chatId))) return Number(hint.chatId);
  const match = String(sessionId || '').match(/^telegram_(\d+)/);
  if (match) {
    const id = Number(match[1]);
    if (Number.isFinite(id) && id > 0) return id;
  }
  return null;
}

function buildWebPayload(payload: DeliveryPayload, target: DeliveryTarget, owner: DeliveryOwner = {}, messageId = ''): Record<string, any> {
  const text = String(payload.text || payload.caption || '').trim();
  const imageBase64 = payload.imageBase64 || (payload.imageBuffer ? payload.imageBuffer.toString('base64') : '');
  const mimeType = payload.mimeType || (imageBase64 ? 'image/jpeg' : undefined);
  return {
    type: 'delivery_notification',
    target,
    sessionId: payload.sessionId || '',
    text,
    caption: payload.caption || text,
    source: payload.source || 'delivery',
    attachmentPath: payload.attachmentPath || '',
    fileName: payload.fileName || (payload.attachmentPath ? path.basename(payload.attachmentPath) : ''),
    imageDataUrl: imageBase64 ? `data:${mimeType || 'image/jpeg'};base64,${imageBase64}` : '',
    mimeType,
    batchId: payload.batchId || '',
    batchIndex: Number.isFinite(payload.batchIndex) ? Number(payload.batchIndex) : undefined,
    batchCount: Number.isFinite(payload.batchCount) ? Number(payload.batchCount) : undefined,
    // Id + text of the row already saved to history, so a client paints that
    // same row (and a later refresh merges it) instead of inventing its own.
    ...(messageId && payload.historyText !== undefined ? { messageId, historyText: payload.historyText } : {}),
    // Owner context: a task delivery belongs in that task's Evidence tab, and
    // any other unknown session gets a real name instead of "Delivered update".
    ...(owner.taskId ? { taskId: owner.taskId, taskTitle: owner.taskTitle || '' } : {}),
    ...(owner.sessionTitle ? { sessionTitle: owner.sessionTitle } : {}),
    timestamp: Date.now(),
  };
}

function buildVisionInjectedPayload(payload: DeliveryPayload): Record<string, any> | null {
  const imageBase64 = payload.imageBase64 || (payload.imageBuffer ? payload.imageBuffer.toString('base64') : '');
  if (!imageBase64) return null;
  const mimeType = payload.mimeType || 'image/jpeg';
  const fileName = String(payload.fileName || '').toLowerCase();
  const sourceText = String(payload.source || '').toLowerCase();
  const source = fileName.includes('browser') || sourceText.includes('browser') ? 'browser' : 'desktop';
  return {
    type: 'vision_injected',
    source,
    tool: payload.source || 'delivery_send_screenshot',
    preview: {
      dataUrl: `data:${mimeType};base64,${imageBase64}`,
      mimeType,
    },
    timestamp: Date.now(),
  };
}

function extensionForMimeType(mimeType: string): string {
  const normalized = String(mimeType || '').toLowerCase();
  if (normalized === 'image/png') return '.png';
  if (normalized === 'image/gif') return '.gif';
  if (normalized === 'image/webp') return '.webp';
  return '.jpg';
}

/**
 * Web/mobile delivery notifications used to exist only on the websocket. Store
 * the same visible bubble in session history before broadcasting it so a cold
 * reconnect can hydrate both its text and its file descriptor.
 */
function persistLocalDelivery(payload: DeliveryPayload, sessionId: string, targets: DeliveryTarget[], messageId: string): DeliveryPayload {
  if (!targets.some((target) => target === 'web' || target === 'mobile' || target === 'terminal')) return payload;

  const session = getSession(sessionId);
  let attachmentPath = String(payload.attachmentPath || '').trim();
  const imageBase64 = payload.imageBase64 || (payload.imageBuffer ? payload.imageBuffer.toString('base64') : '');

  // Fresh desktop/browser screenshots do not have a source file. Freeze one
  // durable copy instead of putting a multi-megabyte data URL in session JSON.
  if (!attachmentPath && imageBase64) {
    const extension = extensionForMimeType(payload.mimeType || 'image/jpeg');
    const deliveryDir = path.join(session.workspace, '.prometheus', 'deliveries', sessionId);
    fs.mkdirSync(deliveryDir, { recursive: true });
    attachmentPath = path.join(deliveryDir, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}${extension}`);
    fs.writeFileSync(attachmentPath, Buffer.from(imageBase64, 'base64'));
  }

  const text = String(payload.text || payload.caption || '').trim()
    || (attachmentPath ? `File ready: ${payload.fileName || path.basename(attachmentPath)}` : 'Delivered update');
  const fileName = String(payload.fileName || (attachmentPath ? path.basename(attachmentPath) : '')).trim();
  const localTarget: 'mobile' | 'web' | 'terminal' = targets.includes('mobile')
    ? 'mobile'
    : targets.includes('terminal')
      ? 'terminal'
      : 'web';
  const files = attachmentPath ? [{
    kind: String(payload.mimeType || '').startsWith('image/') ? 'image' : 'file',
    path: attachmentPath,
    name: fileName || path.basename(attachmentPath),
    fileName: fileName || path.basename(attachmentPath),
    mimeType: payload.mimeType,
    deliveryBatchId: payload.batchId,
    deliveryBatchIndex: payload.batchIndex,
  }] : undefined;

  addOrMergeDeliveryMessage(sessionId, {
    messageId,
    messageKind: 'delivery',
    role: 'assistant',
    content: text,
    timestamp: Date.now(),
    channel: localTarget,
    channelLabel: 'delivery',
    source: payload.source || 'delivery',
    files,
    canvasFiles: attachmentPath ? [attachmentPath] : undefined,
    deliveryBatchId: payload.batchId,
    deliveryBatchIndex: payload.batchIndex,
    deliveryBatchCount: payload.batchCount,
  });

  // Publish the saved row's text: a later batch item merges into the first
  // item's row, so its own caption is not what the chat shows.
  const saved = [...session.history].reverse().find((row) => String(row?.messageId || '') === messageId);
  const historyText = typeof saved?.content === 'string' && saved.content.trim() ? saved.content : text;
  return attachmentPath ? { ...payload, attachmentPath, fileName, historyText } : { ...payload, historyText };
}

async function deliverTelegram(payload: DeliveryPayload, deps: DeliveryDeps): Promise<string> {
  const telegram = deps.telegramChannel;
  if (!telegram) throw new Error('channel unavailable');
  const sessionId = String(payload.sessionId || '').trim();
  const text = String(payload.text || payload.caption || '').trim();
  // A batch repeats its caption on every file; Telegram shows them together, so say it once.
  const caption = Number(payload.batchIndex) > 0 ? '' : String(payload.caption || payload.text || '').trim();
  const chatId = sessionId ? resolveTelegramChatId(sessionId) : null;
  if (chatId && typeof telegram.sendMessage === 'function') {
    try {
      const allowedIds: number[] = telegram.getAllowedUserIds?.() || [];
      for (const uid of allowedIds) linkTelegramSession(uid, sessionId);
    } catch {}
  }
  if (payload.imageBuffer || payload.imageBase64) {
    const buf = payload.imageBuffer || Buffer.from(String(payload.imageBase64 || ''), 'base64');
    if (chatId && typeof telegram.sendPhotoToChat === 'function') {
      await telegram.sendPhotoToChat(chatId, buf, caption, payload.fileName || 'image.jpg', payload.mimeType || 'image/jpeg');
      return 'telegram chat';
    }
    const receipt = await telegram.sendPhotoToAllowed(buf, caption);
    if (receipt && (!receipt.total || receipt.sent !== receipt.total)) throw new Error(`image not delivered (${receipt.sent}/${receipt.total} recipients confirmed)`);
    return 'telegram allowed users';
  }
  if (payload.attachmentPath) {
    if (chatId && typeof telegram.sendFileToChat === 'function') {
      await telegram.sendFileToChat(chatId, payload.attachmentPath, caption);
      return 'telegram chat';
    }
    await telegram.sendFileToAllowed(payload.attachmentPath, caption);
    return 'telegram allowed users';
  }
  if (!text) throw new Error('empty message');
  if (typeof telegram.sendRichMessage === 'function') {
    const { sent, total, errors } = await telegram.sendRichMessage(chatId, text);
    if (!total) throw new Error('no available recipients');
    if (sent !== total) throw new Error(`${sent ? 'partial delivery' : 'delivery unconfirmed'} (${sent}/${total} parts confirmed${errors.length ? `: ${errors.join('; ')}` : ''})`);
    return chatId ? 'telegram chat' : 'telegram allowed users';
  }
  if (chatId && typeof telegram.sendMessage === 'function') {
    await telegram.sendMessage(chatId, text);
    return 'telegram chat';
  }
  await telegram.sendToAllowed(text);
  return 'telegram allowed users';
}

/**
 * An explicit target of "mobile" or "all" means "reach the user's phone". The
 * websocket only reaches an app that is open, and the bubble is saved in the
 * sending session, which is often a scheduled job's session that nobody has
 * open. So also send a web push that opens that session. "origin" never
 * pushes, because the user is already in that chat.
 */
async function deliverMobilePush(
  payload: DeliveryPayload,
  sessionId: string,
  deps: DeliveryDeps,
): Promise<{ line: string; error?: string }> {
  if (Number(payload.batchIndex) > 0) return { line: 'mobile push skipped (batch follow-up)' };
  const hasFile = !!(payload.attachmentPath || payload.imageBuffer || payload.imageBase64);
  const text = String(payload.text || payload.caption || '').trim()
    || (hasFile ? `File ready: ${payload.fileName || (payload.attachmentPath ? path.basename(payload.attachmentPath) : 'image')}` : '');
  if (!text) return { line: 'mobile push skipped empty text' };
  const send: DeliveryPushSender = deps.webPush
    || (async (push) => (await import('./notifications/web-push')).sendWebPushToAll(push));
  const results = await send({
    title: 'Prometheus',
    body: text.length > 240 ? `${text.slice(0, 237).trimEnd()}...` : text,
    url: `/?source=pwa#${mobileRouteForSession(sessionId)}`,
    tag: `delivery_${payload.batchId || sessionId}`,
    data: { sessionId, kind: 'delivery' },
  });
  if (!results.length) return { line: 'mobile push skipped (no subscribed devices)' };
  const accepted = results.filter((result) => result?.ok).length;
  if (!accepted) {
    return {
      line: `mobile push failed (0/${results.length} devices)`,
      error: `mobile push: 0/${results.length} devices accepted the notification`,
    };
  }
  return { line: `mobile push (${accepted}/${results.length} devices)` };
}

export async function deliverToTargets(payload: DeliveryPayload, deps: DeliveryDeps = {}): Promise<{ ok: boolean; delivered: string[]; errors: string[] }> {
  const requestedSessionId = String(payload.sessionId || '').trim() || 'default';
  const sessionId = resolveDeliverySessionId(requestedSessionId, deps);
  const task = sessionId === requestedSessionId ? resolveDeliveryTask(sessionId) : null;
  const messageId = `delivery_${payload.batchId || `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`}`;
  const target = normalizeTarget(payload.target);
  const targets = resolveTargets(target, sessionId);
  let localPayload = payload;
  const delivered: string[] = [];
  const errors: string[] = [];
  const hasText = String(payload.text || payload.caption || '').trim().length > 0;
  const textForTextOnlyChannels = String(payload.text || payload.caption || '').trim()
    || (payload.attachmentPath ? `File ready: ${payload.attachmentPath}` : '')
    || (payload.imageBuffer || payload.imageBase64 ? 'Screenshot/image delivered in Prometheus.' : '');

  try {
    localPayload = persistLocalDelivery({ ...payload, sessionId }, sessionId, targets, messageId);
  } catch (err: any) {
    errors.push(`history: ${err?.message || err}`);
  }

  const owner: DeliveryOwner = task
    ? { taskId: task.id, taskTitle: String(task.title || '').slice(0, 200) }
    : { sessionTitle: deliverySessionTitle(sessionId) };

  for (const t of targets) {
    try {
      if (t === 'telegram') {
        delivered.push(await deliverTelegram({ ...payload, sessionId }, deps));
      } else if (t === 'discord') {
        if (textForTextOnlyChannels) await sendDiscordNotification(textForTextOnlyChannels);
        delivered.push('discord text');
      } else if (t === 'whatsapp') {
        if (textForTextOnlyChannels) await sendWhatsAppNotification(textForTextOnlyChannels);
        delivered.push('whatsapp text');
      } else if (t === 'web' || t === 'mobile' || t === 'terminal') {
        const event = buildWebPayload({ ...localPayload, sessionId, text: hasText ? localPayload.text : textForTextOnlyChannels }, t, owner, messageId);
        (deps.broadcastWS || broadcastWS)(event);
        const visionEvent = buildVisionInjectedPayload({ ...localPayload, sessionId });
        if (visionEvent) (deps.broadcastWS || broadcastWS)({ ...visionEvent, target: t, sessionId });
        delivered.push(`${t} websocket`);
      }
    } catch (err: any) {
      errors.push(`${t}: ${err?.message || err}`);
    }
  }

  if (target === 'mobile' || target === 'all') {
    try {
      const push = await deliverMobilePush(payload, sessionId, deps);
      delivered.push(push.line);
      if (push.error) errors.push(push.error);
    } catch (err: any) {
      errors.push(`mobile push: ${err?.message || err}`);
    }
  }

  if (task) {
    // Best-effort: evidence bookkeeping must never fail the delivery itself.
    try {
      const fileName = String(localPayload.fileName || payload.fileName || (localPayload.attachmentPath ? path.basename(localPayload.attachmentPath) : '')).trim();
      recordTaskDeliveryEvidence(task, {
        messageId,
        text: String(payload.text || payload.caption || '').trim(),
        files: fileName ? [fileName] : [],
        channels: delivered.map(deliveryChannelLabel),
        errors,
        batchId: payload.batchId,
        batchCount: payload.batchCount,
      });
      (deps.broadcastWS || broadcastWS)({ type: 'task_panel_update', taskId: task.id, reason: 'delivery' });
    } catch (err: any) {
      console.warn(`[delivery] could not record task evidence for ${task.id}: ${err?.message || err}`);
    }
  }

  return { ok: delivered.length > 0 && errors.length === 0, delivered, errors };
}

function deliveryChannelLabel(line: string): string {
  const value = String(line || '').trim();
  if (/^(web|mobile|terminal) websocket$/.test(value)) return value.startsWith('terminal') ? 'Terminal' : 'Prometheus app';
  if (value.startsWith('telegram')) return 'Telegram';
  if (value.startsWith('discord')) return 'Discord';
  if (value.startsWith('whatsapp')) return 'WhatsApp';
  if (value.startsWith('mobile push')) return value.replace(/^mobile push/, 'Phone push');
  return value;
}

export function readAttachmentBuffer(filePath: string, workspacePath: string): { buffer: Buffer; absPath: string; fileName: string; mimeType: string } {
  const raw = String(filePath || '').trim();
  if (!raw) throw new Error('attachmentPath is required');
  const absPath = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspacePath, raw);
  if (!fs.existsSync(absPath)) throw new Error(`Attachment not found: ${raw}`);
  const ext = path.extname(absPath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png'
    : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : ext === '.gif' ? 'image/gif'
        : ext === '.webp' ? 'image/webp'
          : 'application/octet-stream';
  return { buffer: fs.readFileSync(absPath), absPath, fileName: path.basename(absPath), mimeType };
}
