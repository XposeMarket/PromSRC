/** Fit a video under Telegram's 50 MB bot upload limit. */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { resolveRuntimeBinary } from '../../runtime/dependencies';

const execFileAsync = promisify(execFile);

export const TELEGRAM_UPLOAD_LIMIT_BYTES = 49_000_000;
const MIN_VIDEO_KBPS = 150;
const ENCODE_TIMEOUT_MS = 30 * 60_000;

export interface TelegramVideo {
  filePath: string;
  width: number;
  height: number;
  duration: number;
  cleanup: () => void;
}

export function telegramUploadTooLarge(fileName: string, bytes: number): Error {
  return new Error(`${fileName} is ${Math.round(bytes / 1_000_000)} MB and Telegram bots can send at most 50 MB`);
}

async function probe(filePath: string): Promise<{ width: number; height: number; duration: number }> {
  const { stdout } = await execFileAsync(resolveRuntimeBinary('ffprobe', { allowPathFallback: true }), [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'format=duration:stream=width,height:stream_tags=rotate:stream_side_data=rotation',
    '-of', 'json', filePath,
  ], { windowsHide: true, timeout: 45_000 });
  const parsed = JSON.parse(String(stdout || '{}'));
  const stream = parsed?.streams?.[0] || {};
  const rotation = Number(stream.tags?.rotate ?? stream.side_data_list?.find((entry: any) => entry?.rotation !== undefined)?.rotation) || 0;
  const [width, height] = [Number(stream.width) || 0, Number(stream.height) || 0];
  return {
    ...(Math.abs(rotation) % 180 === 90 ? { width: height, height: width } : { width, height }),
    duration: Number(parsed?.format?.duration) || 0,
  };
}

/** Pick a bitrate for the size and the largest short side that still looks clean at it. */
export function planTelegramVideo(duration: number, limitBytes: number): { videoKbps: number; audioKbps: number; shortSide: number } | null {
  if (!(duration > 0)) return null;
  const totalKbps = (limitBytes * 0.92 * 8) / duration / 1000;
  const audioKbps = totalKbps < 600 ? 64 : 96;
  const videoKbps = Math.floor(Math.min(totalKbps - audioKbps, 6000));
  if (videoKbps < MIN_VIDEO_KBPS) return null;
  return { videoKbps, audioKbps, shortSide: videoKbps >= 1800 ? 1080 : videoKbps >= 700 ? 720 : videoKbps >= 350 ? 480 : 360 };
}

/** The original when it fits, otherwise a compressed temporary copy. Always call cleanup(). */
export async function prepareTelegramVideo(filePath: string, limitBytes = TELEGRAM_UPLOAD_LIMIT_BYTES): Promise<TelegramVideo> {
  const { size } = fs.statSync(filePath);
  if (size <= limitBytes) {
    // Size and length are only display hints here, so a failed probe is fine.
    const info = await probe(filePath).catch(() => ({ width: 0, height: 0, duration: 0 }));
    return { filePath, ...info, cleanup: () => {} };
  }

  const tooLarge = telegramUploadTooLarge(path.basename(filePath), size);
  const plan = planTelegramVideo((await probe(filePath)).duration, limitBytes);
  if (!plan) throw new Error(`${tooLarge.message}, and it is too long to compress to that size`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-telegram-video-'));
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder */ } };
  try {
    const output = path.join(dir, `${path.parse(filePath).name}.mp4`);
    const side = plan.shortSide;
    await execFileAsync(resolveRuntimeBinary('ffmpeg', { allowPathFallback: true }), [
      '-y', '-v', 'error', '-i', filePath, '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', `scale=w='if(gt(iw,ih),-2,trunc(min(${side},iw)/2)*2)':h='if(gt(iw,ih),trunc(min(${side},ih)/2)*2,-2)'`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-b:v', `${plan.videoKbps}k`, '-maxrate', `${Math.round(plan.videoKbps * 1.4)}k`, '-bufsize', `${plan.videoKbps * 2}k`,
      '-c:a', 'aac', '-b:a', `${plan.audioKbps}k`, '-ac', '2', '-movflags', '+faststart', output,
    ], { windowsHide: true, timeout: ENCODE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
    const bytes = fs.statSync(output).size;
    if (bytes > limitBytes) throw telegramUploadTooLarge(path.basename(filePath), bytes);
    return { filePath: output, ...(await probe(output)), cleanup };
  } catch (error: any) {
    cleanup();
    if (/at most 50 MB/.test(String(error?.message))) throw error;
    throw new Error(`${tooLarge.message}, and compressing it failed`);
  }
}
