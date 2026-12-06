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

// The agent timeline command and desktop bridge traverse one reversible history.
state.normalizeCreativeMode = () => 'video';
runInNewContext(section(desktop, 'function applyCreativeTimelineCommand(', '// ── Composition (multi-clip timeline)'), state);
context.applyCreativeTimelineCommand = state.applyCreativeTimelineCommand;
const history = action => command('timeline', {action: `composition_${action}`});
const snap = () => JSON.stringify(bridge.getComposition().clips);
const splitState = snap();
assert.equal((await history('history')).undoCount, 4); // add, trim, move, split
bridge.history('undo');
assert.equal(bridge.getComposition().clips.length, 1);
await history('undo');
assert.equal(bridge.getComposition().clips[0].inMs, 1000);
bridge.selectClip(clip.id);
assert.throws(() => bridge.trimClip(clip.id, 'head', 99999));
bridge.moveClip(clip.id, {atMs:1000});
assert.equal((await history('history')).redoCount, 2);
bridge.history('redo'); await history('redo');
assert.equal(snap(), splitState);
const {sourceFrameAt} = await import('../web-ui/src/components/creative/editor/preview/sourceMonitor.js');
const frame = t => sourceFrameAt(bridge.getComposition(), t);
assert.equal(frame(0).seconds, 1); assert.equal(frame(999).clip.id, clip.id);
assert.equal(frame(1000).clip.id, right.id); assert.equal(frame(1000).seconds, 2);
assert.equal(frame(2000), null); assert.equal(frame(500).seconds, 1.5);
// Branch from an undone move without replacing the split IDs used by the export fixture.
bridge.moveClip(right.id, {atMs:1500}); bridge.history('undo');
bridge.trimClip(right.id, 'tail', 1800);
assert.equal((await history('history')).redoCount, 0);
await history('undo'); assert.equal(snap(), splitState);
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

assert.equal(bridge.history('history').undoCount, 0, 'reopened document must not inherit history');
assert.throws(()=>bridge.history('undo'), /No timeline edit/);

// Clip edits and legacy audio coexist. Snapshotting must not destroy the live document.
const {snapshotEditorTimeline} = await import('../web-ui/src/components/creative/editor/preview/timelineAudio.js');
const scene = {durationMs:2500,elements:[{id:'voice',type:'audio',meta:{source:'voice.wav',startMs:800,endMs:2100,trimStartMs:200}}],captions:[{startMs:1000,endMs:1500,text:'test'}]};
const composition = {durationMs:1000,clips:[],audioTracks:[{source:'voice.wav'},{source:'music.wav'}]};
const mixed = snapshotEditorTimeline(composition,scene);
assert.deepEqual(mixed.audioTracks,[{source:'music.wav'}]);
assert.equal(mixed.meta.editorAudio[0].durationMs,1300);
assert.equal(mixed.meta.editorAudio[0].trimStartMs,200);
assert.equal(mixed.meta.editorScene.captions[0].text,'test');
assert.equal(mixed.durationMs,2500);
assert.equal(composition.audioTracks.length,2);

// Agent captions are first-class Captions-panel entries, including explicit zero time.
Object.assign(state,{creativeSceneDoc:{elements:[],captions:[]},creativeTimelineMs:800,getCreativeTimelineDurationMs:()=>2500,commitCreativeCommandDoc(doc){state.creativeSceneDoc=doc;}});
const sub = await command('timeline',{action:'caption',text:'Editor caption',startMs:0,clipDurationMs:900});
assert.equal(sub.startMs,0);
assert.equal(sub.endMs,900);
assert.equal(state.creativeSceneDoc.captions[0].id,sub.captionId);
assert.equal(state.creativeSceneDoc.elements.length,0);

// A mounted caption must still exist after its model turn refreshes the chat.
let mountedDoc = { elements: [], captions: [] };
state.window.prometheusCreativeEditor.getScene = () => mountedDoc;
state.window.prometheusCreativeEditor.applySceneEdit = (op, opts) => {
  assert.equal(op.op, 'set-scene');
  assert.equal(opts.refreshCaptions, true);
  mountedDoc = { ...mountedDoc, ...op.patch };
};
const mountedCaption = await command('timeline', { action:'caption', text:'Mounted caption', startMs:1000, clipDurationMs:2000 });
assert.equal(mountedDoc.captions[0].id, mountedCaption.captionId);
assert.equal(mountedDoc.captions[0].endMs, 3000);
const refreshScene = section(desktop, '    const hasLocalVideoEdit =', '    sess.creativeSelectedId = s.creativeSelectedId');
const afterRefresh = (sess, s) => { runInNewContext(refreshScene, { sess, s }); return sess.creativeSceneDoc; };
const emptyDoc = { elements: [], captions: [] };
const local = { creativeMode:'video', videoSceneIntentionallyEmpty:false, creativeSceneDoc:mountedDoc };
assert.equal(afterRefresh(local, {}), mountedDoc);
assert.equal(afterRefresh(local, { creativeSceneDoc:emptyDoc }), mountedDoc);
assert.equal(afterRefresh({ ...local, videoSceneIntentionallyEmpty:true, creativeSceneDoc:emptyDoc }, { creativeSceneDoc:mountedDoc }), emptyDoc);
assert.equal(afterRefresh({ creativeMode:'video' }, { creativeSceneDoc:emptyDoc }), emptyDoc);
assert.equal(afterRefresh({ ...local, creativeMode:'image' }, {}), null);
console.log('[shared editor] mounted caption invalidation and session-scoped refresh ownership passed');
