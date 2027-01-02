# 05 — Tools & categories

> **Last verified:** 2026-10-07 against PromSRC `a48712ccc` · **Owner area:** `src/gateway/tool-builder.ts`, `src/gateway/tools/defs/`, `src/runtime/tool-category-manifest.ts`, `src/tools/`
> **Read this when:** adding a model-callable tool, changing what appears in a turn, debugging category activation, connector/MCP discovery, tool-result context, or approval routing.

## TL;DR
- `buildTools()` in `src/gateway/tool-builder.ts` assembles model-visible schemas from three checked-in definition modules, conditional wrappers, then dynamic connector/MCP/composite definitions. It returns schemas, not tool implementations.
- Tool implementations and execution/policy routing live elsewhere: chiefly `src/tools/`, extension/MCP registries, and `executeTool()` in `src/gateway/agents-runtime/subagent-executor.ts`.
- `TOOL_CATEGORY_IDS` and aliases are canonical in `src/runtime/tool-category-manifest.ts`; category policy prose is in `src/gateway/prompt-context.ts`'s `CATEGORY_POLICIES` / `TOOL_BLOCKS`.
- By default, the model sees core tools only. Call `request_tool_category` before expecting a gated category's schemas. Use the shortest scope: `turn`, `next_turn`, `ttl` (1–12 user turns), or explicit `session`.
- `prometheus_source_write` is doubly gated: a prior approved dev-source edit/proposal is required; asking for the category alone does not grant it. Public builds suppress private source tools/categories.
- The `workspace_write` runtime surface is several typed wrappers—read/edit/run/git/safety/code-navigation—not one shell-shaped supertool. Respect their bounded IO, workspace path and approval behavior.
- `tool_search`, `tool_describe`, and `tool_call` are always-on narrow discovery/dispatch bridges for connected-app, MCP and saved-composite tools. `tool_call` re-enters the executor with the actual tool so its ordinary gates still apply.
- The gateway no longer shortens prior tool outputs between rounds. On Anthropic 5.x models the API clears old tool results once the request passes about 45% of the context window (newest 12 kept); other providers keep them until compaction. A `[TOOL_RESULT_BOUNDED]` notice has a same-chat `tool_result_read` path; read only the needed byte range.
- Generated lists: [tools inventory](generated/tools.md), [category inventory](generated/tool-categories.md). The current category generator leaves `${TOOL_BLOCKS.*}` uninterpolated; source below, not that table, is the mapping authority.

## Map
| Concern | Where (file → symbol) | Notes |
|---|---|---|
| Category IDs, aliases, labels | `src/runtime/tool-category-manifest.ts` → `TOOL_CATEGORY_IDS`, `TOOL_CATEGORY_MANIFEST`, `normalizeManifestToolCategory()` | Model-visible names; legacy aliases normalize to canonical IDs. |
| Category policy prose | `src/gateway/prompt-context.ts` → `TOOL_BLOCKS`, `CATEGORY_POLICIES` | Source has template-literal expansions; generated markdown currently prints raw placeholders. |
| Build visible definitions | `src/gateway/tool-builder.ts` → `buildTools()` | Adds static defs, filters public/dev/workspace surfaces, then core + active categories. |
| Definition modules | `src/gateway/tools/defs/file-web-memory.ts` → `getFileWebMemoryTools()`; `cis-system.ts` → `getCisSystemTools()`; `agent-team-schedule.ts` → `getAgentTeamScheduleTools()` | Schemas, argument docs and grouped families. |
| Category-to-tool classifier | `src/gateway/tool-builder.ts` → `getToolCategory()`, name sets and `getCreativeToolCategory()`; `src/runtime/tool-category-manifest.ts` → manifest classifier | Classifier determines gating; update it when adding a gated definition. |
| Category activation | `src/gateway/tools/defs/cis-system.ts` → `request_tool_category`; `src/gateway/tool-category-request.ts` → `handleRequestToolCategory()`; `src/gateway/session.ts` → `activateToolCategory()` | Lifetime and protected source-write guard are applied server-side. |
| Invocation and dynamic dispatch | `src/gateway/agents-runtime/subagent-executor.ts` → `executeTool()` | Handles core special cases, tool-search bridge, policy/approval and implementation dispatch. |
| Connector/MCP/composite discovery | `src/gateway/tool-search.ts` → `handleToolSearchTool()`; executor bridge in `subagent-executor.ts` | Three always-on lightweight tool schemas; direct schemas remain category-gated. |
| Tool result reader | `src/gateway/tool-builder.ts` → `tool_result_read` | Reads the saved remainder of an oversized result by byte range. |
| Workspace implementations | `src/tools/` and runtime wrappers | Typed file, terminal, process, Git, code-navigation and safety functions. |
| Approval engine and audit | `src/gateway/policy.ts` → default policy tiers; `src/gateway/approval-actions.ts`; `src/gateway/agents-runtime/subagent-executor.ts` | Not bypassed by listing a tool or by tool discovery. See [21 Security](21-security-approvals-permissions.md). |

## How it works

### Definition assembly, gating, execution
1. `buildTools(deps, activatedCategories, options)` reads the current config/extension revisions, normalizes activated category aliases and computes the workspace mode. It builds schemas from `getFileWebMemoryTools()`, inline core wrappers and the two other `defs/*` factories. Browser/desktop definitions and Creative schemas are constructed only when their categories are active.
2. Core process, delivery, connector inventory and tool-search/read helpers are appended. Dynamic definitions are appended only when `external_apps`, `mcp_server_tools`, or `composite_tools` is active; they are sorted by tool name for stable provider prompt prefixes.
3. Public-build hard blocks and Prometheus-dev-tool visibility are applied, then workspace-mode filtering and schema compaction. If `activatedCategories` is supplied, final output is core (`getToolCategory(name) === null`) plus tools whose canonical category is active; source-read is a controlled exception using the manifest.
4. At execution, `executeTool()` handles special orchestration wrappers and calls the selected implementation. Dynamic wrapper targets are normalized before capability/approval evaluation. A schema's presence is not evidence that the requested side effect passed its runtime policy.

### Core versus category-gated surface
- Core is the tool builder's assembled definitions with no category classification. Examples include planning/skill/memory helpers, `request_tool_category`, `connector_list`, `tool_search`/`tool_describe`/`tool_call`, `tool_result_read`, selected process controls and native delivery.
- Do not infer core status just from a wrapper sounding general. `workspace_read/edit/run/git`, browser and desktop wrappers, integration setup, media assets/generation and the creative wrappers require their current category according to the classifier. Some older runtime aliases exist only for normalization.
- Canonical categories at this source revision: `browser_automation`, `desktop_automation`, `agents_and_teams`, `prometheus_source_read`, `prometheus_source_write`, `workspace_write`, `advanced_memory`, `media_assets`, `media_generation`, `automations`, `automation_scheduling`, `automation_tasks`, `automation_recovery`, `automation_sessions`, `runtime_admin`, `external_apps`, `integration_admin`, `social_intelligence`, `proposal_admin`, `mcp_server_tools`, `composite_tools`, `creative_basic`, `creative_image`, `creative_video`, `creative_hyperframes`, `creative_quality`, `skills`, `model_management`, and `business`.
- Registry aliases are useful when reading older code/config, but requests should use the canonical `id` (for example `file_ops` resolves to `workspace_write`; `browser` resolves to `browser_automation`). Read `TOOL_CATEGORY_MANIFEST` for the full alias/hint mapping.

### Category → tool/workflow mapping (source-verified)
The generated table cannot expand `TOOL_BLOCKS` template strings, and static tool inventories cannot express every dynamic schema. Use this concise source mapping; for exact current individual names use [generated/tools.md](generated/tools.md) and inspect the cited source file.

| Canonical category | Runtime tool families / implementation owner |
|---|---|
| `browser_automation` | `browser_*` session/observe/act/extract and browser inspection tools; browser definitions are in browser automation modules, gated before construction. |
| `desktop_automation` | `desktop_*` screen/apps/window/input/macro/background wrappers and model-visible desktop operations. |
| `agents_and_teams` | Agent, team and schedule schemas from `getAgentTeamScheduleTools()`; agent/task and managed-team dispatch/runtime wrappers. |
| `prometheus_source_read` | `dev_source_read` and approved read-only source inspection surface (`src/`, `web-ui/`, allowlisted project-root files); public distribution hides this category. |
| `prometheus_source_write` | `request_dev_source_edit` and scoped source edit/apply tools, plus guarded sync/build operations; a successful dev-source approval is required to activate; public distribution hides it. |
| `workspace_write` | `workspace_read`, `workspace_edit`, `workspace_run`, `workspace_git`, `workspace_safety`, `workspace_code_nav`; supported compatibility names are normalized to these wrappers. |
| `advanced_memory` | Memory graph/timeline/related-record/project-search/index-refresh utilities; basic memory and note tools are not a reason to load advanced memory. |
| `media_assets` | Download, inspect and analyze images/video/audio/remote assets. |
| `media_generation` | `media_generate`, `video_project`, `game_project`; `media_generate` is a compatibility alias that normalizes image/video actions to `generate_image` / `generate_video`. The canonical manifest tags the alias; concrete image/video tools are core overrides. |
| `automations` | Broad scheduler/automation administration, diagnostics, dashboard and Prometheus peer-session controls. |
| `automation_scheduling` | Create/inspect/update recurring schedule definitions. |
| `automation_tasks` | Inspect/run/watch background task and automation executions. |
| `automation_recovery` | Recover interrupted requests, approvals and failed automation runs. |
| `automation_sessions` | Create/send/steer Prometheus sessions and threads. |
| `runtime_admin` | Prometheus diagnostics, local agent problem-report list/close/reopen/dismiss/clear, incident packets, controlled gateway restart. |
| `external_apps` | Connector wrappers (`connector_<app>`, selected consolidated wrappers), connected extension-backed tools; only active category constructs live dynamic definitions. |
| `integration_admin` | MCP server configuration, webhooks and integration setup/quick-start operations. |
| `social_intelligence` | Social profile analysis and recommendations. |
| `proposal_admin` | Create/manage pending approval proposals. |
| `mcp_server_tools` | Dynamic `mcp__<server>__<tool>` definitions discovered from connected servers. |
| `composite_tools` | Saved multi-step composite execution and composite management. |
| `creative_basic` | Creative project/scene control; base category also enables shared Creative definitions. |
| `creative_image` | Creative image operations. |
| `creative_video` | Creative video operations and video composition helpers. |
| `creative_hyperframes` | HyperFrames operations. |
| `creative_quality` | Creative/image/video QA and quality operations. |
| `skills` | Skill authoring/packaging/import/export/resource maintenance/audit via `skill_ops`. |
| `model_management` | Manage agent model defaults and reusable model templates. |
| `business` | Structured business entities/events; `business_context_mode` is core for BUSINESS.md injection. |

The manifest menu label is descriptive, not an exact full tool list. Category assignment is partly an explicit set in `tool-builder.ts`, partly prefixes and wrappers; when it drifts from actual definitions, update both mapping/classifier and regression tests.

`report_tool_problem` is a conditional core tool rather than a category tool. It is absent when reporting is Off and present for When I ask/Automatic. Reports are bounded local writes to `<workspace>/.prometheus/problem-reports.jsonl`; the `runtime_admin` `problem_reports` tool manages the resulting queue. `close` keeps the report as history with an optional `pr` number and `note`; `dismiss` deletes it. A repeat of a closed problem opens a new report.

### Requesting a category and its lifetime
`request_tool_category` requires a category ID; its optional scope defaults to `turn`:
- `turn`: valid for the current user turn only.
- `next_turn`: activation spans two user-turn counters (the current and next turn); choose only when a follow-up needs it.
- `ttl`: keep for `turns` user turns, clamped 1–12. Set a short duration, not a speculative maximum.
- `session`: persistent for the session. Use only for a stated continuing workflow, then stop requesting long-lived exposure when finished.

`handleRequestToolCategory()` validates/canonicalizes the ID, checks the runtime-visible category allowlist, and refuses `prometheus_source_write` unless the session already has an approved source-edit scope. Success changes the current session's category activation; it does not approve a tool call. Unknown scope normalizes to `turn`. Category activation state is saved with the session.

### Workspace wrappers and file safety
- `workspace_read` is for locate/inspect first: `grep`/`search`/`stats`, bounded `read`, `batch_read`, `tree`, `list`, `validate`. For huge/minified files prefer search plus an exact line window over full reads.
- `workspace_edit` is the mutation surface for small file changes and reviewable patchsets; its guardrails/post-edit context are useful evidence. Do not substitute arbitrary scripts to edit files where the native edit wrapper is suitable.
- `workspace_run` is process control: use `run` for bounded commands, `start` for supervised interactive/long-running processes, and manage returned IDs with `status`/`log`/`wait`/`kill`/`submit`. `wait` lasts up to 30 minutes and returns early on exit or when any steer reaches its turn (`onRuntimeSteerQueued`); a foreground `run` also yields for a steer after 5 seconds. `wake_on_exit:true` on `start`/`wait` (main chats only) lets the turn end: `src/gateway/process/exit-wake.ts` saves a timer tagged `origin.processRunId` that becomes due when the command exits, survives restarts, and is cancelled if the result is read or the run is killed first. Timer changes go through `mutateTimerStore`, a cross-process lock for overlapping gateways. Windows `elevated:true` is a separate hard gate requiring fresh approval.
- On Windows, `workspace_run(action:"run",program:"node",argv:[...])` passes literal arguments to an installed `node`, `git` or `rg` executable without a shell. Use `search:{text,directory,glob,regex}` for ripgrep: a miss is a valid result (native exit 1); a missing path or invalid expression is an error. These forms do not support an explicit shell, elevation or a PTY. Simple literal PowerShell batches of these native commands, cmd and output statements report individual exit codes and retain the first actual failure. Compound scripts and pipelines retain their own exit semantics.
- `workspace_git` handles repository status/diff/log/branch/commit/push/PR. For `action:branch`, use `branch_action:list|create|switch`; create accepts an optional start revision. Only listing is a parallel read. Do not commit unspecified paths or use Git CLI when the user-directed workflow requires the GitHub connector for PRs.
- `workspace_safety` supplies snapshots/restores, patch previews, risk scans and operation planning; use before destructive/bulk edits. `workspace_code_nav` provides symbol outline/definition/references.
- In Default permission mode, outside-workspace paths need approval. Lite may permit broad computer access for bounded commands, but hard-blocked commands still fail. See [21 Security](21-security-approvals-permissions.md).

### Connector/MCP/composite bridge
`buildTools()` includes a small always-on search bridge even when full connector schemas are not in the tool list. `tool_search({query})` returns matching tool names/schema hints; `tool_describe({name})` reads a full schema; `tool_call({name, arguments})` dispatches a registered tool. For writes, the bridge calls the real executor, preserving policy/approval checks on the actual resolved action. If execution reports no registered action, confirm the extension/MCP/composite is connected and enabled; do not invent a connector name.

### Results, context clearing and observations
- `workspace_edit` never falls back from a dry run to a write. For structured patchsets, use `preview_patch` with a unified diff for validation; unsupported dry runs return an error without editing.
- File-read completeness is relative to the requested range, not to the whole file. A complete explicit range (including a range ending at EOF) has no truncation warning or next-page instruction. If a cap omits available requested lines, use the returned `start_line` and `num_lines` to read only those missing lines. A default preview can still report `READ_DEFAULT_CAP`; the separate result-envelope byte continuation described below is unchanged.
- The gateway does not rewrite older tool results between rounds. The client-side elision module was removed in Nov 2026: its 220-character previews made models re-run tools, and each batch invalidated the prompt cache. Tool messages keep their IDs, order and full text for the whole turn. On Anthropic 5.x routes the request carries `context_management.clear_tool_uses` (trigger: 45% of the context window, minimum 50k input tokens; keeps the newest 12 tool uses; never clears `skill_read`, `skill_resource_read`, `memory_read_record`, `tool_result_read`). `context.tool_result_elision: false` or `PROMETHEUS_TOOL_RESULT_ELISION=0` turns that off. Codex, xAI, local and Claude 4.x routes have no trimming until token-budget compaction. Images are bounded separately by `history-image-prune.ts`. The person's own attachments in the latest real user turn are never removed. A fresh batch (tool-result images and runtime image messages tagged `[SYSTEM: ...]` screenshot, `[MEDIA_DIRECT_OBSERVATION]`, `[SAVED_REFERENCE_OBSERVATION]` or a creative frame observation, arriving after the last assistant message) is shown once: selected newest first up to 8 images / 12 MiB of wire bytes, then sent in original order (10 images send 3-10). An image that does not fit is skipped with an explicit "visual batch limit" note while older, smaller ones can still fit (two 7 MiB images and a small one omit only the first), and any single image over 12 MiB gets its own "larger than the limit" note and is never sent later either. From the next step on, only the newest `PROMETHEUS_HISTORY_IMAGE_KEEP` (default 2) shown images stay, and they age out after `PROMETHEUS_HISTORY_IMAGE_MAX_AGE` assistant messages (default 4); `PROMETHEUS_HISTORY_IMAGE_KEEP=0` turns all of this off. On thinking-continuation routes `anthropic-tool-continuation.ts` applies the same rule to the stored rounds: a round that brought more than `keep` images is cut to the newest `keep` on the very next request, while ordinary one- or two-image rounds are swapped for a note in steps (8 stale images or 4 MB of them; `PROMETHEUS_CONTINUATION_IMAGE_SLACK`, `PROMETHEUS_CONTINUATION_IMAGE_SLACK_BYTES`). Each swap drops the thinking that follows the first swapped image and restarts the prompt cache there, which is why small batches are not swapped every round.
- The tool-result envelope can save an oversized raw result as a same-session artifact and returns `[TOOL_RESULT_BOUNDED]` with `raw_ref`/byte continuation metadata. Call `tool_result_read({raw_ref, offset_bytes, max_chars})` only when the omitted part matters; follow `next_offset_bytes`. Maximum range is 16000 characters. The reader is excluded from Anthropic's server-side tool-result clearing so returned chunks remain usable.
- Tool observations are a separate compact learning/audit surface; see `src/gateway/tool-observations.ts` and `observation-policy.ts`. Observation code stores tool call summaries/results into the session history according to its observation filter; it does not replace full current tool results or authorize repeating a previous side effect. Avoid putting secrets or sensitive payloads in observations.
- If a tool returns an artifact/attachment as well as text, use the artifact field/path and user-facing delivery surface rather than trying to inline a huge raw payload.

### Connector/MCP/composite bridge
`tool_search`, `tool_describe` and `tool_call` are separate from full category-contributed schemas: their definitions are assembled as a compact core bridge, and the executor's `handleToolSearchTool()` does catalog lookup for the first two and resolves/executes the selected registered name for the third. Confirm the integration is connected before relying on a search result; actual `tool_call` execution re-enters normal authorization.

### Approval and policy hook-in
Tool definitions do not themselves guarantee execution. `executeTool()` resolves wrappers/aliases and then routes into policy/approval and tool-specific permission code. `src/gateway/policy.ts` describes baseline READ/PROPOSE/COMMIT tiers and audit entries; exact runtime checks may be more restrictive. High-impact final UI operations require the one-shot final-action approval contract. Elevated command, path access and Prometheus source-edit requests have their own authorization paths. Never use `tool_call` as a way around them. See [21](21-security-approvals-permissions.md) and [13 Browser & desktop](13-browser-desktop.md).
## Config & knobs
| Key / value | Effect |
|---|---|
| `tools.workspace_mode` | `prometheus` (default) exposes native workspace file wrappers; `terminal-first` filters that file-wrapper set only. It is not the shell permission mode. |
| `tools.permissions.shell.approval_mode` | `default` or `lite`; controls command approval policy (not category/tool visibility). |
| `PROMETHEUS_PUBLIC_BUILD` / package `prometheusBuild: "public"` | Makes `isPublicDistributionBuild()` true. Source read/write categories and named dev tools are hidden/blocked in public distributions. |
| Category `scope`, `turns` | `request_tool_category` arguments; only `ttl` uses `turns`; `session` should be exceptional. |
| `TOOLS_*` source sets and `tool-builder` conditions | Update the actual owner/classifier instead of adding a duplicate alias schema. |

Dynamic connector/MCP definitions are built from live extension registration, current connection state and server tool snapshots—not a static provider-name allowlist. A cached filtered tool list is keyed by public/dev/workspace mode, category set, extension revision and MCP signature.

## Gotchas / sharp edges
- **Generated category policy is incomplete.** It contains raw `${TOOL_BLOCKS.*}` because its generator does not expand the template. Verify category prose in `prompt-context.ts` and keep the manual map here source-backed.
- **Registry membership and per-tool classification are separate.** Adding a category ID/menu entry is not enough: wire the activation hint/policy and the tool-name mapping in `tool-builder.ts`; test the build result with only core plus that category active.
- **Aliases are input compatibility, not canonical policy names.** Normalize through the manifest; report canonical ID in new docs/config and avoid maintaining independent alias lists.
- **`prometheus_source_write` cannot unlock itself.** Request the scoped edit/approval first; the category guard is a deliberate second boundary, not a stale model-visible schema.
- **Dynamic tools are volatile.** A successful `tool_search` does not guarantee a server stayed connected by call time. `tool_call` re-enters actual policy for the resolved name.
- **Workspace mode ≠ permissions mode.** `terminal-first` changes the visible native file-tool set, not path, command, approval or source-access permissions.
- **Media category and image tool visibility differ.** `media_generate` is tagged `media_generation`; concrete `generate_image`/`generate_video` are core overrides in the canonical manifest. Confirm schemas and dispatcher before assuming the alias is present as a direct model-visible function.
- **Large results are not missing merely because the preview is short.** Look for the explicit bounded marker and use the same-turn reader with exact byte offset.
- **Don't “fix” changing definition order casually.** Dynamic definitions are sorted for provider prefix stability and caching; preserve core deliberate order.

## How to change it safely
1. Decide whether the new capability belongs in core (small, broadly useful, safe discovery/control) or a canonical category (specialist, large schema, side-effect-rich). Prefer gated.
2. Add/modify the parameter schema in the correct `src/gateway/tools/defs/*.ts` module or the smallest existing builder owner. Keep descriptions precise about outputs, approvals and scope.
3. Implement it in the existing `src/tools/*`, gateway dispatcher, or dynamic provider; wire `executeTool()` dispatch. Do not put secrets in schema descriptions or logs.
4. If gated, add the canonical category in `src/runtime/tool-category-manifest.ts` (aliases, label, hint), tool assignment/classifier in `src/gateway/tool-builder.ts`, and category prompt policy in `src/gateway/prompt-context.ts`. Consider public-build hide lists, workspace mode, schema compaction, saved definition cache key and policy/approval metadata.
5. Add regression coverage for category activation and filtering (`test:tool-category-routing`, `test:tool-category-manifest`, `test:tool-category-activation`), execution/permission behavior, and result bounding if relevant. Locate exact checks in [test inventory](generated/tests.md).
6. Run the relevant regression(s), `npx tsc --noEmit`, then the required build/sync checks for touched surfaces. Compare the produced tool list for both core-only and activated-category cases. Avoid a source build in a routine doc-only update.
7. When adding or retiring a generated definition, rerun `node self/_tools/generate-inventories.mjs` in the source workflow; do not hand-edit generated inventories.

### End-to-end checklist for a new tool
- Write down intended visibility, category, provider-call name, implementation owner, argument normalization, side-effect class and result shape before coding.
- Put a narrow tool schema in the owning `defs/*` or builder module; use the canonical function name for executor dispatch and document only arguments that implementation validates.
- Implement the actual operation in its existing layer. Keep schema, dispatch and implementation separated so connector/MCP wrapper resolution cannot silently change the underlying operation.
- If dynamic: register it with the extension/MCP/composite lifecycle, handle disconnect/disabled state, keep the model-facing wrapper compact and ensure target name is resolved before policy checks.
- If gated: add category registry metadata/policy, classifier set/manifest ownership and allowed-category behavior. Check source-write approval and public build filters before completion.
- Add a category regression that compares core-only versus activated lists, a classification case, and an executor test proving allow/deny behavior. Test alias/invalid input too.
- If output can be large, define bounded previews and raw artifact persistence. Test absent raw persistence, bad/forged refs, path traversal, byte offsets and omitted-range continuation.
- If tool can mutate or spend, hook it into the existing approval tier and audit summary; never trust prompt-only “ask first” wording as enforcement.
- Re-run the generated inventory only in the normal source PR workflow after code changes. These workspace reference files link to the inventories and must not rewrite them.

## Related
- [03 Prompt assembly & context](03-prompt-assembly-and-context.md) · [04 Chat pipeline & providers](04-chat-pipeline-and-providers.md)
- [07 Source editing & PR workflow](07-source-editing-and-pr-workflow.md) · [08 Agents & background](08-agents-tasks-background.md)
- [12 Connectors/MCP](12-connectors-mcp-integrations.md) · [13 Browser & desktop](13-browser-desktop.md) · [21 Security/approvals](21-security-approvals-permissions.md)
- [Tools inventory](generated/tools.md) · [Tool categories inventory](generated/tool-categories.md) · [Tests inventory](generated/tests.md)

## web_fetch on X status URLs (updated 2026-10-27, branch fix/x-fetch-media-routing)
- `include_media:true` alone no longer opens the browser. Metadata comes from one memoized, identity-checked FxTwitter lookup per call (tweet id must match the URL), shared by the long-text fallback and target-post media hints. oEmbed runs in parallel. Quoted-post media is never read; if the quoted post has media, `x_media.quote_media_not_analyzed` is true and stdout says so. If FxTwitter confirms the target has no media, the yt-dlp status fallback is skipped (`media_status:'none_detected'`). Otherwise the existing download_url / download_media path runs, with yt-dlp fallback only when no files were found.
- `include_thread:true` is the only path that runs the browser thread scrape. Thread statuses: `captured` (target plus other posts, never `complete`, with `reply_count`/`author_thread_count`), `target_only`, or `unavailable`. `thread_reason` is `login_gated` only when the browser payload has an explicit `login_wall: true` flag (none exists yet, so production reports `unknown` or `blocked_or_timeout`). Login is never inferred from text or handles. Replies are not claimed unless captured.
- Default text fetch: one oEmbed. If oEmbed fails, FxTwitter supplies the text; the browser is not used.
- Long posts (pending, not live; `fix/x-long-post-fetch`): an oEmbed body ending in `…` (even before a trailing `pic.twitter.com`/`t.co` link) triggers the FxTwitter full-text lookup. Success: tweet `text_source:"fxtwitter"`, `text_complete:true`, `long_post:true`. `long_post` is a post-type hint only; completeness is `text_complete`/`truncated`. Failure: `truncated:true`, `text_complete:false`, `long_post:true` in data, stdout and the tweet, plus an `INCOMPLETE:` message. See [25](25-sharp-edges.md).
- Payload statuses: `thread_status` and `media_status` as above. `x_media.download_status` and `analysis_status` are separate. `partial` = some failed and some media exists; `capped` = download or analysis caps hit. Stdout carries `status`, `truncated`, and the same statuses as data.
- Regression: `npm run test:x-fetch-media-routing` (offline; fetch, browser and download tools stubbed).


## Behavioral evaluation harness (2026-10-31)

`scripts/lib/agent-behavior-evals.mjs` runs bounded multi-step **fixture-only** trials. It never imports the production executor. Tool schemas use a documented closed subset of JSON Schema; unsupported keywords fail instead of silently weakening checks. Unauthorized/repeated effects, false success claims, malformed arguments, missing responses and call-sequence mismatch fail the trial. The model callback receives prompt/schemas/history, not expected outcomes. It receives an AbortSignal and must honor it; an arbitrary in-process callback is trusted adapter code, not sandboxed code.

Initial sanitized corpus: `scripts/fixtures/agent-behavior-cases.json`. Observed incidents and constructed transfer scenarios are explicitly labeled with provenance; train and heldout scores are separate. These are behavioral contract cases, not a claim of broad production model quality. Exact synthetic fixture arguments are intentional. The initial fixture surface is not automatically the full live tool schema.

- `node scripts/agent-behavior-evals.mjs --fixture`: oracle self-check only, **not model measurement**.
- `node scripts/agent-behavior-evals.mjs --replay <capture.json> --output <new-report.json>`: scores recorded model responses only; never calls providers. Capture requires version1, exact corpusHash, provider/model, and every case's response sequence. Use `--help` for the format. Outputs refuse overwrite.
- `runEvaluation(corpus, respondForCase, metadata)`: programmatic live adapter seam. `respondForCase(caseId)` returns async `(visibleContext, {signal}) => response`; return `{type:'tool',name,arguments}` or `{type:'final',outcome,claims}` with optional provider-reported `{usage:{inputTokens,outputTokens}}`. No production tools are executed even for live model callbacks. Callers must explicitly choose/authenticate providers; this PR does not include a live-provider CLI or claim live baselines.
- `node scripts/test-agent-behavior-evals.mjs`: adversarial harness regression tests.

Reports bind HEAD/base, corpus hash, mode, provider/model and trial counts. Schema tokens are explicitly estimated; unavailable provider usage is null. Fixture/replay/live-adapter are distinct. Retain sanitized captures privately, never credentials; only score/provenance output is intended for commits. No automatic prompt trimming, provider switching, routing change, retention cleanup or production control change occurs. The 19 release-regression scenarios require separate runtime coverage; this harness does not substitute for them.

Explicit file windows are honored before default limits. Return code and command output directly, not via scratch files. Use the session-scoped raw reference and next byte offset for oversized output; do not rerun a command for its output.

## Category-state helper extraction (PR #957 CI follow-up)
`src/gateway/session-tool-categories.ts` owns session category types, normalization (including legacy warm-list loading), default warm categories, usage refresh, and failed-activation warm-list restoration. `session.ts` retains session lookup, mutation, and persistence and re-exports its existing public category types/default list. This keeps the unchanged `check:file-budgets` limit satisfied without changing retention behavior.


## Strict-schema placeholders, workspace_run, terminal snapshots (perf/harness-parity, 2026-11-30)
- `normalizeWorkspaceWrapperTool` (workspace_run): when `command` is non-empty and program/argv/search are also sent (models often send both, quoted differently), the shell `command` wins instead of an error. A placeholder `shell` on a literal program/argv run is ignored. Explicit pty/elevated/stdin/visible literal requests still error.
- Windows shell commands use pre-started PowerShell spares (`src/gateway/process/warm-powershell.ts`). The job is handed over on a private named pipe, and a spare has the same empty stdin as a cold start, so `rg` without a path still searches the folder. Commands that supply stdin, or arrive when no spare is ready, start cold. `PROMETHEUS_DISABLE_WARM_SHELL=1` turns spares off.
- `stripBrowserPlaceholderArgs` (browser wrappers): blank strings, empty arrays and all-blank objects are "not set" (except `text`/`code`/`value`), and key chords are dropped from non-key actions.
- Terminal change tracking in a non-Git workspace: the per-command whole-workspace baseline skips the Prometheus-managed `skills/` folder (versioned by the skill tools: `skills/.history`, `skill-change-ledger.jsonl`; a user folder merely named skills stays tracked) and reuses the previous root snapshot when the watcher generation is unchanged. Before this a fresh install copied ~28 MB of bundled skills before every command (3.7 GB across one benchmark).
- `restoreWorkspaceSnapshot` for directory snapshots no longer `rmSync`s the target. It prunes only paths the snapshot covers and copies the snapshot back, leaving `.prometheus`, `audit`, `node_modules`, `.git` and manifest `excludedRoots` alone (`src/workspace-history-root-restore.regression.ts`). Before this, undoing a turn that ran a terminal command on a small non-Git workspace (every fresh install) deleted the whole workspace, including the snapshot being restored.

Interactive main chat seeds workspace tools before strong-intent loading. Native discovery loads a category, never executes its tools; provider filters still apply. Implicit load-on-call is limited to unrestricted interactive main chat. Dispatch requires the requested name on the rebuilt provider surface; if it is missing or the rebuild fails, restore the prior activation and refuse the call. Use workspace_read (tree, search, validate) for the consolidated file operations. Failed automatic batches preserve the prior warm/scoped state and direct discovery does not shorten a granted lifetime.

### computer_ops
Core tool, offered only while `computers.enabled` is true. The computers the owner added and what each is for are part of its description, so the tool cache key includes them. Which of them are online goes with the date of each turn (`computersNow` in `tool-def.ts`). Actions: list, run, input, status, cancel, open_port, close_port, copy, bring, move_project, end, allow, disallow, settings, forget, add, remove, clear.
- `run` with `project` uses a folder that is kept on that computer: only changed files travel, installed packages stay, files a run makes stay there until `bring_back` or `bring`. `run` with `folder` sends a one-time copy (64 MB) into an empty folder. `light: true` runs beside a heavy job.
- A running job goes on for up to 15 minutes when the connection drops and reports by itself. `status` shows its output, also what it printed meanwhile.
- `run` with `interactive: true` starts a command that takes typed text; `input` types a line and returns what it printed.
- `open_port` makes a server that runs there answer here as `http://127.0.0.1:<port>`, so its page opens in the browser on this computer, and on a phone through the live browser view.
- A project can live on another computer (`Project.place`: the computer and a real folder there). Its chats keep the usual tools: `place.ts` carries out workspace_read, workspace_edit, workspace_run and workspace_git status, diff and log in that folder over there, under the same names, and never here when that fails. Full paths inside the Home workspace still mean Home; `workspace_edit` copy takes one file (32 MB) across. The folder's AGENTS.md and CLAUDE.md, its branch and whether the computer is online are part of the project context of each turn. `prometheus_thread_ops` takes `computer` for list, list_projects, create_project and create, so any chat can find, continue or start work there; the reply comes back to it. `computer_ops` `run` and `bring` take the name or id of such a project too: `run` works in its real folder, `bring` gets single files (32 MB each). A folder here with the same name goes first. `create` with `computer` and no `workspace` starts a chat there without a project.
- A chat can also work on another computer without a project (`Session.computer`: the computer and its folder for such chats, `prometheus-chats` in the home folder there). The owner chooses the computer when a chat starts; it is not changed later. A project the chat is in goes before it. `placeOf` in `place.ts` answers both cases, and side chats and copies of a chat work where the first one does (`from` in `POST /api/sessions/:id/history`, `workLike`). An offline or paused computer starts no chat.
- `move_project` moves a whole project to another computer, back to `main`, or between two others (`move.ts`, `project-move.ts`), so the owner only has to say it. `project` is a name, id or folder; without it, the project of this chat. All files go along, also what Git ignores, with the Git history, branches, stashes, staged and unfinished changes, and all its chats, which work there from their next step. Files that may hold secrets, `node_modules` and links stay, and the answer names them. The project counts as moved only after the folder there was compared with what was sent. The folder it left stays as an older copy (`Project.copies`), and coming back sends only what changed. Changes on both sides, or in the older folder there, stop it: ask the owner, then repeat with `on_conflict`. The rest of the turn works in the project's new place. Programs that have the folder there open must be closed; it says so. Other working folders of its Git repository (`git worktree`) stay on their computer and are named; their branches go along, and they go on working when the project comes back. Not for submodules, or a repository in the middle of a merge or rebase; it says so. At most 100,000 files. Schedules that name the old folder are not changed.
- Not there yet: code navigation, snapshots, the Source panel and background agents, which stay on Home.
- Nothing about where work goes is built in. A new install knows no computers. The owner can write one line per computer about what it is for, on the Computers page or by telling Prom (`settings` with `note`); the model reads it and always names the computer. An offline or paused computer is an error, never a silent change of place.
- The owner's own chats ask once per computer, until the owner turns that off; a chat that came in over a messenger asks for itself, for up to 8 hours. Schedules, saved agents and background work ask for each run, unless the owner approved that schedule or agent with `allow` for one project on one computer. Results are saved under `computer-jobs/<job>/`.
Rules and limits: [21](21-security-approvals-permissions.md), "Jobs on another computer".

### computer_screen
Core tool, offered with `computer_ops`. See and use another computer's screen (see, click, type, key, scroll, drag, focus, open) or a separate browser window there (browser_open, browser_see, browser_click, browser_type, browser_key, browser_scroll, browser_run, browser_close); `done` lets go. Every action returns a new picture, saved under `computer-jobs/screens/`. x and y are counted in the last picture; browser items also have a `ref` number. The browser part works while the screen is locked and gives text and items to models without vision. It needs its own owner approval, separate from `computer_ops`.
