#!/usr/bin/env bash
# Offline: resolve both downloadable variants without pulling or starting images.
set -euo pipefail
cd "$(dirname "$0")/.."
for file in scripts/*.sh; do bash -n "$file"; done
shellcheck scripts/*.sh
node --check scripts/smoke-image.mjs
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
image=ghcr.io/example/example
digest="sha256:$(printf '%064d' 1)"
bash scripts/release-compose.sh "$image" > "$work/compose.yaml"
bash scripts/release-compose.sh "$image" "$digest" > "$work/compose.pinned.yaml"
resolve() { docker compose --env-file /dev/null -p test -f "$1" config --format json; }
resolve compose.yaml > "$work/source.json"
for version in latest 0.1.0; do
  ROOK_VERSION=$version resolve "$work/compose.yaml" > "$work/download.json"
  jq -e --arg image "$image:$version" --slurpfile src "$work/source.json" '
    .services.rook.image == $image and
    (del(.services.rook.image) == ($src[0] | del(.services.rook.build)))
  ' "$work/download.json" >/dev/null
done
ROOK_VERSION=edge resolve "$work/compose.pinned.yaml" | jq -e --arg image "$image@$digest" '.services.rook.image == $image' >/dev/null
if bash scripts/release-compose.sh "$image" bad-digest >/dev/null; then exit 1; fi
if bash scripts/release-compose.sh 'ghcr.io/owner/invalid:tag' >/dev/null; then exit 1; fi
printf 'Release Compose files match the source runtime configuration.\n'

# Exercise promotion without granting access to the real gh, git or docker binaries.
# Only an explicit set of local utilities is reachable via PATH in these tests.
mkdir "$work/bin"
for tool in bash dirname sed grep tr jq mktemp sha256sum sort tail; do
  ln -s "$(command -v "$tool")" "$work/bin/$tool"
done
cat > "$work/bin/git" <<'STUB'
#!/bin/bash
set -eu
printf "%s\n" "$REVISION"
STUB
cat > "$work/bin/gh" <<'STUB'
#!/bin/bash
set -eu
printf "gh %s\n" "$*" >> "$LOG"
case "$1 $2" in
 'api '*/heads/main) printf '%s\n' "$MAIN" ;;
 'api '*/tags/*) printf '%s\n' "$REVISION" ;;
 'release view') printf 'true\n' ;;
 'release list') printf '%s\n' "$PREVIOUS" ;;
 'release upload') [[ -f $4 && -f $5 && -f $6 ]] ;;
 'release edit') [[ $4 == '--draft=false' ]] ;;
 *) exit 5 ;;
esac
STUB
cat > "$work/bin/docker" <<'STUB'
#!/bin/bash
set -eu
printf "docker %s\n" "$*" >> "$LOG"
case "$1 $2 $3" in
 'buildx imagetools inspect') if [[ "$5" == '--raw' ]]; then printf '%s\n' "$PLATFORMS";else printf '%s\n' "$DIGEST"; fi ;;
 'buildx imagetools create') : ;;
 'compose -p rook') : ;;
 *) exit 4 ;;
esac
STUB
chmod +x "$work/bin/gh" "$work/bin/git" "$work/bin/docker"
revision=0123456789abcdef0123456789abcdef01234567
platforms='{"manifests":[{"platform":{"os":"linux","architecture":"arm64"}},{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"unknown","architecture":"unknown"}}]}'
run_case() {
  env -i PATH="$work/bin" TMPDIR="$work" LOG="$work/$1.log" GITHUB_ACTIONS=true \
    GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=Example/Example REVISION="$revision" \
    MAIN="$revision" TAG=v0.1.0 PREVIOUS='' DIGEST="$digest" PLATFORMS="$platforms" \
    AMD64="sha256:$(printf '%064d' 2)" ARM64="sha256:$(printf '%064d' 3)" \
    "${@:2}" bash scripts/promote.sh > /dev/null
}
run_case first
run_case patch TAG=v0.1.1 PREVIOUS=v0.1.0
for stable in first patch; do
  grep -q 'ghcr.io/example/example:0.1 ' "$work/$stable.log"
  grep -q ':latest' "$work/$stable.log"
  tail -1 "$work/$stable.log" | grep -q 'release edit .* --draft=false --latest'
done
run_case edge TAG=''
grep -q ':sha-0123456789ab' "$work/edge.log"
grep -q ':edge' "$work/edge.log"
run_case stale TAG='' MAIN=another
if grep -q ':edge' "$work/stale.log"; then exit 1; fi
if run_case older PREVIOUS=v0.1.1; then exit 1; fi
if run_case malformed TAG=v1.0.0-rc; then exit 1; fi
if run_case missing_arch PLATFORMS='{"manifests":[]}'; then exit 1; fi
if run_case invalid AMD64=wrong; then exit 1; fi
if grep -Eq ':latest|release edit' "$work/edge.log" "$work/stale.log" "$work/missing_arch.log"; then exit 1; fi
printf 'Release, edge and refusal paths verified with stub publishers.\n'
