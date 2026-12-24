/** Where a chat session keeps its creative files, and how names in it are cleaned. */
import fs from 'fs';
import path from 'path';
import { getWorkspaceRoot, resolveCanvasPath } from '../canvas/canvas-files';
import { getCanvasProjectRoot } from '../session';

function sanitizeCreativeStorageSegment(raw: string, fallback = 'default'): string {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

export function sanitizeCreativeSceneFilename(raw: string, fallback = 'creative-scene.json'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._\-() ]/g, '_')
    .replace(/^[/\\]+/, '')
    .replace(/\s+/g, '-');
  const base = cleaned || fallback;
  return base.toLowerCase().endsWith('.json') ? base : `${base}.json`;
}

export function sanitizeCreativeAssetFilename(raw: string | undefined, fallback = 'creative-export.bin'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._\-() ]/g, '_')
    .replace(/^[/\\]+/, '')
    .replace(/\s+/g, '-');
  return cleaned || fallback;
}

export function extensionForMimeType(mimeType: string): string {
  const normalized = String(mimeType || '').split(';')[0]?.trim().toLowerCase() || '';
  switch (normalized) {
    case 'image/png': return '.png';
    case 'image/jpeg': return '.jpg';
    case 'image/svg+xml': return '.svg';
    case 'application/pdf': return '.pdf';
    case 'video/webm': return '.webm';
    case 'video/mp4': return '.mp4';
    case 'image/gif': return '.gif';
    default: return '';
  }
}

function getDefaultCreativeStorageRoot(sessionId: string): string {
  return path.join(getWorkspaceRoot(), 'creative-projects', sanitizeCreativeStorageSegment(sessionId, 'default'));
}

export function buildCreativeStorageRelativePath(workspacePath: string, absPath: string): string {
  const relative = path.relative(workspacePath, absPath).replace(/\\/g, '/');
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : absPath.replace(/\\/g, '/');
}

export function resolveCreativeStorage(sessionId: string, requestedRoot?: string | null): {
  workspacePath: string;
  rootAbsPath: string;
  rootRelPath: string;
  creativeDir: string;
  scenesDir: string;
  exportsDir: string;
  renderJobsDir: string;
  usesProjectRoot: boolean;
} {
  const workspacePath = getWorkspaceRoot();
  const sessionProjectRoot = getCanvasProjectRoot(sessionId);
  const explicitRoot = String(requestedRoot || '').trim();
  let rootAbsPath = '';
  let usesProjectRoot = false;

  if (explicitRoot) {
    rootAbsPath = resolveCanvasPath(explicitRoot).absPath;
    usesProjectRoot = !!sessionProjectRoot && path.resolve(sessionProjectRoot) === rootAbsPath;
  } else if (sessionProjectRoot) {
    rootAbsPath = resolveCanvasPath(sessionProjectRoot).absPath;
    usesProjectRoot = true;
  } else {
    rootAbsPath = getDefaultCreativeStorageRoot(sessionId);
  }

  fs.mkdirSync(rootAbsPath, { recursive: true });
  const creativeDir = path.join(rootAbsPath, 'prometheus-creative');
  const scenesDir = path.join(creativeDir, 'scenes');
  const exportsDir = path.join(creativeDir, 'exports');
  const renderJobsDir = path.join(creativeDir, 'render-jobs');
  fs.mkdirSync(scenesDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });
  fs.mkdirSync(renderJobsDir, { recursive: true });

  return {
    workspacePath,
    rootAbsPath,
    rootRelPath: buildCreativeStorageRelativePath(workspacePath, rootAbsPath),
    creativeDir,
    scenesDir,
    exportsDir,
    renderJobsDir,
    usesProjectRoot,
  };
}
