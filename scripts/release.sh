#!/usr/bin/env bash
# Cut a release: run the CI checks locally, bump the version, commit, tag vX.Y.Z and push main and
# the tag together. The tag triggers .github/workflows/release.yml, which reruns CI and creates the
# GitHub Release with the zips. Publishing to AMO stays a separate, local step (`just publish`).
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

# Everything CI checks, so a tag never points at a commit that can't be released.
just ci

pnpm version "$bump" --no-git-tag-version >/dev/null
version="$(jq -r .version package.json)"
tag="v$version"
git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null && die "tag $tag already exists"

git commit --quiet -m "Release $tag" package.json
git tag -a "$tag" -m "$tag"
git push --atomic origin main "$tag"

echo
echo "Pushed $tag. CI builds the GitHub Release; follow it with:"
echo "  gh run watch \$(gh run list --workflow release.yml --limit 1 --json databaseId -q '.[0].databaseId')"
echo "Then publish to AMO with: just publish"
