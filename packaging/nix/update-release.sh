#!/usr/bin/env bash
# Points t3-server.nix at a published fork release: ./update-release.sh v0.1.16-burak.1
# Run it after the "Fork builds" workflow has published the release.
set -euo pipefail
cd "$(dirname "$0")"
tag=${1:?usage: update-release.sh <tag>}

asset=$(gh release view "$tag" -R BUR4KBEY/t3code --json assets \
  --jq '[.assets[].name | select(endswith(".AppImage"))] | if length == 1 then .[0] else empty end')
if [[ -z $asset ]]; then
  echo "Release $tag needs exactly one .AppImage asset." >&2
  exit 1
fi
hash=$(nix store prefetch-file --json \
  "https://github.com/BUR4KBEY/t3code/releases/download/$tag/$asset" | jq -r .hash)

sed -i \
  -e "s|^  tag = .*|  tag = \"$tag\";|" \
  -e "s|^  asset = .*|  asset = \"$asset\";|" \
  -e "s|^  hash = .*|  hash = \"$hash\";|" \
  t3-server.nix
echo "t3-server.nix now uses $tag ($hash)"
