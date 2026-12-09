/**
 * Regression: proposal executions keep the caller context they were dispatched
 * with (Dec 9 2026 proposal context audit).
 *  1. A team proposal's caller context (identity, working dir, allowed paths,
 *     room summary, pending messages) reaches the model. Building it drains the
 *     agent's pending messages, so dropping it lost them for good.
 *  2. A paused/resumed proposal keeps its blocked state, pause analysis,
 *     resume brief and continuity packet.
 *  3. Plain background tasks are unchanged, and a fresh main-lane proposal
 *     gets only the protocol (no empty team/resume blocks).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-proposal-caller-ctx-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(root, 'workspace');

function baseTask(overrides: Record<string, any> = {}): any {
  return {
    id: 'task_1',
    title: 'Ship the thing',
    prompt: 'Do the approved thing.',
    originalAssignment: 'Do the approved thing.',
    sessionId: 'proposal_prop_123',
    plan: [
      { index: 0, description: 'Step one', status: 'done' },
      { index: 1, description: 'Step two', status: 'running' },
    ],
    currentStepIndex: 1,
    resumeContext: { messages: [] },
    ...overrides,
  };
}

async function main(): Promise<void> {
  const { BackgroundTaskRunner } = await import('./background-task-runner');
  const build = (task: any): string =>
    (BackgroundTaskRunner.prototype as any)._buildCallerContext.call(BackgroundTaskRunner.prototype, task);

  // ---- 1. team proposal keeps its team caller context ----
  const teamCtx = '[TEAM PROPOSAL EXECUTION - Growth | agent: niko]\nYou are Niko, a distinct agent on this managed team.\n[MESSAGES FOR YOU]\n1. Use the new hook draft.';
  const teamOut = build(baseTask({
    teamSubagent: { teamId: 'team_growth', agentId: 'niko', agentName: 'Niko', callerContext: teamCtx },
  }));
  assert.match(teamOut, /PROPOSAL EXECUTION PROTOCOL:/, 'proposal protocol still comes first');
  assert.ok(teamOut.includes('You are Niko, a distinct agent'), 'team identity reaches the proposal executor');
  assert.ok(teamOut.includes('1. Use the new hook draft.'), 'drained pending messages reach the proposal executor');
  assert.ok(teamOut.indexOf('PROPOSAL EXECUTION PROTOCOL:') < teamOut.indexOf('[TEAM PROPOSAL EXECUTION'), 'protocol before team block');
  const precedenceLine = '- The team context below still applies, except where it conflicts with this protocol (finishing with step_complete, write_proposal for build repair); then this protocol wins.';
  assert.ok(teamOut.includes(precedenceLine), 'team proposal says the proposal protocol wins over team rules');
  assert.ok(teamOut.indexOf(precedenceLine) < teamOut.indexOf('[TEAM PROPOSAL EXECUTION'), 'protocol-wins line comes before the team block');

  // ---- 2. paused/resumed proposal keeps recovery state ----
  const resumedOut = build(baseTask({
    pauseSnapshot: {
      taskStatus: 'paused',
      pauseReason: 'error',
      currentStepIndex: 1,
      totalSteps: 2,
      currentStepDescription: 'Step two',
      lastToolCall: 'workspace_run(npm test)',
    },
    pauseAnalysis: { message: 'The test runner was missing a fixture.' },
    resumeBrief: { content: 'Add the fixture, then rerun step two only.' },
    resumeContext: { messages: [], latestContextSummary: 'Step one edited src/foo.ts.', onResumeInstruction: 'Resume at step two.' },
  }));
  assert.match(resumedOut, /LATEST BLOCKED STATE:/);
  assert.match(resumedOut, /Failure\/blocked step: 2\/2 - Step two/);
  assert.match(resumedOut, /Last tool call before pause: workspace_run\(npm test\)/);
  assert.match(resumedOut, /LATEST PAUSE ANALYSIS:\nThe test runner was missing a fixture\./);
  assert.match(resumedOut, /LATEST RESUME BRIEF:\nAdd the fixture, then rerun step two only\./);
  assert.match(resumedOut, /\[TASK_CONTINUITY_PACKET\]/);
  assert.match(resumedOut, /Step one edited src\/foo\.ts\./);
  assert.match(resumedOut, /Resume at step two\./);
  assert.ok(!resumedOut.includes('RESUME INSTRUCTION:'), 'instruction that fits in the packet is not repeated');

  // ---- 2b. resume/restart set brief + instruction from one large string: bounded ----
  const bigResume = 'Original task: ' + 'x'.repeat(30000);
  const bigResumeTask = (sessionId: string): any => baseTask({
    sessionId,
    pauseSnapshot: { taskStatus: 'paused', pauseReason: 'error', currentStepIndex: 1, totalSteps: 2, currentStepDescription: 'Step two' },
    pauseAnalysis: { message: 'The build broke on step two.' },
    resumeBrief: { content: bigResume },
    resumeContext: { messages: [], onResumeInstruction: bigResume },
  });
  const bigOut = build(bigResumeTask('proposal_prop_123'));
  assert.ok(bigOut.length < 8000, `resumed proposal caller context is bounded (got ${bigOut.length} chars)`);
  assert.match(bigOut, /LATEST BLOCKED STATE:/);
  assert.match(bigOut, /LATEST PAUSE ANALYSIS:\nThe build broke on step two\./);
  assert.match(bigOut, /\[TASK_CONTINUITY_PACKET\]/);
  assert.doesNotMatch(bigOut, /LATEST RESUME BRIEF/, 'brief identical to the resume instruction is not repeated');
  assert.ok(!bigOut.includes(bigResume), 'raw unbounded resume instruction is not appended');
  assert.ok(!bigOut.includes('RESUME INSTRUCTION:'), 'packet still carries the instruction; no guard copy');
  // Plain background path is unchanged: full instruction and the brief.
  const bigPlainOut = build(bigResumeTask('task_session_1'));
  assert.ok(bigPlainOut.includes(bigResume), 'plain path still carries the full resume instruction');
  assert.match(bigPlainOut, /LATEST RESUME BRIEF:/);

  // ---- 2c. large turn packet + commentary truncate the packet before the instruction ----
  const lines = (prefix: string, n: number): string[] =>
    Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}: ${'checked the build output and the related module wiring '.repeat(2)}`);
  const userAnswer = 'User answered the clarification: use the staging bucket. USER-ANSWER-MARKER-7731';
  const truncOut = build(baseTask({
    pauseSnapshot: { taskStatus: 'paused', pauseReason: 'interrupted', currentStepIndex: 1, totalSteps: 2, currentStepDescription: 'Step two' },
    resumeBrief: { content: userAnswer },
    resumeContext: {
      messages: [],
      latestContextSummary: 'Summary: ' + 's'.repeat(4000),
      commentaryContext: 'Commentary: ' + 'c'.repeat(6000),
      onResumeInstruction: userAnswer,
      lastTurnPacket: {
        version: 1, id: 'tcp_1', turnId: 'turn_1', sessionId: 'proposal_prop_123', status: 'aborted',
        request: 'Do the approved thing.',
        reasoningSummary: 'Working through step two of the approved proposal.',
        findings: lines('Finding', 18), decisions: lines('Decision', 18), completedActions: lines('Action', 15),
        toolState: 'workspace_run(npm run build) exited 1', progressState: 'Step two in progress',
        uncertainties: lines('Uncertainty', 10), pendingTasks: lines('Pending', 10),
        continueFromHere: 'Rerun the build after fixing the import.', abortReason: 'user interrupt',
        createdAt: 1, updatedAt: 2,
      },
    },
  }));
  assert.match(truncOut, /\[\.\.\.truncated\]/, 'fixture really truncates the continuity packet');
  assert.ok(!truncOut.includes('[/TASK_RESUME_INSTRUCTION]'), 'packet lost its instruction');
  assert.ok(truncOut.includes('USER-ANSWER-MARKER-7731'), 'resume instruction survives packet truncation');
  assert.ok(truncOut.includes('RESUME INSTRUCTION:'), 'guard re-adds the capped instruction');
  assert.doesNotMatch(truncOut, /LATEST RESUME BRIEF/, 'brief duplicating the instruction stays hidden');
  assert.ok(truncOut.length < 16000, `truncated-resume caller context is bounded (got ${truncOut.length} chars)`);

  // ---- 2d. truncated packet that quotes the closing tag earlier still gets the guard ----
  const quotedTag = 'Summary: the agent quoted [/TASK_RESUME_INSTRUCTION] while reading logs. ';
  const quotedOut = build(baseTask({
    pauseSnapshot: { taskStatus: 'paused', pauseReason: 'interrupted', currentStepIndex: 1, totalSteps: 2, currentStepDescription: 'Step two' },
    resumeBrief: { content: userAnswer },
    resumeContext: {
      messages: [],
      latestContextSummary: quotedTag + 's'.repeat(4000),
      commentaryContext: 'Commentary: ' + 'c'.repeat(6000),
      onResumeInstruction: userAnswer,
      lastTurnPacket: {
        version: 1, id: 'tcp_2', turnId: 'turn_2', sessionId: 'proposal_prop_123', status: 'aborted',
        request: 'Do the approved thing.',
        reasoningSummary: 'Working through step two of the approved proposal.',
        findings: lines('Finding', 18), decisions: lines('Decision', 18), completedActions: lines('Action', 15),
        toolState: 'workspace_run(npm run build) exited 1', progressState: 'Step two in progress',
        uncertainties: lines('Uncertainty', 10), pendingTasks: lines('Pending', 10),
        continueFromHere: 'Rerun the build after fixing the import.', abortReason: 'user interrupt',
        createdAt: 1, updatedAt: 2,
      },
    },
  }));
  assert.match(quotedOut, /\[\.\.\.truncated\]/, 'quoted-tag fixture really truncates the packet');
  assert.ok(quotedOut.includes('[/TASK_RESUME_INSTRUCTION]'), 'quoted closing tag survives earlier in the packet');
  assert.ok(quotedOut.includes('USER-ANSWER-MARKER-7731'), 'quoted tag does not suppress the guard copy');
  assert.ok(quotedOut.includes('RESUME INSTRUCTION:'), 'guard re-adds the capped instruction despite the quoted tag');

  // ---- 3a. fresh main-lane proposal: protocol only ----
  const freshOut = build(baseTask());
  assert.match(freshOut, /PROPOSAL EXECUTION PROTOCOL:/);
  assert.doesNotMatch(freshOut, /LATEST BLOCKED STATE|LATEST PAUSE ANALYSIS|LATEST RESUME BRIEF|TASK_CONTINUITY_PACKET|TEAM PROPOSAL/);
  assert.doesNotMatch(freshOut, /\[BACKGROUND TASK CONTEXT\]/, 'proposal path does not fall through to the background block');
  assert.doesNotMatch(freshOut, /\n\n\n/, 'no stacked blank lines from empty optional notes');
  assert.ok(!freshOut.includes('The team context below still applies'), 'no protocol-wins line without a team block');

  // ---- 3b. plain background task unchanged ----
  const bgOut = build(baseTask({
    sessionId: 'task_session_1',
    teamSubagent: { teamId: 't', agentId: 'a', agentName: 'A', callerContext: '[TEAM DISPATCH - T | agent: a]' },
    pauseAnalysis: { message: 'Paused for a reason.' },
  }));
  assert.match(bgOut, /\[BACKGROUND TASK CONTEXT\]/);
  assert.match(bgOut, /PLAN \(2 steps\):/);
  assert.match(bgOut, /You are running autonomously\.\n\[TEAM DISPATCH - T \| agent: a\]/);
  assert.match(bgOut, /LATEST PAUSE ANALYSIS:\nPaused for a reason\./);
  assert.doesNotMatch(bgOut, /PROPOSAL EXECUTION PROTOCOL/);

  // ---- 4. team proposal dispatch does not duplicate the proposal prompt ----
  const routerSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'proposals.router.ts'), 'utf8');
  // Guards against re-adding the full proposal prompt to the team block (it would duplicate the assignment).
  const call = routerSrc.match(/buildTeamSubagentCallerContext\(\s*team\.id,\s*executorAgentId,\s*([^,]+),\s*\{\s*sourceLabel: 'TEAM PROPOSAL EXECUTION'/);
  assert.ok(call, 'team proposal dispatch builds the team caller context');
  assert.equal(call![1].trim(), "''", 'the proposal prompt is the assignment already; the team block must not repeat it');

  console.log('proposal-caller-context regression: PASS');
}

main().then(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  process.exit(0);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
