# What Rook should post on a pull request

The first screenful should answer two questions: **What changed? What should I look at?** Keep the author’s description intact. An author may already have written a thorough migration guide or release notes. Never replace the author’s text.

New repositories default to PR description placement and **Manual only**. **Settings → Review defaults** can change what a newly found repository gets, including Automatic · Publish to GitHub after a confirmation. Existing settings are preserved. When enabled for a publication, the change summary moves to a signed Rook section and the walkthrough remains in the bot comment. The preview and confirmation explicitly distinguish the two writes. Repository configuration cannot opt the operator into editing the description.

## Four surfaces, one result

1. **One bot-owned summary comment per PR.** Show the outcome and a concise explanation of changed behavior even when no defects were found. Include a collapsed walkthrough, coverage exceptions and the exact reviewed revision. Update the same comment on subsequent runs. Do not link the private dashboard, include model names, or expose internal paths. Do not write anything for a private preview.
2. **A GitHub review only for new inline findings.** Batch findings, put a short count on the review, and keep the details beside the code. A second commit should not notify the author about the same issue again. If a valid finding cannot be anchored, list it separately in the summary instead of guessing the nearest line.
3. **Private workspace.** Show pending work, tool activity, per-file changes, discarded claims, model usage and an accurate preview of the intended comment. Do not interpret an unfinished review as a clean one. Visible events describe work, not private reasoning.

4. **Native check.** `Rook / Code review` belongs to the Rook App and exact head commit. It never writes to CI providers’ checks, installs a workflow or changes branch rules. GitHub can still aggregate it into PR status. Neutral is advisory, not a way to reject a merge with findings.

## While a review runs

For a repository with automatic posting enabled, the status check and the in-place progress comment can each be turned off. Grant **Checks: write** for the check; comment-only operation does not require that permission. The progress comment is a temporary section of the same bot-owned walkthrough, not a new conversation for every step. When a run stops, Rook restores prior completed content or leaves a brief stop notice if there was none. An unfinished run is published only when it checked at least 80% of the changed lines or has a verified finding. Its summary then opens with a **Partial review** notice and a **Not reviewed** list of each file, its changed line count and Rook's reason. Unverified possible issues are counted there and never posted. The status check stays neutral. Final publishing and progress share a PR lock. An ambiguous create is reconciled, not blindly repeated.

If GitHub refuses the check because the App lacks Checks permission, the Repositories page says so next to the Status check switch and links to the App permissions. Comments keep working. The note clears after the next check Rook manages to create, or when the App credentials change.

Checks appear sooner with the optional webhook. A delivery only wakes polling. Rook still creates and updates checks the same way. Without a webhook the check appears at the next poll, within about 30 seconds.

Progress is best effort. Revoking access or turning off a channel stops further writes, so a previously sent status may remain visible. Cancellation and supersession close open checks when the App still has access. Very short runs may go directly to a terminal check. The private dashboard never has to be exposed to GitHub.

## Reading order

- **Summary:** grouped release notes, the way CodeRabbit writes them. Groups appear in a fixed order (New Features, Bug Fixes, Refactor, Documentation, Tests, Chores) and only when they have items. Each item is one short sentence a user or caller would care about, without file names, defects or risks. The model only classifies notes; Rook merges them across review groups, removes near duplicates, keeps at most 12 (5 per group) and renders the list itself. An incomplete review adds its explanation after the list. When trusted repository configuration sets `reviews.high_level_summary_instructions` (V2) or `reviews.output.summary.instructions` (V3), Rook follows those instead and shows the model's summary text as written. Older results and models that return no notes keep the one or two sentence prose summary. No generic praise. Do not repeat the title or discuss how the review was conducted.

  ```markdown
  * **Bug Fixes**
    * Browsers no longer download a GeoIP database on proxied launches.

  * **Chores**
    * Node base image is now pulled from the public ECR mirror.
  ```
- **Walkthrough:** small changes get filenames. Larger ones get rows for related areas, with file counts and representative changes. Keep each area expandable in the workspace. Separate the number of files described from the number changed; the former is not proof of coverage. A 320-file diff may exceed the analysis budget even though a 320-entry walkthrough is easy to group.
- **Inline:** severity in words, bold concrete defect title, failure trigger and impact. Keep secondary evidence and proposed changes below the explanation. Do not turn arbitrary model output into a committable patch.
- **Footer:** reviewed commit and re-review command. No promotional links. Status and skipped coverage must remain understandable without color or icons.

### Example of the information hierarchy (fictional change)

> **1 major finding** · 1 inline comment
>
> * **Bug Fixes**
>   * Searching for a missing item now returns an empty result instead of an error.
>
> **Walkthrough** · 3 files
>
> | Area | Changes |
> | --- | --- |
> | `src/search.ts` | Return `null` on misses. |
> | `src/results.ts` | Hide missing results from the list. |
> | `tests/search.ts` | Cover a missing item. |
>
> Reviewed `b23ca16` · `/rook review` to run again

On the changed return line:

> **Major · A missing product now crashes the detail page**
>
> Opening an old product URL after deletion now returns `null`. The detail page reads `product.title` before checking that a product exists. Handle the miss before rendering the title.

## Reference observations

These are public examples of presentation, not fixtures, policies or claims of feature parity:

- [cmux #1909 — walkthrough](https://github.com/manaflow-ai/cmux/pull/1909#issuecomment-4102629713) and [inline conversation](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2969259398): separate the persistent overview from discussion on a specific line. A new review can point to a particular revision while older conversations remain readable.
- [OmniVoice #179 — main comment](https://github.com/k2-fsa/OmniVoice/pull/179#issuecomment-5274329213) and [batch review](https://github.com/k2-fsa/OmniVoice/pull/179#pullrequestreview-4922270881): group related files and make the distinction between review status and actionable findings explicit.
- [Maxun #996](https://github.com/getmaxun/maxun/pull/996): severity and a direct recommendation work well above the fold. Rook should suppress duplicates rather than making users expand a list of them.
- CodeRabbit documents [PR summaries](https://docs.coderabbit.ai/pr-reviews/summaries), [walkthrough sections](https://docs.coderabbit.ai/pr-reviews/walkthroughs) and [review commands](https://docs.coderabbit.ai/reference/review-commands). Diagrams, estimates, generated tests and reviewer assignment are not v0.1 commitments.
