# What Rook posts on GitHub

A private review writes nothing to GitHub. Open **GitHub preview** to see the proposed description edit, walkthrough comment and inline findings separately. The preview uses the connected GitHub App’s slug. If you rename the App, choose **Repositories → Sync from GitHub** or wait for the next background sync.

## Publish one review

You can post a completed private review without changing the repository's automatic settings. The App needs **Pull requests: Read and write** and installation approval.

1. Open the saved review and choose **GitHub preview → Publish to GitHub**.
2. Check the repository, PR number, commit and proposed writes. For a completed series, the preview includes findings from every pass.
3. Choose **Publish now**. Rook uses the saved result, without another model call.

The publisher checks the live head and base, updates the bot's own summary and skips inline comments it already posted. You can't use this action on drafts, forks, incomplete reviews or reviews with a previous or unconfirmed publication. If Rook can't confirm a write, check GitHub before doing anything else.

## Summary placement

Under **Repositories → Summary placement**, choose where the high-level summary goes:

- **PR description** (the initial default) appends a signed section or updates Rook's own intact section. The author’s text stays in place.
- **Walkthrough comment** keeps the summary in the bot comment and leaves the description alone.
- **No summary** omits the high-level summary, not the walkthrough or findings.

To choose a spot in the description, put `@rook summary` or `@coderabbitai summary` on its own line outside code. Rook replaces the line once and updates the signed section on subsequent publications. A [custom placeholder](coderabbit-config.md#summary-settings) replaces the CodeRabbit spelling. Turning off description edits doesn't remove a section already there.

Trusted YAML can restrict placement, but it can't authorize description edits. A request for description placement falls back to the comment if you chose **Walkthrough comment**. Saved reviews keep the repository policy captured when they ran. Changing [review defaults](automation.md#repository-modes) doesn't change existing repositories.

### How the summary reads

Rook groups short release notes under **New Features**, **Bug Fixes**, **Refactor**, **Documentation**, **Tests** and **Chores**, in that order. It merges notes across review groups, removes near duplicates, skips empty headings and keeps up to 12 items, at most five per group. For example:

> **Bug Fixes**
>
> - Searching for a missing item now returns an empty result instead of an error.
>
> **Tests**
>
> - Search tests now cover deleted products.

Older results and models that supply no notes use a prose summary. Trusted [summary instructions](coderabbit-config.md#summary-settings) also replace grouping with the requested format. In the workspace an incomplete review explains the gap after the list. A public partial review shows the findings count first, then the gap.

## Walkthrough and inline comments

Rook updates one bot-owned PR comment with the outcome, walkthrough, coverage exceptions and reviewed revision. Small changes list files. Larger changes group related files with counts and representative changes. A walkthrough can describe a file without having checked every changed line. Look at [coverage](reviews.md#check-coverage-and-usage) separately.

New inline findings go into a single GitHub review. Each comment gives a severity, the defect, its trigger and its impact. For example:

> **Major · A missing product now crashes the detail page**
>
> Opening an old product URL after deletion now returns `null`. The detail page reads `product.title` before checking that a product exists. Handle the miss before rendering the title.

If two failures share a title and an anchor, Rook posts the first inline and lists the other in the walkthrough. If only the second failure remains after a push, it can get its own thread. Rook uses the failure scenario to tell threads apart, so a reworded scenario can occasionally get a new thread.

If a finding can't be anchored to the patch, Rook can list it in the walkthrough comment instead of guessing a nearby line. To request another review from GitHub, use a [review command](coderabbit-config.md#review-commands).

### Suggested changes

When a fix is one small edit of the changed lines a finding points at, the comment can include a GitHub suggestion. The author can apply it with **Commit suggestion** on GitHub. Rook never applies it, pushes code or approves anything.

Rook only offers a suggestion when the edit replaces at most ten consecutive added lines that end at the finding's line, and those lines are exactly what GitHub's diff shows for the reviewed commit. Anything else, such as a change in another file, an import, text with hidden characters or a partial review, keeps the collapsed **Suggested fix (not applied)** text instead. **GitHub preview** shows the line range and marks each **Suggested change**.

### Resolving addressed findings

Under **Repositories → Publishing on GitHub**, **Resolve addressed threads** is on for repositories in **Automatic · Publish to GitHub**, including ones that were already publishing before this setting existed. It isn't available in the other modes. When a later automatic review verifies that an earlier finding is fixed, Rook replies in that finding's thread and resolves it. The reply says where Rook checked, for example:

> Rook verified the fix in `src/search.ts` line 42 at 1a2b3c4.

GitHub links the commit to the exact revision Rook checked. It isn't necessarily the commit that made the fix.

Rook only does this when its recheck read the current code and confirmed the fix there. The complete quoted line must be present in a `readFile` result when the verifier answers. A line from the patch alone, a clipped line or an omitted result isn't enough. A finding that just disappeared, moved or went outdated on GitHub stays open. Rook also leaves a thread alone when someone replied after the review started, when a person reopened it after Rook resolved it in any way, when the pull request is paused, or when it can't match the finding to exactly one of its own threads. If Rook already answered in the thread that the same commit fixes the finding, it resolves the thread without a second reply.

GitHub only lets an App resolve threads with **Contents: Read and write**, which also covers pushing code. Rook uses that access for nothing else. Its other requests use tokens that can only read code. The resolve request gets its own token for that one repository, which Rook revokes right after. If your App was created before Rook asked for this, update Rook first. Then change the permission in the App settings on GitHub and approve it on the installation. Without it, Rook still replies and the thread stays open.

Resolving can matter if branch protection requires resolved conversations before merging. Turn the switch off to keep every thread open for people to resolve. The review workspace shows what happened to each thread under **Since the previous review**. A maintainer can also comment `/rook resolve` to resolve all of Rook's open threads at once.

## Replies in review threads

Under **Repositories → Publishing on GitHub**, **Reply in review threads** is on for repositories in **Automatic · Publish to GitHub**. When someone with write access replies to one of Rook's findings, Rook answers in that thread from the current code. When the reply explains a convention, Rook saves it as a [learning](learnings.md) and says so:

> Rook saved this as a learning for future reviews of this repository.

Rook stays out of conversations between people unless someone mentions the App. See [replies and learnings](learnings.md) for the exact rule, limits and how to manage learnings.

## Live progress

For **Automatic · Publish to GitHub**, open **Repositories → Progress on GitHub**. Both switches default to on, including after an upgrade. Neither enables posting on its own. Private reviews, manual retries and continuation passes send no progress.

- **Status check** creates `Rook / Code review` on the exact head commit. Grant **Checks: Read and write** and approve the change on the App installation. If GitHub refuses permission, Rook links to the App permissions beside the switch. Reviews and comments still work. The notice clears after a successful check or a change of credentials.
- **Progress comment** shows the phase and available counts in the walkthrough comment. Previous results stay visible. The same comment becomes the final walkthrough. If the run stops without publishing, Rook restores prior content or leaves a brief stop notice.

Progress updates combine changes over roughly 20 seconds. They don't include a private dashboard URL, transcript, file contents or provider errors. A short run can go straight to a final check. Revoking access or turning off a channel can leave an earlier status visible. An [optional webhook](automation.md#instant-updates) can make the first check appear sooner.

| Check conclusion | Meaning |
| --- | --- |
| Success | Complete review with no findings or outstanding concerns |
| Neutral | Findings, unresolved earlier concerns or incomplete coverage |
| Failure | Review error or unconfirmed publication of a completed review |
| Cancelled | Cancelled or superseded by newer work |

A pending or failed check can affect GitHub’s combined status. Rook doesn't make the check required, change branch rules, install a workflow or edit another service’s checks.

## Partial reviews

With automatic posting enabled, Rook can post an incomplete review if it **checked at least 80% of its changed lines or verified a finding**. Lines reused from an earlier review don't count toward that share. If the run had lines of its own to check, it must have checked some of them.

Rook must be able to account for the entire gap. A **Partial review** notice names each missed file, the number of unchecked changed lines and the reason. If all eligible changes were reviewed but checks remain, the notice says **Verification pending**. Rook counts possible issues it couldn't verify but posts only verified findings. Missing line counts, for example after a size cutoff, keep the result private. The description stays untouched and the check stays neutral.

The next eligible push gets a full review. If you [continue the review](reviews.md#continue-an-incomplete-review) first, a completed series can update the partial post in place. Manual reviews never post on their own and must be complete to publish. See [the full coverage rules](large-reviews.md#posting-with-a-gap).

## Design references

These public examples informed the layout. They aren't fixtures or claims of feature parity.

- [cmux #1909](https://github.com/manaflow-ai/cmux/pull/1909#issuecomment-4102629713) separates the walkthrough from [discussion on a specific line](https://github.com/manaflow-ai/cmux/pull/1909#discussion_r2969259398).
- [OmniVoice #179](https://github.com/k2-fsa/OmniVoice/pull/179#issuecomment-5274329213) groups related changes separately from the [batch review](https://github.com/k2-fsa/OmniVoice/pull/179#pullrequestreview-4922270881).
- [Maxun #996](https://github.com/getmaxun/maxun/pull/996) puts severity and a direct recommendation first.
- CodeRabbit documents [PR summaries](https://docs.coderabbit.ai/pr-reviews/summaries), [walkthrough sections](https://docs.coderabbit.ai/pr-reviews/walkthroughs) and [review commands](https://docs.coderabbit.ai/reference/review-commands).
