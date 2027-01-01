# Notification Inbox for GitHub (Firefox)

A replacement for `github.com/notifications`, built on the GitHub API. Desktop Firefox only.

**[Install it from addons.mozilla.org](https://addons.mozilla.org/firefox/addon/notification-inbox-for-github/)**

- **Every unread notification**, grouped by repo (latest activity first), with no 25-item cap. A
  repo shows up to 25 rows (configurable) before "show N more".
- **Two workflows**: **Done** (default; GitHub's archive flow, with no "mark read" anywhere) or
  **Mark read**. In Done mode a thread you open from the inbox stays listed until you mark it done.
  The API can't tell read from done, so the extension remembers what you opened here; threads read
  elsewhere drop out of the list.
- **Instant actions**: Done, mark read and unsubscribe update the list at once and are sent in the
  background. A call that fails brings its row back with an error. While calls are still out the
  header says "Saving N…", and closing the tab asks first.
- **Undo** (`u`, or the toast, for 10 s) for Done and Unsubscribe; actions in quick succession share
  one toast. The threads come back in this inbox only (GitHub has no "undone" state), resubscribed
  if need be, and stay listed until you mark them done again.
- **History** (`h`, on by default): a local, searchable record of every notification the inbox has
  listed. Search by title, repo, `#number` or author, filter by repo, status and date, and **Restore
  to inbox** or **Resubscribe**. Kept for a year (configurable; at most about 20,000 threads), per
  GitHub account.
- **Rows** show open/merged/closed/draft state and author, and for issues and pull requests who did
  what last ("alice commented", "bob merged"), how much is new since you last opened the thread, and
  an open pull request's size (`+120 −8`). Unread rows link to the latest comment.
- **Peek** (`p`, or the eye on a row): the latest comment or review, labels, and an open pull
  request's checks, review decision and size, without leaving the inbox. It follows the focused row.
- **Bulk actions**: Done for a selection, a repo's shown rows (`E`; the rows behind "show N more"
  then take their place), or everything listed (`A`; asks first above 25 threads), and in Mark-read
  mode "Mark repo read" and "Mark all read". A selection only counts the rows the filters show.
- **Opening**: click anywhere on a row. Ctrl/⌘-click or middle-click opens it in a background tab,
  and the settings can make that the default.
- **Sorting**: by latest activity, by repo name, or by updates (the repos with the most
  notifications first, and in each the threads with the most new activity). Your choice is kept.
- **Your place is kept**: while you are looking, an automatic refresh leaves the highlighted row and
  everything above it where they are, and lists what is new below. Refresh (`.`) and the sort
  buttons sort everything and go to the top, and so does coming back to the tab when there is
  something new (unless you are on a thread you opened and haven't marked done yet).
- **Just in**: what an automatic refresh adds or finds new activity in while you are looking is
  marked "just in", with a green bar that drains over 10 s of the row being on screen (never the
  highlighted row: you are on it). Until it has run out, clearing the whole repo or list (`E`, `A`,
  `R`) leaves the row the first time, so nothing goes that you haven't noticed. Doing that also ends
  the mark everywhere else: you have seen that batch, and the next repo clears in one go. Keys that
  clear the highlighted row or its repo do nothing while that row is off screen: they scroll to it
  first.
- **Filters**: chips for reason and type, and a text filter (title, repo, `#123`).
- **Keyboard**: `?` lists everything. `j`/`k` move (`J`/`K` by repo), `Enter` opens as a click does,
  `Shift+Enter` in front, `o` in a background tab, `e`/`E`/`A` done, `r`/`R` read, `m` unsubscribe,
  `x`/`*` select, `u` undo, `p` peek, `h` history, `z`/`Z` collapse, `/` filter, `.` refresh.
- **Toolbar badge** with the unread count, polled every 2 minutes (configurable). Polls are
  conditional requests, which don't count against the rate limit while nothing has changed.
- **In `github.com/notifications` itself**: where GitHub is signed in as the same account, the inbox
  is drawn in place of GitHub's list, under GitHub's header, so the bell, `g n` and links all land
  in it. `github.com/notifications?native=1` gives a tab GitHub's own page (`?native=0` undoes it).
  With that turned off in the settings, the toolbar button opens the inbox as an extension page.
- When the list can't be loaded (offline, GitHub failing, permission taken away), a notice says why
  and offers **Try again**; rows already listed stay.

## Privacy

- **No servers, no analytics.** The extension talks to `api.github.com`, to two GitHub login URLs
  for signing in (`github.com/login/device/code` and `github.com/login/oauth/access_token`), and
  loads repository owners' avatars from `avatars.githubusercontent.com` without a token. The
  extension pages' Content-Security-Policy allows nothing else.
- **Credentials** (a sign-in's tokens, or a pasted token) are kept in this browser profile, in an
  IndexedDB database of the extension's own: not encrypted, but out of reach of web pages and of the
  scripts the extension runs in github.com pages. The access token is sent only to `api.github.com`;
  the login URLs get the app's client ID, the scopes, the sign-in code and the refresh token.
  Firefox provides no such database in private windows (or when set to never remember history), so
  the extension is signed out there.
- **The inbox never holds a token.** It asks the extension's background to send each request, and
  the background sends only the requests the inbox makes (`src/lib/api-relay.ts` lists them), for
  the account in use. That includes the inbox drawn in `github.com/notifications`: the scripts there
  hold no token and send GitHub nothing themselves. To know whether to draw it, they read the
  account's login (no secret) from the extension's ordinary storage.
- **History** is stored on this computer only, in the extension's IndexedDB, unencrypted, and is
  never sent anywhere. It holds notification titles, including those from private repositories. The
  settings turn it off (which deletes it), change how long it is kept, or clear it. Signing out does
  not delete it: the settings page then says how much is left and offers to.

## Setup

1. [Install the add-on](https://addons.mozilla.org/firefox/addon/notification-inbox-for-github/) and
   open its settings page. It opens on install; later, use **Settings** in the inbox or the add-on's
   **Preferences** in `about:addons`.
2. Click **Sign in with GitHub**, copy the code, paste it at `github.com/login/device` and authorize
   the extension. Only ever enter a code that this page showed you.
3. Open the inbox with the toolbar button, or go to `github.com/notifications`.

The sign-in asks only for the `notifications` scope. With that alone, notifications from private
repositories are listed without their state icon and author; ticking the `repo` option shows those
too. `repo` grants full read **and write** access to every private repository you can reach, and the
extension only uses it to read state, so leave it out unless you want the icons. **Change access…**
switches later.

**Personal access token instead** (settings → Advanced): for organizations that won't approve the
extension's OAuth app, or if you prefer it. It has to be a **classic** token, since fine-grained
ones can't use the notifications API, with the
[`notifications`](https://github.com/settings/tokens/new?scopes=notifications&description=Notification%20Inbox)
scope, or
[`notifications` + `repo`](https://github.com/settings/tokens/new?scopes=notifications,repo&description=Notification%20Inbox).
Give it an expiration date: a copy of one without works until you delete it on GitHub. There is one
credential at a time: saving a token signs you out, and signing in removes the token.

### How sign-in works

- It is GitHub's OAuth **device flow**. There is no client secret; the app's client ID is public by
  design and lives in `src/lib/oauth.ts`.
- The **access token expires after 8 hours** and is renewed with a single-use **refresh token**, by
  the background or the settings page, under a lock they share (Web Locks).
- The refresh token lapses after **six months without use**, or when you revoke the app on GitHub.
  The inbox then says "Sign in again" and the toolbar badge shows `!`. The same happens when a copy
  of the refresh token is used elsewhere: if you are asked to sign in again for no reason you know
  of, revoke the app's access on GitHub first (the settings page links to it).
- **Sign out** deletes the tokens from this browser. The extension can't revoke them on GitHub (that
  needs a client secret); the settings page links to where you can.
- **Organizations** that restrict OAuth apps must approve the app before their private repositories'
  notifications show up. Request approval from the app's page on GitHub (linked from the settings
  page), or use a personal access token.

## Development

[WXT](https://wxt.dev) (Vite) · Svelte 5 · TypeScript · Tailwind 4 ·
[Octicons](https://primer.style/octicons) via unplugin-icons · Biome · svelte-check.

```
src/entrypoints/   background.ts, options/ (settings), inbox/ (the UI, and its extension page),
                   inpage.content/ (the UI drawn in github.com/notifications), content.ts (makes
                   visits to that page from elsewhere on github.com full loads)
src/components/    the Svelte components
src/lib/           API client and what the background sends for the inbox, sign-in and credentials,
                   history, inbox state
tests/             *unit.mjs (no build, no network), smoke.mjs (simulated DOM), firefox.mjs (real
                   Firefox), fake-github.mjs and github-standin.mjs (what they run against)
scripts/           add-on lint, secret and reproducibility checks, release and signing
```

### Building from source

The toolchain is pinned with [mise](https://mise.jdx.dev) (`mise.lock`) and the dependencies with
`pnpm-lock.yaml`. Builds are reproducible: the same sources give byte-identical output.

```sh
mise install                                   # pinned toolchain
mise exec -- pnpm install --frozen-lockfile    # pinned dependencies
mise exec -- pnpm exec wxt build -b firefox    # → .output/firefox-mv3
```

Or with just (every recipe runs through `mise exec`):

```sh
just install   # the two install steps above
just build     # → .output/firefox-mv3 (unminified)
just dev       # dev build in Firefox Developer Edition, rebuilt and reloaded on every save
just dev-fake  # the same with made-up notifications: no account, nothing sent to GitHub
just run       # the exact release build, built once (check what will ship)
just lint      # build + svelte-check + biome + Mozilla's add-on linter
just fmt       # biome, shfmt, taplo, just
just unit      # unit tests
just smoke     # simulated-DOM test against your real notifications (read-only)
just e2e       # the same in real headless Firefox, with screenshots (--dark, --read, --dev-build)
just ci        # everything CI runs: lint, zips, reproducible rebuild, tests against a fake GitHub
just zip       # extension + AMO source zip, checked for secrets
just xpi       # unsigned .xpi in dist/
just update    # bump mise.lock (project tools only) and npm deps within package.json ranges
```

The dev and test recipes launch Firefox Developer Edition in a profile of their own, next to any
Firefox you have open. Set `FIREFOX=/path/to/firefox` for another build, but not a sandbox wrapper:
web-ext needs a localhost debugger port and the project directory.

### Secrets

Building needs none. Development and publishing read three from `fnox.toml`, age-encrypted and
decrypted on demand by [fnox](https://github.com/jdx/fnox). The file is git-ignored: create your own
with `fnox set`.

- `TEST_PAT`: the token `just dev` seeds into an empty dev profile, and the one `just smoke` and
  `just e2e` use (`$GITHUB_TOKEN` overrides it; with neither they stop). They never borrow the `gh`
  CLI's token, which has far more scopes than a test browser should hold.
- `API_JWT_ISSUER`, `API_JWT_SECRET`: the AMO keys, decrypted only for the signing step of
  `just   publish` / `just sign-unlisted`.

The token only goes into **dev** builds, where it sits in plain text (so `.output/` and
`.dev-profile/` are made mode 700). Release builds compile it to `""`, and `just zip` fails if a
token-shaped string or a secrets file ends up in the extension or the source zip.

### Tests

|                                             | live (your token) | fixtures (fake GitHub) |
| ------------------------------------------- | ----------------- | ---------------------- |
| fast, simulated DOM (`tests/smoke.mjs`)     | `just smoke`      | `just smoke-fixtures`  |
| real headless Firefox (`tests/firefox.mjs`) | `just e2e`        | `just e2e-fixtures`    |

- **Live** runs only read: every mutating call is intercepted and never sent.
- **Fixture** runs use `tests/fake-github.mjs`, a stateful fake API (12 notifications in 3 repos, in
  every state) that also fakes the sign-in URLs, so they cover signing in, renewal and sign-out.
- No Firefox run loads a real github.com page: `tests/github-standin.mjs` answers with GitHub's page
  structure and its real Content-Security-Policy, which is what the in-page inbox is tested against.

CI (`.github/workflows/ci.yml`; `just ci` locally) never talks to the real API: lint, the zips with
their secret check and a reproducible rebuild from the source zip, the unit and fixture smoke tests,
and the fixture e2e tests on Firefox release and Developer Edition.

### Installing an unsigned build

To use a build of your own instead of the one on AMO: Developer Edition and Nightly can install
unsigned add-ons permanently.

1. `about:config` → set `xpinstall.signatures.required` to `false`
2. `just xpi` (or `just xpi ~/Downloads` if your Firefox is sandboxed and only sees some folders)
3. `about:addons` → gear icon → "Install Add-on From File…" → the `.xpi`

Repeat steps 2–3 to update; settings and sign-in are kept. For a one-off session, use
`about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" →
`.output/firefox-mv3/manifest.json`.

## Publishing to addons.mozilla.org

One-time: create an AMO API key at <https://addons.mozilla.org/developers/addon/api/key/> and store
it with `fnox set API_JWT_ISSUER` / `fnox set API_JWT_SECRET`.

```sh
just release          # or: just release minor | major | 1.2.3
just publish          # submit that version to AMO
```

- `just release`, on a clean, up-to-date `main`, drafts the version's section of
  [CHANGELOG.md](CHANGELOG.md) with [git-cliff](https://git-cliff.org) from the `feat`, `fix` and
  `perf` commits since the last tag (commits are Conventional Commits, see [AGENTS.md](AGENTS.md))
  and opens it in `$VISUAL` / `$EDITOR`. A section you already wrote in CHANGELOG.md is used as it
  is. It then runs `just ci`, bumps `package.json`, commits both as `chore(release): vX.Y.Z`, tags
  and pushes it, and follows the Release workflow to the end. After a Ctrl-C, `just watch-release`
  re-attaches.
- That workflow (`.github/workflows/release.yml`, no secrets) reruns CI on the tag and creates a
  **GitHub Release** with the changelog section as its notes, the extension zip, the AMO source zip,
  an unsigned `.xpi` and `SHA256SUMS`.
- `just publish` only runs on that tagged commit, once its Release exists, and requires its own zips
  to match the Release's, so what goes to AMO is what CI checked. It uploads the source zip, the
  listing text and reviewer notes from `amo-metadata.json`, and the changelog section as the
  version's release notes (shown on AMO and by Firefox on update). The AMO keys never leave your
  machine. Once AMO returns the signed `.xpi` (in `dist/`), it is attached to the GitHub Release as
  `notification-inbox-for-github-X.Y.Z.xpi` and added to `SHA256SUMS`, after checking that it is the
  Release's build plus Mozilla's signature. If publishing stops before that, put the signed file in
  `dist/` and run `just attach-signed` (or `just attach-signed 0.4.0` for an older version).

`just amo-notes [X.Y.Z]` sets an already published version's AMO release notes to its CHANGELOG.md
section (`--dry-run` prints them). `just sign-unlisted` gets a signed `.xpi` in `dist/` for private
use, without a public listing.
