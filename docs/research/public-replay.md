# Public PR replay

These runs compare Rook with comments on three pinned public pull requests. The [preflight](#reproduction) fetches public Git objects without calling a model or writing to GitHub. It checks whether Rook could comment on a reference line, not whether Rook found the defect. See the [reference set](#reference-set) for the commits and [synthetic benchmarks](review-benchmark.md) for controlled comparisons.

## Adaptive verification rerun · 2026-12-13

**2/3 completed, 2 verified findings.** One live pass with the same saved profile, pinned commits, 32,768-token fallback window, 4,096-token output cap, and unchanged limits of 16 requests, 32 tool calls, 300 seconds and 180,000 cumulative reported tokens per PR. No GitHub writes. One completion is not an assertion that all defects were caught.

| PR | Groups | Requests: investigate / synthesize / verify | Input / output tokens | Tool calls | Elapsed |
| --- | ---: | ---: | ---: | ---: | ---: |
| OmniVoice #179 | 1/1 | 5 / 0 / 3 | 74,237 / 4,778 | 11 | 48.7 s |
| Open-LLM-VTuber-Web #26 | 1/1 | 3 / 0 / 2 | 42,551 / 3,497 | 9 | 33.9 s |
| cmux #1909 | 0/4 | 4 / 5 / 0 | 152,318 / 6,327 | 17 | 62.9 s |

- **Audio:** The batch-format error at `infer_batch.py:398` was confirmed again. The primary channel-shape defect was missed. One candidate, one verified finding.
- **Subtitles:** Rook again reported the drag offset at `App.tsx:145`, matching CodeRabbit’s non-inline concern. It did not return the three inline reference issues. One candidate, one verified finding. Five eligible files were covered. One lockfile was excluded.
- **Drawer:** Incomplete. The investigation reported request and token allocation stops. None of the four groups finished and no candidate reached verification. Cross-group synthesis nevertheless consumed 71,645 reported tokens. After this measurement, synthesis was restricted to at least two finished parts and progress now counts finished investigations, not attempts. Those follow-up changes passed offline checks only. The drawer geometry defect and other cmux fixes remain unassessed.

The three runs consumed 269,106 input and 14,602 output tokens, 37 tool calls and 145.5 seconds of review time. Against the preceding multi-window run, that is 47.8% fewer reported tokens and 40.7% less summed review time. A single pass cannot separate model variance from scheduler improvements. Neither primary reference defect was returned, so the improvement is in completion and resource usage, not demonstrated general recall. A stopped investigation may have remaining overall budget because verification is reserved separately.

## Multi-window rerun · 2026-12-13

**0/3 complete.** Rook returned partial results on all three original revisions, including the Swift PR that previously failed with no result. One independently verified finding matched a CodeRabbit comment. The two designated primary checks (audio shape and drawer geometry) did not receive verified findings. Treat partial runs as unscored rather than clean. No GitHub writes or extra reruns.

The original per-PR limits were unchanged: 16 model requests, 32 tool calls, 300 seconds, and a 180,000-token cumulative stop threshold. The saved model had no explicit window and used the new 32,768-token fallback with 4,096 reserved for output. No run recorded a context-overflow retry. Workflow coverage and root-cause accuracy are different: finishing investigation does not imply completing verification.

| PR | Completed groups | Changed lines credited | Candidates / unverified | Input / output tokens | Tool calls | Elapsed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| OmniVoice #179 | 1/1 | 156/156 | 2 / 1 | 167,445 / 8,252 | 16 | 92.7 s |
| Open-LLM-VTuber-Web #26 | 1/1 | 150/150 | 2 / 2 | 177,958 / 6,549 | 12 | 62.7 s |
| cmux #1909 | 0/4 | 0/1,690 | 4 / 4 | 174,130 / 9,019 | 11 | 90.0 s |

- **Audio:** The accepted finding points to [line 398](https://github.com/k2-fsa/OmniVoice/blob/c76998a3cb09a3e7ee95425a7ce00c9df61c7003/omnivoice/cli/infer_batch.py#L398), where the output extension uses Python's built-in `format` rather than the parsed format. It matches [CodeRabbit’s batch-format finding](https://github.com/k2-fsa/OmniVoice/pull/179#discussion_r3771373868) despite a different anchor. This is separate from the primary audio-shape issue. At 175,697 reported tokens, the run was below its token threshold. The runner did not capture why the second candidate was unverified.
- **Subtitles:** The model reached 184,507 cumulative tokens. Neither candidate was verified. The previously reported drag offset was not returned as a verified result on this run.
- **Drawer:** The model reached 183,149 cumulative tokens. Four groups were planned, but no group finished its investigation within the allocation. Zero credited lines does not mean zero lines were sent. Four candidate claims remained unverified.

Across the three runs the endpoint reported 519,533 input and 23,820 output tokens, 39 tool calls and 245.4 seconds of review time. Two runs crossed the cumulative token limit. Increasing the per-request window alone would not raise it. This small, nonrandom sample does not establish a quality ranking.

## First comparison, before multi-window reviews

**Live pass · 2026-12-13.** One of three reviews completed. One was incomplete and one failed without a result. Rook prepared 25 files in preflight. All nine reference inline endpoints were accessible to both the reviewer and GitHub preview parser. No GitHub writes. The model was not given the reference comments or fixes.

### Live results

- **Subtitles: complete, 52.1 s.** Rook reported one finding at `src/renderer/src/App.tsx:146`: dragging the subtitle applies a second horizontal translation and the element jumps by half its width. This independently matches CodeRabbit’s *outside-diff* concern, not its three inline comments. The [parent wrapper](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber-Web/blob/8245c6f2df29c70f9b98af3ea473b0d472f574f0/src/renderer/src/App.tsx#L135-L151) and [drag hook](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber-Web/blob/8245c6f2df29c70f9b98af3ea473b0d472f574f0/src/renderer/src/hooks/electron/use-draggable.ts#L76) both apply `translateX(-50%)`. The behavior was not reproduced in the running project or confirmed by the author. Rook did not report drag-position persistence, localization or save/cancel consistency. Usage: 94,350 input / 5,169 output tokens, 10 tool calls.
- **Audio: incomplete, 82.3 s.** No verified finding was returned. The run reported 176,233 input / 8,157 output tokens across requests and 18 tool calls. The cumulative total (184,390) crossed the configured 180,000-token stop threshold. This does not demonstrate a context-window overflow. Treat the audio-shape issue as unassessed, not a clean result.
- **Drawer: failed, unscored.** The runner reported `Review or preparation failed` and returned no result. There was no detailed cause or usage report, so we cannot attribute it to a context limit, quota or provider error. The earlier preflight succeeded. No retry was made.

Neither PR containing a primary reference defect completed. There is no defensible accuracy comparison against CodeRabbit from this pass. Token totals exclude the failed run and are not a billing estimate.

## Reference set

For each example the review’s GitHub `commit_id` matched the head below. The base is the merge base of that head and the target. Each reference is one CodeRabbit review, not the entire PR’s discussion. Rook processes the full PR change, not necessarily the same incremental span as CodeRabbit.

| Replay ID | Public review | Head | In scope | Inline endpoints eligible |
| --- | --- | --- | ---: | ---: |
| `audio` | [OmniVoice #179](https://github.com/k2-fsa/OmniVoice/pull/179#pullrequestreview-4922270881) | `c76998a3` | 4 of 4 | 3 of 3 |
| `subtitles` | [Open-LLM-VTuber-Web #26](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber-Web/pull/26#pullrequestreview-4414713222) | `8245c6f2` | 5 of 6 | 3 of 3 |
| `drawer` | [cmux #1909](https://github.com/manaflow-ai/cmux/pull/1909#pullrequestreview-3985752526) | `97c6f942` | 16 of 16 | 3 of 3 |

### Two defects with independent supporting evidence

- **Audio shape:** [CodeRabbit’s original finding](https://github.com/k2-fsa/OmniVoice/pull/179#discussion_r3771373869) concerns channel-first input. Check whether Rook explains the `(channels, samples)` versus `(samples, channels)` mismatch or the incorrect MP3 channel layout in `save_audio`. A [later patch](https://github.com/k2-fsa/OmniVoice/commit/48b684843618a391cca90e417cddb6e23079b6fe) normalizes shape, transposes WAV data and interleaves multichannel samples. Match the behavior, not the literal wording.
- **Drawer geometry:** [CodeRabbit’s original finding](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2969259398) describes terminal geometry going stale when the drawer changes. [The author confirmed](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2973058409) the missing width and visibility observers. Both are present in the [later file](https://github.com/manaflow-ai/cmux/blob/fd9ffed71660d816d9a146b544a74a3d1c590542/Sources/ContentView.swift). Do not require the separate persistence follow-up for this match.

### Additional checks from author replies

For the live run, keep the two original reference defects above as the primary checks. Record these two additional cmux fixes separately rather than silently changing the denominator:

- **File watching:** [original comment](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2969259401) and [author reply](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2973058294). The [later code](https://github.com/manaflow-ai/cmux/blob/fd9ffed71660d816d9a146b544a74a3d1c590542/Sources/FileBrowser/FileBrowserView.swift) clears the watched path on disappearance, so returning to the same location restarts observation.
- **Saving:** [original comment](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2969259402) and [author reply](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2973058357). The [later shortcut handler](https://github.com/manaflow-ai/cmux/blob/fd9ffed71660d816d9a146b544a74a3d1c590542/Sources/Panels/TextEditorPanelView.swift#L92) audibly signals a failed save rather than suppressing the error.

### A reference, not a confirmed label

The subtitle review reports a possible double-centering jump during a drag in a **non-inline** section. There is no confirmed subsequent fix on this example. Do not count this as an inline miss or a known regression. The three inline endpoints cover drag persistence, localization and save/cancel handling. Rook restricts inline findings to added lines, so its anchoring policy can exclude genuine problems whose only direct symptom is in unchanged code. An explanation tying an unchanged symptom to the responsible changed line can still be useful.

## Reproduction

The [manual runner](../../benchmarks/public.ts) pins all commit IDs and original GitHub comment end lines. It fetches each public head into an isolated temporary bare Git repository. It checks the merge base, filters the inventory and exercises both added-line parsers. It never checks out or executes the repository. Neither the reference lines, review comments, PR descriptions nor later changes are supplied to the model. The public Git network is required even for preflight. This is intentionally not part of CI.

```sh
pnpm exec vpx ./benchmarks/public.ts
pnpm exec vpx ./benchmarks/public.ts audio
```

Only with authorization to send this public code to an external model, set `ROOK_MODEL_BASE_URL` (HTTPS), `ROOK_MODEL` and `ROOK_MODEL_API_KEY_FILE` in the shell and run:

```sh
pnpm exec vpx ./benchmarks/public.ts --live audio subtitles drawer
```

The three runs are sequential. Each has limits of 16 model requests, 32 tool calls, 300 seconds, and a 180,000-token stop threshold where usage is reported. Actual usage can exceed the threshold on the final request. Treat generated finding text as untrusted. Do not publish the output automatically.

## How to judge a live run

1. Count completed, partial and failed runs separately. Do not equate an incomplete review with no findings.
2. For the two supported defects, check the stated trigger, consequence and causal line, not just a filename or exact line match.
3. Label other findings independently as supported, uncertain or wrong, even if CodeRabbit did not mention them. Mark style suggestions separately from correctness issues.
4. Check whether the overview explains the affected behavior without duplicate warnings. Record tool calls, time and tokens alongside the review.

These examples were selected because the other bot commented. They cannot estimate general false-positive rates, model recall on arbitrary PRs or superiority over CodeRabbit. Use the paired synthetic suite for controlled checks and obtain independent maintainer judgments on a broader sample before enabling unattended publication.
