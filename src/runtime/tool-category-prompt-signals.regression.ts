import assert from 'node:assert/strict';
import { detectKeywordToolCategories } from './tool-category-keyword-router.js';

const MIGRATED_CATEGORIES = new Set([
  'automation_scheduling', 'automation_tasks', 'automation_recovery', 'automation_sessions',
  'runtime_admin', 'integration_admin', 'mcp_server_tools', 'agents_and_teams',
  'proposal_admin', 'composite_tools', 'model_management',
]);

function operational(message: string): string[] {
  return [...detectKeywordToolCategories(message)]
    .filter((category) => MIGRATED_CATEGORIES.has(category))
    .sort();
}

const QUALIFIED_THREAD_WITH_CODE_UI_NOUNS = [
  'Review the planning thread about the chat UI redesign',
  'Read the earlier chat where we planned the chat composer',
  'Review our other chats about the worker thread crash',
  'Read the planning thread about the session cookie bug',
  'Check the orchestrator thread for the chat input fix',
  'Read the original chat about the Discord channel bot',
];

const exactCases: Array<{ message: string; expected: string[] }> = [
  { message: 'Schedule the report to run every weekday at 8am.', expected: ['automation_scheduling'] },
  { message: 'Start the report at 5:30 PM.', expected: ['automation_scheduling'] },
  { message: 'Remind me tomorrow to send the report.', expected: ['automation_scheduling'] },
  { message: 'Schedule a reminder for the renewal.', expected: ['automation_scheduling'] },
  { message: 'What tasks are currently running? Show their outputs.', expected: ['automation_tasks'] },
  { message: 'Run this background task now and watch its status.', expected: ['automation_tasks'] },
  { message: 'My request got cut off. Recover the existing run without duplicating it.', expected: ['automation_recovery'] },
  { message: 'Recover the failed approval and resume the original request.', expected: ['automation_recovery'] },
  { message: 'Retry the failed run without starting duplicate work.', expected: ['automation_recovery'] },
  { message: 'Resume the interrupted run from where it stopped.', expected: ['automation_recovery'] },
  { message: 'Create a new Prometheus chat thread and send it this objective.', expected: ['automation_sessions'] },
  { message: 'Send this summary to the other chat.', expected: ['automation_sessions'] },
  { message: 'Find our discussion about the iMessage plugin.', expected: ['automation_sessions'] },
  { message: 'Use Prometheus Thread Ops to list active sessions.', expected: ['automation_sessions'] },
  { message: 'Can we look at the original reference art vs the current world and stuff. Review the planning threads etc', expected: ['automation_sessions'] },
  { message: 'Read the chat that started it.', expected: ['automation_sessions'] },
  { message: 'Review the orchestrator thread and the original chat.', expected: ['automation_sessions'] },
  { message: 'Review our other chats about the world map.', expected: ['automation_sessions'] },
  { message: 'Go through the recent audit chats', expected: ['automation_sessions'] },
  { message: 'Read the last two design conversations', expected: ['automation_sessions'] },
  { message: 'Check earlier release threads', expected: ['automation_sessions'] },
  { message: 'Thread ops tool', expected: ['automation_sessions'] },
  // Other-app names inside a Prometheus thread request do not block it; only
  // "discord thread/chat/channel" and PR review threads are other-app threads.
  { message: 'Summarize the planning thread about the Discord integration', expected: ['automation_sessions'] },
  // Hits via the phrase "threads from the planning", not a bare planning pair.
  { message: 'Review threads from the planning session', expected: ['automation_sessions'] },
  // Strong qualified phrases win over code/UI nouns elsewhere in the ask.
  ...QUALIFIED_THREAD_WITH_CODE_UI_NOUNS.map((message) => ({ message, expected: ['automation_sessions'] })),
  // Typo'd text (Raul's raw Dec 9 "Review the planing yhreads etx") is out of
  // scope for prompt signals; activation-planner.regression.ts asserts that the
  // raw text at least produces no wrong connector hint.
  { message: 'Run system diagnostics and build a diagnostic packet.', expected: ['runtime_admin'] },
  { message: 'Restart the gateway after checking its health.', expected: ['runtime_admin'] },
  { message: 'Connect Gmail with OAuth and verify the integration.', expected: ['integration_admin'] },
  { message: 'Configure the webhook endpoint for this service.', expected: ['automation_tasks', 'integration_admin'] },
  // Webhook configuration legitimately spans trigger/task administration and
  // connection setup; neither category should disappear from prompt routing.
  { message: 'Call the connected mcp__github__search tool.', expected: ['mcp_server_tools'] },
  { message: 'Ask an agent to investigate the failing test in parallel.', expected: ['agents_and_teams'] },
  { message: 'Ask the team coordinator to create a research team.', expected: ['agents_and_teams'] },
  { message: 'Write a pending proposal for this change.', expected: ['proposal_admin'] },
  { message: 'Approve proposal 123 and start its executor.', expected: ['proposal_admin'] },
  { message: 'Submit the proposal after the review passes.', expected: ['proposal_admin'] },
  { message: 'Create a saved multi-step composite tool for this workflow.', expected: ['composite_tools'] },
  { message: 'Set the agent model and save a reusable model template.', expected: ['model_management'] },
];

for (const item of exactCases) {
  assert.deepEqual(
    operational(item.message),
    [...item.expected].sort(),
    `unexpected migrated category set for: ${item.message}`,
  );
}

const CODE_UI_SESSION_NEGATIVES = [
  'Go through recent worker threads',
  'Review recent Slack threads',
  'Go through recent Discord chats',
  'Review the chat composer code',
  'Review this chat UI on mobile',
  'Read the chat input component and fix the bug',
  'Check the thread pool size in the worker',
  'Can you review the chat bubble CSS',
  'Read the box thread file',
  'Read the session cookie middleware',
  // "original chat" is glued to a UI noun: a UI artifact, not a session.
  'Look at the original chat UI mockup',
  // Unqualified "our/that/last chat|thread" and "planning" + chat/thread are
  // code asks, not earlier Prometheus chats.
  'Can you review our chat implementation?',
  'Add emoji support to our chat app',
  'That thread is blocking the event loop',
  'We are planning a chat feature for the app',
  'I am planning to make the queue thread safe',
  'Fix the last chat message rendering bug',
  'Our chats load slowly on mobile, profile the API',
];

const negativeCases = [
  'Tell me a joke about automation.',
  'What is a schedule in general?',
  'What is a task in general?',
  'Explain what crash recovery means.',
  'What is a browser session?',
  'What is a gateway?',
  'Explain what an MCP server is.',
  'What is an agent?',
  'Draft a sales proposal for ACME.',
  'What is a model template?',
  // Threads that live in other apps are not Prometheus sessions.
  'Summarize this Twitter thread about Nvidia earnings.',
  'Read the email thread from the landlord.',
  'Address the unresolved review threads on the PR.',
  'Check the Slack thread for the deploy decision.',
  'Check the Discord channel for new reports.',
  // Ordinary code/UI work that mentions chat/thread/session is not thread ops.
  ...CODE_UI_SESSION_NEGATIVES,
];

for (const message of negativeCases) {
  assert.deepEqual(operational(message), [], `conceptual/noise prompt activated a migrated category: ${message}`);
}

for (const message of exactCases.slice(0, 14).map((item) => item.message)) {
  assert.equal(
    detectKeywordToolCategories(message).has('automations'),
    false,
    `automatic routing must never activate the broad automations umbrella: ${message}`,
  );
}

console.log('[tool-category-prompt-signals.regression] declarative native activation, preserved operational phrasings, exact migrated packs, and negative routing passed');
