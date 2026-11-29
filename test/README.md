# History fixtures

The checks drive the real Git CLI through disposable repositories and map the
mod's `herdr` import to a small host that runs `git` with `execFile`.

From `mods/gitstave`:

```sh
node --import ./test/stubs/hooks.mjs --test test/details.test.js test/history.test.js test/worktrees.test.js
node --import ./test/stubs/ui-hooks.mjs --test test/ui-pagination.test.js
```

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
  works, a same-signature refresh keeping an in-flight page, and a scope switch
  resetting pagination. No Git is spawned; the suite runs in seconds.

Fixtures live in the system temp folder and are removed when each file ends.
