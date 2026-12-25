// HTML motion clips: create, template, lint and export.
import { showToast } from '../../../utils.js';
import { creativeSceneDoc, creativeTimelineMs, setCreativeSceneDoc, setCreativeSelectedId, setCreativeTimelineMs } from './scene-state.js';
import { createSceneDocument } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { persistActiveChat } from '../session/session-switch.js';
import { getActiveChatSessionRecord } from '../session/session-store.js';
import { canvasProjectRoot } from '../canvas/project.js';
import {
  createVideoCompositionFromActiveClip, creativeComposition, setCreativeComposition, setCreativeCompositionOwnerSessionId,
} from './composition.js';
import { createCreativeLocalId } from './stage-gestures.js';
import {
  ensureCreativeStorageRootQuiet, getActiveCreativeSessionId, refreshCreativeExportChrome, refreshCreativeStorageRootQuiet,
  setCreativeActiveExport, setCreativeExportUiStamp,
} from './export.js';
import { creativeAssetsState, loadCreativeAssets } from './library.js';
import { clearCreativeHtmlMotionSelectionContext } from './html-motion-editor.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

export let creativeHtmlMotionClip = null;
export let creativeHtmlMotionBlocksState = {
  loading: false,
  loaded: false,
  error: '',
  blocks: [],
  query: '',
};
export let creativeHtmlMotionLintState = {
  loading: false,
  error: '',
  lint: null,
  composition: null,
  updatedAt: 0,
};

export function normalizeCreativeHtmlMotionClip(clip) {
  if (!clip || typeof clip !== 'object') return null;
  const path = normalizeCanvasPath(clip.path || clip.htmlPath || '');
  if (!path) return null;
  return {
    ...clip,
    kind: 'html_motion_clip',
    path,
    htmlPath: path,
    title: String(clip.title || '').trim() || String(clip.filename || 'HTML motion clip'),
    width: Math.max(320, Number(clip.width) || Number(creativeSceneDoc?.width) || 1080),
    height: Math.max(320, Number(clip.height) || Number(creativeSceneDoc?.height) || 1920),
    durationMs: Math.max(1000, Number(clip.durationMs) || Number(creativeSceneDoc?.durationMs) || 8000),
    frameRate: Math.max(1, Number(clip.frameRate) || Number(creativeSceneDoc?.frameRate) || 60),
  };
}

function sanitizeHtmlMotionExportFilename(value, fallback = 'html-motion-export.mp4') {
  let name = String(value || '').split(/[\\/]/).pop().trim();
  if (!name) name = fallback;
  name = name.replace(/[^a-zA-Z0-9._\-() ]/g, '_').replace(/\s+/g, ' ').trim();
  if (!name) name = fallback;
  if (!/\.mp4$/i.test(name)) name += '.mp4';
  return name;
}

function getExpectedHtmlMotionExportPath(clip, payload = {}) {
  const filename = sanitizeHtmlMotionExportFilename(payload.filename || '');
  if (!filename) return '';
  const clipPath = normalizeCanvasPath(clip?.path || clip?.htmlPath || '');
  const marker = '/html-motion/';
  const markerIndex = clipPath.lastIndexOf(marker);
  if (markerIndex >= 0) return `${clipPath.slice(0, markerIndex)}/exports/${filename}`;
  const storageRoot = normalizeCanvasPath(creativeAssetsState?.storageRootRelative || creativeAssetsState?.storageRoot || canvasProjectRoot || '');
  if (storageRoot) {
    const base = storageRoot.replace(/\/+$/, '').replace(/\/html-motion$/i, '');
    return `${base}/exports/${filename}`;
  }
  return '';
}

async function recoverHtmlMotionExportAfterFetchFailure(clip, payload = {}, err = null) {
  const message = String(err?.message || err || '');
  if (message && !/failed to fetch|networkerror|load failed/i.test(message)) return null;
  const expectedPath = getExpectedHtmlMotionExportPath(clip, payload);
  if (!expectedPath) return null;
  const response = await fetch(`/api/canvas/file?path=${encodeURIComponent(expectedPath)}`);
  const data = await response.json().catch(() => ({}));
  const size = Number(data?.size || data?.bytes || 0);
  if (!response.ok || data?.success === false || !data?.isBinary || size < 1024) return null;
  return {
    success: true,
    recoveredAfterFetchFailure: true,
    errorRecoveredFrom: message || 'HTML motion export response was interrupted',
    renderer: 'html-motion',
    creativeMode: 'video',
    export: {
      filename: expectedPath.split('/').pop() || sanitizeHtmlMotionExportFilename(payload.filename || ''),
      path: normalizeCanvasPath(data.path || expectedPath),
      absPath: normalizeCanvasPath(data.absPath || ''),
      mimeType: data.mimeType || 'video/mp4',
      size,
    },
    render: {
      recovered: true,
      strategy: 'workspace-file-exists-after-fetch-failure',
    },
  };
}

export function getCreativeHtmlMotionPreviewUrl(clip = creativeHtmlMotionClip) {
  const normalized = normalizeCreativeHtmlMotionClip(clip);
  if (!normalized?.path) return '';
  const sessionId = getActiveCreativeSessionId() || 'default';
  const params = new URLSearchParams({
    sessionId,
    path: normalized.path,
  });
  if (canvasProjectRoot) params.set('root', canvasProjectRoot);
  return `/api/canvas/html-motion-clip/preview?${params.toString()}`;
}

function updateCreativeHtmlMotionLintFromPayload(payload = {}) {
  const rawLint = payload?.lint || (payload?.ok !== undefined || Array.isArray(payload?.errors) || Array.isArray(payload?.warnings) || Array.isArray(payload?.issues)
    ? {
        ok: payload.ok !== false,
        errors: Array.isArray(payload.errors) ? payload.errors : [],
        warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
        issues: Array.isArray(payload.issues) ? payload.issues : [],
        errorCount: Number(payload.errorCount) || 0,
        warningCount: Number(payload.warningCount) || 0,
      }
    : null);
  const issues = Array.isArray(rawLint?.issues) ? rawLint.issues : [];
  const lint = rawLint ? {
    ...rawLint,
    errors: Array.isArray(rawLint.errors) && rawLint.errors.length ? rawLint.errors : issues.filter((issue) => String(issue?.severity || '').toLowerCase() === 'error'),
    warnings: Array.isArray(rawLint.warnings) && rawLint.warnings.length ? rawLint.warnings : issues.filter((issue) => String(issue?.severity || '').toLowerCase() === 'warning'),
  } : null;
  const composition = payload?.composition || rawLint?.composition || null;
  if (!lint && !composition) return;
  creativeHtmlMotionLintState = {
    ...creativeHtmlMotionLintState,
    loading: false,
    error: '',
    lint: lint || creativeHtmlMotionLintState.lint,
    composition: composition || creativeHtmlMotionLintState.composition,
    updatedAt: Date.now(),
  };
  if (creativeHtmlMotionClip) {
    creativeHtmlMotionClip = {
      ...creativeHtmlMotionClip,
      lint: creativeHtmlMotionLintState.lint,
      composition: creativeHtmlMotionLintState.composition,
    };
    const session = getActiveChatSessionRecord();
    if (session) session.creativeHtmlMotionClip = creativeHtmlMotionClip;
  }
}

function buildBlankHtmlMotionComposition() {
  const width = Math.max(320, Number(creativeSceneDoc?.width) || 1080);
  const height = Math.max(320, Number(creativeSceneDoc?.height) || 1920);
  const durationMs = Math.max(1000, Number(creativeSceneDoc?.durationMs) || 8000);
  const frameRate = Math.max(1, Number(creativeSceneDoc?.frameRate) || 60);
  const durationSeconds = (durationMs / 1000).toFixed(2).replace(/\.00$/, '');
  const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=${width}, initial-scale=1" />
  <title>Prometheus HTML Motion</title>
  <style>
    html, body {
      margin: 0;
      width: ${width}px;
      height: ${height}px;
      overflow: hidden;
      background: #050816;
      font-family: Inter, Manrope, system-ui, sans-serif;
    }
    #stage {
      position: relative;
      width: ${width}px;
      height: ${height}px;
      overflow: hidden;
      color: #fff;
      background:
        radial-gradient(circle at 18% 12%, rgba(56,189,248,.28), transparent 32%),
        radial-gradient(circle at 82% 18%, rgba(214,183,94,.24), transparent 30%),
        linear-gradient(160deg, #050816 0%, #101827 54%, #050816 100%);
    }
    .prom-block {
      box-sizing: border-box;
    }
    /* @prometheus-region styles */
  </style>
</head>
<body>
  <main id="stage" data-composition-id="prometheus-html-motion" data-width="${width}" data-height="${height}" data-duration="${durationSeconds}s" data-frame-rate="${frameRate}">
    <!-- @prometheus-region blocks -->
  </main>
  <!-- @prometheus-region scripts -->
</body>
</html>`;
  return { html, width, height, durationMs, frameRate };
}

async function canvasCreateBlankHtmlMotionComposition(options = {}) {
  const draft = buildBlankHtmlMotionComposition();
  return createCreativeHtmlMotionClip({
    title: options.title || 'HTML Motion Composition',
    filename: options.filename || 'html-motion-composition.html',
    html: draft.html,
    width: draft.width,
    height: draft.height,
    durationMs: draft.durationMs,
    frameRate: draft.frameRate,
  });
}

function buildSceneElementsFromHtmlMotionClip(clip) {
  const width = Math.max(320, Number(clip?.width) || Number(creativeSceneDoc?.width) || 1080);
  const height = Math.max(320, Number(clip?.height) || Number(creativeSceneDoc?.height) || 1920);
  const durationMs = Math.max(1000, Number(clip?.durationMs) || Number(creativeSceneDoc?.durationMs) || 8000);
  const assets = Array.isArray(clip?.assets) ? clip.assets : [];
  const videoAssets = assets.filter((asset) => String(asset?.type || asset?.kind || '').toLowerCase() === 'video' && String(asset?.path || asset?.source || asset?.url || '').trim());
  const audioAssets = assets.filter((asset) => String(asset?.type || asset?.kind || '').toLowerCase() === 'audio' && String(asset?.path || asset?.source || asset?.url || '').trim());
  const elements = [];
  if (videoAssets.length) {
    const defaultSegment = Math.max(100, Math.round(durationMs / videoAssets.length));
    let atMs = 0;
    videoAssets.forEach((asset, index) => {
      const source = String(asset.path || asset.source || asset.url || '').trim();
      const assetDuration = Number(asset.durationMs || asset.duration || 0);
      const segment = index === videoAssets.length - 1
        ? Math.max(100, durationMs - atMs)
        : Math.max(100, assetDuration || defaultSegment);
      elements.push({
        id: createCreativeLocalId('html-video'),
        type: 'video',
        x: 0,
        y: 0,
        width,
        height,
        rotation: 0,
        opacity: 1,
        zIndex: index,
        meta: {
          source,
          fit: 'cover',
          muted: true,
          volume: 0,
          timelineStartMs: atMs,
          timelineDurationMs: segment,
          trimStartMs: 0,
          htmlMotionClipId: clip.id || null,
          htmlMotionAssetId: asset.id || null,
          label: asset.label || asset.filename || `HTML Motion video ${index + 1}`,
        },
      });
      atMs += segment;
    });
  }
  audioAssets.forEach((asset, index) => {
    const source = String(asset.path || asset.source || asset.url || '').trim();
    elements.push({
      id: createCreativeLocalId('html-audio'),
      type: 'audio',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      rotation: 0,
      opacity: 0,
      zIndex: 1000 + index,
      meta: {
        source,
        timelineStartMs: 0,
        timelineDurationMs: Math.max(100, Number(asset.durationMs || asset.duration) || durationMs),
        volume: Number.isFinite(Number(asset.volume)) ? Math.max(0, Math.min(1, Number(asset.volume))) : 1,
        htmlMotionClipId: clip.id || null,
        htmlMotionAssetId: asset.id || null,
        label: asset.label || asset.filename || `HTML Motion audio ${index + 1}`,
      },
    });
  });
  return elements;
}

function setCreativeHtmlMotionClip(clip, options = {}) {
  const previousPath = String(creativeHtmlMotionClip?.path || '').trim();
  creativeHtmlMotionClip = normalizeCreativeHtmlMotionClip(clip);
  const nextPath = String(creativeHtmlMotionClip?.path || '').trim();
  if (previousPath && nextPath && previousPath !== nextPath) {
    clearCreativeHtmlMotionSelectionContext({ popovers: true });
  }
  if (creativeHtmlMotionClip) {
    creativeHtmlMotionLintState = {
      ...creativeHtmlMotionLintState,
      lint: creativeHtmlMotionClip.lint || creativeHtmlMotionLintState.lint,
      composition: creativeHtmlMotionClip.composition || creativeHtmlMotionLintState.composition,
      error: '',
    };
  }
  const session = getActiveChatSessionRecord();
  if (session) session.creativeHtmlMotionClip = creativeHtmlMotionClip || null;
  if (creativeHtmlMotionClip && options.updateScene !== false) {
    const nextDoc = createSceneDocument({
      ...creativeSceneDoc,
      width: creativeHtmlMotionClip.width,
      height: creativeHtmlMotionClip.height,
      durationMs: creativeHtmlMotionClip.durationMs,
      frameRate: creativeHtmlMotionClip.frameRate,
      background: '#050816',
      elements: buildSceneElementsFromHtmlMotionClip(creativeHtmlMotionClip),
    });
    setCreativeSceneDoc(nextDoc, { render: false, persist: false, recordHistory: options.recordHistory === true });
    setCreativeSelectedId(null);
    setCreativeTimelineMs(Math.min(creativeTimelineMs, creativeHtmlMotionClip.durationMs));
    if (options.updateComposition !== false) {
      setCreativeComposition(createVideoCompositionFromActiveClip({ htmlMotionClip: creativeHtmlMotionClip, scene: nextDoc }));
      if (session) { session.creativeComposition = creativeComposition; setCreativeCompositionOwnerSessionId(session.id); }
    }
  }
  if (options.render !== false) renderCreativeWorkspace();
  if (options.persist !== false) persistActiveChat();
  return creativeHtmlMotionClip;
}

export function clearCreativeHtmlMotionClip(options = {}) {
  if (!creativeHtmlMotionClip) return;
  creativeHtmlMotionClip = null;
  clearCreativeHtmlMotionSelectionContext({ popovers: true });
  creativeHtmlMotionLintState = { loading: false, error: '', lint: null, composition: null, updatedAt: 0 };
  const session = getActiveChatSessionRecord();
  if (session) session.creativeHtmlMotionClip = null;
  if (options.render === true) renderCreativeWorkspace();
  if (options.persist !== false) persistActiveChat();
}

export async function createCreativeHtmlMotionClip(payload = {}) {
  const sessionId = getActiveCreativeSessionId();
  if (!sessionId) throw new Error('No active creative session.');
  const html = String(payload.html || '').trim();
  if (!html) throw new Error('create_html_motion_clip requires html.');
  const response = await fetch('/api/canvas/html-motion-clip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      root: canvasProjectRoot || '',
      title: payload.title || '',
      filename: payload.filename || '',
      html,
      assets: Array.isArray(payload.assets) ? payload.assets : [],
      template: payload.template && typeof payload.template === 'object' ? payload.template : null,
      templateId: payload.templateId || payload.template?.id || '',
      parameters: Array.isArray(payload.parameters) ? payload.parameters : [],
      parameterValues: payload.parameterValues && typeof payload.parameterValues === 'object' ? payload.parameterValues : {},
      width: Math.max(320, Number(payload.width) || Number(creativeSceneDoc?.width) || 1080),
      height: Math.max(320, Number(payload.height) || Number(creativeSceneDoc?.height) || 1920),
      durationMs: Math.max(1000, Number(payload.durationMs) || Number(creativeSceneDoc?.durationMs) || 8000),
      frameRate: Math.max(1, Number(payload.frameRate) || Number(creativeSceneDoc?.frameRate) || 60),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
  await refreshCreativeStorageRootQuiet(data, 'video');
  const shouldActivate = payload.updateScene !== false && payload.activate !== false;
  const clip = shouldActivate
    ? setCreativeHtmlMotionClip(data.clip, {
        updateScene: true,
        recordHistory: payload.recordHistory !== false,
        render: payload.render !== false,
        persist: payload.persist !== false,
      })
    : normalizeCreativeHtmlMotionClip(data.clip);
  addProcessEntry('info', `Prometheus Video: saved HTML motion clip ${clip.path}.`);
  return { ...data, clip };
}

export async function listCreativeHtmlMotionTemplates() {
  const response = await fetch('/api/canvas/html-motion-templates');
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

export async function applyCreativeHtmlMotionTemplate(payload = {}) {
  const templateId = String(payload.templateId || payload.id || '').trim();
  if (!templateId) throw new Error('apply_html_motion_template requires templateId.');
  const inputSource = payload.input && typeof payload.input === 'object' ? payload.input : payload.inputs;
  const input = inputSource && typeof inputSource === 'object'
    ? inputSource
    : Object.fromEntries(Object.entries(payload).filter(([key]) => ![
        'templateId',
        'id',
        'input',
        'inputs',
        'filename',
        'title',
        'assets',
        'width',
        'height',
        'durationMs',
        'frameRate',
      ].includes(key)));
  const response = await fetch('/api/canvas/html-motion-templates/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ templateId, input }),
  });
  const rendered = await response.json().catch(() => ({}));
  if (!response.ok || rendered?.success === false) throw new Error(rendered?.error || `HTTP ${response.status}`);
  const created = await createCreativeHtmlMotionClip({
    title: payload.title || rendered.title || rendered.template?.name || templateId,
    filename: payload.filename || `${templateId}.html`,
    html: rendered.html,
    assets: Array.isArray(payload.assets) ? payload.assets : [],
    template: rendered.template || null,
    templateId,
    parameters: Array.isArray(rendered.parameters) ? rendered.parameters : [],
    parameterValues: input,
    width: Number(payload.width) || rendered.width,
    height: Number(payload.height) || rendered.height,
    durationMs: Number(payload.durationMs) || rendered.durationMs,
    frameRate: Number(payload.frameRate) || rendered.frameRate,
  });
  addProcessEntry('info', `Prometheus Video: applied HTML motion template ${templateId}.`);
  return { ...rendered, created, clip: created.clip };
}

export async function readCreativeHtmlMotionClip(payload = {}) {
  const clip = normalizeCreativeHtmlMotionClip(payload.clip || creativeHtmlMotionClip);
  if (!clip) throw new Error('No active HTML motion clip. Create one first with creative_create_html_motion_clip.');
  const response = await fetch('/api/canvas/html-motion-clip/read', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: getActiveCreativeSessionId() || 'default',
      root: canvasProjectRoot || '',
      path: clip.path,
      includeHtml: payload.includeHtml !== false,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
  if (data.clip) setCreativeHtmlMotionClip(data.clip, { updateScene: true, render: false, persist: true });
  return data;
}

export async function patchCreativeHtmlMotionClip(payload = {}) {
  const clip = normalizeCreativeHtmlMotionClip(payload.clip || creativeHtmlMotionClip);
  if (!clip) throw new Error('No active HTML motion clip. Create one first with creative_create_html_motion_clip.');
  const ops = Array.isArray(payload.ops) ? payload.ops : [];
  if (!ops.length) throw new Error('patch_html_motion_clip requires ops.');
  const response = await fetch('/api/canvas/html-motion-clip/patch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: getActiveCreativeSessionId() || 'default',
      root: canvasProjectRoot || '',
      path: clip.path,
      reason: payload.reason || '',
      ops,
      includeHtml: payload.includeHtml === true,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
  await ensureCreativeStorageRootQuiet(data, 'video');
  const updatedClip = setCreativeHtmlMotionClip(data.clip || clip, { updateScene: true, recordHistory: true, render: true, persist: true });
  addProcessEntry('info', `Prometheus Video: patched HTML motion clip ${updatedClip.path}.`);
  return { ...data, clip: updatedClip };
}

export async function restoreCreativeHtmlMotionClipRevision(payload = {}) {
  const clip = normalizeCreativeHtmlMotionClip(payload.clip || creativeHtmlMotionClip);
  if (!clip) throw new Error('No active HTML motion clip. Create one first with creative_create_html_motion_clip.');
  const revisionId = String(payload.revisionId || payload.id || '').trim();
  if (!revisionId) throw new Error('restore_html_motion_revision requires revisionId.');
  const response = await fetch('/api/canvas/html-motion-clip/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: getActiveCreativeSessionId() || 'default',
      root: canvasProjectRoot || '',
      path: clip.path,
      revisionId,
      includeHtml: payload.includeHtml === true,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
  await ensureCreativeStorageRootQuiet(data, 'video');
  const restoredClip = setCreativeHtmlMotionClip(data.clip || clip, { updateScene: true, recordHistory: true, render: true, persist: true });
  addProcessEntry('info', `Prometheus Video: restored HTML motion revision ${revisionId}.`);
  return { ...data, clip: restoredClip };
}

export async function renderCreativeHtmlMotionSnapshot(payload = {}) {
  const clip = normalizeCreativeHtmlMotionClip(payload.clip || creativeHtmlMotionClip);
  if (!clip) throw new Error('No active HTML motion clip. Create one first with creative_create_html_motion_clip.');
  const durationMs = Math.max(1000, Number(clip.durationMs) || 8000);
  const sampleTimesMs = Array.isArray(payload.sampleTimesMs) && payload.sampleTimesMs.length
    ? payload.sampleTimesMs
    : [
        Number.isFinite(Number(payload.atMs)) ? Number(payload.atMs) : 500,
        Math.round(durationMs / 2),
        Math.max(0, durationMs - 500),
      ];
  const response = await fetch('/api/canvas/html-motion-clip/snapshot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: getActiveCreativeSessionId() || 'default',
      root: canvasProjectRoot || '',
      path: clip.path,
      width: clip.width,
      height: clip.height,
      durationMs,
      sampleTimesMs,
      includeDataUrl: payload.includeDataUrl !== false,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
  updateCreativeHtmlMotionLintFromPayload(data);
  return data;
}

export async function exportCreativeHtmlMotionClip(payload = {}) {
  const clip = normalizeCreativeHtmlMotionClip(payload.clip || (
    payload.path || payload.htmlPath
      ? {
          ...creativeHtmlMotionClip,
          id: payload.id || payload.clipId || 'html_motion_export',
          path: payload.path || payload.htmlPath,
          htmlPath: payload.path || payload.htmlPath,
          title: payload.title || payload.filename || 'HTML motion export',
          width: payload.width || creativeHtmlMotionClip?.width || creativeSceneDoc?.width,
          height: payload.height || creativeHtmlMotionClip?.height || creativeSceneDoc?.height,
          durationMs: payload.durationMs || creativeHtmlMotionClip?.durationMs || creativeSceneDoc?.durationMs,
          frameRate: payload.frameRate || creativeHtmlMotionClip?.frameRate || creativeSceneDoc?.frameRate,
        }
      : creativeHtmlMotionClip
  ));
  if (!clip) throw new Error('No active HTML motion clip. Create one first with creative_create_html_motion_clip.');
  const format = String(payload.format || 'mp4').trim().toLowerCase();
  if (format !== 'mp4') throw new Error('HTML motion clip export currently supports mp4.');
  const startedAt = Date.now();
  const durationMs = Math.max(1000, Number(clip.durationMs) || 8000);
  const frameRate = Math.max(1, Number(clip.frameRate) || 60);
  setCreativeExportUiStamp(0);
  setCreativeActiveExport({
    format: 'mp4',
    renderer: 'html-motion',
    serverJobId: '',
    startedAt,
    frameRate,
    progress: 0,
    elapsedMs: 0,
    cancelRequested: false,
    status: 'capturing',
    progressLabel: 'Preparing HTML motion render',
    audioRequested: false,
    audioEnabled: false,
    htmlMotionPath: clip.path,
  });
  renderCreativeWorkspace({ skipStageRender: true });
  addProcessEntry('info', `Prometheus Video: started HTML motion MP4 export (${Math.round(durationMs / 1000)}s at ${frameRate} fps).`);
  try {
    const response = await fetch('/api/canvas/html-motion-clip/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: getActiveCreativeSessionId() || 'default',
        root: canvasProjectRoot || '',
        path: clip.path,
        filename: payload.filename || '',
        width: clip.width,
        height: clip.height,
        durationMs,
        frameRate,
        force: payload.force === true,
        maxFrames: Number(payload.maxFrames) || undefined,
        forceHighFps: payload.forceHighFps === true,
        perFrameTimeoutMs: Number(payload.perFrameTimeoutMs) || undefined,
        skipSpatialQa: payload.skipSpatialQa === true,
        workspaceOnly: payload.workspaceOnly !== false,
        download: payload.download === true,
      }),
    });
    const data = await response.json().catch(() => ({}));
    updateCreativeHtmlMotionLintFromPayload(data);
    if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
    refreshCreativeExportChrome({
      progress: 1,
      elapsedMs: durationMs,
      status: 'completed',
      progressLabel: 'HTML motion export complete',
    }, { force: true });
    await refreshCreativeStorageRootQuiet(data, 'video');
    await loadCreativeAssets({ mode: 'video', force: true, silent: true }).catch(() => {});
    if (data.export?.path) addProcessEntry('info', `Prometheus Video: exported HTML motion MP4 ${data.export.path}.`);
    return data;
  } catch (err) {
    const recovered = await recoverHtmlMotionExportAfterFetchFailure(clip, payload, err).catch(() => null);
    if (recovered) {
      refreshCreativeExportChrome({
        progress: 1,
        elapsedMs: durationMs,
        status: 'completed',
        progressLabel: 'HTML motion export complete',
      }, { force: true });
      await refreshCreativeStorageRootQuiet(recovered, 'video');
      await loadCreativeAssets({ mode: 'video', force: true, silent: true }).catch(() => {});
      addProcessEntry('warn', `Prometheus Video: export response failed, but recovered MP4 ${recovered.export.path}.`);
      return recovered;
    }
    refreshCreativeExportChrome({
      status: 'failed',
      progressLabel: String(err?.message || err || 'HTML motion export failed'),
    }, { force: true });
    throw err;
  } finally {
    setCreativeActiveExport(null);
    renderCreativeWorkspace({ skipStageRender: true });
  }
}

async function loadCreativeHtmlMotionBlocks(options = {}) {
  const query = options.query !== undefined ? String(options.query || '').trim() : creativeHtmlMotionBlocksState.query;
  creativeHtmlMotionBlocksState = {
    ...creativeHtmlMotionBlocksState,
    query,
    loading: true,
    error: '',
  };
  if (options.render !== false) renderCreativeWorkspace({ skipStageRender: true });
  try {
    const params = new URLSearchParams();
    if (query) params.set('query', query);
    if (options.category) params.set('category', String(options.category));
    if (options.packId) params.set('packId', String(options.packId));
    const response = await fetch(`/api/canvas/html-motion-blocks${params.toString() ? `?${params.toString()}` : ''}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
    creativeHtmlMotionBlocksState = {
      ...creativeHtmlMotionBlocksState,
      loading: false,
      loaded: true,
      error: '',
      blocks: Array.isArray(data.blocks) ? data.blocks : [],
      query,
    };
  } catch (err) {
    creativeHtmlMotionBlocksState = {
      ...creativeHtmlMotionBlocksState,
      loading: false,
      loaded: true,
      error: String(err?.message || err || 'Could not load HTML motion blocks.'),
      query,
    };
  }
  if (options.render !== false) renderCreativeWorkspace({ skipStageRender: true });
  return creativeHtmlMotionBlocksState.blocks;
}

export function ensureCreativeHtmlMotionBlocksHydrated() {
  if (creativeHtmlMotionBlocksState.loaded || creativeHtmlMotionBlocksState.loading) return;
  loadCreativeHtmlMotionBlocks({ render: true }).catch(() => {});
}

let _htmlMotionBlocksDebounceTimer = null;
async function canvasSearchHtmlMotionBlocks(query) {
  const q = String(query || '');
  creativeHtmlMotionBlocksState = {
    ...creativeHtmlMotionBlocksState,
    query: q,
  };
  if (_htmlMotionBlocksDebounceTimer) {
    clearTimeout(_htmlMotionBlocksDebounceTimer);
    _htmlMotionBlocksDebounceTimer = null;
  }
  _htmlMotionBlocksDebounceTimer = setTimeout(() => {
    loadCreativeHtmlMotionBlocks({ query: q, render: true }).catch(() => {});
  }, 180);
}

async function canvasRefreshHtmlMotionLint(options = {}) {
  const clip = normalizeCreativeHtmlMotionClip(options.clip || creativeHtmlMotionClip);
  if (!clip) {
    showToast('Create or open an HTML motion clip first.', 'info');
    return null;
  }
  creativeHtmlMotionLintState = { ...creativeHtmlMotionLintState, loading: true, error: '' };
  if (options.render !== false) renderCreativeWorkspace({ skipStageRender: true });
  try {
    const response = await fetch('/api/canvas/html-motion-clip/lint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: getActiveCreativeSessionId() || 'default',
        root: canvasProjectRoot || '',
        path: clip.path,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) throw new Error(data?.error || `HTTP ${response.status}`);
    updateCreativeHtmlMotionLintFromPayload(data);
    if (options.silent !== true) {
      const errors = creativeHtmlMotionLintState.lint?.errors?.length || 0;
      const warnings = creativeHtmlMotionLintState.lint?.warnings?.length || 0;
      showToast(errors ? `${errors} lint issue${errors === 1 ? '' : 's'} found.` : `HTML motion lint clean${warnings ? ` with ${warnings} warning${warnings === 1 ? '' : 's'}` : ''}.`, errors ? 'error' : 'success');
    }
    return data;
  } catch (err) {
    creativeHtmlMotionLintState = {
      ...creativeHtmlMotionLintState,
      loading: false,
      error: String(err?.message || err || 'Could not lint HTML motion clip.'),
    };
    if (options.silent !== true) showToast(creativeHtmlMotionLintState.error, 'error');
    return null;
  } finally {
    if (options.render !== false) renderCreativeWorkspace({ skipStageRender: true });
  }
}

function normalizeHtmlMotionParameterValue(parameter, rawValue) {
  const type = String(parameter?.type || 'text').toLowerCase();
  if (type === 'range' || type === 'number') {
    let value = Number(rawValue);
    if (!Number.isFinite(value)) value = Number(parameter?.defaultValue) || 0;
    if (Number.isFinite(Number(parameter?.min))) value = Math.max(Number(parameter.min), value);
    if (Number.isFinite(Number(parameter?.max))) value = Math.min(Number(parameter.max), value);
    return String(value);
  }
  if (type === 'boolean') return rawValue === true || rawValue === 'true' || rawValue === '1' ? 'true' : 'false';
  return String(rawValue ?? parameter?.defaultValue ?? '').trim();
}

export function getHtmlMotionParameterCurrentValue(parameter, clip = creativeHtmlMotionClip) {
  const values = clip?.parameterValues && typeof clip.parameterValues === 'object' ? clip.parameterValues : {};
  const id = String(parameter?.id || '').trim();
  const value = values[id];
  if (value !== undefined && value !== null && value !== '') return value;
  return parameter?.defaultValue ?? '';
}

async function canvasUpdateHtmlMotionParameter(parameterId, rawValue) {
  const clip = normalizeCreativeHtmlMotionClip(creativeHtmlMotionClip);
  if (!clip) {
    showToast('Create or open an HTML motion clip first.', 'info');
    return null;
  }
  const parameters = Array.isArray(clip.parameters) ? clip.parameters : [];
  const parameter = parameters.find((candidate) => String(candidate?.id || '') === String(parameterId || ''));
  if (!parameter) {
    showToast(`Unknown HTML motion knob: ${parameterId}`, 'error');
    return null;
  }
  const value = normalizeHtmlMotionParameterValue(parameter, rawValue);
  const path = String(parameter?.target?.path || '').trim();
  const ops = [];
  if (path.startsWith('--')) {
    ops.push({ op: 'set_css_var', name: path, value, required: false });
  }
  const nextValues = {
    ...(clip.parameterValues && typeof clip.parameterValues === 'object' ? clip.parameterValues : {}),
    [parameter.id]: value,
  };
  ops.push({ op: 'set_manifest', key: 'parameterValues', value: nextValues });
  try {
    const patched = await patchCreativeHtmlMotionClip({
      clip,
      ops,
      reason: `update HTML motion knob ${parameter.id}`,
      includeHtml: false,
    });
    const nextClip = {
      ...(patched.clip || clip),
      parameters,
      parameterValues: nextValues,
    };
    setCreativeHtmlMotionClip(nextClip, { updateScene: true, render: true, persist: true });
    showToast(`${parameter.label || parameter.id} updated.`, 'success');
    return patched;
  } catch (err) {
    showToast(String(err?.message || err || 'Could not update HTML motion knob.'), 'error');
    return null;
  }
}

async function canvasRunHtmlMotionFrameQA() {
  const clip = normalizeCreativeHtmlMotionClip(creativeHtmlMotionClip);
  if (!clip) {
    showToast('Create or open an HTML motion clip first.', 'info');
    return null;
  }
  try {
    const durationMs = Math.max(1000, Number(clip.durationMs) || 8000);
    const data = await renderCreativeHtmlMotionSnapshot({
      includeDataUrl: false,
      sampleTimesMs: [500, Math.round(durationMs / 2), Math.max(0, durationMs - 500)],
    });
    addProcessEntry('info', `Prometheus Video: sampled ${Array.isArray(data.frames) ? data.frames.length : 0} HTML motion QA frames.`);
    showToast('HTML motion frame QA complete.', 'success');
    renderCreativeWorkspace({ skipStageRender: true });
    return data;
  } catch (err) {
    showToast(String(err?.message || err || 'Could not sample HTML motion frames.'), 'error');
    return null;
  }
}

async function canvasExportHtmlMotionClip(force = false) {
  try {
    const data = await exportCreativeHtmlMotionClip({ format: 'mp4', force: force === true });
    showToast(data?.export?.path ? 'HTML motion MP4 exported in-house.' : 'HTML motion export complete.', 'success');
    renderCreativeWorkspace({ skipStageRender: true });
    return data;
  } catch (err) {
    showToast(String(err?.message || err || 'Could not export HTML motion MP4.'), 'error');
    renderCreativeWorkspace({ skipStageRender: true });
    return null;
  }
}

async function canvasInsertHtmlMotionBlock(blockId) {
  const id = String(blockId || '').trim();
  if (!id) return null;
  try {
    let clip = normalizeCreativeHtmlMotionClip(creativeHtmlMotionClip);
    if (!clip) {
      const created = await canvasCreateBlankHtmlMotionComposition({ title: 'HTML Motion Composition' });
      clip = normalizeCreativeHtmlMotionClip(created?.clip || creativeHtmlMotionClip);
    }
    const response = await fetch('/api/canvas/html-motion-blocks/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockId: id, inputs: {} }),
    });
    const rendered = await response.json().catch(() => ({}));
    if (!response.ok || rendered?.success === false) throw new Error(rendered?.error || `HTTP ${response.status}`);
    const blockName = rendered?.block?.name || id;
    const ops = [];
    if (rendered.css) {
      ops.push({
        op: 'insert_before',
        marker: '/* @prometheus-region styles */',
        content: `\n    /* ${blockName} */\n    ${rendered.css}\n`,
      });
    }
    if (rendered.html) {
      ops.push({
        op: 'insert_after',
        marker: '<!-- @prometheus-region blocks -->',
        content: `\n    ${rendered.html}`,
      });
    }
    if (rendered.js) {
      ops.push({
        op: 'insert_before',
        marker: '<!-- @prometheus-region scripts -->',
        content: `\n  ${rendered.js}\n`,
      });
    }
    if (!ops.length) throw new Error(`Block ${id} did not return insertable content.`);
    const patched = await patchCreativeHtmlMotionClip({
      clip,
      ops,
      reason: `insert HTML motion block ${id}`,
      includeHtml: false,
    });
    updateCreativeHtmlMotionLintFromPayload(patched);
    await canvasRefreshHtmlMotionLint({ render: false, silent: true });
    showToast(`Inserted ${blockName}.`, 'success');
    renderCreativeWorkspace({ skipStageRender: false });
    return patched;
  } catch (err) {
    showToast(String(err?.message || err || 'Could not insert HTML motion block.'), 'error');
    renderCreativeWorkspace({ skipStageRender: true });
    return null;
  }
}
window.canvasSearchHtmlMotionBlocks = canvasSearchHtmlMotionBlocks;
window.canvasInsertHtmlMotionBlock = canvasInsertHtmlMotionBlock;
window.canvasRefreshHtmlMotionLint = canvasRefreshHtmlMotionLint;
window.canvasCreateBlankHtmlMotionComposition = canvasCreateBlankHtmlMotionComposition;
window.canvasUpdateHtmlMotionParameter = canvasUpdateHtmlMotionParameter;
window.canvasRunHtmlMotionFrameQA = canvasRunHtmlMotionFrameQA;
window.canvasExportHtmlMotionClip = canvasExportHtmlMotionClip;

// Imports are read-only bindings, so other modules change this state through its owner.
export function assignCreativeHtmlMotionClip(value) { return (creativeHtmlMotionClip = value); }
