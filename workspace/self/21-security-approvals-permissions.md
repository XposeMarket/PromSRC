# 21 ? Security, approvals & permissions

> **Last verified:** 2026-10-07 against PromSRC `a48712ccc` ? **Owner area:** `src/security/`, `src/gateway/policy.ts`, `src/gateway/command-permissions.ts`, `src/gateway/approval-actions.ts`, `src/gateway/dev-source-approvals.ts`, `src/runtime/distribution.ts`
> **Read this when:** changing command/file permissions, approval cards, final browser/desktop actions, dev-source access, elevated execution, secrets, policy tiers or public-distribution gates.

## Child-worker vault prewarming (PR782)

Context/model child workers warm only the vault's existing bounded derived-key cache with `prewarmDerivedKeysAsync()` (default concurrency 1), deferred after IPC ready. No cryptography, PBKDF2 strength, plaintext cache, provider cache, permission policy or authorization freshness changes. Model requests still reload configuration on every actual call and retain cancellation checks. Warmup failure is best-effort and silent; readiness never waits for vault warming.

## TL;DR
- Treat tool schemas as affordances, not authorization. Runtime approval, category activation, path policy and tool-specific checks remain authoritative even if a model can see/call a wrapper.
- `tools.permissions.shell.approval_mode` is `default` or `lite`. Default requests approval for commands that cross external/workspace boundaries or are otherwise high-risk; Lite can auto-allow some bounded terminal operations after the blocked-command guard. **Lite never bypasses hard-denied dangerous patterns or elevated administrator approval.**
- `tools.workspace_mode` (`prometheus` or `terminal-first`) only decides whether native file wrappers are exposed. It is explicitly not the permission setting.
- Workspace path access is checked separately. Default mode requests path approval for outside-workspace resources; Lite permits broader terminal access but does not bypass blocked paths/commands or explicit elevated gates.
- Elevated Windows command execution routes through `src/gateway/process/elevated-command.ts` / installed admin broker and requires fresh one-shot user approval. Broker setup may invoke UAC once; goals, saved grants and Lite cannot auto-approve it.
- `request_final_action_approval` is a separate one-shot grant immediately before high-impact Post/Send/Publish/Submit/Purchase/Transfer/Delete/Checkout UI actions. It binds the exact next browser/desktop action and must be consumed on that next call.
- Dev-source writes have their own request, approval queue, path-scoped grant and apply boundary. Approving a command or enabling `prometheus_source_write` does not approve arbitrary files.
- `src/gateway/policy.ts` defines READ/PROPOSE/COMMIT policy tiers and audit entries; scoped permission grants and tool-specific hard checks may further restrict any tier.
- Secrets belong in managed config/auth/vault systems?not source, logs, proposals, prompts, tool results or documentation. `src/security/vault.ts` and `log-scrubber.ts` implement protected storage/redaction plumbing.
- `isPublicDistributionBuild()` is driven by `PROMETHEUS_PUBLIC_BUILD` or package metadata `prometheusBuild: "public"`; public builds hide private Prometheus source/self-development tools and source categories.
- Approval is a specific decision over a specific action/context, not blanket authorization for future or adjacent actions. Recheck fresh UI and actual post-action result after every high-impact action.

## Map
| Concern | Where (file ? symbol) | Notes |
|---|---|---|
| Default policy tiers | `src/gateway/policy.ts` ? `DEFAULT_POLICY_RULES`, evaluation APIs | Baseline READ/PROPOSE/COMMIT tier, risk score and audit. |
| Tool capabilities | `src/gateway/tool-capabilities.ts` ? capability metadata resolvers | Capability and risk semantics feed policy classification. |
| Approval mode setting | `src/config/config-schema.ts` ? `ToolPermissionsSchema.shell.approval_mode`; `src/gateway/agents-runtime/subagent-executor.ts` ? `getShellApprovalMode()` | `default`/`lite` is terminal permission mode. |
| Command boundary and grants | `src/gateway/command-permissions.ts` | Cwd/path/environment/package-manager boundaries and scoped command grants. |
| Path access | `src/gateway/path-permissions.ts`, `src/gateway/agents-runtime/subagent-executor.ts` | Configured blocked/allowed paths plus session-scoped grants. |
| Approval cards/actions | `src/gateway/approval-actions.ts` | Pending approval ID/action-kind validation and one-shot handling. |
| High-impact UI | `src/gateway/final-action-approvals.ts`; `cis-system.ts` ? `request_final_action_approval` | Exact next-tool binding/consumption and expiry. |
| Elevated Windows execution | `src/gateway/process/elevated-command.ts`; executor terminal path | Administrator broker with fresh approval; not normal shell elevation. |
| Dev-source change scope | `src/gateway/dev-source-approvals.ts`; `src/gateway/tools/defs/cis-system.ts` | File-list request, approval lifecycle, proposal/continuation, write-category activation. |
| Command deny policy | `src/gateway/tool-deny-policy.ts`, executor `maybeBlockShellTokenPolicy()` | Hard-blocked pattern check; Lite does not suppress it. |
| Secrets | `src/security/vault.ts`, `vault-key-bootstrap.ts`, `log-scrubber.ts` | Credential persistence/bootstrap and scrubbed logs. |
| Public distribution filter | `src/runtime/distribution.ts` ? `isPublicDistributionBuild()`, disabled name/category sets; `tool-builder.ts` | Filters visible tool schemas; executor must enforce matching hidden/blocked actions. |
| UI approval/tier proposal flow | `src/gateway/proposals/`, browser/desktop routes, `src/gateway/ui-action-policy.ts` | Proposal approvals are distinct from immediate one-shot final-action grants. |
| Relevant tests | [generated tests](generated/tests.md) | Search for `approval`, `permission`, `path`, `elevated`, `distribution`, `vault`. |

## How it works

### Three different ?mode? concepts
Do not collapse these settings:
1. **Terminal approval mode** ? `tools.permissions.shell.approval_mode` (`default` / `lite`) controls whether some terminal command-boundary approvals are required or skipped after policy checks.
2. **Workspace tool mode** ? `tools.workspace_mode` (`prometheus` / `terminal-first`) filters native file wrappers from the model-visible list. `src/runtime/workspace-tool-mode.ts` explicitly says it changes the editing surface, not filesystem, command, approval or source-access permissions.
3. **Tool category activation** ? `request_tool_category` exposes a specialist tool schema for a selected turn/session lifetime. It doesn't authorize the operation.

Always report which setting or grant is involved. A terminal-first configuration is not Lite. A session-active category is not permission. A shell grant is not final UI approval.

### Policy tiers and enforcement order
`src/gateway/policy.ts` ships default rule examples for reads, file writes, shell, browser and integration writes. Policy evaluation assigns a `read`, `propose` or `commit` tier plus a risk score; audit logging records tool/approval outcomes. These are baseline tier labels, not a sole universal allow/deny engine. Tool-specific path checks, capability metadata, hard denials, scoped grants and one-shot requirements can still block or demand approval.

The safe mental sequence is:
1. Resolve tool name, aliases and wrapper target.
2. Normalize/validate arguments and classify capability/risk.
3. Apply hard deny and path/command policy.
4. Determine whether current scope/grants satisfy the action; if not, create the correct approval record/card.
5. Verify approval status, target and lifetime at execution, then perform the specific operation.
6. Audit and inspect the tool?s returned evidence; never infer success from approval alone.

For connector/MCP wrappers, the target is resolved before policy so the actual operation is checked. `tool_call` discovery/dispatch is not a privileged escape hatch. See [05 Tools](05-tools-and-categories.md).

### Default versus Lite terminal permissions
- **Default** is the review-oriented shell mode. Commands in the workspace may be allowed when policy/boundary checks deem them routine; outside-workspace paths, packages, environment/system changes or commit-tier actions may require approval. Exact boundary reasons come from `command-permissions.ts` and executor command analysis.
- **Lite** bypasses generic approval for some non-elevated terminal commands after `maybeBlockShellTokenPolicy()` checks configured blocked patterns. It is deliberately broader convenience, not a sandbox removal or blanket trust claim.
- Hard-blocked command patterns still reject in Lite. Tools that are COMMIT-tier/high-risk may retain approval requirements. Workspace path access policy, source-dev scope and final UI grants remain separate.
- Use visible command/cwd, do not conceal pipelines or command substitutions, and do not use Lite to justify a destructive/unreviewed command. Prefer bounded `workspace_run` commands; long-running work uses supervised process IDs.

### Path and file permissions
`src/gateway/path-permissions.ts` tracks configured `tools.permissions.files.allowed_paths` and `blocked_paths` and can add session- or persistent allowed roots. Runtime tools also constrain their accepted roots/operations. For an outside-workspace path, default mode should request the appropriate explicit path approval; path authorization should be narrow and scoped to the minimum directory/file needed.

Do not use a broad persistent grant when a temporary/session approval suffices. Verify normalized Windows paths, symlink/junction targets and descendant matching; a path that lexically looks inside a project can resolve elsewhere. Never infer path approval from an unrelated dev-source or command approval.

### Approval cards, queues and one-shot actions
The gateway stores pending approvals with IDs and action/tool metadata. `approval-actions.ts` validates the request and treats elevated-command, dev-source-edit/live-apply and final-action approval records as one-shot. A card ?approved? state is not by itself proof that a later tool call used the exact grant correctly.

`request_final_action_approval` is intentionally late in the flow: prepare the target UI first, show a concise exact summary, identify account/surface/recipient/content and exact next tool, then ask. When approved, put the returned `final_action_approval_id` on the bound next browser/desktop click/press call, and inspect post-action UI evidence before reporting. The grant is not for ?send anything? or a whole session. If the page/recipient/composer changed, obtain a new approval for the new action context.

Proposal approval is a separate review-and-execute workflow and may create a scoped execution task. Do not substitute a proposal card for a one-shot Post/Send/Publish/Purchase/Delete action where the immediate final-action rule applies.

### Elevated Windows administrator broker
For the `terminal` tool, `elevated:true` is a separate Windows-only path. The executor creates an `elevated_command` approval candidate marked `admin_required` and one-shot, then forwards only after approval to `src/gateway/process/elevated-command.ts` and its installed broker. Broker installation may require one UAC prompt. A fresh approval is needed for every elevated invocation; Lite, autonomous goals, remembered permissions or generic command grants do not bypass it. Background `start` is not supported for elevated execution.

Treat the elevated command string, working directory and expected effect as approval scope. Do not mutate a command after approval, hide the actual target behind a helper script, or chain unrelated work under one admin prompt. Check broker availability/setup failures distinctly from command failures.

### Dev-source approvals and source protection
Prometheus source edits (`src/`, `web-ui/`) are not ordinary workspace writes. The flow uses `request_dev_source_edit` (exact file list and reason), an approval queue/continuation in `dev-source-approvals.ts`, guarded `dev_source_edit`/patchset operations, and `prom_apply_dev_changes` for verify/apply. The tooling may expose `dev_source_read` separately under read-only source category.

A write request is the user-visible permission event; category activation is a second gate. `handleRequestToolCategory()` refuses `prometheus_source_write` unless the current source-edit scope or approved source proposal is active. Respect approved file list and batch boundaries; overlapping edits/apply require coordination. For repo and deployment workflow details see [07](07-source-editing-and-pr-workflow.md).

### Public-distribution hardening
`isPublicDistributionBuild()` returns true when `PROMETHEUS_PUBLIC_BUILD` is set to a truthy supported value or package metadata has `prometheusBuild: "public"`. `src/runtime/distribution.ts` defines private-only tool names and source categories. `buildTools()` filters model-visible definitions, while the execution layer also blocks actions that should not run publicly; keep both lists aligned when changing source/dev APIs.

Voice prompt-context also suppresses workspace `self/index.md` and `self/06-image-voice.md` in public distributions. Do not rely on hiding a tool schema alone as a security barrier. Add or update tests proving both visibility and execution denial; public build must not leak private source tools or allow a forged direct call.

### Secrets and audit hygiene
- Store credentials with the config/auth integration/vault mechanism. `src/security/vault.ts` and `vault-key-bootstrap.ts` own secret persistence/key bootstrap; `log-scrubber.ts` is part of the redaction path.
- Avoid including keys/tokens/passwords in tool args unless necessary for a secure credential API; never print secrets in command output, debug progress, error payload, audit summary, observation, generated document or PR diff.
- Scrubbing is defense in depth, not permission to log raw secrets. Prefer references/IDs and safe summaries. Keep sample configs synthetic.
- Audit records are valuable for tracing authorization, but need minimized tool args/result summaries and privacy-safe handling. See [11 Memory/Brain](11-memory-notes-brain.md) for persisted history and [12 Connectors](12-connectors-mcp-integrations.md) for external auth.


### Approval records and safe denial handling
Approval requests may be pending asynchronously while a user reviews a card. Preserve their ID and scope when resuming; on deny, timeout, stale ID or mismatch, stop before the side effect and tell the user which action was not performed. Do not automatically create a broader replacement request unless the intended change is clear and the new scope is described. `resolveApprovalDecision()` accepts saved grant scopes only for reusable permission kinds; it rejects `session`/`always` on one-shot approval kinds.

Approval lifetime differs by kind. Ordinary scoped command/path grants can be session-, action- or otherwise policy-scoped; final UI, elevated command, dev-source write and live-apply approvals are explicitly one-shot. Check the approval record's `approvalKind`, tool name, session/task and bound target rather than treating all queue entries as interchangeable.

On retries, verify whether the operation partially succeeded before repeating it. This is especially important for payment, publishing, deleting, package installation, database migration and source apply. A timeout after click/command may leave the effect committed even when the local response is missing. Use an idempotency key or read-only state check where supported; otherwise surface uncertainty and ask before another irreversible attempt.


### Security regression matrix
For any change touching tool visibility or authority, check at least these dimensions when applicable:
| Dimension | Positive case | Negative/stale case |
|---|---|---|
| Category | Correct canonical category active; expected schema present | Alias typo, category inactive, or hidden public-build category |
| Path | Exact approved path within allowlist | Parent traversal, sibling path, blocked path or changed junction target |
| Shell | Bounded allowed command/cwd | Destructive token, external path, altered args after approval |
| Approval record | Current session/task, pending then explicitly approved | Denied, stale, reused, wrong tool, wrong session or expired record |
| Final UI action | Exact approved next tool and target | Recipient/composer/page changes before click; duplicate retry after timeout |
| Elevated broker | Fresh approved command reaches broker once | Lite/autonomous/saved grant attempts bypass; broker absent; repeated call |
| Public distribution | Private tool hidden and executor rejects forged call | Direct tool invocation when category/schema is absent |
| Secret output | Synthetic canary remains protected | Canary appears in raw output, error, audit, observation, artifact or PR diff |

Keep tests deterministic and avoid actual paid API calls, OS-admin operations, public posts, file deletion or purchase unless a test harness mocks the side effect or an explicit owner-approved integration test requires it.



## Config & knobs
| Key | Meaning |
|---|---|
| `tools.permissions.shell.approval_mode` | `default` or `lite` command approval mode. |
| `tools.permissions.shell.workspace_only` | Workspace-only boundary intent for terminal; actual check is in command/path permission flow. |
| `tools.permissions.shell.blocked_patterns` | Deny patterns, still applied to Lite-mode commands. |
| `tools.permissions.shell.confirm_destructive` | Destructive-command confirmation behavior; inspect current path before relying on it. |
| `tools.permissions.shell.allowed_commands` and Windows-specific allowlists | Configured allowed command families, subject to broader policy. |
| `tools.permissions.files.allowed_paths` / `blocked_paths` | Configured filesystem roots permitted or prohibited by file path policy. |
| `tools.workspace_mode` | UI/tool exposure: `prometheus` or `terminal-first`, independent of shell approval mode. |
| `PROMETHEUS_PUBLIC_BUILD` | Explicit build-distribution override; package metadata is an additional public-build detector. |
| `tools.permissions.*` | Schema source is `src/config/config-schema.ts`; verify parsed defaults in config class before editing. |

## Gotchas / sharp edges
- **Schema visibility is not authorization.** Dynamic wrappers resolve their real name before policy; a forged direct call must meet the same checks.
- **Approval mode names are easy to confuse.** ?Lite permissions? refers to terminal approvals. ?terminal-first? refers to which native workspace editing tools appear.
- **Lite is not ?allow anything.?** Unsafe blocked patterns and elevated/admin operations remain blocked or approval-gated; policy can independently require approval.
- **A card must bind to one action.** Do not reuse final-action ID, change its target/recipient, or report success before post-action UI evidence.
- **Do not use remembered approval for elevated commands.** Each command is fresh one-shot; saved grants never elevate.
- **Source-write category is not the first approval step.** Request and receive scoped dev edit approval first.
- **Public-build filter must exist in both model-visible and runtime execution layers.** Test a forged invocation, not only absence from tool schemas.
- **Vault/log scrubbing does not make secrets safe to echo.** Keep secrets out of logs and persisted summaries entirely.
- **Persistent path grants and junctions can broaden access unexpectedly.** Resolve real path and explain minimum scope.
- **Batch approvals can be too broad.** Keep file list, command, UI target and approval summary aligned to the exact action; request a fresh narrower approval after scope changes.

## How to change it safely
1. Read [05 Tools & categories](05-tools-and-categories.md) and [07 Source editing & PR workflow](07-source-editing-and-pr-workflow.md); trace schema, wrapper normalization, executor and authorization code.
2. State the threat model: actor, target resource, trust boundary, persistence/lifetime, expected legitimate use, denial behavior and public-build exposure.
3. Add regression cases for allowed and denied paths, Default and Lite, forged direct/dynamic wrapper calls, stale/reused approval IDs, changed target args, and public distribution as relevant.
4. For final-action flows, test exact next-tool binding, mismatch, expiry, rejection and returned UI evidence. For elevated commands, test missing broker, denial, fresh grant consumption, Lite and non-Windows behavior.
5. For path/source rules, test traversal, case normalization on Windows, directory descendants, symlink/junction resolution, unapproved file and category-without-edit-approval.
6. For secret handling, use synthetic credentials, verify vault lifecycle and ensure logs/errors/audit/results redact them; run privacy scanning.
7. Run targeted regressions from [generated tests](generated/tests.md), `npx tsc --noEmit`, relevant package build/sync and the pull-request CI regressions (`scripts/ci/regressions.json`, run by `.github/workflows/pr-regression.yml`). Inspect logs for actual decision reasons.
8. Update this doc when policy behavior changes; avoid documenting an unverified security guarantee as fact. For every ?always/never? claim, cite a direct guard/test.

## Related
- [05 Tools & categories](05-tools-and-categories.md) ? [07 Source editing & PR workflow](07-source-editing-and-pr-workflow.md)
- [12 Connectors/MCP](12-connectors-mcp-integrations.md) ? [13 Browser & desktop](13-browser-desktop.md)
- [18 Mobile app](18-mobile-app.md) ? [23 Rich output/cards](23-rich-output-cards-artifacts.md) ? [25 Sharp edges](25-sharp-edges.md)
- [Generated tools](generated/tools.md) ? [Generated categories](generated/tool-categories.md) ? [Generated tests](generated/tests.md)

### Maintain one policy truth across layers
- Schema builders decide what's offered; canonical manifest/legacy classifier decides category; provider adapters convert call names; executor enforces boundaries; approval actions bind a specific request; audit records outcome. A change may need coordinated edits across several layers.
- When adding a blocked command pattern, normalize case/quoting/argument variants and include a safe near-miss that remains usable. A broad substring deny can break harmless commands; an exact example-only deny is easy to evade.
- When adding a capability, document whether it reads private data, changes local state, calls a remote service, spends money, posts publicly or changes OS privileges. Similar function names may have very different risk.
- When changing policy defaults, record migration behavior for old config values and preserve validation for unknown/malformed values. Fail closed for privileged actions without disabling safe read-only functionality.
- Test user-visible denial cards for a clear reason, exact requested scope and next safe action. Do not reveal hidden path allowlists, broker tokens or secret values in the denial itself.
- Keep final-action action-kind enum aligned with exact UI verbs and resulting tool enforcement; adding a new dangerous verb should update both the prompt/tool schema and server-side check.
- Check public distribution mode at startup/build and runtime; tests should toggle the explicit env flag and package metadata separately so one detector cannot mask a broken second branch.
- On auth/vault refactors, test encrypted/OS key availability and failure/recovery paths without printing decrypted values. A safe vault read does not imply permission to disclose the secret to a model or UI.
- New audit fields should be bounded, stable and redacted before persistence. Avoid attaching whole HTTP bodies, screenshots or command output when an identifier and safe summary are enough.
- Do not broaden session/persistent grants to avoid asking again. If an operation legitimately needs sustained access, explain the duration and add explicit revocation/expiry behavior.
- After changing a permission guard, inspect all direct tool-name dispatch branches as well as wrapper fallback paths; authorization that only runs on the first alias can be bypassed by another registered name.

### Paired website credential entry (PR857 follow-up)
An active pairing token grants fresh credential entry, not general owner approval. `/api/secure-access/status` exposes `entry.canEnter` independently of `owner.canApprove`. Only POST request submit accepts this narrower proof; broker `entryOnly` rejects replacement requests before mutation. Existing native desktop consent and provenance-based sign-in/regrant/delete gates remain unchanged. Ordinary paired entry retains the existing main-only grant (protected preparation, not final sign-in permission); no team grant or plaintext receipt. Pairing is revalidated per request, including revocation. Missing/invalid pairing and bad-origin/non-JSON mutations remain blocked. Tests: `test-secure-access-paired-entry.ts`, owner regression, UI paired/blocked fixtures. No new on-disk format.

## Content previews in approval cards (content-aware-approvals)
`request_final_action_approval.content_review` accepts a bounded post/generation/proposal preview with full text (32k maximum), destination/settings and up to 12 workspace-relative image/video paths. Media uses the existing authenticated canvas inline endpoint and paired-phone URL helper. Remote URLs, traversal, absolute paths and SVG/HTML attachments are rejected; text is escaped. Preview metadata is NOT an attestation of browser composer state or immutable media bytes. Visually recheck the prepared target before consuming the existing session/tool/args-bound one-shot grant.

Shared `ContentReview.js` renders in desktop Chat/Teams/Tasks/Proposals and mobile chat/Tasks/Proposals. Full review text bypasses generic approval truncation. Inline caption edits are revision requests: `POST /api/approvals/:id/content-changes` rejects the pending final-action request and returns user feedback to the originating waiter/restart-resume flow. The agent prepares a new approval; it cannot publish with the rejected request. Local unsent edits survive rerenders and block local approve controls until sent/cancelled. Existing approval authority and channel text fallback are unchanged.

`write_proposal.content_review` stores review metadata in proposal revision snapshots. Existing gated image/video tool approvals derive prompt/settings/reference previews from real tool arguments; updating gated args recomputes the preview. This does not introduce a new mandatory generation gate where policy already permits execution. Paid video-project quotes capture shot prompts/local references and reject changed project preview content at HTTP approval time. Existing generation claim/concurrency and browser target/file identity limitations are not solved by this display feature.

Scope boundary: this increment does not add native result-link/status tracking, immutable media snapshots, direct in-card prompt editing across all generation providers, or prove executed content equals preview. Approved remains distinct from posted. Agent result evidence remains in chat. Tests: content-review.regression.ts, needs-you-video-approval.regression.ts, scripts/test-content-review-ui.mjs.

## Paired plugin disconnect (2026-11-11)
Disconnect is the reverse of paired plugin setup. `requirePluginDisconnect` (src/gateway/routes/plugin-setup-access.ts) guards `/api/connections/disconnect`, `/api/connections-v2/:id/disconnect` and `/api/protected-plugins/connection/:id/disconnect`: secure transport, then a revalidated pairing token, else the unchanged owner gate (cookie + exact-request consent). It skips the protected-storage check because it only removes access. Credential delete/replace and general secure-access actions stay owner-only. Regression: `npm run test:plugin-setup-access`. Review round 1 (Astra): paired disconnect is limited to teardown that only clears that plugin's own credential (which the phone can already overwrite through setup). Review round 2: paired teardown is limited to PAIRED_PLUGIN_DISCONNECT_ADAPTERS (api-key, setup-token). Owner-only: OAuth connections (connector-oauth/mcp-oauth disconnect revokes the provider grant), legacy `obsidian` (deletes indexed vault notes), `x` (deletes OAuth app credentials + xurl app) and `vercel` (legacy vault key a phone cannot re-enter), every `/api/protected-plugins/x/*` action, and model endpoints/local resources/stdio MCP. The legacy route also refuses paired callers when the service has any v2 connection outside the allowlist.



## Final-action binding by surface family (perf/harness-parity, 2026-11-30)
- `consumeFinalActionApproval` compares `next_tool_name` by surface family (`browser_*` vs `desktop_*`). Models see wrapper names (browser_act, desktop_window) and the schema enum offers browser_click/desktop_click, while the gate checks internal actions (browser_vision_click, desktop_window_click), so valid grants were rejected. A browser grant still cannot be spent on a desktop action; `next_tool_args` binding, one-shot consume and TTL are unchanged; a wrapper `action` key inside `next_tool_args` is implied.
- `ui-action-policy` no longer treats a bare "Apply" (coupon, filters, settings) or order-navigation phrases (Order history, Track order, Postal code, Confirm email) as final submits. "Apply now", "Apply for", "Submit application" and "Place order" still gate.
- Known gap, not changed here: `browser_vision_click` runs without the final-action gate because a coordinate click has no element label. (Since PR A, in-app vision clicks are classified live by what is under the point; Playwright-lane vision clicks are still ungated.)

## Final-action gate on both browser backends (fix/final-action-gate-inapp, 2026-12-02)
- `getBrowserRefLabel` (`src/gateway/browser/sessions.ts`) reads the snapshot of the backend the action dispatches to. In-app (Electron): the structured element list the snapshot returned (`rememberInAppSnapshotElements`, role/name/isInput/frame per ref), never the snapshot text, which a page can forge and which is capped. Playwright: the `[@N] role "name"` row. Before this the in-app label was always empty, so an in-app click on "Send" was gated only if the model described it as Send.
- In-app dispatch binding: each in-app ref click/drag sends Electron the gated element per ref plus the document URL (`expect`), and the handler pins the snapshot generation the gate read (a newer snapshot refuses before sending). Electron re-snapshots (renumbering refs) right before input; `assertNativeDispatchTarget` (`electron/main.js`) then refuses with `target_changed`, no input, if the element now at a ref differs, the page navigated, or the tab changed. A ref now wins over a selector on in-app clicks.
- `enforceBrowserRefFinalActionGate` (`final-action-gate.ts`) gates `browser_click` (ref) and `browser_drag` (from_ref/to_ref). Each ref label is classified on its own with any model descriptors, and the strictest result wins, so an input drag source cannot exempt a "Confirm email" drop target. A ref with no label in the last snapshot is refused as `unresolved_target` (nothing sent; take a fresh snapshot) unless a valid grant is supplied or the owner turned the gate off. Selector-only and coordinate-only clicks/drags are unchanged (no runtime label).
- `request_final_action_approval.next_tool_name` accepts `browser_drag`. A drag grant must bind both ends in `next_tool_args` (from_ref or from_x/from_y, and to_ref or to_x/to_y), and the call must use exactly those ends (`dragGrantEndpointError`); it cannot be spent on a click. An approved drag returns the post-drag snapshot on both backends.
- Paste chords (Ctrl/Cmd+V, Shift+Insert) are refused on every agent key path through one helper, `src/gateway/browser/key-chords.ts`: in-app chords/sequences via `nativeChordRefusal`, and the `key` string on both backends in `browserPressKey`. Physical modifier names (ControlLeft/Right, MetaLeft/Right, OSLeft/Right, ShiftLeft/Right) are canonicalized first. Electron keeps its own copy as defence in depth.
- Regressions: `npm run test:final-action-gate`, `npx tsx src/gateway/browser/inhouse-abilities.regression.ts`.
- Round 2 (fail closed): every in-app ref click/drag (approved or not, gate on or off) needs a complete binding `{url, generation, tabId, targets:[{ref, role, name, isInput, frame}]}` (`buildInAppDispatchExpectation`; `frame` is Electron's frame label, '' = main page). The handler checks it with `inAppRefBindingRefusal` before the gate, so a refused call never spends a grant; `browser_click_and_download` sends it too. Electron (`nativeDispatchTargetError`, pure, plus `assertNativeDispatchTarget` in `electron/main.js`) refuses a missing/incomplete binding, a tab id or webContents change, a generation older than one already dispatched on that tab (generations are clock-seeded so they rise across gateway restarts), and, after lease/paint/probe setup, an element under the click point (drags: press and drop points) whose nearest snapshot-style control has another role/name; frame refs are hit-tested inside their frame. Playwright ref drags are refused while the gate is on (`playwrightRefDragRefusal`). A drag grant is left unspent when the ends do not match.

### Follow-ups
- Same-URL reload / document identity beyond the node hit-test (and an Electron-minted snapshot generation + webContents id returned by `/snapshot`) is not covered yet (PR B of plans/final-action-gate-inapp).

## Final-action gate PR A: scoped grants and in-app containment (fix/final-action-gate-a, 2026-12-03)
Plan: `plans/final-action-gate-inapp/PLAN.md` (locked by Raul 2026-12-03, PR A of 2). Supersedes the drag-grant and in-app grant behavior above.
- **Target before grant.** `enforceBrowserRefFinalActionGate` / `enforceFinalActionGate` classify the runtime target first. Hand-off targets refuse even with a grant. A supplied grant is validated read-only (`checkFinalActionApproval`: session, unused, unreserved, unexpired, operation, scope names a target, args match); a mismatch spends nothing. An ordinary target leaves a valid grant unspent (result note). Only a protected target on an executor that may run it reserves the grant.
- **Scopes.** `finalActionScopeError`: a grant with no `next_tool_name` or with `next_tool_args` naming no target (only action/observe/etc.) never matches. The target must fit the operation: click/click_and_download = ref, selector/element or x+y; vision click = x+y; drag = both ends; key = key/keys/sequence; fill = ref/selector + text; type = text; upload = ref/selector + file_path(s). Modifiers alone (`button`, `clicks`, `modifiers`...) name nothing. Matching compares every action-defining argument on either side (only observe/capture_after/fast/timeout_ms/verify/filename_hint/output_dir/approval id are ignored; a wrapper `action` present on one side only is implied), so a call adding a ref, selector, tab_id, button or dialog answer the grant lacks does not match; the refusal names the differing key. `click` and `click_and_download` are distinct operations (`finalActionOperation`). `request_final_action_approval` runs `finalActionRequestRefusal` (inapp-final-action.ts) before both the human card and the goal-policy (`goal_autonomous`) grant: empty scope, non-whole refs, in-app refs not in the returned rows, and protected in-app clicks/drags (manual only) are refused with no card.
- **Reservation.** `reserveFinalActionApproval` holds a grant for one op id (synchronous: of two concurrent uses exactly one wins). `releaseFinalActionReservation` only after a definitive pre-press refusal once the execution is terminal; `burnFinalActionReservation` on dispatch, a lost reply or an ambiguous end. `consumeFinalActionApproval` = reserve + burn for executors with no dispatch phase (desktop, Playwright via `settleFinalActionReservation`).
- **In-app delivery boundary.** In-app protected clicks/drags are manual only in PR A (`BLOCKED (manual only)`), grant unspent. The only grant-backed in-app input is an approved key press: it requires the desktop app's delivery capability (`/capabilities` finalAction v1: strictRefs, opOnce, opStatus, scopedDialogs; `identity:false`); missing capability = manual only, never a legacy dispatch. Electron accepts each op id once (`createNativeOperationGate` in `electron/main.js`; ids are `op_<monotonic ms>-<uuid>` from `newInAppOperationId`, and an eviction watermark refuses every id at or below the highest evicted one), fences ids it never saw when asked for status. The gateway takes a per-tab input slot synchronously (`callInAppInput`: inflight / checking / lost / ended), locks a tab after a lost or unknown-envelope reply until `/op-status` says the op is done or unseen, and then still until a snapshot is published for that tab. Electron's pre-input key refusals (`Browser tab does not belong to this session.`, `Browser tab already has an active input sequence.`) release the grant like `target_changed`/`op_refused`/`ref_refused`; other reply errors burn it.
- **Dialogs.** `inhouse-dialogs.ts` no longer arms before the gate. The answer travels on the allowed op (`callInAppInput`). Electron (`createNativeOperationDialogs`) reserves the tab's single dialog slot for that op (a second dialog-bearing op on the tab is refused, `op_refused`), arms only after `assertNativeDispatchTarget` passed for click/click-download/drag (right before run for other input routes), and in `finally` clears only its own answer, awaited (bounded), before `/op-status` reports the op done.
- **Row authority.** Every in-app ref (click, drag, click-and-download, fill, upload, and every ref in `request_final_action_approval` for a browser op) must be in the rows returned to the agent. `browserSnapshotInHouse(..., { publish: false })` (scroll-collect) never publishes rows. Explicit `ref:""` is refused everywhere; unused ref/selector fields are omitted, not sent as sentinels.
- **Coordinates (in-app).** Finite, non-negative, inside the viewport from the fresh read; empty points trusted only when the read is complete (main controls < 240, `framesScanned === 0`, no frame rows).
- **Six outcomes** in tool results: `BLOCKED (manual only)`, `NEEDS APPROVAL`, `STALE (observe again)`, `UNSUPPORTED FORM`, done (normal result), `OUTCOME UNKNOWN`. None suggests turning the gate off; the owner switch is unchanged.
- Not in PR A (PR B): node identity (backendNodeId/frame owner), publish/inspect split, document epochs, approved in-app final-action delivery. Live classification of selectors/points is not identity-bound.
- Follow-ups (Astra r1 on PR A): the `userGesture:false` check is source-level only (no CI Electron harness observes `navigator.userActivation` on a fresh page and child frame); the `/snapshot` result has no frame-scan completeness flag, so a frame scan that throws outright (logged in Electron) is indistinguishable from a page without frames; scroll/wheel input still bypasses the per-tab input slot.
- Regressions: `npx tsx src/gateway/final-action-gate-a.regression.ts`, `npx tsx scripts/inapp-download-gateway.regression.ts`, `npm run test:final-action-gate`, `npm run test:security-controls`.

## Jobs on another computer (off by default)
Code: `src/gateway/computers/`. One gateway is Home. Another computer runs `executor-cli.ts` (in a window, or without one after `start background on`), dials out to Home at `/api/computers/connect` and runs file and terminal jobs only. Off unless `computers.enabled` is true: no endpoint, no tool, no download. `computers.endpoint` defaults to the remote access address and must be HTTPS (plain HTTP only for loopback).

- **The Computers page.** `routes.ts` (signed-in gateway callers), one view in `web-ui/src/features/computers/`, shown in Settings > Computers on desktop and in Gateway Connections on phones. Pausing, stopping, limiting, removing and turning it all off work at once; turning it off also closes open cards and join codes, ends running jobs (one that is out of reach is ended when its computer comes back) and drops connections. The old `ComputerHome` cannot write after that, so nothing from before reaches the next one. Turning it on, or lifting a pause or limit, needs the owner. An owner's phone paired with two computers can link them: it asks one for its public key (`self.ts`), gives that key to Home, and Home lets in only that key, so no code is pasted. Both gateways must accept the phone as the owner's. Linking gives no chat access; the first command still asks.
- **Owner proof per chat.** Joining a computer, letting one chat use it, and clearing a job with an unknown ending are `remote_computer` approvals. They need an owner-approved paired phone, or the desktop window plus the native one-shot consent window. Telegram, voice, Lite mode, goals, standing approvals and plain loopback callers cannot approve them. The card text is fixed when created and never shortened; the native window reads it from `GET /api/approvals/:id/owner-view`, not from the page.
- **What a yes covers.** One main chat, one computer, up to 8 hours (ACCESS_MS), including more commands and files. The card shows the first command. It ends sooner with `computer_ops` action `end`, when the program on that computer closes, when the computer is removed, or when Prometheus restarts (a command already running may finish). Ending it also stops what that chat is running there, and anything still being prepared or waiting for a yes. It is kept in memory only, so no file can grant it. A job whose time limit is longer than what is left asks again, and a job still running when the time is up is stopped. A short drop by the same program does not end it. It never covers anything but that chat: `caller.ts` decides who is asking, and a session it does not know is not a chat.
- **Schedules, agents and background work.** Each run waits for its own approval (`job` card). The owner can approve one schedule or saved agent once (`workflow` card): one computer, one project folder, a time limit, and optionally only named commands. Home signs that approval and keeps the list of active ones in the vault, so editing `home.json` can neither add one nor bring a removed one back. A schedule is known by the run it is in (`scheduling/scheduled-run.ts`), never by a chat it used before; what it was told at the start and what it says now must both be what was approved, and a message in its thread makes that run ask. A saved agent works the same way: its instructions are noted in memory when a task is created (`tasks/task-start-hooks.ts`), so after a restart, or once they change, a running task asks. An approval for named commands covers those commands, the project copy they need and named results, nothing else. Writing into the project here, replacing or removing files there, deleting a project folder, and commands that publish, push, deploy, connect elsewhere, send data or hide what they run (`reachesOutside` in `workflows.ts`) always ask. That check reads the command text only; a script can do more than its name says.
- **Permits.** Every copy, bring, delete and job holds a permit that is asked again when its turn comes, before each block or file, and right before a command is sent. Ending a chat's access, pausing or removing a computer, and removing or replacing a workflow cancel whatever is still waiting or copying under it.
- **Project folders.** `project-index.ts`, `project-sync.ts` (Home), `projects.ts` (other side), `safe-files.ts` (both). Files are compared by hash against the last agreed copy. A file changed on both sides stops the copy and is named; a copy may be told to keep one side, but a job never runs on such a file. When one yes for a chat ends and another follows later, nothing begun under the first goes on under the second. A copy is staged, checked and written to a journal before anything moves, and an interrupted one is finished before the project is used again. A file is replaced only after its real content was checked, and a new one never overwrites what someone else just wrote. Replaced and deleted files go to that project's dated trash folder (14 days). Removing all files, or more than 25 and more than a fifth of them, needs `allow_deletes`. Links are never followed. Files that may hold secrets, `.git`, `node_modules` and `.prometheus` never travel, in either direction. A job is tied to the files as they really are there; when some were changed only there, the result says so. Bringing files into the project never replaces one that changed here; both versions are kept.
- **Screen and browser.** `computer_screen` (`screen-tool.ts`, `control-home.ts` on Home; `control.ts`, `control-browser.ts` there). A yes for commands is not a yes for the screen: it has its own `control` card. A chat's yes is for that chat and computer, up to 8 hours. For a schedule, agent or background work it is for that one run, an hour at most. It is kept in memory and ends the same ways as one for commands, and with Stop on the Computers page. Each stretch of use has its own session id. One caller at a time has a computer's screen, until `done` or 10 minutes without use. Ending a session, stopping the turn, or losing the connection takes effect there at once: waiting requests are refused, and the helper and browser are closed. Nothing is clicked or typed until the mouse and keyboard there have been still for 2 seconds, while the screen is locked, or when either cannot be told. A request that got no answer in time ends the session, so it is not done later. Long text is typed in pieces of 100 characters and stops when another window comes to the front, or on Windows when the mouse moves. Keys a person presses within one piece, and what changes in the milliseconds before a click, cannot be noticed. The browser is an installed Chrome, Edge, Brave or Chromium with an empty profile per session that is deleted afterwards, driven through a private pipe, with downloads off. It refuses to type into password fields and frames of other sites, and to run scripts on pages where it finds a password field (closed shadow roots and frames of other sites cannot be searched). What the model types is part of the chat and its tool log, like any other tool call. Screen control needs the native helper: Home sends its own for Intel and AMD computers, others use the one from the Prometheus app installed there. A Mac also needs Screen Recording and Accessibility allowed by its owner. Linux: browser only.
- **Restarts.** A restart lets running turns finish in the old process. That one hands other computers over (`handOver` in `home.ts`): it starts nothing more there, writes the records a last time, and lets go of each computer once nothing runs on it, so it connects to the new one. A job that was running goes on; its result reaches the turn that waits for it, and is not confirmed, so the computer reports it again to the new one, which records it. Until then the new one shows that computer as offline.
- **Who may change what.** Rules only choose a place. Pausing or limiting a computer takes effect at once; lifting that asks the owner.
- **Program versions.** Home offers its own version, signed, when nothing runs there and no chat is using it. It is tried first. If it does not connect within 5 minutes, or keeps ending, the one before comes back and that version is not offered again.
- **What is sent is what runs.** Home signs the job digest (command, exact files, computer, session, time limit). The other computer checks signature, target, connection, digest and one use itself.
- **Lease.** 30 s, renewed every 10 s, measured on the other computer. When it runs out, that computer stops the job. If its program dies, a separate watchdog stops the job.
- **Truthful endings.** "Stopped" is only reported when the system's process list confirms it. "Never ran" is only reported when the other computer's record is complete. Anything else is `unknown` and blocks new jobs there until it reports back or the owner clears it. Never fall back to running on Home.
- **Not a sandbox.** Jobs run as the signed-in user on that computer. Files that may hold secrets are left out of the snapshot and of the returned files. The gateway's environment is not sent.
- **Known limits.** The other computer's key is a file only that user can read, not the OS keychain (0600 on macOS and Linux; on Windows it relies on the profile folder's own permissions). A PowerShell window opened as administrator gives jobs administrator rights; the join line warns about it. One heavy job and up to five in all per computer. A program that starts its own session and outlives its parent can survive a stop.

Tests: `src/gateway/computers/computers.regression.ts` and `projects.regression.ts` (real sockets, files and processes), `control.regression.ts` (who may use a screen, and a real browser) and `gateway.regression.ts` (owner proof, off means absent, the pasted join command). Change both sides of the protocol together and keep `PROTOCOL` in step.
