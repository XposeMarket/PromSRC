// Creative bridge announcements and gateway events.
import { showToast } from '../../../utils.js';
import { wsEventBus, wsSend } from '../../../ws.js';
import { clamp } from '../shared.js';
import { ensureCreativeFeatureRuntime } from './feature-loaders.js';
import { applySessionCreativeMode, normalizeCreativeMode, revealCreativeCanvasForWorkspaceOutput } from './mode.js';
import { canvasProjectRoot, setCanvasProjectState } from '../canvas/project.js';
import { canvasLoadWorkspaceFiles } from '../canvas/workspace-files.js';
import { canvasApplyExtractProgressEvent } from './layer-extraction.js';
import {
  creativeActiveExport, getCreativeActiveExportProgress, getCreativeWorkspaceLabel, refreshCreativeExportChrome,
  setCreativeActiveExport, updateCreativeActiveExportState,
} from './export.js';
import { loadCreativeAssets, loadCreativeLibraries } from './library.js';
import { mergeCreativeRenderJobEntry, normalizeCreativeRenderJobStatus } from './render-jobs.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';
import { handleCreativeCommandMessage, sendCreativeCommandResult } from './commands.js';

wsEventBus.on('creative_mode_changed', (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  if (!sid) return;
  const mode = normalizeCreativeMode(msg.creativeMode);
  if (!mode) {
    applySessionCreativeMode(sid, null);
    return;
  }
  ensureCreativeFeatureRuntime()
    .then(() => applySessionCreativeMode(sid, mode))
    .catch((error) => console.error('[creative] Failed to apply mode change:', error));
});

// A duplicated tab inherits sessionStorage, but is a distinct command receiver.
export const CREATIVE_BRIDGE_ID = `creative-ui-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
const creativeBridgeCommandsSeen = new Set();

wsEventBus.on('creative_command', (msg) => {
  if (msg?.targetBridgeId && msg.targetBridgeId !== CREATIVE_BRIDGE_ID) return;
  wsSend({ type: 'creative_command_ack', commandId: msg?.commandId, bridgeId: CREATIVE_BRIDGE_ID, timestamp: Date.now() });
  const commandId = String(msg?.commandId || '');
  if (commandId && creativeBridgeCommandsSeen.has(commandId)) return;
  if (commandId) {
    creativeBridgeCommandsSeen.add(commandId);
    if (creativeBridgeCommandsSeen.size > 500) creativeBridgeCommandsSeen.delete(creativeBridgeCommandsSeen.values().next().value);
  }
  handleCreativeCommandMessage(msg).catch((err) => {
    sendCreativeCommandResult(msg, {
      success: false,
      error: String(err?.message || err || 'Creative command failed.'),
    });
  });
});

export function announceCreativeBridgeReady() {
  wsSend({
    type: 'creative_bridge_ready',
    bridgeId: CREATIVE_BRIDGE_ID,
    sessionId: String(window.activeChatSessionId || window.agentSessionId || ''),
    creativeMode: normalizeCreativeMode(window.currentCreativeMode),
    surface: 'chat-page',
    timestamp: Date.now(),
  });
}
window.addEventListener('prometheus:creative-session-active', announceCreativeBridgeReady);

wsEventBus.on('creative_extract_layers_progress', (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  if (sid && sid !== String(window.activeChatSessionId || '').trim() && sid !== String(window.agentSessionId || '').trim()) return;
  canvasApplyExtractProgressEvent(msg);
});

['creative_scene_saved', 'creative_export_saved'].forEach((eventName) => {
  wsEventBus.on(eventName, async (msg) => {
    const sid = String(msg?.sessionId || '').trim();
    if (!sid || (sid !== window.activeChatSessionId && sid !== window.agentSessionId)) return;
    try {
      await ensureCreativeFeatureRuntime();
    } catch (error) {
      console.error(`[creative] Failed to handle ${eventName}:`, error);
      return;
    }
    const mode = normalizeCreativeMode(msg?.creativeMode || window.currentCreativeMode);
    const storageRoot = normalizeCanvasPath(msg?.storageRoot || '');
    if (storageRoot && !canvasProjectRoot) {
      setCanvasProjectState(storageRoot, getCreativeWorkspaceLabel(mode), { refreshPublish: false, expandBrowser: false });
    }
    if (storageRoot) {
      canvasLoadWorkspaceFiles(storageRoot, { expandBrowser: false }).catch(() => {});
    }
    loadCreativeAssets({ force: true, silent: true, renderStart: false, mode }).catch(() => {});
    if (eventName === 'creative_export_saved') revealCreativeCanvasForWorkspaceOutput(mode);
  });
});

wsEventBus.on('creative_html_motion_export_progress', (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  if (!sid || (sid !== window.activeChatSessionId && sid !== window.agentSessionId)) return;
  if (!creativeActiveExport || creativeActiveExport.renderer !== 'html-motion') return;
  const phase = String(msg?.phase || '').trim().toLowerCase();
  const status = phase === 'encode' ? 'encoding' : 'capturing';
  const frame = Math.max(0, Number(msg?.frame) || 0);
  const totalFrames = Math.max(0, Number(msg?.totalFrames) || 0);
  const percent = Number.isFinite(Number(msg?.percent)) ? Number(msg.percent) : null;
  const progress = percent !== null
    ? clamp(percent / 100, 0, 0.98)
    : (totalFrames > 0 ? clamp(frame / totalFrames, 0, 0.98) : getCreativeActiveExportProgress());
  const label = status === 'encoding'
    ? 'Encoding HTML motion MP4'
    : (totalFrames > 0 ? `Capturing HTML motion frame ${frame}/${totalFrames}` : 'Capturing HTML motion frames');
  refreshCreativeExportChrome({
    progress,
    elapsedMs: Math.max(0, Number(msg?.atMs) || 0),
    status,
    progressLabel: label,
  });
});

wsEventBus.on('creative_render_job_updated', async (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  if (!sid || (sid !== window.activeChatSessionId && sid !== window.agentSessionId)) return;
  try {
    await ensureCreativeFeatureRuntime();
  } catch (error) {
    console.error('[creative] Failed to handle render job update:', error);
    return;
  }
  const mode = normalizeCreativeMode(msg?.creativeMode || window.currentCreativeMode);
  const storageRoot = normalizeCanvasPath(msg?.storageRoot || '');
  if (storageRoot && !canvasProjectRoot) {
    setCanvasProjectState(storageRoot, getCreativeWorkspaceLabel(mode), { refreshPublish: false, expandBrowser: false });
  }
  if (msg?.job) {
    mergeCreativeRenderJobEntry(msg.job, { render: false });
  }
  if (msg?.job?.id && creativeActiveExport?.serverJobId && msg.job.id === creativeActiveExport.serverJobId && creativeActiveExport?.renderer === 'server-browser') {
    const jobStatus = normalizeCreativeRenderJobStatus(msg.job.status);
    const exportStatus = jobStatus === 'queued'
      ? 'queued'
      : jobStatus === 'running'
      ? 'recording'
      : jobStatus === 'uploading'
      ? 'uploading'
      : jobStatus === 'cancel_requested'
      ? 'canceling'
      : jobStatus === 'completed'
      ? 'completed'
      : jobStatus === 'canceled'
      ? 'canceled'
      : 'failed';
    updateCreativeActiveExportState({
      progress: clamp(Number(msg.job.progress) || 0, 0, 1),
      status: exportStatus,
      progressLabel: msg.job.progressLabel || creativeActiveExport.progressLabel || 'Rendering export',
      cancelRequested: msg.job.cancelRequested === true,
    }, { render: true });
    if (msg?.terminal) {
      const completed = jobStatus === 'completed';
      const exportLabel = String(msg.job.format || creativeActiveExport.format || 'render').toUpperCase();
      if (completed) {
        showToast(`${exportLabel} export complete`, String(msg.job.outputFilename || 'The server render is ready.'), 'success');
      } else if (jobStatus === 'canceled') {
        showToast(`${exportLabel} export canceled`, 'The server render stopped before writing a file.', 'info');
      } else {
        showToast(`${exportLabel} export failed`, String(msg.job.error || 'The server render worker did not finish successfully.'), 'error');
      }
      setCreativeActiveExport(null);
      renderCreativeWorkspace();
    }
  }
  if (msg?.job?.id && creativeActiveExport?.serverJobId && msg.job.id === creativeActiveExport.serverJobId && !msg?.terminal && !msg?.exportSaved) {
    return;
  }
  if (msg?.terminal || msg?.exportSaved) {
    loadCreativeAssets({ force: true, silent: true, renderStart: false, mode }).catch(() => {});
    if (msg?.exportSaved) revealCreativeCanvasForWorkspaceOutput(mode);
    return;
  }
  renderCreativeWorkspace();
});

wsEventBus.on('creative_library_registry_updated', async (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  if (!sid || (sid !== window.activeChatSessionId && sid !== window.agentSessionId)) return;
  try {
    await ensureCreativeFeatureRuntime();
  } catch (error) {
    console.error('[creative] Failed to refresh library registry:', error);
    return;
  }
  const mode = normalizeCreativeMode(msg?.creativeMode || window.currentCreativeMode);
  loadCreativeLibraries({ force: true, silent: true, renderStart: false, mode }).catch(() => {});
});
