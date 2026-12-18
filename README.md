# Notification Inbox for GitHub (Firefox)

This extension is for desktop Firefox only; Firefox for Android is not supported.

A replacement for `github.com/notifications` built on the GitHub API:

- **Every** unread notification, grouped by repo (groups ordered by latest activity). Up to N per
  repo (default 25) with a "show N more" link, and no global 25-item cap.
- Two workflows (Settings): **Done** (default; GitHub's archive flow, with no "mark read" anywhere)
  or **Mark read**. In Done mode the inbox is unread notifications plus anything you opened from it
  and haven't marked done yet. GitHub marks a thread read when you open it, and the API can't tell
  read-but-not-done apart from done, so the extension remembers what you opened. Threads you open on
  github.com directly, or mark read elsewhere, drop out of the list.
- Done / mark read / unsubscribe update the UI **instantly**. The API call happens in the
  background, and if it fails the row comes back with an error toast. While calls are still going
  out the header says so ("Saving 12…"), a refresh meanwhile doesn't bring the rows back, and
  closing or reloading the tab asks first: the calls not yet sent would be lost.
- **Undo** for Done and Unsubscribe: the call is sent right away, then a toast offers Undo for 10 s
  (or press `u`). Actions that follow within that time join the same toast, and Undo takes all of
  them back. Undo puts the rows back and keeps them listed (read) until you mark them done again,
  and resubscribes after an unsubscribe. GitHub has no "undone" state, so they come back in this
  inbox only, not on github.com.
- **History** (on by default): every notification the inbox lists is kept in a local, searchable
  history (`h`, or **History** in the header): search by title, repo, `#number` or author, pick
  repos, filter by status (in the inbox, done, unsubscribed) and date, and **Restore to inbox** or
  **Resubscribe** from there. The browser's Back button returns to the inbox. Kept for a year by
  default (at most about 20,000 threads), per GitHub account.
- Per-repo "Done" (and, in Mark-read mode, "Mark repo read" and a global "Mark all read". With no
  filters active those are single API calls, bounded by the newest timestamp shown, so anything that
  arrives later stays unread).
- Open/merged/closed/draft state and author on every row, and for issues and pull requests who did
  what last ("alice commented", "carol approved", "bob merged") and how much is new since you last
  opened the thread ("3 new"), and the size of an open pull request (`+120 −8`), all from one
  batched GraphQL query. Unread items link straight to the latest comment.
- **Peek** (`p`, or the eye on a row): the latest comment or review in a few lines, labels, and for
  an open pull request its checks, review decision and size, without leaving the inbox. It stays
  with the focused row, so `p` then `j`/`k`/`e` reads through the list. Fetched when you ask (one
  request), so it is current.
- Click anywhere on a row to open it (new tab, or background per settings); Ctrl/⌘-click or
  middle-click opens it in the background.
- Filter chips (reason, type) and a text filter (title, repo, `#123`).
- Keyboard: `j/k`, `J/K` (repo), `Enter`/`o` (open / background; `Enter` follows the background-tab
  setting, `Shift+Enter` goes to the tab), `p` (peek), `x`, `*`, `r`, `R`, `e`, `E`, `A` (done for
  everything listed; asks first above 25 threads), `m`, `u` (undo), `h` (history), `z`/`Z`, `/`,
  `.`, `?`. Capitals are Shift + the letter; Caps Lock changes nothing.
- A selection counts only what the filters show: selected rows a filter hides are neither counted
  nor acted on (`e`, `m`, `r` act on the focused row if no selected row is shown), and are selected
  again when the filter is cleared.
- Toolbar badge with the unread count, polled every 2 min (configurable). Polls are conditional
  requests: while nothing has changed GitHub answers 304, which doesn't count against the rate
  limit. An inbox tab polls too while it is visible; a hidden one waits for the badge poll to find
  something new, and refreshes when you come back to it.
- When the list can't be loaded (offline, GitHub failing or rate limiting), a notice above it says
  so in GitHub's or Firefox's words, with **Try again** and a link to GitHub's own page, and stays
  until a load works. Rows already listed stay, and the notice says which refresh they are from. If
  Firefox no longer lets the extension reach `api.github.com` (the permission was taken away in
  `about:addons`), it says that instead and points to **Grant access** on the settings page.
- **In `github.com/notifications` itself**: where GitHub is signed in as the same account, the inbox
  is drawn in GitHub's page in place of its list (GitHub's header stays), so the bell, `g n` and
  links to it all land in it. GitHub's own shortcuts keep working outside the inbox (`g` and the key
  after it are always GitHub's). Use `github.com/notifications?native=1` for GitHub's own page
  (stays native for that tab; `?native=0` undoes it), or turn this off in the settings. The toolbar
  button then brings an inbox already open to the front, or opens `github.com/notifications`.

## Privacy

- **Credentials.** The sign-in's tokens (or a pasted personal access token) are kept in this browser
  profile, in an IndexedDB database of the extension's own. They are not encrypted there (a browser
  extension has no keychain to use), but unlike the extension's ordinary storage, that database is
  out of reach of web pages and of the script the extension runs in github.com pages: only the
  extension's own pages and background can ask Firefox for it. Firefox provides no such database in
  private windows (or anywhere once it is set to never remember history), so the extension is signed
  out there. The access token (or pasted token) is sent only to `api.github.com`; the API client
  refuses any other origin.
- **Who talks to GitHub.** The inbox never holds a token. It asks the extension's background to send
  each API request, and the background sends only the requests the inbox makes (listing and reading
  notifications, marking them read or done, unsubscribing, whose a pasted token is, a release or
  commit behind a notification, and GraphQL queries that only read), with no request header but
  `If-None-Match`, for the account in use only. It answers with GitHub's status, the response
  headers the inbox reads and the body; never the token. What the inbox knows of the account is its
  login (for a sign-in), its scopes, and an identifier that holds no secret (for a pasted token, a
  SHA-256 of it). The settings page, which handles tokens by its nature, talks to GitHub itself, as
  does the background's badge poll.
- **Sign-in.** Signing in and renewing talk to exactly two URLs, `github.com/login/device/code` and
  `github.com/login/oauth/access_token`, which receive the app's client ID, the scopes asked for,
  the code of a sign-in in progress and the refresh token, and never the access token.
- **History.** The history is stored on this computer only, in the browser profile (IndexedDB in the
  extension's own storage, which the github.com content script can't read), unencrypted. It holds
  notification titles, including those from private repositories, filed under your GitHub login, and
  is never sent anywhere. The extension's background is the only part that reads or writes it for
  the inbox, which sends it what it lists and does and asks it for the History view; the background
  checks what it is sent, and decides whose history it is, whether it is on and how long it is kept.
  With a sign-in that login is simply the one you signed in as; with a pasted token, GitHub is asked
  once and the answer is remembered under a SHA-256 hash of the token (no token itself is stored
  there). Turn it off, change how long it is kept, or clear it in the settings; turning it off
  deletes it. Signing out (or removing a pasted token) does not delete it: the settings page then
  says how much is still stored and offers to delete it. What is older than the retention setting is
  removed by the background when an inbox tab starts and about once a day after, signed in or not,
  with or without an inbox tab open.
- **In github.com pages.** The extension's scripts there hold no token and send no request to GitHub
  of their own: the inbox drawn in `github.com/notifications` asks the background, as the
  extension's inbox page does. To decide whether to draw it without waking the background on every
  page, the background keeps the account's login (no secret) in the extension's ordinary storage,
  where those scripts read it and compare it with the login GitHub's page names.
- The only other requests are repository owners' avatars from `avatars.githubusercontent.com`,
  without any token. The extension pages' Content-Security-Policy lets them connect to nothing else.
  There are no servers of ours and no analytics.

## Setup

1. Open the extension's settings page. It opens automatically on first install; later, use
   **Settings** in the inbox or the add-on's **Preferences** tab in `about:addons`.
2. Click **Sign in with GitHub**, copy the code it shows, open `github.com/login/device`, paste the
   code and authorize the extension. The settings page notices by itself and shows who you are
   signed in as. Only ever enter a code you asked for yourself on that page.

   By default the sign-in asks only for the `notifications` scope. Optional: with `notifications`
   alone, notifications from private repositories are listed without their open/merged/closed icon
   and author; ticking the `repo` option before signing in shows those too. Be aware that `repo`
   grants full read **and write** access to every private repository you can reach, and the token is
   stored unencrypted in the browser profile. The extension only uses it to read issue and pull
   request state, so leave it out unless you want those icons. To change your mind later, use
   **Change access…** (you stay signed in until the new sign-in completes).
3. Open the inbox with the toolbar button, or go to `github.com/notifications`. When a credential is
   already there at install time, the inbox opens instead of the settings page.

**Personal access token instead.** Under **Advanced: use a personal access token instead** the
settings page still takes a **classic** token, as before: for organizations that won't approve the
extension's OAuth app, tokens you want SSO-authorized per organization, or if you prefer it. Create
one with only the `notifications` scope
(<https://github.com/settings/tokens/new?scopes=notifications&description=Notification%20Inbox>, or
[with `notifications` + `repo`](https://github.com/settings/tokens/new?scopes=notifications,repo&description=Notification%20Inbox)).
Fine-grained tokens can't use the notifications API. Give the token an expiration date: the settings
page warns about one that has none, since a copy of it works until you delete the token on GitHub (a
sign-in's token is replaced every 8 hours). The settings page keeps one credential at a time: saving
a token signs you out, signing in removes the token. (Should both ever be stored, the sign-in is
used.)

### How sign-in works

- It is GitHub's OAuth **device flow** for the extension's OAuth app: the settings page asks GitHub
  for a code, you enter it on github.com, and the page polls GitHub until you have authorized it.
  There is no client secret anywhere; the app's client ID is public by design and lives in one
  place, `src/lib/oauth.ts`.
- GitHub hands out an **access token that expires after 8 hours** and a **refresh token** that
  renews it. The extension renews a few minutes before expiry, or when GitHub answers 401, from
  whichever context needs it first: the background (for its badge poll and for the inbox's requests,
  which it sends) or the settings page. Refresh tokens are single-use, so a renewal runs under a
  lock shared by all of the extension's pages (Web Locks), re-reads storage inside it and stores the
  new pair before letting go.
- A refresh token lapses after **six months without use**. As long as Firefox runs now and then with
  this profile, the badge poll keeps renewing it; a profile left unused longer has to sign in again.
  So does one where you revoked the app on GitHub: the inbox then says "Sign in again" and the
  toolbar badge shows `!`. A renewal that fails for lack of network keeps the old pair and is tried
  again later. Because a refresh token works only once, the same thing happens when a copy of it is
  used somewhere else: if you are asked to sign in again for no reason you know of, revoke the app's
  access on GitHub first (the settings page links to it), which makes every copy worthless.
- **Sign out** deletes the tokens from this browser. The extension can't revoke them on GitHub (that
  needs a client secret), so the settings page links to the app's page under GitHub → Settings →
  Applications, where you can revoke it (for every browser profile at once). The notification
  history stays (see Privacy); the sign-out notice says how much there is and can delete it.
- **Organizations** with OAuth app access restrictions must approve the app before it sees their
  private repositories; until then their notifications are most likely missing from the inbox.
  Request approval from the app's page on GitHub (linked from the settings page), or use a personal
  access token.
- GitHub recommends the device flow only for devices without a browser, because a code can be
  phished: someone who gets you to enter _their_ code gets the access. Enter only codes that this
  settings page showed you.

## Stack

[WXT](https://wxt.dev) (Vite) · Svelte 5 · TypeScript · Tailwind 4 ·
[Octicons](https://primer.style/octicons) via unplugin-icons · Biome · svelte-check.

```
src/
  entrypoints/      background.ts, content.ts (github.com: full loads into the inbox),
                    inpage.content/ (the inbox drawn in github.com/notifications), inbox/, options/
  components/       RepoGroup, Row, BulkBar, Chips, TypeIcon, HelpDialog, SignIn, HistoryView,
                    HistoryRow, RepoPicker (combobox), HistorySettings
  lib/              api.ts (REST/GraphQL client), api-relay.ts (what the background sends for the
                    inbox, which holds no token) + inbox-api.ts, oauth.ts (sign-in: the two login
                    URLs), auth.ts + session.ts (which credential, token renewal),
                    credential-store.ts (where the tokens are kept), enrich.ts, inbox.svelte.ts
                    (state + actions), history.ts (IndexedDB store), history-relay.ts (what the
                    inbox may ask of it) + history-service.ts (the background's side), recorder.ts,
                    history-view.svelte.ts, host.ts (what the inbox needs from the page it is drawn
                    in; inbox/page-host.ts for the extension's page), inbox-relay.ts (the tabs the
                    background opens for the inbox), inpage.ts (where the inbox is drawn in
                    github.com), …
public/icon.svg
scripts/lint-addon.sh   Mozilla add-on lint with a two-entry allowlist (see the script)
tests/unit.mjs          unit tests: API client, sign-in and token renewal, URL helpers (no build, no network)
tests/relay.unit.mjs    unit tests: what the background sends and opens for the inbox, and what it refuses
tests/history.unit.mjs  unit tests for the history store, the recorder and the background's side of it,
                        and what that refuses (on fake-indexeddb)
tests/credentials.unit.mjs  unit tests for the credentials database (on fake-indexeddb)
tests/smoke.mjs         fast headless-DOM test of the built inbox against live data
tests/firefox.mjs       real Firefox (WebDriver BiDi) end-to-end test + screenshots
tests/github-standin.mjs  stand-ins for github.com's pages (its structure and real CSP) in that test
```

## Building from source

The toolchain is pinned with [mise](https://mise.jdx.dev) (`mise.toml` asks for Node LTS and the
latest pnpm, just and jq; the committed `mise.lock` pins exact versions) and dependencies with
`pnpm-lock.yaml`. Builds are reproducible: the same sources give byte-identical output.

```sh
mise install                                   # pinned toolchain
mise exec -- pnpm install --frozen-lockfile    # pinned dependencies
mise exec -- pnpm exec wxt build -b firefox    # → .output/firefox-mv3
```

Or with just (every recipe runs through `mise exec`, so shell activation is optional):

```sh
just install   # mise install + pnpm install --frozen-lockfile
just build     # → .output/firefox-mv3 (unminified)
just dev       # dev build, rebuilt + reloaded on every save (day-to-day development)
just run       # the exact release build, built once (check what will ship)
just lint      # build + svelte-check + biome + Mozilla add-on linter (strict)
just fmt       # format everything: biome (code, CSS, HTML, JSON, YAML, Markdown), shfmt, taplo, just
just smoke     # fast headless-DOM test against your real notifications
just e2e       # real headless Firefox Developer Edition test + screenshots (--dark, --read, --dev-build)
just unit      # unit tests for the API client and its relay, sign-in and renewal, URL helpers, history
just ci        # everything CI runs: lint, zips, reproducible rebuild, tests against a fake GitHub
just xpi       # unsigned .xpi in dist/ for a permanent Developer Edition install
just zip       # extension + AMO source zip, then a check that neither contains secrets
just update    # bump mise.lock (project tools only) and npm deps within package.json ranges
```

### Secrets (fnox)

`fnox.toml` holds three age-encrypted secrets, decrypted on demand by
[fnox](https://github.com/jdx/fnox) (installed by `mise install`; needs your age key). The file is
local to your checkout: it is git-ignored and never committed, so create your own with `fnox set`.

| Secret                             | Used by                                                                                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEST_PAT`                         | `just dev`: seeded as the token into an empty dev profile. `just smoke` / `just e2e`: the test token (`$GITHUB_TOKEN` overrides it; with neither, they stop)         |
| `API_JWT_ISSUER`, `API_JWT_SECRET` | `just publish` / `just sign-unlisted`: decrypted only for the signing step (`fnox exec --only`) and handed to web-ext via its environment, never on the command line |

The token only goes into **dev** builds (`.output/firefox-mv3-dev`). Release builds compile it to
`""`, `fnox.toml` is excluded from the AMO source zip, and `just zip` (which `xpi`/`publish` run)
fails if a token-shaped string or a secrets file ends up in either. Building from source does not
need fnox. To rotate the dev token, clear it in the dev profile's settings page and restart
`just dev`.

While you develop, that token sits in plain text in the dev build's `background.js` and in the
profile. `just dev` and `just run` therefore make `.output/` and `.dev-profile/` readable by your
user only (mode 700).

### dev vs run

- `just dev` builds a **development** build and keeps watching: save a file and the extension
  rebuilds and reloads in the open browser. It includes WXT's reload helper and the seeded token.
  Use it while working on the code.
- `just run` builds the **release** build once and opens it: exactly what `just xpi` and
  `just publish` ship, with nothing extra. Use it to check a release before shipping. It uses the
  same profile, so the token from `just dev` is already there.

### Tests

Two test drivers, each runnable against your real notifications or against a fake GitHub:

|                                             | live (your token) | fixtures (no token, exact checks) |
| ------------------------------------------- | ----------------- | --------------------------------- |
| fast, simulated DOM (`tests/smoke.mjs`)     | `just smoke`      | `just smoke-fixtures`             |
| real headless Firefox (`tests/firefox.mjs`) | `just e2e`        | `just e2e-fixtures`               |

**Live** runs only read from GitHub: every mutating call is intercepted and never sent. `e2e` blocks
them both in the page and at the network layer, and checks the guard works before pressing anything.
Their token is `$GITHUB_TOKEN`, else the fnox `TEST_PAT`; with neither they stop. They never borrow
the `gh` CLI's token, which carries far more scopes than a test browser should hold.

**Fixture** runs use `tests/fake-github.mjs`: a stateful fake API with 12 notifications in 3 repos
(issues, PRs and discussions in every state, a release, read and unread, a repo above the per-repo
cap). It mirrors GitHub's GraphQL fragment and variable validation, and the `no-discussions`
scenario covers the batch with no Discussion fragment, which once turned every state icon grey. It
also fakes the two sign-in URLs: device codes a test approves, denies or expires, expiring access
tokens, and single-use refresh tokens. In Firefox the fake answers at the network layer, so the
pages and the background share it: WebDriver BiDi's interception for the pages, and for the
background (which sends the inbox's requests, and which BiDi doesn't see) an observer the test
installs in the browser's parent process. The smoke run loads the built background beside the inbox
page and fakes GitHub at the background's `fetch()`. The Firefox run signs in from the settings
page, renews an expired token with three inbox tabs open (exactly one refresh), and checks the
refused-refresh, change-of-scopes and sign-out paths. Live runs use a personal access token and
never sign in (the sign-in URLs are failed at the network layer).

No Firefox run loads a real github.com page: every one is answered by a stand-in
(`tests/github-standin.mjs`) with GitHub's page structure and its real Content-Security-Policy. The
fixture runs check the inbox drawn there: the list it replaces never shown, the stylesheet under
that policy, GitHub's theme, which keys are the inbox's and which GitHub's, a page body replaced
under it, in-page navigation, containers, and where it is not drawn.

### CI

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests, with the toolchain from
`mise.lock`, and never talks to the real API:

- **lint + release**: `just zip` (lint, zips, secret check) and `just reproducible` (rebuild from
  the AMO source zip in a clean directory and require byte-identical output); the zips are uploaded
  as an artifact.
- **unit + smoke**: `just unit` (API client and its relay, sign-in and renewal, URL helpers, history
  store and its relay) and `just smoke-fixtures` (all workflows and scenarios).
- **e2e**: `just e2e-fixtures` on Firefox release and Developer Edition, light and dark, with
  screenshots uploaded as artifacts.

`just ci` runs the same thing locally.

The dev/test recipes launch Firefox Developer Edition directly (`web-ext.config.ts`), in its own
profile, next to any Firefox you already have open. Set `FIREFOX=/path/to/firefox` to use another
build. Do not point it at a sandbox wrapper: web-ext drives Firefox over a localhost debugger port
and needs the project directory, and neither is reachable inside a network/home-isolating sandbox.

### Using it day to day before AMO approval

Developer Edition (and Nightly) can install unsigned add-ons permanently:

1. `about:config` → set `xpinstall.signatures.required` to `false`
2. `just xpi` (or `just xpi ~/Downloads` if your Firefox is sandboxed and can only see some folders)
3. `about:addons` → gear icon → "Install Add-on From File…" → pick
   `notification-inbox-for-github-<version>-unsigned.xpi`

Repeat steps 2–3 to update; settings and sign-in (or token) are kept. For a one-off session you can
also use `about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" →
`.output/firefox-mv3/manifest.json`.

## Publishing to addons.mozilla.org

One-time: make an AMO account and API key at <https://addons.mozilla.org/developers/addon/api/key/>
and store them with `fnox set API_JWT_ISSUER` / `fnox set API_JWT_SECRET` (in your local,
git-ignored `fnox.toml`).

Each release:

```sh
just release          # or: just release minor | major | 1.2.3 (waits for the Release workflow)
just publish          # submit that version to AMO
```

- `just release` runs `just ci` on a clean, up-to-date `main`, bumps `package.json` (AMO needs a
  new, higher version for every upload; it doesn't care about git tags), commits `Release vX.Y.Z`,
  tags it, pushes both, then follows the Release workflow until it finishes (non-zero exit if it
  fails). Ctrl-C only stops watching; `just watch-release [vX.Y.Z]` re-attaches.
- The tag's workflow (`.github/workflows/release.yml`, no secrets) reruns all of CI on that commit
  and creates a **GitHub Release** with the extension zip, the AMO source zip, an unsigned `.xpi`
  and `SHA256SUMS`.
- `just publish` only runs on that tagged commit with a clean tree, once the tag is on GitHub and
  its Release exists (so CI passed). It also requires that the zips it just built have the same
  contents as the Release's, so what goes to AMO is what CI checked. The AMO keys are decrypted from
  fnox only for the upload and never leave your machine; there are none in GitHub.

`just publish` uploads the source zip that AMO requires for bundled code, plus the listing text,
categories, license and reviewer notes (including build steps) from `amo-metadata.json`. Edit the
listing and add screenshots in the AMO developer hub afterwards. Automated validation takes minutes;
a human review can take longer. Installs auto-update from AMO.

`just sign-unlisted` gets you a signed `.xpi` in `dist/` for private use without a public listing.
