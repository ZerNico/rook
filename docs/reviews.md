# Read a review

The inbox groups reviews by repository and pull request. Open a PR to see the revision Rook reviewed. The GitHub badge shows the PR’s **current** state. A merge, closure, draft change or new commit doesn't change the saved result.

![A verified finding beside the changed line in the light diff viewer (synthetic data)](screenshots/diff.png)

## Check the evidence

A finding names the changed line, the failure it can cause and the code that supports it. For example, a lookup may now return `null` while an unchanged caller still reads a property from the result. Use **View in diff** to see the change in context.

Rook checks candidate locations and sends each remaining claim to a fresh model conversation for verification. A verified finding is a judgment about the code, not a failing test. The model never runs the project. **Activity** shows the work Rook did, not private reasoning. **GitHub preview** shows the proposed [public output](publishing.md).

Use `/` to search the inbox, `J` and `K` to move between reviews, and `Z` for focus mode. In the diff, use `F` to search paths, `{` and `}` to move between files, and `[` and `]` to move between findings. Press `?` for shortcuts.

## Check coverage and usage

A **partial review** has gaps in coverage. **Verification pending** means Rook checked the changes but still has possible issues to verify. Both can have confirmed findings. Compare the file and changed-line counts with the list of skipped paths. The diff may include changes Rook captured but didn't finish checking.

In **Review details → Diagnostics**, **Verification pending** lists checks that did not finish. **Set aside** lists proposals that Rook won't retry, such as duplicate reports and issues it ruled out. Neither list is a set of confirmed findings.

Open **Usage by stage** in the review details to see requests, tool calls, tokens and why work stopped. The [CLI](../apps/cli/README.md) shows the same breakdown. Older reviews may show only a total. A token subtotal is a minimum when the provider omits usage for some requests.

Check which limit ran out before increasing it. A larger context window can fit more code into one request, but it doesn't buy more requests. See [review limits](configuration.md#review-limits) and [how large reviews work](large-reviews.md).

## Continue an incomplete review

Choose **Continue review**, then **Start another pass** to resume at the same revision. Rook skips completed files and resumes a partial file at its first unchecked changed line. Rook retries pending checks directly. If all files are done, only verification runs. Each pass gets a fresh budget and can cost money. You decide whether to start each one.

- **Whole review** is the default for a running, incomplete or finished continuation. It combines the captured diff, pending work and verified findings through the selected pass.
- **Review history → This pass** shows just that pass. Activity and usage always belong to one pass.
- **Start over** starts a new private review from the beginning. Older reviews without a checkpoint must start over once. A changed provider or access policy can also require a fresh start.

A continuation sends no live progress to GitHub. If the original review was automatic with posting enabled, Rook publishes the **completed series** once, provided posting is still on, the revision is current and the publication checks pass. This can replace a [partial review](publishing.md#partial-reviews). Other continuations stay private. The completed GitHub preview includes findings from all passes.

## Compare pushes

For [automatic reviews](automation.md), Rook keeps the full current diff, prioritizes new edits and rechecks callers and dependencies. It can reuse unchanged, independent JavaScript and TypeScript changes from a comparable completed review. A changed target, a force-push that breaks ancestry, missing history or unsupported dependencies mean fresh investigation. A posted partial review forces a full review on the next eligible push.

Rook distinguishes **new** and **still-present** findings from **addressed**, **outdated** and **unconfirmed** ones. After a complete review, Rook can recheck up to four earlier findings in edited files. Each gets a separate read-only check using the remaining verification budget. To mark a finding addressed, Rook must cite current code that prevents the failure. If it can't tell, the workspace explains why. A missing finding isn't proof of a fix. On a publishing repository, Rook can [resolve the thread](publishing.md#resolving-addressed-findings) of a finding its recheck verified as fixed.

## Find an earlier run

Open **Review history** in the review header to inspect an earlier push, retry or pass without starting new work. The picker draws from the latest 200 runs across the instance. Older direct links still work.

For the full archive, choose **Repositories → View reviews** or select the repository name in a review header. Search by `#number`, title, branch, author, commit SHA or model. On a publishing repository, the page also shows how many of the comments Rook posted in the last 90 days were confirmed fixed. Only fixes Rook checked in a later review count, so the real share can be higher. Retrying a review starts a private run pinned to the saved revision. To review a newer commit yourself, choose **New review**.
