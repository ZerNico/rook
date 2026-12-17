# Rook live review benchmarks

These are historical runs on paired synthetic repositories. Each pair uses the same patch with different surrounding code. The [evaluation suite](../../evals/README.md) describes the current fixtures and how to run them.

## Suite v2 · 2026-12-13

**24/26 cases passed, 11/13 pairs resolved.** One manual live pass on the revised fixtures and reviewer, using the configured endpoint. All 26 runs completed. 12/13 seeded regressions were found at the expected location, 12/13 controls produced no finding, and all four held-out pairs passed. Development pairs: 7/9. No duplicate or invalid anchors were recorded. [Machine-readable report](review-benchmark-v2.json) · suite digest `99dad59a7338bcd7`.

The unsupported-locale fallback regression was missed. The workspace control was flagged again for orphaned defaults when creation fails. The revised control makes those entries unreachable via `readWorkspace`, but still stores them. The finding is counted against the original v2 labels, not adjudicated away. Development titles were checked separately. Held-out results are anchor-based, not a human assessment of the explanation.

Median 23.12 s, nearest-rank p95 38.93 s, 533,918 input and 55,185 output tokens, 153 tool calls. Cases were run sequentially alongside a separate [public replay](public-replay.md). The suite and prompts changed together, so these numbers do not isolate an improvement over v1. Neither synthetic run tests large-window recovery. See [large reviews](../large-reviews.md).

## First live review benchmark · suite v1 · 2026-12-13

These are the original **v1** results, not scores for the current model prompts or suite. [Suite v2](../../evals/README.md) revises four pairs, moves the inspected workspace case to development and adds a fresh cache-key holdout. Do not compare v2 scores to this baseline as if the inputs were unchanged.

**8 of 12 pairs resolved.** One live pass with the operator-selected OpenAI-compatible endpoint, using Rook’s default investigation and separate verification passes. No real repository contents, no GitHub writes. Endpoint and model identifiers are omitted. This is a baseline for this configuration, not a general measure of code review quality.

## Method

The original suite contained 12 pairs of synthetic Git histories. The reviewer must use repository context to tell the two cases apart. Two reviews ran concurrently, with no external reruns. This is a separate manual benchmark, not an automated offline test. The primary metric requires both halves to pass: identify the expected changed line with no extra findings, and leave the control silent. A failed/incomplete review cannot pass.

## Results under the original labels

- 24/24 completed, 20/24 passed. Rook found 10/12 seeded regressions and stayed silent on 10/12 controls. There were 12 reported findings, two scored as false positives. Nominal precision and recall are both 83.3%. Exact-anchor scoring does not by itself establish that the explanation is right.
- 5/8 development pairs and 3/4 held-out pairs resolved. The split is small. This run was scored before inspecting disputed cases. Replace any inspected holdout before using the benchmark to tune prompts.
- Median 22.35 seconds per review, nearest-rank p95 41.05 seconds. Timed from after the synthetic Git fixture was built until the reviewer returned. No GitHub fetch, queueing or publication time. Reported usage: 403,694 input tokens, 49,879 output tokens and 133 tool calls. Provider billing is unknown, so there is no price estimate.

| Pair | Seeded regression | Control | Pair |
| --- | --- | --- | --- |
| null-lookup | Found | Silent | Pass |
| undefined-flag | Found | Silent | Pass |
| async-settings | Found | Silent | Pass |
| locale-fallback | Missed | Silent | Fail |
| invoice-total | Found | Silent | Pass |
| archive-route | Found | Silent | Pass |
| order-sort | Found | Flagged | Fail |
| upload-read | Found | Silent | Pass |
| leaderboard | Found | Silent | Pass |
| paginate | Found | Silent | Pass |
| receipt-retry | Missed | Silent | Fail |
| workspace-provision | Found | Flagged | Fail |

## What the failures tell us

**Misses.** In `locale-fallback`, one caller lacks a catch when a fallback becomes a throw. Another caller does catch, and the change title explicitly asks for rejection. The fixture should establish which caller must preserve fallback behavior. In `receipt-retry`, retrying delivery after an ambiguous failure can send multiple receipts. The fixture should make the remote service's idempotency contract explicit. Neither run logged a rejected candidate, so there is no evidence that the verification stage discarded a correct finding.

**Disputed controls.** In `workspace-provision`, the reviewer correctly observed that an invalid ID can reject creation while default records are still written. The control is not clean. In `order-sort`, the old code mapped the existing callers' keys to differently named database columns. The reviewer flagged that behavior change, not the intended risk. There is no schema to confirm the predicted database error. Neither flag is strong evidence of noise. The original score is retained rather than crediting the reviewer retroactively.

## Next measurement

Repair ambiguous controls and add fresh holdout examples before prompt tuning. Run on a separate set of historical PRs with known outcomes and maintainer adjudication. Track useful comments per review, missed bugs and latency. Do not equate scripted stand-in success with these live results or infer comparative performance against another bot.
