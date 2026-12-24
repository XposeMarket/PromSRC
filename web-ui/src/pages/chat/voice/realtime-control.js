// Realtime voice control phrases, wake gate, echo guard and interruptions.
import { normalizeDesktopVoiceMode } from '../../../voice/desktop-voice-state.js';
import { escHtml, showToast } from '../../../utils.js';
import { addProcessEntry, addSessionProcessEntry, requestGatewayMainChatAbort } from '../runtime.js';
import { getChatSessionById, persistSession } from '../session/session-store.js';
import { realtimeUsesHoldSpace, realtimeVoiceRepliesEnabled } from './settings.js';
import { applyStreamStateToWindow, currentAbortController, getSessionStreamState, syncActiveSessionRunState } from '../stream/stream-state.js';
import { appendVoiceInterruptionWorkflowSplit } from '../stream/steer.js';
import { waitForSessionIdle } from '../messages/message-actions.js';
import { renderChatMessages } from '../messages/timeline.js';
import { setUnifiedVoiceButtonState } from './dictation.js';
import { renderProcessLog } from '../stream/process-log.js';
import { renderProgressPanel } from '../progress-panel.js';
import { resizeChatInput } from '../composer/composer-input.js';
import {
  getRealtimeDictationComposerText, realtimeHoldSpaceActive, resetRealtimeDictationTranscript, setRealtimeDictationRecording,
} from './realtime-dictation.js';
import { getProviderInfo, voiceTtsProvider } from './provider-controls.js';
import {
  realtimeVoiceActiveResponseId, realtimeVoiceConnection, realtimeVoicePlaybackActive, realtimeVoiceResponseWaiters,
  setRealtimeVoiceActiveResponseId, setRealtimeVoiceConnection, setRealtimeVoicePlaybackActive, speakRealtimeNarration,
  speakWithRealtimeVoice,
} from './realtime-speech.js';
import { updateDesktopVoiceOrbTranscript } from './orb.js';
import { desktopVoiceSettings } from './room.js';
import { createStreamingTtsDispatcher, speakAssistantReply, speakWithBrowserVoice, streamVoiceAgentInput } from './speech-output.js';

export let realtimeAssistantSpeaking = false;
let realtimeAssistantSpeakingUntil = 0;
export let realtimeAssistantEchoText = '';
let realtimeAssistantSpokenText = '';
let realtimeAssistantEchoTimer = null;
let realtimeAssistantEchoSnippets = [];
let realtimeVoiceWorkerContextPacketCache = null;
let realtimeVoiceWorkerContextPacketFetchedAt = 0;
export let realtimeWakeGate = null;
let realtimeSessionWakePhrase = '';
export let realtimeVoicePendingInterruptContext = null;


export function extractRealtimeClientSecret(data) {
  return String(data?.client_secret?.value || data?.value || data?.client_secret || '').trim();
}

export function setRealtimeVoiceButtonState() {
  setUnifiedVoiceButtonState();
}

export function closeRealtimeVoiceConnection() {
  const connection = realtimeVoiceConnection;
  setRealtimeVoiceConnection(null);
  setRealtimeVoicePlaybackActive(false);
  setRealtimeVoiceActiveResponseId('');
  realtimeVoiceResponseWaiters.splice(0).forEach((resolve) => {
    try { resolve(); } catch {}
  });
  clearRealtimeAssistantSpeakingState();
  try { connection?.dc?.close?.(); } catch {}
  try { connection?.pc?.close?.(); } catch {}
  try { if (connection?.audio) connection.audio.srcObject = null; } catch {}
}

export function setRealtimeDictationRecordingState(active) {
  setRealtimeDictationRecording(!!active);
  const btn = document.getElementById('chat-voice-btn');
  if (!btn) return;
  btn.classList.toggle('recording', !!active && realtimeVoiceRepliesEnabled);
  setUnifiedVoiceButtonState();
}

export function normalizeRealtimeWakePhrase(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripRealtimeWakeCommandPunctuation(value) {
  return String(value || '').replace(/^[\s,.:;"'!?-]+|[\s,.:;"'!?-]+$/g, '').trim();
}

export function setRealtimeSessionWakePhrase(phrase, options = {}) {
  const clean = stripRealtimeWakeCommandPunctuation(String(phrase || '').replace(/\s+/g, ' ').trim());
  const normalized = normalizeRealtimeWakePhrase(clean);
  if (!normalized) return false;
  realtimeSessionWakePhrase = clean;
  if (options.toast !== false) {
    showToast('Wake phrase set', `"${clean}"`, 'success', 2200);
  }
  addProcessEntry?.('info', `Realtime voice: wake phrase set to "${clean}".`);
  return true;
}

export function resetRealtimeSessionWakePhrase(options = {}) {
  const hadPhrase = !!realtimeSessionWakePhrase;
  realtimeSessionWakePhrase = '';
  clearRealtimeWakeGate({ silent: true, clearInput: options.clearInput });
  if (hadPhrase && options.toast === true) {
    showToast('Wake phrase cleared', '', 'info', 1600);
  }
}

export function buildRealtimeWakeGateFromPhrase(phrase, source = '') {
  const clean = stripRealtimeWakeCommandPunctuation(String(phrase || '').replace(/\s+/g, ' ').trim());
  const normalizedPhrase = normalizeRealtimeWakePhrase(clean);
  if (!normalizedPhrase) return null;
  return {
    active: true,
    phrase: clean,
    normalizedPhrase,
    suppressTranscript: true,
    suppressSend: true,
    suppressVoice: true,
    workerPolicy: 'continue',
    source,
    createdAt: Date.now(),
  };
}

function parseRealtimeWakePhraseSettingCommand(value) {
  const source = String(value || '').replace(/\s+/g, ' ').trim();
  if (!source) return null;
  const patterns = [
    /\bset\s+(?:my\s+|the\s+)?wake\s+(?:phrase|word)\s+(?:to|as)\s+(.+)$/i,
    /\b(?:make|change)\s+(?:my\s+|the\s+)?wake\s+(?:phrase|word)\s+(?:to|as)\s+(.+)$/i,
    /\b(?:my\s+|the\s+)?wake\s+(?:phrase|word)\s+(?:is|should\s+be)\s+(.+)$/i,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    const phrase = stripRealtimeWakeCommandPunctuation(match?.[1] || '');
    if (phrase) return { kind: 'set_wake_phrase', phrase };
  }
  return null;
}

function isRealtimeQuietModeCommand(value) {
  const normalized = normalizeRealtimeWakePhrase(value);
  if (!normalized) return false;
  const command = normalized
    .replace(/^(?:(?:okay|ok|alright|all right|great|cool|perfect|thanks|thank you|now|please)\s+)+/g, '')
    .replace(/^prometheus\s+please\s+/g, 'prometheus ')
    .replace(/\s+(?:please|thanks|thank you)$/g, '')
    .trim();
  return [
    /^prometheus\s+quiet$/,
    /^quiet\s+prometheus$/,
    /^(?:be|go|stay|get|keep|become)\s+quiet\s+prometheus$/,
    /^prometheus\s+(?:be\s+quiet|go\s+quiet|quiet|sleep)$/,
    /^prometheus\s+stop\s+listening$/,
    /^(?:turn\s+on|enter|go\s+into|start)\s+quiet\s+mode$/,
    /^(?:prometheus\s+)?(?:now\s+)?be\s+quiet$/,
  ].some((pattern) => pattern.test(command));
}

function isRealtimeWakeUnlockCommand(value) {
  const normalized = normalizeRealtimeWakePhrase(value);
  if (!normalized) return false;
  return (
    /\bprometheus\s+(?:unlock|wake\s+up|listen\s+normally)\b/.test(normalized)
    || /\b(?:unlock|wake\s+up)\s+prometheus\b/.test(normalized)
    || /\b(?:turn|switch)\s+off\s+(?:the\s+)?wake\s+(?:phrase|word)\b/.test(normalized)
    || /\b(?:disable|clear|remove|reset)\s+(?:the\s+)?wake\s+(?:phrase|word)\b/.test(normalized)
  );
}

export function parseRealtimeWakeGateCommand(value) {
  const source = String(value || '').replace(/\s+/g, ' ').trim();
  if (!source) return null;
  const patterns = [
    /\b(?:do\s+not|don't|dont)\s+(?:respond|answer|reply|talk|speak)(?:\s+(?:to|about|at|for)\s+.*?|\s+again|\s+to\s+anything|\s+until|\s+unless)*?\s+(?:until|unless)\s+i\s+say\s+(.+)$/i,
    /\b(?:stay|be|remain)\s+(?:quiet|silent|muted)\s+(?:until|unless)\s+i\s+say\s+(.+)$/i,
    /\b(?:stop|pause|mute)\s+(?:talking|speaking|responding|replying|yourself)\s+(?:until|unless)\s+i\s+say\s+(.+)$/i,
    /\b(?:listen|keep\s+listening)\s+(?:silently\s+)?(?:until|unless)\s+i\s+say\s+(.+)$/i,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    const phrase = stripRealtimeWakeCommandPunctuation(match?.[1] || '');
    if (!phrase) continue;
    return {
      active: true,
      phrase,
      normalizedPhrase: normalizeRealtimeWakePhrase(phrase),
      suppressTranscript: true,
      suppressSend: true,
      suppressVoice: true,
      workerPolicy: /\b(?:cancel|abort|stop\s+the\s+task|stop\s+prometheus)\b/i.test(source)
        ? 'interrupt'
        : /\b(?:pause\s+prometheus|pause\s+the\s+worker|pause\s+the\s+task)\b/i.test(source)
          ? 'pause'
          : 'continue',
      createdAt: Date.now(),
    };
  }
  return null;
}

export function parseRealtimeControlCommand(value) {
  const normalized = normalizeRealtimeWakePhrase(value);
  if (!normalized) return null;
  if (isRealtimeWakeUnlockCommand(value)) {
    return { kind: 'unlock_voice' };
  }
  const wakePhraseCommand = parseRealtimeWakePhraseSettingCommand(value);
  if (wakePhraseCommand) return wakePhraseCommand;
  if (isRealtimeQuietModeCommand(value)) {
    return { kind: 'quiet_mode' };
  }
  if (/^(?:hey\s+)?(?:prometheus\s+)?(?:what\s+are\s+you\s+doing|what\s+is\s+going\s+on|what\s+s\s+going\s+on|what\s+are\s+you\s+working\s+on|status|status\s+update|any\s+progress|how\s+is\s+it\s+going|how\s+s\s+it\s+going)\??$/.test(normalized)) {
    return { kind: 'status' };
  }
  if (/^(?:hey\s+)?(?:prometheus\s+)?(?:stop|cancel|abort|stop\s+that|cancel\s+that|abort\s+that|stop\s+the\s+task|cancel\s+the\s+task)$/.test(normalized)) {
    return { kind: 'interrupt' };
  }
  if (/^(?:hey\s+)?(?:prometheus\s+)?(?:stop\s+talking|stop\s+speaking|be\s+quiet|mute\s+yourself|wait|hold\s+on|pause|one\s+sec|one\s+second)$/.test(normalized)) {
    return { kind: 'mute_voice' };
  }
  return null;
}

function getRealtimePrometheusStatusText() {
  const sid = String(window.activeChatSessionId || '').trim();
  const thinking = !!window._sessionThinking?.[sid] || !!window.isThinking;
  const entries = Array.isArray(window.processLogEntries) ? window.processLogEntries : [];
  const meaningful = entries
    .filter((entry) => entry && !['user', 'final'].includes(String(entry.type || '').toLowerCase()))
    .slice(-5)
    .map((entry) => String(entry.content || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (thinking && meaningful.length) {
    return `Prometheus is still working. Latest progress: ${meaningful.slice(-3).join(' Then ')}`;
  }
  if (thinking) return 'Prometheus is still working, but there is no detailed progress note yet.';
  if (meaningful.length) return `No active Prometheus worker right now. The latest note was: ${meaningful[meaningful.length - 1]}`;
  return 'No active Prometheus worker right now.';
}

function interruptActivePrometheusWorkerFromVoice() {
  const sid = String(window.activeChatSessionId || '').trim();
  const thinking = !!window._sessionThinking?.[sid] || !!window.isThinking;
  if (!thinking) return false;
  try { window.stopGeneration?.(); } catch {}
  const ctrl = window._sessionAbortControllers?.[sid] || currentAbortController;
  try { if (ctrl && !ctrl.signal?.aborted) ctrl.abort(); } catch {}
  requestGatewayMainChatAbort(sid, 'desktop_realtime_voice_interrupt').catch(() => {});
  addProcessEntry?.('warn', 'Realtime voice: worker interrupted by voice command.');
  return true;
}

export function handleRealtimeControlCommand(command) {
  if (!command?.kind) return false;
  if (command.kind === 'unlock_voice') {
    resetRealtimeSessionWakePhrase({ clearInput: true, toast: true });
    const text = 'Unlocked. Listening normally.';
    speakAssistantReply(text).catch(() => {});
    return true;
  }
  if (command.kind === 'set_wake_phrase') {
    const ok = setRealtimeSessionWakePhrase(command.phrase);
    if (!ok) {
      const text = 'I did not catch the wake phrase. Say something like, set my wake phrase to hey Prometheus.';
      speakAssistantReply(text).catch(() => {});
    }
    return true;
  }
  if (command.kind === 'quiet_mode') {
    if (!realtimeSessionWakePhrase) {
      const text = 'Set a wake phrase first, so you do not get stuck in quiet mode.';
      showToast('Wake phrase needed', 'Say “set my wake phrase to ...” first.', 'info', 2600);
      speakAssistantReply(text).catch(() => {});
      return true;
    }
    const gate = buildRealtimeWakeGateFromPhrase(realtimeSessionWakePhrase, 'quiet_mode_command');
    if (gate) {
      activateRealtimeWakeGate(gate);
      return true;
    }
    return false;
  }
  if (command.kind === 'status') {
    const text = getRealtimePrometheusStatusText();
    addProcessEntry?.('info', `Realtime voice status: ${text}`);
    speakAssistantReply(text).catch((err) => showToast('Realtime status voice failed', String(err?.message || err), 'error'));
    return true;
  }
  if (command.kind === 'interrupt') {
    stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'voice_command_interrupt' });
    const stopped = interruptActivePrometheusWorkerFromVoice();
    const text = stopped ? 'Stopped the active Prometheus worker.' : 'There is no active Prometheus worker to stop.';
    showToast('Realtime interrupt', text, stopped ? 'success' : 'info', 1800);
    speakAssistantReply(text).catch(() => {});
    return true;
  }
  if (command.kind === 'mute_voice') {
    stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'voice_command_mute' });
    showToast('Realtime voice muted', '', 'info', 1400);
    return true;
  }
  return false;
}

export function getRealtimeWakeGate() {
  return realtimeWakeGate?.active ? realtimeWakeGate : null;
}

export function renderRealtimeWakeGateState() {
  const status = document.getElementById('realtime-wake-gate-status');
  const btn = document.getElementById('chat-voice-btn');
  const gate = getRealtimeWakeGate();
  if (btn) {
    btn.classList.toggle('silent', !!gate);
    if (gate) {
      btn.title = `Silent until "${gate.phrase}"`;
      btn.setAttribute('aria-label', btn.title);
    } else {
      setRealtimeVoiceButtonState();
    }
  }
  if (!status) return;
  if (!gate || !realtimeVoiceRepliesEnabled) {
    status.hidden = true;
    status.classList.remove('visible');
    status.innerHTML = '';
    return;
  }
  status.hidden = false;
  status.classList.add('visible');
  status.innerHTML = `<span class="realtime-wake-gate-pill" title="Prometheus is listening silently for this wake phrase">Silent until &quot;${escHtml(gate.phrase)}&quot;</span><button type="button" class="realtime-wake-gate-btn" onclick="clearRealtimeWakeGate()">Wake</button>`;
}

function normalizeRealtimeEchoText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanupRealtimeAssistantEchoSnippets(now = Date.now()) {
  realtimeAssistantEchoSnippets = realtimeAssistantEchoSnippets.filter((item) => item && item.expiresAt > now);
}

function getRealtimeAssistantEchoSources() {
  cleanupRealtimeAssistantEchoSnippets();
  return [realtimeAssistantEchoText, ...realtimeAssistantEchoSnippets.map((item) => item.text)].filter(Boolean);
}

export function hasRealtimeAssistantEchoMemory() {
  return getRealtimeAssistantEchoSources().length > 0;
}

export function clearRealtimeAssistantSpeakingState(options = {}) {
  if (realtimeAssistantEchoTimer) clearTimeout(realtimeAssistantEchoTimer);
  realtimeAssistantEchoTimer = null;
  realtimeAssistantSpeaking = false;
  realtimeAssistantSpeakingUntil = 0;
  if (options.keepEcho !== true) {
    realtimeAssistantEchoText = '';
    realtimeAssistantSpokenText = '';
  }
}

export function beginRealtimeAssistantSpeakingEchoGuard(text) {
  const normalized = normalizeRealtimeEchoText(text);
  realtimeAssistantSpeaking = true;
  realtimeAssistantSpeakingUntil = Date.now() + 2500;
  realtimeAssistantEchoText = normalized;
  realtimeAssistantSpokenText = String(text || '').replace(/\s+/g, ' ').trim();
  updateDesktopVoiceOrbTranscript(realtimeAssistantSpokenText, '');
  if (normalized) {
    cleanupRealtimeAssistantEchoSnippets();
    realtimeAssistantEchoSnippets.push({
      text: normalized,
      expiresAt: Date.now() + 90000,
    });
    if (realtimeAssistantEchoSnippets.length > 8) realtimeAssistantEchoSnippets = realtimeAssistantEchoSnippets.slice(-8);
  }
  if (realtimeAssistantEchoTimer) clearTimeout(realtimeAssistantEchoTimer);
  realtimeAssistantEchoTimer = null;
}

export function finishRealtimeAssistantSpeakingEchoGuard(cooldownMs = 1000) {
  if (realtimeAssistantEchoTimer) clearTimeout(realtimeAssistantEchoTimer);
  realtimeAssistantSpeaking = false;
  updateDesktopVoiceOrbTranscript(getRealtimeDictationComposerText?.() || '', realtimeVoiceRepliesEnabled ? 'Listening…' : '');
  realtimeAssistantSpeakingUntil = Date.now() + Math.max(0, Number(cooldownMs) || 0);
  realtimeAssistantEchoTimer = setTimeout(() => {
    realtimeAssistantEchoTimer = null;
    if (Date.now() >= realtimeAssistantSpeakingUntil) {
      realtimeAssistantSpeakingUntil = 0;
      realtimeAssistantEchoText = '';
    }
  }, Math.max(0, Number(cooldownMs) || 0) + 80);
}

function isRealtimeAssistantSpeechGuardActive() {
  return !!(realtimeAssistantSpeaking || realtimeVoicePlaybackActive || realtimeVoiceActiveResponseId || Date.now() < realtimeAssistantSpeakingUntil);
}

export function shouldSuppressRealtimeAssistantEchoInput() {
  if (!isRealtimeAssistantSpeechGuardActive()) return false;
  return !(realtimeUsesHoldSpace() && realtimeHoldSpaceActive);
}

export function isRealtimeAssistantEchoTranscript(transcript) {
  const normalized = normalizeRealtimeEchoText(transcript);
  if (normalized.length < 4) return false;
  const sources = getRealtimeAssistantEchoSources();
  if (!sources.length) return false;
  const transcriptWords = normalized.split(' ').filter(Boolean);
  if (!transcriptWords.length) return false;
  for (const source of sources) {
    if (normalized.length >= 4 && source.includes(normalized)) return true;
    if (transcriptWords.length < 2) continue;
    const sourceWords = new Set(source.split(' ').filter(Boolean));
    const common = transcriptWords.filter((word) => sourceWords.has(word)).length;
    const ratio = common / transcriptWords.length;
    if (transcriptWords.length <= 3 && ratio >= 0.8) return true;
    if (transcriptWords.length > 3 && ratio >= 0.55) return true;
  }
  return false;
}

export function isRealtimeBargeInTranscript(transcript) {
  const normalized = normalizeRealtimeWakePhrase(transcript);
  if (!normalized) return false;
  if (parseRealtimeControlCommand(transcript)) return true;
  if (parseRealtimeWakeGateCommand(transcript)) return true;
  const words = normalized.split(' ').filter(Boolean);
  return words.length <= 8 && /^(?:hey\s+)?prometheus\s+(?:stop|wait|pause|hold|cancel|status|quiet|mute)\b/.test(normalized);
}

function captureRealtimeVoicePlaybackInterrupt(reason = 'barge_in') {
  const active = !!(realtimeVoicePlaybackActive || realtimeAssistantSpeaking || realtimeVoiceActiveResponseId);
  if (!active) return false;
  realtimeVoicePendingInterruptContext = {
    at: Date.now(),
    reason,
    responsePreview: String(realtimeAssistantSpokenText || realtimeAssistantEchoText || '').replace(/\s+/g, ' ').trim().slice(0, 1200),
  };
  try { addProcessEntry?.('warn', 'Realtime voice: spoken response interrupted by user.'); } catch {}
  return true;
}

function consumeRealtimeVoicePlaybackInterruptContext() {
  const ctx = realtimeVoicePendingInterruptContext;
  if (!ctx) return '';
  if (Date.now() - Number(ctx.at || 0) > 120000) {
    realtimeVoicePendingInterruptContext = null;
    return '';
  }
  realtimeVoicePendingInterruptContext = null;
  return [
    '[VOICE INTERRUPTION CONTEXT]',
    'The user interrupted Prometheus while it was speaking via web realtime voice/dictation.',
    'Treat the next user message as a barge-in/follow-up to the interrupted spoken response, not an unrelated new request.',
    'Acknowledge that you were interrupted only if it helps the response; do not over-apologize.',
    ctx.responsePreview ? `Interrupted spoken response preview:\n${ctx.responsePreview}` : '',
  ].filter(Boolean).join('\n');
}

export async function finalizeRealtimeVoicePlaybackInterruptContext(userInterruptionTranscript = '') {
  const ctx = realtimeVoicePendingInterruptContext;
  if (!ctx) return '';
  if (Date.now() - Number(ctx.at || 0) > 180000) {
    realtimeVoicePendingInterruptContext = null;
    return '';
  }
  realtimeVoicePendingInterruptContext = null;
  const fallback = [
    '[VOICE INTERRUPTION EVENT]',
    `Reason: ${ctx.reason || 'barge_in'}`,
    'Original user request: current desktop realtime chat turn',
    `Spoken segment at interruption: ${ctx.responsePreview || '(unknown)'}`,
    `User interruption: ${String(userInterruptionTranscript || '').trim() || '(none)'}`,
    'Interpretation: unknown',
    'Runtime instruction: Treat this as a live voice interruption/follow-up. Do not abort unless the user explicitly cancelled.',
    '[/VOICE INTERRUPTION EVENT]',
  ].join('\n');
  try {
    const response = await fetch('/api/voice-agent/input', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: window.activeChatSessionId || 'default',
        reason: ctx.reason || 'barge_in',
        currentSpokenSegment: ctx.responsePreview || '',
        assistantTextSoFar: ctx.responsePreview || '',
        transcript: userInterruptionTranscript,
        userInterruptionTranscript,
        voiceMode: 'desktop_realtime',
        source: 'desktop_realtime_voice_agent',
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) return fallback;
    return String(data?.injectedContextText || '').trim() || fallback;
  } catch {
    return fallback;
  }
}

export async function handleRealtimeVoiceInterruptionOnly(userInterruptionTranscript = '') {
  const ctx = realtimeVoicePendingInterruptContext;
  if (!ctx) return false;
  const sessionId = String(window.activeChatSessionId || 'default').trim() || 'default';
  const requestBody = {
    sessionId,
    reason: ctx.reason || 'barge_in',
    currentSpokenSegment: ctx.responsePreview || '',
    assistantTextSoFar: ctx.responsePreview || '',
    transcript: userInterruptionTranscript,
    userInterruptionTranscript,
    voiceMode: 'desktop_realtime',
    source: 'desktop_realtime_voice_agent',
    deviceTime: desktopVoiceDeviceTimeContext(),
  };
  let data = null;
  let streamingDispatcher = createDesktopVoiceAgentStreamingDispatcher();
  try {
    try {
      data = await streamVoiceAgentInput(requestBody, (chunk) => {
        try { streamingDispatcher?.enqueue?.(chunk); } catch {}
      });
    } catch (streamErr) {
      console.warn('[voice-agent] interruption streaming failed, falling back to JSON:', streamErr);
      streamingDispatcher = null;
      const response = await fetch('/api/voice-agent/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      data = await response.json().catch(() => ({}));
    }
  } catch (err) {
    addProcessEntry?.('error', `Realtime voice interruption failed: ${String(err?.message || err)}`);
    return false;
  } finally {
    realtimeVoicePendingInterruptContext = null;
  }
  if (!data?.success && !data?.ok) return false;
  const intent = String(data?.classification?.intent || 'unknown');
  addProcessEntry?.('warn', `Voice interruption: ${intent}${userInterruptionTranscript ? ` - ${userInterruptionTranscript}` : ''}`, {
    actor: 'Voice Interruption',
    eventId: data.eventId,
  });
  const splitAddedAbortMessage = appendVoiceInterruptionWorkflowSplit(sessionId, userInterruptionTranscript, data);
  if (data?.classification?.shouldAbortOriginalRun) {
    const ctrl = window._sessionAbortControllers?.[sessionId] || currentAbortController;
    try { if (ctrl && !ctrl.signal?.aborted) ctrl.abort(); } catch {}
    await requestGatewayMainChatAbort(sessionId, 'desktop_realtime_voice_interruption_event');
    addProcessEntry?.('warn', 'Voice interruption requested worker abort. Process log preserved.', { actor: 'Voice Interruption' });
    await waitForSessionIdle(sessionId, 2400);
    const sess = getChatSessionById(sessionId);
    const st = getSessionStreamState(sessionId);
    if (sess) {
      if (!Array.isArray(sess.history)) sess.history = [];
      if (!Array.isArray(sess.processLog)) sess.processLog = [];
      const last = sess.history[sess.history.length - 1];
      const alreadyStopped = last && (last.role === 'ai' || last.role === 'assistant') && /^\[Stopped by user\]/i.test(String(last.content || ''));
      if (!alreadyStopped && !splitAddedAbortMessage) {
        const startIndex = Number.isFinite(Number(st?.currentTurnStartIndex)) ? Number(st.currentTurnStartIndex) : 0;
        const turnEntries = sess.processLog.slice(Math.max(0, startIndex));
        const streamedText = String(st?.streamingAIText || '').trim();
        const content = streamedText
          ? `[Stopped by user]\n\n${streamedText}`
          : `[Stopped by user]\n\nVoice interruption stopped the active Prometheus worker. Process log preserved.`;
        sess.history.push({
          role: 'ai',
          content,
          timestamp: Date.now(),
          mode: window.useAgentMode ? 'agentic' : 'chat',
          processEntries: turnEntries,
        });
        if (window.activeChatSessionId === sessionId) {
          window.chatHistory = sess.history;
          renderChatMessages();
        }
        persistSession(sessionId);
      }
    }
    delete window._sessionThinking[sessionId];
    delete window._sessionAbortControllers[sessionId];
    if (st) {
      st.streamingAIText = '';
      st.streamingThinkingText = '';
      st.liveTraceEntries = [];
      st.currentPreflightStatus = '';
    }
    if (window.activeChatSessionId === sessionId) {
      syncActiveSessionRunState();
      applyStreamStateToWindow(sessionId);
      if (typeof window.setButtonState === 'function') window.setButtonState(false);
      renderProgressPanel();
      renderChatMessages();
    }
  }
  const reply = String(data?.voiceReply || '').trim();
  const alreadySpoken = !!data?.streamedSpeech && !!streamingDispatcher;
  if (reply && !alreadySpoken) speakRealtimeNarration(reply, { force: true, minGapMs: 0 });
  renderProcessLog?.();
  return true;
}

export async function submitDesktopVoiceAsLiveSteer(transcript = '', options = {}) {
  const text = String(transcript || '').trim();
  if (!text) return false;
  const sessionId = String(window.activeChatSessionId || 'default').trim() || 'default';
  const ctx = realtimeVoicePendingInterruptContext;
  realtimeVoicePendingInterruptContext = null;
  const requestBody = {
    sessionId,
    reason: ctx?.reason || 'voice_steer',
    currentSpokenSegment: ctx?.responsePreview || '',
    assistantTextSoFar: ctx?.responsePreview || '',
    transcript: text,
    userInterruptionTranscript: text,
    voiceMode: 'desktop_realtime',
    source: String(options.source || 'desktop_realtime_voice_steer'),
    deviceTime: desktopVoiceDeviceTimeContext(),
  };
  let data = null;
  let streamingDispatcher = createDesktopVoiceAgentStreamingDispatcher();
  try {
    try {
      data = await streamVoiceAgentInput(requestBody, (chunk) => {
        try { streamingDispatcher?.enqueue?.(chunk); } catch {}
      });
    } catch (streamErr) {
      console.warn('[voice-agent] steer streaming failed, falling back to JSON:', streamErr);
      streamingDispatcher = null;
      const response = await fetch('/api/voice-agent/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      data = await response.json().catch(() => ({}));
      if (!response.ok || (!data?.success && !data?.ok)) return false;
    }
    if (!data?.success && !data?.ok) return false;
  } catch (err) {
    addProcessEntry?.('error', `Realtime voice steer failed: ${String(err?.message || err)}`);
    return false;
  }
  const intent = String(data?.classification?.intent || 'unknown');
  addProcessEntry?.('warn', `Voice steer: ${intent}${text ? ` - ${text}` : ''}`, {
    actor: 'Voice Steer',
    eventId: data.eventId,
    runtimeId: data.runtimeId,
  });
  appendVoiceInterruptionWorkflowSplit(sessionId, text, data);
  if (data?.classification?.shouldAbortOriginalRun || data?.action === 'interrupt_worker') {
    const ctrl = window._sessionAbortControllers?.[sessionId] || currentAbortController;
    try { if (ctrl && !ctrl.signal?.aborted) ctrl.abort(); } catch {}
    await requestGatewayMainChatAbort(sessionId, 'desktop_realtime_voice_steer');
    await waitForSessionIdle(sessionId, 1800);
    const st = getSessionStreamState(sessionId);
    delete window._sessionThinking[sessionId];
    delete window._sessionAbortControllers[sessionId];
    if (st) {
      st.streamingAIText = '';
      st.streamingThinkingText = '';
      st.liveTraceEntries = [];
      st.currentPreflightStatus = '';
    }
    if (window.activeChatSessionId === sessionId) {
      syncActiveSessionRunState();
      applyStreamStateToWindow(sessionId);
      if (typeof window.setButtonState === 'function') window.setButtonState(false);
      renderProgressPanel();
      renderChatMessages();
    }
  }
  const reply = String(data?.voiceReply || '').trim();
  const alreadySpoken = !!data?.streamedSpeech && !!streamingDispatcher;
  if (reply && !alreadySpoken) speakRealtimeNarration(reply, { force: true, minGapMs: 0 });
  renderProcessLog?.();
  return true;
}

// Returns a streaming TTS dispatcher matched to the user's desktop voice
// settings, or null if the current setup can't stream sentence-by-sentence
// (browser TTS / openai_realtime — those have their own pipelines).
function createDesktopVoiceAgentStreamingDispatcher() {
  if (realtimeVoiceRepliesEnabled) {
    return {
      enqueue(text) {
        const t = String(text || '').trim();
        if (!t) return;
        speakRealtimeNarration(t, { force: true, minGapMs: 0 });
      },
      wait() { return Promise.resolve(); },
    };
  }
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  const provider = mode === 'xai'
    ? 'xai'
    : (voiceTtsProvider || desktopVoiceSettings.ttsProvider || 'browser');
  if (provider === 'browser') {
    return {
      enqueue(text) {
        const t = String(text || '').trim();
        if (!t) return;
        try { speakWithBrowserVoice(t); } catch {}
      },
      wait() { return Promise.resolve(); },
    };
  }
  if (provider === 'openai_realtime') {
    return {
      enqueue(text) {
        const t = String(text || '').trim();
        if (!t) return;
        speakWithRealtimeVoice(t).catch(() => {});
      },
      wait() { return Promise.resolve(); },
    };
  }
  const selected = getProviderInfo('tts', provider);
  if (selected && !selected.configured) return null;
  return createStreamingTtsDispatcher(provider);
}

async function speakDesktopVoiceAgentReply(text) {
  const reply = String(text || '').trim();
  if (!reply) return;
  if (realtimeVoiceRepliesEnabled) {
    speakRealtimeNarration(reply, { force: true, minGapMs: 0 });
    return;
  }
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  const provider = mode === 'xai'
    ? 'xai'
    : (voiceTtsProvider || desktopVoiceSettings.ttsProvider || 'browser');
  try {
    if (provider === 'browser') {
      speakWithBrowserVoice(reply);
      return;
    }
    if (provider === 'openai_realtime') {
      await speakWithRealtimeVoice(reply);
      return;
    }
    const selected = getProviderInfo('tts', provider);
    if (selected && !selected.configured) throw new Error(`${selected.label} needs its API key on the gateway.`);
    await speakWithServerTts(reply, provider);
  } catch (err) {
    console.warn('[voice-agent] desktop ack TTS failed, falling back to browser speech:', err);
    speakWithBrowserVoice(reply);
  }
}

export function logDesktopVoiceLatency(sessionId, stage, startedAt, extra = {}) {
  const sid = String(sessionId || window.activeChatSessionId || 'default').trim() || 'default';
  const elapsedMs = Math.max(0, Math.round(Date.now() - Number(startedAt || Date.now())));
  const detail = extra && typeof extra === 'object' ? extra : {};
  addSessionProcessEntry(sid, 'info', `Voice latency: ${stage} ${elapsedMs}ms.`, {
    actor: 'Voice Latency',
    stage,
    elapsedMs,
    ...detail,
  });
}

export function desktopVoiceDeviceTimeContext() {
  const now = new Date();
  const timezone = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; }
  })();
  const format = (options) => {
    try { return now.toLocaleString('en-US', options); } catch { return ''; }
  };
  return {
    source: 'device',
    capturedAt: Date.now(),
    localIso: now.toISOString(),
    timezone,
    utcOffsetMinutes: -now.getTimezoneOffset(),
    dateLabel: format({ weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
    timeLabel: format({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }),
  };
}

function getCachedRealtimeVoiceWorkerContextPacket(sessionId) {
  const sid = String(sessionId || 'default').trim() || 'default';
  const packet = realtimeVoiceWorkerContextPacketCache;
  const ageMs = Date.now() - Number(realtimeVoiceWorkerContextPacketFetchedAt || 0);
  if (!packet || String(packet.sessionId || '') !== sid || !Number.isFinite(ageMs) || ageMs < 0 || ageMs > 10_000) return null;
  return packet;
}

export async function prefetchRealtimeVoiceWorkerContextPacket(sessionId, options = {}) {
  const sid = String(sessionId || 'default').trim() || 'default';
  try {
    const response = await fetch('/api/voice-agent/realtime-context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        source: String(options.source || 'desktop_voice_context_prefetch'),
        voiceMode: realtimeVoiceRepliesEnabled ? 'desktop_realtime' : `desktop_${normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode)}`,
        originalUserPrompt: String(options.originalUserPrompt || ''),
        deviceTime: desktopVoiceDeviceTimeContext(),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || (!data?.success && !data?.ok) || !data?.contextPacket) return null;
    realtimeVoiceWorkerContextPacketCache = data.contextPacket;
    realtimeVoiceWorkerContextPacketFetchedAt = Date.now();
    return realtimeVoiceWorkerContextPacketCache;
  } catch (err) {
    console.warn('[voice-agent] context packet prefetch failed:', err);
    return null;
  }
}

export async function prepareDesktopVoiceAgentHandoff(sessionId, transcript = '', options = {}) {
  const sid = String(sessionId || 'default').trim() || 'default';
  const text = String(transcript || '').trim();
  if (!text) return { shouldContinueToWorker: true, result: null, callerContext: '' };
  try {
    const handoffStartedAt = Date.now();
    addSessionProcessEntry(sid, 'info', 'Voice Agent: preparing contextual acknowledgement.', { actor: 'Voice Agent' });
    const contextPacket = getCachedRealtimeVoiceWorkerContextPacket(sid);
    const requestBody = {
      sessionId: sid,
      transcript: text,
      userInterruptionTranscript: text,
      source: String(options.source || 'desktop_voice_handoff'),
      voiceMode: realtimeVoiceRepliesEnabled ? 'desktop_realtime' : `desktop_${normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode)}`,
      deviceTime: desktopVoiceDeviceTimeContext(),
      ...(contextPacket ? { contextPacket } : {}),
    };
    // Try streaming first — fires TTS chunk-by-chunk as the model generates,
    // so the user hears the first word ~200-400ms after the model starts.
    let result = null;
    let streamingDispatcher = createDesktopVoiceAgentStreamingDispatcher();
    let firstChunkLogged = false;
    try {
      result = await streamVoiceAgentInput(requestBody, (chunk) => {
        if (!firstChunkLogged) {
          firstChunkLogged = true;
          logDesktopVoiceLatency(sid, 'first speech chunk', handoffStartedAt, { nonBlocking: true });
        }
        try { streamingDispatcher?.enqueue?.(chunk); } catch {}
      });
    } catch (err) {
      console.warn('[voice-agent] streaming failed, falling back to JSON:', err);
      streamingDispatcher = null;
      const response = await fetch('/api/voice-agent/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      result = await response.json().catch(() => ({}));
      if (!response.ok || (!result?.success && !result?.ok)) {
        throw new Error(result?.error || `Voice Agent failed (${response.status})`);
      }
    }
    logDesktopVoiceLatency(sid, 'voice-agent endpoint', handoffStartedAt, {
      action: result?.action || '',
      timings: result?.timings || null,
    });
    const reply = String(result?.voiceReply || '').trim();
    const alreadySpoken = !!(result?.streamedSpeech) && !!streamingDispatcher;
    if (result?.action === 'handoff_new_work') {
      if (reply && !alreadySpoken) {
        logDesktopVoiceLatency(sid, 'ack TTS started', handoffStartedAt, { nonBlocking: true });
        speakDesktopVoiceAgentReply(reply)
          .then(() => logDesktopVoiceLatency(sid, 'ack TTS dispatched', handoffStartedAt, { nonBlocking: true }))
          .catch((err) => addSessionProcessEntry(sid, 'warn', `Voice acknowledgement failed: ${String(err?.message || err)}`, { actor: 'Voice Latency' }));
      } else if (alreadySpoken) {
        // Let chunks finish playing in the background.
        streamingDispatcher.wait().then(() => logDesktopVoiceLatency(sid, 'streamed TTS finished', handoffStartedAt, { nonBlocking: true }));
      }
      logDesktopVoiceLatency(sid, 'worker handoff released', handoffStartedAt);
      return {
        shouldContinueToWorker: true,
        result,
        callerContext: String(result?.injectedContextText || '').trim(),
      };
    }
    if (reply && !alreadySpoken) {
      logDesktopVoiceLatency(sid, 'ack TTS started', handoffStartedAt, { nonBlocking: false });
      await speakDesktopVoiceAgentReply(reply);
      logDesktopVoiceLatency(sid, 'ack TTS completed', handoffStartedAt, { nonBlocking: false });
    } else if (alreadySpoken) {
      await streamingDispatcher.wait();
      logDesktopVoiceLatency(sid, 'streamed TTS completed', handoffStartedAt, { nonBlocking: false });
    }
    if (result?.steerApplied === true || result?.action === 'steer_worker') {
      appendVoiceInterruptionWorkflowSplit(sid, text, result);
      return { shouldContinueToWorker: false, result, callerContext: '' };
    }
    if (result?.action === 'interrupt_worker') {
      await requestGatewayMainChatAbort(sid, 'desktop_voice_agent_handoff');
      return { shouldContinueToWorker: false, result, callerContext: '' };
    }
    return { shouldContinueToWorker: false, result, callerContext: '' };
  } catch (err) {
    addSessionProcessEntry(sid, 'error', `Voice Agent handoff failed: ${String(err?.message || err)}`, { actor: 'Voice Agent' });
    return { shouldContinueToWorker: true, result: null, callerContext: '' };
  }
}

export function stopRealtimeVoicePlayback(options = {}) {
  if (options.recordInterrupt === true) captureRealtimeVoicePlaybackInterrupt(options.reason || 'barge_in');
  try { window.speechSynthesis?.cancel?.(); } catch {}
  const audio = document.getElementById('realtime-voice-audio');
  try {
    audio?.pause?.();
    if (audio) audio.currentTime = 0;
  } catch {}
  const dc = realtimeVoiceConnection?.dc;
  if ((realtimeVoicePlaybackActive || realtimeVoiceActiveResponseId) && dc?.readyState === 'open') {
    try { dc.send(JSON.stringify({ type: 'response.cancel' })); } catch {}
    try { dc.send(JSON.stringify({ type: 'output_audio_buffer.clear' })); } catch {}
  }
  setRealtimeVoicePlaybackActive(false);
  setRealtimeVoiceActiveResponseId('');
  finishRealtimeAssistantSpeakingEchoGuard(400);
}

export function activateRealtimeWakeGate(gate, options = {}) {
  if (!gate?.normalizedPhrase) return false;
  realtimeWakeGate = gate;
  stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'wake_gate' });
  if (gate.workerPolicy === 'interrupt' && window._sessionThinking?.[window.activeChatSessionId]) {
    try { window.stopGeneration?.(); } catch {}
    addProcessEntry?.('warn', 'Realtime voice: worker interrupted before entering silent wake gate.');
  } else if (gate.workerPolicy === 'pause') {
    addProcessEntry?.('info', 'Realtime voice: pause requested; voice is silent, worker pause bridge is not active yet.');
  }
  const input = document.getElementById('chat-input');
  if (input) {
    input.value = '';
    resizeChatInput(input);
  }
  resetRealtimeDictationTranscript();
  renderRealtimeWakeGateState();
  if (options.toast !== false) {
    showToast('Realtime silent', `Listening for "${gate.phrase}".`, 'info', 2600);
  }
  addProcessEntry?.('info', `Realtime voice: silent until "${gate.phrase}".`);
  return true;
}

export function clearRealtimeWakeGate(options = {}) {
  const gate = getRealtimeWakeGate();
  realtimeWakeGate = null;
  const input = document.getElementById('chat-input');
  if (input && options.clearInput !== false) {
    input.value = '';
    resizeChatInput(input);
  }
  resetRealtimeDictationTranscript();
  renderRealtimeWakeGateState();
  if (gate && options.silent !== true) {
    showToast('Realtime awake', 'Prometheus is listening normally again.', 'success', 1800);
    addProcessEntry?.('info', `Realtime voice: woke from "${gate.phrase}".`);
  }
  return gate;
}

export function splitRealtimeWakePhraseRemainder(transcript, gate) {
  const source = String(transcript || '').trim();
  const normalizedSource = normalizeRealtimeWakePhrase(source);
  const normalizedPhrase = normalizeRealtimeWakePhrase(gate?.phrase);
  if (!source || !normalizedPhrase || !normalizedSource.includes(normalizedPhrase)) {
    return { woke: false, remainder: '' };
  }
  const phraseWords = normalizedPhrase.split(/\s+/).filter(Boolean);
  const sourceWords = source.split(/\s+/).filter(Boolean);
  if (!phraseWords.length) return { woke: false, remainder: '' };
  for (let i = 0; i <= sourceWords.length - phraseWords.length; i += 1) {
    const candidate = normalizeRealtimeWakePhrase(sourceWords.slice(i, i + phraseWords.length).join(' '));
    if (candidate === normalizedPhrase) {
      return {
        woke: true,
        remainder: stripRealtimeWakeCommandPunctuation(sourceWords.slice(i + phraseWords.length).join(' ')),
      };
    }
  }
  return { woke: true, remainder: '' };
}

export function handleVoiceWakeGateTranscript(transcript, options = {}) {
  const rawTranscript = String(transcript || '').replace(/\s+/g, ' ').trim();
  if (!rawTranscript) return { handled: true, text: '' };
  if (isRealtimeWakeUnlockCommand(rawTranscript)) {
    handleRealtimeControlCommand({ kind: 'unlock_voice' });
    return { handled: true, text: '' };
  }
  const gate = getRealtimeWakeGate();
  if (gate) {
    const wake = splitRealtimeWakePhraseRemainder(rawTranscript, gate);
    if (!wake.woke) return { handled: true, text: '' };
    clearRealtimeWakeGate();
    const remainder = String(wake.remainder || '').trim();
    if (!remainder) return { handled: true, text: '' };
    const control = parseRealtimeControlCommand(remainder);
    if (control && handleRealtimeControlCommand(control)) return { handled: true, text: '' };
    const nextWakeCommand = parseRealtimeWakeGateCommand(remainder);
    if (nextWakeCommand) {
      if (nextWakeCommand.phrase) setRealtimeSessionWakePhrase(nextWakeCommand.phrase, { toast: false });
      activateRealtimeWakeGate(nextWakeCommand);
      return { handled: true, text: '' };
    }
    return { handled: false, text: remainder };
  }

  const control = parseRealtimeControlCommand(rawTranscript);
  if (control && handleRealtimeControlCommand(control)) return { handled: true, text: '' };

  const wakeCommand = parseRealtimeWakeGateCommand(rawTranscript);
  if (wakeCommand) {
    if (wakeCommand.phrase) setRealtimeSessionWakePhrase(wakeCommand.phrase, { toast: false });
    activateRealtimeWakeGate(wakeCommand);
    return { handled: true, text: '' };
  }

  return { handled: false, text: rawTranscript };
}
window.clearRealtimeWakeGate = clearRealtimeWakeGate;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setRealtimeAssistantSpeaking(value) { return (realtimeAssistantSpeaking = value); }
export function assignRealtimeSessionWakePhrase(value) { return (realtimeSessionWakePhrase = value); }
export function setRealtimeWakeGate(value) { return (realtimeWakeGate = value); }
