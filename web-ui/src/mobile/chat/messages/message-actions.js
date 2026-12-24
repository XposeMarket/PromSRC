// Message actions, variants, snippet copy and visual save buttons.
import { ICONS } from '../../mobile-shell.js';
import { pmToast } from '../../mobile-feedback.js';
import { uploadMobileTextFile } from '../../mobile-api.js';
import { _getMobilePromptVariantActiveIndex, _getMobilePromptVariants } from '../history/prompt-variants.js';
import { _wireMobileCheckpointRestoreButtons, _wireMobileFileChangeRows } from './file-changes.js';
import { _mobileMediaUrl, _wireMobileMediaCards } from './media.js';
import { _wireMobileWorkerDecks } from '../worker-deck.js';

function _renderMobileVariantNav(index) {
  const variants = _getMobilePromptVariants(index);
  if (variants.length < 2) return '';
  const active = _getMobilePromptVariantActiveIndex(index);
  return `<span class="pm-msg-variant-nav" aria-label="Prompt variants">
    <button type="button" class="pm-msg-action" data-msg-action="variant-prev" data-msg-index="${index}" ${active <= 0 ? 'disabled' : ''}>‹</button>
    <span>${active + 1}/${variants.length}</span>
    <button type="button" class="pm-msg-action" data-msg-action="variant-next" data-msg-index="${index}" ${active >= variants.length - 1 ? 'disabled' : ''}>›</button>
  </span>`;
}

export function _renderMobileMessageActions(m, index) {
  const terminalFrameReceived = m?._pmFinalReceived === true || m?._done === true;
  if ((m?.streaming && !terminalFrameReceived) || index < 0 || m?._pmHideActions === true) return '';
  const isUser = m?.role === 'user';
  // User messages: no inline action bar — long-press the bubble opens the popover instead.
  if (isUser) {
    const variantNav = _renderMobileVariantNav(index);
    return variantNav ? `<div class="pm-msg-actions pm-msg-actions-user-variants">${variantNav}</div>` : '';
  }
  const secondary = `<button type="button" class="pm-msg-action" data-msg-action="fork" data-msg-index="${index}" title="Fork" aria-label="Fork">${ICONS.fork || ICONS.chev}</button>`;
  return `<div class="pm-msg-actions">
    <button type="button" class="pm-msg-action" data-msg-action="copy" data-msg-index="${index}" title="Copy" aria-label="Copy">${ICONS.clipboard}<input type="checkbox" switch class="pm-haptic-switch-overlay" aria-hidden="true" tabindex="-1" /></button>
    <button type="button" class="pm-msg-action" data-msg-action="speak" data-msg-index="${index}" title="Speak response" aria-label="Speak response">${ICONS.volume || ICONS.play}<input type="checkbox" switch class="pm-haptic-switch-overlay" aria-hidden="true" tabindex="-1" /></button>
    ${secondary.replace('</button>', '<input type="checkbox" switch class="pm-haptic-switch-overlay" aria-hidden="true" tabindex="-1" /></button>')}
  </div>`;
}

export async function _copyMobileSnippetText(text, button = null) {
  const value = String(text || '');
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    pmToast('Snippet copied', 'success');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); pmToast('Snippet copied', 'success'); }
    catch { pmToast('Could not copy snippet', 'error'); }
    finally { ta.remove(); }
  }
  if (button) {
    button.classList.add('copied');
    window.setTimeout(() => button.classList.remove('copied'), 700);
  }
}

function _wireMobileSnippetCopyButtons(root = document) {
  root?.querySelectorAll?.('.pm-bubble .markdown-body pre').forEach((pre) => {
    if (pre.dataset.pmSnippetCopyWired === '1') return;
    pre.dataset.pmSnippetCopyWired = '1';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pm-snippet-copy-btn';
    button.title = 'Copy snippet';
    button.setAttribute('aria-label', 'Copy snippet');
    button.innerHTML = ICONS.clipboard;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const code = pre.querySelector('code');
      _copyMobileSnippetText((code?.innerText || pre.innerText || '').trim(), button);
    });
    pre.appendChild(button);
  });
}

function _mobileHtmlVisualFilename() {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return `prometheus-visual-${ts}.html`;
}

function _mobileNormalizeVisualHtml(raw) {
  const html = String(raw || '').trim();
  if (!html) return '';
  if (/<!doctype html|<html[\s>]/i.test(html)) return html;
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Prometheus Visual</title>
</head>
<body>
${html}
</body>
</html>`;
}

async function _saveMobileHtmlVisual(block, button = null) {
  const raw = block?.getAttribute?.('data-vis-code') || block?.querySelector?.('iframe')?.getAttribute?.('srcdoc') || '';
  const html = _mobileNormalizeVisualHtml(raw);
  if (!html) {
    pmToast('This visual has no HTML source to save.', 'error');
    return;
  }
  try {
    if (button) {
      button.disabled = true;
      button.classList.add('saving');
    }
    const filename = _mobileHtmlVisualFilename();
    const result = await uploadMobileTextFile({ filename, content: html });
    const path = String(result?.relPath || `uploads/${filename}`);
    pmToast('Saved visual to workspace', 'success');
    window.__pmCanvasSheet?.open({
      name: filename,
      kind: 'html',
      path,
      src: _mobileMediaUrl({ path }, 'inline'),
      download: _mobileMediaUrl({ path }, 'download'),
      interactionMode: 'interact',
    });
  } catch (err) {
    pmToast(err?.message || 'Could not save visual', 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove('saving');
    }
  }
}

function _wireMobileVisualSaveButtons(root = document) {
  root?.querySelectorAll?.('.pm-bubble .visual-block[data-vis-lang="html"][data-vis-code]').forEach((block) => {
    // Streaming patches morph the block (dropping this dataset flag) but keep
    // the save row as a visual adornment, so check for the row itself too.
    let sibling = block.nextElementSibling;
    while (sibling?.hasAttribute?.('data-visual-adornment')) {
      if (sibling.classList.contains('pm-visual-save-row')) return;
      sibling = sibling.nextElementSibling;
    }
    block.dataset.pmVisualSaveWired = '1';
    const row = document.createElement('div');
    row.className = 'pm-visual-save-row';
    row.setAttribute('data-visual-adornment', 'save');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pm-visual-save-btn';
    button.title = 'Save HTML visual';
    button.setAttribute('aria-label', 'Save HTML visual to workspace');
    button.innerHTML = `${ICONS.upload}<span>Save HTML</span>`;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      _saveMobileHtmlVisual(block, button);
    });
    row.appendChild(button);
    block.insertAdjacentElement('afterend', row);
  });
}

export function _wireMobileChatEnhancements(root = document) {
  _wireMobileMediaCards(root);
  _wireMobileFileChangeRows(root);
  _wireMobileCheckpointRestoreButtons(root);
  _wireMobileSnippetCopyButtons(root);
  _wireMobileVisualSaveButtons(root);
  _wireMobileWorkerDecks(root);
}
