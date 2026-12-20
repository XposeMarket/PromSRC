# Agent problem reports — PLAN (Tier 2)

Proposal: prop_1797329294786_073edb · Priority: low · Status: LOCKED by Raul 2026-12-20 14:24 ET (main chat instruction)

## Why
When a Prometheus tool fails or misbehaves, agents (main chat, subagents, Long Weather workers) work around it silently. This gives them a structured local channel to report those problems so they become fixable items. Design ref: T3 Code PR pingdotgg/t3code#35871. Source bookmark: x.com/jachands/status/2132491845833826528.

## Current state (re-checked Dec 20 2026)
`rg -i "report_tool_problem|problem-reports|problem_reports|reportIssue|report_issue" src` → no matches. No plans dir existed. The gap is still open.

## Scope (local only, no telemetry)
1. **Tool `report_tool_problem`** (core): `{kind: bug|confusing|missing_capability|wrong_docs|other, subject: <registered tool name>|"general", expected, happened, workaround}`, with each text field <= 300 chars. Invalid subject → one-line error, nothing stored. Exposed only when mode != off.
   - Instruction line: about 60 B for `on_request` ("Only report tool problems when the user asks."). About 300 B or less for `auto` (report right after a Prometheus tool fails or gives a wrong result, or a capability you looked for is missing; once per problem, then continue; never user code or user content).
   - The mode is set only in Settings. The agent cannot change it.
2. **Storage**: `workspace/.prometheus/problem-reports.jsonl`. Dedupe on subject+kind+hash(happened) within 24h, which increments `count` and `lastSeen`. Cap 500 entries and trim the oldest. Store `sessionId` and `turnId` only, never transcript text.
3. **Route**: `GET /api/problem-reports` (mode + list grouped by subject) and `PATCH /api/problem-reports` (`{mode}` | `{dismiss:id}` | `{clear:true}`). Desktop and mobile Settings both use this one route.
4. **UI**: Settings → Diagnostics → "Agent problem reports". Mode selector (Off default / When I ask / Automatic), a list grouped by tool with counts, and per-item "Copy as issue" and "Dismiss" buttons. Built on both desktop and mobile Settings pages.
5. **Agent access**: `problem_reports` list/dismiss action on the runtime_admin diagnostics surface, which feeds the auto-PR rule.
6. **Reverse states**: Off hides both the tool and the instruction line. Dismiss and clear are both available.

## Open questions for lock
- Locate the tool registry and the prompt-assembly insertion point (to be confirmed during build; not inspected yet to save budget).
- Should subagents and Long Weather workers inherit the main mode? Proposed default: yes, one global setting.

## Verify
- Tests: mode off → tool absent from schema; invalid subject → error, nothing stored; dedupe increments count; cap trims oldest; PATCH changes mode.
- Haiku forced tool-error run: exactly one report, then the run continues.
- Screenshots of the Diagnostics list in Electron and in mobile WebKit.

## Risks
Prompt bloat (<= 300 B, and only when enabled). Over-reporting (handled by dedupe and the once-per-problem wording). New disk storage and a new agent tool make this Tier 2. No data leaves the machine.

## Lock
- [ ] Cross-model check (Opus/Astra)
- [x] Raul lock (2026-12-20 14:24 ET, main chat on mobile: "unblock this proposal and build it")
- Cross-model review: one gpt-6-luna xhigh fast background worker per Raul's steer (done on the built diff before the PR)
