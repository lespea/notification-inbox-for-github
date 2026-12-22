# Notes for agents

A Firefox (MV3) add-on: WXT + Svelte 5 + TypeScript + Tailwind 4. README.md covers the layout, the
recipes and how releases work. Everything runs through `just`, which uses the toolchain pinned in
`mise.lock`. Before calling a change done, run `just fmt`, then `just ci` (lint, release checks,
reproducible build and every fixture test; no token or network needed).

## Commits: Conventional Commits

Every commit subject is `type(scope): summary`, and CI fails a pull request or push to main that has
one that isn't (`scripts/check-commits.sh`; merge commits are skipped).

- **type**, one of:
  - `feat`: something users can now do or see.
  - `fix`: something users ran into that now works.
  - `perf`: faster or lighter, for users.
  - `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`: everything else (dependency bumps
    are `chore(deps)`, release commits `chore(release)`).
- **scope** (optional): the area, lower case: `inbox`, `rows`, `history`, `settings`, `sign-in`,
  `api`, `background`, `release`, `ci`, `deps`, …
- **summary**: lower case after the colon, no trailing period, says what changed.
- A breaking change gets a `!` after the type or scope.

**`feat`, `fix` and `perf` summaries become the changelog**, which users read on addons.mozilla.org
and in Firefox's update details. Write them for a user of the add-on, not for a developer: what they
will notice, not which function changed.

- Good: `fix(inbox): keep an opened notification listed when GitHub fails to answer for it`
- Bad: `fix(inbox): handle null in mergeThreads`

When the summary can't say it well for users, add a trailer to the commit body:

- `Changelog: <one line for users>` replaces the summary in the changelog.
- `Changelog: skip` keeps a `feat`, `fix` or `perf` commit out of it (e.g. a fix to something never
  released).

Split work so that each commit is one change a user would recognize. A change that only touches
tests, tooling or docs is never `feat` or `fix`.

## Changelog

**Don't edit CHANGELOG.md** in feature work. `just release` drafts the new version's section with
git-cliff (`cliff.toml`) from the commits since the last tag and opens it for the maintainer to
edit. The section then becomes the AMO release notes and the GitHub Release notes. Good commit
subjects are all it needs.
