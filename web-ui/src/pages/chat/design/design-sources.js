// Map design selections to source files and patch them.
import { persistActiveChat } from '../session/session-switch.js';
import { canvasProjectRoot } from '../canvas/project.js';
import { activeCanvasTabId, canvasEditor, canvasRenderTabs, canvasTabs, canvasUpdatePreview, setCanvasEditorValue } from '../canvas/editor.js';
import { canvasWorkspaceTree } from '../canvas/workspace-files.js';
import { designSelectedElementContext } from './design-popovers.js';
import {
  buildProjectAbsolutePath, encodeCanvasPreviewPath, escapeRegex, flattenCanvasWorkspaceFiles, getCanvasLang, getCanvasPathExt,
  getProjectRelativeCanvasPath, isHtmlFile, normalizeCanvasPath,
} from '../canvas/paths.js';

function extractJsonCandidatesFromText(text) {
  const source = String(text || '');
  const candidates = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fence;
  while ((fence = fenceRegex.exec(source)) !== null) {
    const chunk = String(fence[1] || '').trim();
    if (chunk) candidates.push(chunk);
  }
  const stack = [];
  let start = -1;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      if (!stack.length) start = i;
      stack.push(ch);
    } else if (ch === '}' && stack.length) {
      stack.pop();
      if (!stack.length && start >= 0) {
        const chunk = source.slice(start, i + 1).trim();
        if (chunk) candidates.push(chunk);
        start = -1;
      }
    }
  }
  return candidates;
}

export function parseDesignOpsFromText(text) {
  const supportedOps = new Set([
    'patch-css-rule',
    'patch-html-attributes',
    'replace-inner-text',
    'replace-in-file',
    'insert-in-file',
  ]);
  const candidates = extractJsonCandidatesFromText(text);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (!parsed || !Array.isArray(parsed.ops)) continue;
      const ops = parsed.ops.filter((op) => supportedOps.has(String(op?.op || '').trim()));
      if (!ops.length) continue;
      return {
        matched: true,
        ops,
        payload: parsed,
        source: candidate,
      };
    } catch {
      // keep scanning
    }
  }
  return { matched: false, ops: [], payload: null, source: '' };
}

export function getDesignPatchInstruction() {
  return [
    '[DESIGN_PATCH_PROTOCOL]',
    'For Design Mode edit requests, the goal is to change the live project files backing the current canvas, not merely explain a patch.',
    'If file editing tools are available, use them to read and edit the exact canvas files first.',
    'If file tools are not available in this turn, return a JSON object with an "ops" array inside a ```json fenced block so the Design client can apply it.',
    'Supported design ops: patch-css-rule, patch-html-attributes, replace-inner-text, replace-in-file, insert-in-file.',
    'Use patch-css-rule for visual style changes to selected elements and components.',
    'Use patch-html-attributes or replace-inner-text for HTML structure/content changes.',
    'Use replace-in-file or insert-in-file when CSS/JS source files need direct targeted edits.',
    'Always include a target file when you know it. Prefer CSS first for style changes, HTML second for structure/content, and JS only when behavior or generated markup must change.',
  ].join('\n');
}

export function getDesignPreviewEntryPath(tab) {
  const normalizedRoot = normalizeCanvasPath(canvasProjectRoot || '');
  if (!normalizedRoot) return '';
  const preferredTabPath = getProjectRelativeCanvasPath(tab?.diskPath || '', normalizedRoot);
  if (preferredTabPath && isHtmlFile(tab?.name || preferredTabPath)) return preferredTabPath;
  const htmlTab = canvasTabs.find((candidate) => {
    const relativePath = getProjectRelativeCanvasPath(candidate?.diskPath || '', normalizedRoot);
    return relativePath && isHtmlFile(candidate?.name || relativePath);
  });
  if (htmlTab) return getProjectRelativeCanvasPath(htmlTab.diskPath, normalizedRoot);
  return 'index.html';
}

function escapeCanvasPreviewAttribute(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Code previews are an editor surface, not a second browser. Keep links,
// forms, and popup APIs inside the preview so an accidental click cannot
// navigate the Electron renderer or open Prometheus Browser.
export function protectCanvasPreviewDocument(source) {
  const guard = `<script data-prometheus-preview-guard>(function(){
    try {
      var noopOpen = function(){ return null; };
      window.open = noopOpen;
      document.addEventListener('click', function(event){
        var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
        if (anchor) event.preventDefault();
      }, true);
      document.addEventListener('auxclick', function(event){
        var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
        if (anchor) event.preventDefault();
      }, true);
      document.addEventListener('submit', function(event){ event.preventDefault(); }, true);
    } catch (_) {}
  })();<\/script>`;
  const value = String(source || '');
  if (/<script[^>]+data-prometheus-preview-guard/i.test(value)) return value;
  if (/<\/body\s*>/i.test(value)) return value.replace(/<\/body\s*>/i, `${guard}</body>`);
  if (/<\/html\s*>/i.test(value)) return value.replace(/<\/html\s*>/i, `${guard}</html>`);
  return `${value}${guard}`;
}

// Keep Design previews independent from the save request.  Loading the page through
// the project-preview route meant a Code → Preview transition could show a stale or
// blank document while its write was still in flight.  srcdoc renders the editor's
// current contents immediately; this base URL preserves normal relative assets.
export function buildDesignPreviewDocument(content, previewPath) {
  const parts = String(previewPath || '').split('/').filter(Boolean);
  parts.pop();
  const sessionId = encodeURIComponent(String(window.agentSessionId || 'default'));
  const directory = parts.length ? `${encodeCanvasPreviewPath(parts.join('/'))}/` : '';
  const baseHref = `/api/canvas/project-preview/${sessionId}/${directory}`;
  const baseTag = `<base href="${escapeCanvasPreviewAttribute(baseHref)}">`;
  const source = String(content || '');

  let documentSource = '';
  if (/<head\b[^>]*>/i.test(source)) {
    documentSource = source.replace(/<head\b[^>]*>/i, (match) => `${match}${baseTag}`);
  } else if (/<html\b[^>]*>/i.test(source)) {
    documentSource = source.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${baseTag}</head>`);
  } else {
    documentSource = `<!doctype html><html><head>${baseTag}</head><body>${source}</body></html>`;
  }
  return protectCanvasPreviewDocument(documentSource);
}

export async function syncDirtyDesignTabsToDisk() {
  const normalizedRoot = normalizeCanvasPath(canvasProjectRoot || '');
  if (!normalizedRoot) return 0;
  const activeTab = canvasTabs.find((candidate) => candidate.id === activeCanvasTabId) || null;
  if (activeTab && canvasEditor && activeTab.mode !== 'preview' && !activeTab.isImage && !activeTab.isBinary) {
    activeTab.content = canvasEditor.getValue();
  }

  let synced = 0;
  for (const tab of canvasTabs) {
    const relativePath = getProjectRelativeCanvasPath(tab?.diskPath || '', normalizedRoot);
    if (!tab?.dirty || !tab?.diskPath || !relativePath || tab.isImage || tab.isBinary) continue;
    await writeCanvasFileSnapshot(tab.diskPath, String(tab.content || ''), { name: tab.name || relativePath.split('/').pop() || relativePath });
    tab.savedContent = String(tab.content || '');
    tab.dirty = false;
    synced += 1;
  }
  if (synced) canvasRenderTabs();
  return synced;
}

export function resolveDesignFilePath(fileHint, allowedExts = []) {
  const normalizedHint = normalizeCanvasPath(fileHint);
  const allowed = Array.isArray(allowedExts) && allowedExts.length
    ? new Set(allowedExts.map((ext) => String(ext || '').toLowerCase()))
    : null;
  const acceptExt = (filePath) => !allowed || allowed.has(getCanvasPathExt(filePath));
  const allProjectFiles = flattenCanvasWorkspaceFiles(canvasWorkspaceTree).map((relativePath) => buildProjectAbsolutePath(relativePath));
  const candidates = [
    ...canvasTabs.map((tab) => normalizeCanvasPath(tab.diskPath || '')).filter(Boolean),
    ...allProjectFiles,
  ].filter((value, index, array) => array.indexOf(value) === index);
  const activeTab = canvasTabs.find((tab) => tab.id === activeCanvasTabId) || null;

  if (normalizedHint) {
    const exact = candidates.find((candidate) => normalizeCanvasPath(candidate) === normalizedHint && acceptExt(candidate));
    if (exact) return exact;
    const directAbsolute = buildProjectAbsolutePath(normalizedHint);
    const directMatch = candidates.find((candidate) => normalizeCanvasPath(candidate) === directAbsolute && acceptExt(candidate));
    if (directMatch) return directMatch;
    const suffix = normalizedHint.startsWith('/') ? normalizedHint : `/${normalizedHint}`;
    const suffixMatch = candidates.find((candidate) => normalizeCanvasPath(candidate).endsWith(suffix) && acceptExt(candidate));
    if (suffixMatch) return suffixMatch;
    const nameMatch = candidates.find((candidate) => String(candidate).split('/').pop() === normalizedHint.split('/').pop() && acceptExt(candidate));
    if (nameMatch) return nameMatch;
    if (acceptExt(directAbsolute)) return directAbsolute;
  }

  if (activeTab?.diskPath && acceptExt(activeTab.diskPath)) return normalizeCanvasPath(activeTab.diskPath);

  const preferredExtOrder = allowed ? Array.from(allowed) : [];
  for (const preferredExt of preferredExtOrder) {
    const match = candidates.find((candidate) => getCanvasPathExt(candidate) === preferredExt);
    if (match) return match;
  }

  const fallback = candidates.find((candidate) => acceptExt(candidate));
  return fallback || '';
}

export async function loadCanvasFileSnapshot(diskPath) {
  const normalizedPath = normalizeCanvasPath(diskPath);
  if (!normalizedPath) throw new Error('No target file was resolved.');
  const existingTab = canvasTabs.find((tab) => normalizeCanvasPath(tab.diskPath || '') === normalizedPath);
  if (existingTab && !existingTab.isImage && !existingTab.isBinary) {
    if (canvasEditor && activeCanvasTabId === existingTab.id && existingTab.mode !== 'preview') {
      existingTab.content = canvasEditor.getValue();
    }
    return {
      diskPath: normalizedPath,
      name: existingTab.name || normalizedPath.split('/').pop() || normalizedPath,
      content: String(existingTab.content || ''),
      tab: existingTab,
    };
  }
  const response = await fetch(`/api/canvas/file?path=${encodeURIComponent(normalizedPath)}`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) {
    throw new Error(data.error || `Could not load ${normalizedPath}`);
  }
  if (data.isImage || data.isBinary) {
    throw new Error(`Unsupported Design patch target: ${normalizedPath}`);
  }
  return {
    diskPath: normalizedPath,
    name: normalizedPath.split('/').pop() || normalizedPath,
    content: String(data.content || ''),
    tab: existingTab || null,
  };
}

export async function writeCanvasFileSnapshot(diskPath, content, options = {}) {
  const normalizedPath = normalizeCanvasPath(diskPath);
  const response = await fetch('/api/canvas/file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: normalizedPath, content }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) {
    throw new Error(data.error || `Could not save ${normalizedPath}`);
  }

  let tab = canvasTabs.find((candidate) => normalizeCanvasPath(candidate.diskPath || '') === normalizedPath) || null;
  const fileName = options.name || normalizedPath.split('/').pop() || normalizedPath;
  if (!tab) {
    tab = {
      id: `ctab_${Math.random().toString(36).slice(2)}`,
      name: fileName,
      content,
      savedContent: content,
      diskPath: normalizedPath,
      dirty: false,
      mode: isHtmlFile(fileName) ? 'preview' : 'code',
      language: getCanvasLang(fileName),
    };
    canvasTabs.push(tab);
  } else {
    tab.name = fileName;
    tab.content = content;
    tab.savedContent = content;
    tab.dirty = false;
    tab.isImage = false;
    tab.isBinary = false;
  }

  if (activeCanvasTabId === tab.id) {
    if (canvasEditor && tab.mode !== 'preview') setCanvasEditorValue(content);
    if (tab.mode === 'preview') canvasUpdatePreview();
  }
  canvasRenderTabs();
  persistActiveChat();
  return tab;
}

function serializeHtmlDocument(doc) {
  const doctype = doc?.doctype ? '<!DOCTYPE html>\n' : '<!DOCTYPE html>\n';
  return `${doctype}${doc.documentElement.outerHTML}`;
}

function queryDesignHtmlTarget(doc, selector) {
  const primarySelector = String(selector || '').trim();
  if (primarySelector) {
    try {
      const found = doc.querySelector(primarySelector);
      if (found) return found;
    } catch {
      // ignore invalid selector and fall through
    }
  }
  const selectedId = String(designSelectedElementContext?.id || '').trim();
  if (selectedId) {
    try {
      const found = doc.getElementById(selectedId);
      if (found) return found;
    } catch {}
  }
  const selectedSelector = String(designSelectedElementContext?.selector || '').trim();
  if (selectedSelector) {
    try {
      const found = doc.querySelector(selectedSelector);
      if (found) return found;
    } catch {}
  }
  return null;
}

function normalizeCssPropertyName(name) {
  return String(name || '')
    .replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`)
    .trim()
    .toLowerCase();
}

export function upsertCssRuleContent(content, selector, declarations = {}) {
  const nextDeclarations = {};
  Object.entries(declarations || {}).forEach(([key, value]) => {
    const prop = normalizeCssPropertyName(key);
    if (!prop) return;
    nextDeclarations[prop] = String(value);
  });
  if (!selector || !Object.keys(nextDeclarations).length) return String(content || '');

  const selectorRegex = new RegExp(`(^|\\n)\\s*${escapeRegex(selector)}\\s*\\{([\\s\\S]*?)\\}`, 'm');
  const source = String(content || '');
  const match = source.match(selectorRegex);
  if (match) {
    const originalBlock = String(match[2] || '');
    const parsedDeclarations = {};
    originalBlock.replace(/([a-zA-Z-]+)\s*:\s*([^;]+);?/g, (_full, prop, value) => {
      parsedDeclarations[normalizeCssPropertyName(prop)] = String(value).trim();
      return _full;
    });
    const merged = { ...parsedDeclarations, ...nextDeclarations };
    const ruleBody = Object.entries(merged)
      .map(([prop, value]) => `  ${prop}: ${value};`)
      .join('\n');
    return source.replace(selectorRegex, `${match[1] || '\n'}${selector} {\n${ruleBody}\n}`);
  }

  const newRule = `${selector} {\n${Object.entries(nextDeclarations).map(([prop, value]) => `  ${prop}: ${value};`).join('\n')}\n}`;
  return `${source.replace(/\s*$/, '')}\n\n${newRule}\n`;
}

export function patchHtmlAttributesContent(content, selector, patch = {}) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(content || ''), 'text/html');
  const target = queryDesignHtmlTarget(doc, selector);
  if (!target) throw new Error(`Could not find HTML selector ${selector || '(selected element)'}.`);

  const attributes = patch.attributes && typeof patch.attributes === 'object' ? patch.attributes : {};
  const styles = patch.styles && typeof patch.styles === 'object' ? patch.styles : {};
  const removeAttributes = Array.isArray(patch.removeAttributes) ? patch.removeAttributes : [];

  Object.entries(attributes).forEach(([name, value]) => {
    if (value === null || value === undefined || value === false) target.removeAttribute(name);
    else target.setAttribute(name, String(value));
  });
  removeAttributes.forEach((name) => {
    if (name) target.removeAttribute(String(name));
  });
  Object.entries(styles).forEach(([name, value]) => {
    const prop = normalizeCssPropertyName(name);
    if (!prop) return;
    if (value === null || value === undefined || value === false) target.style.removeProperty(prop);
    else target.style.setProperty(prop, String(value));
  });

  return serializeHtmlDocument(doc);
}

export function replaceInnerTextContent(content, selector, text) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(content || ''), 'text/html');
  const target = queryDesignHtmlTarget(doc, selector);
  if (!target) throw new Error(`Could not find HTML selector ${selector || '(selected element)'}.`);
  target.textContent = String(text ?? '');
  return serializeHtmlDocument(doc);
}

export function replaceInFileContent(content, op = {}) {
  const source = String(content || '');
  const find = op.find;
  const replace = String(op.replace ?? '');
  if (find === undefined || find === null || find === '') {
    throw new Error('replace-in-file requires a non-empty "find" value.');
  }
  if (op.regex) {
    const flags = String(op.flags || (op.all ? 'g' : '')).trim();
    const pattern = new RegExp(String(find), flags);
    if (!pattern.test(source)) throw new Error(`Pattern not found: ${find}`);
    return source.replace(pattern, replace);
  }
  const needle = String(find);
  if (!source.includes(needle)) throw new Error(`Text not found: ${needle}`);
  if (op.all) return source.split(needle).join(replace);
  return source.replace(needle, replace);
}

export function insertInFileContent(content, op = {}) {
  const source = String(content || '');
  const text = String(op.text ?? '');
  if (!text) throw new Error('insert-in-file requires "text".');
  if (op.before) {
    const marker = String(op.before);
    const index = source.indexOf(marker);
    if (index < 0) throw new Error(`Marker not found: ${marker}`);
    return `${source.slice(0, index)}${text}${source.slice(index)}`;
  }
  if (op.after) {
    const marker = String(op.after);
    const index = source.indexOf(marker);
    if (index < 0) throw new Error(`Marker not found: ${marker}`);
    return `${source.slice(0, index + marker.length)}${text}${source.slice(index + marker.length)}`;
  }
  return `${source}${source.endsWith('\n') ? '' : '\n'}${text}`;
}

export function buildDesignElementSelector(element) {
  if (!element || !element.tagName) return '';
  if (element.id) return `#${element.id}`;
  const segments = [];
  let cursor = element;
  while (cursor && cursor.nodeType === 1 && segments.length < 5) {
    const tag = String(cursor.tagName || '').toLowerCase();
    if (!tag) break;
    let segment = tag;
    if (cursor.classList?.length) {
      segment += '.' + Array.from(cursor.classList).slice(0, 3).join('.');
    }
    const parent = cursor.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter((candidate) => candidate.tagName === cursor.tagName);
      if (siblings.length > 1) {
        const index = siblings.indexOf(cursor);
        if (index >= 0) segment += `:nth-of-type(${index + 1})`;
      }
    }
    segments.unshift(segment);
    cursor = cursor.parentElement;
    if (cursor?.id) {
      segments.unshift(`#${cursor.id}`);
      break;
    }
  }
  return segments.join(' > ');
}

export function extractDesignElementContext(element, frame) {
  if (!element || !frame) return null;
  const rect = element.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  const computed = frame.contentWindow?.getComputedStyle?.(element);
  const sourceAnchor = getDesignSelectionSourceAnchor(element);
  return {
    tagName: String(element.tagName || '').toLowerCase(),
    id: element.id || '',
    classList: Array.from(element.classList || []),
    selector: buildDesignElementSelector(element),
    sourceAnchor,
    sourceCandidates: [],
    text: String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    htmlSnippet: String(element.outerHTML || '').slice(0, 600),
    bounds: {
      x: Math.round(rect.left - frameRect.left),
      y: Math.round(rect.top - frameRect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    computed: computed ? {
      display: computed.display,
      position: computed.position,
      color: computed.color,
      backgroundColor: computed.backgroundColor,
      font: computed.font,
      fontSize: computed.fontSize,
      fontWeight: computed.fontWeight,
      lineHeight: computed.lineHeight,
      border: computed.border,
      borderRadius: computed.borderRadius,
      padding: computed.padding,
      margin: computed.margin,
    } : {},
  };
}

function getDesignSelectionSourceAnchor(element) {
  const tab = canvasTabs.find((candidate) => candidate.id === activeCanvasTabId);
  const source = String(tab?.content || '');
  const file = String(tab?.diskPath || '');
  if (!source || !file || !element) return file ? { file } : null;

  const countMatches = (needle) => {
    if (!needle) return { index: -1, count: 0 };
    let index = source.indexOf(needle);
    let count = 0;
    let first = index;
    while (index >= 0) {
      count += 1;
      if (count > 1) break;
      index = source.indexOf(needle, index + Math.max(1, needle.length));
    }
    return { index: first, count };
  };
  const id = String(element.id || '').trim();
  const text = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
  const candidates = [
    id ? `id="${id}"` : '',
    id ? `id='${id}'` : '',
    text.length >= 2 && text.length <= 160 ? text : '',
  ].filter(Boolean);
  for (const needle of candidates) {
    const match = countMatches(needle);
    if (match.count !== 1 || match.index < 0) continue;
    const before = source.slice(0, match.index);
    return {
      file,
      line: before.split(/\r?\n/).length,
      column: match.index - Math.max(0, before.lastIndexOf('\n') + 1) + 1,
      matchedBy: id && needle.includes(id) ? 'id' : 'text',
    };
  }
  return { file };
}

function getDesignSourceResolverRevision(tab) {
  const source = String(tab?.content || '');
  let hash = 2166136261;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${source.length}:${(hash >>> 0).toString(36)}`;
}

export async function resolveDesignSelectionSourceCandidates(context) {
  const tab = canvasTabs.find((candidate) => candidate.id === activeCanvasTabId);
  if (!context || !tab?.diskPath) return;
  const selection = {
    selector: String(context.selector || ''),
    id: String(context.id || ''),
    classList: Array.isArray(context.classList) ? context.classList.slice(0, 6) : [],
    text: String(context.text || '').slice(0, 220),
    tagName: String(context.tagName || ''),
  };
  try {
    const response = await fetch('/api/canvas/design-source-resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: String(window.activeChatSessionId || window.agentSessionId || 'default'),
        sourcePath: tab.diskPath,
        revision: getDesignSourceResolverRevision(tab),
        sourceContent: String(tab.content || '').slice(0, 768 * 1024),
        selection,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false || context !== designSelectedElementContext) return;
    const candidates = Array.isArray(data?.candidates) ? data.candidates.slice(0, 12) : [];
    context.sourceCandidates = candidates;
    if ((!context.sourceAnchor || !context.sourceAnchor.line) && candidates[0]) {
      const first = candidates[0];
      context.sourceAnchor = {
        file: first.file,
        line: first.line,
        column: first.column,
        matchedBy: first.matchedBy,
      };
    }
  } catch {
    // The local active-file anchor remains available if source resolution is
    // temporarily unavailable; selection must never block the chat surface.
  }
}
