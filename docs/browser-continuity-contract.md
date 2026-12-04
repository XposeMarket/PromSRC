# Browser continuity regression

Run `npx tsx src/gateway/browser-continuity.regression.ts`.

The fixture calls the production tool dispatcher with browser_session, browser_observe, and browser_act. Only Electron RPC is replaced with a deterministic transport. It uses temporary runtime/workspace directories and never opens a real browser or calls a model.

Acceptance criteria:
- Repeated open/observe/click/observe calls retain the same chat identity; a second chat remains unchanged.
- When the gateway mapping is missing but Electron confirms the same attached session, snapshot restores that mapping and reports recovery. It does not open a tab or switch targets.
- A click after mapping recovery requires a fresh observation before acting.
- Missing native sessions, mismatched identities, transport errors, malformed replies, and missing results are failures.
- A successful click/fill followed by a failed observation remains a failed tool result that explicitly records the completed action. The action is never replayed automatically.

The regression reproduces missing-map recovery and failure-reporting defects. It does not establish why the original live session lost its mapping or validate real Electron rendering. The regular Chrome transport is unchanged.

## Control settle and pre-scan (latency contract)

- Chrome lane (Playwright/CDP, `src/gateway/browser/settle.ts`): an observed click (observe other than `none`) settles once, capped at 2000 ms (the old fixed 1500 + 500 ms). `browser_open` with snapshot/screenshot observe and `browser_observe` snapshot keep their `networkidle` waits; their trailing settles are capped at the old 1200 ms and 250 ms.
- A settle returns early only when the DOM has been quiet for 150 ms after a painted frame, no fetch/xhr/document request started by the action is still in flight, and any navigation the action requested has reached DOMContentLoaded. A page that never goes quiet waits the full cap. The wait is wall-clock bounded even if the in-page probe never resolves.
- Personal Chrome (extension relay) pages keep the fixed sleeps unchanged. `observe:"none"` stays zero-wait.
- In-app lane, fill only (`electron/main.js` `fillNativeBrowserSurface`): ref targets run the full snapshot and cross-frame scan first, because refs and `frameRefs` come from it. Explicit fill selectors skip it (`nativeTargetNeedsPreScan` in `electron/native-browser-frames.js`). They resolve via a deep `querySelector` in the main document either way. A selector that names the ref or frame stamp attributes keeps the scan.
- Regression and benchmark: `node --import tsx scripts/test-browser-chrome-settle.mjs`. This runs a disposable headless Chrome against a local fixture and prints SKIP for that half when no Chrome can launch.
