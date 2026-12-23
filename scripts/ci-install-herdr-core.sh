#!/bin/sh
# Put the pinned herdr-core on the PATH of a Linux x86-64 GitHub runner, as `hc`.
set -eu
pin=server/src/herdr/herdr-release.json
bin="$HOME/.local/bin"
archive="$RUNNER_TEMP/herdr-core.tar.gz"
mkdir -p "$bin"
curl -fsSL "$(jq -r '"https://github.com/\(.repository)/releases/download/\(.tag)/herdr-core-linux-x86_64.tar.gz"' "$pin")" -o "$archive"
echo "$(jq -r '.sha256["linux-x86_64"]' "$pin")  $archive" | sha256sum -c
tar -xzf "$archive" -C "$bin" herdr-core
ln -sf herdr-core "$bin/hc"
echo "$bin" >>"$GITHUB_PATH"
