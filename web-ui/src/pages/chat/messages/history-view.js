// Markup for chat history, the live message and the shared composer.
import { replyOwner } from '../../../cards/card-utils.js';
import { renderAgentPet } from '../../../components/agent-pets.js';
import { escHtml } from '../../../utils.js';
import { isManualCompactRow, isManualCompactStatusRow } from '../../../features/chat/core/manual-compact.js';
import { usagePauseHtml } from '../../../features/chat/usage-pause.js';
import { automationTriggerLabel, goalCommandReplyText, peerChatMessageLabel } from '../../../features/chat/core/automation-trigger.js';
import { isAgentOwnedChatSession } from '../../../features/chat/core/file-change-ownership.js';
import { desktopManualCompact, desktopTimelineEntries, desktopTimelineRowSignature } from '../runtime.js';
import { findPendingPrometheusQuestionForSession, renderInlinePrometheusQuestion } from '../approvals/questions.js';
import { getChatSessionById, isInternalChatMessage } from '../session/session-store.js';
import { getSessionStreamState, isSessionThinking } from '../stream/stream-state.js';
import { MOUNTED_ROW_ATTR } from '../../../features/chat/timeline/keyed-dom.js';
import { renderAssistantWorkTimer } from './work-timer.js';
import { isVoiceAgentWorkerHandoffMessage, renderMessageActions, renderUserEditComposer } from './message-actions.js';
import { renderAssistantContent, renderReactSteps, renderUserMessageContent } from './message-content.js';
import {
  isGenerateImagePendingFromEntries, renderAssistantGeneratedImages, renderAssistantGeneratedVideos, renderFilePills,
  renderGeneratedImageLoadingCard,
} from './generated-media.js';
import {
  renderArtifacts, renderGoalCompletionReport, renderProductCarousel, renderRichArtifacts, renderThreadLinkArtifacts,
} from './rich-artifacts.js';
import { renderFileChanges } from './file-changes.js';
import {
  completedAssistantTrace, desktopWorkflowTraceEntriesForMessage, mergeLiveTraceProcessEntries, renderCapturedChatSteerTrace,
  renderCompletedAssistantTraceDrawer, renderLiveTurnTrace,
} from '../stream/live-trace.js';
import { collapseDuplicateAssistantMessageEntries } from '../session/history-merge.js';
import { getRuntimePlanItems } from '../progress-panel.js';
import { renderStreamingApprovals, renderTimelineApproval } from '../approvals/approvals.js';

function extractGoalContinuationDirective(content) {
  const text = String(content || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const match = text.match(/(?:^|\n)Judge next-step directive:\s*\n([\s\S]*?)(?:\n\nDenied actions to avoid:|\n\nAutonomous goal mode policy:|\n\nContinue from the current state\.|$)/i);
  const directive = String(match?.[1] || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (directive && !/^\(No judge directive yet\./i.test(directive)) return directive;
  return 'Infer the next concrete step from the active goal, chat context, and current workspace state.';
}

function renderGoalContinuationMessage(msg) {
  const content = String(msg?.content || '').trim();
  const isRestart = String(msg?.messageKind || '') === 'goal_restart_notice'
    || /Restart recovery checkpoint:|Interrupted by (?:prom_apply_dev_changes|gateway_restart|build_deploy)/i.test(content);
  const label = isRestart ? 'Gateway restarted. Goal continuing.' : 'Goal continuing.';
  return `<div class="msg-content">
    <strong>${escHtml(label)}</strong>
  </div>`;
}

function workflowTransitionLabel(msg) {
  const groupId = String(msg?.workflowGroupId || '');
  if (/^chat_steer_/i.test(groupId)) {
    const part = String(msg?.workflowPart || '');
    if (part === 'before_interruption') return 'Tool stream before steer';
    if (part === 'interruption') return String(msg.workflowLabel || '').trim() || 'Message sent as steer';
    if (part === 'interruption_response') return 'Response after steer';
  }
  return String(msg?.workflowLabel || '').trim();
}

function renderWorkflowTransitionLabelHtml(msg, label) {
  const text = String(label || '').trim();
  if (!text) return '';
  // Page-specific bot/team renderers provide this from the same local avatar
  // markup used by their left navigation. It is intentionally kept out of
  // durable message storage and only rendered for the current desktop view.
  const avatarHtml = typeof msg?.workflowAvatarHtml === 'string'
    ? msg.workflowAvatarHtml.trim()
    : '';
  const avatar = avatarHtml
    ? `<span class="workflow-transition-avatar" aria-hidden="true">${avatarHtml}</span>`
    : '';
  return `<div class="workflow-transition-label${avatar ? ' has-agent-avatar' : ''}">${avatar}<span>${escHtml(text)}</span></div>`;
}

export function renderBackgroundAgentWorkflowAvatar(identity) {
  return renderAgentPet(identity?.agentId || identity?.name || 'agent', { size: 20, state: identity?.status === 'running' ? 'working' : 'idle' });
}

// While no resumed answer exists, a checkpoint may be the only row carrying
// this turn's trace. Show the event, not the recovery instructions, background
// receipts or tool output. Never rewrite durable history or a resumed answer
// that inherited checkpoint metadata during reconciliation.
function desktopRestartNotice(msg) {
  if (msg?.role !== 'assistant' && msg?.role !== 'ai') return '';
  const text = String(msg.content || '').trimStart();
  if (/^\[Interrupted by gateway restart\](?:\r?\nRuntime:|\s*$)/i.test(text)) {
    return 'A gateway restart interrupted this turn. Progress was saved.';
  }
  const planned = /^\[Hot restart checkpoint: planned by this chat\]\r?\n([^\r\n]*)/i.exec(text);
  if (!planned) return '';
  if (/^Gateway (?:process restarted|restart successful)\b/i.test(planned[1])) return 'Gateway restarted.';
  if (/^Gateway restart initiated\b/i.test(planned[1]) || msg.messageKind === 'restart_checkpoint') {
    return 'Planned gateway restart. Progress was saved.';
  }
  return '';
}

// Only these can give an answer an inline visual, which changes its row class.
const MAY_HOLD_VISUAL_RE = /```(?:chart|svg|html|mermaid)|\{\{card:|visual-block/;

// options.mountedRows (from mountedTimelineRows) lets a row that is already on
// screen, unchanged, answer with an empty shell. The reconcile keeps a mounted
// row whose signature matches whatever markup it is given, so building that
// markup for every settled turn on every render was thrown away.
function mountedRowShell(msg, { mounted, rowKey, signature, index, rowClass }) {
  if (!mounted || mounted.tagName !== 'DIV' || mounted.signature !== signature || mounted.index !== String(index)) return '';
  // Approvals fade with time, steered turns keep a running clock.
  if (msg.approvalRequest || msg.questionRequest || msg._backgroundAgentLive || msg._steerTimerAnchor) return '';
  if (mounted.className !== rowClass || MAY_HOLD_VISUAL_RE.test(String(msg.content || ''))) return '';
  return `<div class="${escHtml(rowClass)}" data-chat-message-index="${index}" data-chat-row-key="${escHtml(rowKey)}" data-chat-row-signature="${escHtml(signature)}" ${MOUNTED_ROW_ATTR}></div>`;
}

export function renderVisibleChatHistoryHtml(history = [], options = {}) {
  const sourceEntries = Array.isArray(options.entries)
    ? options.entries
    : desktopTimelineEntries(history, options.sessionId || window.activeChatSessionId);
  const visibleHistory = collapseDuplicateAssistantMessageEntries(sourceEntries.map((entry) => ({ ...entry })))
    .filter((entry) => !isInternalChatMessage(entry.msg))
    .filter((entry) => !(options.hideSideChatBoundary !== false && entry.msg?.sideChatBoundary === true));

  const keyCounts = new Map();
  if (options.mountedRows) for (const { key } of visibleHistory) keyCounts.set(key, (keyCounts.get(key) || 0) + 1);

  return visibleHistory.map(({ msg, originalIndex, key, signature }) => {
    // The status row is not an answer: only the existing compaction break.
    if (isManualCompactStatusRow(msg)) return desktopManualCompact.renderStatusRow(msg, originalIndex, key, signature);
    const trigger = automationTriggerLabel(msg, options.sessionId || window.activeChatSessionId);
    if (trigger) return `<div class="msg-shell user" data-chat-message-index="${originalIndex}" data-read-at="${Number(msg.timestamp) || 0}" data-read-id="${escHtml(String(msg.messageId || ''))}" data-chat-row-key="${escHtml(String(key || `message:${originalIndex}`))}" data-chat-row-signature="${escHtml(String(signature || desktopTimelineRowSignature(msg)))}"><div class="msg user"><div class="msg-bubble-stack"><div class="msg-body">${escHtml(trigger)}</div></div></div></div>`;
    const peerLabel = peerChatMessageLabel(msg);
    if (peerLabel) return `<div class="msg-shell user peer-message" data-chat-message-index="${originalIndex}" data-read-at="${Number(msg.timestamp) || 0}" data-read-id="${escHtml(String(msg.messageId || ''))}" data-chat-row-key="${escHtml(String(key || `message:${originalIndex}`))}" data-chat-row-signature="${escHtml(String(signature || desktopTimelineRowSignature(msg)))}"><div class="msg user"><details class="msg-bubble-stack"><summary class="workflow-transition-label">${escHtml(peerLabel)}</summary><div class="msg-body">${renderUserMessageContent(msg)}</div></details></div></div>`;
    const isTelegramMsg = String(msg?.channel || '').toLowerCase() === 'telegram';
    const isTimerMsg = String(msg?.channelLabel || '').toLowerCase() === 'timer';
    const isGoalMsg = String(msg?.channelLabel || '').toLowerCase() === 'goal';
    const isSideBoundary = msg?.sideChatBoundary === true;
    const channelTag = isTelegramMsg
      ? '<span class="msg-channel-tag">(telegram)</span>'
      : (isTimerMsg ? '<span class="msg-channel-tag">(timer)</span>' : (isGoalMsg ? '<span class="msg-channel-tag">(goal)</span>' : (isSideBoundary ? '<span class="msg-channel-tag">(side)</span>' : '')));
    const rawRole = isTimerMsg ? 'assistant' : msg.role;
    const displayRole = (rawRole === 'ai' || rawRole === 'assistant') ? 'assistant' : rawRole;
    const isUser = displayRole === 'user';
    const isWorkerHandoff = isUser && isVoiceAgentWorkerHandoffMessage(msg);
    const workflowLabel = workflowTransitionLabel(msg);
    const isEditingThisUserMessage = !options.readonly && isUser && window.editingUserMessageIndex === originalIndex;
    const rowKey = String(key || `message:${originalIndex}`);
    const rowSignature = `${String(signature || desktopTimelineRowSignature(msg))}:${isEditingThisUserMessage ? 'editing' : 'view'}`;
    const rowClass = (visual) => `msg-shell ${displayRole}${visual ? ' has-visual' : ''}${isWorkerHandoff ? ' voice-worker-handoff' : ''}${msg.workflowPart ? ` workflow-${String(msg.workflowPart)}` : ''}${isSideBoundary ? ' side-chat-boundary-msg' : ''}`;
    const shell = options.mountedRows && keyCounts.get(key) === 1 && mountedRowShell(msg, {
      mounted: options.mountedRows.get(rowKey), rowKey, signature: rowSignature, index: originalIndex, rowClass: rowClass(false),
    });
    if (shell) return shell;
    let traceOnce = null;
    const trace = () => (traceOnce ||= completedAssistantTrace(msg));
    const restartNotice = desktopRestartNotice(msg);
    const userContentHtml = !isUser ? '' : isEditingThisUserMessage
      ? renderUserEditComposer(msg, originalIndex)
      : (isGoalMsg
        ? renderGoalContinuationMessage(msg)
        : `${isWorkerHandoff ? '<div class="msg-role voice-handoff-role">Voice Agent to Worker</div>' : ''}${renderUserMessageContent(msg)}`);
    const renderSessionId = String(options.sessionId || window.activeChatSessionId || '').trim();
    // The active chat's waiting approval sits above the message box, like a question.
    const docked = options.readonly !== true && !isSideBoundary && renderSessionId === String(window.activeChatSessionId || '').trim();
    const assistantApprovalHtml = !isUser ? renderTimelineApproval(msg.approvalRequest, docked) : '';
    // Pending questions are owned by the composer popover. Keep the history
    // copy out of the message stream so the prompt has one stable, actionable
    // surface directly above the composer. Answered, cancelled and expired
    // questions leave no receipt either: the answer goes to the agent and its
    // reply follows, and a question-only row otherwise sorted below that reply
    // (mobile drops these rows the same way). A question-only message then
    // renders nothing here.
    const questionStatus = msg.questionRequest ? String(msg.questionRequest.status || 'pending').toLowerCase() : '';
    const isPendingQuestionMsg = questionStatus === 'pending';
    const suppressDockedQuestion = (isPendingQuestionMsg && docked)
      || (!!questionStatus && !isPendingQuestionMsg);
    if (suppressDockedQuestion && !msg.content && !msg.approvalRequest) return '';
    // A finished approval leaves no row behind (no empty bubble and no
    // "Worked for 0s" header) once its receipt has faded.
    if (!isUser && msg.approvalRequest && !assistantApprovalHtml && !msg.questionRequest
      && !String(msg.content || '').trim()
      && !(msg.processEntries?.length || msg.liveTraceEntries?.length || msg.toolCalls?.length || msg.steps?.length || msg.attachments?.length)) return '';
    const questionCard = (!isUser && !suppressDockedQuestion) ? renderInlinePrometheusQuestion(msg.questionRequest) : '';
    const assistantQuestionHtml = questionCard && `<div class="ask-box">${questionCard}</div>`;
    const assistantBody = restartNotice
      ? `<div class="unified-live-progress" data-restart-notice>${escHtml(restartNotice)}</div>`
      : (!isUser && msg.content ? usagePauseHtml(msg.content, renderSessionId) || renderAssistantContent(goalCommandReplyText(msg.content), msg) : '');
    const assistantContentHtml = isUser ? userContentHtml : `${assistantApprovalHtml}${assistantQuestionHtml}${assistantBody}`;
    const liveTraceHtml = !isUser && msg?._backgroundAgentLive === true
      ? renderLiveTurnTrace(desktopWorkflowTraceEntriesForMessage(msg), { streaming: true })
      : (!isUser ? (renderCapturedChatSteerTrace(msg) || renderCompletedAssistantTraceDrawer(msg, trace)) : '');
    const liveProgressHtml = !isUser && options.live === true && !liveTraceHtml && !String(msg?.content || '').trim()
      && Array.isArray(msg?.liveProgressLines) && msg.liveProgressLines.length
      ? `<div class="unified-live-progress">${msg.liveProgressLines.map((line) => `<div>• ${escHtml(line)}</div>`).join('')}</div>`
      : '';
    const liveThinkingHtml = !isUser && options.live === true && !liveTraceHtml && !liveProgressHtml && !String(msg?.content || '').trim()
      ? (window.PROM_THEME_ENGINE?.thinkingDotsHtml(String(msg?.id || msg?.timestamp || '')) || '')
      : '';
    const assistantWorkTimerHtml = !isUser
      ? (options.live === true
        ? renderAssistantWorkTimer(null, { active: true, startedAt: Number(msg?.workStartedAt || msg?.timestamp || Date.now()) })
        : renderAssistantWorkTimer(msg, { active: msg?._steerTimerAnchor === true, trace }))
      : '';
    const assistantStatusDividerHtml = assistantWorkTimerHtml
      ? '<div class="assistant-status-divider" aria-hidden="true"></div>'
      : '';
    const assistantRoleHtml = !isUser
      && !((msg.approvalRequest || msg.questionRequest) && !msg.content)
      && channelTag
      ? `<div class="msg-role">${channelTag}</div>`
      : '';
    const hasVisualContent = !isUser && /\bvisual-block\b/.test(assistantContentHtml);
    const reply = !restartNotice && !isUser && !options.live && !msg.streaming && !msg._backgroundAgentLive && assistantContentHtml.includes('pc-questions')
      ? replyOwner(renderSessionId, msg) : '';
    const actionsHtml = restartNotice || options.readonly || isSideBoundary || isManualCompactRow(msg) ? '' : renderMessageActions(msg, originalIndex);
    return `
    <div${reply} class="${escHtml(rowClass(hasVisualContent))}" data-chat-message-index="${originalIndex}" data-read-at="${Number(msg.timestamp) || 0}" data-read-id="${escHtml(String(msg.messageId || ''))}" data-chat-row-key="${escHtml(rowKey)}" data-chat-row-signature="${escHtml(rowSignature)}">
      <div class="msg ${displayRole}${hasVisualContent ? ' has-visual' : ''}${isWorkerHandoff ? ' voice-worker-handoff' : ''}">
        <div class="msg-bubble-stack">
          ${renderWorkflowTransitionLabelHtml(msg, workflowLabel)}
          <div class="msg-body${hasVisualContent ? ' has-visual' : ''}${(msg.approvalRequest || msg.questionRequest) && !msg.content ? ' msg-body-approval-only' : ''}">
                ${!isUser && msg.voiceSpeaker ? `<div class="voice-room-speaker">${escHtml(msg.voiceSpeaker)}</div>` : ''}
                ${assistantWorkTimerHtml}
                ${assistantStatusDividerHtml}
                ${liveTraceHtml}
                ${options.live && msg.roomSummary ? `<div class="unified-live-progress room-reasoning-summary">${escHtml(msg.roomSummary)}</div>` : liveProgressHtml}
                ${assistantRoleHtml}
                ${assistantContentHtml}
                ${liveThinkingHtml}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderRichArtifacts(msg) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderProductCarousel(msg) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderAssistantGeneratedImages(msg, originalIndex) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderAssistantGeneratedVideos(msg) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderFilePills(msg.canvasFiles) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderFileChanges(msg.fileChanges, { parentTurn: !isAgentOwnedChatSession(options.sessionId) }) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderArtifacts(msg.artifacts) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderReactSteps(msg.steps) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderThreadLinkArtifacts(msg) : ''}
                ${(msg.role === 'ai' || msg.role === 'assistant') ? renderGoalCompletionReport(msg.goalCompletionReport) : ''}
              </div>
              ${(msg.approvalRequest || msg.questionRequest) && !msg.content ? '' : actionsHtml}
        </div>
      </div>
    </div>`;
  }).join('');
}

export function renderUnifiedDesktopLiveMessageHtml(message, options = {}) {
  const source = message && typeof message === 'object' ? message : {};
  const normalized = {
    ...source,
    role: 'assistant',
    _backgroundAgentLive: true,
    streaming: true,
    timestamp: Number(source.timestamp || source.ts || Date.now()) || Date.now(),
    workStartedAt: Number(source.workStartedAt || source.startedAt || source.timestamp || source.ts || Date.now()) || Date.now(),
  };
  return renderVisibleChatHistoryHtml([normalized], {
    sessionId: options.sessionId || '',
    readonly: true,
    hideSideChatBoundary: true,
    live: true,
  });
}

export function renderUnifiedDesktopComposerHtml(options = {}) {
  const inputId = String(options.inputId || 'unified-chat-input').trim();
  const fileInputId = String(options.fileInputId || `${inputId}-file-input`).trim();
  const stagingId = String(options.stagingId || '').trim();
  const sendButtonId = String(options.sendButtonId || `${inputId}-send-button`).trim();
  const placeholder = String(options.placeholder || 'Send a message').trim();
  const composerClass = String(options.composerClass || '').trim();
  const inputClass = String(options.inputClass || 'chat-textarea').trim();
  const inputAttributes = String(options.inputAttributes || '').trim();
  const inputStyle = String(options.inputStyle || '').trim();
  const inputWrapClass = String(options.inputWrapClass || '').trim();
  const inputWrapStyle = String(options.inputWrapStyle || '').trim();
  const extraTopMarkup = String(options.extraTopMarkup || '');
  const extraInputMarkup = String(options.extraInputMarkup || '');
  const footerExtraMarkup = String(options.footerExtraMarkup || '');
  const fileInputOnChange = String(options.fileInputOnChange || '').trim();
  const attachAction = String(options.attachAction || `document.getElementById('${fileInputId}')?.click()`).trim();
  const voiceAction = String(options.voiceAction || '').trim();
  const sendAction = String(options.sendAction || '').trim();
  const footerHint = String(options.footerHint || '').trim();
  const composerSessionId = String(options.sessionId || '').trim();
  const secondarySurface = String(options.secondarySurface || '').trim();
  const modelName = String(options.modelName || document.getElementById('chat-model-name')?.textContent || 'your model').trim();
  const queueBadgeId = String(options.queueBadgeId || '').trim();
  const queueCount = Math.max(0, Number(options.queueCount || 0) || 0);
  const busy = options.busy === true;
  const mainComposerParity = options.mainComposerParity !== false;
  const parityTopMarkup = mainComposerParity ? `
    <div class="main-goal-strip" data-composer-goal-strip="${escHtml(inputId)}" style="display:none"></div>
    <div class="queued-prompts-panel" data-composer-queue-panel="${escHtml(inputId)}" style="display:none"><div class="queued-prompts-list" data-composer-queue-list="${escHtml(inputId)}"></div></div>
    <div class="chat-composer-attachment-stack" data-composer-attachment-stack="${escHtml(inputId)}"><div class="chat-file-staging" data-composer-file-staging="${escHtml(inputId)}" style="display:none"></div></div>
  ` : '';
  const parityInputMarkup = mainComposerParity
    ? `<div class="chat-composer-rich-preview" data-composer-rich-preview="${escHtml(inputId)}" aria-hidden="true" hidden></div>`
    : '';
  const attachButton = `<button class="chat-attach-btn" type="button" onclick="${attachAction}" title="Attach file(s)" aria-label="Attach file(s)">
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
  </button>`;
  const voiceButton = `<button class="chat-voice-btn" type="button"${voiceAction ? ` onclick="${voiceAction}"` : ''} title="Dictate message" aria-label="Dictate message">
    <svg class="voice-btn-icon voice-btn-icon-mic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>
  </button>`;
  const sendIcon = busy
    ? '<svg width="13" height="13" viewBox="0 0 14 14" fill="currentColor"><rect x="2" y="2" width="10" height="10" rx="1.5"/></svg>'
    : '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="22 2 15 22 11 13 2 9"/></svg>';
  const queueBadge = queueBadgeId
    ? `<span id="${escHtml(queueBadgeId)}" class="unified-chat-queue-badge" style="display:${queueCount ? 'inline-flex' : 'none'}">${queueCount} queued</span>`
    : '';
  return `<div class="chat-input-area unified-desktop-chat-composer ${escHtml(composerClass)}" data-unified-composer="1" data-main-composer-parity="${mainComposerParity ? '1' : '0'}"${composerSessionId ? ` data-composer-session-id="${escHtml(composerSessionId)}"` : ''}${secondarySurface ? ` data-secondary-surface="${escHtml(secondarySurface)}"` : ''}>
    ${parityTopMarkup}${extraTopMarkup}
    ${stagingId ? `<div class="chat-composer-attachment-stack"><div id="${escHtml(stagingId)}" class="chat-file-staging" style="display:none"></div></div>` : ''}
    <input id="${escHtml(fileInputId)}" type="file" multiple style="display:none"${fileInputOnChange ? ` onchange="${fileInputOnChange}"` : ''}>
    <div class="chat-input-row">
      ${attachButton}
      ${voiceButton}
      <div class="chat-composer-input-wrap ${escHtml(inputWrapClass)}"${inputWrapStyle ? ` style="${inputWrapStyle}"` : ''}>
        ${parityInputMarkup}${extraInputMarkup}
        <textarea id="${escHtml(inputId)}" class="${escHtml(inputClass)}" rows="1" placeholder="${escHtml(placeholder)}" autocomplete="off"${inputStyle ? ` style="${inputStyle}"` : ''}${inputAttributes ? ` ${inputAttributes}` : ''}></textarea>
      </div>
      <button id="${escHtml(sendButtonId)}" class="send-btn" type="button" onclick="${sendAction}" title="${busy ? 'Stop' : 'Send'}" aria-label="${busy ? 'Stop' : 'Send'}">${sendIcon}</button>
    </div>
    <div class="agent-toggle unified-desktop-chat-composer-footer" style="margin-bottom:0;margin-top:6px">
      <div class="chat-hint" style="margin:0;flex:1"><span class="token-count-badge" data-composer-token-count="${escHtml(inputId)}"></span>${escHtml(footerHint)}${queueBadge}</div>
      ${footerExtraMarkup}
      <div class="chat-model-switcher-wrap">
        <button type="button" class="unified-chat-model-label" title="Chat model" aria-label="Chat model">
          <span>${escHtml(modelName)}</span>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
      </div>
    </div>
  </div>`;
}

export function renderSessionThinkingBodyHtml(sessionId) {
  const st = getSessionStreamState(sessionId) || {};
  // Transport/setup diagnostics are not conversation content. Match mobile:
  // keep the three-dot placeholder until reasoning, tools or an answer arrive.
  const liveTraceHtml = renderLiveTurnTrace(st.liveTraceEntries || [], { streaming: true });
  const liveApprovalsHtml = renderStreamingApprovals(st.pendingApprovals || [], sessionId === window.activeChatSessionId);
  const hasPlan = !!getRuntimePlanItems(st.runtimeProgressState).length;
  const answerStarted = !!(st.finalResponseStarted || String(st.streamingAIText || '').trim());
  const showAnswerText = answerStarted && !!String(st.streamingAIText || '');
  const showLiveTrace = !!liveTraceHtml;
  const thinkingOnly = !showAnswerText && !showLiveTrace && !liveApprovalsHtml && !hasPlan;
  const sess = getChatSessionById(sessionId);
  const startIndex = Number.isFinite(Number(st.currentTurnStartIndex)) ? Number(st.currentTurnStartIndex) : -1;
  const rawCurrentTurnEntries = startIndex >= 0 && Array.isArray(sess?.processLog) ? sess.processLog.slice(startIndex) : [];
  const currentTurnEntries = mergeLiveTraceProcessEntries(st.liveTraceEntries, rawCurrentTurnEntries);
  const pendingImageHtml = !answerStarted && isGenerateImagePendingFromEntries(st.liveTraceEntries, currentTurnEntries)
    ? renderGeneratedImageLoadingCard()
    : '';
  const activeModelBadgeHtml = st.activeModelBadge
    ? `<div class="msg-role"><span style="display:inline-block;padding:1px 7px;border-radius:10px;font-size:10px;font-weight:600;background:#f0f4ff;color:#3366cc;border:1px solid #c5d3f0">⚡ ${escHtml(st.activeModelBadge.label)}</span></div>`
    : '';
  const timerAnchoredAboveSteer = st.steerTimerAnchored === true;
  const assistantWorkTimerHtml = timerAnchoredAboveSteer
    ? ''
    : renderAssistantWorkTimer(null, { active: true, startedAt: Number(st.turnStartedAt || 0) });
  const assistantStatusDividerHtml = assistantWorkTimerHtml
    ? '<div class="assistant-status-divider" aria-hidden="true"></div>'
    : '';
  return `
            ${assistantWorkTimerHtml}
            ${assistantStatusDividerHtml}
            ${!thinkingOnly ? activeModelBadgeHtml : ''}
            ${showLiveTrace ? liveTraceHtml : ''}
            ${pendingImageHtml}
            ${showAnswerText
              ? `<div id="streaming-text-content" data-visual-transparent>${renderAssistantContent(st.streamingAIText)}</div>`
              : (showLiveTrace || pendingImageHtml || liveApprovalsHtml || hasPlan ? '' : (window.PROM_THEME_ENGINE?.thinkingDotsHtml(String(st.turnStartedAt || '')) || '<div class="thinking" role="status" aria-label="Thinking"><div class="thinking-dot"></div><div class="thinking-dot"></div><div class="thinking-dot"></div></div>'))
            }
            ${liveApprovalsHtml}`;
}

export function renderSessionThinkingHtml(sessionId) {
  if (!isSessionThinking(sessionId)) return '';
  // Pending Prometheus questions are rendered by the composer popover. Keep
  // any live trace/progress visible, but remove an otherwise empty thinking
  // bubble while the run waits for input.
  const pendingQuestion = findPendingPrometheusQuestionForSession(sessionId)
    && String(sessionId || '').trim() === String(window.activeChatSessionId || '').trim();
  const st = getSessionStreamState(sessionId) || {};
  const hasNonQuestionThinking = !!String(st.streamingAIText || '').trim()
    || !!(st.liveTraceEntries || []).length
    || !!(st.pendingApprovals || []).length
    || !!getRuntimePlanItems(st.runtimeProgressState).length;
  if (pendingQuestion && !hasNonQuestionThinking) return '';
  const thinkingOnly = !hasNonQuestionThinking;
  return `
    <div class="msg-shell ai" data-chat-row-key="live:${escHtml(sessionId)}">
      <div class="msg ai${thinkingOnly ? ' thinking-only' : ''}" id="${sessionId === window.activeChatSessionId ? 'thinking-msg' : `thinking-msg-${escHtml(sessionId)}`}">
        <div class="msg-bubble-stack">
          <div class="msg-body" data-live-stream-body="${escHtml(sessionId)}">
            <div data-live-stream-content data-visual-transparent>${renderSessionThinkingBodyHtml(sessionId)}</div>
          </div>
        </div>
      </div>
    </div>`;
}
