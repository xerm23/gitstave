# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

Gitstave is our custom Git client, written as a mod for the Herdr desktop app: plain JavaScript on gpui-kit, which describes native GPUI elements. There is no package.json, bundler or build step. `README.md` describes the user-facing behavior.

## Host references

Herdr rewrites these in its app home (`~/.config/herdr-app`, or `HERDR_APP_HOME`) on every start, to match the installed version. Read them instead of guessing at an API, and never edit them:

- `AGENTS.md`: the modding guide. "Mods" and its subsections cover lifecycle, UI and the `herdr` module.
- `herdr.d.ts`: the `herdr` module's data and commands.
- `gpui-kit.d.ts`: elements, styles and events (`gpui-kit`, `gpui-base`). The git-ignored copy in this checkout is generated too.

## Commands

Run from the repository root. The suites need different import hooks, so a bare `node --test` fails on most of them.

```sh
# Git-backed suites, real git in temp repositories (about 60 s)
node --import ./test/stubs/hooks.mjs --test test/changes.test.mjs test/changes-token.test.mjs test/details.test.js test/history.test.js test/history-reads.test.js test/opening.test.js test/worktrees.test.js test/compare.test.js test/commit-actions.test.js test/actions.test.mjs test/stashes.test.mjs test/watch.test.mjs test/search.test.mjs test/commit-extras.test.js test/operations.test.js test/conflicts.test.mjs test/unreviewed.test.mjs test/remote.test.js test/branches.test.mjs test/undo.test.mjs

# UI suites, real controller and views on a stub host (about 20 s)
node --import ./test/stubs/ui-hooks.mjs --test test/ui-pagination.test.js test/ui-history.test.js test/ui-file-actions.test.js test/ui-refresh.test.js test/ui-diff-render.test.js test/ui-recovery.test.js test/ui-cache.test.js test/ui-held.test.js test/ui-search.test.js test/ui-operations.test.js test/ui-commit.test.js test/ui-conflicts.test.js test/ui-remote.test.js test/ui-branches.test.js test/ui-agent-job.test.js test/ui-undo.test.js test/ui-sections.test.js test/ui-checkout.test.js

# Pure modules, no hooks
node --test test/diff-rows.test.mjs test/cache.test.mjs test/conflict-blocks.test.mjs test/merge-model.test.mjs

# Native render and virtual-list fixtures, both palettes
node --test test/runtime-render.test.mjs

# One test: use the hooks of the file's suite. A pattern that matches nothing
# still reports one pass, so check the test name in the output.
node --import ./test/stubs/hooks.mjs --test --test-name-pattern="message-only amend" test/actions.test.mjs

# Load the mod once in Herdr's runtime
herdr-app check .

# Deploy to the local Herdr install (PowerShell; -WhatIf previews)
./deploy.ps1
```

`herdr-app check` stops early on purpose: `init` returns and `render` draws a placeholder when `checking()` is true. It catches load and import errors, but no real view code runs.
The runtime render suite checks real views and eagerly builds virtual-list rows with native elements in an isolated Herdr home. The installed check does not lay out deferred rows, so the suite also enforces the host's row-handler restriction.

## Finishing a change

1. Add or update tests for every behavior change or fix. A new test file also goes into the commands above and into `test/README.md`, which describes what each suite covers.
2. Run the suites covering the touched code. A change to a Git module also needs the UI suites when a shape or export the controller uses changed.
   Run the native render suite for UI changes.
3. Run `herdr-app check .`.
4. Once those pass, run `./deploy.ps1` without asking. Do not deploy a change that fails them.

`deploy.ps1` is git-ignored and may be missing from another clone; in that case say the change was not deployed. It copies only runtime files (root `*.js`, `mod.json`, `gpui-shell.json`, `ui/`, `icons/`), tracked or not, and Herdr hot-reloads them. It overwrites the installed `mod.json`, settings included, and never deletes: remove a renamed or deleted file from `mods/gitstave` by hand. Make edits here, not in the installed copy.

## Architecture

**Git layer (root files, no UI imports).** All Git work goes through `git.js`, which hands argv arrays to Herdr's `exec`, never a shell line.

- `history.js`: read-only paged log with graph lanes, worktree labels and detached tips, commit details, comparisons, file history.
- `changes.js`: status, previews, index and working-tree writes, and queued commit actions. Operation state includes the starting HEAD, target and step. Bisect is independent. `writeOperation` checks the reviewed state on the worktree queue, runs the fixed editor-free commands, and rescans Continue warnings after confirmation.
- `conflicts.js`: conflict-side names and scoped resolve-undo reads, conflict writes on the Changes queue, and worktree-only patches for blocks from the pure `conflict-blocks.js` parser.
  Whole-file choices recheck the selected preview's raw digest, including binary and oversized files, and confirm replacement of edited conflicts.
- `search.js`: flat paged commit searches over Git history, optionally scoped to selected branches.
- `commit-extras.js`: commit permalinks, patch export and detached worktree creation.
- `stashes.js`: the stash stack, built on `changes.js` queues and checks.
- `branches.js`: reads the branch, tag and remote list on demand and reviews branch, tag and remote mutations. Its header comment is the contract for the List shape (numeric `ahead` and `behind`, `gone`, the tip's `subject` and `date`) and the switch plan's `local` choices. Shared ref writes take the common queue before the worktree queue. Remote actions use the fetch and push helpers in `remote.js` and release the queues before Git contacts the remote.
- `remote.js` handles fetch, pull, push, publish and force push. Pull owns the Git-directory queue. Fetch and push release it after their checks. Pushes name the reviewed source OID and destination ref, and force push uses the reviewed remote OID as its lease. Publish rechecks before setting upstream in a second queued step.
- `undo-record.js` records the last supported action in each worktree while the writer holds its queue. An uncertain push keeps its reservation until a later remote observation proves publication to every push URL. `undo.js` checks HEAD, the recorded ref or stash stack, and publication before restoring a ref or storing a dropped stash. Reflog reads run only when the Reflog section is opened or refreshed.
- `watch.js`: turns folder events into changes, refs, meta and stash invalidations, sorting `worktrees/` paths so a sibling checkout's own writes wake nothing. Directory reports — a bare entry name, a bare `refs/heads` — wake nothing either: a real change always reports the file itself, and Windows flushes directory mtimes late.
  Git configuration edits wake History and Changes so the remote header picks up changes to upstream tracking.

The header comments of `history.js`, `changes.js` and `stashes.js` are the contracts for their data shapes and guarantees. Read them first and keep them in step with the code.

**Controller.** `ui/app.js` holds one `Gitstave` class with all state, loading, input handling and dialogs; `main.js` only forwards to it. The `ui/*-view.js` files draw what the controller exposes (`renderX(app, t, mono, cx)`) and own no state. Layout constants the controller hit-tests against (`DIFF_ROW`, `DIFF_BUTTON_*`, `DETAIL_DIVIDER_H`) are exported from the views, so drawing and pointer math share one value. The Changes row tree (`changeRows`) and the selected-entry list are cached per entries, search query and collapsed folders — a selection change is computed on top instead of rebuilding — and the History graph draws at most `LANE_CAP` lanes (`ui/lanes.js`), with a commit beyond the cap dotted at the edge. Each row's graph cell is as wide as the lanes that row draws (`rowGraphWidth` over `rowLanes`, which is memoized per row object; at most `GRAPH_MAX` px, past which the row is marked at the edge too); `app.history.width` no longer sizes rows. The commit drawer always sits under the graph, at every width and height: `historyDetailPx` gives up the drawer's minimum first on a short pane, then shares the room evenly. Only Changes and Stashes swap a list for its detail when narrow (`pane`).

**History sections.** Branches, Remotes, Stashes, Commits and Reflog are values of `this.view` (`branches`, `remotes`, `stashes`, `history`, `reflog`), so every view check keeps its meaning; the main header has only History and Changes, and Ctrl+4 opens Reflog. `ui/history-sections.js` draws their subheader in `body()`, outside `gch-area`, over the held graph and a switch as well; the History tab and Ctrl+1 return to `historySection`. A section that reads its own list does so in `readTab` and after `activateRepo`.
Branches and Remotes share one `readBranches` list in `ui/ref-sections.js` (`RefSections`), separate from the popup's: it reads only when a section is entered, reloads on a refs or config watch event while one shows (paced, one read queued) and otherwise only goes stale. Rows, filtering and the selected key per section are computed outside render. `ui/ref-sections-view.js` draws them with a virtual list and the popup's `actionsFor` in a bar below it, since list rows hold no buttons: a remote's header row (`remotehost`) gets the remote set, Fetch and Fetch with prune included; every write goes through `Branches.openAsk(kind, row, list)` or `act(action, item, list)` and so `Branches.run`. A double-click is the container's recorded press plus `on_item_click` on the same key, list and generation, and runs `RefSections.checkout`, which opens the checkout dialog.

**Checkout dialog.** `Branches.openCheckout(items, list)` opens the `checkout` ask, drawn by `renderBranchAsk`. It captures HEAD, the branch, the matching Changes review and that read's counts (`ask.counts`, which the Discard warning names; none without a matching review, and then the write keeps local changes), and the write sends `writeSwitch` a plan with `local` ("keep", "stash", "discard"). Its items are `local`, `remote` and `commit` (`{ key: "commit:<sha>", row: { sha, short, subject } }`); a picked commit sends `mode: "detach"` with `targetSha`, which checks out that exact commit in detached HEAD with the same local choices. The choice is a host `RadioGroup` of unstyled `Radio`s with Gitstave's dots. Keep and Stash are remembered per common Git directory in localStorage (`localPreference`); Discard never is. A remote branch already tracked by a local switches to it, and a branch held by another worktree turns into the "Open that worktree" ask. `blocked` keeps the dialog with its error, and `conflict` sets `stashConflict` from `result.stash` and opens Changes. Every checkout in Gitstave goes through it. Entry points: the Branches popup, Branches and Remotes (double-click, Enter, the action bar's Checkout through `actionsFor`'s `checkout` option), the History row menu's "Checkout branch" on a local or remote label (left out for the current branch and the remote branch it tracks), its "Checkout commit..." (`Branches.commitCheckout`, the commit item alone), and a graph double-click on any row. `writeCommitAction` has no checkout action. The Discard warning counts distinct files from the review's Changes groups (`localCounts`): a file staged and unstaged at once counts once, as staged. The graph's container records the press (`commitPress`), and `commitRowClicked` gets the commit list its frame drew, so a click from an older frame is dropped. `resolveCheckout` reads a fresh list through `refSections.reader`. It lists local labels, then remote labels, then the commit when `source.commit` is given. It requires each label's SHA to equal the row's commit and leaves out the current branch, labels tracked by it, and the commit when the fresh HEAD is on it; from the row menu (`commit.detach`) only when HEAD is detached there, and the menu item is disabled then. With nothing left, the double-click only selects. A single click selects at once in every layout.

**Startup and cache.** `ui/cache.js` keeps snapshots on `globalThis`, mirrored to localStorage, so a reopen paints before Git answers. That cached repo is provisional: writes stay refused until `resolveRepo` confirms it (`this.validated`). History is keyed by common Git directory + scope + a short hash of the ref signature — the full signature is stored with each entry and compared before a hit is trusted — so linked worktrees share it; changes, worktrees and selections are per root, and an unchanged refresh writes no changes cache (the selection rides `patchChanges`). The store is capped at 8 MB and `sweepStorage` removes evicted graphs, and entries of older versions, from it in slices. Stashes are never persisted. Gitstave follows the active Herdr space (`syncSpace`), only for local ones. Only a terminal's folder moves it: focusing a mod (a file tab, Gitstave's own pane) keeps the space's last one, and a space's `folder` is only where it was created, so it is the last resort.

**The held graph.** A switch empties `history` but not the screen: call `holdHistory` first, and `body` draws that frame, inert, through `ui/held.js` until the replacement has loaded or failed (`settleHeld`). A sibling worktree in "All refs" adopts the held graph, drawer included, instead of its remembered selection (`replaceHistory`). Clear `heldHistory` wherever nothing will load.

**Reads.** Every async read captures `this.gen`, the root and usually a sequence number, and drops its result if they moved (`current(gen, root)`). Switching repositories bumps `gen`. Refreshes keep one read in flight and one queued; a 20 s poll (`poll`, Changes only, plus the showing tab while the watch is unhealthy) covers dropped watch events, and entering a tab reads it at once. History reads refs, HEAD and worktrees in one parallel round and shares the worktree list with the picker. Its v2 signature includes worktree identity, while History draws the active chip from the displayed root. Watch-driven reads back off under load (`paceDelay`); `housekeeping` runs no Git.

**Nothing goes blank on a refresh.** Reading again what is on screen never empties it first: keep the old content drawn, build the next aside and swap it in one step, keeping the same objects (and so selection and scroll) when nothing changed. A failed refresh adds its error to the old rows. Only a first load and a switch to another item or repository show a loading state. Held rows stay safe because a write carries the drawn state (OID, digest, text, review), and a click from an older frame compares the list it drew. The conflict workspace swaps files, sides, review and preview together (`load`) and refuses its buttons while Changes has moved on from them (`outdated`).

**Dialogs end with the generation.** A new ask or menu goes into `dismissAsks`, or it survives a repository switch and keeps the keyboard.

**Writes.** A write carries what the user was looking at: the `review` token from `readChanges`, or the state captured when a menu or dialog opened. It runs on a queue keyed by Git directory, re-reads the repository inside the queue, and refuses as `stale` if HEAD, the index or the picked rows moved. `isCurrent` is checked again right before the mutating command. Commands that can run hooks (commit, the commit actions, push) pass `HOOK_TIMEOUT_MS` from `git.js`, the host's maximum; a host rejection there is never a plain failure — the fresh state decides between `ok` and the `unknown` code, whose wording says Git may still be running, and no caller retries it by itself. Stash writes take the common-directory queue first, then the worktree's. Write functions return `{ ok, code, message, changes }`; reads throw. New write actions should follow this path.

File-scoped worktree mutations use `worktreePathProblem` inside the queue to refuse non-directory or symlink parents and directory targets. Conflict Undo checks before altering index stages as well as before recreating the file, and takes the digest its confirmation was about. Every `stash push` goes through `stashProblem` and every stash apply through `applyProblem`, right before it runs. They go by what is on disk, whatever its spelling. What resets the whole worktree (a stash without paths, a hard reset) also goes through `hiddenEditProblem` for assume-unchanged files. Every merge and rebase passes `--no-autostash`, because an autostash of Git's own skips these checks. Commands that check a tree out are plain Git. A path that a shell alias hands on to `git` needs a `./` prefix, stdin or `MSYS2_ARG_CONV_EXCL`, or MSYS rewrites names such as `k=/y`. Write selected paths with `gitWithPaths`, never as bare arguments: 1,200 of them do not fit a Windows command line. A host rejection of a command is `unknown`, a `PathListError` is not. Every index write can run `post-index-change`, so it passes `HOOK_TIMEOUT_MS` and reports a host rejection as `unknown`.

**Two kinds of menu.** History's row menu is drawn inside the view (`rowMenu`). The Changes row menu is a popup overlay, which is a separate instance of this mod running with `mode: "menu"`. It gets plain-data props and sends its command back through `shared("gitstave.menu.<token>")`; the owner rechecks everything before acting. Anything in `init`, `render` or `close` has to handle `menuMode`.

**History search.** The graph or the last answer stays drawn, and `search.active` unchanged, until `landSearch` puts the new query's first page, or its failure, on screen. Meanwhile `search.stale` blocks paging and `search.queued` drives the busy hint. Rows act by commit hash, and a click from an older frame of the other list is dropped.

**Commit menu.** `ui/commit-menu.js` derives the split button's mode and label and draws the menu after the body. The controller captures the visible unstaged rows when Commit all is selected, and `writeChanges` stages and commits in one queue entry. Sign off is stored by common Git directory. Recent messages are read only when requested.

**Commit and push.** The controller reconciles the painted button and click modifiers before dispatch. It reads push config on demand and invalidates it on config watch events. `remote.js` checks the reviewed destination in the commit queue and reserves the exact new OID for Undo before releasing the queue. Push and Retry push recheck HEAD and the destination and send that OID outside the queue. Published amends use the existing force-push review. `ui/message-agent.js` launches through the conflict agent's host helper, passes a staged diff snapshot outside the checkout, and rechecks the index and draft before filling the form.

**Branches popup.** `ui/branches.js` owns the popup state and handles checkout from History. A running write from the popup locks other writes in that worktree, while Fetch and Fetch with prune leave them available. Loading the popup takes five parallel Git reads, including the fetch refspecs that identify remote branches, and runs only on demand. `ui/branches-view.js` draws the filtered list with a virtual list and paints confirmations above the body. `openAsk`, `act` and `checkout` take the row and the list it came from, never the popup's selection. The popup's Checkout (the action bar's button, Enter, a double-click on a row through the list container's recorded press) opens the checkout dialog over the popup; there is no other switch path. Escape closes the dialog first, handing the keyboard back to the popup's search field, then the popup, and a successful checkout closes both.

**Conflict workspace.** `ui/conflict-workspace.js` claims the popup once per worktree operation in `shared("gitstave.prompted")`. Manual mode replaces Changes through `ui/conflict-view.js`, locks worktree writes at the controller and queued callbacks, and scopes resolve-undo to paths seen in this step. Fetch stays available. Merge tool opens a Herdr terminal after the queued review recheck. The launch releases the queue and the folder watch picks up the result. The workspace parses and colors selected conflict blocks across timer turns outside render.
The preview lays each conflict out as a header row and side-by-side line rows (`layoutBlocks`); a click on a row only picks that conflict (`manual.block`), and the toolbar above the list resolves it through `useBlock`, which drops a button of an older preview. Merge tool runs `mergeToolArgv` for `mergeToolChoice`: the configured `merge.tool`, else VS Code's merge editor, with `writeToTemp` and no backup so no files land in the worktree.
**Merge** opens Gitstave's own merge tool for the selected text file: `openMerge` opens a Herdr dialog (92% by 90%, like the Ctrl+Shift+G overlay) running another copy of the mod with `mode: "merge"` (`ui/merge-tool.js`, drawn by `ui/merge-view.js`). That copy only reads: `readMergeSources` gives Git's conflict file from AUTO_MERGE and stages 2 and 3, all with checkout filters, and the pure `merge-model.js` builds the conflicts from AUTO_MERGE (the working file when that does not fit), reads which side each took from the working file (`inferPicks`), and lines both sides up with the result through the vendored `node-diff3.js` (`diffIndices`). Every write is a command under `gitstave.merge.<token>`; `receiveMerge` checks the workspace, file and generation it was opened over and runs `merge` (the whole result over the text the tool read) or `mark` through `run`, whose `checked.done` answers under the same key plus `.reply`. `node-diff3.js` is node-diff3 4.0.0's ESM build, copied as is.
The prompt's two choices are host `Radio` rows (`choiceRow`) with the agent picker beside the agent row, in a controlled `Popover` so opening it never resizes the card; Escape closes an open list before it means Decide later.
Every dialog card goes through `dialogCard` in `ui/chrome.js`: an `overflow_y_scrollbar` area fills its whole max height, so no view uses one (a test in `ui-operations.test.js` scans `ui/`).

**Agent resolution.** `ui/agent-job.js` claims one job per Git directory in `shared("gitstave.jobs")` before awaiting any host calls. A job reattaches by terminal address and label, and reads Git once the turn ends to choose the review outcome. Worktree writes check the lock both in the controller and the queued callback. `ui/agent-job-view.js` draws progress from the watched Changes state and the local clock without persisting it. A failed or stopped job records the turn it was evaluated at and follows the terminal again when it works or its turn advances. A terminal missing from `terminals()` proves nothing: `miss` needs several ticks with the local machine ready and then `hc get` before the job is evaluated. `hc send --if` accepts only `idle` and `working`, so `sendTask` rechecks a `done` terminal and sends without it. `prune` drops records nobody needs after a read of Changes. Path lists in shared state go through `ui/shared-paths.js`, because the host refuses arrays over 10,000 items. `ui/showing.js` tells whether this tab is in front and whether Gitstave has the keyboard; a conflict found by a refresh takes neither from another pane.

**Theme.** Views take colors from the palette `t` in `ui/theme.js`, not from Herdr's `theme()`. Both built-in palettes must have the same keys, so a new color goes into both.

## Constraints that are easy to break

- **Never call `cx.notify()` or `cx.spawn()` inside a render or virtual-list builder.** The host refuses it, and it once wedged pagination. Set a flag and let a timer act on it (`requestMore` / `pumpMore`). The UI stub host throws on violations.
- **Attach row handlers to the virtual list.** Herdr's row builders reject event registration. Use `on_item_click` or `on_item_secondary_click` with a stable row key. Any list that grows with refs, worktrees or commits needs a virtual list, and work over all of them belongs outside render.
- **Keep work inside render short.** The host interrupts long scripts, and an interrupted render retries forever. Diff decoration is sliced for this reason (`DECO_SLICE`, `pumpDeco`).
- **Dialogs paint last in `render`**, or the body covers them while they still block input. A new one also needs a branch in `keyDown` before the view's shortcuts, and must take the focus when it opens.
- **Coordinates:** event positions and `on_size_change` sizes are window pixels; divide by `settings().zoom` before comparing with layout values.
- **Reads must not write under `.git`:** pass the `READ` flags, or the folder watch wakes for Gitstave's own reads. Pass file paths as literal pathspecs after `--`.
- **Files are sandboxed.** The only write grant is `.patches` in the installed mod (`gpui-shell.json`), located through `appHome()` because `import.meta.url` is undefined. `exec` takes no stdin, so patches go through files there. Changing the grant means changing `PATCH_DIR` and `gpui-shell.json` together.
- **Runtime:** no Node APIs or `setTimeout` (use `cx.timer`), and no host calls at module scope. Use `exec` from `herdr`.
- **Platforms:** Windows and macOS, branching on `window()?.platform`. Normalize paths before comparing: Windows sends backslashes, mixed case and `\\?\` prefixes.
- **`ui/syntax.js` and `ui/file-icons.js` are Gitstave's own copies.** Their comments about staying identical to other mods are outdated; edit them freely and don't sync other mods.

## Test harness

- `hooks.mjs` maps `herdr` to a host that runs real programs. `ui-hooks.mjs` stubs `herdr` and the gpui modules, and swaps `history.js`, `changes.js` and `search.js` for fakes, but only when `ui/app.js` imports them. A new export that `ui/app.js` uses also needs a fake in `test/stubs/ui/fake-history.mjs` or `fake-changes.mjs`, and a new builder method or component may need one in `builder.mjs`.
- `stashes.js`, `outside.js` and `git.js` stay real in the UI suites. A UI test that reaches them must set `bench.exec`; the stub rejects otherwise.
- `changes.test.mjs`, `changes-token.test.mjs`, `actions.test.mjs` and `stashes.test.mjs` copy the module under test beside a small stub `git.js`. A new import in `changes.js` or `stashes.js` has to be added to those harnesses.
