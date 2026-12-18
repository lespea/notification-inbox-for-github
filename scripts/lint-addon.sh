#!/usr/bin/env bash
# Run Mozilla's add-on linter (what AMO runs on upload) against the built extension and fail on
# every error, warning and notice, except the allowlisted ones below.
#
# Allowlist:
#   UNSAFE_VAR_ASSIGNMENT in chunks/svelte-*.js: Svelte's runtime clones compiler-generated static
#   template strings via innerHTML. No user or API data flows through it (the app never uses {@html}).
#
#   The same finding in content-scripts/inpage.js, the inbox drawn in github.com, whose script is
#   one file with Svelte's runtime in it (WXT doesn't split content scripts): only at that same line
#   of the runtime, `element.innerHTML = value;` in set_inner_html(), checked in the built file.
#
#   KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION for data_collection_permissions: the manifest
#   has no gecko_android key, so the add-on is only offered on desktop Firefox. The linter still
#   applies gecko's strict_min_version to Android and notes that this key needs a newer one there.
#
# Also checks amo-metadata.json against AMO's length limits, which `web-ext sign` only reports by
# failing the submission. It ships in the source zip, so it has to be right before the release.
set -euo pipefail

dir="${1:?usage: lint-addon.sh <built-extension-dir>}"

json="$(pnpm exec web-ext lint --source-dir "$dir" --output json || true)"

svelte='(.code == "UNSAFE_VAR_ASSIGNMENT" and ((.file // "") | test("^chunks/svelte-[^/]+\\.js$")))'
# The line numbers in content-scripts/inpage.js that are Svelte's set_inner_html (see above).
inpage_lines="$(awk '/^\tfunction set_inner_html\(element, value\) \{$/ { f = NR } f && NR <= f + 2 && /^\t\telement\.innerHTML = value;$/ { print NR }' "$dir/content-scripts/inpage.js" 2>/dev/null | paste -sd, -)"
svelte="($svelte or (.code == \"UNSAFE_VAR_ASSIGNMENT\" and .file == \"content-scripts/inpage.js\" and ([.line] | inside([${inpage_lines}]))))"
android='(.code == "KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION" and ((.description // "") | test("gecko\\.data_collection_permissions")))'
allowed="($svelte or $android)"

summary="$(jq -r "[(.errors + .warnings + .notices)[] | select($svelte)] | length" <<<"$json")"
problems="$(jq -r "
  [(.errors[] | . + {level: \"error\"}), (.warnings[] | . + {level: \"warning\"}), (.notices[] | . + {level: \"notice\"})]
  | map(select($allowed | not))
  | .[] | \"\(.level): \(.code) \(.file // \"-\"):\(.line // \"-\") \(.message)\"
" <<<"$json")"

# AMO's field limits (characters): summary 250, approval notes 3000.
metadata="$(jq -r '
  [["summary", (.summary // {} | to_entries[] | .value), 250],
   ["version.approval_notes", (.version.approval_notes // ""), 3000]]
  | .[] | select((.[1] | length) > .[2])
  | "error: amo-metadata.json \(.[0]) is \(.[1] | length) characters (AMO allows \(.[2]))"
' amo-metadata.json)"
problems="$(printf '%s\n%s' "$problems" "$metadata" | sed '/^$/d')"

if [[ -n "$problems" ]]; then
  echo "$problems"
  exit 1
fi
echo "web-ext lint: clean ($summary allowlisted Svelte-runtime finding(s))"
