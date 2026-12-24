import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readPageSource(path.join(root, relative));
const pages = [
  read('web-ui/src/mobile/mobile-pages.js'),
  read('web-ui/src/mobile/mobile-chat-page-runtime.js'),
].join('\n');
const renderer = [
  read('web-ui/src/mobile/mobile-chat-renderer-runtime.js'),
  read('web-ui/src/mobile/mobile-chat-message-renderer.js'),
].join('\n');
const activity = read('web-ui/src/tool-activity.js');
const connectorLogo = read('web-ui/src/features/connectors/connector-logo-runtime.js');
const chatCss = read('web-ui/src/styles/mobile-composer-stack.css');
const mobileCss = [
  read('web-ui/src/styles/mobile.css'),
  read('web-ui/src/styles/mobile-shell.css'),
].join('\n');

const { mobileReasoningSummaryTitle } = await import(pathToFileURL(path.join(root, 'web-ui/src/mobile/mobile-reasoning-summary-fold.js')).href);
assert.equal(mobileReasoningSummaryTitle([{ text: '**Inspecting the renderer**\nbody' }, { text: '**Newest heading**' }]), 'Newest heading', 'the newest safe summary heading must title its tool phase');
assert.equal(mobileReasoningSummaryTitle([]), '', 'an empty summary list must yield no title');
assert.match(renderer, /function _mobileTracePresentationEntries\(/, 'legacy progress prose must be normalized into activity thoughts');
assert.doesNotMatch(pages, /function _mobileTracePresentationEntries\(/, 'chat activity presentation must stay out of the static page chunk');
assert.match(renderer, /<div class="pm-trace-thought-group"/, 'assistant commentary remains an ordinary visible activity block');
assert.doesNotMatch(renderer, /<details class="pm-trace-thought-group"/, 'reasoning summaries must render as visible text, never a second collapsed disclosure');
assert.doesNotMatch(renderer, /<summary>Working for \$\{escapeHtml\(_formatMobileWorkDuration\(durationMs\)\)\}<\/summary>/, 'no nested per-summary Working-for header');
assert.doesNotMatch(pages, /function _renderMobileGroupedTrace\(/, 'grouped trace rendering must stay in the lazy renderer');
assert.match(pages, /_pmLiveActivityCompleted = true/, 'the renderer must know when a live turn crossed its final frame');
assert.match(renderer, /visibleKinds = null, openThoughts = false/, 'trace rendering must support thought and tool filtering');
assert.match(renderer, /const completedTraceHtml = hasCompletedTrace && renderCompletedTraceNow[\s\S]{0,120}_renderMobileGroupedTrace\(completedTraceEntries, \{ streaming: false \}\)/, 'completed turns must render one unified trace payload on demand');
assert.match(renderer, /data-trace-completed="1"\$\{renderCompletedTraceNow[\s\S]{0,100}\$\{completedTraceHtml\}/, 'completed thoughts and tools must share the lazy collapsed trace drawer');
assert.match(renderer, /function _materializeMobileCompletedTrace\(drawer\)/, 'completed trace disclosure must materialize its content when opened');
assert.doesNotMatch(renderer, /pm-trace-thoughts-visible|liveCompletionThoughts/, 'completed thoughts must not remain outside the collapsed trace drawer');
assert.match(renderer, /group\.kind === 'thought' \|\| group\.kind === 'thought-summary'/, 'thought summaries and paragraph thoughts must render as distinct groups');
assert.match(renderer, /const isSummaryThought = group\.kind === 'thought-summary'/, 'summary thought disclosure state must be explicit');
assert.match(renderer, /const summaryMarkup = progressSummary && !group\.entries\.some/, 'summary headings must not duplicate visible prose');
assert.doesNotMatch(renderer, /`Thought\$\{duration/, 'generic Thought duration labels must stay removed');
assert.doesNotMatch(renderer, /: 'Thought';/, 'generic Thought labels must stay removed');
assert.match(renderer, /Prefer it over the[\s\S]{0,180}durable reasoning-summary journal/, 'live progress must own the active summary label');
assert.match(renderer, /latestToolGroupIndex === groups\.length - 1/, 'only the current trailing tool group may own live summary presentation');
assert.doesNotMatch(renderer, /if \(isMutableProgress && activeToolGroup\)/, 'safe provider summaries are mutable headers and must not split a stable tool phase (only real commentary, vision, or compaction boundaries split)');
assert.doesNotMatch(renderer, /const pendingSummary = previous\?\.kind === 'thought-summary'/, 'narration must remain inline outside the following tool disclosure');
assert.match(renderer, /const reasoningTitle = isLiveCurrent \? mobileReasoningSummaryTitle\(group\.reasoningEntries\) : '';/, 'live tool groups prefer the reasoning-summary title; finished groups use the normal tool summary (Raul, 2026-11-12)');
assert.match(renderer, /const progressSummary = reasoningTitle\s+\|\| _mobileTraceProgressSummary\(toolOnlyEntries\)/, 'tool groups fall back to their own progress summary, excluding reasoning entries');
assert.match(renderer, /const toolBodyEntries = visibleEntries;/, 'safe summary bodies must be visible inside their tool phase');
assert.match(renderer, /String\(extra\.source \|\| entry\?\.source \|\| ''\)\.toLowerCase\(\) !== 'agent_progress'/, 'recovered summaries must retain their model-progress ownership');
assert.match(renderer, /pm-trace-tool-icon\$\{isLiveCurrent \? ' is-live' : ''\}/, 'active tool rows must expose a live status indicator');
assert.match(renderer, /renderToolActivityIcon\(\{ family: 'tool', key: 'tool\.summary' \}/, 'collapsed tool summaries must use the shared wrench icon');
assert.match(renderer, /pm-trace-tool-chevron/, 'tool summaries must retain a visible expansion affordance beside the wrench');
assert.match(pages, /reasoningKind:[\s\S]{0,220}'full_thought'/, 'curated paragraph thoughts must be tagged separately from summaries');
assert.match(pages, /source: 'agent_thought',[\s\S]{0,100}reasoningKind: 'full_thought'/, 'assistant prose moved into the live trace must remain a visible full thought');
assert.match(pages, /message\._pmTraceThoughtProbe = \{[\s\S]{0,220}extra: probe\.extra/, 'thought probe buffering must preserve presentation metadata');
assert.match(pages, /_pmAbortRequested = true/, 'expected user aborts must be marked before transport teardown');
assert.match(pages, /_isMobileRuntimeAbortEvent/, 'late runtime abort frames must use the existing stopped turn');
assert.match(pages, /_installMobileTimestampReveal\(sideThreadEl/, 'background detail threads must wire work-timer disclosure');
assert.match(renderer, /else if \(completedTraceHtml\)[\s\S]{0,220}data-trace-completed="1"/, 'the recovered agent trace must remain in its collapsible drawer');
assert.match(renderer, /const enteredCompletedTraceLayout = !currentHasCompletedTraceLayout && nextHasCompletedTraceLayout/, 'completion must detect the live-to-collapsed trace layout boundary');
assert.match(renderer, /if \(finalizedThisPatch \|\| enteredCompletedTraceLayout\)/, 'completion must close tool groups at the final-frame layout boundary');
assert.match(renderer, /if \(!enteredCompletedTraceLayout[\s\S]{0,220}_patchMobileLiveTraceTimeline/, 'completion must not merge the old live timeline into the new thought timeline');
assert.match(renderer, /details class="pm-trace-tool-group"/, 'tool phases must remain the collapsible activity surface');
assert.match(renderer, /inlineActivityVisible/, 'the foreground progress dock must defer to the inline activity stream');
assert.match(renderer, /host\.hidden = !state\?\.message \|\| inlineActivityVisible/, 'the duplicate foreground progress pill must hide once inline activity exists');
assert.match(renderer, /aria-busy="true"/, 'streaming final responses must expose their busy state');
assert.match(activity, /tool-activity-status-icon/, 'tool results must expose a compact status indicator');
assert.match(activity, /export function renderToolActivityIcon/, 'tool rows must expose the shared icon renderer');
assert.match(activity, /data-tool-icon/, 'tool icons must identify their mapped category');
assert.match(activity, /renderConnectorLogo\(activity, esc\)/, 'tool icons must prefer a connector logo when one is available');
assert.match(connectorLogo, /github:\s*'github'/, 'GitHub must use the bundled connector logo');
assert.match(connectorLogo, /vercel:\s*'vercel'/, 'Vercel must use the bundled connector logo');
assert.match(connectorLogo, /connectorIdFromCandidate/, 'connector tool names and explicit connector ids must resolve through one helper');
assert.match(activity, /state === 'succeeded' \? ''/, 'successful tool rows must not render a repeated checkmark');
assert.match(chatCss, /\.pm-trace-thought-group/, 'thought disclosure styling must be present in the chat component owner');
assert.match(chatCss, /\.pm-trace-thought-body[\s\S]*?width:\s*100%[\s\S]*?margin-left:\s*0/, 'thought body must remain full width without a nested rail');
assert.doesNotMatch(chatCss, /\.pm-trace-thought-body[\s\S]{0,260}border-left:\s*3px/, 'thought body must not render a left rail');
assert.doesNotMatch(mobileCss, /\.pm-trace-tool-group\s*\{[\s\S]{0,180}border-left:/, 'tool groups must not render a left rail');
assert.doesNotMatch(mobileCss, /\.pm-trace-tool-body \.tool-activity-entry\s*\{[\s\S]{0,220}border-left:/, 'tool entries must not render a left rail');
assert.doesNotMatch(mobileCss, /\.pm-live-segment\s*\{[\s\S]{0,180}border-left:/, 'live trace entries must not render a left rail');
assert.doesNotMatch(chatCss, /pm-trace-thought-chevron/, 'thoughts must not render a collapse chevron');
assert.match(chatCss, /\.pm-trace-compaction\s*\{/, 'chat-owned compaction styling must stay with the activity component owner');
assert.match(chatCss, /\.pm-trace-tool-body \.tool-activity-status-icon/, 'tool-result status styling must be scoped to the activity stream');
assert.match(chatCss, /phosphor-circle-notch\.svg/, 'live activity spinners must use the packaged icon asset');
assert.match(chatCss, /@keyframes pm-trace-loading-icon-rotate[\s\S]*?rotate: 360deg/, 'live activity spinners must animate as a centered rotation');
assert.match(renderer, /class="t-think" data-pm-trace-summary-key=/, 'live tool summaries must use the two-layer thinking-state markup');
assert.match(chatCss, /\.pm-trace-tool-group\[data-pm-trace-live-current="1"\] \.t-think-text::before/, 'active tool summaries must use the live shimmer treatment');
assert.match(chatCss, /\.pm-trace-tool-group\[data-pm-trace-live-current="1"\] \.t-think-text::before[\s\S]*?content:\s*attr\(data-text\)[\s\S]*?background-image:\s*linear-gradient\(/, 'active tool summaries must clip an explicit shimmer gradient to the current label');
assert.match(chatCss, /\.pm-trace-tool-group:not\(\[data-pm-trace-live-current="1"\]\) \.t-think-text::before/, 'completed tool summaries must disable the shimmer layer');
assert.match(chatCss, /\.t-think-text\.is-exit[\s\S]*?transform:\s*translateY\(-8px\)[\s\S]*?filter:\s*blur\(2px\)/, 'outgoing thinking labels must exit upward with blur');
assert.match(renderer, /animateThinkingTextSwap\(node, previousLabel\)/, 'mobile summary updates must use the outgoing/incoming thinking transition');
assert.match(chatCss, /tool-activity-status-icon\[data-status="failed"\]::before/, 'failed tool status marks must be geometrically centered');
assert.match(mobileCss, /--pm-chat-font:\s*var\(--pm-font\)/, 'chat surfaces must use the mobile font token');
assert.match(mobileCss, /\.pm-bubble\s*\{[\s\S]*?font-family:\s*var\(--pm-chat-font\)/, 'user and assistant bubbles must share the chat font');
assert.match(mobileCss, /\.pm-trace-timeline\s*\{[\s\S]*?gap:\s*2px[\s\S]*?margin-top:\s*2px/, 'trace groups must use the compact transition rhythm');
assert.match(mobileCss, /\.pm-thinking-dots\s*\{[\s\S]*?margin-top:\s*2px[\s\S]*?padding-top:\s*0/, 'thinking dots must align with the trace rhythm');
assert.match(chatCss, /\.pm-trace-thought-body \.pm-live-prose[\s\S]*?font-family:\s*var\(--pm-chat-font\)[\s\S]*?font-size:\s*var\(--pm-chat-reading-size\)/, 'visible thought prose must use the shared chat metrics');
assert.match(chatCss, /\.pm-trace-thought-body \.pm-live-prose[\s\S]*?margin:\s*0[\s\S]*?font-size:\s*var\(--pm-chat-reading-size\)[\s\S]*?font-weight:\s*420/, 'visible thought prose must match final-response typography');
assert.match(mobileCss, /\.pm-trace-tool-summary strong[\s\S]*?font-family:\s*var\(--pm-chat-font\)[\s\S]*?font-size:\s*13px[\s\S]*?font-weight:\s*650/, 'tool summaries must use the stronger chat typography');
assert.match(mobileCss, /\.pm-trace-tool-summary strong[\s\S]*?color:\s*var\(--pm-muted\)/, 'inactive tool summaries must use the same muted gray token as their tool icon');
assert.match(mobileCss, /\.pm-trace-tool-body \.tool-activity-connector-logo[\s\S]*?width:\s*1\.08em[\s\S]*?height:\s*1\.08em/, 'connector logos must stay aligned while being slightly larger than regular tool icons');

console.log('[mobile-agent-activity-ui] live thoughts, collapsed tools, terminal status, and streaming response contract passed');
