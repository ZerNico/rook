# Releasing Rook

Rook ships as one multi-platform image and two Compose downloads. The GitHub owner and repository come from the workflow context. No npm publishing, application credentials, deployment key or long-lived registry token is required. The root `package.json` supplies the product version. Release Please owns the manifest and changelog.

For operator instructions, see [installation and upgrades](../installation.md). The [release workflow](../../.github/workflows/release.yml) calls the [image build](../../.github/workflows/image.yml). [Promotion](../../scripts/promote.sh) generates both downloads from the [source Compose file](../../compose.yaml) using [release-compose.sh](../../scripts/release-compose.sh).

## First publication checklist

1. Review the intended public tree and history for secrets, private data, asset rights and third-party notices. Do not push local tooling refs, use `--mirror`, or include `.rook`, credentials or live screenshots. Review [the license](../../LICENSE) and [security policy](../../SECURITY.md). Create the repository with `main` as its default branch. Use a conventional first commit such as `feat: introduce Rook`.
2. Enable private vulnerability reporting, secret scanning and push protection where available. Enable Actions, allow GitHub Actions to create pull requests, and allow the repository workflow to write its own GHCR package. Use protected `main`, squash merges with conventional titles, and review changes to workflow files, dependencies and the Dockerfile. The Release workflow calls Checks on `main`. PRs run read-only Checks directly.
3. Check runner availability and billing: releases use native `ubuntu-24.04` and `ubuntu-24.04-arm`. If these are unavailable, leave publishing off. Run the initial checks, then set the **repository Actions variable** `ROOK_RELEASES` to `true` and manually run **Release** from `main` with no recovery tag. This opts in to actual publishing, including rolling development images. Forks do not inherit this variable.
4. Check the first `edge` image in GitHub Packages. GHCR can create a **private** package even for a public repository. Link it to the repository if needed, set the intended visibility, and verify an anonymous pull from a clean environment before announcing a public release. The package name is `ghcr.io/<owner>/<repository>` in lowercase.
5. Review the version proposed by the Release Please PR. Check the generated manifest, package version, changelog, migration and rollback notes and known limitations. A PR created by `GITHUB_TOKEN` may not trigger a `pull_request` workflow. Use **Checks → Run workflow** on the release branch if necessary and verify that commit before merging. Do not bypass required checks.
6. Merge the release PR when ready. Verify the resulting release, both downloads, checksums, image platforms and anonymous install. Test GitHub App onboarding with a dedicated read-only test installation before recommending unattended posting. Never use a real repository or paid endpoint for CI.

## Pipeline

- A passing `main` run updates the release PR from conventional commits. Ordinary pushes publish `edge` and `sha-<12 hex>` only. Breaking changes before 1.0 advance the minor version. No floating `0` tag.
- Merging the release PR creates a tag and a **draft** GitHub Release. The workflow continues directly, rather than relying on a second tag-triggered workflow. A failed draft can leave a tag. A tag alone is not a successful release.
- Both native runners build and push **by digest** with SBOMs and BuildKit provenance. They pull the exact digest back, run a network-isolated smoke test, and on stable releases also test upgrading from the preceding stable image if one exists. Untagged blobs can exist in the registry before verification. Attestations are not a separate cryptographic publisher signature.
- After both checks, promotion assembles the multi-platform index, checks its architectures and adds the short-SHA tag. `edge` only moves if the revision is still the tip of `main`. For stable releases, the workflow uploads `compose.yaml`, `compose.pinned.yaml` and `SHA256SUMS`, tags the same index with `X.Y.Z`, `X.Y` and `latest`, verifies the exact version digest, then publishes the draft. The pinned Compose asset uses the index digest. Use it for reproducible deployments.
- Settings shows the version, an exact source link for CI images and the revision on development builds where known. **Check for updates** is a user-initiated external GitHub link, not an automatic network check. `ROOK_BUILD_CHANNEL`, `ROOK_BUILD_REPOSITORY` and `ROOK_BUILD_REVISION` are public image build arguments, never secrets.

## Local verification

Run `pnpm check` and `pnpm test:e2e` sequentially. Also run:

```sh
actionlint .github/workflows/*.yml
bash scripts/test-release.sh
docker build -t rook:smoke .
bash scripts/smoke-image.sh rook:smoke
# Optional: both tags must be present locally.
bash scripts/smoke-image.sh rook:smoke rook:previous
```

The scripts need Bash, Node 24, Docker with Compose, ShellCheck, jq and tar. Smoke tests publish no port and use only randomly named, labelled throwaway containers and volumes, synthetic credentials and loopback HTTP. They exercise installation, authentication, same-origin checks, saved settings, restart, backup and restore, and refusal to regenerate a missing secret. They do not contact GitHub or run inference. Use `pnpm licenses list --prod` and inspect the built image’s SBOM and dependency advisories before promotion.

## Recovery

If a job fails, inspect the failing step and the actual registry state. Prefer **Re-run failed jobs**. If the Release Please step already created a tag and draft, run **Release** from `main` with its exact `recover_tag` (for example `v0.1.0`). Recovery requires the existing draft and a matching stable version on the history of `main`. Never move a published tag. If an image or release is already public and incorrect, fix forward with a new patch release. GitHub Releases and GHCR are not an atomic transaction.

For user rollback, restore the previous image **and** its matching stopped-volume backup. See [installation and recovery](../installation.md). To pause future publishing, remove the `ROOK_RELEASES` variable. This does not cancel in-flight jobs.
