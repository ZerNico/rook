#!/usr/bin/env bash
# CI only. No PR-controlled input is evaluated as shell or used as a path.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REF:-} == refs/heads/main ]] || exit 1
[[ $GITHUB_REPOSITORY =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || exit 1
[[ $REVISION =~ ^[a-f0-9]{40}$ && $(git rev-parse HEAD) == "$REVISION" ]] || exit 1
[[ $AMD64 =~ ^sha256:[a-f0-9]{64}$ && $ARM64 =~ ^sha256:[a-f0-9]{64}$ && $AMD64 != "$ARM64" ]] || exit 1
image="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
if [[ -n $TAG ]]; then
  [[ $TAG =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
  [[ $(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$TAG" --jq '.object.sha') == "$REVISION" ]] || exit 1
  [[ $(gh release view "$TAG" --json isDraft --jq .isDraft) == true ]] || exit 1
  latest=$(gh release list --exclude-drafts --exclude-pre-releases --limit 1 --json tagName --jq '.[0].tagName // empty')
  if [[ -n $latest ]]; then
    [[ $latest != "$TAG" && $(printf '%s\n' "$TAG" "$latest" | sort -V | tail -1) == "$TAG" ]] || exit 1
  fi
fi

# Assemble the two native indexes, preserving their SBOM and provenance manifests.
sha_tag="$image:sha-${REVISION:0:12}"
docker buildx imagetools create -t "$sha_tag" "$image@$AMD64" "$image@$ARM64"
digest=$(docker buildx imagetools inspect "$sha_tag" --format '{{printf "%s" .Manifest.Digest}}')
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
pinned="$image@$digest"
docker buildx imagetools inspect "$pinned" --raw | jq -e '
  [.manifests[].platform | select(.os == "linux") | .architecture] | sort == ["amd64", "arm64"]' || exit 1

# A late run or a recovered draft must never roll edge back to an older commit.
if [[ $(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq '.object.sha') == "$REVISION" ]]; then
  docker buildx imagetools create -t "$image:edge" "$pinned"
fi
[[ -n $TAG ]] || exit 0
version=${TAG#v}
out=$(mktemp -d)
bash scripts/release-compose.sh "$image" > "$out/compose.yaml"
bash scripts/release-compose.sh "$image" "$digest" > "$out/compose.pinned.yaml"
for file in "$out"/*.yaml; do docker compose -p rook -f "$file" config --quiet; done
(cd "$out" && sha256sum compose.yaml compose.pinned.yaml > SHA256SUMS)
gh release upload "$TAG" "$out/compose.yaml" "$out/compose.pinned.yaml" "$out/SHA256SUMS" --clobber
docker buildx imagetools create -t "$image:$version" -t "$image:${version%.*}" -t "$image:latest" "$pinned"
[[ $(docker buildx imagetools inspect "$image:$version" --format '{{printf "%s" .Manifest.Digest}}') == "$digest" ]] || exit 1
gh release edit "$TAG" --draft=false --latest
