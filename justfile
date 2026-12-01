# Every recipe runs through mise so the pinned node/pnpm from mise.lock are used,
# whether or not mise is activated in your shell.

set shell := ["bash", "-euo", "pipefail", "-c"]

pnpm := "mise exec -- pnpm"
output := ".output/firefox-mv3"

default:
    @just --list

# Install the pinned toolchain (mise.lock) and dependencies (pnpm-lock.yaml)
install:
    mise install
    {{ pnpm }} install --frozen-lockfile

# Dev mode with hot reload in Firefox Developer Edition (override with $FIREFOX), using a
# persistent profile in .dev-profile/ so your token survives restarts.
dev:
    mkdir -p .dev-profile
    {{ pnpm }} exec wxt -b firefox

# Production build into .output/firefox-mv3
build:
    {{ pnpm }} exec wxt build -b firefox

# Type-check (TS + Svelte), lint and format-check sources, then lint the built extension like AMO does
lint: build
    {{ pnpm }} exec svelte-check --fail-on-warnings
    {{ pnpm }} exec biome check .
    mise exec -- scripts/lint-addon.sh {{ output }}

# Auto-format and apply safe lint fixes
fmt:
    {{ pnpm }} exec biome check --write .

# Run the built extension (no hot reload) in Developer Edition with the persistent dev profile
run *args: build
    mkdir -p .dev-profile
    {{ pnpm }} exec web-ext run --source-dir {{ output }} --firefox "${FIREFOX:-firefoxdeveloperedition}" \
        --firefox-profile "$PWD/.dev-profile" --keep-profile-changes {{ args }}

# Unsigned .xpi in dist/ for a permanent install in Developer Edition / Nightly
# (about:config → xpinstall.signatures.required = false, then about:addons → Install Add-on From File)
# Pass a folder your browser can see, e.g. `just xpi ~/Downloads` for a sandboxed (pwrap/bwrap) Firefox.
xpi dest="dist": lint
    {{ pnpm }} exec wxt zip -b firefox
    mkdir -p "{{ dest }}"
    v="$(jq -r .version package.json)"; \
        cp ".output/notification-inbox-for-github-$v-firefox.zip" "{{ dest }}/notification-inbox-for-github-$v-unsigned.xpi" && \
        echo "→ {{ dest }}/notification-inbox-for-github-$v-unsigned.xpi"

# Extension zip + AMO source zip in .output/
zip: lint
    {{ pnpm }} exec wxt zip -b firefox

# Bump the patch version (AMO needs a new version number for every upload)
bump:
    {{ pnpm }} version patch --no-git-tag-version
    @jq -r '"version is now " + .version' package.json

# Submit to addons.mozilla.org as a public (listed) add-on, with the source zip AMO requires.
# Needs AMO_JWT_ISSUER / AMO_JWT_SECRET from https://addons.mozilla.org/developers/addon/api/key/
publish: zip
    {{ pnpm }} exec web-ext sign --source-dir {{ output }} --artifacts-dir dist \
        --channel listed --amo-metadata amo-metadata.json \
        --upload-source-code "$(ls .output/*-sources.zip)" \
        --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"

# Signed .xpi for private use without a public listing (lands in dist/)
sign-unlisted: zip
    {{ pnpm }} exec web-ext sign --source-dir {{ output }} --artifacts-dir dist --channel unlisted \
        --upload-source-code "$(ls .output/*-sources.zip)" \
        --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"

# Headless smoke test of the built inbox against your real notifications (mutations are intercepted,
# never sent). Uses $GITHUB_TOKEN, or the gh CLI's token if that's unset.
smoke *args: build
    GITHUB_TOKEN="${GITHUB_TOKEN:-$(gh auth token)}" {{ pnpm }} exec node tests/smoke.mjs {{ args }}

# Bump the toolchain in mise.lock (only this project's tools; a bare `mise up` would also
# upgrade globally configured tools) and npm deps within their package.json ranges.
update:
    mise up $(mise ls --current --json | jq -r --arg f "$PWD/mise.toml" 'to_entries | map(select(any(.value[]; .source.path == $f))) | map(.key) | join(" ")')
    {{ pnpm }} update

# End-to-end test in real headless Firefox Developer Edition (WebDriver BiDi) against your real
# notifications; mutations are blocked. Screenshots land in .output/screenshots/. Pass --dark too.
e2e *args: build
    GITHUB_TOKEN="${GITHUB_TOKEN:-$(gh auth token)}" FIREFOX="${FIREFOX:-firefox-developer-edition}" \
        {{ pnpm }} exec node tests/firefox.mjs {{ args }}
