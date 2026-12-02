/**
 * One-pass native chat title: gateway/provider-boundary fixture.
 *
 *   npx tsx src/gateway/one-pass-chat-title.regression.ts
 *
 * Drives the REAL runInteractiveTurn -> handleChat path (chat.router wiring,
 * main-chat stream, post-turn queue, session persistence, broadcastWS fan-out)
 * against a scripted provider installed through the factory test seam. Only
 * the model and one stubbed tool are fake. All state lives in a throwaway temp
 * data dir; no user data, config or credentials are read, and the evidence
 * JSON is written under os.tmpdir() (never into the workspace or live data).
 *
 * Protocol (turn-specific opt-in): an eligible chat turn asks the model to
 * start its normal reply with `[[prom-title:Topic]]\n`. The gateway strips that
 * line from streamed tokens, the final reply and the persisted transcript,
 * applies the title once and never runs a second title inference.
 *
 * Provider-boundary counters per turn:
 *   chat()     = main reply rounds (direct = 1, normal tool loop = 2)
 *   generate() = standalone side-channel inference (the legacy title call)
 * Tokens are streamed in 3-char chunks so the marker is split across deltas.
 *
 * Env: ONE_PASS_TITLE_MODE=baseline asserts the pre-change behaviour (one
 * standalone generate() per eligible turn); run it against the pre-change tree
 * to prove the counter detects the second inference. ONE_PASS_TITLE_EVIDENCE
 * overrides the evidence path ('0' disables it).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ChatOptions, ChatResult, GenerateResult } from '../providers/LLMProvider';
import type { ScriptStep } from '../testing/replay/scripted-provider';
import type { TurnOrigin } from './session';

const MODE = String(process.env.ONE_PASS_TITLE_MODE || 'target').trim().toLowerCase() === 'baseline' ? 'baseline' : 'target';
const MARKER_RE = /\[\[\s*prom-title\s*:/i;
const OPT_IN_RE = /prom-title/i;
const CHUNK = 3;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-one-pass-title-'));
const workspace = path.join(root, 'workspace');
const skillsDir = path.join(root, 'skills');
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(skillsDir, { recursive: true });
for (const key of ['PROMETHEUS_APP_DATA_DIR', 'PROMETHEUS_DATA_DIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME']) process.env[key] = root;
process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
process.env.PROMETHEUS_MODEL_CALL_WORKERS = '0';
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY']) delete process.env[key];

// require (not import()) keeps a single module graph under tsx; see src/testing/replay/README.md.
const { ScriptedProvider } = require('../testing/replay/scripted-provider') as typeof import('../testing/replay/scripted-provider');

/** Scripted model that streams in small chunks and counts every backend entry point. */
class CountingProvider extends ScriptedProvider {
  readonly generatePrompts: string[] = [];
  constructor(script: ScriptStep[]) {
    super(script, { onExhausted: 'throw' });
  }
  async chat(messages: ChatMessage[], model: string, options?: ChatOptions): Promise<ChatResult> {
    const sink = options?.onToken;
    const chunked = sink ? { ...options, onToken: (text: string) => { for (let i = 0; i < text.length; i += CHUNK) sink(text.slice(i, i + CHUNK)); } } : options;
    return super.chat(messages, model, chunked);
  }
  async generate(prompt: string): Promise<GenerateResult> {
    this.generatePrompts.push(String(prompt || ''));
    // Distinctive output so a legacy second inference is visible in the title.
    return { response: '[Title:Legacy Second Inference]' };
  }
}

type Frame = Record<string, unknown>;

interface ScenarioRun {
  id: string;
  sessionId: string;
  chatCalls: number;
  generateCalls: number;
  generatePromptHead: string[];
  optInPerRequest: boolean[];
  tokenDeltas: number;
  resultText: string;
  noResultFailure: string;
  sseTokenText: string;
  sseEvents: string[];
  sseTitleEvents: Frame[];
  wsTitleFrames: Frame[];
  markerLeaks: string[];
  persistedAssistant: string;
  diskHasMarker: boolean;
  titleBefore: string;
  titleAfter: string;
  lockedAfter: boolean;
  dispatched: string[];
  error: string | null;
  elapsedMs: number;
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? (value as Frame)[key] : undefined;
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

async function main(): Promise<void> {
  const restore = silence();
  const factory = require('../providers/factory') as typeof import('../providers/factory');
  const router = require('./routes/chat.router') as typeof import('./routes/chat.router');
  const { SkillsManager } = require('./skills-runtime/skills-manager') as typeof import('./skills-runtime/skills-manager');
  const executor = require('./agents-runtime/subagent-executor') as typeof import('./agents-runtime/subagent-executor');
  const sessionApi = require('./session') as typeof import('./session');
  const { flushPostTurnJobs } = require('./chat/post-turn-queue') as typeof import('./chat/post-turn-queue');
  const broadcaster = require('./comms/broadcaster') as typeof import('./comms/broadcaster');
  router.initChatRouter({ skillsManager: new SkillsManager(skillsDir), telegramChannel: null, cronScheduler: null } as unknown as Parameters<typeof router.initChatRouter>[0]);
  restore();
  assert.equal(typeof router.runInteractiveTurn, 'function', 'chat.router must export runInteractiveTurn');

  // A fake WebSocket client on the real broadcastWS fan-out: records exactly
  // the frames desktop/mobile receive (session_title, main_chat_stream_event).
  const wsFrames: Frame[] = [];
  const fakeClients = new Set([{ readyState: 1, bufferedAmount: 0, send: (msg: string) => { try { wsFrames.push(JSON.parse(msg) as Frame); } catch { /* non-JSON frame */ } } }]);
  const fakeWss = { clients: fakeClients, on: () => fakeWss };
  broadcaster.setWss(fakeWss as unknown as Parameters<typeof broadcaster.setWss>[0]);

  const sessionsDir = path.join(root, 'sessions');
  let seq = 0;

  async function runScenario(id: string, opts: { message: string; script: ScriptStep[]; sessionId?: string; prepare?: (sessionId: string) => void }): Promise<ScenarioRun> {
    seq += 1;
    const sessionId = opts.sessionId || `one_pass_title_${seq}_${Date.now().toString(36)}`;
    const provider = new CountingProvider(opts.script);
    factory.setProviderOverrideForTesting(provider);
    const dispatched: string[] = [];
    executor.setToolExecutionOverrideForTesting(async (name: string, args: unknown, toolSessionId: string) => {
      if (toolSessionId !== sessionId) return null;
      dispatched.push(name);
      if (name === 'web_search') return { name, args, result: 'Fixture search result: Kyoto cherry blossom forecast peaks early April.', error: false };
      return { name, args, result: `[fixture] ${name} blocked`, error: true };
    });
    if (opts.prepare) opts.prepare(sessionId);
    const titleBefore = str(sessionApi.getSession(sessionId).title);
    const wsStart = wsFrames.length;
    const events: Array<{ event: string; data: unknown }> = [];
    const startedAt = Date.now();
    let result: unknown = null;
    let error: string | null = null;
    const quiet = silence();
    try {
      const origin: TurnOrigin = { channel: 'web', surface: 'desktop_app', device: 'computer' };
      result = await Promise.race([
        router.runInteractiveTurn(
          opts.message,
          sessionId,
          (event: string, data: unknown) => events.push({ event, data }),
          undefined,
          { aborted: false, signal: new AbortController().signal },
          undefined, undefined, undefined, undefined, undefined, undefined,
          origin,
        ),
        new Promise((_, reject) => setTimeout(() => reject(new Error('turn timeout 60s')), 60_000)),
      ]);
      // Drain deferred post-turn work while the counting provider is installed,
      // so a deferred/legacy title inference is still counted.
      await Promise.race([flushPostTurnJobs(), new Promise((r) => setTimeout(r, 8_000))]);
    } catch (err: unknown) {
      error = str(err instanceof Error ? err.stack || err.message : err).split('\n').slice(0, 3).join(' | ');
    } finally {
      quiet();
      factory.setProviderOverrideForTesting(null);
      executor.setToolExecutionOverrideForTesting(null);
    }
    try { sessionApi.flushSession(sessionId); } catch { /* best effort */ }
    const session = sessionApi.getSession(sessionId);
    const history: unknown[] = Array.isArray(session.history) ? session.history : [];
    const lastAssistant = [...history].reverse().find((m) => field(m, 'role') === 'assistant');
    const sessionWs = wsFrames.slice(wsStart).filter((f) => str(f.sessionId || field(f.data, 'sessionId')) === sessionId);
    const tokenEvents = events.filter((e) => e.event === 'token');
    const tokenText = tokenEvents.map((e) => str(field(e.data, 'text') ?? field(e.data, 'token'))).join('');
    const resultText = str(field(result, 'text'));
    const markerLeaks: string[] = [];
    if (MARKER_RE.test(resultText)) markerLeaks.push('result.text');
    if (MARKER_RE.test(tokenText)) markerLeaks.push('sse.token');
    for (const e of events) if (e.event !== 'token' && MARKER_RE.test(safeJson(e.data))) markerLeaks.push(`sse.${e.event}`);
    for (const f of sessionWs) if (MARKER_RE.test(safeJson(f))) markerLeaks.push(`ws.${str(f.type)}${f.event ? `.${str(f.event)}` : ''}`);
    for (const m of history) if (MARKER_RE.test(str(field(m, 'content')))) markerLeaks.push(`history.${str(field(m, 'role'))}`);
    let diskHasMarker = false;
    try {
      for (const file of fs.readdirSync(sessionsDir)) {
        if (file.includes(sessionId) && MARKER_RE.test(fs.readFileSync(path.join(sessionsDir, file), 'utf8'))) diskHasMarker = true;
      }
    } catch { /* no sessions dir */ }
    if (diskHasMarker) markerLeaks.push('disk.session');
    return {
      id,
      sessionId,
      chatCalls: provider.requests.length,
      generateCalls: provider.generatePrompts.length,
      generatePromptHead: provider.generatePrompts.map((p) => p.split('\n')[0].slice(0, 80)),
      optInPerRequest: provider.requests.map((r) => OPT_IN_RE.test(safeJson(r.messages))),
      tokenDeltas: tokenEvents.length,
      resultText,
      noResultFailure: str(field(result, 'noResultFailure')),
      sseTokenText: tokenText,
      sseEvents: [...new Set(events.map((e) => e.event))],
      sseTitleEvents: events.filter((e) => /title/i.test(e.event)).map((e) => ({ event: e.event, data: e.data })),
      wsTitleFrames: sessionWs.filter((f) => f.type === 'session_title' || /title/i.test(str(f.event))),
      markerLeaks: [...new Set(markerLeaks)],
      persistedAssistant: str(field(lastAssistant, 'content')),
      diskHasMarker,
      titleBefore,
      titleAfter: str(session.title),
      lockedAfter: session.autoTitleLocked === true,
      dispatched,
      error,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const lock = (sid: string) => { const s = sessionApi.getSession(sid); s.title = 'My Pinned Title'; s.autoTitleLocked = true; sessionApi.flushSession(sid); };
  const KYOTO = 'Help me plan a five day Kyoto itinerary for early April with temples and food';
  const BODY = 'Here is a five day Kyoto plan.\n\nDay 1: Fushimi Inari at dawn, then Nishiki Market.';
  const toolRound: ScriptStep = { toolCalls: [{ name: 'web_search', args: { query: 'Kyoto cherry blossom forecast April' } }] };
  const runs: ScenarioRun[] = [];

  const direct = await runScenario('direct_eligible_marker', { message: KYOTO, script: [{ text: `[[prom-title:Kyoto April Itinerary]]\n${BODY}` }] });
  runs.push(direct);
  runs.push(await runScenario('direct_second_turn_after_title', { sessionId: direct.sessionId, message: 'Add a rainy day backup for day 3 please', script: [{ text: 'Rainy day backup: Kyoto National Museum and a tea ceremony.' }] }));
  runs.push(await runScenario('direct_eligible_control_no_marker', { message: KYOTO, script: [{ text: BODY }] }));
  runs.push(await runScenario('tool_loop_eligible_marker', { message: KYOTO, script: [toolRound, { text: `[[prom-title:Kyoto Blossom Trip Plan]]\n${BODY}` }] }));
  runs.push(await runScenario('tool_loop_eligible_control_no_marker', { message: KYOTO, script: [toolRound, { text: BODY }] }));
  runs.push(await runScenario('direct_locked_control', { message: KYOTO, prepare: lock, script: [{ text: BODY }] }));
  runs.push(await runScenario('tool_loop_locked_control', { message: KYOTO, prepare: lock, script: [toolRound, { text: BODY }] }));
  runs.push(await runScenario('tool_marker_only', { message: KYOTO, script: [toolRound, { text: '[[prom-title:No Final Answer]]\n' }] }));
  runs.push(await runScenario('marker_only_no_retry', { message: KYOTO, script: [{ text: '[[prom-title:Solo Marker Topic]]\n' }] }));

  fakeClients.clear();
  const checks = MODE === 'target' ? targetChecks(runs) : baselineChecks(runs);
  const failed = checks.filter((c) => !c.ok);
  const table = runs.map((r) => `  ${r.id.padEnd(38)} chat=${r.chatCalls} generate=${r.generateCalls} optIn=[${r.optInPerRequest.map((v) => (v ? 'Y' : 'n')).join('')}] deltas=${r.tokenDeltas} title=${JSON.stringify(r.titleAfter)} locked=${r.lockedAfter} leaks=${r.markerLeaks.length ? r.markerLeaks.join(',') : '-'}${r.noResultFailure ? ` noResult=${r.noResultFailure}` : ''}${r.error ? ` ERROR=${r.error}` : ''}`);
  process.stdout.write(`one-pass-chat-title fixture (mode=${MODE}, temp data=${root})\n${table.join('\n')}\n\n`);
  for (const c of checks) process.stdout.write(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `: ${c.detail}`}\n`);
  process.stdout.write(`\n${checks.length - failed.length}/${checks.length} checks passed\n`);

  const evidenceSetting = String(process.env.ONE_PASS_TITLE_EVIDENCE ?? '').trim();
  if (evidenceSetting !== '0') {
    const evidencePath = evidenceSetting || path.join(os.tmpdir(), 'prom-one-pass-title-evidence', `gateway-fixture-${MODE}.json`);
    try {
      fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
      fs.writeFileSync(evidencePath, JSON.stringify({ mode: MODE, at: new Date().toISOString(), runs, checks }, null, 2));
      process.stdout.write(`evidence: ${evidencePath}\n`);
    } catch (err: unknown) {
      process.stdout.write(`evidence write failed: ${str(err instanceof Error ? err.message : err)}\n`);
    }
  }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* temp cleanup */ }
  process.exit(failed.length ? 1 : 0);
}

type Check = { name: string; ok: boolean; detail: string };

function check(list: Check[], name: string, fn: () => void): void {
  try { fn(); list.push({ name, ok: true, detail: '' }); } catch (err: unknown) {
    list.push({ name, ok: false, detail: str(err instanceof Error ? err.message : err).replace(/\s+/g, ' ').slice(0, 260) });
  }
}

function byId(runs: ScenarioRun[], id: string): ScenarioRun {
  const run = runs.find((r) => r.id === id);
  assert.ok(run, `missing run ${id}`);
  return run;
}

const ELIGIBLE = ['direct_eligible_marker', 'direct_eligible_control_no_marker', 'tool_loop_eligible_marker', 'tool_loop_eligible_control_no_marker', 'marker_only_no_retry'];
const NOT_ELIGIBLE = ['direct_second_turn_after_title', 'direct_locked_control', 'tool_loop_locked_control'];
const EXPECTED_CHAT: Record<string, number> = {
  direct_eligible_marker: 1, direct_second_turn_after_title: 1, direct_eligible_control_no_marker: 1,
  tool_loop_eligible_marker: 2, tool_loop_eligible_control_no_marker: 2,
  direct_locked_control: 1, tool_loop_locked_control: 2, marker_only_no_retry: 1, tool_marker_only: 2,
};
const BODY_HEAD = 'Here is a five day Kyoto plan.';

function targetChecks(runs: ScenarioRun[]): Check[] {
  const out: Check[] = [];
  for (const r of runs) {
    check(out, `${r.id}: turn completed without error`, () => assert.equal(r.error, null));
    check(out, `${r.id}: chat() calls == ${EXPECTED_CHAT[r.id]} (title adds no round, no retry)`, () => assert.equal(r.chatCalls, EXPECTED_CHAT[r.id]));
    check(out, `${r.id}: standalone generate() title inference == 0`, () => assert.equal(r.generateCalls, 0, `generate prompts: ${JSON.stringify(r.generatePromptHead)}`));
    check(out, `${r.id}: no [[prom-title marker in SSE, WS, result, history or disk`, () => assert.deepEqual(r.markerLeaks, []));
  }
  for (const id of ELIGIBLE) check(out, `${id}: first request carries the prom-title opt-in`, () => assert.equal(byId(runs, id).optInPerRequest[0], true));
  for (const id of NOT_ELIGIBLE) check(out, `${id}: no request carries the prom-title opt-in`, () => assert.ok(byId(runs, id).optInPerRequest.every((v) => !v), JSON.stringify(byId(runs, id).optInPerRequest)));

  for (const [id, title] of [['direct_eligible_marker', 'Kyoto April Itinerary'], ['tool_loop_eligible_marker', 'Kyoto Blossom Trip Plan']] as const) {
    const r = byId(runs, id);
    check(out, `${id}: marker streamed split across deltas (${r.tokenDeltas} > 1)`, () => assert.ok(r.tokenDeltas > 1));
    check(out, `${id}: final reply == body without the marker line`, () => assert.ok(r.resultText.startsWith(BODY_HEAD), JSON.stringify(r.resultText.slice(0, 80))));
    check(out, `${id}: SSE token stream == body without the marker line`, () => assert.ok(r.sseTokenText.trimStart().startsWith(BODY_HEAD), JSON.stringify(r.sseTokenText.slice(0, 80))));
    check(out, `${id}: persisted assistant text == body without the marker line`, () => assert.ok(r.persistedAssistant.startsWith(BODY_HEAD), JSON.stringify(r.persistedAssistant.slice(0, 80))));
    check(out, `${id}: session title == ${JSON.stringify(title)} and locked`, () => { assert.equal(r.titleAfter, title); assert.equal(r.lockedAfter, true); });
    check(out, `${id}: exactly one session_title WS frame with the title`, () => {
      const frames = r.wsTitleFrames.filter((f) => f.type === 'session_title');
      assert.equal(frames.length, 1, JSON.stringify(r.wsTitleFrames));
      assert.equal(frames[0].title, title);
      assert.equal(frames[0].autoTitleLocked, true);
    });
  }
  const second = byId(runs, 'direct_second_turn_after_title');
  check(out, 'direct_second_turn_after_title: title stays "Kyoto April Itinerary" (once only)', () => assert.equal(second.titleAfter, 'Kyoto April Itinerary'));
  check(out, 'direct_second_turn_after_title: no new title frame', () => assert.equal(second.wsTitleFrames.length + second.sseTitleEvents.length, 0, JSON.stringify(second.wsTitleFrames)));
  for (const id of ['direct_locked_control', 'tool_loop_locked_control']) {
    const r = byId(runs, id);
    check(out, `${id}: locked title untouched, no title frame`, () => { assert.equal(r.titleAfter, 'My Pinned Title'); assert.equal(r.lockedAfter, true); assert.equal(r.wsTitleFrames.length, 0); });
  }
  for (const id of ['direct_eligible_control_no_marker', 'tool_loop_eligible_control_no_marker']) {
    const r = byId(runs, id);
    check(out, `${id}: reply text unchanged`, () => assert.ok(r.resultText.startsWith(BODY_HEAD) && r.persistedAssistant.startsWith(BODY_HEAD)));
    check(out, `${id}: no model title invented, chat stays unlocked`, () => { assert.equal(r.lockedAfter, false); assert.equal(r.wsTitleFrames.length, 0); });
  }
  const recovered = byId(runs, 'tool_marker_only');
  check(out, 'tool work survives a marker-only final without another call', () => {
    assert.ok(!recovered.noResultFailure); assert.match(recovered.resultText, /web_search|web search/i);
    assert.equal(recovered.persistedAssistant, recovered.resultText); assert.ok(!recovered.lockedAfter);
  });
  const solo = byId(runs, 'marker_only_no_retry');
  check(out, 'marker_only_no_retry: surfaced as missing_final (no silent retry)', () => assert.equal(solo.noResultFailure, 'missing_final'));
  check(out, 'marker_only_no_retry: title NOT applied from a reply with no answer', () => { assert.notEqual(solo.titleAfter, 'Solo Marker Topic'); assert.equal(solo.lockedAfter, false); assert.equal(solo.wsTitleFrames.length, 0); });
  return out;
}

function baselineChecks(runs: ScenarioRun[]): Check[] {
  const out: Check[] = [];
  for (const r of runs) {
    check(out, `${r.id}: turn completed without error`, () => assert.equal(r.error, null));
    check(out, `${r.id}: chat() calls == ${EXPECTED_CHAT[r.id]}`, () => assert.equal(r.chatCalls, EXPECTED_CHAT[r.id]));
  }
  for (const id of ELIGIBLE) {
    const r = byId(runs, id);
    check(out, `${id}: legacy path runs a standalone generate() title inference`, () => assert.equal(r.generateCalls, 1));
    check(out, `${id}: legacy title comes from the second inference`, () => assert.equal(r.titleAfter, 'Legacy Second Inference'));
  }
  for (const id of NOT_ELIGIBLE) check(out, `${id}: no generate() once locked`, () => assert.equal(byId(runs, id).generateCalls, 0));
  check(out, 'direct_eligible_marker: legacy path leaks the marker (not stripped)', () => assert.ok(byId(runs, 'direct_eligible_marker').markerLeaks.length > 0));
  return out;
}

function safeJson(value: unknown): string {
  try { return typeof value === 'string' ? value : JSON.stringify(value ?? ''); } catch { return ''; }
}

function silence(): () => void {
  if (process.env.REPLAY_VERBOSE === '1') return () => undefined;
  const original = { log: console.log, info: console.info, warn: console.warn, debug: console.debug };
  console.log = () => undefined;
  console.info = () => undefined;
  console.warn = () => undefined;
  console.debug = () => undefined;
  return () => Object.assign(console, original);
}

main().catch((error: unknown) => {
  process.stdout.write(`one-pass-chat-title fixture crashed: ${str(error instanceof Error ? error.stack : error)}\n`);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* temp cleanup */ }
  process.exit(1);
});
