// Design-mode click-to-edit popovers for canvas previews.
import { escHtml, showToast } from '../../../utils.js';
import { addProcessEntry } from '../runtime.js';
import { normalizeCreativeMode } from '../creative/mode.js';
import { activeCanvasTabId, canvasEditor, canvasTabs, canvasUpdatePreview, setCanvasEditorValue, setCanvasMode } from '../canvas/editor.js';
import { getBrowserCanvasState, isBrowserCanvasSurfaceActive } from '../browser/session.js';
import {
  getBrowserDesignAnnotationSelections, hideBrowserDesignPopovers, renderBrowserDesignSelectionPillMarkup,
  renderDesignAnnotationPillMarkup,
} from './browser-design.js';
import { getActiveChatHighlightedTextContext, renderHighlightedTextPillMarkup } from '../composer/highlighted-text.js';
import { canvasPresentFile } from '../canvas/workspace-files.js';
import { sendChat } from '../composer/send.js';
import { creativeHtmlMotionSelectedElementContext } from '../creative/html-motion-editor.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import {
  extractDesignElementContext, insertInFileContent, loadCanvasFileSnapshot, parseDesignOpsFromText, patchHtmlAttributesContent,
  replaceInFileContent, replaceInnerTextContent, resolveDesignFilePath, resolveDesignSelectionSourceCandidates,
  upsertCssRuleContent, writeCanvasFileSnapshot,
} from './design-sources.js';
import { syncChatAttachmentStackVisibility } from '../composer/attachments.js';

export let designSelectedElementContext = null;

export function updateDesignSelectionChip() {
  const chip = document.getElementById('chat-design-selection-chip');
  const pills = document.getElementById('chat-design-selection-pills');
  const highlightedContext = getActiveChatHighlightedTextContext();
  const setSingleSelectionPill = (context) => {
    if (!pills) return;
    if (!context) {
      renderDesignSelectionPills();
      return;
    }
    const annotationCount = designMultiSelectedElements.length || 1;
    const annotationLabel = annotationCount === 1 ? 'Annotation' : `${annotationCount} Annotations`;
    if (chip) {
      chip.textContent = annotationLabel;
      chip.title = `${annotationLabel} attached to the next message`;
      chip.style.display = 'block';
    }
    pills.style.display = 'flex';
    const elementPill = renderDesignAnnotationPillMarkup(annotationCount);
    pills.innerHTML = [renderHighlightedTextPillMarkup(highlightedContext), elementPill].filter(Boolean).join('');
    syncChatAttachmentStackVisibility();
  };
  const browserState = getBrowserCanvasState();
  const browserAnnotations = isBrowserCanvasSurfaceActive()
    ? getBrowserDesignAnnotationSelections(browserState)
    : [];
  if (browserAnnotations.length || highlightedContext) {
    if (chip) {
      const count = browserAnnotations.length + (highlightedContext ? 1 : 0);
      chip.textContent = `${count === 1 ? 'Annotation' : `${count} Annotations`} attached`;
      chip.title = 'Chat annotations attached to the next message';
      chip.style.display = 'block';
    }
    if (pills) {
      pills.style.display = 'flex';
      pills.innerHTML = [
        renderHighlightedTextPillMarkup(highlightedContext),
        ...browserAnnotations.map((selection, index) => renderBrowserDesignSelectionPillMarkup(selection, index)),
      ].filter(Boolean).join('');
      syncChatAttachmentStackVisibility();
    }
    return;
  }
  if (normalizeCreativeMode(window.currentCreativeMode) === 'video' && creativeHtmlMotionSelectedElementContext) {
    const ctx = creativeHtmlMotionSelectedElementContext;
    const label = ctx.selector
      || (ctx.id ? `#${ctx.id}` : '')
      || ctx.role
      || ctx.tagName
      || 'element';
    const text = String(ctx.text || '').trim().replace(/\s+/g, ' ');
    const timing = ctx.timing
      ? [ctx.timing.startMs != null ? `${ctx.timing.startMs}ms` : '', ctx.timing.durationMs != null ? `${ctx.timing.durationMs}ms` : ''].filter(Boolean).join(' / ')
      : '';
    if (chip) {
      chip.textContent = `HTML Motion: ${String(label).slice(0, 90)}${text ? ` :: ${text.slice(0, 70)}` : ''}`;
      chip.title = [
        `Selected HTML motion element: ${label}`,
        text ? `Text: ${text}` : '',
        timing ? `Timing: ${timing}` : '',
        ctx.pretext ? `PreText: ${ctx.pretext.lineCount || '?'} line(s), ${ctx.pretext.measuredHeight || '?'}px measured / ${ctx.pretext.availableHeight || '?'}px box` : '',
        ctx.snippet ? `Snippet:\n${ctx.snippet}` : '',
      ].filter(Boolean).join('\n\n');
      chip.style.display = 'block';
    }
    return;
  }
  if (normalizeCreativeMode(window.currentCreativeMode) !== 'design' || !designSelectedElementContext) {
    if (chip) {
      chip.style.display = 'none';
      chip.textContent = '';
      chip.title = '';
    }
    setSingleSelectionPill(null);
    return;
  }
  const annotationCount = designMultiSelectedElements.length || 1;
  const annotationLabel = annotationCount === 1 ? 'Annotation' : `${annotationCount} Annotations`;
  if (chip) {
    chip.textContent = annotationLabel;
    chip.title = `${annotationLabel} attached to the next message`;
    chip.style.display = 'block';
  }
  setSingleSelectionPill(designSelectedElementContext);
}

export function clearDesignSelectionContext() {
  if (designLastClickedFrame?.contentDocument) {
    try {
      designLastClickedFrame.contentDocument
        .querySelectorAll('[data-prometheus-design-selected="true"]')
        .forEach((node) => node.removeAttribute('data-prometheus-design-selected'));
    } catch {}
  }
  designSelectedElementContext = null;
  updateDesignSelectionChip();
  if (typeof hideAllDesignPopovers === 'function') hideAllDesignPopovers();
  if (typeof hideBrowserDesignPopovers === 'function') hideBrowserDesignPopovers();
  designLastClickedElement = null;
  designLastClickedFrame = null;
}

// === Design-mode click-to-edit popover system ===
let designActionPopoverEl = null;
let designChatPopoverEl = null;
let designFilesPopoverEl = null;
let designLastClickedFrame = null;
let designLastClickedElement = null;
let designSelectMode = false;
export let designMultiSelectedElements = [];
let designSelectModeOutsideHandler = null;

function getDesignPreviewTabPath() {
  const tab = canvasTabs.find((t) => t.id === activeCanvasTabId);
  return tab?.diskPath || '';
}

export function repositionDesignPopovers() {
  if (designActionPopoverEl && designActionPopoverEl.style.display !== 'none' && designLastClickedElement && designLastClickedFrame) {
    showDesignActionPopover(designLastClickedElement, designLastClickedFrame);
  }
  if (designChatPopoverEl && designChatPopoverEl.style.display !== 'none' && designLastClickedElement && designLastClickedFrame) {
    positionDesignChatPopover(designLastClickedElement, designLastClickedFrame);
  }
}

function hideAllDesignPopovers() {
  if (designActionPopoverEl) designActionPopoverEl.style.display = 'none';
  if (designChatPopoverEl) designChatPopoverEl.style.display = 'none';
  if (designFilesPopoverEl) designFilesPopoverEl.style.display = 'none';
}

export function getDesignFrameScale(frame) {
  const rect = frame?.getBoundingClientRect?.();
  const width = Number(frame?.offsetWidth || 0);
  return rect?.width && width ? rect.width / width : 1;
}

function showDesignActionPopover(element, frame) {
  if (!designActionPopoverEl) {
    designActionPopoverEl = document.createElement('div');
    designActionPopoverEl.id = 'design-action-popover';
    designActionPopoverEl.style.cssText = 'position:fixed;z-index:10000;display:none;gap:4px;padding:4px;border-radius:10px;border:1px solid rgba(255,255,255,0.14);background:rgba(17,15,14,0.96);box-shadow:0 8px 24px rgba(0,0,0,0.45);backdrop-filter:blur(12px);font-family:Manrope,sans-serif';
    designActionPopoverEl.innerHTML = `
      <button type="button" onclick="handleDesignEdit()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(214,183,94,0.16);color:#fdba74;border-radius:6px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:pen-2-bold-duotone" width="14" height="14"></iconify-icon>Edit</button>
      <button type="button" onclick="handleDesignChat()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(56,189,248,0.16);color:#bae6fd;border-radius:6px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:chat-round-line-bold-duotone" width="14" height="14"></iconify-icon>Chat</button>
      <button type="button" onclick="handleDesignSelect()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(168,85,247,0.18);color:#d8b4fe;border-radius:6px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:cursor-square-bold-duotone" width="14" height="14"></iconify-icon>Select</button>
    `;
    document.body.appendChild(designActionPopoverEl);
  }
  designActionPopoverEl.style.display = 'flex';
  const frameRect = frame.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  const scale = getDesignFrameScale(frame);
  const pw = designActionPopoverEl.offsetWidth || 160;
  const ph = designActionPopoverEl.offsetHeight || 34;
  const absLeft = frameRect.left + (rect.left * scale);
  const absTop = frameRect.top + (rect.top * scale);
  const scaledHeight = rect.height * scale;
  let top = absTop - ph - 8;
  if (top < 12) top = absTop + scaledHeight + 8;
  let left = absLeft;
  if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
  if (left < 8) left = 8;
  designActionPopoverEl.style.left = `${left}px`;
  designActionPopoverEl.style.top = `${top}px`;
}

function isDesignElementTextEditable(element) {
  if (!element || element.nodeType !== 1) return false;
  const tag = String(element.tagName || '').toLowerCase();
  if (['input','textarea','select','script','style','img','svg','video','audio','iframe','canvas','picture','source','hr','br','meta','link'].includes(tag)) return false;
  if (!element.childNodes.length) return false;
  const inlineTags = new Set(['b','i','em','strong','span','br','u','small','sup','sub']);
  for (const child of element.childNodes) {
    if (child.nodeType === 3) continue;
    if (child.nodeType === 1 && inlineTags.has(String(child.tagName || '').toLowerCase()) && !child.children.length) continue;
    return false;
  }
  return String(element.textContent || '').trim().length > 0;
}

async function handleDesignEdit() {
  const el = designLastClickedElement;
  const frame = designLastClickedFrame;
  if (designActionPopoverEl) designActionPopoverEl.style.display = 'none';
  if (!el || !frame) return;
  if (isDesignElementTextEditable(el)) {
    showDesignInlineEditor(el, frame);
    return;
  }
  const matches = await findDesignElementInSources(el).catch(() => []);
  if (!matches.length) {
    showToast('No matching source files found for that element.', 'warn');
    return;
  }
  if (matches.length === 1) {
    await openDesignCodeHighlight(matches[0].diskPath, matches[0].matches);
    return;
  }
  showDesignFilesPopover(el, frame, matches);
}

function handleDesignChat() {
  if (designActionPopoverEl) designActionPopoverEl.style.display = 'none';
  if (!designLastClickedElement || !designLastClickedFrame) return;
  showDesignChatPopover(designLastClickedElement, designLastClickedFrame);
}

function showDesignInlineEditor(element, frame) {
  if (!element || !frame) return;
  if (element.dataset.prometheusInlineEditing === '1') return;
  const originalText = String(element.textContent || '');
  element.dataset.prometheusInlineEditing = '1';
  element.dataset.prometheusOriginalText = originalText;
  element.setAttribute('contenteditable', 'true');
  element.spellcheck = false;
  try { element.focus({ preventScroll: false }); } catch { element.focus(); }
  try {
    const doc = frame.contentDocument;
    const range = doc.createRange();
    range.selectNodeContents(element);
    const sel = frame.contentWindow.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
  let canceled = false;
  const cleanup = () => {
    element.removeEventListener('blur', onBlur);
    element.removeEventListener('keydown', onKey);
    element.removeAttribute('contenteditable');
    delete element.dataset.prometheusInlineEditing;
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); canceled = true; element.blur(); }
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); element.blur(); }
  };
  const onBlur = () => {
    cleanup();
    if (canceled) {
      element.textContent = originalText;
      delete element.dataset.prometheusOriginalText;
      return;
    }
    commitDesignInlineEdit(element, originalText);
  };
  element.addEventListener('blur', onBlur);
  element.addEventListener('keydown', onKey);
}

export function _designHtmlEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
}
function _designEscapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

async function commitDesignInlineEdit(el, originalText) {
  const newText = String(el.textContent || '');
  delete el.dataset.prometheusOriginalText;
  if (newText === originalText) return;
  const path = getDesignPreviewTabPath();
  if (!path) {
    el.textContent = originalText;
    showToast('No source file is active for this preview.', 'error');
    return;
  }
  try {
    const res = await fetch(`/api/canvas/file?path=${encodeURIComponent(path)}`);
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Load failed');
    const source = String(data.content || '');
    const origEscaped = _designHtmlEscape(originalText);
    const newEscaped = _designHtmlEscape(newText);
    let updatedSource = null;
    const currentOuter = String(el.outerHTML || '');
    const originalOuter = currentOuter.replace(newEscaped, origEscaped);
    if (originalOuter && originalOuter !== currentOuter && source.includes(originalOuter)) {
      updatedSource = source.replace(originalOuter, currentOuter);
    }
    if (!updatedSource) {
      const re = new RegExp(_designEscapeRe(origEscaped), 'g');
      const count = (source.match(re) || []).length;
      if (count === 1) updatedSource = source.replace(origEscaped, newEscaped);
    }
    if (!updatedSource) {
      el.textContent = originalText;
      showToast('Could not uniquely locate the text in the source file. Use Chat for this edit.', 'warn');
      return;
    }
    const saveRes = await fetch('/api/canvas/file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content: updatedSource }),
    });
    const saveData = await saveRes.json();
    if (!saveData.success) throw new Error(saveData.error || 'Save failed');
    const tab = canvasTabs.find((t) => t.diskPath === path);
    if (tab) {
      tab.content = updatedSource;
      tab.savedContent = updatedSource;
      if (canvasEditor && activeCanvasTabId === tab.id) setCanvasEditorValue(updatedSource);
    }
    showToast('Design: text updated and saved.', 'info');
    addProcessEntry('info', `Design: updated text in ${path}`);
  } catch (err) {
    el.textContent = originalText;
    showToast(`Design edit failed: ${err.message}`, 'error');
  }
}

function handleDesignSelect() {
  if (designActionPopoverEl) designActionPopoverEl.style.display = 'none';
  if (!designLastClickedElement || !designLastClickedFrame) return;
  designSelectMode = true;
  addDesignMultiSelection(designLastClickedElement, designLastClickedFrame);
  installDesignSelectModeOutsideClick();
  showToast('Select mode: click elements to attach. Click outside the canvas to finish.', 'info');
}

function addDesignMultiSelection(element, frame) {
  const ctx = extractDesignElementContext(element, frame);
  if (!ctx) return;
  const key = `${ctx.selector}|${(ctx.htmlSnippet || '').slice(0, 96)}`;
  if (designMultiSelectedElements.some((e) => e._key === key)) return;
  try { element.setAttribute('data-prometheus-design-multi-selected', 'true'); } catch {}
  designMultiSelectedElements.push({ _key: key, context: ctx, element, frame });
  renderDesignSelectionPills();
}

function removeDesignSelectionPill(idx) {
  const entry = designMultiSelectedElements[idx];
  if (entry?.element) {
    try { entry.element.removeAttribute('data-prometheus-design-multi-selected'); } catch {}
  }
  designMultiSelectedElements.splice(idx, 1);
  if (!designMultiSelectedElements.length) {
    clearDesignSelectionContext();
    return;
  }
  renderDesignSelectionPills();
}

function clearDesignMultiSelectionHighlights() {
  for (const entry of designMultiSelectedElements) {
    if (entry?.element) {
      try { entry.element.removeAttribute('data-prometheus-design-multi-selected'); } catch {}
    }
    if (entry?.frame?.contentDocument) {
      try {
        entry.frame.contentDocument.querySelectorAll('[data-prometheus-design-multi-selected="true"]').forEach((node) => node.removeAttribute('data-prometheus-design-multi-selected'));
      } catch {}
    }
  }
}

export function clearDesignMultiSelection() {
  clearDesignMultiSelectionHighlights();
  designMultiSelectedElements = [];
  renderDesignSelectionPills();
}

function clearDesignSelectionAttachments() {
  clearDesignMultiSelection();
  clearDesignSelectionContext();
  exitDesignSelectMode();
}

function renderDesignSelectionPills() {
  const cont = document.getElementById('chat-design-selection-pills');
  if (!cont) return;
  const highlightedPill = renderHighlightedTextPillMarkup();
  const designModeActive = normalizeCreativeMode(window.currentCreativeMode) === 'design';
  if ((!designModeActive || !designMultiSelectedElements.length) && !highlightedPill) {
    cont.style.display = 'none';
    cont.innerHTML = '';
    syncChatAttachmentStackVisibility();
    return;
  }
  cont.style.display = 'flex';
  const designPill = designModeActive && designMultiSelectedElements.length
    ? renderDesignAnnotationPillMarkup(designMultiSelectedElements.length)
    : '';
  cont.innerHTML = [highlightedPill, designPill].filter(Boolean).join('');
  syncChatAttachmentStackVisibility();
}

function installDesignSelectModeOutsideClick() {
  if (designSelectModeOutsideHandler) return;
  designSelectModeOutsideHandler = (e) => {
    if (!designSelectMode) return;
    const canvasPanel = document.getElementById('canvas-panel');
    if (canvasPanel && canvasPanel.contains(e.target)) return;
    exitDesignSelectMode();
  };
  document.addEventListener('mousedown', designSelectModeOutsideHandler, true);
}

function exitDesignSelectMode() {
  designSelectMode = false;
  clearDesignMultiSelectionHighlights();
  if (designSelectModeOutsideHandler) {
    document.removeEventListener('mousedown', designSelectModeOutsideHandler, true);
    designSelectModeOutsideHandler = null;
  }
}

function buildDesignSearchNeedles(element) {
  const out = [];
  if (element.id) out.push(`id="${element.id}"`);
  const classes = Array.from(element.classList || []);
  if (classes.length) out.push(`class="${classes.join(' ')}"`);
  const text = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
  if (text && text.length >= 8 && text.length <= 160) out.push(text);
  return out;
}

async function findDesignElementInSources(element) {
  const previewPath = getDesignPreviewTabPath();
  if (!previewPath) return [];
  const files = new Set([previewPath]);
  try {
    const res = await fetch(`/api/canvas/file?path=${encodeURIComponent(previewPath)}`);
    const data = await res.json();
    if (data.success) {
      const hrefs = String(data.content || '').matchAll(/<(?:link|script)[^>]*?(?:href|src)=["']([^"']+)["']/g);
      const sep = previewPath.includes('\\') ? '\\' : '/';
      const dir = previewPath.replace(/[\\/][^\\/]+$/, '');
      for (const m of hrefs) {
        const raw = m[1];
        if (/^https?:/i.test(raw) || raw.startsWith('//') || raw.startsWith('data:') || raw.startsWith('#')) continue;
        const absPath = raw.startsWith('/') ? raw : `${dir}${sep}${raw}`;
        files.add(normalizeCanvasPath(absPath));
      }
    }
  } catch {}
  const needles = buildDesignSearchNeedles(element);
  if (!needles.length) return [];
  const results = [];
  for (const path of files) {
    try {
      const res = await fetch(`/api/canvas/file?path=${encodeURIComponent(path)}`);
      const data = await res.json();
      if (!data.success || data.isBinary || data.isImage) continue;
      const content = String(data.content || '');
      const matches = [];
      for (const needle of needles) {
        let idx = 0;
        while ((idx = content.indexOf(needle, idx)) !== -1) {
          matches.push({ index: idx, length: needle.length });
          idx += Math.max(1, needle.length);
        }
      }
      if (matches.length) results.push({ diskPath: path, name: path.split(/[\\/]/).pop(), matches });
    } catch {}
  }
  results.sort((a, b) => b.matches.length - a.matches.length);
  return results;
}

async function openDesignCodeHighlight(diskPath, matches) {
  await canvasPresentFile(diskPath, diskPath.split(/[\\/]/).pop());
  setCanvasMode('code');
  setTimeout(() => {
    if (!canvasEditor) return;
    canvasEditor.getAllMarks().forEach((m) => { if (m.__designHighlight) m.clear(); });
    const doc = canvasEditor.getDoc();
    matches.forEach((m) => {
      const from = doc.posFromIndex(m.index);
      const to = doc.posFromIndex(m.index + m.length);
      const mark = doc.markText(from, to, { className: 'cm-design-highlight' });
      mark.__designHighlight = true;
    });
    if (matches.length) {
      const first = matches[0];
      const fromPos = doc.posFromIndex(first.index);
      canvasEditor.scrollIntoView(fromPos, 80);
      canvasEditor.setCursor(fromPos);
    }
    canvasEditor.refresh();
    canvasEditor.focus();
  }, 150);
}

function showDesignFilesPopover(element, frame, results) {
  if (!designFilesPopoverEl) {
    designFilesPopoverEl = document.createElement('div');
    designFilesPopoverEl.id = 'design-files-popover';
    designFilesPopoverEl.style.cssText = 'position:fixed;z-index:10000;display:none;min-width:240px;max-width:340px;padding:6px;border-radius:10px;border:1px solid rgba(255,255,255,0.14);background:rgba(17,15,14,0.98);box-shadow:0 12px 32px rgba(0,0,0,0.45);backdrop-filter:blur(14px);font-family:Manrope,sans-serif';
    document.body.appendChild(designFilesPopoverEl);
  }
  designFilesPopoverEl.innerHTML = `
    <div style="padding:6px 8px;font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:#a8a29e">Open in code</div>
    ${results.map((r) => `
      <button type="button" onclick="openDesignFilePick('${escHtml(r.diskPath).replace(/'/g, '&#39;')}')" style="width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border:none;background:transparent;color:#e7e5e4;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;text-align:left" onmouseover="this.style.background='rgba(214,183,94,0.12)';this.style.color='#fdba74'" onmouseout="this.style.background='transparent';this.style.color='#e7e5e4'">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escHtml(r.name)}</span>
        <span style="font-size:10px;color:#78716c;font-weight:700">${r.matches.length} match${r.matches.length === 1 ? '' : 'es'}</span>
      </button>
    `).join('')}
  `;
  designFilesPopoverEl._results = results;
  const frameRect = frame.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  const scale = getDesignFrameScale(frame);
  designFilesPopoverEl.style.display = 'block';
  const pw = designFilesPopoverEl.offsetWidth || 260;
  const absLeft = frameRect.left + (rect.left * scale);
  const absTop = frameRect.top + ((rect.top + rect.height) * scale) + 8;
  let left = absLeft;
  if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
  if (left < 8) left = 8;
  designFilesPopoverEl.style.left = `${left}px`;
  designFilesPopoverEl.style.top = `${absTop}px`;
}

async function openDesignFilePick(diskPath) {
  const results = designFilesPopoverEl?._results || [];
  if (designFilesPopoverEl) designFilesPopoverEl.style.display = 'none';
  const hit = results.find((r) => r.diskPath === diskPath);
  if (hit) await openDesignCodeHighlight(diskPath, hit.matches);
  else { await canvasPresentFile(diskPath, diskPath.split(/[\\/]/).pop()); setCanvasMode('code'); }
}

function positionDesignChatPopover(element, frame) {
  if (!designChatPopoverEl) return;
  const frameRect = frame.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  const scale = getDesignFrameScale(frame);
  const pw = 320;
  const ph = designChatPopoverEl.offsetHeight || 180;
  let left = frameRect.left + (rect.left * scale);
  let top = frameRect.top + ((rect.top + rect.height) * scale) + 8;
  if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
  if (left < 8) left = 8;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, frameRect.top + (rect.top * scale) - ph - 8);
  designChatPopoverEl.style.left = `${left}px`;
  designChatPopoverEl.style.top = `${top}px`;
}

function showDesignChatPopover(element, frame) {
  if (!designChatPopoverEl) {
    designChatPopoverEl = document.createElement('div');
    designChatPopoverEl.id = 'design-chat-popover';
    designChatPopoverEl.style.cssText = 'position:fixed;z-index:10000;display:none;width:320px;padding:10px;border-radius:12px;border:1px solid rgba(255,255,255,0.14);background:rgba(17,15,14,0.98);box-shadow:0 14px 36px rgba(0,0,0,0.5);backdrop-filter:blur(14px);font-family:Manrope,sans-serif;flex-direction:column;gap:8px';
    designChatPopoverEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div style="font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:#a8a29e">Chat about this element</div>
        <button type="button" onclick="hideDesignChatPopover()" style="border:none;background:transparent;color:#a8a29e;font-size:16px;cursor:pointer;padding:0;line-height:1;font-family:inherit">×</button>
      </div>
      <textarea id="design-chat-input" rows="3" placeholder="Ask to change, restyle, or explain this element…" style="width:100%;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:8px;padding:8px 10px;font-size:12px;font-family:inherit;resize:vertical;outline:none"></textarea>
      <div id="design-chat-attachments" style="display:none;flex-wrap:wrap;gap:6px"></div>
      <div style="display:flex;align-items:center;gap:6px">
        <button type="button" onclick="document.getElementById('design-chat-file-input').click()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.05);color:#e7e5e4;border-radius:8px;padding:6px 10px;font-size:11px;font-weight:700;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:paperclip-bold-duotone" width="14" height="14"></iconify-icon>Attach</button>
        <input id="design-chat-file-input" type="file" multiple style="display:none" onchange="onDesignChatFilesChosen(this.files)" />
        <div style="flex:1"></div>
        <button type="button" onclick="submitDesignChatPopover()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(56,189,248,0.28);background:rgba(56,189,248,0.16);color:#bae6fd;border-radius:8px;padding:6px 12px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:plain-bold-duotone" width="14" height="14"></iconify-icon>Send</button>
      </div>
    `;
    document.body.appendChild(designChatPopoverEl);
    const ta = designChatPopoverEl.querySelector('#design-chat-input');
    ta?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitDesignChatPopover(); }
      if (e.key === 'Escape') { e.preventDefault(); hideDesignChatPopover(); }
    });
  }
  designChatPopoverEl._attachments = [];
  const attachList = document.getElementById('design-chat-attachments');
  if (attachList) { attachList.innerHTML = ''; attachList.style.display = 'none'; }
  const ta = document.getElementById('design-chat-input');
  if (ta) ta.value = '';
  designChatPopoverEl.style.display = 'flex';
  positionDesignChatPopover(element, frame);
  setTimeout(() => document.getElementById('design-chat-input')?.focus(), 30);
  installDesignChatOutsideClick();
}

let designChatOutsideHandler = null;
function installDesignChatOutsideClick() {
  if (designChatOutsideHandler) return;
  designChatOutsideHandler = (e) => {
    if (!designChatPopoverEl || designChatPopoverEl.style.display === 'none') return;
    if (designChatPopoverEl.contains(e.target)) return;
    hideDesignChatPopover();
  };
  document.addEventListener('mousedown', designChatOutsideHandler, true);
}

function hideDesignChatPopover() {
  if (designChatPopoverEl) designChatPopoverEl.style.display = 'none';
  if (designChatOutsideHandler) {
    document.removeEventListener('mousedown', designChatOutsideHandler, true);
    designChatOutsideHandler = null;
  }
}

function onDesignChatFilesChosen(files) {
  if (!designChatPopoverEl) return;
  const arr = Array.from(files || []);
  designChatPopoverEl._attachments = (designChatPopoverEl._attachments || []).concat(arr);
  const list = document.getElementById('design-chat-attachments');
  if (list) {
    list.style.display = designChatPopoverEl._attachments.length ? 'flex' : 'none';
    list.innerHTML = designChatPopoverEl._attachments.map((f, i) => `
      <span style="display:inline-flex;align-items:center;gap:4px;padding:3px 7px;border-radius:999px;background:rgba(255,255,255,0.06);color:#e7e5e4;font-size:10px;font-weight:700">
        <iconify-icon icon="solar:file-bold-duotone" width="12" height="12"></iconify-icon>${escHtml(f.name)}
        <button type="button" onclick="removeDesignChatAttachment(${i})" style="border:none;background:transparent;color:#a8a29e;cursor:pointer;padding:0 2px;font-size:12px;font-family:inherit;line-height:1">×</button>
      </span>
    `).join('');
  }
  const input = document.getElementById('design-chat-file-input');
  if (input) input.value = '';
}

function removeDesignChatAttachment(idx) {
  if (!designChatPopoverEl?._attachments) return;
  designChatPopoverEl._attachments.splice(idx, 1);
  onDesignChatFilesChosen([]);
}

async function submitDesignChatPopover() {
  const textarea = document.getElementById('design-chat-input');
  const text = String(textarea?.value || '').trim();
  if (!text) return;
  const attachments = designChatPopoverEl?._attachments || [];
  const mainInput = document.getElementById('chat-input');
  if (!mainInput) { showToast('Main chat input not found.', 'error'); return; }
  if (attachments.length && typeof window.stageFiles === 'function') {
    try { await window.stageFiles(attachments); } catch {}
  }
  const context = designSelectedElementContext || (designLastClickedElement && designLastClickedFrame ? extractDesignElementContext(designLastClickedElement, designLastClickedFrame) : null);
  if (context && !designSelectedElementContext) designSelectedElementContext = context;
  // The full selection context travels in the private Design caller context.
  // Keep the visible user turn concise and readable.
  mainInput.value = context
    ? `${text}\n\n[Annotation attached]`
    : text;
  hideDesignChatPopover();
  try { await sendChat(); } catch (err) { showToast(`Send failed: ${err.message}`, 'error'); }
}

function applyDesignPreviewSelection(element, frame) {
  const doc = frame?.contentDocument;
  if (!doc) return;
  doc.querySelectorAll('[data-prometheus-design-selected="true"]').forEach((node) => {
    node.removeAttribute('data-prometheus-design-selected');
  });
  if (element && element instanceof frame.contentWindow.HTMLElement) {
    element.setAttribute('data-prometheus-design-selected', 'true');
    designSelectedElementContext = extractDesignElementContext(element, frame);
    void resolveDesignSelectionSourceCandidates(designSelectedElementContext);
    updateDesignSelectionChip();
    addProcessEntry('info', `Design: selected ${designSelectedElementContext?.selector || designSelectedElementContext?.tagName || 'element'} in preview.`);
  } else {
    clearDesignSelectionContext();
  }
}

export function setupDesignPreviewSelection(frame, tab) {
  const doc = frame?.contentDocument;
  if (!doc || !doc.documentElement) return;
  let styleEl = doc.getElementById('prometheus-design-selection-style');
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = 'prometheus-design-selection-style';
    styleEl.textContent = `
      [data-prometheus-design-selected="true"] {
        outline: 2px solid #d6b75e !important;
        outline-offset: 2px !important;
        box-shadow: 0 0 0 4px rgba(214,183,94,0.18), inset 0 0 0 9999px rgba(214,183,94,0.08) !important;
      }
      [data-prometheus-design-multi-selected="true"] {
        outline: 2px solid #a855f7 !important;
        outline-offset: 2px !important;
        box-shadow: 0 0 0 4px rgba(168,85,247,0.22), inset 0 0 0 9999px rgba(168,85,247,0.10) !important;
      }
      [data-prometheus-design-hover="true"] {
        outline: 1px dashed rgba(56,189,248,0.9) !important;
        outline-offset: 2px !important;
        box-shadow: inset 0 0 0 9999px rgba(56,189,248,0.10) !important;
      }
      body[data-prometheus-design-mode="true"] * {
        cursor: crosshair !important;
      }
    `;
    doc.head.appendChild(styleEl);
  }
  if (doc.body) doc.body.dataset.prometheusDesignMode = 'true';
  doc.addEventListener('mouseover', (event) => {
    const target = event.target;
    if (!(target instanceof frame.contentWindow.HTMLElement)) return;
    doc.querySelectorAll('[data-prometheus-design-hover="true"]').forEach((node) => node.removeAttribute('data-prometheus-design-hover'));
    target.setAttribute('data-prometheus-design-hover', 'true');
  }, true);
  doc.addEventListener('mouseout', () => {
    doc.querySelectorAll('[data-prometheus-design-hover="true"]').forEach((node) => node.removeAttribute('data-prometheus-design-hover'));
  }, true);
  doc.addEventListener('mousedown', () => {
    if (designChatPopoverEl && designChatPopoverEl.style.display !== 'none') hideDesignChatPopover();
  }, true);
  let designClickTimeout = null;
  doc.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof frame.contentWindow.HTMLElement)) return;
    if (target.closest('[data-prometheus-inline-editing="1"]')) return;
    if (frame._designBypassClick) return;
    event.preventDefault();
    event.stopPropagation();
    if (designSelectMode) {
      addDesignMultiSelection(target, frame);
      return;
    }
    if (designClickTimeout) clearTimeout(designClickTimeout);
    designClickTimeout = setTimeout(() => {
      designClickTimeout = null;
      applyDesignPreviewSelection(target, frame);
      designLastClickedElement = target;
      designLastClickedFrame = frame;
      showDesignActionPopover(target, frame);
    }, 240);
  }, true);
  doc.addEventListener('dblclick', (event) => {
    const target = event.target;
    if (!(target instanceof frame.contentWindow.HTMLElement)) return;
    if (designSelectMode) return;
    if (designClickTimeout) { clearTimeout(designClickTimeout); designClickTimeout = null; }
    if (designActionPopoverEl) designActionPopoverEl.style.display = 'none';
    event.preventDefault();
    event.stopImmediatePropagation();
    // A synthetic click here used to activate links/file previews, which could
    // unexpectedly hand the user off to Browser mode. Double-click remains a
    // local Design selection/action gesture and never forwards the page click.
    applyDesignPreviewSelection(target, frame);
    designLastClickedElement = target;
    designLastClickedFrame = frame;
    showDesignActionPopover(target, frame);
  }, true);
  frame.contentWindow.addEventListener('scroll', () => repositionDesignPopovers(), true);
  if (designSelectedElementContext?.selector) {
    try {
      const existing = doc.querySelector(designSelectedElementContext.selector);
      if (existing) applyDesignPreviewSelection(existing, frame);
    } catch {}
  } else {
    clearDesignSelectionContext();
  }
  if (tab) tab.mode = 'preview';
}

async function applySingleDesignOp(op) {
  const opName = String(op?.op || '').trim();
  if (!opName) throw new Error('Invalid Design op.');
  let diskPath = '';
  let snapshot = null;
  let nextContent = '';
  let summary = '';

  if (opName === 'patch-css-rule') {
    diskPath = resolveDesignFilePath(op.file, ['css', 'scss', 'less']);
    snapshot = await loadCanvasFileSnapshot(diskPath);
    const selector = String(op.selector || designSelectedElementContext?.selector || '').trim();
    if (!selector) throw new Error('patch-css-rule requires a selector.');
    const declarations = op.declarations && typeof op.declarations === 'object'
      ? op.declarations
      : (op.patch && typeof op.patch === 'object' ? op.patch : {});
    nextContent = upsertCssRuleContent(snapshot.content, selector, declarations);
    summary = `patched CSS rule ${selector} in ${snapshot.name}`;
  } else if (opName === 'patch-html-attributes') {
    diskPath = resolveDesignFilePath(op.file, ['html', 'htm']);
    snapshot = await loadCanvasFileSnapshot(diskPath);
    nextContent = patchHtmlAttributesContent(snapshot.content, op.selector, {
      attributes: op.attributes || op.patch || {},
      styles: op.styles || {},
      removeAttributes: op.removeAttributes || [],
    });
    summary = `patched HTML attributes in ${snapshot.name}`;
  } else if (opName === 'replace-inner-text') {
    diskPath = resolveDesignFilePath(op.file, ['html', 'htm']);
    snapshot = await loadCanvasFileSnapshot(diskPath);
    nextContent = replaceInnerTextContent(snapshot.content, op.selector, op.text ?? op.value ?? '');
    summary = `updated inner text in ${snapshot.name}`;
  } else if (opName === 'replace-in-file') {
    diskPath = resolveDesignFilePath(op.file);
    snapshot = await loadCanvasFileSnapshot(diskPath);
    nextContent = replaceInFileContent(snapshot.content, op);
    summary = `replaced source in ${snapshot.name}`;
  } else if (opName === 'insert-in-file') {
    diskPath = resolveDesignFilePath(op.file);
    snapshot = await loadCanvasFileSnapshot(diskPath);
    nextContent = insertInFileContent(snapshot.content, op);
    summary = `inserted source into ${snapshot.name}`;
  } else {
    throw new Error(`Unsupported Design op: ${opName}`);
  }

  if (nextContent === snapshot.content) {
    return { changed: false, summary: `${summary} (no content change)` };
  }
  await writeCanvasFileSnapshot(snapshot.diskPath, nextContent, { name: snapshot.name });
  return { changed: true, summary, diskPath: snapshot.diskPath };
}

export async function applyDesignAssistantOps(replyText) {
  if (normalizeCreativeMode(window.currentCreativeMode) !== 'design') {
    return { matched: false, applied: 0, errors: [] };
  }
  const parsed = parseDesignOpsFromText(replyText);
  if (!parsed.matched) return { matched: false, applied: 0, errors: [] };

  const results = [];
  const errors = [];
  for (const op of parsed.ops) {
    try {
      const result = await applySingleDesignOp(op);
      results.push(result);
    } catch (err) {
      errors.push(`${String(op?.op || 'op')}: ${String(err?.message || err || 'Unknown error')}`);
    }
  }

  const applied = results.filter((result) => result?.changed).length;
  if (applied > 0) {
    addProcessEntry('result', `Design: applied ${applied} file op${applied === 1 ? '' : 's'}.`);
    results.filter((result) => result?.summary).forEach((result) => addProcessEntry('info', `Design: ${result.summary}`));
    if (errors.length) addProcessEntry('warn', `Design: ${errors.join(' | ')}`);
    const activeTab = canvasTabs.find((tab) => tab.id === activeCanvasTabId) || null;
    if (activeTab?.mode === 'preview') canvasUpdatePreview();
    showToast(`Design applied ${applied} edit${applied === 1 ? '' : 's'}`);
  } else if (errors.length) {
    addProcessEntry('warn', `Design patch parsing matched, but nothing was applied. ${errors.join(' | ')}`);
  }

  return { matched: true, applied, errors };
}
window.clearDesignSelectionContext = clearDesignSelectionContext;
window.clearDesignSelectionAttachments = clearDesignSelectionAttachments;
window.handleDesignEdit = handleDesignEdit;
window.handleDesignChat = handleDesignChat;
window.handleDesignSelect = handleDesignSelect;
window.removeDesignSelectionPill = removeDesignSelectionPill;
window.hideDesignChatPopover = hideDesignChatPopover;
window.submitDesignChatPopover = submitDesignChatPopover;
window.onDesignChatFilesChosen = onDesignChatFilesChosen;
window.removeDesignChatAttachment = removeDesignChatAttachment;
window.openDesignFilePick = openDesignFilePick;
