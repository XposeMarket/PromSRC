// Pending files: pick, paste, stage, preview and upload.
import { createPastedAttachments } from '../../../features/chat/pasted-attachments.js';
import { mixedPasteChoice, offerPasteChoice } from '../../../features/chat/mixed-paste.js';
import { escHtml, showToast } from '../../../utils.js';
import { desktopChatRuntime } from '../runtime.js';
import { getBrowserCanvasState, isBrowserDesignMode } from '../browser/session.js';
import { initChatTextSelectionPopover } from './highlighted-text.js';
import { canvasPresentFile } from '../canvas/workspace-files.js';
import { resizeChatInput, updateDesktopComposerSendButton } from './composer-input.js';
import { updateDesktopComposerRichPreview } from './slash-commands.js';
import { composerDraftKey, readComposerDraft, saveComposerDraft } from '../../../features/chat/composer-drafts.js';
import { requestUploadJson, shouldChunkUpload, uploadFileInChunks } from '../../../features/chat/core/chunked-upload.js';
import { designSelectedElementContext } from '../design/design-popovers.js';
import { getCanvasFileIcon } from '../canvas/paths.js';

// ──────────────────────────────────────────────────────────────────────────
// CHAT FILE UPLOAD
// Staged files live in pendingChatFiles[] until the user hits Send.
// On send they are uploaded to workspace/uploads/ and loaded into canvas.
// ──────────────────────────────────────────────────────────────────────────

// Each entry: { file: File, name: string, ext: string, text: string|null }
export let pendingChatFiles = [];
let pendingChatFileStagingPromises = [];

const TEXT_EXTENSIONS = new Set([
  'txt','md','csv','json','js','ts','jsx','tsx','html','htm','css','scss','less',
  'py','rb','php','java','c','cpp','h','go','rs','sh','bash','yaml','yml',
  'toml','ini','cfg','conf','xml','svg','sql','graphql','vue','svelte','log'
]);

// Images — read as DataURL, uploaded as binary, sent to AI as vision attachment
const IMAGE_EXTENSIONS = new Set(['png','jpg','jpeg','webp','gif','bmp','ico']);
export const VIDEO_EXTENSIONS = new Set(['mp4','mov','m4v','webm','avi','mkv','mpeg','mpg','3gp']);
// Other binary types — uploaded as binary, AI reads by path/shell tools
const BINARY_EXTENSIONS = new Set(['pdf','docx','doc','xls','xlsx','pptx','ppt','zip','rar','7z']);

function chatPendingFileKey(fileLike) {
  const file = fileLike?.file || fileLike || {};
  const path = String(file?.path || fileLike?.path || '').trim().toLowerCase();
  if (path) return `path:${path}`;
  const size = Number(file?.size || fileLike?.size || 0);
  const type = String(file?.type || fileLike?.type || '').toLowerCase();
  const name = String(file?.name || fileLike?.name || '').trim().toLowerCase();
  // Pasted screenshots often get unique generated names a few ms apart; size+type
  // is the stable identity for clipboard blobs.
  if (size > 0 && (/^image\//.test(type) || /^video\//.test(type) || /^pasted-/.test(name))) {
    return `blob:${size}:${type || 'application/octet-stream'}`;
  }
  return `file:${name}:${size}:${type}`;
}

export function syncChatAttachmentStackVisibility() {
  const stack = document.getElementById('chat-composer-attachment-stack');
  if (!stack) return;
  const hasVisibleContent = Array.from(stack.children).some((child) => {
    if (child.hidden || child.style.display === 'none') return false;
    return window.getComputedStyle(child).display !== 'none';
  });
  stack.style.display = hasVisibleContent ? 'flex' : 'none';
}

export function renderChatFilePills() {
  document.querySelector('[data-use-paste-text]')?.remove();
  desktopChatRuntime(window.activeChatSessionId)?.replaceAttachments(pendingChatFiles);
  const staging = document.getElementById('chat-file-staging');
  if (!staging) return;
  if (!pendingChatFiles.length) {
    staging.style.display = 'none';
    staging.innerHTML = '';
    syncChatAttachmentStackVisibility();
    updateDesktopComposerSendButton();
    return;
  }
  staging.style.display = 'flex';
  staging.innerHTML = pendingChatFiles.map((f, idx) => {
    const canPreview = IMAGE_EXTENSIONS.has(f.ext) && !!f.dataUrl;
    const name = escHtml(f.name);
    const icon = canPreview
      ? `<img class="pill-thumb" src="${escHtml(f.dataUrl)}" alt="">`
      : `<span class="pill-icon" aria-hidden="true">${getCanvasFileIcon(f.ext)}</span>`;
    const kind = f.ext ? f.ext.toUpperCase() : 'FILE';
    const body = canPreview ? icon : `${icon}<span class="pill-copy">
      <strong class="pill-name">${name}</strong>
      <em class="pill-ext">${escHtml(kind)}</em>
    </span>`;
    return `<div class="chat-file-pill${canPreview ? ' is-previewable' : ''}" title="${name}">
      ${canPreview ? `<button type="button" class="pill-preview" data-preview-index="${idx}" aria-label="Preview ${name}" aria-haspopup="dialog">${body}</button>` : body}
      <button type="button" class="pill-remove" onclick="removeChatFile(${idx})" title="Remove attachment" aria-label="Remove ${name}">&times;</button>
    </div>`;
  }).join('');
  staging.querySelectorAll('.pill-preview').forEach((button) => {
    const entry = pendingChatFiles[Number(button.dataset.previewIndex)];
    button.addEventListener('click', () => openImgPreview(entry.dataUrl, entry.name));
  });
  syncChatAttachmentStackVisibility();
  updateDesktopComposerSendButton();
}

function openImgPreview(src, name) {
  if (!src) return;
  const previous = document.getElementById('img-preview-overlay');
  if (previous?.open) return;
  // A native dialog closes before its queued close event removes it.
  previous?.remove();
  const overlay = document.createElement('dialog');
  overlay.id = 'img-preview-overlay';
  overlay.className = 'img-preview-overlay';
  overlay.setAttribute('aria-label', 'Image preview');
  overlay.innerHTML = `<div class="img-preview-box">
    <button type="button" class="img-preview-close" title="Close" aria-label="Close" autofocus>&times;</button>
    <img alt="">
    <div class="img-preview-name"></div>
  </div>`;
  const image = overlay.querySelector('img');
  image.src = src;
  image.alt = name || 'Image preview';
  const caption = overlay.querySelector('.img-preview-name');
  caption.textContent = name || '';
  caption.hidden = !name;
  overlay.querySelector('.img-preview-close').addEventListener('click', closeImgPreview);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeImgPreview();
  });
  overlay.addEventListener('close', () => overlay.remove(), { once: true });
  document.body.appendChild(overlay);
  overlay.showModal();
}
function closeImgPreview() {
  document.getElementById('img-preview-overlay')?.close();
}
window.openImgPreview = openImgPreview;
window.closeImgPreview = closeImgPreview;

function removeChatFile(idx) {
  pendingChatFiles.splice(idx, 1);
  renderChatFilePills();
}

async function stageFiles(fileList) {
  const queuedKeys = new Set(pendingChatFiles.map(chatPendingFileKey));
  const incomingKeys = new Set();
  const uniqueFiles = Array.from(fileList).filter((file) => {
    const key = chatPendingFileKey(file);
    if (queuedKeys.has(key) || incomingKeys.has(key)) return false;
    incomingKeys.add(key);
    return true;
  });
  if (!uniqueFiles.length) return Promise.resolve([]);
  const promises = uniqueFiles.map(file => new Promise(resolve => {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) {
      const reader = new FileReader();
      reader.onload = e => resolve({ file, name: file.name, ext, text: e.target.result, dataUrl: null, binary: false });
      reader.onerror = () => resolve({ file, name: file.name, ext, text: null, dataUrl: null, binary: false });
      reader.readAsText(file);
    } else if (IMAGE_EXTENSIONS.has(ext)) {
      // Read as DataURL — enables thumbnail preview and vision attachment
      const reader = new FileReader();
      reader.onload = e => resolve({ file, name: file.name, ext, text: null, dataUrl: e.target.result, binary: false, isImage: true });
      reader.onerror = () => resolve({ file, name: file.name, ext, text: null, dataUrl: null, binary: true, isImage: true });
      reader.readAsDataURL(file);
    } else if (VIDEO_EXTENSIONS.has(ext) || BINARY_EXTENSIONS.has(ext)) {
      // Binary — upload to server as base64, AI reads by path
      resolve({ file, name: file.name, ext, text: null, dataUrl: null, binary: true, base64: null, isVideo: VIDEO_EXTENSIONS.has(ext) });
    } else {
      resolve({ file, name: file.name, ext, text: null, dataUrl: null, binary: true });
    }
  }));
  const stagingPromise = Promise.all(promises).then((staged) => {
    const currentKeys = new Set(pendingChatFiles.map(chatPendingFileKey));
    const newEntries = staged.filter((entry) => {
      const key = chatPendingFileKey(entry);
      if (currentKeys.has(key)) return false;
      currentKeys.add(key);
      return true;
    });
    pendingChatFiles.push(...newEntries);
    renderChatFilePills();
    return newEntries;
  }).finally(() => {
    pendingChatFileStagingPromises = pendingChatFileStagingPromises.filter((p) => p !== stagingPromise);
  });
  pendingChatFileStagingPromises.push(stagingPromise);
  return stagingPromise;
}

export async function waitForChatFileStaging() {
  while (pendingChatFileStagingPromises.length) {
    await Promise.allSettled(pendingChatFileStagingPromises.slice());
  }
}

function onChatFileInputChange(event) {
  const files = event.target.files;
  if (!files || !files.length) return;
  stageFiles(files);
  // Reset input so same file can be re-added after removal
  event.target.value = '';
}

const { getClipboardFileKind, getClipboardAttachmentFiles, getBrowserClipboardImageFiles } =
  createPastedAttachments(IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, getMimeType);

function isChatPasteTarget(target) {
  const input = document.getElementById('chat-input');
  const chatView = document.getElementById('chat-view');
  const inputArea = document.querySelector('.chat-input-area');
  if (target === input || inputArea?.contains(target) || chatView?.contains(target)) return true;
  const active = document.activeElement;
  if (active === document.body || active === document.documentElement) return !!chatView;
  return false;
}

function isNonChatEditableTarget(target) {
  if (!target || target === document.getElementById('chat-input')) return false;
  const editable = target.closest?.('input, textarea, select, [contenteditable="true"]');
  return !!editable && editable.id !== 'chat-input';
}

function handleChatPaste(event) {
  if (!isChatPasteTarget(event.target) || isNonChatEditableTarget(event.target)) return;
  // Guard against duplicate capture/bubble listeners or Electron double-dispatch.
  if (event.__promChatPasteHandled) return;
  const files = getClipboardAttachmentFiles(event.clipboardData);
  const pastedText = event.clipboardData?.getData?.('text/plain') || '';
  const current = () => ({session:window.activeChatSessionId,input:document.getElementById('chat-input'),files:pendingChatFiles});
  const choice = files.length && event.target === current().input ? mixedPasteChoice(pastedText.replace(/\r\n?/g,'\n'),event.target,current) : null;
  const stageClipboardFiles = (incoming) => {
    if (!incoming?.length) return;
    const owner = window.activeChatSessionId;
    stageFiles(incoming).then(added=>{
      if (owner === window.activeChatSessionId) offerPasteChoice(choice,added,renderChatFilePills,showToast);
    }).catch((err) => {
      showToast('Could not stage attachment', String(err?.message || err || 'Unknown clipboard error.'), 'error');
    });
    const videoCount = incoming.filter((file) => getClipboardFileKind(file) === 'video').length;
    const imageCount = incoming.filter((file) => getClipboardFileKind(file) === 'image').length;
    const title = incoming.length === 1
      ? (videoCount ? 'Video staged' : imageCount ? 'Screenshot staged' : 'Attachment staged')
      : `${incoming.length} attachments staged`;
    showToast(title, 'Press Send when you are ready.', 'success');
  };

  if (files.length) {
    // Once a file is present, it is the user's attachment intent even if a
    // browser also supplies a text/html representation of that screenshot.
    event.__promChatPasteHandled = true;
    event.preventDefault();
    event.stopImmediatePropagation();
    stageClipboardFiles(files);
    return;
  }

  // Browser screenshots can arrive without clipboardData.files. When there is
  // no text to paste, claim the paste and ask the secure async Clipboard API
  // for an image before the browser silently discards it.
  if (pastedText.trim()) return;
  event.__promChatPasteHandled = true;
  event.preventDefault();
  event.stopImmediatePropagation();
  getBrowserClipboardImageFiles().then((fallbackFiles) => {
    if (fallbackFiles.length) stageClipboardFiles(fallbackFiles);
  });
}

export function ensureChatPasteListener() {
  if (window.__prometheusChatPasteInit) return;
  window.__prometheusChatPasteInit = true;
  // Capture phase makes file/image clipboard handling win before editor or
  // browser listeners can consume the event. Register at module load rather
  // than waiting for the delayed composer setup in browser builds.
  document.addEventListener('paste', handleChatPaste, true);
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('No file bytes available'));
      return;
    }
    const reader = new FileReader();
    reader.onload = (event) => {
      const dataUrl = String(event.target?.result || '');
      const base64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
      if (!base64) reject(new Error('Could not read file bytes'));
      else resolve(base64);
    };
    reader.onerror = () => reject(new Error('Could not read file bytes'));
    reader.readAsDataURL(file);
  });
}

// Upload staged files to workspace/uploads/. Chat images are attachments, not Canvas tabs.
// Returns an array of { name, workspacePath, isImage, base64, mimeType } for context injection.
export async function uploadStagedFilesToCanvas(stagedFiles = pendingChatFiles, { signal } = {}) {
  if (!stagedFiles.length) return [];
  const results = [];
  const throwIfAborted = () => {
    if (!signal?.aborted) return;
    const error = new Error('Request stopped');
    error.name = 'AbortError';
    throw error;
  };
  for (const sf of stagedFiles) {
    throwIfAborted();
    if (sf.text !== null) {
      try {
        const r = await fetch('/api/canvas/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: sf.name, content: sf.text }),
          signal,
        });
        const d = await r.json();
        if (d.success) {
          throwIfAborted();
          await canvasPresentFile(d.absPath, d.filename, { autoOpen: false });
          results.push({ name: sf.name, ext: sf.ext, workspacePath: d.absPath, relPath: d.relPath });
        } else {
          results.push({ name: sf.name, ext: sf.ext, workspacePath: null, error: d.error });
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        results.push({ name: sf.name, ext: sf.ext, workspacePath: null, error: e.message });
      }
    } else if (sf.isImage && sf.dataUrl) {
      const mimeType = sf.dataUrl.split(';')[0].replace('data:', '') || `image/${sf.ext}`;
      const pureBase64 = sf.dataUrl.replace(/^data:[^;]+;base64,/, '');
      try {
        const r = await fetch('/api/canvas/upload-binary', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: sf.name, base64: pureBase64, mimeType }),
          signal,
        });
        const d = await r.json();
        if (d.success) {
          throwIfAborted();
          results.push({ name: sf.name, ext: sf.ext, workspacePath: d.absPath, relPath: d.relPath, isImage: true, base64: pureBase64, mimeType });
        } else {
          results.push({ name: sf.name, ext: sf.ext, workspacePath: null, isImage: true, base64: pureBase64, mimeType, error: d.error });
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        results.push({ name: sf.name, ext: sf.ext, workspacePath: null, isImage: true, base64: pureBase64, mimeType, error: e.message });
      }
    } else if (sf.base64 || sf.binary) {
      const mimeType = getMimeType(sf.ext);
      let base64 = sf.base64;
      try {
        let d = !base64 && shouldChunkUpload(sf.file)
          ? await uploadFileInChunks(sf.file, { filename: sf.name, signal, request: requestUploadJson }) : null;
        if (!d) {
          if (!base64) base64 = await readFileAsBase64(sf.file);
          d = await requestUploadJson('/api/canvas/upload-binary', { method: 'POST', body: JSON.stringify({ filename: sf.name, base64, mimeType }), signal });
        }
        if (d.success) {
          throwIfAborted();
          await canvasPresentFile(d.absPath, d.filename, { autoOpen: false });
          results.push({ name: sf.name, ext: sf.ext, workspacePath: d.absPath, relPath: d.relPath, binary: true, isVideo: !!sf.isVideo, mimeType });
        } else {
          results.push({ name: sf.name, ext: sf.ext, workspacePath: null, binary: true, isVideo: !!sf.isVideo, mimeType, error: d.error });
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        results.push({ name: sf.name, ext: sf.ext, workspacePath: null, binary: true, isVideo: !!sf.isVideo, mimeType, error: e.message });
      }
    } else {
      results.push({ name: sf.name, ext: sf.ext, workspacePath: null, binary: true });
    }
  }
  return results;
}

export function stagedFilesToAttachmentPreviews(stagedFiles) {
  if (!Array.isArray(stagedFiles) || !stagedFiles.length) return [];
  return stagedFiles.map((sf) => {
    if (sf.isImage && sf.dataUrl) {
      return {
        kind: 'image',
        name: sf.name,
        ext: sf.ext || '',
        workspacePath: '',
        dataUrl: sf.dataUrl,
      };
    }
    return {
      kind: sf.isVideo ? 'video' : 'file',
      name: sf.name,
      ext: sf.ext || '',
      workspacePath: '',
      mimeType: sf.binary || sf.isVideo ? getMimeType(sf.ext) : '',
      binary: !!sf.binary,
    };
  });
}

export function uploadResultsToAttachmentPreviews(uploadResults) {
  if (!Array.isArray(uploadResults) || !uploadResults.length) return [];
  return uploadResults.map((r) => {
    if (r.isImage && r.base64 && r.mimeType) {
      return {
        kind: 'image',
        name: r.name,
        ext: r.ext || '',
        workspacePath: r.workspacePath || '',
        relPath: r.relPath || '',
        mimeType: r.mimeType || '',
        dataUrl: `data:${r.mimeType};base64,${r.base64}`,
      };
    }
    return {
      kind: r.isVideo ? 'video' : 'file',
      name: r.name,
      ext: r.ext || '',
      workspacePath: r.workspacePath || '',
      mimeType: r.mimeType || '',
      binary: !!r.binary,
    };
  });
}

export function designSelectionToAttachmentPreview(context = (isBrowserDesignMode() ? getBrowserCanvasState().selectedElement : designSelectedElementContext)) {
  if (!context || typeof context !== 'object') return null;
  const selector = String(context.selector || '').trim();
  const tagName = String(context.tagName || '').trim();
  const text = String(context.text || '').trim().replace(/\s+/g, ' ');
  const snippet = String(context.htmlSnippet || context.snippet || '').trim().replace(/\s+/g, ' ');
  const label = selector || (context.id ? `#${context.id}` : '') || tagName || 'selected element';
  return {
    kind: 'design-selection',
    name: `Selected: ${label}`,
    ext: tagName || 'element',
    workspacePath: String(context.file || ''),
    previewText: (text || snippet || label).slice(0, 180),
    selector,
  };
}
export function getMimeType(ext) {
  const map = {
    pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    doc: 'application/msword', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ppt: 'application/vnd.ms-powerpoint', zip: 'application/zip',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm',
    avi: 'video/x-msvideo', mkv: 'video/x-matroska', mpeg: 'video/mpeg', mpg: 'video/mpeg', '3gp': 'video/3gpp',
  };
  return map[(ext || '').toLowerCase()] || 'application/octet-stream';
}

// Build the context snippet appended to the user message describing uploaded files.
export function buildFileContextNote(uploadResults) {
  if (!uploadResults.length) return '';
  const lines = uploadResults.map(r => {
    if (r.isVideo && r.workspacePath) return `  - "${r.name}" (video) -> saved to: ${r.workspacePath}`;
    if (r.isVideo && !r.workspacePath) return `  - "${r.name}" (video) - upload failed or unavailable`;
    if (r.isImage && r.workspacePath) return `  • "${r.name}" (image) → saved to: ${r.workspacePath}`;
    if (r.isImage && !r.workspacePath) return `  • "${r.name}" (image) — attached for vision analysis`;
    if (r.workspacePath) return `  • "${r.name}" → copied to workspace at: ${r.workspacePath}`;
    if (r.binary) return `  • "${r.name}" — binary file (not copied; view your original)`;
    return `  • "${r.name}" — upload failed: ${r.error || 'unknown error'}`;
  });
  const hasImages = uploadResults.some(r => r.isImage && r.base64);
  const hasVideos = uploadResults.some(r => r.isVideo && r.workspacePath);
  const imageNote = hasImages ? '\nImages above are attached directly — you can see them.' : '';
  const videoNote = hasVideos ? '\nVideos above are saved in the workspace. Use analyze_video when the visual/audio content matters, and in Creative Video mode place them as editable video layers with creative_add_asset or creative_add_element type="video".' : '';
  return `\n\n[UPLOADED FILES]\n${lines.join('\n')}${imageNote}${videoNote}\nUse the exact workspace paths above to read, edit, place, or process files. In Creative Image/Video mode, uploaded images and videos can become editable asset layers with normal x/y/width/height/rotation/opacity/style/animation controls.`;
}

function chatFileUploadInit() {
  // The selection toolbar is independent of file upload, so initialize it
  // before checking for the composer. This also keeps it available on a
  // chat-only/rendered surface that does not expose the upload controls.
  initChatTextSelectionPopover();
  const inputArea = document.querySelector('.chat-input-area');
  if (!inputArea) return;

  // Expand drag target to the full chat column (#chat-view covers messages + input)
  const chatView = document.getElementById('chat-view') || inputArea;

  // Drag-over visual feedback on the full chat column
  chatView.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    chatView.classList.add('drag-over');
  });
  chatView.addEventListener('dragleave', (e) => {
    if (!chatView.contains(e.relatedTarget)) chatView.classList.remove('drag-over');
  });
  chatView.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    chatView.classList.remove('drag-over');
    const files = e.dataTransfer?.files;
    if (files && files.length) stageFiles(files);
  });

  ensureChatPasteListener();
}
window.renderChatFilePills = renderChatFilePills;
window.removeChatFile = removeChatFile;
window.stageFiles = stageFiles;

window.onChatFileInputChange = onChatFileInputChange;
window.uploadStagedFilesToCanvas = uploadStagedFilesToCanvas;
window.buildFileContextNote = buildFileContextNote;
window.chatFileUploadInit = chatFileUploadInit;

// Imports are read-only bindings, so other modules change this state through its owner.
export function assignPendingChatFiles(value) { return (pendingChatFiles = value); }

// A stopped upload goes back whole, in front of anything typed or attached since.
export function returnUnsentToComposer(sessionId, message, files) {
  const key = composerDraftKey('desktop', sessionId);
  const input = window.activeChatSessionId === sessionId ? document.getElementById('chat-input') : null;
  const typed = String(input ? input.value : readComposerDraft(key) || '').trim();
  const text = typed.includes(message) ? typed : [message, typed].filter(Boolean).join('\n\n');
  saveComposerDraft(key, text);
  // Attachments are one staging area shared by every chat.
  pendingChatFiles = [...files.filter((file) => !pendingChatFiles.includes(file)), ...pendingChatFiles];
  renderChatFilePills();
  if (!input) return;
  input.value = text;
  resizeChatInput(input);
  updateDesktopComposerRichPreview(input);
  updateDesktopComposerSendButton();
}
