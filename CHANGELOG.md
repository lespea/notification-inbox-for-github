# Changelog

What changed for users in each version. `just release` drafts each new section from the commits
since the last release (see AGENTS.md); AMO and Firefox's update details show the same text.

## 0.6.0 - 2026-12-29

### New

- Sort the list by latest activity, repo name or number of updates
- What just came in is marked "just in", with a small green bar that drains to show how long it
  still counts as new

## 0.5.1 - 2026-12-27

### New

- A progress bar shows how far a slow load is
- Notifications that come in while you look at the list are marked "just in", and clearing a repo or
  the whole list leaves them the first time

## 0.5.0 - 2026-12-27

### New

- GitHub Releases include the Mozilla-signed .xpi
- Firefox shows each version's release notes on update
- Refresh goes back to the top of the list

### Fixed

- Clearing notifications no longer jumps to a repo far down the list

### Faster

- The inbox loads faster when you have a lot of notifications

## 0.4.0 - 2026-12-21

### New

- E and a repository's Done button mark only the rows shown as done, then bring up the next ones.

### Fixed

- An opened notification stays listed when GitHub fails to answer for it.
- The highlighted row stays in place when the list refreshes, and is never marked done while
  scrolled out of sight.
- A row scrolled into view is no longer hidden under the sticky header.

## 0.3.3 - 2026-12-18

### Fixed

- Updated dependencies.

## 0.3.2 - 2026-12-18

### Fixed

- The settings page says the same in fewer words.
- The inbox's links to GitHub's own notifications page no longer talk about a redirect.

## 0.3.1 - 2026-12-18

### Fixed

- History opened for another account no longer shows the previous account's records while it loads.

## 0.3.0 - 2026-12-18

### New

- The inbox is shown in github.com/notifications itself, under GitHub's header.
- Enter opens a row as a click does, and Shift+Enter always opens it in the same tab.
- A load that fails leaves a notice with Try again instead of a blank page.
- Rows that arrive in an empty list get the keyboard focus, as on the first load.

### Fixed

- Caps Lock no longer turns shortcuts into bulk actions, and a hidden selection is left alone.
- A refresh while Done is still being sent no longer brings the rows back.
- A row's action buttons show when one of them has the keyboard focus.
- Signing out says the history is kept, and old history is cleared even when no inbox is open.
- The inbox page never holds your token: the add-on's background sends its GitHub requests.

## 0.2.0 - 2026-11-30

### New

- Sign in with GitHub, renewed automatically. A personal access token still works, under Advanced on
  the settings page.
- Only the notifications scope is asked for; the repo scope is an explicit opt-in.
- History: a searchable record of every notification the inbox has listed, with a repository picker
  and restore.
- Undo for Done and Unsubscribe, in one toast that collects consecutive actions.
- Peek (p) shows what was said last, without opening the thread.
- Rows show who did what last, how much is new since you last opened the thread, and the size of an
  open pull request.
- A marks everything listed done.
- The settings page warns about a personal access token that never expires.

### Fixed

- Rate limits are waited out and retried, and the inbox says when a pause begins.
- Enter is left to a focused button or link.
- A click outside the shortcut help closes it.
- Only threads that were actually unsubscribed are reported as such.
- Back no longer gets stuck on github.com/notifications.
- The token is only ever sent to api.github.com, and is never put back into the settings page.

### Faster

- Lists and the badge count use conditional requests, a hidden inbox tab doesn't poll, and GitHub's
  poll interval is obeyed.

## 0.1.1 - 2026-11-30

### New

- First release: every GitHub notification in one list grouped by repository, with Done and mark
  read, keyboard shortcuts and an unread count on the toolbar button.
