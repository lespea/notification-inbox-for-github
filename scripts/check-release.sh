#!/usr/bin/env bash
# Last check before anything leaves the machine: no secrets in the built extension or the AMO
# source zip. Usage: scripts/check-release.sh <built-dir> <sources.zip>
set -euo pipefail

dir="${1:?built dir}"
zip="${2:?sources zip}"
fail=0

# GitHub token formats (classic/OAuth/app/refresh: gh?_..., fine-grained: github_pat_...).
if grep -rEl 'gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}' "$dir"; then
  echo "✗ token-like string in $dir (files above)" >&2
  fail=1
fi

# Secret-bearing files that must never be uploaded.
if unzip -Z1 "$zip" | grep -E '(^|/)(fnox\.toml|\.env[^/]*|\.dev-profile/.*|\.amo-upload-uuid)$'; then
  echo "✗ secret-bearing file(s) in $zip (listed above)" >&2
  fail=1
fi

((fail == 0)) && echo "release check: no secrets in $dir or $(basename "$zip")"
exit "$fail"
