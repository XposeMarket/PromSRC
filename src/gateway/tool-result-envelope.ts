import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getConfig } from '../config/config';
import type { ToolResult } from './tool-builder';
import { resolveResultCharBudget } from '../tools/file-intelligence';

function fileBudget(name: string, args: any): number {
  if (args?.inline === true || args?.no_spool === true) return Infinity;
  const requested = Number(args?.max_result_tokens ?? args?.maxResultTokens);
  if (!Number.isFinite(requested) || requested < 1) return Infinity;
  const supported = name === 'workspace_read'
    ? ['read', 'batch_read', 'read_batch', 'tree', 'list', 'list_files'].includes(String(args.action || 'read').trim().toLowerCase())
    : ['read_file', 'read_files_batch', 'file_tree', 'list_files'].includes(name);
  return supported ? resolveResultCharBudget(args, Infinity) : Infinity;
}

export const GATEWAY_TOOL_RESULT_INLINE_MAX_CHARS = 64 * 1024;
const RAW_REF_PREFIX = 'tool-result-raw:';

export interface ToolResultEnvelopeMetadata {
  bounded: true;
  originalChars: number;
  originalBytes: number;
  sha256: string;
  rawRef?: string;
  rawPersistence: 'stored' | 'failed';
  previewChars: number;
}

function safeSegment(value: unknown, fallback: string): string {
  return String(value || fallback).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96) || fallback;
}

function sessionStorageKey(sessionId: string): string {
  const value = String(sessionId || 'unknown');
  const prefix = safeSegment(value, 'unknown').slice(0, 64);
  const identityHash = crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
  return `${prefix}-${identityHash}`;
}

function rawResultRoot(): string {
  return path.join(getConfig().getConfigDir(), 'tool-results', 'raw');
}

function rawResultPath(sessionId: string, sha256: string): string {
  return path.join(rawResultRoot(), sessionId, `${sha256}.txt`);
}

function scrubSensitivePreview(text: string): string {
  return String(text || '')
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi, '$1***')
    .replace(/(["']?(?:password|token|secret|api[_-]?key|credential|private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["']?)[^"'\r\n,;}\s]+/gi, '$1***')
    .replace(/([?&](?:token|api[_-]?key|access[_-]?token|refresh[_-]?token)=)[^&#\s]+/gi, '$1***');
}

function buildBoundedPreview(text: string, metadata: Omit<ToolResultEnvelopeMetadata, 'previewChars'>, maxChars: number): string {
  const payloadBudget = Math.max(8, maxChars - 1024); // leave room for the reference and recovery instructions
  const headChars = Math.floor(payloadBudget * 0.75);
  const tailChars = payloadBudget - headChars;
  const head = scrubSensitivePreview(text.slice(0, headChars)).trimEnd();
  const tail = scrubSensitivePreview(text.slice(-tailChars)).trimStart();
  const omitted = Math.max(0, text.length - headChars - tailChars);
  return [
    head,
    '',
    `[TOOL_RESULT_BOUNDED] ${omitted.toLocaleString('en-US')} chars omitted from gateway memory.${metadata.rawRef ? ' Full output is stored out-of-band.' : ''}`,
    metadata.rawRef
      ? `raw_ref=${metadata.rawRef}`
      : 'raw_ref=unavailable (raw persistence failed; the bounded preview remains valid)',
    `sha256=${metadata.sha256} original_chars=${metadata.originalChars} original_bytes=${metadata.originalBytes}`,
    metadata.rawRef
      ? 'Use tool_result_read with this raw reference only when the exact omitted payload is required.'
      : 'The omitted content cannot be recovered from this result; rerun the source tool with narrower filters if exact content is required.',
    '',
    tail,
  ].join('\n');
}

async function persistRawResult(sessionId: string, sha256: string, text: string): Promise<string> {
  const safeSession = sessionStorageKey(sessionId);
  const target = rawResultPath(safeSession, sha256);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.promises.access(target, fs.constants.R_OK);
    return `${RAW_REF_PREFIX}${safeSession}/${sha256}.txt`;
  } catch {}

  const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await fs.promises.open(temporary, 'wx');
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.promises.rename(temporary, target);
    } catch (error: any) {
      try {
        await fs.promises.access(target, fs.constants.R_OK);
      } catch {
        throw error;
      }
      await fs.promises.unlink(temporary).catch(() => {});
    }
  } catch (error: any) {
    await fs.promises.unlink(temporary).catch(() => {});
    throw error;
  }
  return `${RAW_REF_PREFIX}${safeSession}/${sha256}.txt`;
}

export async function envelopeOversizedToolResult(
  toolResult: ToolResult,
  options: { sessionId: string; toolName?: string; args?: unknown; maxChars?: number },
): Promise<ToolResult> {
  const text = String(toolResult?.result || '');
  const toolName = String(options.toolName || toolResult?.name || '').trim();
  const routeLimit = Math.max(2048, Math.floor(Number(options.maxChars) || GATEWAY_TOOL_RESULT_INLINE_MAX_CHARS));
  const maxChars = Math.min(routeLimit, fileBudget(toolName, options.args ?? toolResult.args));

  // A skill is not considered loaded if its entrypoint is clipped. Skill bundles
  // already use progressive resource reads, so keep the selected entrypoint intact.
  if (toolName === 'skill_read' || toolName === 'tool_result_read' || text.length <= maxChars) return toolResult;

  const originalBytes = Buffer.byteLength(text, 'utf8');
  const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  let rawRef: string | undefined;
  try {
    rawRef = await persistRawResult(options.sessionId, sha256, text);
  } catch (error: any) {
    console.warn(`[tool-result-envelope] Raw persistence failed for ${toolName || 'tool'}; retaining bounded preview: ${String(error?.message || error)}`);
  }
  const baseMetadata = {
    bounded: true as const,
    originalChars: text.length,
    originalBytes,
    sha256,
    rawRef,
    rawPersistence: rawRef ? 'stored' as const : 'failed' as const,
  };
  const preview = buildBoundedPreview(text, baseMetadata, maxChars);
  const metadata: ToolResultEnvelopeMetadata = {
    ...baseMetadata,
    previewChars: preview.length,
  };

  return {
    ...toolResult,
    result: preview,
    extra: {
      ...(toolResult.extra || {}),
      toolResultEnvelope: metadata,
    },
  };
}

export async function readRawToolResult(rawRef: string): Promise<string> {
  const value = String(rawRef || '').trim();
  if (!value.startsWith(RAW_REF_PREFIX)) throw new Error('Unsupported tool-result raw reference.');
  const relative = value.slice(RAW_REF_PREFIX.length).replace(/\\/g, '/');
  const match = /^([a-zA-Z0-9._-]{1,96})\/([a-f0-9]{64})\.txt$/.exec(relative);
  if (!match) throw new Error('Invalid tool-result raw reference.');
  const target = rawResultPath(match[1], match[2]);
  const root = path.resolve(rawResultRoot());
  const resolved = path.resolve(target);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('Tool-result raw reference escaped its storage root.');
  }
  return fs.promises.readFile(resolved, 'utf8');
}

/**
 * Workspace spool files (`temp/tool-results/<ts>-<session>-<tool>.txt`) are the
 * other overflow format agents are told about. Resolve them strictly inside that
 * one directory so tool_result_read can page them instead of failing with
 * "Unsupported tool-result raw reference".
 */
export function resolveWorkspaceToolResultSpool(rawRef: string, workspacePath?: string): string | null {
  if (!workspacePath) return null;
  const value = String(rawRef || '').trim().replace(/\\/g, '/');
  const match = /(?:^|\/)temp\/tool-results\/([A-Za-z0-9._-]{1,200}\.txt)$/.exec(value);
  if (!match) return null;
  const root = path.resolve(workspacePath, 'temp', 'tool-results');
  const resolved = path.resolve(root, match[1]);
  if (!resolved.startsWith(`${root}${path.sep}`)) return null;
  // An absolute path must point at this workspace's spool, not a lookalike elsewhere.
  if (path.isAbsolute(value) || /^[A-Za-z]:\//.test(value)) {
    if (path.resolve(value).toLowerCase() !== resolved.toLowerCase()) return null;
  }
  return resolved;
}

export async function readRawToolResultRange(input: {
  rawRef: string;
  sessionId: string;
  offsetBytes?: number;
  maxChars?: number;
  workspacePath?: string;
}): Promise<{
  rawRef: string;
  offsetBytes: number;
  nextOffsetBytes: number | null;
  maxChars: number;
  totalBytes: number;
  content: string;
}> {
  const value = String(input.rawRef || '').trim();
  let resolved: string;
  const spool = value.startsWith(RAW_REF_PREFIX) ? null : resolveWorkspaceToolResultSpool(value, input.workspacePath);
  if (spool) {
    resolved = spool;
  } else {
    if (!value.startsWith(RAW_REF_PREFIX)) {
      throw new Error('Unsupported tool-result raw reference. Pass the exact raw_ref=tool-result-raw:... value, or a temp/tool-results/<file>.txt spool path, from the bounded tool result.');
    }
    const relative = value.slice(RAW_REF_PREFIX.length).replace(/\\/g, '/');
    const match = /^([a-zA-Z0-9._-]{1,96})\/([a-f0-9]{64})\.txt$/.exec(relative);
    if (!match) {
      throw new Error('Invalid tool-result raw reference. Copy raw_ref exactly as printed (tool-result-raw:<session-key>/<64-hex-sha256>.txt); do not construct or guess one.');
    }
    if (match[1] !== sessionStorageKey(input.sessionId)) {
      throw new Error('Tool-result raw reference does not belong to the current session.');
    }
    const target = rawResultPath(match[1], match[2]);
    const root = path.resolve(rawResultRoot());
    resolved = path.resolve(target);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error('Tool-result raw reference escaped its storage root.');
    }
  }

  const stat = await fs.promises.stat(resolved);
  const offsetBytes = Math.max(0, Math.min(stat.size, Math.floor(Number(input.offsetBytes) || 0)));
  const maxChars = Math.max(256, Math.min(16_000, Math.floor(Number(input.maxChars) || 8_000)));
  const maxReadBytes = Math.min(stat.size - offsetBytes, maxChars * 4);
  const buffer = Buffer.alloc(Math.max(0, maxReadBytes));
  const handle = await fs.promises.open(resolved, 'r');
  let bytesRead = 0;
  try {
    if (buffer.length > 0) {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.length, offsetBytes));
    }
  } finally {
    await handle.close();
  }
  const decoded = buffer.subarray(0, bytesRead).toString('utf8');
  let content = decoded.slice(0, maxChars);
  // Never split a surrogate pair: replacement bytes would skip the next UTF-8 character.
  if (/[\uD800-\uDBFF]$/.test(content)) content = content.slice(0, -1);
  const consumedBytes = Buffer.byteLength(content, 'utf8');
  const nextOffsetBytes = offsetBytes + consumedBytes < stat.size ? offsetBytes + consumedBytes : null;
  return { rawRef: value, offsetBytes, nextOffsetBytes, maxChars, totalBytes: stat.size, content };
}
