# Rook CLI

Run a Rook review on a local Git repository without a server, a database or GitHub credentials. The CLI never writes to GitHub. It runs the same review operation as the server (`@rook/reviewer`).

> **Data flow.** A review sends the selected diff, scoped repository guidance and whatever the model reads through its tools to the model endpoint you configure. Self-hosting Rook is not the same as running a local model. Files excluded by policy (built-in secret patterns, CodeRabbit filters, `.rook.yaml`) are never read, searched or sent. Use `--context-only` to inspect the numbered change inventory, policy and effective context settings without inference. This inventory can be split among several model calls. It does not include subsequent tool results.

## Usage

From the repository root:

```sh
pnpm rook --help
```

### Configure a model

Any OpenAI-compatible Chat Completions endpoint works. The endpoint must support tool calls and JSON-schema structured output; `rook provider test` checks this.

| Setting  | Flag                 | Environment                                         |
| -------- | -------------------- | --------------------------------------------------- |
| Endpoint | `--base-url <url>`   | `ROOK_MODEL_BASE_URL`, e.g. `https://api.example.com/v1` |
| Model    | `--model <name>`     | `ROOK_MODEL`                                        |
| API key  | `--api-key-file <f>` | `ROOK_MODEL_API_KEY_FILE` or `ROOK_MODEL_API_KEY` (not both) |
| Context window | `--context-window <n>` | `ROOK_MODEL_CONTEXT_WINDOW_TOKENS` |
| Max input tokens | `--max-input <n>` | `ROOK_MODEL_MAX_INPUT_TOKENS` |
| Max output tokens | `--max-output <n>` | `ROOK_MODEL_MAX_OUTPUT_TOKENS` |

Use decimal integers, e.g. `--context-window 131072 --max-output 8192`. The CLI does not use settings stored on the server. It assumes 32,768 tokens if the window is omitted and reserves one eighth of the window for output, up to 4,096 tokens, unless specified. The built-in per-pass allowance scales from 600,000 to at most 4,000,000 tokens for large changes. `config explain` shows ceilings before the change is sized. The excerpt below shows a deployment with an additional input limit:

```sh
pnpm rook review --context-only --base main --context-window 65536 --max-input 48000 --max-output 4096
```

The input ceiling is bounded by the window minus output reserve. These per-request values do not raise total review budgets. Both live benchmark runners accept the same three environment variables.

There is no `--api-key` flag, so keys do not end up in shell history. Rook sends the key only as the `Authorization` header to the configured endpoint, refuses redirects and removes the key from error messages.

### Check an endpoint

```sh
pnpm rook provider test --base-url http://127.0.0.1:11434/v1 --model qwen3-coder
```

```text
ok    Chat completion — Replied (stop)
ok    Tool call round-trip — Tool called 1x and result used
ok    Structured output — Schema-valid object returned
FAIL  Usage reporting — No token usage reported; Rook estimates costs and cannot show exact totals
```

This sends only synthetic prompts, never repository data. It exits with 1 when chat, tool calls or structured output fail. Missing usage reports are a warning: Rook estimates unreported costs for scheduling and shows known subtotals as a minimum, not a billing total. Request and time limits still apply.

### See what would be sent

```sh
pnpm rook review -C ~/src/project --base main --head my-branch --context-only
```

This prints the merge base, the effective policy and the numbered diff, including files that were skipped and why. No model is called.

### Review a branch

```sh
export ROOK_MODEL_BASE_URL=https://api.example.com/v1 ROOK_MODEL=some-model
export ROOK_MODEL_API_KEY_FILE=~/.config/rook/key
pnpm rook review -C ~/src/project --base main --head my-branch
```

- Rook reviews `merge-base(base, head)..head`, so commits that landed on `main` after the branch point are ignored.
- Repository policy and instructions are read from `--base` (the trusted target), never from the reviewed change. A branch that edits its own `.coderabbit.yaml` or `AGENTS.md` cannot change how it is reviewed.
- `--base` and `--head` accept branch names, tags or full commit ids. `-C` can point to a normal checkout or a bare repository. Rook reads Git objects only and never touches the working tree or runs repository code, hooks or diff drivers.
- Progress goes to stderr (`--quiet` hides it). Ctrl-C cancels in-flight model requests and Git commands and exits with 130.

Example output (abridged, from the offline fixture in `evals/`):

```markdown
# Rook review

main → feature · model `scripted` · complete

The change introduces a null dereference in an existing caller.

## Findings (1)

### Major: findUser() can now return null but src/greeting.ts dereferences it
`src/users.ts:10`

This change makes findUser() return null on a miss. The unchanged caller at src/greeting.ts:4 uses the result without a null check.

**Failure scenario:** Calling the caller in src/greeting.ts with an id that has no match. findUser() returns null and the caller reads a property of null, throwing a TypeError.

**Evidence:**
- src/users.ts:10: returns null on a miss
- src/greeting.ts:4: uses the result without a guard
- Verification: src/greeting.ts:4 dereferences the result without a guard.
```

Other options:

```sh
# Machine-readable ReviewResult (see packages/core/src/index.ts)
pnpm rook review --base main --format json > review.json

# Re-review without repeating earlier findings
pnpm rook review --base main --previous review.json

# Pass a PR title (treated as untrusted data, not instructions)
pnpm rook review --base main --title "Return null for unknown users"
```

Exit codes: `0` complete review (with or without findings), `2` incomplete review (size limits, budget or unverified candidates; see the summary and "Not reviewed"), `1` error, `130` cancelled. An incomplete review is not a clean review.

### Explain the effective policy

```sh
pnpm rook config explain -C ~/src/project --rev main --path src/generated/client.ts
```

```text
Revision: main (3f1c…)
Sources: built-in defaults, .coderabbit.yaml (CodeRabbit V2)
setting profile = chill  [.coderabbit.yaml (CodeRabbit V2) reviews.profile]
budget: 3600s wall, 240 requests, 400 tool calls, 4000000 tokens, 6 verifications, 10 findings, 400 files, 2000000 diff bytes
exclusions: 39 built-in (secrets enforced)
  exclude **/generated/**  [.coderabbit.yaml (CodeRabbit V2) reviews.path_filters]
path src/generated/client.ts: excluded: excluded by path filter (**/generated/** from .coderabbit.yaml (CodeRabbit V2) reviews.path_filters)
```

`config explain` exits with 1 when the policy has errors. Errors that affect file access (malformed filters, unsupported CodeRabbit versions, unknown `.rook.yaml` keys) block reviews until fixed. Ignored cosmetic settings are listed as warnings.

## Supported repository configuration

Read from the trusted base revision, in this order. Later sources may narrow access and reduce budgets but never widen them.

1. **Built-ins.** Secret and credential files (`.env*`, `*.pem`, `*.key`, SSH keys, `.npmrc`, `secrets/**`, …) are always excluded. Generated, vendored and lock files (`dist/`, `node_modules/`, lockfiles, `*.min.js`, …) are excluded by default.
2. **CodeRabbit** `.coderabbit.yaml` (preferred) or `.coderabbit.yml`. With no `version` or `version: 2` it is read as V2; `version: 3` as V3. Supported keys:
   - `language`; `reviews.profile` (V2) / `reviews.behavior.profile` (V3): `chill` omits minor findings;
   - `reviews.auto_review.enabled`, `.base_branches` and `.labels` (V2 and V3) plus `.ignore_usernames` and `.ignore_title_keywords` (V2 only), for [server automation](../../README.md#who-can-start-a-review). `.drafts` is recognized but cannot enable automatic draft reviews;
   - `reviews.high_level_summary`, `reviews.high_level_summary_in_walkthrough` (V2) and `reviews.output.summary.placement` (V3, `description` / `walkthrough` / `off`), recorded for the server publisher. Editing a PR description requires independent operator permission. The CLI has no GitHub write action;
   - `reviews.high_level_summary_placeholder` (V2) / `reviews.output.summary.placeholder` (V3), default `@coderabbitai summary`. `@rook summary` always works too. When the PR description has the placeholder on its own line outside code, Rook’s signed summary section replaces it instead of being appended. Like CodeRabbit, the placeholder still gets a summary when the summary is off, unless it belongs in the walkthrough. Operator permission is still required;
   - `reviews.high_level_summary_instructions` (V2) / `reviews.output.summary.instructions` (V3): trusted guidance on how to write the summary, at most 2,000 characters (longer text is cut with a policy warning). It cannot change review rules, findings or the answer format;
   - `reviews.path_filters` (V2) / `reviews.behavior.path_filters` (V3): minimatch globs, case-insensitive, dotfiles included. `!` excludes and exclusions always win. Any include turns the list into an allowlist. An include that exactly matches a default generated-file exclusion removes that default. Secret exclusions cannot be removed;
   - `reviews.path_instructions` (V2) and `.coderabbit/instructions/**/*.md` documents with `id`, `name`, `paths`, `exclude`, `enabled` frontmatter (paths relative to the directory containing `.coderabbit/`).
   Other keys are reported as ignored. Behavioral parity with CodeRabbit is not promised.
3. **`.rook.yaml`** (optional):

   ```yaml
   exclude: ['fixtures/**']
   include: ['src/**']
   instructions:
     - 'Prefer explicit null checks.'
     - path: 'src/api/**'
       text: 'Every handler must validate its input.'
   budget: { maxToolCalls: 40, wallSeconds: 300 } # can only be lowered
   ```

4. **Scoped guidance.** `AGENTS.md`, `REVIEW.md` and `CLAUDE.md` apply to changed files in their directory and below. Identical text is included once, and narrower scopes are listed last. Includes inside these files are not followed.

## What a review does

1. Resolve `base`, `head` and their merge base, load policy from `base`, and build a numbered inventory of changed hunks. Excluded, binary, symlink and submodule entries are skipped, and both names of a rename must be allowed. Oversized files or diffs are reported as not reviewed and make the review incomplete.
2. **Investigate.** One model conversation with four read-only tools: `readFile(path, revision, range)`, `searchCode(literal, glob)`, `findFiles(glob)` and `getDiff(path)`. `revision` is `base` or `head`, never a Git ref chosen by the model. Every result is filtered by the same policy and capped in size.
3. **Validate.** The structured result is schema-checked, with one repair attempt. Candidates are rejected when they cite a path outside the change, anchor to a line that is not an added line, cite evidence locations that do not exist or are excluded, duplicate another candidate or repeat a `--previous` finding.
4. **Verify.** Each remaining candidate goes to a fresh conversation that sees only the claim, the file's diff and the tools, and must confirm or refute it (existing guard, pre-existing bug, intentional behavior). Only confirmed findings are reported. Rejections are listed with reasons.
5. **Budgets** cover the whole run, including verification and retries: wall time, model requests, tool calls, tokens (when the endpoint reports usage), verifications and findings. Running out produces an error or an incomplete result, never a clean one.
