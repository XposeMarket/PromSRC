import * as fs from 'fs';
import * as path from 'path';
import { getConfig } from '../../config/config';
import { normalizeVisionImageBuffer, VISION_TARGET_MAX_BYTES } from './vision-image-normalize';
import { isVideoAttachment, openVideoAttachments, VIDEO_GUIDANCE, type OpenedVideo } from './video-attachment';

// Document parsers are heavy (xlsx alone builds ~100ms of codepage tables) and are
// only needed when an attachment of that type is read. Loading them at module
// import put ~0.4s on every gateway boot via the chat router.
let mammothModule: any = null;
let pdfParseModule: any = null;
let xlsxModule: any = null;
const loadMammoth = (): any => (mammothModule ??= require('mammoth'));
const loadPdfParse = (): any => (pdfParseModule ??= require('pdf-parse'));
const loadXlsx = (): any => (xlsxModule ??= require('xlsx'));

export type RuntimeVisionAttachment = {
  base64: string;
  mimeType: string;
  name: string;
};

type AttachmentPreview = {
  kind?: string;
  name?: string;
  ext?: string;
  mimeType?: string;
  workspacePath?: string;
  path?: string;
  filePath?: string;
  dataUrl?: string;
  size?: number;
  bytes?: number;
  [key: string]: any;
};

export type AttachmentRuntimeContext = {
  block: string;
  /** Images first, then the sheets of any opened video. */
  visionAttachments: RuntimeVisionAttachment[];
  /** The entries of visionAttachments that came from videos. */
  videoSheets: RuntimeVisionAttachment[];
  attachmentCount: number;
};

type AttachmentContextOptions = {
  maxAttachments?: number;
  maxTotalPreviewChars?: number;
  maxPreviewCharsPerFile?: number;
  maxVisionImages?: number;
  maxVisionBytesPerImage?: number;
  /**
   * Sample attached videos into videoSheets. Only for callers that send visionAttachments
   * with this same message; team chat and task recovery do not reliably do that.
   */
  openVideos?: boolean;
  /** False when the model on this turn cannot view images. */
  acceptsImages?: boolean;
  signal?: AbortSignal;
  /** The chat's own folder, where Telegram saves uploads for a chat linked to a project. */
  chatWorkspace?: string;
};

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.js', '.jsx', '.ts', '.tsx',
  '.css', '.scss', '.html', '.htm', '.xml', '.yml', '.yaml', '.toml', '.ini', '.env', '.log',
  '.py', '.ps1', '.sh', '.bat', '.sql', '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.go',
  '.rs', '.rb', '.php', '.swift', '.kt',
]);

function truncateText(value: string, maxChars: number): { text: string; truncated: boolean } {
  const text = String(value || '');
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, Math.max(0, maxChars)).trimEnd(), truncated: true };
}

function normalizeMimeType(filePath: string, explicit?: string): string {
  const value = String(explicit || '').trim();
  if (value) return value;
  switch (path.extname(filePath).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    case '.svg':
      return 'image/svg+xml';
    case '.pdf':
      return 'application/pdf';
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case '.xls':
      return 'application/vnd.ms-excel';
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    default:
      return 'application/octet-stream';
  }
}

function formatBytes(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 'unknown size';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function resolveAttachmentPath(rawPath: string, workspaceRoot = getConfig().getWorkspacePath()): { absPath: string; relPath: string } | null {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return null;
  const absPath = path.resolve(path.isAbsolute(trimmed) ? trimmed : path.join(workspaceRoot, trimmed));
  const relPath = path.relative(workspaceRoot, absPath).replace(/\\/g, '/');
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) return null;
  return { absPath, relPath };
}

function parseDataUrl(dataUrl: string): { mimeType: string; base64: string } | null {
  const match = String(dataUrl || '').trim().match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  return { mimeType: match[1] || 'application/octet-stream', base64: match[2] || '' };
}

function isImageAttachment(mimeType: string, ext: string): boolean {
  return mimeType.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.svg'].includes(ext);
}

function isTextLike(mimeType: string, ext: string): boolean {
  return mimeType.startsWith('text/') || TEXT_EXTENSIONS.has(ext);
}

async function extractTextPreview(absPath: string, mimeType: string, ext: string, maxChars: number): Promise<string> {
  if (isTextLike(mimeType, ext)) {
    const raw = await fs.promises.readFile(absPath, 'utf-8');
    const preview = truncateText(raw, maxChars);
    return `${preview.text}${preview.truncated ? '\n...[truncated]' : ''}`;
  }

  if (ext === '.pdf' || mimeType === 'application/pdf') {
    const parsed = await loadPdfParse()(await fs.promises.readFile(absPath), { max: 8 });
    const preview = truncateText(String(parsed?.text || '').replace(/\n{3,}/g, '\n\n').trim(), maxChars);
    return `${preview.text}${preview.truncated ? '\n...[truncated]' : ''}`;
  }

  if (ext === '.docx') {
    const result = await loadMammoth().extractRawText({ path: absPath });
    const preview = truncateText(String(result?.value || '').replace(/\n{3,}/g, '\n\n').trim(), maxChars);
    return `${preview.text}${preview.truncated ? '\n...[truncated]' : ''}`;
  }

  if (ext === '.xlsx' || ext === '.xls') {
    const XLSX = loadXlsx();
    const workbook = XLSX.readFile(absPath, { cellDates: true });
    const sheetNames = Array.isArray(workbook?.SheetNames) ? workbook.SheetNames.slice(0, 3) : [];
    const parts: string[] = [];
    for (const sheetName of sheetNames) {
      const sheet = workbook.Sheets?.[sheetName];
      if (!sheet) continue;
      const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
      const rows = String(csv || '').split(/\r?\n/).slice(0, 25).join('\n');
      parts.push(`[Sheet: ${sheetName}]\n${rows}`);
    }
    const preview = truncateText(parts.join('\n\n'), maxChars);
    return `${preview.text}${preview.truncated ? '\n...[truncated]' : ''}`;
  }

  return '';
}

// Raw inputs above this are refused outright (decode cost); everything below is
// downscaled/re-encoded to fit provider limits before it is attached.
export const MAX_RAW_VISION_INPUT_BYTES = 40 * 1024 * 1024;

/**
 * Resize/re-encode raw image attachments (inline base64 from mobile/desktop,
 * steer images) to provider limits. Phone screenshots can be 10+ MB PNGs;
 * sending them raw makes Anthropic reject the whole request with a 400.
 */
export async function normalizeRuntimeVisionAttachments<T extends { base64: string; mimeType: string }>(items: T[]): Promise<T[]> {
  const out: T[] = [];
  for (const item of Array.isArray(items) ? items : []) {
    const raw = String(item?.base64 || '').trim().replace(/^data:[^;]+;base64,/, '');
    if (!raw) continue;
    try {
      const buffer = Buffer.from(raw, 'base64');
      if (buffer.length > MAX_RAW_VISION_INPUT_BYTES) continue;
      const normalized = await normalizeVisionImageBuffer(buffer, String(item.mimeType || 'image/png'));
      out.push({ ...item, base64: normalized.base64, mimeType: normalized.mimeType });
    } catch {
      out.push({ ...item, base64: raw });
    }
  }
  return out;
}

async function normalizeForVision(
  buffer: Buffer,
  mimeType: string,
  name: string,
  maxVisionBytesPerImage: number,
): Promise<RuntimeVisionAttachment | null> {
  try {
    const normalized = await normalizeVisionImageBuffer(buffer, mimeType, { maxBytes: Math.min(maxVisionBytesPerImage, VISION_TARGET_MAX_BYTES) });
    const bytes = Math.floor((normalized.base64.length * 3) / 4);
    if (bytes > maxVisionBytesPerImage) return null;
    return { base64: normalized.base64, mimeType: normalized.mimeType, name };
  } catch {
    return null;
  }
}

async function createVisionAttachmentFromDataUrl(
  preview: AttachmentPreview,
  mimeType: string,
  maxVisionBytesPerImage: number,
): Promise<RuntimeVisionAttachment | null> {
  const parsed = parseDataUrl(String(preview.dataUrl || ''));
  if (!parsed || !parsed.mimeType.startsWith('image/')) return null;
  const estimatedBytes = Math.floor((parsed.base64.length * 3) / 4);
  if (estimatedBytes > MAX_RAW_VISION_INPUT_BYTES) return null;
  const name = String(preview.name || 'attached-image').trim() || 'attached-image';
  return normalizeForVision(Buffer.from(parsed.base64, 'base64'), parsed.mimeType || mimeType, name, maxVisionBytesPerImage);
}

async function createVisionAttachmentFromFile(
  absPath: string,
  name: string,
  mimeType: string,
  maxVisionBytesPerImage: number,
): Promise<RuntimeVisionAttachment | null> {
  const stat = await fs.promises.stat(absPath);
  if (!stat.isFile() || stat.size > MAX_RAW_VISION_INPUT_BYTES) return null;
  return normalizeForVision(await fs.promises.readFile(absPath), mimeType, name, maxVisionBytesPerImage);
}

function describeAttachment(preview: AttachmentPreview, index: number) {
  const rawPath = String(preview.workspacePath || preview.path || preview.filePath || '').trim();
  const resolved = resolveAttachmentPath(rawPath);
  const name = String(preview.name || (resolved ? path.basename(resolved.absPath) : `attachment-${index + 1}`)).trim();
  return { rawPath, resolved, name };
}

export function videoPreviews(rawPreviews: unknown): AttachmentPreview[] {
  return (Array.isArray(rawPreviews) ? rawPreviews : [])
    .filter((item, index) => item && typeof item === 'object' && isVideoAttachment({ kind: item.kind, mimeType: item.mimeType, name: describeAttachment(item, index).name }));
}

/** The real file behind an attachment, or null when it is missing or links to somewhere outside the workspace. */
async function locateVideo(rawPath: string, chatWorkspace?: string): Promise<{ absPath: string; size: number } | null> {
  for (const root of [getConfig().getWorkspacePath(), chatWorkspace]) {
    const resolved = root ? resolveAttachmentPath(rawPath, root) : null;
    if (!resolved) continue;
    try {
      const absPath = await fs.promises.realpath(resolved.absPath);
      if (!resolveAttachmentPath(absPath, await fs.promises.realpath(root!))) continue;
      const stat = await fs.promises.stat(absPath);
      if (stat.isFile()) return { absPath, size: stat.size };
    } catch { /* Missing or invalid here; the caller reports it as not opened. */ }
  }
  return null;
}

type OpenedVideoPreview = OpenedVideo & { name: string; rawPath: string; size?: number };

/** Opens every attached video. Keyed by its position in `previews`; a video that is not on disk gets a note. */
async function openVideoPreviews(previews: AttachmentPreview[], options: AttachmentContextOptions): Promise<Map<number, OpenedVideoPreview>> {
  const videos = previews.flatMap((preview, index) => {
    const { rawPath, name } = describeAttachment(preview, index);
    return isVideoAttachment({ kind: preview.kind, mimeType: preview.mimeType, name }) ? [{ index, rawPath, name: name.replace(/\s+/g, ' ').slice(0, 160) }] : [];
  });
  const files = await Promise.all(videos.map((video) => locateVideo(video.rawPath, options.chatWorkspace)));
  const opened = await openVideoAttachments(files.flatMap((file, position) => (file ? [{ name: videos[position].name, absPath: file.absPath }] : [])), options);
  return new Map(videos.map(({ index, ...video }, position) => {
    const file = files[position];
    const result = file ? opened.shift()! : { lines: ['Frames: none, the file is not available. You have not seen this video.'], sheets: [] };
    return [index, { ...video, size: file?.size, ...result }];
  }));
}

/**
 * Videos of a normal chat turn. Its images are already inlined by the client and its
 * file paths are already in the message, so only the videos need anything added.
 */
export async function buildVideoAttachmentContext(
  rawPreviews: unknown,
  options: AttachmentContextOptions = {},
): Promise<{ block: string; sheets: RuntimeVisionAttachment[] }> {
  const previews = (Array.isArray(rawPreviews) ? rawPreviews : []).filter((value) => value && typeof value === 'object').slice(0, 8);
  const videos = await openVideoPreviews(previews, options);
  if (!videos.size) return { block: '', sheets: [] };
  const lines = ['[ATTACHED VIDEO]', VIDEO_GUIDANCE];
  for (const video of videos.values()) {
    lines.push('', `- ${video.name}`, ...[`Path: ${video.rawPath || 'unknown'}`, `Size: ${formatBytes(video.size)}`, ...video.lines].map((line) => `   ${line}`));
  }
  return { block: lines.join('\n'), sheets: [...videos.values()].flatMap((video) => video.sheets) };
}

export async function buildAttachmentRuntimeContext(
  rawPreviews: unknown,
  options: AttachmentContextOptions = {},
): Promise<AttachmentRuntimeContext> {
  const previews = (Array.isArray(rawPreviews) ? rawPreviews : [])
    .filter((value) => value && typeof value === 'object')
    .slice(0, Math.max(1, Math.floor(Number(options.maxAttachments) || 8))) as AttachmentPreview[];

  if (!previews.length) return { block: '', visionAttachments: [], videoSheets: [], attachmentCount: 0 };
  const videos: Map<number, OpenedVideoPreview> = options.openVideos ? await openVideoPreviews(previews, options) : new Map();

  const maxTotalPreviewChars = Math.max(1000, Math.floor(Number(options.maxTotalPreviewChars) || 12000));
  const maxPreviewCharsPerFile = Math.max(500, Math.floor(Number(options.maxPreviewCharsPerFile) || 5000));
  const maxVisionImages = Math.max(0, Math.floor(Number(options.maxVisionImages) || 3));
  const maxVisionBytesPerImage = Math.max(128 * 1024, Math.floor(Number(options.maxVisionBytesPerImage) || 4 * 1024 * 1024));

  const lines: string[] = [
    `[ATTACHMENTS AVAILABLE]`,
    `The user attached ${previews.length} file(s). Use the extracted previews below when enough; use the exact paths with tools for full inspection. For images, vision inputs may be attached to this turn when size allows; otherwise call analyze_image with the path. Do not claim you inspected full contents unless a preview or tool result supports it.`,
    ...(videos.size ? [VIDEO_GUIDANCE] : []),
  ];
  const visionAttachments: RuntimeVisionAttachment[] = [];
  let remainingPreviewChars = maxTotalPreviewChars;

  for (let index = 0; index < previews.length; index += 1) {
    const preview = previews[index];
    const { rawPath, resolved, name } = describeAttachment(preview, index);
    const ext = String(preview.ext || path.extname(name) || (resolved ? path.extname(resolved.absPath) : '')).toLowerCase();
    const mimeType = normalizeMimeType(resolved?.absPath || name, preview.mimeType);
    const kind = String(preview.kind || (isImageAttachment(mimeType, ext) ? 'image' : 'file')).trim() || 'file';
    let stat: fs.Stats | null = null;
    if (resolved) {
      try {
        stat = await fs.promises.stat(resolved.absPath);
      } catch {
        stat = null;
      }
    }

    lines.push('');
    lines.push(`${index + 1}. ${name}`);
    lines.push(`   Kind: ${kind}; MIME: ${mimeType}; Size: ${formatBytes(preview.size ?? preview.bytes ?? stat?.size)}`);
    if (resolved) {
      lines.push(`   Workspace path: ${resolved.relPath}`);
    } else if (rawPath) {
      lines.push(`   Path note: ${rawPath} could not be resolved inside the workspace.`);
    }

    const video = videos.get(index);
    if (video) {
      lines.push(...video.lines.map((line) => `   ${line}`));
      continue;
    }

    if (isImageAttachment(mimeType, ext)) {
      let addedVision = false;
      if (visionAttachments.length < maxVisionImages) {
        const fromDataUrl = await createVisionAttachmentFromDataUrl(preview, mimeType, maxVisionBytesPerImage);
        if (fromDataUrl) {
          visionAttachments.push(fromDataUrl);
          addedVision = true;
        } else if (resolved && stat?.isFile()) {
          const fromFile = await createVisionAttachmentFromFile(resolved.absPath, name, mimeType, maxVisionBytesPerImage);
          if (fromFile) {
            visionAttachments.push(fromFile);
            addedVision = true;
          }
        }
      }
      lines.push(addedVision
        ? `   Visual preview: attached to the model as an image for this turn.`
        : `   Visual preview: not embedded because of size/count limits; use analyze_image with the workspace path.`);
      continue;
    }

    if (!resolved || !stat?.isFile()) {
      lines.push(`   Preview: file is not available for server-side extraction.`);
      continue;
    }

    if (remainingPreviewChars <= 0) {
      lines.push(`   Preview: omitted because the attachment preview budget was reached.`);
      continue;
    }

    try {
      const maxForThisFile = Math.min(maxPreviewCharsPerFile, remainingPreviewChars);
      const extracted = await extractTextPreview(resolved.absPath, mimeType, ext, maxForThisFile);
      if (extracted.trim()) {
        const bounded = truncateText(extracted, maxForThisFile);
        remainingPreviewChars -= bounded.text.length;
        lines.push(`   Extracted preview:\n${bounded.text.split(/\r?\n/).map((line) => `   ${line}`).join('\n')}${bounded.truncated ? '\n   ...[truncated]' : ''}`);
      } else {
        lines.push(`   Preview: no extractable text preview available; use file tools if detailed inspection is needed.`);
      }
    } catch (err: any) {
      lines.push(`   Preview: extraction failed (${String(err?.message || err).slice(0, 220)}). Use file tools if needed.`);
    }
  }

  const videoSheets = [...videos.values()].flatMap((video) => video.sheets);
  return {
    block: lines.join('\n').trim(),
    visionAttachments: [...visionAttachments, ...videoSheets],
    videoSheets,
    attachmentCount: previews.length,
  };
}

export function appendAttachmentContextToMessage(message: string, contextBlock: string): string {
  const base = String(message || '').trim();
  const block = String(contextBlock || '').trim();
  if (!block) return base;
  return `${base}\n\n${block}`;
}
