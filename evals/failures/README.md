# Recurring-failure evals

Small invented projects that recreate mistakes agents kept making in real use. Each case runs
through a real gateway, so the assembled system prompt, tool schemas, skills and tool handlers are
the ones users get. Results are judged on disk and from the tool calls, not from what the model says.

## Run it

Use a throwaway gateway. Turns run unattended and write files, so the runner refuses a workspace
that has no `.eval-sandbox` file in it.

```bash
node evals/failures/run.mjs --gateway http://127.0.0.1:18800 --workspace <that gateway's workspace> \
  --model anthropic:claude-haiku-5-5:low --model openai_codex:gpt-6.3-astra:medium \
  --repeats 3 --label baseline
node evals/failures/run.mjs --report evals/results/failures-baseline.json,evals/results/failures-after.json
```

An interrupted run continues where it stopped when started again with the same label, as long as the
cases have not changed. Pass `--code <commit>` to record what the gateway was running. `--trace` also
saves every tool call. Try `--cases until-empty --repeats 1` first to see what a run costs.
`node evals/failures/selftest.mjs` checks the graders without a model and runs in CI.

Latest scores: [RESULTS.md](RESULTS.md).

## Cases

| Set | Use |
|---|---|
| `tune` | may be read and rerun while changing prompts or tools |
| `heldout` | same failure in a different project; only scored, never tuned on |
| `control` | already passes; catches a fix that makes agents timid, slow or careless |

A shell command the shell itself refused fails the case even when the answer is right: it costs a
round trip, and with `2>$null` it looks like "nothing found".

## What a pass means

Files are compared exactly, and graded project code runs read-only without child processes. The
`dig-*` cases are the weak spot: they check that code was read, real files and tests were named, nothing
changed and no search was lost to the shell. They do not judge whether the explanation is right.

Turns still run with the gateway's own permissions. The run folder limits the grader and the cleanup,
not the model, which is why only a throwaway gateway is accepted.

## Add a case

Add it to `cases.mjs` and a correct outcome to `selftest.mjs`. Write the project from scratch: no
real transcripts, names, paths or secrets. Run it a few times on the unchanged code first. If it
does not fail there, it is a control, so do not count it as something you fixed.
