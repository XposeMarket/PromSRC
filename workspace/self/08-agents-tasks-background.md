# 08 — Agents, Tasks & Background Work

> **Last verified:** 2026-10-07 against PromSRC `a48712ccc` · **Owner area:** `src/agents/`, `src/gateway/agents-runtime/`, `src/gateway/tasks/`, `src/gateway/threads/`
> **Read this when:** spawning or steering a standalone agent/background worker, changing its tool surface, model route, persistence, or task completion flow.

## TL;DR

- Persistent specialist agents live under `.prometheus/subagents/`; `SubagentManager` owns definitions, workspaces, identity and configured routing. `agents/model-routing.ts` resolves routing; every agent turn runs through the shared `runInteractiveTurn`/`handleChat` runtime.
- One-off delegated runs are formal tasks; `background_ops` creates ephemeral background work coordinated by `src/gateway/tasks/task-runner.ts` and executed by `BackgroundTaskRunner`.
- Background spawn is **explicit-tool-surface only**: give `tool_categories` up front; the worker can request more categories later. Prompt keyword auto-activation is deliberately skipped.
- `tool_categories` is normalized/deduplicated and capped at `BACKGROUND_SPAWN_MAX_TOOL_CATEGORIES = 8` in `task-runner.ts`; core tools remain available.
- Join policies are `wait_all`, `wait_until_timeout`, `best_effort_merge`; the explicit wait cap is 30 minutes. A short default wait should not be mistaken for task timeout.
- Spawn accepts provider/model, `reasoning_effort`, `speed`, timeout, tags, and category overrides. Model routing validates provider-aware effort/speed rather than forwarding unsupported values blindly.
- **Raul's routing rule:** when the main chat is using Anthropic, do not spawn Anthropic subagents. Use OpenAI workers: `gpt-6.1-sol` for low/medium effort; `gpt-6-luna` for xhigh/max and fast mode. Treat this as a user operating rule even though it is not enforced as a source-code hard gate.
- Durable detached peer turns have a separate queue/steer/restart path in `src/gateway/threads/thread-ops.ts`; do not confuse them with background tasks or team dispatches.
- Do not revive removed legacy `TaskRunner`/`start_task` orchestration or the unmounted internal-agent-task router (#557).

## Map

| Concern | Where (file → symbol) | Notes |
|---|---|---|
| Persistent agent records and paths | `src/gateway/agents-runtime/subagent-manager.ts` → `SubagentManager`, `SubagentDefinition` | Persists definitions under `.prometheus/subagents`; create/update/run/status entrypoints. |
| Identity/persona generation | `src/agents/identity-generator.ts` → exported identity helpers; `src/agents/agent-prompt-file.ts` | Per-agent identity files and prompt composition. |
| Provider/model selection | `src/agents/model-routing.ts` → `resolveConfiguredAgentRouting`, `parseProviderModelRef` | Resolves role/agent/global route and provider-aware effort/speed. |
| Agent turn orchestration | `src/gateway/routes/channels.router.ts` → `runSubagentChatTurn`, `runAgentTaskOnce` | Persistent standalone agent chat and one-off "Run task" / Telegram / `schedule_job run_now` dispatch, all on the shared chat runtime. The old Reactor / `node_call` engine is retired. |
| Executor dispatch | `src/gateway/agents-runtime/subagent-executor.ts` → `executeToolCall` background action branch | Dispatches agent/team capability tools, including `background_ops`. |
| Background spawn tool categories | `src/gateway/tasks/spawn-tool-categories-arg.ts` → `normalizeSpawnToolCategoriesArg`; `src/gateway/tasks/task-runner.ts` → `normalizeBackgroundSpawnToolCategories` | Stable category filtering plus hard cap 8 (`BACKGROUND_SPAWN_MAX_TOOL_CATEGORIES`). |
| Ephemeral task state + wait/steer | `src/gateway/tasks/task-runner.ts` → `EphemeralBackgroundStatus`, `backgroundSpawn`, `backgroundSteer`, `backgroundWait`, `backgroundJoin` | Public task lifecycle, records, completion wake, join merge policy. |
| Worker runtime loop | `src/gateway/tasks/background-task-runner.ts` → `BackgroundTaskRunner`, `runOnceTask` | Executes worker turn(s), routes executor provider/model, streams and writes results. |
| Spawn continuity | `src/gateway/tasks/background-spawn-continuity.ts` → `persistBackgroundSpawnReceipt`, `backgroundSpawnContinuityForSession` | Durable receipt trail so a later turn can recover outstanding/completed work. |
| Task storage/recovery | `src/gateway/tasks/task-store.ts` → task read/write helpers; `task-recovery.ts`, `task-continuity.ts` | Persistent task state, restart recovery and continuity. |
| Existing run controls | `agent_run_ops` handler in `subagent-executor.ts` | List/get/steer/recover/resume/rerun existing failed or unfinished runs. |
| Detached peer sessions | `src/gateway/threads/thread-ops.ts` → queue/steer/run operations; `thread-supervision.ts` | Independent target sessions, durable detached turn queue and restart drain. |
| Tests | See [generated tests](generated/tests.md) for model-routing, background lifecycle and worker tool-surface coverage. | Discover current entrypoints there; don't hand-copy the test inventory. |

## How it works

### Main tool surfaces and task transitions

`agent_ops` is the persistent agent lifecycle surface (list/get/spawn/update/delete/deploy). A `spawn` with `run_now:false` ensures identity/configuration without launching a run; running it immediately is an explicit choice. `agent_chat_ops(action:"chat")` chats with a configured standalone agent; `delegate` creates exactly one formal task and assignment text should state the work, not ask the tool to spawn another task. `steer` targets an existing task ID, while mailbox delivery deliberately does not start execution. `agent_run_ops` manages already-existing run records (list/get/steer/recover/resume/rerun); recovery actions are distinct from a new delegation. Tool wrapper aliases and legacy action spellings are normalized by the `subagent-executor.ts` branches—extend their regressions when changing one.

Ephemeral background task transition is queued → in_progress → completed, failed, or timed_out. `backgroundSpawn()` resolves join policy (default `wait_all`), timeout, provider/model/effort, speed and category set before recording a task. `backgroundSteer()` queues a message onto that task's background runtime; `backgroundStatus()` returns state and routing; `backgroundProgress()` is the compact progress projection. `backgroundWait()` waits on explicitly supplied IDs (or active tasks from a spawner session) up to its requested cap and reports counts; if `timedOut`, task may still be queued or in progress. `backgroundJoin()` uses the requested policy or recorded policy: `wait_all` awaits task promise, `wait_until_timeout` returns at limit, and `best_effort_merge` does not block. A terminal result can be merged once (`mergedAt`).

The `background_ops` name is the unified model-facing surface; `background_spawn` remains in compatibility schemas/runtime handlers. Its tool schema and normalization are assembled across `src/gateway/tools/defs/agent-team-schedule.ts`, `cis-system.ts` and `subagent-executor.ts`. Field naming in model schema is snake_case and executor-facing runner options are camelCase; trust the normalizer rather than passing raw schema args into internal helpers.

A successful worker can take a new turn via `background_ops(action:"follow_up", background_id, message)` from its owning chat. Use `steer` for live corrections instead. The reviewer keeps its conversation and bounded prior tool evidence; a follow-up does not repeat the original assignment. Every answer has its own execution ID: wait on the ID returned by follow_up. Live `bg_agent_event`/`bg_agent_done` frames and status for a round carry `conversationId` (root id), `predecessorId` and `followUpRound` (root = 0, first follow-up = 1), so the desktop and mobile clients keep ONE agent lane per conversation (keyed by the root id) and a follow-up continues the original agent's thread instead of adding a new agent: the lane reopens, its previous answer is archived as a finished round (`rounds`, max 8, each bounded), the follow-up prompt renders as the next message in the agent's detail thread, and the new answer streams below it. The lane's `executionId` is the round it currently shows; steer, status polling and stream replay target that id, and frames from an earlier round (or the root) arriving late are dropped as stale. Durable work (`prometheus_background_agent_work_v1`) is one record per conversation; a newer round replaces per-round buffers and an older round's late write is ignored. A follow-up also reopens an agent the user dismissed from the dock. Shared helpers: `backgroundAgentLaneKey`, `backgroundAgentRoundTransition`, `archiveBackgroundAgentRound` in `web-ui/src/features/chat/core/background-agent-work.js`. Follow-ups are keyed by the canonical root turn id (the original turn's id, carried through restart recovery as `turnContextId`/`recoveryData.rootTurnId`), never the per-attempt runtime id or client request id. A restart-recovered turn therefore keeps its admission dedupe and receives the result in its live inbox; an unrelated newer turn never does. A prior result and its receipt remain separate. The review conversation belongs to the parent chat, not the short-lived execution receipt; deleting the parent ends continuity. This does not reopen formal team tasks or reuse approvals.

### Choose the right execution lane

- **Persistent specialist, no immediate run:** `agent_ops(action:"spawn", run_now:false)` creates/ensures a definition. `agent_chat_ops(action:"delegate")` creates one formal task; it is not the same as an ephemeral fan-out.
- **Creating a new agent from a tool (2026-11-11):** `agent_ops(action:"spawn", name, description?, model?, run_now:false)` is enough. `normalizeAgentTeamWrapperTool` (`wrapper-normalizers.ts`) turns top-level `name`/`description`/`from_role`/`specialization` into the `create_if_missing` envelope when no `agent_id` is given (bare `name`/`description` only count with `run_now:false` and no task attached, so a name sent with a task is never silently turned into a duplicate agent); an explicit `create_if_missing` object is left untouched. Regression: `agent-ops-spawn-shorthand.regression.ts`. The desktop "New Bot" dialog (`web-ui/src/bot-create.js`) does not use this path; it posts to `/api/agents`.

- **One-off parallel work from the current turn:** `background_ops(action:"spawn")` registers an ephemeral task, runs it with explicit categories/route overrides and returns an ID. Use `status`/`progress`, `steer`, `wait`, and `join` against that ID. The `background_ops` tool handler is in `subagent-executor.ts`; state/orchestration lives in `task-runner.ts`.
- **Talk to a known running/finished subagent or manage its run:** use `agent_chat_ops` or `agent_run_ops` rather than spawning a duplicate worker.
- **Work in another chat thread:** use peer-session operations in `src/gateway/threads/thread-ops.ts`. The detached-turn queue persists pending work and server startup drains queued target threads (`src/gateway/server-v2.ts`).
- **Coordinated multi-member project:** use managed Teams (`09-teams.md`); their dispatch task events wake the team manager and share team workspace state.

### Background worker lifecycle

1. Tool handler normalizes action and fields. `background_ops` supports spawn, steer, status, progress, wait and join; legacy `background_spawn` is a sibling surface.
2. `task-runner.ts` creates an ID and task record, normalizes join policy, category list, timeout and overrides; a completion callback wakes the originating session. Spawn receipts are persisted for later continuity.
3. `BackgroundTaskRunner` resolves worker provider/model, opens its background session/runtime, executes the prompt with the explicitly provisioned tool lane, captures trace/result/errors and records terminal state.
4. `steer` queues a follow-up into an active worker; it does not create a new task. `wait` observes a set; `join` collects one result and applies the join policy/merge behavior. Check a fresh status after an ambiguous timeout.
5. A pause cuts the current reply off, so an empty answer after a pause request is not a failure. A task that pauses itself with a note becomes `awaiting_user_input`. For proposal tasks, resuming reopens the task's own failed proposal, and `reconcileFinishedProposals()` (`proposal-store.ts`, at startup and hourly) closes proposals whose task already ended.

### Persistence and model routing

Persistent subagent identity/configuration is not the same store as task run state: definitions and `workspace/` live below `.prometheus/subagents/<id>`, while task/runtime/trace state is handled by gateway task and runtime stores. `subagent-manager.ts` requires a resolvable executor provider/model and surfaces a direct settings hint when no route exists. `model-routing.ts` handles provider-qualified `provider/model` refs, safe inference for bare IDs, role/config fallbacks, and model-aware reasoning-effort checks. Supported speed tiers are normalized by provider/model (`providers/reasoning-capabilities.ts`); unsupported `fast` falls back to `standard`.

### Peer-thread turns

`thread-ops.ts` separates active-session steering from sending into an idle/settled peer. Queued detached turns include owner/target identity and are drained on startup; session wake/notification and thread supervision handle follow-through. Never direct a peer operation at the current owner session. For a running target, steer instead of enqueueing a second send; reopen a settled target before sending when needed. See [generated tools](generated/tools.md) for the current peer operation vocabulary.

A steer into a running chat is delivered by `applyChatSteer` (wired through `setThreadSteerDelivery`), so it is saved and broadcast in the target chat with the label from `peer-message-label.ts`. It passes `notifyWaiters: false`: another chat never answers the user's pending question or approval. The `thread_links` card in the sending chat carries the message text.

## Config & knobs

- Persistent agent provider/model and reasoning live in the agent definition (`SubagentDefinition` in `subagent-manager.ts`) or global `llm`/`models` config, resolved in `src/agents/model-routing.ts`.
- Spawn arguments: `prompt`, `join_policy`, `timeout_ms`, `tags`, `provider`, `model`/executor route, `reasoning_effort`, `speed`, `tool_categories`, and eligible resource links. Tool schemas are generated/maintained in `src/gateway/tools/defs/agent-team-schedule.ts` and runtime tool builder; consult [generated tools](generated/tools.md) rather than hand-copying inventories.
- `BACKGROUND_SPAWN_MAX_TOOL_CATEGORIES` is a source constant in `src/gateway/tasks/task-runner.ts`, currently 8.
- Explicit `background_wait` ceiling: `BACKGROUND_WAIT_ALL_CAP_MS = 1_800_000` (30 minutes); unspecified wait defaults are intentionally shorter. Join-policy timeout and tool-call wait timeout are distinct concepts.
- `speed:"fast"` means supported OpenAI priority service tier or Anthropic fast mode; provider adapter applies it only when the selected model supports it.
- User-specific routing rule: **no Anthropic subagents while main chat runs on Anthropic; OpenAI uses `gpt-6.1-sol` (low/medium) or `gpt-6-luna` (xhigh/max + fast).** Recheck the rule with Raul before treating this policy as general product behavior.

## Gotchas / sharp edges

- **A prompt mentioning a category does not grant it.** Declare exact `tool_categories` at spawn; let the worker use `request_tool_category` if it later discovers a need. This prevents over-provisioning from keyword matches.
- **Eight categories maximum.** Normalize and prioritize rather than sending more; otherwise tail categories are discarded. Check `normalizeBackgroundSpawnToolCategories` rather than inferring schema behavior.
- **A tool wait timing out is not proof the worker failed.** Read status/progress and wait again or join with appropriate policy; the background worker may be slow-starting.
- **Prompt visibility differs by call:** full prompt is returned from spawn only; poll/status returns a preview. Do not design continuity around repeated full prompt echoes (#396).
- **Provider/model override should be provider-qualified when ambiguous.** A bare model ID that cannot resolve a provider can fail the effort capability gate or route unexpectedly; use a resolvable `provider/model` ref.
- **Do not assume every executor accepts effort/fast.** Routing checks model capability; unsupported settings normalize/reject according to the route. Run `src/agents/model-routing.regression.ts` after changes.
- **Persistence races matter.** Task state writes and recovery were hardened in #552; avoid reintroducing non-atomic writes or replaying a task whose owner is still running across warm handoff. While a previous gateway drains, both processes write `tasks/_index.json`: change it through `loadIndexForWrite()`, which starts from the newer file, and read the previous gateway's running tasks from their own files (`refreshPreviousGatewayTasks()`).
- **"Probably stuck" reads `lastProgressAt`.** Task cards flag 30 minutes without progress. `process_wait` and remote waits send `processRunning` every 15 s, and a live one renews the time every 5 minutes (`isLiveProcessWait()`, `recordTaskLiveWait()`). The background runner, the scheduler and `task-run-mirror.ts` each record it from their own event mirror; a new kind of long wait or a new mirror must do the same.
- **User rule is not code enforcement.** Source accepts explicit provider/model arguments, but Raul's Anthropic prohibition and OpenAI model/effort pairing are instructions for operators; follow them in every delegated spawn.
- **Old task runner is gone.** PR #557 removed legacy `TaskRunner`/`start_task` and an unmounted internal task router. Current task flow is `task-runner.ts` + `background-task-runner.ts`.
- **Skill worker constraint:** background workers start with core tools plus explicitly selected categories, not the entire caller menu. Do not assume they inherit a full main-chat tool surface.

## How to change it safely

1. Trace the tool schema and `subagent-executor.ts` action branch, then `task-runner.ts` state transition and `BackgroundTaskRunner` executor route. Keep capability validation centralized.
2. Preserve the distinction among persistent agent definitions, formal subagent task runs, ephemeral background tasks, team member dispatch, and detached peer sessions.
3. Run the targeted regressions in [generated tests](generated/tests.md): `src/agents/model-routing.regression.ts`, `src/gateway/tasks/background-spawn-continuity.regression.ts`, `background-spawn-tool-surface.regression.ts`, `background-spawn-speed.regression.ts`, `task-continuity.regression.ts`, and `task-completion-protocol.regression.ts`. Run related agent/background UI contracts when touching presentation or lifecycle.
4. Check restart recovery, timeout/abort, completion wake, tool categories, model-effort gate, fast-mode handling, and join merge result. Avoid a live worker smoke test that creates uncontrolled external side effects.
5. Generated inventories are authoritative for tool/test lists: [tools](generated/tools.md), [categories](generated/tool-categories.md), [tests](generated/tests.md), [changelog](generated/changelog.md).

## Operational checklist

### Agent and task operations

- `agent_ops(action:"list")` is the cheap first probe when you do not know whether a persistent specialist already exists. `get` reveals definition and latest task/run information; avoid spawning a second copy when a usable one is configured.
- `agent_ops(action:"spawn")` creates/ensures a persistent definition; `run_now` is a separate choice. Creating an identity is not evidence that the first run succeeded—inspect run status/result.
- `agent_chat_ops(action:"delegate")` accepts one direct `assignment`. The call creates the task, so an assignment that says “spawn an agent to…” can cause redundant nesting and wastes capacity.
- Reuse the exact `task_id` for `steer`, `agent_run_ops` recovery and result lookup. A newly delegated task gets another ID and does not continue the old run's files/session automatically.
- `agent_run_ops` is lifecycle for an existing run: `get`/`list` inspect, `steer` adds instruction to that run, `recover`/`resume` restart a recoverable state, and `rerun` explicitly replays. Confirm the user intent and side-effect risk before rerunning.
- Mailbox delivery is a message, not an implicit run. If `request_turn` is false, do not promise the agent will execute immediately.
- Persistent subagent definitions, their identity/workspace and durable memory outlive ephemeral background IDs. Use the persistent path when the worker must retain persona, configuration and long-term memory.

### Background task choice points

- Fan out independent bounded tasks with `background_ops(action:"spawn")`; share only needed context and resources. Keep completion acceptance, artifact review and reconciliation with the originating main session.
- Spawn returns the **full prompt once**, while later status/progress projections return only a prompt preview. Store the task ID and a short scope summary in continuity rather than relying on repeated prompt retrieval.
- `wait_all` blocks until promise settles; `wait_until_timeout` returns with `timedOut:true` if it is still running; `best_effort_merge` does not wait. Join marks a terminal result merged once, so a later join may report it already merged.
- `background_wait` defaults to shorter runtime timeout and caps at `BACKGROUND_WAIT_ALL_CAP_MS` = 1,800,000 ms. Spawn timeout and a particular wait/join call's timeout are related but distinct fields.
- A task in `queued` can still be live; runtime admission/capacity may delay its worker turn. Check status rather than calling spawn again.
- `steer` queues another user direction while the worker is active. If it has already terminally completed, steering cannot turn it into a continuation; create a new task with the result/context if needed.
- `abort`/main-chat stop can terminate all active tasks spawned by the session. Do not treat an abort as a graceful review or as proof partial artifacts are safe.
- Durable spawn receipts preserve continuity across foreground turns, but runtime execution may be process/session-local. After a gateway restart, inspect receipt and actual task store/run records before claiming a task automatically resumed.

### Model and tool-lane decision tree

1. Resolve who will run: main-session ephemeral worker, persistent standalone agent, managed-team member, or peer session.
2. For ephemeral spawn, specify the intended provider/model when ambiguity matters. Record effective route from returned status; don't assume a requested alias was accepted unchanged.
3. Choose `reasoning_effort` only after selecting the model. `resolveBackgroundAgentModelRouting()` applies the provider/model capability gate; if an explicit effort is unsupported it throws rather than silently treating the model as capable.
4. Choose `speed` separately. Only supported `fast`/`standard` values are accepted; adapter normalizes unavailable fast tier to standard where applicable. User policy: while main chat is Anthropic, do not spawn Anthropic subagents; use OpenAI `gpt-6.1-sol` for low/medium and `gpt-6-luna` for xhigh/max + fast.
5. Give the worker the minimum category allowlist required. Categories are normalized and deduplicated; core tools are already available. Do not include a broad category “just in case”.
6. If a missing capability is discovered, the worker may request that category via `request_tool_category`; this is a deliberate follow-up escalation, not prompt-driven auto-grant.
7. Attach only explicit resource IDs needed for the task. Background workers do not inherit arbitrary browser/session state or the full caller menu.

### Recovery and result verification

- A completed result is not automatically accepted work. Read the result/error and changed-file summary, validate artifacts or test evidence, and reconcile conflicting outputs before returning.
- Distinguish `failed` from `timed_out`; a deadline can occur while the model call or tool call is still pending. Check persisted task/trace state before rerunning side effects.
- If the worker produced files, verify workspace root and paths. For safe parallel work, assign disjoint outputs or have an explicit merge owner; multiple tasks editing the same file are not a merge strategy.
- If a task should be resumed later, record `write_note(status:"open", task_id:..., thread:...)` and resolve it only after final verification. The background receipt and user-facing work note solve different continuity problems.
- Use `background_ops(action:"progress")` for an economical state summary, `status` for latest route/state, and `join` only when ready to collect/merge. Avoid poll loops when one internal watch would be appropriate.
- For Teams, let team event routing own member result delivery. For a standalone subagent, use `agent_run_ops`/task state. Do not splice the task ID into a team or peer watcher.

### Current history and compatibility notes

- PR #557 removed the unused `TaskRunner`/`start_task` and unmounted internal-agent-task route. That removal is intentional; it does not remove `background_ops` or the durable task system.
- PR #552 hardened scheduled-job/task review and handoff behavior; #549 fixes duplicate schedule fires and store races during warm handoff. Re-check current status after hot reload/warm handoff rather than assuming an execution record is final.
- `BACKGROUND_SPAWN_MAX_TOOL_CATEGORIES` limits the explicit worker category set to eight even when the schema accepts an array. A “category not loaded” failure is often missing provisioning, not a broken tool implementation.
- Older conversation memory may mention `tools` full-set injection or keyword auto-provisioning. The supported current path is explicit `tool_categories`, optional explicit resource links, and `request_tool_category` when needed.
- For an unresolved source/path/model constraint, return the exact blocker and one concrete next action. Do not fabricate a worker ID or claim a run started if admission failed.

## Related

- [05 Tools & categories](05-tools-and-categories.md) · [09 Teams](09-teams.md) · [10 Scheduling & automations](10-scheduling-automations-triggers.md) · [11 Memory, notes & Brain](11-memory-notes-brain.md)
- [01 Identity & paths](01-identity-and-paths.md) · [04 Chat pipeline & providers](04-chat-pipeline-and-providers.md) · [25 Sharp edges](25-sharp-edges.md)
- [tools inventory](generated/tools.md) · [category inventory](generated/tool-categories.md) · [test inventory](generated/tests.md) · [merged PR history](generated/changelog.md)

## Pending PR: durable one-shot background execution (not live)
The background-restart-resume branch persists original assignment, resolved route, workspace roots/resources, worker tool grants, history/checkpoints, outstanding tool-call IDs, full terminal results and join consumption before scheduling/delivery. Safe interrupted workers continue under the same ID/session; custom tool functions and unresolved tool outcomes block explicitly instead of replaying actions or approvals. timeoutMs remains a wait/join policy, not an execution deadline. Durable executable state is separate from bounded compatibility receipts. Deployment and runtime verification remain pending.

## Background steering identity invariant
`startBackgroundExecution` must register the public `bg_*` ID as the live runtime `taskId`. `backgroundSteer` resolves by that exact ID plus runtime kind; session-only fallback is deliberately not used. A progressing stream without this binding is not steerable even though the worker exists. Regression `background-steer-identity.regression.ts` exercises actual spawn registration with a fake handleChat, not merely a manually registered mock. Queued guidance is not proof of provider observation; applied status remains emitted only at the injection checkpoint. A not-yet-admitted worker can still reject live steering until registration.

## Planned ordinary-chat runs on Tasks (pending feat/planned-chat-tasks)
Ordinary chat execution remains owned by its original runtime. Valid declared progress is persisted as per-runtime ownerPid atomic files in config-dir planned-chat-runs/ (polling reads fresh files without writes; live foreign process owners remain running), exposed in /api/bg-tasks as sourceKind planned_chat, and updated by planned_chat_updated. These are NOT BackgroundTaskRunner records: only Open chat is offered. Four runtime IDs yield four entries. Checklist completion does not finish execution. Terminal history retains up to 500 records; missing owners become interrupted. `PlannedChatRunStore.rows()` reuses parsed records while the folder mtime and its own write generation are unchanged (10 s max age); when that cache expires it stats every record and re-reads only those whose mtime/size/inode moved (357 records: ~29 ms instead of ~280 ms on the glance/Tasks poll). Restart recovery explicitly copies/links prior plan to the new attempt. Needs You uses existing request ownership and endpoints; no new execution or permission path. Not live until merge/deploy.

**Background agent plans.** `trackBackgroundPlan` in `task-runner.ts` mirrors a declared `bg_plan_*` plan into the same store with a `backgroundAgent` field. The plan is saved with the execution, so a restarted agent keeps its place. These rows take the agent's final outcome, offer Open chat (the parent chat) but never Resume, and are skipped by `findResumableChatPlan`.

**Task list window (`GET /api/bg-tasks`).** `?finished=<N>` (optional `q=<text>`) opts into the windowed list built by `src/gateway/tasks/bg-task-list-window.ts`: every unfinished row (running, queued, paused, stalled, needs-you, ...) plus the newest N finished rows (`complete`/`completed`/`done`/`succeeded`/`failed`/`cancelled`), with `finishedTotal`, `finishedMatched`, `finishedReturned`, `finishedWindow`, `finishedCounts` (all finished rows by raw status, ignoring `q`) and `hasMoreFinished`. `q` filters finished rows only, with the desktop search's fields and substring rule (title, description, channel, brain job/date, plan and progress text). The route sorts and windows raw summaries first, so only shipped rows pay for `projectBgTaskRow` and model-ref lookup. Without `finished` the response is the legacy full list (older clients, other gateways' catalog fallback). Clients: mobile asks for 60 finished (`loadBgTasks({ finished })`, totals cached as `tasks-meta`; "Show more" grows the window once loaded rows run out; a deep-linked older task is pinned from its detail fetch); desktop asks for 200 (badges use the totals, finished columns get "Load older", search refetches with `q` when history is not all loaded, expanded columns stay expanded across refreshes). The planned-run read model (`PlannedChatRunStore.rows()`) reuses parsed rows while the folder's mtime and the store's own write generation are unchanged (max age 10 s); every write is tmp+rename and every prune an unlink, so other processes' writes still show up. Pruning skips re-reading records until there are more than 500 files. Measured on Raul's data (3,153 tasks, 236 planned runs, isolated gateway): mobile poll 3,131 KB raw / 269 KB wire / 233 ms -> 219 KB / 39 KB / 24 ms; desktop 3,892 KB / 394 KB / 223 ms -> 446 KB / 70 KB / 25 ms; legacy full list 235 -> 81 ms; `listPlannedChatRuns` 140 -> 3 ms. Test: `npx tsx src/gateway/tasks/bg-task-list-window.regression.ts`.

### Pending Tasks readable details (fix/tasks-readable-details, Nov8)
Read-only `task-note-evidence.ts` projects existing main-workspace intraday notes into planned-run detail/evidence APIs using exact source session plus run start/end. Ambiguous overlapping planned runs are excluded, never guessed from title/thread. Missing source/timestamps or files yield no notes. Background tasks use existing write_note journal detail (legacy 2000-character saved limit), alongside the evidence bus. No writes, capture, migration or execution changes; detail-only reads. Not merged/live.
