# Every recipe runs through mise so the pinned node/pnpm from mise.lock are used,
# whether or not mise is activated in your shell.

set shell := ["bash", "-euo", "pipefail", "-c"]

pnpm := "mise exec -- pnpm"
fnox := "mise exec -- fnox"
output := ".output/firefox-mv3"

default:
    @just --list

# Install the pinned toolchain (mise.lock) and dependencies (pnpm-lock.yaml)
install:
    mise install
    just install-deps

# Dependencies exactly as locked in pnpm-lock.yaml (CI installs the toolchain separately)
install-deps:
    {{ pnpm }} install --frozen-lockfile

# Day-to-day development: a dev build (.output/firefox-mv3-dev) that rebuilds and reloads the
# extension on every save, in Firefox Developer Edition (override with $FIREFOX) with the
# persistent profile in .dev-profile/. An empty profile gets the fnox TEST_PAT as its token
# (or $DEV_GITHUB_TOKEN); dev builds only, release builds never contain it. That token then sits
# in the dev build's background.js and in the profile, so both directories are made owner-only.
[doc('Hot-reloading dev build in Developer Edition (token from fnox TEST_PAT)')]
dev:
    mkdir -p .dev-profile .output
    chmod 700 .dev-profile .output
    token="${DEV_GITHUB_TOKEN:-$({{ fnox }} get TEST_PAT 2>/dev/null || true)}"; \
        [[ -n $token ]] || echo "no token to sign in with ('fnox get TEST_PAT' found none, DEV_GITHUB_TOKEN is not set): unless the profile has one, sign in from the settings page, or use 'just dev-fake' for made-up notifications" >&2; \
        DEV_GITHUB_TOKEN="$token" {{ pnpm }} exec wxt -b firefox

# The same with made-up notifications (tests/dev-github.mjs): a fake GitHub inside the extension
# answers every request, so no account is needed and nothing is sent to GitHub. Something new comes
# in, and shows up, every 15 seconds. Its profile is .dev-profile-fake/.
[doc('Hot-reloading dev build with made-up notifications (no account, nothing sent to GitHub)')]
dev-fake:
    mkdir -p .dev-profile-fake .output
    chmod 700 .dev-profile-fake .output
    DEV_FAKE_GITHUB=1 DEV_GITHUB_TOKEN=fake-token DEV_PROFILE=.dev-profile-fake {{ pnpm }} exec wxt -b firefox

# Production build into .output/firefox-mv3
build:
    {{ pnpm }} exec wxt build -b firefox

# Type-check (TS + Svelte), lint and format-check sources, then lint the built extension like AMO does
lint: build fmt-check
    {{ pnpm }} exec svelte-check --fail-on-warnings
    {{ pnpm }} exec biome check .
    mise exec -- scripts/lint-addon.sh {{ output }}

# Format everything and apply safe lint fixes: Biome (TS/JS/Svelte/CSS/HTML/JSON/YAML/Markdown),
# shfmt (scripts), taplo (TOML), just (justfile)
fmt:
    {{ pnpm }} exec biome check --write .
    dprint fmt
    mise exec -- shfmt -w scripts
    mise exec -- taplo fmt --config .taplo.toml --colors never
    just --fmt --unstable

# Check formatting without changing anything (Biome's own check runs in lint)
fmt-check:
    mise exec -- shfmt -d scripts
    mise exec -- taplo fmt --config .taplo.toml --check --colors never
    just --fmt --unstable --check

# Try the exact release build (what `just xpi` / `just publish` ship): built once, no file watcher
# or reload helper. Same browser and profile as `just dev`, so the token is already there once
# `just dev` has run (release builds can't carry one themselves).
[doc('Try the exact release build in Developer Edition (no reload)')]
run *args: build
    mkdir -p .dev-profile .output
    chmod 700 .dev-profile .output
    {{ pnpm }} exec web-ext run --source-dir {{ output }} --firefox "${FIREFOX:-firefoxdeveloperedition}" \
        --firefox-profile "$PWD/.dev-profile" --keep-profile-changes {{ args }}

# Unsigned .xpi in dist/ for a permanent install in Developer Edition / Nightly
# (about:config → xpinstall.signatures.required = false, then about:addons → Install Add-on From File)
# Pass a folder your browser can see, e.g. `just xpi ~/Downloads` for a sandboxed (pwrap/bwrap) Firefox.
[doc('Unsigned .xpi for a permanent install (e.g. just xpi ~/Downloads)')]
xpi dest="dist": zip
    mkdir -p "{{ dest }}"
    v="$(jq -r .version package.json)"; \
        cp ".output/notification-inbox-for-github-$v-firefox.zip" "{{ dest }}/notification-inbox-for-github-$v-unsigned.xpi" && \
        echo "→ {{ dest }}/notification-inbox-for-github-$v-unsigned.xpi"

# Extension zip + AMO source zip in .output/, checked for secrets
zip: lint
    {{ pnpm }} exec wxt zip -b firefox
    scripts/check-release.sh {{ output }} ".output/notification-inbox-for-github-$(jq -r .version package.json)-sources.zip"

# Cut a release from a clean, up-to-date main: draft the version's CHANGELOG.md section (git-cliff,
# opened in $EDITOR), run `just ci`, bump the version (patch, minor, major or X.Y.Z), commit, tag
# vX.Y.Z and push both. The tag's workflow reruns CI and creates the GitHub Release;
# this waits for it and fails if it does.
[doc('Bump version, commit, tag vX.Y.Z, push, and watch CI create the GitHub Release')]
release bump="patch":
    mise exec -- scripts/release.sh {{ bump }}

# Follow a tag's release workflow until it finishes (`just release` already does this; use it to
# re-attach after Ctrl-C or for an older tag), then show the GitHub Release.
[doc('Watch the release workflow for a tag (default: current version)')]
watch-release tag="":
    mise exec -- scripts/watch-release.sh {{ tag }}

# Submit the checked-out release to addons.mozilla.org as a public (listed) add-on, with the source
# zip AMO requires. Only for a commit tagged by `just release` whose GitHub Release exists (CI
# passed), and only if the local zips match that release's. The AMO API keys
# (https://addons.mozilla.org/developers/addon/api/key/) are decrypted from fnox.toml
# (API_JWT_ISSUER / API_JWT_SECRET) only for the signing step. The version's CHANGELOG.md section
# goes along as its release notes, and the signed .xpi AMO returns is then attached to the GitHub
# Release (see attach-signed).
[doc('Submit the tagged release to AMO, then attach the signed .xpi to its GitHub Release')]
publish: publish-check-git zip
    mise exec -- scripts/check-publish.sh assets
    {{ fnox }} exec --only 'API_JWT_*' -- mise exec -- scripts/sign.sh listed
    mise exec -- scripts/attach-signed.sh

# Attach dist/'s AMO-signed .xpi to its GitHub Release (and SHA256SUMS), after checking it is that
# release's build plus Mozilla's signature. `just publish` does this; rerun it for an older version
# or if publishing stopped before AMO returned the signed file.
[doc('Attach the signed .xpi in dist/ to its GitHub Release (default: current version)')]
attach-signed version="":
    mise exec -- scripts/attach-signed.sh {{ version }}

[private]
publish-check-git:
    mise exec -- scripts/check-publish.sh git

# Set a version's release notes on AMO (what Firefox shows on update) to its CHANGELOG.md section.
# `just publish` already sends them; this is for older versions or a fixed section. --dry-run
# prints them without sending.
[doc("Set a published version's AMO release notes from CHANGELOG.md (keys from fnox)")]
amo-notes version="" *args:
    {{ fnox }} exec --only 'API_JWT_*' -- mise exec -- node scripts/amo-release-notes.mjs {{ version }} {{ args }}

# Signed .xpi for private use without a public listing (lands in dist/)
[doc('Signed unlisted .xpi from AMO (keys decrypted from fnox)')]
sign-unlisted: zip
    {{ fnox }} exec --only 'API_JWT_*' -- mise exec -- scripts/sign.sh unlisted

# Token for the live tests: $GITHUB_TOKEN, else fnox TEST_PAT, else an error. Never the gh CLI's
# token: the tests put theirs into a browser, and gh's has far more scopes than they need.
[private]
test-token:
    @token="${GITHUB_TOKEN:-$({{ fnox }} get TEST_PAT 2>/dev/null || true)}"; \
        [[ -n $token ]] || { echo "no test token: set GITHUB_TOKEN, or make 'fnox get TEST_PAT' work (README: Secrets)" >&2; exit 1; }; \
        echo "$token"

# Headless smoke test of the built inbox against your real notifications (mutations are intercepted,
# never sent). Token: $GITHUB_TOKEN, else fnox TEST_PAT; with neither, it stops before the test runs.
[doc('Fast headless-DOM test against your notifications (read-only)')]
smoke *args: build
    token="$(just test-token)" && GITHUB_TOKEN="$token" {{ pnpm }} exec node tests/smoke.mjs {{ args }}

# Bump the toolchain in mise.lock (only this project's tools; a bare `mise up` would also
# upgrade globally configured tools) and npm deps within their package.json ranges.
[doc('Bump project tools in mise.lock and npm deps within package.json ranges')]
update:
    mise up $(mise ls --current --json | jq -r --arg f "$PWD/mise.toml" 'to_entries | map(select(any(.value[]; .source.path == $f))) | map(.key) | join(" ")')
    {{ pnpm }} update

# End-to-end test in real headless Firefox Developer Edition (WebDriver BiDi) against your real
# notifications; mutations are blocked. Screenshots land in .output/screenshots/. Pass --dark too.
[doc('Real headless Firefox test + screenshots (read-only; --dark, --read, --dev-build)')]
e2e *args: build
    token="$(just test-token)" && GITHUB_TOKEN="$token" FIREFOX="${FIREFOX:-firefox-developer-edition}" \
        {{ pnpm }} exec node tests/firefox.mjs {{ args }}

# ---------------------------------------------------------------- CI (no token, no real GitHub)

# Everything CI runs, locally: lint, release checks, and the tests against the fake GitHub. The
# checks run first and in order (`wxt zip` rebuilds the output the tests load), then every test
# at once.
[doc('Run what CI runs: lint, zip + secret check, reproducible rebuild, fixture tests')]
ci: zip reproducible tests

[doc('Every fixture test at once: unit, smoke and Firefox')]
[parallel]
tests: unit smoke-fixtures e2e-fixtures

[doc('Rebuild from the AMO source zip in a clean dir and require identical output')]
reproducible: zip
    mise exec -- scripts/check-reproducible.sh

[doc('Unit tests for the API client and its relay, what the inbox lists, URL helpers, credential and history stores (node:test, no build, no network)')]
unit:
    {{ pnpm }} exec node --test tests/unit.mjs tests/inbox.unit.mjs tests/relay.unit.mjs tests/history.unit.mjs tests/credentials.unit.mjs tests/dev-github.unit.mjs

# Each variant is a recipe of its own so that [parallel] can run them side by side. Their output
# interleaves, so every line carries the variant's name; pipefail keeps a failure a failure.
[doc('Fast headless-DOM tests against the fake GitHub (every workflow and scenario, in parallel)')]
[parallel]
smoke-fixtures: (smoke-fixture "--fixtures") (smoke-fixture "--fixtures --read") (smoke-fixture "--fixtures --show-read") (smoke-fixture "--fixtures=no-discussions") (smoke-fixture "--fixtures=no-discussions --read")

[private]
smoke-fixture args: build
    {{ pnpm }} exec node tests/smoke.mjs {{ args }} 2>&1 | sed -u 's/^/[smoke {{ args }}] /'

[doc('Real headless Firefox tests against the fake GitHub, light and dark, in parallel ($FIREFOX picks the build)')]
[parallel]
e2e-fixtures: (e2e-fixture "--fixtures") (e2e-fixture "--fixtures=no-discussions --read --dark")

[private]
e2e-fixture args: build
    FIREFOX="${FIREFOX:-firefox-developer-edition}" {{ pnpm }} exec node tests/firefox.mjs {{ args }} 2>&1 | \
        sed -u 's/^/[e2e {{ args }}] /'
