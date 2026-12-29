#!/usr/bin/env bash
# Last check before anything leaves the machine: no secrets in the built extension or the AMO
# source zip. Usage: scripts/check-release.sh <built-dir> <sources.zip>
#
# It fails closed: a missing, empty or unreadable input, or a failing grep/unzip, fails the check;
# only a completed scan that found nothing passes. Exit 1: secret found. Exit 2: could not check.
set -euo pipefail

dir="${1:?built dir}"
zip="${2:?sources zip}"
fail=0

# Token-shaped strings (one ERE), looked for in the contents of every file:
#   GitHub tokens: classic/OAuth/app/refresh (gh?_ prefixes) and fine-grained (github_pat_)
#   age secret keys (what decrypts fnox.toml)
#   PEM private keys of any kind (RSA, EC, OPENSSH, ENCRYPTED, PGP BLOCK, ...)
# This file ships in the sources zip, so no pattern may match its own text: each has a bracket or
# a parenthesis where a real secret has key material.
secrets='gh[pousr]_[A-Za-z0-9]{30,}'
secrets+='|github_pat_[A-Za-z0-9_]{20,}'
secrets+='|AGE-SECRET-KEY-(PQ-)?1[0-9A-Z]{20,}'
secrets+='|-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----'

# Secret-bearing files that must never be uploaded, whatever they contain.
secret_files='(^|/)(fnox\.toml|\.env[^/]*|\.dev-profile(-fake)?/.*|\.amo-upload-uuid)$'

die() {
  echo "✗ release check: $*" >&2
  exit 2
}

# report <what> <where> <grep status> <matches> [<strip>]: grep exits 0 on a match, 1 on none and 2
# on an error (unreadable file, bad pattern); only 1 is a clean result. Matches are file paths,
# printed with the <strip> prefix removed. The matched text itself is never printed.
report() {
  local what="$1" where="$2" rc="$3" hits="$4" strip="${5:-}" line
  if [[ -n $hits ]]; then
    echo "✗ $what in $where:" >&2
    while IFS= read -r line; do echo "    ${line#"$strip"}" >&2; done <<<"$hits"
    fail=1
  fi
  ((rc <= 1)) || die "grep failed on $where (exit $rc)"
}

# contents <where> <root>: token-shaped strings in any file under <root>.
contents() {
  local hits rc=0
  hits="$(LC_ALL=C grep -rlE -e "$secrets" -- "$2")" || rc=$?
  report "token-like string" "$1" "$rc" "$hits" "$2/"
}

# names <where> <file list, one per line>: secret-bearing file names.
names() {
  local hits rc=0
  [[ -n $2 ]] || die "$1 is empty"
  hits="$(LC_ALL=C grep -E -e "$secret_files" <<<"$2")" || rc=$?
  report "secret-bearing file(s)" "$1" "$rc" "$hits" "./"
}

[[ -d $dir && -r $dir && -x $dir ]] || die "built dir $dir is missing or unreadable"
[[ -f $zip && -r $zip ]] || die "sources zip $zip is missing or unreadable"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
unzip -oq "$zip" -d "$tmp/sources" >&2 || die "cannot unpack $zip"

built="$(cd "$dir" && find . -mindepth 1)" || die "cannot list $dir"
contents "$dir" "${dir%/}"
names "$dir" "$built"

# The fake GitHub of `just dev-fake` (tests/dev-github.mjs, by its marker), which would answer in
# place of the real one.
rc=0
fake="$(LC_ALL=C grep -rlF -e 'ghni-dev-fake-github' -- "${dir%/}")" || rc=$?
report "the fake GitHub of a dev build" "$dir" "$rc" "$fake" "${dir%/}/"

# The archive's own listing, not the unpacked tree: it names entries unzip may have skipped.
sources="$(unzip -Z1 "$zip")" || die "cannot list $zip"
contents "$(basename "$zip")" "$tmp/sources"
names "$(basename "$zip")" "$sources"

((fail == 0)) || exit 1
echo "release check: no secrets or dev code in $dir or $(basename "$zip")"
