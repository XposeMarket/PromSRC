# Recurring-failure eval results

## 2026-12-24

Windows 11, preview gateway, `openai_codex:gpt-6.3-astra:medium` (Astra) and
`anthropic:claude-haiku-5-5:low` (Haiku). Baseline is main at da51144e9. Final is the same code plus
the tool fixes in the pull request that added this file. The four `dig-*` cases ran on Astra only.

| Set | Baseline | Final |
|---|---:|---:|
| `tune` | 43/50 | 50/50 |
| `heldout` | 26/28 | 27/28 |
| `control` | 20/20 | 20/20 |

Every case not listed here passed every run both times.

| Case | Set | Model | Baseline | Final | Tokens per run |
|---|---|---|---:|---:|---:|
| `dig-stream` | tune | Astra | 1/3 | 3/3 | 348k -> 380k |
| `dig-compaction` | heldout | Astra | 1/3 | 3/3 | 322k -> 396k |
| `dig-approvals` | heldout | Astra | 3/3 | 2/3 | 464k -> 434k |
| `until-empty` | tune | Haiku | 0/4 | 4/4 | 471k -> 780k |
| `investigate-named-files` | tune | Haiku | 3/4 | 4/4 | 169k -> 142k |

- `until-empty` costs more because the work now gets finished instead of stopping early.
- `fix-until-ok` (heldout) passed 3/3 for both models before and after, with about 11% fewer tokens.
- The one final failure passed the search pattern to `rg` twice, once as a file name.

These are small samples: 2 to 4 runs per case. The held-back gain is one run out of 28, which is not
proof on its own. Cases that passed at baseline guard against regressions; they are not fixes.
Rewording a tool description was also tried. It did not change the `dig-*` failures and was dropped.
