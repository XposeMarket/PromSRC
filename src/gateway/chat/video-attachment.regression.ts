// An attached video used to reach the model only as a file path, so it saw nothing
// until it chose to call analyze_video. It must now arrive as sampled frames on the
// turn (or live steer) that carries it, and must never fail or stall that turn.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-video-attachment-'));
const workspace = path.join(root, 'workspace');
const uploads = path.join(workspace, 'uploads');
fs.mkdirSync(uploads, { recursive: true });
for (const key of ['PROMETHEUS_APP_DATA_DIR', 'PROMETHEUS_DATA_DIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME']) process.env[key] = root;
process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
process.env.PROMETHEUS_MODEL_CALL_WORKERS = '0';
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY']) delete process.env[key];

// require keeps one module graph under tsx, shared with the gateway's own lazy requires.
const { resolveRuntimeBinary } = require('../../runtime/dependencies') as typeof import('../../runtime/dependencies');
const { buildAttachmentRuntimeContext, buildVideoAttachmentContext } = require('./attachment-context') as typeof import('./attachment-context');
const { openVideoAttachments, isVideoAttachment } = require('./video-attachment') as typeof import('./video-attachment');
const { ScriptedProvider } = require('../../testing/replay/scripted-provider') as typeof import('../../testing/replay/scripted-provider');

const ffmpeg = resolveRuntimeBinary('ffmpeg', { allowPathFallback: true });
const make = (name: string, args: string[]): string => {
  const file = path.join(uploads, name);
  execFileSync(ffmpeg, ['-v', 'error', '-y', ...args, file], { windowsHide: true });
  return file;
};
const preview = (file: string) => ({ kind: 'video', name: path.basename(file), workspacePath: file });
const colorAt = async (sheet: { base64: string }, x: number, y: number): Promise<string> => {
  const { data } = await sharp(Buffer.from(sheet.base64, 'base64')).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  return data[0] > 150 && data[2] < 100 ? 'red' : data[2] > 150 && data[0] < 100 ? 'blue' : `rgb(${[...data]})`;
};
const imagesIn = (messages: any[]): any[] => messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((part: any) => part.type === 'image_url' || part.type === 'image');

async function main(): Promise<void> {
  // Red for five seconds, then blue: the second colour is only visible past the middle.
  const clip = make('clip.mp4', ['-f', 'lavfi', '-i', 'color=red:s=640x360:r=10:d=5', '-f', 'lavfi', '-i', 'color=blue:s=640x360:r=10:d=5',
    '-f', 'lavfi', '-i', 'sine=d=10', '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-map', '2:a', '-pix_fmt', 'yuv420p']);
  const silent = make('silent.mp4', ['-f', 'lavfi', '-i', 'color=red:s=360x640:r=10:d=2', '-pix_fmt', 'yuv420p']);
  const soundOnly = make('sound-only.mp4', ['-f', 'lavfi', '-i', 'sine=d=2']);
  // In-app camera recordings are live WebM without a stored length.
  const live = path.join(uploads, 'camera.webm');
  fs.writeFileSync(live, execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x240:r=10', '-t', '6', '-c:v', 'libvpx', '-deadline', 'realtime', '-f', 'webm', '-live', '1', 'pipe:1'], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }));
  const broken = path.join(uploads, 'broken.mp4');
  fs.writeFileSync(broken, Buffer.alloc(50_000, 7));
  const playlist = path.join(uploads, 'playlist.mp4');
  fs.writeFileSync(playlist, `#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n${clip.replace(/\\/g, '/')}\n#EXT-X-ENDLIST\n`);
  const concat = path.join(uploads, 'concat.mp4');
  fs.writeFileSync(concat, "ffconcat version 1.0\nfile 'clip.mp4'\n");

  // Live steers open videos here. Team chat and task recovery share this helper but do not
  // deliver its images with the same message, so for them nothing may change.
  const unopened = await buildAttachmentRuntimeContext([preview(clip)]);
  assert.equal(unopened.visionAttachments.length, 0);
  assert.doesNotMatch(unopened.block, /opened for you/);
  const shared = await buildAttachmentRuntimeContext([preview(clip)], { openVideos: true });
  assert.equal(shared.visionAttachments.length, 2, 'the video reaches the model as images');
  assert.match(shared.block, /samples: you have not seen what happens between them/);
  assert.match(shared.block, /Length: 0:10; 640x360; has sound \(not transcribed\)/);
  assert.match(shared.block, /Workspace path: uploads\/clip\.mp4/);
  assert.equal(await colorAt(shared.visionAttachments[0], 300, 200), 'red', 'first sample is the start');
  assert.equal(await colorAt(shared.visionAttachments[1], 300, 200), 'blue', 'second sheet is past the middle');

  const [quiet] = await openVideoAttachments([{ name: 'silent.mp4', absPath: silent }]);
  assert.equal(quiet.sheets.length, 1);
  assert.match(quiet.lines.join('\n'), /360x640; no sound/);
  const [camera] = await openVideoAttachments([{ name: 'camera.webm', absPath: live }]);
  assert.match(camera.lines.join('\n'), /Length: 0:06[\s\S]*6 samples/, 'length is recovered when the file does not store it');

  const longSound = make('long-sound.mp4', ['-f', 'lavfi', '-i', 'color=red:s=320x240:r=10:d=2', '-f', 'lavfi', '-i', 'sine=d=60', '-pix_fmt', 'yuv420p']);
  const [outlasted] = await openVideoAttachments([{ name: 'long-sound.mp4', absPath: longSound }]);
  assert.match(outlasted.lines.join('\n'), /Length: 1:00[\s\S]*4 samples on 1 image\(s\), at 0:00/, 'sound that outlasts the picture does not hide the picture');

  for (const file of [broken, playlist, concat]) {
    const [result] = await openVideoAttachments([{ name: path.basename(file), absPath: file }]);
    assert.equal(result.sheets.length, 0, `${path.basename(file)} is not opened`);
    assert.match(result.lines.join('\n'), /could not be opened automatically \(unreadable/);
  }
  const [sound] = await openVideoAttachments([{ name: 'sound-only.mp4', absPath: soundOnly }]);
  assert.match(sound.lines.join('\n'), /no picture track/);

  const many = await openVideoAttachments(Array.from({ length: 6 }, (_, index) => ({ name: `clip ${index}.mp4`, absPath: clip })));
  assert.deepEqual(many.map((video) => video.sheets.length), [1, 1, 1, 1, 0, 0], 'several videos share a fixed number of images');
  assert.match(many[5].lines[0], /only the first 4 videos/);

  const startedAt = Date.now();
  const [late] = await openVideoAttachments([{ name: 'clip.mp4', absPath: clip }], { budgetMs: 1 });
  assert.ok(Date.now() - startedAt < 3_000, 'the time budget is enforced');
  assert.match(late.lines.join('\n'), /it took too long/);
  const [cancelled] = await openVideoAttachments([{ name: 'clip.mp4', absPath: clip }], { signal: AbortSignal.abort() });
  assert.equal(cancelled.sheets.length, 0, 'a stopped turn opens nothing');

  for (const budgetMs of [900, 1_500]) {
    const began = Date.now();
    const tight = await openVideoAttachments([{ name: 'a.mp4', absPath: clip }, { name: 'b.mp4', absPath: clip }], { budgetMs });
    assert.ok(Date.now() - began < budgetMs + 700, `sampling and layout both stay inside ${budgetMs} ms`);
    assert.ok(tight.every((video) => video.lines.length > 0));
  }

  assert.deepEqual(await buildVideoAttachmentContext([{ kind: 'image', name: 'a.png' }]), { block: '', sheets: [] });
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  fs.copyFileSync(silent, path.join(project, 'telegram.mp4'));
  // Outside the workspace directly, outside through a link, deleted, and an invalid path.
  const link = path.join(uploads, 'link');
  fs.symlinkSync(project, link, 'junction');
  for (const file of [path.join(project, 'telegram.mp4'), path.join(link, 'telegram.mp4'), path.join(uploads, 'gone.mp4'), `${uploads}/bad\0.mp4`]) {
    const refused = await buildVideoAttachmentContext([preview(file), preview(silent)]);
    assert.equal(refused.sheets.length, 1, 'only the good video is opened');
    assert.match(refused.block, /the file is not available\. You have not seen this video/);
  }
  fs.unlinkSync(link);
  assert.equal((await buildVideoAttachmentContext([preview(path.join(project, 'telegram.mp4'))], { chatWorkspace: project })).sheets.length, 1, 'a chat linked to a project folder can use its own uploads');
  assert.ok(isVideoAttachment({ name: 'IMG_1.MOV' }) && !isVideoAttachment({ name: 'server.ts' }) && !isVideoAttachment({ name: 'voice.webm', mimeType: 'audio/webm' }));

  // Real turns: runInteractiveTurn -> handleChat -> scripted provider.
  const { getConfig } = require('../../config/config') as typeof import('../../config/config');
  const factory = require('../../providers/factory') as typeof import('../../providers/factory');
  const router = require('../routes/chat.router') as typeof import('../routes/chat.router');
  const { SkillsManager } = require('../skills-runtime/skills-manager') as typeof import('../skills-runtime/skills-manager');
  const runtimes = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
  const sessions = require('../session') as typeof import('../session');
  router.initChatRouter({ skillsManager: new SkillsManager(path.join(root, 'skills')), telegramChannel: null, cronScheduler: null } as any);
  const turn = async (sessionId: string, provider: InstanceType<typeof ScriptedProvider>, previews?: any[], flags?: any): Promise<void> => {
    factory.setProviderOverrideForTesting(provider);
    try {
      await router.runInteractiveTurn('What is in this?', sessionId, () => {}, undefined, { aborted: false, signal: new AbortController().signal },
        undefined, undefined, undefined, previews, undefined, flags, { channel: 'web', surface: 'mobile_app', device: 'phone' } as any);
    } finally {
      factory.setProviderOverrideForTesting(null);
    }
  };
  const useModel = (model: string): void => { getConfig().updateConfig({ llm: { provider: 'ollama', providers: { ollama: { endpoint: 'http://127.0.0.1:9', model } } } } as any); };

  useModel('llava');
  const seeing = new ScriptedProvider([{ text: 'Red, then blue.' }, { text: 'Yes.' }]);
  await turn('video_turn', seeing, [preview(clip)]);
  const first = seeing.requests[0];
  assert.equal(imagesIn(first.messages).length, 2, 'frames are on the first model call');
  assert.match(JSON.stringify(first.messages), /\[ATTACHED VIDEO\]/);
  await turn('video_turn', seeing);
  assert.equal(imagesIn(seeing.requests[1].messages).length, 0, 'later turns do not resend the frames');
  assert.doesNotMatch(JSON.stringify(sessions.getSession('video_turn').history), /base64|\[ATTACHED VIDEO\]/, 'frames are not stored in the chat');

  // A phone message that waited in the gateway queue runs as a normal turn with these previews.
  const { hydrateMobileQueuedBody } = require('../routes/chat/mobile-queue') as typeof import('../routes/chat/mobile-queue');
  const digest = createHash('sha256').update(fs.readFileSync(clip)).digest('hex');
  const queued: any = hydrateMobileQueuedBody({ message: 'And this?', uploadRefs: [{ path: 'uploads/clip.mp4', name: 'clip.mp4', mimeType: 'video/mp4', kind: 'video', digest }] } as any);
  const waited = new ScriptedProvider([{ text: 'Red, then blue.' }]);
  await turn('video_queue', waited, queued.attachmentPreviews);
  assert.equal(imagesIn(waited.requests[0].messages).length, 2, 'a queued phone message still carries its video');

  const runtimeId = runtimes.registerLiveRuntime({ kind: 'main_chat', label: 'test', sessionId: 'video_steer', source: 'web' } as any);
  const steered = new ScriptedProvider([() => {
    const picture = { base64: fs.readFileSync(path.join(uploads, 'dot.png')).toString('base64'), mimeType: 'image/png', name: 'dot.png' };
    assert.ok(runtimes.addPendingRuntimeSteer(runtimeId, { sessionId: 'video_steer', message: 'And this one?', attachments: Array(4).fill(picture), attachmentPreviews: [preview(clip)] } as any).ok);
    return { toolCalls: [{ name: 'skill_list', args: {} }] };
  }, { text: 'Done.' }]);
  fs.writeFileSync(path.join(uploads, 'dot.png'), await sharp({ create: { width: 8, height: 8, channels: 3, background: '#0f0' } }).png().toBuffer());
  await turn('video_steer', steered, undefined, { runtimeId });
  runtimes.finishLiveRuntime(runtimeId);
  assert.equal(imagesIn(steered.requests[1].messages).length, 6, 'a message sent mid-turn keeps its four pictures and the video');

  useModel('llama3');
  const blind = new ScriptedProvider([{ text: 'I cannot see it.' }]);
  await turn('video_text_only', blind, [preview(clip)]);
  assert.equal(imagesIn(blind.requests[0].messages).length, 0);
  assert.match(JSON.stringify(blind.requests[0].messages), /Length: 0:10[\s\S]*You have not seen this video/, 'text-only models get the facts and are told they have not seen it');

  const telegram = fs.readFileSync(path.join(__dirname, '../comms/telegram-channel.ts'), 'utf8');
  assert.match(telegram, /params\.attachmentPreviews,\s+\/\/ 9\. attachmentPreviews/, 'Telegram passes its videos to the shared path');
  assert.match(telegram, /attachmentPreviews: videoAttachment \? \[\{ kind: 'video'/);
  console.log('PASS video attachments reach the model on the turn that carries them');
}

main().then(() => 0, (error) => { console.error(error); return 1; }).then((code) => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows keeps the open SQLite index until exit. */ }
  process.exit(code);
});
