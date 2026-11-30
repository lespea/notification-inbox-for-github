set shell := ["bash", "-cu"]

default:
    @just --list

# Install web-ext locally
install:
    npm install

# Launch a throwaway Firefox profile with the extension loaded (auto-reloads on edit).
# Pass extra web-ext args, e.g. `just run --firefox=firefox-developer-edition`
run *args:
    npx web-ext run --target firefox-desktop {{args}}

# Mozilla's linter (same checks AMO runs on upload)
lint:
    npx web-ext lint

# Unsigned zip in dist/ (installable only on Dev Edition / Nightly with signing disabled)
build:
    npx web-ext build

# Bump the patch version in manifest.json (AMO needs a new version for every upload)
bump:
    jq '.version |= (split(".") | .[2] = ((.[2] | tonumber) + 1 | tostring) | join("."))' extension/manifest.json > extension/manifest.json.tmp && mv extension/manifest.json.tmp extension/manifest.json
    @jq -r '"version is now " + .version' extension/manifest.json

# Get a signed .xpi from AMO without public listing. Needs AMO_JWT_ISSUER / AMO_JWT_SECRET
# from https://addons.mozilla.org/developers/addon/api/key/
sign:
    npx web-ext sign --channel unlisted --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"
