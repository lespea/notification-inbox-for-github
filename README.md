# Notification Inbox for GitHub (Firefox)

A replacement for `github.com/notifications` built on the REST API:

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

## Development

Uses [pnpm](https://pnpm.io) and [just](https://just.systems).

```sh
just install   # pnpm install (web-ext, biome)
just run       # temp Firefox profile, reloads when you edit files
just lint      # biome check + web-ext lint --warnings-as-errors (what AMO runs)
just fmt       # biome auto-format / safe fixes
```

Or load it by hand: `about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" → pick
`extension/manifest.json`. It goes away when Firefox restarts.

No build step: `extension/` is exactly what ships (plain ES modules, no bundler), so AMO doesn't
need a separate source upload.

## Publishing to addons.mozilla.org

One-time:

1. Make an AMO account and API key at <https://addons.mozilla.org/developers/addon/api/key/>.
2. In fish: `set -Ux AMO_JWT_ISSUER user:…` and `set -Ux AMO_JWT_SECRET …`

Each release:

```sh
just bump      # AMO needs a new version number for every upload
just publish   # lint, then submit as a public (listed) add-on
```

Listing text, categories, license and reviewer notes are in `amo-metadata.json`; web-ext sends
them with the first listed submission. After that, edit the listing in the AMO developer hub
(add screenshots there too). Automated validation takes minutes. A human review can take
longer, and the add-on goes live once it passes. Every install auto-updates from AMO.

`just sign-unlisted` gets you a signed `.xpi` in `dist/` for private use without a public
listing.
