# Slice benchmark

The [CodeRabbit comparison](coderabbit-comparison.md) takes about nine minutes for each pull request, so one pass over the development cases takes hours. Most of what Rook misses there is lost in discovery. The investigator reads the code and never proposes the defect. The slice benchmark measures only that step, in a few minutes.

A slice is one changed hunk of a development pull request, or a window of at most 200 lines of a larger hunk. The investigator gets the slice as the only part of the change, with the prompts, tools, answer handling and candidate screening of an ordinary review. Nothing is verified and nothing is published. An answer-key item counts as proposed when a screened candidate sits at the same place by the comparison's location rule and the judge of the comparison says it describes the same defect.

## The slice set

`benchmarks/coderabbit/slices-v1.json` is fixed, so runs can be compared. It holds 72 slices from the 12 development cases and none from a held-out case.

- 62 slices cover all 97 development answer items. Items of one hunk share a slice when they fit one window.
- 70 of those items are in the missed group and 27 in the found group. The groups say whether the full review of the comparison found the item. The found group is the regression check.
- 10 slices are hunks that no CodeRabbit comment touched, picked by a recorded seed, at most one for each case. Proposals there are reported as a count of noise. They are not judged, so they are not called wrong.

The file holds paths, line ranges and item ids only. `build` makes it again from the pinned commits. It needs the network and no model.

```sh
pnpm exec vpx ./benchmarks/coderabbit/slices.ts build
```

## Running a variant

Only with authorization to send this public code to an external model. Pass the same private JSON file as for the comparison, with `baseUrl`, `model` and `apiKey`. Keep the raw results outside the repository, since they hold code excerpts and model output.

```sh
pnpm exec vpx ./benchmarks/coderabbit/slices.ts run --config <file> --raw /tmp/slice-runs/<name>.json
```

This investigates every slice, eight at a time, judges the candidates and prints a table against the stored baseline `benchmarks/coderabbit/slices-baseline.json`. It writes the scored report next to the raw file as `<name>.report.json`. The report holds ids, counts and token totals and no code.

The language and delegation variants were retired after [two development comparisons](reviewbench.md#retired-development-experiments). The runner rejects the old experiment flag rather than silently running a paid control.

Useful flags:

- `--only <ids>` takes slice ids, case ids or answer item ids, separated by commas. `--limit <n>` takes the first slices one case at a time.
- `--parallel <n>` sets how many slices run at once. The default is 8.
- `--stop-tokens <n>` is the hard stop. No slice starts unless its full allowance still fits under it, and judging stops there too. The default is 2.5 million.
- `--ledger <file>` names the running ledger. By default it is `ledger.json` next to the raw file, and every run in that directory adds to it. The stop applies to the sum, so two runs can share one limit.
- `--judge-cache <file>` names the cache of judge verdicts, by default `judge-cache.json` next to the raw file. A candidate with the same text at the same place is judged once for an item, also across runs.
- `--slice-rounds <n>` and `--slice-tokens <n>` change what one slice may use. `--descriptions <file>` gives the investigator the pull request descriptions, in the format `run.ts descriptions` writes.
- Set `ROOK_BENCHMARK_CACHE` to a private directory to keep the pinned public commits between runs instead of fetching them each time.
- `--baseline <report.json>` compares with another report. `--no-score` stops after the investigation.

A rerun with the same raw file skips slices that are done and repeats the ones a provider error interrupted. `score` judges an existing raw file again, and `compare --report <report.json>` prints the table without a model.

```sh
pnpm exec vpx ./benchmarks/coderabbit/slices.ts score --config <file> --raw /tmp/slice-runs/<name>.json
pnpm exec vpx ./benchmarks/coderabbit/slices.ts compare --report /tmp/slice-runs/<name>.report.json
```

## What one slice may use

By default a slice gets one round of tool calls and then has to answer. That is less than a group of an ordinary review gets. The reason is cost. One request for a slice takes 6,000 to 15,000 tokens, most of it instructions, repository guidance and what the tools returned. With one round the whole set costs about 2.3 million tokens. Every further round adds about a million.

So the benchmark shows whether the investigator recognises a defect that is in front of it after one look around. It does not show what a longer investigation would find. `--slice-rounds 6 --slice-tokens 130000` is about a group's share of a review. The entry point `investigateSlice` in `@rook/reviewer` uses that share when no allowance is given.

A report records the allowance and whether descriptions were given. The comparison says so when the two sides differ.

## Reading the table

The table counts only slices that finished in both runs. Gained items are proposed in the run and not in the baseline. Lost items are the other way round. Both lists are given for the missed group and for the found group.

Two runs of the same code do not propose the same items. Compare a change with the noise below before believing it.

## Baseline

Two runs of the full set on 2026-12-18, on the same code and with the default allowance, without pull request descriptions. Run A is stored as `benchmarks/coderabbit/slices-baseline.json`. To store another baseline, copy its report there and run `pnpm format`.

|                                        | Run A     | Run B     |
| -------------------------------------- | --------- | --------- |
| Missed items proposed                  | 16 of 70  | 16 of 70  |
| Found items proposed                   | 20 of 27  | 21 of 27  |
| Screened candidates                    | 69        | 75        |
| Candidates per slice                   | 0.96      | 1.04      |
| Proposals on the 10 unlabeled slices   | 2         | 3         |
| Slices whose answer could not be used  | 2         | 1         |
| Investigation tokens                   | 1,958,960 | 1,999,021 |
| Judge tokens                           | 437,429   | 502,204   |
| Wall time                              | 348 s     | 352 s     |

The totals agree and the items do not. Nine items were proposed in only one of the two runs. Eight are in the missed group, four in each direction, and one is in the found group. Twelve missed items were proposed in both runs and 20 in at least one. So a change that moves the missed group by four items or fewer is within the noise of a single run. Run a variant twice, or look at the items that moved, before reading more into it.

Six or seven of the 27 found items were not proposed. The full review found them with more rounds and a larger part of the change in view, so this is the cost of the small allowance and not a regression.

Both runs together used 4.90 million reported tokens. Three small trial runs that chose the allowance used another 0.29 million.

## Reporting uncertain defects

On December 22, 2026 we tried two changes to the investigator with Sonnet 5.6. Each slice had one tool round, up to 70,000 tokens, a 1M context window and a 128k maximum reply. The development cases were split into six for tuning and six for confirmation. Every row is a single run, scored by Sonnet 5.6. These numbers do not compare with the Opus baseline above.

| Slices | Variant | Known defects proposed | Candidates | On unlabeled slices | Investigation tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| Tuning, 37 | Default effort | 4 of 49 | 20 | 1 | 1,178,910 |
| Tuning, 37 | High effort | 9 of 49 | 28 | 0 | 1,255,263 |
| Tuning, 37 | Extra high effort | 8 of 49 | 31 | 0 | 1,499,223 |
| Tuning, 37 | High effort, new wording | 19 of 49 | 65 | 3 | 1,373,306 |
| Confirmation, 35 | Default effort | 14 of 48 | 29 | 2 | 995,218 |
| Confirmation, 35 | High effort | 15 of 48 | 37 | 3 | 1,144,425 |
| Confirmation subset, 19 | Default effort | 7 of 30 | 14 | 0 | 592,982 |
| Confirmation subset, 19 | Default effort, new wording | 10 of 30 | 32 | 0 | 611,601 |

**Reasoning effort was not kept.** The gain on the tuning slices did not repeat on the confirmation slices.

**The new wording looked promising here but was dropped after whole reviews.** The prompt asks for no guesses. The new wording said that a separate verifier rules out wrong claims, and asked for a report as soon as the investigator can name the code, a trigger and a consequence. The confirmation gain has the same direction but is smaller and within the noise of one run. That subset leaves out `pd-11571`, where the old wording already proposed all seven items, and `webpack-23443`, to save tokens. The exact combination on the tuning slices used high effort, which was not going to ship.

**What the verifier does with the extra candidates.** We drew 12 of the 65 candidates with a seeded shuffle and gave them to the ordinary verifier before a token stop. It confirmed seven, rejected two and could not decide two. One did not run. We read the source for the seven confirmed claims and found all of them supported. Six were minor, and two of those are of little practical value. The 11 checks used 600,201 tokens, so more candidates make a review with many of them noticeably more expensive.

**Whole reviews.** We then compared both wordings with Sonnet 5.6 at default effort on four held-out pull requests, `browserless-1052`, `bootstrap-vue-next-3390`, `icefall-2131` and `lofibot-244`, and on the synthetic pairs. The order and a token stop were set before any result was seen. Each pull request ran once per wording.

| Measure | Old wording | New wording |
| --- | ---: | ---: |
| Known defects found | 6 of 26 | 7 of 26 |
| Findings reported | 9 | 14 |
| Other findings judged real / uncertain / wrong | 2 / 1 / 0 | 3 / 4 / 0 |
| Reviews complete | 4 of 4 | 2 of 4 |
| Review tokens | 1,337,045 | 2,052,018 |
| Synthetic regressions found | 13 of 13 | 11 of 13 |
| Synthetic clean halves silent | 13 of 13 | 13 of 13 |

The scorer counted five for the old wording. Its judge gave no usable answer for the TorchScript finding in `icefall-2131`, which names the same defect the new wording was credited for, so we counted it by hand. The two regressions the new wording missed were repeated five times each. The old wording found 7 of 10 and the new one 5 of 10, so both miss them at times.

One more known defect is within the noise of single runs. The new wording used 53% more tokens, and most of the extra findings were uncertain. In two reviews the verifier could not settle a claim, which marked them incomplete although every changed line was covered. The product keeps the old wording. Proposing more in a slice did not carry over to clearly better reviews, so check a prompt on whole reviews before keeping it.

All of this live work used about 21 million tokens, 5.7 million of them on the whole reviews and synthetic pairs.

## The optional second look

On December 22, 2026 we also ran the optional second investigator with Sonnet 5.6 on four development pull requests, `filebrowser-3445`, `datamodel-7635`, `taranis-1300` and `proxmox-csi-701`. They hold 31 known defects. Version A is the second look as it ships, with its focused instructions and two rounds of reading. Version B used the normal instructions and six rounds. The progress log shows which look raised a claim first. Each version ran once.

| Measure | A, focused, two rounds | B, normal, six rounds |
| --- | ---: | ---: |
| Known defects found by the first look | 6 of 31 | 5 of 31 |
| Known defects added by the second look | 0 | 2 |
| Findings posted | 21 | 17 |
| Findings that repeat another one | 7 | 5 |
| Reviews complete | 3 of 4 | 2 of 4 |
| Review tokens | 3,126,792 | 2,618,311 |

**The second look mostly finds the same defects again.** Rook checked and posted them twice because it only merged claims with the same trigger text. All 12 groups of findings on one line in these runs described the same defect in other words. Rook now skips a later claim on the exact line of a finding it already confirmed. That rule comes from these 12 groups, so a second, different defect on the same line would be skipped too.

Two more defects from one run are not enough to change the default. Version B was not kept and the setting stays off. Both reviews that B left incomplete ran out of tokens while checking claims, and repeats used part of that budget. The effect of the fix on whole reviews was not measured. These runs and their scoring used about 6.4 million tokens.

## A stronger finder

On December 22, 2026 we ran the same four pull requests once more with GPT-6.3 Astra as the investigator and once with Opus 5.6. Sonnet 5.6 still verified every claim. Both used the same code, one investigator, a temporary switch that is not part of Rook, and at most 900,000 tokens per review. The Sonnet columns are the first looks of the two runs above.

| Known defects found | Sonnet, run A | Sonnet, run B | Opus | Astra |
| --- | ---: | ---: | ---: | ---: |
| `filebrowser-3445`, 9 | 3 | 2 | 4 | 6 |
| `datamodel-7635`, 8 | 2 | 1 | 0 | 6 |
| `proxmox-csi-701`, 9 | 1 | 1 | 2 | 3 |
| `taranis-1300`, 5 | 0 | 1 | 1 | 1 |
| All 31 | 6 | 5 | 7 | 16 |

Astra found every known defect that either Sonnet run found, second looks included, and nine more. It posted 28 findings. 17 matched a known defect, six more were judged real, five uncertain and none wrong. Two reviews ended incomplete. `taranis-1300` stopped on a provider error before it covered the change, and `proxmox-csi-701` ran out of tokens while checking claims.

Opus did about as well as Sonnet. It posted 15 findings. Seven matched a known defect, three more were judged real, four uncertain and one wrong. Astra also found all seven of those defects. All four Opus reviews completed. On `datamodel-7635` Opus proposed one claim, which verification ruled out.

Astra is the largest difference in any of these experiments, and it comes from the model that looks for defects, not from prompts or passes. A more expensive model of the same family did not show it. Astra and Opus had one run each on four development cases. The answer key comes from CodeRabbit. If CodeRabbit used related models, that would favor Astra. We do not know whether it did. The Astra reviews used 2.5 million tokens including estimates and their scoring 0.5 million. The Opus reviews used 2.1 million and their scoring 0.2 million.
