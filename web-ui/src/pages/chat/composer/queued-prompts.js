// Queued prompts while a turn is running.
import { applyBusyComposerHint } from '../../../features/chat/runtime/busy-composer-mode.js';
import { api } from '../../../api.js';
import { escHtml, showToast } from '../../../utils.js';
import { createQueuedPromptTools } from '../../../features/chat/runtime/queued-prompt.js';
import { addProcessEntry, addSessionProcessEntry, getActiveQueuedPrompts } from '../runtime.js';
import { getChatSessionById } from '../session/session-store.js';
import { isSessionThinking } from '../stream/stream-state.js';
import { appendChatSteerWorkflowSplit } from '../stream/steer.js';
import { sanitizeAttachmentPreviewForDurableStorage } from '../session/session-storage.js';
import { normalizeSelectedSkillIds } from './skill-picker.js';
import { buildFileContextNote, uploadResultsToAttachmentPreviews, uploadStagedFilesToCanvas } from './attachments.js';

export const {
  normalize: normalizeQueuedChatTurn,
  create: makeQueuedChatTurn,
  message: getQueuedTurnMessage,
  files: getQueuedTurnFiles,
} = createQueuedPromptTools({ normalizeSkillIds: normalizeSelectedSkillIds });

function renderQueuedPromptsPanel() {
  const panel = document.getElementById('queued-prompts-panel');
  const list = document.getElementById('queued-prompts-list');
  if (!panel || !list) {
    return;
  }
  const queue = getActiveQueuedPrompts();
  window.queuedPrompts = queue;
  const count = queue.length;
  if (count === 0) {
    panel.style.display = 'none';
    list.innerHTML = '';
    return;
  }
  panel.style.display = 'block';
  panel.setAttribute('aria-label', `${count} queued prompt${count === 1 ? '' : 's'}`);
  list.innerHTML = queue.map((q, i) => `
    <div class="queued-item">
      <span class="queued-item-index">${i + 1}.</span>
      <button type="button" class="queued-item-text" onclick="editQueuedPrompt(${i})" title="Edit queued prompt" aria-label="Edit queued prompt">${escHtml(getQueuedTurnMessage(q))}${getQueuedTurnFiles(q).length ? `<span class="queued-item-attachments">+${getQueuedTurnFiles(q).length}</span>` : ''}</button>
      <div class="queued-item-actions">
        <button class="queued-icon-btn queued-steer-btn" onclick="steerQueuedPrompt(${i})" title="Steer into active run" aria-label="Steer into active run">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
        </button>
        <button class="queued-icon-btn queued-remove-btn" onclick="removeQueuedPrompt(${i})" title="Remove from queue" aria-label="Remove from queue">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
        </button>
      </div>
    </div>
  `).join('');
}

function removeQueuedPrompt(index) {
  const queue = getActiveQueuedPrompts();
  if (!Number.isInteger(index) || index < 0 || index >= queue.length) return;
  queue.splice(index, 1);
  window.queuedPrompts = queue;
  updateQueuedPromptUI();
}

function editQueuedPrompt(index) {
  const queue = getActiveQueuedPrompts();
  if (!Number.isInteger(index) || index < 0 || index >= queue.length) return;
  const turn = normalizeQueuedChatTurn(queue[index]);
  const message = String(turn.message || '').trim();
  queue.splice(index, 1);
  window.queuedPrompts = queue;
  updateQueuedPromptUI();
  const input = document.getElementById('chat-input');
  if (input && message) {
    input.value = message;
    input.dispatchEvent(new Event('input'));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

async function steerQueuedPrompt(index) {
  const queue = getActiveQueuedPrompts();
  if (!Number.isInteger(index) || index < 0 || index >= queue.length) return;
  const turn = normalizeQueuedChatTurn(queue[index]);
  const message = String(turn.message || '').trim();
  if (!message) return;
  const sessionId = String(window.activeChatSessionId || '').trim();
  if (!sessionId || !isSessionThinking(sessionId)) {
    showToast('No active run to steer', 'This prompt can still run normally when the chat is idle.', 'info');
    return;
  }
  try {
    const queuedFiles = getQueuedTurnFiles(turn);
    let steerMessage = message;
    let attachmentPreviews = [];
    if (queuedFiles.length) {
      addSessionProcessEntry(sessionId, 'info', `Uploading ${queuedFiles.length} queued steer file(s).`, { actor: 'Chat Steer' });
      const uploadResults = await uploadStagedFilesToCanvas(queuedFiles);
      const fileContextNote = buildFileContextNote(uploadResults);
      steerMessage = fileContextNote ? message + fileContextNote : message;
      attachmentPreviews = uploadResultsToAttachmentPreviews(uploadResults);
    }
    const data = await api('/api/chat/steer', {
      method: 'POST',
      body: {
        sessionId,
        message: steerMessage,
        attachmentPreviews: attachmentPreviews.length ? attachmentPreviews.map(sanitizeAttachmentPreviewForDurableStorage) : undefined,
        source: 'web_queue_button',
      },
      timeoutMs: 15000,
    });
    queue.splice(index, 1);
    window.queuedPrompts = queue;
    updateQueuedPromptUI();
    appendChatSteerWorkflowSplit(sessionId, steerMessage, { ...data, attachmentPreviews });
    showToast('Steer sent', queuedFiles.length ? 'Files uploaded and folded into the active run.' : 'Prometheus will fold it into the active run.', 'success', 1800);
  } catch (err) {
    addSessionProcessEntry(sessionId, 'error', `Steer failed: ${String(err?.message || err)}`, { actor: 'Chat Steer' });
    showToast('Steer failed', String(err?.message || err), 'error');
  }
}

export function isActiveMainGoalRunning(sessionId) {
  const sid = String(sessionId || '').trim();
  const sess = sid ? getChatSessionById(sid) : null;
  return !!(sess?.mainChatGoal && String(sess.mainChatGoal.status || '') === 'active' && isSessionThinking(sid));
}

export async function steerActiveGoalRunFromComposer(message) {
  const sessionId = String(window.activeChatSessionId || '').trim();
  const text = String(message || '').trim();
  if (!sessionId || !text) return false;
  try {
    const data = await api('/api/chat/steer', {
      method: 'POST',
      body: {
        sessionId,
        message: text,
        source: 'web_goal_composer',
      },
      timeoutMs: 15000,
    });
    appendChatSteerWorkflowSplit(sessionId, text, data);
    showToast('Steer sent', 'Prometheus will fold it into the active goal run.', 'success', 1800);
    return true;
  } catch (err) {
    addSessionProcessEntry(sessionId, 'error', `Goal steer failed: ${String(err?.message || err)}`, { actor: 'Chat Steer' });
    showToast('Steer failed', String(err?.message || err), 'error');
    return false;
  }
}

function clearQueuedPrompts() {
  const queue = getActiveQueuedPrompts();
  if (!queue.length) return;
  queue.length = 0;
  window.queuedPrompts = queue;
  addProcessEntry('info', 'Cleared queued prompts.');
  updateQueuedPromptUI();
}

window.refreshBusyComposerCopy = () => { if (window.isThinking) updateQueuedPromptUI(); };
export function updateQueuedPromptUI() {
  const badge = document.getElementById('queued-prompts-indicator');
  const sendBtn = document.getElementById('send-btn');
  const input = document.getElementById('chat-input');
  const queue = getActiveQueuedPrompts();
  window.queuedPrompts = queue;
  const count = queue.length;
  if (badge) {
    badge.style.display = 'none';
    badge.textContent = '';
  }
  applyBusyComposerHint({ sendBtn, input, busy: window.isThinking, count });
  renderQueuedPromptsPanel();
}
window.renderQueuedPromptsPanel = renderQueuedPromptsPanel;
window.removeQueuedPrompt = removeQueuedPrompt;
window.steerQueuedPrompt = steerQueuedPrompt;
window.clearQueuedPrompts = clearQueuedPrompts;
window.editQueuedPrompt = editQueuedPrompt;
window.updateQueuedPromptUI = updateQueuedPromptUI;
