# Rook CLI

Run a Rook review on a local Git repository without a server, a database or GitHub credentials. The CLI never writes to GitHub. It runs the same review operation as the server (`@rook/reviewer`).

A live review sends selected code and guidance to your endpoint. Use `--context-only` to inspect the numbered change inventory, policy and effective context settings without inference. This inventory can span several model calls and doesn't include later tool results. Only use repositories whose on-disk Git configuration you trust. See [security and privacy](../../docs/security.md) and [local development](../../docs/contributing/development.md) for prerequisites.

## Usage

From the repository root:

```sh
pnpm rook --help
```

### Configure a model

Use an OpenAI-compatible Chat Completions endpoint with tool calls and JSON schema structured output. `pnpm rook provider test` checks all three capabilities.

| Setting  | Flag                 | Environment                                         |
| -------- | -------------------- | --------------------------------------------------- |
| Endpoint | `--base-url <url>`   | `ROOK_MODEL_BASE_URL`, e.g. `https://api.example.com/v1` |
| Model    | `--model <name>`     | `ROOK_MODEL`                                        |
| API key  | `--api-key-file <f>` | `ROOK_MODEL_API_KEY_FILE` or `ROOK_MODEL_API_KEY` (not both) |
| Context window | `--context-window <n>` | `ROOK_MODEL_CONTEXT_WINDOW_TOKENS` |
| Max input tokens | `--max-input <n>` | `ROOK_MODEL_MAX_INPUT_TOKENS` |
| Max output tokens | `--max-output <n>` | `ROOK_MODEL_MAX_OUTPUT_TOKENS` |

Use decimal integers. The CLI doesn't use settings stored on the server. See [model limits and defaults](../../docs/configuration.md#model-limits) for how the window and reply allowance interact. `config explain` shows per-pass ceilings before the change is sized. For example, to cap input below the window:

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
FAIL  Usage reporting — The provider did not report token usage. Rook estimates costs and cannot show exact totals.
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

Exit codes: `0` complete review (with or without findings), `2` incomplete review (size limits, budget or unverified candidates, see the summary and "Not reviewed"), `1` error, `130` cancelled. An incomplete review is not a clean review.

### Explain the effective policy

```sh
pnpm rook config explain -C ~/src/project --rev main --path src/generated/client.ts
```

```text
Revision: main (3f1c…)
Sources: built-in defaults, .coderabbit.yaml (CodeRabbit V2)
setting profile = chill  [.coderabbit.yaml (CodeRabbit V2) reviews.profile]
budget: 3600s wall, 240 requests, 400 tool calls, 4000000 tokens, 6 verifications, 10 findings, 400 files, 2000000 diff bytes
exclusions: 40 built-in (secrets enforced)
  exclude **/generated/**  [.coderabbit.yaml (CodeRabbit V2) reviews.path_filters]
path src/generated/client.ts: excluded: excluded by path filter (**/generated/** from .coderabbit.yaml (CodeRabbit V2) reviews.path_filters)
```

`config explain` exits with 1 when the policy has errors. Errors that affect file access (malformed filters, unsupported CodeRabbit versions, unknown `.rook.yaml` keys) block reviews until fixed. Ignored cosmetic settings are listed as warnings.

## Supported repository configuration

See [CodeRabbit settings and review commands](../../docs/coderabbit-config.md) for the V2 and V3 keys, `.rook.yaml`, path filters and scoped instructions. The CLI reads the trusted base revision but has no automatic polling or publication step.

## What a review does

1. Resolve `base`, `head` and their merge base, load policy from `base`, and build a numbered inventory of changed hunks. Excluded, binary, symlink and submodule entries are skipped, and both names of a rename must be allowed. Oversized files or diffs are reported as not reviewed and make the review incomplete.
2. **Investigate.** Each change group gets a fresh model conversation with four read-only tools: `readFile(path, revision, range)`, `searchCode(literal, glob)`, `findFiles(glob)` and `getDiff(path)`. `revision` is `base` or `head`, never a Git ref chosen by the model. Every result is filtered by the same policy and capped in size.
3. **Validate.** The structured result is schema-checked, with one repair attempt. Candidates are rejected when they cite a path outside the change, anchor to a line that is not an added line, cite evidence locations that do not exist or are excluded, duplicate another candidate or repeat a `--previous` finding.
4. **Verify.** Each remaining candidate goes to a fresh conversation that sees only the claim, the file's diff and the tools, and must confirm or refute it (existing guard, pre-existing bug, intentional behavior). Only confirmed findings are reported. Rejections are listed with reasons.
5. **Budgets** cover the whole run, including verification and retries: wall time, model requests, tool calls, tokens (estimated for scheduling when unreported), verifications and findings. Running out produces an error or an incomplete result, never a clean one.
