# Notification Inbox for GitHub (Firefox)

A replacement for `github.com/notifications` built on the GitHub API:

- **Every** unread notification, grouped by repo (groups ordered by latest activity). Up to N per
  repo (default 25) with a "show N more" link, and no global 25-item cap.
- Mark read / done / unsubscribe update the UI **instantly**. The API call happens in the
  background, and if it fails the row comes back with an error toast.
- Per-repo "Mark repo read" / "Done" and a global "Mark all read". With no filters active these
  are single API calls, bounded by the newest timestamp shown, so anything that arrives later
  stays unread.
- Open/merged/closed/draft state and author (batched GraphQL). Unread items link straight to
  the latest comment.
- Filter chips (reason, type) and a text filter (title, repo, `#123`).
- Keyboard: `j/k`, `J/K` (repo), `Enter`/`o` (open / background), `x`, `*`, `r`, `R`, `e`,
  `E`, `m`, `z`/`Z`, `/`, `.`, `?`.
- Toolbar badge with the unread count, polled every 2 min (configurable).
- `github.com/notifications`, the bell and `g n` all redirect to the inbox. Use
  `github.com/notifications?native=1` for GitHub's own page (stays native for that tab;
  `?native=0` undoes it).

## Setup

1. Create a **classic** token with `notifications` (+ `repo` for private-repo state):
   <https://github.com/settings/tokens/new?scopes=notifications,repo&description=Notification%20Inbox>.
   Fine-grained tokens can't use the notifications API.
2. Paste it in the extension's settings page (it opens automatically on first install).

## Stack

[WXT](https://wxt.dev) (Vite) · Svelte 5 · TypeScript · Tailwind 4 ·
[Octicons](https://primer.style/octicons) via unplugin-icons · Biome · svelte-check.

```
src/
  entrypoints/      background.ts, content.ts (github.com redirect), inbox/, options/
  components/       RepoGroup, Row, BulkBar, Chips, TypeIcon, HelpDialog
  lib/              api.ts (REST/GraphQL client), enrich.ts, inbox.svelte.ts (state + actions), …
public/icon.svg
scripts/lint-addon.sh   Mozilla add-on lint with a one-entry allowlist (see the script)
tests/smoke.mjs         headless test of the built inbox against live data
```

## Building from source

The toolchain is pinned with [mise](https://mise.jdx.dev) (`mise.toml` asks for Node LTS and the
latest pnpm, just and jq; the committed `mise.lock` pins exact versions) and dependencies with `pnpm-lock.yaml`. Builds are reproducible: the same
sources give byte-identical output.

```sh
mise install                                   # pinned toolchain
mise exec -- pnpm install --frozen-lockfile    # pinned dependencies
mise exec -- pnpm exec wxt build -b firefox    # → .output/firefox-mv3
```

Or with just (every recipe runs through `mise exec`, so shell activation is optional):

```sh
just install   # mise install + pnpm install --frozen-lockfile
just build     # → .output/firefox-mv3 (unminified)
just dev       # temp Firefox profile with hot reload
just lint      # build + svelte-check + biome + Mozilla add-on linter (strict)
just fmt       # biome auto-format / safe fixes
just smoke     # headless test against your real notifications (mutations intercepted, never sent)
just update    # bump mise.lock (project tools only) and npm deps within package.json ranges
```

`just dev` / `just run` need Firefox on your PATH. Otherwise create a git-ignored
`web-ext.config.ts`:

```ts
import { defineWebExtConfig } from 'wxt';
export default defineWebExtConfig({ binaries: { firefox: 'firefox-developer-edition' } });
```

Or load it by hand: `about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" → pick
`.output/firefox-mv3/manifest.json`.

## Publishing to addons.mozilla.org

One-time:

1. Make an AMO account and API key at <https://addons.mozilla.org/developers/addon/api/key/>.
2. In fish: `set -Ux AMO_JWT_ISSUER user:…` and `set -Ux AMO_JWT_SECRET …`

Each release:

```sh
just bump      # patch version in package.json (AMO needs a new version per upload)
just publish   # lint, zip extension + sources, submit as a public (listed) add-on
```

`just publish` uploads the source zip that AMO requires for bundled code, plus the listing text,
categories, license and reviewer notes (including build steps) from `amo-metadata.json`. Edit
the listing and add screenshots in the AMO developer hub afterwards. Automated validation takes
minutes; a human review can take longer. Installs auto-update from AMO.

`just sign-unlisted` gets you a signed `.xpi` in `dist/` for private use without a public
listing.
