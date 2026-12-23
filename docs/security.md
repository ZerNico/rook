# Security and privacy

Rook is a single-operator service. **Private** means Rook doesn't post to GitHub. It doesn't mean inference stays on your machine. Choose a provider approved for the repositories you review. For vulnerability reports and supported versions, see the [security policy](../SECURITY.md).

## What leaves the instance

- **Model provider:** Rook sends the selected diff, applicable guidance, review context such as the PR title and the results of permitted tool calls. The provider may retain logs. Treat those logs, credentials and repository content as sensitive. Investigation also gets the PR description, cut to about 2,000 characters and without HTML comments. Rook replaces common credential shapes in it, such as private key blocks, well-known token prefixes, authorization headers and values assigned to keys like `password` or `api_key`. Investigation can also receive up to 2,000 characters of subjects and bodies from the eight most recent non-merge commits unique to the PR. Rook omits messages from commits touching paths outside the reviewed change and applies the same redaction. This is a best effort and misses secrets in other shapes, so don't put secrets in descriptions or commit messages. Rook doesn't add either to the verifier prompt or store them as review inputs. When Rook [answers in a review thread](learnings.md), it also sends the finding, the last few messages of that thread and the code it reads. Path filters can't recognize a secret someone pastes into a comment.
- **GitHub:** Rook uses a GitHub App to read repository and PR data. Only the publisher can post reviews. An App that posts also has write access to contents, because GitHub requires it to [resolve review threads](publishing.md#resolving-addressed-findings). Rook never pushes code, but anyone with the App's private key could. [Public output](publishing.md) can include findings, comments, checks and edits to the PR description. Start with a read-only App installed on selected repositories and inspect a private preview before allowing writes.
- **Author pictures:** The browser requests photos from Rook. Rook requests them from `avatars.githubusercontent.com` by numeric ID without forwarding browser cookies or reviewer credentials. Missing pictures fall back to initials.

Rook has no telemetry, license server or hosted account requirement. The update link opens GitHub only when you click it.

## Repository access

Rook treats incoming code, PR text and model output as untrusted. Repository policy and instructions come from the pinned target revision, never the incoming version. The GitHub adapter fetches Git objects into a temporary bare repository without a checkout, hooks, submodules or package installation.

The investigator, verifier and thread answers can request bounded file reads, searches, file listings and diffs. The model gets no shell, arbitrary network access, credentials or publishing tool. The application handles GitHub and model requests. Rook doesn't run the reviewed project or require a workflow runner.

[Path restrictions](coderabbit-config.md#review-scope-and-instructions) apply to the model's diff and tools, including both names of a rename. Built-in secret patterns exclude paths such as `.env`, `.env.*`, `*.pem`, `*.key`, SSH keys, `.npmrc` and `secrets/**`. See the [full pattern list](../packages/reviewer/src/policy.ts). These filters match paths. They can't protect a secret pasted into an otherwise allowed source file.

The [CLI](../apps/cli/README.md) reads local Git objects. Use it only with repositories whose on-disk Git configuration you trust.

## Isolation and resource limits

Rook is a read-only reviewer, **not an execution sandbox**. Review work shares the server process. The operating system doesn't isolate an individual review from the service's data or network.

[Compose](../compose.yaml) runs the image as a non-root user, drops all capabilities, prevents privilege escalation and mounts the root filesystem read-only. `/data` holds persistent state. `/tmp` is non-executable temporary storage limited to 1 GiB. The container has 2 GiB of memory, two CPUs and a limit of 256 processes or threads.

Temporary files count against memory. A long Git history can exhaust temporary storage even for a small diff. Adjust both limits together if necessary. [Review budgets](configuration.md#review-limits) are separate from container limits.

Keep Git and the image updated. Don't mount the Docker socket or a host workspace. Keep automation off for untrusted authors and use a dedicated machine or VM for higher-risk installations. If you need tests, builds or linters with project plugins, prefer existing CI results. Run project code only in a separate disposable worker with no instance credentials, no Rook data volume and no network by default.

## Sign-in and remote access

Keep the backend port private. Use an SSH tunnel or HTTPS with secure cookies for remote access. Local setup uses a one-time token to create the administrator. There's no public sign-up or email recovery. Local sessions use `HttpOnly` and `SameSite=Strict` cookies. Login failures are throttled by peer address.

Authenticated browser mutations require a same-origin request or an explicitly configured origin. If you use [trusted proxy mode](configuration.md#trusted-proxy-example), the proxy must be the only route to the workspace and must overwrite the identity header. Don't rely on a client-supplied forwarding header.

### Webhook authentication

Only `POST /api/github/webhook` bypasses browser identity, session and origin checks. Rook verifies `X-Hub-Signature-256` over the raw body with the shared webhook secret, using a constant-time comparison. Missing or invalid signatures get a bare 401. Bodies over 1 MiB get a bare 413. Other methods and paths aren't exempt. A valid delivery [wakes polling](automation.md#instant-updates), not a review or write authorized by the payload.

## Root secret

A new installation creates the data directory with mode `0700`. By default it generates `rook.secret` with mode `0600`. To manage the secret yourself, provision **one** of these before setup:

- `ROOK_SECRET_FILE` points to a read-only file containing the Base64 value.
- `ROOK_SECRET` contains 32 random bytes encoded in Base64. Generate a value with `openssl rand -base64 32` and store it securely.

Rook derives separate keys with HKDF-SHA-256 for authentication, credentials, the instance marker and signed PR description sections. It encrypts provider keys, the App private key and the webhook secret with AES-256-GCM, using a random 96-bit nonce and record identity as associated data. Saved secrets aren't returned to the browser or included in events. Rook bounds stored error text and redacts known credentials. Treat logs and review records as sensitive even with these protections.

At startup Rook checks the secret against an authenticated database marker. A missing, malformed or different secret stops an initialized instance. **Restore the matching secret. Don't generate a replacement.** To rotate an exposed provider or GitHub credential, revoke it with the issuer and reconfigure that connection, not the root secret.

Back up the entire stopped data directory on encrypted storage and keep a separate secure copy of the root secret. The generated file protects against a database-only leak, not a copy of the whole volume. SQLite needs a local filesystem, not a network share. Follow [backup and recovery](installation.md#backup-and-upgrade) before upgrading.
