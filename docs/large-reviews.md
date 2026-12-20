# Large reviews: context windows and coverage

A context window limits **one request**. A review budget limits **one pass**. Rook can split a large change across many requests and still run out of budget. See [model limits](configuration.md#model-limits), [review limits](configuration.md#review-limits) or [how to continue an incomplete review](reviews.md#continue-an-incomplete-review).

## Operating limits

**Per request.** Rook uses the [model profile](#model-profile) for the normalized endpoint and exact model. Without an override or a detected window it assumes 32,768 tokens. The default reply allowance is `min(4096, floor(window / 8))`. A successful request doesn't establish the actual gateway limit. Enter that limit if you know it.

**Reply limit.** The reply allowance is sent with every request as its output limit. A model that reasons before it answers spends the same limit on its reasoning, so a reply can end with nothing in it. Who set the limit decides what Rook does about that:

- **You set an output limit.** Rook never asks for more.
- **The endpoint reports an output maximum.** The allowance becomes one eighth of the window, up to 16,384 tokens and up to that maximum. A request can use free space beyond that reserve, up to the smallest of the reported maximum, half the context window and 65,536 tokens.
- **Nobody stated one.** Rook starts with the default allowance. After the first reply that is cut at the limit it lets a request use free space up to half the window or 65,536 tokens, whichever is smaller, and asks again when the larger reply fits. If the window has no free room for that request, the allowance itself can double after a cut, up to a quarter of the window or 16,384 tokens, whichever is smaller, and older tool results are compacted sooner to make space. The first request with a larger limit is a try. If the provider fails it, Rook returns to the limit that worked and keeps it for the rest of the review.

A cut reply that got a larger limit is asked again and costs one extra request. Group sizes still follow the default allowance or your own limit, so a larger reply limit does not make groups larger.

**Per pass.** The default capture limits are 400 eligible files, 2,000,000 bytes of patches overall and 1,500,000 bytes per patch. They don't depend on request size. A size cutoff makes a review incomplete. A policy exclusion does not. Coverage counts the admitted diff, so inspect skipped files too. A changed line clipped beyond 16,000 characters doesn't count as fully reviewed.

**Splitting work.** Rook splits oversized patches by hunk and line range, preserving original Git coordinates. Groups run sequentially in fresh conversations and share the pass's request, tool, time and token limits. The planner estimates three UTF-8 bytes per token, initially targets 55% of usable context and reserves at least 512 tokens as a safety margin. If the provider rejects a request for length, Rook can compact older tool results or retry smaller groups. It allows up to four split levels and 12 context recoveries across a run. A final cross-group analysis runs when coverage and budget permit. Otherwise Rook uses the individual summaries.

**Cost.** Every request, including a retry or a final answer, counts against the same pass. Rook checks the estimated input and limits the reply to the space left. The provider can report more input than estimated, so the token limit is a stop threshold, not a billing guarantee. When usage is missing, Rook charges the estimate and the maximum reply for the missing parts. It displays only reported tokens and labels an incomplete subtotal as a minimum. Set a spending cap at the provider for a hard limit.

## Continuing a review

**Continue review** queues one pass with the same base, head, provider and access scope. The new job has a fresh budget and sends no progress to GitHub. It never schedules another pass on its own. If the original review was allowed to post, completing the series can [publish the combined result](#posting-with-a-gap). The queue checks the provider and operator filters again at execution. The reviewer checks a fingerprint including the resolved revisions, merge base, manifest, trusted guidance and policy before any inference. A changed head, account scope, provider or rules may require a new review. Ordinary CLI calls still run one bounded pass.

Rook skips only the uninterrupted stretch of checked lines at the start of each file. A validated group result establishes that progress, not the summary. An unresolved claim stays in the verification queue without undoing coverage. After a gap, later work on that file may need to be repeated. Previously completed code can still be read as context if allowed.

The worker stores a private checkpoint with the result in SQLite. It records changed line offsets and any pending claims, not chat history or tool results. Each pending claim includes the bounded proposal and the starting offset of its original patch page. Rook checks the revision and access rules again, reopens the patch and validates the anchor and evidence before asking the verifier. That page earns no new coverage. For a finding already returned, the checkpoint stores its file, line, normalized title and a fingerprint of the proposed trigger and consequence. This lets Rook check a different failure even if its title and anchor match a previous finding. Older checkpoints retain their original matching rules, by title and location or by location alone. Production restart recovery can retry an interrupted pass. Rook does not checkpoint every request. Legacy runs have no cursor. Duplicate requests cannot queue parallel continuations of the same pass. When a later pass runs out of tool rounds without completing any more changes, the last valid checkpoint remains available for an explicit retry. A failed or stalled attempt never schedules a paid retry.

On continuations and large first passes the planner also accounts for the reply limit. With 4,096 output tokens it targets at most 16 file entries and roughly 24,576 tokens of diff per group. It plans up to two batches of reads before an explicit assessment, or one when a second would crowd out the answer. A group with at least 60 added lines of logic, not counting docs, tests, data and lock files, plans three batches instead. The limit for that conversation still applies. A single remaining file that fits as a whole plans up to six batches. A valid assessment may still leave entries unchecked. No credit is granted for those entries.

### Rounds past the plan

If the assessment leaves entries open and the last read found new code, Rook can keep reading and ask for another assessment. There are at most 16 tool rounds by default, including these extra rounds.

The limits for that conversation are fixed before it starts. Another read must leave room for the answer. If the conversation fails after a valid assessment, Rook keeps the checked entries and the claims it already received.

Rook tracks which file lines, search hits, paths and diff rows each conversation has seen at each revision. Changing the requested range without revealing new lines, searching without matches or reading past the end does not count as progress. These checks never award coverage. After two rounds with no new evidence or reports, Rook asks for a decision instead of repeating calls. After an assessment, one such round is enough to stop. If the model answered without reading anything, Rook does not extend the conversation. A simple change can be checked from the diff alone. When only one request is available, Rook asks directly for the status of each entry.

When entries stay open, the diagnostics record what ended the conversation next to `needs-context`: the planned rounds, the turn limit, tool calls, tokens, requests, time, a round with nothing new, or code that could not be read. Activity and the coverage reason for each open file say the same in plain words, for example "more context was needed and the token budget ran out".

A large file can span multiple patches. The streaming pager counts original additions and deletions, discards the completed prefix, and rebuilds Git headers and absolute coordinates at whole-line boundaries. It re-scans the prefix on later passes, so very large files cost additional Git time. Per-pass diffs, findings and diagnostics stay separate, with cumulative file and changed-line progress and links to previous passes. There is no claim of cross-pass synthesis.

This is not unlimited. A single unsplittable line, inaccessible evidence, a pass that makes no progress, an oversized checkpoint (512 KiB), or Git safety limits (16 MiB change manifest, 64 MiB tree listing, 1 GiB scanned per patch page) can still prevent completion. Rook does not silently count those gaps as reviewed. Split such changes or adjust applicable limits. Intentional exclusions are not budget failures.

## Adaptive scheduling

**Built-in ceilings.** Rook estimates demand from the filtered, numbered inventory. A small input window means more conversations and repeated context. The token target is the larger of 600,000 tokens, 4.5 times estimated inventory tokens, the expected cost of the review conversations (about six rounds per group, each re-sending up to a full request of history) and 4,000 times the number of captured files, rounded up to 100,000-token steps, with a default ceiling of 4,000,000. These are scheduling heuristics, not tokenizer or billing guarantees. Rook scales the ordinary 60 requests, 80 tool calls and 600 seconds by the same ratio, to ceilings of 240 requests, 400 tool calls and 3,600 seconds. An explicit setting replaces automatic sizing for its own dimension. Repository policy is an upper bound. The ceilings apply to CLI and automatic GitHub work too.

**When to separate supporting changes.** On a first review that would otherwise fit in one conversation, Rook can separate at least 12,000 bytes of tests, documentation, data or generated patches from at least 60 new lines of implementation. It skips this split if it detects an import across the boundary or the budget is too small for two groups. Supporting files go first so any unused allowance is available to the implementation. This is a grouping heuristic, not a guarantee of independence. Both groups can read related code.

**What can run.** Rook plans the groups once and works through them in order. It gives each group a turn before revisiting gaps. It then checks eligible claims, including any saved in a checkpoint, in order of severity. Required work can use the space between the initial estimate and the configured ceilings. There is no automatic second pass. Explicit settings, repository limits and remaining series limits always apply.

A continuation investigates only outstanding work but sizes its default allowance from the larger change. A private checkpoint retains the highest estimated inventory token count, not the previous spending authorization. The file-count component includes the prior eligible file total, including when resuming older checkpoints without an inventory estimate. Every pass still applies current settings and trusted policy.

**Per-request fit.** Include the longer short-round budget note, framing, tool and final response schema overhead. Compact instructions on input-constrained windows, avoid loading unrelated scopes together when their union is too large, and bound the optional outline. An initial provider rejection gives a run-local upper bound for similar queued batches. A rejection after reading files does not establish a smaller initial prompt cap. No profile is changed by a review.

**Limits per conversation.** A read can use at most 20 requests, 40 tool calls, 1,000,000 tokens and 10 minutes. A verification can use at most 10 requests, 16 tool calls, 256,000 tokens and 5 minutes. These ceilings include retries and the final answer. Rook divides what is left among the jobs that can still start. When there are enough requests for all remaining groups, each gets at least one. With one request, the model assesses the supplied diff directly and must account for each entry. The next job can use whatever the last one did not spend. A smaller pass limit always wins.

Before the first read, Rook leaves room for five checks or the number of saved claims, whichever is larger, up to the verification limit. It sets aside at most a third of requests, tool calls and time, and an eighth of tokens. A check usually needs only a short excerpt. By default Rook checks up to 20 issues and reports up to 15 findings. Changing one limit does not change the other.

When the estimated investigation and answer over the inventory and repeated group overhead exceed the tokens available for reads, the scheduler visits groups across directory areas before taking a second group from the same area. It ranks areas by changed-line count and assigns each intact group to the dominant directory prefix (up to two levels, by patch bytes). This is a coverage heuristic, not a dependency graph. A high usage report can leave later groups unaffordable. Rook keeps their original coordinates and marks them unreviewed instead of splitting them to spend the last few tokens.

When a reply is cut off, Rook retries multi-file groups in smaller batches during gap recovery. For a single file whose reply is still cut at a limit that cannot grow, if nothing was checked, Rook splits the group in half and adds the pieces to the end of the queue for fresh conversations. A smaller group needs less reasoning in one reply and leaves more of the window for it. This happens for at most six groups per pass, within the same four split levels, and only for a group large enough that half of it is worth a conversation. Candidates the cut conversation finished are kept and verified like any other.

When a second batch would crowd out the answer, Rook plans just one. The `finishReview` call must give every numbered file entry exactly one disposition: `checked`, `open` with the one thing it still needs (a symbol, a caller, a path or a short question) or `blocked` with a short reason when it depends on code that cannot be read. A missing, duplicate or out-of-range entry makes the whole assessment invalid. Only `checked` entries earn credit, and coverage counts only their actual changed lines, excluding clipped lines. `open` is a normal answer, and Rook never turns it into `checked`. A summary or walkthrough alone is not a completion signal.

If another tool round would exceed the token budget, Rook uses the reserved final answer to ask which entries the investigator checked. If the last batch of tool results made even that request too large, Rook keeps the diff and replaces tool results with short references. The same token limit still applies. If the investigator cannot provide a valid assessment, the entries stay unreviewed.

An investigator calls `reportFinding` once per issue. It can send multiple reports in one turn, with independent reads or with `finishReview`. A finish cannot rely on reads requested in the same turn. Completed reports survive a later cut or failed request. A missing finish earns no new coverage. Rook never recovers findings from free text or asks for a second list. It accepts a complete finish directly, without another acknowledgement request.

The request, time and token limits apply to reporting too. The tool call limit counts repository operations. Rook bounds each report, screens the anchor and evidence, and verifies the claim before it can appear in the review. Checking interactions between groups or passes must fit the initial estimate and leave room for verification.

**Second investigator.** With two investigators, Rook sets one shared limit for all independent reads and their checks after the primary review and any cross-group check. For each dimension it uses the larger of what remains of the estimate and half a standard pass (300,000 tokens, five minutes, 30 requests and 40 repository operations). It always clamps that allowance to what is left under the actual ceilings. It does not add the two allowances or reset the limit per group. An explicit limit is never raised. The second investigator can still be skipped if coverage or verification is unfinished or there is not enough room for both a read and a check.

An optional read can report more issues than it reserved checks for. If the shared estimate no longer covers a check, Rook can use the remaining review budget for one request per eligible claim with complete excerpts. This request cannot use tools or start further investigation. The configured limits on time, tokens, requests and verifications still apply.

Verification runs in severity order using fresh conversations seeded with bounded source excerpts. If the excerpts are too large, Rook drops surrounding lines before dropping cited lines. If an entire citation still cannot fit, Rook tries to keep the anchor and smaller citations, marks the evidence incomplete and does not rely on an excerpt-only verdict. A tight budget can allow an excerpt-only verdict. If the verifier cannot decide from excerpts alone, or a requested read or search was truncated, an inconclusive claim stays pending. A full, uninterrupted check that ends without enough evidence for a finding is recorded as not confirmed. See [Usage by stage](reviews.md#check-coverage-and-usage) in the UI for counts, reported usage and stop reasons. [Live results and caveats](research/public-replay.md).

### Recovering missed work in the same pass

After the initial queue, Rook can revisit entries left open by an assessment, an invalid or truncated answer, or a tool call with invalid parameters. Bad arguments are never repaired into executable calls. A fresh conversation receives only the pending entries from the approved group, applicable trusted guidance and a compact change outline.

Before that conversation starts, Rook looks up missing context in the pinned snapshot through the same access controls as the tools. It searches for a symbol or caller by name, reads the first lines of a requested path or passes on a question. A need written in words ("definition of retryPolicy") is searched by the code-like names in it, and a path loses quotes, a leading `./`, a trailing line range or a `#L` anchor first. Path filters and exclusions apply. Only a path outside policy, one that climbs out of the repository, or one that exists in neither revision ends the entry at once as "the code it needs could not be read", without a conversation. Anything else Rook cannot find still gets its second look, without seeded code.

The recheck sees the fetched code (bounded to a few kilobytes), the needs and a short list of the reads that returned code in the first look. Needs and read descriptions are model output, shown quoted as untrusted data. A recheck that answers without reading, or whose rounds past its plan find nothing new, stops as before. A recheck has at most four file entries and plans four tool rounds. Rechecks use the same token, time, tool and request counters. Rook reserves verification capacity and does not issue another recheck of a recheck. A run that exhausted the initial queue's budget, or an already focused single-file continuation that still needs context, does not loop. Authentication and transport failures do not qualify for model-output repair.

The original group owns coverage throughout. Only entries a valid assessment marks `checked` earn credit. A retry can finish an earlier group, but cannot double-count previously reviewed lines. New candidates go through the ordinary deduplication and independent verification path. The activity timeline shows the recheck and its outcome. An exhausted or unsuccessful attempt leaves coverage incomplete. This is separate from choosing to start another pass.

### Posting with a gap

On **Automatic · Publish to GitHub**, an unfinished run can post if it verified a finding or checked at least 80% of the changed lines it was responsible for. [The shared coverage check](../packages/core/src/coverage-gap.ts) subtracts reused lines from both the number checked and the number due. If the run had lines of its own to check, it must have checked some of them.

Every missing line must belong to a file Rook can name with a line count. A pure rename has zero changed lines. A size cutoff without counts, inconsistent coverage or a gap with neither files nor unverified issues keeps the review private. The post leads with verified findings and lists the missed files, counts and reasons. If only verification is unfinished, it says **Verification pending**. A reason Rook didn't write itself, such as a provider error, becomes “Rook could not review it”. Only verified findings appear inline. Unverified issues are counted, not posted. Rook leaves the description alone and the status check stays neutral.

The run remains incomplete and hides older baselines. The next eligible push gets a full review. Restarting doesn't post twice. If you continue the review and the series completes, Rook can update the partial post in place after rechecking posting permission and the live revision. Manual reviews still require a complete result and [explicit publication](publishing.md#publish-one-review).

## Keeping related changes together

For JS and TS patches the planner extracts possible relative imports, re-exports, dynamic imports and `require` calls from visible head-side lines. It also tries common source-root aliases against the nearest `src` directory. Only paths in the already-filtered manifest are eligible. No configuration is executed and the heuristic is **not** a type checker: it can miss unchanged import lines, indirect calls and custom aliases, and can mistake example text for code.

Rook packs the same change two ways, using Git order and an order that brings direct neighbours together. It takes the alternative only if it places more linked files together without increasing the group count. Cross-group hints replace part of the existing outline within its byte allowance. Up to 4,096 pairs of manifest indexes can survive a continuation. They are navigation hints, not evidence, access grants, or coverage credit. A later group can find an earlier caller without replaying its entire diff.

### Checking interactions across passes

When the last investigation finishes, Rook can revisit dependencies even if there was only one file in this pass. It prioritizes links crossing the pass boundary, then links between earlier files, then links in the current pass. Frequently imported dependencies come first within a tier. A fresh conversation sees selected, numbered changes and can read both sides. Prior patches come only from the pinned merge base and head, with both rename sides checked against the trusted scope. The additional context is bounded to 12 files, 24 relationship hints and at most 18,000 bytes of excerpts. Earlier files whose patch will not fit the 64 KiB per-file context cap are omitted. No check can increase file or line coverage. This is a targeted check, not an exhaustive audit of every dependency.

A cross-pass candidate must cite checkable evidence on both sides and anchor to a real addition. The usual independent verifier receives exact source excerpts and the anchored diff. The checkpoint remembers reported anchors and pending claims. Optional synthesis waits until the primary verification queue is empty. The activity log distinguishes this from completing the check. No extra pass is queued.

### Follow-up pushes

Rook compares the current commit with a completed automatic review of the same PR, target, model and publication mode. Public reviews require an earlier confirmed publication. No private manual review becomes a baseline. Git must confirm ancestry locally. An old head is not a trusted source of instructions. The target and current path filters control access.

For eligible JS/TS changes, Rook scans the head of the changed modules for import hints (at most 512 files, 4 MiB, 3 seconds). It compares per-file diff digests and follows links in **both** the previous and current graphs, in both directions. Edits and earlier findings invalidate their connected components. Only unchanged files outside those components can be carried forward. The complete diff remains visible. The map is heuristic, not a compiler: dynamic dispatch, custom aliases, indirect dependencies and implicit global coupling can defeat static import analysis. Unsupported graphs, unresolved local imports, mixed languages, incomplete captures, missing baselines and changed scope fall back to fresh work. Start a manual review to force a fresh assessment.

The follow-up result distinguishes `new` and `still-present` verified findings from `unconfirmed` and `outdated` earlier concerns. A missing anchor is not a fix. After a complete investigation, Rook can recheck up to four earlier issues in edited files, each in a separate conversation, within the remaining verification budget. The model sees earlier claims as untrusted data and can read the pinned code. An `addressed` verdict needs a reason and a verbatim quote from an allowed current line, not necessarily an addition. Otherwise Rook records why it couldn't confirm the fix. Only a fix the recheck verified in code it read can [resolve a GitHub thread](publishing.md#resolving-addressed-findings). Previously reviewed walkthrough entries are retained only for unchanged reused paths.

## Design references

- **CodeRabbit v2:** the [December 2026 harness announcement](https://www.coderabbit.ai/blog/v2-review-harness-usage-based-pricing-model) describes smaller parallel batches, bidirectional dependency tracing, and a final PR-wide check of findings. The separate [cohorts article](https://www.coderabbit.ai/blog/coderabbit-review-reads-a-pr-how-author-would-explain-it) describes a guided presentation. It is not evidence that the underlying inference batches have exactly those boundaries.
- **GitHub Copilot:** [agentic review](https://docs.github.com/en/copilot/concepts/agents/code-review) retrieves repository context and supports different review efforts. It does not claim exhaustive bug detection on large changes.
- **PR-Agent implementation:** [multi-diff packing](https://github.com/qodo-ai/pr-agent/blob/main/pr_agent/algo/pr_processing.py) distinguishes entirely omitted and partially included files. Its clipping policy can discard the tail of an oversized patch. Rook instead retains a position in the original hunk.

- **CodeRabbit:** [file eligibility](https://docs.coderabbit.ai/pr-reviews/which-files) documents filtering, then plan-specific file counts. Its [architecture](https://docs.coderabbit.ai/overview/architecture) describes repository exploration, not an algorithm for splitting a single huge file. We cannot infer one from a grouped walkthrough.
- **Kodus:** [context-fit planner](https://github.com/kodustech/kodus-ai/blob/0d7191975d37c10ea5f71bef76ac1b292a7e23d8/libs/code-review/infrastructure/agents/collaborators/context-fit-planner.ts) sizes the initial prompt at 55% of the window, measures overhead and packs files sequentially. An oversize file becomes a batch by itself, which does not guarantee fit. Its [batch runner](https://github.com/kodustech/kodus-ai/blob/0d7191975d37c10ea5f71bef76ac1b292a7e23d8/libs/code-review/infrastructure/agents/collaborators/batch-runner.ts) preserves successes while flagging partial failures. Its separate [compressor](https://github.com/kodustech/kodus-ai/blob/0d7191975d37c10ea5f71bef76ac1b292a7e23d8/libs/agent-harness/infrastructure/compression/context-compressor.ts) shrinks older tool outputs before recent ones, retaining tool-call pairing. The percentages are heuristics, not universal constants.
- **PR-Agent:** [opt-in multi-call reviews](https://docs.pr-agent.ai/commands/review/) merge and deduplicate results and distinguish unreviewed from partially reviewed files. [The packer](https://github.com/The-PR-Agent/pr-agent/blob/c5af43a14fc9830574e37edce3b7a85a31d68555/pr_agent/algo/pr_processing.py) can clip or skip a single oversized patch rather than review the remainder. Do not equate multi-call with full coverage.
- **Qwen Code:** [diff planner](https://github.com/QwenLM/qwen-code/blob/20246cb2cd6b8d8f7084ef3f3f7b6fea89c418e4/packages/cli/src/commands/review/lib/diff-plan.ts) prefers hunks, then blank-line / declaration-like boundaries. It checks the complete diff for gaps and overlaps. Boundaries can extend past a target size. Its [review design](https://github.com/QwenLM/qwen-code/blob/20246cb2cd6b8d8f7084ef3f3f7b6fea89c418e4/packages/core/src/skills/bundled/review/DESIGN.md) adds separate analysis of callers and behavior lost across chunks.
- **diff-review:** [split_file](https://github.com/machinellabs/diff-review/blob/28cff1b9aa3826ec6aba22df478865c62eb72c15/diff_review/diff.py) enforces hard byte and line ceilings, including repeated file headers. Oversized hunks are split by whole lines with both old and new ranges recalculated. A line that cannot fit is an explicit error. This is a useful fallback after semantic splits, not a token counter.

## Model profile

A proxy may give the same model a smaller window. Changing the endpoint or model clears stored limits. Testing a saved connection can discover limits from that endpoint’s `/models` response. Overrides can lower known limits, not increase them. See [model profile handling](../apps/server/README.md#model-profiles) and [CLI equivalents](../apps/cli/README.md#configure-a-model).

- Separate `contextWindowTokens` (total per request), optional `maxInputTokens`, `maxOutputTokens`, and the operator's per-review `maxTokens` (reported usage across all requests, including retries). Cap outputs on the request, not just in the planner.
- For unrecognized routes, confirm the model profile with your operator before turning on automation. Rook does not increase limits after a successful request. It does not infer a deployment limit from a marketing model name.
- [OpenAI's standard Models API](https://developers.openai.com/api/reference/resources/models) does not promise context limits. The tested gateway returned only the four standard identity fields. [OpenRouter](https://openrouter.ai/docs/api/api-reference/models/get-models) exposes model and provider context and request limits. [Ollama `/api/ps`](https://docs.ollama.com/api/ps) can report the running model's allocated context. Use provider-specific discovery only for the configured provider, never forward credentials to a catalog service.

## Review loop and design goals

1. Keep eligibility and hard operator limits distinct from per-request budgeting. A 20,000-line file with a tiny diff needs only its changed hunks and bounded context. A newly added 20,000-line file needs multiple windows. An explicit operator exclusion is never bypassed to improve coverage.
2. Before **each** model turn, estimate the serialized prompt, tool schemas, history, instructions and output schema. Use the actual tokenizer where available, a conservative estimator otherwise, and account for gateway overhead. Remaining input is `min(maxInputTokens, contextWindowTokens − outputReserve) − safetyMargin − existingInput`. Also check the remaining run budget. Reserve room for investigation *and* verification. A low budget can stop a run even when every individual request fits.
3. Plan the full eligible change before filling the first request. Group small related files. Split large patches at hunks, then into bounded line windows. Preserve original old/new coordinates. Assign each changed span one owner. Overlaps are read-only context. Explicitly mark unsplittable lines. Never silently remove deletion-only changes. Keep the unmodified filtered Git patch for UI and inline validation.
4. For small changes use the existing single investigator. For larger ones share only a compact change map, trusted guidance and relevant dependency hints. Use fresh conversations per group with bounded reads outside that group. Compact old tool results into checked references before the history fills. On a provider length error, retry only the affected work with smaller input and bounded attempts. Do not restart the entire PR.
5. Reconcile contracts and callers across groups using evidence, not just text summaries. Independently verify candidates, deduplicate once and produce one summary. Track which changed spans completed, failed or never ran. Preserve finished groups on failure. A missing group must never become a clean review. An unfinished run stays private unless it qualifies for posting with a named gap.

## Offline stress results

Run `pnpm exec vpx ./benchmarks/large.ts` for the [local stress test](../benchmarks/large.ts). These runs use a scripted model that returns no candidates. The harness independently counts distinct source-line IDs in accepted investigation requests. This measures delivery and accounting, not reasoning quality or a live tokenizer. Most cases charge a synthetic 100 input and 20 output tokens per response. The separate estimated-usage case charges approximately one input token per three serialized message bytes to exercise the cumulative stop threshold.

| Scenario | Lines delivered | Outcome |
| --- | ---: | --- |
| 319 files of varying sizes, adaptive budget, 32K window, estimated usage and reads | 19,805 / 19,805 | 40 groups, 122 requests |
| 320 files, adaptive budget, 32K window, estimated usage and reads | 12,800 / 12,800 | 32 groups, 98 requests |
| 320 files, adaptive budget, 1M window, estimated usage and reads | 31,040 / 31,040 | 25 groups, 77 requests |
| 320 files, fixed 60-request limit | 12,800 / 12,800 | 32 groups, 52 requests |
| Same change with estimated usage | 6,000 / 12,800 | Incomplete, 150 of 320 files completed |
| 320 files, 1.55 MB, 1M-token window, 600k review budget, stub usage | 31,040 / 31,040 | 25 groups, 52 requests |
| Same 1M window with estimated usage | 11,349 / 31,040 | Incomplete, 9 of 25 groups completed |
| Same 1M window with estimated usage and parallel file reads | 11,349 / 31,040 | 9 assessments, 18 tool calls, no synthesis on partial coverage |
| Same 1M window with twice the estimated usage | 7,081 / 31,040 | Incomplete, only 4,559 lines earned credit |
| 64,000-byte simulated message ceiling, 100 requests allowed | 12,800 / 12,800 | 32 groups plus synthesis |
| File cap reduced to 150 | 6,000 / 12,800 | Incomplete, 170 skipped |
| One 8,000-line hunk | 8,000 / 8,000 | 18 groups |
| Provider rejects messages over 48,000 bytes despite a larger configured profile | 1,000 / 1,000 | Two context rejections recovered |
| Four-request cap | 916 / 8,000 | Incomplete, two of 18 groups finished |

### Small windows and gateways

`pnpm exec vpx ./benchmarks/windows.ts` runs the same 36-file fixture through 8K, 16K, 32K, 64K, 128K and 1M profiles, two capped-input gateways, and two endpoints claiming 128K but enforcing 16K or 8K. It charges estimated tokens for the serialized request, including schemas, and rejects requests whose estimate plus reserved output exceeds the simulated limit. All ten delivered and credited 864 changed lines. This checks sizing, tool calls and coverage, not model accuracy or subscription eligibility.

### Same-pass recovery probe

`pnpm exec vpx ./benchmarks/recovery.ts` exercises a synthetic 319-file, 19,805-line change. The stub omits 29 entries from its assessments, emits malformed search arguments for one group, and returns empty replies instead of calling the reporting tools for another. With this fixture’s group boundaries 47 entries were left out of a first answer. One of them was closed in its own conversation after a useful read. The other 46 were revisited exactly once without resending completed entries for investigation. The run covered every changed line in 80 requests and stayed under two million reported tokens. The malformed tool call lacked usable accounting, so the exact total remained unknown despite full code coverage. This is not a replay of a real model's reasoning or billing.

### Multi-pass stress probe

`pnpm exec vpx ./benchmarks/continuation.ts` uses a synthetic Git repository, a scripted provider with read calls, estimated cumulative usage, a one-million-token context setting and fixed 600,000-token per-pass limits to force continuation. Each pass receives the previous serialized checkpoint. The harness asserts complete final coverage, budget accounting and that each distinct changed-line marker appeared in one initial investigation prompt. Tool calls and later turns can repeat context. These numbers measure traversal, not live model accuracy or price.

| Fixture | Passes | Unique changed lines in initial investigation prompts |
| --- | ---: | ---: |
| 320 files | 3 | 31,040 / 31,040 |
| 650 files, beyond the default file and patch caps | 7 | 65,000 / 65,000 |
| One 46,000-line hunk | 5 | 46,000 / 46,000 |

## Acceptance checks

Use local scripted providers first. Put regressions at the end of one huge hunk and across two groups. Force overflow after tool calls, not just on the initial prompt. Test 320 files, a massive file with a tiny change, single-line overflow, renames, deletions, retry exhaustion, cancellation and lost batches. Assert correct line mapping, no gaps, bounded retry cost, no secrets, and one publication plan. Repeat the historical replay with the same model, limits and revisions only after operator authorization.
