#!/usr/bin/env bash
# Cut a release: run the CI checks locally, bump the version, commit, tag vX.Y.Z and push main and
# the tag together. The tag triggers .github/workflows/release.yml, which reruns CI and creates the
# GitHub Release with the zips, and this script follows that run until it finishes. It asks before
# doing anything, showing the new version and its commits. Publishing to AMO stays a separate,
# local step (`just publish`).
# Usage: scripts/release.sh [patch|minor|major|X.Y.Z]
set -euo pipefail

bump="${1:-patch}"

die() {
  echo "✗ $*" >&2
  exit 1
}

[[ $(git branch --show-current) == main ]] || die "releases are cut from main"
[[ -z $(git status --porcelain) ]] || die "work tree not clean (commit or stash first)"
git fetch --quiet origin main --tags
[[ -z $(git rev-list HEAD..origin/main) ]] || die "main is behind origin/main (pull first)"

# Work out the new version first, so it can be confirmed before anything runs or changes.
current="$(jq -r .version package.json)"
[[ $current =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || die "package.json version $current is not X.Y.Z"
major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
case "$bump" in
  patch) version="$major.$minor.$((patch + 1))" ;;
  minor) version="$major.$((minor + 1)).0" ;;
  major) version="$((major + 1)).0.0" ;;
  [0-9]*.[0-9]*.[0-9]*) version="$bump" ;;
  *) die "unknown bump $bump (patch, minor, major or X.Y.Z)" ;;
esac
tag="v$version"
git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null && die "tag $tag already exists"

echo "Release v$current → $tag, with:"
git log --oneline --no-decorate "v$current..HEAD" 2>/dev/null || git log --oneline --no-decorate -10
read -r -p "Run the checks, then commit, tag and push $tag? [y/N] " answer </dev/tty
[[ $answer == [yY]* ]] || die "cancelled"

# Everything CI checks, so a tag never points at a commit that can't be released.
just ci

pnpm version "$version" --no-git-tag-version >/dev/null
[[ $(jq -r .version package.json) == "$version" ]] || die "pnpm set the version to $(jq -r .version package.json), not $version"

git commit --quiet -m "Release $tag" package.json
git tag -a "$tag" -m "$tag"
git push --atomic origin main "$tag"

echo
echo "Pushed $tag. Following the release workflow (Ctrl-C is safe: re-attach with just watch-release)."
exec scripts/watch-release.sh "$tag"
