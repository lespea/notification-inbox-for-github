#!/usr/bin/env bash
# Rebuild the extension from the AMO source zip in a clean directory, the way Mozilla's reviewers
# do, and require byte-identical output. Run after `just zip`.
set -euo pipefail

version="$(jq -r .version package.json)"
zip=".output/notification-inbox-for-github-$version-sources.zip"
built=".output/firefox-mv3"
[[ -f $zip && -d $built ]] || {
  echo "run \`just zip\` first ($zip / $built missing)" >&2
  exit 1
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
unzip -q "$zip" -d "$tmp/src"
(
  cd "$tmp/src"
  mise trust --quiet mise.toml
  mise install --quiet
  mise exec -- pnpm install --frozen-lockfile --silent
  mise exec -- pnpm exec wxt build -b firefox >/dev/null
)

if diff -r "$built" "$tmp/src/$built"; then
  echo "reproducible: rebuilding from $(basename "$zip") gives byte-identical output ($(find "$built" -type f | wc -l) files)"
else
  echo "✗ rebuild from the source zip differs from $built (diff above)" >&2
  exit 1
fi
