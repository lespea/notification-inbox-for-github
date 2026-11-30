set shell := ["bash", "-cu"]

default:
    @just --list

# Install dev tools (web-ext, biome)
install:
    pnpm install

# Launch a throwaway Firefox profile with the extension loaded (auto-reloads on edit).
# Pass extra web-ext args, e.g. `just run --firefox=firefox-developer-edition`
run *args:
    pnpm exec web-ext run --target firefox-desktop {{args}}

# All lints: biome (JS/CSS/HTML/JSON, formatting) + Mozilla's add-on linter (same checks AMO runs)
lint:
    pnpm exec biome check .
    pnpm exec web-ext lint --warnings-as-errors

# Auto-fix formatting and safe lint fixes
fmt:
    pnpm exec biome check --write .

# Unsigned zip in dist/ (installable only on Dev Edition / Nightly with signing disabled)
build: lint
    pnpm exec web-ext build

# Bump the patch version in manifest.json (AMO needs a new version for every upload)
bump:
    jq '.version |= (split(".") | .[2] = ((.[2] | tonumber) + 1 | tostring) | join("."))' extension/manifest.json > extension/manifest.json.tmp && mv extension/manifest.json.tmp extension/manifest.json
    @jq -r '"version is now " + .version' extension/manifest.json

# Submit to addons.mozilla.org as a public (listed) add-on. Needs AMO_JWT_ISSUER / AMO_JWT_SECRET
# from https://addons.mozilla.org/developers/addon/api/key/ . Listed versions are not downloaded
# here; they appear on AMO once review passes.
publish: lint
    pnpm exec web-ext sign --channel listed --amo-metadata amo-metadata.json --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"

# Signed .xpi for private use without a public listing (lands in dist/)
sign-unlisted: lint
    pnpm exec web-ext sign --channel unlisted --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"
