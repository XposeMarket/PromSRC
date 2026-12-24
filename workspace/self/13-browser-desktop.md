# 13 — Browser, Desktop & Media Assets

> **Last verified:** 2026-10-07 against PromSRC `a48712ccc` · **Owner area:** `src/gateway/browser-tools.ts`, `src/gateway/desktop-wrappers.ts`, `src/tools/`, `src/connections/`
> **Read this when:** Automating a website or desktop app, transferring login control to the user, teaching a repeatable browser workflow, or downloading/analyzing media.

## TL;DR
- Browser automation uses the user-facing in-app browser and a persistent browser profile; it is not a general-purpose credential scraper. Re-anchor from current observations/screenshots when page state changes.
- Browser-facing actions are grouped into session setup, observation, interaction, extraction, and screenshots (`browser_session`, `browser_observe`, `browser_act`, `browser_extract`, vision screenshot surface). Treat a fresh screenshot as the truth for dynamic/ambiguous UI.
- Browser interaction modes include agent, copilot, and teach. Teach captures steps for later verification; copilot is collaborative rather than silently taking over the user's workflow.
- For a login wall, navigate to the site's login page, hand control to the user through `request_browser_login`, then re-observe after they confirm. Never ask them to type credentials into chat.
- Browser sessions are shared for subagents and the open chat panel follows the active thread (recent source change); avoid creating duplicate unrelated profiles.
- Desktop automation is a distinct native surface: `desktop_screen`, `desktop_apps`, `desktop_window`, `desktop_input`, and `desktop_macro` are backed by `src/gateway/desktop-wrappers.ts` and `src/gateway/desktop-tools.ts`.
- Windows: after fresh state, `desktop_window(action="sequence", window_token=…, steps=[{action:"type", text:"A"}, {action:"key", key:"Tab"}])` runs 2–12 known harmless steps in order within 30 seconds (time spent waiting on a step's approval card does not count; each step still follows the normal permission mode). Optional `expect` matches name (`element_name`), role and/or text on one accessibility node. Use named semantic targets or token-bound snapshot IDs. `wait_for_change` observes screen changes (500–10000 ms), not proof of a particular control; check the next target. A failed check or approval requirement stops the run; inspect the completed count and final state before retrying. Use single actions for approvals, uncertain targets and voice.
- Desktop window focus, coordinates, keyboard input, and macro replay are stateful. Capture a fresh screen before acting on a changed screen; use small, verifiable action batches.
- Direct media work uses `download_url`/`download_media` and `analyze_image`/`analyze_video`. Use browser automation for a download initiated by a webpage; use media-assets tools for a known URL/file.
- Browser, desktop, and media-assets categories are separately provisioned. Do not assume that a tool available in one category is present in another.

## Map
| Concern | Where (file → symbol) | Notes |
|---|---|---|
| Browser state, profiles, session metadata | `src/gateway/browser-tools.ts` → `BrowserSessionMetadata`, `getBrowserSessionMetadata()` | Owns profile/session state and interaction/teach types. |
| Browser teach state | `src/gateway/browser-tools.ts` → `BrowserTeachSessionSnapshot`, `saveBrowserTeachSessionSnapshot()` | Phases include recording, approval pending, verifying, verified. |
| Browser interaction modes | `src/gateway/browser-tools.ts` → `BrowserInteractionMode` | `agent`, `copilot`, `teach`. |
| Browser setup/observe/act/extract | browser automation wrappers → `browser_session`, `browser_observe`, `browser_act`, `browser_extract` | Load `browser_automation` category; use the current wrapper schema. |
| Browser screenshot grounding | browser vision screenshot wrapper; `analyze_image` for a local image | Fresh screenshot is preferred over DOM/JS guesses on dynamic UI. |
| User login handoff | `request_browser_login` runtime card | User types secrets directly into the browser and confirms; never transcribe them. |
| Browser-backed integrations | `src/connections/adapters/browser-session.ts` | Connection setup may rely on the in-app browser session. |
| Desktop gateway surface | `src/gateway/desktop-wrappers.ts` → `desktop_screen`, `desktop_apps`, `desktop_window`, `desktop_input`, `desktop_macro` | Prometheus wrappers dispatch to native desktop helpers. |
| Desktop implementation | `src/gateway/desktop-tools.ts` | Native OS input/screen/window/app/macro capabilities (granular handlers behind the wrappers). |
| Desktop native helper | `src/gateway/desktop-tools.ts` | Helper/process integration, distinct from browser automation. |
| Download URL | `src/gateway/tools/defs/file-web-memory.ts` → `download_url` | Direct remote file download; GitHub blob URLs are rewritten to raw files. |
| Download supported-page media | `src/gateway/tools/defs/file-web-memory.ts` → `download_media` | Uses yt-dlp for supported media pages. |
| Analyze media | `src/gateway/tools/defs/file-web-memory.ts` → `analyze_image`, `analyze_video`; `src/tools/media-analysis.ts` | Inspect a local/uploaded image or video; vision-capable turns may receive images directly. |
| Tool/category routing | `src/runtime/tool-category-manifest.ts`; `src/runtime/tool-category-keyword-router.ts` | Browser, desktop, and media assets load separately. |
| Current tool list | [`generated/tools.md`](generated/tools.md); [`generated/tool-categories.md`](generated/tool-categories.md) | Generated inventory is authoritative for names/schema ownership. |

## How it works

### Browser session: observe before action
1. Start or select the in-app browser session/profile with `browser_session`. Keep site-specific work on the intended tab/session; use current session metadata rather than assuming the last tab is still active.
2. Observe the page with a snapshot/accessibility/DOM view and, when the page is dynamic, a fresh vision screenshot. Locate the actual visible target before clicking or typing.
3. Act with the narrowest operation available through `browser_act`. Wait for navigation/loading, then observe again. A click result is not evidence that the intended state change succeeded.
4. Extract text or structured values only from the page that is actually open. Do not use arbitrary script execution as a substitute for a visible confirmation or to evade website controls.
5. For important state changes, verify on the resulting page and report only what the fresh evidence shows. Re-anchor after navigation, modal transitions, login, or a page that re-renders.

Use `browser_extract` for page content, not for actions. Use a screenshot when element refs, page text, and observed UI disagree. Vision is the highest-confidence current state on pages likely to change; repeatedly probing script/DOM without a new view often chases stale state.

### Login handoff
- When a site requires a password, OAuth, CAPTCHA, or 2FA, first navigate the in-app browser to that site's login page. Call `request_browser_login` for the named site with the current login URL and why user input is needed.
- The user enters credentials in the browser itself. Do not collect, repeat, store, or paste passwords/one-time codes in chat or tool arguments.
- After the handoff returns, re-check the page/session. Only continue if the expected authenticated state is visible; otherwise resume or report the specific blocker.
- For connector setup, use `connection_ops` (see [12 Connectors & MCP](12-connectors-mcp-integrations.md)) so login continuation is attached to a durable connection attempt and the result can be verified.
- Do not call the handoff before navigating to a login page or assert that authentication succeeded based on the user saying they entered details: confirm the resulting page.

### Copilot and teach modes
- Agent mode performs the requested browser task using the session tools. Copilot mode is collaborative: preserve the user's control and account context; do not turn it into invisible background activity.
- Teach mode models an observed workflow as a sequence of step snapshots. `BrowserTeachPhase` represents `idle`, `recording`, `approval_pending`, `verifying`, and `verified`; a recorded sequence is not automatically a verified reusable automation.
- The teach snapshot includes steps, a pending step, risk information, and verification output. Inspect and approve a pending high-risk step before treating the learned routine as ready.
- Teaching does not authorize future high-impact posts, sends, purchases, deletes, or account changes without the ordinary approval gate for that action.
- When playback is uncertain or a site layout changes, stop, re-observe, and re-verify; do not blindly replay stale selectors or coordinate sequences.

### Desktop app automation
- `desktop_screen` grounds actions in the current display. `desktop_apps` discovers/launches installed applications; `desktop_window` inspects/selects/focuses target windows; `desktop_input` performs keyboard/mouse input; `desktop_macro` records or replays multi-step input.
- Keep the target app/window explicit. Before coordinate-based input, inspect a recent screenshot and make sure the active window is the one intended.
- Prefer semantic window/control operations where available; screen coordinates can change with window size, DPI, layout or overlays.
- For a multi-step macro, build a short sequence, observe between meaningful transitions and verify its final state. Do not replay a long macro after an app has moved to a different state.
- Keyboard shortcuts can send destructive actions to the wrong window if focus changed. Re-check focus and visible state immediately before consequential input.
- The desktop backend has native helpers and persistent PowerShell-host fast paths. A stale helper or long-lived host can make results appear out-of-date; inspect process/helper state before assuming the new action ran.

### Media assets: known files vs web pages
- Use `download_url(url, filename?)` for a known direct asset URL. It saves the fetched file into the workspace and can rewrite GitHub blob URLs to raw file URLs.
- Use `download_media(url, audio_only?)` for a supported media page (for example a public video/post page handled by yt-dlp). It is not a general authenticated browser download mechanism.
- Use `analyze_image` or `analyze_video` on a local/uploaded path to inspect visual content. A vision-capable chat turn may accept the screenshot/image directly; avoid an unnecessary second analysis request when the image is already visible to the model.
- For browser-triggered downloads that depend on a signed-in session or a webpage button, use browser automation and its download behavior. A raw URL fetch cannot inherit the user's browser cookies.
- If the user asks to inspect a local screenshot, call `analyze_image` or use current vision evidence; keep conclusions tied to what the media shows, not guessed metadata.

## Config & knobs
- Browser profile/tab/session lifecycle is managed by browser runtime state; session IDs and metadata are runtime context, not credentials. Share the intended session deliberately when continuing work from another chat or subagent.
- The main browser interaction modes represented in source are `agent`, `copilot`, and `teach`. Mode changes affect how control is shared; they do not remove website or approval boundaries.
- Browser and desktop categories are distinct from one another and from `media_assets`. Category activation exposes the relevant wrapper surface; check [`generated/tool-categories.md`](generated/tool-categories.md) for category ownership.
- `download_media` accepts an audio-only option and uses supported-page resolution; consult the tool schema for current default output naming and available formats.
- `desktop_macro` operates on native input rather than browser DOM. Keep all target-window/focus details explicit in each run.
- Browser automation policies and current tool schemas are generated into [`generated/tools.md`](generated/tools.md); avoid relying on names copied from old prompts if the schema has changed.
- UNVERIFIED: there is no per-site browser timeout/selector default asserted here; check the live wrapper schema/config before tuning those values.

## Gotchas / sharp edges
- **DOM/vision disagreement:** if a dynamic page has changed, trust a fresh screenshot over stale refs, a previous extraction, or an assumption. Re-observe and re-anchor before clicking.
- **Stale state after action:** navigation, login and modal actions can take time. Wait, take a new observation, then verify the page before reporting success.
- **Wrong tab/profile:** subagents share the in-app browser profile; a browser panel may follow the open subagent chat (change landed Oct 6). Confirm current session/tab before acting or two workflows can collide.
- **Credentials in chat:** stop and use the login handoff. Never ask a user to paste a password, OAuth secret, or one-time code into the transcript.
- **Teaching vs approval:** a captured/replayed teach step does not confer authority for a high-impact external action. Stop at approval before posting, sending, purchasing, deleting, or submitting.
- **Coordinate drift:** changing windows, display scale or layout invalidates desktop coordinates. Capture a fresh screen and re-identify the intended target.
- **Focus drift:** keyboard input may land in an unexpected window. Verify the active window before typing or invoking destructive shortcuts.
- **Macro staleness:** a recorded UI sequence may no longer match the page/app state. Rehearse short steps and inspect the result instead of blind replay.
- **Download URL vs content page:** a page URL may not be a direct file. Use `download_media` for supported public media pages or use the browser when authentication/button interaction matters.
- **Avoid duplicate image analysis:** vision input in the current turn may already make the image visible. Analyze separately only when needed or the media is not in current context.
- **Separate tool categories:** if a wrapper is missing, activate the correct category rather than repeatedly probing an unloaded tool.
- **No successful action without evidence:** tool call completion means the backend returned, not that the user-visible site/app reached the requested state.

## How to change it safely
- Search [`generated/tests.md`](generated/tests.md) for browser, desktop, media-analysis, download, and tool-category regressions before editing.
- Browser changes: inspect `src/gateway/browser-tools.ts` and its targeted browser-session/continuity regressions. Test session selection, page observation, navigation, and login continuation in a fresh in-app browser session.
- Desktop changes: inspect `src/gateway/desktop-wrappers.ts` and `src/gateway/desktop-tools.ts`; run focused desktop regressions and verify screen/window/input behavior with a non-destructive app.
- Media asset changes: inspect `src/gateway/tools/defs/file-web-memory.ts`, `src/tools/media-analysis.ts`, or `src/tools/download-tools.ts` as relevant; test known URL, supported media page and local analysis separately.
- Keep source edits in an isolated PR worktree. Do not rebuild or modify the dirty live PromSRC checkout while documenting or changing this surface.
- Live verification should use a fresh screenshot, explicit active target, and harmless action first. Confirm the resulting visual state before claiming a workflow completed.

## Related
[12 Connectors & MCP](12-connectors-mcp-integrations.md) · [21 Security & approvals](21-security-approvals-permissions.md) · [generated tool inventory](generated/tools.md) · [generated categories](generated/tool-categories.md) · [generated tests](generated/tests.md)


## Practical verification recipes

### Browser action loop
1. Confirm the intended account, session and tab; get a fresh page observation and screenshot.
2. State the requested target precisely (button, menu item, form field or visible text) and locate it in the current view.
3. Make one state-changing interaction. Avoid sending a multi-action blind sequence across an unknown navigation boundary.
4. Wait for visible progress to settle, then capture a second screenshot/observation and check the resulting state.
5. If the state differs from expectation, stop and re-anchor from the page. Do not retry a click just because the first call returned without an error.
6. Before submitting an external high-impact action, prepare the final UI and use its approval gate. Approval applies to the exact action/content/recipient shown, not a later modified form.

### Common browser failure diagnosis
| Symptom | Likely cause | First check |
|---|---|---|
| Target ref cannot be found | Page re-rendered, wrong tab or stale snapshot | Fresh observe + screenshot; rebuild target references. |
| In-app click/drag refused with `target_changed` or `a newer browser snapshot` | The page changed since the snapshot the gate checked (the ref now names another element, navigation, or tab switch); nothing was sent | Take `browser_observe(action:"snapshot")` and retry with a ref from it. |
| `STALE (observe again)` | The ref is not in the snapshot rows you were shown (stale, or cut from a long list), the page changed (`target_changed`), or a newer snapshot replaced the checked one; nothing was sent | Take `browser_observe(action:"snapshot")` and retry with a ref from it. |
| `BLOCKED (manual only)` | In the in-app browser the target is a final action (Send/Post/Buy/Delete), or a drag start/drop is one, or the desktop app cannot run approved input safely; nothing was sent and no approval was spent | Tell the user what is ready and ask them to press it. Do not retry by coordinates or another browser. |
| `NEEDS APPROVAL` | Playwright-lane final action without a valid approval (or the approval does not name this exact call) | Prepare the UI, call `request_final_action_approval` with `next_tool_args` naming the target (e.g. `{ref:12}`), retry the exact call with the id. |
| `UNSUPPORTED FORM` | A ref that is not a whole number, or an in-app selector/point Prometheus cannot read without page script | Use a whole-number ref from the latest snapshot. |
| `OUTCOME UNKNOWN` | The desktop app did not answer an input, its reply was unreadable, a click-and-download timed out, or an earlier input on this tab is still unresolved; input may have been sent | Observe the page; do not repeat the action. The tab accepts agent input again once the old operation finishes and a snapshot was taken after that (`STALE ... finished without a reply` asks for that snapshot). |
| `STALE ... another input on this tab is still running` | Two inputs on one tab at once; only one runs at a time | Wait for the first to finish, observe, retry. |
| Click appears to do nothing | Overlay, disabled control, hidden page state | Check screenshot and actual visible/enabled state; wait for app response. |
| Login repeats after handoff | User entered credentials into a different tab/profile, or site still needs a step | Reopen correct in-app browser session and inspect current login state. |
| Extraction conflicts with screenshot | Stale DOM/text snapshot or canvas-rendered UI | Prefer fresh screenshot evidence and re-extract after re-anchoring. |
| Download fails on a signed-in site | Raw downloader has no browser session cookies | Use in-app browser; do not copy session cookies into arguments. |
| Teach playback stops at approval pending | Workflow contains a risky/ambiguous step | Review the exact pending step, approve through intended UI, then verify; never skip by replaying blindly. |

### Desktop action loop
- Find the target app/window with `desktop_apps` and `desktop_window`; verify the title/process and active/focused window before input.
- Capture a screenshot using `desktop_screen` before using screen coordinates. Prefer existing semantic controls/operations where the wrapper provides them.
- Use `desktop_input` for one small interaction at a time. Check the screen after typing, navigating or confirming dialogs.
- Save a `desktop_macro` only after a harmless rehearsal. Keep the sequence as short as possible and verify a full successful playback in the expected window.
- If the environment has multiple monitors, changed scaling or a resized window, retake the screenshot. Do not reuse old pixel coordinates.
- For a native file picker, password dialog, or OS permission prompt, interact through the desktop only as needed; do not scrape credential contents to report them back.

### Media asset troubleshooting
- For a direct file URL, check whether a redirect/login page was saved instead of the intended asset; inspect file type/size and analyze the downloaded file before using it.
- For a video webpage, `download_media` depends on yt-dlp support and the source page's availability. If it is login-gated or requires a browser control, switch to the browser route.
- For a large or unsupported local video, check the analysis tool's accepted media path/size constraints and transcode/crop only with user authorization if it changes the source.
- Direct downloads and `analyze_image`/`analyze_video` operate on file references; they are not a substitute for interacting with a browser page, nor do they inherit the browser profile.

## Change-review checklist
- [ ] Does every browser action start from fresh current session/page evidence?
- [ ] Are wait/navigation/modal states followed by a new observation?
- [ ] Does a login wall invoke the user-facing browser handoff rather than requesting a password in chat?
- [ ] Are browser modes/session sharing changes covered by continuity regressions?
- [ ] Are desktop app/window targets explicit and screenshots current before coordinate input?
- [ ] Does a macro verify its target window, replay state, and resulting UI without destructive steps?
- [ ] Do direct URL and supported media-page downloads use the right path separately?
- [ ] Does local media analysis avoid duplicate work when the model already sees the image?
- [ ] Are final claims backed by visible page/app state rather than a successful tool return?

## Ownership boundaries
- Website navigation and DOM/page interpretation belong to the browser session tools. Native window enumeration and OS inputs belong to the desktop wrappers.
- Media analysis/download calls work on URLs or local files and do not own browser tabs, passwords, site sessions, or app state.
- Browser session credentials remain in the controlled browser profile. Desktop screenshots may contain private information; report only what the task requires and avoid unnecessary screenshots/exports.
- Browser teach snapshots are workflow artifacts and need review before becoming a reusable process. They are not a general-purpose recorder of hidden account state.
- A successful website login is only one step in a connector connection; [12 Connectors & MCP](12-connectors-mcp-integrations.md) defines adapter setup and readiness verification.


## Additional safety notes
- Use the user's logged-in browser identity only for the requested site/task. Never harvest browser storage/cookies, export credentials, or move them into shell arguments.
- A screenshot can show account data or private messages. Keep evidence local and include only the specific portion necessary to confirm the requested outcome.
- Site terms and anti-abuse controls are still relevant: do not evade access controls or automate at a volume outside the intended user workflow.
- Browser downloads may include untrusted filenames/content. Use the provided download flow and inspect type/size before opening or executing anything locally.
- Desktop macros can type into any focused field, including the terminal or an account password box. Confirm window identity and target control immediately before macro replay.
- If a macro includes a high-impact click, leave that action for a separately reviewed/approved step rather than hiding it in a larger unattended sequence.
- A media-analysis result is model interpretation, not authoritative identity verification. Distinguish what is visibly present from uncertain inferences.
- Before altering or transcoding a user media file, preserve the original or use a separate output path; the analysis task normally does not require modifying the source.


## Current feature notes
- A browser profile is shared across subagent work by design; browser UI/chat selection follows the open conversation so users can see the active subagent's page. This is continuity behavior, not isolated per-agent cookie storage.
- The login card displays the URL/context and reason but keeps the user's password and OAuth interaction outside tool arguments. A post-handoff verification is still required.
- Desktop wrappers include separate screen, apps, window, input and macro action enums. The stable window/app identifiers come from list actions; use these rather than searching by guessed process name each time.
- The desktop wrapper maps convenience operations to lower-level native tools. If a wrapper operation is unavailable, inspect its dispatch table and the exact lower-level operation before falling back to raw coordinate input.
- `analyze_image` can display the target image directly to a vision-capable turn; for screenshots of a live browser or desktop, prefer the browser/desktop screenshot wrapper because it carries current session/window context.

## In-house file upload repair
`browserUploadFile` routes an existing in-house session through authenticated Electron `/upload-file` before checking Playwright sessions. `electron/browser-upload.cjs` selects an explicit file-input selector or snapshot ref (including nested/hidden inputs), validates regular local files, and uses CDP `DOM.setFileInputFiles` on that session's webContents. It releases remote handles and only detaches a debugger it attached. File selection is not publication or proof of server-side processing: observe the page afterward. Existing tool approval policy is unchanged. Electron main changes require app relaunch, not merely gateway restart. Regression: `node scripts/test-inhouse-upload.cjs` uses real headless Chromium.

A fresh in-app tab inherits the desktop-selected profile only in a matching interactive owner turn attested by the gateway. A session name or a missing owner classification is not authorization. Per-chat explicit choices still win.


## Harness-parity browser/desktop changes (perf/harness-parity, 2026-11-30)
- `browser_session open` with `target:"inhouse"` outside the Electron app falls back to the Prometheus Chrome browser with a note (it used to error). Blank `target`/`profile_directory`/`inhouse_profile` are ignored; a blank `profile_directory` used to force a close + relaunch on every open.
- `browser_extract run_js`: multi-statement code without `return`/`await` runs as a script and returns the last expression's value (mode `script`), like the DevTools console. Code with return/await keeps the async function-body path (`browser/diagnostics.ts`, `run-js-script-value.regression.ts`).
- `browser_observe screenshot` accepts `save_path` (+ `full_page`); `desktop_screen` screenshot/region_screenshot/window_screenshot accept `save_path`. Files go inside the workspace only (never `.prometheus`), extension matched to the real format (`agents-runtime/handlers/screenshot-save.ts`). Agents used to shell out to headless Chrome or a PowerShell screen grab for proof images.
- Snapshots add up to 40 `clickable` elements: the outermost element with onclick/tabindex/cursor:pointer that is not inside a link/button. JS card UIs (product cards as divs) were invisible, so agents fell back to coordinate clicks.
- `element_name` that matches no saved element falls back to a unique exact visible label (innermost element). Ambiguous labels still error and point to snapshot refs.

## Final-action gate and paste refusal on both browser backends (fix/final-action-gate-inapp, 2026-12-02)
- `browser_click` by ref and `browser_drag` by from_ref/to_ref are classified from the runtime label in the snapshot of the backend the action dispatches to (in-app Electron or Playwright), not only from the model's description. Each drag end is classified on its own. (Superseded for drags and in-app clicks by PR A below.)
- In-app ref clicks/drags are checked again in Electron right before input: if the ref now names a different element, the element under the click/drop point is not that role and name, the page navigated or the tab changed, nothing is sent (`target_changed`). With no structured snapshot (e.g. after a gateway restart) in-app ref actions are refused: take a snapshot first.
- Playwright `browser_drag` by from_ref/to_ref is refused while the final-action gate is on; ask the user to do the drag.
- `browser_act(action:"press_key")` refuses paste chords (`Control+V`, `Meta+V`, `Shift+Insert`) on both backends; type text with `browser_act(action:"type")`. Shared helper: `src/gateway/browser/key-chords.ts`. Details in self/21.

## Final-action gate PR A: in-app containment (fix/final-action-gate-a, 2026-12-03; plan plans/final-action-gate-inapp/PLAN.md)
- In the in-app browser a click, right-click or click-and-download on a final-action target is never pressed, with or without an approval: `BLOCKED (manual only): Prometheus stopped at <label>. Press it yourself, or wait for the next update.` No approval is spent, and `request_final_action_approval` refuses to request one for it. Ordinary clicks keep working. Approved final-action delivery in the in-app browser comes in PR B (it needs a desktop-app identity capability that this version does not advertise).
- Drags: if either end classifies as a final action the drag is refused before any input on both backends (no approval can unlock it). Ordinary drags run as before.
- Refs are whole numbers (`{ref:12}`): the schema says integer >= 1, the handler refuses strings/fractions/0, and the desktop app refuses them again at its RPC (`ref_refused`) and in the dispatch check. Nothing floors a ref.
- A snapshot result lists whole rows only; refs cut from a long list (footer `[Element list cut at N of M ...]`) cannot act or be approved. Scroll or narrow the page and observe again.
- Selector and coordinate targets in the in-app browser (vision_click, coordinate drags, selector clicks incl. the smoke runner and Teach replay) are classified live from a fresh structured read (snapshot bounds; selectors only as a plain `#id`). Protected or unreadable = refused before input. This is live classification, not identity-bound.
- In-app coordinates must be finite, non-negative and inside the viewport (`UNSUPPORTED FORM` otherwise); drag ends are rounded to whole pixels before they are classified, so the classified point is the pressed point. While the gate is on, a coordinate target (vision_click, vision_type's focus click, drag ends) is trusted only when frame coverage is confirmed (main-frame page, under 240 controls, no frame rows, frame-scan count exactly 0); any child frame, a missing frame read or a read at its cap refuses the point as unreadable, even over an ordinary control (coverage is checked before any hit). PR A limitation, lifted in PR B by the frame-owner signal; on pages with iframes use a ref instead. Residual until PR B: a frame scan that throws outright reads as frame-free.
- `browser_fill` and `browser_upload_file` refs must also be in the rows you were shown. `browser_scroll_collect` snapshot deltas are internal reads: they do not make new refs usable; observe before acting on what they show.
- One agent input runs per in-app tab at a time. An empty-string ref (`ref:""`) is refused, not treated as "no ref".
- Click-and-download timeout = `OUTCOME UNKNOWN` (the click may or may not have been sent); `Click done, no file` only when a download started and was cancelled/interrupted.
- `browser_click_and_download` is its own operation (a click approval never covers it), ref only, checked before any directory/spool/download waiter, one pinned backend. Receipt: `File saved: ...` or `Click done, no file: ...`; Personal Chrome downloads always say `Click done, no file saved by Prometheus`.
- Every in-app input carries an op id the desktop app accepts once (`/capabilities`, `/op-status` in `electron/main.js`). A lost, unreadable or unknown-envelope reply locks that tab (OUTCOME UNKNOWN) until the desktop app reports the op finished AND a snapshot that STARTED after that returns; a snapshot started while the op may still run does not unlock it. Scroll and scroll-collect wheel input takes the same per-tab slot. A click-and-download op stays running until its click resolved or was cancelled (not when the download waiter settles). `dialog`/`dialog_text` ride on the op: Electron arms them only after the op's last refusal check (target check for click/drag/download; tab and key-sequence checks for `/input`), one dialog-bearing op per tab, and the op clears its own answer (awaited) on every exit before it is marked done (the old pre-gate `/dialog-arm` call is unused).
- Snapshot and frame reads run with `userGesture:false`, so observing a page never gives it user activation.
- Code: `src/gateway/browser/inapp-final-action.ts` (capability, op ids, tab lock, live classification, request checks), `final-action-gate.ts`, `final-action-approvals.ts`. Regressions: `npx tsx src/gateway/final-action-gate-a.regression.ts`, `npx tsx scripts/inapp-download-gateway.regression.ts`, `npm run test:final-action-gate`.

Desktop OCR follows the effective generation route across a tool call, including window focus and post-action captures. Explicit OCR and operator overrides keep precedence. Text-only turns receive OCR text instead of image-only evidence. Coordinate scroll captures cover every monitor, not just the foreground screen.


## Native accessibility (UIA) snapshots, paging and find_and_act (perf/native-desktop-loop, 2026-12-04)
Source: `src/gateway/desktop/accessibility.ts`, executor `src/gateway/agents-runtime/handlers/browser-desktop.ts` (`desktop_get_accessibility_state`, `desktop_accessibility_action`), schema `src/gateway/desktop-wrappers.ts` (`desktop_window`). Regression: `npx tsx src/gateway/desktop/accessibility-snapshot.regression.ts` (`PROM_UIA_LIVE=1` adds a throwaway WinForms window on Windows); CI entry shared with `action-latency.regression.ts`.

**Stable paging (operator usage).** `desktop_window(action:"accessibility_state", ...)` walks UIA once (~0.3-1.2 s on real Chrome) and returns `state_id`, `node_count`, `capture_ms` and, when more nodes exist, `next_page: {state_id, cursor}`. To read the rest of the SAME snapshot, call `accessibility_state` with that exact `state_id` plus `cursor` (and optional `limit`/`compact`): it serves the stored nodes without another walk (`snapshot_reused: true`, `age_ms`), so element_ids stay valid across pages. A `cursor` without `state_id` is a fresh capture (`snapshot_reused: false` + `paging_hint`): element_ids differ from earlier pages. There is no implicit reuse.
- Tool arg is snake_case `state_id`; internally the executor forwards `options.stateId` and the chat/agent `sessionId` (the session key) to `desktopGetAccessibilityState`. `find_and_act` and `invoke`/`set_value`/... also carry `sessionId`.
- Reuse is refused, never silently recaptured: unknown/pruned/expired (`PROMETHEUS_DESKTOP_UIA_STATE_TTL_MS`, default 60 s) or another session's state -> `STATE_STALE` (a foreign session cannot read or evict it); the window's accessibility generation changed (any semantic action or other window change) -> `STATE_STALE` with `invalidated_by`, rechecked after the awaited liveness lookup; window closed or HWND recycled by another process (handle+pid+process start) -> `STALE_WINDOW`, checked fresh (helper `windowInfo` exact match, else a non-cached enumeration), never from the short desktop-context cache; a selector passed alongside that names another window -> `INVALID_ARGUMENT`; cursor past the end -> `INVALID_ARGUMENT`.
- **Stale recovery:** on `STATE_STALE`/`STALE_WINDOW`, capture a fresh `accessibility_state` (or use `find_and_act`) and re-identify the target. Do not reuse old element_ids.

**find_and_act (one round trip).** For native apps and ordinary Chrome (no remote-debugging port and no restart; the UIA page is visible when Chrome's renderer accessibility is on), a known, harmless, named control can be acted on with `desktop_window(action:"find_and_act", element_name, [role|automation_id], [match_mode:"contains"], semantic_action)`. This saves the model round trip of `accessibility_state` + `invoke`. It captures once and matches in memory (no full JSON render/parse). Matching is unchanged: trimmed, case-insensitive name (exact by default, `contains` now really reaches the matcher), exact automation_id/role. More than one match fails with candidates and acts on nothing. A label without the pattern is promoted to its nearest ancestor that has it, and `invoke` on a node without Invoke falls back to a grounded center click on its bounds. The semantic re-find uses a provider-side `FindFirst(RuntimeId)` (`lookup:"find_first"` in the result), with the bounded walk as fallback (`lookup:"walk"`).
- Verify the outcome (fresh screenshot/state) before reporting success. Consequential actions (send/post/buy/delete/submit) stay on the approved path: the final-action approval gate in the executor is unchanged and still applies to find_and_act and semantic invokes.
- Classic WinForms controls from a PowerShell host surface through the MSAA proxy as `Pane` with no patterns: `invoke` goes through the center-click fallback and `focus` may be refused in the background.

Native input safety: a zero child-frame scan count is evidence of a frame-free page only when the DOM descriptors and Electron frame tree both confirm it. A refused or timed-out download must not dispatch a late press; the operation stays occupied through actual gesture cleanup. A page that fails the paint check must not receive a queued dialog answer. Only a snapshot bound to the tab that produced it can restore that tab's input after a lost operation.
