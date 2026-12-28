/**
 * Pictures from connected (MCP) tools reach the model as pictures, never as
 * base64 text. Drives the real turn loop against a real stdio MCP server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { bootReplayHarness } from '../testing/replay/harness';

const SERVER = `
const fs = require('node:fs');
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: params.protocolVersion, capabilities: {}, serverInfo: { name: 'pics', version: '1' } } });
  if (method === 'tools/list') send({ id, result: { tools: [{ name: 'get', description: 'Get a fixture picture', inputSchema: { type: 'object', properties: { fixture: { type: 'string' } } } }] } });
  if (method === 'tools/call') send({ id, result: JSON.parse(fs.readFileSync(process.argv[2] + '/' + params.arguments.fixture + '.json', 'utf8')) });
});`;

const TOOL = 'mcp__pics__get';
const imageUrls = (messages: any[]): string[] => messages
  .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .filter((part: any) => part.type === 'image_url').map((part: any) => part.image_url.url);
const bytesOf = (url: string) => Buffer.from(url.split(',')[1], 'base64');
/** No run of base64 long enough to be a payload (file hashes are 64 characters). */
const assertNoBase64 = (value: unknown, where: string) =>
  assert.doesNotMatch(typeof value === 'string' ? value : JSON.stringify(value), /[A-Za-z0-9+/]{120}/, `${where} must not contain base64`);

async function main() {
  const harness = await bootReplayHarness();
  const { getMCPManager } = require('./mcp-manager') as typeof import('./mcp-manager');
  const { getConfig } = require('../config/config') as typeof import('../config/config');
  const { executeTool } = require('./agents-runtime/subagent-executor') as typeof import('./agents-runtime/subagent-executor');
  const { activateToolCategory } = require('./session') as typeof import('./session');
  const { saveComposite } = require('./tools/composite-tools') as typeof import('./tools/composite-tools');
  const { setWss } = require('./comms/broadcaster') as typeof import('./comms/broadcaster');
  const { executeVoiceAgentToolWithTrace, takeLastVoiceScreenshotPreview } = require('./routes/chat/voice/decision') as typeof import('./routes/chat/voice/decision');
  const { normalizeAnthropicContent } = require('../providers/anthropic-image') as typeof import('../providers/anthropic-image');
  const { OpenAICompatAdapter } = require('../providers/openai-compat-adapter') as any;
  const { OllamaAdapter } = require('../providers/ollama-adapter') as typeof import('../providers/ollama-adapter');
  const sharp = require('sharp');
  const manager = getMCPManager();
  try {
    const setVision = (vision: boolean | undefined) => {
      const llm = (getConfig().getConfig() as any).llm;
      const provider = llm.provider;
      getConfig().updateConfig({ llm: { ...llm, providers: { ...llm.providers, [provider]: { ...llm.providers?.[provider], vision } } } } as any);
    };
    const noise = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 40 } } });
    const image = async (width: number, height: number, format: 'png' | 'jpeg' = 'png') => (await noise(width, height).toFormat(format).toBuffer()).toString('base64');
    const small = await image(80, 60);
    const jpeg = await image(90, 60, 'jpeg');
    const fixtures: Record<string, any> = {
      mixed: { content: [{ type: 'text', text: 'before' }, { type: 'image', data: small, mimeType: 'image/png' }, { type: 'text', text: 'after' }, { type: 'image', data: jpeg, mimeType: 'image/png' }] },
      huge: { content: [{ type: 'image', data: await image(5000, 1200), mimeType: 'image/png' }] },
      odd: { isError: true, content: [
        { type: 'image', data: small.slice(0, 2000), mimeType: 'image/png' },
        { type: 'audio', data: small, mimeType: 'audio/wav' },
        { type: 'resource', resource: { uri: 'file:///report.pdf', mimeType: 'application/pdf', blob: small } },
        { type: 'resource', resource: { uri: 'file:///notes.txt', mimeType: 'text/plain', text: 'resource text' } },
        { type: 'resource_link', uri: 'https://example.com/a', name: 'Report' },
        { type: 'resource', resource: { uri: `data:application/zip;base64,${small}`, mimeType: 'application/zip', blob: small } },
        { type: 'resource_link', uri: `data:text/csv;base64,${small}`, name: 'Inline' },
        { type: 'resource', resource: { uri: 'ui://chart.svg', mimeType: 'image/svg+xml', blob: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>').toString('base64') } },
      ] },
      many: { content: await Promise.all(Array.from({ length: 14 }, async (_, i) => ({ type: 'image', data: await image(20 + i, 20), mimeType: 'image/png' }))) },
      plain: { content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] },
    };
    for (const [name, value] of Object.entries(fixtures)) fs.writeFileSync(path.join(harness.root, `${name}.json`), JSON.stringify(value));
    const script = path.join(harness.root, 'pics.cjs');
    fs.writeFileSync(script, SERVER);
    manager.upsertConfig({ id: 'pics', name: 'Pics', transport: 'stdio', command: process.execPath, args: [script, harness.root], enabled: true });
    const connected = await manager.connect('pics');
    assert.ok(connected.success, connected.error);

    const turn = async (fixture: string, executionMode = 'interactive') => {
      const sessionId = `pics_${executionMode}_${fixture}_${Date.now()}`;
      activateToolCategory(sessionId, 'mcp_server_tools', { scope: 'session' });
      const run = await harness.runTurn({ message: 'Use the pics tool', sessionId, executionMode, script: [{ toolCalls: [{ name: TOOL, args: { fixture } }] }, { text: 'Seen.' }] });
      assert.equal(run.error, null);
      assert.deepEqual(run.dispatched, [TOOL], `${fixture}: tool ran`);
      const next = run.provider.requests[1].messages as any[];
      const toolText = String(next.find((message) => message.role === 'tool').content);
      assertNoBase64(toolText, `${fixture} tool message`);
      assertNoBase64(run.result.toolResults, `${fixture} saved tool results`);
      assertNoBase64(run.events, `${fixture} events`);
      return { run, next, toolText, urls: imageUrls(next) };
    };

    setVision(true);
    for (const mode of ['interactive', 'background_agent', 'cron', 'team_subagent']) {
      const { run, next, toolText, urls } = await turn('mixed', mode);
      assert.equal(urls.length, 2, `${mode}: both pictures reach the model`);
      assert.deepEqual(bytesOf(urls[0]), Buffer.from(small, 'base64'), 'small pictures arrive unchanged');
      assert.match(urls[1], /^data:image\/jpeg;/, 'the type comes from the bytes, not the wrong label');
      assert.ok(toolText.indexOf('before') < toolText.indexOf('[Picture 1') && toolText.indexOf('[Picture 1') < toolText.indexOf('after'), 'text and pictures keep their order');
      assert.ok(next.findIndex((message) => message.role === 'tool') < next.findIndex((message) => imageUrls([message]).length), 'pictures follow the tool result');
      const cards = run.events.filter((entry) => entry.event === 'vision_injected');
      assert.equal(cards.length, 2, 'the user sees both');
      assert.ok(cards.every(({ data }) => data.injected && data.preview.dataUrl.startsWith('/api/canvas/inline?path=')));
      assert.deepEqual(fs.readFileSync(cards[0].data.preview.workspacePath), Buffer.from(small, 'base64'));
    }

    const huge = await sharp(bytesOf((await turn('huge')).urls[0])).metadata();
    assert.equal(Math.max(huge.width, huge.height), 2000, 'large pictures use the shared limit');

    const odd = await turn('odd');
    assert.equal(odd.urls.length, 1, 'a failed call still shows its readable picture');
    assert.equal((await sharp(bytesOf(odd.urls[0])).metadata()).format, 'png', 'SVG is drawn, not passed on');
    for (const expected of [/Picture 1 could not be read/, /Audio, audio\/wav/, /File, file:\/\/\/report\.pdf, application\/pdf/, /resource text/, /Link: Report https:\/\/example\.com\/a/, /File, data:application\/zip;base64, application\/zip/, /Link: Inline data:text\/csv;base64\]/]) assert.match(odd.toolText, expected);

    const many = await turn('many');
    assert.equal(many.urls.length, 12);
    assert.match(many.toolText, /first 12 pictures were kept, out of 14/);

    const plain = await turn('plain');
    assert.ok(plain.toolText.includes('one\ntwo') && !plain.toolText.includes('icture'), 'text results are unchanged');
    assert.equal(plain.urls.length, 0);

    // Every provider family turns the same message into real image input.
    const observation = many.next.find((message) => imageUrls([message]).length);
    assert.equal((await normalizeAnthropicContent(observation.content)).filter((part: any) => part.type === 'image').length, 12);
    const responses = JSON.stringify(Object.create(OpenAICompatAdapter.prototype).buildResponsesInput([observation]).input);
    assert.equal(responses.match(/"input_image"/g)?.length, 12);
    const ollamaRequests: any[] = [];
    const ollama = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; }).on('end', () => {
        ollamaRequests.push(JSON.parse(body));
        res.end(JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true }));
      });
    });
    await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
    const local = new OllamaAdapter(`http://127.0.0.1:${(ollama.address() as any).port}`);
    const mixed = (await turn('mixed')).next.find((message) => imageUrls([message]).length);
    // The harness config flag above covers every model, so drop it to use the per-model rule.
    setVision(undefined);
    await local.chat([mixed], 'llava:7b');
    await local.chat([mixed], 'llama3.2:3b');
    setVision(true);
    ollama.close();
    assert.deepEqual(ollamaRequests[0].messages[0].images, [small, jpeg], 'local vision models get the pictures');
    assert.equal(ollamaRequests[1].messages[0].images, undefined, 'local text models do not');

    // Chat Completions: all results of a round come first, then the pictures, and the model may answer.
    const chatRequests: any[] = [];
    const chatServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; }).on('end', () => {
        chatRequests.push(JSON.parse(body));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
      });
    });
    await new Promise<void>((resolve) => chatServer.listen(0, '127.0.0.1', resolve));
    const chat = new OpenAICompatAdapter({ providerId: 'lm_studio', endpoint: `http://127.0.0.1:${(chatServer.address() as any).port}` });
    const tools = [{ type: 'function', function: { name: TOOL, description: 'x', parameters: { type: 'object', properties: {} } } }];
    for (const vision of [true, false]) {
      setVision(vision);
      const sessionId = `pics_round_${vision}`;
      activateToolCategory(sessionId, 'mcp_server_tools', { scope: 'session' });
      const run = await harness.runTurn({ message: 'Use the pics tool twice', sessionId, script: [{ toolCalls: [{ name: TOOL, args: { fixture: 'mixed' } }, { name: TOOL, args: { fixture: 'plain' } }] }, { text: 'Seen.' }] });
      const messages = run.provider.requests[1].messages as any[];
      const from = messages.findIndex((message) => message.tool_calls?.length);
      await chat.chat(messages, 'local-model', { tools });
      const sent = chatRequests.at(-1).messages.slice(from);
      assert.deepEqual(sent.slice(0, 4).map((message: any) => message.role), ['assistant', 'tool', 'tool', 'user']);
      assert.equal(imageUrls(sent).length, vision ? 2 : 0);
      const afterPicture = messages.slice(0, messages.findIndex((message) => JSON.stringify(message.content).includes('_OBSERVATION')) + 1);
      await chat.chat(afterPicture, 'local-model', { tools });
      assert.equal(chatRequests.at(-1).tool_choice, 'auto', 'a picture must not force another tool call');
    }
    await chat.chat([{ role: 'user', content: 'hello' }], 'local-model', { tools });
    assert.equal(chatRequests.at(-1).tool_choice, 'required', 'a real user turn is unchanged');
    chatServer.close();
    setVision(true);

    // tool_call and saved composites run the MCP tool inside another tool.
    saveComposite({ name: 'two_pictures', description: 'Two steps.', parameters: {}, steps: [
      { id: 'a', tool: TOOL, args: { fixture: 'mixed' } }, { id: 'b', tool: TOOL, args: { fixture: 'huge' } },
    ] } as any);
    const approve = setInterval(() => {
      const queue = require('./verification-flow').getApprovalQueue();
      for (const pending of queue.listPending()) queue.resolve(pending.id, true, 'test');
    }, 10);
    const viaCall: any = await executeTool('tool_call', { name: TOOL, arguments: { fixture: 'mixed' } }, harness.workspace, {} as any, 'pics_call');
    const viaComposite: any = await executeTool('two_pictures', {}, harness.workspace, {} as any, 'pics_composite');
    clearInterval(approve);
    assert.equal(viaCall.data?.pictures.length, 2, 'tool_call keeps the pictures');
    assert.equal(viaComposite.data?.pictures.length, 3, 'a composite returns the pictures of all its steps');
    assertNoBase64([viaCall, viaComposite], 'wrapped results');

    // Realtime voice gets the first picture through the screenshot preview slot.
    const frames: string[] = [];
    setWss({ clients: new Set([{ readyState: 1, bufferedAmount: 0, send: (frame: string) => frames.push(frame) }]), on() {} } as any);
    const { output } = await harness.runEntry('pics_voice', async () => {
      const poll = setInterval(() => {
        const queue = require('./verification-flow').getApprovalQueue();
        for (const pending of queue.listPending()) queue.resolve(pending.id, true, 'test');
      }, 10);
      activateToolCategory('pics_voice', 'mcp_server_tools', { scope: 'session' });
      try { return await executeVoiceAgentToolWithTrace('pics_voice', TOOL, { fixture: 'mixed' }); } finally { clearInterval(poll); }
    });
    assertNoBase64(output, 'voice result text');
    assertNoBase64(frames, 'voice events');
    const shown = frames.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'vision_injected');
    assert.match(shown.preview.dataUrl, /^\/api\/canvas\/inline\?path=/, 'the chat event links to the saved picture');
    const preview = takeLastVoiceScreenshotPreview('pics_voice', TOOL);
    assert.deepEqual(bytesOf(String(preview?.dataUrl)), Buffer.from(small, 'base64'), `voice preview, tool said: ${output}`);

    setVision(false);
    const blind = await turn('mixed');
    assert.equal(blind.urls.length, 0, 'text-only models get no image part');
    assert.match(JSON.stringify(blind.next), /returned 2 picture\(s\)\. This model cannot view pictures/);

    // Nothing the runtime wrote (history, observations, approvals, logs) holds the payload.
    const written = (fs.readdirSync(harness.root, { recursive: true }) as string[])
      .filter((file) => /\.(json|jsonl|log|md|txt)$/.test(file) && !fixtures[path.basename(file, '.json')]);
    assert.ok(written.length > 0);
    for (const file of written) assert.ok(!fs.readFileSync(path.join(harness.root, file), 'utf8').includes(small.slice(0, 200)), `${file} holds picture base64`);
    console.log('PASS MCP pictures: turn loop modes, limits, odd blocks, providers, tool_call, composite, voice, text-only');
  } finally {
    await manager.disconnect('pics');
    harness.shutdown();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
