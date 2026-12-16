# Installing and upgrading Rook

## Install an image

Use Docker with Compose v2 or newer on Linux amd64 or arm64, or Docker Desktop. Allow outbound HTTPS to GitHub and your provider. No public inbound endpoint is needed. The default container limit is 2 CPUs and 2 GiB of RAM; allow space for the database and temporary Git objects.

1. In GitHub **Releases**, choose a release. Download `compose.yaml` for the moving `latest` channel, or `compose.pinned.yaml` for that exact multi-platform image digest. Put just the file you chose in a new directory. Rename the pinned file to `compose.yaml` if using it. The source checkout’s Compose file **builds** instead of pulling.
2. Optionally compare `sha256sum` of each downloaded file against the release’s `SHA256SUMS` before renaming it. Inspect the file before running it. For the moving file, `ROOK_VERSION=0.1.0` in a Compose `.env` selects an exact version instead of `latest`; omit the leading `v`. The pinned file ignores this setting.
3. From that directory:

```sh
docker compose pull
docker compose up -d
docker compose exec rook cat /data/setup-token
```

Open <http://127.0.0.1:3000>. The setup token is a secret, not the password. It disappears after you create the administrator. The [first review guide](../README.md#before-reviewing-your-first-pr) covers the GitHub App and model connection. Start with a read-only App and one test repository. Previewing a saved result is free of inference; starting a review can incur model charges.

**Keep the service private.** The server binds to all interfaces *inside* the container. Publish only to `127.0.0.1:3000:3000`, never plain `-p 3000:3000`. To reach a remote host use an SSH tunnel or an authenticated TLS proxy. Set `ROOK_SECURE_COOKIES=true` when serving over HTTPS. For exact origin and proxy requirements see [server configuration](../apps/server/README.md).

Keep the Compose directory and project name stable: Compose derives the volume name from them. Renaming the directory can appear to create a fresh installation. If you see unexpected setup, stop and locate the original volume. Never initialize over the old instance, run two instances against one volume or use `docker compose down -v` to update.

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

Sign in, verify your repositories and settings, and check Activity for interrupted work before enabling new jobs. **Settings → Account** shows the build. **Check for updates** opens GitHub only when clicked; Rook does not self-update.

## Restore or roll back

In-place database downgrades are unsupported. Stop the new instance. Recover the previous image and its matching **pre-upgrade** backup into a new, empty volume. Keep the failed volume untouched. For example, from a separate directory with the previous pinned Compose file, matching secrets and the old image already pulled:

```sh
docker compose -p rook-restored run --rm --no-deps --pull never -T --entrypoint sh rook \
  -ec 'test -z "$(ls -A /data)" && exec tar -C /data -xpf -' < /secure/path/rook-backup.tar
docker compose -p rook-restored up -d
```

Use a new project name, verify `/data` really maps to a new volume, and restore only trusted archives. Start only after the restore succeeds. Keep using that project name thereafter. If your installation uses a custom bind mount, external volume or secret mount, adjust the procedure accordingly. The database and secret must match. Do not generate a replacement key.

An old backup cannot know which reviews were posted or billed after it was taken. Keep external access blocked until you have reconciled work with GitHub and your provider. Do not blindly retry an uncertain publication.
