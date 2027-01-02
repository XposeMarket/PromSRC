import { createHash } from 'node:crypto';
import type { ChatMessage, ProviderReplay } from './LLMProvider';
import { historyImageKeepFromEnv, isRuntimeImageMessage, PRUNED_IMAGE_TEXT, trimPrunedImages } from './history-image-prune';

/** Stale screenshots (count, base64 chars) tolerated in the stored prefix before it is rewritten. */
export const CONTINUATION_STALE_IMAGE_SLACK = 8;
export const CONTINUATION_STALE_IMAGE_SLACK_BYTES = 4_000_000;

function slackFromEnv(name: string, fallback: number): number {
  const n = Number(String(process.env[name] ?? '').trim() || NaN);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

export function checksThinkingPrefix(model: string): boolean {
  return /^claude-(?:(?:opus|sonnet)-5-[56]|haiku-5-5|(?:fable|mythos)-5-[12])(?:-|$)/.test(model);
}

export function addAnthropicBeta(headers: Record<string, string>, beta: string): void {
  const betas = new Set((headers['anthropic-beta'] || '').split(',').filter(Boolean));
  betas.add(beta);
  headers['anthropic-beta'] = [...betas].join(',');
}

export function logInputTransformations(entries: any): void {
  if (!Array.isArray(entries) || !entries.length) return;
  console.info('[anthropic] input_transformations', entries.map(({ type, path, reason }) => ({ type, path, reason })));
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

function withoutCacheControl(block: any) {
  const { cache_control, ...content } = block;
  return content;
}

function toolDefinitions(tools: any[] = []): Map<string, any> {
  return new Map(tools.map(tool => [tool.name, withoutCacheControl(tool)]));
}

type StoredImage = { block: any; bytes: number };

/** Tool-result images and runtime images in one stored wire message, oldest
 * first. Runtime images are only those in a message with an exact runtime image
 * tag (screenshot "[SYSTEM: ...]", "[MEDIA_DIRECT_OBSERVATION]",
 * "[SAVED_REFERENCE_OBSERVATION]", creative frame observations; see
 * isRuntimeImageMessage). A person's own attachments, including steer uploads
 * and captions like "[BUG_REPORT] ...", are never listed, so they stay for the
 * whole turn. */
function prunableImages(message: any): StoredImage[] {
  const found: StoredImage[] = [];
  if (message?.role !== 'user' || !Array.isArray(message.content)) return found;
  const runtime = isRuntimeImageMessage(message);
  const visit = (block: any) => {
    if (block?.type === 'image') found.push({ block, bytes: block.trimmedBytes ?? String(block.source?.data || '').length });
  };
  for (const block of message.content) {
    if (block?.type === 'tool_result' && Array.isArray(block.content)) block.content.forEach(visit);
    else if (runtime) visit(block);
  }
  return found;
}

/** How many of the oldest stored screenshots are sent as a text note.
 *
 * The stored prefix keeps every image exactly as it was first sent, so without
 * a bound each browser/desktop round uploads every earlier screenshot again.
 * Rewriting the prefix is not free either: thinking after the first rewritten
 * image no longer matches its prefix (the API drops it) and the prompt cache
 * restarts there. So for normal small batches the cutoff moves in steps.
 * Nothing changes until `slack` stale images, or `slackBytes` of them, sit
 * behind the newest `keep`; then all of them go at once.
 *
 * A large fresh group (a stored round that brought more than `keep` images, e.g.
 * a 6-image direct media observation or saved reference) was already shown once
 * in full on its first request. Holding it as slack would re-upload all of it
 * on every later round (6, 12, 18 ... images), so such a round moves the cutoff
 * at once and only the newest `keep` survive, exactly as history-image-prune
 * does on non-replay routes. The resulting prefix rewrite is the same one a
 * slack step causes (thinking after it is dropped by the API, cache restarts).
 *
 * `sizesByRound` is the stored rounds in order, and every round and every model
 * worker replays the same rounds, so each one computes the same cutoff and the
 * request stays append-only between steps. */
export function staleImageCutoff(
  sizesByRound: number[][], keep: number,
  slack = CONTINUATION_STALE_IMAGE_SLACK, slackBytes = CONTINUATION_STALE_IMAGE_SLACK_BYTES,
): number {
  if (keep <= 0) return 0;
  const sizes: number[] = [];
  let cutoff = 0;
  for (const round of sizesByRound) {
    sizes.push(...round);
    const end = sizes.length - keep;
    if (end <= cutoff) continue;
    let bytes = 0;
    for (let i = cutoff; i < end; i += 1) bytes += sizes[i];
    if (round.length > keep || end - cutoff >= slack || bytes >= slackBytes) cutoff = end;
  }
  return cutoff;
}

function replaceBlocks(message: any, replacements: Map<any, any>) {
  if (!replacements.size) return message;
  const swap = (block: any) => replacements.get(block) ?? block;
  return {
    ...message,
    content: message.content.map((block: any) => block?.type === 'tool_result' && Array.isArray(block.content)
      ? { ...block, content: block.content.map(swap) } : swap(block)),
  };
}

function withImageNotes(message: any, images: StoredImage[], count: number) {
  return replaceBlocks(message, new Map(
    images.slice(0, Math.max(0, count)).map(image => [image.block, { type: 'text', text: PRUNED_IMAGE_TEXT }]),
  ));
}

/** The stored rounds one route can replay: the unbroken run up to the newest tool round. */
function continuationRounds(messages: ChatMessage[], model: string, provider: string, account: string): ProviderReplay[] {
  const rounds: ProviderReplay[] = [];
  for (const message of messages) {
    if (!message.tool_calls?.length) continue;
    const replay = message.providerReplay;
    if (!replay?.anthropic || replay.model !== model || replay.provider !== provider || replay.account !== account) {
      rounds.length = 0;
      continue;
    }
    if (replay.anthropic.base) rounds.length = 0;
    if (rounds.length || replay.anthropic.base) rounds.push(replay);
  }
  return rounds;
}

function storedImages(rounds: ProviderReplay[]) {
  const stored = rounds.map(round => round.anthropic!.input.map(prunableImages));
  const sizes = stored.map(round => round.flat().map(image => image.bytes));
  const cutoffAfter = (count: number) => staleImageCutoff(
    sizes.slice(0, count),
    historyImageKeepFromEnv(),
    slackFromEnv('PROMETHEUS_CONTINUATION_IMAGE_SLACK', CONTINUATION_STALE_IMAGE_SLACK),
    slackFromEnv('PROMETHEUS_CONTINUATION_IMAGE_SLACK_BYTES', CONTINUATION_STALE_IMAGE_SLACK_BYTES),
  );
  return { stored, sizes, cutoffAfter };
}

/** Leave out of a model worker's copy every image its request will not send.
 *
 * A turn's messages hold each screenshot twice (the chat message and the stored
 * replay input), so a long browser or design turn grew to tens of MB, passed the
 * worker message limit and ran on the gateway's own event loop instead.
 *
 * The worker builds the same request from the trimmed copy: an image left out
 * keeps its place and size, so the adapter's pruning rule and the stale-image
 * cutoff both land on the same spots. The caller's messages are never edited. */
export function trimMessagesForModelWorker(messages: ChatMessage[]): ChatMessage[] {
  const trimmed = trimPrunedImages(messages);
  // Rounds are only replayed on the route that served the newest tool round.
  const newest = trimmed.filter(message => message.tool_calls?.length).at(-1)?.providerReplay;
  const rounds = newest?.anthropic ? continuationRounds(trimmed, newest.model, newest.provider, newest.account) : [];
  // One block object may sit in two places. JSON gives the worker separate copies,
  // so separate them before blocks are matched by identity.
  const separate = (block: any): any => ({ ...block, ...(Array.isArray(block?.content) ? { content: block.content.map(separate) } : {}) });
  const own = rounds.map(round => ({ ...round, anthropic: { ...round.anthropic!, input: round.anthropic!.input.map(separate) } }));
  const { stored, cutoffAfter } = storedImages(own);
  let left = cutoffAfter(rounds.length);
  const inputs = new Map<ProviderReplay, any[]>();
  for (const [index, round] of rounds.entries()) {
    inputs.set(round, own[index].anthropic.input.map((message, at) => {
      const images = stored[index][at];
      const stale = new Map(images.slice(0, Math.max(0, left)).map(image => [image.block, { type: 'image', trimmedBytes: image.bytes }]));
      left -= images.length;
      return replaceBlocks(message, stale);
    }));
  }
  return trimmed.map(message => {
    const replay = message.providerReplay;
    if (!replay?.anthropic) return message;
    return { ...message, providerReplay: { ...replay, anthropic: { ...replay.anthropic, input: inputs.get(replay) ?? [] } } };
  });
}

/** Put a cache breakpoint at the end of `prefix`, exactly where the request that
 * ended there had its rolling one: the last block of its last user message,
 * before the per-turn context. Stored messages are copied, never edited. */
function markRoundEnd(prefix: any[], cacheControl: any, volatileHeader: string): void {
  let at = prefix.length - 1;
  while (at >= 0 && (prefix[at].role !== 'user' || !Array.isArray(prefix[at].content))) at -= 1;
  if (at < 0) return;
  const content = prefix[at].content.slice();
  let block = content.length - 1;
  while (block > 0 && content[block].type === 'text' && content[block].text.startsWith(volatileHeader)) block -= 1;
  content[block] = { ...content[block], cache_control: cacheControl };
  prefix[at] = { ...prefix[at], content };
}

/** Store each accepted request's new input once. Reassemble the same prefix
 * in any model worker, even if this round's image pruning or prompt changed.
 * Stored inputs are never edited; old screenshots are swapped for a note only
 * in the assembled request (see staleImageCutoff). */
export function prepareAnthropicContinuation(
  body: any, headers: Record<string, string>, messages: ChatMessage[],
  model: string, provider: string, account: string, volatileHeader: string,
) {
  const rounds = continuationRounds(messages, model, provider, account);
  const previous = rounds.at(-1);
  const root = rounds[0]?.anthropic?.base;
  const anchor = previous ? body.messages.findIndex((m: any) => m.content === previous.blocks) : -1;
  const systemHash = digest(body.system);
  const last = body.messages.at(-1);
  const volatile = Array.isArray(last?.content) ? last.content.at(-1) : null;
  const volatileHash = volatile?.text?.startsWith(volatileHeader) ? digest(volatile.text) : '';
  let start = 0;
  if (root && anchor >= 0 && previous?.anthropic) {
    const suffix = body.messages.slice(anchor + 1);
    const active = toolDefinitions(root.tools);
    const prefix: any[] = [];
    let usesInlineTools = false;
    const { stored, sizes, cutoffAfter } = storedImages(rounds);
    const cutoff = cutoffAfter(rounds.length);
    // Mark where the previous request ended: a round with many parallel tool
    // calls is longer than the 20 blocks the cache lookup scans back.
    // When this request swaps more screenshots for notes, the prefix changes at
    // the first one instead. Mark the end of the round before it, so everything
    // earlier is still read from cache, and the same spot for the next rewrite.
    const previousCutoff = cutoffAfter(rounds.length - 1);
    const marked = new Set<number>(cutoff > previousCutoff ? [] : [rounds.length - 1]);
    if (cutoff > previousCutoff) {
      for (const first of [previousCutoff, cutoff]) {
        let seen = 0;
        marked.add(sizes.findIndex(round => (seen += round.length) > first) - 1);
      }
    }
    const rolling = Array.isArray(last?.content) ? last.content.find((block: any) => block.cache_control)?.cache_control : null;
    let seenImages = 0;
    for (const [roundIndex, round] of rounds.entries()) {
      for (const [messageIndex, message] of round.anthropic!.input.entries()) {
        const images = stored[roundIndex][messageIndex];
        prefix.push(withImageNotes(message, images, cutoff - seenImages));
        seenImages += images.length;
        if (message.role !== 'system') continue;
        for (const block of message.content) {
          if (block.type === 'tool_addition') {
            active.set(block.tool.definition.name, block.tool.definition);
            usesInlineTools = true;
          }
          if (block.type === 'tool_removal') {
            active.delete(block.tool.name);
            usesInlineTools = true;
          }
        }
      }
      if (rolling && marked.has(roundIndex)) markRoundEnd(prefix, rolling, volatileHeader);
      prefix.push({ role: 'assistant', content: round.blocks });
    }
    if (volatileHash && volatileHash === previous.anthropic.volatileHash) {
      suffix[suffix.length - 1] = { ...last, content: last.content.slice(0, -1) };
    }
    const current = toolDefinitions(body.tools);
    const changes: any[] = [];
    for (const name of active.keys()) {
      if (!current.has(name)) changes.push({ type: 'tool_removal', tool: { type: 'tool_reference', name } });
    }
    for (const [name, definition] of current) {
      if (JSON.stringify(active.get(name)) !== JSON.stringify(definition)) {
        changes.push({ type: 'tool_addition', tool: { type: 'tool_definition', definition } });
      }
    }
    if (usesInlineTools || changes.length) addAnthropicBeta(headers, 'inline-tools-2026-09-15');
    if (systemHash !== previous.anthropic.systemHash) {
      for (const block of body.system || []) if (block.type === 'text') changes.push(withoutCacheControl(block));
    }
    if (changes.length) suffix.push({ role: 'system', content: changes });
    body.messages = prefix.concat(suffix);
    body.system = root.system;
    // Four breakpoints at most: the system one already covers the tools.
    body.tools = root.tools?.map(withoutCacheControl);
    start = prefix.length;
  }
  const stableTools = body.tools;
  const stableSystem = body.system;
  return (): NonNullable<ProviderReplay['anthropic']> => {
    // A provider quota retry can explicitly replace the prefix. The accepted
    // request becomes a new root, and drop_block handles earlier signatures.
    const base = start === 0 || stableTools !== body.tools || stableSystem !== body.system;
    const input = body.messages.slice(base ? 0 : start).map((m: any) => ({
      ...m, content: Array.isArray(m.content) ? m.content.map(withoutCacheControl) : m.content,
    }));
    return { ...(base ? { base: { system: body.system, tools: body.tools } } : {}), input, systemHash, volatileHash };
  };
}
