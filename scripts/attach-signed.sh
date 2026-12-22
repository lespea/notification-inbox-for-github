#!/usr/bin/env bash
# Attach the AMO-signed .xpi (from `just publish`, in dist/) to its GitHub Release, as
# notification-inbox-for-github-<version>.xpi, and add it to the release's SHA256SUMS.
# Refuses unless the .xpi carries Mozilla's signature and, apart from that signature, has the same
# contents as the release's extension zip (AMO reformats manifest.json, so that is compared as JSON).
# Usage: scripts/attach-signed.sh [version]   (default: package.json's)
set -euo pipefail

version="${1:-$(jq -r .version package.json)}"
version="${version#v}"
tag="v$version"
# web-ext names the signed file after the manifest name; the release uses the package name.
signed="dist/notification_inbox_for_github-$version.xpi"
asset="notification-inbox-for-github-$version.xpi"
die() {
  echo "✗ $*" >&2
  exit 1
}

[[ -f $signed ]] || die "$signed not found (just publish downloads it once AMO has signed it)"
gh release view "$tag" --json tagName >/dev/null 2>&1 || die "no GitHub Release for $tag"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

unzip -l "$signed" META-INF/mozilla.rsa >/dev/null 2>&1 || die "$signed has no Mozilla signature"

gh release download "$tag" --pattern "notification-inbox-for-github-$version-firefox.zip" --pattern SHA256SUMS --dir "$tmp/release"
unzip -q "$tmp/release/notification-inbox-for-github-$version-firefox.zip" -d "$tmp/built"
unzip -q "$signed" -d "$tmp/signed"
rm -r "$tmp/signed/META-INF"
diff <(jq -S . "$tmp/built/manifest.json") <(jq -S . "$tmp/signed/manifest.json") >/dev/null ||
  die "$signed's manifest differs from the $tag release's"
rm "$tmp/built/manifest.json" "$tmp/signed/manifest.json"
diff -r "$tmp/built" "$tmp/signed" >/dev/null || die "$signed's files differ from the $tag release's"

cp "$signed" "$tmp/$asset"
{
  grep -v "  $asset\$" "$tmp/release/SHA256SUMS" || true
  (cd "$tmp" && sha256sum -- "$asset")
} >"$tmp/SHA256SUMS"

gh release upload "$tag" "$tmp/$asset" "$tmp/SHA256SUMS" --clobber
echo "→ attached $asset (signed by Mozilla) to the $tag GitHub Release"
