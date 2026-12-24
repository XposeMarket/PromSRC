// Composer sizing, send button state and clearing after send.
import { busySendOptionsForKey } from '../../../features/chat/runtime/busy-composer-mode.js';
import { ignoresComposerKey, sendsChat } from '../../../features/chat/composer-keys.js';
import { composerDraftKey, saveComposerDraft } from '../../../features/chat/composer-drafts.js';
import { hasPendingPrometheusQuestion } from '../approvals/questions.js';
import { realtimeVoiceRepliesEnabled, realtimeVoiceStarting } from '../voice/settings.js';
import { hasSessionThinkingState } from '../stream/stream-state.js';
import {
  activeSlashCommand, clearActiveSlashCommand, getSkillComposerSuggestions, getSlashCommandSuggestions, handleSlashCommandInput,
  hideSlashCommandPopover, renderSlashCommandPopover, replaceSkillComposerWithSelection, selectSlashCommand,
  setSkillComposerSelectionIndex, setSlashCommandSelectionIndex, skillComposerSelectionIndex, slashCommandSelectionIndex,
  updateDesktopComposerRichPreview,
} from './slash-commands.js';
import { stopComposerTranscription } from '../voice/dictation.js';
import { handleSkillTriggerInput } from './skill-picker.js';
import { sendChat } from './send.js';
import { pendingChatFiles } from './attachments.js';

// Enter to send, Shift+Enter for newline
document.getElementById('chat-input').addEventListener('keydown', e => {
  if (ignoresComposerKey(e)) return;
  const input = e.currentTarget;
    const skillSuggestions = getSkillComposerSuggestions(input);
  const suggestions = skillSuggestions.length ? skillSuggestions : getSlashCommandSuggestions(input);
  const popoverVisible = !activeSlashCommand && suggestions.length > 0;
  if (popoverVisible && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    if (skillSuggestions.length) {
      setSkillComposerSelectionIndex(e.key === 'ArrowDown'
        ? (skillComposerSelectionIndex + 1) % suggestions.length
        : (skillComposerSelectionIndex - 1 + suggestions.length) % suggestions.length);
    } else {
      setSlashCommandSelectionIndex(e.key === 'ArrowDown'
        ? (slashCommandSelectionIndex + 1) % suggestions.length
        : (slashCommandSelectionIndex - 1 + suggestions.length) % suggestions.length);
    }
    renderSlashCommandPopover(input.value);
    return;
  }
  if (popoverVisible && (e.key === 'Enter' || e.key === 'Tab')) {
    e.preventDefault();
    if (skillSuggestions.length) {
      replaceSkillComposerWithSelection(suggestions[skillComposerSelectionIndex] || suggestions[0], input);
    } else {
      selectSlashCommand(suggestions[slashCommandSelectionIndex]?.command || suggestions[0]?.command || '');
    }
    return;
  }
  if (e.key === 'Escape' && popoverVisible) {
    e.preventDefault();
    hideSlashCommandPopover();
    return;
  }
  if (e.key === 'Backspace' && activeSlashCommand && !String(input.value || '') && input.selectionStart === 0) {
    clearActiveSlashCommand({ focus: false });
    return;
  }
  if (sendsChat(e, true)) {
    e.preventDefault();
    stopComposerTranscription({ refocus: false });
    sendChat(null, busySendOptionsForKey(e));
  }
});

// Auto-resize textarea
document.getElementById('chat-input').addEventListener('input', function() {
  saveComposerDraft(composerDraftKey('desktop', window.activeChatSessionId), this.value);
  resizeChatInput(this);
  handleSlashCommandInput(this);
  handleSkillTriggerInput(this);
  updateDesktopComposerRichPreview(this);
  updateDesktopComposerSendButton();
});
document.getElementById('chat-input').addEventListener('scroll', function() {
  updateDesktopComposerRichPreview(this);
});
document.getElementById('chat-input').addEventListener('blur', () => {
  setTimeout(hideSlashCommandPopover, 120);
});

export function resizeChatInput(input = document.getElementById('chat-input')) {
  if (!input) return;
  const desktop = window.innerWidth > 900 && !document.body?.classList.contains('pm-mobile-active');
  if (desktop && input.id === 'chat-input' && CSS.supports('field-sizing', 'content')) {
    if (input.style.height && input.style.height !== 'auto') input.style.height = 'auto';
  } else {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, desktop ? 300 : 140) + 'px';
  }
  updateDesktopComposerRichPreview(input);
  updateDesktopComposerSendButton();
}

function hasDesktopComposerOutboundContent() {
  const input = document.getElementById('chat-input');
  return !!(String(input?.value || '').trim() || pendingChatFiles.length);
}

function isDesktopComposerTurnActive() {
  const sessionId = String(window.activeChatSessionId || '').trim();
  const activeSession = (window.chatSessions || []).find((session) => String(session?.id || '') === sessionId);
  if (hasSessionThinkingState(sessionId)) return window._sessionThinking[sessionId] === true;
  return activeSession?.activeRun === true;
}

export function updateDesktopComposerSendButton() {
  const btn = document.getElementById('send-btn');
  if (!btn) return;
  const sendIcon = document.getElementById('send-icon');
  const voiceIcon = document.getElementById('voice-mode-icon');
  const stopIcon = document.getElementById('stop-icon');
  // Session state is the authority here. Do not retain the previous chat's
  // DOM/global state when a user opens a fresh chat while it is still running.
  const questionPending = hasPendingPrometheusQuestion(window.activeChatSessionId);
  const thinking = !questionPending && isDesktopComposerTurnActive();
  const realtimeActive = realtimeVoiceStarting || realtimeVoiceRepliesEnabled;
  btn.dataset.thinking = thinking ? 'true' : 'false';
  const voiceMode = !questionPending && !thinking && !realtimeActive && !hasDesktopComposerOutboundContent();
  btn.classList.toggle('voice-mode-btn', voiceMode);
  btn.classList.toggle('is-voice', voiceMode);
  btn.classList.toggle('realtime-voice-stop', realtimeActive);
  if (sendIcon) sendIcon.style.display = thinking || voiceMode || realtimeActive ? 'none' : '';
  if (voiceIcon) voiceIcon.hidden = !voiceMode;
  if (stopIcon) stopIcon.style.display = thinking || realtimeActive ? '' : 'none';
  btn.style.background = thinking || realtimeActive ? 'var(--err)' : '';
  btn.title = questionPending ? 'Submit answer' : thinking ? 'Stop generation' : realtimeActive ? (realtimeVoiceStarting ? 'Cancel realtime voice' : 'Exit realtime voice') : voiceMode ? 'Start voice mode' : 'Send';
  btn.setAttribute('aria-label', btn.title);
}
window.updateDesktopComposerSendButton = updateDesktopComposerSendButton;
window.hasDesktopComposerOutboundContent = hasDesktopComposerOutboundContent;
window.isDesktopComposerTurnActive = isDesktopComposerTurnActive;
