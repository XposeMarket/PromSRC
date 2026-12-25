// Render jobs and the render worker.
import { showToast } from '../../../utils.js';
import {
  creativeRenderJobClient, creativeRenderWorkerController, ensureCreativeFeatureRuntime, requireCreativeFeatureRuntime,
} from './feature-loaders.js';
import { creativeAssetsState, setCreativeAssetsState } from './library.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

let creativeRenderJobReportState = {};
let creativeRenderWorkerBootPromise = null;

export function normalizeCreativeRenderJobStatus(status) {
  return requireCreativeFeatureRuntime().normalizeCreativeRenderJobStatus(status);
}

export function isCreativeRenderJobTerminalStatus(status) {
  return requireCreativeFeatureRuntime().isCreativeRenderJobTerminalStatus(status);
}

function sortCreativeRenderJobEntries(entries = []) {
  return requireCreativeFeatureRuntime().sortCreativeRenderJobEntries(entries);
}

export function getCreativeRenderJobEntry(jobId) {
  const normalizedId = String(jobId || '').trim();
  if (!normalizedId) return null;
  return Array.isArray(creativeAssetsState.renderJobs)
    ? creativeAssetsState.renderJobs.find((candidate) => String(candidate?.id || '').trim() === normalizedId) || null
    : null;
}

export function mergeCreativeRenderJobEntry(entry, options = {}) {
  const jobId = String(entry?.id || '').trim();
  if (!jobId) return null;
  const nextEntry = Object.entries(entry || {}).reduce((acc, [key, value]) => {
    if (value !== undefined) acc[key] = value;
    return acc;
  }, { id: jobId });
  const existing = Array.isArray(creativeAssetsState.renderJobs)
    ? creativeAssetsState.renderJobs.find((candidate) => String(candidate?.id || '').trim() === jobId) || null
    : null;
  const merged = {
    ...(existing || {}),
    ...nextEntry,
    updatedAt: nextEntry.updatedAt || existing?.updatedAt || new Date().toISOString(),
  };
  const nextJobs = Array.isArray(creativeAssetsState.renderJobs)
    ? creativeAssetsState.renderJobs.filter((candidate) => String(candidate?.id || '').trim() !== jobId)
    : [];
  nextJobs.push(merged);
  setCreativeAssetsState({
    ...creativeAssetsState,
    renderJobs: sortCreativeRenderJobEntries(nextJobs),
    counts: {
      ...(creativeAssetsState.counts || {}),
      jobs: Math.max(nextJobs.length, Number(creativeAssetsState.counts?.jobs) || 0),
    },
  });
  if (options.render !== false) renderCreativeWorkspace();
  return merged;
}

function clearCreativeRenderJobReportState(jobId) {
  return creativeRenderJobClient.clearCreativeRenderJobReportState(jobId);
}

export async function createCreativeRenderJob(options = {}) {
  return creativeRenderJobClient.createCreativeRenderJob(options);
}

async function startCreativeRenderJob(jobId) {
  return creativeRenderJobClient.startCreativeRenderJob(jobId);
}

async function updateCreativeRenderJob(jobId, payload = {}, options = {}) {
  return creativeRenderJobClient.updateCreativeRenderJob(jobId, payload, options);
}

export function reportCreativeRenderJobProgress(jobId, payload = {}, options = {}) {
  return creativeRenderJobClient.reportCreativeRenderJobProgress(jobId, payload, options);
}

async function cancelCreativeRenderJob(jobId, options = {}) {
  return creativeRenderJobClient.cancelCreativeRenderJob(jobId, options);
}

async function completeCreativeRenderJob(jobId, { blob, filename, mimeType, mode = window.currentCreativeMode, metadata = null } = {}) {
  return creativeRenderJobClient.completeCreativeRenderJob(jobId, { blob, filename, mimeType, mode, metadata });
}

async function finalizeCreativeRenderJobBundle({ jobId, blob, extension, mimeType, mode = window.currentCreativeMode, metadata = null }) {
  return creativeRenderJobClient.finalizeCreativeRenderJobBundle({ jobId, blob, extension, mimeType, mode, metadata });
}

export async function canvasCancelCreativeRenderJob(jobId) {
  const normalizedId = String(jobId || '').trim();
  if (!normalizedId) return null;
  try {
    const job = await cancelCreativeRenderJob(normalizedId, { silent: false });
    showToast('Render job cancel requested', `Server export job ${normalizedId} will stop as soon as the active renderer yields control.`, 'info');
    return job;
  } catch (err) {
    showToast('Could not cancel render job', String(err?.message || err || 'Could not cancel render job.'), 'error');
    return null;
  }
}

function getCreativeRenderWorkerContext() {
  const source = window.__PROM_CREATIVE_RENDER_CONTEXT;
  if (!source || typeof source !== 'object') return null;
  return {
    ...source,
    root: normalizeCanvasPath(source.root || ''),
    gatewayBaseUrl: String(source.gatewayBaseUrl || window.location.origin || '').trim().replace(/\/+$/, ''),
  };
}

export function isCreativeRenderWorkerMode() {
  return !!getCreativeRenderWorkerContext();
}

async function fetchCreativeRenderJobForWorker(jobId, sessionId) {
  return creativeRenderJobClient.fetchCreativeRenderJobForWorker(jobId, sessionId);
}

async function runCreativeRenderWorkerJob(job) {
  return creativeRenderWorkerController.runCreativeRenderWorkerJob(job);
}

export function bootCreativeRenderWorkerMode() {
  if (creativeRenderWorkerBootPromise) return creativeRenderWorkerBootPromise;
  creativeRenderWorkerBootPromise = ensureCreativeFeatureRuntime()
    .then(() => creativeRenderWorkerController.bootCreativeRenderWorkerMode())
    .catch((error) => {
      creativeRenderWorkerBootPromise = null;
      throw error;
    });
  return creativeRenderWorkerBootPromise;
}
window.canvasCancelCreativeRenderJob = canvasCancelCreativeRenderJob;
