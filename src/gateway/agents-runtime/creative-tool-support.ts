/** Storage, media, HyperFrames and lazy-loading helpers shared by the creative tool handlers. */
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { resolveRuntimeBinary } from '../../runtime/dependencies';
import { getSessionChannelHint } from '../comms/broadcaster';
import { sendCreativeCommand } from '../creative/command-bus';
import type { HyperframesPatchOp } from '../creative/hyperframes-bridge';
import { getCanvasProjectRoot } from '../session';
import type { ToolResult } from '../tool-builder';
import type { ExecuteToolDeps } from './subagent-executor';

export const getCreativeMotionRuntime = () => require('../creative/motion-runtime') as typeof import('../creative/motion-runtime');
export const getCreativeAssets = () => require('../creative/assets') as typeof import('../creative/assets');
export const getCreativeLayerExtraction = () => require('../creative/layer-extraction') as typeof import('../creative/layer-extraction');
export const getCreativeModelPaths = () => require('../creative/onnx/model-paths') as typeof import('../creative/onnx/model-paths');
export const getCreativeAsciiRenderRuntime = () => require('../creative/ascii-render-runtime') as typeof import('../creative/ascii-render-runtime');
export const getHyperframesCatalog = () => require('../creative/hyperframes-catalog') as typeof import('../creative/hyperframes-catalog');
export const getHyperframesBridge = () => require('../creative/hyperframes-bridge') as typeof import('../creative/hyperframes-bridge');
export const getHyperframesExportAdapter = () => require('../creative/hyperframes-export-adapter') as typeof import('../creative/hyperframes-export-adapter');
export const getHyperframesQa = () => require('../creative/hyperframes-qa') as typeof import('../creative/hyperframes-qa');
export const getHyperframesProducer = () => require('../creative/hyperframes-producer') as typeof import('../creative/hyperframes-producer');

export const VIDEO_MODE_REMOVED_SCENE_TOOL_NAMES = new Set([
  'creative_apply_ops',
  'creative_add_element',
  'creative_add_asset',
  'creative_add_effect',
  'creative_set_blend_mode',
  'creative_add_mask',
  'creative_trim_clip',
  'creative_set_canvas',
  'creative_apply_brand_kit',
  'creative_search_animations',
  'creative_update_element',
  'creative_delete_element',
  'creative_apply_animation',
  'creative_arrange',
  'creative_apply_style',
  'creative_fit_asset',
  'creative_apply_template',
]);

export function videoModeHtmlMotionOnlyError(name: string, args: any = {}): ToolResult {
  return {
    name,
    args,
    result:
      `${name}: scene-graph/shape animation tools have been removed from Video mode. ` +
      'For editable captions use creative_video_ops(action:"timeline",options:{action:"caption",text:"...",startMs:0,clipDurationMs:2000}). For motion graphics use HTML Motion, HyperFrames, Remotion motion templates, and Pretext QA tools instead.',
    error: true,
  };
}

export function isLegacySceneGraphCompositionPayload(args: any): boolean {
  const lane = String(args?.lane || '').trim().toLowerCase();
  const sourceKind = String(args?.source?.kind || '').trim().toLowerCase();
  return lane === 'scene-graph' || sourceKind === 'scene-graph' || (!lane && !sourceKind);
}

export async function maybeSendCreativeExportToTelegram(sessionId: string, creativeResult: any, telegramChannel: any): Promise<void> {
  if (!telegramChannel) return;
  const hint = getSessionChannelHint(sessionId);
  if (hint?.channel !== 'telegram' || !hint.chatId) return;
  const exportInfo = creativeResult?.export && typeof creativeResult.export === 'object'
    ? creativeResult.export
    : creativeResult;
  const rawExportPath = String(exportInfo?.absPath || exportInfo?.workspacePath || exportInfo?.path || '').trim();
  const exportPath = rawExportPath && path.isAbsolute(rawExportPath)
    ? rawExportPath
    : rawExportPath
      ? path.resolve(getConfig().getWorkspacePath(), rawExportPath)
      : '';
  if (!exportPath || !fs.existsSync(exportPath) || !fs.statSync(exportPath).isFile()) return;
  const format = String(creativeResult?.format || exportInfo?.format || path.extname(exportPath).replace(/^\./, '') || 'export').toUpperCase();
  const caption = `Prometheus creative export (${format})`;
  if (typeof telegramChannel.sendFileToChat === 'function') {
    try {
      await telegramChannel.sendFileToChat(Number(hint.chatId), exportPath, caption, { forceDocument: true });
      return;
    } catch (err: any) {
      console.warn(`[Telegram] Creative export upload failed; sending path fallback: ${err?.message || err}`);
    }
  }
  if (typeof telegramChannel.sendMessage === 'function') {
    await telegramChannel.sendMessage(Number(hint.chatId), `${caption}\n${exportPath}`);
  }
}

export function sanitizeCreativeStorageSegment(raw: string, fallback = 'default'): string {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
  return cleaned || fallback;
}

export function buildCreativeStorageForTool(workspacePath: string, sessionId: string): {
  workspacePath: string;
  rootAbsPath: string;
  rootRelPath: string;
  creativeDir: string;
} {
  const configuredWorkspace = getConfig().getWorkspacePath() || workspacePath;
  const rootAbsPath = getCanvasProjectRoot(sessionId)
    || path.join(configuredWorkspace, 'creative-projects', sanitizeCreativeStorageSegment(sessionId, 'default'));
  const creativeDir = path.join(rootAbsPath, 'prometheus-creative');
  fs.mkdirSync(creativeDir, { recursive: true });
  const rootRelPath = (() => {
    const rel = path.relative(configuredWorkspace, rootAbsPath).replace(/\\/g, '/');
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : rootAbsPath.replace(/\\/g, '/');
  })();
  return { workspacePath: configuredWorkspace, rootAbsPath, rootRelPath, creativeDir };
}

export function buildCreativeWorkspaceRelativePath(workspacePath: string, absPath: string): string {
  const rel = path.relative(workspacePath, absPath).replace(/\\/g, '/');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : absPath.replace(/\\/g, '/');
}

export function resolveWorkspaceFilePath(workspacePath: string, rawPath: string): string {
  const requested = String(rawPath || '').trim();
  if (!requested) throw new Error('path is required');
  const absPath = path.resolve(path.isAbsolute(requested) ? requested : path.join(workspacePath, requested));
  const rel = path.relative(workspacePath, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('path must stay inside the workspace.');
  }
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new Error(`file not found: ${requested}`);
  }
  return absPath;
}

export function mergeHyperframesInputs(args: any = {}): Record<string, any> {
  const reserved = new Set([
    'catalogId',
    'catalog_id',
    'componentId',
    'component_id',
    'id',
    'html',
    'inputs',
    'input',
    'clipId',
    'clip_id',
    'elementId',
    'element_id',
    'layerId',
    'layer_id',
    'x',
    'y',
    'width',
    'height',
    'startMs',
    'start_ms',
    'durationMs',
    'duration_ms',
    'zIndex',
    'z_index',
    'advanced',
    'advancedBlock',
    'replaceScene',
    'force',
    'filename',
    'format',
    'samplePoints',
    'sample_points',
    'timeoutMs',
    'timeout_ms',
  ]);
  const topLevel = Object.fromEntries(Object.entries(args || {})
    .filter(([key, value]) => !reserved.has(key) && ['string', 'number', 'boolean'].includes(typeof value)));
  const explicit = args?.input && typeof args.input === 'object' && !Array.isArray(args.input) ? args.input : {};
  const plural = args?.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs) ? args.inputs : {};
  return { ...topLevel, ...explicit, ...plural };
}

export function wrapHyperframesBlockAsDocument(rendered: any, options: any = {}) {
  const width = Math.max(1, Number(options?.width) || 1080);
  const height = Math.max(1, Number(options?.height) || 1920);
  const durationMs = Math.max(100, Number(options?.durationMs ?? options?.duration_ms) || 6000);
  const frameRate = Math.max(1, Number(options?.frameRate) || 60);
  const compositionId = sanitizeCreativeStorageSegment(
    options?.compositionId || rendered?.block?.id || 'hyperframes-block',
    'hyperframes-block',
  );
  return `<!doctype html>
<html data-composition-id="${compositionId}" data-composition-duration="${durationMs / 1000}" data-width="${width}" data-height="${height}">
<head>
<meta charset="utf-8">
<style>
html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent}
#stage{position:relative;width:${width}px;height:${height}px;overflow:hidden;background:transparent}
${String(rendered?.css || '')}
</style>
</head>
<body>
<main id="stage" data-composition-id="${compositionId}" data-width="${width}" data-height="${height}" data-duration="${durationMs}ms" data-frame-rate="${frameRate}" data-role="stage" data-start="0ms" data-track-index="0">
${String(rendered?.html || '')}
</main>
${String(rendered?.js || '').trim() ? `<script>\n${String(rendered.js)}\n</script>` : ''}
</body>
</html>`;
}

export async function readSelectedHyperframesClipFromEditor(
  deps: ExecuteToolDeps,
  sessionId: string,
  creativeMode: string,
  clipId: string,
  toolName: string,
): Promise<{ clip: any; state: any }> {
  if (clipId) {
    await sendCreativeCommand(deps.broadcastWS, {
      sessionId,
      mode: creativeMode,
      command: 'select_element',
      payload: { id: clipId },
      timeoutMs: resolveCreativeEditorTimeoutMs('creative_select_element'),
    }).catch(() => undefined);
  }
  const state = await sendCreativeCommand(deps.broadcastWS, {
    sessionId,
    mode: creativeMode,
    command: 'get_state',
    payload: {},
    timeoutMs: resolveCreativeEditorTimeoutMs('creative_get_state'),
  });
  if (!state.success) {
    throw new Error(state.error || 'could not read creative editor state.');
  }
  let clip = (state as any).data?.selectedElement || (state as any).selectedElement || null;
  if (!clip || String(clip.type || '').toLowerCase() !== 'hyperframes') {
    const sceneElements = Array.isArray((state as any).data?.scene?.elements)
      ? (state as any).data.scene.elements
      : [];
    const hyperframesElements = sceneElements.filter((element: any) => String(element?.type || '').toLowerCase() === 'hyperframes');
    const fallbackId = clipId || (hyperframesElements.length === 1 ? String(hyperframesElements[0]?.id || '').trim() : '');
    if (fallbackId) {
      await sendCreativeCommand(deps.broadcastWS, {
        sessionId,
        mode: creativeMode,
        command: 'select_element',
        payload: { id: fallbackId },
        timeoutMs: resolveCreativeEditorTimeoutMs('creative_select_element'),
      }).catch(() => undefined);
      const refreshed = await sendCreativeCommand(deps.broadcastWS, {
        sessionId,
        mode: creativeMode,
        command: 'get_state',
        payload: {},
        timeoutMs: resolveCreativeEditorTimeoutMs('creative_get_state'),
      });
      if (refreshed.success) {
        const refreshedClip = (refreshed as any).data?.selectedElement || (refreshed as any).selectedElement || null;
        if (refreshedClip && String(refreshedClip.type || '').toLowerCase() === 'hyperframes') {
          clip = refreshedClip;
          (state as any).data = { ...((state as any).data || {}), recoveredSelectionId: fallbackId };
        }
      }
    }
    if ((!clip || String(clip.type || '').toLowerCase() !== 'hyperframes') && hyperframesElements.length > 1 && !clipId) {
      const ids = hyperframesElements.map((element: any) => element?.id).filter(Boolean).join(', ');
      throw new Error(`${toolName} found multiple HyperFrames clips; pass clipId. Available clip ids: ${ids}`);
    }
  }
  if (!clip || String(clip.type || '').toLowerCase() !== 'hyperframes') {
    throw new Error(`${toolName} requires a selected HyperFrames clip${clipId ? ` (${clipId})` : ''}.`);
  }
  if (!String(clip?.meta?.html || '').trim()) {
    throw new Error(`${toolName}: selected HyperFrames clip has no source HTML.`);
  }
  return { clip, state };
}

export async function patchHyperframesClipInEditor(input: {
  deps: ExecuteToolDeps;
  sessionId: string;
  creativeMode: string;
  clip: any;
  ops: HyperframesPatchOp[];
}) {
  const html = String(input.clip?.meta?.html || '');
  const patched = getHyperframesBridge().applyHyperframesPatch(html, input.ops);
  const extraction = getHyperframesBridge().extractHyperframesLayers(patched.html);
  const meta = {
    html: patched.html,
    layers: extraction.layers,
    variables: extraction.variables,
    slots: extraction.slots,
    variableBindings: extraction.variableBindings,
    advancedBlock: extraction.advancedBlock,
    durationMs: extraction.durationMs || Number(input.clip?.meta?.durationMs) || 6000,
    compositionId: extraction.compositionId || input.clip?.meta?.compositionId || '',
    dirty: true,
  };
  const updated = await sendCreativeCommand(input.deps.broadcastWS, {
    sessionId: input.sessionId,
    mode: input.creativeMode,
    command: 'update_element',
    payload: { id: input.clip.id, meta },
    timeoutMs: resolveCreativeEditorTimeoutMs('creative_update_element'),
  });
  if (!updated.success) {
    throw new Error(updated.error || 'could not update HyperFrames clip in the creative editor.');
  }
  return { patched, extraction, updated };
}

export function firstDownloadedMediaFile(toolResult: any): any | null {
  const files = Array.isArray((toolResult as any)?.data?.files) ? (toolResult as any).data.files : [];
  return files.find((file: any) => file?.path || file?.rel_path) || null;
}

export function normalizeCreativeAudioTags(input: any): string[] {
  const raw = Array.isArray(input) ? input : String(input || '').split(',');
  const tags = raw.map((tag) => String(tag || '').trim()).filter(Boolean);
  return [...new Set(['audio', 'background-music', ...tags])];
}

export function ensureCreativeLocalWorkspacePath(workspacePath: string, rawSource: string): string {
  const source = String(rawSource || '').trim();
  if (!source) throw new Error('source is required');
  const absPath = path.resolve(path.isAbsolute(source) ? source : path.join(workspacePath, source));
  const rel = path.relative(workspacePath, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('source must stay inside the workspace.');
  }
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new Error(`source file not found: ${source}`);
  }
  return absPath;
}

export function inferCreativeLocalMediaKind(absPath: string): 'audio' | 'video' | 'unknown' {
  const ext = path.extname(absPath).toLowerCase();
  if (['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'].includes(ext)) return 'audio';
  if (['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm'].includes(ext)) return 'video';
  return 'unknown';
}

export async function extractCreativeAudioFromVideo(sourceAbsPath: string, outputDir: string): Promise<string> {
  fs.mkdirSync(outputDir, { recursive: true });
  const stem = path.basename(sourceAbsPath, path.extname(sourceAbsPath))
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .replace(/\s+/g, '-')
    .slice(0, 80) || 'extracted-audio';
  let outputPath = path.join(outputDir, `${stem}.mp3`);
  let suffix = 2;
  while (fs.existsSync(outputPath)) {
    outputPath = path.join(outputDir, `${stem}-${suffix}.mp3`);
    suffix += 1;
  }
  await new Promise<void>((resolve, reject) => {
    const { execFile } = require('child_process');
    execFile(resolveRuntimeBinary('ffmpeg', { allowPathFallback: true }), [
      '-y',
      '-i', sourceAbsPath,
      '-vn',
      '-acodec', 'libmp3lame',
      '-q:a', '2',
      outputPath,
    ], { windowsHide: true, maxBuffer: 1024 * 1024 * 8 }, (err: any) => {
      if (err) reject(err);
      else resolve();
    });
  });
  if (!fs.existsSync(outputPath) || !fs.statSync(outputPath).isFile()) {
    throw new Error('FFmpeg completed but no extracted audio file was produced.');
  }
  return outputPath;
}

export function resolveCreativeEditorTimeoutMs(toolName: string, args?: any): number {
  if (toolName === 'creative_export' || toolName === 'creative_export_html_motion_clip' || toolName === 'creative_composition_render') return 720000;
  if (toolName === 'creative_attach_audio_from_url' || toolName === 'creative_attach_audio_from_file') return 120000;
  if (['creative_download_audio', 'creative_generate_voiceover', 'creative_transcribe_audio', 'creative_mix_audio_tracks', 'creative_extract_audio_from_video'].includes(toolName)) return 180000;
  if (toolName === 'creative_create_html_motion_clip') return 60000;
  // State is also the bridge readiness probe. Do not make callers wait the old
  // generic 30 seconds merely to learn that a connected websocket is not an
  // active Creative editor.
  if (toolName === 'creative_get_state') return 4000;
  if (toolName === 'creative_set_canvas' || toolName === 'creative_apply_motion_template') return 45000;
  if (toolName === 'creative_render_snapshot' || toolName === 'creative_render_html_motion_snapshot') {
    const sampleCount = Array.isArray(args?.sampleTimesMs) && args.sampleTimesMs.length
      ? Math.min(12, args.sampleTimesMs.length)
      : (args?.sampleEveryFrame === true || Number(args?.frameStepMs) > 0 ? 12 : 3);
    return Math.max(90000, Math.min(240000, 30000 + sampleCount * 20000));
  }
  if (toolName === 'creative_search_icons' || toolName === 'creative_search_animations') return 30000;
  return 30000;
}
