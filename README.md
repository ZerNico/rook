# Rook

Rook is a self-hosted AI code reviewer for GitHub pull requests. Choose a model endpoint, review changes privately and preview what Rook would post before giving it write access.

![Rook’s inbox showing how a new null return breaks an unchanged caller (synthetic data)](docs/screenshots/review.png)

## What it does

- **Checks changes in context.** Rook follows callers across files and verifies findings in separate model conversations. It never runs code from the pull request.
- **Shows what it checked.** Inspect file and line coverage, see why Rook skipped a change and continue an incomplete review.
- **Follows new pushes.** Rook rechecks earlier findings, updates one walkthrough and avoids repeating inline comments.
- **Uses your repository rules.** Limit which files the model can read and reuse supported CodeRabbit settings and instructions from the target branch.

Rook runs in one container with one persistent volume. It polls GitHub every 30 seconds by default, so you don't need a public webhook, a separate database or a hosted Rook account. There's no telemetry or license server.

## Quick start

You need Docker with Compose v2 or newer and an OpenAI-compatible Chat Completions endpoint that supports tools and structured output.

Download **`compose.yaml`** from the [latest release](https://github.com/ZerNico/rook/releases/latest) into a new directory. The file in the source checkout [builds the image locally](docs/installation.md#build-the-image-locally) instead.

From the directory with the release file, run:

```sh
docker compose pull
docker compose up -d
docker compose exec rook cat /data/setup-token
```

Open <http://127.0.0.1:3000> and use the one-time token to create the administrator. Keep the token private.

Rook opens [setup](docs/first-review.md) at `/welcome`. To try one review privately:

1. Choose **Read only** and create a GitHub App.
2. Install it on one repository and set that repository to **Manual only**.
3. Connect your model and finish setup.
4. Choose **New review**, select an open pull request and a model, then choose **Start private review**.

A private review sends selected code to your model endpoint but posts nothing to GitHub. Your provider may charge for the review.

## Documentation

[Browse all documentation](docs/README.md) or start with one of these guides:

- [Install, back up and upgrade Rook](docs/installation.md)
- [Read a review and continue unfinished work](docs/reviews.md)
- [Set up automatic reviews and webhooks](docs/automation.md)
- [Preview and publish on GitHub](docs/github-experience.md)
- [Configure the server and review limits](docs/configuration.md)
- [Use CodeRabbit settings and review commands](docs/coderabbit-config.md)
- [Review local commits with the CLI](apps/cli/README.md)

## Contributing

See [Contributing](CONTRIBUTING.md) for how to propose a change and the [development guide](docs/development.md) to run Rook from source.

## Security

Read [what Rook can access](docs/security.md) before enabling automation. To report a vulnerability privately, follow the [security policy](SECURITY.md).

## License

Rook is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (AGPL-3.0-only). If you run a modified version for others over a network, offer those users the corresponding source as required by section 13. See [third-party notices](THIRD_PARTY_NOTICES.md).
