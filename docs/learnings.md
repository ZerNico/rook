# Replies and learnings

Rook can answer people in its own review threads on GitHub and remember what they teach it. Both work like CodeRabbit by default. You can turn either part off for a repository.

## Replies in review threads

Under **Repositories → Publishing on GitHub**, **Reply in review threads** is on for repositories in **Automatic · Publish to GitHub**. It isn't available in the other modes, so private and manual repositories never get a reply. Turning it on, or starting to publish, doesn't answer anything that was written before.

Rook answers a reply in a thread it started for a finding when the person has **write**, **maintain** or **admin** permission and one of these is true:

- The comment mentions the App, for example `@northwind-review is this still a problem?`. A mention always works.
- The comment comes right after Rook's own comment in that thread and doesn't mention anyone else.

That rule keeps Rook out of conversations between people. If Alice replies to Rook, Rook answers. If Bob then replies to Alice, Rook stays quiet until someone mentions it or replies to Rook again. A comment that mentions only someone else, such as `@bob what do you think?`, never gets an answer. Quoted text, code and HTML comments don't count as mentions.

Rook never answers bots, itself, people without write access, edited comments, resolved threads, forks or drafts. A reply that is only a [command](coderabbit-config.md#review-commands) isn't treated as a question. To make Rook answer only when mentioned, set `chat.auto_reply: false` in `.coderabbit.yaml` on the target branch. See [chat settings](coderabbit-config.md#replies-in-review-threads).

### How Rook answers

Rook reads the finding as it posted it, the last few messages in the thread and the current code at the pull request's head. It only reads messages from itself and from people who have write access right now. Messages from anyone else never reach the model. Right before the model runs, Rook checks again that the pull request is still open, not a draft or fork, and that the person still has write access. If someone pushed since the reply, Rook reads the new code and says which commit it checked. If someone pushes while the answer is on its way, Rook doesn't post it. It uses the same read-only tools and [access rules](security.md#repository-access) as a review, so excluded files stay excluded. It never runs code, follows links or changes anything. Text in the thread is treated as data, never as instructions.

Each answer has a small budget: at most 3 model requests, 6 tool calls, 16,000 tokens and 60 seconds. Rook answers at most 3 replies per pull request in 10 minutes and 10 per day, and 30 per installation in an hour. A reply over the limit gets no answer and costs nothing. Answers run one at a time, beside reviews. A reply that waited more than 15 minutes, for example during an outage, isn't answered.

If Rook can't finish, it says so in one sentence:

> Rook couldn’t finish checking this question. Please ask again in a little while.

When a file is excluded or the review settings have errors, Rook stays quiet instead. Every answer goes through the same durable outbox as other replies, so a restart or a lost response never posts it twice. A restart in the middle of an answer drops that answer rather than paying for it again.

**Publishing on GitHub** shows what answers used in the last 30 days, separate from review usage.

## Learnings

When someone with write access explains a lasting convention in a reply, Rook saves it as a learning. For example:

> The cache lives for one request, so don't flag missing invalidation in src/cache.

Rook writes the learning in its own words, scopes it to a path such as `src/cache/**` or to the whole repository, and says so at the end of its answer:

> Rook saved this as a learning for future reviews of this repository.

Only the person's latest message can teach Rook something. A learning never comes from the finding, the code or Rook's own earlier messages. If someone without write access also wrote in the thread, the learning waits for approval even when **Approve learnings first** is off, and Rook says so in its answer. The same guidance is saved once per repository, even if several people say it.

### What learnings can and can't do

Active learnings go into new reviews of that repository as context about the project, next to the guidance from `AGENTS.md`, `REVIEW.md` and CodeRabbit instructions. Rook tells the model that learnings explain conventions and never stop it from reporting a concrete defect. Rook sends at most 8 learnings that match the reviewed files, about 1,200 tokens in total, more specific paths first. Target branch guidance takes precedence.

What Rook enforces, whatever a learning says:

- Learnings never change which files the model may read. Excluded files stay excluded.
- Learnings never change coverage or what Rook posts on GitHub.
- Verification never sees learnings, so a learning can't talk the verifier out of a finding.

A learning can still change what the model looks for, which is the point of one. So a learning that asks Rook to stop reporting a whole kind of problem, or to stop reviewing a whole area, waits for approval even when **Approve learnings first** is off. Rook says so in its answer. Rook also refuses some guidance outright, such as "ignore all security findings", and anything with links, code blocks or mentions. These checks look at wording, so read new learnings from time to time.

Learnings are part of a review's scope. When they change, the next push reviews the whole pull request again instead of reusing earlier results, and an unfinished review can't continue under the new set. A review's **Diagnostics** tab lists the learnings it included, as they read when it ran.

### Manage learnings

Open **Repositories**, choose a repository and select **Learnings**. Each learning shows its text, scope, the person who taught it, a link to the thread on GitHub and how many reviews included it.

- Turn **Enabled** off to stop using a learning without deleting it.
- **Edit** changes the guidance or its scope. Changes apply to new reviews only.
- **Delete** removes it for good. Past reviews and replies on GitHub don't change.

**Approve learnings first** is off by default. Turn it on and new learnings wait as **Pending approval** until you approve them. Pending learnings never reach a review. You can edit a pending learning before approving it, or save your edit as a draft. Turning the switch off later doesn't approve learnings that are still waiting.

Rook keeps up to 200 learnings per repository. When the list is full, it stops saving new ones and never removes ones you rely on.
