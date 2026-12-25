import assert from 'node:assert/strict';
import path from 'node:path';
import { readExecutorSource } from './lib/executor-source.mjs';
import { fileURLToPath } from 'node:url';
import { readChatRouterSource } from './lib/chat-router-source.mjs';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readPageSource(path.join(root, rel));

const router = readChatRouterSource();
const analysisPreview = read('src/gateway/media-analysis-preview.ts');
const mediaExecutor = read('src/gateway/agents-runtime/capabilities/web-media-executor.ts');
const durableTrace = read('src/gateway/durable-chat-trace.ts');
const executor = readExecutorSource(root);
const desktop = read('web-ui/src/pages/ChatPage.js');
const mobileApi = read('web-ui/src/mobile/mobile-api.js');
const mobile = read('web-ui/src/mobile/mobile-pages.js');
const mobileRuntime = read('web-ui/src/mobile/mobile-chat-renderer-runtime.js');
const mobilePageRuntime = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
const desktopSendRuntime = read('web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js');

assert.match(
  router,
  /function buildCapturedScreenshotPreviewPayload\([\s\S]*?source: 'desktop' \| 'browser'/,
  'screenshot previews must be built independently of model vision injection',
);
assert.match(
  router,
  /sendSSE\('vision_injected', \{[\s\S]{0,220}?source: 'desktop',[\s\S]{0,220}?preview,[\s\S]{0,120}?injected: !!visionMessage/,
  'desktop captures must emit a tool-stream preview even when model vision injection is unavailable',
);
assert.match(
  router,
  /sendSSE\('vision_injected', \{ source: 'browser', tool: toolName, preview, injected: !!visionMessage \}\)/,
  'browser captures must emit a tool-stream preview even when model vision injection is unavailable',
);
assert.match(
  router,
  /sendSSE\('tool_result', \{[\s\S]{0,280}?synthetic: true,[\s\S]{0,120}?await maybeAppendVisionScreenshotForTool\(autoToolName/,
  'automatic desktop screenshot previews must follow their tool result',
);
assert.match(router, /broadcastVoiceAgentToolEvent\(sessionId, 'tool_result',[\s\S]{0,260}?emitLastVoiceScreenshotPreview\(sessionId, action\)/, 'voice screenshot previews must follow their tool result');
assert.match(router, /function buildDurableToolStreamTrace\([\s\S]*?buildDurableChatTraceFromFrames\(stream\.events/, 'gateway history must use the shared durable trace adapter');
assert.match(durableTrace, /eventType === 'vision_injected'/, 'the shared durable trace adapter must retain screenshot-bearing traces');
assert.match(router, /liveTraceEntries: durableToolStreamTrace/, 'completed assistant history must include the durable screenshot trace');
assert.match(router, /const executedToolName = String\(toolResult\?\.name \|\| toolName/, 'unified browser and desktop wrappers must use their executed screenshot identity');
assert.match(analysisPreview, /function buildMediaAnalysisPreviewPayloads\([\s\S]*?\['analyze_image', 'analyze_video', 'video_analyze_imported_video'\]/, 'image and video analysis tools must build visual preview payloads');
assert.match(router, /analysisPreviews\.forEach\([\s\S]{0,500}?source: 'media_analysis'/, 'analysis visuals must emit after their tool result through the shared vision stream');
assert.match(router, /supportsDirectMediaObservation: currentModelCapabilities\.hasVision/, 'only a vision-capable continuation may opt into direct media inspection');
assert.match(router, /await buildDirectMediaObservationMessage\(toolName,[\s\S]{0,160}?messages\.push\(observation\)/, 'prepared visuals must reach the model continuation, not just the UI');
assert.match(router, /const appendObservationArtifacts[\s\S]{0,500}?\['analyze_image', 'analyze_video', 'video_analyze_imported_video'\][\s\S]{0,150}?maybeAppendVisionScreenshotForTool/, 'main tool results must run media injection even when browser observation policy selects none');
assert.match(analysisPreview, /contact_sheets[\s\S]{0,500}?sample_frames/, 'video previews must prefer contact sheets and fall back to sampled frames');
assert.match(analysisPreview, /\/api\/canvas\/inline\?path=/, 'analysis previews must use bounded same-origin media URLs instead of embedding large sheets in stream history');
assert.match(mediaExecutor, /case 'analyze_image':[\s\S]{0,900}?data: toolResult\.success === true \? toolResult\.data : undefined/, 'the active image capability must preserve preview data');
assert.match(mediaExecutor, /case 'analyze_video':[\s\S]{0,2400}?data: toolResult\.success === true \? toolResult\.data : undefined/, 'the active video capability must preserve preview data');
assert.match(executor, /case 'analyze_image':[\s\S]{0,900}?data: toolResult\.success === true \? toolResult\.data : undefined/, 'analyze_image must preserve structured visual artifacts for preview emission');
assert.match(executor, /case 'analyze_video':[\s\S]{0,1600}?data: toolResult\.success === true \? toolResult\.data : undefined/, 'analyze_video must preserve contact-sheet and frame metadata for preview emission');

assert.match(mobilePageRuntime, /case 'vision_injected':[\s\S]{0,180}?_appendMobileVisionTrace\(aiTurn, evt\)/, 'mobile live streams must append screenshot previews');
assert.match(mobile, /liveTraceEntries: Array\.isArray\(m\??\.liveTraceEntries\)[\s\S]{0,120}?m\??\.liveTraceEntries/, 'mobile session history must retain screenshot trace entries');
assert.match(desktopSendRuntime, /liveTraceEntries: Array\.isArray\(streamState\.liveTraceEntries\) \? streamState\.liveTraceEntries\.slice\(\) : undefined/, 'desktop completed turns must retain screenshot trace entries');
assert.match(desktop, /groups\.push\(\{ kind: 'vision', entries: \[entry\] \}\)/, 'desktop screenshots must break out of collapsible tool groups');
assert.match(desktop, /class="live-turn-vision-break"/, 'desktop must render a standalone screenshot timeline card');
assert.match(mobileRuntime, /groups\.push\(\{ kind: 'vision', entries: \[entry\] \}\)/, 'mobile screenshots must break out of collapsible tool groups');
assert.match(mobileRuntime, /class="pm-trace-vision-break"/, 'mobile must render a standalone screenshot timeline card');
assert.match(desktop, /isRenderableLiveTraceImageSource[\s\S]{0,180}?api\\\/canvas\\\/inline/, 'desktop must accept same-origin analysis preview URLs');
assert.match(desktop, /isRenderableLiveTraceImageSource[\s\S]{0,320}?desktop-screenshot-preview/, 'desktop must accept wrapper screenshot preview URLs');
assert.match(mobileApi, /export function buildMobileVisionPreviewUrl/, 'mobile must expose a vision preview URL normalizer');
assert.match(mobileApi, /isMobileVisionPreviewPath[\s\S]{0,260}?desktop-screenshot-preview/, 'mobile must normalize wrapper screenshot preview URLs');
assert.match(mobileApi, /isMobileVisionPreviewPath[\s\S]{0,360}?canvas\/inline/, 'mobile must normalize same-origin analysis preview URLs');
assert.match(mobile, /const dataUrl = buildMobileVisionPreviewUrl\(rawDataUrl\)/, 'mobile live vision events must normalize their preview source');
assert.match(mobile, /loading="eager"/, 'mobile live vision previews must load immediately');
assert.match(mobileRuntime, /stablePreviews[\s\S]{0,900}?data-pm-live-vision-preview[\s\S]{0,500}?currentGroup\.innerHTML/, 'mobile timeline patches must preserve decoded vision preview nodes');
assert.match(router, /MAIN_CHAT_WS_DIRECT_EVENTS[\s\S]{0,300}?vision_injected/, 'mobile websocket streams must deliver vision events immediately');
assert.match(router, /desktop-screenshot-preview\/:sessionId\/:screenshotId/, 'gateway must expose exact desktop packet previews');
assert.doesNotMatch(router, /sendSSE\('info', \{ message: `Vision screenshot injected \(desktop\)/, 'desktop injection status noise must stay hidden');
assert.match(desktop, /isVisionInjectionStatusText\(normalizedText\)/, 'desktop recovery must hide legacy injection status rows');
assert.match(mobile, /_isMobileVisionInjectionStatusText\(normalizedText\)/, 'mobile recovery must hide legacy injection status rows');

console.log('[tool-stream-screenshot-previews] desktop/mobile live and recovery contracts passed');
