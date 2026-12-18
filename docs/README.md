# Rook documentation

## Getting started

- [Install Rook](installation.md) with Docker Compose, create the administrator, back up your data and upgrade or roll back.
- [Set up Rook](setup.md) to connect GitHub, choose repositories, add a model and run your first private review.
- [Security and privacy](security.md) explains what the model can read, what leaves your instance and how to protect stored credentials.

## Using Rook

- [Read a review](reviews.md), inspect evidence and coverage, continue unfinished work and compare pushes.
- [Automatic reviews](automation.md) covers repository modes, target branches, skip rules and instant updates.
- [Publishing on GitHub](publishing.md) explains the preview, summaries, inline findings, status checks and partial reviews.
- [Replies and learnings](learnings.md) covers how Rook answers in its review threads and how what people teach it guides later reviews.
- [Use the CLI](../apps/cli/README.md) to review local commits without a GitHub App or running server.

## Configuration

- [Server configuration](configuration.md) lists environment variables, proxy settings, review budgets and model limits.
- [CodeRabbit settings and commands](coderabbit-config.md) covers V2 and V3 YAML, path filters, trusted instructions, `.rook.yaml` and PR commands.

## How Rook reviews

- [How Rook reviews a pull request](how-it-works.md) follows a change from the first diff to verified findings and later pushes.
- [Large reviews](large-reviews.md) explains how Rook groups changes, fits requests into context, checks coverage and resumes across passes.
- [Synthetic benchmarks](research/review-benchmark.md) compare identical patches with different callers. See the [results in JSON](research/review-benchmark-v2.json) and the [evaluation suite](../evals/README.md) for fixtures and scoring.
- [Public PR replay](research/public-replay.md) records three historical comparisons and how to reproduce them.
- [CodeRabbit comparison](research/coderabbit-comparison.md) measures how many defects CodeRabbit raised and authors fixed Rook also finds on 26 public pull requests, how often its findings are wrong and what a review costs, before and after the recall work.

## Contributing

- [Contributing to Rook](../CONTRIBUTING.md) explains how to propose a change. To report a vulnerability privately, follow the [security policy](../SECURITY.md).
- [Local development](contributing/development.md) covers source builds, hot reload, checks and offline tests.
- [Workspace layout](contributing/workspace.md) maps the [server](../apps/server/README.md), [web app](../apps/web/README.md), CLI and shared packages to their responsibilities.
- [API contract](../CONTRACT.md) describes the client and server interfaces.
- [Code host adapters](contributing/code-hosts.md) explains how the server integrates with [GitHub](../packages/github/README.md).
- [Releasing Rook](contributing/releasing.md) covers release checks, image promotion and recovery.
