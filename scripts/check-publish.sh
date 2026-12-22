#!/usr/bin/env bash
# Guards for `just publish`: only versions that went through `just release` and CI get uploaded.
#   check-publish.sh git     before building: clean tree, HEAD is the v<version> tag, the tag is on
#                            GitHub (same object), its GitHub Release exists (CI passed), and
#                            CHANGELOG.md has its section (the AMO release notes).
#   check-publish.sh assets  after `just zip`: the local extension and source zips have the same
#                            contents as the ones CI attached to that release.
set -euo pipefail

version="$(jq -r .version package.json)"
tag="v$version"
die() {
  echo "✗ $*" >&2
  exit 1
}

case "${1:-}" in
  git)
    [[ -z $(git status --porcelain) ]] || die "work tree not clean"
    head_tag="$(git describe --exact-match --tags HEAD 2>/dev/null || true)"
    [[ $head_tag == "$tag" ]] || die "HEAD is not tagged $tag (cut releases with: just release)"
    remote="$(git ls-remote --tags origin "refs/tags/$tag" | cut -f1)"
    [[ -n $remote ]] || die "tag $tag is not on GitHub (push it)"
    [[ $remote == "$(git rev-parse "refs/tags/$tag")" ]] || die "tag $tag on GitHub differs from the local one"
    gh release view "$tag" --json tagName >/dev/null 2>&1 ||
      die "no GitHub Release for $tag yet (the release workflow creates it once CI passes)"
    scripts/changelog-section.sh "$version" >/dev/null # its release notes on AMO
    echo "publish check: $tag is tagged, pushed and released on GitHub"
    ;;
  assets)
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    gh release download "$tag" --pattern '*-firefox.zip' --pattern '*-sources.zip' --dir "$tmp/release"
    for kind in firefox sources; do
      name="notification-inbox-for-github-$version-$kind.zip"
      [[ -f "$tmp/release/$name" ]] || die "release $tag has no $name"
      unzip -q "$tmp/release/$name" -d "$tmp/release-$kind"
      unzip -q ".output/$name" -d "$tmp/local-$kind"
      diff -r "$tmp/release-$kind" "$tmp/local-$kind" >/dev/null ||
        die "local $name differs from the one on the $tag GitHub Release"
    done
    echo "publish check: local zips match the $tag GitHub Release"
    ;;
  *) die "usage: check-publish.sh git|assets" ;;
esac
