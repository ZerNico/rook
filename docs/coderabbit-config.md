# CodeRabbit settings and review commands

Rook reads a subset of CodeRabbit configuration. It uses `.coderabbit.yaml` at the root of the **target commit**, or `.coderabbit.yml` if the first file is absent. A PR can't change the rules for its own review. Omit `version` or set `version: 2` for V2. Use the number `3` for V3.

## Review commands

Comment on a pull request to talk to Rook. Use `/rook` or the connected App's slug without `[bot]`. For example, an App named `northwind-review` also answers to `@northwind-review`. Commands ignore case.

| Command | What Rook does |
| --- | --- |
| `/rook review` | Reviews the latest changes, even on a commit it already reviewed. It can reuse an earlier automatic review of the same pull request, like a new push does. |
| `/rook full review` | Reviews every change from scratch. It never reuses earlier results. |
| `/rook pause` | Stops automatic reviews on this pull request. Queued and running automatic reviews stop too. A review that is already posting finishes. |
| `/rook resume` | Turns automatic reviews back on and reviews the latest changes if they still qualify. |
| `/rook resolve` | Resolves every open thread Rook started on this pull request, then replies with how many it resolved. A thread someone reopened after Rook resolved it stays open. |
| `/rook help` | Replies with this list. |

`review` and `full review` can sit on their own line in a longer comment. `pause`, `resume`, `resolve` and `help` must be the whole comment. Quoted text, code, HTML comments, a line with extra words or a second command don't count. The server doesn't add a separate `@coderabbitai` alias.

The repository must be in an [automatic mode](automation.md#repository-modes). Rook checks that the commenter is a person with **write**, **maintain** or **admin** permission. It handles each comment once, even across restarts. Separate comments can incur separate charges. A pause stays in place across restarts, closing and reopening, until someone comments `/rook resume`. Switching the repository to **Manual only** forgets paused pull requests.

With **Automatic · Publish to GitHub**, Rook answers each command with a short comment, for example `Rook queued a review of 1a2b3c4.` or `Automatic reviews are paused on this pull request.` With **Automatic · Private**, `review`, `full review`, `pause` and `resume` work without a reply, and `resolve` and `help` do nothing because Rook doesn't write to that pull request.

A command can review an older open PR or one skipped by automatic rules, including `enabled: false`. Commands don't override file access, permit drafts or forks, or change private versus public mode. Without a model, `pause`, `resume`, `resolve` and `help` still work, and Rook says it couldn't start a review.

These lines in the **PR description** aren't comments but work alongside them:

| Text | Effect |
| --- | --- |
| `@rook ignore` or `@coderabbitai ignore` | Skip automatic reviews while the line is present |
| `@rook summary` or `@coderabbitai summary` | Choose where an authorized description summary goes |

## Replies in review threads

Commands go in the PR conversation. In one of Rook's own finding threads, a person with write access can simply reply, and Rook answers. Mentioning the App, for example `@northwind-review`, always works. See [replies and learnings](learnings.md).

| V2 and V3 | How Rook uses it |
| --- | --- |
| `chat.auto_reply` | Defaults to `true`. With `false`, Rook answers a reply in its thread only when it mentions the App. |

```yaml
chat:
  auto_reply: false
```

Rook reads this setting from the target branch, like other rules. If it can't read the file, it answers mentions only. Other `chat` settings aren't supported. The repository switch **Reply in review threads** turns answers off completely.

## Automatic review rules

This V2 example adds two target branch patterns, requires either `ready` or `urgent`, and skips blocked PRs, a bot and work in progress.

```yaml
reviews:
  auto_review:
    base_branches: ["^release/.*$", "^develop$"]
    labels: ["ready", "urgent", "!blocked"]
    ignore_usernames: ["example-bot[bot]"]
    ignore_title_keywords: ["WIP", "[skip review]"]
```

All keys below are under `reviews.auto_review` in both versions unless noted.

| Key | How Rook uses it |
| --- | --- |
| `enabled` | Defaults to enabled within an automatic repository. `false` wins over labels. YAML can't enable a manual repository. |
| `description_keyword` | With `enabled: false`, an exact, case-sensitive substring in the PR description lets that PR through. Other filters still apply, including `@rook ignore`. |
| `base_branches` | RE2 patterns in addition to the repository's default branch. [Target branches](automation.md#target-branches) can override the list. |
| `labels` | At least one positive label must match if given. A matching `!` exclusion always wins. Matches are exact and case-sensitive. |
| `ignore_usernames` (V2 only) | Skip exact, case-sensitive author logins. |
| `ignore_title_keywords` (V2 only) | Skip literal keywords regardless of case, with boundaries at word-character edges. |
| `drafts` | Recognized, but drafts stay manual even when set to `true`. |

Label, username and title lists accept up to 100 nonempty strings of up to 256 characters each. Invalid lists block automatic review. Invalid branch patterns add no extra branches. Your [operator skip lists](automation.md#skip-pull-requests) apply alongside repository rules, including in V3.

## Review scope and instructions

| V2 | V3 | Effect |
| --- | --- | --- |
| `language` | `language` | Ask for summaries and findings in this language |
| `reviews.profile` | `reviews.behavior.profile` | `chill`, the default, reports defects of every severity. `assertive` also asks for minor defects and unlikely edge cases with a concrete trigger. `quiet`, which only Rook reads, reports critical and major defects only. |
| `reviews.path_filters` | `reviews.behavior.path_filters` | Filter diffs and repository tool access |
| `reviews.path_instructions` | Use instruction documents | V2 takes a list of objects with `path` and `instructions` |

Earlier versions of Rook left minor findings out under `chill`. Set `quiet` to keep that behavior.

For example, in V2:

```yaml
reviews:
  path_filters:
    - "!**/generated/**"
    - "!**/*.snap"
```

In V3, use `reviews.behavior`:

```yaml
version: 3
reviews:
  behavior:
    path_filters:
      - "src/**"
      - "!**/generated/**"
```

Filters use case-insensitive minimatch globs and include dotfiles. `!` excludes a path. Positive patterns form an allowlist. Exclusions win, with one exception: a positive CodeRabbit pattern identical to a built-in generated-file exclusion removes that default instead of adding an allowlist entry. Generated files, vendored code and lockfiles including `bun.lock` and `bun.lockb` are excluded by default. [Secret exclusions](security.md#repository-access) can't be removed.

Under **Repositories → Path filters**, enter one relative glob per line without YAML quotes or list markers. Use up to 100 patterns of at most 256 characters each. This separate allowlist can only narrow access. Clear it to return to repository rules and built-ins. An excluded file is unavailable to the model's tools as well as absent from the diff.

Rook also reads `.coderabbit/instructions/**/*.md` documents, excluding `README.md`. Frontmatter must include a string `id`. Optional keys are `name`, `paths`, `exclude` and `enabled`. Globs are relative to the directory containing `.coderabbit/`. Set `enabled: false` to skip a document. Unknown frontmatter fields cause Rook to ignore that document.

## Summary settings

| V2 | V3 equivalent |
| --- | --- |
| `reviews.high_level_summary: false` | `reviews.output.summary.placement: off` |
| `reviews.high_level_summary_in_walkthrough: true` | `reviews.output.summary.placement: walkthrough` |
| Summary on and not restricted to the walkthrough | `reviews.output.summary.placement: description` |
| `reviews.high_level_summary_placeholder` | `reviews.output.summary.placeholder` |
| `reviews.high_level_summary_instructions` | `reviews.output.summary.instructions` |

The placeholder defaults to `@coderabbitai summary`. Set a custom one-line value of at most 100 characters to replace it. `@rook summary` still works. A placeholder can request a summary even when YAML disables it, unless restricted to the walkthrough. **Only the operator can authorize PR edits.** See [summary placement](publishing.md#summary-placement).

Summary instructions replace grouped release notes with the requested format. Rook truncates them at 2,000 characters with a warning. They apply to the summary, not review rules, findings or the structured response format.

## Rook-specific policy

An optional `.rook.yaml` at the target root can add filters, guidance and lower budgets. This is separate from the server's [operator configuration](configuration.md).

```yaml
exclude: ["fixtures/**"]
include: ["src/**"]
instructions:
  - "Prefer explicit null checks."
  - path: "src/api/**"
    text: "Every handler must validate its input."
budget:
  maxToolCalls: 40
  wallSeconds: 300
```

`include` adds to the repository's positive patterns. `exclude` is case-sensitive. Neither overrides operator restrictions. The `budget` keys are `wallSeconds`, `maxRequests`, `maxToolCalls`, `maxTokens`, `maxVerifications`, `maxFindings`, `maxFiles`, `maxDiffBytes`, `maxFileDiffBytes` and `investigators`. A repository can reduce two investigators to one but cannot turn on a second read.

`AGENTS.md`, `REVIEW.md` and `CLAUDE.md` apply to changed files in their directory and below. Rook includes identical guidance once, with narrower scopes last. It doesn't follow includes inside these files.

## Check the effective policy

Run this from a [source checkout](contributing/development.md) to inspect a local target revision without inference:

```sh
pnpm rook config explain -C ~/src/project --rev main --path src/generated/client.ts
```

The [CLI](../apps/cli/README.md#explain-the-effective-policy) shows sources, filters and warnings. It doesn't read the server's settings. Rook warns about unsupported CodeRabbit keys. Access errors such as malformed path filters, filters under the wrong version's key, unsupported versions and unknown `.rook.yaml` keys block reviews rather than risking a wider scope.
