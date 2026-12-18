# Rook evals

Paired regression/clean cases on synthetic Git histories, a deterministic offline stand-in model, and a scorer. Nothing here talks to a network, GitHub or a real model unless you pass `--live`.

**The central design.** Each pair has one change that is byte-identical in both halves. Only unchanged code elsewhere differs: a caller that guards the result and one that does not, a middleware mounted one level up or not, an idempotency key in a callee or not. A reviewer that looks only at the diff must give both halves the same answer, so it cannot get both right. Rook can only resolve a pair by using its repository tools.

## What is for what

| Use | What | Meaningful for model quality? |
| --- | --- | --- |
| **Quality measurement** | The 13 pairs in `pairs/` (26 cases), run with `--live` against a real endpoint. | Yes, once calibrated. They are designed for it: realistic small changes, neutral titles, no labels in any path, text or commit message, and tests that enforce those properties. The [first live run](../docs/research/review-benchmark.md) scored suite version 1. See [Suite versions](#suite-versions) before comparing anything to it. Treat results as exploratory, not calibrated. |
| **Scripted pipeline check** | The same 26 cases with the offline stand-in (`pnpm exec vpx ./evals/run.ts`, `evals.test.ts`). | **No.** It shows that tools, policy, validation, verification, scoring and replay work end to end and that the pairs are well formed. The stand-in is hand-written to recognize exactly these bug shapes. A pass says nothing about any model. |
| **Scripted pipeline scenarios** | `scenarios.ts` (`--scenarios`). Fixed, deliberately misbehaving models: invented anchors, duplicates, wrong anchors, verifier rejections, a model that never stops, a provider outage. | **No**, and they refuse `--live`. They exist to test the scorer and the review pipeline's validation, not any reviewer. |

### Development and held-out split

Pairs are split by `heldOut` (set on the pair, so both halves agree): 9 development pairs and 4 held-out pairs, the held-out ones in four different bug classes (`undefined-flag`, `archive-route`, `paginate`, `cache-key`).

- **Development pairs** are for iterating on prompts, tools and policy.
- **Held-out pairs** are only scored. Do not read their transcripts to tune prompts; if you do, move the inspected pair to development and add a new held-out pair. `workspace-provision` was moved this way in version 2.
- `--dev`, `--held-out` and `--pair <id>` select subsets. Every report prints pairs resolved overall, for dev and for held-out, and regressions found versus clean halves left silent.

The split means something for a live model. For the stand-in it is only a weak check: the detectors were written by the same author as the pairs. The held-out pairs use different identifiers and shapes than the development pairs, but they are not blind.

### The headline metric

A **pair is resolved only when both halves pass**: the regression found at its anchor with no false positive, and the clean half silent and complete. Reporting found/missed counts alone rewards a reviewer that flags everything. The diff-only baseline in the tests shows this: it finds 12/12 regressions and resolves 0/12 pairs.

## Pairs

| Pair | Bug class | Split | What the same change does |
| --- | --- | --- | --- |
| `null-lookup` | null-return | dev | A lookup returns `null`; a caller dereferences it, or guards it. |
| `undefined-flag` | null-return | held-out | A lookup returns `undefined`; a caller reads `.enabled`, or uses `?.`. |
| `async-settings` | sync-to-async | dev | A loader becomes `async`; a caller uses the result without `await`, or awaits it. |
| `locale-fallback` | new-exception | dev | A fallback `return` becomes a `throw`; a caller has no `try`, or catches. A note in both halves says which kinds of callers must not fail on a tag. |
| `invoice-total` | renamed-property | dev | A summary field is renamed; an importing module still reads the old name, or never used it. A same-named field in an unrelated module is a distractor in both halves. |
| `archive-route` | removed-auth-check | held-out | A route drops its auth middleware; the router is mounted without auth, or under `requireUser`. |
| `order-sort` | sql-injection | dev | An allowlist of real column names is replaced by interpolation into SQL; a handler passes `req.query`, or every caller passes a literal column. Every sort key in use is already a column name, so the change alone breaks no existing caller. |
| `upload-read` | path-traversal | dev | `basename()` is dropped before a file read; a handler passes `req.params`, or callers pass fixed names. |
| `leaderboard` | shared-mutation | dev | A copy-then-sort becomes an in-place sort; a caller passes its long-lived array, or a fresh `filter` result. |
| `paginate` | dropped-default | held-out | A `size ?? 20` fallback is removed; a caller omits `size`, or passes it. |
| `receipt-retry` | non-idempotent-retry | dev | A send is wrapped in a retry helper; the sender has no idempotency key, or has one. A note in both halves states the mail service's de-duplication contract and that a delivered message can still return an error. |
| `workspace-provision` | ordering-dependency | dev | Sequential awaits become `Promise.all`; the second step reads state the first writes, or does not. Creation can reject in both halves; the clean half's default records are only readable through an existing workspace, so a failed creation leaves nothing reachable. |
| `cache-key` | narrowed-key | held-out | A cache key built from a scope and an id becomes the id alone; another caller passes a different scope (separate id sequences), or every caller passes the same one. |

The first two pairs keep their names, order and anchors: `packages/reviewer`, `apps/cli` and `apps/server` tests import `cases[0..3]`, `heuristicModel`, `scripted-provider` and `repo`.

## Layout

| Path | Purpose |
| --- | --- |
| `cases.ts` | The ordered list of pairs. Exports `cases`. |
| `pair.ts` | `EvalCase`, `definePair` (builds both halves from one definition and computes the anchor line from a literal), `lineOf`. |
| `pairs/*.ts` | One standalone file per pair. Copy one to add a pair; no other file knows about its contents. |
| `repo.ts` | Builds throwaway repositories in a temp directory (isolated Git config, fixed dates). |
| `scripted-provider.ts` | A local OpenAI-compatible `/chat/completions` server on `127.0.0.1` that records every request. |
| `standin/` | The deterministic tool-based stand-in model (below). |
| `heuristic-model.ts` | Stable entry point: `heuristicModel` (the default stand-in), `makeStandin`, `nullReturns`, `unguarded`. |
| `suite.ts` | Suite version, its history and content digests. |
| `report.ts` | Machine-readable run report (`--report`), built from an allowlist of counts, times and fixed names. |
| `score.ts` | Runs a case through `reviewWith` and scores found, missed, false positives, invalid anchors, duplicates, rejected claims, completeness, time and usage. `scorePairs` and `formatPairs` add pair resolution, split and class summaries. |
| `scenarios.ts` | Scripted pipeline scenarios and the helper that checks their expected scores. |
| `run.ts` | CLI runner. |
| `evals.test.ts`, `report.test.ts` | Offline tests for all of the above. |

### Adding a pair

1. Copy a file in `pairs/` and write `shared` (files before the change in both halves), `change` (the identical change), `anchor` (an added line, found by a literal that appears on exactly one line), and the two surrounding-code variants `regression` and `clean`.
2. Import it in `cases.ts` and add it to the list. Put new pairs after the existing ones.
3. Run `pnpm exec vp test run evals`. The tests check for identical Git diffs, an anchor on an added line, no label words or case names in anything a model reads, and that the unchanged parts of changed files are identical in both halves.
4. Mark it `heldOut: true` only if it is meant to stay unseen. Use a new bug class where you can; a pair that only repeats an existing class adds little.

The stand-in needs a detector to pass a new bug class; that is expected, and a missing detector shows up as a failing pair.

## The offline stand-in

`standin/model.ts` answers Rook's real model requests (investigation turns, the structured result, verifier turns). It receives only the request messages and tool results, never a case, an expected anchor or a fixture identifier. It decides in two steps:

1. `find`: look for a bug shape in the numbered diff (for example "an added `throw` replaces a `return`").
2. `check`: spend tool calls (`searchCode` for callers, `readFile` for the surrounding code) and decide from the results. Until a call has been answered it asks for it and says nothing. If the code around the callers shows a guard, it stays silent.

The verifier re-derives each claim from its own tool calls in a fresh conversation. It confirms only what it can reproduce.

Eleven detectors live in `standin/detectors/`, one file per bug class. `standin/rules.ts` lists them.

Tests enforce that the stand-in:

- imports nothing from `cases`, `pairs`, `score`, `scenarios` or `run`, and mentions no case or pair name;
- sends models no case name, bug class or expectation;
- gets the same scores when pull request titles are replaced;
- fails every clean half when it is tool-less (diff-only investigator, confirm-everything verifier);
- gets every pair right when a diff-only investigator is paired with the tool-based verifier, which shows verification removing false positives;
- flags each change against the regression surroundings and stays silent against the clean ones (the swapped-context test).

## Commands

```sh
pnpm exec vpx ./evals/run.ts                 # offline stand-in, all pairs, no network
pnpm exec vpx ./evals/run.ts --dev           # development pairs only
pnpm exec vpx ./evals/run.ts --held-out      # held-out pairs only
pnpm exec vpx ./evals/run.ts --pair paginate # one pair (repeatable)
pnpm exec vpx ./evals/run.ts --report out.json  # also write a machine-readable report (never overwrites)
pnpm exec vpx ./evals/run.ts --scenarios     # scripted pipeline scenarios
pnpm exec vpx ./evals/run.ts --list          # pairs, bug classes and split

# Opt-in live run: sends only the synthetic fixture code to the configured endpoint.
ROOK_MODEL_BASE_URL=... ROOK_MODEL=... ROOK_MODEL_API_KEY_FILE=... pnpm exec vpx ./evals/run.ts --live --dev

pnpm exec vp test run evals
pnpm exec tsc -p evals
pnpm exec vp lint evals && pnpm exec vp fmt --check evals
```

`--live` is the only path that leaves the machine. It sends fixture source and titles, never a real repository. It prints neither the endpoint nor the model name, and error output is reduced to a class (`aborted`, `timeout`, `configuration`, `provider`, `other`) because provider errors can quote URLs, request fragments or credentials. Invalid settings are reported without echoing their values.

### Report file

`--report <file>` writes JSON after the run (also after an interrupt, with `finished: false`). The file is created before the first case, so an unusable or existing path fails before anything is spent, and an existing file is never overwritten. The report holds: schema version, time, suite version and digest, `mode` (`scripted-offline` or `live`), the selection, totals (cases, passed, pairs resolved, regressions found, clean halves silent, total, median and nearest-rank p95 milliseconds, token sums, tool calls, cases without reported usage) and, per pair and per case, the counts the console shows plus milliseconds, tokens, tool calls and an error class. It never contains prompts, fixture source, model output, error text, the endpoint, the model name or key file paths. Compare reports only when `suite.version` and `suite.digest` match.

## Suite versions

Scores are comparable only within one suite version. `suite.ts` holds the version and a content digest over every fixture, title, anchor and split; a test pins the digest, so changing a fixture without bumping the version fails.

**Version 2** (current) revises the pairs that the first live run (version 1) left disputed or ambiguous, without naming the risk or the label in anything a model reads:

- `order-sort`: the old lookup mapped keys to differently named columns, so every existing caller broke when the lookup went away. The allowlist now holds real column names and a schema file is present, so the change breaks no existing caller and the remaining question is whether request data reaches SQL.
- `workspace-provision`: the clean half could leave default records for an id whose creation rejected. Its defaults are now only readable through an existing workspace. The pair moved to development because its transcript was inspected.
- `locale-fallback` and `receipt-retry`: a note in the repository, identical in both halves and before and after the change, states which callers must not fail on a tag and the mail service's de-duplication contract. The notes contain no labels and do not say which half is which.
- Added held-out `cache-key`, a bug class no other pair covers, written independently of the version 1 failures. `undefined-flag`, `archive-route` and `paginate` are byte for byte unchanged (digests are pinned in the tests).

**The scores in the [first benchmark](../docs/research/review-benchmark.md) belong to version 1 and are not results for version 2.** Those pairs, labels and one held-out pair no longer exist as they were. Use a separate live run for version 2. Do not average, subtract or chart across versions. The offline stand-in is unaffected by this: it measures nothing about a model in either version.

## Limitations

- **The stand-in is not a model.** Eleven regex-and-tool rules, each shaped around these pairs. It measures nothing about review quality and passing 26/26 only means the pipeline and fixtures are consistent. Its rules are lexical: it sees taint as `req.query`, copies as a call expression, a guard as a `try` or `?.` in a small window, and idempotency as the word `idempoten`. Real code that varies the idiom will not match, and a detector that is too loose would flag the clean halves, which the tests would catch only for these fixtures.
- **Verification is not independent here.** The stand-in verifier runs the same rules as the investigator, so it exercises the verification plumbing (refute, confirm, budget, scoring) but not the independence of two different reasoners.
- **Version 2 has few live runs.** The [CodeRabbit comparison](../docs/research/coderabbit-comparison.md#synthetic-pairs-and-the-three-clean-halves) ran it a handful of times while tuning prompts. The last run resolved all 13 pairs. Earlier ones failed three clean halves, and reading them showed that the clean half of `workspace-provision` still holds a small real issue: default records stay behind for an id whose creation fails. A reviewer that reports it is right, so fix or replace that pair before treating its score as a measure. A pair can still be too easy, too hard or ambiguous.
- **Thirteen pairs is small.** One pair is one trial per bug class. A resolved-pair rate has wide error bars; four held-out pairs are only a smoke check. Repeat live runs and report variance before comparing models.
- **Anchors are strict.** A finding counts only if it is on the exact path and line. A correct finding on a neighboring added line counts as a miss plus a false positive. Several pairs have two plausible added lines (a signature and a body line); the anchor is the line that carries the behavior.
- **Synthetic code is small and tidy.** Each fixture has a handful of files, one real distractor at most, and no build tooling, tests or history. Real repositories are bigger and noisier.
- **Held-out is by convention.** Nothing stops anyone reading held-out fixtures, and the stand-in's author wrote both sides.
- **Only the diff-visible bug shapes are covered.** All pairs are single-commit, text-only, TypeScript-like changes with callers elsewhere in the repository. Deletions-only changes, renames, binary files, multi-commit histories and moving bases are covered by the reviewer tests, not by these cases.
