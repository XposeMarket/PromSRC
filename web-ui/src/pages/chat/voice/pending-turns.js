// Voice turns waiting for the current reply.
import { escHtml, showToast } from '../../../utils.js';
import { encodeInlineJsString } from '../shared.js';
import { ensureActiveChatSessionExists } from '../session/session-store.js';
import { isSessionThinking } from '../stream/stream-state.js';
import { makeQueuedChatTurn } from '../composer/queued-prompts.js';
import { renderChatMessages } from '../messages/timeline.js';
import { sendChat } from '../composer/send.js';
import { resizeChatInput } from '../composer/composer-input.js';
import { submitDesktopVoiceAsLiveSteer } from './realtime-control.js';
import { assignPendingChatFiles, pendingChatFiles, renderChatFilePills } from '../composer/attachments.js';

let voicePendingTurnSeq = 0;
let voicePendingProcessing = false;

function getVoicePendingTurns() {
  if (!Array.isArray(window._voicePendingTurns)) window._voicePendingTurns = [];
  return window._voicePendingTurns;
}

function getActiveVoicePendingTurns() {
  const sid = String(window.activeChatSessionId || '').trim();
  if (!sid) return [];
  return getVoicePendingTurns().filter((turn) => String(turn?.sessionId || '') === sid);
}

export function removeVoicePendingTurnInternal(id) {
  const key = String(id || '');
  if (!key) return null;
  const turns = getVoicePendingTurns();
  const index = turns.findIndex((turn) => String(turn?.id || '') === key);
  if (index < 0) return null;
  return turns.splice(index, 1)[0] || null;
}

export function markVoicePendingTurn(id, patch = {}) {
  const key = String(id || '');
  if (!key) return null;
  const turn = getVoicePendingTurns().find((entry) => String(entry?.id || '') === key);
  if (!turn) return null;
  Object.assign(turn, patch);
  return turn;
}

export function renderVoicePendingTurns() {
  const turns = getActiveVoicePendingTurns();
  if (!turns.length) return '';
  return turns.map((turn) => {
    const idArg = encodeInlineJsString(turn.id);
    const files = Array.isArray(turn.files) ? turn.files : [];
    const state = String(turn.state || 'queued');
    const isLocked = state !== 'queued';
    const label = state === 'sending' ? 'Sending voice message' : 'Queued voice message';
    return `
      <div class="msg-shell user voice-pending-shell">
        <div class="msg user voice-pending-msg">
          <div class="msg-body voice-pending-body">
            <div class="msg-content">${escHtml(turn.text || '')}</div>
            <div class="voice-pending-meta">
              <span>${escHtml(label)}${files.length ? ` +${files.length} file(s)` : ''}</span>
              <span class="voice-pending-actions">
                <button class="voice-pending-btn" onclick="editVoicePendingTurn(${idArg})" ${isLocked ? 'disabled' : ''}>Edit</button>
                <button class="voice-pending-btn" onclick="removeVoicePendingTurn(${idArg})" ${isLocked ? 'disabled' : ''}>Remove</button>
              </span>
            </div>
          </div>
        </div>
      </div>`;
  }).join('');
}

export function enqueueVoicePendingTurn(text, files = [], source = 'voice') {
  const message = String(text || '').trim();
  if (!message) return '';
  ensureActiveChatSessionExists();
  const sessionId = String(window.activeChatSessionId || '');
  if (isSessionThinking(sessionId) && (!Array.isArray(files) || files.length === 0)) {
    submitDesktopVoiceAsLiveSteer(message, { source }).catch((err) => {
      showToast('Voice steer failed', String(err?.message || err), 'error');
    });
    return '';
  }
  const turn = {
    id: `voice_${Date.now()}_${++voicePendingTurnSeq}`,
    sessionId,
    text: message,
    files: Array.isArray(files) ? files.slice() : [],
    source: String(source || 'voice'),
    state: 'queued',
    createdAt: Date.now(),
  };
  getVoicePendingTurns().push(turn);
  renderChatMessages();
  setTimeout(processVoicePendingTurns, 0);
  return turn.id;
}

function removeVoicePendingTurn(id) {
  const turn = getVoicePendingTurns().find((entry) => String(entry?.id || '') === String(id || ''));
  if (!turn) return;
  if (String(turn.state || 'queued') !== 'queued') {
    showToast('Voice message is already sending', 'Wait for it to appear as a chat bubble.', 'info');
    return;
  }
  removeVoicePendingTurnInternal(id);
  renderChatMessages();
}

function editVoicePendingTurn(id) {
  const turn = getVoicePendingTurns().find((entry) => String(entry?.id || '') === String(id || ''));
  if (!turn) return;
  if (String(turn.state || 'queued') !== 'queued') {
    showToast('Voice message is already sending', 'Wait for it to appear as a chat bubble before editing.', 'info');
    return;
  }
  removeVoicePendingTurnInternal(id);
  const input = document.getElementById('chat-input');
  if (input) {
    input.value = String(turn.text || '');
    resizeChatInput(input);
    input.focus();
  }
  const files = Array.isArray(turn.files) ? turn.files : [];
  if (files.length) {
    assignPendingChatFiles(pendingChatFiles.concat(files));
    renderChatFilePills();
  }
  renderChatMessages();
}

export async function processVoicePendingTurns() {
  if (voicePendingProcessing) return;
  const sid = String(window.activeChatSessionId || '').trim();
  if (!sid || isSessionThinking(sid)) return;
  const turn = getVoicePendingTurns().find((entry) => String(entry?.sessionId || '') === sid && String(entry?.state || 'queued') === 'queued');
  if (!turn) return;
  voicePendingProcessing = true;
  markVoicePendingTurn(turn.id, { state: 'sending' });
  renderChatMessages();
  try {
    await sendChat(makeQueuedChatTurn(turn.text, turn.files), {
      voicePendingTurnId: turn.id,
      voiceAgentHandoff: true,
      voiceSource: turn.source || 'desktop_voice',
    });
  } catch (err) {
    markVoicePendingTurn(turn.id, { state: 'queued' });
    showToast('Voice message send failed', String(err?.message || err), 'error');
  } finally {
    voicePendingProcessing = false;
    setTimeout(processVoicePendingTurns, 0);
  }
}
window.removeVoicePendingTurn = removeVoicePendingTurn;
window.editVoicePendingTurn = editVoicePendingTurn;
