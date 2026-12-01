#!/usr/bin/env bash
# Sign/submit the built extension on AMO. Run through `fnox exec --only 'API_JWT_*'` (see the
# justfile) so the AMO keys exist only in this process's environment, never in argv or on disk.
# Usage: scripts/sign.sh listed|unlisted
set -euo pipefail

channel="${1:?usage: sign.sh listed|unlisted}"
: "${API_JWT_ISSUER:?API_JWT_ISSUER not set (run via: fnox exec --only API_JWT_* -- ...)}"
: "${API_JWT_SECRET:?API_JWT_SECRET not set}"

# web-ext reads WEB_EXT_<OPTION> from the environment, which keeps the keys off the command line.
export WEB_EXT_API_KEY="$API_JWT_ISSUER" WEB_EXT_API_SECRET="$API_JWT_SECRET"
unset API_JWT_ISSUER API_JWT_SECRET

# .output/ keeps zips from earlier versions too; take this version's.
sources=".output/notification-inbox-for-github-$(jq -r .version package.json)-sources.zip"
[[ -f $sources ]] || {
  echo "$sources not found (run just zip)" >&2
  exit 1
}

args=(--source-dir .output/firefox-mv3 --artifacts-dir dist --channel "$channel" --upload-source-code "$sources")
[[ $channel == listed ]] && args+=(--amo-metadata amo-metadata.json)
exec pnpm exec web-ext sign "${args[@]}"
