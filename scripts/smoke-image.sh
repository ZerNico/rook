#!/usr/bin/env bash
# Offline smoke test for a locally built production image.
#
#   scripts/smoke-image.sh <image> [<prior-image>]
#
# <image> is the image under test. <prior-image> is an optional earlier build used to check
# an upgrade; without it the same image is recreated on the same volume instead. Both must
# already exist locally: the script never pulls, builds, pushes or publishes anything.
#
# It checks, using only throwaway resources:
#   1. first-run setup, sign-in, sign-out and the same-origin and anonymous refusals;
#   2. settings, the session and the sign-in surviving a stop and a recreated container;
#   3. an upgrade from <prior-image> (or a recreate) on the same volume;
#   4. an offline backup of the stopped volume, restored into a new volume and verified;
#   5. a restore without rook.secret refusing to start and not generating a new secret.
#
# Containers use the compose.yaml runtime settings (read-only root filesystem, /tmp tmpfs,
# dropped capabilities, no-new-privileges, resource limits, the image's non-root user) plus
# --network none and --pull=never. No port is published: requests are made with
# `docker exec node` against the container's own loopback address. Every container and volume
# is named with a random per-run prefix and labelled; cleanup removes only resources that
# this run created and still carry its label. Credentials are generated per run, passed
# through the environment (never arguments) and never printed; failure logs are redacted.
#
# Needs Bash 3.2+, Docker and Node 24 on the host. Do not run it with `bash -x`.
set -euo pipefail
umask 077

case $- in
  *x*)
    echo 'smoke: refusing to run with xtrace enabled (it would print credentials)' >&2
    exit 2
    ;;
esac

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HELPER="$SCRIPT_DIR/smoke-image.mjs"
LABEL_KEY=rook.smoke.run
OPERATOR=smoke-operator

log() { printf 'smoke: %s\n' "$*"; }
die() {
  printf 'smoke: %s\n' "$*" >&2
  exit 1
}
usage() {
  echo 'usage: scripts/smoke-image.sh <image> [<prior-image>]' >&2
  exit 2
}

[ $# -ge 1 ] && [ $# -le 2 ] || usage
for argument in "$@"; do
  case $argument in
    '' | -*) usage ;;
  esac
done
command -v docker >/dev/null 2>&1 || die 'docker is required'
command -v node >/dev/null 2>&1 || die 'node is required'
[ -f "$HELPER" ] || die 'scripts/smoke-image.mjs is missing'
docker info >/dev/null 2>&1 || die 'the docker daemon is not reachable'

# Resolve to immutable local image IDs. A missing image is an error, never a pull.
resolve_image() {
  docker image inspect --format '{{.Id}}' "$1" 2>/dev/null ||
    die "image '$1' is not present locally (this script never pulls)"
}
require_nonroot_image() {
  local user
  user=$(docker image inspect --format '{{.Config.User}}' "$1")
  case $user in
    '' | 0 | 0:* | root | root:*) die 'the image does not default to a non-root user' ;;
  esac
}

NEW_ID=$(resolve_image "$1")
require_nonroot_image "$NEW_ID"
PRIOR_ID=
if [ $# -eq 2 ]; then
  PRIOR_ID=$(resolve_image "$2")
  require_nonroot_image "$PRIOR_ID"
fi

# Per-run identity and synthetic credentials. Nothing here is reused from the environment.
RUN_ID=$(node -e "process.stdout.write(require('node:crypto').randomBytes(6).toString('hex'))")
PREFIX="rook-smoke-$RUN_ID"
PASSWORD=$(node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('base64url'))")
COOKIE=
STEP_OUT=
CONTAINER=
CONTAINER_SEQ=0
CONTAINERS=()
VOLUMES=()
WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/rook-smoke.XXXXXX")

# Remove only what this run created. Each resource is checked for this run's label first.
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  local name label
  for name in ${CONTAINERS[@]+"${CONTAINERS[@]}"}; do
    label=$(docker container inspect --format "{{index .Config.Labels \"$LABEL_KEY\"}}" "$name" 2>/dev/null)
    if [ "$label" = "$RUN_ID" ]; then
      docker rm -f -v "$name" >/dev/null 2>&1
    fi
  done
  for name in ${VOLUMES[@]+"${VOLUMES[@]}"}; do
    label=$(docker volume inspect --format "{{index .Labels \"$LABEL_KEY\"}}" "$name" 2>/dev/null)
    if [ "$label" = "$RUN_ID" ]; then
      docker volume rm -f "$name" >/dev/null 2>&1
    fi
  done
  case $WORKDIR in
    */rook-smoke.*) rm -rf "$WORKDIR" ;;
  esac
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Flags shared by every container, mirroring compose.yaml plus isolation.
SANDBOX=(
  --pull=never
  --network none
  --read-only
  --cap-drop ALL
  --security-opt no-new-privileges:true
  --label "$LABEL_KEY=$RUN_ID"
)

new_volume() {
  local name=$1
  if docker volume inspect "$name" >/dev/null 2>&1; then
    die 'a volume with the generated name already exists'
  fi
  VOLUMES+=("$name")
  docker volume create --label "$LABEL_KEY=$RUN_ID" "$name" >/dev/null || die 'could not create a volume'
}

next_container() {
  CONTAINER_SEQ=$((CONTAINER_SEQ + 1))
  CONTAINER="$PREFIX-$1$CONTAINER_SEQ"
  CONTAINERS+=("$CONTAINER")
}

# Redacted tail of the current container's log, for failures only.
diagnose() {
  [ -n "$CONTAINER" ] || return 0
  {
    echo "smoke: last log lines of $CONTAINER (redacted):"
    docker logs --tail 40 "$CONTAINER" 2>&1 |
      SMOKE_STEP=redact SMOKE_PASSWORD=$PASSWORD SMOKE_COOKIE=$COOKIE node "$HELPER" || true
  } >&2
}

# Run one helper step inside the current container; its stdout lands in STEP_OUT.
step() {
  local name=$1
  if STEP_OUT=$(
    SMOKE_STEP=$name SMOKE_USERNAME=$OPERATOR SMOKE_PASSWORD=$PASSWORD SMOKE_COOKIE=$COOKIE \
      docker exec -i -e SMOKE_STEP -e SMOKE_USERNAME -e SMOKE_PASSWORD -e SMOKE_COOKIE \
      "$CONTAINER" node --input-type=module - <"$HELPER"
  ); then
    return 0
  fi
  STEP_OUT=
  diagnose
  die "step '$name' failed"
}

start_server() {
  local image=$1 volume=$2
  next_container app
  docker create "${SANDBOX[@]}" --name "$CONTAINER" \
    --init \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=1g,mode=1777 \
    --memory 2g --pids-limit 256 --cpus 2 \
    -v "$volume:/data" \
    -e ROOK_DATA_DIR=/data -e ROOK_HOST=0.0.0.0 -e ROOK_PORT=3000 \
    "$image" >/dev/null || die 'could not create the container'
  [ "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$CONTAINER")" = true ] ||
    die 'root filesystem is not read-only'
  [ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$CONTAINER")" = none ] ||
    die 'container is not isolated from the network'
  docker start "$CONTAINER" >/dev/null || die 'could not start the container'
  step wait
}

# Graceful stop (SIGTERM through the init process) must end with exit status 0.
stop_server() {
  docker stop --time 30 "$CONTAINER" >/dev/null || die 'could not stop the container'
  local code
  code=$(docker inspect --format '{{.State.ExitCode}}' "$CONTAINER")
  if [ "$code" != 0 ]; then
    diagnose
    die "the server exited with status $code after SIGTERM"
  fi
  docker rm -v "$CONTAINER" >/dev/null || die 'could not remove the container'
}

provision() {
  local image=$1 volume=$2
  start_server "$image" "$volume"
  step hardening
  step setup
  COOKIE=$STEP_OUT
  [ -n "$COOKIE" ] || die 'setup returned no session'
  step configure
  COOKIE=$STEP_OUT
  [ -n "$COOKIE" ] || die 'sign-in returned no session'
  stop_server
}

verify_on() {
  local image=$1 volume=$2
  start_server "$image" "$volume"
  step verify
  stop_server
}

# Run a throwaway tar container from the image under test with the same restrictions.
tar_run() {
  next_container tar
  docker run --rm "${SANDBOX[@]}" --name "$CONTAINER" \
    --memory 512m --pids-limit 64 --entrypoint tar "$@"
}

log 'fresh setup, sign-in and persisted settings'
VOLUME_FRESH="$PREFIX-fresh"
new_volume "$VOLUME_FRESH"
provision "$NEW_ID" "$VOLUME_FRESH"

log 'recreated container on the same volume'
verify_on "$NEW_ID" "$VOLUME_FRESH"
BACKUP_VOLUME=$VOLUME_FRESH

if [ -n "$PRIOR_ID" ]; then
  log 'upgrade: prior image provisions the volume, image under test takes over'
  VOLUME_UPGRADE="$PREFIX-upgrade"
  new_volume "$VOLUME_UPGRADE"
  # Earlier builds could not bootstrap accounts containing a hyphen.
  OPERATOR=smoke_operator
  provision "$PRIOR_ID" "$VOLUME_UPGRADE"
  verify_on "$NEW_ID" "$VOLUME_UPGRADE"
  BACKUP_VOLUME=$VOLUME_UPGRADE
else
  log 'no prior image given: the recreate above stands in for an upgrade'
fi

log 'offline backup of the stopped volume'
BACKUP_FILE="$WORKDIR/data.tar"
tar_run -v "$BACKUP_VOLUME:/data:ro" "$NEW_ID" -C /data -cf - . >"$BACKUP_FILE" ||
  die 'backup failed'
listing=$(tar -tf "$BACKUP_FILE") || die 'the backup archive is unreadable'
for member in rook.sqlite auth.sqlite rook.secret; do
  case "$listing"$'\n' in
    *"/$member"$'\n'*) ;;
    *) die "the backup lacks $member" ;;
  esac
done

log 'restore into a new volume and verify persisted state'
VOLUME_RESTORED="$PREFIX-restored"
new_volume "$VOLUME_RESTORED"
tar_run -i -v "$VOLUME_RESTORED:/data" "$NEW_ID" -C /data -xpf - <"$BACKUP_FILE" ||
  die 'restore failed'
verify_on "$NEW_ID" "$VOLUME_RESTORED"

log 'restore without rook.secret must refuse to start and must not create a secret'
VOLUME_NO_SECRET="$PREFIX-nosecret"
new_volume "$VOLUME_NO_SECRET"
tar_run -i -v "$VOLUME_NO_SECRET:/data" "$NEW_ID" -C /data -xpf - --exclude=rook.secret \
  <"$BACKUP_FILE" || die 'partial restore failed'
next_container app
docker create "${SANDBOX[@]}" --name "$CONTAINER" --init \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=1g,mode=1777 \
  --memory 2g --pids-limit 256 --cpus 2 \
  -v "$VOLUME_NO_SECRET:/data" \
  -e ROOK_DATA_DIR=/data -e ROOK_HOST=0.0.0.0 -e ROOK_PORT=3000 \
  "$NEW_ID" >/dev/null || die 'could not create the container'
docker start "$CONTAINER" >/dev/null || die 'could not start the container'
waited=0
while [ "$(docker inspect --format '{{.State.Status}}' "$CONTAINER")" != exited ]; do
  waited=$((waited + 1))
  if [ "$waited" -gt 60 ]; then
    diagnose
    die 'the server kept running without its root secret'
  fi
  sleep 1
done
code=$(docker inspect --format '{{.State.ExitCode}}' "$CONTAINER")
[ "$code" != 0 ] || die 'the server exited cleanly without its root secret'
logs=$(docker logs "$CONTAINER" 2>&1)
case $logs in
  *'root secret is missing'*) ;;
  *)
    diagnose
    die 'the server stopped for a reason other than the missing root secret'
    ;;
esac
next_container probe
docker run --rm "${SANDBOX[@]}" --name "$CONTAINER" --entrypoint test \
  -v "$VOLUME_NO_SECRET:/data:ro" "$NEW_ID" ! -e /data/rook.secret ||
  die 'a replacement root secret was generated for an initialized volume'

log 'ok: setup, sign-in, persistence, recreate/upgrade, offline backup and restore verified'
