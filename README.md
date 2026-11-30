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

```sh
just install   # npm install (web-ext)
just run       # temp Firefox profile, reloads when you edit files
just lint      # same linter AMO uses
```

Or load it by hand: `about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" → pick
`extension/manifest.json`. It goes away when Firefox restarts.

## Installing on all your machines (self-distributed, signed)

Release Firefox only installs extensions signed by Mozilla. You don't have to publish publicly:

1. Make an AMO account and API key at <https://addons.mozilla.org/developers/addon/api/key/>.
2. `set -x AMO_JWT_ISSUER …; set -x AMO_JWT_SECRET …` (fish)
3. `just sign`. This uploads as **unlisted**, so it doesn't appear on AMO. Automated review
   usually finishes in minutes, and the signed `.xpi` lands in `dist/`.
4. On each machine, open the `.xpi` in Firefox (drag it in, or `File → Open File`) → Add.

Every upload needs a new version, so run `just bump` before `just sign`.

Updates: unlisted add-ons don't auto-update unless the manifest has
`browser_specific_settings.gecko.update_url` pointing at an `updates.json` you host (e.g. a
GitHub release or gist). Without it, install the new `.xpi` over the old one; settings are kept.
