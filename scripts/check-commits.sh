#!/usr/bin/env bash
# Fail if a commit in the range has a subject that is not a Conventional Commit (see AGENTS.md).
# Merge commits are skipped. CI runs it on every pull request and push to main.
# Usage: scripts/check-commits.sh <base>..<head>
set -euo pipefail

range="${1:?usage: check-commits.sh <base>..<head>}"
types='feat|fix|perf|refactor|docs|test|build|ci|chore|revert'
pattern="^($types)(\([a-z0-9][a-z0-9-]*\))?!?: [^ ]"

bad=0
while IFS=$'\t' read -r sha subject; do
  [[ -n $sha ]] || continue
  if [[ ! $subject =~ $pattern ]]; then
    echo "✗ ${sha:0:9} $subject" >&2
    bad=1
  fi
done < <(git log --no-merges --format=$'%H\t%s' "$range")

if ((bad)); then
  cat >&2 <<EOF

Commit subjects must be Conventional Commits, type(scope): summary, with type one of
${types//|/, }.
The scope is optional. feat, fix and perf summaries go into the changelog users read, so
write them for users. See AGENTS.md.
EOF
  exit 1
fi
echo "commit check: every commit in $range is a Conventional Commit"
