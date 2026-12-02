# 02 — Startup, gateway and runtime lifecycle

> Last verified: 2026-10-07 against PromSRC a48712ccc · **Owner area:** `electron/main.js`, `src/gateway/`, `src/runtime/`, `src/cli/`
> **Read this when:** tracing desktop boot, gateway health, runtime workers, process isolation, lifecycle handoff, or a service diagnostic.

## TL;DR
- `electron/main.js` is the desktop entrypoint. Its `startGateway()` resolves storage and ports, prepares environment/secrets, launches the backend entry (packaged: `dist/`; source checkouts: compiled `dist/` when the last completed backend build is current, otherwise `src/` via tsx; see "Boot and restart speed"), and relays the public gateway port to an internal listener.
- Default gateway port is `18789` (`DEFAULT_GATEWAY_PORT` in `src/config/gateway-port.ts`). Electron maintains a stable public port and a private loopback backend port.
- `src/gateway/server-v2.ts` is the composition root: it imports core factories and route modules, wires state, binds HTTP/HTTPS, then prewarms selected workers and resumes eligible interrupted work.
- `src/gateway/core/` provides startup, Express app and HTTP server primitives. `src/gateway/runtime/` is execution control/recovery/handoff, not the entire chat implementation.
- Full chat/tool execution remains gateway-owned. Targeted tasks (context builds, model calls, terminal/workspace, memory index/search) use purpose-built worker pools or child processes under `src/gateway/process/`.
- `/api/health` is the basic health/diagnostic surface; authenticated `/api/status` reports richer queue/runtime status. Read their current route implementations before changing health contracts.
- Graceful gateway shutdown is coordinated in `server-v2.ts` with lifecycle hooks, server/worker/persistence drains, and restart intent. Electron owns its managed gateway lifecycle and may relaunch it; don't kill random port owners.
- The CLI entry is `src/cli/index.ts`; it resolves the gateway port and has supervisor/recovery logic. CLI supervisor behavior and Electron's managed lifecycle are related but not interchangeable.
- Multi-instance behavior is data-root selection in `src/cli/gateway-instance-mode.ts` plus storage layout; do not invent `.prometheus-instances` paths without verifying the caller.
- See [generated/routes](generated/routes.md) and [generated/tests](generated/tests.md) for full endpoint/test inventories.

## Map
| Concern | Where (file → symbol) | Notes |
|---|---|---|
| Desktop startup | `electron/main.js` → `startGateway()` | Runs storage migration/state refresh, selects public/backend ports, sets environment and starts gateway child. |
| Gateway entry | `src/gateway/server-v2.ts` | Composition root, imports exit/startup diagnostics and wires routes/services/workers. |
| Gateway port | `src/config/gateway-port.ts` → `DEFAULT_GATEWAY_PORT`, `resolveGatewayPort()` | Default public port 18789; supports parsed/overridden ports. |
| Express app | `src/gateway/core/app.ts` → app factory | Middleware/static UI/health and app-level route mounting. |
| HTTP server | `src/gateway/core/server.ts` → `createServer()` | HTTP/HTTPS, sockets, upgrades/WebSocket and gateway fast paths. |
| Startup orchestration | `src/gateway/core/startup.ts` | Startup responsibilities split from server entry. |
| Execution control | `src/gateway/runtime/execution-controller.ts` | Coordinates admitted runtime execution and stop/abort semantics. |
| Node runtime abstraction | `src/gateway/runtime/node-runtime.ts` | Runtime/process snapshot/reporting surface. |
| Gateway handoff | `src/gateway/runtime/gateway-handoff-{host,client,bridge,protocol}.ts` | Durable coordination/forwarding for gateway ownership changes. |
| Lifecycle/restart context | `src/gateway/lifecycle.ts`, `src/runtime/supervisor-restart-request.ts`, `src/gateway/runtime/handoff-restart-forward.ts` | Shutdown hooks and explicit restart/handoff records. |
| Process supervision | `src/gateway/process/supervisor.ts` → process manager | Child process/PTY command lifecycle, timeout and cleanup. |
| Worker process framework | `src/gateway/process/runtime-worker-{broker,protocol,resources}.ts` | Bounded request/reply child-process and resource management. |
| Model worker pool | `src/gateway/process/model-call-worker-pool.ts` and `model-call-worker.ts` | Isolated model-call execution path; not a separate full-chat architecture. Every chat, agent and schedule shares it, one call per worker. The default ceiling scales with installed RAM, or the container's cgroup limit when lower (`modelWorkerMemoryBytes` + `defaultModelWorkerCount`: ~8 GB 3, ~16 GB 4, 32 GB+ 8; `PROMETHEUS_MODEL_WORKER_COUNT` overrides, 1-16). Workers start only under demand and idle out after 60 s, except the 2 warm slots. One slot is reserved for the FIRST model call of a new user message; tool-continuation rounds and automated work use the rest. Past 12 queued calls, a call falls back to the direct in-process path. |
| Context/memory workers | `context-build-worker.ts`, `memory-index-worker.ts`, `memory-search-worker.ts` | Worker entrypoints; clients are adjacent subsystem packages. |
| Instance data roots | `src/cli/gateway-instance-mode.ts` → `resolveGatewayDataDir()` | CLI instance naming/data separation; examine exact active code before path assumptions. |
| CLI | `src/cli/index.ts` | `prometheus` command, gateway startup/supervisor/recovery and operational commands. |
| Health/observability | `src/gateway/core/app.ts`, `src/gateway/server-v2.ts`, `src/gateway/diagnostics/` | Health/readiness, status queues, startup/exit diagnostics are separate contracts. |
| Diagnostics | `src/gateway/diagnostics/`, startup async diagnostics and exit diagnostics | Capture source/build/runtime state for incident triage; combine evidence with logs and status routes. |


## How it works

### Boot path: Electron-managed instance

```mermaid
flowchart TD
  A[Electron main.js] --> B[startGateway]
  B --> C[Resolve storage layout and migrate/refresh state]
  C --> D[Select stable public and loopback backend ports]
  D --> E[Start public relay; prepare environment and vault bootstrap]
  E --> F[Launch gateway server-v2 child]
  F --> G[core app + middleware/routes]
  G --> H[createServer and bind listener]
  H --> I[health readiness, warmups, resume eligible work]
```

`startGateway()` logs which layout mode is active, opens gateway logs, selects the port pair and starts the Electron relay. The child receives environment including `PROMETHEUS_DATA_DIR`, `PROMETHEUS_WORKSPACE_DIR`, `PROMETHEUS_GATEWAY_PORT` (public identity), `PROMETHEUS_GATEWAY_PUBLIC_PORT`, `PROMETHEUS_GATEWAY_INTERNAL_PORT`, and loopback host. In canonical storage it also receives `PROMETHEUS_STORAGE_LAYOUT=canonical` and `PROMETHEUS_RUNTIME_DIR`. Packaged deployments point to compiled `dist/gateway/server-v2.js`. Source checkouts start `dist/cli/index.js` with plain node when `electron/compiled-build-freshness.js` says `dist/` is current, otherwise `src/cli/index.ts` through tsx; the CLI supervisor re-decides for every gateway child it starts. Vault bootstrap is passed through the managed IPC/stdin channel; do not print it.

**Desktop gateway.log** (`<userData>/gateway.log`, e.g. `%APPDATA%\Prometheus\gateway.log`) holds Electron's `[main]` lines plus the supervisor's and gateway's stdout/stderr. `electron/gateway-log.js` writes it: every non-blank line starts with an ISO-8601 UTC timestamp (`2026-11-21T16:26:14.123Z [main] ...`); child output is reassembled per source (`supervisor-<pid>-stdout`/`-stderr`) so a stamp never lands mid-line, and a partial line is stamped with the time it started. The file rotates at 20 MB to `gateway.log.1` → `.3` (oldest dropped); writes during the swap are queued in order; if the move fails (file locked) it keeps appending, warns once and retries later. It appends across restarts on purpose (the replacement gateway reports the restart trigger). A file already over the cap at launch is renamed out (ms) and any archive over 2x the cap is trimmed to its newest whole lines in the background. To find a restart: `rg -n "Gateway restart requested|supervisor exited|Gateway launcher" gateway.log*`, then compare the timestamps. Test: `node scripts/test-electron-gateway-log.mjs`.

The relay keeps pairing, UI navigation and public port identity stable even if the gateway backend listener is bound on a selected internal port. Port ownership is deliberately managed by Electron; the gateway child must not independently repurpose the public identity port.

### Gateway composition and readiness

`server-v2.ts` imports exit/startup diagnostic hooks early, initializes shared state and runtime services, mounts routers onto the Express app, and chooses host/port from configuration/environment. `core/app.ts` creates the app; `core/server.ts` wraps Node HTTP/HTTPS, socket handling and WebSocket upgrades. After binding, `server-v2.ts` marks startup milestones, warms the skills/provider catalog and model-call pool off the critical path, starts recovery for eligible queued/detached turns, and only then schedules deferred foreground recoveries according to readiness policy.

`GET /api/health` is the lightweight health endpoint, currently described in `src/gateway/core/app.ts`. `/api/status` is a distinct authenticated API assembled in the gateway/chat router; it includes richer status such as gateway queues and is not a public liveness probe. The exact payload evolves; consult [generated/routes](generated/routes.md) and the current route before changing it. Startup async diagnostics and exit diagnostics live beside gateway code and produce evidence; they're not substitutes for either endpoint.

### Runtime and execution boundaries

- The gateway owns complete chat turns, conversation/session state, tool loop and live-runtime admission.
- `src/gateway/runtime/` handles execution contracts, admission/control, runtime host state and recovery/handoff coordination.
- `src/gateway/process/` is a collection of scoped isolation workers and supervisory command execution. `runtime-worker-broker.ts` launches bounded children using a protocol/resource contract; `supervisor.ts` is the process/PTY tool supervisor. These are distinct mechanisms.
- Model calls may dispatch through `model-call-worker-pool.ts`; context construction and memory indexing/search have their own worker/client paths. Check feature flags and actual call sites before asserting every call is isolated.
- Session/history and live runtime/recovery state—not an obsolete all-turn SQLite journal—are current authorities. Consult `src/gateway/session.ts`, `live-runtime-registry.ts`, and `runtime-recovery.ts` for persistence and reconstruction.

### Shutdown and restart/handoff

**2026-10-26 safety correction (worktree-tested, not live-deployed):** warm handoff must have registered listener ownership hooks and release/verify both listeners *before* checkpointing, freezing the runtime ledger or stopping schedulers. Missing hooks or a failed close abort before replacement launch. Existing SSE responses do not prevent a normal listener close; an isolated Windows Node20 test confirmed rebinding while SSE remains open. On replacement failure, a host with a listener **or any locally running runtime** remains alive with its handoff channel; cold recovery is permitted only once it is non-serving and idle. This can leave a degraded draining host until work finishes, but cannot intentionally kill its agents. Bind retries have a40s ordinary deadline and extend only while loopback health PID/process-start identity matches a live drain manifest. Foreign/stale/unresponsive owners remain bounded. Never kill an arbitrary port owner.

The 2026-10-26 incident proved the predecessor still owned the port after notice, not *why* its release was missed: existing logs contain no close-hook ownership evidence. A blocked loop can postpone the hook, but launch follows the awaited hook; slow SSE alone does not explain the observation. Do not describe that as a measured drain delay.

**Restart-path correctness (2026-11-07, branch `fix/gateway-restart-path`, pending merge; plan `workspace/plans/gateway-restart-interruptions/`):**
- *Incident.* From 10-27 to 11-07, 20 warm handoffs aborted with "Warm handoff listener ownership hooks are not registered". 16 of them came from the event-loop stall watchdog. Cause: `broadcaster.ts` called `await import('../lifecycle.js')`. Under tsx source mode that evaluates a second lifecycle instance whose `_shutdownHooks` server-v2 never set, and any later `require()` returns that copy too. The aborted restart left `_eventLoopStallRestartScheduled` stuck, which blocked the memory watchdog for the life of the process. 8 of 10 heap-OOM crashes (exit 134) followed this.
- *Fix.* Every restart caller (`broadcaster.ts` stall/memory watchdogs, `telegram-channel.ts`, `settings.router.ts`) loads lifecycle with `require()`. Lifecycle keeps its hooks, handoff-draining flag and IPC-listener guard in `processSingleton('lifecycle')` (`src/gateway/runtime/process-singleton.ts`, `globalThis` + `Symbol.for`). Every instance shares them, and a duplicate load logs a one-time warning.
- *Outcomes.* `gracefulRestart()` returns a `RestartOutcome`: `forwarded`, `handoff_started`, `handoff_aborted`, `exiting` or `spawn_failed`. `restartLeftProcessServing()` is true only for `handoff_aborted` and `spawn_failed`. On those outcomes the stall watchdog releases its latch straight away and applies a 10 min cooldown (`PROMETHEUS_GATEWAY_STALL_RETRY_COOLDOWN_MS`). For any other non-draining outcome, the latch expires after `PROMETHEUS_GATEWAY_STALL_LATCH_TIMEOUT_MS` (120 s). Either way it records `event_loop_stall_recovery_incomplete` in `gateway-recovery-events.ndjson`. The memory watchdog re-arms on the same outcomes. The `gateway_restart` tool reports `did not take effect (<outcome>)` instead of claiming success.
- *Memory trigger.* A sample now counts as under pressure when RSS ≥ `PROMETHEUS_GATEWAY_MEMORY_RESTART_RSS_BYTES` (4 GiB) OR heapUsed ≥ 70% of the real `heap_size_limit` (`PROMETHEUS_GATEWAY_MEMORY_RESTART_HEAP_RATIO`, 0 disables). On a default ~4 GB V8 heap (4144 MB here) the old RSS-only trigger sat at the heap limit itself, so it could never fire before an OOM. On scaled heaps (PR #834, 16 GB+ machines) the RSS pressure line is `max(RSS threshold, 70% of heap limit)`, so RSS never triggers below the heap line. The GC-confirm line is `max(RSS threshold, 70% of heap limit)` (`gcConfirmThresholdBytes`). Inside the 5 min GC throttle window after a GC-confirmed skip, routine pressure keeps skipping (a pre-GC reading cannot disprove that GC); an emergency reading is first confirmed with one forced GC (at most once per 30 s) and only recycles if it survives. A memory restart that leaves the process serving (`handoff_aborted`/`spawn_failed`) resets the sample count and waits `PROMETHEUS_GATEWAY_MEMORY_RETRY_COOLDOWN_MS` (5 min) before routine retry, logging `memory_pressure_recovery_incomplete`; emergencies are not delayed. If nothing is running when a warm memory recovery handoff aborts, it first retries once as a cold restart (`handoffPolicy: 'never'`), since there is no work to lose (not after `spawn_failed`, which is the cold path failing). The RSS emergency line is `1.5 x max(RSS threshold, 70% of heap limit)` so scaled heaps (PR #834) are not cold-recycled on RSS that lags a GC; an RSS threshold of 0 disables only the RSS arm. A dev-apply restart that does not take effect marks its coordinated batch `failed` and tells the agent to re-run `prom_apply_dev_changes`.
- *Callers report outcomes.* `buildAndRestart` returns `restartOutcome`; `prom_apply_dev_changes`, `gateway_restart`, Telegram quick/full restart and the settings restart route report a restart that did not take effect instead of claiming the gateway is restarting. A handoff that throws after the commit point reports `handoff_started` (the host is already draining).
- *Regression.* `src/gateway/runtime/gateway-restart-outcome.regression.ts` and `gateway-memory-active-work.regression.ts`.

**Queued restart preempted by another restart (2026-12-01, `fix/restart-queue-keeps-relaunch`):** `gateway_restart` on a busy gateway persists one merged request in `<configDir>/pending-gateway-restart.json` (`src/gateway/runtime/gateway-restart-queue.ts`) and fires it when the gateway is quiet. If something else replaces the gateway first (the stall watchdog's warm handoff, a crash), the boot pass used to drop that record as "no longer needed". That is right for a gateway-only request, but wrong when the request needed the desktop app relaunched (`electron/` in `affectedFiles` or `restartScope:'supervisor'`), because a warm handoff keeps the old Electron main. Now `boot.ts` passes `restartStillNeeded` -> `lifecycle.queuedAppRelaunchStillPending`: if the running app started before the request (`PROMETHEUS_ELECTRON_STARTED_AT`, stamped by `electron/main.js`; older apps fall back to the Electron pid start time on Windows), the new gateway adopts the record (`adoptedAt`) and fires it normally, so exit 43 still relaunches the app. A host draining after a warm handoff no longer touches the queue at all, so it cannot wake and delete the replacement's freshly queued request. Regressions: `gateway-restart-queue.regression.ts` (5b and the draining-host case) and `gateway-handoff.regression.ts`.

`server-v2.ts` installs lifecycle shutdown hooks and handles `SIGINT`/`SIGTERM` via `gracefulShutdown()`. The gateway enters drain behavior: stop/admission control and server closure prevent new work, active resources are given their configured completion/abort window, worker pools and persistence queues are asked to finish, and shutdown/restart context is recorded. Exact order and timeout policies are in `gracefulShutdown()` and `src/gateway/lifecycle.ts`; don't add a new worker without adding it to the appropriate drain/close owner. A restart may be forwarded through the handoff protocol or surfaced to Electron/CLI using an explicit request/result; restart is an app lifecycle action, not an arbitrary shell process kill.

**Safe operational procedure:**
1. Use the approved Prometheus runtime diagnostic/operations path for this running host; gather `/api/health`, `/api/status`, gateway logs/startup/exit diagnostics and process ownership first.
2. Confirm this is the intended Electron-managed instance and inspect whether a hot-restart/handoff or active work is in progress.
3. Request lifecycle restart through its owning UI/tool/supervisor procedure, allowing the drain/handoff path to persist context and resume work.
4. Verify fresh health/readiness plus UI reachability and resumed work after lifecycle completion. Avoid broad process termination, port-owner killing or invoking a restart during autonomous goal mode.

This guide is architectural, not authorization to run a restart command. Runtime restart actions can be policy-gated and destructive to active work.

### CLI and multiple instances

`src/cli/index.ts` declares the `prometheus` command and shares `DEFAULT_GATEWAY_PORT`, `parseGatewayPort()`, `resolveGatewayPort()`, and `resolveGatewayDataDir()`. It includes health polling/supervisor policy and explicit restart request handling. When diagnosing the CLI, inspect `src/cli/gateway-supervisor-policy.ts` and instance mode alongside the CLI entry.

`src/cli/gateway-instance-mode.ts` resolves a gateway data root using instance options. For an isolated instance without an explicit data directory, it uses `<installRoot>\\.prometheus-instances\\port-<selectedPort>`; explicit data root is used as supplied, and primary instance stays at the requested/install root. Isolation is selected by canonical-dev, new-instance, or auto-instance on a non-preferred port. Never assume Electron and a separately launched CLI share one gateway or data root without checking environment, port and instance ID.

### Boot and restart speed (2026-11-21)

- **Compiled entry for source checkouts.** `npm run build:backend` is `scripts/build-backend.mjs`: it takes the exclusive dist/ build lock (`dist/.build-in-progress.json`, O_EXCL create; drops `dist/.build-complete.json`), runs prune-dist, tsc and the copy steps, writes the completion stamp only if every step succeeded and it still holds the lock, and releases the lock in `finally`. `electron/compiled-build-freshness.js` → `checkCompiledBuildFreshness(root)` is fresh only when `dist/cli/index.js` and `dist/gateway/server-v2.js` exist, the completion stamp exists, no build is in progress, and no file or folder under `src/` or `extensions/prometheus-personal-chrome/` changed after that build started (stat walk, ~120-180 ms, stops at the first newer entry; folder mtimes catch deleted and renamed files), and every source root recorded in the stamp still exists (a deleted or renamed tree counts). A second concurrent `build:backend` in the same checkout is refused while the lock owner is alive (no age-based eviction; a lock whose owner process is gone is replaced), a build that lost the lock can neither publish nor remove it, and `prune-dist` drops the completion stamp whenever it deletes output. Electron dev launches (`resolveGatewayLauncherCommand`) start the compiled CLI with plain node when fresh. The CLI (`resolveGatewayEntryForTerminal`) re-checks before every child launch and relaunch, and lifecycle self-spawns (`resolveDirectGatewayLaunch`) use the same check. Editing `src/` and restarting without a build runs tsx automatically; a compiled supervisor then adds the checkout's tsx loader (`sourceLoaderExecArgv`). Runtime workers fork with the gateway's execArgv, so they follow its mode. Each decision is logged: `[main] Gateway launcher: ...` in Electron's gateway.log, `[GatewaySupervisor] Gateway entry: ...` from the supervisor. A failed or interrupted backend build leaves no completion stamp, so launches stay on tsx until the next good build.
- **Planned restart exit.** Exit 42 (`gracefulRestart` under a supervisor: gateway_restart, Settings restart, memory-pressure recycle, queued restarts) relaunches after 100 ms, skips the netstat port-owner scan and the port-clearing probe, and boots as a normal (not hot) start. It used to take the crash path: `execSync('netstat -ano')` (~1.5 s right after a process exit on Windows), a 2-3 s backoff, then another probe. Crash-loop backoff still applies after 8 launches without a healthy probe.
- **Pre-listen work removed.** Bundled skills seed each real folder once (`.prometheus/skills` is usually a junction to `workspace/skills`) and derive the trigger baseline once. The terminal banner checks search-key references without decrypting the vault (each entry's first decrypt is a ~0.4 s synchronous PBKDF2). `chat/attachment-context.ts` loads mammoth, pdf-parse and xlsx on first use.
- **Post-listen work no longer blocks the first UI requests.** `SkillsManager.warmInBackground()` loads packages in ~12 ms slices with event-loop yields; a synchronous access still scans immediately and the warm then discards its partial work. The provider catalog warm (vault key derivation for provider tokens) starts 5 s after listen instead of 250 ms. The empty-catalog check `recoverSkillsIfEmpty()` reads the catalog, so it runs from the warm's completion callback (or right away if a request already scanned; 30 s fallback). It used to be a fixed 2 s timer from import that fired mid-warm and forced the whole scan synchronously: a ~1.3 s event-loop stall about 4-5 s after every start that hit whatever request arrived then.
- **Still on the post-listen path (not changed):** the startup provider probe (`core/startup.ts` → `getProvider` → OpenAI OAuth `loadTokens`) does a synchronous vault key derivation (~0.4 s) and a vault write (~0.2 s). Moving it needs vault work (secrets area).
- **JSON responses and the chat list.** `core/json-response.ts` owns JSON sending: the `compressLargeJsonResponses` middleware (installed in `core/app.ts`) sends `res.json()` bodies of 16 KB+ brotli q4 / gzip 5 when the client accepts it, off the event loop, and keeps Express conditional-GET behavior (ETag from the app's `etag fn` over the uncompressed body, bodiless 304). Vary is appended, so CORS's `Vary: Origin` survives. Routes that already hold the serialized text call `sendJsonText()` so the body is stringified once. SSE, static files and HEAD are untouched. `GET /api/sessions` attaches project membership from `listSessionProjectMembership()` (project-store), a per-file cache keyed by size/mtime/file id, so a warm call reads no project file. Reading and path-confining every project file per request used to be ~40 ms of every list call. Measured on a 1,618-chat index: 20-chat page 42 → 7 ms, 160-chat page 46 → 10 ms, full list 77 → 31 ms. Desktop's WebSocket reconnect catch-up fetches the same 160-chat page as the periodic refresh, not the bare list (~1 MB).
- **Electron.** The Tailscale Funnel retarget runs async (`execFile`, 12 s timeout) instead of blocking the supervisor spawn, and the dev renderer cache reset runs while the gateway boots.
- **Measured** on an isolated gateway (seeded preview data, Raul's PC), old tsx path vs now: gateway spawn → `/api/health` 7.3-11.5 s → 2.9-3.3 s; first `/api/sessions` after health 1.9-4.5 s → 0.2-0.3 s (seeded with 12 chats; with a real 1,618-chat index the post-warm stall above still added up to ~1.4 s until it was fixed); supervised cold start 10.8-11.2 s → 5.0 s; planned restart request → back up 13.3-14.1 s → 3.9-4.1 s. Reproduce by launching the supervisor (`dist/cli/index.js gateway start` with `PROMETHEUS_ELECTRON_MANAGED=1` and the vault key on stdin) against an isolated data dir and calling `POST /api/lifecycle/restart`; `logs/startup-timeline.jsonl` has per-boot import/listen/post-ready marks.

## Config & knobs

- `gateway.port` and `DEFAULT_GATEWAY_PORT=18789`: requested/default gateway port; validated/normalized by `src/config/gateway-port.ts`.
- `PROMETHEUS_GATEWAY_PORT`: public gateway identity; Electron also sets `PROMETHEUS_GATEWAY_PUBLIC_PORT` and `PROMETHEUS_GATEWAY_INTERNAL_PORT` for relay/backend.
- `PROMETHEUS_GATEWAY_INTERNAL_HOST=127.0.0.1`: Electron-managed backend bind host.
- `PROMETHEUS_APP_DATA_DIR`, `PROMETHEUS_DATA_DIR`, `PROMETHEUS_RUNTIME_DIR`, `PROMETHEUS_WORKSPACE_DIR`, `PROMETHEUS_STORAGE_LAYOUT`: storage path/mode controls; see [01 Identity and paths](01-identity-and-paths.md).
- `PROMETHEUS_ELECTRON_MANAGED`, `PROMETHEUS_ELECTRON_PID`, `PROMETHEUS_ELECTRON_SUPPORTS_RELAUNCH`, and `PROMETHEUS_GATEWAY_PROCESS_STARTED_AT`: managed-process context for gateway lifecycle.
- Supervisor thresholds in `src/cli/index.ts` are environment-configurable (startup timeout, attempts, health timeout/failure count, busy grace). Prefer exact constant names/defaults from source when tuning; do not copy stale values.
- `PROMETHEUS_STARTUP_DIAGNOSTICS=1` enables optional startup HTTP timing diagnostics in `src/gateway/core/app.ts`.
- `PROMETHEUS_GATEWAY_LOG_MAX_MB` (default 20) and `PROMETHEUS_GATEWAY_LOG_KEEP` (default 3 archives): desktop `gateway.log` rotation size and history, read by Electron at launch (`electron/gateway-log.js`).
- `PROMETHEUS_GATEWAY_USE_SOURCE=1` forces a source checkout to run `src/` via tsx (Electron launcher, CLI supervisor, lifecycle self-spawn); `PROMETHEUS_GATEWAY_USE_COMPILED=1` forces `dist/`. Neither set: compiled when the last completed backend build is current (see Boot and restart speed).

## Gotchas / sharp edges

- **Public port is not necessarily the child listener port:** Electron's relay and backend use separate public/internal ports; read startup logs and environment before probing localhost.
- **Health vs status:** `/api/health` is lightweight health/readiness, `/api/status` requires gateway auth/account access and provides fuller diagnostics. Do not use an auth failure from status as proof that the server is down.
- **Bounded worker != isolated turn:** worker pools isolate selected operations only. The whole chat/tool loop remains in gateway runtime and uses runtime admission/recovery controls.
- **Drain ownership:** adding process pools, persistence queues or timers requires matching lifecycle cleanup. Otherwise shutdown can hang or strand child work.
- **Handoff is not a blind restart:** restart context and active turns may be forwarded/recovered. Respect lifecycle protocol and verify health plus continuation.
- **Port occupancy is not authorization to kill:** Electron must not kill an arbitrary process simply for owning 18789; inspect instance and owner.
- **Two interfaces, two runtimes:** CLI supervisor may launch/monitor a process distinct from the Electron-managed one. Confirm config/data root, process, port and profile.
- **Don't cargo-cult paths:** v2 `runtime/` vs `workspace/` and legacy `.prometheus` roots coexist during migration.

## How to change it safely

1. Read current startup/route/lifecycle source, and classify whether the change belongs in Electron, core gateway, runtime controller, worker broker, CLI supervisor or diagnostic subsystem.
2. For endpoint changes, inspect `src/gateway/core/app.ts` and `server-v2.ts` wiring; run the focused regression named in [generated/tests](generated/tests.md), then auth/readiness route tests.
3. For workers/processes, inspect worker protocol, client and all cleanup/drain call sites. Run relevant `*.regression.ts` files for the process worker, timeout/PTY, pool, runtime handoff and shutdown paths.
4. For path/instance changes, test both legacy and canonical layouts and isolated instance roots; don't test by moving live user data.
5. Use the mandatory source-edit worktree/PR process in [07 Source editing and PR workflow](07-source-editing-and-pr-workflow.md). Build/sync as required by the source workflow; do not use this doc task to operate the running machine.
6. Live verification after an approved change: health endpoint, authenticated status, process ownership/port relay, UI connection, logs, worker drain, and resumed work when applicable.

### Memory and OOM evidence (PR C, 2026-11-07)
- **Heap limit for the gateway child.** The gateway child inherits no `--max-old-space-size` by default, so V8 caps it at its built-in default. `src/gateway/runtime/gateway-node-flags.ts` → `gatewayNodeFlagExtras()` now adds `--max-old-space-size=min(8192, floor(25% of RAM in MB))`, added only when that value is at least 4096 (16 GB+ RAM). On machines under 16 GB no flag is added, so V8's default (about 25% of RAM) applies. It is applied in `src/cli/index.ts` → `gatewayChildArgs()`, which is the `prom gateway start` supervisor's child spawn. Skipped when `NODE_OPTIONS` or the execArgv already set the flag. `PROMETHEUS_GATEWAY_HEAP_LIMIT_MB=<n>` overrides it, and `0` disables it.
- **Desktop path.** `electron/main.js` → `startGateway()` spawns the CLI supervisor (`cli/index.ts gateway start`), not the gateway node process. The supervisor is therefore the single place the heap flag reaches the child, and the desktop gets it without changes to `main.js`.
- **Near-limit heap snapshots (off by default).** `PROMETHEUS_GATEWAY_HEAPSNAPSHOT_NEAR_LIMIT=1` adds `--heapsnapshot-near-heap-limit=1 --diagnostic-dir=<configDir>/logs/heap`. Snapshots can be gigabytes, so `pruneGatewayHeapSnapshots()` keeps only the newest `.heapsnapshot` and runs at sampler start.
- **Heap-pressure sampler.** `src/gateway/runtime/heap-pressure-sampler.ts` samples every 60 s (unref'd). When `heapUsed >= 60%` of `heap_size_limit` it appends one NDJSON record to `<configDir>/gateway-heap-pressure.ndjson`. Each record holds heap stats, per-space usage, `process.memoryUsage()`, and the active runtime ids/kinds from `runtimes/active-runtimes.json`. The file rotates to `.1` above 5 MB. It starts from `server-v2.ts` in `onMainListenerReady` and stops in the `stopHeartbeat` shutdown hook. `PROMETHEUS_GATEWAY_HEAP_SAMPLER=0` disables it.
- **Attributing retained heap safely.** Never take a heap snapshot of the live gateway: a ~1 GB heap pauses it long enough for heartbeat drift to trigger a restart. A full GC through the inspector (`process._debugProcess(pid)`, then `HeapProfiler.collectGarbage`) pauses ~0.3 s and tells retained from garbage; `HeapProfiler.startSampling` with the collected-object flags shows allocation churn without pausing. To find what holds memory, boot the compiled build in preview mode against a copy of the data with a `--require` preload that starts the sampling heap profiler before any module loads, drive the real desktop UI at it, then GC and dump the sampling profile (`reviews/perf-audit-2026-11-28/heap-probe-*.{ps1,mjs,cjs}` + `analyze-heapprofile.mjs` in the runtime workspace). Boot alone is ~100 MB; on 2026-11-28 the first desktop reconnect took it to ~1 GB (process store 552 MB, sidebar badge transcripts 291 MB), and after the fix it settles at ~190 MB.
- **How to read the evidence.** Look for records with `heapUsedRatio` near 1 and `runtimes` listing the active runs at that moment. Compare `heapSpaces` (old space vs. large object space) to see what is growing. A process that restarts with no pressure record shows the sampler never crossed 60%, so the OOM was not heap-driven.
- **Duplicate module state.** Dynamic `import()` from a non-entry module under tsx source mode can load a second instance of a stateful module. Guard: `npm run check:stateful-imports` (see [25](25-sharp-edges.md)).

## Related
- [01 Identity and paths](01-identity-and-paths.md)
- [03 Prompt assembly and context](03-prompt-assembly-and-context.md)
- [04 Chat pipeline and providers](04-chat-pipeline-and-providers.md)
- [07 Source editing and PR workflow](07-source-editing-and-pr-workflow.md)
- [08 Agents, tasks and background work](08-agents-tasks-background.md)
- [generated/routes](generated/routes.md) · [generated/tests](generated/tests.md) · [generated/source-map](generated/source-map.md) · [generated/changelog](generated/changelog.md)

Multi-instance detail verified from `resolveGatewayDataDir()`: it preserves the primary instance at the requested/install root. For non-primary roots, canonical-dev/new-instance/auto-instance (when selected port differs from preferred) select isolation; with a selected port and no explicit requested root, the path is `<root>\\.prometheus-instances\\port-<selectedPort>`. Explicit requested data root is returned as supplied/resolved; without isolation, no data-dir override is returned.

`GET /api/health` returns `ok`, uptime/PID/timestamp, model-busy and active-runtime information plus memory maintenance status. It is lightweight but not just a boolean.


### Diagnostic checklist

Use evidence in this order so a failed UI connection is not mistaken for a dead backend:

1. Identify which process tree owns the gateway (Electron-managed child or CLI supervisor), its command line, working directory, start time and selected instance ID.
2. Confirm public and internal ports separately; probe `GET /api/health` on the intended reachable surface, not a guessed backend port.
3. If health succeeds, check `/api/status` with the same authorized client and examine `gatewayQueues`, worker pool status and live runtime status as currently exposed.
4. Correlate logs with startup milestones and shutdown/exit diagnostics. `src/gateway/diagnostics/` holds diagnostic collectors and source-state helpers; inspect the specific file in use rather than assuming a single health monitor.
5. Check for an active lifecycle handoff manifest/socket and the recorded restart reason before concluding a replacement gateway never started.
6. After a drain/restart owned by the correct launcher, re-probe both public and internal listeners, open the UI, and verify the session/runtime continuation rather than only the PID.

The generated test inventory lists the maintained contract tests. Recent gateway changes include stale-aborted runtime settlement and recovery ownership fixes, plus cold/warm handoff reliability; they make runtime ownership and live session status especially important during a restart investigation. Trust current source and test names over older architecture notes.

The warm handoff host in `src/gateway/runtime/gateway-handoff-host.ts` owns a local socket and a manifest under the selected gateway state directory. It sends an authoritative snapshot of running runtimes on connect, retains a bounded queue of broadcasts until the replacement connects, tracks sent/dropped frames and accepts handoff control operations. `lifecycle.ts` injects the snapshot and control handlers, keeping the host transport separate from runtime registry policy. A handoff diagnosis should inspect host status, manifest/socket presence and replacement connection rather than treating a still-live old process as proof of failed restart.

### Deferred main-chat recovery claims (2026-11-03)
A crash-interrupted main-chat turn is replayed by exactly one gateway: `retriggerInterruptedMainChat` (`routes/chat/pipeline/restart-continuity.ts`) takes an exclusive claim file in `<config>/runtime-recovery-claims/<runtimeId>.main_chat_retrigger.claim` (`runtime/recovery-claims.ts`). If the claim's owner pid is dead, one later gateway may take it over once (a `.takeover` marker enforces the single takeover); a live owner or a fresh unreadable claim (under 30s, possibly mid-write) is never taken over. The post-listener drain in `server-v2.ts` goes through `stepDeferredMainChatRecovery` (`runtime-recovery.ts`): it drops a runtime whose durable record is no longer recoverable (for example retired by a newer user message) and stops after `MAX_DEFERRED_MAIN_CHAT_DRAIN_MS` (5 minutes) of failed admissions, time-based so the 400ms planned cadence and the 4-10s crash cadence get the same window. A takeover whose claim rewrite fails is undone, so a later pass can retry. Before this, a claimer killed mid-replay left the turn skipped for 24h with `[RuntimeRecovery] Skipped retrigger ... another gateway process already claimed it` every few seconds. Now look for `Took over recovery claim` or `Stopped deferred recovery` instead.

## UNVERIFIED
- Exact operator-facing restart command/UI sequence varies with deployment and policy gates; use the runtime operations tool/surface and the current Electron/CLI owner rather than copying a shell command from an old note.

## Change safety matrix

| Change | Must inspect | Verify |
|---|---|---|
| Default/listener port or relay mapping | `gateway-port.ts`, Electron port relay, `core/server.ts` | occupied-port path, public and backend listeners, cross-device UI/pairing |
| Startup order/readiness | `server-v2.ts`, `core/startup.ts`, diagnostics | readiness endpoint before expensive warmup, route registration order, existing-session recovery |
| Add worker/process | worker entry, client/broker, resource limits, all references in drain owner | timeout, cancellation, crash/replacement, no orphan child, shutdown idle and busy cases |
| Change runtime handoff | host/client/protocol + lifecycle + runtime registry | snapshot freshness, queued event delivery, duplicate/replayed events, dropped queue counters |
| Change instance path | instance option parser + `resolveGatewayDataDir()` + storage resolver | primary unchanged, non-default selected port isolated, explicit root honored, no directory collision |
| Change health/status contract | app health handler + authenticated status route | unauthenticated liveness, authenticated richer payload, queue/worker/runtime accuracy |

Never use a broad “kill node” cleanup as a test. The gateway, build tools and unrelated user services can all be Node processes; target selection must be grounded in process tree/command line and managed lifecycle authority.

## Owner interfaces

- Electron keeps user-facing app lifecycle, public HTTP relay and gateway child ownership in `electron/main.js`. Renderer reload and gateway-process replacement are not the same operation; restarting Electron-scoped code may require an app-level relaunch rather than in-process handoff. A gateway restart does not reload the renderer by itself. The desktop page reloads when `GET /api/web-ui/build` (core/app.ts -> `core/web-ui-build-id.ts`, the service worker's id, no-store and unauthenticated like `/api/health`) changes. See self/17 "Picking up a new web UI".
- Gateway `lifecycle.ts` owns close hooks/cleanup ordering, while `gateway-handoff-host.ts` owns handoff socket transport/manifest/queue. `server-v2.ts` provides concrete callbacks and route/process composition. Keep the seams: transport does not decide runtime recovery policy.
- CLI `gateway-supervisor-policy.ts` produces monitor/recovery decisions. `src/cli/index.ts` owns polling and child process actions. Electron's `supervisor.ts`/managed-child code is a separate supervisor implementation.
- The command supervisor at `src/gateway/process/supervisor.ts` manages user shell/PTY commands; it is not the top-level gateway process manager. Use the full path to distinguish both `supervisor` names.

## Pending PR: background restart continuation (not live)
The background-restart-resume branch adds dedicated versioned background execution recovery after executor wiring, inside the preview-disabled runtime recovery boundary, and again after predecessor handoff release. Recovery checks persisted process ownership; generic formal-task recovery no longer treats background-agent IDs as formal tasks. Deployment and runtime verification remain pending.

## Stored-thread diagnostic allocation bound (Oct31)
`src/gateway/routes/chat/context-window.ts::estimateJsonTokensForModel` uses `context/json-footprint.ts::countJsonContainerChars` for plain JSON containers. It counts serialized UTF-16 characters, including escape expansion, without constructing full transcript strings. JSON containers still use the existing code/log heuristic divisor3.1, so context estimates and response shape stay unchanged. Accessors/custom serializers/exotic containers/cycles retain the existing native fallback. This is allocation control, not a cache or restart-policy change.

Evidence: 2026-10-31 ten-second live allocation sample attributed184304208 bytes to whole-session JSON estimation and44911752 to its caller. Earlier memory watchdog exit42 interrupted active work; a later exit134 remains unattributed. Removing this measured churn does not establish that all crash causes are resolved. Regression covers Unicode/escapes/omissions/shared references/native fallback boundaries and a multi-megabyte transcript without JSON serialization. No live restart is required to validate the isolated regression; deployment remains approval-gated.

## Active-work-aware memory recovery (pending repair, 2026-10-31)
Routine watchdog pressure no longer unconditionally cold-recycles active chats/agents. After the existing GC check, `decideActiveWorkMemoryRecovery` defers while model work OR any locally running runtime exists, and diagnostics report `memoryPressureDeferredForActiveWork`. The delayed restart callback checks again both before and after loading lifecycle code. Idle routine restarts use normal handoff policy as a race-safe fallback. Emergency cold recovery runs at 85% of the actual V8 heap limit (was 90%; 2026-11-07, `PROMETHEUS_GATEWAY_MEMORY_EMERGENCY_HEAP_RATIO`), 1.5x the configured RSS recycle threshold, or less than 256 MiB available host memory. Invalid measurements fail safe to emergency. Existing disabled-autorestart settings still apply. A source-apply deferral must retry later rather than force process.exit. This protects healthy active work from routine maintenance; fatal crashes and genuine exhaustion still interrupt gateway-owned execution. Full crash isolation is not provided by this change.
Regression: `src/gateway/runtime/gateway-memory-active-work.regression.ts`, existing memory recovery suite, and JSON footprint suite. All use isolated decisions/fixtures; no live restart required to execute them.

### Pending human questions and foreground watchdogs (2026-10-31)
A pending question/login card with a live resolver suspends both foreground age and semantic-stall watchdogs until its actual durable expiry. The card must belong to the current session and current question call (or exact resumed question ID); an old card, settled/expired card or detached waiter is not an exemption. Ordinary process/background waits retain fixed capped deadlines; transport heartbeats never renew them. `semantic_progress_stall` and `max_age_exceeded` are foreground-turn interruptions, not proof of a gateway process restart or measured downtime. Recovery provenance labels them TURN WATCHDOG.

## Memory-pressure recycle and the resource registry

- `.prometheus/resources/registry.json` is owned by `ResourceStore` (`src/gateway/resources/resource-store.ts`). The parsed registry lives in memory, keyed by file `mtimeMs:size`. Mutations edit it in place and schedule one coalesced flush (1.5 s, plus on exit). An external edit changes mtime/size and forces a reload when nothing is pending.
- Since perf/resource-store-hot-path, that in-memory state is shared per registry file across every `ResourceStore` instance in the process. `getResourceStore()` makes one per workspace path, and task agent workspaces used to ping-pong full flush+reparse cycles.
- Dedupe lookups (`findExisting`) and `getVersion` use per-state indexes instead of O(R x V) scans. See `self/10` "Cron hot path" for numbers. The stall on cron ticks (8-14 s) came from here, not from the scheduler.
- Retention at flush (`pruneState`): non-task kinds keep 20 versions / 60 provenance. `task` resources keep `PROMETHEUS_TASK_JOURNAL_VERSION_RETENTION` versions (default 3, `0` = keep all) and 8 provenance events. Versions referenced by `currentVersionId`, a thread link, or a reference pin are never pruned. Snapshot files under `content/` are deleted only when no kept version references the same path.
- Before the first task-journal prune in a process, the on-disk registry is copied to `resources/registry.backup-<epochMs>.json`. The copy goes to a temp file, is size-checked, and is renamed into place only when complete, so a partial copy never counts. The copy is skipped when a non-empty backup newer than 24 h exists. If the backup fails, every task version and snapshot is kept for that flush (warning logged once) and the next flush retries. After each new backup only the newest 2 `registry.backup-*.json` files are kept; older ones are deleted, and a pre-PR backup counts toward that window.
- Diagnosing a heap or stall spike: check registry size and resource/version counts first. A large `task` share means task-journal churn.

## Mobile main-chat queue ownership

The paired mobile follow-up queue in `src/gateway/routes/chat/mobile-queue.ts` starts after handoff adoption and foreground recovery setup. The draining predecessor must not write the shared queue file once it yields dispatch. The replacement reconciles stale claims against persisted user-message/steer IDs and pauses a backlog behind an interrupted or adopted runtime. A queued admission's user row is not proof that tools or the model finished. Unexpected crash recovery does not replay a queue-owned prompt; an explicitly planned restart retains the normal continuation mechanism. See `18-mobile-app.md` for the composer and operator behavior.

### Declared plans on restart recovery
An eligible ordinary chat turn resumes the checklist saved for its exact interrupted runtime and session, without requiring a “continue” message. Completed steps stay closed. The restart itself is not proof that post-restart verification succeeded: the assistant must call `complete_plan_step` with a note before reporting success. If it exhausts its retries, the user sees the outstanding step and Tasks keeps it paused. Recovery does not sweep or retry historical paused cards.

### Startup import boundary: image processing
On Windows, a complete TCP snapshot with no matching local endpoint means an empty port; IPv6 is included and unrecognized output or ambiguous states still use Get-NetTCPConnection. A fresh desktop source profile with all document packages installed records setup completion without opening the installer. Each boot still seeds missing bundled skills before the scan; for fresh or byte-identical native skill manifests with no per-skill overlay there is nothing to migrate. Any mismatch, overlay or incomplete read retains the validated migration and backup path, with no on-disk fast-path cache.

Electron's CLI supervisor does not import the jobs database or Ollama client for unrelated CLI commands; the commands that use those dependencies load them on demand. The desktop interaction, screenshot and creative route modules can be registered without loading Jimp or the creative segmentation pipeline. They load at the first operation that needs them; the native sharp path still has the same Jimp fallback. This changes neither gateway readiness nor restart/recovery order. Verify the compiled import graph and a real fallback crop with `node scripts/test-startup-image-codecs.mjs` after building the backend.
