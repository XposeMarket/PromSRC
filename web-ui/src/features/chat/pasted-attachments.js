// Keep clipboard normalization independent of the chat page and its UI state.
export function createPastedAttachments(IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, getMimeType) {
function getClipboardFileExtension(mimeType = '', fallbackName = '') {
  const fallbackExt = String(fallbackName || '').split('.').pop().toLowerCase();
  if (fallbackExt && fallbackExt !== fallbackName.toLowerCase()) return fallbackExt;
  const type = String(mimeType || '').toLowerCase();
  if (type.includes('pdf')) return 'pdf';
  if (type.includes('wordprocessingml')) return 'docx';
  if (type.includes('msword')) return 'doc';
  if (type.includes('spreadsheetml')) return 'xlsx';
  if (type.includes('ms-excel')) return 'xls';
  if (type.includes('presentationml')) return 'pptx';
  if (type.includes('ms-powerpoint')) return 'ppt';
  if (type.includes('zip')) return 'zip';
  if (type.includes('json')) return 'json';
  if (type.startsWith('text/')) return 'txt';
  if (type.includes('jpeg') || type.includes('jpg')) return 'jpg';
  if (type.includes('webp')) return 'webp';
  if (type.includes('gif')) return 'gif';
  if (type.includes('bmp')) return 'bmp';
  if (type.includes('svg')) return 'svg';
  if (type.includes('mp4')) return 'mp4';
  if (type.includes('quicktime')) return 'mov';
  if (type.includes('x-m4v')) return 'm4v';
  if (type.includes('webm')) return 'webm';
  if (type.includes('x-msvideo')) return 'avi';
  if (type.includes('x-matroska')) return 'mkv';
  if (type.includes('mpeg')) return 'mpeg';
  if (type.includes('3gpp')) return '3gp';
  return '';
}

function getClipboardImageExtension(mimeType = '') {
  return getClipboardFileExtension(mimeType) || 'png';
}

function getClipboardFileKind(file) {
  const type = String(file?.type || '').toLowerCase();
  const ext = getClipboardFileExtension(type, file?.name);
  if (type.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (type.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) return 'video';
  return 'file';
}

function makePastedAttachmentName(file, index = 0) {
  const rawName = String(file?.name || '').trim();
  if (rawName && rawName !== 'image.png' && rawName !== 'video.mp4' && /\.[a-z0-9]+$/i.test(rawName)) return rawName;
  const kind = getClipboardFileKind(file);
  const ext = getClipboardFileExtension(file?.type, rawName) || (kind === 'image' ? 'png' : kind === 'video' ? 'mp4' : 'bin');
  const stamp = new Date().toISOString()
    .replace(/\.\d+Z$/, '')
    .replace(/[^\dT]/g, '')
    .replace('T', '-');
  const suffix = index > 0 ? `-${index + 1}` : '';
  const prefix = kind === 'image' ? 'pasted-screenshot' : kind === 'video' ? 'pasted-video' : 'pasted-file';
  return `${prefix}-${stamp}${suffix}.${ext}`;
}

function makePastedImageName(file, index = 0) {
  return makePastedAttachmentName(file, index);
}

function normalizePastedAttachmentFile(file, index = 0) {
  if (!file) return null;
  const type = String(file.type || '').toLowerCase();
  const kind = getClipboardFileKind(file);
  if (kind === 'file' && !String(file.name || '').trim()) return null;
  const name = makePastedAttachmentName(file, index);
  const ext = getClipboardFileExtension(type, name);
  const mimeType = file.type || (kind === 'image' ? `image/${ext}` : kind === 'video' ? getMimeType(ext) : '');
  try {
    return new File([file], name, {
      type: mimeType,
      lastModified: file.lastModified || Date.now(),
    });
  } catch {
    file.name = file.name || name;
    return file;
  }
}

function normalizePastedImageFile(file, index = 0) {
  const normalized = normalizePastedAttachmentFile(file, index);
  return getClipboardFileKind(normalized) === 'image' ? normalized : null;
}

function getClipboardAttachmentFiles(clipboardData) {
  if (!clipboardData) return [];
  const files = [];
  const seen = new Set();
  // Prefer size+type for clipboard images: Chromium often exposes the same
  // screenshot via both .files and .items, and generated names differ by ms.
  const clipboardKey = (file) => {
    const size = Number(file?.size || 0);
    const type = String(file?.type || '').toLowerCase();
    const name = String(file?.name || '').trim().toLowerCase();
    if (size > 0) return `blob:${size}:${type || 'application/octet-stream'}`;
    return `name:${name}:${type}`;
  };
  const addFile = (file) => {
    if (!file) return;
    const key = clipboardKey(file);
    if (seen.has(key)) return;
    const normalized = normalizePastedAttachmentFile(file, files.length);
    if (!normalized) return;
    seen.add(key);
    // Also mark the normalized name key so stageFiles can't re-add a twin.
    seen.add(clipboardKey(normalized));
    files.push(normalized);
  };

  const fileList = Array.from(clipboardData.files || []).filter(Boolean);
  if (fileList.length) {
    // When FileList is populated it is authoritative. Reading items too is what
    // double-staged the same screenshot on desktop paste.
    fileList.forEach(addFile);
    return files;
  }

  Array.from(clipboardData.items || []).forEach((item) => {
    if (!item || item.kind !== 'file') return;
    try { addFile(item.getAsFile()); } catch {}
  });

  return files;
}

function getClipboardImageFiles(clipboardData) {
  return getClipboardAttachmentFiles(clipboardData)
    .filter((file) => getClipboardFileKind(file) === 'image');
}

async function getBrowserClipboardImageFiles() {
  // Chromium occasionally omits an image from ClipboardEvent.clipboardData
  // while still exposing it through the async Clipboard API (notably copied
  // macOS screenshots in a normal browser tab).
  if (!navigator.clipboard?.read) return [];
  const files = [];
  const seen = new Set();
  const addFile = (file) => {
    const normalized = normalizePastedAttachmentFile(file, files.length);
    if (!normalized || getClipboardFileKind(normalized) !== 'image') return;
    const key = `${normalized.name}:${normalized.size}:${normalized.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(normalized);
  };
  try {
    const items = await navigator.clipboard.read();
    for (const item of items || []) {
      const imageType = Array.from(item?.types || []).find((type) => /^image\//i.test(String(type)));
      if (!imageType) continue;
      const blob = await item.getType(imageType);
      if (blob) addFile(blob);
    }
  } catch (err) {
    console.debug('[ChatPage] async clipboard image read unavailable:', err);
  }
  return files;
}
  return {getClipboardFileKind, getClipboardAttachmentFiles, getBrowserClipboardImageFiles};
}
