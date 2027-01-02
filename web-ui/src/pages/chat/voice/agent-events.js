// Realtime voice agent events and tool calls.
import { answerLookup, commitSpeech, observeSpeech, submitSpeech } from '../../../voice/chat-work.js';
import { desktopVoiceParticipantLabel } from '../../../voice/desktop-voice-state.js';
import { api } from '../../../api.js';
import { showToast } from '../../../utils.js';
import { applyRealtimeToolRefresh } from '../../../voice/realtime-tool-refresh.js';
import { wakeRemainder } from '../../../voice/quiet-wake.js';
import { addSessionProcessEntry, requestGatewayMainChatAbort } from '../runtime.js';
import { getChatSessionById, persistSession } from '../session/session-store.js';
import { currentAbortController } from '../stream/stream-state.js';
import { renderChatMessages } from '../messages/timeline.js';
import {
  attachVoiceAgentProcessEntriesToRecentAssistantTurn, mergeVoiceAgentProcessEntryLists, takePendingVoiceAgentProcessEntries,
} from '../stream/live-trace.js';
import { appendCodexBridgeRealtimeSpeech } from './realtime-speech.js';
import { clearDesktopVoiceOrbToolActive, markDesktopVoiceOrbToolActive, showDesktopVoiceStatus } from './orb.js';
import { getRealtimeWakeGate } from './realtime-control.js';
import { activateDesktopVoiceParticipant, desktopVoiceRoom } from './room.js';
import { cleanVoiceTranscriptText } from '../../../shared/voice-text.js';
import {
  activateRealtimeAgentQuietMode, appendRealtimeAgentChatMessage, appendRealtimeAgentTranscriptDelta,
  cancelVoiceAgentRealtimeResponseForDispatch, chooseRealtimeAgentFinalUserTranscript, extractRealtimeAgentEventText,
  finalizeRealtimeAgentChatTurn, finishVoiceAgentRealtimePendingResponse, handleCodexV3HandoffRequest,
  handleRealtimeAgentQuietTranscript, injectVoiceAgentRealtimeSkillContext, isDesktopVoiceStatusQuestion,
  markVoiceAgentRealtimeWorkerDispatch, maybeRecoverHallucinatedRealtimeHandoff, overlayPendingVoiceAgentRealtimeWorkerPacket,
  rawRealtimeAgentTranscriptDelta, refreshVoiceAgentRealtimeWorkerContext, removeRecentRealtimeAgentChatMessage,
  scheduleVoiceAgentRealtimeResponseAfterSkillContext, sendVoiceAgentRealtimeContextUpdate, setRealtimeAgentWakePhrase,
  setVoiceAgentRealtimeMicEnabled, shouldIgnoreVoiceAgentRealtimeTranscriptEvent, startVoiceAgentRealtimeSession,
  stopVoiceAgentRealtimeSession, updateRealtimeAgentChatTurn, voiceAgentRealtimeConnection, voiceAgentRealtimeListenMode,
  voiceAgentRealtimePendingCreateResponse, voiceAgentRealtimeQuiet, voiceAgentRealtimeTurn,
} from './agent-session.js';
import { desktopMilestone } from './worker-alerts.js';

export const voiceAgentRealtimeFunctionCallBuffers = new Map(); // call_id -> { name, argsStr }

export async function handleVoiceAgentRealtimeEvent(event, sessionId) {
  const type = String(event?.type || '');
  if (observeSpeech(voiceAgentRealtimeConnection, event)) return;
  if (window.__voiceAgentRealtimeDebug) {
    try {
      console.debug('[voice-agent-realtime] event', type, type === 'error' ? event?.error : (event?.transcript ?? event?.delta ?? ''));
    } catch {}
  }

  if (voiceAgentRealtimeQuiet.active && /^conversation\.item\.(created|done|completed)$/.test(type) && event.item?.role === 'user') return;
  if (type === 'handoff_request') {
    // The app-server owns AVAS handoff routing and resumes the Codex turn with
    // the registered Prometheus dynamic tools. Treating this as a transcript
    // fallback would bypass voice_thread_ops and incorrectly send every turn
    // to the main Worker.
    if (voiceAgentRealtimeConnection?.transport === 'codex_app_server') return;
    if (!voiceAgentRealtimeConnection?.voicePolicy) await handleCodexV3HandoffRequest(event, sessionId);
    return;
  }

  // Streaming function-call argument accumulation
  if (type === 'response.function_call_arguments.delta') {
    const callId = String(event.call_id || '').trim();
    if (!callId) return;
    if (voiceAgentRealtimeQuiet.active) return;
    markDesktopVoiceOrbToolActive(callId);
    const buf = voiceAgentRealtimeFunctionCallBuffers.get(callId) || { name: '', argsStr: '' };
    buf.argsStr += String(event.delta || '');
    voiceAgentRealtimeFunctionCallBuffers.set(callId, buf);
    return;
  }
  if (type === 'response.function_call_arguments.done') {
    const callId = String(event.call_id || '').trim();
    const name = String(event.name || voiceAgentRealtimeFunctionCallBuffers.get(callId)?.name || '').trim();
    const argsStr = String(event.arguments || voiceAgentRealtimeFunctionCallBuffers.get(callId)?.argsStr || '');
    voiceAgentRealtimeFunctionCallBuffers.delete(callId);
    if (voiceAgentRealtimeQuiet.active) {
      clearDesktopVoiceOrbToolActive(callId, name);
      sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, suppressed: true }), { createResponse: false });
      return;
    }
    markDesktopVoiceOrbToolActive(callId, name);
    let args = {};
    try { args = argsStr ? JSON.parse(argsStr) : {}; } catch {}
    try {
      await executeVoiceAgentRealtimeFunctionCall({ call_id: callId, name, args }, sessionId);
    } finally {
      clearDesktopVoiceOrbToolActive(callId, name);
      clearDesktopVoiceOrbToolActive('', name);
    }
    return;
  }
  if (type === 'response.created') {
    if (voiceAgentRealtimeConnection) voiceAgentRealtimeConnection.activeResponse = true;
    voiceAgentRealtimeTurn.hadFunctionCall = false;
    voiceAgentRealtimeTurn.dispatchedWorkerThisResponse = false;
    voiceAgentRealtimeTurn.lastAssistantTranscript = '';
    voiceAgentRealtimeTurn.liveAssistantTranscript = '';
    voiceAgentRealtimeTurn.desktopAssistantTurn = null;
    voiceAgentRealtimeTurn.suppressAssistantTranscript = !!event.response?.metadata?.voice_readback;
    return;
  }
  if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
    const item = event.item;
    voiceAgentRealtimeTurn.hadFunctionCall = true;
    const callId = String(item.call_id || '').trim();
    markDesktopVoiceOrbToolActive(callId, item.name);
    if (callId) {
      voiceAgentRealtimeFunctionCallBuffers.set(callId, { name: String(item.name || ''), argsStr: '' });
    }
    return;
  }

  // Live user transcript deltas — show the bubble as speech is recognized.
  if (type === 'conversation.item.input_audio_transcription.delta' || type === 'conversation.item.input_audio_transcription.updated') {
    const isSnapshot = type.endsWith('.updated');
    const delta = isSnapshot
      ? extractRealtimeAgentEventText(event, { preferLongest: true })
      : (rawRealtimeAgentTranscriptDelta(event) || extractRealtimeAgentEventText(event));
    if (!delta) return;
    voiceAgentRealtimeTurn.liveUserTranscript = isSnapshot
      ? delta
      : appendRealtimeAgentTranscriptDelta(voiceAgentRealtimeTurn.liveUserTranscript || '', delta);
    if (!voiceAgentRealtimeQuiet.active) updateRealtimeAgentChatTurn(sessionId, 'user', voiceAgentRealtimeTurn.liveUserTranscript);
    return;
  }

  // User-side transcript (what the user said)
  if (type === 'conversation.item.input_audio_transcription.completed') {
    const eventTranscript = String(extractRealtimeAgentEventText(event, { preferLongest: true }) || '').trim();
    const liveTranscript = String(voiceAgentRealtimeTurn.liveUserTranscript || '').trim();
    let transcript = chooseRealtimeAgentFinalUserTranscript(eventTranscript, liveTranscript);
    if (transcript) {
      if (shouldIgnoreVoiceAgentRealtimeTranscriptEvent(sessionId, event, transcript)) {
        voiceAgentRealtimeTurn.liveUserTranscript = '';
        return;
      }
      if (voiceAgentRealtimeQuiet.active) {
        const remainder = wakeRemainder(transcript, voiceAgentRealtimeQuiet.wakePhrase || voiceAgentRealtimeQuiet.wakeNormalized);
        voiceAgentRealtimeTurn.liveUserTranscript = '';
        if (handleRealtimeAgentQuietTranscript(transcript) || !remainder) {
          if (voiceAgentRealtimeTurn.desktopUserTurn?.streaming) finalizeRealtimeAgentChatTurn(sessionId, 'user', '');
          return;
        }
        transcript = remainder;
      }
      voiceAgentRealtimeTurn.lastUserTranscript = transcript;
      if (!commitSpeech(voiceAgentRealtimeConnection, event, transcript)) return;
      voiceAgentRealtimeTurn.liveUserTranscript = '';
      voiceAgentRealtimeTurn.nudged = false;
      addSessionProcessEntry(sessionId, 'user', `User: ${transcript}`, { actor: 'Voice Agent (Realtime)' });
      const row = appendRealtimeAgentChatMessage(sessionId, 'user', transcript);
      if (voiceAgentRealtimeConnection?.spokenTurn) voiceAgentRealtimeConnection.spokenTurn.row = row;
      const pendingResponse = voiceAgentRealtimePendingCreateResponse;
      const shouldGateResponse = !!(
        pendingResponse
        && Date.now() - Number(pendingResponse.createdAt || 0) >= 0
        && Date.now() - Number(pendingResponse.createdAt || 0) < 5000
      );
      if (shouldGateResponse) {
        await injectVoiceAgentRealtimeSkillContext(sessionId, transcript, { reason: 'ptt_transcript' });
        finishVoiceAgentRealtimePendingResponse('ptt_transcript_ready');
      } else {
        await injectVoiceAgentRealtimeSkillContext(sessionId, transcript, { reason: 'transcript_observed' });
        if (voiceAgentRealtimeListenMode === 'always_listening' && !voiceAgentRealtimeQuiet.active) {
          try { voiceAgentRealtimeConnection?.dc?.send(JSON.stringify({ type: 'response.create' })); } catch {}
        }
      }
    }
    return;
  }

  // Some providers only expose the user utterance on item create/done events.
  if ((type === 'conversation.item.created' || type === 'conversation.item.done' || type === 'conversation.item.completed')
    && String(event?.item?.role || '').toLowerCase() === 'user') {
    const transcript = extractRealtimeAgentEventText(event, { preferLongest: true });
    if (transcript && !String(voiceAgentRealtimeTurn.lastUserTranscript || '').trim()) {
      voiceAgentRealtimeTurn.liveUserTranscript = chooseRealtimeAgentFinalUserTranscript(
        transcript,
        voiceAgentRealtimeTurn.liveUserTranscript || '',
      );
      updateRealtimeAgentChatTurn(sessionId, 'user', voiceAgentRealtimeTurn.liveUserTranscript);
      if (type !== 'conversation.item.created') {
        voiceAgentRealtimeTurn.lastUserTranscript = transcript;
        await injectVoiceAgentRealtimeSkillContext(sessionId, transcript, { reason: 'user_item_done' });
        if (voiceAgentRealtimePendingCreateResponse) finishVoiceAgentRealtimePendingResponse('user_item_context_ready');
        else if (voiceAgentRealtimeListenMode === 'always_listening' && !voiceAgentRealtimeQuiet.active) {
          try { voiceAgentRealtimeConnection?.dc?.send(JSON.stringify({ type: 'response.create' })); } catch {}
        }
      }
    }
    return;
  }

  // Live assistant transcript / text deltas — stream into a normal chat bubble.
  if (
    type === 'response.audio_transcript.delta'
    || type === 'response.output_audio_transcript.delta'
    || type === 'response.text.delta'
    || type === 'response.output_text.delta'
    || type === 'response.content_part.delta'
  ) {
    if (voiceAgentRealtimeQuiet.active || voiceAgentRealtimeTurn.suppressAssistantTranscript) return;
    const delta = rawRealtimeAgentTranscriptDelta(event) || extractRealtimeAgentEventText(event);
    if (!delta) return;
    voiceAgentRealtimeTurn.liveAssistantTranscript = appendRealtimeAgentTranscriptDelta(
      voiceAgentRealtimeTurn.liveAssistantTranscript || '',
      delta,
    );
    if (voiceAgentRealtimeTurn.dispatchedWorkerThisResponse) return;
    updateRealtimeAgentChatTurn(sessionId, 'ai', voiceAgentRealtimeTurn.liveAssistantTranscript);
    return;
  }

  // Assistant-side transcript (what Prom said) — for chat history + display
  if (
    type === 'response.audio_transcript.done'
    || type === 'response.output_audio_transcript.done'
    || type === 'response.text.done'
    || type === 'response.output_text.done'
    || type === 'response.content_part.done'
    || (type === 'response.output_item.done' && String(event?.item?.role || event?.item?.type || '').toLowerCase() !== 'function_call')
  ) {
    if (voiceAgentRealtimeQuiet.active || voiceAgentRealtimeTurn.suppressAssistantTranscript) return;
    const transcript = cleanVoiceTranscriptText(
      extractRealtimeAgentEventText(event, { preferLongest: true }) || voiceAgentRealtimeTurn.liveAssistantTranscript || '',
    );
    if (transcript) {
      voiceAgentRealtimeTurn.lastAssistantTranscript = transcript;
      voiceAgentRealtimeTurn.liveAssistantTranscript = '';
      if (voiceAgentRealtimeTurn.dispatchedWorkerThisResponse) {
        removeRecentRealtimeAgentChatMessage(sessionId, 'ai', transcript);
        voiceAgentRealtimeTurn.desktopAssistantTurn = null;
        return;
      }
      addSessionProcessEntry(sessionId, 'info', `Prom: ${transcript}`, { actor: 'Voice Agent (Realtime)' });
      appendRealtimeAgentChatMessage(sessionId, 'ai', transcript);
    }
    return;
  }

  // A response finished — quiet-mode activation + hallucinated-handoff safety net.
  if (type === 'response.done' || type === 'response.audio.done' || type === 'response.output_audio.done' || type === 'response.cancelled') {
    if (voiceAgentRealtimeConnection) {
      voiceAgentRealtimeConnection.activeResponse = false;
      voiceAgentRealtimeConnection.narrationPending = false;
      voiceAgentRealtimeConnection.lastResponseEndedAt = Date.now();
    }
    // If we only got deltas and never a terminal transcript event, finalize whatever we have.
    const pendingAssistant = cleanVoiceTranscriptText(
      voiceAgentRealtimeTurn.liveAssistantTranscript || voiceAgentRealtimeTurn.desktopAssistantTurn?.content || '',
    );
    if (pendingAssistant && !voiceAgentRealtimeTurn.dispatchedWorkerThisResponse && !voiceAgentRealtimeQuiet.active) {
      voiceAgentRealtimeTurn.lastAssistantTranscript = pendingAssistant;
      voiceAgentRealtimeTurn.liveAssistantTranscript = '';
      addSessionProcessEntry(sessionId, 'info', `Prom: ${pendingAssistant}`, { actor: 'Voice Agent (Realtime)' });
      appendRealtimeAgentChatMessage(sessionId, 'ai', pendingAssistant);
    } else if (!pendingAssistant && voiceAgentRealtimeTurn.desktopAssistantTurn) {
      finalizeRealtimeAgentChatTurn(sessionId, 'ai', '');
    }
    if (voiceAgentRealtimeQuiet.pendingActivate) {
      voiceAgentRealtimeQuiet.pendingActivate = false;
      activateRealtimeAgentQuietMode();
    }
    maybeRecoverHallucinatedRealtimeHandoff(sessionId);
    return;
  }

  // Errors
  if (type === 'error') {
    const message = String(event?.error?.message || event?.error || '');
    console.warn('[voice-agent-realtime] server error', event);
    if (message) {
      addSessionProcessEntry(sessionId, 'warn', `Realtime error: ${message}`, { actor: 'Voice Agent (Realtime)' });
      if (voiceAgentRealtimeConnection?.provider === 'xai') {
        showDesktopVoiceStatus('xAI realtime error', message, 'error', 8000);
      } else {
        showToast('Realtime error', message, 'error', 5000);
      }
    }
    return;
  }
}

async function executeVoiceAgentRealtimeFunctionCall(call, sessionId) {
  const name = String(call?.name || '').trim();
  if (!name) return;
  const callId = String(call?.call_id || '').trim();
  const args = call?.args && typeof call.args === 'object' ? call.args : {};
  if (voiceAgentRealtimeConnection?.voicePolicy && !voiceAgentRealtimeConnection.voicePolicy.has(name)) {
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, error: 'Use chat for work.' }), { createResponse: false });
    return;
  }

  addSessionProcessEntry(sessionId, 'tool', `Realtime model called: ${name}`, { actor: 'Voice Agent (Realtime)', args });

  if (name === 'restart_gateway_quick') {
    try {
      const response = await fetch('/api/voice-agent/restart-gateway-quick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, reason: String(args.reason || '').trim(), source: 'desktop_realtime_voice' }),
      });
      const data = await response.json().catch(() => ({}));
      sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({
        ok: response.ok && data?.success === true,
        restarting: data?.restarting === true,
        note: 'The quick restart has been scheduled. Do not speak again before disconnect; the restarted gateway will confirm success.',
        error: data?.error || '',
      }), { createResponse: false });
    } catch (err) {
      sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, restarting: false, error: String(err?.message || err) }));
    }
    return;
  }

  if (name === 'voice_lookup') {
    const conn = voiceAgentRealtimeConnection;
    return answerLookup({ conn, sessionId, callId,
      current: () => conn === voiceAgentRealtimeConnection && !voiceAgentRealtimeQuiet.active && !getRealtimeWakeGate()?.active && !desktopVoiceRoom.enabled && window.activeChatSessionId === sessionId && !window.__promExternalAgent?.fieldForSend?.(sessionId),
      request: body => api('/api/voice-agent/realtime-tool', { method: 'POST', body, timeoutMs: 50000 }),
      output: result => sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify(result), { createResponse: false }),
      render: text => finalizeRealtimeAgentChatTurn(sessionId, 'ai', text, { verifiedDisplay: true }),
    });
  }
  if (name === 'send_to_prometheus_chat') {
    const conn = voiceAgentRealtimeConnection;
    submitSpeech({ conn, sessionId, intent: args.intent, progress: desktopMilestone,
      steer: body => api('/api/chat/steer', { method: 'POST', body, timeoutMs: 15000 }),
      current: () => conn === voiceAgentRealtimeConnection && !voiceAgentRealtimeQuiet.active && !desktopVoiceRoom.enabled
        && window.activeChatSessionId === sessionId && !window.__promExternalAgent?.fieldForSend?.(sessionId),
      submit: async (text, options) => {
        try {
          return await window.sendChat(text, { ...options, voiceRow: conn.spokenTurn.row, skipVoiceAgent: true, voiceSource: 'realtime_agent_chat_handoff', sessionIdOverride: sessionId });
        } finally { options.onVoiceEvent({ type: 'closed', clientRequestId: options.clientRequestId }); }
      },
      output: result => sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify(result), { createResponse: !result.ok && conn.provider !== 'xai' }),
      speak: appendCodexBridgeRealtimeSpeech,
    });
    return;
  }

  if (name === 'voice_room_handoff') {
    const targetKey = String(args.agent_key || args.agentKey || '').trim();
    const roomParticipant = desktopVoiceRoom.enabled
      ? desktopVoiceRoom.participants.find((participant) => participant.key === targetKey)
      : null;
    if (!roomParticipant) {
      sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, error: 'That participant is not in the active Voice Room.' }));
      return;
    }
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({
      ok: true,
      switched: true,
      participant: desktopVoiceParticipantLabel(roomParticipant),
      spoken_confirmation_not_needed: true,
    }), { createResponse: false });
    try {
      addSessionProcessEntry(sessionId, 'info', `Voice Room handoff → ${desktopVoiceParticipantLabel(roomParticipant)}`, { actor: 'Voice Agent (Realtime)' });
      await activateDesktopVoiceParticipant(roomParticipant);
    } catch (error) {
      showDesktopVoiceStatus('Voice Room handoff failed', error?.message || String(error), 'error');
    }
    return;
  }

  // Worker control — handled client-side via existing flows
  if (name === 'dispatch_prometheus_worker') {
    const singleTask = String(args.task || args.prompt || '').trim();
    const tasks = Array.isArray(args.tasks)
      ? args.tasks.map((raw, index) => {
          const prompt = typeof raw === 'string'
            ? raw
            : String(raw?.prompt || raw?.task || raw?.objective || raw?.message || '').trim();
          if (!prompt) return null;
          const title = typeof raw === 'object' && raw
            ? String(raw.title || raw.name || raw.label || '').trim()
            : '';
          return { title: title || `Voice worker ${index + 1}`, prompt };
        }).filter(Boolean)
      : [];
    if (!tasks.length && singleTask) tasks.push({ title: String(args.title || '').trim(), prompt: singleTask });
    // Compatibility bridge for an already-open realtime session using the
    // retired tool name. New voice models receive voice_thread_ops directly.
    // Never recreate the old primary-worker/workgroup transport here.
    if (tasks.length) {
      const threadArgs = tasks.length === 1
        ? {
            action: 'create',
            title: tasks[0].title || 'Voice task',
            prompt: tasks[0].prompt,
            objective: tasks[0].prompt,
            launch_mode: 'supervise',
          }
        : {
            action: 'create_many',
            launch_mode: 'supervise',
            threads: tasks.map((task) => ({
              title: task.title || 'Voice task',
              prompt: task.prompt,
              objective: task.prompt,
            })),
          };
      return executeVoiceAgentRealtimeFunctionCall({
        name: 'voice_thread_ops',
        call_id: callId,
        args: threadArgs,
      }, sessionId);
    }
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, error: 'A task is required to create a Prometheus thread.' }));
    return;
    const dispatchLabel = tasks.length > 1
      ? `${tasks.length} workers: ${tasks.map((task) => task.title || task.prompt).join('; ')}`
      : String(tasks[0]?.prompt || singleTask || '').trim();
    let data = null;
    let dispatched = false;
    let error = '';
    if (tasks.length) {
      try {
        const primaryTask = tasks[0];
        const backgroundTasks = tasks.slice(1);
        const primaryLink = {
          taskId: `voice_primary_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          title: primaryTask.title || 'Primary chat worker',
          prompt: primaryTask.prompt,
          status: 'running',
          workgroupId: '',
          finalResult: '',
        };
        const syncPrimary = async (status, finalResult = '') => {
          primaryLink.status = status;
          primaryLink.finalResult = String(finalResult || '');
          if (!primaryLink.workgroupId) return;
          try {
            await fetch(`/api/voice-agent/workgroups/${encodeURIComponent(primaryLink.workgroupId)}/workers/${encodeURIComponent(primaryLink.taskId)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status, finalResult: primaryLink.finalResult }),
            });
          } catch {}
        };
        voiceAgentRealtimeTurn.dispatchedWorkerThisResponse = true;
        cancelVoiceAgentRealtimeResponseForDispatch();
        removeRecentRealtimeAgentChatMessage(sessionId, 'user', singleTask || voiceAgentRealtimeTurn.lastUserTranscript || dispatchLabel);
        markVoiceAgentRealtimeWorkerDispatch(sessionId, primaryTask.prompt);
        Promise.resolve(window.sendChat?.(primaryTask.prompt, {
          skipVoiceAgent: true,
          voiceSource: 'realtime_agent_dispatch',
          sessionIdOverride: sessionId,
        })).then((result) => syncPrimary('complete', String(result?.text || result || '')))
          .catch((err) => syncPrimary('failed', String(err?.message || err)));
        dispatched = true;
        if (backgroundTasks.length) {
          const response = await fetch('/api/voice-agent/dispatch-workers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId,
              tasks: backgroundTasks,
              primaryWorker: primaryLink,
              delivery: 'report_each',
              sourceTranscript: String(voiceAgentRealtimeTurn.lastUserTranscript || singleTask || dispatchLabel || '').trim(),
              source: 'desktop_realtime_agent_hybrid_dispatch',
            }),
          });
          data = await response.json().catch(() => ({}));
          const backgroundDispatched = response.ok && (data?.success === true || data?.ok === true);
          error = backgroundDispatched ? '' : (data?.error || 'Additional workers could not be started.');
          primaryLink.workgroupId = backgroundDispatched ? String(data?.workgroupId || '') : '';
          if (primaryLink.workgroupId) syncPrimary(primaryLink.status, primaryLink.finalResult);
        }
        if (dispatched) {
          addSessionProcessEntry(sessionId, 'info', backgroundTasks.length
            ? `Primary Worker linked to chat; dispatched ${backgroundTasks.length} background worker${backgroundTasks.length === 1 ? '' : 's'}.`
            : 'Primary Worker linked to the current chat.', {
            actor: 'Voice Agent (Realtime)',
            workgroupId: data?.workgroupId || '',
            taskIds: data?.taskIds || [],
          });
          setTimeout(() => refreshVoiceAgentRealtimeWorkerContext('worker_dispatched_fast').catch(() => {}), 300);
          setTimeout(() => refreshVoiceAgentRealtimeWorkerContext('worker_dispatched').catch(() => {}), 1200);
        }
      } catch (err) {
        error = String(err?.message || err);
        console.warn('[voice-agent-realtime] dispatch failed', err);
      }
    }
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({
      ok: dispatched,
      dispatched,
      task: singleTask,
      tasks,
      workgroupId: data?.workgroupId || '',
      taskIds: data?.taskIds || [],
      error,
      spoken_confirmation_not_needed: true,
      note: dispatched
        ? (tasks.length > 1
          ? 'The primary Worker is linked to the current chat and additional Workers are background tasks in one tracked workgroup. Background completions remain visible to voice while the primary continues. Do not speak another handoff acknowledgement.'
          : 'The primary Worker is linked to the current chat. No workgroup or background task was created. Do not speak another handoff acknowledgement.')
        : 'Worker dispatch failed before any worker started.',
    }), { createResponse: false });
    return;
  }
  if (name === 'steer_active_worker') {
    const message = String(args.message || '').trim();
    let ok = false;
    let error = '';
    if (isDesktopVoiceStatusQuestion(message)) {
      try {
        const response = await fetch('/api/voice-agent/realtime-tool', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, toolName: 'voice_worker_status', toolArgs: { include_recent_events: true } }),
        });
        const status = await response.json().catch(() => ({}));
        const result = status?.result && typeof status.result === 'object' ? status.result : null;
        const packet = overlayPendingVoiceAgentRealtimeWorkerPacket(result ? {
          id: result.contextPacketId,
          active: result.active,
          summary: result.summary,
          currentGoal: result.currentGoal,
          currentPhase: result.currentPhase,
          activeToolName: result.activeToolName,
          activeToolLabel: result.activeToolLabel,
          trigger: result.trigger,
          currentlyDoing: result.currentlyDoing,
          doneAlready: result.doneAlready,
          processEntries: result.processEntries,
          recentEvents: result.recentEvents,
        } : null, sessionId, 'blocked_status_as_steer');
        if (packet) sendVoiceAgentRealtimeContextUpdate(packet, { reason: 'blocked_status_as_steer' });
        sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({
          ok: true,
          steered: false,
          statusQuestion: true,
          workerStatus: overlayPendingVoiceAgentRealtimeWorkerPacket(result || null, sessionId, 'blocked_status_as_steer_output') || null,
        }));
      } catch (err) {
        sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, steered: false, statusQuestion: true, error: String(err?.message || err) }));
      }
      return;
    }
    if (message) {
      try {
        const response = await fetch('/api/chat/steer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, message, source: 'realtime_agent_steer' }),
        });
        const data = await response.json().catch(() => ({}));
        ok = response.ok && (data?.success === true || data?.ok === true);
        error = data?.error || '';
      } catch (err) {
        error = String(err?.message || err);
      }
    } else {
      error = 'message required';
    }
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok, steered: ok, message, error }));
    return;
  }
  if (name === 'interrupt_active_worker') {
    try {
      const ctrl = window._sessionAbortControllers?.[sessionId] || currentAbortController;
      if (ctrl && !ctrl.signal?.aborted) ctrl.abort();
    } catch {}
    try { await requestGatewayMainChatAbort?.(sessionId, 'realtime_agent_interrupt'); } catch {}
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: true, interrupted: true, reason: String(args.reason || '') }));
    return;
  }

  // All voice_* / skill_* tools route through the gateway tool endpoint
  try {
    const response = await fetch('/api/voice-agent/realtime-tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName: name, toolArgs: args }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.success) {
      sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, error: data?.error || `Tool failed (${response.status})` }));
      return;
    }
    if (name === 'voice_worker_status') {
      const packet = overlayPendingVoiceAgentRealtimeWorkerPacket(data?.result && typeof data.result === 'object'
        ? {
          id: data.result.contextPacketId,
          active: data.result.active,
          summary: data.result.summary,
          currentGoal: data.result.currentGoal,
          currentPhase: data.result.currentPhase,
          activeToolName: data.result.activeToolName,
          activeToolLabel: data.result.activeToolLabel,
          trigger: data.result.trigger,
          currentlyDoing: data.result.currentlyDoing,
          doneAlready: data.result.doneAlready,
          processEntries: data.result.processEntries,
          recentEvents: data.result.recentEvents,
        }
        : null, sessionId, 'voice_worker_status_tool');
      if (packet) sendVoiceAgentRealtimeContextUpdate(packet, { reason: 'voice_worker_status_tool' });
    }

    // Runtime directives: tool refresh, wake phrase, quiet mode.
    const directive = data.runtimeDirective;
    if (!applyRealtimeToolRefresh(voiceAgentRealtimeConnection, directive) && directive?.action) {
      const phrase = String(directive.wakePhrase || '').trim();
      if (directive.action === 'set_wake_phrase' && phrase) {
        setRealtimeAgentWakePhrase(phrase);
      } else if (directive.action === 'enter_quiet_mode' || directive.action === 'set_quiet_until') {
        if (phrase) setRealtimeAgentWakePhrase(phrase);
        activateRealtimeAgentQuietMode();
        const quietResult = data.result && typeof data.result === 'object'
          ? data.result
          : { ok: true, summary: String(data.raw || 'Quiet mode active.') };
        sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({
          ...quietResult,
          realtime_quiet_applied: true,
          spoken_confirmation_not_needed: true,
        }), { createResponse: false });
        return;
      }
    }
    if (Array.isArray(data?.processEntries) && data.processEntries.length) {
      attachVoiceAgentProcessEntriesToRecentAssistantTurn(sessionId, data.processEntries);
    }
    // show_* card: render into the thread; send the model a lean confirmation only.
    const voiceArtifacts = data?.result && Array.isArray(data.result.richArtifacts) ? data.result.richArtifacts : null;
    if (voiceArtifacts && voiceArtifacts.length) {
      try {
        const sid = String(sessionId || window.activeChatSessionId || '').trim();
        const sess = sid ? getChatSessionById(sid) : null;
        if (sess) {
          if (!Array.isArray(sess.history)) sess.history = [];
          sess.history.push({
            role: 'ai',
            content: '',
            richArtifacts: voiceArtifacts,
            timestamp: Date.now(),
            source: 'voice_agent_realtime',
            channel: 'voice',
            channelLabel: 'Realtime voice',
            processEntries: mergeVoiceAgentProcessEntryLists(takePendingVoiceAgentProcessEntries(sid)),
          });
          try { persistSession(sid); } catch {}
          if (window.activeChatSessionId === sid) {
            window.chatHistory = sess.history;
            try { renderChatMessages(); } catch {}
          }
        }
      } catch (err) { console.warn('[voice-agent-realtime] artifact card render failed', err); }
      sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({
        ok: data.result.ok !== false,
        summary: data.result.summary || 'Card shown.',
        shown: true,
      }));
      return;
    }
    const toolOutput = name === 'voice_worker_status'
      ? (overlayPendingVoiceAgentRealtimeWorkerPacket(data.result || null, sessionId, 'voice_worker_status_output') || data.result || data.raw || { ok: true })
      : (data.result || data.raw || { ok: true });
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify(toolOutput), { preview: data.preview });
  } catch (err) {
    sendVoiceAgentRealtimeFunctionOutput(callId, JSON.stringify({ ok: false, error: String(err?.message || err) }));
  }
}

// Downscale a data URL to fit ONE realtime data-channel (SCTP) message; 1-3MB PNGs fail silently.
async function downscaleDataUrlForRealtime(dataUrl, maxDim = 1280, quality = 0.82) {
  const src = String(dataUrl || '');
  if (!src.startsWith('data:image')) return src;
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('image decode failed'));
      im.src = src;
    });
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (!w || !h) return src;
    const scale = Math.min(1, maxDim / Math.max(w, h));
    if (scale >= 1 && src.length < 600000) return src;
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return src;
    ctx.drawImage(img, 0, 0, cw, ch);
    return canvas.toDataURL('image/jpeg', quality);
  } catch {
    return src;
  }
}

async function sendVoiceAgentRealtimeFunctionOutput(callId, output, options = {}) {
  const conn = voiceAgentRealtimeConnection;
  if (!callId) return;
  if (conn?.transport === 'codex_app_server' && conn?.codexBridgeSessionId) {
    let success = options.success !== false;
    try {
      const parsed = JSON.parse(String(output || '{}'));
      if (parsed?.ok === false || parsed?.success === false) success = false;
    } catch {}
    try {
      const response = await fetch('/api/realtime/codex-bridge/tool-output', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: conn.codexBridgeSessionId,
          requestId: String(callId),
          output: String(output || ''),
          success,
          previewDataUrl: String(options?.preview?.dataUrl || ''),
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data?.error || `Codex realtime tool output failed (${response.status})`);
      }
    } catch (err) {
      addSessionProcessEntry(conn.sessionId || window.activeChatSessionId, 'error', `Realtime tool output failed: ${String(err?.message || err)}`, { actor: 'Voice Agent (Realtime)' });
    }
    return;
  }
  const dc = conn?.dc;
  if (!dc || dc.readyState !== 'open') return;
  try {
    const preview = options.preview && typeof options.preview === 'object' ? options.preview : null;
    const previewDataUrl = String(preview?.dataUrl || '').trim();
    const canSendPreviewImage = !!previewDataUrl && String(voiceAgentRealtimeConnection?.provider || 'openai_realtime') !== 'xai';
    dc.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: String(output || ''),
      },
    }));
    if (canSendPreviewImage) {
      const source = String(preview?.source || '').trim() || 'screen';
      const dimensions = preview?.width && preview?.height ? ` ${preview.width}x${preview.height}` : '';
      // Inject the ACTUAL screenshot pixels (downscaled to fit the data channel).
      const imageUrl = await downscaleDataUrlForRealtime(previewDataUrl, 1280, 0.82);
      if (dc.readyState === 'open') {
        dc.send(JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: `Fresh ${source} screenshot after the tool call${dimensions}. Look at this image directly and use it as visual context for the next realtime browser/desktop step.`,
              },
              {
                type: 'input_image',
                image_url: imageUrl,
              },
            ],
          },
        }));
      }
    }
    // Trigger the model to continue/respond to the tool result when the tool
    // result needs a spoken answer. Worker dispatch already has its own visible
    // worker turn, so creating another response here causes duplicate acks.
    if (options.createResponse !== false && dc.readyState === 'open') dc.send(JSON.stringify({ type: 'response.create' }));
  } catch (err) {
    console.warn('[voice-agent-realtime] sendFunctionCallOutput failed', err);
  }
}

// Public hooks used by the mic UI: PTT button and always-listening toggle
export function pttRealtimeAgentPress() {
  // User pressed PTT — open mic and let user speak
  if (!voiceAgentRealtimeConnection) {
    startVoiceAgentRealtimeSession(window.activeChatSessionId || 'default', { listenMode: 'push_to_talk' })
      .then(() => setVoiceAgentRealtimeMicEnabled(true))
      .catch((err) => console.warn('[voice-agent-realtime] PTT start failed', err));
    return;
  }
  setVoiceAgentRealtimeMicEnabled(true);
}

export function pttRealtimeAgentRelease() {
  const conn = voiceAgentRealtimeConnection;
  const isXai = conn?.provider === 'xai';
  // Capture-health diagnostic: if appends==0 the mic isn't feeding audio; if
  // appends>0 but nonSilent==0 the mic is producing silence (Safari rate bug).
  if (isXai && window.__xaiRealtimeCapture) {
    const c = window.__xaiRealtimeCapture;
    showToast('xAI mic capture', `chunks sent: ${c.appends}, with sound: ${c.nonSilent}, rate: ${c.sampleRate}`, c.nonSilent > 0 ? 'info' : 'error', 6000);
  }
  const commitAndRespond = () => {
    const dc = voiceAgentRealtimeConnection?.dc;
    if (dc?.readyState === 'open') {
      try {
        dc.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        if (isXai) {
          dc.send(JSON.stringify({ type: 'response.create' }));
        } else {
          scheduleVoiceAgentRealtimeResponseAfterSkillContext('ptt_release');
        }
      } catch {}
    }
  };
  if (isXai) {
    // Let the last ~150ms of audio chunks flush over the socket before committing,
    // then stop the mic. (Stopping first can clip the tail of the utterance.)
    setTimeout(() => {
      commitAndRespond();
      setVoiceAgentRealtimeMicEnabled(false);
    }, 150);
    return;
  }
  setVoiceAgentRealtimeMicEnabled(false);
  commitAndRespond();
}

async function enableRealtimeAgentAlwaysListening() {
  await startVoiceAgentRealtimeSession(window.activeChatSessionId || 'default', { listenMode: 'always_listening' });
  setVoiceAgentRealtimeMicEnabled(true);
}

function disableRealtimeAgentAlwaysListening() {
  stopVoiceAgentRealtimeSession();
}
window.pttRealtimeAgentPress = pttRealtimeAgentPress;
window.pttRealtimeAgentRelease = pttRealtimeAgentRelease;
window.enableRealtimeAgentAlwaysListening = enableRealtimeAgentAlwaysListening;
window.disableRealtimeAgentAlwaysListening = disableRealtimeAgentAlwaysListening;
