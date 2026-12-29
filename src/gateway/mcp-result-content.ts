/** Turns the content blocks of an MCP tool result into text for the model, plus pictures it can look at. */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const KEPT_FILES = 300;
const OURS = /^\d{4}-\d\d-\d\dT[\d-]+Z-[a-f0-9]{8}\.(png|jpg|gif|webp)$/;

export interface McpResultContent {
  text: string;
  /** Same shape as computer_screen, so the chat shows the pictures to the model and to the user. */
  data?: { observation_mode: 'direct'; visual_inputs: Array<{ path: string; rel_path: string; source_name: string; artifactKind: 'analyzed_image' }> };
}

/** Goes by the bytes: a wrong media type, or bytes that are no picture, make the provider reject the whole request. */
function imageExtension(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (/^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))) return 'gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

const base64Bytes = (value: string): number => Math.floor(value.length * 3 / 4);
const omitted = (kind: string, mime: unknown, base64: string, why: string): string =>
  `[${kind}${mime ? ` ${String(mime).slice(0, 80)}` : ''}, ${Math.max(1, Math.round(base64Bytes(base64) / 1024))} KB: ${why}]`;

async function saveImage(bytes: Buffer, extension: string, workspacePath: string): Promise<string> {
  const dir = path.join(workspacePath, 'temp', 'mcp-images');
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}.${extension}`);
  await fs.promises.writeFile(file, bytes, { flag: 'wx' });
  return file;
}

async function pruneImages(workspacePath: string): Promise<void> {
  const dir = path.join(workspacePath, 'temp', 'mcp-images');
  const old = (await fs.promises.readdir(dir)).filter((item) => OURS.test(item)).sort().slice(0, -KEPT_FILES);
  await Promise.all(old.map((item) => fs.promises.rm(path.join(dir, item), { force: true })));
}

export async function renderMcpResultContent(content: unknown, workspacePath: string): Promise<McpResultContent> {
  const parts: string[] = [];
  const pictures: NonNullable<McpResultContent['data']>['visual_inputs'] = [];

  const addImage = async (base64: string, mime: unknown): Promise<void> => {
    if (pictures.length >= MAX_IMAGES) { parts.push(omitted('image', mime, base64, `not shown, only the first ${MAX_IMAGES} are`)); return; }
    if (base64Bytes(base64) > MAX_IMAGE_BYTES) { parts.push(omitted('image', mime, base64, 'not shown, too large')); return; }
    const bytes = Buffer.from(base64, 'base64');
    const extension = imageExtension(bytes);
    if (!extension) { parts.push(omitted('image', mime, base64, 'not shown, not a PNG, JPEG, GIF or WebP picture')); return; }
    try {
      const file = await saveImage(bytes, extension, workspacePath);
      const relative = path.relative(workspacePath, file).replace(/\\/g, '/');
      pictures.push({ path: file, rel_path: relative, source_name: path.basename(file), artifactKind: 'analyzed_image' });
      parts.push(`[image ${pictures.length}: ${relative}]`);
    } catch (error: any) {
      parts.push(omitted('image', mime, base64, `not shown, could not be saved (${String(error?.code || error?.message || error).slice(0, 80)})`));
    }
  };

  for (const block of Array.isArray(content) ? content as any[] : []) {
    if (!block || typeof block !== 'object') continue;
    const resource = block.type === 'resource' && block.resource && typeof block.resource === 'object' ? block.resource : null;
    if (block.type === 'image' && typeof block.data === 'string') await addImage(block.data, block.mimeType);
    else if (block.type === 'audio' && typeof block.data === 'string') parts.push(omitted('audio', block.mimeType, block.data, 'not playable here'));
    else if (resource && typeof resource.text === 'string') parts.push(resource.text);
    else if (resource && typeof resource.blob === 'string') {
      if (/^image\//i.test(String(resource.mimeType || ''))) await addImage(resource.blob, resource.mimeType);
      else parts.push(omitted(`file ${String(resource.uri || '').slice(0, 300)}`, resource.mimeType, resource.blob, 'binary content left out'));
    } else if (block.type === 'resource_link' && block.uri) {
      parts.push(`[${String(block.title || block.name || 'resource')}: ${String(block.uri)}]${block.description ? ` ${String(block.description)}` : ''}`);
    } else parts.push(String(block.text || block.data || ''));
  }
  if (pictures.length) await pruneImages(workspacePath).catch(() => {});
  return {
    text: parts.join('\n').trim(),
    ...(pictures.length ? { data: { observation_mode: 'direct' as const, visual_inputs: pictures } } : {}),
  };
}
