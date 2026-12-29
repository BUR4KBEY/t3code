#!/usr/bin/env bash
# Writes the cask for a published fork release into a BUR4KBEY/homebrew checkout:
# ./update-cask.sh v0.1.19-burak.7 ~/Projects/homebrew
# Run it after the "Fork builds" workflow has published the release.
set -euo pipefail
usage='usage: update-cask.sh <tag> <tap checkout>'
tag=${1:?$usage}
tap=${2:?$usage}
version=${tag#v}
asset="T3-Code-$version-arm64.dmg"

if [[ ! -d $tap ]]; then
  echo "No tap checkout at $tap." >&2
  exit 1
fi
sums=$(curl -fsSL "https://github.com/BUR4KBEY/t3code/releases/download/$tag/SHA256SUMS")
hash=$(awk -v asset="$asset" '$2 == asset { print $1 }' <<<"$sums")
if [[ -z $hash ]]; then
  echo "Release $tag has no $asset." >&2
  exit 1
fi

mkdir -p "$tap/Casks/t3code"
cat >"$tap/Casks/t3code/t3-code-fork.rb" <<EOF
cask "t3-code-fork" do
  version "$version"
  sha256 "$hash"

  url "https://github.com/BUR4KBEY/t3code/releases/download/v#{version}/T3-Code-#{version}-arm64.dmg"
  name "T3 Code (BUR4KBEY fork)"
  desc "Unofficial fork of the T3 Code GUI for coding agents"
  homepage "https://github.com/BUR4KBEY/t3code"

  conflicts_with cask: "t3-code"
  depends_on arch: :arm64
  depends_on macos: :ventura

  app "T3 Code (Beta).app"

  # The app is not notarized, so Gatekeeper blocks it while it is quarantined.
  postflight_steps do
    run "/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", "{{appdir}}/T3 Code (Beta).app"]
  end
end
EOF
echo "t3-code-fork.rb now uses $tag ($hash)"
