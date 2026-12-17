# Security policy

Use the latest stable release for fixes. Before 1.0, older minor series are not maintained separately. `edge`, development builds and pull requests are not supported deployment channels.

## Report privately

Use **Security → Report a vulnerability** on the GitHub repository. If private reporting is unavailable, ask the maintainer to enable it without disclosing details. Do not post sensitive details in issues, discussions, pull requests or public logs.

Include the version or image digest, deployment and authentication mode, expected and actual behavior, a minimal synthetic example and potential impact. Do not send a real repository snapshot, credentials, setup tokens, cookies, database, backups, prompts or raw logs. Only test systems and data you own or have permission to test.

## Deployment boundaries

- Rook is a single-operator service. Keep the port private. Use TLS and secure cookies for remote access. Allow proxy authentication only from an explicitly trusted immediate peer that replaces the identity header. Never mount a Docker socket or host workspace.
- Back up SQLite state and the matching root secret securely. If a credential is exposed, revoke it with the issuer and reconfigure Rook. Do not delete the root secret from an initialized installation.
- Install a dedicated GitHub App on selected repositories with minimal permissions. Keep posting off until you have checked a private review. Publication can change the PR description and create comments. Review output is advisory. It does not replace human review, tests or access controls.
- Code, diffs, instructions and model responses are untrusted. Selected repository contents leave the instance for the configured model provider. Do not let a model run code, use GitHub credentials or perform writes. The service is not a sandbox for running untrusted applications.

See [security and privacy](docs/security.md), the [installation guide](docs/installation.md) and [server configuration](docs/configuration.md).
