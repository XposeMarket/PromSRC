// Voice room participants and target.
import {
  getStoredVoiceSetting, DESKTOP_VOICE_SETTINGS_KEY, normalizeDesktopVoiceMode, loadDesktopVoiceSettings,
  desktopVoiceParticipantLabel, normalizeDesktopVoiceParticipant, normalizeDesktopVoiceRoomState,
} from '../../../voice/desktop-voice-state.js';
import { escHtml } from '../../../utils.js';
import { newChatSession, refreshVisibleChannelsList, syncActiveChat } from '../session/session-switch.js';
import { createEmptyChatSession, getChatSessionById, setAgentSessionId } from '../session/session-store.js';
import {
  loadDesktopVoiceRegistry, realtimeUsesHoldSpace, realtimeVoiceModeEpoch, realtimeVoiceRepliesEnabled, realtimeVoiceStarting,
  setRealtimeVoiceControlsVisible, setRealtimeVoiceModeEpoch, setRealtimeVoiceRepliesEnabled, setRealtimeVoiceStarting,
  setRegularVoiceControlsVisible,
} from './settings.js';
import { _loadSessionFromServer } from '../session/session-loading.js';
import { saveChatSessions } from '../session/session-storage.js';
import { desktopVoiceOrbDock, showDesktopVoiceStatus } from './orb.js';
import { setRealtimeVoiceButtonState } from './realtime-control.js';
import {
  setVoiceAgentRealtimeMicEnabled, startVoiceAgentRealtimeSession, stopVoiceAgentRealtimeSession, voiceAgentRealtimeConnection,
} from './agent-session.js';

function getDesktopVoiceRoomParticipants() {
  const main = normalizeDesktopVoiceParticipant({ kind: 'main', label: 'Prometheus' });
  const agents = (Array.isArray(desktopVoiceRoomAgents) ? desktopVoiceRoomAgents : [])
    .map((agent) => normalizeDesktopVoiceParticipant({
      kind: 'subagent',
      agentId: agent?.id || agent?.agentId,
      label: agent?.name || agent?.label || agent?.displayName,
      alias: agent?.alias,
    }))
    .filter(Boolean);
  const byKey = new Map([main, ...agents].filter(Boolean).map((participant) => [participant.key, participant]));
  if (desktopVoiceRoom.enabled) {
    desktopVoiceRoom.participants.forEach((participant) => {
      if (!byKey.has(participant.key)) byKey.set(participant.key, participant);
    });
  }
  return [...byKey.values()];
}

async function loadDesktopVoiceRoomAgents() {
  if (desktopVoiceRoomAgentsPromise) return desktopVoiceRoomAgentsPromise;
  if (Array.isArray(window.subagentsData) && window.subagentsData.length) {
    desktopVoiceRoomAgents = window.subagentsData.filter((agent) => !agent?.default && !agent?.isSynthetic);
    return desktopVoiceRoomAgents;
  }
  desktopVoiceRoomAgentsPromise = fetch('/api/agents', { cache: 'no-store' })
    .then((response) => response.ok ? response.json() : { agents: [] })
    .then((data) => {
      desktopVoiceRoomAgents = Array.isArray(data?.agents)
        ? data.agents.filter((agent) => !agent?.default && !agent?.isSynthetic)
        : [];
      window.subagentsData = desktopVoiceRoomAgents;
      return desktopVoiceRoomAgents;
    })
    .catch(() => {
      desktopVoiceRoomAgents = [];
      return desktopVoiceRoomAgents;
    })
    .finally(() => { desktopVoiceRoomAgentsPromise = null; });
  return desktopVoiceRoomAgentsPromise;
}

export function setDesktopVoiceRoomPopoverOpen(open) {
  desktopVoiceRoomPopoverOpen = !!open;
  const dock = desktopVoiceOrbDock;
  const popover = dock?.querySelector?.('.desktop-voice-target-popover');
  const orbButton = dock?.querySelector?.('.desktop-voice-orb-trigger');
  const chatView = document.getElementById('chat-view');
  if (popover) popover.hidden = !desktopVoiceRoomPopoverOpen;
  if (orbButton) {
    orbButton.setAttribute('aria-expanded', desktopVoiceRoomPopoverOpen ? 'true' : 'false');
    orbButton.setAttribute('aria-label', desktopVoiceRoomPopoverOpen ? 'Close voice target picker' : 'Choose voice target');
  }
  chatView?.classList.toggle('desktop-voice-target-open', desktopVoiceRoomPopoverOpen);
}

export function renderDesktopVoiceRoomPopover() {
  const popover = desktopVoiceOrbDock?.querySelector?.('.desktop-voice-target-popover');
  if (!popover) return;
  const participants = getDesktopVoiceRoomParticipants();
  const selectedKeys = desktopVoiceRoomSelectMode
    ? desktopVoiceRoomDraftKeys
    : new Set(desktopVoiceRoom.participants.map((participant) => participant.key));
  const activeKey = desktopVoiceRoom.enabled ? desktopVoiceRoom.activeKey : desktopVoiceTarget?.key;
  const roomLabel = desktopVoiceRoom.enabled
    ? `Room active · ${desktopVoiceRoom.participants.length} agents`
    : 'Talk to Prometheus or choose a room';
  popover.innerHTML = `
    <div class="desktop-voice-target-heading">
      <span>Voice target</span>
      <button type="button" class="desktop-voice-target-close" data-desktop-voice-room-close aria-label="Close voice target picker">×</button>
    </div>
    <div class="desktop-voice-target-subtitle">${escHtml(roomLabel)}</div>
    <div class="desktop-voice-target-list">
      ${participants.map((participant) => {
        const isMember = selectedKeys.has(participant.key);
        const isActive = activeKey === participant.key;
        const classes = [
          'desktop-voice-target-option',
          isActive ? 'is-active' : '',
          desktopVoiceRoomSelectMode && isMember ? 'is-selected' : '',
        ].filter(Boolean).join(' ');
        return `<button type="button" class="${classes}" data-desktop-voice-target-key="${escHtml(participant.key)}" aria-pressed="${desktopVoiceRoomSelectMode ? isMember : isActive}">
          <span class="desktop-voice-target-dot${isActive ? ' is-active' : ''}"></span>
          <span class="desktop-voice-target-option-copy"><strong>${escHtml(desktopVoiceParticipantLabel(participant))}</strong><small>${participant.kind === 'subagent' ? 'Subagent' : 'Main agent'}</small></span>
          ${desktopVoiceRoomSelectMode ? `<span class="desktop-voice-target-check">${isMember ? '✓' : ''}</span>` : (isActive ? '<span class="desktop-voice-target-live">Live</span>' : '')}
        </button>`;
      }).join('')}
    </div>
    <div class="desktop-voice-room-actions">
      ${desktopVoiceRoomSelectMode
        ? `<button type="button" class="desktop-voice-room-secondary" data-desktop-voice-room-cancel>Cancel</button><button type="button" class="desktop-voice-room-primary" data-desktop-voice-room-save>Start room</button>`
        : `<button type="button" class="desktop-voice-room-primary" data-desktop-voice-room-toggle>${desktopVoiceRoom.enabled ? 'Edit room' : 'Create voice room'}</button>${desktopVoiceRoom.enabled ? '<button type="button" class="desktop-voice-room-secondary" data-desktop-voice-room-exit>Exit room</button>' : ''}`}
    </div>
  `;
  setDesktopVoiceRoomPopoverOpen(desktopVoiceRoomPopoverOpen);
  popover.querySelector('[data-desktop-voice-room-close]')?.addEventListener('click', () => setDesktopVoiceRoomPopoverOpen(false));
  popover.querySelectorAll('[data-desktop-voice-target-key]').forEach((button) => {
    button.addEventListener('click', () => {
      const participant = participants.find((item) => item.key === button.dataset.desktopVoiceTargetKey);
      if (!participant) return;
      if (desktopVoiceRoomSelectMode) {
        if (desktopVoiceRoomDraftKeys.has(participant.key)) {
          if (desktopVoiceRoomDraftKeys.size > 1) desktopVoiceRoomDraftKeys.delete(participant.key);
        } else {
          desktopVoiceRoomDraftKeys.add(participant.key);
        }
        renderDesktopVoiceRoomPopover();
        return;
      }
      activateDesktopVoiceParticipant(participant).catch((error) => showDesktopVoiceStatus('Voice target failed', error?.message || String(error), 'error'));
    });
  });
  popover.querySelector('[data-desktop-voice-room-toggle]')?.addEventListener('click', () => {
    desktopVoiceRoomSelectMode = true;
    desktopVoiceRoomDraftKeys = new Set(desktopVoiceRoom.enabled
      ? desktopVoiceRoom.participants.map((participant) => participant.key)
      : [desktopVoiceTarget?.key || 'main']);
    renderDesktopVoiceRoomPopover();
  });
  popover.querySelector('[data-desktop-voice-room-cancel]')?.addEventListener('click', () => {
    desktopVoiceRoomSelectMode = false;
    desktopVoiceRoomDraftKeys = new Set();
    renderDesktopVoiceRoomPopover();
  });
  popover.querySelector('[data-desktop-voice-room-save]')?.addEventListener('click', () => {
    saveDesktopVoiceRoomFromDraft(participants).catch((error) => showDesktopVoiceStatus('Voice room failed', error?.message || String(error), 'error'));
  });
  popover.querySelector('[data-desktop-voice-room-exit]')?.addEventListener('click', () => {
    exitDesktopVoiceRoom().catch((error) => showDesktopVoiceStatus('Could not exit room', error?.message || String(error), 'error'));
  });
}

export async function activateDesktopVoiceParticipant(participant) {
  const normalized = normalizeDesktopVoiceParticipant(participant);
  if (!normalized) return;
  const wasRoomMember = desktopVoiceRoom.enabled && desktopVoiceRoom.participants.some((item) => item.key === normalized.key);
  if (desktopVoiceRoom.enabled && !wasRoomMember) resetDesktopVoiceRoomState();
  if (desktopVoiceRoom.enabled) {
    desktopVoiceRoom = saveDesktopVoiceRoomState({ ...desktopVoiceRoom, activeKey: normalized.key, focusUntil: Date.now() + DESKTOP_VOICE_ROOM_FOCUS_MS });
    desktopVoiceTarget = normalized;
  } else {
    saveDesktopVoiceTarget(normalized);
  }
  renderDesktopVoiceRoomPopover();
  await restartDesktopVoiceRealtimeForTarget();
}

async function restartDesktopVoiceRealtimeForTarget() {
  const active = realtimeVoiceStarting || realtimeVoiceRepliesEnabled;
  if (!active) return;
  const sid = String(window.activeChatSessionId || '').trim() || 'default';
  const listenMode = voiceAgentRealtimeConnection?.listenMode || (realtimeUsesHoldSpace() ? 'push_to_talk' : 'always_listening');
  stopVoiceAgentRealtimeSession();
  await startVoiceAgentRealtimeSession(sid, {
    listenMode,
    voiceTarget: desktopVoiceTargetForBootstrap(),
    voiceRoom: desktopVoiceRoomContextForSession(sid),
  });
  if (listenMode === 'always_listening') setVoiceAgentRealtimeMicEnabled(true);
  setRealtimeVoiceButtonState();
}

async function saveDesktopVoiceRoomFromDraft(participants) {
  const selected = participants.filter((participant) => desktopVoiceRoomDraftKeys.has(participant.key));
  if (selected.length < 2) throw new Error('Choose at least two voice agents.');
  const response = await fetch('/api/voice-rooms/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ participants: selected.map(({ key, kind, agentId, label }) => ({ key, kind, agentId, label })) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false || !data?.session?.id) throw new Error(data?.error || 'Could not resolve Voice Room.');
  const session = data.session;
  const sid = String(session.id || '').trim();
  const existing = getChatSessionById(sid) || createEmptyChatSession(sid);
  Object.assign(existing, {
    title: session.title || `Voice Room · ${selected.map(desktopVoiceParticipantLabel).join(' + ')}`,
    source: 'voice_room',
    channel: 'voice_room',
    automated: true,
    voiceRoom: session.voiceRoom || { participants: selected },
    _needsServerLoad: true,
  });
  if (!window.chatSessions.includes(existing)) window.chatSessions.unshift(existing);
  saveChatSessions();
  await _loadSessionFromServer(sid, { force: true, historyLimit: 300, processLimit: 500 });
  window.activeChatSessionId = sid;
  setAgentSessionId(sid);
  syncActiveChat();
  refreshVisibleChannelsList();
  syncDesktopVoiceRoomForSession(sid, existing);
  desktopVoiceRoomSelectMode = false;
  desktopVoiceRoomDraftKeys = new Set();
  const wasActive = realtimeVoiceStarting || realtimeVoiceRepliesEnabled;
  if (wasActive) {
    stopVoiceAgentRealtimeSession();
    desktopVoiceRoom = saveDesktopVoiceRoomState({ ...desktopVoiceRoom, sessionId: sid });
    await startVoiceAgentRealtimeSession(sid, {
      listenMode: realtimeUsesHoldSpace() ? 'push_to_talk' : 'always_listening',
      voiceTarget: desktopVoiceTargetForBootstrap(),
      voiceRoom: desktopVoiceRoomContextForSession(sid),
    });
    setRealtimeVoiceStarting(false);
    setRealtimeVoiceRepliesEnabled(true);
    setRealtimeVoiceButtonState();
  }
  renderDesktopVoiceRoomPopover();
}

async function exitDesktopVoiceRoom() {
  const sid = String(window.activeChatSessionId || '').trim();
  resetDesktopVoiceRoomState();
  if (sid.startsWith('voice_room_')) {
    newChatSession();
  } else {
    await restartDesktopVoiceRealtimeForTarget();
  }
}

export function toggleDesktopVoiceRoomPopover(event) {
  event?.stopPropagation?.();
  if (!desktopVoiceOrbDock) return;
  if (desktopVoiceRoomPopoverOpen) {
    setDesktopVoiceRoomPopoverOpen(false);
    return;
  }
  desktopVoiceRoomPopoverOpen = true;
  renderDesktopVoiceRoomPopover();
  loadDesktopVoiceRoomAgents().then(() => {
    if (desktopVoiceRoomPopoverOpen) renderDesktopVoiceRoomPopover();
  });
}

const DESKTOP_VOICE_ROOM_STATE_KEY = 'pm_desktop_voice_room_state_v1';
const DESKTOP_VOICE_ROOM_FOCUS_MS = 45_000;
export let desktopVoiceSettings = loadDesktopVoiceSettings(getStoredVoiceSetting);
export let desktopVoiceRoom = loadDesktopVoiceRoomState();
let desktopVoiceTarget = desktopVoiceRoom.enabled
  ? (desktopVoiceRoom.participants.find((participant) => participant.key === desktopVoiceRoom.activeKey) || desktopVoiceRoom.participants[0] || null)
  : loadDesktopVoiceTarget();
let desktopVoiceRoomAgents = [];
let desktopVoiceRoomAgentsPromise = null;
export let desktopVoiceRoomPopoverOpen = false;
let desktopVoiceRoomSelectMode = false;
let desktopVoiceRoomDraftKeys = new Set();



export function saveDesktopVoiceSettings(settings = {}) {
  desktopVoiceSettings = {
    ...desktopVoiceSettings,
    ...settings,
    voiceMode: normalizeDesktopVoiceMode(settings.voiceMode || desktopVoiceSettings.voiceMode),
    legacyRealtime: settings.legacyRealtime ?? desktopVoiceSettings.legacyRealtime ?? false,
  };
  try { localStorage.setItem(DESKTOP_VOICE_SETTINGS_KEY, JSON.stringify(desktopVoiceSettings)); } catch {}
  return desktopVoiceSettings;
}

function loadDesktopVoiceRoomState() {
  try {
    const raw = JSON.parse(localStorage.getItem(DESKTOP_VOICE_ROOM_STATE_KEY) || '{}');
    return normalizeDesktopVoiceRoomState(raw);
  } catch {
    return normalizeDesktopVoiceRoomState({});
  }
}

function loadDesktopVoiceTarget() {
  try {
    return normalizeDesktopVoiceParticipant(JSON.parse(localStorage.getItem('pm_desktop_voice_target_v1') || '{"kind":"main"}'))
      || { key: 'main', kind: 'main', label: 'Prometheus' };
  } catch {
    return { key: 'main', kind: 'main', label: 'Prometheus' };
  }
}

function saveDesktopVoiceTarget(participant) {
  desktopVoiceTarget = normalizeDesktopVoiceParticipant(participant) || { key: 'main', kind: 'main', label: 'Prometheus' };
  try { localStorage.setItem('pm_desktop_voice_target_v1', JSON.stringify(desktopVoiceTarget)); } catch {}
  return desktopVoiceTarget;
}

function saveDesktopVoiceRoomState(next = desktopVoiceRoom) {
  desktopVoiceRoom = normalizeDesktopVoiceRoomState(next);
  try { localStorage.setItem(DESKTOP_VOICE_ROOM_STATE_KEY, JSON.stringify(desktopVoiceRoom)); } catch {}
  return desktopVoiceRoom;
}

export function isDesktopVoiceRoomSession(sessionId = window.activeChatSessionId) {
  const sid = String(sessionId || '').trim();
  const session = getChatSessionById(sid);
  return sid.startsWith('voice_room_') || session?.channel === 'voice_room' || session?.source === 'voice_room' || !!session?.voiceRoom;
}

export function desktopVoiceRoomContextForSession(sessionId = window.activeChatSessionId) {
  if (!desktopVoiceRoom.enabled) return null;
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  const session = getChatSessionById(sid);
  const transcript = (Array.isArray(session?.history) ? session.history : [])
    .filter((message) => ['user', 'assistant', 'ai'].includes(String(message?.role || '').toLowerCase()))
    .map((message) => ({
      role: String(message?.role || '').toLowerCase() === 'user' ? 'user' : 'assistant',
      speaker: String(message?.voiceSpeaker || (String(message?.role || '').toLowerCase() === 'user' ? 'You' : 'Agent')).trim(),
      targetKey: String(message?.voiceTargetKey || '').trim(),
      text: String(message?.content || '').replace(/\s+/g, ' ').trim().slice(0, 1200),
      at: Number(message?.timestamp || 0) || Date.now(),
    }))
    .filter((entry) => entry.text)
    .slice(-24);
  return {
    enabled: true,
    sessionId: sid,
    rosterKey: desktopVoiceRoom.rosterKey,
    participants: desktopVoiceRoom.participants,
    activeKey: desktopVoiceRoom.activeKey,
    focusUntil: desktopVoiceRoom.focusUntil,
    quiet: desktopVoiceRoom.quiet,
    transcript,
  };
}

export function desktopVoiceTargetForBootstrap() {
  const target = desktopVoiceRoom.enabled
    ? (desktopVoiceRoom.participants.find((participant) => participant.key === desktopVoiceRoom.activeKey) || desktopVoiceRoom.participants[0])
    : desktopVoiceTarget;
  return target ? {
    kind: target.kind === 'subagent' ? 'subagent' : 'main',
    agentId: target.agentId || '',
    label: desktopVoiceParticipantLabel(target),
  } : { kind: 'main', label: 'Prometheus' };
}

export function resetDesktopVoiceRoomState(options = {}) {
  desktopVoiceRoomSelectMode = false;
  desktopVoiceRoomDraftKeys = new Set();
  desktopVoiceRoom = saveDesktopVoiceRoomState({});
  desktopVoiceTarget = options.resetTarget === true
    ? saveDesktopVoiceTarget({ kind: 'main' })
    : loadDesktopVoiceTarget();
  renderDesktopVoiceRoomPopover();
}

export function syncDesktopVoiceRoomForSession(sessionId = window.activeChatSessionId, session = getChatSessionById(sessionId)) {
  const sid = String(sessionId || '').trim();
  const room = session?.voiceRoom && typeof session.voiceRoom === 'object' ? session.voiceRoom : null;
  const participants = Array.isArray(room?.participants) ? room.participants : [];
  if (!sid.startsWith('voice_room_') && session?.channel !== 'voice_room' && session?.source !== 'voice_room' && participants.length < 2) {
    resetDesktopVoiceRoomState();
    return false;
  }
  const next = normalizeDesktopVoiceRoomState({
    ...desktopVoiceRoom,
    ...(room || {}),
    enabled: true,
    sessionId: sid,
    participants: participants.length > 1 ? participants : desktopVoiceRoom.participants,
    activeKey: desktopVoiceRoom.activeKey || participants[0]?.key || 'main',
  });
  if (next.participants.length < 2) {
    resetDesktopVoiceRoomState();
    return false;
  }
  desktopVoiceRoom = saveDesktopVoiceRoomState(next);
  desktopVoiceTarget = desktopVoiceRoom.participants.find((participant) => participant.key === desktopVoiceRoom.activeKey)
    || desktopVoiceRoom.participants[0];
  renderDesktopVoiceRoomPopover();
  return true;
}

export async function restoreDesktopVoiceRoomSession(sessionId = window.activeChatSessionId) {
  const sid = String(sessionId || '').trim();
  const session = getChatSessionById(sid);
  if (!isDesktopVoiceRoomSession(sid)) {
    resetDesktopVoiceRoomState();
    return false;
  }
  if (!syncDesktopVoiceRoomForSession(sid, session)) return false;
  const alreadyConnected = voiceAgentRealtimeConnection?.sessionId === sid
    && voiceAgentRealtimeConnection?.dc?.readyState === 'open';
  if (alreadyConnected) return true;
  if (realtimeVoiceStarting && voiceAgentRealtimeConnection?.sessionId === sid) return true;
  if (realtimeVoiceStarting) {
    setRealtimeVoiceModeEpoch(realtimeVoiceModeEpoch + (1));
    setRealtimeVoiceStarting(false);
    stopVoiceAgentRealtimeSession();
  }
  if (voiceAgentRealtimeConnection?.sessionId && voiceAgentRealtimeConnection.sessionId !== sid) {
    stopVoiceAgentRealtimeSession();
    setRealtimeVoiceRepliesEnabled(false);
  }
  setRealtimeVoiceStarting(true);
  setRealtimeVoiceButtonState();
  try {
    await loadDesktopVoiceRegistry(true);
    const listenMode = realtimeUsesHoldSpace() ? 'push_to_talk' : 'always_listening';
    await startVoiceAgentRealtimeSession(sid, {
      listenMode,
      voiceTarget: desktopVoiceTargetForBootstrap(),
      voiceRoom: desktopVoiceRoomContextForSession(sid),
    });
    setRealtimeVoiceStarting(false);
    setRealtimeVoiceRepliesEnabled(true);
    setRegularVoiceControlsVisible(false);
    setRealtimeVoiceControlsVisible(true);
    if (listenMode === 'always_listening') setVoiceAgentRealtimeMicEnabled(true);
    setRealtimeVoiceButtonState();
    return true;
  } catch (error) {
    setRealtimeVoiceStarting(false);
    setRealtimeVoiceRepliesEnabled(false);
    stopVoiceAgentRealtimeSession();
    setRealtimeVoiceButtonState();
    throw error;
  }
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function setDesktopVoiceRoomDraftKeys(value) { return (desktopVoiceRoomDraftKeys = value); }
export function assignDesktopVoiceRoomPopoverOpen(value) { return (desktopVoiceRoomPopoverOpen = value); }
export function setDesktopVoiceRoomSelectMode(value) { return (desktopVoiceRoomSelectMode = value); }
export function setDesktopVoiceSettings(value) { return (desktopVoiceSettings = value); }
