# 18 — Mobile app

### Composer plugin references and permissions
Desktop and mobile chat recognize `/connector-id` (and `/mcp-serverid` for tools exposed through MCP). The authenticated catalog lists only groups with callable tools. The reference makes matching tool names available to the current turn via the existing tool bridge, without executing an action or changing approval policy. The shield immediately right of Attachments opens the permissions popover and matches the saved mode: gray outline for Default, solid Send-accent shield for Lite. The shield button and glyph follow the adjacent paperclip’s dimensions, including when the mobile composer expands. In the desktop footer layout, the shield sits immediately right of the visible `+`, outside its attachment menu; switching back restores it beside the paperclip. Both menu rows use the same icons. The selector edits the installation-wide Security setting, not a per-chat override. Advanced opens Security directly.

### Pending Tasks readable details (fix/tasks-readable-details, Nov8)
Mobile Tasks shares `features/tasks/task-detail-render.js` with desktop: minimal tool-name disclosures and sanitized Markdown evidence/run notes. `renderTasksPage` awaits the existing Markdown-vendor hook on cold direct navigation. Native tool-open state survives polling; existing request-card preservation and glass shell remain unchanged. Not merged/live.



## Tasks planned-chat tracking and original interactions (pending feat/planned-chat-tasks)
Mobile Tasks uses shared planned_chat projections and history. Needs You embeds original _renderMobileQuestionCard and _renderMobileApprovalCard via prepareMobileTaskInteractions, loaded only when Needs You contains an interaction, with source-chat fallback on renderer-load failure. Questions use the shared controller and original source session; approvals keep their original handlers/endpoints. Refresh preserves matching request DOM nodes/drafts; manual refresh no longer clears forms to a skeleton. Cards fit narrow widths. Not deployed yet.
The Tasks-only interaction host lives in features/tasks/mobile-interactions.js and is dynamically imported by prepareMobileTaskInteractions; chat's normal lazy bundle does not absorb the Tasks wiring. The adapter injects original controller/render/approval helpers, rather than copying controls or response authority.



> **Last verified:** 2026-10-07 against PromSRC `a48712ccc` · **Owner area:** `web-ui/src/mobile/`, `web-ui/mobile.html`, `src/gateway/pairing/`
> **Read this when:** Changing Prometheus Mobile, its PWA entry, pairing, mobile route chunks, chat recovery, or phone-specific styling. Desktop specifics are in [17 Desktop web UI](17-desktop-web-ui.md).

## TL;DR
- Mobile is a first-class web/PWA surface, not an Electron view; `web-ui/mobile.html` loads `/src/mobile/mobile-entry.js`.
- Mobile source is `web-ui/src/mobile/`. The parallel `mobile-v2` client was retired (legacy cleanup PR-4): `/mobile-v2` redirects to `/mobile`, and `web-ui/service-worker-v2.js` is a one-release stub that clears V2 caches and unregisters itself.
- Routes are loaded by owner chunk from `mobile-router.js`; secondary screens are lazy-loaded to keep the initial mobile chat path lean.
- `manifest.webmanifest`, the mobile service worker, and `/mobile/*` gateway document routing are part of the install/offline contract.
- Pairing is a security handshake with a desktop approval step; a QR/deep link alone is not the trust grant. Backend state/auth lives in `src/gateway/pairing/` and pairing routes.
- Raul's phone is **not on the tailnet**. Its live access is via the public Tailscale Funnel URL `https://desktop-sc61io5.tailca7310.ts.net`; do not tell him to use a private tailnet IP/name.
- Mobile chat has explicit restart/stream recovery and merges restored trace state. A reconnect must not create duplicate tool streams or revive a finished assistant response.
- Mobile question/approval cards need their own visible, tappable controls and must preserve gateway-owned pending state; question cards are not the same thing as final-action approvals.
- The liquid-glass hamburger treatment is settled/accepted product styling; `mobile-hamburger-liquid-glass.js` and its CSS are live source, not dead CSS.
- Test narrow touch/keyboard/browser behavior and the generated public mirror; don't assume a desktop pass covers iOS/PWA behavior.

### Zoom in the mobile chat gallery
The chat gallery and File Canvas image tabs share `cards/gallery-touch.js`. Spread two fingers (including across a photo edge) to enlarge the actual image up to 5×, or double-tap to toggle fit/2.5×. Drag to pan. Pinching back to fit restores gallery swiping; changing slides/tabs resets zoom. Save sits centered 10 CSS pixels below the fitted photo and stays reachable when enlarged. File Canvas retains its own original Save action; non-image tabs keep their toolbar button. The phone gallery’s Close button sits 24 CSS pixels lower than the desktop-style corner position, clears the top safe area, and stays put while zooming. Desktop gallery controls are unchanged.

In main mobile chat, the final reply owns the file diff/Restore card. Mid-turn deliveries, the activity above a delivery, and the frozen activity before a steer never display it. File details remain available on the continuing answer.

Mobile `.md` and `.markdown` file tabs load the Markdown libraries on demand. The sandboxed preview wraps each table in its own sideways-scroll region: words and PR numbers stay intact, while the surrounding paragraphs fit the phone.

## Map
| Concern | Where (file → symbol) | Notes |
|---|---|---|
| Mobile document | `web-ui/mobile.html` → mobile boot repair; `web-ui/manifest.webmanifest` | Manifest link and initial repair UI. |
| Mobile entry | `web-ui/src/mobile/mobile-entry.js` | Adds mobile document classes, starts router and lazy markdown libraries. |
| Router and chunks | `web-ui/src/mobile/mobile-router.js` → `MOBILE_ROUTE_OWNER_LOADERS` | Pair, gateways, chat/voice, schedule, teams, tasks, settings, hub/more, proposals, creative, subagents. |
| Shell/navigation | `web-ui/src/mobile/mobile-shell.js` | Main shell, drawer and navigation semantics. |
| API/WebSocket | `web-ui/src/mobile/mobile-api.js`, `web-ui/src/ws.js`, `web-ui/src/api.js` | Paired token handling is shared with API/WS wrappers. |
| Session gateway catalog | `web-ui/src/mobile/mobile-gateway-catalog.js` | Gateway and target namespacing; paired or remote gateway selection. |
| Chat page/render | `web-ui/src/mobile/chat/` (by feature), `mobile-chat-page-runtime.js`, `mobile-chat-renderer-runtime.js`, `mobile-chat-message-renderer.js` | `mobile-pages.js` is the route entry only. Folder map: `web-ui/src/features/chat/OWNERSHIP.md`. Chat files import what they use; the voice runtimes still take a context object. |
| Recovery | `web-ui/src/mobile/mobile-chat-recovery-state.js`, `mobile-restart-continuity.js`, `mobile-background-trace-merge.js` | Reconcile live streams after restarts/reconnects. |
| Pairing UI | `web-ui/src/mobile/mobile-pairing-page.js` | QR/manual challenge and claim flow. |
| Pairing persistence/auth | `src/gateway/pairing/pairing-store.ts`, `pairing-admin-auth.ts`; `src/gateway/routes/pairing.router.ts` | Persistent paired-device store, challenge claims, desktop authority. |
| PWA/cache | `web-ui/src/mobile/mobile-pwa.js`, `web-ui/manifest.webmanifest`, `web-ui/service-worker.js` | Check generated mirror/cache behavior after web changes. |
| Liquid glass | `web-ui/src/mobile/mobile-hamburger-liquid-glass.js`, `web-ui/src/styles/mobile-hamburger-liquid-glass.css`, `web-ui/src/vendor/liquid-glass.js` | Intentional, accepted canvas/compositor treatment. |
| Public mirror | `generated/public-web-ui/mobile.html` and generated assets | Built output; regenerate via `npm run sync:web-ui` in a safe tree. |

## How it works

### Document, route and chunks
Gateway/browser navigation can select `mobile.html` for `/mobile/*`, pairing queries and legacy PWA entry URLs. `mobile-entry.js` applies the mobile boot classes and starts `mobile-router.js`. The router activates only for mobile path/hash forms, so merely loading the shared bootstrap must not hijack desktop navigation. Route owners are imported on demand; chat/voice share `mobile-pages.js`, while settings, schedule, proposals, teams, tasks and other sections have their own chunks. Preserve route ownership and deep-link behavior when adding a screen.

Markdown vendor code is deliberately not needed by pairing and secondary routes. The mobile entry exposes a deferred ensure-libraries hook; chat starts it alongside its owner chunk and can rerender when ready. Keep startup costs and route boundaries in mind when changing imports.

### Gateway pairing and reachability
The pairing page requests/uses a challenge; a phone claim is pending until a trusted desktop pairing authority approves it. `pairing-store.ts` persists the device registry, short-lived challenges, and pending claims (documented store name: `paired-devices.json`). The plaintext device token is handed to the phone after approval, then sent by the mobile API/WebSocket wrappers. Pairing authority checks live in `pairing-admin-auth.ts`; don't loosen those checks while debugging a UI failure.

**One entry per computer.** A computer that works for another Prometheus (the Computers page, Settings > Computers) is one computer, also when the phone is paired with it too. `loadGatewayViews` in `mobile-gateway-catalog.js` is the one list for the drawer, the new-chat picker and the Computers page (`#mobile/gateways`, `mobile-computers.js`); `chatTargetOf(view)` says which gateway keeps a new chat and which computer it works on, and `newChatView()` which one is chosen first. Never offer `loadGatewayCatalog()` (raw pairings) as a choice of computers: that would list the same computer twice. Its own Prometheus can still start and continue local chats. The pairing itself stays; nobody needs to forget it. `mobile-pair-computer.js` adds a computer by scanning or typing the code it shows, and is where an owner allows a Prometheus that asks to use this computer.

Tailscale Serve and Funnel serve different audiences. Serve is tailnet-private: it works only for devices signed into that tailnet. Funnel is publicly reachable via HTTPS. Raul's phone is not on the tailnet, and the expected endpoint is `https://desktop-sc61io5.tailca7310.ts.net` (Funnel); a private tailnet hostname/IP is not a valid substitute. A gateway may also expose an alternate HTTPS port for dev, but keep its PWA origin separate from the live installation.

### Chat state recovery
Mobile chat does more than refresh messages: the active turn may have a stream row, tool events, agent/plan UI, and websocket events that need merging. Recovery utilities reconcile restart snapshots and background traces. Preserve a single live trace and do not overwrite a finished reply with a stale in-flight checkpoint. Recent merged changes explicitly fixed a finished-reply wipe, frozen-row duplication, tool-stream recovery and steer continuity; see `generated/changelog.md` for exact merged PRs (#554, #527, #519 and adjacent fixes).

Phone attachment uploads can downscale large images before transfer. The mobile composer, plan/agent docks, and popovers must remain above the soft keyboard. Verify after CSS/keyboard changes on a narrow viewport and, where possible, a real mobile browser.

### Durable main-chat follow-ups
Mobile only says **Queued** after its paired gateway writes a receipt. `mobile-durable-queue.js` keeps the queue UI separate from legacy in-page question/approval continuations. It pins each HTTP operation (including attachment uploads) to the original gateway, refreshes by exact session on entry and reconnect, and preserves the draft if the gateway is incompatible, unreachable, or cannot confirm the write. Receipt retries belong to the original composer draft; editing or discarding that draft does not make a later identical message reuse its receipt. Queue rows support editing, deleting, and moving a pending item into the active turn as a steer.

`src/gateway/routes/chat/mobile-queue.ts` binds writes to paired devices and owns dispatch; `src/gateway/chat/mobile-main-chat-queue.ts` atomically persists bounded FIFO items and receipt IDs. The phone does not drain this queue. It uses the same session lease and main-chat stream as desktop; desktop can watch the resulting work and its Stop pauses pending mobile follow-ups. A failed turn pauses the queue. After an interruption, the gateway reads persisted history to reconcile receipts. If it cannot prove what happened after a claim, it holds the text instead of replaying the turn. Uploaded attachments are stored as confined, hash-checked workspace references, not inline media in the queue file.

**Large uploads.** Files over the shared client's threshold go through `POST /api/canvas/upload-chunk` (`src/gateway/uploads/chunked-upload.ts`): sequential pieces append to `uploads/.partial`, a 409 returns the confirmed byte count to resume from, and leftovers are removed after 24 hours. `<id>.json` beside the part ties the id to one file and records where it ended up, so a retry after a gateway restart returns the same file. Unfinished uploads share an 8 GB budget. `mobile-upload-progress.js` owns progress, Stop and the locally saved unfinished send. A saved send keeps its request id until the gateway accepts it; before resending, the phone checks the chat history for that id, and one open copy of the app owns it at a time (Web Locks, or an IndexedDB claim). In the queue, large files that are not images or text are identified by size and modified time instead of a content hash.


### Question and approval cards
Questions suspend an interactive turn pending a user's choice or text; approval records represent a separate authorization decision. Render the current pending item visibly, submit the exact decision/answer once, and allow the server state to settle before removing it. Questions can be shared across gateway processes; they must not be replayed as if the suspended model turn had already completed. Approval state is enforced by gateway routes, not trusted because a mobile button was tapped. Consult [21 Security](21-security-approvals-permissions.md) before changing any approval semantics. The look and wording are shared with desktop (see "Approval cards" there). On the phone the card takes the message box's place, one at a time, approvals before questions.

### Styling
- **Mobile rhythm (Dec 2026).** `web-ui/src/styles/mobile-rhythm.css` is the LAST chat-route owner in `mobile-style-owners.js` (unlayered, like `new-chat-glance.css`). The new-chat glance (mark, card, quote, opener, usage) and the context rows start on the composer's left edge (`--pm-mobile-chrome-inset`); the glance card uses `--pm-radius-surface` (22px); the resting composer's attach/mic/send are 38px circles (the focused/has-attachments composer keeps its wider attach slot). Test: `scripts/test-sidebar-headings-mobile-rhythm.mjs`.
- **Drawer rhythm (Dec 2026).** The hamburger drawer uses one set of measurements, all in `mobile.css`. The bell and close buttons sit at `top: max(safe-top, 12px) + 3px`, centered on the 46px brand mark. The drawer inset is 18px on both sides. Nav icons, section headings and chat-row text all start 8px inside the content edge. Nav rows and chat rows are 50px with 4px gaps. Groups are 12px apart (`.pm-drawer-sessions` gap 4 + section margin-bottom 8), and each heading is 4px above its rows. The bottom search is the 46px pill that matches the 46px round buttons. `.pm-drawer-bottom-bar::before` fades the list into `var(--pm-bg)` behind the bar, and the scroll keeps 100px of bottom padding so the last chat rests above the fade. Guard: `scripts/test-mobile-drawer-rhythm.mjs`.
Mobile styles are spread across `styles/mobile*.css`, component/page files and mobile owner modules. Shared appearance is adapted into mobile surface tokens. The hamburger uses a dedicated liquid-glass canvas/compositor that overlays its CSS treatment once ready; keep fallback/ready states and pointer/accessibility behavior. The glass CSS is part of the shipped look and is intentionally retained.

## Config & knobs
- PWA install identity and launch URLs: `web-ui/manifest.webmanifest`; verify `start_url`, scope and icon refs together.
- Per-device authorization: token storage uses `pm_device_token` in the shared browser API/WebSocket wrappers; don't log or copy token values into URLs/docs.
- Route activation and route owner imports: `web-ui/src/mobile/mobile-router.js`.
- Pairing store is beneath the gateway's config/state root; use the `getPrometheusLayout()` runtime path rules rather than hardcoding a profile path.
- Mobile user reachability for Raul: public Funnel domain listed in TL;DR, not tailnet-only Serve.

## Gotchas / sharp edges
- **Public Funnel is internet reachable:** pairing/admin authority and gateway auth still matter. Funnel is transport/reachability, not authentication.
- **Install origin is sticky:** switching live/dev host/port creates a different PWA origin and separate local storage. Don't expect a token/install from one origin to transfer automatically.
- **Route chunks are owners:** eager-importing all mobile pages increases startup work and defeats routing boundaries.
- **Boot repair/cache busting:** mobile document contains a repair path for boot failures. Check manifest/service-worker/generated entry together when changing public asset paths.
- **Restart race:** stale checkpoint replay can erase a completed reply, duplicate a live tool stream or show outdated plan state. Test stop/restart and reconnect, not only clean send.
- **Question vs approval:** a user's answer to a question is not implicit approval for a protected action; don't merge or auto-resolve these concepts.
- **Touch and keyboard:** drawers, $/slash menus, composer, sticky docks and viewport resize interact; desktop responsive emulation is only a partial check.
- **Glass fallback:** don't delete the ready-state CSS because its visual effect is compositor-generated. Test both canvas-ready and fallback states.

## How to change it safely
1. Locate route owner and related API/state code before editing; search both `/mobile` URL variants and pairing/deep-link callers.
2. Preserve gateway challenge/claim/approval/token boundaries; never embed device secrets in generated files or logs.
3. Check `generated/tests.md` for pairing decoder, mobile render, recovery and architecture contracts. Relevant current tests are named in `package.json` and generated test inventory; avoid hand-maintaining a test list here.
4. In a clean, owned workspace run focused tests, then `npm run sync:web-ui` and `npm run check:web-ui`.
5. Verify deep link + direct `/mobile/` route, normal mobile chat, paired API/WS auth, route chunk loads, question/approval presentation, recovery, keyboard/drawer interactions, theme and manifest/service worker.
6. Confirm public Funnel origin separately from any private Serve/dev origin. Do not call Raul's phone a tailnet peer.

## Related
- [17 Desktop web UI](17-desktop-web-ui.md) · [19 Onboarding/accounts/auth](19-onboarding-accounts-auth.md)
- [21 Security, approvals, permissions](21-security-approvals-permissions.md) · [23 Rich output/cards/artifacts](23-rich-output-cards-artifacts.md)
- [24 Release, packaging, update](24-release-packaging-update.md) · [tests inventory](generated/tests.md) · [routes inventory](generated/routes.md)
- Source hints (verify before relying): `workspace/self/WEB_UI_MOBILE_ENTRY_ROUTE_OWNERS_2026-08-22.md`, `MOBILE_DESKTOP_REGRESSION_AUDIT_2026-08-23.md`, and `WEB_UI_THEMES.md`.


## Route-owner reference

The router's route owner map is the starting point for feature ownership. Current route keys include:
- `pair` → `mobile-pairing-page.js`.
- `gateways` → `mobile-gateways-page.js`.
- `chat` and `voice` → `mobile-pages.js` (entry); the code is in `web-ui/src/mobile/chat/`.
- `schedule` → `mobile-schedule-pages.js`.
- `teams` → `mobile-teams-pages.js`.
- `tasks` → `mobile-tasks-pages.js`.
- `settings` → `mobile-settings.js`.
- `hub` and `more` → `mobile-hub-pages.js`.
- `proposals` → `mobile-proposals-pages.js`.
- `creative` → `mobile-creative-pages.js`.
- `subagents` → `mobile-subagent-pages.js`.

The router stores owner promises/ready state so revisiting a route can reuse loaded code. Don't duplicate that registry inside a page. When adding a route, verify both pathname/hash activation and browser history behavior; a route that renders on a tap may still fail when opened directly from a QR/deep link.

## Pairing sequence checklist
1. Open the pairing page on the phone at the correct public Funnel origin.
2. Let the phone fetch/create a short-lived challenge or parse an intended pairing URI.
3. Submit the claim with the right challenge and client metadata.
4. Keep the UI pending while the desktop approval authority decides.
5. After approval, securely receive the device token and store it in the intended local origin profile.
6. Confirm authenticated API request and WebSocket connection.
7. Verify revoke/re-pair behavior and expired challenge handling.
8. Never copy a live token into a screenshot, support log, issue, or query string.

If step 5 succeeds but step 6 fails, inspect host/origin and the shared `getDeviceToken()` path before issuing another pairing claim. Duplicate claims can make troubleshooting harder and do not repair a server auth mismatch.

## PWA and service worker checks
- `PM_PWA_VERSION` must be the same in `web-ui/index.html` and `web-ui/src/mobile/mobile-pwa.js` (enforced by `scripts/test-mobile-settings-first-paint.mjs`). A mismatch made the mobile Settings handoff (`/?desktop=1&settings=1&settingsReturn=…`) register a different SW URL. Its `clients.claim()` fired `controllerchange` and reloaded the page: the "freezes then refreshes" first Settings open. The reload is skipped only for an uncontrolled handoff page; every other page keeps the update-recovery reload.
- Handoff first paint: on phones the handoff modal stays hidden until the inline shim has run the dependency-free `settings-mobile-nav.js` (`html.settings-nav-ready`, with a 4 s safety reveal), so the desktop tab strip never flashes. The shim drops an open that is superseded by a close or reopen, and a tab picked during the controller load wins over the captured tab.
- Diagnostics requires no separate mobile implementation: `settings-mobile-nav.js` derives its pages from the shared `#settings-tabstrip`, so the desktop Diagnostics tab/panel and its responsive controls are the phone surface too.

- Verify the manifest resolves from the public origin with the expected content type.
- Confirm install identity (name/short name/icons/theme) matches the current branded UI.
- Test start URL and scope on the live mobile origin, not a desktop dev port by assumption.
- Validate service worker scope and cache version against the entry and route chunk URLs.
- Avoid caching private API responses or pairing challenges in a static asset cache.
- Ensure an update/repair flow can recover from stale hashed chunks and a changed manifest.
- Test first install with no cache and an upgrade with an older cache; both are relevant.
- Check network failure behavior: pairing should explain the issue rather than remain a blank root.
- `mobile.html` has boot repair logic that can force a cache-busted retry; preserve its one-retry guard.
- The static boot loader (`.pm-mobile-startup`: Loading / Refreshing / Repair app cache) must stay `position:relative; z-index:1`. `mobile-shell.css` paints an opaque fixed `body.pm-mobile-active::before` at z-index 0, and a static loader renders under it (a black screen for the whole boot on slow networks). `scripts/test-mobile-boot-loader-visible.mjs` checks real pixels.

## Mobile chat verification cases
- Send a short text turn and wait for a final response; ensure only one message is persisted.
- Start a tool-heavy turn and observe progress, completion, error and approval/question states.
- Switch away while running, then return; confirm live progress is recovered without duplicate rows.
- Stop/abort a turn, reload, and confirm the terminal state remains terminal.
- Reload during a streaming turn; verify a stale checkpoint cannot wipe a final answer.
- Continue a steer or follow-up on a running thread and check stream continuity.
- Open a historical turn containing rich cards/media; ensure normalizer/merge retains all fields.
- Upload a large phone photo and confirm client downscaling does not lose orientation or fail silently.
- Open $/slash popovers and type while the on-screen keyboard is visible.
- Test voice page/chat handoff because they share live-call runtime state.

## Styling, accessibility and interaction details
- Use safe-area insets for top/bottom controls and account for status-bar theme.
- The composer has an explicit keyboard band/stack owner; avoid a second `position:fixed` keyboard workaround.
- Check scroll anchoring at the bottom of chat and when older history is prepended.
- Dialog and drawer controls must be keyboard-accessible where the platform exposes a hardware keyboard.
- Keep touch targets large enough and avoid hover-only affordances.
- Verify focus outlines in both P1 and alternate theme skins.
- The hamburger glass effect has a canvas-ready state and a fallback state; both should preserve contrast and navigation visibility.
- The accepted liquid-glass visual is intentionally sourced by JS/canvas plus CSS state; unused-looking CSS is not proof it is dead.


## Route verification matrix

| Entry URL | Expected owner | Validate |
|---|---|---|
| `/mobile/` | Router → default mobile screen | Fresh install, normal chat and gateway selection. |
| `/mobile/pair` or pairing deep-link form | Pairing owner | Challenge parse, expired/malformed code and claim status. |
| `/mobile/settings` | Settings owner | Return URL back to the intended route. |
| `/mobile/tasks`, `/mobile/teams` | Route-specific chunk | Direct load and navigation without eager-loading unrelated pages. |
| Legacy PWA/hash route | Mobile router compatibility | History/back behavior and no accidental desktop boot. |
| Unknown mobile path | Router fallback | Useful not-found/default route; no blank screen or chunk loop. |

Always validate the URL format against the current router and gateway document selection rather than relying only on this table. Route aliases can change while owner modules remain the same.

## Recovery invariants
- A final assistant message is immutable under later restart snapshots.
- A live tool trace is reconciled by stable IDs, not concatenated on every reconnect.
- Command rows (workspace_run etc.) on mobile: the tool row itself is the disclosure (`details.tool-activity-terminal-row`, key `terminal-row:<activityKey>`, closed by default even while live). The inner `.tool-command-terminal` is always open with its summary hidden by CSS; completed-run logs lazy-load when the row opens (`mobile-pages.js` toggle listener). Desktop keeps the separate "Terminal output" box (`renderToolActivityEntry` in `web-ui/src/tool-activity.js` switches on `body.pm-mobile-active`).
- Trace screenshots (`.pm-trace-vision-break .pm-live-vision-preview`) are small thumbnails (~1/3 column); tapping opens `_openMobileMediaTarget` (canvas sheet or media viewer). `vision_injected` is in `MAIN_CHAT_WS_DIRECT_EVENTS` (`src/gateway/chat/main-chat-stream.ts`) so previews arrive live; as update-only frames a later direct frame advanced the client's lastSeq past them and the image only appeared after a reload.
- A stopped/aborted turn remains stopped; recovery must not silently restart execution.
- A question-suspended turn remains pending until the user answers or the server explicitly expires/cancels it.
- A plan/agent runtime dock is associated with its chat/session, not a global last-seen turn.
- Replayed history is authoritative for settled messages; live deltas fill in only unfinished activity.
- Client recovery code should not fabricate a successful tool result when the server has no terminal event.
- Multiple gateway processes can share pending question/approval state; don't assume one process owns every event.
- Test during warm handoff and ordinary process restart separately; their timing differs.
- Keep any recovery payload bounded; do not replay an entire transcript as a tool event.
- Thread ordering helpers live in `web-ui/src/mobile/mobile-thread-order.js` (pure, tested by `scripts/test-mobile-thread-order.mjs`) and run inside `_reconcileMobileThreadOrder`:
  - `repairMobileLiveRowPlacement`: a live (`streaming`) assistant row is never above every prompt or above a prompt older than its start. It moves after its owning prompt (`_clientRequestId`), else to the thread end; an empty stale duplicate of the same request is folded into the row already in that turn. `_mergeMobileHistoryRecords(appendOnlyNewer)` also no longer anchors an ownerless live/untimed row before the page's first matched row (that was the "Working for..." row at index 0).
  - `orderMobileTurnDeliveries`: delivery rows (`messageKind`/`channelLabel === 'delivery'`, written by the gateway mid-turn as `delivery_<batch>`) that land between a prompt and its assistant row move directly after the assistant row, in send order. Deliveries older than the prompt stay put.
  - `resolveRecoverySteer` / `foldDuplicateLiveRows` (`mobile-restart-continuity.js`): a steer is the live boundary only while its own turn runs; an old one in the same chat is ignored. A second live row after the last prompt is a copy of the running reply and is folded into it, including copies already saved in the phone's cache. For a Goal, only the same stream id proves the turn finished, because the `/goal` acknowledgement ends just as the Goal turn starts.
  - Presentation: `_renderThread` uses `buildMobileDeliveryPaintPlan`; an assistant row with answer text followed by deliveries paints as trace row (`key`) -> deliveries -> answer row (`key:answer`, no timer). Source rows are never mutated, so reload/reconnect yields the same order as live. `_patchMobileThreadMessage` falls back to a full render for split rows.
  - Local delivery notifications update only an explicitly named, already loaded thread. They never select a different chat or seed a partial cache; unopened chats load the saved history. New phone queue and realtime voice steers are labeled mobile; desktop voice remains web. Existing rows are not relabeled.
  - Live `delivery_notification` rows carry `messageKind:'delivery'` and `messageId:'delivery_<batchId>'` so a history refresh merges rather than duplicates them.


## Mobile debugging first-response notes

- Pairing page opens but claim is rejected: compare the exact host/origin, challenge expiry and desktop authority state; do not reuse an old QR screenshot.
- Pairing succeeds but sessions are empty: verify `pm_device_token` exists in this origin's storage and that the gateway session API adds it through the shared wrapper.
- Chat works until switching routes: inspect route owner load promise and whether the page's cleanup handler detached a shared websocket listener.
- App shows a white screen after update: inspect mobile entry repair UI, service-worker cache/version and hashed owner chunk availability.
- Composer keyboard placement: iOS reports the keyboard only once it is open, so the last measured height (`pm_mobile_keyboard_inset_v1`, per screen width) places the composer first and the measured edge takes over. `_pmKbPickerHold` keeps it there while the native photo picker closes the keyboard; blur, page-hide and viewport-settle handlers must respect it.
- Composer jumps under keyboard: inspect keyboard-band/viewport owner and safe-area offsets before changing generic shell positioning.
- Old finished reply disappears after reload: check restart checkpoint/terminal state reconciliation; never work around it by forcing all recovered rows to live.
- Only tool activity duplicates: compare stable activity IDs and the background trace merge path, then test reconnect twice.
- Glass menu is invisible: inspect canvas readiness event and fallback contrast before deleting CSS or compositor initialization.
- Appearance differs between desktop and phone: inspect theme-to-mobile token mapping and cache state before hardcoding colors.
- Funnel URL fails from phone: first verify the Funnel is active on the expected public hostname/port; tailnet Serve is inaccessible from Raul's phone.

### New-chat reasoning and first-output status
The mobile saved model preference carries provider/model/speed/account, not the last chat's reasoning effort. A fresh draft shows `Default (<configured main_chat effort>)`; an explicit slider choice affects that draft/chat only. `Use default` resets the current selection. The draft-to-session step resolves the configured main-chat default before creating an explicit model route (omitting effort there would instead use a provider fallback).
`mobile-ttft-state.js` owns a row-local custom element: after four seconds without public output it shows `Thinking · Ns`, or `Waiting for a model slot` only when a queue event was received. Its one-second clock updates only its text node, stops on public output/tool/terminal events, and disconnects on navigation/removal. Private reasoning deltas are not surfaced. No live deployment is implied by these source changes.


### Pending PR: feat/model-family-picker-terra61
Pending mobile chat picker work uses shared `web-ui/src/model-family-grouping.js` for provider → family → model navigation, paired with desktop; Terra metadata and exact `gpt-6.1-terra` fallback entries include mobile Settings and supported reasoning levels. This is pending PR work, not live/on-device verified.

### Reasoning-only chat route updates
- `mobile-model-badge.js::_queueReasoningSave` captures the originating session before debounce and reads that session's effective route, never a stale provider Settings model. Effort normalizes against the selected provider/model; model, account and speed remain unchanged. Use default clears only the effort override.
- Navigation before save or during route read cancels visibly. An already submitted PUT stays bound to the original session and cannot update the later chat UI or persisted selection.
- `node scripts/test-mobile-reasoning-route.regression.mjs` executes the actual module with VM browser/API stubs: stale settings refresh, draft/existing identity/default cases and async navigation. `--baseline` executes origin/main to demonstrate failure. Isolated component coverage is not real-phone proof.

### Main-chat summary assembly
Mobile live/replay use exact raw delta append and complete snapshot replace in the current reasoning_summary trace tail, visibility summary. Tool/commentary boundaries freeze history; private thinking never enters that trace. Generic agent_progress is unchanged. Collapse presentation requires #780 before shipping.

- Integration correction: mobile-message-edit styles live in their own CSS module, loaded after mobile.css in source and production entry; legacy size guardrails remain unchanged.
### Drawer search morph (feat/mobile-search-morph, 2026-11-07)
- When you focus the hamburger drawer's bottom-left search pill, it widens to 12px side margins (the same as the composer), fades out the theme and new-chat buttons, and moves up above the keyboard. It stays the same `#pm-drawer-search-input`, so focus, value and search behavior don't change. Helper: `web-ui/src/mobile/mobile-drawer-search-morph.js` (`attachDrawerSearchMorph`), wired in `mobile-shell.js`. `closeDrawer()` blurs the input and deactivates the morph. CSS is the final block in `mobile.css` (`.pm-drawer-search-morph` and `--pm-drawer-search-kb`).
- The keyboard inset uses the composer's math (layout height minus the bottom of `visualViewport`), but the helper doesn't depend on the composer controller. It never touches `pm-keyboard-open` or the tab bar. Viewport and window listeners exist only while the field has focus. Escape inside the field collapses it without closing the drawer. When `visualViewport` is missing, the field still widens but doesn't lift. Reduced motion turns off the transitions.
- Regression: `node scripts/test-mobile-drawer-search-morph.regression.mjs`. It checks the fake-DOM contract plus Playwright geometry with real `mobile.css`. Add `--shoot <dir>` to save screenshots.

- Integration correction: mobile-drawer-search-morph styles live in their own CSS module, loaded after mobile.css in source and production entry; legacy size guardrails remain unchanged.

- The obsolete inline message editor and its context bridge/styles were removed; message edits exclusively borrow the bottom composer. Drawer morph helper loads on first search interaction with stale-node guards.

## Protected sign-in card restoration (2026-11-09)
Verified against base 9cfb1f007 plus this fix: `web-ui/src/features/secure-access/secure-access-core.js`, `createMobileDockFit` anchors specifically to #pm-composer, accounts for the containing block border/scroll offset, caps height to the visible viewport, and schedules on captured scroll with cleanup. `mountSecureAccessCard` shows explanation and Cancel instead of disabled password controls when owner.canApprove=false. Server owner proof remains mandatory; ordinary paired plugin configuration (PR855) does NOT authorize general browser-password entry or sign-in.

PR857 paired-entry extension: the shared entry card uses `status.entry.canEnter` for new credentials, independent of `owner.canApprove`; replacement cards still require owner approval. This permits typing on an active paired phone without enabling sign-in approval. Unpaired/unknown status fails closed. Existing dock/scroll geometry remains. Actual iPhone verification awaits deployment; Chromium mobile/desktop component fixtures are not full-app proof.

Mobile composer Stop targets only the mounted and selected session. An explicit runtime ID is never substituted, and an unscoped or ambiguous Stop request is rejected.

### Tasks header indicators
Task categories show no numeric totals. A nonempty In Progress category shows a green dot in parentheses; Needs You and Paused show red. All other categories and empty categories have plain labels. Counts used inside cards or for paging are unchanged.

### Mobile chat layout and queued edits
The drawer long-press menu uses the drawer folder icon for project actions and scrolls on short screens. New Chat running text follows the actual provider stack. The queue sits immediately above the composer; `mobile-runtime-chrome.js` measures the combined queue wrapper, not the legacy client queue alone. Tap a pending message to edit its text in the composer. Save updates the same gateway queue item and preserves attachment references and skills; Cancel restores the prior draft. Opening the editor does not pause gateway dispatch. Steer/Delete remain in the overflow menu.

Subagents and Teams show a preview only for the most recently run entry, not the first configured one. The fixed, borderless single-line search filters tiles above the tab bar or on the keyboard edge. Active runs have a glowing outline. Both chat sidebars prioritize pending questions and approvals over Working/Unread; a pause alone does not imply Needs you.

Desktop live tool screenshots match the compact mobile trace thumbnails; completed reply figures keep their separate sizing. The shared chat DOM updater anchors mounted images during row patches instead of restarting lazy loads.

Live desktop frames reconcile stable question/approval IDs and images together. A different card ID must not inherit a draft from the previous one.

Mobile plugin controls load with the composer. The chat and subagent page renderers import the context chip directly; the shared mobile route no longer eagerly imports its detail runtime.

The Creative gallery follows file-list continuation pages and deferred directories below generated/images or generated/videos; a partial Canvas tree is not a complete media index.

### Chat menu: Sources
Main chat’s **More (…) → Sources** opens a phone-sized dialog over the current conversation. Files is a tab in Sources, not a second menu action. Overview, Timeline, Files and Git use the desktop renderers, source classification, and Git inspector. `mobile-sources-panel.js` owns dialog state and uses the current chat's pinned mobile gateway; the separate subagent Sources sheet keeps its narrower scope. `/browse` still opens the workspace file browser.

**Tutorial replay on phones:** Settings → General → Replay tutorial hands off through a one-shot sessionStorage `pm_mobile_tutorial_replay` flag (the Settings entry is rewritten to its parent first, so Back never loops) and runs the phone tour on phone controls; the model-badge step is `optional` and is dropped when no model is connected. Test: `node scripts/test-intro-settings-entry.mjs` (Chromium; `--webkit` for real WebKit).

Windows Desktop Live View uses the native helper for full-display capture on protocol v3+, or the standard Windows screenshot backend when that helper is absent or older. An actual capture refusal or foreground change drops the frame. This choice does not change device authorization.
