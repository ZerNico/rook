# How Rook reviews a pull request

Suppose a function now returns `null` when it can't find a user. To see whether that change breaks anything, Rook can look for callers, including ones the pull request didn't change.

## What Rook can read

Rook pins the target branch and the pull request to specific commits. It reviews the diff from their common ancestor to the pull request commit. The target branch is the trusted base for repository instructions. A pull request can't change the rules for its own review.

The model also reads the pull request description, read again when the review starts and cut to about 2,000 characters. On a small context window it is cut further or left out, so the rules, your guidance and the change always fit first. It treats it as the author's claims about what the change should do and checks the code against each one. The description never changes the rules or excuses a defect. The verifier doesn't see it, and Rook doesn't store it.

[Path filters and exclusions](coderabbit-config.md#review-scope-and-instructions) apply to diffs, file reads and searches. If either name of a renamed file is excluded, the model can't read it under either name.

## How Rook investigates the change

Rook groups related files where possible and splits large patches to fit the model's context window. Each group gets a fresh conversation with read-only tools to list files, search code, read lines and inspect diffs. The model never gets a shell, network access or credentials.

The model reads new code as its first reviewer. For every new or rewritten function it tries unusual inputs, failures and retries, cancellation and cleanup, two callers at once, unbounded growth, permission checks, error states in the UI and differences from the code it replaces. For changed contracts it also checks existing callers. It lists every defect it believes with a concrete trigger. A separate verifier drops the wrong ones, so the model doesn't hold back a plausible defect it couldn't fully prove. Work that is only repeated, slower or heavier than it could be, such as a retry without a pause, is not a defect unless a documented limit requires otherwise or it can hang, leak or exhaust a resource.

When Rook asks for an assessment of individual files, the model must mark every file or section:

- **Checked** means the model went through the defect list for its new code and checked the callers of what changed, with or without findings.
- **Open** means it needs more context, such as a caller of the changed function.
- **Blocked** means it can't read code it needs.

If files stay open and the last round of reads found new code, Rook can keep reading past the planned rounds. It reserves part of the budget for later groups and verification.

After working through the groups, Rook can give open files a second look within the same budget. It looks up the missing context and starts a fresh conversation with any excerpts it found. The same access rules apply.

## How Rook checks findings

Once the groups are covered, Rook can use spare budget to check interactions across groups. For example, one group might change the return value and another might add a caller that assumes it always gets a user.

Rook checks reported locations, removes duplicates (the same line with a similar title, so two different issues on one line both stay) and sends each remaining claim to a separate conversation for verification. The verifier gets source excerpts and can read more code if the budget allows. For code that is new in the change it checks that the trigger reaches the failure at head. It rules a claim out as unreachable only when every way to reach the code is guarded. It judges the trigger the claim states. When that trigger does not hold but the verifier confirms another one for the same line, the finding says what the verifier confirmed, in the verifier's words, and the model's suggested fix is dropped unless the verifier says it still fits. A finding never states a trigger the verifier did not confirm. When a claim depends on code that is not in the repository, such as a library or a function that is only declared, the verifier decides from the code that is there instead of leaving the claim unverified. When the changed code has callers in the repository, the failure must be reachable through one of them, and a caller that could pass something else does not count. Code that nothing in the repository calls, such as an entry point, is judged on the inputs it accepts. Only verified claims become findings. Rook doesn't run the code.

## What coverage means

Rook counts files and changed lines. Reading a caller for context doesn't count as reviewing its changes. A split file is complete only when Rook has checked all its sections. Excluded files are outside the review. Missing coverage or an unverified claim makes the review **incomplete**. When available, [Continue review](reviews.md#continue-an-incomplete-review) gives unfinished work a fresh budget on the same commits.

With automatic publishing on, Rook can post a [partial review](publishing.md#partial-reviews) with a small, named gap. Rook must account for every missed line by file and check at least 80% of the changed lines assigned to this run, excluding reused lines. A verified finding lets Rook post below that threshold if it checked some of its own lines. The GitHub check stays neutral. The next eligible push gets a full review.

## What happens on the next push

After a complete automatic review, Rook can reuse work on unchanged files unrelated to edits or earlier findings. If it can't tell which files are affected, it reviews the change from scratch.

A missing line doesn't prove a fix. Rook can recheck earlier findings against the new commit and must quote current code to mark one as addressed.

See [Large reviews](large-reviews.md) for details on grouping, budgets, coverage and follow-up pushes.
