// Slash command popover, tokens and rich preview.
import { escapeHtml } from '../../mobile-shell.js';
import { mobileGatewayFetch } from '../../mobile-api.js';
import { CHAT_COMPOSER_SUGGESTION_LIMIT, CHAT_SKILL_TRIGGER, getChatSlashCommands } from '../../../chat-slash-commands.js';
import {
  _pmEnsureSkillTriggerCacheLoaded, _pmNormalizeSelectedComposerSkillRefs, _pmNormalizeSkillText,
  _pmRememberSelectedComposerSkill, _pmRenderSkillTriggerPill, _pmSkillCacheReady, pmSelectedComposerSkills,
} from './skill-picker.js';

export const PM_CHAT_SLASH_COMMANDS = getChatSlashCommands('mobile');
export let mobilePluginControls;
let mobilePluginLoad;
export function loadMobilePluginControls() {
  return mobilePluginLoad ||= import('../../mobile-composer-plugins.js')
    .then(m => { mobilePluginControls = m.mount(PM_CHAT_SLASH_COMMANDS, mobileGatewayFetch); })
    .catch(() => { mobilePluginLoad = null; });
}

export let pmActiveSlashCommand = null;
export let pmSlashCommandSelectionIndex = 0;
export let pmSkillComposerSelectionIndex = 0;

function _pmSkillRefMatchesAt(text, index, refs) {
  const lower = text.toLowerCase();
  for (const ref of refs) {
    const title = String(ref?.title || '').trim();
    if (!title) continue;
    const end = index + title.length;
    if (lower.slice(index, end) !== title.toLowerCase()) continue;
    return { ref, end };
  }
  return null;
}

export function _pmSortedSlashCommandTokens() {
  return PM_CHAT_SLASH_COMMANDS.slice().sort((a, b) => b.command.length - a.command.length);
}

function _pmSlashCommandTokenAt(text, index) {
  const value = String(text || '');
  const lower = value.toLowerCase();
  const prev = index > 0 ? value.charAt(index - 1) : '';
  if (prev && !/\s/.test(prev)) return null;
  for (const item of _pmSortedSlashCommandTokens()) {
    const command = String(item.command || '').trim();
    if (!command) continue;
    const end = index + command.length;
    if (lower.slice(index, end) !== command.toLowerCase()) continue;
    const next = value.charAt(end);
    if (next && !/\s/.test(next)) continue;
    return { item, end };
  }
  return null;
}

function _pmHasSlashCommandToken(text) {
  const value = String(text || '');
  for (let i = 0; i < value.length; i += 1) {
    if (value.charAt(i) === '/' && _pmSlashCommandTokenAt(value, i)) return true;
  }
  return false;
}

function _pmComposerRichTextHtml(value, refs = pmSelectedComposerSkills) {
  const text = String(value || '');
  const normalizedRefs = _pmNormalizeSelectedComposerSkillRefs(refs)
    .sort((a, b) => String(b.title || '').length - String(a.title || '').length);
  let cursor = 0;
  let html = '';
  while (cursor < text.length) {
    const match = _pmSkillRefMatchesAt(text, cursor, normalizedRefs);
    if (match) {
      const label = text.slice(cursor, match.end);
      html += `<span class="pm-composer-skill-token">${escapeHtml(label)}</span>`;
      cursor = match.end;
      continue;
    }
    const commandMatch = text.charAt(cursor) === '/' ? _pmSlashCommandTokenAt(text, cursor) : null;
    if (commandMatch) {
      const label = text.slice(cursor, commandMatch.end);
      html += `<span class="pm-composer-command-token">${commandMatch.item.pluginId ? mobilePluginControls.pluginLabel(commandMatch.item,escapeHtml) : escapeHtml(label)}</span>`;
      cursor = commandMatch.end;
      continue;
    }
    html += escapeHtml(text.charAt(cursor));
    cursor += 1;
  }
  return html;
}

export function _pmUpdateComposerRichPreview(page, input) {
  const wrap = page?.querySelector?.('#pm-composer-input-wrap');
  const preview = page?.querySelector?.('#pm-composer-rich-preview');
  if (!wrap || !preview || !input) return;
  const text = String(input.value || '');
  const refs = _pmNormalizeSelectedComposerSkillRefs(pmSelectedComposerSkills);
  const hasSkillToken = refs.some((ref) => ref.title && text.toLowerCase().includes(ref.title.toLowerCase()));
  const hasCommandToken = _pmHasSlashCommandToken(text);
  const hasRichPreview = hasSkillToken || hasCommandToken;
  wrap.classList.toggle('has-rich-preview', hasRichPreview);
  preview.hidden = !hasRichPreview;
  preview.innerHTML = hasRichPreview ? _pmComposerRichTextHtml(text, refs) : '';
  preview.scrollTop = input.scrollTop || 0;
}

function _pmSortedSlashCommands() {
  return PM_CHAT_SLASH_COMMANDS.slice().sort((a, b) => b.command.length - a.command.length);
}

export function _pmMatchSlashCommandValue(value) {
  const text = String(value || '');
  const lower = text.toLowerCase();
  for (const item of _pmSortedSlashCommands()) {
    const command = item.command.toLowerCase();
    if (lower === command || lower.startsWith(`${command} `)) {
      return { item, remainder: text.slice(item.command.length).replace(/^\s+/, '') };
    }
  }
  return null;
}

export function _pmSlashCommandState(input) {
  if (!input) return null;
  const value = typeof input === 'string' ? input : String(input.value || '');
  const cursor = typeof input === 'string'
    ? value.length
    : (Number.isFinite(Number(input.selectionStart)) ? Number(input.selectionStart) : value.length);
  const beforeCursor = value.slice(0, cursor);
  const slashIndex = beforeCursor.lastIndexOf('/');
  if (slashIndex < 0) return null;
  const prefixChar = slashIndex > 0 ? beforeCursor.charAt(slashIndex - 1) : '';
  if (prefixChar && !/\s/.test(prefixChar)) return null;
  const query = beforeCursor.slice(slashIndex);
  if (!query.startsWith('/') || /[\s\r\n]/.test(query)) return null;
  return { start: slashIndex, end: cursor, query, value };
}

export function _pmSlashCommandSuggestions(input) {
  const state = _pmSlashCommandState(input);
  if (!state) return [];
  const query = state.query.toLowerCase();
  return PM_CHAT_SLASH_COMMANDS.filter((item) => item.command.toLowerCase().startsWith(query)).slice(0, CHAT_COMPOSER_SUGGESTION_LIMIT);
}

export function _pmSkillComposerState(input) {
  if (!input) return null;
  const value = String(input.value || '');
  const cursor = Number.isFinite(Number(input.selectionStart)) ? Number(input.selectionStart) : value.length;
  const beforeCursor = value.slice(0, cursor);
  const skillIndex = beforeCursor.lastIndexOf(CHAT_SKILL_TRIGGER);
  if (skillIndex < 0) return null;
  const prefixChar = skillIndex > 0 ? beforeCursor.charAt(skillIndex - 1) : '';
  if (prefixChar && !/\s/.test(prefixChar)) return null;
  const query = beforeCursor.slice(skillIndex + CHAT_SKILL_TRIGGER.length);
  // Skill ids commonly use hyphens (for example `airtable-connector`), but
  // mobile users should be able to type the natural spaced form while the
  // normalized matcher treats spaces and hyphens as equivalent. Stop only at
  // a line break so ordinary spaces remain part of the skill query.
  if (/[\r\n]/.test(query)) return null;
  return { start: skillIndex, end: cursor, query, value };
}

function _pmSkillComposerSearchText(skill) {
  return _pmNormalizeSkillText([
    skill?.name,
    skill?.id,
    skill?.description,
    ...(Array.isArray(skill?.triggers) ? skill.triggers : []),
    ...(Array.isArray(skill?.categories) ? skill.categories : []),
  ].filter(Boolean).join(' '));
}

export function _pmSkillComposerSuggestions(input) {
  const state = _pmSkillComposerState(input);
  if (!state) return [];
  _pmEnsureSkillTriggerCacheLoaded();
  const skills = Array.isArray(window.prometheusSkillsCache) ? window.prometheusSkillsCache : [];
  const query = _pmNormalizeSkillText(state.query);
  const matches = query ? skills.filter((skill) => _pmSkillComposerSearchText(skill).includes(query)) : skills;
  return matches.slice(0, CHAT_COMPOSER_SUGGESTION_LIMIT);
}

export function _pmReplaceSkillComposerWithSelection(page, input, skill) {
  const state = _pmSkillComposerState(input);
  if (!state || !input || !skill) return;
  const name = String(skill.name || skill.id || 'Skill').trim();
  const safeName = name
    .replace(/\*/g, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Skill';
  const suffix = String(state.value.slice(state.end) || '');
  const replacement = `${safeName}${suffix && /^\s/.test(suffix) ? '' : ' '}`;
  input.value = `${state.value.slice(0, state.start)}${replacement}${state.value.slice(state.end)}`;
  const nextCursor = state.start + replacement.length;
  input.setSelectionRange?.(nextCursor, nextCursor);
  _pmRememberSelectedComposerSkill(skill.id || skill.name || safeName, safeName);
  input.dispatchEvent(new Event('pm-mobile-draft-skills-changed'));
  _pmHideSlashPopover(page);
  _pmRenderSkillTriggerPill(page, input);
  _pmUpdateComposerRichPreview(page, input);
  input.focus?.();
}

export function _pmHideSlashPopover(page) {
  const popover = page?.querySelector?.('#pm-chat-slash-popover') || document.getElementById('pm-chat-slash-popover');
  if (popover) popover.hidden = true;
}

export function _pmRefreshSlashChrome(page, input) {
  const chip = page.querySelector('#pm-chat-command-chip');
  if (!chip || !input) return;
  if (!pmActiveSlashCommand) {
    chip.hidden = true;
    chip.querySelector('.pm-command-chip-token').textContent = '';
    input.placeholder = window.__pmMobileComposerPlaceholder || 'Type a message...';
    return;
  }
  chip.hidden = false;
  chip.querySelector('.pm-command-chip-token').textContent = pmActiveSlashCommand.command;
  input.placeholder = pmActiveSlashCommand.placeholder || 'Type the command details...';
}

function _pmSetActiveSlashCommand(page, input, item, remainder = '') {
  if (!input || !item) return;
  pmActiveSlashCommand = null;
  const command = String(item.command || '').trim();
  const detail = String(remainder || '').trim();
  input.value = `${command}${detail ? ` ${detail}` : ' '}`;
  try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
  _pmRefreshSlashChrome(page, input);
  _pmHideSlashPopover(page);
  _pmUpdateComposerRichPreview(page, input);
  input.focus();
}

export function _pmClearActiveSlashCommand(page, input, options = {}) {
  pmActiveSlashCommand = null;
  _pmRefreshSlashChrome(page, input);
  _pmHideSlashPopover(page);
  if (options.focus !== false) input?.focus?.();
}

export function _pmSelectSlashCommand(page, input, command) {
  const item = PM_CHAT_SLASH_COMMANDS.find((candidate) => candidate.command === command);
  if (!item) return;
  const slashState = _pmSlashCommandState(input);
  if (slashState && (slashState.start > 0 || item.pluginId) && input) {
    const replacement = `${item.command} `;
    input.value = `${slashState.value.slice(0, slashState.start)}${replacement}${slashState.value.slice(slashState.end)}`;
    const nextCursor = slashState.start + replacement.length;
    input.setSelectionRange?.(nextCursor, nextCursor);
    pmActiveSlashCommand = null;
    _pmRefreshSlashChrome(page, input);
    _pmHideSlashPopover(page);
    _pmUpdateComposerRichPreview(page, input);
    input.focus?.();
    return;
  }
  const current = String(input?.value || '');
  const typedMatch = _pmMatchSlashCommandValue(current);
  const remainder = typedMatch?.item.command === item.command ? typedMatch.remainder : '';
  _pmSetActiveSlashCommand(page, input, item, remainder);
}

export function _pmRenderSlashPopover(page, input) {
  const popover = page.querySelector('#pm-chat-slash-popover');
  const skillState = _pmSkillComposerState(input);
  if (!popover || (pmActiveSlashCommand && !skillState)) {
    _pmHideSlashPopover(page);
    return [];
  }
  if (skillState) {
    _pmEnsureSkillTriggerCacheLoaded();
    if (!_pmSkillCacheReady) {
      popover.innerHTML = '<div class="pm-chat-slash-loading" role="status">Loading skills…</div>';
      popover.hidden = false;
      return [];
    }
    const skillSuggestions = _pmSkillComposerSuggestions(input);
    if (!skillSuggestions.length) {
      _pmHideSlashPopover(page);
      return [];
    }
    pmSkillComposerSelectionIndex = Math.max(0, Math.min(pmSkillComposerSelectionIndex, skillSuggestions.length - 1));
    popover.innerHTML = skillSuggestions.map((skill, idx) => {
      const description = String(skill.description || '').trim();
      const shortDescription = description.length > 84 ? `${description.slice(0, 81).trim()}...` : description;
      return `
    <button class="pm-chat-slash-item ${idx === pmSkillComposerSelectionIndex ? 'active' : ''}" type="button" data-skill-id="${escapeHtml(skill.id || '')}">
      <span class="pm-skill-suggestion-token">$${escapeHtml(skill.name || skill.id || 'Skill')}</span>
      <span class="pm-chat-slash-label">${escapeHtml(shortDescription || skill.id || 'Skill')}</span>
      <span class="pm-chat-slash-hint">${idx === 0 ? 'Enter' : 'Tap'}</span>
    </button>
  `;
    }).join('');
    popover.querySelectorAll('.pm-chat-slash-item').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        const id = btn.getAttribute('data-skill-id') || '';
        const skill = skillSuggestions.find((candidate) => String(candidate.id || '') === id) || skillSuggestions[0];
        _pmReplaceSkillComposerWithSelection(page, input, skill);
      });
    });
    popover.hidden = false;
    return skillSuggestions;
  }
  const suggestions = _pmSlashCommandSuggestions(input);
  if (!suggestions.length) {
    _pmHideSlashPopover(page);
    return [];
  }
  pmSlashCommandSelectionIndex = Math.max(0, Math.min(pmSlashCommandSelectionIndex, suggestions.length - 1));
  popover.innerHTML = suggestions.map((item, idx) => `
    <button class="pm-chat-slash-item ${idx === pmSlashCommandSelectionIndex ? 'active' : ''}" type="button" data-command="${escapeHtml(item.command)}">
      <span class="pm-chat-slash-token">${escapeHtml(item.command)}</span>
      <span class="pm-chat-slash-label">${item.pluginId ? mobilePluginControls.pluginLabel(item,escapeHtml) : escapeHtml(item.label)}</span>
      <span class="pm-chat-slash-hint">${idx === 0 ? 'Enter' : 'Tap'}</span>
    </button>
  `).join('');
  popover.querySelectorAll('.pm-chat-slash-item').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      _pmSelectSlashCommand(page, input, btn.getAttribute('data-command') || '');
    });
  });
  popover.hidden = false;
  return suggestions;
}

export function _pmHandleSlashInput(page, input) {
  const value = String(input?.value || '');
  const skillState = _pmSkillComposerState(input);
  if (skillState) {
    // A slash command selection can outlive a route/input replacement. A
    // skill token is a new explicit picker mode and must always be allowed to
    // open its own suggestions.
    if (pmActiveSlashCommand) {
      pmActiveSlashCommand = null;
      _pmRefreshSlashChrome(page, input);
      _pmUpdateComposerRichPreview(page, input);
    }
    pmSkillComposerSelectionIndex = 0;
    _pmRenderSlashPopover(page, input);
    return;
  }
  if (pmActiveSlashCommand) {
    const activeMatch = _pmMatchSlashCommandValue(value);
    if (activeMatch?.item?.command === pmActiveSlashCommand.command) return;
    pmActiveSlashCommand = null;
    _pmRefreshSlashChrome(page, input);
    _pmUpdateComposerRichPreview(page, input);
  }
  const match = _pmMatchSlashCommandValue(value);
  if (match) {
    pmActiveSlashCommand = null;
    _pmRefreshSlashChrome(page, input);
    _pmUpdateComposerRichPreview(page, input);
    _pmHideSlashPopover(page);
    return;
  }
  pmSlashCommandSelectionIndex = 0;
  _pmRenderSlashPopover(page, input);
}

export function _pmGetComposerValue(input) {
  const value = String(input?.value || '').trim();
  if (!pmActiveSlashCommand) return value;
  return `${pmActiveSlashCommand.command}${value ? ` ${value}` : ''}`.trim();
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function assignPmActiveSlashCommand(value) { return (pmActiveSlashCommand = value); }
export function assignPmSkillComposerSelectionIndex(value) { return (pmSkillComposerSelectionIndex = value); }
export function assignPmSlashCommandSelectionIndex(value) { return (pmSlashCommandSelectionIndex = value); }
