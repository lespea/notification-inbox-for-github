#!/usr/bin/env bash
# Cut a release: run the CI checks locally, bump the version, commit, tag vX.Y.Z and push main and
# the tag together. The tag triggers .github/workflows/release.yml, which reruns CI and creates the
# GitHub Release with the zips, and this script follows that run until it finishes. It asks before
# doing anything, showing the new version and its commits, then drafts the version's CHANGELOG.md
# section with git-cliff and opens it in $VISUAL / $EDITOR (a section already in CHANGELOG.md is
# used as it is). Publishing to AMO stays a separate, local step (`just publish`).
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
read -r -p "Write the changelog, run the checks, then commit, tag and push $tag? [y/N] " answer </dev/tty
[[ $answer == [yY]* ]] || die "cancelled"

# The changelog section, written before the checks so nothing waits on them. It goes into
# CHANGELOG.md only after they pass, so a failed run leaves the tree clean.
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
draft=""
if scripts/changelog-section.sh "$version" >/dev/null 2>&1; then
  echo "CHANGELOG.md already has a section for $version; using it."
else
  draft="$tmpdir/CHANGELOG-$version.md"
  git-cliff --config cliff.toml --unreleased --tag "$tag" --output "$draft" 2>/dev/null
  # git-cliff dates the heading in UTC; use today's local date.
  sed -i "s/^## $version - .*/## $version - $(date +%F)/" "$draft"
  cat >>"$draft" <<'EOF'

<!-- What users see on AMO and in Firefox's update details: edit freely, but keep the
"## X.Y.Z - date" heading and the ### groups (New, Fixed, Faster). This comment is dropped, and an
empty section stops the release. -->
EOF
  "${VISUAL:-${EDITOR:-vi}}" "$draft" </dev/tty >/dev/tty
  perl -0pi -e 's/\s*<!--.*?-->\s*/\n/gs; s/\A\s+//' "$draft"
  head -1 "$draft" | grep -q "^## $version - " || die "the changelog draft must start with: ## $version - <date>"
  grep -q '^- ' "$draft" || die "the changelog section for $version is empty (nothing for users?)"
fi

# Everything CI checks, so a tag never points at a commit that can't be released.
just ci

pnpm version "$version" --no-git-tag-version >/dev/null
[[ $(jq -r .version package.json) == "$version" ]] || die "pnpm set the version to $(jq -r .version package.json), not $version"

files=(package.json)
if [[ -n $draft ]]; then
  # Above the newest section, or at the end of a changelog with none yet.
  awk -v draft="$draft" '
    !done && /^## / { while ((getline line < draft) > 0) print line; print ""; done = 1 }
    { print }
    END { if (!done) { print ""; while ((getline line < draft) > 0) print line } }
  ' CHANGELOG.md >"$tmpdir/CHANGELOG.md"
  mv "$tmpdir/CHANGELOG.md" CHANGELOG.md
  # Wrap it as `just fmt` would (dprint is optional here).
  if command -v dprint >/dev/null; then dprint fmt CHANGELOG.md >/dev/null; fi
  files+=(CHANGELOG.md)
fi
scripts/changelog-section.sh "$version" >/dev/null

git commit --quiet -m "chore(release): $tag" "${files[@]}"
git tag -a "$tag" -m "$tag"
git push --atomic origin main "$tag"

echo
echo "Pushed $tag. Following the release workflow (Ctrl-C is safe: re-attach with just watch-release)."
rm -rf "$tmpdir"
exec scripts/watch-release.sh "$tag"
