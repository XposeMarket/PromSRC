import assert from 'node:assert/strict';
import { clearMobileRecoveryPlaceholder, MOBILE_CONNECTION_RECOVERY_PLACEHOLDER } from '../web-ui/src/mobile/mobile-chat-recovery-state.js';
import { canRecoverMobileStreamingTurn } from '../web-ui/src/mobile/mobile-chat-recovery-state.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { createTimelineEntries, createWeightedTimelineController } from '../web-ui/src/features/chat/timeline/weighted-timeline.js';
import { reconcileKeyedTimelineRows } from '../web-ui/src/features/chat/timeline/keyed-dom.js';
import { readChatRouterSource } from './lib/chat-router-source.mjs';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
assert.equal(canRecoverMobileStreamingTurn({ streaming: true, _clientRequestId: 'prior' }, 'current'), false,
  'recovery must not replay a new request into the prior answer');
assert.equal(canRecoverMobileStreamingTurn({ streaming: true, _clientRequestId: 'current' }, 'current'), true);
assert.equal(canRecoverMobileStreamingTurn({ streaming: true, _clientRequestId: 'prior', _pmAdmissionPending: true }, 'current'), true);
const read = (rel) => readPageSource(path.join(root, rel));

const api = read('web-ui/src/mobile/mobile-api.js');
const pages = [
  read('web-ui/src/mobile/mobile-pages.js'),
  read('web-ui/src/mobile/mobile-chat-page-runtime.js'),
  read('web-ui/src/mobile/mobile-restart-continuity.js'),
].join('\n');
const renderer = [
  read('web-ui/src/mobile/mobile-chat-renderer-runtime.js'),
  read('web-ui/src/mobile/mobile-chat-message-renderer.js'),
].join('\n');
const voiceRuntime = read('web-ui/src/mobile/mobile-voice-runtime.js');
const toolActivityRuntime = read('web-ui/src/features/chat/optional/tool-activity-runtime.js');
const desktop = [
  read('web-ui/src/pages/ChatPage.js'),
  read('web-ui/src/features/chat/runtime/desktop-send-chat-runtime.js'),
].join('\n');
const shell = read('web-ui/src/mobile/mobile-shell.js');
const mobileBadge = read('web-ui/src/mobile/mobile-model-badge.js');
const mobileContextWindow = read('web-ui/src/mobile/mobile-context-window.js');
const mobileChatAdapter = read('web-ui/src/features/chat/runtime/mobile-chat-adapter.js');
const mobileRouter = read('web-ui/src/mobile/mobile-router.js');
const desktopEntry = read('web-ui/src/desktop-entry.js');
const settingsReturn = read('web-ui/src/settings-return.js');
const mobileFeedback = read('web-ui/src/mobile/mobile-feedback.js');
const mobileCss = [
  read('web-ui/src/styles/mobile.css'),
  read('web-ui/src/styles/mobile-shell.css'),
].join('\n');
const ws = read('web-ui/src/ws.js');
const index = read('web-ui/index.html');
const router = readChatRouterSource();
const durableTrace = read('src/gateway/durable-chat-trace.ts');
const runtimeRecovery = read('src/gateway/runtime-recovery.ts');
const historyReconciliation = read('src/gateway/history-reconciliation.ts');
const settingsRouter = read('src/gateway/routes/settings.router.ts');
const gatewayServer = read('src/gateway/core/server.ts');
const broadcaster = read('src/gateway/comms/broadcaster.ts');
const auditMaterializer = read('src/gateway/audit/materializer.ts');
const sessionStore = read('src/gateway/session.ts');
const webPush = read('src/gateway/notifications/web-push.ts');

assert.match(router, /const foregroundActivity = createForegroundToolActivityTracker\(\)/,
  'main chat must track open tool calls independently of visible SSE output');
assert.match(router, /const message = foregroundConnectionMessage\(activity, idleMs, now\);[\s\S]{0,120}payload\.message = message/,
  'heartbeats must describe the open tool instead of claiming generic work during silence');
assert.match(router, /idleMs >= QUIET_CONNECTION_PILL_MS/,
  'the Still connected pill must stay gated to the shared quiet threshold');
assert.match(pages, /case 'heartbeat':[\s\S]{0,180}shouldShowActivityPill\(evt\.message\) && !reconnectStatus\.isReconnectPending\(\)[\s\S]{0,100}setChatConnectionStatus\(true, String\(evt\.message\), \{ mode: 'activity' \}\)/,
  'mobile chat must display tool-aware heartbeat status separately from reconnect status');
assert.match(pages, /status\?\.run\?\.checkpoint\?\.connectionMessage/,
  'recovery must restore the active tool status before the next heartbeat arrives');
assert.match(pages, /if \(!aiTurn\._pmRecoveryReplay && \[[\s\S]{0,300}'tool_result'[\s\S]{0,150}\]\.includes\(evt\.type\)\) clearToolActivityStatus\(\)/,
  'a completed tool or fresh visible event must clear an obsolete waiting banner');

const legacyRecoveryTurn = {
  role: 'ai',
  body: { sender: '', text: MOBILE_CONNECTION_RECOVERY_PLACEHOLDER },
  content: MOBILE_CONNECTION_RECOVERY_PLACEHOLDER,
};
assert.equal(clearMobileRecoveryPlaceholder(legacyRecoveryTurn), true);
assert.equal(legacyRecoveryTurn.body.text, '');
assert.equal(legacyRecoveryTurn.content, '');
legacyRecoveryTurn.body.text = 'The recovered durable answer';
assert.equal(clearMobileRecoveryPlaceholder(legacyRecoveryTurn), false);
assert.equal(
  legacyRecoveryTurn.body.text,
  'The recovered durable answer',
  'recovery cleanup must never overwrite actual assistant content',
);
assert.doesNotMatch(
  pages,
  /mobileStreamDisconnected[\s\S]{0,500}body\.text\s*=.*Connection dropped/,
  'disconnect handling must never write transport status into assistant message text',
);
assert.match(
  pages,
  /function _isMobileGatewayRestartCheckpointMessage\([\s\S]{0,320}Hot restart checkpoint: planned by this chat/,
  'planned gateway restart checkpoints must be recognized as internal mobile lifecycle messages',
);
assert.match(
  pages,
  /function _mapServerHistoryToMobile\(history\)[\s\S]{0,600}const visible = mapped\.filter\(\(message\) => !_isMobileGatewayRestartCheckpointMessage\(message\)\)/,
  'cold mobile history must omit internal restart checkpoints from the visible thread',
);
assert.match(
  pages,
  /if \(target\) _mergeMobileAssistantTurnDetails\(target, checkpoint, \{ preserveTargetText: true \}\)/,
  'a planned restart checkpoint must fold its durable trace into the resumed assistant turn instead of rendering a separate bubble',
);
assert.match(
  pages,
  /function _isMobileHiddenTranscriptMessage\([\s\S]{0,400}_isMobileGatewayRestartCheckpointMessage\(msg\)/,
  'live and cached mobile rows must omit internal planned-restart checkpoint bubbles',
);
assert.match(
  pages,
  /mapped\.forEach\(\(checkpoint, index\) =>[\s\S]{0,600}if \(candidate\?\.role === 'user'\) break;[\s\S]{0,1400}if \(target\) _mergeMobileAssistantTurnDetails\(target, checkpoint, \{ preserveTargetText: true \}\)/,
  'mobile history may fold restart checkpoint activity only into the nearby assistant turn before another user turn',
);

assert.match(mobileRouter, /document\.getElementById\('settings-modal'\)/, 'mobile settings must reuse the full desktop settings modal when it is present');
assert.match(mobileRouter, /buildMobileSettingsHandoffUrl\(window\.location, tab\)/, 'the lightweight mobile document must boot canonical Settings with a safe return route');
assert.match(settingsReturn, /desktop: '1',[\s\S]{0,120}settings: '1'/, 'the Settings handoff must explicitly boot the desktop document');
assert.match(settingsReturn, /query\.set\(MOBILE_SETTINGS_SOURCE_PARAM, 'pwa'\)/, 'the Settings handoff must remember PWA mode without sending source=pwa to the desktop request');
assert.match(mobileRouter, /page === 'settings' && !document\.getElementById\('settings-modal'\)[\s\S]{0,180}return Promise\.resolve\(\)/, 'a lightweight settings deep link must redirect before rendering the retired mobile owner');
assert.match(desktopEntry, /settingsParams\.get\('settings'\) === '1'[\s\S]{0,900}window\.openSettings\(requestedSettingsTab \|\| undefined\)/, 'desktop boot must open the settings modal requested by the mobile handoff');
assert.match(mobileFeedback, /font-family:var\(--pm-font\),system-ui,-apple-system,sans-serif/, 'mobile status toasts must use the mobile system font');
assert.match(mobileCss, /\.pm-completion-toast\s*\{[\s\S]{0,560}font-family:\s*var\(--pm-font\)/, 'completion toasts must use the mobile system font');
assert.match(mobileCss, /\.pm-msheet\s*\{[\s\S]{0,360}font-family:\s*var\(--pm-font\)/, 'mobile model and reasoning sheets must use the mobile system font');
assert.match(mobileCss, /\.pm-project-row \.pm-session-title\s*\{[\s\S]{0,100}font-family:\s*var\(--pm-font\)/, 'drawer project titles must use the same mobile font as chat sessions');
assert.match(mobileCss, /\.pm-tab\s*\{[\s\S]{0,320}color:\s*rgba\(34,26,20,\.68\)/, 'resting light tab icons must remain muted');
assert.match(mobileCss, /:root\[data-theme="dark"\] \.pm-tab\s*\{\s*color:\s*rgba\(242,238,231,\.66\)/, 'resting dark tab icons must remain muted');
assert.match(mobileCss, /\.pm-tab-magnify-cell svg\s*\{[\s\S]{0,100}color:\s*#fff/, 'only the icon clone beneath the liquid slider should be white');
assert.match(mobileCss, /body\.pm-mobile-active \.pm-tab,[\s\S]{0,180}color:\s*rgba\(34,26,20,\.68\)/, 'the final mobile cascade must keep light tab icons muted');
assert.match(mobileCss, /:root\[data-theme="dark"\] body\.pm-mobile-active \.pm-tab,[\s\S]{0,180}color:\s*rgba\(242,238,231,\.66\)/, 'the final mobile cascade must keep dark tab icons muted');
assert.match(mobileCss, /body\.pm-mobile-active \.pm-tab svg\s*\{\s*color:\s*currentColor/, 'resting tab SVGs must inherit the muted tab color');
assert.match(mobileCss, /\.pm-new-project-popover\s*\{[^}]*--pm-new-project-available-height[^}]*box-sizing:\s*border-box[^}]*overflow-y:\s*auto/, 'new-project modal must fit and scroll within the visual viewport');
assert.match(pages, /syncNewProjectPopoverToKeyboard\(false, Number\(window\.visualViewport\?\.height/, 'new-project modal must size itself as soon as it opens');

const composerRafDeclaration = pages.indexOf('let chatComposerSpaceRaf = 0;');
const composerShiftDeclaration = pages.indexOf('let chatComposerShiftAnimation = null;');
const firstComposerSpaceCall = pages.indexOf('updateChatComposerSpace();');
assert.ok(composerRafDeclaration >= 0, 'mobile chat must declare its composer RAF state');
assert.ok(composerShiftDeclaration >= 0, 'mobile chat must declare its composer animation state');
assert.ok(firstComposerSpaceCall >= 0, 'mobile chat must size its composer during startup');
assert.match(api, /reconcileMobileChatPushNotifications/, 'mobile push must reconcile a stale browser subscription with the gateway');
assert.match(api, /originReason/, 'mobile history writes must support a source-specific origin reason');
assert.match(pages, /originReason: 'visual_state'/, 'visual state persistence must not look like a normal history refresh');
assert.match(pages, /mobile_visual_state/, 'mobile must ignore the visual-state history acknowledgement locally');
assert.match(router, /historyChangeSource: isMobileVisualStateSyncRequest/, 'the gateway must label visual-state history writes separately');
assert.match(desktop, /DESKTOP_ACTIVE_CHAT_RUNS_KEY/, 'desktop must persist the active chat run across reloads');
assert.match(desktop, /recoverDesktopMainChatSession/, 'desktop must have a foreground stream recovery path');
assert.match(desktop, /const rememberedSessionId = recallActiveChatSessionId\(\)/, 'desktop startup must reconsider the last active session');
assert.match(desktop, /forgetLocalMainChatRequest\(thisSessionId, clientRequestId, \{ immediate: true \}\)/, 'a dropped desktop SSE request must re-enter replay ownership');
assert.match(desktop, /addEventListener\('pagehide', \(\) => \{[\s\S]{0,420}rememberDesktopActiveChatRun/, 'desktop must persist an active turn before a page lifecycle disconnect');
assert.match(desktop, /stream ended before completion/, 'desktop must treat an incomplete SSE body as recoverable');
assert.doesNotMatch(desktop, /events\.slice\(-MAIN_CHAT_STREAM_CATCHUP_EVENT_CAP\)/, 'desktop replay must not discard the beginning of a retained tool stream');
assert.match(api, /_sameApplicationServerKey/, 'a VAPID key rotation must replace the old browser subscription');
assert.match(pages, /wsEventBus\.on\('task_notification'/, 'task completion must surface as a mobile in-app notification');
assert.match(pages, /wsEventBus\.on\('bg_agent_done'/, 'background agent completion must surface as a mobile in-app notification');
assert.match(pages, /_showMobileCompletionToast/, 'mobile completion notifications must render as tappable top toasts');
assert.match(
  pages,
  /resetChatDictationComposerState = \(\) => \{[\s\S]{0,560}chatSpeechEnabled = false;[\s\S]{0,560}micBtn\?\.classList\.remove\('listening'\)/,
  'sending a main-chat message must end transcription mode and clear its active mic state',
);
assert.match(
  pages,
  /const mobileApprovalActionsInFlight = new Map\(\)/,
  'mobile approval actions must be coalesced by approval id during recovery races',
);
assert.match(
  pages,
  /if \(mobileApprovalActionsInFlight\.has\(id\)\)[\s\S]{0,180}reason: 'in_flight'/,
  'a second approval click must be ignored while the first resolution is pending',
);
assert.match(
  pages,
  /function _wireMobileApprovalActionButton\(button\)[\s\S]{0,180}pmApprovalWired/,
  'approval buttons must be wired at most once across keyed rerenders',
);
assert.match(
  pages,
  /alreadyHandled[\s\S]{0,360}_reconcileMobilePendingApprovals\(\{ retry: false \}\)/,
  'a late already-resolved response must reconcile instead of showing a false approval failure',
);
assert.match(
  renderer,
  /querySelectorAll\('\[data-pm-approval-action\]\[data-pm-approval-id\]'\)\.forEach\(_wireMobileApprovalActionButton\)/,
  'the keyed mobile renderer must use the guarded approval button wiring helper',
);
assert.doesNotMatch(
  pages,
  /resetChatDictationComposerState = \(\) => \{[\s\S]{0,720}scheduleChatDictationCycle\(/,
  'sending a main-chat message must not restart transcription after clearing the composer',
);
assert.match(webPush, /\^\(\?:mailto:\|https:\\\/\\\/\)/, 'VAPID contact subjects must not use an invalid http gateway URL');
assert.ok(
  composerRafDeclaration < firstComposerSpaceCall && composerShiftDeclaration < firstComposerSpaceCall,
  'composer animation state must initialize before startup can call updateChatComposerSpace',
);
assert.match(
  pages,
  /_pmVisualViewport\.addEventListener\('scroll', _onVvScroll, \{ passive: true \}\)/,
  'the keyboard composer must follow iOS visual-viewport pans while chat history scrolls',
);
assert.match(
  pages,
  /_pmVisualViewport\.removeEventListener\('scroll', _onVvScroll\)/,
  'the keyboard visual-viewport scroll listener must be removed during chat cleanup',
);

assert.match(api, /const _sessionRequests = new Map\(\)/, 'session hydration requests must be coalesced');
assert.match(api, /loadMobileSessionPage[\s\S]{0,900}loadMobileChatRunStatuses\(\)\.catch/, 'the paginated mobile drawer must query the recovery-authoritative active run list');
assert.match(api, /activeRun:\s*session\.activeRun === true \|\| activeSessionIds\.has/, 'paginated session rows must merge active run state before rendering');
assert.match(shell, /pm-session-working-spinner[^>]*role="status"[^>]*aria-label="Working"/, 'active mobile sessions must replace the text status with an accessible spinner');
assert.match(shell, /const timestamp = state\.activeRun \? '' : _mobileSessionTimeLabel\(session\)/, 'active mobile sessions must replace their timestamp with the working spinner');
assert.match(shell, /refreshMobileDrawerSessions\(\{ force: true \}\)/, 'opening the mobile drawer must reconcile recovered run state with the gateway');
assert.match(router, /isLiveRunningRuntime\(runtime\)[\s\S]{0,160}runtime\?\.kind === 'main_chat_goal'/, 'mobile session activity must include recovered goal runs and reject stale runtimes');
assert.match(mobileCss, /\.pm-session-working-spinner\s*\{[\s\S]{0,420}animation:\s*pm-session-working-spin/, 'mobile working state must render an animated theme-aware spinner');
assert.match(mobileCss, /\.pm-session-row\.is-working[\s\S]{0,300}background:\s*color-mix\(in srgb, var\(--pm-bg/, 'working and unread rows must use the active mobile theme instead of a hard-coded black card');
assert.match(mobileContextWindow, /resolveActiveContextTokens\(\{[\s\S]{0,220}pressureTokens:/, 'mobile context UI must include compaction pressure in its visible token total');
assert.match(mobileContextWindow, /context-pressure`\)\.catch/, 'mobile context UI must fetch the agent active-context estimator instead of showing only the bounded call slice');
assert.match(mobileContextWindow, /pressureTokens: pressure\?\.success !== false \? pressure\?\.pressureTokens/, 'mobile context UI must merge the authoritative thread pressure into its gauge payload');
assert.match(mobileChatAdapter, /source: 'mobile-render-reconciliation'/, 'mobile paints must reconcile compatibility recovery state into the shared runtime');
assert.match(mobileChatAdapter,
  /function compatibilityThreadChanged\(sessionId, thread\)[\s\S]{0,260}previous\.length !== thread\.length[\s\S]{0,120}message !== previous\[index\]/,
  'mobile render reconciliation must detect same-length transcript replacements');
assert.match(mobileChatAdapter, /compatibilityThreadChanged\(sid, compatibilityThread\)/,
  'mobile render reconciliation must compare the compatibility snapshot against its last committed identities');
assert.match(pages, /const maxRecoveredProcessEntries = 12_000/, 'mobile replay must retain the complete gateway replay window instead of truncating long turns to 120 rows');
assert.match(pages, /String\(msg\?\.messageKind \|\| ''\)[\s\S]{0,80}=== 'delivery'[\s\S]{0,160}return ''/, 'delivery bubbles must not render fake zero-second work timers');
assert.match(voiceRuntime, /turn\.streaming === true\)[\s\S]{0,120}\|\| matches\[matches\.length - 1\]/, 'active recovery must reclaim a request-owned row even when disconnect temporarily froze its streaming flag');
assert.match(pages, /if \(aiTurn\.streaming !== true && foundRequestOwnedTurn\)[\s\S]{0,420}aiTurn\.workEndedAt = 0/, 'reviving a frozen request-owned row must clear its provisional completion boundary');
assert.match(pages, /function _earliestMobileWorkStart\([\s\S]{0,260}Math\.min\(\.\.\.candidates\)/, 'mobile recovery must keep the earliest known work-start boundary');
assert.match(pages, /_resetMobileLiveAiTurnForReplay[\s\S]{0,520}_earliestMobileWorkStart\([\s\S]{0,180}options\.startedAt/, 'full replay must not replace an earlier visible turn start with a reconnect timestamp');
assert.match(pages, /Math\.max\(0, Number\(evt\.workDurationMs\), aiTurn\.workEndedAt - aiTurn\.workStartedAt\)/, 'terminal recovery must not let a restarted runtime report a shorter duration than the visible turn');
assert.match(api, /const _mobileHistoryWriteQueues = new Map\(\)/, 'mobile history writes must be serialized per session');
assert.match(api, /const previous = _mobileHistoryWriteQueues\.get\(queueKey\) \|\| Promise\.resolve\(\)/, 'mobile history writes must wait for the prior snapshot');
assert.match(api, /if \(_mobileHistoryWriteQueues\.get\(queueKey\) === write\) _mobileHistoryWriteQueues\.delete\(queueKey\)/, 'mobile history write queues must release only their own settled write');
assert.match(api, /const fullProcess = options\.fullProcess === undefined \? force : options\.fullProcess === true/, 'forced recovery hydration must request complete process entries by default');
assert.match(api, /\$\{fullProcess \? '&fullProcess=1' : ''\}\$\{force \? '&_fresh=1' : ''\}/, 'session hydration must independently encode fresh and full-process modes');
assert.match(pages, /const PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE = 20/, 'mobile chat history must use bounded 20-message pages');
{
  const entries = createTimelineEntries(Array.from({ length: 500 }, (_, index) => ({
    messageId: `recovery-window-${index}`, role: index % 2 ? 'assistant' : 'user', content: `turn ${index}`, timestamp: index + 1,
  })));
  const timeline = createWeightedTimelineController({ surface: 'mobile' }).select('recovery', entries, { followTail: true });
  assert.equal(timeline.paintEntries.length, 52, 'mobile chat must retain a bounded active paint window');
  assert.equal(timeline.lastPaintIndex, 499, 'the active mobile window must include the latest message');
  assert.equal(timeline.omittedBefore, 448, 'older loaded messages must remain available outside the DOM window');
}
assert.match(pages, /if \(isUpwardScroll && scrollTop <= 80\) loadOlderMobileMessages\(\)/, 'scrolling to the top must load the next history page');
assert.match(router, /const fullProcess = full \|\| req\.query\.fullProcess/, 'session API must support full process recovery');
assert.match(router, /processEntries: checkpointProcessEntries/, 'active runtime status must expose its durable tool checkpoint');
const streamStore = read('src/gateway/chat/main-chat-stream-store.ts');
assert.match(router, /createMainChatStreamStore\(/, 'main chat must use the extracted stream store');
assert.match(router, /buildDurableToolStreamTrace\(sessionId\)/, 'completed turns must request the store-owned durable trace');
assert.match(streamStore, /buildDurableChatTraceFromFrames\(stream\.events/, 'completed turns must use the shared durable trace adapter');
assert.match(durableTrace, /return entries\.length \? entries : undefined/, 'ordinary tool traces must not depend on a vision event');
assert.match(durableTrace, /type: 'compaction'/, 'context compaction must have a dedicated durable trace type');
assert.match(durableTrace, /previousStatus === 'compacting'/, 'durable recovery must merge compaction start and completion into one boundary');
assert.match(durableTrace, /reasoning_summary_delta/, 'durable recovery must retain explicit user-visible reasoning summaries');
assert.match(runtimeRecovery,
  /const liveTraceEntries = Array\.isArray\(runtime\.checkpoint\?\.liveTraceEntries\)[\s\S]{0,300}buildDurableChatTraceFromProcessEntries\(processEntries\)/,
  'restart recovery must retain checkpoint traces or rebuild them from process entries');
assert.match(runtimeRecovery,
  /processEntries:\s*processEntries\.length \? processEntries : undefined,\s*liveTraceEntries,/,
  'restart checkpoints must persist the structured recovery trace');
assert.match(pages, /_normalizeMobileRecoveredTraceEntry/, 'mobile recovery must normalize legacy raw process rows before rendering');
assert.match(pages, /const keysFor = \(item\) => \{/, 'recovery must define stable activity merge identities');
assert.match(pages, /if \(eventKey\) keys\.push\(`event:\$\{eventKey\}`\)/, 'recovery activity merge must recognize stream event identity');
assert.match(pages, /if \(callId\) keys\.push\(`call:\$\{type\}\|\$\{callId\}`\)/, 'recovery must match a call across changed stream event keys');
assert.match(pages, /keys\.push\(`sig:\$\{type\}\|\$\{callId\}\|\$\{action\}\|\$\{text\}\|\$\{preview\}`\)/, 'recovery activity merge must fall back to normalized content');
assert.match(toolActivityRuntime, /entry\?\.extra\?\.action \|\| entry\?\.extra\?\.toolName/, 'cold recovery rows must load the existing tool activity renderer');
assert.match(toolActivityRuntime, /normalizeLegacyToolActivityEntry/, 'legacy tool event-shaped rows must be normalized before rich coalescing');
assert.match(toolActivityRuntime, /const isToolRecord = \['tool', 'skill', 'result', 'error', 'progress'\]/, 'cold recovery must preserve model prose beside structured tools');
assert.match(pages, /rawType = String\(entry\.type \|\| entry\.kind \|\| ''\)\.toLowerCase\(\)/, 'mobile recovery must inspect legacy event-shaped trace types');
assert.match(pages, /rawType === 'tool_result'/, 'mobile recovery must convert legacy tool_result rows into result rows');
assert.match(pages, /status: String\(recovered\.status \|\| recovered\.extra\?\.status/, 'mobile cache hydration must retain compaction status');
assert.match(pages, /summary: String\(entry\.summary \|\| entry\.extra\?\.summary/, 'mobile cache snapshots must retain the compaction summary');
assert.doesNotMatch(pages, /_appendMobileProcess\(aiTurn, evt\.error \? 'error' : 'result', status === 'failed' \? 'Context compaction failed' : 'Context compacted'/, 'compaction results must not be duplicated as ordinary process rows');
assert.match(pages, /__pmMobileBackgroundAgentDetailRender/, 'background detail recovery must repaint after the rich renderer loads');

// The rich tool renderer is deliberately lazy. Recovered mobile history must
// still be compact during that import window, then converge to the same
// operation/result records used by live streaming once the chunk is ready.
globalThis.__PROM_TOOL_ACTIVITY_IMPORT_FOR_TESTS = () => new Promise((resolve) => {
  setTimeout(() => import('../web-ui/src/tool-activity.js').then(resolve), 20);
});
const recoveryRuntime = await import('../web-ui/src/features/chat/optional/tool-activity-runtime.js?mobile-recovery-race=1');
const recoveredLegacyTrace = [
  {
    type: 'tool_call',
    text: 'Preparing browser_scroll_collect',
    extra: { event: 'tool_call', toolName: 'browser_scroll_collect', args: { direction: 'down' } },
  },
  {
    type: 'tool_result',
    text: 'Page: https://x.com/search?q=Hermes',
    extra: { event: 'tool_result' },
  },
];
const coldTrace = recoveryRuntime.coalesceToolActivityEntries(recoveredLegacyTrace);
assert.ok(coldTrace.some((entry) => entry.activity?.kind === 'operation'), 'cold recovery must not paint a raw tool_call block');
assert.ok(coldTrace.some((entry) => entry.activity?.kind === 'result'), 'cold recovery must not paint a raw tool_result block');
assert.ok(coldTrace.every((entry) => String(entry.text || '').length < 180), 'cold recovery placeholders must stay compact');
const coldMixedTrace = recoveryRuntime.coalesceToolActivityEntries([
  { type: 'think', text: 'Activating required tool categories', extra: { source: 'agent_progress', reasoningKind: 'summary' } },
  ...recoveredLegacyTrace,
]);
assert.equal(coldMixedTrace[0]?.type, 'think', 'cold recovery must leave model summaries as prose');
assert.equal(coldMixedTrace[0]?.text, 'Activating required tool categories', 'cold recovery must preserve the model summary text');
await recoveryRuntime.loadToolActivityFeature();
const readyTrace = recoveryRuntime.coalesceToolActivityEntries(recoveredLegacyTrace);
assert.ok(!readyTrace.some((entry) => entry.activity?.kind === 'operation'), 'completed recovery calls must use one visible row');
assert.ok(readyTrace.some((entry) => entry.activity?.kind === 'result'), 'ready recovery must use the live result renderer');
assert.equal(readyTrace.find((entry) => entry.activity?.kind === 'result')?.activity?.action, 'browser_scroll_collect', 'unnamed recovered results must attach to the preceding operation');
assert.match(router, /clientRequestId: runtime\?\.clientRequestId/, 'active runtime status must expose stable turn identity across reconnects');
assert.match(router, /router\.post\('\/api\/mobile\/chat\/reconcile\/:sessionId'/, 'mobile must have an explicit server reconciliation action');
assert.match(router, /mergeHistoryWithExistingMessageMetadata\(existingHistory, rawHistory, \{[\s\S]{0,100}preserveAllExisting: isMobileHistorySyncRequest\(req\)/, 'mobile history sync must merge into durable server history rather than replacing it');
assert.match(historyReconciliation, /const result = preserve \? \[\.\.\.base\] : \[\.\.\.mergedIncoming\]/, 'truncated mobile history must keep the durable server transcript as its ordering spine');
assert.match(historyReconciliation, /incomingByKey/, 'reconnect retries must dedupe stable client message identities');
assert.match(router, /MAIN_CHAT_ORPHAN_GRACE_MS/, 'ownerless stream/lease state must expire instead of blocking indefinitely');
assert.match(router, /mainChatTurnCoordinator\.discard\(sid\)/, 'reconciliation must discard both a stale lease and queued stale work');

assert.match(pages, /let mobileRecoveryInFlight = null/, 'mobile recovery must be single-flight');
assert.match(
  pages,
  /async function _reconcileMobilePendingApprovals\(\{ retry = true \} = \{\}\)/,
  'mobile must have one authoritative pending-approval reconciler',
);
assert.match(
  pages,
  /bus\.on\('ws:open', reconcile\)[\s\S]{0,260}addEventListener\('pageshow', reconcile\)[\s\S]{0,220}visibilitychange', reconcileWhenVisible/,
  'approval reconciliation must run after websocket recovery, bfcache restore, and foregrounding',
);
assert.match(
  pages,
  /const delay = \[400, 1200, 3000\]/,
  'a transient approval hydration failure must retry with bounded backoff',
);
assert.match(
  pages,
  /const reconcile = \(\) => \{\s*if \(!getDeviceToken\(\)\) return;/,
  'approval recovery must not poll protected APIs before a phone is paired',
);
assert.match(
  pages,
  /_getPendingApprovalsForSession\(_mobileApprovalSurfaceSessionId\(\)\)[\s\S]{0,420}!node\.closest\('#pm-global-approval-host'\)/,
  'pending approvals without an inline render host must use the standalone mobile sheet',
);
assert.match(
  pages,
  /const voiceRoute = String\(window\.location\?\.hash \|\| ''\)\.startsWith\('#mobile\/voice'\)[\s\S]{0,180}__pmVoice\?\.targetSessionId/,
  'the standalone approval surface must follow the selected voice target on the voice route',
);
assert.match(
  pages,
  /pending\.map\(\(approval\) => _renderMobileApprovalCard\(approval, \{ boxed: true \}\)\)\.join\(''\)/,
  'the standalone recovery sheet must expose every pending approval for the active session',
);
assert.doesNotMatch(
  pages,
  /__pmChat\.pendingApprovals\[sid\] = list\.slice\(-8\)/,
  'unresolved approvals must not be silently discarded by a client-side card cap',
);
assert.doesNotMatch(
  pages,
  /if \(_mobileBackgroundSpawnIdFromSessionId\(sid\)\) \{[\s\S]{0,220}return activeSid/,
  'an orphaned background approval must not be attached to whichever chat happens to be open',
);
assert.match(
  renderer,
  /_scheduleMobileThreadCacheSave\(sid\);\s*_renderMobileApprovalSheet\(\);/,
  'the deferred full chat renderer must restore the standalone approval fallback when needed',
);
assert.match(
  pages,
  /_reconcileMobilePendingApprovals\(\{ retry: true \}\)\.catch\(\(\) => \[\]\)/,
  'main-chat recovery must use the retrying approval reconciler instead of a one-shot silent fetch',
);
assert.match(
  pages,
  /wsEventBus\?\.on\?\.\('internal_watch_sse', onInternalWatchSse\)/,
  'mobile chat must consume the dedicated internal-watch stream immediately',
);
assert.match(
  pages,
  /if \(event === 'runtime_registered'\) \{[\s\S]{0,420}source: 'internal_watch'/,
  'an internal-watch runtime registration must immediately create a visible mobile working turn',
);
assert.match(
  pages,
  /scheduleMobileRunRecovery\(event === 'runtime_registered' \? 0 : 120, \{ force: true, fullRefresh: false \}\)/,
  'internal-watch events must recover through the durable main-chat stream instead of racing duplicate tool envelopes',
);
assert.match(
  pages,
  /\['voice_foreground_worker', 'internal_watch_review'\]\.includes/,
  'an internal-watch trace-only turn must not be folded into the prior assistant reply',
);
assert.match(
  router,
  /watchRuntime = reconciledTurn\.runtime\?\.source === 'internal_watch'/,
  'a message racing a server-started watch review must be admitted as a steer',
);
assert.match(
  router,
  /workflowLabel: 'Message during internal watch review'/,
  'watch-race steers must be persisted as visible durable user messages',
);
assert.match(pages, /reconcileMobileChatTurn\(busySessionId\)/, 'composer gating must consult authoritative server state before queueing behind local cache');
assert.ok(
  pages.indexOf('__pmChat.lastMobileSendAttempt = { key: sendAttemptKey, at: Date.now() };')
    < pages.indexOf('selectedGateway = await probeGateway(selectedGateway, { retryTransient: true });'),
  'mobile send admission must be claimed before the awaited gateway probe',
);
assert.match(pages, /const sendAttemptKey = `\$\{sendGatewayId\}\|\$\{msg\}\|\$\{files\.map/, 'duplicate-send admission must stay stable while a draft session is promoted on its gateway');
assert.match(pages, /previousSendAttempt\?\.key === sendAttemptKey[\s\S]{0,100}< 8000/, 'one physical iOS send must remain suppressed through session promotion');
assert.match(
  pages,
  /Commit and paint the user row before camera summarization[\s\S]{0,900}activeThread\.push\(optimisticUserTurn\)[\s\S]{0,160}renderThreadNow\(\)[\s\S]{0,500}_clearMobileBackgroundSpawnDockForSession/,
  'the optimistic user row must paint before optional mobile send preflight',
);
assert.match(router, /const assistantRequestIdentity =[\s\S]{0,260}clientRequestId:[\s\S]{0,9000}role: 'assistant',[\s\S]{0,100}\.\.\.assistantRequestIdentity/, 'canonical assistant history must retain the mobile request identity');
assert.match(
  pages,
  /const isPendingUser = msg\.role === 'user'[\s\S]{0,260}msg\._pmOptimistic === true[\s\S]{0,180}pendingUserAge < 45_000/,
  'recovery hydration must retain a recent optimistic user turn while server history catches up',
);
assert.match(
  pages,
  /const seenRequests = new Map\(\)[\s\S]{0,1600}const separatedByUser = list\.slice\(requestIndex \+ 1, i\)[\s\S]{0,300}continue;/,
  'assistant recovery dedupe must preserve later responses when a user turn separates a reused request identity',
);
assert.match(pages, /if \(requestIndex >= 0 && \(serverFinalPair \|\| _mobileMessagesRepresentSameTurn\(previousRequestTurn, msg\)\)\)/, 'request-id dedupe must verify compatible assistant content or an authoritative server-final pair');
assert.match(pages, /Request ids identify a transport run[\s\S]{0,360}aText\.startsWith\(bText\)/, 'transport request identity must not collapse distinct durable rows');
assert.match(pages, /const base = preserveLocalHistory\s*\? _mergeMobileHistoryRecords\(durableLocal, mapped, \{ appendOnlyNewer: true, serverAuthoritativeText: true \}\)/, 'painted transcript order must remain the hydration continuity spine while completed server text stays authoritative');
assert.match(pages, /preferIncoming && appendOnlyNewer[\s\S]{0,300}const nextAnchor = incoming\.slice\(incomingIndex \+ 1\)/, 'unmatched hydration rows must be placed next to matching transcript anchors');
assert.doesNotMatch(pages, /_mergeMobileHistoryRecords\(mapped, durableLocal, \{ sortByTimestamp: true \}\)/, 'mixed-clock hydration must never reorder the transcript by timestamp');
assert.match(
  pages,
  /if \(separatedByUser[\s\S]{0,240}requestId !== previousRequestId[\s\S]{0,180}!\(sameDurableId \|\| sameRequest \|\| sameTimestamp\)\)/,
  'a user turn or conflicting request must keep a later identical assistant response distinct',
);
assert.match(
  pages,
  /const \[reply\] = list\.splice\(assistantIndex, 1\);[\s\S]{0,100}list\.splice\(list\.indexOf\(user\) \+ 1, 0, reply\)/,
  'recovery must restore a request-owned user turn before its assistant response',
);
assert.match(
  mobileBadge,
  /onLostPointerCapture[\s\S]{0,360}onVisibilityChange/,
  'the tabbar gesture must cancel when pointer capture or page lifecycle state is lost',
);
assert.match(
  mobileCss,
  /\.pm-drawer\s*\{[\s\S]{0,220}width: var\(--pm-drawer-width\);[\s\S]{0,120}box-sizing: border-box;/,
  'drawer padding must remain inside the same width used to shift the app shell',
);
assert.match(
  mobileCss,
  /\.pm-msg\s*\{[\s\S]{0,160}width: fit-content;[\s\S]{0,120}max-width: min\(86%, calc\(100vw - 28px\)\)/,
  'the shared message row must retain the proven bounded fit-content sizing',
);
assert.match(
  mobileCss,
  /\.pm-msg\.from-user \.pm-bubble\s*\{[\s\S]{0,180}width: fit-content;[\s\S]{0,180}overflow-wrap: anywhere;/,
  'the user bubble must use the prior fit-content sizing and wrap within the row bound',
);
assert.match(api, /recoveryRetried = true/, 'a stale active-turn response may be recovered at most once');
assert.match(api, /reconcileMobileChatTurn\(sessionId\)/, 'stream transport must reconcile a stale 409 before retrying the idempotent request');
assert.match(pages, /createMobileStreamReceiptLedger/, 'mobile stream delivery must have a bounded receipt ledger');
assert.match(pages, /receipts\.has\(requestedSession, evt\)/, 'duplicate durable frames must be rejected before allocating a new assistant turn');
assert.match(pages, /_findMobileCompletedTurn\(activeThread, evt, requestedSession\)/, 'late frames must reconcile against the recently completed turn identity');
assert.match(pages, /_pmAbortAcknowledged/, 'expected aborts must have an idempotent terminal marker');
assert.match(pages, /aiTurn\._pmFinalReceived = true/, 'a displayed final response must become a monotonic recovery boundary');
assert.match(
  pages,
  /if \(targetAiTurn\?\._pmFinalReceived && _mobileAssistantHasVisibleAnswer\(targetAiTurn\)\)/,
  'a late disconnect callback must not replace an already-received final response',
);
assert.match(
  pages,
  /const active = msg\?\.streaming === true && msg\?\._pmFinalReceived !== true/,
  'the final frame must switch the work timer to its completed expandable state before transport cleanup',
);
assert.match(
  renderer,
  /const messageIsLive = m\.streaming === true && !terminalFrameReceived;[\s\S]{0,700}const completedTraceEntries = !messageIsLive \|\| traceFrozenForSteer \? _mobileWorkflowTraceEntriesForMessage\(m\) : \[\]/,
  'the deferred renderer must expose a final response or frozen pre-steer trace immediately',
);
assert.match(
  pages,
  /if \(applied === 'final' \|\| applied === 'done' \|\| applied === 'error'\) finishAiTurn\(\);/,
  'the foreground mobile SSE client must settle on the final frame instead of waiting for done',
);
assert.match(
  pages,
  /if \(applied === 'final' \|\| applied === 'done' \|\| applied === 'error'\) finishMobileSideTurn\(\);/,
  'the mobile side chat must persist the answer at the final frame boundary',
);
assert.match(
  renderer,
  /const terminalFrameReceived = message\?\._pmFinalReceived/,
  'agent bubbles must not keep rendering a terminal final frame as live work',
);
assert.match(
  pages,
  /aiTurn\._pmFinalReceived = true;[\s\S]{0,420}aiTurn\.workEndedAt = Number\(evt\.workEndedAt \|\| aiTurn\.workEndedAt \|\| Date\.now\(\)\)/,
  'the final frame must freeze the authoritative displayed work duration',
);
assert.match(
  pages,
  /if \(aiTurn\?\._pmFinalReceived && _mobileAssistantHasVisibleAnswer\(aiTurn\)\)/,
  'foreground recovery must preserve and finalize an already-received response',
);
assert.match(
  pages,
  /const isTerminalStreamEvent = \['final', 'done', 'error'\]\.includes[\s\S]{0,800}aiTurn\._pmFinalReceived === true/,
  'a terminal frame must still settle a turn when reconnect dedupe has already consumed its sequence',
);
assert.match(
  pages,
  /const isTerminalMainStreamEvent = \['final', 'done', 'error'\]\.includes[\s\S]{0,620}receipts\.has\(requestedSession, evt\)/,
  'the websocket/replay envelope must not discard the only terminal frame before the stream reducer sees it',
);
assert.match(
  pages,
  /aiTurn\.streaming\s*&&\s*aiTurn\._pmFinalReceived !== true\s*&&\s*_readMobileActiveRun\(actualSessionId\)\?\.disconnected/,
  'onDone recovery must not defer cleanup after the final boundary has arrived',
);
assert.match(
  pages,
  /case 'done':[\s\S]{0,900}aiTurn\._pmFinalReceived = true;/,
  'side-chat done frames must carry the same terminal marker as main-chat frames',
);
assert.doesNotMatch(pages, /status\?\.latestAssistant\?\.content/, 'session-wide text cannot prove completion');
assert.match(pages, /mobileRecoveryFinal\(recoveredSessionHistory, statusClientRequestId,[\s\S]{0,400}liveRow\.content = canonical;[\s\S]{0,100}finalizeMobileLiveAiTurn\(liveRow\)/,
  'recovery must install the request-owned durable answer before finalizing');
assert.match(
  pages,
  /sourceIsDurablyCompleted[\s\S]{0,700}target\.streaming = false/,
  'durable history must be authoritative over a stale local streaming flag',
);
assert.match(
  pages,
  /const staleActiveStatusAfterCompletedAnswer = status\?\.active === true/,
  'recovery must not revive a cached completed answer while the gateway is still unwinding its old runtime',
);
assert.match(
  pages,
  /latestUserAt <= latestAssistantCompletedAt \+ 1_000/,
  'stale active-status suppression must still allow a genuinely newer user turn',
);
assert.match(
  pages,
  /if \(next\.role === 'ai'[\s\S]{0,260}next\._pmFinalReceived === true[\s\S]{0,180}next\.streaming = false/,
  'cached terminal rows must remain completed during cold hydration',
);
assert.doesNotMatch(
  pages,
  /run\?\.busy \|\| run\?\.lastSeq > 0/,
  'hiding the app must not resurrect a completed run solely because it has an old stream sequence',
);
assert.match(
  api,
  /if \(!gotFinal\) cb\('onError', toChatStreamError\(err\)\)/,
  'SSE teardown after a final frame must not be reported as a disconnect',
);
assert.match(pages, /if \(!initialSessionLoadPending\)/, 'cold hydration and recovery must not start as competing loads');
assert.match(
  pages,
  /const canPreserveLocalTimeline = hasLocalLiveHistory && !localRunIdentityConflicts/,
  'recovery must recognize a richer local timeline that belongs to the active turn',
);
assert.match(pages, /mobileRecoveryOwners/, 'mobile recovery ownership must survive page rerenders within a tab');
assert.match(pages, /const isMobileRecoveryOwner = \(\) => !mobileRecoveryDisposed[\s\S]{0,160}mobileRecoveryOwners/, 'a stale page recovery must stop mutating the current chat');
assert.match(pages, /const mobilePageInstanceToken = `mobile_page_/, 'mobile page renders must have an instance ownership fence');
assert.match(pages, /const isCurrentMobilePage = \(\) => !mobilePageDisposed[\s\S]{0,180}mobilePageInstanceToken/, 'same-session remounts must invalidate stale initial hydration');
// The first page fetch is shared with the "Load earlier messages" retry (fix/mobile-chat-load).
assert.match(pages, /const fetchMobileFirstHistoryPage = \(\) => loadMobileChatSession\(requestedSession,/);
const initialHydrationStart = pages.indexOf('gatewayExecutionRefresh.then(fetchMobileFirstHistoryPage)');
const initialHydrationOwnerGuard = pages.indexOf('if (!isMobileRecoveryOwner()) return;', initialHydrationStart);
assert.ok(initialHydrationStart >= 0 && initialHydrationOwnerGuard > initialHydrationStart, 'initial session hydration must be owned by the current page recovery instance');
assert.match(pages, /function scheduleMobileRunRecovery\([\s\S]{0,260}if \(!isMobileRecoveryOwner\(\)\) return;/, 'a stale page recovery must not replace the current page timer');
assert.match(pages, /const startingWasBusy = startingRun\.busy === true \|\| !!remembered/, 'recovery must detect a new run that started while an older recovery request was awaiting');
assert.match(pages, /function _adoptMobileActiveRunState/, 'a tab observing another tab must adopt the server run identity before replay');
assert.match(pages, /const rememberedBusyRun = _readMobileActiveRun\(busySessionId\)/, 'composer admission must honor an active run remembered by another tab');
assert.match(pages, /const enqueueDurably = async \(sid, sessionBusy = locallyBusy\)/, 'durable enqueue must default to local busy state while accepting server-discovered busy state');
assert.match(pages, /clearRejectedAdmission\(recoveringExistingServerTurn\)[\s\S]{0,420}await enqueueDurably\(actualSessionId, recoveringExistingServerTurn\)/, 'a duplicate-tab admission race must durably queue with the server-discovered busy state');
assert.match(pages, /if \(!queued\) restoreRejectedMessage\(\)/, 'an unsuccessful admission-race queue attempt must keep the draft');
assert.match(pages, /const canonicalStreamAdopted = aiTurn && aiTurn\._pmAdmissionPending !== true/, 'a late canonical stream must protect its adopted assistant trace from 409 cleanup');
assert.doesNotMatch(pages, /title: 'Restoring active request'/, 'duplicate-tab admission must not render a second restoring assistant bubble');
assert.match(
  pages,
  /let shouldResetForReplay = !canPreserveLocalTimeline\s*&& \(fullRefresh \|\| isColdReopen \|\| force \|\| !hasLocalLiveHistory\)/,
  'foreground/full recovery must not destructively reset a valid local timeline',
);
assert.match(
  pages,
  /shouldResetForReplay = !canPreserveLocalTimeline;[\s\S]{0,180}replayAfter = 0/,
  'a replacement stream or replay gap must reset the sequence cursor without necessarily erasing visible history',
);
assert.match(
  router,
  /appendRuntimeNarrationBoundary\(runtimeProcessEntries, runtimeNarrationTail\)/,
  'durable runtime checkpoints must retain narration boundaries between tool groups',
);
assert.match(
  pages,
  /event === 'runner_idle'\s*&& status !== 'restarting'/,
  'runner idle must reconcile stale mobile activity without clearing a legitimate planned restart',
);
assert.match(
  pages,
  /const replay = await loadMobileChatStreamReplay\(requestedSession, 0\)/,
  'inactive recovery must request the canonical stream replay before deciding what to clear',
);
const inactiveReplayIndex = pages.indexOf('const replay = await loadMobileChatStreamReplay(requestedSession, 0)');
const inactiveClearIndex = pages.indexOf('_clearMobileLiveRunForSession(requestedSession);', inactiveReplayIndex);
assert.ok(inactiveReplayIndex >= 0 && inactiveClearIndex > inactiveReplayIndex, 'inactive recovery must inspect replay/history before clearing a cached streaming turn');
assert.match(
  pages,
  /export function shouldHoldStreamingTurn\([\s\S]{0,900}if \(replayStillActive\) return true;[\s\S]{0,400}if \(gatewayRestartContinuity\) return true;/,
  'an inactive or recovered read must preserve the visible turn until durable completion is proven, and a planned restart must extend the hold rather than release it',
);
assert.doesNotMatch(
  pages,
  /localTurnStreaming && !completedDurableTurn && !gatewayRestartContinuity/,
  'gatewayRestartContinuity must never cancel the streaming hold: that tears down the row before the resume can reattach',
);
assert.match(
  pages,
  /if \(holdStreamingTurn\(\{ replayStillActive, localTurnStreaming: localAiTurn\?\.streaming, completedDurableTurn, gatewayRestartContinuity \}\)\)/,
  'mobile recovery must route the hold decision through the shared restart-continuity policy',
);
assert.match(pages, /const localThreadBeforeClear = localThread\.slice\(\)/, 'inactive recovery must snapshot the live array before destructive cleanup');
assert.match(
  pages,
  /const merge = resolveRestartMerge\(\{[\s\S]{0,320}completedDurableTurn,[\s\S]{0,320}gatewayRestartContinuity,/,
  'inactive recovery must merge the pre-clear snapshot for planned gateway restart continuity',
);
assert.match(
  pages,
  /function _mergeMobileGatewayRestartContinuity\(mapped, local\)[\s\S]{0,1900}nextUserAt[\s\S]{0,1300}serverRows\.splice\(terminalIndex, 1\)/,
  'planned gateway restart recovery must coalesce the matching earlier row even after a later user turn',
);
assert.match(
  pages,
  /const localBeforeRefresh = Array\.isArray\(__pmChat\.threads\?\.\[sid\]\) \? __pmChat\.threads\[sid\]\.slice\(\) : \[\]/,
  'restart notifications must snapshot the local row before clearing the live array',
);
assert.doesNotMatch(pages, /localAiTurn\?\.streaming && !completedDurableTurn && status\?\.recovered !== true/, 'recovered status must not authorize dropping the visible live turn');
assert.match(pages, /const recoveryStartedAt = Number\([\s\S]{0,260}localAiTurn\?\.timestamp/, 'inactive recovery must scope durable-history completion to the recovered turn boundary');
assert.match(router, /stream: reconciliation\.stream \? \{[\s\S]{0,300}lastSeq:/, 'run status must expose the canonical stream cursor for cross-tab recovery');
assert.match(pages, /addEventListener\('pageshow', runRecoveryOnReturn\)/, 'bfcache/app resume must trigger recovery');
assert.match(pages, /_saveMobileThreadCache\(requestedSession, _activeMobileThread\(\)\)/, 'recovered live trace must survive a hard reload');
assert.match(
  pages,
  /_clientRequestId: String\(m\?\._clientRequestId \|\| m\?\.clientRequestId \|\| ''\)\.trim\(\) \|\| undefined/,
  'server history hydration must preserve the request identity of steer continuations',
);
assert.match(pages, /function _mobileHistoryPageIsPartial\(session, history = \[\]\)/, 'mobile recovery must recognize bounded gateway history pages');
assert.match(pages, /preserveLocalHistory: _mobileHistoryPageIsPartial\(session, history\)/, 'bounded recovery pages must preserve the existing local transcript');
assert.match(pages, /function _mobileHistoryHasProtectedLocalContinuity\(messages = \[\]\)/, 'mobile recovery must identify local live/final continuity markers');
assert.match(
  pages,
  /_appendMobileLiveTrace\(message, 'preamble', text,[\s\S]{0,180}reasoningKind: 'full_thought'/,
  'mobile preamble text must be cached as a durable full thought',
);
assert.match(
  pages,
  /event === 'token_narration_boundary'[\s\S]{0,700}source: 'agent_thought'[\s\S]{0,180}reasoningKind: 'full_thought'/,
  'mobile recovery must restore narration boundaries as full commentary rather than summary rows',
);
assert.match(pages, /localRows\.length > durableServerCount/, 'mobile recovery must retain a richer local transcript over a shorter server snapshot');
assert.match(pages, /_mobileShouldPreserveLocalHistoryContinuity\(mapped, durableLocal\)/, 'mobile history hydration must guard against stale snapshot replacement');
assert.match(
  pages,
  /const preserveLocalHistory = durableLocal\.length > 0 \|\| options\.preserveLocalHistory === true/,
  'mobile snapshot reconciliation must never remove durable rows that are already visible',
);
assert.match(api, /let _sessionCacheGeneration = 0/, 'mobile session cache invalidation must have a generation fence');
assert.match(api, /cacheGeneration === _sessionCacheGenerationFor\(sid, gatewayScope\)/, 'invalidated in-flight session responses must not repopulate the cache');
assert.match(api, /const requestPrefix = `\$\{scope\}:\$\{sid\}:`/, 'session invalidation must detach stale in-flight request coalescing');
assert.match(pages, /mergeOlderHistory: _mergeMobileHistoryPageWithCurrent/, 'mobile older paging must use a non-destructive prepend merge');
assert.match(
  voiceRuntime,
  /function _findMobileRecoverableAssistantTurn[\s\S]{0,700}messageKind \|\| ''\)\.trim\(\) === 'steer_continuation'/,
  'the Voice runtime must resolve the durable post-steer assistant before creating another bubble',
);
assert.match(
  voiceRuntime,
  /messageKind: 'steer_continuation'[\s\S]{0,500}messageId: continuationRequestId[\s\S]{0,500}_clientRequestId: continuationRequestId/,
  'a steer must create a durable request-owned continuation turn',
);
const sameTurnStart = pages.indexOf('function _mobileMessagesRepresentSameTurn');
const workflowIdentityCheck = pages.indexOf('const aWorkflowPart = String(a.workflowPart', sameTurnStart);
const requestIdentityCheck = pages.indexOf('if (aRequest || bRequest)', sameTurnStart);
assert.ok(
  sameTurnStart >= 0 && workflowIdentityCheck > sameTurnStart && requestIdentityCheck > workflowIdentityCheck,
  'workflow segment identity must be checked before a shared runtime request ID',
);
assert.match(
  pages,
  /String\(msg\._clientRequestId \|\| ''\)\.trim\(\) === candidateRequestId\s*&& _mobileMessagesRepresentSameTurn\(msg, candidate\)/,
  'a completed pre-steer assistant must not evict a pending continuation with the same request ID',
);
assert.match(
  pages,
  /_clearRecoveredMobileChatError\(aiTurn\);[\s\S]{0,520}aiTurn\.streaming = true/,
  'live frames must clear the connection placeholder and revive the existing continuation in place',
);
assert.match(pages, /\.filter\(_isMobileMessageCacheable\)/, 'in-progress trace messages must be cacheable');
assert.doesNotMatch(
  pages,
  /activeSessionId \|\| ''\) === sid \|\| location\.hash\.startsWith\('#mobile\/chat'\)/,
  'background delivery notifications must not select their source session',
);
assert.match(
  pages,
  /sid === requestedSession && sid === activeSid/,
  'voice and tool updates must render only for the still-active session',
);
assert.doesNotMatch(
  pages,
  /if \(detail\?\.force === true\) \{[\s\S]{0,240}activeSessionId = sid/,
  'forced background renders must not change the selected chat',
);
assert.match(
  pages,
  /if \(sid === MOBILE_CHAT_SESSION_ID\) \{[\s\S]{0,320}startup_notification_ack[\s\S]{0,120}return;/,
  'legacy mobile_default restart notifications must be acknowledged without hydrating hidden history',
);
assert.match(
  pages,
  /const preserveActiveTurn = isDevApply && hasActiveTurn;[\s\S]{0,100}if \(!preserveActiveTurn\) _clearMobileLiveRunForSession\(sid\)/,
  'a no-restart dev apply notification must not finalize an active mobile turn',
);
assert.match(
  pages,
  /if \(liveIndex >= 0\) __pmChat\.threads\[sid\]\.splice\(liveIndex, 0, statusMessage\)/,
  'a dev apply status must render immediately before its continuing tool-stream turn',
);
assert.match(
  renderer,
  /currentBubble\.querySelectorAll\('img\[src\]'\)[\s\S]{0,320}stableImageNodes\.set\(src, nodes\)/,
  'deferred streaming bubble patches must retain already-decoded image nodes',
);
assert.match(
  renderer,
  /stable\.isConnected === false\) node\.replaceWith\(stable\)/,
  'deferred streaming repaint must restore stable image nodes synchronously',
);
{
  const { document } = parseHTML('<!doctype html><html><body><main id="thread"><article data-pm-row-key="settled" data-pm-row-signature="1"><img src="stable.png"></article><article data-pm-row-key="active" data-pm-row-signature="1">working</article></main></body></html>');
  const thread = document.getElementById('thread');
  const settledRow = thread.children[0];
  const decodedImage = settledRow.querySelector('img');
  const stats = reconcileKeyedTimelineRows(thread, '<article data-pm-row-key="settled" data-pm-row-signature="1"><img src="stable.png"></article><article data-pm-row-key="active" data-pm-row-signature="2">done</article>');
  assert.equal(thread.children[0], settledRow, 'settled keyed rows must survive an active-row commit');
  assert.equal(thread.querySelector('img'), decodedImage, 'decoded images in settled rows must retain DOM identity');
  assert.equal(stats.updated, 1, 'a terminal transition must update only the active row');
}
assert.match(
  pages,
  /if \(restartSessionId === MOBILE_CHAT_SESSION_ID\) \{[\s\S]{0,320}_ensureDurableMobileVoiceSession/,
  'mobile slash restart must promote the draft to a durable session first',
);
assert.match(api, /pinnedAt: Number\(s\?\.pinnedAt \|\| 0\) \|\| null/, 'mobile session summaries must retain the durable pinnedAt field');
assert.match(shell, /_migrateLegacyPinnedSessionsToServer[\s\S]{0,900}body: JSON\.stringify\(\{ pinned: true \}\)/, 'legacy local mobile pins must migrate to durable session pins');
assert.match(shell, /async function _togglePin[\s\S]{0,900}method: 'PATCH'[\s\S]{0,180}pinned: nextPinned/, 'mobile pin toggles must persist through the session PATCH endpoint');
assert.match(sessionStore, /if \(!!aPinned !== !!bPinned\) return bPinned \? 1 : -1/, 'durable pinned sessions must sort ahead of ordinary session pagination');
assert.match(
  settingsRouter,
  /if \(previousSessionId === 'mobile_default'\) \{[\s\S]{0,360}touchSession\(previousSessionId, \{ channel: 'mobile'/,
  'the gateway must rotate legacy mobile_default restart targets to real mobile sessions',
);
assert.match(
  settingsRouter,
  /sessionId: previousSessionId/,
  'the restart endpoint must report the effective durable target session',
);

const reloadCoordinator = read('web-ui/src/features/chat/app-reload-coordinator.js');
assert.match(ws, /from '\.\/features\/chat\/app-reload-coordinator\.js'/, 'explicit reload must go through the shared reload coordinator');
assert.match(reloadCoordinator, /GUARD_KEY = 'pm_reload_pending_until'/, 'explicit reload must coordinate with service-worker takeover');
assert.match(index, /if \(window\.pmIsReloadGuardActive\(\)\) return;[\s\S]{0,400}if \(parsed > Date\.now\(\)\) return;/, 'controllerchange must suppress a duplicate pending reload (coordinator guard, with a legacy-format fallback)');
assert.match(gatewayServer, /type: 'gateway_heartbeat'/, 'gateway must send application-level WebSocket heartbeats');
assert.match(ws, /_WS_STALE_AFTER_MS/, 'client must track an inbound-silence threshold');
assert.match(ws, /type: 'ws:stale'/, 'client must report and replace an OPEN-but-silent WebSocket');
assert.match(ws, /connectWS\(\{ force: true, timeoutMs: 6000 \}\)/, 'stale sockets must reconnect immediately');
assert.match(broadcaster, /gateway-event-loop-stalls\.ndjson/, 'gateway must retain event-loop stall diagnostics');
assert.match(auditMaterializer, /fork\(__filename/, 'audit materialization must run in a disposable child process outside the gateway');
assert.match(auditMaterializer, /prometheus_audit_materializer/, 'audit child must have an explicit process entrypoint');
assert.match(auditMaterializer, /--max-old-space-size=/, 'audit child must have an explicit heap cap');

console.log('[mobile-chat-recovery] recovery/replay/reload contract passed');

// Exercise actual mobile mic handlers with deterministic browser event ordering.
{
  const runtime = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
  const code = runtime.slice(runtime.indexOf('let chatSpeech = null;'), runtime.indexOf('const cleanupChatPageBeforeDictation'));
  let tap, current, blocked, listening = false, fail = false;
  const timers = new Map();
  const input = { value: '', focus() {} };
  const noop = () => {};
  const {createVoiceInput} = await import('../web-ui/src/voice/voice-input.js');
  const voiceInput = createVoiceInput({navigator:{language:'en'},localStorage:{getItem:()=>null}});
  class Speech extends EventTarget {
    start() { current = this; if (fail) throw Error('busy'); }
    abort() { this.stop(); }
    stop() { this.dispatchEvent(new Event('end')); this.onend(); }
  }
  const env = {
    input, voiceInput, navigator: { language: 'en' }, window: { webkitSpeechRecognition: Speech },
    micBtn: { addEventListener(_, fn) { tap = fn; }, classList: { add() { listening = true; }, remove() { listening = false; } } },
    registerReloadBlocker(fn) { blocked = fn; }, pmToast: noop, clearComposerControlHold: noop,
    syncComposerAfterProgrammaticTextChange: noop, updateComposerExpandedState: noop,
    createDictationAccumulator: () => ({ update: x => x }), messageComposerEdit: true,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
  };
  const send = Function(...Object.keys(env), `let resetChatDictationComposerState; ${code}\nreturn resetChatDictationComposerState;`)(...Object.values(env));
  const tick = () => { assert.equal(timers.size, 1); const [fn] = timers.keys(); timers.delete(fn); fn(); };
  const idle = () => { assert.equal(blocked(), false); assert.equal(listening, false); assert.equal(timers.size, 0); };
  tap(); current.onstart(); current.onresult({ results: 'one' }); tap(); idle();
  tap(); current.onstart(); current.onresult({ results: 'two' }); assert.equal(input.value, 'two'); send(); idle();
  for (const error of ['audio-capture', 'not-allowed', 'network', 'aborted']) {
    tap(); const old = current; old.abort = noop; old.onerror({ error }); idle();
    tap(); assert.notEqual(current, old); current.onstart(); old.onend(); old.onresult({ results: 'late' });
    assert.equal(input.value, 'two'); assert.equal(listening, true); send(); idle();
  }
  fail = true; tap(); await Promise.resolve(); idle(); fail = false; tap(); tick(); idle();
  tap(); current.onstart(); current.onerror({ error: 'no-speech' }); tick(); current.onstart();
  current.onend(); tick(); current.onstart(); current.onresult({ results: 'again' });
  assert.equal(input.value, 'again'); send(); idle();
}

// A focused WebKit tap may not generate a compatibility click after pointerdown.
{
  const runtime = read('web-ui/src/mobile/mobile-chat-page-runtime.js');
  const start = runtime.indexOf('for (const control of [attachBtn, micBtn])');
  assert.ok(start > 0);
  const handlers = {};
  let clicks = 0, prevented = 0;
  const mic = { addEventListener(k, f) { handlers[k] = f; }, click() { clicks++; } };
  const input = {};
  Function('attachBtn','micBtn','input','document',runtime.slice(start,runtime.indexOf('preserveComposerFocusOnPointer(attachBtn', start)))(null,mic,input,{activeElement:null});
  const finger = {identifier:1,clientX:10,clientY:20};
  const down = () => handlers.touchstart({touches:[finger]});
  const up = (x=10) => handlers.touchend({changedTouches:[{...finger,clientX:x}],touches:[],cancelable:true,preventDefault(){prevented++;}});
  down(); up(); up(); down(); handlers.touchcancel(); up(); down(); up(40);
  assert.equal(clicks,1); assert.equal(prevented,2);
}
