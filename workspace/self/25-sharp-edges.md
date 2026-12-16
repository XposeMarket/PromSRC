# 25: Sharp Edges

> **Last verified:** 2026-10-07 against PromSRC `a48712ccc` · **Owner area:** cross-cutting
> **Read this when:** something behaves strangely, a tool "fails", or you're about to do something irreversible. Add a new edge whenever you lose 10+ minutes to one.

## TL;DR
- There are **two copies of self/**: the workspace one (this one, canonical for agents) and `PromSRC/workspace/self` (git-tracked, shipped). See §1.
- **`gh` is not installed.** Use `connector_github`. `workspace_git(action:"open_pr")` fails.
- **Zero search results usually means wrong search mode,** not a broken tool. Alternation (`a|b`) needs `regex:true`.
- **The live checkout has ~140 unrelated dirty files.** Never `git add -A`, reset or clean in `C:\Users\rafel\PromSRC`.
- **Paid media runs cost real money.** Check the model's input schema and quote the cost before every run.

## 1. Two self/ directories
| Copy | Path | Who reads it |
|---|---|---|
| Workspace guidebook | `%APPDATA%\Prometheus\workspace\self\` | The runtime: `prompt-context.ts` resolves `self/index.md` and `self/06-image-voice.md` relative to the **workspace** |
| Repo copy | `C:\Users\rafel\PromSRC\workspace\self\` (111 tracked files) | `scripts/test-self-doc-drift.mjs` (checks index links), packaging/public workspace seeding, PR diffs |

PRs have edited the repo copy (e.g. #559 changed `WEB_UI_THEMES.md` on 2026-10-07), so the two drift apart. **Decision pending (Raul):** sync this rebuilt guidebook into the repo copy via a PR, or point the repo at it. Until then, edits made in a PR to `PromSRC/workspace/self` must be mirrored here by hand. `dev-source-approvals.ts` treats both `self` and `workspace/self` as self-doc dirs.

## 2. Git, PRs, worktrees
- **PR work only in `C:\Users\rafel\promsrc-pr\<slug>`** (git worktree). Inspect branch and dirty state before creating or switching.
- **Worktrees have no `node_modules`.** The established trick is a directory junction to PromSRC's `node_modules`. Never `npm install` into the live checkout from a worktree.
- **Force-removing worktrees can be blocked by goal policy.** Stale scratch worktrees (`promsrc-pr\lf-check`, `main-check`) were left registered. Clean them up deliberately with `git worktree list` / `remove`.
- **No self-merge.** Astra (Codex) reviews and merges Prom PRs when green. The exception: Raul says "build it / get it live", in which case carry it through merge → pull → build → restart → smoke test.
- **`$LASTEXITCODE` is unreliable through PowerShell pipelines.** Check the run's own exit code.

## 3. Search & file tools
- `workspace_read grep/search` defaults to **literal** matching. A pattern with `|`, `(`, `\d` and no `regex:true` returns 0 matches plus a warning. Retry with the right mode before suspecting the tool.
- `search_files` **default-excludes `dist/`, `build/`, `generated/`, `temp/`, `logs/`**. Searching built output returns nothing silently. Use `rg` via `workspace_run` with an explicit path.
- `search_files` pages its results. The header reads `Showing X-Y of N matches`. When `has_more=true`, pass the returned `next_offset` as `offset` to get the next page. A total shown as `at least N` means the search hit its storage cap (up to 1000 stored matches), so more matches exist beyond it. It is not a complete count. Before 2026-11 the header said `80 of 240 (160 omitted)` with no way to fetch the rest.
- Note the default exclude on `generated/` in particular: `self/generated/` won't show up in default searches. Search it explicitly.
- Big tool outputs get spilled to `temp/tool-results/*.txt` (`[TOOL_RESULT_ARTIFACT]`). Read the targeted range; don't rerun the command.
- Giant files: `src/gateway/routes/chat.router.ts` (~17k lines) and `src/gateway/prompt-context.ts`. Grep for symbols, then read windows. See [generated/source-map.md](generated/source-map.md).

## 4. Windows / PowerShell
- In `workspace_run`, `"*.ts"` inside complex one-liners can break PowerShell parsing. Keep globs in simple commands, or use `-g '*.ts'` with single quotes.
- `Join-String` doesn't exist in Windows PowerShell 5.1. Use `-join`.
- **MAX_PATH (260):** deep media paths (trend-pipeline frames reached 278 chars) fail. Keep generated asset paths short.
- Admin actions use `elevated:true` (one-shot approval each time, UAC once at broker install). Background `start` can't be elevated.

## 5. Models, providers, spawning
- **Don't spawn Anthropic subagents while main chat runs on Anthropic** (Max-plan 429s).
- OpenAI spawns: `gpt-6.1-sol` takes reasoning effort **low/medium only**; `gpt-6-luna` takes **xhigh/max only** and needs `speed:"fast"` with an explicit provider+model. `gpt-6-sol` is retired.
- Background workers get **core tools plus the declared `tool_categories`** only. The prompt is not keyword-scanned, so declare `workspace_write` etc.
- The `background_ops` spawn timeout (120s default) is a join window, not a kill.

## 6. Media / money
- Image generation goes through **built-in OpenAI or xAI only**. fal/Higgsfield are for video, lip-sync, swaps and upscales.
- **Check the model's inputs before paying.** Synced fal entries for Kling v3 motion-control were mis-mapped (missing `image_url` and the required `character_orientation`). A custom model entry was needed.
- Project spend caps (`capUsd`) block jobs silently at quote time. Check the quote against the remaining cap first.
- Old drain-host processes can keep holding ports across fixes. Check PIDs before assuming new code is running.

## 7. Gateway / runtime
- After pulling into PromSRC: build (see [07](07-source-editing-and-pr-workflow.md)), then restart the gateway, then smoke test. **A running gateway serves old `dist/` until it restarts.**
- Restarts pause in-flight background tasks (`paused on gateway_restart`). Resume or cancel them explicitly.
- **Never `await import()` a stateful gateway module (lifecycle, config, registries) from source code.** Under tsx source mode it evaluates a SECOND module instance, and every later `require()` of that path returns the copy too. Module-level hooks/flags then look empty. This aborted 20 warm handoffs ("listener ownership hooks are not registered") and stuck the memory watchdog until heap OOM (Nov 2026). Use `require()` or a static import; process-wide state goes through `processSingleton()` (`src/gateway/runtime/process-singleton.ts`). See [02](02-startup-gateway-runtime.md) "Restart-path correctness".
- Health check: `GET http://localhost:18789/...`. See [02](02-startup-gateway-runtime.md) for the exact endpoint.

## 8. Teams (see [09](09-teams.md))
- `team_bg_*` wrapper IDs historically didn't resolve in watches or `get_agent_result`; only task UUIDs did.
- Duplicate `GOAL_COMPLETE` signals and null-taskId duplicate dispatches have been observed. Verify deliverables on disk rather than trusting the completion event.
- Members should write to their target dir (e.g. `teams-test/…`), not the team workspace.

## 9. Behavioral rules that look like sharp edges
- Asking Raul a choice goes through `ask_prometheus_questions`, never prose options.
- Connector gaps (no full API or `api_request`) get fixed via PR immediately; don't ask.
- Links meant for Raul's phone use **Tailscale Funnel**, not `serve` (his phone is not on the tailnet).
- Don't call `update_heartbeat` on casual greetings.

## Related
[index](index.md) · [07 PR workflow](07-source-editing-and-pr-workflow.md) · [ISSUES.md](ISSUES.md) · [generated/tests.md](generated/tests.md)

## X long-form posts and web_fetch

`web_fetch` on an X status URL uses the official oEmbed endpoint first (`fetchXStatusViaOEmbed` in `src/tools/web.ts`; the FxTwitter helpers `isLikelyTruncatedXText`, `createFxLookup`, `fxTweetToPayload` and the media hints live in `src/tools/x-fx-recovery.ts`). oEmbed and the syndication CDN both clip long-form ("note") posts at about 280 chars and end them with `…`; syndication only returns a `note_tweet.id`, with no body. `isLikelyTruncatedXText()` catches that clipping (240+ chars plus a trailing ellipsis). The fetch then retries through the keyless public FxTwitter API (`api.fxtwitter.com/<handle>/status/<id>`) and uses that result when it's longer. If FxTwitter is down, the oEmbed result comes back with `truncated: true` and a message saying so, so agents never treat clipped text as the whole post. Regression: `src/tools/x-oembed-truncation.regression.ts`.

**Pending, not live (branch `fix/x-long-post-fetch`, 2026-11-05):** the detector used to miss the real oEmbed shape, where the clipped body ends `… pic.twitter.com/<id>` (or a `t.co` link), so long posts were returned as `truncated:false`. `isLikelyTruncatedXText()` now strips trailing `t.co` / `pic.twitter.com` / `pic.x.com` links (`stripTrailingXLinks`) before checking for the ellipsis. Recovered tweets carry `text_source:"fxtwitter"`, `text_complete:true`, `long_post:true`. If FxTwitter fails, the payload, stdout status head and first tweet carry `truncated:true`, `text_complete:false`, `long_post:true`, the tweet has `text_source:"oembed_preview"`, and the message starts with `INCOMPLETE:` and points to the browser. Fallback order: oEmbed, then FxTwitter, then flagged preview. The X API v2 connector is not used in web_fetch (no existing code path).

`long_post` is a post-type hint only; completeness is `text_complete`/`truncated`.

## 10. Dynamic import() duplicates stateful modules under tsx source mode
- **Symptom:** a module's registry, hook or flag looks set in one place and empty in another. Restart hooks are missing, or a `process.on` listener runs twice or never.
- **Cause:** under `node --require tsx/dist/preflight.cjs --import tsx/dist/loader.mjs src/gateway/server-v2.ts`, a `await import('./x.js')` from a non-entry module loads a second instance of `x`. Static imports and `require()` share one instance. Only the directly imported module is duplicated, not its static dependencies.
- **Fix:** use `require('./x')` or a static import. If the state must be reached from several paths, make it a process singleton.
- **Guard:** `npm run check:stateful-imports` (`scripts/check-stateful-dynamic-imports.mjs`) fails CI when a dynamic import of a stateful module is new or exceeds the baseline in `scripts/stateful-dynamic-imports.baseline.json`. Type-only `typeof import()` and `import().T` are ignored (AST scan). There is no processSingleton exemption: a module that keeps state in processSingleton has no top-level stateful shape and passes on its own. `__fixtures__/` and `*.fixture.ts` are excluded. Run `--print` to list every dynamic import.
- Repro used to confirm the bug class: `workspace/plans/gateway-restart-interruptions/repro`.

## 10b. External-write ledger: a definite 4xx refusal is not an uncertain outcome
- **Symptom:** after a connector write is refused (e.g. GitHub merge `405 Required status check "verify" is failing`), the identical retry, made once the cause is fixed, is blocked with `Outcome uncertain after crash or error ... pass force_reexecute:true`.
- **Cause (fixed Nov 2026):** `OperationLedger.execute()` (`src/gateway/operation-ledger.ts`) recorded every dispatch error as `uncertain`. That is right for timeouts, resets and 5xx, where the write may have happened, but a 4xx answer means the service refused the request and wrote nothing.
- **Rule now:** a 4xx only proves nothing was written when the tool makes exactly one write request. `isDefiniteRemoteRefusal(toolName, error)` applies only to `SINGLE_WRITE_TOOLS` (verified GitHub merge_pr, create_pr, create_issue, create_repo, comment, update_issue) and recognises the connector's own `<Service> API error <4xx>:` message, anchored at the start (an optional `Error:` / `Tool execution failed:` prefix is allowed; 408 is excluded). Those are recorded `failed` (retryable), and older `uncertain` records for those tools are released too. Multi-step tools (`update_pr` and `close_pr` post their comment before the PATCH), composites and unverified tools stay held, so a retry can never repeat a partial write. A successful write still dedupes for 24 h.
- **Adding a tool:** only after reading its implementation and confirming one call = one write request. Keep the `<Service> API error ${res.status}: <body>` error shape.
- **Guard:** `src/gateway/operation-ledger.regression.ts`, including the partial-success case (comment posted, PATCH refused, so held and no second comment).

## 11. Synchronous filesystem work in request handlers freezes (and can restart) the gateway
- **Symptom:** every chat, phone stream and tool call pauses for seconds at once; the supervisor health probe takes seconds instead of ~1 ms; sometimes the gateway PID changes mid-turn.
- **Cause:** the gateway is one event loop. A `readdirSync`/`lstatSync`/`statSync` walk or a large sync read/write inside an HTTP route or tool handler blocks everything. A heartbeat drift of 8 s or more (`PROMETHEUS_GATEWAY_STALL_RESTART_MS`, after 2 min uptime) makes the stall watchdog restart the gateway, which interrupts in-flight turns.
- **Find it:** every drift of 5 s or more is logged with a CPU profile to `<data dir>/.prometheus/gateway-event-loop-stalls.ndjson`; `cpuProfile.topStacks` names the route and function. Per-turn phase timing is in `.prometheus/logs/turn-timing.log*`.
- **Import discovery (fixed Nov 2026):** `discoverImportSources()` (`src/gateway/imports/import-discovery.ts`) walked every known agent folder with `readdirSync`/`lstatSync` and was behind 16 of the 18 stall-log entries from Nov 21-28 (5.1-12.5 s each, several watchdog restarts). It is now `async`: `fs.promises` with a 16-wide `lstat` fan-out per directory, so `/api/imports/discover` and `/api/imports/agents` (via `listImportAgentsCached`, 5 min reuse plus one shared in-flight scan) never block the loop. `listCodexRolloutFiles` stays synchronous only for `listAgentFiles`. Guard: `import-discovery.regression.ts` (event-loop gap under 100 ms over 1,800 files).
- **Dots state writes (fixed Nov 2026):** `dots-sync.ts` rewrote `dots/state.json` with `writeFileSync` on every `rememberSeen`; one write blocked 10.9 s. Writes are now serialized async tmp+rename. Readers see the pending state until it lands; a failed write retries with backoff (1 s doubling to 30 s), and process exit flushes synchronously. `await flushDotsState()` resolves once the state is on disk and rejects if it cannot be saved: the send path in `openai-dots.ts` awaits it before posting, so the idempotency token is durable first and a failed save fails the send closed. After a turn, the room stays busy until its seen/landed bookkeeping is saved (so a restart cannot re-mirror replies). If exit cannot cancel a queued older write (its tmp file can't be removed, e.g. EBUSY), the exit save also writes `dots/state.json.exit.json`; every save carries a monotonic `savedAt`, and the next start adopts whichever of the two files is newer, then deletes the recovery file. Tests that read the file await `flushDotsState()` too.
- **Hub usage pages (fixed Nov 2026):** `/api/hub/tokens/activity`, `/tools/overview` and `/models/overview` used to load the whole usage ledger (`readModelUsageEvents()`, ~220k rows, +250-335 MB) and read tool observations synchronously (`readAllToolObservations`, ~1.2 s), freezing the gateway for 0.7-1.8 s per visit. They now stream rows through `scanModelUsageEvents()` (`scanUsageRange`, one 64 KB chunk per turn, nothing kept) and `readAllToolObservationsAsync()`. `rangeWindow` only needs the earliest timestamp, which is tracked during the scan. Guarded by `scripts/test-hub-audit-cache-contract.mjs`. Still synchronous: `readAuditLinesCached()` (the 239 MB audit log) behind Tools/Skills overview, which is the remaining ~1.6-2.7 s block there.
- **Fix pattern:** async fs with a `setImmediate` yield every ~24 entries, one shared in-flight scan per key, a stale-while-revalidate cache, and cache negative results too (a throw before the cache write rescans on every poll). Example: `src/gateway/external-agents/agent-folder-groups.ts` (Nov 2026: the harness folder picker's full-machine scan caused 20 stalls of 5-12.5 s in a week).
- **In-memory history must be bounded.** A store that primes from a directory that only grows (terminal runs, tasks, observations) must not keep every record resident. `ProcessRunStore` (`src/gateway/process/store.ts`) indexes every run (id, start time, chat) but holds full records only for the newest 500, unfinished runs and the 200 most recently opened; older ones are read from disk on demand. Before that, 78k terminal runs were ~550 MB of the gateway's ~1 GB heap. Check `residentStats()`-style counts when adding a cache over persisted history.
- **`run-identity.v1.idx` is a disposable startup index, not a source of truth.** `ProcessRunStore.prime()` reuses it (with 1000+ records) to skip parsing every historical record JSON; any mismatch, corruption or failed save falls back to the cold scan. A warm restore must reproduce the cold order exactly: runs with equal `startedAt` keep cold `readdir` order, so the restore publishes indexed and unindexed (unfinished or newer) runs at their `readdir` position. Appending unindexed runs after indexed ties once pushed a running run out of `listRecords(500)`, so the supervisor's stale-run sweep never saw it. Runs written during the restore win. Guard: `src/gateway/process/store-bootstrap.regression.ts`.
- **List endpoints:** never parse whole transcripts to answer a list or badge request (chat files average hundreds of KB, long ones tens of MB). Prefer the in-memory session index (`getSessionSummaryById`) for existence and summary fields, and `peekSessionWorkspaceIdentity()` (`src/gateway/session-identity-peek.ts`; `session.ts` sits at its file-size budget, so new session helpers go in their own module) for a chat's workspace/Canvas identity (memory for loaded chats, the file once per version for cold ones, never the transcript cache). A `getSession()` from a list endpoint does not only cost CPU: it puts the whole transcript into the session cache (256 MB budget), so the sidebar's badge batches held ~290 MB after one desktop reconnect. When a full `getSession()` is unavoidable for several chats, yield (`setImmediate`) before each instead of mapping them in one `Promise.all`, which runs every synchronous load in one tick. Reuse parsed small files by `size:mtimeNs:ino` stamp (`listProjects`, `listSessionProjectMembership`) and hand callers copies. Never `await` a network fetch on a landing/glance route: serve the cached value and refresh in the background (`readGlanceUsage`).
- **Small blocks add up, and the stall log never sees them.** Blocks under 5 s are not logged, yet on Nov 28 2026 the gateway thread was busy 28% of a quiet 70 s (19.8 s CPU) re-reading the same files: Thought capsules on every context-window refresh and prompt build (174 files, 60-180 ms each), every retained context receipt at each turn end (256 files / 20 MB, ~580 ms), every planned-chat record whenever its 10 s cache expired (357 files, ~280 ms), 66k usage rows per plan-usage refresh (~0.7 s CPU), the durable commentary block for every history message on every model round (60-100 ms), and 8 freshly built RegExps per string of every chat-history save (up to ~100 ms). On Windows a `statSync` is ~10x cheaper than read+parse, so the fix pattern is: keep parsed results keyed by file path, revalidate with folder mtimes (adds/removes) and per-file `mtimeMs/size/ino` (rewrites), and re-read only what changed. See `readCapsuleRows` (`brain-continuity.ts`), `receiptIdsForTurn` (`context-receipt.ts`), `PlannedChatRunStore.rows`, the usage index's 15-minute slots (`readIndexedUsageTotalsSince`), the per-message memo in `commentary-context.ts`, and the single precompiled pattern in `secret-format-guard.ts`. Guard: `src/gateway/idle-cpu-caches.regression.ts`.
- **Measuring sub-5 s blocks on the live gateway:** `node reviews/perf-audit-2026-11-28/refresh-monitor.mjs` probes `/api/health` every 20 ms and lists every probe over 40 ms; `node reviews/perf-audit-2026-11-28/cpu-profile-live.mjs --pid <gateway pid> --secs 70` opens the inspector through `process._debugProcess`, samples the CPU (no heap snapshot, no forced GC, so no stall-watchdog restart) and attributes every busy segment over 40 ms to its app frames. Both live in the workspace, not the repo.


- **Undo after a terminal command could delete a small non-Git workspace (fixed in perf/harness-parity, 2026-11-30).** Directory snapshot restore used to `rmSync` the target. The root `terminal_baseline` snapshot excludes `.prometheus`/`audit`/`node_modules`, so restoring it wiped those and the snapshot itself (ENOENT). Restore now prunes only covered paths. Any other code that restores directory snapshots must keep that rule.
- **OpenAI/Codex usage counts cached tokens inside `inputTokens`.** Anthropic does not. Adding `inputTokens + cacheReadTokens` overstates GPT input ~1.7x (the 2026-11-30 harness benchmark did this at first).
