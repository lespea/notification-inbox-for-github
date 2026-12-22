#!/usr/bin/env bash
# Print one version's section of CHANGELOG.md, without its `## X.Y.Z - date` heading.
#   changelog-section.sh [version] [--text]
# --text prints it for AMO's release notes, which Firefox shows on update: `### New` becomes
# `New:`, and blank lines between a group's heading and its items go. Fails if the version has no
# section or the section is empty.
set -euo pipefail

version="" text=false
for arg; do
  case "$arg" in
    --text) text=true ;;
    *) version="${arg#v}" ;;
  esac
done
version="${version:-$(jq -r .version package.json)}"

section="$(awk -v v="$version" '
  /^## / { if (found) exit; found = ($2 == v); next }
  found
' CHANGELOG.md | sed -e '/./,$!d' | sed -e ':a' -e '/^\n*$/{$d;N;ba' -e '}')"

[[ -n $section ]] || {
  echo "✗ CHANGELOG.md has no section (or an empty one) for $version" >&2
  exit 1
}

if $text; then
  # "### New" + blank line → "New:", one blank line between groups, and an item wrapped over
  # several lines (indented continuations) joined into one.
  awk '
    function flush() { if (item != "") print item; item = "" }
    /^### / { flush(); if (n++) print ""; print substr($0, 5) ":"; next }
    /^  +[^ ]/ && item != "" { sub(/^ +/, ""); item = item " " $0; next }
    /^$/ { flush(); next }
    { flush(); item = $0 }
    END { flush() }
  ' <<<"$section"
else
  printf '%s\n' "$section"
fi
