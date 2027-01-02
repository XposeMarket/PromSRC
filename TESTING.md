# Testing and verification

How Prometheus behaviour is verified, what CI enforces on every pull request,
and how to reproduce it locally. Paths and scripts named here are checked by
`npm run test:docs-evidence`, so this file cannot silently drift from the code.

Completed native chat turns write one JSON row under the configured trace directory in `summaries/turns.jsonl`. Search for a trace or session ID across the active file and its four rotations. Each file holds up to 2 MiB. The row includes the terminal outcome, elapsed time, model and tool call counts and summed durations, tool errors, context admission wait, explicit wait-tool time and chat-loop recovery retries. Parallel durations can overlap. Wait-tool time is part of tool time. Detailed spans retain their separate daily limit.

## Local build timing

Run `npm run build` for the standard build. Set `PROM_BUILD_TIMINGS=1` to print compiler diagnostics.
For an experimental local build, run `npm run build -- --ts7 "<absolute TypeScript package directory>"`
with a trusted, separately installed TypeScript 7.1.2 package (the directory containing its package.json).
The same flag works with `npm run build:backend`. This keeps type checking, declarations, maps,
asset copying and module packing. It uses bundler resolution with CommonJS output because TS7
removed node10 resolution. Compiler output can differ. Use the standard build for release and CI.
Changing compilers can cause a full rebuild.

## What CI enforces

Every pull request and every push to `main` runs
`.github/workflows/pr-regression.yml` on `ubuntu-24.04` with Node 22. The
regression list lives in `scripts/ci/regressions.json`; the `regressions` job
runs it as five parallel shards through `scripts/ci/run-regressions.mjs`
(about 1-3 minutes end to end), and each shard reports every failing
regression in one run instead of stopping at the first. Installed
dependencies and the Playwright browser are cached by lockfile and Playwright
version, and shards that build the backend restore the previous incremental
`dist/` so `tsc` only rebuilds what changed. `main` is branch-protected: the **`verify`** job (it passes only when
every shard passed) and the **`audit`** job (privacy and secret scan,
`.github/workflows/privacy-secret-scan.yml`) are *required status checks*, and
admins are not exempt. Nothing merges red.

Between them the shards run:

1. The full backend type-check: the `backend` setup runs `npm run build:backend`
   (`tsc` over the whole backend) once in each shard that needs `dist/`.
2. Contract regressions for each subsystem (provider evidence, Brain, memory,
   connectors, tool categories, composites, web UI architecture and size
   budgets, mobile and desktop chat recovery, restart continuity, context
   window, Electron security boundary, and more).
3. **Turn-loop replay scenarios** (`npm run test:replay`) and the **tool
   dispatch policy** unit (`npm run test:tool-dispatch-policy`).
4. **Complete mediation** (`npm run test:mediation`): the dispatch policy holds
   in every execution mode (interactive, background agent/task, team member and
   manager, cron, heartbeat, proposal execution), for allowlisted agents, and on
   the voice entry point.
5. **Crash recovery** (`npm run test:crash-recovery`): a child gateway is
   hard-killed mid-work and a fresh process classifies every runtime; committed
   non-idempotent side effects are never replayed.
6. **Turn tracing** (`npm run test:turn-trace`) and **stale approval expiry**
   (`npm run test:approval-stale-expiry`).
7. **Embedding** (`npm run test:embed`): a separate Node project runs a turn
   through the public `prometheus/embed` export. **Eval harness self-test**
   (`npm run test:evals-selftest`): the oracle must score 7/7.
8. **Security controls** (`npm run test:security-controls`), **small-context
   fitting** (`npm run test:small-context-fit`), web-UI build id stability
   (`npm run test:webui-build-id-stability`) and the **docs-evidence** check
   (`npm run test:docs-evidence`).
9. **Lint** (`npm run lint`): the bug-finding ESLint rules in `.eslintrc.cjs`, such as a
   promise nobody handles. Problems older than the gate are counted per file in
   `scripts/lint.baseline.json`; one more fails, and so does raising a rule's total
   there. Comments cannot switch a rule off. After fixing one, run
   `node scripts/check-lint.mjs --shrink-baseline`. To check only the files you
   changed, run `node scripts/check-lint.mjs src/a.ts src/b.ts`.

`storage-layout-contract.yml` additionally pins the on-disk data layout.

### When a pull request skips a regression

Every push to `main` runs the whole list and records, for each command, the files it read,
the folders it listed and the paths it looked for (`scripts/ci/passes/`). A pull request
skips a command only when all of those are unchanged since that pass, and its npm script,
`package-lock.json`, `package.json` (other than scripts), `tsconfig.json`, Node version,
runner image, the CI runner and the workflow are too. A command that uses something that
cannot be observed (git, a shell tool, a bundler) depends on every file. No record, an
unreadable one or one older than a week means the regression runs. The backend
and web builds run again when any file they read changed, so the type-check always runs on it. Each shard's log lists what
it reused and why the rest ran.

Only pushes to `main` store a record; GitHub does not let a pull request write a cache that
`main` or another pull request reads. Releases run everything. To run everything on a pull
request, add the label `full-ci` and push, or start the workflow on its branch by hand.

### Adding a test to CI, and running CI locally

Append an entry to `scripts/ci/regressions.json`: `name`, `run` (one command,
or a list run in order that stops at the first failure), optional `needs` (a
setup such as `backend`, which runs once per shard before its first user) and
`seconds` (typical CI duration; it only balances the shards). A regression
that reads the generated public web bundle must declare `"web-ui"` in its
`needs` list. The runner builds it once before the first selected consumer.
CI and the Windows preflight pass `--web-ui-ready` after their own successful
sync. A regression that imports compiled code from `dist/` must declare `"needs": ["backend"]`;
shards only build the backend when one of their regressions needs it. Do not
add test steps to the workflow file: `npm run test:ci-runner` rejects that, and checks
that every entry's npm script or file exists. Shard count is the workflow's
matrix; the split is deterministic, so every shard computes the same plan.

```
npm run test:ci -- --plan 4          # how the suite splits across 4 shards
npm run test:ci -- --only "mobile"   # run the regressions whose name matches
npm run test:ci -- --shard 2/4       # reproduce one CI shard
node scripts/ci/run-regressions.mjs --plan-related src/gateway/session.ts,web-ui/index.html
                                     # preview the selection as one line of JSON
npm run test:ci -- --related src/gateway/session.ts,web-ui/index.html
                                     # run every regression whose test files reference
                                     # those files (by path, file name or import stem);
                                     # --related @list.txt reads one path per line
```

`--plan-related` reads the same paths as `--related` and exits before running any
setup or test. It lists selected regressions and setups before scheduling. `unmatchedFiles`
lists normalized paths in sorted order, including files the heuristic deliberately
ignores. An empty selection means the selector found no matching regression.

`scripts/pr-finish.ps1` runs `check:file-budgets` and `--related` on the PR's changed
files before the push (gates `file-budgets` and `ci-related`), so a budget breach or a
sibling test that the change breaks fails locally instead of as a red required `verify`
check. The local selector uses filenames and source references. An entry's
optional `related` array adds exact repository paths for indirect dependencies.
Use `fixtures` only for exact paths mentioned as sample data. It suppresses text matches
for that entry only. Direct test changes and explicit dependencies take priority.
Neither field removes a check from hosted CI.

The standalone related runner uses at most three workers by default, depending on
memory and CPU count. Use `--jobs 1` for a serial reproduction. The Windows gate warns
about changed test scripts without direct registration. An exact spec command
already confirmed by a passing group runs once. Missing evidence falls back to
direct execution. A failed group still blocks the push.

Each shard publishes its per-regression timings as a "Regression timings"
annotation (plus a table in the job summary). When the shards drift out of
balance, `npm run ci:rebalance -- <workflow run id>` rewrites every `seconds`
from that run's measurements and prints the new plan.

## The replay harness: testing the real agent loop headless

`src/testing/replay/` boots the **real** `handleChat` turn loop with no
gateway, no Electron, no network and no real model. Only the model and
side-effecting tools are fakes; context assembly, the tool surface, dispatch
policy, the approval queue, `executeTool`, the loop detector, stop handling and
stream events are production code. Any side-effecting tool without a stub
(desktop, browser, shell, connectors) is blocked, so a scenario cannot touch the
machine. Boot is ~3 s; the suite runs in ~20 s.

A scenario is a scripted model plus assertions on what the runtime did
(see `src/testing/replay/README.md`). Current contracts:

| Contract | What it proves |
|---|---|
| `text-answer` | A plain answer streams once and finalises once. |
| `tool-round-trip` | A tool result is returned to the model under the right call id. |
| `parallel-tool-results-paired` | Parallel calls each get their own result. |
| `tool-crash-is-reported` | A throwing tool becomes an error the model can see. |
| `approval-granted-executes` / `approval-denied-blocks` | Approval gates the call in both directions. |
| `abort-during-generation` / `abort-during-tool-stops-loop` | Stop ends the turn promptly in either phase. |
| `abort-releases-pending-approval` | Stop rejects the turn's pending approvals; nothing hangs. |
| `provider-error-is-not-success` | A provider failure is never reported as success. |
| `loop-detector-blocks-repeats` | Identical repeated calls are stopped. |
| `runaway-turn-has-a-ceiling` | Rounds where nothing may run end the turn. |
| `failing-tools-are-not-idle-rounds` | Real failures do not count toward that ceiling. |
| `harness-blocks-unstubbed-side-effects` | Tests cannot reach the real machine. |
| `unknown-tool-needs-no-approval` | Unknown tools are refused without an approval card. |
| `tool-outside-surface-is-refused` | Tools the model was not offered do not run. |
| `category-request-unlocks-tool-same-turn` | Activating a category makes its tools runnable in the same turn. |
| `malformed-tool-args-are-reported` | Invalid argument JSON is refused and reported. |

Scenarios can also be `known_gap`: the intended behaviour for a bug not yet
fixed. They report as expected failures; when a fix makes one pass, the runner
fails until the PR promotes it to a contract.

## Security coverage

Each control in [SECURITY.md](SECURITY.md) maps to a test:

| Control | Test |
|---|---|
| Offered-surface authority, allowlists, malformed calls | `src/gateway/chat/tool-dispatch-policy.regression.ts`, replay scenarios |
| The same policy on every execution path | `src/testing/replay/mediation.regression.ts` (23 checks) |
| Stale approvals expire; parked turns wake | `src/gateway/approval-stale-expiry.regression.ts` |
| No blind replay of committed side effects after a crash | `src/gateway/runtime/crash-fault-injection.regression.ts` |
| Approvals bind to the action; stop releases them | replay scenarios, `src/gateway/tasks/task-approval-control.regression.ts`, `src/gateway/proposals/proposal-approval-flow.regression.ts` |
| Final-action one-shot grants | `src/security/security-controls.regression.ts` |
| Shell deny patterns | `src/gateway/tool-deny-policy-quoted.regression.ts` |
| Path boundary, symlink/junction escapes | `src/gateway/path-permissions.regression.ts`, `scripts/test-tool-security-boundaries.mjs` |
| Elevated commands need fresh approval | `scripts/test-elevated-command-approval.mjs` |
| Secret scrubbing of logs | `src/security/security-controls.regression.ts` |
| Public-build hiding of self-dev tools | `src/security/security-controls.regression.ts` |
| Electron renderer boundary | `scripts/test-electron-security-boundary.mjs` |
| Secrets in the tree and Git history | `scripts/audit-repo-privacy.mjs` (required `audit` check) |

## Running tests locally

```bash
npm install
npx tsc --noEmit             # type-check
npm run test:replay          # agent-loop contracts, headless
npm run test:mediation       # policy on every execution path
npm run test:crash-recovery  # hard-kill fault injection
npm run test:embed           # public embedding API from a separate project
node evals/run-evals.mjs --model ollama:qwen3.5:9b   # live-model task evals (see evals/README.md)
npm run test:tool-dispatch-policy
npm run test:security-controls
npm run test:docs-evidence
npm run test:unwired         # every regression not wired into CI (slow, informational)
npm run check:dist           # no compiled output without source
```

Most subsystem suites are single files: `npx tsx path/to/thing.regression.ts`
or `node scripts/test-*.mjs`. `self/generated/tests.md` in the runtime
workspace indexes them by area.

`npm run check:web-ui` (also the last step of `sync:web-ui` and the build) syntax-checks
every `web-ui/src` file with `node --check` and esbuild. Files whose exact bytes already
passed under the same Node and esbuild versions are skipped, using
`node_modules/.cache/prometheus/web-ui-syntax.json` (failures are never recorded). Set
`PROMETHEUS_NO_SYNTAX_CACHE=1` to check every file.

## What is not covered yet

Stated so reviewers do not have to infer it:

- **Live-model task results.** The eval suite (`evals/`) and its CI
  self-test exist; real-model pass rates are published in `evals/RESULTS.md`
  as runs complete. Small-model task runs need a GPU host (the reference CPU
  machine prefills a 9B model at ~13 tokens/s). CI itself is deterministic and
  never calls a real provider.
- **End-to-end UI** is covered by contract tests plus manual device checks,
  not by full browser automation of every flow.
- **Crash fault-injection** covers runtime classification after a hard kill;
  it does not yet kill inside each individual tool implementation.
