import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-result-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = root;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function main() {
  const { renderMcpResultContent } = require('./mcp-result-content') as typeof import('./mcp-result-content');
  const media = require('./media-analysis-preview') as typeof import('./media-analysis-preview');

  // Text results stay exactly as they were.
  assert.deepEqual(await renderMcpResultContent([{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }], root), { text: 'one\ntwo' });
  assert.deepEqual(await renderMcpResultContent(undefined, root), { text: '' });

  // A picture is saved and named, never pasted into the text as base64.
  const shot = await renderMcpResultContent([{ type: 'text', text: 'Screenshot taken' }, { type: 'image', data: PNG, mimeType: 'image/jpeg' }], root);
  assert.ok(!shot.text.includes(PNG.slice(0, 20)));
  assert.match(shot.text, /^Screenshot taken\n\[image 1: temp\/mcp-images\/.+\.png\]$/, 'the type comes from the bytes, not the label');
  const saved = shot.data!.visual_inputs[0].path;
  assert.equal(fs.readFileSync(saved).toString('base64'), PNG);

  // Bytes that are no picture would make the provider reject the whole request.
  const broken = await renderMcpResultContent([{ type: 'image', data: Buffer.from('<svg/>').toString('base64'), mimeType: 'image/png' }], root);
  assert.equal(broken.data, undefined);
  assert.match(broken.text, /not shown/);

  // Embedded files used to vanish ("(empty result)"); audio used to be raw base64.
  const mixed = await renderMcpResultContent([
    { type: 'resource', resource: { uri: 'file:///notes.md', text: 'the notes' } },
    { type: 'resource_link', uri: 'https://example.com/a', name: 'A' },
    { type: 'resource', resource: { uri: 'file:///a.png', mimeType: 'image/png', blob: PNG } },
    { type: 'audio', data: 'QUJD'.repeat(50), mimeType: 'audio/wav' },
  ], root);
  assert.match(mixed.text, /the notes/);
  assert.match(mixed.text, /\[A: https:\/\/example\.com\/a\]/);
  assert.ok(!mixed.text.includes('QUJDQUJD'));
  assert.equal(mixed.data!.visual_inputs.length, 1);

  const many = await renderMcpResultContent(Array.from({ length: 10 }, () => ({ type: 'image', data: PNG })), root);
  assert.equal(many.data!.visual_inputs.length, 8);

  // The real executor hands the picture on, and the chat turns it into an image part for the model.
  const { getMCPManager } = require('./mcp-manager') as typeof import('./mcp-manager');
  (getMCPManager() as any).callTool = async () => ({ content: [{ type: 'image', data: PNG, mimeType: 'image/png' }], isError: false });
  const { platformCapabilityExecutor } = require('./agents-runtime/capabilities/platform-executor') as typeof import('./agents-runtime/capabilities/platform-executor');
  const name = 'mcp__demo__screenshot';
  const result: any = await platformCapabilityExecutor.execute({ name, args: {}, workspacePath: root, deps: {}, sessionId: 'mcp_result_test' } as any);
  assert.equal(result.error, false, result.result);
  assert.equal(media.isMediaObservation(name, result), true);
  const message: any = await media.buildDirectMediaObservationMessage(name, result);
  assert.equal(message.content.filter((part: any) => part.type === 'image_url').length, 1);
  assert.match(message.content.find((part: any) => part.type === 'image_url').image_url.url, /^data:image\/png;base64,/);
  assert.equal(media.isMediaObservation(name, { data: undefined }), false, 'a text-only MCP result is not a picture');
  assert.equal(media.isMediaObservation('read_file', result), false);
  console.log('mcp-result-content regression: ok');
}

main().then(() => { fs.rmSync(root, { recursive: true, force: true }); process.exit(0); }, (error) => { console.error(error); process.exit(1); });
