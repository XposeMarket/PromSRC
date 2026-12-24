/** Workspace paths, content types and file streaming shared by the canvas routes. */
import path from 'path';
import { getConfig } from '../../config/config';
import { isPublicDistributionBuild, resolvePrometheusRoot } from '../../runtime/distribution';

export function getWorkspaceRoot(): string {
  return getConfig().getWorkspacePath();
}

export function isPathInside(basePath: string, targetPath: string): boolean {
  const base = path.resolve(String(basePath || ''));
  const target = path.resolve(String(targetPath || ''));
  if (!base || !target) return false;
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Dev-only: in non-public builds, the canvas (e.g. end-of-turn diffs) may open
// Prometheus's own source files, which live in the project root outside the
// workspace. Mirror the prom-root read allowlist so src/web-ui/etc. are
// viewable while .git/node_modules/.env/secrets stay blocked. Public builds
// keep strict workspace-only behavior.
const CANVAS_DEV_ROOT_ALLOWED_DIRS = new Set([
  '.prometheus', 'scripts', 'electron', 'build', 'dist', 'src', 'web-ui', 'generated',
]);
const CANVAS_DEV_ROOT_DENIED_DIRS = new Set([
  '.git', 'node_modules', '.env', '.env.local', '.env.development',
  '.env.production', '.env.test', '.npm', '.cache', '.turbo', '.next', '.pnpm-store',
]);
function isCanvasDevRootAllowed(absPath: string): boolean {
  if (isPublicDistributionBuild()) return false;
  let projectRoot = '';
  try { projectRoot = resolvePrometheusRoot(); } catch { return false; }
  if (!projectRoot || !isPathInside(projectRoot, absPath)) return false;
  const rel = path.relative(projectRoot, absPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..')) return false;
  const topLevel = (rel.split('/')[0] || '').toLowerCase();
  if (!topLevel) return false;
  if (CANVAS_DEV_ROOT_DENIED_DIRS.has(topLevel)) return false;
  if (topLevel.includes('secret') || topLevel.includes('credential')) return false;
  return CANVAS_DEV_ROOT_ALLOWED_DIRS.has(topLevel);
}

export function resolveCanvasPath(rawPath: string): { workspacePath: string; absPath: string; relPath: string; inWorkspace: boolean } {
  const workspacePath = getWorkspaceRoot();
  const candidatePath = path.isAbsolute(rawPath) ? rawPath : path.join(workspacePath, rawPath);
  const absPath = path.resolve(candidatePath);
  const relPath = path.relative(workspacePath, absPath).replace(/\\/g, '/');
  const inWorkspace = !(relPath.startsWith('..') || path.isAbsolute(relPath));
  const cfg = getConfig().getConfig() as any;
  const allowedPaths = Array.isArray(cfg?.tools?.permissions?.files?.allowed_paths)
    ? cfg.tools.permissions.files.allowed_paths
        .map((allowed: any) => String(allowed || '').trim())
        .filter(Boolean)
        .map((allowed: string) => path.resolve(allowed))
    : [];
  const isAllowed = allowedPaths.some((allowed: string) => isPathInside(allowed, absPath));
  if (!inWorkspace && !isAllowed && !isCanvasDevRootAllowed(absPath)) {
    throw new Error('Path outside workspace or allowed directories');
  }
  return { workspacePath, absPath, relPath, inWorkspace };
}

export function guessContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.pdf':
      return 'application/pdf';
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.doc':
      return 'application/msword';
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case '.xls':
      return 'application/vnd.ms-excel';
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case '.ppt':
      return 'application/vnd.ms-powerpoint';
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.glb':
      return 'model/gltf-binary';
    case '.gltf':
      return 'model/gltf+json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.ico':
      return 'image/x-icon';
    case '.mp4':
      return 'video/mp4';
    case '.m4v':
      return 'video/x-m4v';
    case '.mov':
      return 'video/quicktime';
    case '.webm':
      return 'video/webm';
    case '.ogv':
      return 'video/ogg';
    case '.avi':
      return 'video/x-msvideo';
    case '.mkv':
      return 'video/x-matroska';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
      return 'audio/mp4';
    case '.wav':
      return 'audio/wav';
    case '.ogg':
      return 'audio/ogg';
    case '.aac':
      return 'audio/aac';
    case '.flac':
      return 'audio/flac';
    case '.txt':
      return 'text/plain; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}
