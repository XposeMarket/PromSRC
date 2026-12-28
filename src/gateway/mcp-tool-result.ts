/**
 * Turns MCP content blocks into a Prometheus tool result.
 *
 * Text stays text. Pictures are saved like analyze_image previews and carried as
 * file references, so base64 never enters the model's text, history or logs.
 * handle-chat attaches them for the next model step (appendMcpPictures).
 */
import { loadSharp } from '../image-generation/sharp-loader';
import { saveAnalysisVisual } from '../tools/media-analysis-visuals';
import { MAX_RAW_VISION_INPUT_BYTES } from './chat/attachment-context';
import { normalizeVisionImageBuffer, type NormalizedVisionImage } from './chat/vision-image-normalize';
import { buildPreviewObservationMessage, mediaPreviewPayload } from './media-analysis-preview';
import type { MCPToolResult } from './mcp-manager';
import type { ToolResult } from './tool-builder';
import fs from 'fs/promises';

const MAX_PICTURES = 12;
const MAX_PIXELS = 100_000_000;
const PASSTHROUGH: Record<string, [extension: string, mimeType: string]> = {
  png: ['.png', 'image/png'], jpeg: ['.jpg', 'image/jpeg'], webp: ['.webp', 'image/webp'], gif: ['.gif', 'image/gif'],
};

type McpPicture = { path: string; rel_path: string; mimeType: string; title: string };

/** A class, so data parsed from some external API can never pass as saved pictures and name a local file. */
class McpPictures {
  constructor(readonly pictures: McpPicture[]) {}
}

const picturesOf = (result: { data?: unknown } | null | undefined): McpPicture[] =>
  result?.data instanceof McpPictures ? result.data.pictures : [];

/** Server-supplied names and addresses. A data: address carries the file itself, so keep only its type. */
const label = (value: unknown): string => String(value || '').replace(/data:([^,\s]*),\S*/gi, 'data:$1').replace(/\s+/g, ' ').trim().slice(0, 300);

const base64Payload = (value: unknown): string => String(value || '').trim().replace(/^data:[^,]*;base64,/i, '');

function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function savePicture(workspacePath: string, data: unknown, title: string): Promise<{ picture: McpPicture; note: string }> {
  const encoded = base64Payload(data);
  if (encoded.length * 0.75 > MAX_RAW_VISION_INPUT_BYTES) throw new Error(`larger than ${size(MAX_RAW_VISION_INPUT_BYTES)}`);
  const input = Buffer.from(encoded, 'base64');
  const open = () => loadSharp()(input, { failOn: 'error', limitInputPixels: MAX_PIXELS });
  // Trust the bytes, not the declared type, and decode everything now: one bad
  // image makes a provider reject the whole request.
  const meta = await open().metadata();
  const known = PASSTHROUGH[String(meta.format)];
  if (known) await open().stats();
  const bytes = known ? input : await open().png().toBuffer();
  const [extension, mimeType] = known || PASSTHROUGH.png;
  const saved = await saveAnalysisVisual(workspacePath, bytes, extension);
  return {
    picture: { path: saved.path, rel_path: saved.rel_path, mimeType, title },
    note: `${mimeType}, ${meta.width}x${meta.height}, ${size(bytes.length)}, saved at ${saved.rel_path}`,
  };
}

export async function mcpToolResult(
  call: { name: string; args: any; workspacePath: string },
  mcpResult: MCPToolResult,
): Promise<ToolResult> {
  const server = call.name.split('__')[1] || 'connected tool';
  const pictures: McpPicture[] = [];
  const parts: string[] = [];
  let seen = 0;
  for (const block of Array.isArray(mcpResult.content) ? mcpResult.content : []) {
    const resource = block?.type === 'resource' ? block.resource : undefined;
    const mimeType = label(block?.mimeType || resource?.mimeType);
    const binary = resource ? resource.blob : block?.data;
    const text = resource ? resource.text : block?.text;
    if (block?.type === 'image' || (resource?.blob && /^image\//i.test(mimeType))) {
      seen += 1;
      if (pictures.length >= MAX_PICTURES) continue;
      try {
        const { picture, note } = await savePicture(call.workspacePath, binary, `Picture ${seen} from ${server}`);
        pictures.push(picture);
        parts.push(`[Picture ${seen}: ${note}]`);
      } catch (error: any) {
        parts.push(`[Picture ${seen} could not be read (${label(error?.message || error)}). It was not shown.]`);
      }
    } else if (text) {
      parts.push(String(text));
    } else if (block?.type === 'resource_link') {
      parts.push(`[Link: ${[block.title || block.name, block.uri, mimeType && `(${mimeType})`].map(label).filter(Boolean).join(' ')}]`);
    } else if (binary) {
      const kind = block?.type === 'audio' ? 'Audio' : 'File';
      parts.push(`[${[kind, label(resource?.uri), mimeType, size(base64Payload(binary).length * 0.75)].filter(Boolean).join(', ')}. The content is not shown.]`);
    }
  }
  if (seen > MAX_PICTURES) parts.push(`[Only the first ${MAX_PICTURES} pictures were kept, out of ${seen}.]`);
  if (pictures.length) parts.push('[A picture you can see is attached after this result. If none is attached, you have not seen it: do not describe it.]');
  return {
    name: call.name,
    args: call.args,
    result: parts.join('\n').trim() || '(empty result)',
    error: !!mcpResult.isError,
    ...(pictures.length ? { data: new McpPictures(pictures) } : {}),
  };
}

/** Pictures returned by the steps of a composite, as the composite's own `data`. */
export function mergeMcpPictures(steps: Array<{ data?: unknown }>): { data?: unknown } {
  const byPath = new Map(steps.flatMap(picturesOf).map((picture) => [picture.path, picture]));
  return byPath.size ? { data: new McpPictures([...byPath.values()].slice(0, MAX_PICTURES)) } : {};
}

/**
 * Attach a tool's returned pictures for the next model step and show them in the
 * chat. Call after the tool message is appended. Returns false when there are none.
 */
export async function appendMcpPictures(
  toolName: string,
  toolResult: { data?: unknown },
  hasVision: boolean,
  messages: any[],
  sendSSE: (event: string, data: any) => void,
): Promise<boolean> {
  const pictures = picturesOf(toolResult);
  if (!pictures.length) return false;
  const previews = pictures.map((picture) => mediaPreviewPayload(picture.path, picture.title, 'analyzed_image'));
  let unavailable = hasVision ? '' : 'This model cannot view pictures.';
  if (hasVision) {
    try {
      messages.push(await buildPreviewObservationMessage(toolName, previews));
    } catch (error: any) {
      unavailable = `The picture could not be attached: ${label(error?.message || error)}.`;
    }
  }
  if (unavailable) {
    messages.push({ role: 'user', content: `[MEDIA_OBSERVATION_UNAVAILABLE] ${toolName} returned ${pictures.length} picture(s). ${unavailable} Do not claim to have seen them. If the answer depends on them, say so.` });
  }
  for (const preview of previews) {
    sendSSE('vision_injected', { source: 'media_analysis', tool: toolName, preview, previewTitle: preview.title, label: preview.title, injected: !unavailable });
  }
  return true;
}

/** Realtime voice clients take one picture per tool call; hand over the first, with a link for chat events. */
export async function firstMcpPicture(toolResult: { data?: unknown }): Promise<(NormalizedVisionImage & { eventUrl: string }) | null> {
  const [picture] = picturesOf(toolResult);
  if (!picture) return null;
  const image = await normalizeVisionImageBuffer(await fs.readFile(picture.path), picture.mimeType);
  return { ...image, eventUrl: mediaPreviewPayload(picture.path, picture.title, 'analyzed_image').dataUrl };
}
