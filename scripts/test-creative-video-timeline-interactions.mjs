import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

const interactions = read('web-ui', 'src', 'components', 'creative', 'compositionInteractions.js');
const publicInteractions = read('generated', 'public-web-ui', 'static', 'components', 'creative', 'compositionInteractions.js');
const runtime = read('web-ui', 'src', 'components', 'creative', 'featureRuntime.js');
const publicRuntime = read('generated', 'public-web-ui', 'static', 'components', 'creative', 'featureRuntime.js');
const timeline = read('web-ui', 'src', 'components', 'creative', 'editor', 'timeline', 'editor.js');
const importer = read('web-ui', 'src', 'components', 'creative', 'editor', 'assets', 'importer.js');

assert.equal(publicInteractions, interactions, 'public composition interaction module must stay synced');
assert.equal(publicRuntime, runtime, 'public Creative feature runtime must stay synced');

assert.match(runtime, /installCreativeCompositionTimelineInteractions\(\)/, 'lazy Creative runtime must install composition interactions');
assert.match(runtime, /protected mode until `drop`/, 'runtime must document protected drag payload behavior');
assert.match(runtime, /dataTransfer\?\.types\?\.includes\?\.\('text\/ce-asset-id'\)/, 'dragover arming must use the drag type marker without reading protected payload data');

assert.match(interactions, /data-ce-comp-trim="head"/, 'composition clips must receive a head trim handle');
assert.match(interactions, /data-ce-comp-trim="tail"/, 'composition clips must receive a tail trim handle');
assert.match(interactions, /b\.moveClip\?\.\(current\.clipId, \{ atMs:/, 'direct composition drag must persist absolute clip movement');
assert.match(interactions, /b\.trimClip\?\.\(current\.clipId, 'head'/, 'head drag must persist trim edits');
assert.match(interactions, /b\.trimClip\?\.\(current\.clipId, 'tail'/, 'tail drag must persist trim edits');
assert.match(interactions, /lane: 'source-video'/, 'video assets added to sequence must use the source-video lane');
assert.match(interactions, /source: \{ kind: 'source-video', path: String\(asset\.path\) \}/, 'sequence assets must use persisted workspace-relative video paths');
assert.match(interactions, /data-ce-add-sequence/, 'persisted video assets must expose an explicit sequence-add affordance');
assert.match(interactions, /event\.stopImmediatePropagation\(\)[\s\S]*addVideoAssetToSequence/, 'composition-lane drops must not also add duplicate scene clips');
assert.match(interactions, /key === 'delete' \|\| key === 'backspace'/, 'Delete/Backspace must target an active composition clip');
assert.match(interactions, /key === 's'/, 'S split shortcut must target an active composition clip');

assert.ok(
  timeline.includes("e.target.closest?.('[data-ce-comp-action],[data-ce-comp-clip]')) return;"),
  'base timeline intentionally delegates composition pointer interaction to the capture-layer module',
);
assert.match(importer, /path: persisted\?\.path \|\| null/, 'video asset descriptors must retain workspace-relative paths for source-video composition clips');

console.log('[creative-video-timeline-interactions] direct sequence move/trim/drop/keyboard contracts passed');

// Exercise the bridge actually installed by ChatPage, not just the fallback REST bridge.
const { runInNewContext } = await import('node:vm');
const desktop = read('web-ui', 'src', 'pages', 'ChatPage.js');
const section = (text, first, last) => {
  const a = text.indexOf(first), b = text.indexOf(last, a + first.length);
  assert.ok(a >= 0 && b > a, `missing fixture boundary: ${first}`);
  return text.slice(a, b);
};
const state = { window: { activeChatSessionId: 'fixture', currentChatSessionId: undefined, chatSessions: [{id:'fixture'}], prometheusCreativeEditor: { store: { getState: () => ({ timeMs: 1750 }) } } }, creativeComposition: null, creativeTimelineMs: 0, creativeSceneDoc: null, creativeHtmlMotionClip: null, creativeSequenceState: {}, persistActiveChat() {}, renderCreativeWorkspace() {} };
runInNewContext(section(desktop, 'function compositionId(', 'function compositionLint('), state);
runInNewContext(section(interactions, 'async function addVideoAssetToSequence(', 'export function installCreativeCompositionTimelineInteractions').replace('const b = bridge();', 'const b = window.prometheusCreativeCompositionBridge;'), state);
const bridge = state.window.prometheusCreativeCompositionBridge;
let paintedIds = [];
state.window.prometheusCreativeEditor.setCompositionBridge = b => { paintedIds = Array.from(b.getComposition().clips, c => c.id); };
state.window.canvasSequenceOpen = () => { throw Error('must not open picker on add'); };
const clip = await state.addVideoAssetToSequence({type:'video', name:'Fixture', path:'take.mp4', duration:3000}, 0);
assert.equal(clip.source.path, 'take.mp4');
assert.throws(() => bridge.addClip({lane:'source-video', source:{kind:'source-video'}}), /path/);
bridge.trimClip(clip.id, 'head', 1000);
bridge.moveClip(clip.id, { atMs: 0 });
bridge.selectClip(clip.id);
assert.equal(bridge.getPlayheadMs(), 1750);
const { handleCreativeCommandMessage } = await import('../web-ui/src/features/chat/optional/creative-workspace-runtime.js');
let receipt;
const context = {...state, ensureCreativeFeatureRuntime() {}, ensureCreativeCommandSessionActive: () => true, normalizeCreativeMode: () => 'video', isStructuredCreativeMode: () => true, ensureCreativeSceneForMode() {}, sendCreativeCommandResult: (_, r) => {receipt = r;} };
async function command(name, payload) {
  receipt = null;
  await handleCreativeCommandMessage(context, {sessionId:'fixture',command:name,payload});
  assert.ok(receipt?.success); return receipt.data;
}
const {right} = await command('composition_split_at', {clipId:clip.id, atMs:1000});
assert.equal(right.trimStartMs, 2000);
assert.deepEqual(paintedIds, [clip.id, right.id]);
assert.equal(bridge.getComposition().clips[1].id, right.id);
assert.equal((await command('composition_get', {})).composition, state.window.chatSessions[0].creativeComposition);
console.log('[shared editor] manual asset insert, trim, move → agent split/read → same persisted session clips');

// Optional media integration: node --import tsx scripts/test-creative-video-timeline-interactions.mjs --export
if (process.argv.includes('--export')) {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { renderComposition } = require('../src/gateway/creative/renderers/composition_renderer.ts');
  const { resolveRuntimeBinary } = require('../src/runtime/dependencies.ts');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'shared-editor-'));
  const ff = (args) => execFileSync(resolveRuntimeBinary('ffmpeg',{allowPathFallback:true}), ['-v','error',...args], { cwd:dir });
  try {
    ff(['-f','lavfi','-i','color=red:s=160x120:r=24:d=1','-f','lavfi','-i','color=green:s=160x120:r=24:d=1','-f','lavfi','-i','color=blue:s=160x120:r=24:d=1','-f','lavfi','-i','sine=frequency=440:duration=3','-filter_complex','[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]','-map','[v]','-map','3:a','-c:v','libx264','-c:a','aac','take.mp4']);
    const comp = {...bridge.getComposition(), width:160, height:120, frameRate:24};
    await renderComposition({composition:comp,workspacePath:dir,outputPath:path.join(dir,'out.mp4')});
    const probe = JSON.parse(execFileSync(resolveRuntimeBinary('ffprobe',{allowPathFallback:true}), ['-v','error','-show_streams','-show_format','-of','json','out.mp4'], {cwd:dir}));
    assert.ok(Math.abs(Number(probe.format.duration)-2) < 0.12);
    assert.ok(probe.streams.some(s=>s.codec_type==='audio'));
    const pixel = t => ff(['-ss',String(t),'-i','out.mp4','-vframes','1','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-']);
    const a = pixel(0.5), b = pixel(1.5);
    assert.ok(a[1]>a[0]+50 && b[2]>b[0]+100 && b[2]>b[1]+100);
    console.log(`[shared editor export] decoded ${probe.format.duration}s: green then blue; removed red head; audio present`);
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
}

// A source-footage edit is saveable without inventing a named sequence ID.
let checkpoint;
Object.assign(state, {
  api: async (url, req) => { if (req.method === 'POST') { assert.equal(req.body.sessionId, 'fixture'); checkpoint = JSON.parse(JSON.stringify(req.body.composition)); return {success:true}; } return {saved:true,composition:checkpoint}; },
  fetch: async () => ({ok:true,json: async () => ({success:true,sequences:[]})}), showToast() {},
});
state.window.prompt = () => '1';
runInNewContext(section(desktop, 'window.canvasSequenceOpen =', 'window.canvasCompositionRender ='), state);
await bridge.saveSequence();
state.creativeComposition = null;
await bridge.openSequence();
assert.deepEqual(Array.from(bridge.getComposition().clips, c=>c.id), [clip.id,right.id]);
assert.equal(state.creativeSequenceState.id, null);
console.log('[shared editor] unnamed chat checkpoint reopens with both clip IDs');

// Review fixes: background commands, chat-owned named sequences, source path validation.
const snapshot = () => JSON.stringify(bridge.getComposition());
const before = snapshot();
const realFetch = globalThis.fetch;
const bgFetches = [];
globalThis.fetch = async (url) => { bgFetches.push(url); return { ok: true, json: async () => ({ success: true }) }; };
try {
  const bgContext = { ...context, getChatSessionById: () => null, ensureCreativeCommandSessionActive: () => true };
  for (const [name, payload] of [['composition_save', {}], ['composition_render', {}], ['composition_add_clip', { lane: 'source-video', source: { kind: 'source-video', path: 'b.mp4' } }]]) {
    receipt = null;
    await handleCreativeCommandMessage(bgContext, { sessionId: 'other', command: name, payload });
    assert.equal(receipt?.success, false, `${name} from a background chat must be refused`);
    assert.match(receipt.error, /active chat/);
  }
} finally { globalThis.fetch = realFetch; }
assert.deepEqual(bgFetches, [], 'background composition commands must not save or render');
assert.equal(snapshot(), before, 'background composition commands must not touch the active chat timeline');
console.log('[shared editor] background-chat composition commands are refused before reading or writing');

const calls = [];
Object.assign(state, {
  api: async (url, req) => { calls.push(['api', url, req?.method, req?.body?.sessionId]); return { saved: false }; },
  fetch: async (url, req) => { calls.push(['fetch', url, req?.method]); return { ok: true, json: async () => ({ success: true, sequences: [{ id: 'seq-a', title: 'A cut', composition: JSON.parse(before), summary: { clipCount: 2 } }] }) }; },
});
await bridge.openSequence();
assert.equal(state.creativeSequenceState.id, 'seq-a');
assert.equal(state.creativeSequenceState.ownerSessionId, 'fixture');
calls.length = 0;
await bridge.saveSequence();
assert.deepEqual(calls.map(c => c[1]), ['/api/canvas/sequences/seq-a'], 'owner chat saves back to its named sequence');
calls.length = 0;
state.window.activeChatSessionId = 'chat-b';
assert.equal(bridge.getSequenceState().id, null, 'another chat must not see the named sequence');
assert.equal(await bridge.saveSequence(), true);
assert.deepEqual(calls, [['api', '/api/canvas/composition', 'POST', 'chat-b']], 'another chat saves unnamed into its own checkpoint');
state.window.activeChatSessionId = 'fixture';
console.log('[shared editor] named sequence identity stays with the chat that opened it');

for (const bad of ['/etc/x.mp4', 'C:\\x.mp4', '../x.mp4', { toString: () => 'x.mp4' }]) {
  assert.throws(() => bridge.addClip({ lane: 'source-video', source: { kind: 'source-video', path: bad } }), /workspace-relative/);
}
assert.equal(snapshot(), before, 'rejected source paths must not add clips');
console.log('[shared editor] source-video clips require workspace-relative string paths');
