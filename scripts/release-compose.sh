#!/usr/bin/env bash
# Derive both downloads from the development Compose file. Only the image source differs.
set -euo pipefail
cd "$(dirname "$0")/.."
image=${1:?expected ghcr.io/owner/repository}
digest=${2:-}
[[ $image =~ ^ghcr\.io/[a-z0-9-]+/[a-z0-9][a-z0-9._-]*$ ]] || exit 2
if [[ -n $digest ]]; then
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || exit 2
  ref="$image@$digest"
else
  ref="$image:\${ROOK_VERSION:-latest}"
fi
[[ $(grep -c '^    build: \.$' compose.yaml) == 1 ]] || { printf 'Expected one source build\n' >&2; exit 1; }
sed "s|^    build: \\.$|    image: $ref|" compose.yaml
