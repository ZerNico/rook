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
