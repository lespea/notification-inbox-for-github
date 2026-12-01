#!/usr/bin/env bash
# Run Mozilla's add-on linter (what AMO runs on upload) against the built extension and fail on
# every error, warning and notice, except the allowlisted ones below.
#
# Allowlist:
#   UNSAFE_VAR_ASSIGNMENT in chunks/svelte-*.js: Svelte's runtime clones compiler-generated static
#   template strings via innerHTML. No user or API data flows through it (the app never uses {@html}).
#
#   KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION for data_collection_permissions: the manifest
#   has no gecko_android key, so the add-on is only offered on desktop Firefox. The linter still
#   applies gecko's strict_min_version to Android and notes that this key needs a newer one there.
set -euo pipefail

dir="${1:?usage: lint-addon.sh <built-extension-dir>}"

json="$(pnpm exec web-ext lint --source-dir "$dir" --output json || true)"

svelte='(.code == "UNSAFE_VAR_ASSIGNMENT" and ((.file // "") | test("^chunks/svelte-[^/]+\\.js$")))'
android='(.code == "KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION" and ((.description // "") | test("gecko\\.data_collection_permissions")))'
allowed="($svelte or $android)"

summary="$(jq -r "[(.errors + .warnings + .notices)[] | select($svelte)] | length" <<<"$json")"
problems="$(jq -r "
  [(.errors[] | . + {level: \"error\"}), (.warnings[] | . + {level: \"warning\"}), (.notices[] | . + {level: \"notice\"})]
  | map(select($allowed | not))
  | .[] | \"\(.level): \(.code) \(.file // \"-\"):\(.line // \"-\") \(.message)\"
" <<<"$json")"

if [[ -n "$problems" ]]; then
  echo "$problems"
  exit 1
fi
echo "web-ext lint: clean ($summary allowlisted Svelte-runtime finding(s))"
