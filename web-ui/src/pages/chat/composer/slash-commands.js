// Slash command menu, tokens and immediate commands.
import { api } from '../../../api.js';
import { pluginLabel } from '../../../features/chat/composer-plugin-controls.js';
import { escHtml, showToast, showConfirm } from '../../../utils.js';
import { CHAT_COMPOSER_SUGGESTION_LIMIT, CHAT_SKILL_TRIGGER, getChatSlashCommands } from '../../../chat-slash-commands.js';
import { composerDraftKey, saveComposerDraft } from '../../../features/chat/composer-drafts.js';
import { desktopManualCompact } from '../runtime.js';
import { newChatSession } from '../session/session-switch.js';
import { openOrCreateSideChat } from '../session/side-chat.js';
import { clearChatHighlightedTextContext } from './highlighted-text.js';
import {
  clearSelectedComposerSkills, clearSkillTriggerExclusions, ensureSkillTriggerCacheLoaded, getInstalledSkillCache,
  handleSkillTriggerInput, hideSkillTriggerPill, normalizeSelectedComposerSkillRefs, normalizeSkillMatchText,
  rememberSelectedComposerSkill, selectedComposerSkillRefs,
} from './skill-picker.js';
import { resizeChatInput } from './composer-input.js';

function getDesktopSlashCommandTokenAt(text, index) {
  const value = String(text || '');
  if (value.charAt(index) !== '/') return null;
  const previous = index > 0 ? value.charAt(index - 1) : '';
  if (previous && !/\s/.test(previous)) return null;
  const lower = value.toLowerCase();
  for (const item of sortedSlashCommands()) {
    const command = String(item.command || '').trim();
    if (!command || lower.slice(index, index + command.length) !== command.toLowerCase()) continue;
    const next = value.charAt(index + command.length);
    if (next && !/\s/.test(next)) continue;
    return { item, end: index + command.length };
  }
  return null;
}

export function renderDesktopSlashCommandTokens(text) {
  const value = String(text || '');
  let html = '';
  for (let index = 0; index < value.length;) {
    const match = getDesktopSlashCommandTokenAt(value, index);
    if (match) {
      const command = escHtml(value.slice(index, match.end));
      if (match.item.pluginId) { html += `<span class="inline-command-token">${pluginLabel(match.item,escHtml)}</span>`; index=match.end; continue; }
      html += `<span class="inline-command-token"><span class="inline-command-token-icon" aria-hidden="true"></span>${command}</span>`;
      index = match.end;
      continue;
    }
    html += escHtml(value.charAt(index));
    index += 1;
  }
  return html.replace(/\*\*([^*\n][^*\n]{0,120})\*\*/g, '<strong>$1</strong>');
}

export const CHAT_SLASH_COMMANDS = getChatSlashCommands('desktop');
export let activeSlashCommand = null;
export let slashCommandSelectionIndex = 0;
export let skillComposerSelectionIndex = 0;

function getChatInputDefaultPlaceholder() {
  return 'Send Prometheus a message';
}

function sortedSlashCommands() {
  return CHAT_SLASH_COMMANDS.slice().sort((a, b) => b.command.length - a.command.length);
}

function hasDesktopSlashCommandToken(text) {
  const value = String(text || '');
  for (let index = value.indexOf('/'); index >= 0; index = value.indexOf('/', index + 1)) {
    if (getDesktopSlashCommandTokenAt(value, index)) return true;
  }
  return false;
}

function getDesktopSkillRefMatchAt(text, index, refs) {
  const lower = String(text || '').toLowerCase();
  for (const ref of refs) {
    const title = String(ref?.title || '').trim();
    if (!title) continue;
    const end = index + title.length;
    if (lower.slice(index, end) === title.toLowerCase()) return { ref, end };
  }
  return null;
}

function renderDesktopComposerRichTextHtml(value, refs = selectedComposerSkillRefs) {
  const text = String(value || '');
  const normalizedRefs = normalizeSelectedComposerSkillRefs(refs)
    .sort((a, b) => String(b.title || '').length - String(a.title || '').length);
  let html = '';
  for (let index = 0; index < text.length;) {
    const skillMatch = getDesktopSkillRefMatchAt(text, index, normalizedRefs);
    if (skillMatch) {
      html += `<span class="chat-composer-skill-token">${escHtml(text.slice(index, skillMatch.end))}</span>`;
      index = skillMatch.end;
      continue;
    }
    const match = getDesktopSlashCommandTokenAt(text, index);
    if (match) {
      html += `<span class="chat-composer-command-token">${match.item.pluginId ? pluginLabel(match.item,escHtml) : escHtml(text.slice(index, match.end))}</span>`;
      index = match.end;
      continue;
    }
    html += escHtml(text.charAt(index));
    index += 1;
  }
  return html;
}

export function updateDesktopComposerRichPreview(input = document.getElementById('chat-input')) {
  if (!input || input.id !== 'chat-input') return;
  const wrapper = document.getElementById('chat-composer-input-wrap');
  const preview = document.getElementById('chat-composer-rich-preview');
  if (!wrapper || !preview) return;
  const text = String(input.value || '');
  const refs = normalizeSelectedComposerSkillRefs(selectedComposerSkillRefs);
  const hasSkillToken = refs.some((ref) => ref.title && text.toLowerCase().includes(ref.title.toLowerCase()));
  const hasCommandToken = hasDesktopSlashCommandToken(text);
  const hasRichPreview = hasSkillToken || hasCommandToken;
  wrapper.classList.toggle('has-rich-preview', hasRichPreview);
  preview.hidden = !hasRichPreview;
  if (!hasRichPreview) {
    preview.textContent = '';
    return;
  }
  preview.innerHTML = renderDesktopComposerRichTextHtml(text, refs);
  preview.scrollTop = input.scrollTop || 0;
}

function matchSlashCommandValue(value) {
  const text = String(value || '');
  const lower = text.toLowerCase();
  for (const item of sortedSlashCommands()) {
    const command = item.command.toLowerCase();
    if (lower === command || lower.startsWith(`${command} `)) {
      return {
        item,
        remainder: text.slice(item.command.length).replace(/^\s+/, ''),
      };
    }
  }
  return null;
}

export function getSlashCommandState(input = document.getElementById('chat-input')) {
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

export function getSlashCommandSuggestions(input = document.getElementById('chat-input')) {
  const state = getSlashCommandState(input);
  if (!state) return [];
  const query = state.query.toLowerCase();
  return CHAT_SLASH_COMMANDS.filter((item) => item.command.toLowerCase().startsWith(query)).slice(0, CHAT_COMPOSER_SUGGESTION_LIMIT);
}

export function getSkillComposerState(input = document.getElementById('chat-input')) {
  if (!input) return null;
  const value = String(input.value || '');
  const cursor = Number.isFinite(Number(input.selectionStart)) ? Number(input.selectionStart) : value.length;
  const beforeCursor = value.slice(0, cursor);
  const skillIndex = beforeCursor.lastIndexOf(CHAT_SKILL_TRIGGER);
  if (skillIndex < 0) return null;
  const prefixChar = skillIndex > 0 ? beforeCursor.charAt(skillIndex - 1) : '';
  if (prefixChar && !/\s/.test(prefixChar)) return null;
  const query = beforeCursor.slice(skillIndex + CHAT_SKILL_TRIGGER.length);
  // Skill references are single composer tokens (for example `$browser`).
  // Requiring no whitespace keeps ordinary prose and currency values from
  // hijacking the picker after the token is complete.
  if (/[\s\r\n]/.test(query)) return null;
  return { start: skillIndex, end: cursor, query, value };
}

function skillComposerSearchText(skill) {
  return normalizeSkillMatchText([
    skill?.name,
    skill?.id,
    skill?.description,
    ...(Array.isArray(skill?.triggers) ? skill.triggers : []),
    ...(Array.isArray(skill?.categories) ? skill.categories : []),
  ].filter(Boolean).join(' '));
}

export function getSkillComposerSuggestions(input = document.getElementById('chat-input')) {
  const state = getSkillComposerState(input);
  if (!state) return [];
  ensureSkillTriggerCacheLoaded();
  const query = normalizeSkillMatchText(state.query);
  const skills = getInstalledSkillCache();
  const matches = query ? skills.filter((skill) => skillComposerSearchText(skill).includes(query)) : skills;
  return matches.slice(0, CHAT_COMPOSER_SUGGESTION_LIMIT);
}

export function replaceSkillComposerWithSelection(skill, input = document.getElementById('chat-input')) {
  const state = getSkillComposerState(input);
  if (!state || !skill || !input) return;
  const name = String(skill.name || skill.id || 'Skill').trim();
  const safeName = name.replace(/\*/g, '').trim() || 'Skill';
  const suffix = String(state.value.slice(state.end) || '');
  const replacement = `${safeName}${suffix && /^\s/.test(suffix) ? '' : ' '}`;
  input.value = `${state.value.slice(0, state.start)}${replacement}${state.value.slice(state.end)}`;
  const nextCursor = state.start + replacement.length;
  input.setSelectionRange(nextCursor, nextCursor);
  rememberSelectedComposerSkill(skill.id || skill.name || safeName, safeName);
  resizeChatInput(input);
  hideSlashCommandPopover();
  handleSkillTriggerInput(input);
  input.focus();
}

export function hideSlashCommandPopover() {
  ['chat-slash-command-popover', 'chat-skill-command-popover'].forEach((popoverId) => {
    const popover = document.getElementById(popoverId);
    if (!popover) return;
    popover.style.display = 'none';
    popover.innerHTML = '';
  });
}

export function renderSlashCommandPopover(inputValue = '') {
  const slashPopover = document.getElementById('chat-slash-command-popover');
  const skillPopover = document.getElementById('chat-skill-command-popover') || slashPopover;
  const popover = slashPopover || skillPopover;
  if (!popover || activeSlashCommand) {
    hideSlashCommandPopover();
    return;
  }
  const input = document.getElementById('chat-input');
  const skillSuggestions = getSkillComposerSuggestions(input);
  if (skillSuggestions.length) {
    skillComposerSelectionIndex = Math.max(0, Math.min(skillComposerSelectionIndex, skillSuggestions.length - 1));
    const targetPopover = skillPopover || popover;
    if (slashPopover && targetPopover !== slashPopover) {
      slashPopover.style.display = 'none';
      slashPopover.innerHTML = '';
    }
    targetPopover.innerHTML = skillSuggestions.map((skill, idx) => {
      const description = String(skill.description || '').trim();
      const shortDescription = description.length > 96 ? `${description.slice(0, 93).trim()}...` : description;
      return `
    <button class="chat-slash-command-item ${idx === skillComposerSelectionIndex ? 'active' : ''}" type="button" data-skill-id="${escHtml(skill.id || '')}">
      <span class="chat-skill-suggestion-token">$${escHtml(skill.name || skill.id || 'Skill')}</span>
      <span class="chat-slash-label">${escHtml(shortDescription || skill.id || 'Skill')}</span>
      <span class="chat-slash-hint">${idx === 0 ? 'Enter' : 'Click'}</span>
    </button>
  `;
    }).join('');
    targetPopover.querySelectorAll('.chat-slash-command-item').forEach((btn) => {
      btn.addEventListener('mousedown', (event) => {
        event.preventDefault();
        const id = btn.getAttribute('data-skill-id') || '';
        const skill = skillSuggestions.find((candidate) => String(candidate.id || '') === id) || skillSuggestions[0];
        replaceSkillComposerWithSelection(skill, input);
      });
    });
    targetPopover.style.display = 'block';
    return;
  }
  const suggestions = getSlashCommandSuggestions(input);
  if (!suggestions.length) {
    hideSlashCommandPopover();
    return;
  }
  slashCommandSelectionIndex = Math.max(0, Math.min(slashCommandSelectionIndex, suggestions.length - 1));
  const targetPopover = slashPopover || popover;
  if (skillPopover && targetPopover !== skillPopover) {
    skillPopover.style.display = 'none';
    skillPopover.innerHTML = '';
  }
  targetPopover.innerHTML = suggestions.map((item, idx) => `
    <button class="chat-slash-command-item ${idx === slashCommandSelectionIndex ? 'active' : ''}" type="button" data-command="${escHtml(item.command)}">
      <span class="chat-slash-token">${escHtml(item.command)}</span>
      <span class="chat-slash-label">${item.pluginId ? pluginLabel(item,escHtml) : escHtml(item.label)}</span>
      <span class="chat-slash-hint">${idx === 0 ? 'Enter' : 'Click'}</span>
    </button>
  `).join('');
  targetPopover.querySelectorAll('.chat-slash-command-item').forEach((btn) => {
    btn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      selectSlashCommand(btn.getAttribute('data-command') || '');
    });
  });
  targetPopover.style.display = 'block';
}

export function refreshActiveSlashCommandChrome() {
  const input = document.getElementById('chat-input');
  const chip = document.getElementById('chat-command-chip');
  if (!input) return;
  if (!chip) {
    input.placeholder = getChatInputDefaultPlaceholder();
    return;
  }
  if (!activeSlashCommand) {
    chip.style.display = 'none';
    chip.textContent = '';
    input.placeholder = getChatInputDefaultPlaceholder();
    return;
  }
  chip.textContent = `[${activeSlashCommand.command}]`;
  chip.style.display = 'inline-flex';
  input.placeholder = activeSlashCommand.placeholder || 'Type the command details...';
}

function setActiveSlashCommand(item, remainder = '') {
  const input = document.getElementById('chat-input');
  if (!input || !item) return;
  activeSlashCommand = null;
  input.value = `${item.command}${remainder ? ` ${String(remainder).trimStart()}` : ' '}`;
  input.setSelectionRange(input.value.length, input.value.length);
  resizeChatInput(input);
  refreshActiveSlashCommandChrome();
  hideSlashCommandPopover();
  input.focus();
}

export function selectSlashCommand(command) {
  const item = CHAT_SLASH_COMMANDS.find((candidate) => candidate.command === command);
  if (!item) return;
  const input = document.getElementById('chat-input');
  const slashState = getSlashCommandState(input);
  if (!input) return;
  const replacement = `${item.command} `;
  if (slashState) {
    input.value = `${slashState.value.slice(0, slashState.start)}${replacement}${slashState.value.slice(slashState.end)}`;
    const nextCursor = slashState.start + replacement.length;
    input.setSelectionRange(nextCursor, nextCursor);
  } else {
    input.value = replacement;
    input.setSelectionRange(input.value.length, input.value.length);
  }
  activeSlashCommand = null;
  refreshActiveSlashCommandChrome();
  resizeChatInput(input);
  updateDesktopComposerRichPreview(input);
  hideSlashCommandPopover();
  input.focus();
}

export function clearActiveSlashCommand(options = {}) {
  activeSlashCommand = null;
  refreshActiveSlashCommandChrome();
  hideSlashCommandPopover();
  if (options.focus !== false) document.getElementById('chat-input')?.focus();
}

export function getChatComposerValue() {
  const input = document.getElementById('chat-input');
  return String(input?.value || '').trim();
}

async function handleDesktopUpdateCommand() {
  try {
    const check = await api('/api/lifecycle/update', {
      method: 'POST',
      body: JSON.stringify({ action: 'check', source: 'desktop' }),
      timeoutMs: 12_000,
    });
    const status = check?.status || {};
    const phase = String(status.phase || '').toLowerCase();
    const available = phase === 'available' || phase === 'ready';
    if (!check?.ok) throw new Error(check?.error || 'Prometheus update check failed.');
    if (!available) {
      showToast('Prometheus updates', status.message || 'Prometheus is up to date.', 'info');
      return;
    }

    const confirmed = await new Promise((resolve) => {
      showConfirm(
        `Prometheus ${status.targetVersion || 'latest'} is available. Continue with the safe update?`,
        () => resolve(true),
        () => resolve(false),
        {
          title: 'Update Prometheus?',
          confirmText: 'Install & reopen',
          cancelText: 'Cancel',
          danger: true,
          details: 'Prometheus will verify the signed release, flush durable writes, create a protected versioned backup, close, install, reopen, and validate. Secrets, credentials, settings, workspace files, memory, sessions, and projects remain in the user-data directory.',
        },
      );
    });
    if (!confirmed) {
      showToast('Update canceled', 'No files were changed.', 'info');
      return;
    }

    const applied = await api('/api/lifecycle/update', {
      method: 'POST',
      body: JSON.stringify({ action: 'apply', confirm: true, source: 'desktop' }),
      timeoutMs: 8_000,
    });
    if (!applied?.ok) throw new Error(applied?.error || 'Prometheus could not start the safe update flow.');
    showToast('Update accepted', 'Prometheus will safely back up state, close, install, reopen, and validate.', 'success');
  } catch (error) {
    showToast('Update unavailable', error?.message || 'Prometheus could not check for updates.', 'error');
  }
}

export function manualCompactSendBlockReason(sessionId = window.activeChatSessionId) {
  return desktopManualCompact.sendBlockReason(sessionId);
}

export function handleImmediateChatSlashCommand(message) {
  const raw = String(message || '').trim();
  const command = raw.toLowerCase();
  const input = document.getElementById('chat-input');
  if (desktopManualCompact.handleCommand(raw, input)) return true;
  if (command === '/new') {
    clearChatComposerAfterSend(input);
    newChatSession();
    showToast('New chat started', 'A fresh chat is ready.', 'success');
    return true;
  }
  if (command === '/side' || command.startsWith('/side ')) {
    const initialText = raw.slice('/side'.length).trim();
    clearChatComposerAfterSend(input);
    void openOrCreateSideChat(initialText).then((side) => {
      if (side) showToast('Side chat opened', initialText ? 'Sending your first side-chat message.' : 'Split view is ready.', 'success');
      // It said why. What was typed is not lost.
      else if (input && !input.value) { input.value = raw; input.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    return true;
  }
  if (command === '/update') {
    clearChatComposerAfterSend(input);
    handleDesktopUpdateCommand();
    return true;
  }
  return false;
}

export function handleSlashCommandInput(input) {
  if (!input) return;
  const value = String(input.value || '');
  if (getSkillComposerState(input)) {
    skillComposerSelectionIndex = 0;
    renderSlashCommandPopover(value);
    updateDesktopComposerRichPreview(input);
    return;
  }
  activeSlashCommand = null;
  refreshActiveSlashCommandChrome();
  slashCommandSelectionIndex = 0;
  renderSlashCommandPopover(value);
  updateDesktopComposerRichPreview(input);
}

export function clearChatComposerAfterSend(input, sessionId = window.activeChatSessionId) {
  if (input && window.activeChatSessionId === sessionId) {
    input.value = '';
    input.style.height = 'auto';
    updateDesktopComposerRichPreview(input);
  }
  saveComposerDraft(composerDraftKey('desktop', sessionId), '');
  clearActiveSlashCommand({ focus: false });
  clearSkillTriggerExclusions();
  clearSelectedComposerSkills();
  hideSkillTriggerPill();
  clearChatHighlightedTextContext();
}

window.clearActiveSlashCommand = clearActiveSlashCommand;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setSkillComposerSelectionIndex(value) { return (skillComposerSelectionIndex = value); }
export function setSlashCommandSelectionIndex(value) { return (slashCommandSelectionIndex = value); }
