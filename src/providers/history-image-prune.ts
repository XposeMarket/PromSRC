/**
 * Keep only the newest tool/screen images in a model request.
 *
 * Nov 16 2026: once a scheduled vision task looked at one flyer, that 2-3 MB
 * image was re-sent on every later model call of the run (38 calls, ~90 MB of
 * request bodies in 13 minutes) and the gateway heap climbed 1.5 -> 2.5 GB.
 * Nothing ever removed an old image from history.
 *
 * Rule (provider-agnostic, applied by each adapter before building its body):
 *   - images in the latest REAL user message (a user turn that is not a
 *     runtime-injected "[SYSTEM: ...]" vision message) are always kept, so a
 *     user's own attachments stay visible for the whole turn;
 *   - deliver this tool batch first (bounded separately); its images also
 *     consume history slots. On the next assistant step only `keep` survive;
 *   - older ones become a short text note, so the model knows an image was
 *     there and can re-capture it if needed.
 * Messages are copied, never mutated. Deterministic, so the cached prompt
 * prefix only changes when a new image actually arrives.
 */
import type { ChatMessage } from './LLMProvider';

export const DEFAULT_HISTORY_IMAGE_KEEP = 2;
// Wire bytes, not decoded bytes. Direct observations are also normalized to
// a 2000px long edge upstream. Never resize or mutate the source here.
const FIRST_VIEW_IMAGES = 8;
const FIRST_VIEW_BYTES = 12 * 1024 * 1024;
export const FIRST_VIEW_OVERFLOW = '[visual batch limit: image not shown; inspect this item separately or at a smaller size]';

function wireBytes(part: any): number {
  const value = part.image_url?.url ?? part.image_url ?? part.source?.data ?? part.source?.url ?? part.data;
  return typeof value === 'string' ? Buffer.byteLength(value) : FIRST_VIEW_BYTES + 1;
}
export const PRUNED_IMAGE_TEXT = '[earlier image removed from this request to save context; re-capture it if you need to see it again]';

export function historyImageKeepFromEnv(): number {
  const raw = String(process.env.PROMETHEUS_HISTORY_IMAGE_KEEP ?? '').trim();
  if (!raw) return DEFAULT_HISTORY_IMAGE_KEEP;
  const n = Number(raw);
  // 0 disables pruning entirely (escape hatch); otherwise at least 1.
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_HISTORY_IMAGE_KEEP;
}

export const DEFAULT_HISTORY_IMAGE_MAX_AGE = 4;

/**
 * Age bound for unprotected images: an image is pruned once more than this many
 * assistant messages come after the message holding it. 0 = no age bound.
 */
export function historyImageMaxAgeFromEnv(): number {
  const raw = String(process.env.PROMETHEUS_HISTORY_IMAGE_MAX_AGE ?? '').trim();
  if (!raw) return DEFAULT_HISTORY_IMAGE_MAX_AGE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_HISTORY_IMAGE_MAX_AGE;
}

function isImagePart(part: any): boolean {
  return !!part && typeof part === 'object' && (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image');
}

/**
 * Leading bracket tag of a runtime-injected user message: "[SYSTEM: ...]" (tool-category
 * activation, handle-chat.ts), "[MEDIA_DIRECT_OBSERVATION]" (media-analysis-preview.ts:28),
 * "[SAVED_REFERENCE_OBSERVATION]" (media-analysis-preview.ts:108),
 * "[REFERENCE_OBSERVATION_UNAVAILABLE]" (handle-chat.ts:2828), "[MEDIA_OBSERVATION_UNAVAILABLE]" (handle-chat.ts:2820ish).
 */
// Runtime tags are "[SYSTEM: ...]" or SNAKE_CASE like [MEDIA_DIRECT_OBSERVATION],
// [SAVED_REFERENCE_OBSERVATION], [ATTACHMENT_VISION_SUMMARY]. Requiring an
// underscore keeps user-typed "[URGENT] ..." / "[TODO] ..." as real user turns.
const RUNTIME_BRACKET_TAG = /^\s*\[(SYSTEM:|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\])/;

/**
 * Unmarked runtime user strings (no bracket tag), pushed as role user by the gateway/adapter.
 * Prefix match on the trimmed leading text.
 */
export const RUNTIME_CONTINUATION_PREFIXES: readonly string[] = [
  // handle-chat.ts:4513, 4559, 4653, 4678 — post-check "Do not finalize yet..." guards.
  'Do not finalize yet',
  // anthropic-adapter.ts:737 — resume prompt after completed tool results.
  'Continue the active user request from the completed results above.',
];

/**
 * Unmarked runtime strings whose leading text is variable (handle-chat.ts:4603 prefixes an
 * advisor-hint line), so they are matched anywhere in the first 400 characters.
 */
export const RUNTIME_CONTINUATION_CONTAINS: readonly string[] = [
  'Do not stop. Call the next browser tool now and continue execution.',
];

/** First text of string or array content (array: first text part, any position). */
function firstText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content as any[]) {
      if (part?.type === 'text' && typeof part.text === 'string') return part.text;
    }
  }
  return '';
}

/**
 * True for user-role messages the runtime injected rather than the human typed.
 * Such messages must never take the protected "real user turn" slot.
 */
export function isRuntimeUserMessage(message: ChatMessage): boolean {
  if (message?.role !== 'user') return false;
  const text = firstText(message.content);
  if (!text) return false;
  if (RUNTIME_BRACKET_TAG.test(text)) return true;
  const trimmed = text.trimStart();
  if (RUNTIME_CONTINUATION_PREFIXES.some((p) => trimmed.startsWith(p))) return true;
  const head = trimmed.slice(0, 400);
  return RUNTIME_CONTINUATION_CONTAINS.some((s) => head.includes(s));
}

/** Count images inside a content array, including nested tool_result content. */
function countImages(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content as any[]) {
    if (isImagePart(part)) n += 1;
    else if (part?.type === 'tool_result' && Array.isArray(part.content)) n += countImages(part.content);
  }
  return n;
}

/**
 * Replace omitted images in place in a request copy, retaining their labels.
 */
function pruneContent(content: any[], omission: (part: any) => string | undefined): { content: any[]; changed: boolean } {
  let changed = false;
  // Walk backwards so indices count newest-first, then restore order.
  const out: any[] = new Array(content.length);
  for (let i = content.length - 1; i >= 0; i -= 1) {
    const part = content[i];
    if (isImagePart(part)) {
      const text = omission(part);
      if (text) {
        out[i] = { type: 'text', text };
        changed = true;
      } else {
        out[i] = part;
      }
    } else if (part?.type === 'tool_result' && Array.isArray(part.content)) {
      const nested = pruneContent(part.content, omission);
      out[i] = nested.changed ? { ...part, content: nested.content } : part;
      changed = changed || nested.changed;
    } else {
      out[i] = part;
    }
  }
  return { content: out, changed };
}

export interface HistoryImagePruneResult {
  messages: ChatMessage[];
  totalImages: number;
  prunedImages: number;
}

export function pruneHistoryImages(
  messages: ChatMessage[],
  keep = historyImageKeepFromEnv(),
  maxAge = historyImageMaxAgeFromEnv(),
): HistoryImagePruneResult {
  const list = Array.isArray(messages) ? messages : [];
  let totalImages = 0;
  for (const m of list) totalImages += countImages(m?.content);
  if (keep <= 0) return { messages: list, totalImages, prunedImages: 0 };

  // Latest real user turn (not a runtime-injected message): its own attachments are protected.
  let protectedIndex = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m?.role === 'user' && !isRuntimeUserMessage(m)) { protectedIndex = i; break; }
  }

  // assistantsAfter[i] = assistant messages strictly after index i (age of an image in message i).
  const assistantsAfter = new Array<number>(list.length).fill(0);
  let seenAssistants = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    assistantsAfter[i] = seenAssistants;
    if (list[i]?.role === 'assistant') seenAssistants += 1;
  }

  let keptUnprotected = 0;
  let prunedImages = 0;
  // The suffix following the last assistant request is the only group not
  // yet inspected. Rebuilding a retry must make the exact same selection.
  // Never carry first-view eligibility over a new human turn.
  let freshCount = 0;
  let freshBytes = 0;
  const out = list.slice();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (i === protectedIndex || !Array.isArray(m?.content) || countImages(m.content) === 0) continue;
    const age = assistantsAfter[i];
    const fresh = age === 0 && i > protectedIndex &&
      (isRuntimeUserMessage(m) || (m.role === 'tool' && seenAssistants > 0));
    const pruned = pruneContent(m.content as any[], (part) => {
      if (fresh) {
        const bytes = wireBytes(part);
        if (freshCount >= FIRST_VIEW_IMAGES || bytes > FIRST_VIEW_BYTES - freshBytes) {
          prunedImages += 1;
          return FIRST_VIEW_OVERFLOW;
        }
        freshCount += 1;
        freshBytes += bytes;
      } else if ((maxAge > 0 && age > maxAge) || keptUnprotected >= keep) {
        prunedImages += 1;
        return PRUNED_IMAGE_TEXT;
      }
      keptUnprotected += 1;
      return undefined;
    });
    if (pruned.changed) out[i] = { ...m, content: pruned.content as any };
  }
  return { messages: prunedImages ? out : list, totalImages, prunedImages };
}
