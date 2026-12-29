/** File uploads shared by the main Telegram bot and the persona bots. */
import fs from 'fs';
import path from 'path';
import { formatTelegramAiTextFromMarkdown, telegramHtmlToPlain, type TelegramEmbed } from './telegram-format';
import { prepareTelegramVideo, telegramUploadTooLarge, TELEGRAM_UPLOAD_LIMIT_BYTES } from './telegram-video';

export const TELEGRAM_PARSE_ERROR_RE = /parse (?:entities|text)|unsupported (?:start|end) tag|entity end|can't find end/i;

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
};
const METHODS = { photo: 'sendPhoto', video: 'sendVideo', document: 'sendDocument' };

export interface TelegramUploader {
  apiBase: string;
  sendText: (chatId: number, text: string, messageThreadId?: number) => Promise<{ sent: number; total: number }>;
}

/** Upload one file to one chat. Captions are Markdown or Telegram HTML; long ones go out as a message first. */
export async function uploadToTelegram(
  bot: TelegramUploader,
  chatId: number,
  kind: keyof typeof METHODS,
  file: { data: Buffer; fileName: string; mimeType: string },
  caption: string,
  fields: Record<string, string> = {},
): Promise<void> {
  let html = formatTelegramAiTextFromMarkdown(caption);
  let captionError = '';
  if (telegramHtmlToPlain(html).length > 1024) {
    const { sent, total } = await bot.sendText(chatId, caption, Number(fields.message_thread_id) || undefined);
    if (sent !== total) captionError = `the file was sent, but only ${sent}/${total} parts of its text were`;
    html = '';
  }
  const post = async (as: keyof typeof METHODS, text: string, parseMode?: 'HTML') => {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    if (text) form.append('caption', text);
    if (text && parseMode) form.append('parse_mode', parseMode);
    form.append(as, new Blob([file.data], { type: file.mimeType }), file.fileName);
    const resp = await fetch(`${bot.apiBase}/${METHODS[as]}`, { method: 'POST', body: form });
    const data: any = await resp.json();
    return data.ok ? '' : String(data.description || `Telegram ${METHODS[as]} failed`);
  };
  // Only an explicit rejection is retried: a lost reply may already have delivered the file.
  let error = await post(kind, html, 'HTML');
  if (error && html && TELEGRAM_PARSE_ERROR_RE.test(error)) error = await post(kind, telegramHtmlToPlain(html));
  if (error && kind !== 'document') {
    console.warn(`[Telegram] ${kind} upload failed for ${file.fileName}; retrying as document: ${error}`);
    error = await post('document', telegramHtmlToPlain(html));
  }
  if (error || captionError) throw new Error(error || captionError);
}

/** Send a file to every recipient. Oversized videos are compressed once. Throws unless all of them got it. */
export async function sendTelegramFile(
  bot: TelegramUploader,
  recipients: number[],
  filePath: string,
  caption: string,
  options: { forceDocument?: boolean; messageThreadId?: number } = {},
): Promise<void> {
  const resolved = path.resolve(String(filePath || ''));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error(`File not found: ${filePath}`);
  const ext = path.extname(resolved).toLowerCase();
  const kind = IMAGE_MIME[ext] ? 'photo' : VIDEO_MIME[ext] && options.forceDocument !== true ? 'video' : 'document';
  const video = kind === 'video' ? await prepareTelegramVideo(resolved) : null;
  try {
    const source = video?.filePath || resolved;
    const { size } = fs.statSync(source);
    if (size > TELEGRAM_UPLOAD_LIMIT_BYTES) throw telegramUploadTooLarge(path.basename(resolved), size);
    const file = {
      data: fs.readFileSync(source),
      fileName: path.basename(source),
      mimeType: source === resolved ? IMAGE_MIME[ext] || VIDEO_MIME[ext] || 'application/octet-stream' : 'video/mp4',
    };
    const fields: Record<string, string> = {};
    if (options.messageThreadId) fields.message_thread_id = String(options.messageThreadId);
    if (video) {
      fields.supports_streaming = 'true';
      if (video.width && video.height) Object.assign(fields, { width: String(video.width), height: String(video.height) });
      if (video.duration) fields.duration = String(Math.round(video.duration));
    }
    const errors: string[] = [];
    for (const recipient of recipients) {
      try {
        await uploadToTelegram(bot, recipient, kind, file, caption, fields);
      } catch (err: any) {
        errors.push(String(err?.message || err));
      }
    }
    if (errors.length) throw new Error(errors.join('; '));
  } finally {
    video?.cleanup();
  }
}

/** Upload one file a reply embeds; on failure say so in the chat and return the reason. */
export async function sendTelegramEmbed(
  bot: TelegramUploader,
  recipients: number[],
  embed: TelegramEmbed,
  messageThreadId?: number,
): Promise<string> {
  const name = path.basename(embed.absPath);
  try {
    await sendTelegramFile(bot, recipients, embed.absPath, embed.caption, { messageThreadId });
    return '';
  } catch (err: any) {
    const reason = String(err?.message || err);
    console.error(`[Telegram] Embedded file ${name} not fully delivered: ${reason}`);
    for (const recipient of recipients) {
      await bot.sendText(recipient, `⚠️ \`${name}\` was not fully delivered here: ${reason}. Open it in Prometheus.`, messageThreadId).catch(() => {});
    }
    return `${name}: ${reason}`;
  }
}
