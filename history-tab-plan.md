# History tab plan

Written 2026-12-06 against `dccfeb8`. Sizes are relative: S is one sitting, M a few, L is a feature of its own.

History gets a second header row with four sections: **Branches** (local branches), **Remotes** (remote-tracking branches), **Stashes** (moved out of the main header) and **Commits** (today's graph). The active branch's label in the graph gets a check icon. Double-clicking a remote branch, in the graph or in Remotes, opens a checkout dialog that asks what to do with local changes: **Don't change**, **Stash and reapply** or **Discard**. Pull and Push show how many commits they would bring in or send, as of the last fetch.

| # | Phase | Size | Depends on |
|---|---|---|---|
| 1 | [Check icon on the active branch](#phase-1-check-icon-on-the-active-branch) | S | |
| 2 | [Pull and Push counts](#phase-2-pull-and-push-counts) | S | |
| 3 | [History subheader, Stashes moves](#phase-3-history-subheader-stashes-moves) | M | |
| 4 | [Branches and Remotes sections](#phase-4-branches-and-remotes-sections) | M | 3 |
| 5 | [Switching with local changes (Git layer)](#phase-5-switching-with-local-changes-git-layer) | M | the [spikes](#spikes) |
| 6 | [Checkout dialog and its entry points](#phase-6-checkout-dialog-and-its-entry-points) | M | 4, 5 |
| 7 | [Docs](#phase-7-docs) | S | all |
| 8 | [Graph width per row](#phase-8-graph-width-per-row) | S | |
| 9 | [Reflog moves into the subheader](#phase-9-reflog-moves-into-the-subheader) | S | 3, 4 |
| 10 | [Every checkout uses the dialog](#phase-10-every-checkout-uses-the-dialog) | S | 6 |
| 11 | [Commit checkout through the dialog, double-click any row](#phase-11-commit-checkout-through-the-dialog-double-click-any-row) | M | 10 |

1, 2 and 3 are independent. 5 is Git-only and can be built beside 3 and 4. Every phase ends with the "Finishing a change" steps in `AGENTS.md`.

---

## Decisions to confirm

Confirmed 2026-12-06: every proposal as written, except decision 5, where Discard also deletes untracked files. The phases below follow the confirmed decisions.

1. **Section order and default.** The order you gave: Branches, Remotes, Stashes, Commits. Commits is the default, and the History tab returns to the last section used. (Alternative: Commits first, since it is the default.)
2. **The branch badge popup stays.** It also covers tags, remote configuration and a search across everything. The sections become the place to browse branches and act on them. The popup can be retired later.
3. **Graph double-click works per row, not per label.** Herdr's virtual list reports only the row key, row builders cannot register handlers, and there is no text measurement to tell which label was under the pointer. Proposal: a double-clicked row that carries one remote-tracking label opens the dialog for it. A row with several shows a picker at the top of the dialog. A row with none behaves as today.
4. **The same dialog for local branches.** A double-click in Branches opens it titled "Checkout `<name>`", without the name field.
5. **Discard throws away every local change**: staged and unstaged changes to tracked files, and untracked files, like `git clean -fd`. Ignored files stay (Git overwrites an ignored file in the way, as a plain checkout does today). Only the untracked paths in the reviewed Changes list are deleted, never files that appeared after the review. Discard cannot be undone, and the dialog says so.
6. **Stash and reapply includes untracked files** and restores the staged state where Git can (`stash apply --index`). If the reapply conflicts, the stash is kept and Changes opens on the conflicts.
7. **Default choice.** Don't change. The last choice is remembered per repository, except Discard, which is never remembered.
8. **Remotes lists every remote**, grouped, origin first. A repository with one remote shows a plain origin list.
9. **Counts.** Pull shows `behind` and Push shows `ahead`, against the upstream as last fetched. Publish shows no count. The ahead and behind arrows on the branch badge stay.
10. **The row menu's "Checkout branch" on a remote label** opens the new dialog instead of switching at once.
11. **Keyboard.** Ctrl+1 opens History at its last section, Ctrl+3 opens History > Stashes, and Ctrl+2 and Ctrl+4 are unchanged.

---

## Phase 1: check icon on the active branch

**UI.** `chip()` in `ui/chrome.js` gets a `suffix` option, a glyph drawn after the text with `flex_none()`, so a long name truncates before the icon does.

`refsCell` in `ui/history-view.js` adds `suffix: "check"` to:

- a `branch` ref with `head: true`;
- in a repository with linked worktrees, the `worktree` ref whose path is the displayed root and which has a branch. That label replaces the branch label there (`refOrder`).

A detached `HEAD` label gets none, since no branch is active. `refOrder` already puts the head first, so the label survives the narrow `max` of 1 or 2. The graph, the search results and the held frame all draw through `refsCell` and get the icon with no further change.

**Tests.** `ui-history.test.js`: the head branch label carries the check and other labels do not. The current worktree label carries it and a sibling's does not. A detached HEAD has none. `runtime-render.test.mjs`: a row with the suffix in both palettes, at the narrow widths.

---

## Phase 2: Pull and Push counts

**Data.** Nothing new to read. `readChanges` already parses `status --branch --ahead-behind` into `upstream`, `upstreamKnown`, `ahead` and `behind`. A Gitstave fetch ends in `refreshAll`. A fetch from a terminal moves `refs/remotes`, and the watch's `refs` handler queues a Changes read. Either way the counts follow every fetch.

**UI.**

- `actionButton` gets a `count` option, drawn as the pill `tab()` uses.
- `remoteButtons()` passes `behind` to Pull and `ahead` to Push, when `changes.branch === repo.branch`, `upstreamKnown` is true and the count is above zero.
- Push labeled Publish shows no count. A Push count is shown only when `publishShown()` is false, which is when Push sends to the same-named upstream, so `ahead` is exactly what it would send. Force push shows no count.
- Narrow layout: the "Remote" toggle shows the Pull count, so incoming commits are visible while the row is closed.

**Tests.** `ui-remote.test.js`: counts drawn from the fake status; zero hides the pill; counts of another branch, or an unknown upstream, are not drawn; Publish has none; after a fetch the refreshed status updates the pill. `remote.test.js`: a clone whose origin moved 5 commits reports `behind: 5` after `fetchRemote`, if no existing test covers it.

---

## Phase 3: History subheader, Stashes moves

**Sections are views.** `this.view` keeps one value per screen: `history` (Commits), `branches`, `remotes`, `stashes`, plus `changes` and `reflog`. The main header's History tab is active for any of the four History sections. This keeps every existing `this.view === "history"` and `=== "stashes"` check (refresh, watch, poll, keyboard, held graph, search, dialogs) meaning what it means today.

- `setView` accepts `branches` and `remotes`, and remembers `this.historySection` when the view is one of the four.
- The History tab calls `setView(this.historySection)`.
- The Stashes tab leaves both header layouts (`header()`, wide and narrow).
- `readTab` and `enterTab` learn the two new views (phase 4 reads them; until then they draw a placeholder).

**Layout.** The subheader is drawn in `body()`, above the section's content and outside `gch-area`. That keeps `HISTORY_CHROME_H`, `positionRowMenu`, the search panels' offsets and the detail divider math unchanged. The held frame (`renderHistory(heldView(this))`) gets the same wrapper, so a switch does not drop the row.

- One row, 30 px, border below: four segments in the style of `scopeToggle`.
- Branches and Remotes show their counts once loaded. Stashes shows its count, as the tab does today. Commits shows none, since the toolbar below already counts commits.
- Narrow: the same row, compact segments. It sits under the tab row.

**Keyboard.** `keyDown`: Ctrl+1 goes to `historySection`, Ctrl+3 to `stashes`. Ctrl+2 and Ctrl+4 are unchanged.

**Tests.** New `test/ui-sections.test.js` (UI hooks): the header has History, Changes and Reflog only; the subheader draws the four segments with the stash count; switching sections; the History tab returns to the last section; Ctrl+1 and Ctrl+3; the held frame keeps the subheader; the row menu opens where it did (the existing History tests stay green). `runtime-render.test.mjs`: the subheader in both palettes, wide and narrow.

---

## Phase 4: Branches and Remotes sections

**Reads.** `readBranches` (`branches.js`), one parallel round of five processes. Extend its `for-each-ref` format with `%(committerdate:unix)` and `%(contents:subject)`, and parse `%(upstream:track,nobracket)` into numeric `ahead` and `behind` and a `gone` flag. Keep `track` for the popup. Update the List shape in the header comment.

**State.** A new `ui/ref-sections.js` (`RefSections`) owns what both sections show: the list, `loading`, `error`, `stale`, the read sequence, the filter text and the selected key per section. The popup's own list stays separate, because the popup clears it on close.

- Loads on entering either section. While one shows, a `refs` or `config` watch event queues a reload (one read in flight, one queued, paced like History). Otherwise it marks the list stale, and entering reads it.
- Every read captures `gen` and root and drops its result if they moved.
- Nothing goes blank: the old list stays drawn until the next one is swapped in. A failed read adds its error above the old rows.
- Not persisted, like stashes.

**Writes.** The selected row shows the action bar the popup already has. Export `actionsFor` from `ui/branches-view.js`, and refactor `Branches.openAsk`, `act` and `checkout` to take the row and its list as arguments instead of reading `this.selected` and `this.list`. All writes keep going through `Branches.run`, so locking, review capture and result handling stay in one place.

**Branches view** (`ui/ref-sections-view.js`): a filter field, then a virtual list. Row: a check glyph for the current branch (as in phase 1), name, upstream, ahead and behind, the folder of a worktree holding it, subject and relative date. Key `local:<name>`.

**Remotes view**: one header row per remote with its name, URL and a Fetch button, then that remote's branches. Row: branch name, short SHA, subject, date, and "tracked by `<local>`" where a local branch's upstream is this ref. Remote `HEAD` aliases are skipped, as `readBranches` already does. Actions: the popup's remote set (Checkout, New branch, Rebase onto, Delete on remote).

**Input.** Row clicks use the list's `on_item_click`. The press (`click_count`, modifiers) is recorded by the container's `on_mouse_down`, as `changePress` is in Changes. A second press on the same key in the same generation is a double-click: until phase 6 it runs today's checkout. Up and Down move the selection, Enter checks out, `/` focuses the filter. The rows are filtered and cached per list and query outside render.

**Tests.** `branches.test.mjs`: the new fields (ahead and behind numbers, `gone`, subject, date). `ui-sections.test.js`: no read before a section is entered; the old rows stay through a refresh; a watch event reloads while shown and only marks stale while hidden; the filter; selecting shows the action bar; actions go through `Branches.run`; a click from an older list is dropped. `runtime-render.test.mjs`: both views with 5,000 refs, in both palettes.

---

## Phase 5: switching with local changes (Git layer)

`writeSwitch` (`branches.js`) gets `plan.local`: `"keep"` (the default, today's switch), `"stash"` (stash, switch, reapply) or `"discard"`. The popup's existing `plan.stash` (stash and switch, no reapply) stays as it is.

All three keep today's checks: the reviewed HEAD and branch, the target ref at `targetSha`, no running operation. Stash and Discard also need `plan.review` to match the fresh state (keys and `staleReason`, as the stash path checks now), and refuse with conflicts, an unborn HEAD or submodule entries.

**Keep.** Unchanged. Git carries edits that do not collide and refuses the rest, which stays the `blocked` code.

**Stash and reapply**, one queued write:

1. `stashProblem(repo, before.entries, true)`, which includes `hiddenEditProblem` for a whole-worktree stash.
2. Read `refs/stash`, run `stash push -u -m "Gitstave: checkout <name>"`, read it again. An unchanged ref means nothing was saved, so there is nothing to reapply.
3. Recheck the state and the target, as the current stash path does after its push, then switch.
4. If the switch fails, the stash stays and the message says so ("Local changes are in the stash", as today).
5. Reapply: `applyProblem(repo, oid)`, then `stash apply --index <oid>`. If Git refuses the index part, plain `stash apply <oid>` (see spike 3). This runs inside the switch's queue entry, so factor an unqueued apply out of `applyStash` in `stashes.js`: calling `applyStash` itself would wait on the queue the switch holds and deadlock.
6. Clean apply: re-read the stack and drop the entry only if its OID is still `oid`, with the check `dropStash` makes, unqueued.
7. Conflict: the stash is kept. Result code `conflict` with `stash: { oid, name }`, so the controller sets `stashConflict` and opens Changes. The operation bar already names a kept stash.
8. A host rejection at any step is `unknown`. The message names the step and says the stash is kept.

**Discard:**

1. `plan.review` is required and must be fresh: changes nobody reviewed are never discarded.
2. `hiddenEditProblem(repo, "Discarding")`.
3. Recheck the state and the target right before the first destructive command.
4. Delete the untracked paths of the reviewed Changes list: `clean -f -d -- <paths>` through `gitWithPaths` with literal pathspecs. Never `-x` (ignored files stay) and never `-ff` (nested repositories stay). An untracked folder that status reports as one entry is removed as a whole, which is what the review showed.
5. `switch --discard-changes --no-guess -- <name>`, or `switch --discard-changes --track -c <name> -- <start>` (spike 2).
6. If Git still refuses the switch (an untracked file that appeared after the review, or a nested repository, is in the way; spike 1), the result is `blocked` with Git's message, nothing else changed, and the message says the reviewed untracked files were already deleted when step 4 removed any.
7. A host rejection: the fresh state decides between `ok` and `unknown`, as today.

Neither mode records an Undo entry (a switch records none today).

Update the header comment of `branches.js`: plan fields, codes and the stash result field.

**Tests** (`branches.test.mjs`, real Git), each for a local switch and a tracking switch:

- Keep: non-colliding edits come along; colliding edits report `blocked` with nothing changed.
- Stash: a clean reapply restores staged, unstaged and untracked changes and drops the stash; a clean tree creates no stash; a conflicting reapply keeps the stash and reports `conflict` with its OID; a failed switch keeps the stash; a stash pushed by someone else between the steps is never dropped.
- Discard: tracked changes and the reviewed untracked files are gone, ignored files stay; an untracked file created after the review survives (and is reported as `blocked` when it is in the way); a nested repository stays; an assume-unchanged edit is refused; a stale review is refused; a moved target is refused with nothing deleted.

If `stashes.js` gains an import, add it to the `stashes.test.mjs` harness, which copies the module beside a stub `git.js`.

---

## Phase 6: checkout dialog and its entry points

**Dialog.** A new ask kind, `checkout`, in `ui/branches.js`, drawn by `renderBranchAsk`, which already paints last and has its `keyDown` branch.

- Title: "Track `origin/<branch>`" for a remote branch, "Checkout `<name>`" for a local one.
- Remote branch: a local-name field prefilled with the branch part. If a local branch already tracks the ref, the field is replaced by "Switches to `<local>`, which tracks it". If a local of that name tracks something else, the dialog says so and asks for another name.
- A branch held by another worktree turns into the existing "Open that worktree" ask.
- Several remote labels from one graph row (decision 3): a picker above the rest.
- **Local changes**: `RadioGroup` with three `Radio`s, dots drawn by Gitstave (both components are unstyled). Don't change, Stash and reapply, Discard. With no local changes the group is shown disabled.
- Discard picked: a warning in `t.ansi1` with the counts from Changes ("3 staged, 5 unstaged and 2 untracked files are discarded. This cannot be undone."). The button turns to "Discard and checkout" in the danger style.
- Confirm button: "Checkout", "Stash and checkout" or "Discard and checkout".
- Captured at open: HEAD, branch, the Changes review when it matches them, and the row's SHA. The write carries these.
- `blocked` under Don't change keeps the dialog open: "Local changes would be overwritten. Choose Stash and reapply or Discard."
- `conflict` closes it, opens Changes and applies the conflict result with the kept stash.
- Opens through `dismissAsks`, so it ends with the generation, and takes the focus (the name field when shown, otherwise the handle).
- The choice is remembered per common Git directory in localStorage, as `pullPreference` does, except Discard (decision 7).

**Entry points.**

1. **Remotes**: double-click a row, Enter, or the action bar's Checkout.
2. **Branches**: the same for a local row (decision 4). The current branch has nothing to check out.
3. **Commits graph**: `commitList`'s container `on_mouse_down` already records the modifiers. It also records the press. `commitRowClicked` treats a second press on the same hash in the same generation, without Ctrl, as a double-click. The commit's labels give remote names only, so the dialog resolves them through `readBranches`, the way `historyCheckout` does with `request.source`: it finds the remote branch by name and requires its SHA to equal the row's commit, or reports that it moved. Labels whose tracking branch is the one checked out here are left out. With nothing left, the double-click only selects. In one-pane layouts the first click opens the detail pane, so hold it for the double-click interval there, as Changes does with `CHANGE_CLICK_DELAY`.
4. **Row menu**: "Checkout branch" on a remote label opens the dialog (decision 10).

**Tests.** `ui-sections.test.js` / `ui-branches.test.js`:

- A double-click on a graph row with one remote label opens the dialog for it; with two, it shows the picker; with none, it only selects. A single click and Ctrl+click are unchanged. A click from an older frame is dropped.
- The default choice, the remembered choice, and Discard never remembered. The plan sent carries `local`.
- `blocked` keeps the dialog with its error. `conflict` opens Changes and names the stash.
- An existing local that tracks the ref switches to it; one that does not asks for a name; a branch held by a worktree offers opening it.
- Escape cancels, and a repository switch dismisses the dialog.

`runtime-render.test.mjs`: the dialog with each choice, in both palettes. `test/stubs/ui/builder.mjs` may need `Radio` and `RadioGroup`.

---

## Phase 8: graph width per row

Added 2026-12-06 at the user's request. Today the Graph column is one width for the whole list: `graphWidth(app)` in `ui/history-view.js` clamps `laneWidth(app.history.width)` (the most lanes any loaded row used) to 56..240 px. After a busy stretch of branches is merged, every row below still leaves that much room. Instead, each row's description starts right after the lanes that row itself draws, as `git log --graph` does.

- **Row width.** A row's lane count is one more than the highest lane among its dot (`row.lane`) and its segments (`from` and `to`, including lines only passing through), capped at `LANE_CAP`. Its cell is `laneWidth(count)` clamped to at least `laneWidth(1)` and at most today's 240 px. Lines are never cut: each row draws all its own segments, and segments are per row (y 0..1), so neighbours of different widths still join.
- Compute the count once per row object (a `WeakMap` in `ui/lanes.js`, or while `graphCell` already walks the segments); no pass over all rows in render.
- A row whose lanes do not fit the 240 px cap shows the existing edge mark (`gch-lanes-more`), as a row beyond `LANE_CAP` does, instead of clipping silently.
- **Header.** The column header keeps a short "Graph" label with "Description" after it; it no longer lines up with every row. Nothing else uses the graph width for pointer math (check `positionRowMenu` and the hit tests anyway).
- `app.history.width` stays in the data (the cache and the reader keep it); only the view stops sizing rows by it. The held frame and every other caller of `graphCell` get the same per-row width.

**Tests.** `ui-history.test.js`: a linear row below a merged stretch gets the one-lane width; a row with lines passing through is as wide as they are; a merge row includes its incoming lanes; the 240 px cap and its edge mark. `runtime-render.test.mjs`: a list mixing wide and narrow rows, in both palettes, wide and narrow layouts.

---

## Phase 9: Reflog moves into the subheader

Added 2026-12-06 at the user's request. Reflog leaves the main header, which keeps only History and Changes. The subheader order becomes **Branches, Remotes, Stashes, Commits, Reflog**.

- `reflog` joins `HISTORY_SECTIONS` / `isHistorySection` in `ui/history-sections.js`, so the History tab is active for it, `setView("reflog")` stores it in `historySection`, and the History tab returns to it.
- Every existing `this.view === "reflog"` check keeps its meaning (Reflog reads still run only when it is opened or refreshed, as Undo expects). The Reflog body is wrapped by `withSubheader` like the other sections, held frame and "Opening..." screen included.
- The Reflog segment shows no count, like Commits.
- Keyboard: Ctrl+4 (and any other shortcut or host command that opened the Reflog tab) opens History > Reflog. Ctrl+1 still opens the last section, Ctrl+2 Changes, Ctrl+3 History > Stashes.
- Both header layouts (wide and narrow) drop the Reflog tab. Anything positioned against the header tabs (menus, popups) still lines up.

**Tests.** `ui-sections.test.js`: the header has History and Changes only; the subheader draws five segments in order; Ctrl+4 opens Reflog in the subheader; the History tab returns to Reflog when it was last; Reflog still reads only when entered. Update tests that clicked the old Reflog tab. `runtime-render.test.mjs`: the subheader with Reflog selected, wide and narrow, both palettes.

---

## Phase 10: every checkout uses the dialog

Added 2026-12-06 at the user's request, after Phase 6's review.

- **Branches popup.** Its Checkout (button, Enter, double-click, for local and remote rows) opens the checkout dialog instead of switching at once. The popup's old path (switch, then on `blocked` a "Stash and switch" ask with no reapply and no Discard) goes away. The dialog paints above the popup; when the checkout succeeds the popup closes as it does today.
- **Row menu.** "Checkout branch" on a local label opens the dialog too, as it already does on a remote label. It is left out of the menu for a remote label that the current branch already tracks (today it silently does nothing), and for the current branch's own label.
- **Dead code.** If no caller of `plan.stash` in `writeSwitch` (stash and switch without reapply) remains, remove it with its tests and keep the `branches.js` header comment in step. Remove the old popup ask and its view code.
- **Discard counts.** Count distinct files, not rows: "4 changed files (2 staged) and 2 untracked files are discarded. This cannot be undone." A file with both staged and unstaged changes counts once, and as staged. Singular and plural forms; parts with zero are left out.

**Tests.** `ui-branches.test.js` / `ui-checkout.test.js`: the popup's Checkout opens the dialog for a local and a remote row and the popup closes on success; the row menu opens the dialog on a local label and leaves the item out for a tracked remote label; the counts with a file staged and unstaged at once. Update tests of the removed "Stash and switch" path. `runtime-render.test.mjs`: the dialog over the popup, both palettes.

---

## Phase 11: commit checkout through the dialog, double-click any row

Added 2026-12-06 at the user's request, after the final review of phases 1 to 10.

**Git layer.** `writeSwitch` gains `mode: "detach"`: `{ mode: "detach", targetSha, head, branch, review?, local }`, where `targetSha` is a full commit id that must name a commit. It checks out that exact commit in detached HEAD mode, with the same `local` choices as a branch switch: "keep" (`switch --detach <sha>`), "stash" (stash, switch, reapply, as for a branch; stash message "Gitstave: checkout <short>") and "discard" (`switch --discard-changes --detach <sha>` after deleting the reviewed untracked files). Same queue, rechecks, result codes and `stash` field as the other modes; post-checkout hooks get the host's maximum timeout; no Undo entry (a commit checkout records none today). Keep the `branches.js` header comment in step. If the commit-action "checkout" in `changes.js` (`checkout --detach`) and its ask in `ui/app.js` have no caller left, remove them with their tests (and the `changes.test.mjs` / `actions.test.mjs` harness lines if an import goes).

**Dialog.** The checkout dialog accepts a commit item: `{ key: "commit:<sha>", group: "commit", row: { sha, short, subject } }`. Picked, it shows "Checkout <short> (detached HEAD)", the subject, and the existing explanation (HEAD moves off the current branch, which keeps its commits); the local-changes radio group and Discard warning work as for branches; confirm sends `mode: "detach"`.

**Row menu.** "Checkout commit..." opens the dialog with the commit item only, as before for any commit (it stays disabled with several marks).

**Graph double-click** (decisions confirmed by the user):
- Every graph row is double-clickable, not only rows with remote labels. The dialog's picker lists the row's branch labels, local first, then remote, then "Commit <short> (detached HEAD)" last, and starts on the first entry. A row with no branch labels opens the dialog on the commit directly.
- Left out of the picker: the current branch; a remote label the current branch tracks; a label whose branch moved off the commit (resolved through a fresh `readBranches`, as today); and the commit itself when HEAD already points to it. With nothing left, the double-click only selects. A local branch held by another worktree, when picked, offers "Open that worktree" as everywhere else.
- In one-pane layouts every row's first click waits `CHANGE_CLICK_DELAY` before opening the details, like Changes, so the double-click can land.
- Ctrl+click, the `__more` row, the search results list and bare repositories are unchanged (no double-click checkout).

**Docs.** `README.md` ("Checking out a branch", graph double-click), `AGENTS.md` (checkout dialog, `writeSwitch` modes), `test/README.md`.

**Tests.** `branches.test.mjs` (real Git): detach with keep (non-colliding edits come along, colliding ones are `blocked`), stash (clean reapply drops the stash, a conflict keeps it), discard (tracked and reviewed untracked changes gone); a non-commit or abbreviated `targetSha` is `invalid`. `ui-checkout.test.js`: the row menu opens the dialog on the commit item and confirm sends `mode: "detach"`; a double-click on a plain row opens the commit dialog; on a labeled row the picker order is local, remote, commit and it starts on the first; the HEAD row leaves the commit out and only selects when nothing is left; one-pane layouts hold every first click; Ctrl+click unchanged. `runtime-render.test.mjs`: the dialog on a commit item, and the picker with branches plus a commit, both palettes.

---

## Phase 7: docs

- `README.md`: a section on History's sections and the checkout dialog; the per-row graph width; the Pull and Push counts under "Commits, hooks and remote actions"; the check icon; the Keyboard paragraph (Ctrl+3, Ctrl+4); Reflog in the subheader; the Stashes mentions ("Fetch, History, Stashes and the worktree picker remain available").
- `AGENTS.md`: the architecture notes for the sections (`ui/ref-sections.js`), the `readBranches` shape, the Branches popup paragraph, and the new test file in the UI suite command.
- `test/README.md`: `ui-sections.test.js` and the new cases.

---

## Spikes

Run 2026-12-06 with Git 2.42.0.windows.2.

1. `git switch --discard-changes` refuses (exit 128, nothing changed, no branch created by `-c`) when an untracked file is where the target has a file ("Untracked working tree file 'x' would be overwritten by merge."), a file where it has a folder, or a folder with untracked files where it has a file ("Updating 'd' would lose untracked files in it"). An ignored file in the way is overwritten silently, by `--discard-changes` and by a plain switch alike. A file that is only staged (new in the index) is overwritten by `--discard-changes`.
2. `git switch --discard-changes --track -c <new> -- <remote-ref>` is accepted and sets the upstream.
3. A `git stash apply --index` that fails with "conflicts in index. Try without --index." exits 1 and leaves the index, the worktree and the untracked files of a `-u` stash untouched, so a plain apply can follow.
4. `git stash push -u` with nothing to save prints "No local changes to save", exits 0 and creates no `refs/stash`.

---

## Constraints to keep in mind

- No `cx.notify()` or `cx.spawn()` in render or in list builders. Double-clicks are detected in the container's `on_mouse_down` plus `on_item_click`, never in row handlers.
- The new lists are virtual lists with stable keys, and filtering happens outside render.
- Dialogs paint last, need a `keyDown` branch, and take the focus.
- Reads pass `READ`. Path lists go through `gitWithPaths` with literal pathspecs.
- New colors go into both palettes.
- A new export `ui/app.js` uses from `history.js` or `changes.js` needs a fake in `test/stubs/ui/`.
