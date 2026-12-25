# Recurring-failure eval results

## 2026-12-24, current graders

Suite 5d27b8452a7d, after review tightened the graders: investigations must read source paths, the job
queue must be taken one job at a time, searches must name the right folders and pattern, and colors must
be valid. Every case ran twice on `anthropic:claude-haiku-5-5:low` only. Baseline is main at 156f7857e,
final is 645ae56d8. The runs were made with suite 5b9fc5d360d1. Its last changes were applied by grading the
saved tool calls again, which turned one baseline pass into a failure. The search path fix also became
stricter after these runs.

| Set | Baseline | Final | Shell commands refused |
|---|---:|---:|---:|
| `tune` | 21/24 | 23/24 | 0/34 -> 0/39 |
| `heldout` | 14/14 | 14/14 | 0/45 -> 0/43 |
| `control` | 10/10 | 10/10 | 0/2 -> 0/2 |

- `until-empty` went from 0/2 to 2/2. It is the only case that improved.
- `dig-schedules` passed 1/2 on both sides: one run each read source four times and the grader wants five.
- Haiku had no refused shell command on either side, so this round says nothing about the search path
  fix. Its regression test covers it, and the Astra runs below are where the failure showed up.
- Two runs per case is too few to call the totals a real difference.

## 2026-12-24, earlier graders

Not comparable with the table above.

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
