// Markdown, plain-text copy and skill references.
import { stripOnboardingControlBlock } from '../../../onboarding/onboarding-block.js';
import { escapeHtml, el } from '../../mobile-shell.js';
import { mobileGatewayFetch } from '../../mobile-api.js';
import { renderMd } from '../../../utils.js';
import { __pmChat } from '../state.js';
import { _stripMobileInternalUploadContext } from '../history/server-mapping.js';
import { _renderMobileRichArtifacts } from './rich-artifacts.js';
import { _scheduleThreadRender } from '../renderer-bridge.js';
import { PM_CHAT_SLASH_COMMANDS, _pmSortedSlashCommandTokens, mobilePluginControls } from '../composer/slash-commands.js';
import { _pmEnsureSkillTriggerCacheLoaded, _pmNormalizeSelectedComposerSkillRefs } from '../composer/skill-picker.js';

// Copy button output: what the reader sees, not the markdown source.
// Interactive card fences (followups, quiz, chart, html...) are UI chrome and
// are dropped; a writing card keeps its text; normal code blocks keep their
// code without the fences. Links keep the label, tables become tab-separated.
const MOBILE_COPY_DROP_FENCES = new Set(['followups', 'quiz', 'flashcards', 'poll', 'reminder', 'convert', 'calculator', 'html', 'chart', 'mermaid', 'svg', 'visual']);
export function mobileMarkdownToPlainText(markdown) {
  let text = String(markdown || '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return '';
  const blocks = [];
  text = text.replace(/^[ \t]*(`{3,}|~{3,})[ \t]*([\w-]*)[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm, (_m, _f, lang, body) => {
    const kind = String(lang || '').toLowerCase();
    if (MOBILE_COPY_DROP_FENCES.has(kind)) return '';
    let out = body.replace(/\n$/, '');
    if (kind === 'writing') {
      try {
        const data = JSON.parse(out);
        out = [data.subject ? `Subject: ${data.subject}` : '', String(data.text || '')].filter(Boolean).join('\n\n');
      } catch {}
    }
    blocks.push(out);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const codes = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => { codes.push(code); return `\u0001${codes.length - 1}\u0001`; });
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line) && /-/.test(line)) continue;
      line = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()).join('\t');
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(''); continue; }
    line = line
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^(\s*)>\s?/, '$1')
      .replace(/^(\s*)[*+]\s+/, '$1- ')
      .replace(/^(\s*)- \[( |x|X)\]\s+/, '$1- ');
    out.push(line);
  }
  text = out.join('\n')
    .replace(/\{\{card:[^}]*\}\}/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, '$1$2')
    .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/<\/?(?:br|b|strong|i|em|u|s|sub|sup|kbd|mark|span|p)\b[^>]*>/gi, '')
    .replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, '$1')
    .replace(/\u0001(\d+)\u0001/g, (_m, i) => codes[Number(i)] ?? '')
    .replace(/\u0000(\d+)\u0000/g, (_m, i) => blocks[Number(i)] ?? '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

export function _mobileMessageCopyText(msg) {
  const text = String(msg?.content || msg?.body?.text || '').trim();
  return msg?.role === 'user' ? _stripMobileInternalUploadContext(text) : text;
}

function _wrapMobileMarkdownTables(html) {
  const src = String(html || '');
  if (!src || !/<table\b/i.test(src)) return src;
  return src.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (tableHtml) => {
    return `<div class="pm-md-table-scroll">${tableHtml}</div>`;
  });
}

export function _renderMobileMarkdown(text, message = null) {
  const raw = stripOnboardingControlBlock(String(text || ''));
  if (!raw.trim()) return '';
  if (typeof window !== 'undefined' && (!window.marked || typeof window.marked.parse !== 'function')) {
    Promise.resolve(window.__PROM_EXTERNAL_LIBS_READY || null)
      .then(() => {
        if (window.marked && typeof window.marked.parse === 'function') {
          _scheduleThreadRender(document.getElementById('pm-chat-thread'), document.getElementById('pm-chat-body'), __pmChat.activeSessionId);
        }
      })
      .catch(() => {});
  }
  try {
    return _wrapMobileMarkdownTables(renderMd(raw, {
      visualArtifacts: Array.isArray(message?.richArtifacts) ? message.richArtifacts : [],
      renderArtifact: (a) => _renderMobileRichArtifacts({ richArtifacts: [a] }),
    }));
  } catch {
    return escapeHtml(raw).replace(/\n/g, '<br>');
  }
}

export function _renderMobileSkillReferencedMarkdown(text, refs = []) {
  let html = _renderMobileMarkdown(text);
  const normalizedRefs = _pmNormalizeSelectedComposerSkillRefs(refs)
    .sort((a, b) => String(b.title || '').length - String(a.title || '').length);
  for (const ref of normalizedRefs) {
    const title = String(ref.title || '').trim();
    if (!title) continue;
    const escapedTitle = escapeHtml(title);
    const replacement = `<button type="button" class="pm-inline-skill-token" data-pm-skill-ref="${escapeHtml(ref.id || title)}" data-pm-skill-title="${escapedTitle}"><span class="pm-inline-skill-token-icon" aria-hidden="true"></span>${escapedTitle}</button>`;
    html = html.split(escapedTitle).join(replacement);
  }
  for (const item of _pmSortedSlashCommandTokens()) {
    const command = String(item.command || '').trim();
    if (!command || item.pluginId) continue;
    const escapedCommand = escapeHtml(command);
    const replacement = `<span class="pm-inline-command-token"><span class="pm-inline-skill-token-icon" aria-hidden="true"></span>${escapedCommand}</span>`;
    html = html.split(escapedCommand).join(replacement);
  }
  return mobilePluginControls?.decoratePluginMarkdown(html,PM_CHAT_SLASH_COMMANDS,escapeHtml) ?? html;
}

function _pmSkillExcerpt(value, max = 760) {
  const text = String(value || '')
    .replace(/^---[\s\S]*?---\s*/m, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~\[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'No skill instructions preview available.';
  return text.length > max ? `${text.slice(0, max).trim()}...` : text;
}

async function _pmResolveSkillIdForPopover(id, title) {
  const direct = String(id || '').trim();
  if (direct) return direct;
  _pmEnsureSkillTriggerCacheLoaded();
  const wanted = String(title || '').trim().toLowerCase();
  const skills = Array.isArray(window.prometheusSkillsCache) ? window.prometheusSkillsCache : [];
  const match = skills.find((skill) => String(skill.name || '').trim().toLowerCase() === wanted)
    || skills.find((skill) => String(skill.id || '').trim().toLowerCase() === wanted);
  return String(match?.id || '').trim();
}

export async function _pmShowSkillReferencePopover(id, title) {
  const skillId = await _pmResolveSkillIdForPopover(id, title);
  const label = String(title || skillId || 'Skill').trim();
  document.getElementById('pm-skill-ref-popover')?.remove();
  const host = el(`
    <div class="pm-skill-ref-popover" id="pm-skill-ref-popover" role="dialog" aria-modal="true" aria-label="Skill details">
      <div class="pm-skill-ref-scrim" data-skill-ref-close></div>
      <section class="pm-skill-ref-panel">
        <button type="button" class="pm-skill-ref-close" data-skill-ref-close aria-label="Close">&times;</button>
        <div class="pm-skill-ref-loading">Loading ${escapeHtml(label)}...</div>
      </section>
    </div>
  `);
  document.body.appendChild(host);
  const panel = host.querySelector('.pm-skill-ref-panel');
  const close = () => host.remove();
  host.querySelectorAll('[data-skill-ref-close]').forEach((node) => node.addEventListener('click', close));
  try {
    if (!skillId) throw new Error('Skill metadata is unavailable for this message.');
    const data = await mobileGatewayFetch(`/api/hub/skills/${encodeURIComponent(skillId)}/content`);
    const skill = data?.skill || {};
    const resources = Array.isArray(skill.resources) ? skill.resources : [];
    panel.innerHTML = `
      <button type="button" class="pm-skill-ref-close" data-skill-ref-close aria-label="Close">&times;</button>
      <div class="pm-skill-ref-kicker">Skill</div>
      <h3>${escapeHtml(skill.name || label)}</h3>
      <p class="pm-skill-ref-desc">${escapeHtml(skill.description || 'No description available.')}</p>
      <div class="pm-skill-ref-section">
        <strong>SKILL.md Preview</strong>
        <p>${escapeHtml(_pmSkillExcerpt(skill.content || ''))}</p>
      </div>
      <div class="pm-skill-ref-section">
        <strong>Reference Files</strong>
        ${resources.length ? `<div class="pm-skill-ref-resources">${resources.slice(0, 12).map((resource) => {
          const path = String(resource?.path || '').trim();
          return `<button type="button" class="pm-skill-ref-resource" data-skill-resource-path="${escapeHtml(path)}">${escapeHtml(path || 'resource')}</button>`;
        }).join('')}</div>` : '<p>No reference files listed.</p>'}
      </div>
      <div class="pm-skill-ref-resource-preview" id="pm-skill-ref-resource-preview" hidden></div>
    `;
    panel.querySelectorAll('[data-skill-ref-close]').forEach((node) => node.addEventListener('click', close));
    panel.querySelectorAll('[data-skill-resource-path]').forEach((button) => {
      button.addEventListener('click', async () => {
        const path = String(button.getAttribute('data-skill-resource-path') || '').trim();
        const preview = panel.querySelector('#pm-skill-ref-resource-preview');
        if (!path || !preview) return;
        preview.hidden = false;
        preview.textContent = 'Loading resource...';
        try {
          const result = await mobileGatewayFetch(`/api/hub/skills/${encodeURIComponent(skillId)}/resources/content?path=${encodeURIComponent(path)}`);
          preview.innerHTML = `<strong>${escapeHtml(path)}</strong><p>${escapeHtml(_pmSkillExcerpt(result?.resource?.content || '', 900))}</p>`;
        } catch (err) {
          preview.textContent = `Could not load ${path}: ${err?.message || err}`;
        }
      });
    });
  } catch (err) {
    panel.innerHTML = `
      <button type="button" class="pm-skill-ref-close" data-skill-ref-close aria-label="Close">&times;</button>
      <h3>${escapeHtml(label)}</h3>
      <p class="pm-skill-ref-desc">${escapeHtml(err?.message || String(err))}</p>
    `;
    panel.querySelectorAll('[data-skill-ref-close]').forEach((node) => node.addEventListener('click', close));
  }
}
