# Working in PromSRC

Use `ARCHITECTURE.md` to locate a subsystem and `TESTING.md` for the CI and replay contracts. CI registers regressions in `scripts/ci/regressions.json`.

From the repository root, preview the checks for your changed paths. This example selects checks for the coding workspace session.

```sh
node scripts/ci/run-regressions.mjs --plan-related src/gateway/coding/workspace-session.ts
```

Use `--related` with the same paths to run that selection and its required setups. For a large diff, both modes accept `@file` with one repository-relative path per line. Inspect `unmatchedFiles` and exercise the affected behavior directly when the selector finds no check for it.

On Windows, prepare PR changes in a worktree under `promsrc-pr`. Use `scripts/pr-finish.ps1` for the pre-push gates. Its local report is `.pr/GATES.md`.
