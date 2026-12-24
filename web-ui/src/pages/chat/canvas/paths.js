// Canvas path and language helpers.
import { canvasProjectRoot } from './project.js';

const CANVAS_LANG_MAP = {
  js:'javascript', ts:'javascript', jsx:'javascript', tsx:'javascript', mjs:'javascript',
  html:'htmlmixed', htm:'htmlmixed',
  css:'css', py:'python', xml:'xml',
  json:'javascript', md:'markdown', txt:'null',
};

export function normalizeCanvasPath(value) {
  return String(value || '').replace(/\\/g, '/').trim();
}

export function getCanvasLang(filename) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  return CANVAS_LANG_MAP[ext] || 'null';
}

export function isHtmlFile(filename) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  return ext === 'html' || ext === 'htm';
}

export function flattenCanvasWorkspaceFiles(nodes, prefix = '') {
  if (!Array.isArray(nodes)) return [];
  const results = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const nodePath = normalizeCanvasPath(node.path || (prefix ? `${prefix}/${node.name || ''}` : (node.name || '')));
    if (node.type === 'file' && nodePath) {
      results.push(nodePath);
      continue;
    }
    if (node.type === 'dir' && Array.isArray(node.children)) {
      results.push(...flattenCanvasWorkspaceFiles(node.children, nodePath));
    }
  }
  return results;
}

export function getCanvasPathExt(filePath) {
  return String(filePath || '').split('.').pop().toLowerCase();
}

export function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildProjectAbsolutePath(relativePath) {
  const rel = normalizeCanvasPath(relativePath);
  if (!rel) return '';
  if (/^[a-z]:\//i.test(rel) || rel.startsWith('/')) return rel;
  if (!canvasProjectRoot) return rel;
  return normalizeCanvasPath(`${canvasProjectRoot}/${rel}`);
}

export function encodeCanvasPreviewPath(relativePath) {
  return String(relativePath || '')
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function getProjectRelativeCanvasPath(targetPath, rootPath = canvasProjectRoot) {
  const normalizedTarget = normalizeCanvasPath(targetPath || '');
  const normalizedRoot = normalizeCanvasPath(rootPath || '');
  if (!normalizedTarget || !normalizedRoot) return '';
  if (normalizedTarget === normalizedRoot) return '';
  const rootPrefix = `${normalizedRoot}/`;
  return normalizedTarget.startsWith(rootPrefix) ? normalizedTarget.slice(rootPrefix.length) : '';
}

export function getCanvasFileIcon(ext) {
  const e = (ext || '').toLowerCase();
  if (['jpg','jpeg','png','gif','webp','bmp','ico','svg'].includes(e)) return '🖼️';
  if (['mp4','mov','avi','mkv','webm'].includes(e)) return '🎥';
  if (['mp3','wav','ogg','flac','m4a'].includes(e)) return '🎵';
  if (['pdf'].includes(e)) return '📄';
  if (['zip','rar','7z','tar','gz'].includes(e)) return '📦';
  if (['doc','docx'].includes(e)) return '📃';
  if (['xls','xlsx','csv'].includes(e)) return '📈';
  if (['ppt','pptx'].includes(e)) return '📊';
  if (['js','ts','jsx','tsx','py','rb','java','c','cpp','go','rs'].includes(e)) return '💻';
  if (['html','htm','css','scss'].includes(e)) return '🌐';
  if (['json','yaml','yml','toml','xml'].includes(e)) return '⚙️';
  if (['md','txt'].includes(e)) return '📝';
  if (['sh','bash'].includes(e)) return '🖥️';
  return '📎';
}
window.getCanvasLang = getCanvasLang;
window.isHtmlFile = isHtmlFile;
