# Installing and upgrading Rook

## Install an image

Use Docker with Compose v2 or newer on Linux amd64 or arm64, or Docker Desktop. Allow outbound access to GitHub over HTTPS and to your model endpoint. Rook polls GitHub, so it doesn't need a public inbound endpoint. The container defaults to two CPUs and 2 GiB of RAM. Allow space for SQLite and temporary Git objects. No separate database or worker service is needed.

1. Download one file from a [GitHub release](https://github.com/ZerNico/rook/releases/latest) into a new directory. `compose.yaml` pulls `ghcr.io/zernico/rook:latest`. `compose.pinned.yaml` selects that release’s exact multi-platform image digest. If release assets aren't available, [build locally](#build-the-image-locally).
2. Inspect the file before running it. You can compare its `sha256sum` against the release’s `SHA256SUMS` before renaming it. Rename the pinned file to `compose.yaml` if you chose it.
3. For the moving file, set `ROOK_VERSION` in a Compose `.env` to select an exact version instead of `latest`, for example `ROOK_VERSION=0.8.0`. Omit the leading `v`. The pinned file ignores this setting.
4. From that directory, run:

```sh
docker compose pull
docker compose up -d
docker compose exec rook cat /data/setup-token
```

Continue with [Create the administrator](#create-the-administrator).

## Build the image locally

The [Compose file in the source checkout](../compose.yaml) builds the image instead of pulling it. With Docker Compose and BuildKit, run from the repository root:

```sh
docker compose up --build -d
docker compose exec rook cat /data/setup-token
```

To run without Docker, see [Run a production build from source](contributing/development.md#run-a-production-build-from-source).

## Create the administrator

Open <http://127.0.0.1:3000>. Enter the one-time setup token, choose a username and set a password of 12 to 256 characters. The token grants setup access. Don't paste it into a ticket or chat. While setup is pending, the startup log shows the command to retrieve it, never its value. Rook removes the file once setup succeeds.

Rook opens [the four-step setup at `/welcome`](setup.md) to connect GitHub, choose repositories and add a model. Start with a read-only App and one test repository.

## Network and storage

**Keep the service private.** The server binds to all interfaces *inside* the container. Publish only to `127.0.0.1:3000:3000`, never plain `-p 3000:3000`. To reach a remote host use an SSH tunnel or an authenticated TLS proxy. Set `ROOK_SECURE_COOKIES=true` when serving over HTTPS. For exact origin and proxy requirements see [server configuration](configuration.md#authentication-and-origins).

Compose stores `/data` in one named volume. `docker compose down` stops the instance without deleting that volume. Use a local filesystem, not a network share. Read about [root secrets](security.md#root-secret) before managing the key separately.

Keep the Compose directory and project name stable: Compose derives the volume name from them. Renaming the directory can appear to create a fresh installation. If you see unexpected setup, stop and locate the original volume. Never initialize over the old instance, run two instances against one volume or use `docker compose down -v` to update.

## Reset a local password

Stop the server first. With Compose, replace `operator` with the administrator's username and run:

```sh
docker compose stop rook
docker compose run --rm --no-deps rook node apps/server/src/main.mjs reset-password operator
docker compose up -d
```

For a source installation, use `pnpm --filter @rook/server reset-password operator` with the same data directory and root secret. The command prompts without echoing the password, or reads the first line of standard input when piped. It revokes all sessions for that user. It doesn't apply to trusted proxy mode.

## Backup and upgrade

Read the release notes first. **Migrations run at startup, even before all startup checks have finished.** Wait for active jobs and GitHub writes to finish, stop Rook, then back up the entire volume. A running SQLite file is not a backup. This example assumes the standard Compose service, local filesystem and a trusted, encrypted backup location:

```sh
set -eu
umask 077
backup="rook-$(date -u +%Y%m%dT%H%M%SZ).tar"
docker compose stop rook
docker compose run --rm --no-deps --pull never -T --entrypoint tar rook -C /data -cf - . > "$backup"
tar -tf "$backup" >/dev/null
```

Keep the old Compose file, overrides, old image digest and the archive together. The archive is **not encrypted by tar**. It contains credentials, review data, session material and usually `rook.secret`. If using `ROOK_SECRET_FILE` or `ROOK_SECRET`, separately back up the matching secret. Never send these files to a maintainer. Check the backup and periodically test a restore in an isolated environment with outbound network disabled.

With the moving Compose file, update `ROOK_VERSION` if set. For digest pinning, replace the Compose file with the new release’s pinned file, preserving local configuration. Then run:

```sh
docker compose pull
docker compose up -d
docker compose ps
```

Sign in, verify your repositories and settings, and check Activity for interrupted work before enabling new jobs. **Settings → Account** shows the build. **Check for updates** opens GitHub only when clicked. Rook does not self-update.

## Restore or roll back

In-place database downgrades are unsupported. Stop the new instance. Recover the previous image and its matching **pre-upgrade** backup into a new, empty volume. Keep the failed volume untouched. For example, from a separate directory with the previous pinned Compose file, matching secrets and the old image already pulled:

```sh
docker compose -p rook-restored run --rm --no-deps --pull never -T --entrypoint sh rook \
  -ec 'test -z "$(ls -A /data)" && exec tar -C /data -xpf -' < /secure/path/rook-backup.tar
docker compose -p rook-restored up -d
```

Use a new project name, verify `/data` really maps to a new volume, and restore only trusted archives. Start only after the restore succeeds. Keep using that project name thereafter. If your installation uses a custom bind mount, external volume or secret mount, adjust the procedure accordingly. The database and secret must match. Do not generate a replacement key.

An old backup cannot know which reviews were posted or billed after it was taken. Keep external access blocked until you have reconciled work with GitHub and your provider. Do not blindly retry an uncertain publication.
