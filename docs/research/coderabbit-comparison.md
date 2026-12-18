# CodeRabbit comparison

This benchmark asks a simple question about real code. When CodeRabbit pointed out a defect and the author then fixed it, does Rook find the same defect on the same commit? It also checks whether Rook's own findings are right, and what a review costs. It is the baseline for a later prompt review, so no prompt or engine code was changed for it. [Machine-readable report](coderabbit-comparison.json) · [dataset](../../benchmarks/coderabbit/cases.json) · [runner](../../benchmarks/coderabbit/run.ts)

## Run of 2026-12-18

**Rook found 11 of 152 addressed defects (7.2%).** 10 of 97 on the development cases and 1 of 55 on the held-out cases. Of the 20 findings Rook reported, the judge found none wrong and 3 uncertain, so precision is between 85% and 100%. 15 of 20 reviews completed and none failed. One live pass with the operator's saved provider and the server's default limits. No GitHub writes.

Five of the eleven matches come from one pull request that committed unresolved merge conflict markers. Without it, recall is 6 of 145 (4.1%).

| Measure | Value |
| --- | ---: |
| Reviews complete / incomplete / failed | 15 / 5 / 0 |
| Recall, development cases | 10 / 97 (10.3%) |
| Recall, held-out cases | 1 / 55 (1.8%) |
| Recall over complete reviews only | 5 / 115 (4.3%) |
| Findings reported | 20 |
| Findings matching an answer-key item | 11 |
| Other findings judged real / uncertain / wrong | 6 / 3 / 0 |
| Median review time | 205 s |
| Median reported tokens per review | 571,852 |
| Median requests / tool calls | 28 / 41.5 |
| All reviews together | 15.1M input and 0.5M output tokens, 88 minutes |

### Recall by kind of defect

| Kind | Development | Held-out |
| --- | ---: | ---: |
| Logic and wrong behavior | 4 / 64 | 0 / 33 |
| Error handling | 0 / 12 | 1 / 6 |
| Concurrency | 0 / 5 | 0 / 5 |
| Resource leaks and unbounded use | 0 / 6 | 0 / 3 |
| Data integrity | 1 / 3 | 0 / 2 |
| Crashes | none | 0 / 5 |
| Security | none | 0 / 1 |
| Build breaks | 5 / 7 | none |

By language: Go 7 of 33, Rust 2 of 36, JavaScript 2 of 14, Python 0 of 37 and TypeScript 0 of 32.

### Per pull request

| Case | Split | Language | Files | State | Found | Findings | Tokens | Time |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |
| [proxmox-csi-plugin #701](https://github.com/sergelogvinov/proxmox-csi-plugin/pull/701) | dev | Go | 10 | complete | 1 / 9 | 2 | 574,755 | 215 s |
| [ragflow #22493](https://github.com/infiniflow/ragflow/pull/22493) | held-out | Go | 8 | complete | 0 / 3 | 0 | 339,013 | 82 s |
| [meshery #24666](https://github.com/meshery/meshery/pull/24666) | dev | Go | 16 | complete | 0 / 5 | 0 | 685,049 | 189 s |
| [filebrowser #3445](https://github.com/gtsteffaniak/filebrowser/pull/3445) | dev | Go, Vue | 49 | complete | 1 / 9 | 1 | 339,984 | 186 s |
| [pd #11571](https://github.com/tikv/pd/pull/11571) | dev | Go | 49 | incomplete | 5 / 7 | 6 | 145,281 | 96 s |
| [skim #1226](https://github.com/skim-rs/skim/pull/1226) | dev | Rust | 60 | incomplete | 0 / 4 | 0 | 2,011,229 | 543 s |
| [tuliprox #1006](https://github.com/euzu/tuliprox/pull/1006) | dev | Rust | 29 | complete | 1 / 10 | 2 | 1,143,244 | 441 s |
| [rustrak #611](https://github.com/rustrak/rustrak/pull/611) | dev | Rust | 45 | incomplete | 1 / 11 | 2 | 977,488 | 308 s |
| [gosub-engine #1635](https://github.com/gosub-io/gosub-engine/pull/1635) | held-out | Rust | 12 | complete | 0 / 3 | 0 | 531,657 | 169 s |
| [temps #2125](https://github.com/gotempsh/temps/pull/2125) | held-out | Rust | 42 | complete | 0 / 8 | 1 | 2,363,498 | 770 s |
| [icefall #2131](https://github.com/k2-fsa/icefall/pull/2131) | held-out | Python | 3 | complete | 0 / 9 | 0 | 527,632 | 337 s |
| [datamodel-code-generator #7635](https://github.com/datamodel-code-generator/datamodel-code-generator/pull/7635) | dev | Python | 13 | incomplete | 0 / 8 | 0 | 246,918 | 195 s |
| [taranis-ai #1300](https://github.com/taranis-ai/taranis-ai/pull/1300) | dev | Python | 13 | complete | 0 / 5 | 0 | 148,207 | 78 s |
| [geoai #1049](https://github.com/opengeos/geoai/pull/1049) | held-out | Python | 25 | complete | 0 / 15 | 2 | 1,107,524 | 315 s |
| [orval #4642](https://github.com/orval-labs/orval/pull/4642) | dev | TypeScript | 44 | complete | 0 / 3 | 1 | 853,993 | 262 s |
| [gauzy #12234](https://github.com/ever-co/gauzy/pull/12234) | dev | TypeScript | 32 | complete | 0 / 15 | 0 | 2,204,599 | 491 s |
| [browserless #1052](https://github.com/microlinkhq/browserless/pull/1052) | held-out | JavaScript | 8 | complete | 1 / 3 | 1 | 91,531 | 50 s |
| [bootstrap-vue-next #3390](https://github.com/bootstrap-vue-next/bootstrap-vue-next/pull/3390) | held-out | TypeScript | 12 | complete | 0 / 7 | 0 | 165,184 | 107 s |
| [webpack #23443](https://github.com/webpack/webpack/pull/23443) | dev | JavaScript | 34 | complete | 1 / 11 | 2 | 570,382 | 288 s |
| [open-pencil #2195](https://github.com/open-pencil/open-pencil/pull/2195) | held-out | TypeScript | 33 | incomplete | 0 / 7 | 0 | 573,321 | 158 s |

The five incomplete reviews stopped for different reasons. pd reached the limit of six verifications. skim and rustrak used up the share of tokens the scheduler gives investigation. datamodel-code-generator hit the output limit and asked for more context than it could get. open-pencil asked for more context and then ran out of tokens.

## Why Rook missed

**Rook proposed very few issues.** Across 20 pull requests the investigation produced 24 candidates in total, and 9 reviews produced none. Only two missed defects ever became candidates. One hit the verification limit and verification ruled out the other. Everything else was never proposed. The main gap is in what the investigation reports, not in verification and not in coverage.

| Why the defect was missed | Items |
| --- | ---: |
| Covered, file opened with a tool, not reported | 92 |
| Covered in the diff, not opened, not reported | 25 |
| A finding at the same place described a different problem | 11 |
| Outside coverage (review stopped before the file) | 10 |
| Found, then discarded by verification or the verification limit | 2 |
| No added line in the range, so Rook could not comment there | 1 |

What the misses have in common:

- **Recovery and failure paths.** Most error-handling misses are about what happens after something fails: an exit code after a successful retry, recovery output that omits a step, a cancelled task whose state is cleared, a failed request that looks like empty data. Rook reads the happy path closely and rarely follows the failure branch to its end.
- **Concurrency and lifetime.** None of the ten concurrency defects or nine resource defects were found. They involve a second actor or a later moment: a concurrent writer, a stale timer, a late promise, a reference held after eviction. The verifier can only confirm what the investigator proposes, and these were never proposed.
- **Contract and edge-case logic.** Many logic misses depend on a rule stated elsewhere, such as an HTTP caching directive, an SVG rendering rule, a numeric range or a reference implementation that the new code replaces. Rook rarely compares new code against such a contract.
- **Large single files.** On the SVG code in a 25,000-line parser in webpack and the formula engine in gauzy, Rook read the right regions but reported at most one issue. Several misses sit next to a finding about a different problem.
- **Budget stops on medium-sized changes.** Ten misses were never covered because the review stopped early. datamodel-code-generator is the clearest case: all eight defects sit in one 580-line Python file that the review could not finish.

Two findings were close to answer-key defects but outside the location rule, so they are not credited. In pd, Rook reported the conflict markers in a workflow file that CodeRabbit's comment on another workflow file also names. In geoai, Rook reported that cancelling an operation leaves an aborted client in use, the same kind of defect CodeRabbit raised in a different dialog.

## Findings Rook reported beyond the answer key

Of the nine findings that matched no answer-key item, the judge found six real and three uncertain. Examples of the real ones are a test fixture that does not compile in proxmox-csi-plugin, a tolerance that rewrites `matrix(.9 0 0 .9 0 0)` as `scale(1)` in webpack, a user agent check that treats some real phones as bots in rustrak, and a shell loop that skips the last line without a trailing newline in temps. The three uncertain findings needed code outside the excerpts the judge saw. Two findings were close to comments CodeRabbit raised that the author did not address.

CodeRabbit also left 34 inline comments on these commits that the authors did not address. They are listed in the dataset as context and were not scored.

## Method

**Selection.** Public repositories with a clear license and at least 150 stars. Pull requests merged in 2025 or 2026 where CodeRabbit left inline comments and later edited them to say they were addressed in a commit. For each pull request we took the commit CodeRabbit reviewed when it made most of those comments, and the merge base with the target branch. Five languages and between 3 and 60 changed files.

**Labels.** Each addressed comment was read and labeled by hand. 152 describe a real defect and form the answer key, each with a short paraphrase in our own words, a category and a link to the comment. 47 were excluded with a recorded reason: 30 concern tests only, 9 documentation, 4 performance, 2 benchmark scripts and 2 message wording. Only CodeRabbit's own "addressed" marker was used as evidence of a fix. Labels were fixed before any review ran.

**Split.** The 20 cases were split into 12 development and 8 held-out cases by a seeded shuffle, also before any review ran. The seed is in the dataset module and a test checks that the stored split matches it. Do not read held-out transcripts when tuning prompts.

**Reviews.** The runner fetches each pinned head and base into an isolated bare repository and never checks out or runs the code. It calls the reviewer the way the server does: default limits of 4 million tokens, 240 requests, 400 tool calls and 3600 seconds, every limit adaptive, the PR title and the repository's own settings from the trusted base. It asks the provider for its model limits as the server does when a profile is tested. Cases run one after another, with a hard stop for the whole run at 40 million reported tokens. The run used 15.6 million.

**Scoring.** A finding is compared with an answer-key item only when it is in the same file and within ten lines of the item or inside the same diff hunk. A judge model on the same provider then decides whether the two texts describe the same defect. Neither text says which tool wrote it, the order is decided by a seeded coin, and the judge sees our paraphrase rather than CodeRabbit's comment. Findings that match nothing are judged on their own against the diff and the code at the head, as real, wrong or uncertain. For every missed item the scorer records whether the file was covered, whether the model opened it, whether a discarded candidate named it and whether a finding sat at the same place. The judge used 51 requests and 122,319 tokens, and every answer parsed.

## Limitations

- **CodeRabbit is the reference, not the truth.** The answer key holds what CodeRabbit raised and the authors accepted. CodeRabbit misses defects too, and an author can fix a comment without agreeing with it. Recall here means agreement with fixed CodeRabbit comments.
- **The selection favours CodeRabbit.** Every pull request was chosen because CodeRabbit had addressed comments on it, often many. This sample cannot compare the two tools on arbitrary pull requests.
- **One pass, small sample.** Twenty pull requests and a single run. Model variance is not measured, and the held-out set has only 55 items.
- **The location rule is strict.** A correct finding on another line or file of the same defect is not credited. Two such cases are described above.
- **Rook reports at most six verified findings per review by default.** 13 answer keys have more items than that. The cap bound only once, in pd, because no other review produced more than two candidates.
- **The judge is a model.** It decides both matches and validity from excerpts. Its reasons are in the JSON report for checking.

## Reproduction

The preflight fetches every case and checks the merge base and which answer-key lines Rook could comment on. It needs the network but no model.

```sh
pnpm exec vpx ./benchmarks/coderabbit/run.ts preflight
```

Only with authorization to send this public code to an external model, pass a private JSON file with `baseUrl`, `model` and `apiKey`, or set `ROOK_MODEL_BASE_URL`, `ROOK_MODEL` and `ROOK_MODEL_API_KEY_FILE`. Keep the raw results outside the repository, since they hold code excerpts and full model output.

```sh
pnpm exec vpx ./benchmarks/coderabbit/run.ts review --config <file> --raw <raw.json> [--dev | --held-out | case ...]
pnpm exec vpx ./benchmarks/coderabbit/run.ts score --config <file> --raw <raw.json> --report <report.json>
```

A rerun of `review` skips cases already in the raw file. The offline tests use synthetic repositories, a scripted provider and stub judges.
