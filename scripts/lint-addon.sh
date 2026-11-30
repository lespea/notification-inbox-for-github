#!/usr/bin/env bash
# Run Mozilla's add-on linter (what AMO runs on upload) against the built extension and fail on
# every error, warning and notice, except the allowlisted ones below.
#
# Allowlist:
#   UNSAFE_VAR_ASSIGNMENT in chunks/svelte-*.js: Svelte's runtime clones compiler-generated static
#   template strings via innerHTML. No user or API data flows through it (the app never uses {@html}).
set -euo pipefail

dir="${1:?usage: lint-addon.sh <built-extension-dir>}"

json="$(pnpm exec web-ext lint --source-dir "$dir" --output json || true)"

allowed='(.code == "UNSAFE_VAR_ASSIGNMENT" and ((.file // "") | test("^chunks/svelte-[^/]+\\.js$")))'

summary="$(jq -r "[(.errors + .warnings + .notices)[] | select($allowed)] | length" <<<"$json")"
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
