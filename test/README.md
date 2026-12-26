# History fixtures

The checks drive the real Git CLI through disposable repositories and map the
mod's `herdr` import to a small host that runs `git` with `execFile`.

From the repository root:

```sh
node --import ./test/stubs/hooks.mjs --test test/changes.test.mjs test/changes-token.test.mjs test/details.test.js test/history.test.js test/history-reads.test.js test/opening.test.js test/worktrees.test.js test/compare.test.js test/commit-actions.test.js test/actions.test.mjs test/stashes.test.mjs test/watch.test.mjs test/search.test.mjs test/commit-extras.test.js test/operations.test.js test/conflicts.test.mjs test/unreviewed.test.mjs test/remote.test.js test/branches.test.mjs test/undo.test.mjs test/hostile-config.test.mjs test/reftable.test.mjs test/images.test.mjs
node --import ./test/stubs/ui-hooks.mjs --test test/ui-pagination.test.js test/ui-history.test.js test/ui-file-actions.test.js test/ui-diff-render.test.js test/ui-recovery.test.js test/ui-refresh.test.js test/ui-cache.test.js test/ui-held.test.js test/ui-search.test.js test/ui-operations.test.js test/ui-commit.test.js test/ui-conflicts.test.js test/ui-remote.test.js test/ui-branches.test.js test/ui-agent-job.test.js test/ui-undo.test.js test/ui-sections.test.js test/ui-checkout.test.js test/ui-images.test.js
node --test test/diff-rows.test.mjs test/cache.test.mjs test/conflict-blocks.test.mjs test/merge-model.test.mjs test/image-info.test.mjs
node --test test/runtime-render.test.mjs
```

- `changes.test.mjs`: status grouping and review tokens, staged/unstaged
  previews, whole-file writes and their staleness guards, and the line-level
  writes behind the diff's floating buttons: the patch builder's mapping
  (unpicked rows to context on the target side, dropped on the other), a
  hunk staged without the rest of the file, a single added row staged
  independently of its removed pair, a discard reverting only the picked
  lines, an unstage taking one hunk out of the index, and refusals when the
  displayed diff no longer matches or nothing is picked.

- `changes-token.test.mjs`: the staged token and the operation probes, in real
  repositories. Every step of each scenario (staged add, modify, delete, rename,
  copy, mode and type change, intent-to-add, submodules, every unmerged code,
  unborn branch, linked worktree, unusual paths) compares the new token with the
  old `diff --cached --raw` one: new must change whenever old does, and may
  change alone only where noted. Also the process counts, a token-less review
  refused as stale, each operation detected and cleared in the main and a linked
  worktree, the detection precedence (rebase before merge, so a `rebase
  --rebase-merges` stop inside a replayed merge names the rebase, with a real
  repro of both state files), and a cherry-pick or revert sequence whose
  conflicted step was committed by hand - only `sequencer/todo` answers then,
  and its first command names the operation, an unreadable one still blocking
  commits as "a cherry-pick or revert".
- `actions.test.mjs` and `stashes.test.mjs` exercise Changes actions and stash
  operations in disposable Git repositories. The Changes checks include
  Amend, Skip hooks, Sign off, and Commit all's reviewed paths, queue, and
  staged files after hook failure. They also cover staged changes carried to a
  new branch, hook failure there, fixup, and Undo recording. Regression cases
  cover obstructed Discard paths, both names of a reviewed intent-to-add
  rename, a changed rename source, reference-transaction hooks on stashes, and
  ignored files in the way of a stash save or apply.
- `unreviewed.test.mjs` checks that no write removes or overwrites a file nobody
  reviewed: ignored files in the way of a stash save or apply, nested
  repositories, hidden edits of assume-unchanged files under a stash or hard
  reset, files a configured autostash would delete under a merge, names that differ only in case, names MSYS would rewrite, folders that
  cannot be listed, paths that became folders, and selections of 1,200 paths.
  The case tests skip on a case-sensitive filesystem.
- `operations.test.js` drives Continue, Skip and Abort with a failing inherited
  editor across merge, both rebase backends, cherry-pick, revert and am. It also
  covers later rebase conflicts, aborting during a replayed merge, empty picks
  and mail patches, edit stops, staged and unstaged conflict markers, binary
  resolutions, commits and merges during bisect, squash conflicts and stale
  operation refusals, queued writes, and fresh-state outcomes after the host
  cuts off a real hook.
- `ui-operations.test.js` drives the real controller and Git layer on the
  stub UI host with disposable repositories. It covers the bar and progress,
  disabled Continue, confirmation dialogs, empty results and Skip, stale
  refusal, edit wording, independent bisect and merge controls, and stash
  attribution for conflicts without an operation. The abort dialog's card is
  only as tall as what it holds, and no view in `ui/` caps an
  `overflow_y_scrollbar` area, which fills its max height whatever it holds.
- `remote.test.js` uses local bare remotes to verify publish and tracking,
  remote choice and stale branches, configured push targets, force-push
  review and broken leases, staging during a pre-push hook, and conflicts
  after a divergent pull. Commit & push checks the exact OID, separate commit
  and push hooks, retry, publish and tracking, mismatched upstreams and push
  configuration, and HEAD or branch moves before or after the commit.
  It also exercises same-tip commit and amend refusal, a checkout immediately
  before Publish, submodule checks, locale-stable push output, and resolution
  of an uncertain push when a later fetch verifies its destination.
- `ui-remote.test.js` drives the header and dialogs through the real Git layer.
  It covers Publish and explicit destination names, the commit counts on Pull
  and Push (none for Publish, another branch or an unknown upstream) and their
  refresh after a fetch, narrow-menu Fetch and counts, rejected pushes and
  force-push review, Pull cancellation and remembered choice, conflicts, and
  visible progress and timeout warnings.
- `branches.test.mjs` uses disposable checkouts and bare remotes for branch,
  tag and remote actions, including stale refs and destinations, checkout
  hooks, worktree holds, and signed tags verified with OpenSSH. It covers
  switches that keep (a blocked one stashes nothing), stash and reapply, or
  discard local changes, for local and tracking checkouts and for a detached
  checkout of a commit (`mode: "detach"`, which refuses an abbreviated id or
  one that names no commit, names the commit by Git's short id, and passes
  the hook timeout), and the list's ahead and behind counts, `gone`
  upstreams, tip subjects (a two-line first paragraph, separators, an empty
  message) and dates.
- `ui-branches.test.js` drives the branch badge, search, History entry points,
  the popup's Checkout (button, Enter and double-click open the checkout
  dialog over the popup, Escape closes the dialog before the popup, and a
  checkout closes both), deletion confirmations, and the conflict lock through real Git.
  It verifies the Changes write lock during checkout and the popup's status text.
  It also holds reads of the popup, the Stashes section and the push destination to
  check that their old content stays, and that every dialog ends with a switch.
  The checkout dialog's real outcomes: a blocked switch under Don't change
  keeps the dialog with its error, and a conflicting Stash and reapply opens
  Changes and names the kept stash.
- `ui-checkout.test.js` covers the checkout dialog through a stand-in for
  `readBranches`: a graph double-click offers a row's labels, local first,
  then remote, then the commit, starting on the first; a row without labels,
  or whose labels are tracked by the current branch or moved, opens on the
  commit; the HEAD row leaves the commit out and only selects with nothing
  left; single and Ctrl clicks are unchanged, a click from an older frame is
  dropped, and narrow layouts select on the first click at once. The
  dialog card is a plain scroll area with its own bar, never an
  `overflow_y_scrollbar` area that fills its max height. The row menu's
  Checkout commit opens the dialog on the commit and confirm sends
  `mode: "detach"`; on HEAD's commit it still detaches from a branch, and
  is disabled, with a message if HEAD got there meanwhile, when HEAD is
  already detached there. The row menu's Checkout
  branch on a remote and a local label (left out for the current branch and
  the remote branch it tracks), the Discard counts in distinct files (a file
  staged and unstaged counts once, as staged; singular and plural), Remotes' double-click (never for a branch tracked
  here), the default, remembered and never-remembered Discard choices, the
  Discard warning and button, the counts and review taken when the dialog
  opens (a later Changes refresh changes neither, and without a matching
  review the group is disabled), Up and Down stopping at the ends, the
  disabled group without local changes, the
  `local` field of the plan, a tracking local, a taken name, a held branch,
  Escape and a repository switch.
- `ui-held.test.js` draws every frame of a worktree, space or scope switch with delayed reads: the old graph stays until the new one has loaded, with its selection, drawer and scroll position. Also the eviction and sweep of saved graphs.
- `ui-sections.test.js` covers the History subheader: the main header keeps History and Changes only, the subheader draws Branches, Remotes, Stashes (with its count), Commits and Reflog wide and narrow, the sections switch, the History tab and `Ctrl+1` return to the last section (Reflog included), `Ctrl+3` opens Stashes, `Ctrl+4` opens Reflog in the subheader, Reflog reads only when entered, and the held graph and a repository switch keep the subheader, the switch reading the stash stack again when Stashes shows. For Branches and Remotes (through a stand-in for `readBranches`): nothing is read before a section is entered, the segment counts, origin first and the "tracked by" label, the old rows staying through a refresh and under a failed one, a refs event reloading a shown section and only marking a hidden one stale, a read from an older generation dropped without holding up the next one, the filter and its field's keys, the action bar's writes going through `Branches.run` with the row and its list, double-click, the arrows and Enter opening the checkout dialog (never for the current branch) and Escape closing it, and clicks from an older list or a hidden section dropped.
- `ui-refresh.test.js` covers the refresh policy: event backoff, the 20 s Changes poll, tab entry, hidden windows, unhealthy and failed watches, and the rested wait before commit details.
- `ui-file-actions.test.js` covers Changes selection, filtering, file menus,
  amend, and the Stashes section.
- `ui-commit.test.js` runs the split commit menu through the real controller,
  views and disposable Git repositories. It covers the disabled main
  button, Amend prefill and upstream warning, Commit all's visible scope
  and untracked count, removable chips, mode resets, repository-local
  Sign off, and Recent messages with confirmation for draft replacement.
  It also drives Shift, focus, pointer and click reconciliation, unavailable
  push reasons, retry, branch and fixup selection, publish choice and the force
  lease dialog, message agent results and its diff
  while the terminal lives, and the Stashes write lock.
- `commit-actions.test.js`: the History row menu's writes through
  writeCommitAction(), each in its own disposable repository: branch and tag
  creation (with Git's duplicate-name error and ref-name validation), merge
  by named ref with a moved-source refusal and a stale-HEAD refusal,
  operation blocking with ref writes still allowed, the three reset modes
  over a staged and unstaged tree, cherry-pick and revert of plain commits
  and of merges by mainline, "checkout" refused as an unknown action (the
  checkout dialog owns it), a conflicted revert reporting its resolvable
  operation state, isCurrent cancellation, the rebase plan onto a diverged commit or after an ancestor (HEAD, a commit ahead of it, an unrelated root, an unchanged plan after an ancestor, a plan missing a commit, an unknown action and a first commit folded into nothing refused; reorder, fixup, squash and drop applied; a conflict reported with the rebase in progress; a range with a merge only as it is; a rebase queued behind a moved HEAD stale), same-commit branch switches, replaced worktree identities, and a linked worktree whose
  writes leave the main checkout untouched. Also commits and commit actions
  under hooks: a slow pre-commit hook is given the host's maximum timeout,
  and a command the host rejects (a hook sleeping past a lowered exec cap)
  is decided from the fresh repository - a commit, merge or checkout that
  completed reports `ok`, a commit that was not made reports `unknown` with
  the wording that Git may still be running.
- `details.test.js`: root and merge comparisons, file paging after the first
  500, literal `[bracket]` paths, rename old/new sides, binary and oversized
  previews, and multi-megabyte single-line preflight.
- `compare.test.js`: the two-commit comparison reads: compareDetails()
  against commitDetails() for a parent, ancestors several commits back,
  divergent branches with the sides flipping on order, renames and binary
  files between arbitrary snapshots, file paging, invalid or missing commit
  refusals; compareDiff() for text, renames, binary, oversized and unchanged
  files; commitAncestor() in both directions; rebaseTarget() telling an
  ancestor from a diverged commit and refusing the tip, a descendant and an
  unrelated root; and rebaseRange() replaying oldest-first with merge
  topology marked, leaving out commits the new base already holds.
- `history.test.js`: all-refs and current-branch snapshots, ref decorations,
  detached worktree-only commits across pages, page boundaries against a
  one-shot lane layout, and refs moving mid-scroll.
- `history-reads.test.js`: the cheap refresh, counting real processes: the
  `known` unchanged answer (3 processes, no log), every ref/HEAD change giving
  a full snapshot, HEAD in one process (unborn, detached, branch named like a
  tag), tips from one `for-each-ref` against the old `independentTips` pages
  (300 branches, annotated and blob tags, ancestor tips, the argument-length
  fallback), prunable detached worktrees with or without a surviving tip,
  the full-id flag with ref names spelled like ids, and `count`.
- `opening.test.js`: the Phase 4 reads against the old algorithms kept in the
  file as references: resolveRepo in one process (subfolder, linked, detached,
  submodule, separate git dir, tag-named branch, unborn, bare, inside .git,
  not a repository), changeDiff in one process for text rows and the two-step
  fallback for binary or over-1-MiB sides, commitDetails with one
  `--raw --numstat` over many shapes, commitDiff with known parents (and
  wrong ones ignored), and no patch fetched for a blob over 2 MiB.
- `worktrees.test.js`: raw `git()`, `resolveRepo()` for main/linked/detached/
  unborn checkouts, `listWorktrees()` including locked and prunable ones, and
  graph invalidation when a worktree is added, switched, locked, moved or removed.
  Its remote actions cover fetch, fast-forward pull and push through a linked
  worktree, and a push under a slow hook: the host's rejection (a hook
  sleeping past a lowered exec cap) carries the maximum timeout, is fetched
  and compared first, reports `unknown` when nothing landed, and resolves as
  complete when the ref moved behind the rejection (a slow `post-receive` on
  the remote).
- `watch.test.mjs`: the dispatch layer, plus one live check. It drives
  `WatchManager.dispatch` directly with the path spellings Windows delivers -
  verbatim drive (`//?/C:/...`) and UNC (`//?/UNC/server/share/...`) names
  folding onto plain-spelled roots and vice versa, in both directions - so
  branch and stash events still land, the root-overflow event still fires
  everything, events under unrelated roots stay silent, and POSIX and plain
  paths are untouched. It also covers the `worktrees/` filter: a sibling
  checkout's index, logs and operation files wake nothing from the main or a
  linked checkout's watches, while its HEAD (or the HEAD.lock a replace
  writes first), its gitdir, its locked and a report naming only the
  `worktrees` folder wake refs and meta; the bare entry name and the bare
  ref folders (`refs/heads` and its kin) are directory reports - Windows
  flushes directory mtimes late, so one travels with a sibling's `git add` -
  and wake nothing, since a real change always reports the file itself. The
  recorded real Windows sequences (sibling add, commit, switch and rebase;
  worktree add, lock, unlock, move, remove and prune; the main's own add; a
  linked checkout's own add and commit) are dispatched whole and one path per
  batch. One test, Windows and macOS only, runs real Git under a real
  recursive fs.watch and counts what a sibling's `git add` wakes: nothing.
- `ui-history.test.js`: the UI layer of the History improvements, on the same
  stub host and controllable backends. Phase 1: the split divider's one-press
  drag clamping at both limits and ending on the first button-less move, the
  re-clamp on pane resize with the preference kept for the room returning,
  the drawer staying under the graph when narrow or too short (it gives up
  its minimum first, then shares the room evenly, and clips its header), and
  the full-pane file preview - loading state
  included - restored by Files and Escape with the split height and the
  graph and file-list scroll handles untouched, and the commit drawer's
  header holding the name, full hash and author line, with the
  re-joined message body, capped at half the space, between it and the files. Phase 2: the row menu opened
  by the host's right-button press at the pointer's row (flipped and clamped
  near the bottom), the pagination row skipped, selection preserved, Escape
  and click-away dismissal, Merge's visibility rules, every action's dialog -
  name prompts with Git's own duplicate error surfacing, the merge source
  picker, Reset's explicit Hard confirmation, the merge mainline picker -
  the stale HEAD/worktree refusals
  before any write, a conflicted outcome closing the dialog for the conflict
  prompt, the rebase dialog's plan (rows selected by click
  and Up/Down, actions set from the bar and by P, S, F and D, Alt+Up/Down
  moving a commit, an unchanged plan after an ancestor and a squashed first
  commit refused, the written todo, HEAD moved refused, the onto mode running
  at once, a conflict closing the dialog for the conflict prompt, a merge
  range without the plan bar, an empty range), no terminal needed for the
  rebase item, and the post-action refreshes. Phase 3: Ctrl+click
  building, removing and replacing the ordered pair, a normal click returning
  to a single selection, the comparison drawer with both IDs and its way
  back to the parent-based diff, files opening in the phase-1 preview keyed
  by the ordered pair, stale compare and file reads that cannot land, the
  pair surviving pagination and ref-move refreshes but clearing on a scope
  switch, and narrow layouts drawing the selection, the pair and the
  comparison under the graph (Escape steps back to the single To). It covers worktree
  label priority, folder glyphs, dimming, active styling, paths and states in
  the drawer, and opening a worktree in Gitstave or a new Herdr space. It also
  covers dialogs owning the keyboard, menus and dialog lists over thousands of
  refs, worktrees or commits, the Drop stash wording, and `close` releasing
  everything before it waits. Each row sizes its graph cell by its own lanes:
  lines passing through and a merge's incoming lane count, a linear row below
  a merged stretch takes one lane, and a row past 240 px is capped and marked
  at the edge. A check marks the active branch's label (the head branch, or in
  a repository with linked worktrees the displayed root's worktree label),
  never a detached HEAD. The main checkout's branch stays a branch chip
  beside linked worktree labels; a detached main checkout keeps its label.
- `ui-recovery.test.js`: a read the host never finished (history, changes,
  worktrees, stashes) is freed by `recoverStuckReads` once it is older than the
  limit, with a stubbed clock; the next refresh runs, a late result or
  rejection of the old read is ignored, writes and page fetches are untouched.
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
  hit-tested by the pane's own mouse-down - a click the host synthesizes on a
  pill is de-duplicated - staging or discarding exactly its lines, the
  discard confirmation, a dragged selection aiming the buttons at its range,
  the pills clamped a row below the header, and a leaked press-on-button not
  swallowing the action. It also covers following the active space: switches
  between spaces, a file tab or other mod in focus keeping the terminal's
  repository, and a space first seen on a file tab. No Git is spawned; the
  suite runs in seconds.
- `diff-rows.test.mjs`: the diff drawers' decoration. It covers the lexer's runs
  for a file's format, the delta-style word marks on a paired removed/added
  line, an open block comment carrying across rows and resetting at a hunk,
  unknown formats and oversized diffs staying plain, and the cache reusing the
  same decoration per rows object, a call stopping at its time budget (stubbed
  clock), also inside a long paired block, and resuming to the unbounded result.
  Pure module: no stubs, no Git.
- `ui-diff-render.test.js`: the UI layer's diff rendering work. The decoration
  pump colouring the Changes, History, Stashes and file-history diffs in short
  timer turns (yielding, few redraws, stopping when done or closed, restarting
  a stuck chain), an unchanged re-read keeping the rows, hover and selection
  without a redraw while a changed file, note or kind refreshes, and
  `diffRowAt` under zoom 1, 1.1 and 1.5 with and without scroll.
- `image-info.test.mjs`: which files draw as images, the versions each diff
  pane compares (Changes rows by group and status, commits, comparisons and
  file histories, stashes with saved untracked files), request keys, and
  pixel sizes read from PNG, GIF, BMP, WebP (lossy, lossless, extended),
  JPEG past long metadata, ICO, TIFF in both byte orders and SVG headers.
  Pure module: no stubs, no Git.
- `images.test.mjs`: image versions copied by real Git into the app home's
  image folder - index, disk, HEAD, commits and stashes - named by content,
  in checkout form through the repository's filters, with paths a shell or
  MSYS would misread, missing files, folders and pictures over the pixel
  cap, and the first read's sweep of day-old copies and all but the newest 300.
- `ui-images.test.js`: the four diff panes drawing an image file's versions
  in place of its rows, with the sides each pane asks for; a re-read keeping
  the pictures drawn, swapping a changed copy and keeping them on a failure;
  a late answer for a file left behind dropped; an SVG's text diff until the
  image toggle, and a raster image's LFS pointer rows drawn as pictures
  without one; the panels fitting their box under zoom, stacking when
  narrow, never enlarging a raster and scaling an SVG up.
- `ui-cache.test.js`: the phase 2 render and cache work on the stub host. The
  Changes row tree built once per entries, search query and collapsed folders
  and never for a selection (the group headers' selected state is computed on
  top), the selected-entry list cached per selection, an unchanged refresh
  writing no changes blob while the selection stays current through
  `patchChanges`, the stored snapshot carrying entries once with a restored
  cache rebuilding its groups, the diff pane rendering at the snapshot's own
  width, the graph's lane cap (at most `LANE_CAP` lanes drawn, a commit beyond
  it dotted at the edge with a mark that more exist, collinear halves of one
  lane merged into a single line), and a sibling worktree's watch events
  through the real controller: its `git add` runs no Git, its HEAD change
  wakes History and Changes, and History supplies the worktree list.
- `cache.test.mjs`: the snapshot cache as a pure module, with a Map standing
  in for localStorage. History entries keyed by a short hash of the full ref
  signature with the persisted index holding only that hash, a hash collision
  refused as a miss (the stored entry's full signature must match), hydration
  reading only the v3 storage prefix while a complete v2-era entry is
  ignored, rejection of v1 graph signatures, and `putChanges` skipping the
  blob past the entry cap while keeping the in-memory copy and the selection.

Fixtures live in the system temp folder and are removed when each file ends.

- `conflicts.test.mjs` uses real Git for all seven unmerged codes, literal-path
  side choices and Undo, branch names during merge and rebase, externally
  resolved paths, marker confirmation, CRLF block patches and stale writes,
  and submodule and queue guards, and a write given its file's stages landing
  over an index another file's write moved.
  It also covers obstructed side choices and Undo, edits behind an open Undo
  confirmation, Undo's post-checkout hook, slow index hooks, changed text, binary
  and oversized previews, and replacing Git's own conflict files without asking, and the merge tool's
  sources (AUTO_MERGE and both stages in the file's CRLF form) and its
  whole-result write, which refuses changed text and leaves the stages alone.
- `ui-conflicts.test.js` uses real Git with the UI harness to exercise prompt
  visibility and persistence across copies, restarts and operation steps,
  retrying a merge, the agent chosen from the first frame and manual only
  once none is found, the working-agent note and disabled handoff, worktree
  write locks, Fetch during manual resolution, keyboard focus and background
  tabs, and Leave (also on a bare sequencer). The file list is driven through
  recorded presses on its rows: the HEAD and Incoming header and the N/M
  count, full paths with the stage note on a second line, Use HEAD and Use
  incoming (deleting a file the taken side deleted), Merge tool only for text
  files with both sides, a resolved row trading its buttons for the check and
  Undo with its confirmation, an edited file replaced without asking, a
  write holding only its own row (its button outlined, a spinner for its check,
  a confirmed Undo too) while another row writes after it, the fixed
  button positions with Open in one place, an unchanged list kept across a
  reload, rows refusing while Changes has moved on and a click on an older
  list dropped.
  The Merge dialog is opened as a second copy of the mod:
  its count and pane titles, a pick from a conflict's own head-row buttons
  drawn at once and written through the workspace, a refused write after an
  edit behind its back, Reset, a hand edit read as a resolution, Mark resolved
  staging the file and closing it, the titles' Use HEAD and Use incoming for
  the whole file (at once when nothing was picked, after a question
  otherwise, refused over text the tool did not show), a conflict Undo
  restored shown open, refusals for another file or a workspace that was
  left, and the head rows' button positions, Use this nearest the result.
  The panes' sideways scroll is driven on the tool itself: one offset for all
  three panes (tabs measured as four columns), Shift with the wheel and a
  sideways gesture, clamping, the strip's thumbs (a press beside one, a drag,
  the release), and the strip gone once every line fits.
- `ui-agent-job.test.js` uses real Git and replaces only the Herdr terminal
  calls. It covers agent discovery and selection (radio rows, a floating
  agent list that Escape closes first), launch and tab fallback, an
  atomic claim across copies, live progress, all repository outcomes, status
  and restart recovery, reuse on Continue, Stop and Take over, explicit lock
  recovery, refusal of open or queued writes, prompts after a question or Stop,
  sends to a done terminal, incomplete terminal lists, a reused terminal's error, dismissed and dropped
  records, and conflict lists too long for a shared array.
- `conflict-blocks.test.mjs` covers sliced parsing, all four choices, CRLF and
  missing final newlines, diff3/zdiff3 base, and whole-file fallbacks.
- `merge-model.test.mjs` covers the merge tool's model: Git's conflict file as
  the model, the three panes lined up (a changed line beside its replacement,
  lines a side lost, line numbers), every pick and Reset round-tripping through
  the working file, hand edits with and without markers, the fallback to the
  working file's conflicts, CRLF, back-to-back conflicts and a missing last
  newline, and a conflict Undo wrote again under other marker labels read as
  still open.

- `search.test.mjs` exercises all five search modes with real Git, including
  literal paths, option-like queries, branch scope, commit IDs and pagination.
- `commit-extras.test.js` exercises remote permalinks, user-selected patch
  export, merge refusal, detached worktrees, and queued file restores with
  index, HEAD, ignored-file, working-copy and path obstruction guards. It uses
  real post-checkout hooks to exercise timeouts on file Restore and Discard.
- `ui-search.test.js` covers the History toolbar, keyboard focus, content
  submission, branch scope, paging, timeouts and invalidated queries. It also
  covers what stays on screen while a query is read, clicks on held rows, the
  selection kept across results, failed searches and pages, and the filtered
  branch picker at 5,000 branches.
- Phase 9 additions to `commit-actions.test.js` exercise batch cherry-pick and
  revert with real Git. The History UI tests cover extended selection,
  keyboard menus and drawer actions. The diff UI tests cover context,
  whitespace, find, copying selected lines and side-by-side pairing.

- `app-home.mjs` gives `changes.js` a temporary app home for the files it
  hands Git, such as the rebase plan. Import it before any module that loads
  `changes.js` (`commit-actions.test.js` and `undo.test.mjs` do).
- `undo.test.mjs` covers ref-only Undo for commit, amend, reset, merge,
  rebase (from the branch controls and from the History rebase dialog, after
  an ancestor and onto a diverged commit), branch deletion and stash drop,
  with real Git. It exercises
  stale reviews, reused branch names, changed stash stacks, active
  operations, live push destinations and unavailable remotes.
- `hostile-config.test.mjs` repeats the core reads and writes under unusual
  repo-local config (audit I5): line Stage and Discard under `diff.noprefix`
  and `diff.mnemonicPrefix` beside an identical root file, `color.ui=always`
  across Changes, History and stash reads, `diff.external`, a textconv driver,
  `diff.suppressBlankEmpty` line numbers, `log.showSignature` with an SSH-signed
  commit (skipped without `ssh-keygen`), a UTF-8 message under `i18n.logOutputEncoding=ISO-8859-1` (details and the amend prefill), CRLF blobs under `core.autocrlf=false`,
  and a Latin-1 file refused as `unsupported`.
- `reftable.test.mjs` runs against real reftable repositories (audit M7; Git
  2.45 or later, skipped on an older one): every operation detected with its
  starting HEAD and aborted, cherry-pick and revert continued, a rebase's side
  names, the History, branch and stash reads, and what a real recursive
  fs.watch reports for a branch, a commit, a switch and a stash.
- `ui-undo.test.js` drives the real Reflog and Undo controls against Git,
  including a named reflog, branch creation, reset, stale confirmation, and
  the upstream notice when restoring a tracking branch. It also covers the rows,
  selection and page that stay while the Reflog is read again.
- `runtime-render.test.mjs` runs the real controller and native GPUI builders
  in an isolated Herdr check, with seeded snapshots, narrow and wide
  layouts, and both palettes. It checks every rendered overlay against the
  case inventory, eagerly materializes virtual-list rows with the host's
  handler rule, and reports the case on a throw or interruption. The commit
  cases cover Shift and armed push states, blocked reasons, retry and unknown
  results, the branch, publish, fixup and agent menus, and the force review
  and Stashes lock. Menus, pickers and dialogs are drawn with 5,000 refs or
  commits and 1,000 worktrees, and the Branches and Remotes sections with
  5,000 branches each, a selected row's action bar, reading and a failed
  read. The checkout dialog is drawn with its remote picker and each
  local-changes choice, without local changes, on a commit, and with a
  picker of branches plus a commit. History rows of mixed graph widths, capped and narrow, are drawn in
  both layouts. Native cases are skipped when `herdr-app` is unavailable.

- `stubs/git-stub.mjs` is the stub `git.js` that `changes.test.mjs`,
  `changes-token.test.mjs`, `actions.test.mjs` and `stashes.test.mjs` write
  beside their copied modules: it re-exports the real flags and `gitError`.
