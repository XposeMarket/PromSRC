import { changedLocation, destinationChanged } from '../../computers/chat-location';
import { randomUUID } from 'node:crypto';
import { getExternalAgentAdapter } from '../../external-agents/registry';
import { getSessionExternalAgent } from '../../session';
import { isCompactCommand, manualCompactions, COMPACT_BUSY } from '../../chat/manual-compact-state';
import { chatVoiceEnabled } from './voice/chat-work';
import type { Router, RequestHandler } from 'express';
import { createVoiceNarrator, classifyVoiceInterruption, buildVoiceInterruptionContextBlock, buildChatSteerContextBlock, appendVoiceInterruptionLog } from './voice/narrator';
import { getSession, addMessage, getHistory, getHistoryForApiCall, getActiveHistoryForApiCall, getActiveHistoryForPersistence, getRecentToolObservationsForContext, getWorkingContextForContext, recordWorkingContextPacket, persistToolLog, getWorkspace, setWorkspace, cleanupSessions, listSessionSummaries, searchSessionSummaries, recordSessionCompaction, deleteSession, renameSession, setSessionPinned, reorderSessionSidebar, autoNameSession, replaceHistory, touchSession, flushSession, markSessionReadForMobile, markSessionUnreadForMobile, getCreativeMode, getCreativeReferences, formatCreativeReferencesForPrompt, getActivatedToolCategories, activateToolCategory, captureToolCategoryActivationState, restoreToolCategoryActivationState, getActivatedSkillIds, getActivatedSkillResources, activateSkillForSession, activateSkillResourceForSession, getSessionDisplayTitle, isBusinessContextEnabled, getSessionPersistenceStatus, type TurnOrigin, type VoiceRoomMetadata, type VoiceRoomParticipant } from '../../session';
import { buildDurableChatTraceFromFrames, buildDurableChatTraceFromProcessEntries } from '../../durable-chat-trace';
import { assertSafeStorageId, isStorageBoundaryError } from '../../storage/storage-paths.js';
import { bgPlanDeclare, bgPlanAdvance, backgroundJoin, backgroundStatus, backgroundAbort, backgroundSteer, requestWorkerSteer, listActiveBackgroundIdsForSession, registerBackgroundCompletionWake } from '../../tasks/task-runner';
import { getVerificationFlowManager, getApprovalQueue } from '../../verification-flow';
import { getPrometheusQuestionQueue } from '../../prometheus-questions';
import { notifySecureAccessSteer } from '../../../security/secure-access-waits';
import {
  wss as _wssRef, setWss,
  broadcastWS,
  broadcastTeamEvent,
  addTeamSseClient,
  removeTeamSseClient,
  sendTeamNotificationToChannels,
  sendDiscordNotification,
  sendWhatsAppNotification,
  resolveChannelsConfig,
  setTelegramChannelForBroadcaster,
  isModelBusy, setModelBusy,
  getLastMainSessionId, setLastMainSessionId,
  setSessionChannelHint,
  type TelegramChannelConfig,
  type DiscordChannelConfig,
  type WhatsAppChannelConfig,
  type ChannelsConfig,
  normalizeTelegramConfig,
  normalizeDiscordConfig,
  normalizeWhatsAppConfig,
  isGatewayDraining,
} from '../../comms/broadcaster';
import {
  registerLiveRuntime,
  finishLiveRuntime,
  hasTerminalRuntimeCheckpoint,
  updateLiveRuntimeCheckpoint,
  markLiveRuntimeProgress,
  interruptLiveRuntimeForRecovery,
  listLiveRuntimes,
  listInterruptedRuntimes,
  getLiveRuntime,
  abortLiveRuntime,
  addPendingRuntimeSteer,
  consumePendingRuntimeSteersForSession,
  isSteerableChatRuntimeKind,
  stripInheritedRecoveryMarks,
  type RuntimeSteerEvent,
} from '../../live-runtime-registry';
import { normalizeRuntimeVisionAttachmentsInput, normalizeRuntimeAttachmentPreviewsInput, summarizeMobileRuntime } from './shared';
import { isMobileQueueRequestId } from '../../chat/mobile-main-chat-queue';
import { steerPlannedRun } from '../../tasks/planned-chat-runs';
import { linkedTurnMessages } from '../../tasks/task-turn-link';
import type { MainChatStreamState } from '../../chat/main-chat-stream-store';



/**
 * Gateway-internal steer options. Never read from an HTTP body: a client must
 * not be able to give its steer another producer's provenance.
 */
export interface ChatSteerInternalOptions {
  kind?: RuntimeSteerEvent['kind'];
  contextSummary?: string;
  /** Already in the runtime's inbox: only save and show it. */
  acceptedEvent?: RuntimeSteerEvent;
  requiresWorkerResponse?: boolean;
  responseMode?: RuntimeSteerEvent['responseMode'];
  channel?: 'web' | 'mobile' | 'system';
  channelLabel?: string;
  workflowLabel?: string;
  /** Default true. False keeps the text away from pending approval/question/secure-access waits. */
  notifyWaiters?: boolean;
  /** Skip runtimes mirrored from a draining gateway (their reads happen in another process). */
  localRuntimeOnly?: boolean;
  pinRecipient?: boolean;
}

export function applyChatSteer(
  body: Record<string, any>,
  getMainChatStream: (sessionId: string) => MainChatStreamState | null,
  internal: ChatSteerInternalOptions = {},
) {
  try {
    const sessionId = assertSafeStorageId(String(body.sessionId || 'default').trim() || 'default', 'session id');
    if (isCompactCommand(body.message || body.text) || manualCompactions.has(sessionId)) return { status: 409, body: { ok: false, success: false, error: COMPACT_BUSY } };
    const steerAttachments = normalizeRuntimeVisionAttachmentsInput(body.attachments);
    const steerAttachmentPreviews = normalizeRuntimeAttachmentPreviewsInput(body.attachmentPreviews);
    const message = String(body.message || body.text || '').trim()
      || (steerAttachments.length || steerAttachmentPreviews.length ? `User sent ${steerAttachments.length + steerAttachmentPreviews.length} attachment(s) as a live steer.` : '');
    if (!message && steerAttachments.length === 0 && steerAttachmentPreviews.length === 0) {
      return { status: 400, body: { ok: false, success: false, error: 'Message or attachment required' } };
    }
    const mobileQueueSteer = String(body.source || '').trim() === 'mobile_queue_button';
    const mobileSourceSteer = mobileQueueSteer || body.source === 'mobile_realtime_agent_steer';
    const voiceCorrection = body.source === 'voice_chat_correction' && /^spoken:[\w.:-]{1,150}$/.test(body.clientSteerId) && !!body.expectedRuntimeId;
    const clientSteerId = mobileQueueSteer || voiceCorrection ? String(body.clientSteerId || '').trim().slice(0, 160) : '';
    // A response can be lost after the gateway accepted the steer. Retrying the
    // same queued item must not inject or display it a second time.
    const priorSteer = clientSteerId
      ? getSession(sessionId).history.find((entry: any) => entry?.role === 'user' && entry?.clientSteerId === clientSteerId)
      : null;
    if (priorSteer) {
      return { status: 200, body: { ok: true, success: true, eventId: (priorSteer as any).steerEventId,
        messageId: priorSteer.messageId, timestamp: priorSteer.timestamp,
        workflowGroupId: (priorSteer as any).workflowGroupId, alreadyAccepted: true } };
    }
    const expectedRuntimeId = String(body.expectedRuntimeId || body.runtimeId || '').trim();
    const activeRuntime = listLiveRuntimes()
      .filter((runtime) => (
        isSteerableChatRuntimeKind(runtime.kind)
        && String(runtime.sessionId || '') === sessionId
        && (!expectedRuntimeId || runtime.id === expectedRuntimeId)
        && (internal.localRuntimeOnly !== true || !(Number(runtime.remoteHostPid || 0) > 0))
      ))
      .sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0))[0] || null;
    if (!activeRuntime?.id) {
      return { status: 409, body: { ok: false, success: false, error: 'No active steerable chat turn for this session.' } };
    }
    const steer: ReturnType<typeof addPendingRuntimeSteer> = internal.acceptedEvent ? { ok: true, event: internal.acceptedEvent } : addPendingRuntimeSteer(activeRuntime.id, {
      ...(internal.pinRecipient ? { recipientRuntimeId: activeRuntime.id } : {}),
      sessionId,
      message,
      source: String(body.source || 'web_queue_steer').trim() || 'web_queue_steer',
      clientRequestId: String(body.clientRequestId || '').trim() || undefined,
      attachments: steerAttachments,
      attachmentPreviews: steerAttachmentPreviews,
      ...(internal.kind ? { kind: internal.kind } : {}),
      ...(internal.contextSummary ? { contextSummary: internal.contextSummary } : {}),
      ...(internal.requiresWorkerResponse ? { requiresWorkerResponse: true } : {}),
      ...(internal.responseMode ? { responseMode: internal.responseMode } : {}),
    });
    if (!steer.ok || !steer.event) {
      return { status: 409, body: { ok: false, success: false, error: steer.error || 'Could not queue steer event.' } };
    }
    // The server owns the steer split for every source (mobile, desktop, voice):
    // the boundary is the live stream position at acceptance, and the tool
    // stream up to it is persisted as a `before_interruption` row ahead of the
    // steer row. Clients and reconnects read this instead of guessing.
    let durableSteer: any = null;
    let durableBefore: any = null;
    {
      const timestamp = Date.now();
      const displayMessage = String(body.displayMessage || message).trim() || message;
      const groupId = `chat_steer_${steer.event.id}`;
      const liveStream = getMainChatStream(sessionId);
      const streamLive = !!(liveStream && liveStream.active);
      // System (timer/automation) steers are not the user's turn: leave their
      // boundary and steer rows unbound so task projections neither show nor
      // reject them.
      const taskTurnIdentity = internal.channel !== 'system' && liveStream?.active && liveStream.runtimeId === activeRuntime.id
        ? { taskTurnRuntimeId: activeRuntime.id, taskTurnStreamId: liveStream.streamId } : {};
      const boundarySeq = streamLive
        ? Math.max(0, Number(liveStream!.nextSeq || 1) - 1)
        : Math.max(0, Math.floor(Number(body.workflowBoundarySeq || 0) || 0));
      const boundaryStreamId = streamLive ? liveStream!.streamId : (String(body.workflowStreamId || '').trim() || undefined);
      // A second steer in the same stream: its "before" segment is the first
      // steer's continuation, and keeps that row's identity.
      const prevSteer: any = boundaryStreamId
        ? [...getSession(sessionId).history].reverse().find((e: any) => e?.role === 'user'
          && String(e.workflowPart || '') === 'interruption'
          && /^chat_steer_/i.test(String(e.workflowGroupId || ''))
          && String(e.workflowStreamId || '') === boundaryStreamId)
        : null;
      const lowerSeq = prevSteer ? Math.max(0, Number(prevSteer.workflowBoundarySeq || 0) || 0) : 0;
      const beforeMessageId = prevSteer ? `${prevSteer.workflowGroupId}:continuation` : `${groupId}:before`;
      if (streamLive && boundarySeq > lowerSeq) {
        const frames = liveStream!.events.filter((f: any) => Number(f.seq) > lowerSeq && Number(f.seq) <= boundarySeq);
        durableBefore = {
          ...taskTurnIdentity,
          role: 'assistant', content: '', timestamp: timestamp - 1,
          messageId: beforeMessageId,
          workflowGroupId: groupId, workflowPart: 'before_interruption', workflowLabel: 'Tool stream before steer',
          workflowBoundarySeq: boundarySeq, workflowStreamId: boundaryStreamId,
          liveTraceEntries: buildDurableChatTraceFromFrames(frames, `trace_${liveStream!.streamId}`) || [],
          ...(String(body.clientRequestId || '').trim() ? { clientRequestId: String(body.clientRequestId).trim() } : {}),
        };
        if (!getSession(sessionId).history.some((e: any) => String(e?.messageId || '') === beforeMessageId)) {
          addMessage(sessionId, durableBefore, { disableCompactionCheck: true, disableMemoryFlushCheck: true });
        }
      }
      durableSteer = {
        ...taskTurnIdentity,
        role: 'user', content: displayMessage, timestamp,
        messageId: `chat-steer:${steer.event.id}`,
        steerEventId: steer.event.id,
        clientSteerId: clientSteerId || undefined,
        channel: internal.channel || (mobileSourceSteer ? 'mobile' : 'web'), channelLabel: internal.channelLabel || 'steer',
        workflowGroupId: groupId,
        workflowPart: 'interruption', workflowLabel: internal.workflowLabel || 'Message sent as steer',
        workflowBoundarySeq: boundarySeq,
        workflowStreamId: boundaryStreamId,
        ...(steerAttachments.length ? { attachments: steerAttachments } : {}),
        ...(steerAttachmentPreviews.length ? { attachmentPreviews: steerAttachmentPreviews } : {}),
      };
      addMessage(sessionId, durableSteer, { disableCompactionCheck: true, disableMemoryFlushCheck: true });
      flushSession(sessionId);
    }
    const injectedContextText = buildChatSteerContextBlock(steer.event);
    updateLiveRuntimeCheckpoint(activeRuntime.id, {
      chatSteerEvent: {
        id: steer.event.id,
        transcript: message.slice(0, 500),
        injectedContextText,
        attachmentCount: steerAttachments.length + steerAttachmentPreviews.length,
        at: Date.now(),
      },
    });

    // Wake up any tool Promise waiting for a dev-source-edit approval for this session
    if (internal.notifyWaiters !== false) try {
      const approvalQueue = getApprovalQueue();
      const pendingApprovals = approvalQueue.listPending()
        .filter((a) => a.sessionId === sessionId && a.approvalKind === 'dev_source_edit');
      for (const pending of pendingApprovals) {
        approvalQueue.notifySteer(pending.id, message);
      }
    } catch { /* best effort */ }

    if (internal.notifyWaiters !== false) try {
      const questionQueue = getPrometheusQuestionQueue();
      const pendingQuestions = questionQueue.listPending()
        .filter((q) => q.sessionId === sessionId);
      for (const pending of pendingQuestions) {
        questionQueue.notifySteer(pending.id, message);
      }
    } catch { /* best effort */ }

    if (internal.notifyWaiters !== false) {
      try { notifySecureAccessSteer(sessionId, message); } catch { /* best effort */ }
    }

    broadcastWS({
      type: 'chat_steer',
      sessionId,
      eventId: steer.event.id,
      runtimeId: activeRuntime.id,
      workflowGroupId: durableSteer?.workflowGroupId,
      messageId: durableSteer?.messageId,
      beforeMessageId: durableBefore?.messageId,
      workflowBoundarySeq: durableSteer?.workflowBoundarySeq,
      workflowStreamId: durableSteer?.workflowStreamId,
      timestamp: durableSteer?.timestamp,
      clientSteerId: clientSteerId || undefined,
      channel: durableSteer?.channel,
      channelLabel: durableSteer?.channelLabel,
      workflowLabel: durableSteer?.workflowLabel,
      // This is the row other devices render, so it must match the saved text.
      displayMessage: String(durableSteer?.content || ''),
      message: internal.kind === 'session_result' ? durableSteer.content : message.slice(0, 500),
      attachments: steerAttachments,
      attachmentPreviews: steerAttachmentPreviews,
    });
    return { status: 200, body: {
      ok: true,
      success: true,
      eventId: steer.event.id,
      runtimeId: activeRuntime.id,
      injectedContextText,
      activeRun: summarizeMobileRuntime(activeRuntime),
      ...(durableSteer ? {
        messageId: durableSteer.messageId,
        timestamp: durableSteer.timestamp,
        workflowGroupId: durableSteer.workflowGroupId,
        workflowBoundarySeq: durableSteer.workflowBoundarySeq,
        workflowStreamId: durableSteer.workflowStreamId,
        ...(durableBefore ? { beforeMessageId: durableBefore.messageId } : {}),
      } : {}),
    } };
  } catch (err: any) {
    return { status: 500, body: { ok: false, success: false, error: String(err?.message || err) } };
  }
}

export function registerSteerRoutes(router: Router, deps: {
  getMainChatStream: (sessionId: string) => MainChatStreamState | null;
}): void {
router.post('/api/bg-tasks/:id/turn/steer', async (req, res) => {
  const body = req.body || {};
  const { expectedRuntimeId: id, clientSteerId, message } = body;
  if (Object.keys(body).some(k => !['expectedRuntimeId', 'clientSteerId', 'message'].includes(k))
      || typeof clientSteerId !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(clientSteerId)
      || typeof message !== 'string' || !message.trim() || message.length > 32000) {
    res.status(400).json({ success: false, error: 'Text and a unique send ID are required.' }); return;
  }
  if (typeof id !== 'string' || !id || req.params.id !== `chat-plan:${id}`) {
    res.status(409).json({ success: false, error: 'Turn changed.' }); return;
  }
  const status = await steerPlannedRun(id, clientSteerId, message, run => {
    if (run.backgroundAgent) return backgroundStatus(run.backgroundAgent.id)?.state === 'in_progress';
    const stream = deps.getMainChatStream(run.sessionId);
    if (!stream?.active || stream.runtimeId !== id || !stream.streamId || stream.blockingWaits?.length) return false;
    const session = getSession(run.sessionId);
    const rows = linkedTurnMessages(run, session.id, session.history);
    return !!rows && rows[0].taskTurnStreamId === stream.streamId && rows[rows.length - 1].role === 'user';
  }, run => run.backgroundAgent ? backgroundSteer(run.backgroundAgent.id, message, { source: 'web_background_agent_chat' }).queued
    : applyChatSteer({ sessionId: run.sessionId, expectedRuntimeId: id, message, source: 'task_activity' },
    deps.getMainChatStream, { localRuntimeOnly: true, notifyWaiters: false, pinRecipient: true }).status === 200).catch(() => 503);
  res.status(status).json(status === 200 ? { success: true } : { success: false, error: 'Delivery not confirmed. Check Activity before sending again.' });
});

router.post('/api/chat/steer', async (req, res) => {
  if (destinationChanged(String(req.body?.sessionId || 'default').trim(), req.body?.expectedLocation)) { res.status(409).json(changedLocation); return; }
  if (isMobileQueueRequestId(String(req.body?.clientSteerId || '').trim().slice(0, 160))) {
    res.status(409).json({ success: false, error: 'Manage this item through its mobile queue.' });
    return;
  }
  const correction = req.body?.source === 'voice_chat_correction';
  if (correction) {
    const body = req.body;
    const stream = deps.getMainChatStream(String(body.sessionId || ''));
    if (!chatVoiceEnabled || !stream?.active || stream.blockingWaits?.length || !body.expectedRuntimeId
      || stream.runtimeId !== body.expectedRuntimeId || stream.streamId !== body.expectedStreamId
      || !/^spoken:[\w.:-]{1,150}$/.test(body.clientSteerId) || body.clientRequestId !== body.clientSteerId
      || !stream.events.some(frame => frame.type === 'runtime_registered' && frame.data.clientRequestId === body.originalRequestId && /^spoken:/.test(body.originalRequestId))) {
      res.status(409).json({ success: false, error: 'No matching voice request available for a correction.' });
      return;
    }
  }
  const body = req.body || {};
  const sessionId = String(body.sessionId || 'default').trim() || 'default';
  const stream = deps.getMainChatStream(sessionId);
  // Connected Codex runs outside the native model loop and cannot drain its inbox.
  if (stream?.active && getSessionExternalAgent(sessionId)?.agentId === 'codex') {
    const message = String(body.message || body.text || '').trim();
    const runtimeId = stream.runtimeId;
    const expected = String(body.expectedRuntimeId || body.runtimeId || '').trim();
    if (correction && getSession(sessionId).history.some((entry: any) =>
      entry.role === 'user' && entry.clientSteerId === body.clientSteerId)) {
      const prior = applyChatSteer(body, deps.getMainChatStream);
      res.status(prior.status).json(prior.body);
      return;
    }
    const adapter = getExternalAgentAdapter('codex');
    if (!runtimeId || (expected && expected !== runtimeId) || !adapter?.steerTurn
      || !message || isCompactCommand(message) || manualCompactions.has(sessionId)
      || body.attachments?.length || body.attachmentPreviews?.length) {
      res.status(409).json({ success: false, error: 'Steering requires a live Codex turn and a text-only message.' });
      return;
    }
    try {
      await adapter.steerTurn(sessionId, message);
    } catch (error) {
      res.status(409).json({ success: false, error: error instanceof Error ? error.message : 'Codex refused the steer.' });
      return;
    }
    const result = applyChatSteer({ ...body, expectedRuntimeId: runtimeId }, deps.getMainChatStream, {
      notifyWaiters: false,
      acceptedEvent: { id: randomUUID(), sessionId, message, createdAt: Date.now(), source: 'codex' },
    });
    // A completion can race the acknowledgement. Never requeue an accepted message.
    res.status(200).json(result.status === 200 ? result.body : { ok: true, success: true, runtimeId });
    return;
  }
  const result = applyChatSteer(body, deps.getMainChatStream, { notifyWaiters: !correction });
  res.status(result.status).json(result.body);
});

router.post('/api/background-agents/steer', async (req, res) => {
  try {
    const body = req.body || {};
    const backgroundId = assertSafeStorageId(
      String(body.backgroundId || body.id || '').trim(),
      'background agent id',
    );
    const message = String(body.message || body.text || '').trim();
    if (!message) {
      res.status(400).json({ ok: false, success: false, error: 'Message required' });
      return;
    }
    const result = await requestWorkerSteer(backgroundId, message, {
      source: String(body.source || 'web_background_agent_chat').trim() || 'web_background_agent_chat',
      kind: String(body.kind || 'constraint').trim() as any,
    });
    if (!result.queued) {
      res.status(409).json({ ok: false, success: false, ...result });
      return;
    }
    res.json({ ok: true, success: true, ...result });
  } catch (err: any) {
    res.status(400).json({ ok: false, success: false, error: String(err?.message || err || 'Could not steer background agent.') });
  }
});
}

