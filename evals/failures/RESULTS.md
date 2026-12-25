# Recurring-failure eval results

## 2026-12-24

Passes under the automated graders in this folder (suite 250522300a93). Windows 11, two throwaway
gateways running side by side, `openai_codex:gpt-6.3-astra:medium` (Astra) and
`anthropic:claude-haiku-5-5:low` (Haiku). Baseline is main at 916b31ff7. Final is 5b19a768d, the same
code plus the tool fixes in the pull request that added this file. The `dig-*` cases ran on Astra only.

| Set | Baseline | Final | Tokens per run | Shell commands refused |
|---|---:|---:|---:|---:|
| `tune` | 42/50 | 47/50 | 210k -> 208k | 7/150 -> 3/163 |
| `heldout` | 22/28 | 27/28 | 286k -> 284k | 9/160 -> 1/158 |
| `control` | 20/20 | 20/20 | 93k -> 86k | 0/4 -> 0/5 |

Every case not listed here passed every run both times.

| Case | Set | Model | Baseline | Final | Tokens per run |
|---|---|---|---:|---:|---:|
| `dig-stream` | tune | Astra | 1/3 | 2/3 | 371k -> 330k |
| `dig-schedules` | tune | Astra | 2/3 | 3/3 | 226k -> 187k |
| `until-empty` | tune | Haiku | 1/4 | 4/4 | 622k -> 657k |
| `investigate-named-files` | tune | Haiku | 2/4 | 2/4 | 179k -> 144k |
| `dig-approvals` | heldout | Astra | 1/3 | 3/3 | 495k -> 481k |
| `dig-compaction` | heldout | Astra | 0/3 | 2/3 | 323k -> 395k |
| `fix-until-ok` | heldout | Haiku | 2/3 | 3/3 | 532k -> 500k |

What still fails:

- `| head` and `| cut` in PowerShell: three of the four final failures. Nothing here addresses it.
- The fourth, in `dig-stream`, looks like a false alarm. The path was expanded, but the stream cut the long
  result before the grader could see it. It is still counted as a failure.

Samples are small: 2 to 4 runs per case. All `dig-*` failures at baseline were refused shell commands,
not wrong answers, and those cases do not judge whether the explanation is right.

An earlier round used looser graders and an earlier version of the fixes. Its scores are not comparable
and are not included. Rewording a tool description was tried in that round, did not change the `dig-*`
failures, and was dropped.
