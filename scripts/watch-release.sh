#!/usr/bin/env bash
# Follow the release workflow for a tag until it finishes, then show the GitHub Release.
# Exits non-zero if the workflow fails. Usage: scripts/watch-release.sh [vX.Y.Z]
# (default: v<version> from package.json)
set -euo pipefail

tag="${1:-v$(jq -r .version package.json)}"
die() {
  echo "✗ $*" >&2
  exit 1
}

sha="$(git rev-parse --quiet --verify "refs/tags/$tag^{commit}")" || die "no local tag $tag"

# The run appears a few seconds after the push; wait up to a minute for it.
run=""
for _ in $(seq 30); do
  run="$(gh run list --workflow release.yml --commit "$sha" --event push --limit 1 \
    --json databaseId -q '.[0].databaseId // empty')"
  [[ -n $run ]] && break
  sleep 2
done
[[ -n $run ]] || die "no release workflow run for $tag ($sha) yet; retry with: just watch-release $tag"

gh run watch "$run" --exit-status || die "release workflow for $tag failed: gh run view $run --log-failed"

echo
gh release view "$tag"
echo
echo "Release $tag is up. Publish to AMO with: just publish"
