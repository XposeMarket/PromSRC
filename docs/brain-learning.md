# Brain review and PromBench

This is an opt-in, local review queue. It does not re-enable Thoughts or Dreams, train a model, replay old personal chats, or start a paid experiment. It is **off on a new install**. The ordinary turn recorder, history and manual memory and skill tools have independent controls.

## Using it

Open **Settings → Brain** in the desktop application or on a phone paired with owner approval. A browser token by itself cannot unlock personal evidence or authorize changes. Standalone or otherwise unverified surfaces show an unavailable state. Select a mode, check the categories and save. Desktop decisions use the native confirmation window; the phone uses owner-provenance pairing. Channel and agent messages do not convey consent.

- **Observe** reviews eligible new personal chats and shows proposed changes without saving them. A review examines a bounded window; deferred, missing and uninspected inputs are not evidence of a clean backlog. Review now runs the local check; the background check runs at most once per 24 hours on an awake gateway after 2 am local time. No wake-up or catch-up burst.
- **Owner approval** rechecks the original and current destination at the time of each decision. Inspect both sides before approving. Decline suppresses a case for its retained lifetime; snooze postpones it for seven days. At most three actionable groups are open together. No automatic approvals or notifications.
- **Off** stops collection and clears the review history and undo links, not already authorized changes. Turning off one category drops its review history and undo links. Enabling a category later does not open older sources to it. Undo changes before disabling if desired. Undo is available only while evidence remains valid and the target is still at the approved version. A stale decision requires a refresh; never assume a failed response means a write did not happen.

### What approval means

**Memory.** Supports narrowly expressed requests in English such as `Use Celsius`, `The new project name is Cedar, replace Maple`, `Replace my preference X with Y` and `My temporary preference X has expired`. One cold profile check also looks for same-section duplicates. Ambiguous, poisoned, multi-line, protected or collateral edits are withheld. Only USER.md is editable here. The normal file writer archives displaced facts as noncurrent history; retirement is not a privacy erasure. Readback verifies the full interactive profile and the corresponding recall row, not use by a model. Other search indexes refresh separately.

**Skills.** Review recent offers to flag an unrelated suggestion, or label examples when a skill was read but not offered. The first example proposes a short phrase, others test transfer, existing routes and negatives. Only supported plain workspace skills with sufficient owner-reviewed examples can have routing changed through Curator. An approved trigger becomes visible in the workspace catalog. Undo restores effective triggers, not necessarily byte-identical overlay formatting. Routing is not task execution. Procedure and new-skill cases remain local design reviews. No code, resource, permission or new skill is installed by a design decision. Without verified disposable isolation and independent task tests, those artifacts stay blocked.

**Workflows.** Save local feedback to retain an investigation with a receipt, not to send anything. Withdraw it or mark it resolved elsewhere. A real `write_proposal` receipt with a matching canonical record shows its separate ID and status. A reported execution is not a verified repair. No automatic submission, developer edit, merge, message or payment. Unrelated active work without a matching receipt is not automatically discoverable.

**Later work.** Review only genuinely comparable examples. A fixed topic filter is a heuristic, not the judge. Outcomes are owner reports on up to five distinct later opportunities within the retained window. Interrupted evidence cannot earn a success. Unknown, mixed, superseded and no opportunity are distinct from success. Neither a successful write nor an owner report establishes that Brain outperforms a baseline.

## Storage and recovery

The gateway keeps a versioned, scope-keyed file under the configured data directory in `brain-learning-v1/`. It stores session pointers, scoped hashes, bounded tool/skill IDs, case labels, effect digests, prior catalog triggers for rollback and receipts, not a second transcript or executable drafts. The cap is 384 events, 80 cases, 2 MiB; evidence ages out within 30 days on access/sweep. Session deletion or source forgetting revokes the source. Without the exact authorized original a proposal cannot be applied. Personal data in already approved destinations follows those destinations' own retention rules. Do not restore a journal by copying it between installations.

A prepared operation is durable before a canonical write. Restart observes the current destination: expected result → committed, previous value → uncertain, third value → conflict. Missing readback stays pending. No automatic reissue. File replacement and archive updates are separate atomic writes, not a distributed transaction; a crash between them can leave a noncurrent archive entry and the original active. Undo checks the actual version and available archive. Independently edited files are never force-restored. The gateway serializes cooperating writers; arbitrary external editors cannot be locked across all operating systems.

## Verify in disposable roots

Run the Brain regression group in `scripts/ci/regressions.json` (each `npx tsx src/gateway/brain-learning/<name>.regression.ts` uses synthetic inputs). `approval` and `skill` also launch a fresh Node process. For surfaces, build the backend, then run `node scripts/test-brain-surfaces.cjs` with Electron and Playwright WebKit installed. The harness serves the actual UI with compiled Brain routes, simulated owner proofs and stubs for unrelated APIs. It is not a user-session replay or a full sign-in test. Test transport and one-use consent separately with `node scripts/test-desktop-plugin-owner.cjs` and `npx tsx scripts/test-secure-access-consent.ts`.

Only structural and action-specific checks are in this release. No production reviewer provider, automatic memory policy, executable experiment runner, sealed comparative screen or improver experiment is enabled. Do not use these conformance checks as a benchmark score or rollout authorization.
