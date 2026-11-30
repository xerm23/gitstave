# History fixtures

The checks drive the real Git CLI through disposable repositories and map the
mod's `herdr` import to a small host that runs `git` with `execFile`.

From `mods/gitstave`:

```sh
node --import ./test/stubs/hooks.mjs --test test/changes.test.mjs test/details.test.js test/history.test.js test/worktrees.test.js
node --import ./test/stubs/ui-hooks.mjs --test test/ui-pagination.test.js
node --test test/diff-rows.test.mjs
```

- `changes.test.mjs`: status grouping and review tokens, staged/unstaged
  previews, whole-file writes and their staleness guards, and the line-level
  writes behind the diff's floating buttons: the patch builder's mapping
  (unpicked rows to context on the target side, dropped on the other), a
  hunk staged without the rest of the file, a single added row staged
  independently of its removed pair, a discard reverting only the picked
  lines, an unstage taking one hunk out of the index, and refusals when the
  displayed diff no longer matches or nothing is picked.

- `details.test.js`: root and merge comparisons, file paging after the first
  500, literal `[bracket]` paths, rename old/new sides, binary and oversized
  previews, and multi-megabyte single-line preflight.
- `history.test.js`: all-refs and current-branch snapshots, ref decorations,
  page boundaries against a one-shot lane layout, and refs moving mid-scroll.
- `worktrees.test.js`: raw `git()`, `resolveRepo()` for main/linked/detached/
  unborn checkouts, and `listWorktrees()` including locked and prunable ones.
- `ui-pagination.test.js`: the UI layer. It loads the real controller and views
  under stubs that enforce the layout rules (no `cx.notify()`/`cx.spawn()`
  inside a render/layout pass), with a controllable history backend. It covers
  the load-more row builder staying pure, the fetch starting from End and from
  the pump task, a failed/empty page clearing the pagination flags so a retry
  works, a same-signature refresh keeping an in-flight page, a scope switch
  resetting pagination, the files divider's one-press drag, the folder
  grouping of the Changes list with a folder double-click writing all its
  files, the arrow keys walking the files in the host's spelling of them
  ("down"/"up"), and the diff's floating buttons: a hovered hunk ringed by a
  rounded accent border (the rows keep their own colors) with the pills
  hit-tested by the pane's own mouse-down — a click the host synthesizes on a
  pill is de-duplicated — staging or discarding exactly its lines, the
  discard confirmation, a dragged selection aiming the buttons at its range,
  the pills clamped a row below the header, and a leaked press-on-button not
  swallowing the action. No Git is spawned; the suite runs in seconds.
- `diff-rows.test.mjs`: the diff drawers' decoration. It covers the lexer's runs
  for a file's format, the delta-style word marks on a paired removed/added
  line, an open block comment carrying across rows and resetting at a hunk,
  unknown formats and oversized diffs staying plain, and the cache reusing the
  same decoration per rows object. Pure module: no stubs, no Git.

Fixtures live in the system temp folder and are removed when each file ends.
