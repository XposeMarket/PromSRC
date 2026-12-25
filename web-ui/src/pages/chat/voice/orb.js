// Voice orb rendering and audio level.
import { showToast } from '../../../utils.js';
import { mountThinkingOrbWhenReady } from '../../../features/chat/optional/thinking-orb-runtime.js';
import { realtimeVoiceRepliesEnabled, realtimeVoiceStarting } from './settings.js';
import { backendVoiceRecorder } from './dictation.js';
import { getRealtimeDictationComposerText, realtimeDictationConnection } from './realtime-dictation.js';
import {
  assignDesktopVoiceRoomPopoverOpen, renderDesktopVoiceRoomPopover, setDesktopVoiceRoomDraftKeys, setDesktopVoiceRoomSelectMode,
  toggleDesktopVoiceRoomPopover,
} from './room.js';
import { realtimeAssistantSpeaking } from './realtime-control.js';
import { voiceAgentRealtimeConnection } from './agent-session.js';

const DESKTOP_VOICE_TOAST_KEY = 'desktop-voice-status';

// Voice startup has several transport handoffs (realtime → streaming STT →
// batch STT). Treat them as one changing status, not a separate toast per hop.
export function showDesktopVoiceStatus(title, body = '', type = 'info', duration = 5000) {
  showToast(title, body, type, duration, { key: DESKTOP_VOICE_TOAST_KEY });
}

// Desktop Voice uses the same dimensional orb language as the mobile Voice
// page. The dock is created only while Realtime voice is starting/active so the
// normal composer and chat remain unchanged outside voice mode.
export let desktopVoiceOrbDock = null;
let desktopVoiceOrbController = null;
let desktopVoiceOrbAnimationFrame = 0;
let desktopVoiceOrbAudioContext = null;
let desktopVoiceOrbAnalyser = null;
let desktopVoiceOrbSource = null;
let desktopVoiceOrbStream = null;
let desktopVoiceOrbTimeData = null;
let desktopVoiceOrbParticleCtx = null;
let desktopVoiceOrbParticleDpr = 1;
let desktopVoiceOrbParticleWidth = 0;
let desktopVoiceOrbParticleHeight = 0;
let desktopVoiceOrbParticleLastFrame = 0;
let desktopVoiceOrbSpin = 0;
let desktopVoiceOrbAudioLevel = 0;
let desktopVoiceOrbNoiseFloor = 0.018;
let desktopVoiceOrbParticlePalette = null;
let desktopVoiceOrbParticlePaletteAt = 0;
let desktopVoiceOrbTranscriptPulse = 0;
let desktopVoiceOrbLastTranscript = '';
let desktopVoiceOrbToolActiveUntil = 0;
export const desktopVoiceOrbActiveToolCalls = new Set();
const DESKTOP_VOICE_ORB_TOOL_HOLD_MS = 360;
const desktopVoiceOrbParticles = Array.from({ length: 38 }, (_, index) => {
  const seed = (value) => {
    const raw = Math.sin((index + 1) * (value * 12.9898 + 78.233)) * 43758.5453;
    return raw - Math.floor(raw);
  };
  return {
    angle: seed(1.13) * Math.PI * 2,
    radius: .28 + seed(2.71) * .34,
    speed: (.16 + seed(4.19) * .52) * (index % 3 === 0 ? -1 : 1),
    depth: seed(5.43),
    size: .65 + seed(7.07) * 1.65,
    phase: seed(8.31) * Math.PI * 2,
    twinkle: .55 + seed(9.17) * .75,
  };
});

function desktopVoiceOrbToolCallKey(callId = '', name = '') {
  const normalizedCallId = String(callId || '').trim();
  if (normalizedCallId) return normalizedCallId;
  const normalizedName = String(name || '').trim();
  return normalizedName ? `name:${normalizedName}` : '';
}

export function markDesktopVoiceOrbToolActive(callId = '', name = '') {
  const key = desktopVoiceOrbToolCallKey(callId, name);
  if (key) {
    desktopVoiceOrbActiveToolCalls.add(key);
    const now = typeof performance?.now === 'function' ? performance.now() : Date.now();
    desktopVoiceOrbToolActiveUntil = Math.max(desktopVoiceOrbToolActiveUntil, now + DESKTOP_VOICE_ORB_TOOL_HOLD_MS);
  }
}

export function clearDesktopVoiceOrbToolActive(callId = '', name = '') {
  const key = desktopVoiceOrbToolCallKey(callId, name);
  if (key) desktopVoiceOrbActiveToolCalls.delete(key);
}

function desktopVoiceOrbHasActiveTool() {
  const now = typeof performance?.now === 'function' ? performance.now() : Date.now();
  return desktopVoiceOrbActiveToolCalls.size > 0 || now < desktopVoiceOrbToolActiveUntil;
}

function desktopVoiceOrbSvg() {
  const id = `pm-desktop-orb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `
    <svg class="pm-orb-svg" viewBox="0 0 320 320" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <defs>
        <radialGradient id="${id}-core" cx="32%" cy="25%" r="78%">
          <stop offset="0%" stop-color="var(--pm-voice-orb-light, #fff6e6)" stop-opacity=".98"/>
          <stop offset="24%" stop-color="var(--pm-voice-orb-hot, #ffd9a8)" stop-opacity=".82"/>
          <stop offset="58%" stop-color="var(--pm-voice-orb-accent, #d6b75e)" stop-opacity=".66"/>
          <stop offset="88%" stop-color="var(--pm-voice-orb-deep, #7a3008)" stop-opacity=".78"/>
          <stop offset="100%" stop-color="var(--pm-voice-orb-deep, #7a3008)" stop-opacity=".94"/>
        </radialGradient>
        <radialGradient id="${id}-aura" cx="50%" cy="48%" r="58%">
          <stop offset="0%" stop-color="var(--pm-voice-orb-glow, #ffb578)" stop-opacity=".56"/>
          <stop offset="54%" stop-color="var(--pm-voice-orb-accent, #d6b75e)" stop-opacity=".18"/>
          <stop offset="100%" stop-color="var(--pm-voice-orb-accent, #d6b75e)" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="${id}-rim" cx="32%" cy="20%" r="82%">
          <stop offset="0%" stop-color="#fff" stop-opacity=".23"/>
          <stop offset="34%" stop-color="#fff" stop-opacity=".03"/>
          <stop offset="70%" stop-color="var(--pm-voice-orb-deep, #7a3008)" stop-opacity=".10"/>
          <stop offset="100%" stop-color="var(--pm-voice-orb-deep, #7a3008)" stop-opacity=".72"/>
        </radialGradient>
        <linearGradient id="${id}-wave" x1="0%" y1="50%" x2="100%" y2="50%">
          <stop offset="0%" stop-color="var(--pm-voice-orb-accent, #d6b75e)" stop-opacity="0"/>
          <stop offset="17%" stop-color="var(--pm-voice-orb-accent, #d6b75e)" stop-opacity=".94"/>
          <stop offset="50%" stop-color="var(--pm-voice-orb-light, #fff3d8)" stop-opacity="1"/>
          <stop offset="83%" stop-color="var(--pm-voice-orb-accent, #d6b75e)" stop-opacity=".94"/>
          <stop offset="100%" stop-color="var(--pm-voice-orb-accent, #d6b75e)" stop-opacity="0"/>
        </linearGradient>
        <clipPath id="${id}-clip"><circle cx="160" cy="160" r="128"/></clipPath>
        <filter id="${id}-wave-glow" x="-30%" y="-120%" width="160%" height="340%"><feGaussianBlur stdDeviation="4.8"/></filter>
        <filter id="${id}-soft-glow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="7"/></filter>
      </defs>
      <circle class="pm-orb-aura" cx="160" cy="160" r="157" fill="url(#${id}-aura)"/>
      <circle class="pm-orb-shell" cx="160" cy="160" r="133" fill="var(--pm-voice-orb-deep, #7a3008)" opacity=".58"/>
      <circle class="pm-orb-core" cx="160" cy="160" r="128" fill="url(#${id}-core)"/>
      <g class="pm-orb-surface" clip-path="url(#${id}-clip)">
        <ellipse class="pm-orb-specular" cx="113" cy="92" rx="64" ry="40" fill="#fff" opacity=".12" transform="rotate(-24 113 92)" filter="url(#${id}-soft-glow)"/>
        <ellipse class="pm-orb-depth" cx="190" cy="224" rx="122" ry="62" fill="var(--pm-voice-orb-deep, #7a3008)" opacity=".20"/>
        <g class="pm-orb-grid pm-orb-grid-latitude" stroke="var(--pm-voice-orb-grid, rgba(234,106,31,.2))" fill="none" stroke-width=".75">
          <ellipse cx="160" cy="160" rx="128" ry="38"/>
          <ellipse cx="160" cy="160" rx="128" ry="76"/>
          <ellipse cx="160" cy="160" rx="128" ry="108"/>
        </g>
        <g class="pm-orb-grid pm-orb-grid-longitude" stroke="var(--pm-voice-orb-grid, rgba(234,106,31,.2))" fill="none" stroke-width=".75">
          <ellipse cx="160" cy="160" rx="40" ry="128"/>
          <ellipse cx="160" cy="160" rx="78" ry="128"/>
          <ellipse cx="160" cy="160" rx="112" ry="128"/>
          <circle cx="160" cy="160" r="128"/>
        </g>
        <path class="pm-orb-flow pm-orb-flow-a" d="M25 115 C74 83 106 103 143 89 S222 58 298 103" fill="none" stroke="var(--pm-voice-orb-light, #fff3d8)" stroke-opacity=".16" stroke-width="2"/>
        <path class="pm-orb-flow pm-orb-flow-b" d="M13 207 C68 240 99 214 142 232 S224 261 307 210" fill="none" stroke="var(--pm-voice-orb-accent, #d6b75e)" stroke-opacity=".32" stroke-width="2.4"/>
      </g>
      <circle class="pm-orb-rim" cx="160" cy="160" r="128" fill="url(#${id}-rim)"/>
      <path class="pm-orb-rim-light" d="M72 88 C96 52 140 34 184 37 C224 39 258 61 278 91" fill="none" stroke="var(--pm-voice-orb-light, #fff3d8)" stroke-opacity=".46" stroke-width="2.2" stroke-linecap="round"/>
      <path class="pm-wave pm-wave-halo" d="M14 160 Q40 160 56 160 T96 138 T120 175 T142 142 T160 160 T178 178 T200 145 T220 175 T246 160 T268 160 T306 160" fill="none" stroke="url(#${id}-wave)" stroke-width="15" stroke-linecap="round" opacity=".54" filter="url(#${id}-wave-glow)"/>
      <path class="pm-wave pm-wave-main" d="M14 160 Q40 160 56 160 T96 138 T120 175 T142 142 T160 160 T178 178 T200 145 T220 175 T246 160 T268 160 T306 160" fill="none" stroke="url(#${id}-wave)" stroke-width="2.35" stroke-linecap="round"/>
      <g class="pm-sparkles" fill="var(--pm-voice-orb-light, #fff3d8)">
        <circle cx="83" cy="102" r="1.7"/><circle cx="220" cy="86" r="1.3"/><circle cx="254" cy="208" r="1.8"/><circle cx="75" cy="219" r="1.3"/>
        <circle cx="160" cy="72" r="1.6"/><circle cx="52" cy="166" r="1.1"/><circle cx="273" cy="165" r="1.2"/><circle cx="185" cy="246" r="1.7"/>
      </g>
    </svg>
  `;
}

function getDesktopVoiceOrbStream() {
  const streams = [
    voiceAgentRealtimeConnection?.micStream,
    realtimeDictationConnection?.stream,
    backendVoiceRecorder?.stream,
  ];
  return streams.find((stream) => stream?.getAudioTracks?.().some((track) => track.readyState === 'live')) || null;
}

function connectDesktopVoiceOrbAnalyser() {
  const stream = getDesktopVoiceOrbStream();
  if (!stream) return false;
  try {
    if (desktopVoiceOrbStream !== stream || !desktopVoiceOrbAnalyser) {
      try { desktopVoiceOrbSource?.disconnect?.(); } catch {}
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!desktopVoiceOrbAudioContext && AudioCtx) desktopVoiceOrbAudioContext = new AudioCtx();
      if (!desktopVoiceOrbAudioContext) return false;
      desktopVoiceOrbAnalyser = desktopVoiceOrbAudioContext.createAnalyser();
      desktopVoiceOrbAnalyser.fftSize = 256;
      desktopVoiceOrbAnalyser.smoothingTimeConstant = .72;
      desktopVoiceOrbSource = desktopVoiceOrbAudioContext.createMediaStreamSource(stream);
      desktopVoiceOrbSource.connect(desktopVoiceOrbAnalyser);
      desktopVoiceOrbTimeData = new Uint8Array(desktopVoiceOrbAnalyser.fftSize);
      desktopVoiceOrbStream = stream;
    }
    if (desktopVoiceOrbAudioContext?.state === 'suspended') desktopVoiceOrbAudioContext.resume?.().catch?.(() => {});
    return true;
  } catch {
    return false;
  }
}

function sampleDesktopVoiceOrbLevel() {
  if (!connectDesktopVoiceOrbAnalyser() || !desktopVoiceOrbAnalyser) return 0;
  if (!desktopVoiceOrbTimeData || desktopVoiceOrbTimeData.length !== desktopVoiceOrbAnalyser.fftSize) {
    desktopVoiceOrbTimeData = new Uint8Array(desktopVoiceOrbAnalyser.fftSize);
  }
  desktopVoiceOrbAnalyser.getByteTimeDomainData(desktopVoiceOrbTimeData);
  let sumSquares = 0;
  let peak = 0;
  for (let index = 0; index < desktopVoiceOrbTimeData.length; index += 1) {
    const sample = (desktopVoiceOrbTimeData[index] - 128) / 128;
    const magnitude = Math.abs(sample);
    sumSquares += sample * sample;
    if (magnitude > peak) peak = magnitude;
  }
  const rms = Math.sqrt(sumSquares / Math.max(1, desktopVoiceOrbTimeData.length));
  return (rms * .78) + (peak * .22);
}

function resizeDesktopVoiceOrbParticles(canvas) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const width = Math.max(1, Math.floor(rect.width * dpr));
  const height = Math.max(1, Math.floor(rect.height * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  desktopVoiceOrbParticleDpr = dpr;
  desktopVoiceOrbParticleWidth = rect.width || 1;
  desktopVoiceOrbParticleHeight = rect.height || 1;
  desktopVoiceOrbParticleCtx = desktopVoiceOrbParticleCtx || canvas.getContext('2d');
  desktopVoiceOrbParticleCtx?.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function desktopVoiceOrbParticleColors(now) {
  if (desktopVoiceOrbParticlePalette && now - desktopVoiceOrbParticlePaletteAt < 900) return desktopVoiceOrbParticlePalette;
  const styles = getComputedStyle(document.documentElement);
  desktopVoiceOrbParticlePalette = {
    accent: styles.getPropertyValue('--pm-voice-orb-accent').trim() || '#d6b75e',
    glow: styles.getPropertyValue('--pm-voice-orb-glow').trim() || '#f0d98b',
    light: styles.getPropertyValue('--pm-voice-orb-light').trim() || '#fff9e8',
    grid: styles.getPropertyValue('--pm-voice-orb-grid').trim() || 'rgba(214,183,94,.22)',
  };
  desktopVoiceOrbParticlePaletteAt = now;
  return desktopVoiceOrbParticlePalette;
}

function drawDesktopVoiceOrbParticles(canvas, now, audioLevel = 0, active = false) {
  if (!canvas) return;
  resizeDesktopVoiceOrbParticles(canvas);
  const ctx = desktopVoiceOrbParticleCtx;
  if (!ctx) return;
  const width = desktopVoiceOrbParticleWidth || 1;
  const height = desktopVoiceOrbParticleHeight || 1;
  const centerX = width / 2;
  const centerY = height / 2;
  const energy = Math.max(0, Math.min(1, Number(audioLevel) || 0));
  const time = now / 1000;
  const palette = desktopVoiceOrbParticleColors(now);
  ctx.clearRect(0, 0, width, height);
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (let index = 0; index < 3; index += 1) {
    const radius = Math.min(width, height) * (.34 + index * .085 + energy * .045);
    const tilt = .34 + index * .11;
    ctx.beginPath();
    ctx.ellipse(centerX, centerY, radius, radius * tilt, desktopVoiceOrbSpin * Math.PI / 180 + index * .72, -1.08, 1.78);
    ctx.strokeStyle = palette.grid;
    ctx.globalAlpha = (active ? .22 : .12) + energy * .12;
    ctx.lineWidth = .55 + energy * .45;
    ctx.setLineDash([2.5 + index, 7 + index * 2]);
    ctx.lineDashOffset = -time * (10 + index * 6);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  const sphereRadius = Math.min(width, height) * (.305 + energy * .014);
  const rotation = desktopVoiceOrbSpin * Math.PI / 180;
  const tilt = .13 + Math.sin(time * .55) * .025;
  const projectSpherePoint = (latitude, longitude) => {
    const cosLat = Math.cos(latitude);
    const x = cosLat * Math.sin(longitude);
    const y = Math.sin(latitude);
    const z = cosLat * Math.cos(longitude);
    const rotatedX = x * Math.cos(rotation) - z * Math.sin(rotation);
    const rotatedZ = x * Math.sin(rotation) + z * Math.cos(rotation);
    const projectedY = y * Math.cos(tilt) - rotatedZ * Math.sin(tilt);
    const depth = y * Math.sin(tilt) + rotatedZ * Math.cos(tilt);
    return { x: centerX + rotatedX * sphereRadius, y: centerY + projectedY * sphereRadius, z: depth };
  };
  const drawSphereCurve = (points) => {
    for (let index = 1; index < points.length; index += 1) {
      const from = points[index - 1];
      const to = points[index];
      const depth = (from.z + to.z) * .5;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.strokeStyle = depth > 0 ? palette.light : palette.accent;
      ctx.globalAlpha = (depth > 0 ? .19 : .045) + energy * (depth > 0 ? .11 : .025);
      ctx.lineWidth = (depth > 0 ? .52 : .28) + energy * (depth > 0 ? .45 : .16);
      ctx.shadowBlur = depth > 0 ? 2 + energy * 4 : 0;
      ctx.stroke();
    }
  };
  for (let latitude = -75; latitude <= 75; latitude += 30) {
    const points = [];
    for (let longitude = 0; longitude <= 360; longitude += 10) points.push(projectSpherePoint(latitude * Math.PI / 180, longitude * Math.PI / 180));
    drawSphereCurve(points);
  }
  for (let longitude = 0; longitude < 360; longitude += 36) {
    const points = [];
    for (let latitude = -90; latitude <= 90; latitude += 8) points.push(projectSpherePoint(latitude * Math.PI / 180, longitude * Math.PI / 180));
    drawSphereCurve(points);
  }
  desktopVoiceOrbParticles.forEach((particle) => {
    const angle = particle.angle + time * particle.speed * (.65 + energy * 2.4) + desktopVoiceOrbSpin * Math.PI / 180;
    const radius = Math.min(width, height) * (particle.radius + energy * (.028 + particle.depth * .06));
    const depth = (Math.sin(angle + particle.phase) + 1) / 2;
    const x = centerX + Math.cos(angle) * radius * (.92 + particle.depth * .14);
    const y = centerY + Math.sin(angle) * radius * (.46 + particle.depth * .17) + Math.sin(time * (1.2 + particle.twinkle) + particle.phase) * energy * 5;
    const size = (particle.size * (.62 + depth * .76)) * (1 + energy * .58);
    const alpha = ((active ? .18 : .10) + depth * .42 + energy * .24) * (.62 + particle.twinkle * .28);
    ctx.globalAlpha = Math.max(0, Math.min(.92, alpha));
    ctx.fillStyle = depth > .56 ? palette.light : palette.accent;
    ctx.shadowColor = palette.glow;
    ctx.shadowBlur = 3 + size * 3 + energy * 8;
    ctx.beginPath();
    ctx.arc(x, y, Math.max(.55, size), 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
}

export function updateDesktopVoiceOrbTranscript(text = '', fallback = '') {
  const target = document.getElementById('desktop-voice-orb-transcript');
  if (!target) return;
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value && value !== desktopVoiceOrbLastTranscript) {
    desktopVoiceOrbTranscriptPulse = Math.max(desktopVoiceOrbTranscriptPulse, .3);
  }
  desktopVoiceOrbLastTranscript = value;
  target.textContent = value || String(fallback || '').trim();
  target.classList.toggle('has-text', !!value);
}

function ensureDesktopVoiceOrbDock() {
  if (desktopVoiceOrbDock?.isConnected) return desktopVoiceOrbDock;
  const chatView = document.getElementById('chat-view');
  if (!chatView) return null;
  const dock = document.createElement('div');
  dock.id = 'desktop-voice-orb-dock';
  dock.className = 'desktop-voice-orb-dock';
  dock.innerHTML = `
    <div class="desktop-voice-orb-transcript" id="desktop-voice-orb-transcript" aria-live="polite"></div>
    <div class="desktop-voice-target-popover" role="dialog" aria-label="Voice target picker" hidden></div>
    <div class="desktop-voice-orb-shell">
      <button type="button" class="desktop-voice-orb desktop-voice-orb-trigger pm-voice-orb pm-voice-particle-orb" id="desktop-voice-orb-trigger" aria-label="Choose voice target" aria-expanded="false" title="Choose voice target">
        <span class="pm-thinking-orb-host" id="desktop-thinking-orb-host" aria-hidden="true"></span>
      </button>
    </div>
  `;
  const composer = Array.from(chatView.children).find((child) => child?.classList?.contains('chat-input-area'));
  if (composer) chatView.insertBefore(dock, composer);
  else chatView.appendChild(dock);
  desktopVoiceOrbDock = dock;
  const host = dock.querySelector('#desktop-thinking-orb-host');
  void mountThinkingOrbWhenReady(host, { state: 'thinking', size: 64, theme: 'auto' })
    .then((controller) => {
      if (dock !== desktopVoiceOrbDock) {
        try { controller?.destroy?.(); } catch {}
        return;
      }
      desktopVoiceOrbController = controller;
    })
    .catch((error) => {
      desktopVoiceOrbController = null;
      console.warn('[desktop voice] thinking orb failed to mount:', error);
    });
  dock.querySelector('.desktop-voice-orb-trigger')?.addEventListener('click', toggleDesktopVoiceRoomPopover);
  renderDesktopVoiceRoomPopover();
  return dock;
}

function cleanupDesktopVoiceOrb() {
  if (desktopVoiceOrbAnimationFrame) cancelAnimationFrame(desktopVoiceOrbAnimationFrame);
  desktopVoiceOrbAnimationFrame = 0;
  try { desktopVoiceOrbSource?.disconnect?.(); } catch {}
  try { desktopVoiceOrbAnalyser?.disconnect?.(); } catch {}
  try { desktopVoiceOrbAudioContext?.close?.(); } catch {}
  desktopVoiceOrbSource = null;
  desktopVoiceOrbAnalyser = null;
  desktopVoiceOrbAudioContext = null;
  desktopVoiceOrbStream = null;
  desktopVoiceOrbTimeData = null;
  desktopVoiceOrbParticleCtx = null;
  desktopVoiceOrbParticleWidth = 0;
  desktopVoiceOrbParticleHeight = 0;
  desktopVoiceOrbParticleLastFrame = 0;
  desktopVoiceOrbParticlePalette = null;
  desktopVoiceOrbParticlePaletteAt = 0;
  desktopVoiceOrbAudioLevel = 0;
  desktopVoiceOrbTranscriptPulse = 0;
  desktopVoiceOrbLastTranscript = '';
  desktopVoiceOrbToolActiveUntil = 0;
  desktopVoiceOrbActiveToolCalls.clear();
  assignDesktopVoiceRoomPopoverOpen(false);
  setDesktopVoiceRoomSelectMode(false);
  setDesktopVoiceRoomDraftKeys(new Set());
  document.getElementById('chat-view')?.classList.remove('desktop-voice-target-open');
  desktopVoiceOrbDock?.remove?.();
  desktopVoiceOrbDock = null;
  try { desktopVoiceOrbController?.destroy?.(); } catch {}
  desktopVoiceOrbController = null;
}

function animateDesktopVoiceOrb(now) {
  if (!desktopVoiceOrbDock || (!realtimeVoiceStarting && !realtimeVoiceRepliesEnabled)) {
    document.getElementById('chat-view')?.classList.remove('desktop-voice-mode');
    cleanupDesktopVoiceOrb();
    return;
  }
  const host = desktopVoiceOrbDock.querySelector('#desktop-thinking-orb-host');
  if (!host) {
    desktopVoiceOrbAnimationFrame = requestAnimationFrame(animateDesktopVoiceOrb);
    return;
  }
  const micTrack = voiceAgentRealtimeConnection?.micTrack
    || voiceAgentRealtimeConnection?.micStream?.getAudioTracks?.()[0]
    || realtimeDictationConnection?.stream?.getAudioTracks?.()[0]
    || backendVoiceRecorder?.stream?.getAudioTracks?.()[0];
  const listening = !!(micTrack?.readyState === 'live' && micTrack.enabled !== false);
  const rawLevel = listening ? sampleDesktopVoiceOrbLevel() : 0;
  if (listening) {
    const floorFollow = rawLevel < desktopVoiceOrbNoiseFloor ? .075 : .0025;
    desktopVoiceOrbNoiseFloor += (rawLevel - desktopVoiceOrbNoiseFloor) * floorFollow;
    desktopVoiceOrbNoiseFloor = Math.max(.006, Math.min(.09, desktopVoiceOrbNoiseFloor));
  } else {
    desktopVoiceOrbNoiseFloor += (.018 - desktopVoiceOrbNoiseFloor) * .025;
  }
  const signal = Math.max(0, rawLevel - desktopVoiceOrbNoiseFloor - .003);
  const inputTarget = listening ? Math.max(0, Math.min(1, Math.pow(signal * 16, .62))) : 0;
  const transcript = typeof getRealtimeDictationComposerText === 'function' ? getRealtimeDictationComposerText() : '';
  if (!realtimeAssistantSpeaking) updateDesktopVoiceOrbTranscript(transcript, realtimeVoiceStarting ? 'Connecting…' : 'Listening…');
  const transcriptPulse = Math.max(0, Number(desktopVoiceOrbTranscriptPulse || 0) || 0);
  desktopVoiceOrbTranscriptPulse = Math.max(0, transcriptPulse * .86 - .006);
  const target = Math.max(inputTarget, transcriptPulse);
  const smoothing = target > desktopVoiceOrbAudioLevel ? .42 : .16;
  desktopVoiceOrbAudioLevel += (target - desktopVoiceOrbAudioLevel) * smoothing;
  if (desktopVoiceOrbAudioLevel < .004) desktopVoiceOrbAudioLevel = 0;
  const state = desktopVoiceOrbHasActiveTool() ? 'solving' : (listening ? 'listening' : 'thinking');
  host.dataset.state = state;
  desktopVoiceOrbController?.setState(state);
  desktopVoiceOrbController?.setAudioLevel(desktopVoiceOrbAudioLevel);
  desktopVoiceOrbAnimationFrame = requestAnimationFrame(animateDesktopVoiceOrb);
}

export function syncDesktopVoiceOrb() {
  const chatView = document.getElementById('chat-view');
  const active = !document.body.classList.contains('pm-mobile-active') && (realtimeVoiceStarting || realtimeVoiceRepliesEnabled);
  chatView?.classList.toggle('desktop-voice-mode', active);
  if (!active) {
    cleanupDesktopVoiceOrb();
    updateDesktopVoiceOrbTranscript('', '');
    return;
  }
  const dock = ensureDesktopVoiceOrbDock();
  if (!dock) return;
  if (!desktopVoiceOrbAnimationFrame) desktopVoiceOrbAnimationFrame = requestAnimationFrame(animateDesktopVoiceOrb);
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function setDesktopVoiceOrbToolActiveUntil(value) { return (desktopVoiceOrbToolActiveUntil = value); }
