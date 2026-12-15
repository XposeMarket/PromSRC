// Nov 16 2026: one flyer image stayed in a vision task's history and was
// re-sent on all 38 later calls (~90 MB of request bodies, heap 1.5 -> 2.5 GB).
import assert from 'node:assert/strict';
import type { ChatMessage } from './LLMProvider';
import {
  DEFAULT_HISTORY_IMAGE_KEEP, FIRST_VIEW_BYTES, FIRST_VIEW_OVERFLOW, FIRST_VIEW_OVERSIZE, PRUNED_IMAGE_TEXT,
  imageWireBytes, isRuntimeImageMessage, pruneHistoryImages,
} from './history-image-prune';

const img = (tag: string) => ({ type: 'image_url' as const, image_url: { url: `data:image/png;base64,${tag}${'A'.repeat(2000)}` } });
const vision = (tag: string): ChatMessage => ({ role: 'user', content: [img(tag), { type: 'text', text: `[SYSTEM: Browser screenshot ${tag}]` }] as any });
const tool = (id: string): ChatMessage => ({ role: 'tool', tool_call_id: id, content: 'ok' });
const asst = (id: string): ChatMessage => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'browser_vision_screenshot', arguments: '{}' } }] as any });
const count = (msgs: ChatMessage[]) => JSON.stringify(msgs).split('data:image/png;base64,').length - 1;

assert.equal(DEFAULT_HISTORY_IMAGE_KEEP, 2);

// 1. A long tool loop with 6 screenshots keeps the newest 2, notes the rest.
{
  const history: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'review the flyers' },
  ];
  for (let i = 1; i <= 6; i += 1) history.push(asst(`c${i}`), tool(`c${i}`), vision(`s${i}`));
  const before = JSON.stringify(history);
  const result = pruneHistoryImages(history, 2);
  assert.equal(result.totalImages, 6);
  assert.equal(result.prunedImages, 4);
  assert.equal(count(result.messages), 2);
  const kept = JSON.stringify(result.messages);
  assert.ok(kept.includes('s6') && kept.includes('s5') && !kept.includes(`s4${'A'}`));
  assert.equal(kept.split(PRUNED_IMAGE_TEXT).length - 1, 4);
  // Order, roles, tool pairing and the [SYSTEM:] label text are untouched.
  assert.equal(result.messages.length, history.length);
  assert.deepEqual(result.messages.map((m) => m.role), history.map((m) => m.role));
  assert.ok(kept.includes('[SYSTEM: Browser screenshot s1]'));
  // Input is never mutated.
  assert.equal(JSON.stringify(history), before);
  // Deterministic (prompt-cache prefix stays stable across calls).
  assert.equal(JSON.stringify(pruneHistoryImages(history, 2).messages), kept);
}

// 2. The user's own attachments in the latest real user turn are protected.
{
  const history: ChatMessage[] = [
    { role: 'user', content: [{ type: 'text', text: 'compare these' }, img('u1'), img('u2'), img('u3')] as any },
    asst('a'), tool('a'), vision('v1'),
    asst('b'), tool('b'), vision('v2'),
    asst('c'), tool('c'), vision('v3'),
  ];
  const result = pruneHistoryImages(history, 2);
  const out = JSON.stringify(result.messages);
  for (const t of ['u1', 'u2', 'u3', 'v3', 'v2']) assert.ok(out.includes(`${t}AAAA`), `kept ${t}`);
  assert.ok(!out.includes('v1AAAA'), 'oldest screenshot pruned');
  assert.equal(result.prunedImages, 1);
}

// 3. Older user attachments (previous turns) are prunable once newer images exist.
{
  const history: ChatMessage[] = [
    { role: 'user', content: [img('old1'), { type: 'text', text: 'first' }] as any },
    { role: 'assistant', content: 'seen' },
    { role: 'user', content: [img('old2'), { type: 'text', text: 'second' }] as any },
    { role: 'assistant', content: 'seen' },
    { role: 'user', content: 'now just text' },
    asst('x'), tool('x'), vision('n1'), asst('y'), tool('y'), vision('n2'),
  ];
  const out = JSON.stringify(pruneHistoryImages(history, 2).messages);
  assert.ok(out.includes('n1AAAA') && out.includes('n2AAAA'));
  assert.ok(!out.includes('old1AAAA') && !out.includes('old2AAAA'));
}

// 4. Nested tool_result images (Anthropic-shaped history) are counted and pruned.
{
  const nested = (t: string): ChatMessage => ({ role: 'tool', tool_call_id: t, content: [{ type: 'tool_result', tool_use_id: t, content: [img(t), { type: 'text', text: 'shot' }] }] as any });
  const history: ChatMessage[] = [{ role: 'user', content: 'go' }, nested('t1'), nested('t2'), nested('t3')];
  const r = pruneHistoryImages(history, 2);
  assert.equal(r.totalImages, 3);
  assert.equal(r.prunedImages, 1);
  assert.ok(!JSON.stringify(r.messages).includes('t1AAAA'));
}

// 5. Nothing to prune -> same array instance; keep=0 disables.
{
  const history: ChatMessage[] = [{ role: 'user', content: 'hi' }, vision('only')];
  assert.equal(pruneHistoryImages(history, 2).messages, history);
  const many: ChatMessage[] = [vision('a'), vision('b'), vision('c')];
  assert.equal(pruneHistoryImages(many, 0).messages, many);
  assert.deepEqual(pruneHistoryImages([], 2), { messages: [], totalImages: 0, prunedImages: 0 });
}

// 6. Size: 20 x 2.4 MB screenshots shrink to ~2 images worth.
{
  const big = (t: string): ChatMessage => ({ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${t}${'B'.repeat(2_400_000)}` } }, { type: 'text', text: `[SYSTEM: shot ${t}]` }] as any });
  const history: ChatMessage[] = [{ role: 'user', content: 'go' }];
  for (let i = 0; i < 20; i += 1) history.push(asst(`k${i}`), tool(`k${i}`), big(`k${i}`));
  const before = JSON.stringify(history).length;
  const after = JSON.stringify(pruneHistoryImages(history, 2).messages).length;
  assert.ok(before > 48_000_000 && after < 5_000_000, `before ${before} after ${after}`);
}

// 7. End to end through the real Anthropic adapter: the body actually sent
// carries only the newest 2 images, and requestBytes matches the sent body.
async function adapterE2E(): Promise<void> {
  const { AnthropicAdapter } = await import('./anthropic-adapter');
  const adapter = new AnthropicAdapter({ providerId: 'anthropic', apiKey: 'test' } as any);
  (adapter as any).buildHeaders = () => ({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'test' });
  // Real PNG so normalizeAnthropicImage accepts it.
  const sharp = (await import('sharp')).default;
  const png = async (seed: number) => (await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: seed * 30, g: 10, b: 10 } } }).png().toBuffer()).toString('base64');
  const history: ChatMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'review the flyers' }];
  for (let i = 1; i <= 5; i += 1) {
    history.push(asst(`e${i}`), tool(`e${i}`));
    history.push({ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${await png(i)}` } }, { type: 'text', text: `[SYSTEM: Browser screenshot e${i}]` }] as any });
  }
  let sent = '';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    sent = String(init?.body || '');
    return new Response(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as any;
  try {
    await adapter.chat(history, 'claude-haiku-5-5');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const body = JSON.parse(sent);
  const imageBlocks = JSON.stringify(body.messages).split('"type":"image"').length - 1;
  assert.equal(imageBlocks, 2, `adapter sent ${imageBlocks} images`);
  assert.equal(JSON.stringify(body.messages).split(PRUNED_IMAGE_TEXT).length - 1, 3);
  assert.ok(JSON.stringify(body.messages).includes('[SYSTEM: Browser screenshot e5]'));
}

// 6. Runtime-injected user turns never take the protected (real user) slot.
const attachments3 = (): ChatMessage => ({ role: 'user', content: [img('p1'), img('p2'), img('p3'), { type: 'text', text: 'look at these' }] as any });
{
  // (i) string "[SYSTEM: ...]" runtime message after the user's attachments.
  const history: ChatMessage[] = [attachments3(), asst('a'), tool('a'), { role: 'user', content: '[SYSTEM: tool categories refreshed: browser_automation]' }];
  const r = pruneHistoryImages(history, 2);
  assert.equal(r.prunedImages, 0, 'string [SYSTEM: message stole protection');
  assert.ok(JSON.stringify(r.messages).includes('p1AAAA'));
}
{
  // (ii) bracket-tag array runtime message carrying an image.
  const media: ChatMessage = { role: 'user', content: [{ type: 'text', text: '[MEDIA_DIRECT_OBSERVATION]\nVisual inputs from browser_vision_screenshot.' }, img('m1')] as any };
  const history: ChatMessage[] = [attachments3(), asst('a'), tool('a'), media];
  const r = pruneHistoryImages(history, 2);
  assert.equal(r.prunedImages, 0, '[MEDIA_DIRECT_OBSERVATION] stole protection');
  const out = JSON.stringify(r.messages);
  assert.ok(out.includes('p1AAAA') && out.includes('p2AAAA') && out.includes('p3AAAA'));
}
// (iii) unmarked continuation-guard strings pushed as role user.
for (const guard of [
  'Do not finalize yet. This is an explicit /visual command.',
  'Do not finalize yet: a declared plan is still in progress.',
  'Continue the active user request from the completed results above.',
]) {
  const history: ChatMessage[] = [attachments3(), asst('a'), tool('a'), { role: 'user', content: guard }];
  const r = pruneHistoryImages(history, 2);
  assert.equal(r.prunedImages, 0, `guard "${guard.slice(0, 30)}" stole protection`);
}
// 7. Age bound: unprotected images age out after maxAge assistant messages.
{
  const shot: ChatMessage = { role: 'tool', tool_call_id: 'shot', content: [img('one'), { type: 'text', text: 'screenshot' }] as any };
  const iterations = (n: number): ChatMessage[] => {
    const out: ChatMessage[] = [];
    for (let i = 1; i <= n; i += 1) out.push(asst(`it${i}`), tool(`it${i}`));
    return out;
  };
  // (iv) one screenshot, then 38 image-free iterations -> pruned.
  const long = pruneHistoryImages([{ role: 'user', content: 'check the page' }, shot, ...iterations(38)], 2);
  assert.equal(long.totalImages, 1);
  assert.equal(long.prunedImages, 1, 'single screenshot must age out');
  assert.ok(!JSON.stringify(long.messages).includes('oneAAAA'));
  // (v) one screenshot, then 3 assistant messages -> kept.
  const short = pruneHistoryImages([{ role: 'user', content: 'check the page' }, shot, ...iterations(3)], 2);
  assert.equal(short.prunedImages, 0);
  assert.ok(JSON.stringify(short.messages).includes('oneAAAA'));
  // (vi) real user attachment, then 38 iterations -> kept (protected).
  const attached: ChatMessage = { role: 'user', content: [img('att'), { type: 'text', text: 'here is the flyer' }] as any };
  const user = pruneHistoryImages([attached, ...iterations(38)], 2);
  assert.equal(user.prunedImages, 0, 'real user attachment must never age out');
  assert.ok(JSON.stringify(user.messages).includes('attAAAA'));
  // maxAge 0 disables the age bound.
  const noAge = pruneHistoryImages([{ role: 'user', content: 'check the page' }, shot, ...iterations(38)], 2, 0);
  assert.equal(noAge.prunedImages, 0);
}

// User-typed bracket prefixes are real user turns; only [SYSTEM: ...] and
// SNAKE_CASE runtime tags count as injected.
{
  const { isRuntimeUserMessage } = require('./history-image-prune');
  assert.equal(isRuntimeUserMessage({ role: 'user', content: '[URGENT] look at these' }), false);
  assert.equal(isRuntimeUserMessage({ role: 'user', content: '[TODO] compare' }), false);
  assert.equal(isRuntimeUserMessage({ role: 'user', content: '[SYSTEM: Tool categories activated]' }), true);
  assert.equal(isRuntimeUserMessage({ role: 'user', content: [{ type: 'text', text: '[MEDIA_DIRECT_OBSERVATION]\nx' }] }), true);
  assert.equal(isRuntimeUserMessage({ role: 'user', content: '[ATTACHMENT_VISION_SUMMARY]\nx' }), true);
}

const direct = (...images: any[]): ChatMessage => ({ role: 'user', content: [
  { type: 'text', text: '[MEDIA_DIRECT_OBSERVATION]\nVisual inputs from analyze_image.' }, ...images,
] });
{
  const group = [attachments3(), asst('read'), tool('read'), direct(img('a'), img('b'), img('c')),
    vision('d'), { role: 'tool', tool_call_id: 'read', content: [{ type: 'tool_result', content: [img('e'), img('f')] }] } as any];
  const before = JSON.stringify(group);
  assert.equal(pruneHistoryImages(group, 2).messages, group);
  assert.equal(count(pruneHistoryImages([...group, asst('next')], 2).messages), 5);
  assert.equal(count(pruneHistoryImages([...group, { role: 'user', content: 'next' }], 2).messages), 2);
  assert.equal(JSON.stringify(group), before);
  const overflow = [...group, direct(img('g'), img('h'), img('i'))];
  const limited = pruneHistoryImages(overflow, 2);
  assert.equal(count(limited.messages), 11);
  assert.ok(JSON.stringify(limited.messages).includes(FIRST_VIEW_OVERFLOW));
  assert.deepEqual(pruneHistoryImages(overflow, 2), limited);
  assert.equal(pruneHistoryImages(overflow, 0).messages, overflow);
  const big = { type: 'input_image', image_url: 'B'.repeat(7 * 1024 * 1024) };
  // Newest first: the final small image and the second 7 MiB fit; only the
  // first 7 MiB (which would pass 12 MiB) is omitted.
  const byteCap = pruneHistoryImages([asst('a'), direct(big, big, img('small'))], 2);
  assert.equal(byteCap.prunedImages, 1);
  const capParts = byteCap.messages[1].content as any[];
  assert.equal(capParts[1].text, FIRST_VIEW_OVERFLOW);
  assert.equal(capParts[2], big);
  assert.ok(capParts[3].image_url.url.includes('small'));
  // A too-large newer image is skipped, not a stop: older smaller ones still fit.
  const skip = pruneHistoryImages([asst('a'), direct(img('old1'), img('old2'), big, big)], 2);
  const skipParts = skip.messages[1].content as any[];
  assert.equal(skip.prunedImages, 1);
  assert.equal(skipParts[3].text, FIRST_VIEW_OVERFLOW);
  assert.equal(skipParts[4], big);
  assert.ok(skipParts[1].image_url.url.includes('old1') && skipParts[2].image_url.url.includes('old2'));
}

// First view is selected newest-first: a 10-image fresh group shows images 3-10
// in original order and marks 1-2 explicitly; the next assistant step keeps
// only the newest 2 shown (9-10).
{
  const ten = Array.from({ length: 10 }, (_, n) => img(`g${n + 1}x`));
  const first = [{ role: 'user', content: 'compare all' } as ChatMessage, asst('r'), tool('r'), direct(...ten)];
  const r = pruneHistoryImages(first, 2);
  const parts = (r.messages[3].content as any[]).slice(1);
  assert.deepEqual(parts.slice(0, 2).map((p: any) => p.text), [FIRST_VIEW_OVERFLOW, FIRST_VIEW_OVERFLOW]);
  for (let n = 2; n < 10; n += 1) assert.equal(parts[n], ten[n], `image ${n + 1} shown in order`);
  assert.equal(r.prunedImages, 2);
  const next = pruneHistoryImages([...first, asst('n')], 2);
  const nextParts = (next.messages[3].content as any[]).slice(1);
  assert.deepEqual(nextParts.filter((p: any) => p.type === 'image_url'), [ten[8], ten[9]], 'keep the newest 2 that were shown');
  assert.deepEqual(nextParts.slice(0, 2).map((p: any) => p.text), [FIRST_VIEW_OVERFLOW, FIRST_VIEW_OVERFLOW], 'never-shown images stay omitted');
  assert.equal(nextParts.filter((p: any) => p.text === PRUNED_IMAGE_TEXT).length, 6);
  // Saved references are runtime images too, nested tool results count in order.
  const saved: ChatMessage = { role: 'user', content: [{ type: 'text', text: '[SAVED_REFERENCE_OBSERVATION] Flyer\nVersion 1.' }, img('ref1x'), img('ref2x'), img('ref3x')] as any };
  const nested: ChatMessage = { role: 'tool', tool_call_id: 'r', content: [{ type: 'tool_result', tool_use_id: 'r', content: [img('nest1x'), img('nest2x')] }] as any };
  const mixed = [{ role: 'user', content: 'go' } as ChatMessage, asst('r'), nested, saved];
  assert.equal(pruneHistoryImages(mixed, 2).prunedImages, 0, 'five fresh images all shown');
  const later = JSON.stringify(pruneHistoryImages([...mixed, asst('z')], 2).messages);
  assert.ok(later.includes('ref3xAAA') && later.includes('ref2xAAA') && !later.includes('ref1xAAA') && !later.includes('nest2xAAA'));
}

// Oversized / unknown forms. One image above the hard byte limit is never sent,
// with its own note, and does not consume the batch; supported reference forms
// (https URLs, source.url) are tiny on the wire and are kept as they are.
{
  const huge = { type: 'image_url', image_url: { url: `data:image/png;base64,${'H'.repeat(13 * 1024 * 1024)}` } };
  const https = { type: 'image_url', image_url: { url: 'https://example.invalid/shot.png' } };
  const sourceUrl = { type: 'image', source: { type: 'url', url: 'https://example.invalid/ref.jpg' } };
  const responsesForm = { type: 'input_image', image_url: 'https://example.invalid/r.png' };
  const unknownSmall = { type: 'image', source: { type: 'file', file_id: 'file_123' } };
  const unknownHuge = { type: 'image', source: { type: 'bytes', bytes: 'U'.repeat(13 * 1024 * 1024) } };
  const r = pruneHistoryImages([asst('a'), direct(huge, https, sourceUrl, responsesForm, unknownSmall, unknownHuge, img('after'))], 2);
  const parts = (r.messages[1].content as any[]).slice(1);
  assert.equal(parts[0].text, FIRST_VIEW_OVERSIZE, 'newest oversize image gets an explicit omission');
  assert.equal(parts[1], https);
  assert.equal(parts[2], sourceUrl);
  assert.equal(parts[3], responsesForm);
  assert.equal(parts[4], unknownSmall, 'an unfamiliar small form is measured, not rejected');
  assert.equal(parts[5].text, FIRST_VIEW_OVERSIZE, 'an unfamiliar form can never bypass the byte limit');
  assert.equal(parts[6].image_url.url.includes('after'), true);
  assert.equal(r.prunedImages, 2);
  // Later steps never resurrect an over-limit image through keep-newest.
  const huger = pruneHistoryImages([asst('a'), direct(img('before'), huge), asst('b')], 2);
  const hugerParts = (huger.messages[1].content as any[]).slice(1);
  assert.equal(hugerParts[1].text, FIRST_VIEW_OVERSIZE);
  for (const result of [direct(huge), { ...tool('a'), content: [huge] } as ChatMessage]) {
    for (const between of [[], [asst('b')]]) {
      const input: ChatMessage[] = [asst('a'), result, ...between, { role: 'user', content: [{ type: 'text', text: 'steer' }, huge] as any }];
      const replay = pruneHistoryImages(input, 2).messages;
      assert.equal((replay[1].content as any[]).at(-1).text, FIRST_VIEW_OVERSIZE);
      assert.equal(replay.at(-1), input.at(-1), 'authored upload protected');
      assert.equal(pruneHistoryImages(input, 0).messages, input);
    }
  }
  assert.ok(hugerParts[0].image_url.url.includes('before'));
  assert.ok(imageWireBytes(huge) > FIRST_VIEW_BYTES && imageWireBytes(unknownHuge) > FIRST_VIEW_BYTES);
  assert.ok(imageWireBytes(https) < 100 && imageWireBytes(unknownSmall) < 100);
}

// Message eligibility is exact. Only tool results after the last assistant and
// messages with a runtime image tag get a first view; a person's own caption
// that looks like a tag is a real user turn and its upload stays protected.
{
  const tagged: ChatMessage = { role: 'user', content: [{ type: 'text', text: '[BUG_REPORT] compare these' }, img('up1x'), img('up2x'), img('up3x')] as any };
  assert.equal(isRuntimeImageMessage(tagged), false);
  const { isRuntimeUserMessage } = require('./history-image-prune');
  assert.equal(isRuntimeUserMessage(tagged), false, 'an upload with a tag-like caption is the real user turn');
  assert.equal(isRuntimeUserMessage({ role: 'user', content: '[ATTACHMENT_VISION_SUMMARY]\nx' }), true, 'text-only runtime notes keep the broad match');
  for (const tag of ['[SYSTEM: Browser screenshot]', '[MEDIA_DIRECT_OBSERVATION]\nx', '[SAVED_REFERENCE_OBSERVATION] t', '[CREATIVE_DIRECT_FRAME_OBSERVATION]\nx', '[CREATIVE_REFERENCE_FRAME_OBSERVATION]\nx']) {
    assert.equal(isRuntimeImageMessage({ role: 'user', content: [{ type: 'text', text: tag }, img('t')] }), true, tag);
  }
  assert.equal(isRuntimeImageMessage({ role: 'user', content: [{ type: 'text', text: '[MEDIA_DIRECT_OBSERVATIONS] spoof' }, img('t')] }), false);
  const history: ChatMessage[] = [tagged];
  for (let i = 0; i < 5; i += 1) history.push(asst(`b${i}`), tool(`b${i}`), vision(`bs${i}`));
  const out = JSON.stringify(pruneHistoryImages(history, 2).messages);
  for (const t of ['up1x', 'up2x', 'up3x']) assert.ok(out.includes(`${t}AAAA`), `upload ${t} kept`);
  // A tool result that precedes the last assistant is history, not a first view.
  const old: ChatMessage = { role: 'tool', tool_call_id: 'o', content: [img('o1x'), img('o2x'), img('o3x')] as any };
  const r = pruneHistoryImages([{ role: 'user', content: 'go' }, asst('o'), old, { role: 'assistant', content: 'thinking out loud' }], 2);
  assert.equal(r.prunedImages, 1);
  assert.ok(!JSON.stringify(r.messages).includes('o1xAAAA'));
}

async function freshWire() {
  const { AnthropicAdapter } = await import('./anthropic-adapter');
  const { OpenAICodexAdapter } = await import('./openai-codex-adapter');
  const { OpenAICompatAdapter } = await import('./openai-compat-adapter');
  const sharp = (await import('sharp')).default;
  const images = await Promise.all([1,2,3,4,5,6,7,8,9,10].map(async n => {
    const bytes = await sharp({create:{width:8,height:8,channels:3,background:{r:n*20,g:0,b:0}}}).png().toBuffer();
    return {type:'image_url', image_url:{url:`data:image/png;base64,${bytes.toString('base64')}`}};
  }));
  const anthropic = new AnthropicAdapter({providerId:'anthropic',apiKey:'test'} as any);
  (anthropic as any).buildHeaders = () => ({'content-type':'application/json'});
  const codex = new OpenAICodexAdapter('offline');
  (codex as any).getHeaders = async () => ({'Content-Type':'application/json'});
  const compat = new OpenAICompatAdapter({providerId:'openai',endpoint:'https://example.invalid',apiKey:'test'});
  const original = globalThis.fetch;
  try {
    for (const [client, model] of [[anthropic,'claude-haiku-5-5'],[codex,'gpt-6.3-astra'],[compat,'gpt-4o']] as const) {
      let body: any;
      globalThis.fetch = async (_url, init) => {
        body = JSON.parse(String(init?.body));
        if (client === codex) return new Response('data: '+JSON.stringify({type:'response.completed',response:{output:[{type:'message',content:[{type:'output_text',text:'ok'}]}]}})+'\n\n');
        return Response.json({id:'m',type:'message',role:'assistant',model,content:[{type:'text',text:'ok'}],stop_reason:'end_turn',choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}],usage:{input_tokens:1,output_tokens:1}});
      };
      // 6 separate direct messages fit the first view; 10 images in one group
      // overflow it: the newest 8 (3-10) go out in original order and 1-2 carry
      // an explicit note on the wire, then only the newest 2 shown (9-10) remain.
      for (const [size, firstView, after] of [[6, [1,2,3,4,5,6], [5,6]], [10, [3,4,5,6,7,8,9,10], [9,10]]] as const) {
        const group = size === 6 ? images.slice(0, 6).map(i => direct(i)) : [direct(...images)];
        const history: ChatMessage[] = [{role:'user',content:'compare'}, asst('batch'), tool('batch'), ...group];
        for (const next of [false,true]) {
          await client.chat(next ? [...history, asst('next'), tool('next')] : history, model);
          const parts = (body.input || body.messages).flatMap((m:any) => Array.isArray(m.content) ? m.content : []);
          const colors = [];
          for (const p of parts.filter((x:any) => ['image_url','input_image','image'].includes(x.type))) {
            const data = p.source?.data || (p.image_url?.url || p.image_url).split(',')[1];
            colors.push(Math.round((await sharp(Buffer.from(data,'base64')).raw().toBuffer())[0]/20));
          }
          assert.deepEqual(colors, next ? after : firstView, `${model} ${size} next=${next}`);
          assert.equal(JSON.stringify(body).split(FIRST_VIEW_OVERFLOW).length - 1, size - firstView.length, `${model} ${size} overflow notes`);
        }
        console.log(`${model}: verified ordered wire images ${firstView.join(',')} then ${after.join(',')}`);
      }
    }
  } finally { globalThis.fetch = original; }
}

adapterE2E().then(freshWire).then(() => {
  console.log('history-image-prune regression: PASS');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
