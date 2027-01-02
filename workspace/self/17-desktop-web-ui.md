# 17 — Desktop Web UI


## Planned runs and inline Needs You (pending feat/planned-chat-tasks)
TasksPage renders planned_chat records as passive cards with authoritative steps and Open chat, no runner drag/pause/resume. Questions hydrate the original ChatPage controller on direct Tasks loads, bind source session, and advance in-place. Approvals use the original renderInlineApprovalRequest through renderTaskOriginalApprovalCard. Unchanged requests retain actual DOM nodes across refresh, preserving typed values, focus and handlers; resolved requests disappear. Not deployed yet.

Goals on Tasks come from `/api/hub/achievements?current=1` (session index only, no history scan). Nothing is cached in the browser. A desktop column that only a late goal opens is placed last (`placeGoalColumns`) so columns on screen do not move. Open goals follow tasks, finished ones sort by date, and unfinished goals idle for 14 days stay in the Hub.


> **Last verified:** 2026-10-07 against PromSRC `a48712ccc` · **Owner area:** `web-ui/src/`, `web-ui/`, `src/gateway/`, `scripts/`
> **Read this when:** Changing desktop pages, shared browser UI, styles/themes, chat tool activity, or the generated public-web bundle. This is desktop-focused; see [18 Mobile app](18-mobile-app.md).

### Desktop Send control and delivery
The compact footer and normal input row share the original `#send-btn`. `watchDesktopSendControl` restores this same node if it is detached from either toolbar; it never resends messages. Desktop Enter dispatch and turn cleanup do not require the button to exist. A user bubble alone is not a gateway receipt: when diagnosing a missing turn, compare the client request ID or message with gateway records.
Split panes put their composers inside `#chat-messages`, which comes before the main composer, so any lookup of "the composer" must be `#chat-view > .chat-input-area:not([data-canonical-secondary-composer])`, never a descendant match. `mountMinimalAgentComposer` once moved the real `#send-btn` into a pane's composer, and closing the pane deleted Send/Stop. The watcher now pulls the original node back even while it is connected elsewhere. The empty-chat render path also drops `side-chat-split-shell`, otherwise the landing stays in the left half of the split grid after a pane closes. Regression: `node scripts/test-desktop-send-control.mjs`.

### Background agent side pane stream
The pane rebuilds its trace from `lane.events`. Text deltas (`token`, `thinking_delta`, `reasoning_summary_delta`, `reasoning_delta`) are folded into the previous event of the same kind and stream (`coalesceBackgroundAgentDelta`, first `seq`/id kept, `seqEnd` records the range). Before this fold, each token was its own event in the 1200-event buffer, so long runs evicted their early tool calls and every index-keyed row shifted. Reasoning chunks are never trimmed or whitespace-collapsed (`mergeBackgroundReasoningSummary` matches the main chat's `setDesktopLiveProgressNarration`: deltas append verbatim, a full summary replaces the slot). Trace rows use the source event id. A fold stores its text once in `content` (tail-capped at 8000 chars; renderers fall back to it). Persistence is seq-aware, never count-based: the desktop path replaces the stored buffer only when the live one reaches back to the stored first seq (`backgroundAgentEventsCover`), the shared core always merges, so a reloaded page's short buffer cannot erase older history. In a merge the longer fold wins a shared first seq, and the desktop pass `dropOverlappingBackgroundAgentFolds` drops events inside a kept `seq..seqEnd`. Unfolded summary deltas (pre-fold saved records) keep the old word-boundary join (`legacy`). Regression: `node scripts/test-background-agent-stream-ui.mjs`.

### Settings sidebar filter, desktop gutter and phone shortcuts (verified 2026-12-04)
- Sidebar filter: `#settings-modal .settings-tab-item` sets `display:flex`, so a `[hidden]` rule must win over it (`settings.css`). Desktop search runs 13 → 1 → 0 → 13 with the visible row at full width.
- Desktop header: the Settings toolbar's left padding follows the visible panel's own column (980px default, 820px settings-kit, 1180px Agents), so the title and first content block share one edge (`page-rhythm.css`).
- Phone Keyboard shortcuts: one column with `minmax(0,1fr)`; the site picker is capped at 55%. No horizontal overflow at 390px.
- Regression: `node scripts/test-settings-rhythm.mjs` (Chromium desktop + phone, fixture). `npm run test:settings-rhythm:webkit` adds the WebKit phone pass and fails if WebKit is missing. Evidence is written only when `SETTINGS_RHYTHM_EVIDENCE` is set.

### Agent problem reports
Settings → Diagnostics owns reporting mode and the grouped local report queue. `pages/settings/diagnostics.js` loads and mutates it through GET/PATCH `/api/problem-reports`; rows expose Copy as issue, Dismiss (deletes) and Close (optional PR number). Closed reports sit in a collapsed list labelled "Closed with PR #N" and can be reopened, while Clear is confirmation-gated. The backend remains authoritative for validation, dedupe and storage.

## TL;DR
- `web-ui/` is the editable UI source; the gateway serves `generated/public-web-ui/`. Never edit generated copies to implement a feature.
- Desktop entry is `web-ui/index.html` + `web-ui/src/desktop-entry.js` and `app.js`; feature pages live in `web-ui/src/pages/`.
- The large app is organized as ES modules with lazy page/feature chunks and compatibility bridges. Follow the established owner module; don't add another global/bootstrap layer.
- Page routing/sidebar is orchestrated by `setMode()` in `web-ui/src/app.js`; per-page modules own their own rendering and API interaction.
- Prometheus One (P1) black + gold is the brand/default, not the old orange/ember styling. A skin named `light` historically maps to P1; it is not a light canvas. See `web-ui/src/styles/themes.css` and `WEB_UI_THEMES.md` in the source checkout.
- Chat tool activity has its own detailed renderer/state in `web-ui/src/tool-activity.js`; preserve live vs historical data and disclosure state.
- After source edits run `npm run sync:web-ui`, then `npm run check:web-ui`; sync generates public files and verifies parity.
- The source checkout may contain unrelated edits in `generated/public-web-ui/`. Inspect status first; don't clean or overwrite another operator's working tree.

## Map
| Concern | Where (file → symbol) | Notes |
|---|---|---|
| Document and desktop entry | `web-ui/index.html` → document shell; `web-ui/src/desktop-entry.js` → entry imports | Shared frame, sidebar/page roots, modal roots, stylesheet and module order. |
| App shell, navigation, appearance | `web-ui/src/app.js` → `setMode()`, theme helpers, shell handlers | Sidebar navigation, routing, theme persistence, shell-level controls. |
| Shared state/API/events | `web-ui/src/state.js`; `web-ui/src/api.js` → `api()`; `web-ui/src/ws.js` → event bus | REST and websocket conventions are shared with the mobile app. |
| Chat workspace | `web-ui/src/pages/chat/` by feature folder; `web-ui/src/pages/ChatPage.js` → startup wiring only | Session list, stream/render, composer, approvals, voice, canvas, generated media. Folder map: `web-ui/src/features/chat/OWNERSHIP.md`. Older notes below that say `ChatPage.js` mean this folder. |
| Tasks | `web-ui/src/pages/TasksPage.js` | Task board, detail/chat, approvals, coding panels. |
| Teams | `web-ui/src/pages/TeamsPage.js` | Team rooms, manager/runs, files, context, memory and websocket updates. |
| Schedule | `web-ui/src/pages/SchedulePage.js` | Jobs, run/enable/edit, Brain schedule cards. |
| Subagents | `web-ui/src/pages/SubagentsPage.js` | Standalone agent detail/home/runs/recovery, memory and configuration. |
| Prom Bot direct chats | `web-ui/src/prom-bot.js` → `openPromBotAgent()`; `web-ui/src/pages/ChatPage.js` → `renderReactSteps()` | The sidebar mounts the Subagents chat board with the shared desktop history renderer. Subagent history can carry a numeric `steps` count; the legacy tool footer only accepts an action array. Counts do not suppress message text or the separate workflow trace. |
| Proposals | `web-ui/src/pages/ProposalsPage.js` | Review/approval management. |
| Hub | `web-ui/src/pages/HubPage.js` | Hub and tool/skill activity surfaces. |
| Audit and memory | `web-ui/src/pages/AuditPage.js`, `MemoryPage.js` | Separate activity/audit vs memory browsing. |
| Settings/config | `web-ui/src/pages/settings/` (one file per tab or provider; `rg -m1 "^// " web-ui/src/pages/settings` prints the map), `web-ui/src/settings/` (Models page, Brain, paired devices, shared controls); `web-ui/src/auth/account.js` | Settings panels and account UI. `SettingsPage.js` is startup wiring only; backend policy is separate. |
| Projects | `web-ui/src/pages/ProjectsPage.js` | Project dashboard; generated card components also live under `components/`. |
| Tool activity | `web-ui/src/tool-activity.js` → `renderToolActivityEntry()`, `toolActivitySummary()` | Readable detail, status, diffs, provider/tool icons and expansion persistence. |
| Cards and response rendering | `web-ui/src/cards/`, `web-ui/src/utils.js` → `renderMarkdown()` | Rich outputs and visual sandboxing; see [23 Rich output](23-rich-output-cards-artifacts.md). |
| Feature-owned modules | `web-ui/src/features/{chat,connectors,usage}/` | Move changes with the owning feature; avoid growing monolithic page modules. |
| Styles and themes | `web-ui/src/styles/`, especially `themes.css`, `base.css`, `pages.css` | Desktop entry CSS imports shared tokens and page styling. |
| Public output | `generated/public-web-ui/` | Build product, not source, and **not tracked in git** (gitignored since 2026-11-11). Built by `npm run sync:web-ui`, `npm run build` (`build:web` now syncs), npm install (postinstall builds it when missing) and the release `prepare:public:desktop`. CI builds it right after install. `scripts/check-public-web-ui-sync.js` enforces sync. PRs never commit it. |

## How it works

### Bootstrap and page ownership
`web-ui/index.html` defines the entry DOM and loads the desktop module. Bootstrap code in `app.js` establishes shared app state, appearance, shell/sidebar behavior, event handlers, and mode routing. Page modules expose functions consumed by the app/bootstrap rather than owning an independent router. Read the active page module and its page stylesheet before moving code: template IDs, shell state, and dynamic imports are often part of the contract.

The major page responsibilities are in the Map. In particular, chat includes cross-cutting runtime surfaces (streaming, approvals, voice, and artifacts); tasks and teams have their own task/team lifecycle APIs and websocket event handling. Keep long-lived task/team state in the matching page or shared runtime instead of duplicating it in Chat.

Shared browser modules cover API calls, websocket subscription, state, formatting/markdown, keyboard shortcuts, command palette and performance. `web-ui/src/components/` holds reusable visual components, while `features/` holds feature-owned groups. Check for an existing owner before adding a module.

### Desktop chat tabs and staged images

- `themes.css` lets the rounded desktop shell clip the first tab itself. `multi-chat-workspace.css` extends that tab's background, click target and active underline to the rounded shell's left edge without a left divider. The label keeps its inner padding. Closing the sidebar preserves the same 14px corner, flush tab and click target as the expanded sidebar.
- `ChatPage.js` → `renderChatFilePills()` keeps long image names compact in the main desktop composer; hover for the full filename. Click the image chip or activate it from the keyboard to open `openImgPreview()` without sending or uploading the draft. Escape, the close button, or a click outside the image dismisses it; the separate remove button still removes just that file. Mobile has its own composer and tab layout.

### Chat and tool activity
`ChatPage.js` receives gateway stream events, reconciles the active session, and renders messages plus process/tool activity. `tool-activity.js` converts activity records into a compact summary and expandable detail. It supports stateful disclosure, per-tool icons/status, readable tool details, and file-diff presentation. Do not collapse distinct running/completed/error/approval states into one generic spinner, or discard activity when switching between an active chat and persisted history. Recent desktop fixes make stream traces survive returning to a running chat and focus changes; consult the generated changelog before changing reconnect logic.

On a cold reopen, desktop catch-up and focus replay reconcile the active runtime’s ordered public checkpoint with its retained stream frames (`checkpoint-timeline.js` → `restoreCheckpointTimeline`). The checkpoint supplies earlier tool phases and narration boundaries, while matching live rows keep their full details. A locally owned SSE turn stays authoritative.

In the desktop message navigator (`ChatPage.js` → `bindMessageNavigatorWave`), the widest stripe under the pointer or keyboard focus is also the brightest. Its neighbors share the glow without moving the chat. Leaving the rail restores the scroll-position highlight. On the desktop welcome screen, `new-chat-glance.css` sizes the running row to its actual provider stack; the mobile card keeps its smaller marks.

### Compact desktop chat rows
`renderChatSessionCard` keeps the full title; overflowing text fades before the trailing controls. A Git-backed chat shows its branch beside the time, or beside the options and pin on hover/focus. Hover or focus the branch for its name. `/api/coding/session-metadata` prefers the explicit project, Canvas root or session workspace; for a default-workspace chat it can use one unambiguous repo in the latest recorded editing turn. For projects hosted on another computer, desktop and mobile read the branch there only with existing chat access. An offline host or missing access gives no icon, never a local fallback or approval prompt. Non-Git or ambiguous chats have no icon. This is the current checkout branch, not a historical branch attribution.

### Desktop sidebar Priority Mode
The bell switches the contents of `.sidebar-scroll` from the normal Pinned, Projects and Sessions sections to the inline Priority list. The compact desktop rail keeps New Chat directly below the logo. Search, Bot mode, Priority, the in-rail sidebar toggle, Proposals and More appear only when expanded. Reopen with the logo or the title-bar toggle (`web-ui/src/styles/surfaces-polish.css`, `#sidebar.collapsed`). Priority rows show the provider logo, model, status, project and branch; they do not show a per-chat message count (`renderPriorityChatSessionCard` in `web-ui/src/legacy-desktop-bootstrap.js`, guarded by `scripts/test-priority-row-metadata.mjs`).

### Visual language and themes
`themes.css` defines the built-in skins, theme identity and CSS variables. P1 black + gold is the default brand; its legacy ID is `light`. Presets share the dark P1 shell and can adjust colors within that system. Brand surfaces that intentionally ignore theme selection must still follow current brand guidance; do not revive orange/ember by copying old screenshots or CSS. Prefer theme tokens over hardcoded surfaces/colors. Mobile adapts shared theme selections with mobile-specific tokens; see [18](18-mobile-app.md).

### Build and public mirror
There are two important build products:

1. Source authoring lives under `web-ui/`.
2. `scripts/prepare-public-build.js --web-only` prepares the generated public mirror under `generated/public-web-ui/` (including static assets and entries). `check-public-web-ui-sync.js` checks source and generated copies; `check-web-ui-names.mjs` checks module/global contracts.

`npm run sync:web-ui` first builds the thinking orb, prepares the public web output, then runs `npm run check:web-ui`. `npm run build:web` is validation (`check:web-ui`); it is not the source-edit sync step. `npm run build:web-production` generates the hashed production module/chunk output. For full public desktop packaging, see [24 Release, packaging, update](24-release-packaging-update.md).

### Picking up a new web UI, and reload keys (fix/desktop-ui-refresh, Dec 1 2026)
The desktop app used to keep running the old UI after a pull + gateway restart until it was closed and reopened. Two reasons: Electron runs with `Menu.setApplicationMenu(null)`, which also removes Chromium's Reload accelerators (Ctrl+R/F5 did nothing), and index.html never registers the service worker under Electron, so the mobile update path (new worker digest -> `controllerchange` -> reload) does not exist there. The gateway's restart notice (ws `dev_reload_requested`) only rides on a startup notification, and `boot.ts` skips that for plain restarts and mid-turn restarts, so it is not a reliable signal.

- **Build watch.** `web-ui/src/features/shell/desktop-ui-refresh.js`, installed by `desktop-entry.js` for every desktop (non-mobile, non-creative-render) page. It snapshots `GET /api/web-ui/build` at boot. That route returns the same id the service worker carries (`src/gateway/core/web-ui-build-id.ts`): a size+mtime digest of web-ui sources for a source checkout, or the stamped ASSET_BUILD_ID for a production build. It reads the id again on socket reconnect (forced: a reconnect usually means a restart), on focus/visibility/online (throttled to 15s) and every 2 minutes, which also catches UI-only deploys with no restart. A changed id must hold across a second read 4s later before it reloads, because a pull or sync rewrites files for a while. The reload goes through `requestAppReload` (it still waits for an idle composer and finished dictation), and there is at most one build reload per minute per tab (`pm_webui_build_reload` in sessionStorage).
- **Service-worker pages** (desktop in a browser): the reload's `prepare` is `prepareServiceWorkerReload()` (app-reload-coordinator.js, shared with ws.js's mobile restart path). It activates a waiting worker, checks for a newer one and drops `prometheus-*` caches, because `/src` modules are stale-while-revalidate in the worker. It is a no-op in Electron.
- **Reload keys.** Electron main (`electron/reload-shortcuts.js`, `before-input-event` on the main window) handles F5 (reload) and Ctrl+F5 / Ctrl/Cmd+Shift+R (reload ignoring cache), so they work even if the page failed to boot. Plain Ctrl/Cmd+R is handled by the page and skipped inside `.xterm`, so the in-app terminal keeps reverse history search. Keyboard reloads log `[main] Renderer reload from keyboard` in gateway.log.
- **Right-click menu.** Electron ships no context menu. `electron/context-menu.js` (`installContextMenu` on the main window only) builds one from the `context-menu` event: undo/redo, cut/copy/paste/paste as plain text/delete/select all in editable fields, copy + select all for selected page text, spelling suggestions + Add to dictionary, and Open/Copy for http(s) links and images. Link opens go through `openExternalSafely`. Page handlers that call `preventDefault()` on `contextmenu` (chat text-selection popover, `link-router.js` external-link menu, Creative editor) suppress it, so app menus still win. The in-app browser views are deliberately left without it: agent automation sends synthetic right-clicks there and a native popup would cover the page. Test: `electron/context-menu.test.cjs`.
- Electron main changes (this file included) need an app relaunch, not just a gateway restart.
- Test: `scripts/test-desktop-ui-refresh.mjs` and `src/gateway/core/web-ui-build-id.regression.ts`.


### Plugins page
`plugins` → `#plugins-view` opens from **More → Plugins**. `#plugins-view` owns the lightweight catalog shell and search. `web-ui/src/pages/ConnectionsPage.js` is lazy-loaded on first entry, fetches `GET /api/extensions/catalog?kind=connector` plus connection attempts and configured MCP state, and owns the `#connector-view` detail overlay. Managed detail views use the canonical connection-v2 `registeredTools` / `availableTools` / `exposedTools` surface, which is the canonical tool allowlist. See [12](12-connectors-mcp-integrations.md) for the connector contract. `scripts/test-plugins-page-contract.mjs` asserts these phrases.

## Config & knobs
- UI preference persistence is primarily browser storage in `web-ui/src/app.js` and `state.js`; inspect the relevant key rather than assuming server-backed config.
- The active theme is expressed using theme/skin attributes and CSS variables. See `web-ui/src/styles/themes.css` and the live theme helpers in `app.js` for current identifiers and defaults.
- Gateway origin/API auth details are centralized in `web-ui/src/api.js` and `ws.js`; don't bypass wrappers for a page-specific request.
- Build commands: `npm run sync:web-ui`, `npm run check:web-ui`, `npm run build:web-production`, `npm run test:web-ui-architecture`.

## Gotchas / sharp edges
- **Source vs generated:** editing only `generated/public-web-ui/` is lost on the next sync. Edit `web-ui/`, then sync.
- **Dirty generated output:** the live `PromSRC` checkout has unrelated dirty generated UI files. Do not reset, clean, or sync without checking ownership; this documentation task deliberately does not build or change it.
- **“light” means P1:** old IDs and docs are misleading. Validate the rendered tokens and theme implementation before changing a named skin.
- **Shared page runtime:** globals and page exports are compatibility seams. Check the desktop bootstrap and module-global guard before renaming/removing symbols.
- **Tool trace replay:** activity details may arrive incrementally, then be persisted/replayed. Preserve dedupe, status, timestamps, expansion, and final state.
- **Window writes / Windows sharing:** if a legitimate sync reports `EBUSY`, identify and stop the process holding generated output, then retry; do not delete files blindly.
- **Browser-only QA is not enough:** inspect both source parity/checks and real rendered UI when changing layout, keyboard flow, dynamic import, or responsive behavior. For local UI workflow, see [25 Sharp edges](25-sharp-edges.md) and `scripts/test-web-ui-architecture-guardrails.mjs`.

## How to change it safely
1. Read the owning page/feature, shared callers, and stylesheet; search all callers before changing exported/global names.
2. Keep page-specific state and rendering with its owner. Keep shared cross-page APIs in the existing shared modules.
3. Run focused contract tests from `package.json` and the test index in [generated tests](generated/tests.md); for structural UI changes run `npm run test:web-ui-architecture`.
4. In an owned clean build workspace, run `npm run sync:web-ui` and confirm `npm run check:web-ui` passes. Do not build over unknown generated changes.
5. Launch the local UI against a development gateway/browser session and verify page navigation, theme, stream/tool activity, keyboard/scroll behavior, and browser console/network failures that match the change. Test a narrow viewport when shared shell/responsive code is touched.
6. For complex frontend changes read the current local UI verification procedure in the source checkout's `workspace/self/17-local-ui-verification.md`; it is guidance, not source of truth.

## Related
- [18 Mobile app](18-mobile-app.md)
- [19 Onboarding, accounts, auth](19-onboarding-accounts-auth.md)
- [21 Security, approvals, permissions](21-security-approvals-permissions.md)
- [23 Rich output, cards, artifacts](23-rich-output-cards-artifacts.md)
- [24 Release, packaging, update](24-release-packaging-update.md)
- [tools inventory](generated/tools.md) · [routes inventory](generated/routes.md) · [tests inventory](generated/tests.md)
- Source-checkout architecture hints: `workspace/self/WEB_UI_ARCHITECTURE.md`, `WEB_UI_THEMES.md`, `17-local-ui-verification.md` (verify these against source before relying on them).


## Operational boundaries

### Keep data ownership clear
Page modules own page-specific fetching/render state, while the shared `api.js` and `ws.js` wrappers own transport conventions. When a page needs to refresh because of a websocket event, use the page's event subscription and cleanup lifecycle rather than installing another document-global listener on every render. If an API response is consumed in desktop and mobile, keep shared normalization in the shared transport or common model layer; do not make a desktop DOM object the source of truth.

Preferences stored in browser storage are per origin/profile. This matters for local/dev/public hosts: the same account can have different collapsed sidebar, appearance and navigation preferences on each origin. Do not “fix” an apparent missing preference by copying local-storage values across profiles.

### Page change review checklist
- Find the page entry point, its exported functions and app-shell callers.
- Find the page's matching stylesheet under `web-ui/src/styles/` and check load order/import ownership.
- Find REST endpoints in the module and matching gateway routes; use generated route inventory for route names.
- Find websocket event names and check whether reconnect/history hydration uses the same state shape.
- Check for similar mobile feature behavior before changing any cross-client API contract.
- Check keyboard shortcuts, command palette and sidebar links if adding or renaming a top-level page.
- Verify the default P1 skin and at least one alternate skin; inspect focus/disabled/error states.
- If a page exports functions through `window`, search all imports/callers and module-global checks before renaming.

### Local UI verification sequence
1. Confirm the code under test is `web-ui/`, not an old public output copy.
2. Inspect `git status --short` before any command that writes generated files.
3. For source-only static checks run `npm run check:web-ui` and `npm run test:web-ui-architecture`.
4. For generated output in an owned clean tree run `npm run sync:web-ui`; this builds thinking-orb and invokes the public preparation/sync check.
5. Start the local gateway/UI using the project's development procedure; do not assume the browser is serving `web-ui/` directly (the normal runtime uses generated public output).
6. Verify initial load, console errors, failed script/chunk requests, and the page's direct/deep-link navigation.
7. Exercise the changed interaction with mouse and keyboard, and capture one screenshot or equivalent evidence for layout changes.
8. Test narrow width and a high zoom factor when layout/overflow is in scope.
9. Return to a second active chat/page if state retention or websocket subscriptions changed.
10. Recheck generated/source parity and git status; report if any build output remains untracked or modified.

### Triage guide
| Symptom | First checks | Likely owner |
|---|---|---|
| Blank page after a deploy/build | Entry chunk path, generated manifest, console import error | `desktop-entry.js`, production build script, generated web tree |
| Source appears correct but UI unchanged | Was `sync:web-ui` run? Which static root does gateway serve? | `scripts/prepare-public-build.js`, public output |
| Old theme color persists | Skin/theme attribute, storage key, CSS cascade order, cache | `app.js`, `themes.css`, browser storage |
| Page works until navigation | Duplicate event handlers, stale page lifecycle, unremoved subscriptions | Page module and app `setMode()` caller |
| Tool row duplicates after focus return | Stream catch-up ID/dedupe and persisted history merge | `ChatPage.js`, websocket/session runtime |
| Long detail is hard to inspect | Summary/detail split, disclosure persistence and overflow | `tool-activity.js` and component styles |
| Test fails only on module globals | Static global/export contract and script load order | `check-web-ui-module-globals.mjs`, entry HTML |

Use this checklist as a starting point, not a substitute for the current source/test definitions. A local UI build can write to `generated/public-web-ui/`; never run it over another operator's dirty generated tree.


## Page-level orientation

### Chat
- Session timeline is `pages/chat/messages/timeline.js`; server hydration is `pages/chat/session/`; streaming is `pages/chat/stream/`.
- Before changing send/stop behavior, trace compose → request → SSE events → message/session update.
- Before changing thread switching, verify active stream catch-up and persisted history reconciliation.
- Approvals and questions can suspend a turn; keep their visual state separate from ordinary tool progress.
- Canvas/browser/creative right-panel state is not the same as the main chat timeline.
- Workspace media and project-card hydration are covered in [23](23-rich-output-cards-artifacts.md).

### Tasks and teams
- `TasksPage.js` and `TeamsPage.js` are long-lived workflow surfaces, not passive lists.
- Task state transitions can include queued/planning/executing/verifying/completed/failed/needs-approval.
- Preserve status, evidence, task chat and approval affordances during list refreshes.
- Teams have manager, member, run, context and shared-workspace state; a team event may arrive independently of a page refresh.
- When changing event payloads, inspect the backend emitter and frontend consumer together.
- Use the source-changelog entries for the specific team/scheduler PR if updating behavior after a recent refactor.

### Schedule and subagents
- Schedule UI has create/edit/run-now/enable/delete paths; destructive controls should remain explicit.
- Subagent Home chat and Runs/recovery views differ from the main desktop chat and may use shared composer styles.
- Agent identity, model and memory indicators should not be inferred from the current main-chat state.
- A subagent that is paused for manager input has different recovery semantics from a completed or failed run.
- If a panel hosts a shared composer, keep its CSS scoped so it does not leak into the main thread.

### Audit, memory, hub, proposals and projects
- Audit is an event/history surface; Memory is an inspect/edit/search surface. Avoid conflating their APIs.
- Hub may aggregate tool/skill activity, but it does not own the runtime's canonical skill catalog.
- Proposals are pending proposed changes/actions; keep proposal state distinct from completed task evidence.
- Projects and project cards can include generated media and workspace files. Respect asset routing/authorization.
- Check each page's empty, loading, error and stale states; these are materially different from a zero-result success.

## Stylesheet and asset ownership
- `desktop-entry.css` is the import root of the **production** bundle (`scripts/build-web-ui-production.mjs`). The source-served `web-ui/index.html` links every stylesheet one by one and never loads `desktop-entry.css`, so a new desktop stylesheet must be listed in BOTH places. `desktop-browser-layout.css` sat in the bundle only, so its narrow-window rules never ran from source until fix/right-panel-browser-tabs linked it. Inspect the cascade before adding another global rule.
- `base.css` and `components.css` provide shared primitives; `styles/pages/` owns page-specific layout.
- `themes.css` is the source of theme/skin tokens; use semantic tokens rather than copying hex colors into a page.
- A page can be mounted in an overlay, drawer or narrow panel even if its default desktop route is wide.
- Avoid broad selectors for page controls; scope selectors under the page/modal root.
- Prefer existing `components/` before writing a new parallel markup pattern.
- Local fonts and vendor payloads are part of the public build; the sync checker checks expected assets.
- Image or font changes can affect public image/font budgets; consult generated tests and package scripts.

## Performance and lazy loading

The Electron desktop document does not download the mobile QR decoder. Dedicated mobile still loads the local decoder; the legacy mixed-document mobile branch loads it in parallel and the scanner can await it. The optional Cinzel welcome font is requested after window load, so chat can paint and accept typing even while its host is stalled. `scripts/test-startup-critical-path.mjs` checks the source and public documents.
- The production build emits hashed chunks; runtime references are generated, not hand-maintained.
- Dynamic imports should remain behind the interaction/page that needs them.
- Avoid importing a large creative/editor dependency in the desktop shell if it can load on demand.
- Keep live chat updates incremental; avoid rebuilding unrelated page trees per token/event.
- Use keyed lists where identity matters so message/tool activity doesn't lose local expansion state.
- Check both active and unfocused client behavior; websocket fanout may throttle background sessions.
- Don't add sync disk reads, huge DOM serialization, or repeated page-wide scans to event callbacks.
- Use existing performance telemetry and test budgets for structural/performance changes.
- **No `:has()` anchored on a chat ancestor** (body, `.workspace`, `.main-shell-wrap`, `.main-shell`, `#chat-view`) in desktop sheets. Chromium re-checks the anchor on every DOM write beneath it and, when the `:has()` is not the rightmost compound, restyles the anchor's whole subtree, so these restyled the entire app on every streamed token and every sidebar frame. Use the state classes in `features/shell/shell-state.js` instead: `body.right-sources-docked` (`#right-panel.open:not(.canvas-open)`), `body.right-canvas-docked` (`#right-panel.open.canvas-open`), `#chat-view.has-chat-welcome` (`#chat-messages > #chat-welcome`), plus the existing `body.prom-multi-chat-tabs-active`. Call `syncRightPanelDockState()` / `syncChatWelcomeState()` right after the DOM write; a MutationObserver backs up any writer that forgets. `scripts/test-desktop-chat-layout-contract.mjs` fails on a new ancestor `:has()`. Message-scoped `:has()` (subject = the message) is fine.
- **Don't transition inherited properties on big containers.** `#chat-messages` used to fade `scrollbar-color`, which is inherited, so every fade frame restyled the whole transcript. The bar now switches instantly and only on reader intent (wheel, touch, pointer drag, keys); stream-follow and scroll anchoring from a panel slide no longer reveal it.
- Measuring jank: profile a real streamed turn and a sidebar toggle with a Chromium trace (devtools.timeline plus disabled-by-default-devtools.timeline.invalidationTracking shows which selector invalidated what). When automating headless Chromium, force the GPU (`--use-angle=d3d11 --enable-gpu --ignore-gpu-blocklist` on Windows): the default SwiftShader software path inflates frame times about 4x and hides real wins. Prove a selector swap is visual no-op by diffing computed styles of the old and new sheets on the same live DOM in each layout state.
- **Sidebar slide: measure nothing in the click and nothing per frame.** `setSidebarCollapsed` (app.js) gives `animatePanelWidth` a known destination in every state: the rail, the dragged/default width, and the automatic Canvas rail (`CANVAS_AUTO_RAIL_QUERY`, which must match the `@media` around the auto-rail rules in `desktop-browser-layout.css`). Beside a docked Canvas it used to apply, measure and revert, then measure the page views and the immersive center column. That was 44-65 ms of forced style and layout in the click. Reads now happen before the state flips (`_getRightPanelWidth()` → `_syncPageViewPositions({ rightPanelW, centerColumn: false })`), and onSettle runs the center-column check. Followers that measure on resize (ResizeObserver → rAF) wait for the settled layout with `isAnyPanelInMotion()` / `whenPanelMotionIdle()` from `features/shell/panel-motion.js`; the composer clearance sync does. Never declare an inherited custom property on a shell container from sidebar state (e.g. `.sidebar:not(.collapsed) ~ .workspace .main-shell-wrap { --x: … }`): it restyles the whole transcript at every toggle. Declare it on its consumer (`--prom-multi-chat-flush-start` lives on `.prom-multi-chat-tabs`). The layout contract test enforces all of this.
- **Native browser bounds.** Only a scroll of the page or of an ancestor of the browser stage syncs the WebContentsView bounds, and unchanged bounds dedupe by key. Each `native-browser:set-bounds` call re-presents every tab view in the main process (`setBackgroundThrottling` plus parking per view) and broadcasts state back to the renderer, so the old capture-phase listener, which forced a sync on every scroll, cost a main-process round trip per frame while a reply streamed (stream-follow scrolls the chat).


### Pending PR: feat/model-family-picker-terra61
Pending desktop chat picker work uses shared `web-ui/src/model-family-grouping.js` for provider → family → model navigation, paired with mobile; Terra metadata and exact `gpt-6.1-terra` fallback entries cover stale catalogs without redesigning Settings/agent pickers. This is pending PR work, not live/on-device verified.

### Main-chat summary assembly
Desktop SSE and replay use source reasoning_summary, visibility summary, exact delta append and complete snapshot replace. Tool/commentary boundaries freeze earlier summaries; agent_progress retains its separate heuristic. Collapse classification is coordinated with #780 before shipping.

### Pending Tasks readable details (fix/tasks-readable-details, Nov8)
`features/tasks/task-detail-render.js` is shared by desktop TasksPage and mobile Tasks. Tool activity uses native details/summary with tool name and timestamp; arguments/results are hidden initially and use escaped pretty JSON or existing sanitized Markdown. Evidence renders actual content/value as Markdown, not raw object JSON. Open disclosures survive polling replacement. Existing compact activity retention/truncation is unchanged. No glass/navigation redesign. Not merged/live.

Expanded desktop Sources keeps its place on the right and the chat column moves left to make room; selecting a changed file opens its diff in the docked File Canvas. Overview, file rows, lineage, and timeline markup live in `web-ui/src/components/desktop-sources-renderers.js`; ChatPage owns session state and navigation.

### Sources repo linking and Timeline layout (fix/sources-git-linking, Nov 28)
- **Where the repo comes from.** Branch, Git tab and PR rows come from `/api/coding/context` (`src/gateway/coding/workspace-context.ts`), which discovers repositories from the paths in each assistant message's `fileChanges`. Those are written at the end of a turn by `collectTurnFileChanges`. There are two implementations:
- **Chat responsiveness:** `getCodingWorkspaceContextAsync` collects thread roots once and reads repository snapshots asynchronously through the shared Git subprocess limiter. It uses the returned status for both the repository and files; never rebuild from synchronous cache lookups after awaiting Git. A concurrent invalidation can turn that into a gateway-wide stall.
  - the async one in `src/gateway/routes/chat.router.ts`, which runs live chat turns (injected into handle-chat/interactive-turn);
  - the sync one in `src/gateway/file-change-summary.ts`, which runs runtime recovery.
  Both share the commit-baseline helpers in `file-change-summary.ts` (`measureTurnCommitChangeAsync`, `snapshotLineDelta`). Tests: `src/gateway/routes/chat-turn-file-changes.regression.ts` and `src/gateway/file-change-summary.regression.ts`.
- **Non-git edits with a turn snapshot** (e.g. workspace `self/` docs) count lines against the snapshot (`snapshotLineDelta`). Before this, the live collector read them as +0/-0 and dropped them.
- **Committed work counts.** The collector takes `{ sinceMs }` (turn start, passed by handle-chat, interactive-turn and runtime recovery). For a file committed during the turn, it diffs the parent of the turn's first commit to that file against the working tree (`baselineKind: 'git-commit'`, `baselineId` = that revision). Staged-only edits use `git-index`. Gitignored files the turn wrote (`.pr/`) count as added. Before this, a PR turn that committed and pushed recorded nothing, so the panel said "Not linked".
- **Inner tool names.** `workspace_edit` runs as inner tools. `apply_workspace_patchset` (patchset), `append_file`, `copy_directory` and `move_directory` are mutation tools.
- **Older threads.** Thread-scope coding context also discovers repos from each assistant message's saved `processEntries` (`threadRepoPathsFromProcessEntries`, cached per history length). This covers threads recorded before the fix. It is used for repository discovery only and never adds file rows.
- **Turn diffs.** The `turn` diff view for a `git-commit` file always shows the frozen end-of-turn `diffPreview` (capped at 12k). It never rebuilds against the current working tree, which would attribute later edits to the turn.
- **Snapshot deltas** are order-sensitive (shared head/tail trimmed, then an LCS of the middle, falling back to a multiset count above 2M cells) and size-checked (1 MB) before reading. A byte change with no line delta (e.g. final newline only) still records the file.
- **Timeline.** Run details render as Assignment/Outcome blocks (`runDetail`, light markdown, `white-space:pre-line`, Outcome clamped to 16 lines). The summary's 2-line assignment clamp keeps `overflow:hidden` and hides while expanded; it used to spill over the details. The floating panel's max height is `min(880px, 100% - 70px)`. Test: `node scripts/test-desktop-sources-timeline.mjs`.

### Right panel tabs, browser pages and narrow layout (fix/right-panel-browser-tabs, Dec 1; pending PR, not live)
- **One tab row.** Each in-app (Electron native) browser page is its own tab in the right panel strip (`features/right-panel/right-panel-tabs.js`, tab kind `page`, rendered where the `browser` entry sits). ChatPage passes `deps.browserTabs()` from `getBrowserCanvasState().nativeTabs`; `renderNativeBrowserTabs()` now only calls `rightPanelTabs.api.syncBrowserTabs()`, which redraws the strip when the page list's signature changes. Stream/remote providers keep the single "Browser" tab. There is no `#browser-canvas-native-tabs` row any more.
- **Opening pages.** The New tab launcher opens a typed URL as a new browser tab when the browser already has pages. Its Browser card adds a blank tab only while the browser is showing; after the browser was closed it brings the existing pages back. Closing the last page hides the browser like the old Browser tab (the session keeps its page).
- **Closing the last tab closes the right panel** (`closePanel` → `toggleRightPanel`/`toggleCanvas(false)`); reopening shows the launcher. Closing the Image/Video tab exits creative mode the same way.
- **Context bar.** Design lives in the preview toolbar before Fit (file tabs in Preview). Teach lives in the browser toolbar after the address field. The creative "… active" pill and Exit button are gone (close the tab instead). The bar (`.rp-ctxbar`) is hidden for browser/creative tabs and for file tabs with nothing in it (e.g. images), via `:has()` rules in `right-panel-tabs.css`. Image/Video hide the workspace tree (`[data-rp-kind="creative"] #canvas-workspace-sidebar`).
- **Narrow layout.** `desktop-browser-layout.css` (now linked in index.html): chat keeps ≥340px beside a docked Canvas/browser, the panel overlays below a 700px workspace, and at ≤620px of chat the composer uses the column width with a 5-area grid (`attach hint model voice send`). The old 4-area template dropped `hint`, so the grid grew implicit columns and pushed Send out of the card. These rules also hit the connected-agents composer (`.ea-minimal-composer`, a flex row built by `chat/external-agent-composer.js` that moves the attachments, mic and Send into `.agent-toggle`). Never give `.chat-model-switcher-wrap` `width: 100%` there. In that flex row it meant the whole footer and, with `flex: 0 0 auto` from components.css, pushed the mic and Send/Stop out of the card when the in-app browser was docked (fix/narrow-composer-send). The wrap is now `flex: 0 1 auto; min-width: 0` so the model name ellipsizes; attachments, mic and Send are `flex: none`; the agent picker (`.ea-switcher`) takes the hidden `hint` slot. Regression: `scripts/test-desktop-narrow-composer-row.mjs` (both composers, with/without the agent picker, real `desktop-entry.css` cascade).
- **Docked panel width.** The open Canvas/browser panel's size is the inline `width` that `setRightPanelWidth` (ChatPage, default `CANVAS_PANEL_MIN_WIDTH` 980px) and the `#rp-resize` drag handler (desktop-entry.js) write. `desktop-browser-layout.css` must keep `flex: 0 1 auto` on `.right-panel.open.canvas-open`: it used `flex: 0 1 var(--right-w)`, and a 380px flex-basis outranks the inline width, so once index.html linked the sheet the panel stuck near 380px and dragging did nothing (fix/right-panel-dock-width). Shrink stays on, so `max-width: calc(100% - 340px)` still protects the chat column. Regression: `scripts/test-desktop-right-panel-width.mjs` (real `desktop-entry.css` cascade in Playwright).
- **Composer, search and diff polish (Dec 2026).** The attach button is a bare paperclip in the send button's accent with no panel behind it. It uses `--t-accent`, or `--theme-palette-gold` on the blue/purple skins, and on hover shows only a 14% accent tint. The rule is the final block in `surfaces-polish.css`. It adds a never-matching `#pm-attach-pin#pm-attach-pin` arm, which raises its specificity above the `#chat-view … !important` shadow rules in themes.css. The inline sidebar search has no box-shadow. The collapsed-rail flyout keeps the menu shadow. `.file-changes-card` (the end-of-turn diff) fills the message width instead of stopping at 640px. Regression: `scripts/test-desktop-composer-polish.mjs` (real `desktop-entry.css` cascade, default/p1/blue/palette skins).
- **Sidebar headings + theme toggle (Dec 2026).** Pinned Chats, Projects and Sessions headings share one font (Georgia 9px/700, 2px tracking) on every skin. Pinned/Projects are `<button class="sidebar-section-toggle">`; the palette rule in `themes.css` (`:is(.sidebar, ..., #chat-view, ...) :is(button, ...) { font-family: inherit }`) carries id specificity from `#chat-view` inside `:is()`, so it now skips `.sidebar-section-toggle`. Watch for this pattern: an id inside `:is()` raises the whole selector's specificity. The topbar `#theme-toggle` joins `#windowSidebarToggle`/`#drawerToggle` in the neutral rule in `onboarding.css` (transparent, `--line-strong` border, same hover). Test: `scripts/test-sidebar-headings-mobile-rhythm.mjs`.
- **Project and computer of a new chat.** The caption under an empty chat's composer holds two pickers that share one popover: the project and the computer (`new-chat-context.js`, `#chat-new-context-trigger` and `#chat-new-computer-trigger`). A project says itself where it lives, so choosing one shows its computer, and choosing another computer lets go of a project that is not there. Other agents (Codex, Claude Code) work only on this computer: choosing one goes back to it, and choosing another computer goes back to Prometheus. The chat is made there with `POST /api/sessions {computer}` right before the first message.
- **Desktop rhythm tokens (Dec 2026, from a design critique).** `web-ui/src/styles/desktop-rhythm.css` loads LAST (end of `desktop-entry.css` and the last `<link>` in `index.html`) and defines `--pm-space-1..5` (4px grid), `--pm-radius-item` (8px rows), `--pm-radius-surface` (22px: composer and glance card), `--pm-radius-shell`, `--pm-control-size` and `--pm-row-height` (32px). It pins: the new-chat landing (`#chat-welcome .pm-glance`) to `--chat-column-width`, so the P1 mark, status card, usage line, composer and the `Chat ▾ · This PC` caption share the composer's left edge; an even 6px caption rhythm (14px icons); attach/mic/send as same-size 32px circles; sidebar New chat + nav rows at one 32px height with 8px/2px rhythm and a scrollbar that only shows on hover; and, on gray/palette skins, `.center-col` painted with `--sidebar-bg` so the shell's rounded top-left corner reveals the sidebar color instead of a lighter body square. The glance "needs you" row says what is waiting via `needsYouDetail()` in `chat/new-chat-glance.js` (shared with mobile). Put new desktop spacing/radius fixes here as tokens rather than another per-theme override. Regression: `scripts/test-desktop-rhythm.mjs`.

- **Narrow chat messages.** Canvas at its maximum width always leaves 400px of chat (`CANVAS_CHAT_COLUMN_MIN_WIDTH` in ChatPage.js), so it lands in the ≤620px range. A second `@container desktop-chat (max-width: 620px)` block at the end of `desktop-browser-layout.css` gives messages the composer's track (`--chat-column-width: calc(100cqw - 24px)`, surface gutter 0), so text sits on the composer's edges. The message navigator moves into the 12px gutter: `left: 2px`, 12px hit targets, and a 6px stripe via `--chat-nav-mark-w`. The hover wave and preview card are unchanged.
- **Split view layout (Dec 2026).** Side-by-side chats (chat tabs, side chats, background-agent panes) share one column contract defined in the final split block of `components.css`. `body.side-chat-split-active #chat-view` sets `--split-pane-gutter: clamp(44px, 4cqw, 64px)` and `--split-column-width: min(720px, 50cqw - 2 x gutter)`. Each pane is exactly 50cqw of #chat-view (the container), so transcript `.msg-shell` rows, the left composer (positioned in #chat-view at `left: 25%`) and the right composer (positioned in its pane) all resolve the same width. Before this, the left composer used the single-chat tokens (860px) and the transcripts used hardcoded 760/680px caps. The pane scrollers drop their inline padding and use `scrollbar-gutter: stable both-edges`, which keeps the column on the composer's axis. `renderChatMessageNavigator` mounts one rail per pane (`nav[data-chat-pane=main|side]` in #chat-view, at `left: 12px` and `calc(50% + 12px)`). Each rail has its own scroller, history and timeline key; a `WeakMap` maps each scroller to its rail for the active-marker update. Previously the split returned early with no rail. Secondary composers (`.canonical-secondary-desktop-composer`, themes.css) mirror the main composer: a 28px input floor (not 44px), a leading empty grid row that matches the main composer's `#desktop-composer-shelf` track (which adds one 6px row gap even when empty), a `minmax(32px, auto)` attach column, and a one-line ellipsized `.chat-model-name`. Without these the right composer drifted 3-6px off the left one. When the main composer is the connected-agent layout (`.ea-minimal-composer`, a flex column with 8px/16px padding and 3px gaps), the clone copies that class and themes.css mirrors its padding under `#chat-view`. The clone's border and background come from the main's external-agents.css rule (which also matches the clone), so light skins get the same 1px border; the main's box-shadow rules also match the clone. The empty shelf track is carried by the clone's 11px top padding (with the border it still lands at 150px/top 732). The clone's `#connect-model-composer-cta` gets `.canonical-secondary-connect-model-cta` in canonical-desktop-composer.js and spans `1 / -1` like the main one. Equal heights and tops (93px, or 148/180px with the notice) at 1600 and 960 were measured in the Dec 8 2026 preview. Regression: `scripts/test-desktop-chat-layout-contract.mjs` (split section). `utils.js` `patchMorphChildren`: an anchored pass that stops part-way must fall back to the parent's live children. The stale snapshot threw `NotFoundError` in `replaceChild` when opening a split from a chat with images.
- **Rail width.** `--sidebar-rail-w: 48px` (base.css) sizes the collapsed rail (surfaces-polish.css: 36px buttons, 34px logo), the automatic Canvas rail on windows ≤1400px (desktop-browser-layout.css, which mirrors the collapsed header: logo only, header actions and the "New chat" label hidden), page-view offsets, and flyouts (rail + 10px). `SIDEBAR_RAIL_W` in app.js must match it. `scripts/test-desktop-chat-layout-contract.mjs` enforces both.
- **Sources shift.** In `desktop-sources-dock.css`, an open dock (workspace ≥660px) pads `#chat-view` by dock width + 40px (`#chat-view#chat-view` outranks the welcome page's `!important` padding). The absolutely centered conversation composer is offset by half that space.
- **One Sources surface.** There is no minimized card. New sources or file edits (`announceSourcePanel`) and resting the pointer on the right window edge both open the main panel, which moves the chat over. Closing the panel stops automatic opens for that chat until the user opens it again (`autoOpenDismissed`, in memory). It never opens itself on mobile or in a workspace under 660px, where the panel overlays.
- **Sources stability.** `renderSourcePanel` skips the body `innerHTML` write when the markup is unchanged; background-agent ticks used to rebuild it several times a second. Lineage merges the live stream lanes (`ensureBackgroundSpawnDockMap`) with the stored list, and maps the gateway's `in_progress` state to running. `/api/background` cannot see agents that run in the runtime worker (see ISSUES.md), so the live lane is the reliable source while a run streams.
- **Steer duplicate.** `mergeServerAndLocalHistory` and `reconcileChatHistoryAfterMerge` match user rows by identity before the timestamp-bucket key (`features/chat/core/chat-user-row-identity.js`, mirroring the gateway's `historyMessageMergeKey`: a Realtime Voice exchange id first, since several exchanges can share one request id; then a steer's `chat-steer:` messageId; then the turn's `clientRequestId`). The dropped copy's missing fields (ids, channel, origin, workflow, attachments) are copied onto the kept row (`fillMissingRowFields`). Merged history syncs back to the gateway's saved session, so a wrong identity match is permanent data loss; keep the voice case first. The local copy is stamped after uploads and the gateway copy on receipt, so the original user message of a steered turn could be appended again below the steers.
- **Live user row pinned at the top.** The `user_message` stream event used to push a user row without its `clientRequestId`; when it arrived before history hydration (reload or web UI sync mid-turn) it was row 0, and the merge kept local order, so the message sat above every earlier turn and looked deleted during long turns. The handler now keeps the request id (not for steers, whose stored rows carry their own identity) and merges into an existing row with the same identity; `mergeServerAndLocalHistory` then orders gateway-held rows by the gateway's index (`orderMergedHistoryByServer`), keeping each local-only row (streaming placeholder, unsynced steer) right after the row it followed. Test: `scripts/test-chat-steer-history-merge.mjs`.
- Tests: `scripts/test-desktop-sources-dock.mjs` (shift, no rebuild, `in_progress`, live lane) and `scripts/test-chat-steer-history-merge.mjs`. On origin/main 2955b8a76 the dock test already failed three stale assertions: busy height ≤521 (dock max is now `min(880px, 100% - 70px)`), laptop height ≤443, and the remote run's "Outcome" detail.

### Tasks header indicators
Task categories show no numeric totals. A nonempty In Progress category shows a green dot in parentheses; Needs You and Paused show red. All other categories and empty categories have plain labels. Counts used inside cards or for paging are unchanged.

Sidebar session lists expose a `needsYou` boolean for outstanding chat questions and approvals, ahead of Working and Unread. No interaction payload is added to the list. Active team and subagent cards have a glowing outline, static when reduced motion is requested.

The desktop Sources dock and mobile chat Sources popover share `components/source-panel-data.js`, `components/desktop-sources-renderers.js`, and `components/source-git-workspace.js`. Keep grouping, counts, file attribution and Git operations there; layout, navigation and the authenticated request transport are host-specific.

### Desktop context popover
`ChatPage.js` → `renderChatContextWindow` owns the desktop ring, bar and headline. All three use the same session's `/context-window` snapshot: the latest provider input count when available, otherwise the gateway's model-call estimate. Transcript pressure and tool result sizes are not model input. Tool events request a refresh; a failed request keeps the same session's last snapshot, not another chat's reading. Plan limits are prewarmed and filtered for the active route.
