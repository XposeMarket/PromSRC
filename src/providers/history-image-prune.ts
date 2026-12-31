/**
 * Keep only the newest tool/screen images in a model request.
 *
 * Nov 16 2026: once a scheduled vision task looked at one flyer, that 2-3 MB
 * image was re-sent on every later model call of the run (38 calls, ~90 MB of
 * request bodies in 13 minutes) and the gateway heap climbed 1.5 -> 2.5 GB.
 * Nothing ever removed an old image from history.
 *
 * Rule (provider-agnostic, applied by each adapter before building its body):
 *   - images in the latest REAL user message (not a runtime-injected message)
 *     are always kept, so a user's own attachments stay visible for the turn;
 *   - the fresh batch (images that arrived after the last assistant message, in
 *     tool results or runtime image messages) is shown once: selected newest
 *     first up to FIRST_VIEW_IMAGES images / FIRST_VIEW_BYTES wire bytes, then
 *     presented in original order. Images that do not fit (older ones past the
 *     count, or any that would pass the byte budget while smaller ones still
 *     fit) and any single image larger than the byte budget become an explicit
 *     omission note in place;
 *   - from the next assistant step on, only the newest `keep` unprotected
 *     images survive (the fresh batch counts first, it is the newest);
 *   - older ones become a short text note, so the model knows an image was
 *     there and can re-capture it if needed.
 * Messages are copied, never mutated. Deterministic, so the cached prompt
 * prefix only changes when a new image actually arrives.
 */
import type { ChatMessage } from './LLMProvider';
import { isChatGPTWebModel } from './chatgpt-web/chatgpt-web-models';

/** The manifest describes the adapter input, not the worker's IPC placeholders. */
export function manifestHistory(model: string, messages: ChatMessage[]): ChatMessage[] {
  return isChatGPTWebModel(model) ? messages : pruneHistoryImages(messages).messages;
}

export const DEFAULT_HISTORY_IMAGE_KEEP = 2;
// Wire bytes, not decoded bytes. Direct observations are also normalized to
// a 2000px long edge upstream. Never resize or mutate the source here.
export const FIRST_VIEW_IMAGES = 8;
export const FIRST_VIEW_BYTES = 12 * 1024 * 1024;
export const FIRST_VIEW_OVERFLOW = '[visual batch limit: image not shown; inspect this item separately or at a smaller size]';
export const FIRST_VIEW_OVERSIZE = '[image not shown: larger than the 12 MiB per-request image limit; inspect it at a smaller size]';

/**
 * Bytes an image part puts on the wire. Supported forms are measured by their
 * payload or reference: data URL / https URL in `image_url` (object or string),
 * base64 `source.data`, `source.url`. Any other shape is measured by its whole
 * serialized size, so an unknown form can never slip past the byte budget and is
 * not rejected merely for being unfamiliar.
 */
export function imageWireBytes(part: any): number {
  if (typeof part?.trimmedBytes === 'number') return part.trimmedBytes;
  const value = part?.image_url?.url ?? part?.image_url ?? part?.source?.data ?? part?.source?.url;
  if (typeof value === 'string' && value) return Buffer.byteLength(value);
  try { return Buffer.byteLength(JSON.stringify(part) ?? ''); } catch { return FIRST_VIEW_BYTES + 1; }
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
 * Leading tags of the gateway's own image-bearing user messages, and nothing
 * else: "[SYSTEM: Browser/Desktop screenshot ...]" (chat-helpers.ts
 * buildVisionScreenshotMessage), "[MEDIA_DIRECT_OBSERVATION]" and
 * "[SAVED_REFERENCE_OBSERVATION]" (media-analysis-preview.ts),
 * "[CREATIVE_DIRECT_FRAME_OBSERVATION]" and "[CREATIVE_REFERENCE_FRAME_OBSERVATION]"
 * (handle-chat.ts). A person's own caption such as "[BUG_REPORT] compare this"
 * never matches, so their attachment is never treated as a runtime image.
 */
const RUNTIME_IMAGE_TAG = /^\s*\[(?:SYSTEM:|(?:MEDIA_DIRECT_OBSERVATION|SAVED_REFERENCE_OBSERVATION|CREATIVE_DIRECT_FRAME_OBSERVATION|CREATIVE_REFERENCE_FRAME_OBSERVATION)\])/;

/**
 * True for a user-role message (ChatMessage or provider wire shape) whose images
 * the runtime attached: a screenshot, direct media observation or saved reference.
 */
export function isRuntimeImageMessage(message: { role?: string; content?: unknown } | null | undefined): boolean {
  if (message?.role !== 'user' || !Array.isArray(message.content)) return false;
  return RUNTIME_IMAGE_TAG.test(firstText(message.content));
}

/** True for the runtime message that carries, or explains the absence of, a tool's picture. */
export function isToolObservationMessage(message: ChatMessage | undefined): boolean {
  return isRuntimeImageMessage(message)
    || (message?.role === 'user' && /^\s*\[(?:MEDIA|REFERENCE)_OBSERVATION_UNAVAILABLE\]/.test(firstText(message.content)));
}

/**
 * True for user-role messages the runtime injected rather than the human typed.
 * Such messages must never take the protected "real user turn" slot. A message
 * carrying images only counts as runtime with an exact runtime image tag; the
 * broader SNAKE_CASE match applies to text-only notes, which have nothing to lose.
 */
export function isRuntimeUserMessage(message: ChatMessage): boolean {
  if (message?.role !== 'user') return false;
  if (countImages(message.content) > 0) return isRuntimeImageMessage(message);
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
  let n = 0;
  visitImages(content, () => { n += 1; return undefined; });
  return n;
}

/**
 * Visit image parts in reading order (nested tool_result content included) and
 * replace each one for which `replace` returns a note. Returns a copy only when
 * something changed; the input is never mutated.
 */
function visitImages(content: unknown, replace: (part: any) => string | undefined): { content: any; changed: boolean } {
  if (!Array.isArray(content)) return { content, changed: false };
  let changed = false;
  const out = content.map((part: any) => {
    if (isImagePart(part)) {
      const text = replace(part);
      if (text === undefined) return part;
      changed = true;
      return { type: 'text', text };
    }
    if (part?.type === 'tool_result' && Array.isArray(part.content)) {
      const nested = visitImages(part.content, replace);
      if (!nested.changed) return part;
      changed = true;
      return { ...part, content: nested.content };
    }
    return part;
  });
  return { content: changed ? out : content, changed };
}

/**
 * Swap every image `pruneHistoryImages` would replace for a placeholder of the
 * same kind and size. Pruning the result makes the same decisions as pruning the
 * original, because places, sizes and message texts are all unchanged.
 */
export function trimPrunedImages(messages: ChatMessage[]): ChatMessage[] {
  const pruned = pruneHistoryImages(messages).messages;
  const trim = (before: any[], after: any[]): any[] => before.map((part, i) => {
    if (part === after[i]) return part;
    if (isImagePart(part)) return { type: part.type, trimmedBytes: imageWireBytes(part) };
    return { ...part, content: trim(part.content, after[i].content) };
  });
  return messages.map((message, i) => pruned[i].content === message.content
    ? message
    : { ...message, content: trim(message.content as any, pruned[i].content as any) as any });
}

export interface HistoryImagePruneResult {
  messages: ChatMessage[];
  totalImages: number;
  prunedImages: number;
}

type ImageSlot = { message: number; part: any; age: number; firstView: boolean; fresh: boolean; protected: boolean };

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

  // A "group" is every message between two assistant messages (same age). A
  // message got a first view in the request that ended its group when it is
  //   - a tool result answering an earlier assistant call, or a user message
  //     with an exact runtime image tag (screenshot, direct media observation,
  //     saved reference, creative frames; never a person's own caption), and
  //   - not followed by a real user message in the same group (first-view
  //     eligibility never carries over a new human turn).
  // The fresh group is age 0. Older groups replay the same deterministic
  // first-view decision, so an image that was omitted for the batch limit (or
  // for being over the byte limit) stays omitted and never reappears later
  // through the keep-newest rule. Retries make the exact same selection.
  const realUserLaterInGroup = new Array<boolean>(list.length).fill(false);
  for (let i = list.length - 1, later = false, group = -1; i >= 0; i -= 1) {
    if (assistantsAfter[i] !== group) { group = assistantsAfter[i]; later = false; }
    realUserLaterInGroup[i] = later;
    if (list[i]?.role === 'user' && !isRuntimeUserMessage(list[i])) later = true;
  }
  const slots: ImageSlot[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!Array.isArray(m?.content)) continue;
    const age = assistantsAfter[i];
    const answersCall = m.role === 'tool' && assistantsAfter[i] < seenAssistants;
    const firstView = i !== protectedIndex && !realUserLaterInGroup[i] && (isRuntimeImageMessage(m) || answersCall);
    visitImages(m.content, (part) => {
      slots.push({ message: i, part, age, firstView, fresh: firstView && age === 0, protected: i === protectedIndex });
      return undefined;
    });
  }

  const decision: Array<string | undefined> = new Array(slots.length).fill(undefined);
  // First view per group, selected NEWEST first: admit each image while both
  // budgets hold; one that does not fit is skipped (explicit note) and older,
  // smaller images may still fit after it. Admitted images keep their original
  // order in the request. A single image above the byte budget is never sent
  // (hard limit) and says so explicitly; it does not consume the batch.
  const budgets = new Map<number, { count: number; bytes: number }>();
  for (let index = slots.length - 1; index >= 0; index -= 1) {
    const slot = slots[index];
    if (!slot.firstView) {
      // A human steer ends first-view eligibility, not the per-image wire limit.
      const source = list[slot.message];
      if (!slot.protected && (source.role === 'tool' || isRuntimeImageMessage(source))
        && imageWireBytes(slot.part) > FIRST_VIEW_BYTES) decision[index] = FIRST_VIEW_OVERSIZE;
      continue;
    }
    const budget = budgets.get(slot.age) ?? { count: 0, bytes: 0 };
    budgets.set(slot.age, budget);
    const bytes = imageWireBytes(slot.part);
    if (bytes > FIRST_VIEW_BYTES) decision[index] = FIRST_VIEW_OVERSIZE;
    else if (budget.count >= FIRST_VIEW_IMAGES || bytes > FIRST_VIEW_BYTES - budget.bytes) decision[index] = FIRST_VIEW_OVERFLOW;
    else {
      budget.count += 1;
      budget.bytes += bytes;
    }
  }
  // History, newest first, over images that were shown. The admitted fresh batch
  // is the newest group and occupies `keep` slots first, so on the next
  // assistant step only the newest `keep` of it remain.
  let keptUnprotected = budgets.get(0)?.count ?? 0;
  for (let index = slots.length - 1; index >= 0; index -= 1) {
    const slot = slots[index];
    if (slot.fresh || slot.protected || decision[index] !== undefined) continue;
    if ((maxAge > 0 && slot.age > maxAge) || keptUnprotected >= keep) decision[index] = PRUNED_IMAGE_TEXT;
    else keptUnprotected += 1;
  }

  const prunedImages = decision.filter((text) => text !== undefined).length;
  if (!prunedImages) return { messages: list, totalImages, prunedImages };
  const out = list.slice();
  let cursor = 0;
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!Array.isArray(m?.content)) continue;
    const pruned = visitImages(m.content, () => decision[cursor++]);
    if (pruned.changed) out[i] = { ...m, content: pruned.content as any };
  }
  return { messages: out, totalImages, prunedImages };
}
