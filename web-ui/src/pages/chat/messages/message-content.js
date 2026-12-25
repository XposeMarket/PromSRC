// User and assistant message body markup.
import { stripOnboardingControlBlock } from '../../../onboarding/onboarding-block.js';
import { escHtml } from '../../../utils.js';
import { markdownBodyHtml } from '../../../markdown-provisional.js';
import { steerAttachmentsToPreviews } from '../../../features/chat/runtime/chat-steer-events.js';
import { encodeInlineJsString } from '../shared.js';
import { renderRichArtifacts } from './rich-artifacts.js';
import { renderDesktopSlashCommandTokens } from '../composer/slash-commands.js';
import { getCanvasFileIcon } from '../canvas/paths.js';

// ---- Chat ----
export function renderReactSteps(steps) {
  // Subagent history can carry a numeric step count, not a list of actions.
  if (!Array.isArray(steps)) return '';
  const toolSteps = steps.filter(s => s?.action);
  if (toolSteps.length === 0) return '';

  const getSearchDiagnostics = (s) => s?.toolData?.search_diagnostics || s?.diagnostics || null;
  const extractUrls = (s, resultText) => {
    const fromToolData = Array.isArray(s?.toolData?.results)
      ? s.toolData.results.map(r => String(r?.url || '').trim()).filter(u => /^https?:\/\//i.test(u))
      : [];
    const fromText = String(resultText || '').match(/https?:\/\/[^\s)]+/g) || [];
    const merged = [...fromToolData, ...fromText.map(u => String(u).trim())];
    const out = [];
    const seen = new Set();
    for (const u of merged) {
      if (!u || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
      if (out.length >= 5) break;
    }
    return out;
  };
  const providerSummary = (diag) => {
    if (!diag || !Array.isArray(diag.attempted) || !diag.attempted.length) return '';
    return diag.attempted.map(a => {
      const p = String(a.provider || '').toLowerCase();
      const status = String(a.status || '').toLowerCase();
      if (status === 'success') {
        const count = Number.isFinite(a.result_count) ? `, ${a.result_count} result${a.result_count === 1 ? '' : 's'}` : '';
        return `${p}=success${count}`;
      }
      if (status === 'skipped') return `${p}=skipped${a.reason ? ` (${a.reason})` : ''}`;
      return `${p}=failed${a.reason ? ` (${a.reason})` : ''}`;
    }).join(' | ');
  };

  const id = 'steps_' + Math.random().toString(36).slice(2);
  const items = toolSteps.map(s => {
    const resultText = typeof s.toolResult === 'string' ? s.toolResult : JSON.stringify(s.toolResult || '');
    const diag = String(s.action || '') === 'web_search' ? getSearchDiagnostics(s) : null;
    const query = String(diag?.query || s?.params?.query || '').trim();
    const selectedProvider = String(diag?.selected_provider || s?.toolData?.provider || '').toLowerCase();
    const providers = diag ? providerSummary(diag) : '';
    const urls = String(s.action || '') === 'web_search' ? extractUrls(s, resultText) : [];
    return `
      <div class="react-step">
        ${s.thought ? `<div class="react-step-thought">${escHtml(s.thought.slice(0, 120))}</div>` : ''}
        <div class="react-step-action">${escHtml(s.action)}</div>
        ${resultText ? `<div class="react-step-result${resultText.startsWith('ERROR') ? ' error' : ''}">${escHtml(resultText.slice(0, 160))}${resultText.length > 160 ? '…' : ''}</div>` : ''}
        ${diag ? `
          <div style="margin-top:6px;font-size:10px;color:var(--muted);line-height:1.5">
            ${query ? `<div><b>query</b>: ${escHtml(query)}</div>` : ''}
            ${selectedProvider ? `<div><b>provider hit</b>: ${escHtml(selectedProvider)}</div>` : ''}
            ${providers ? `<div><b>providers</b>: ${escHtml(providers)}</div>` : ''}
          </div>
        ` : ''}
        ${String(s.action || '') === 'web_search' && !diag ? `
          <div style="margin-top:6px;font-size:10px;color:var(--muted);line-height:1.5">
            ${selectedProvider ? `<div><b>provider hit</b>: ${escHtml(selectedProvider)}</div>` : ''}
          </div>
        ` : ''}
        ${urls.length ? `
          <div style="margin-top:6px;font-size:10px;line-height:1.6">
            <div style="color:var(--muted);margin-bottom:2px"><b>sources</b>:</div>
            ${urls.slice(0, 3).map((u, i) => `<div>${i + 1}. <a href="${escHtml(u)}" target="_blank" rel="noopener noreferrer">${escHtml(u)}</a></div>`).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  return `
    <div class="react-steps-toggle" onclick="toggleSteps('${id}')">
      ? ${toolSteps.length} tool step${toolSteps.length !== 1 ? 's' : ''} used
    </div>
    <div class="react-steps" id="${id}" style="display:none">${items}</div>
  `;
}

function toggleSteps(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const visible = el.style.display !== 'none';
  el.style.display = visible ? 'none' : 'block';
  el.previousElementSibling.textContent = `${visible ? '?' : '?'} ${el.querySelectorAll('.react-step').length} tool step${el.querySelectorAll('.react-step').length !== 1 ? 's' : ''} used`;
}

export function renderAssistantContent(content, message = null) {
  const text = stripOnboardingControlBlock(String(content || ''));
  const markdownOptions = { visualArtifacts: Array.isArray(message?.richArtifacts) ? message.richArtifacts : [], renderArtifact: (a) => renderRichArtifacts({ richArtifacts: [a] }) };
  const bgHeaderMatch = text.match(/\nBackground agent response:\s*\n?/i) || text.match(/^Background agent response:\s*\n?/i);
  if (bgHeaderMatch && typeof bgHeaderMatch.index === 'number') {
    const splitAt = bgHeaderMatch.index;
    const head = text.slice(0, splitAt).trim();
    const bgBody = text.slice(splitAt + bgHeaderMatch[0].length).trim();
    return `
      <div class="msg-staged">
        ${head ? markdownBodyHtml(head, markdownOptions) : ''}
        <details class="msg-stage msg-stage--bg">
          <summary class="msg-stage-title">Background agent response</summary>
          ${markdownBodyHtml(bgBody || 'No background details provided.', markdownOptions)}
        </details>
      </div>
    `;
  }
  const hasStaged = /(^|\n)(Initial chat|Execution result|Final chat):\s*/i.test(text);
  if (!hasStaged) return markdownBodyHtml(text, markdownOptions);
  const chunks = text
    .split(/\n\s*---\s*\n/g)
    .map(s => String(s || '').trim())
    .filter(Boolean);
  const html = chunks.map((chunk, idx) => {
    const m = chunk.match(/^(Initial chat|Execution result|Final chat):\s*\n?/i);
    const title = m ? m[1] : `Section ${idx + 1}`;
    const body = m ? chunk.slice(m[0].length).trim() : chunk;
    return `
      <div class="msg-stage">
        <div class="msg-stage-title">${escHtml(title)}</div>
        ${markdownBodyHtml(body, markdownOptions)}
      </div>
    `;
  }).join('');
  return `<div class="msg-staged">${html}</div>`;
}

export function renderUserMessageContent(msg) {
  let text = msg.content || '';
  const attachments = Array.isArray(msg.attachmentPreviews) && msg.attachmentPreviews.length
    ? msg.attachmentPreviews
    : steerAttachmentsToPreviews(msg.attachments);
  const designSelections = attachments.filter((attachment) => attachment && attachment.kind === 'design-selection');
  if (attachments.length) {
    text = text.replace(/\n\n\[UPLOADED FILES\][\s\S]*$/, '').trim();
    if (!designSelections.length) text = text.replace(/\n\n\[Design Mode selected element attached\][\s\S]*$/, '').trim();
  }
  text = text.replace(/\n\n\[UPLOADED FILES\][\s\S]*$/, '').trim();
  if (!designSelections.length) text = text.replace(/\n\n\[Design Mode selected element attached\][\s\S]*$/, '').trim();
  const imageAttachments = attachments.filter((a) => a && a.kind === 'image' && (a.dataUrl || a.workspacePath));
  const fileAttachments = attachments.filter((a) => a && a.kind !== 'image' && a.kind !== 'design-selection');
  const imgHtml = imageAttachments.length
    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:5px">${imageAttachments.map((p) => {
        const src = p.dataUrl || `/api/canvas/inline?path=${encodeURIComponent(String(p.workspacePath || ''))}`;
        return `<img src="${escHtml(src)}" class="msg-img-thumb" title="${escHtml(p.name)}" onclick="openImgPreview(this.src, this.title)">`;
      }).join('')}</div>`
    : '';
  const fileHtml = fileAttachments.length
    ? `<div class="file-pills" style="margin-bottom:${text ? '8px' : '0'}">${fileAttachments.map((f) => {
        const safePath = encodeInlineJsString(String(f.workspacePath || ''));
        const safeName = encodeInlineJsString(String(f.name || 'file'));
        const previewText = String(f.previewText || '').trim();
        return `<div class="file-pill">
          <div class="file-pill-main">
            <div class="file-pill-name">${getCanvasFileIcon(f.ext || '')} ${escHtml(String(f.name || 'file'))}</div>
            <div class="file-pill-path">${escHtml(previewText || String(f.ext || 'file'))}${f.workspacePath ? ` • ${escHtml(String(f.workspacePath))}` : ''}</div>
          </div>
          <div class="file-pill-actions">
            ${f.workspacePath ? `<button class="file-pill-btn" title="Open in Canvas" onclick="canvasPresentFile(${safePath}, ${safeName})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M8 9l-4 3 4 3"/><path d="M16 9l4 3-4 3"/><path d="M12 6v12"/></svg>
            </button>` : ''}
          </div>
        </div>`;
      }).join('')}</div>`
    : '';
  const designSelectionHtml = designSelections.length
    ? `<div class="design-selection-message-attachments">${designSelections.map((selection) => {
        const selector = String(selection.selector || '').trim();
        const name = String(selection.name || '').replace(/^Selected:\s*/i, '').trim();
        const preview = String(selection.previewText || '').trim().replace(/\s+/g, ' ');
        const label = preview || name || selector || 'Selected element';
        const title = [selector ? `Selected: ${selector}` : '', preview ? `Text: ${preview}` : ''].filter(Boolean).join('\n');
        return `<div class="design-selection-message-chip" title="${escHtml(title || label)}">
          <iconify-icon icon="solar:cursor-square-bold-duotone" width="13" height="13" aria-hidden="true"></iconify-icon>
          <span>Design element</span>
          <strong>${escHtml(label)}</strong>
        </div>`;
      }).join('')}</div>`
    : '';
  const textHtml = text ? renderDesktopSlashCommandTokens(text) : '';
  return `${imgHtml}${fileHtml}${textHtml ? `<div class="msg-content">${textHtml}</div>` : ''}${designSelectionHtml}`;
}

export function isFailedTurnReply(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return true;
  if (/^blocked\b/.test(t)) return true;
  if (/^no response received\.?$/.test(t)) return true;
  if (/^connection error:/.test(t)) return true;
  if (/^sorry, i didn'?t catch that/.test(t)) return true;
  if (/could not|couldn't/.test(t) && /(verify|format|synthes|extract|read|write|tool|request)/.test(t)) return true;
  return false;
}
window.renderReactSteps = renderReactSteps;
window.toggleSteps = toggleSteps;
window.renderAssistantContent = renderAssistantContent;
window.isFailedTurnReply = isFailedTurnReply;
