// Screenshots must not be uploaded again on every later tool round.
//
// The thinking continuation rebuilds each request from the inputs stored for
// earlier rounds, so the request-time image pruning (history-image-prune.ts)
// no longer reached old screenshots: round N sent N-1 of them. This drives the
// real adapter through a long browser-style turn with a stubbed fetch.
import assert from 'node:assert/strict';
import { AnthropicAdapter } from './anthropic-adapter';
import { CONTINUATION_STALE_IMAGE_SLACK, staleImageCutoff, trimMessagesForModelWorker } from './anthropic-tool-continuation';
import { DEFAULT_HISTORY_IMAGE_KEEP, FIRST_VIEW_OVERFLOW, manifestHistory, pruneHistoryImages, PRUNED_IMAGE_TEXT, trimPrunedImages } from './history-image-prune';
import type { ChatMessage } from './LLMProvider';

// A real 1x1 PNG: the adapter drops image data it cannot decode.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const image = { type: 'image_url', image_url: { url: PNG } };
const tools = [{ type: 'function', function: { name: 'browser_click', description: 'click', parameters: { type: 'object', properties: {} } } }];
const count = (value: unknown, needle: string) => JSON.stringify(value).split(needle).length - 1;
const withoutMarkers = (value: any) => JSON.parse(JSON.stringify(value, (key, val) => key === 'cache_control' ? undefined : val));

/** A model worker gets a trimmed copy of the messages. Its request must match the
 * one built from the full messages byte for byte, and the originals stay whole. */
async function chatFullAndTrimmed(adapter: AnthropicAdapter, body: () => any, messages: ChatMessage[], options: any) {
  const before = JSON.stringify(messages);
  const trimmed = JSON.parse(JSON.stringify(trimMessagesForModelWorker(messages)));
  assert.equal(JSON.stringify(messages), before, 'trimming never edits the caller\'s messages');
  await adapter.chat(trimmed, 'claude-fable-5-2', options);
  const fromWorker = JSON.stringify(body());
  const result = await adapter.chat(messages, 'claude-fable-5-2', options);
  assert.equal(fromWorker, JSON.stringify(body()), 'the trimmed copy builds the same request');
  return { result, images: count(trimmed, '"data":"') + count(trimmed, 'data:image/') };
}

/** An adapter prunes a trimmed copy exactly as it would prune the original, whatever
 * the order of text and images and however often one image object is reused. */
function trimmedHistoryPrunesTheSame() {
  const shots = Array.from({ length: 10 }, (): ChatMessage => ({ role: 'tool', content: [{ type: 'image_url', image_url: { url: PNG } }] }));
  assert.equal(manifestHistory('chatgpt', shots), shots, 'ChatGPT Web keeps the full history');
  assert.deepEqual(manifestHistory('claude-fable-5-2', shots), pruneHistoryImages(shots).messages);
  assert.equal(count(manifestHistory('claude-fable-5-2', shots), 'data:image/'), DEFAULT_HISTORY_IMAGE_KEEP);
  let state = 7;
  const pick = (n: number) => { state = (state * 48271) % 2147483647; return state % n; };
  const texts = ['[SYSTEM: Browser screenshot]', '[MEDIA_DIRECT_OBSERVATION] shots', '[BUG_REPORT] look', 'please compare', 'Do not finalize yet'];
  let trimmedImages = 0;
  const large = 'x'.repeat(5 * 1024 * 1024); // three of these pass the per-request byte limit
  for (let run = 0; run < 1000; run += 1) {
    const messages: any[] = Array.from({ length: 2 + pick(16) }, () => {
      const role = ['user', 'user', 'tool', 'assistant'][pick(4)];
      if (role === 'assistant') return { role, content: 'next', tool_calls: [{ id: 'a' }] };
      const images = Array.from({ length: [0, 1, 1, 3, 10][pick(5)] }, () => ({
        type: 'image_url', image_url: { url: pick(12) ? 'x'.repeat(10 + pick(50)) : large },
      }));
      if (!images.length) return { role, content: texts[pick(5)] };
      const parts: any[] = pick(4) ? images : [{ type: 'tool_result', tool_use_id: 'a', content: images }, images[0]];
      parts.splice(pick(parts.length + 1), 0, { type: 'text', text: texts[pick(5)] });
      return { role, content: parts };
    });
    const expected = pruneHistoryImages(messages);
    const trimmed = trimPrunedImages(messages);
    assert.deepEqual(pruneHistoryImages(trimmed), expected, `history ${run}`);
    trimmedImages += expected.prunedImages;
    assert.equal(count(trimmed, '"trimmedBytes"'), expected.prunedImages, `history ${run}: every unsent image is left out`);
  }
  assert.ok(trimmedImages > 1000, 'the histories exercise pruning');

  // Found in review: a note placed before the runtime tag hid it on a second pruning pass.
  const image = { type: 'image_url', image_url: { url: 'x' } };
  const tag = { type: 'text', text: '[MEDIA_DIRECT_OBSERVATION]' };
  const history: any[] = [
    { role: 'user', content: [image] }, { role: 'user', content: [image, tag] },
    { role: 'assistant', content: 'next' }, { role: 'user', content: [tag, image, image] },
  ];
  assert.deepEqual(pruneHistoryImages(trimPrunedImages(history)), pruneHistoryImages(history));

  // Found in review: one image object used as an attachment and in a tool result.
  const block = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
  const shared = block('shared');
  const [message] = trimMessagesForModelWorker([{
    role: 'assistant', content: '', tool_calls: [{ id: 'b' }],
    providerReplay: { model: 'm', provider: 'anthropic', account: 'a', blocks: [], anthropic: { base: {}, input: [
      { role: 'user', content: [shared, { type: 'tool_result', tool_use_id: 'a', content: [shared, block('2'), block('3')] }] },
    ] } },
  }] as any);
  const content = message.providerReplay!.anthropic!.input[0].content;
  assert.deepEqual(content[0], shared, 'the attachment stays whole');
  assert.deepEqual(content[1].content[0], { type: 'image', trimmedBytes: 'shared'.length });
}

async function main() {
  trimmedHistoryPrunesTheSame();
  // The adapter reads its image policy from the environment; pin the defaults for this fixture.
  Object.assign(process.env, {
    PROMETHEUS_HISTORY_IMAGE_KEEP: '2', PROMETHEUS_HISTORY_IMAGE_MAX_AGE: '4',
    PROMETHEUS_CONTINUATION_IMAGE_SLACK: '8', PROMETHEUS_CONTINUATION_IMAGE_SLACK_BYTES: '4000000',
  });
  const adapter = new AnthropicAdapter({ providerId: 'anthropic', apiKey: 'test-not-a-secret' } as any);
  const originalFetch = globalThis.fetch;
  let request: any;
  let response: any;
  globalThis.fetch = (async (_url: any, init: any) => {
    request = JSON.parse(String(init?.body));
    return Response.json(response);
  }) as any;

  try {
    const ROUNDS = 24;
    // The person attached one mock-up; every tool round then adds one screenshot. Their
    // caption looks like a runtime tag on purpose: it must not make the attachment prunable.
    const messages: ChatMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '[BUG_REPORT] Match the site to this mock-up.' }, image] as any },
    ];
    const sent: number[] = [];
    let previous: any[] = [];
    let steps = 0;
    for (let round = 1; round <= ROUNDS; round += 1) {
      response = {
        content: [
          { type: 'thinking', thinking: '', signature: `sig-${round}` },
          { type: 'tool_use', id: `tool_${round}`, name: 'browser_click', input: { round } },
        ],
        stop_reason: 'tool_use',
      };
      const { result, images: workerImages } = await chatFullAndTrimmed(adapter, () => request, messages, { think: 'high', max_tokens: 256, tools });
      const wire = withoutMarkers(request.messages);
      // At most what is sent, plus the attachment and newest screenshots held as chat messages.
      assert.ok(workerImages <= count(wire, '"type":"image"') + 1 + DEFAULT_HISTORY_IMAGE_KEEP, `round ${round}: worker copy carries ${workerImages} images`);

      assert.equal(count(wire[0], '"type":"image"'), 1, `round ${round}: the person's own attachment must stay`);
      const screenshots = count(wire, '"type":"image"') - 1;
      sent.push(screenshots);
      assert.equal(count(wire, '"type":"thinking"'), round - 1, `round ${round}: every earlier thinking block is replayed`);
      assert.ok(
        screenshots <= DEFAULT_HISTORY_IMAGE_KEEP + CONTINUATION_STALE_IMAGE_SLACK,
        `round ${round}: ${screenshots} screenshots sent, bound is ${DEFAULT_HISTORY_IMAGE_KEEP + CONTINUATION_STALE_IMAGE_SLACK}`,
      );
      if (round > 1 && screenshots > sent[round - 2]) {
        // Between rewrites the request only grows, so cache and thinking stay valid.
        assert.deepEqual(wire.slice(0, previous.length), previous, `round ${round}: prefix must be unchanged`);
      } else if (round > 1) {
        steps += 1;
        assert.ok(count(wire, PRUNED_IMAGE_TEXT) > 0, `round ${round}: rewritten screenshots leave a note`);
      }
      previous = wire;

      // Model-worker IPC hands the adapter a serialized copy every round.
      messages.push(structuredClone(result.message));
      if (round % 2) {
        messages.push({ role: 'tool', tool_call_id: `tool_${round}`, content: [{ type: 'text', text: `clicked ${round}` }, image] as any });
      } else {
        messages.push({ role: 'tool', tool_call_id: `tool_${round}`, content: `clicked ${round}` });
        messages.push({ role: 'user', content: [{ type: 'text', text: '[SYSTEM: screenshot attached]' }, image] as any });
      }
    }
    assert.ok(steps >= 2 && steps <= 4, `expected a few stepped rewrites in ${ROUNDS} rounds, got ${steps} (${sent.join(',')})`);
    assert.ok(sent.at(-1)! < ROUNDS - 1, `last round sent ${sent.at(-1)} screenshots; unbounded would be ${ROUNDS - 1}`);

    // The cutoff is a pure function of the stored rounds.
    const one = (rounds: number) => Array.from({ length: rounds }, () => [1]);
    assert.equal(staleImageCutoff(one(9), 2, 8, 1e9), 0, 'below the slack nothing is rewritten');
    assert.equal(staleImageCutoff(one(10), 2, 8, 1e9), 8, 'at the slack every stale image goes at once');
    assert.equal(staleImageCutoff(one(17), 2, 8, 1e9), 8, 'and then it holds until the next step');
    assert.equal(staleImageCutoff(one(18), 2, 8, 1e9), 16);
    for (let rounds = 1; rounds < 40; rounds += 1) {
      assert.ok(staleImageCutoff(one(rounds), 2) <= staleImageCutoff(one(rounds + 1), 2), 'cutoff never moves back');
    }
    // Large images (a 2-3 MB flyer) trip the byte bound long before the count bound.
    const flyer = (rounds: number) => Array.from({ length: rounds }, () => [3_000_000]);
    assert.equal(staleImageCutoff(flyer(3), 2, 8, 4_000_000), 0);
    assert.equal(staleImageCutoff(flyer(4), 2, 8, 4_000_000), 2);
    // PROMETHEUS_HISTORY_IMAGE_KEEP=0 turns image pruning off everywhere.
    assert.equal(staleImageCutoff(one(50), 0), 0);
    // A round that brought more than `keep` images (a large fresh group) moves the
    // cutoff at once; rounds of up to `keep` images keep the stepped slack.
    const group = (n: number) => Array.from({ length: n }, () => 1);
    assert.equal(staleImageCutoff([group(6), group(6), group(6)], 0), 0);
    assert.equal(staleImageCutoff([group(6)], 2, 8, 1e9), 4);
    assert.equal(staleImageCutoff([group(6), group(6)], 2, 8, 1e9), 10);
    assert.equal(staleImageCutoff([group(6), group(1), group(1)], 2, 8, 1e9), 4, 'small rounds after it hold');
    assert.equal(staleImageCutoff([group(1), group(2), group(2)], 2, 8, 1e9), 0, 'a round of exactly keep is not large');
    assert.equal(staleImageCutoff([group(1), group(3)], 2, 8, 1e9), 2);
    console.log(`anthropic image continuation regression passed (screenshots sent per round: ${sent.join(',')})`);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/**
 * #1232: Claude Fable 5.2 with think:high replays stored rounds verbatim. Direct
 * media observations ("[MEDIA_DIRECT_OBSERVATION]", 6 images each) were never
 * treated as runtime images there, so every request re-sent all earlier groups:
 * 6, then 12, then 18 images. Drives the real adapter (offline, stubbed fetch)
 * through direct, saved-reference, screenshot, nested tool-result and
 * over-limit groups, checking the wire and the stored providerReplay.
 */
async function directObservationReplay() {
  const sharp = (await import('sharp')).default;
  let shade = 0;
  const png = async () => {
    shade += 1;
    const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: shade % 256, g: (shade * 7) % 256, b: 40 } } }).png().toBuffer();
    return { type: 'image_url', image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } };
  };
  const pngs = (n: number) => Promise.all(Array.from({ length: n }, png));
  const direct = async (n: number): Promise<ChatMessage> => ({ role: 'user', content: [
    { type: 'text', text: '[MEDIA_DIRECT_OBSERVATION]\nVisual inputs from analyze_image.' }, ...(await pngs(n)),
  ] as any });
  const saved = async (n: number): Promise<ChatMessage> => ({ role: 'user', content: [
    { type: 'text', text: '[SAVED_REFERENCE_OBSERVATION] Flyer set\nVersion 2.' }, ...(await pngs(n)),
  ] as any });
  const screenshot = async (): Promise<ChatMessage> => ({ role: 'user', content: [await png(), { type: 'text', text: '[SYSTEM: Browser screenshot]' }] as any });

  // What arrives after each request (r1 .. r8); r9 gets text only.
  const groups: Array<(id: string) => Promise<ChatMessage[]>> = [
    async id => [{ role: 'tool', tool_call_id: id, content: 'analyzed' }, await direct(6)],
    async id => [{ role: 'tool', tool_call_id: id, content: 'analyzed' }, await direct(6)],
    async id => [{ role: 'tool', tool_call_id: id, content: 'analyzed' }, await direct(6)],
    async id => [{ role: 'tool', tool_call_id: id, content: 'opened' }, await saved(3)],
    async id => [{ role: 'tool', tool_call_id: id, content: 'clicked' }, await screenshot()],
    async id => [{ role: 'tool', tool_call_id: id, content: [{ type: 'text', text: 'captured' }, await png()] as any }],
    async id => [{ role: 'tool', tool_call_id: id, content: 'analyzed' }, await direct(10)],
    async id => [{ role: 'tool', tool_call_id: id, content: 'done' }],
  ];
  //            r1 r2 r3 r4 r5 r6 r7 r8  r9
  const expected = [0, 6, 8, 8, 5, 3, 4, 12, 2];

  const adapter = new AnthropicAdapter({ providerId: 'anthropic', apiKey: 'test-not-a-secret' } as any);
  const originalFetch = globalThis.fetch;
  let request: any;
  let response: any;
  globalThis.fetch = (async (_url: any, init: any) => {
    request = JSON.parse(String(init?.body));
    return Response.json(response);
  }) as any;
  try {
    const messages: ChatMessage[] = [{ role: 'user', content: 'Compare every product shot and flyer.' }];
    const results: any[] = [];
    const wires: any[][] = [];
    for (let round = 1; round <= expected.length; round += 1) {
      response = {
        content: [
          { type: 'thinking', thinking: '', signature: `direct-sig-${round}` },
          { type: 'tool_use', id: `direct_${round}`, name: 'browser_click', input: { round } },
        ],
        stop_reason: 'tool_use',
      };
      const { result } = await chatFullAndTrimmed(adapter, () => request, messages, { think: 'high', max_tokens: 256, tools });
      const wire = withoutMarkers(request.messages);
      wires.push(wire);
      results.push(result);
      assert.equal(count(wire, '"type":"thinking"'), round - 1, `round ${round}: every earlier thinking block is replayed`);
      assert.equal(count(wire, '"type":"image"'), expected[round - 1], `round ${round}: images on the wire (${wires.map(w => count(w, '"type":"image"')).join(',')})`);
      // Stored replay exists and is the accepted request's new input.
      const replay = result.message.providerReplay;
      assert.ok(replay?.anthropic?.input?.length, `round ${round}: providerReplay stored`);
      assert.equal(replay.model, 'claude-fable-5-2');
      messages.push(structuredClone(result.message));
      if (round <= groups.length) messages.push(...await groups[round - 1](`direct_${round}`));
    }
    // r7 only added one screenshot: small batches keep the append-only prefix.
    assert.deepEqual(wires[6].slice(0, wires[5].length), wires[5], 'small batch keeps the cached prefix');
    // r8 wire: the 10-image group sends the newest 8 (3-10) in order; the two
    // oldest carry explicit notes ahead of them.
    const r8 = JSON.stringify(wires[7].at(-1));
    assert.equal(count(wires[7].at(-1), '"type":"image"'), 8);
    assert.equal(count(wires[7].at(-1), FIRST_VIEW_OVERFLOW), 2);
    assert.ok(r8.lastIndexOf(FIRST_VIEW_OVERFLOW) < r8.indexOf('"type":"image"'), 'oldest two omitted, newest eight shown');
    // Stored inputs are never edited: round 3 still holds its 6 images, round 8
    // its 8 shown images and the 2 overflow notes.
    const stored = (round: number) => (messages.find(m => (m as any).providerReplay?.blocks?.[0]?.signature === `direct-sig-${round}`) as any).providerReplay.anthropic.input;
    assert.equal(count(stored(3), '"type":"image"'), 6);
    assert.equal(count(stored(8), '"type":"image"'), 8);
    assert.equal(count(stored(8), FIRST_VIEW_OVERFLOW), 2);
    // r9 replays round 8 with only the newest 2 shown images of that group.
    const shown = stored(8).flatMap((m: any) => Array.isArray(m.content) ? m.content : []).filter((b: any) => b.type === 'image');
    const sentImages = wires[8].flatMap((m: any) => Array.isArray(m.content) ? m.content : [])
      .flatMap((b: any) => b.type === 'tool_result' && Array.isArray(b.content) ? b.content : [b])
      .filter((b: any) => b.type === 'image');
    assert.deepEqual(sentImages, withoutMarkers(shown.slice(-2)));
    assert.ok(count(wires[8], PRUNED_IMAGE_TEXT) >= 6 + 6 + 6 + 3 + 1 + 1 + 6, 'replaced images leave a note');
    // keep=0 disables pruning on replay too: the same history sends every image.
    process.env.PROMETHEUS_HISTORY_IMAGE_KEEP = '0';
    response = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
    await chatFullAndTrimmed(adapter, () => request, messages, { think: 'high', max_tokens: 256, tools });
    assert.equal(count(withoutMarkers(request.messages), '"type":"image"'), 6 * 3 + 3 + 1 + 1 + 8);
    console.log(`direct observation thinking replay passed (images per round: ${wires.map(w => count(w, '"type":"image"')).join(',')})`);
  } finally {
    process.env.PROMETHEUS_HISTORY_IMAGE_KEEP = '2';
    globalThis.fetch = originalFetch;
  }
}

main().then(directObservationReplay).catch(error => { console.error(error); process.exitCode = 1; });
