# Gitstave improvement plan

Written 2026-11-30 against `f29dc39`. Sizes are relative: S is one sitting, M a few, L is a feature of its own.

The main gaps are finishing a conflicted operation, publishing work, managing branches, and seeing worktrees in History. Conflicts come first. Gitstave runs inside an agent environment, so resolving a conflict can mean handing it to an agent.

| # | Phase | Size | Depends on |
|---|---|---|---|
| 0 | [Fixes](#phase-0-fixes) | S | |
| 1 | [Continue, skip and abort](#phase-1-continue-skip-and-abort) | M | 0 |
| 2 | [Conflict popup and manual mode](#phase-2-conflict-popup-and-manual-mode) | L | 1 |
| 3 | [Agent resolution](#phase-3-agent-resolution) | L | 1, the popup from 2 |
| 4 | [Worktrees in the graph](#phase-4-worktrees-in-the-graph) | M | |
| 5 | [Publish, force push and pull choice](#phase-5-publish-force-push-and-pull-choice) | M | 2 for pull conflicts |
| 6 | [Branches, tags and remotes](#phase-6-branches-tags-and-remotes) | L | 4 |
| 7 | [History search and commit actions](#phase-7-history-search-and-commit-actions) | M | |
| 8 | [Undo and reflog](#phase-8-undo-and-reflog) | M | 6 |
| 9 | [Commit menu and Shift to push](#phase-9-commit-menu-and-shift-to-push) | M | 0; parts wait for 3, 5 and 6 |
| 10 | [Backlog](#phase-10-backlog) | | |

To get agent resolution soonest, build 0, 1, the popup with ours/theirs (2a), then 3. The per-block resolver (2b) can follow. Phase 4 is independent and can go anywhere. Phase 9a and 9b can follow Phase 0 directly.

Every phase ends with the "Finishing a change" steps in `AGENTS.md`.

---

## Phase 0: fixes

1. **Long hooks time out.** `commit` (`changes.js:1028`) and `writeCommitAction` pass no timeout, so they get Herdr's 30 s default, and `exec` rejects when it expires. Pass 600,000 ms, the host's maximum, to every command that can run hooks. On a rejection, re-read the repository before reporting: the commit may have been made.
2. **Wrong NUL check.** `stashes.js:144` tests `"\\0"` (a backslash and a zero) where it needs `"\0"`. It refuses valid messages and lets a real NUL through.

Tests: a slow pre-commit hook passes the longer timeout to the host; a stash message with a literal `\0` is accepted and one with NUL is refused.

---

## Phase 1: continue, skip and abort

Today Gitstave detects an operation and blocks committing until it is finished, but offers no way to finish it.

**UI.** A bar at the top of Changes while an operation is active:

```text
! Rebase in progress - step 3 of 7 - 2 conflicts      [Continue] [Skip] [Abort...]
```

- Continue is disabled while conflicts remain. The bar says how many.
- Skip appears only for rebase, cherry-pick, revert and am.
- Abort asks first, and says what it throws away.
- Rebase progress comes from `rebase-merge/msgnum` and `rebase-merge/end` (`rebase-apply/next` and `last` for the apply backend).

**Git layer.** New `writeOperation(repo, reviewed, "continue" | "skip" | "abort", isCurrent)`, on the same queue and with the same staleness rules as the other writes. It also refuses when the operation differs from the one on screen.

- Run continue with `-c core.editor=true` so no editor opens. Verified for merge and rebase.
- A cherry-pick resolved down to nothing makes `--continue` exit 1 and ask for `--skip`. Report that as its own code, `empty`, so the bar can offer Skip.
- A rebase that stops at its next commit is a new conflict, not a failure. Report `conflict`.
- Before continuing, look for leftover markers with `diff --check` and `diff --cached --check`, keeping only "leftover conflict marker" lines (the command also reports whitespace). If any remain, ask with the file names. Git itself accepts markers once a file is staged.
- A bisect has no conflicts to resolve, but detect it and show it in the bar with a Reset button.

**Conflicts without an operation.** `stash apply` leaves unmerged files but no `MERGE_HEAD`, so there is nothing to continue or abort. The bar says "Conflicts from applying a stash" and has no buttons. The stash is kept, so nothing is lost.

Files: `changes.js`, `ui/app.js`, `ui/changes-view.js`. Tests: each operation continued, skipped and aborted in real repositories; a multi-step rebase; the empty cherry-pick; markers left in a staged file; a stale operation refused.

---

## Phase 2: conflict popup and manual mode

### The popup

```text
+ Merge stopped on conflicts --------------------------+
| 4 files need a decision.                             |
|                                                      |
|  (*) Let an agent resolve them    [ Claude Code v ]  |
|  ( ) Resolve them manually                           |
|                                                      |
|  [Abort merge...]              [Decide later] [Start]  |
+------------------------------------------------------+
```

- The agent choice is preselected, and the dropdown remembers the last pick. With no agent installed, that row is disabled and Manual is selected.
- It is drawn inside Gitstave like its other dialogs, so it paints last in `render`.
- Escape means "Decide later": Changes stays unlocked, and the Phase 1 bar gains a **Resolve...** button that reopens the popup.

**When it opens: once per operation.**

- Right after a Gitstave action stops on conflicts (merge, cherry-pick, revert, rebase step, pull, stash apply), or when conflicts appear from outside, the first time Gitstave is visible and sees them.
- Once answered or dismissed, it never reopens by itself for that operation. Resolve... in the bar is the way back.
- Later steps of the same rebase or cherry-pick sequence don't ask again. They reuse the choice: manual mode locks again, the agent gets the next step (Phase 3), and Decide later stays with the bar.
- An operation is identified by Git directory, kind and starting point: `rebase-merge/orig-head` (`rebase-apply/orig-head`), HEAD with `MERGE_HEAD`, or the sequencer's starting HEAD. A lone cherry-pick or revert uses HEAD and its commit. A stash conflict uses HEAD and the conflicted paths.
- The answer is kept in `shared("gitstave.prompted")`, so a second Gitstave copy, a reload or a restart doesn't ask again. Drop the entry when the operation ends, so the same merge tried again does ask.
- It also opens when an agent already works in that worktree, since the conflict may come from that agent's own merge. The popup then adds "Codex is working in this folder" and makes Decide later the primary button, so a second agent isn't started on the same files by reflex.

### Manual mode (2a)

Changes locks to the conflict workspace. The normal groups, stage buttons and commit form are hidden until the conflicts are resolved or the operation is aborted.

```text
Resolving merge - 2 of 4 resolved         [Hand to agent v] [Abort...]
+ Files --------------+ src/app.js ---------------------------------+
| ! src/app.js        | [Use main] [Use topic] [Open] [Merge tool]  |
| ! README.md         |                                             |
| + src/git.js   undo |   ...                                       |
| + old.js       undo |                           [Mark resolved]   |
+---------------------+---------------------------------------------+
```

- **The lock covers this worktree's writes**, not reading: History, Stashes and the worktree switcher still open. Row actions there are disabled with the reason.
- **Labels name the sides.** Git swaps "ours" and "theirs" in a rebase: stage 2 is the branch being rebased onto, and stage 3 is your commit. The buttons show branch or commit names and never the words ours and theirs.
- **Deleted on one side** (`UD`, `DU`): the choices are Keep file and Delete file. `checkout --theirs` fails on these, so run `git add` or `git rm` according to which stage exists. Cover all seven unmerged codes.
- **Resolved files come from Git.** `git ls-files --resolve-undo -z` lists them however they were staged, so restarts, terminals and agents all count. It survives the final commit, so read it only while a conflict is active, and only for paths in this conflict's set.
- **Undo** reopens a resolved file with `git checkout -m -- <path>`. It overwrites the file, so it asks first.
- **Mark resolved** runs `git add` or `git rm`, and warns about leftover markers.
- When the last file is resolved, the workspace shows the staged result for review, with Continue as the primary button.

### Per-block resolver (2b)

Parse the conflict markers of the worktree file into blocks. Each block offers Use A, Use B, Both (A then B), Both (B then A). Show the base side when the file has one (`diff3`, `zdiff3`).

- Write through a patch file and `git apply` to the worktree. `exec` has no stdin and only `.patches` is writable. Verified: apply works on an unmerged path, leaves it unmerged, keeps CRLF, and refuses when the file changed, which is the staleness check.
- Parse only complete marker sequences. Fall back to whole-file actions for nested, partial or custom-size markers, binary files, and anything over the existing diff caps.
- Slice the parsing and coloring like `pumpDeco`: the host interrupts a render after about 50 ms.
- Arbitrary editing stays in the editor (Open, Merge tool).

Files: new `conflicts.js` (reads and writes), new `ui/conflict-view.js`, `ui/app.js`. Tests: new `test/conflicts.test.mjs` for all unmerged codes, rebase side names, resolve-undo and CRLF; new `test/ui-conflicts.test.js` for the popup opening once per operation (across refreshes, copies, restarts and rebase steps, and again for a retried merge), the note about a working agent, the lock, and Hand to agent.

---

## Phase 3: agent resolution

### What the person sees

Pressing Start launches the agent in a background tab and locks Changes. The Changes tab label gets a spinner, visible from every view, and the tab's body becomes:

```text
                    o
     Claude Code is resolving conflicts
        2 of 4 files resolved - 1m 12s
      [Open agent]  [Stop]  [Take over]
```

- Progress is live: the folder watch already fires when the agent stages a file.
- The spinner is `svg(...).spin(900)`, which runs natively without renders. It needs a new `icons/loader.svg`.
- If the agent is blocked, the spinner becomes an amber **Needs you** in the tab label and the card. Open agent becomes the primary button.
- **Open agent** focuses its terminal. **Stop** interrupts it and keeps the lock. **Take over** interrupts it and opens manual mode; it must confirm the agent stopped before unlocking.

### Choosing the agent

The dropdown lists every installed agent from `knownAgents()`, Claude Code and Codex first. It already knows the icons, names and how each starts, including the person's overrides in `programs.json`. In particular, Codex must start with `--no-daemon`, so a hard-coded `codex` would be wrong.

Permission modes stay the person's own. Gitstave never adds flags that skip permission prompts.

### Starting it

Start with `hc run` rather than by typing into a shell:

```text
hc run --bg --json --no-parent --no-notify --cwd <root>
       --label gitstave.job=<token> --label herdr.space=<space> --label herdr.tab=<new id>
       -- <agent.run...> "<task>"
```

- It returns the terminal's address, so the lock follows that exact agent.
- The agent is the terminal's own program. When it exits, the terminal finishes, which unlocks the tab. In a `tab.new` shell, Windows does not clear the status when the agent exits, so the lock could stick.
- The task is an argument, never shell text. Verified on Windows with quotes, `$`, `%`, `&` and `;`.

If the agent can't start this way (a shell function, or a PATH the core doesn't have), fall back to `tab.new {argv, task, folder, focus: false}` and find the new terminal by comparing `terminals()` before and after. If that is ambiguous, don't lock: say so and show Open agent.

### The task

One line, without quotes or line breaks, since some agents start through batch shims on Windows:

> Resolve conflicts on this repo. A git merge is in progress in this folder. Resolve every conflicted file, keeping the intent of both sides, and stage each one with git add or git rm. Do not commit, do not continue, skip or abort the operation, and do not push, reset, stash or switch branches. Ask me if a choice is unclear. When done, say what you chose for each file.

- Only the operation name varies. File names, branch names and commit messages stay out, because they come from the repository and could carry instructions.
- `settings.agent.task` in `mod.json` replaces the text.
- **The agent only resolves and stages. It never commits or continues the operation; the person does.** That leaves a review step before anything is committed, and it works the same for every operation. There is no setting to let it finish alone.

### Knowing when it is done

The agent's status says when to look. Git says what happened.

Status comes from `terminals()`, which carries each agent's own report (`working`, `blocked`, `done`, `idle`), its turn count and whether it is live. A freshly started agent is `idle` with turn 0, so idle counts as finished only once the turn has advanced. `done` becomes `idle` when someone looks at the tab, so treat the two alike.

When it stops or exits, re-read the repository:

| Repository state | Result |
|---|---|
| Operation active, no conflicts, no markers | **Ready to review.** Unlock, show the staged result, Continue is primary |
| No conflicts, but markers left in files | Unlock, list those files, offer manual mode |
| Conflicts remain | "Stopped with 2 files left": Ask it to go on (`hc send`), Open agent, Take over |
| Operation gone, HEAD moved | It committed despite the task. Unlock and warn, with a link to the commit for review |
| Operation gone, HEAD back where it started | It aborted. Unlock and say so |
| Stash conflict, none left | Unlock. There is nothing to continue |

Also compare the changed paths with those from before the start, and list any the agent touched outside the conflict. A file that was already modified won't show up, so word it as "also changed", not as a guarantee.

When the person presses Continue and the next step conflicts, the same agent gets a new task without another popup: `hc send` to its terminal if it is still live and idle, otherwise a fresh start. The lock returns, and each step still ends in a review.

### The lock

- The job is plain data in `shared("gitstave.jobs")`, keyed by Git directory: token, address, agent, operation, HEAD, conflict paths, start time and state. Every open Gitstave copy sees it, and it survives a hot reload or restart.
- States: `starting`, `working`, `blocked`, `review`, `failed`, `cancelled`.
- Write the claim before launching, then re-read it. A copy whose token lost does not launch.
- On startup, match the job to a live terminal by address **and** label. Without a match, evaluate the repository as if the agent had exited.
- While locked, every write for that worktree is refused in the controller and again in the queued `isCurrent` check, so a dialog or menu opened earlier can't slip through. Fetch, reading, and other worktrees stay available.
- No report within 60 s of starting usually means a trust or login prompt. Say "Waiting for the agent" and make Open agent primary.
- There is always a way out: **Unlock anyway**, behind a confirmation that the agent may still be writing. Nothing unlocks by timeout while an agent is working.
- The lock binds Gitstave only. Terminals and other agents can still write, so the normal staleness checks stay.

Files: new `ui/agent-job.js` (launch, state machine, evaluation), `ui/conflict-view.js`, `ui/app.js`, `icons/loader.svg`. Tests: new `test/ui-agent-job.test.js` with `hc`, `knownAgents` and `terminals` added to the stub host: every row of the table above, turn 0 idle, blocked, exit without a report, restart with and without a live terminal, two copies starting at once, and writes refused from an already open dialog.

### Spike first (S)

These decide details and could not be checked outside a mod:

1. Whether labels in `terminals()` inside a mod match `hc get`, which does return them.
2. Whether a terminal labelled with a new tab id appears without taking focus, and how to name its tab.
3. Whether the turn counter advances at the end of a turn for both Claude Code and Codex.
4. What each agent reports while showing a folder trust prompt.
5. `hc run` on macOS when the core was started from the Dock, for PATH.

---

## Phase 4: worktrees in the graph

Today the graph shows branches, tags, remotes and this checkout's own HEAD. Two things are missing: which branches are checked out in another worktree, and **commits that exist only in a detached worktree, which the graph leaves out entirely**. Its starting points come from refs and the current HEAD only.

**Display.** Use the folder icon in place of the branch icon:

- A branch checked out in a worktree keeps its single chip, with the folder icon instead of the branch icon. A second chip would only repeat the name.
- A detached worktree gets its own chip: folder icon and the folder's name, in the lane color.
- The worktree on screen keeps the bold active style it has now.
- A repository without linked worktrees looks as it does today.
- A locked or missing worktree is dimmed. The drawer shows each worktree's full path and state.
- Worktree chips come right after HEAD in the sort order, so the column's chip limit never hides them first.

```text
* [f] master        Show the commit description...
| * [f] feature-x   Parser for the new format        (linked worktree)
| | * [f] wt-try    Experiment                       (detached worktree)
* | | Y old-idea   Earlier attempt                  (plain branch)
```

**Actions.** The row menu gains "Open worktree feature-x", which calls the existing `selectWorktree`. "Open in new Herdr space" can use the `worktree` mod that already exists.

**Agents, later.** A dot on the chip can show the status of an agent working in that folder, from `agents()` and `panes()`. It gives an overview of parallel agents across worktrees, and is cheap once the chips exist.

**Implementation.**

- `historySnapshot` takes the worktree list and adds `{ kind: "worktree", name, path, sha, branch, locked, prunable }`. Detached worktree heads join the tips in "All refs" only. Skip a missing worktree's head if its commit is gone.
- Put worktree identity (path, sha, branch) in the snapshot signature so adding, moving or removing one refreshes the graph. The snapshot is shared by linked worktrees, so which one is current is decided when drawing.
- The signature's `v1` becomes `v2`, so cached graphs from before the change aren't reused.
- The merge menu's `sources` filter must not treat a worktree as a branch to merge.
- Watching already works: `watch.js` maps `worktrees/` to both refs and meta. Check the linked worktree case, where that folder is in the shared directory.
- One extra `git worktree list` per refresh. Run it beside `readRefs`, and compare with `bench/` before and after.

Files: `history.js`, `ui/history-view.js`, `ui/app.js`, `ui/cache.js`. Tests in `history.test.js`, `worktrees.test.js` and `ui-history.test.js`: a commit only on a detached worktree appears, branch chips change icon, switching a branch in another worktree updates the chips, and a missing worktree doesn't break the read.

---

## Phase 5: publish, force push and pull choice

- **Publish.** Without an upstream, the button becomes **Publish** and runs `git push -u <remote> HEAD:refs/heads/<branch>`. With several remotes, ask which.
- **Force push.** Offered after a rejected push, or when the branch and its upstream have diverged. Always `--force-with-lease=<ref>:<oid>` with the remote commit that was on screen. The bare form trusts the remote-tracking ref, which a background fetch moves. The dialog lists the remote commits that would be lost.
- **Pull.** When fast-forward isn't possible, ask: merge, rebase or cancel. The choice is remembered per repository. Conflicts go to the Phase 2 popup.
- **Queue.** `runRemote` only uses the controller's queue. Move it to a write function on the Git-directory queue that returns `{ ok, code, message, changes }`, like the other writes.
- **Progress.** Show elapsed time and a spinner. Cancelling needs a process the mod can stop, which `exec` doesn't give. Look at running it through `hc run`, as in Phase 3.

Tests run against a local bare remote: no upstream, two remotes, divergence, a lease broken by someone else's push, and a pull that conflicts.

---

## Phase 6: branches, tags and remotes

A **Branches** popup opened from the branch badge in the header, searchable, grouped into local, remote and tags.

- **Checkout** a local branch (`switch`), a remote one as tracking (`switch --track`), or a new one (`switch -c`). Also "Checkout branch" in the History row menu, and "Switch to it" in the New branch dialog.
- A branch that is checked out in another worktree can't be switched to: Git refuses. Offer **Open that worktree** instead. Phase 4 supplies the data.
- When local changes block the switch, offer Stash and switch, or Cancel.
- Rename, delete (with an unmerged warning), set upstream, fast-forward a branch that isn't checked out.
- Rebase the current branch onto another.
- Annotated and signed tags, delete tag, push tag.
- Add, edit, rename and remove remotes. Fetch with prune.
- Deleting anything on a remote always asks, and names the remote.

---

## Phase 7: history search and commit actions

**Search.** A field in the History toolbar, focused with `/`: message, author, SHA, path, and content (`-S`, `-G`). Run it in Git, since the list is paged. Results are a flat list without lanes, paged, and dropped when the query changes. Scope gains picking one or more branches.

**Commit actions** in the row menu and drawer: copy SHA, subject or message; open on the host (GitHub, GitLab); restore a file from this commit; save as patch; create worktree here.

**Several commits.** Ctrl-click currently builds a two-commit comparison. Extend the selection so cherry-pick and revert accept several commits, in the right order.

**Diffs.** Ignore whitespace, more context, find in diff, copy selected lines, then side by side.

**Keyboard.** The History row menu by keyboard, as Changes already has.

---

## Phase 8: undo and reflog

- **Undo** for the last Gitstave action where it is safe (commit, amend, merge, reset, rebase, branch delete, stash drop). Record HEAD, branch and ref values before each write, and refuse if anything moved since.
- Never undo something already pushed without the force push dialog.
- A **Reflog** view for HEAD and branches: create a branch here, or reset to here.
- Dropped stashes: keep the object id so Undo can `stash store` it again.

---

## Phase 9: commit menu and Shift to push

```text
                                   +------------------------------+
                                   | Amend last commit            |
                                   | Commit all changes (7)       |
                                   | Commit & push          Shift |
                                   | ---------------------------- |
                                   | Skip hooks, this commit      |
                                   | Sign off                     |
                                   | ---------------------------- |
                                   | Recent messages            > |
                                   +------------------------------+
 hint or error          [Amend x]   [ Amend commit         ] [ ^ ]
```

### The split button and menu (9a)

- The arrow is a fixed 26 px beside the commit button, and the menu opens upward. It is drawn inside Gitstave, after the body.
- **Choosing a mode never runs it.** It changes the main button, and the person still presses that. Modes reset after a successful commit and on a repository or worktree switch, as Amend does today.
- **The main button says what it will do**: `Commit 3 files`, `Amend commit`, `Commit all 7 files`, `Commit & push`.
- An active mode, and Skip hooks, shows a chip with an x beside the button. This replaces the Amend checkbox, which moves into the menu.
- The arrow opens even when Commit is disabled, since Amend works with nothing staged and Commit all needs only unstaged files. An unavailable item is dimmed and says why.

| Item | Behavior |
|---|---|
| Amend last commit | As today, message prefill included. Warns when HEAD is already on the upstream |
| Commit all changes | Stages everything, then commits, in one queued write. The menu shows the count and says when untracked files are included. If the commit fails, the files stay staged and the message says so |
| Skip hooks | `--no-verify`, one commit only, never remembered |
| Sign off | `--signoff`, remembered per repository |
| Recent messages | The last messages on this branch. Picking one fills the form, and asks before replacing typed text |

### Shift to push (9b)

Holding Shift turns the commit button into **Commit & push**, and releasing it turns it back. Shift-click commits, then pushes. The menu item arms the same mode for one commit, so it can be found, and used without the keyboard.

**What runs is what the button showed.** The click carries its own modifiers. If they don't match the label on screen, the click runs nothing and only corrects the label, so a missed key event can never push, or skip a push, silently. In the menu-armed mode the label is fixed and Shift changes nothing.

Keeping the label right:

- `on_modifiers_changed` goes on the view's root. It travels the keyboard focus path, so it is silent while a terminal has focus. `on_mouse_move` over the button carries modifiers too and covers that case.
- Shift is also how capitals are typed. While a text field has focus, Shift changes the label only when the pointer is over the button. Otherwise it works anywhere in Changes.
- A Shift release is lost when the window loses focus (Alt-Tab). Clear the state when `window()?.active` is false, when the view changes, and when a dialog or menu opens.
- The button reserves the width of its longest label, so it doesn't resize or move under the pointer.
- Submitting from the description field never pushes through Shift. It pushes only in the menu-armed mode, whose label is already on the button.

When pushing isn't possible, Shift shows `Commit & push` disabled, with the reason in the hint. It never falls back to a plain commit:

- no branch (detached HEAD), or a remote action is running;
- no upstream ("Publish the branch first"), until Phase 5 lets this button publish;
- behind the upstream as last fetched ("Pull first");
- Amend is on and HEAD is already on the upstream, which needs Phase 5's force push. Amending an unpushed commit can push.

The hint names the target and what else goes along: "Pushes to origin/main, with 2 earlier commits".

**Git layer.** A write function on the Git-directory queue, returning `{ ok, code, message, changes }`. Branch, upstream and HEAD must be the ones on screen. After the commit, re-read HEAD, check `isCurrent` again, and push that exact commit to the exact upstream branch: `git push <remote> <oid>:refs/heads/<branch>`. This ignores `push.default` and can't pick up a commit made meanwhile.

**A failed push keeps the commit.** The form clears and the message reads "Committed. Push failed: ..." with a Retry push button. It has its own code, `push-failed`, so the controller doesn't treat it as a failed commit. A push whose result is unknown (timeout) says so and fetches.

### Later (9c)

- **Commit to a new branch...**: `git switch -c`, then commit. The index carries over. Useful on noticing you are on `master`. With Phase 6.
- **Publish from Commit & push**, and force push after an amend. With Phase 5.
- **Fixup into a commit...**: pick from recent commits, then `git commit --fixup=<oid>`.
- **Write message with agent**: the agent reads the staged diff and fills the form. It never commits or overwrites typed text, and its message is dropped if the index changes meanwhile. After Phase 3's launch code.

Left out: empty commits, author and date overrides, and tagging (Phase 6).

Files: `changes.js`, `ui/app.js`, `ui/changes-view.js`, `ui/chrome.js`, and an icon. Builder methods used for the first time need support in `builder.mjs`.

Tests: in `actions.test.mjs`, each option, commit all with a failing hook, a push to a local bare remote, a rejected push keeping the commit, and a branch or HEAD that moved before or between the two steps. In a new `test/ui-commit.test.js`, the menu with Commit disabled, modes resetting, Shift pressed and released, Shift while typing with the pointer on and off the button, click and label disagreeing, a lost release, and every disabled reason.

**Check first in Herdr:** that `on_modifiers_changed` on the root fires while a text field inside it has focus, and that `on_mouse_move` reports Shift while a terminal has focus.

---

## Phase 10: backlog

In rough order of value:

- Blame, and the history of selected lines.
- Built-in interactive rebase: reorder, squash, fixup, reword, drop. Today it opens `git rebase -i` in a terminal tab.
- Commit message template, and autosquash for the fixups from Phase 9.
- **Agent help beyond conflicts**, once Phase 3 exists: review staged changes, fix a failing hook. (Writing a commit message is in Phase 9.) They can share the launch code, but a locked tab only makes sense for work that writes.
- Stash: pop, rename, branch from stash, restore one file.
- Image diffs, submodules, LFS.
- Pull requests and CI status.
- Repositories on other machines. `exec` supports `on`; writing patch files and watching folders do not.
- `git init` and clone.

---

## Decisions

Settled on 2026-11-30:

1. The agent resolves and stages. It does not commit or continue; the person presses Continue.
2. The dropdown lists every installed agent.
3. The popup appears once, whether or not an agent is already working in the worktree.
4. A worktree's branch chip swaps its branch icon for the folder icon.
5. The commit button gets an arrow that opens a menu of commit options, and the Amend checkbox moves there.
6. Holding Shift turns the commit button into Commit & push.

## What was checked

With Git 2.42 on Windows, in disposable repositories: continue without an editor (merge, rebase), the empty cherry-pick, markers found in staged and unstaged files, side order in a rebase, `--ours` and `--theirs` on modify/delete, `checkout -m` reopening a resolved file, resolve-undo surviving the commit, `git apply` on unmerged and CRLF files, stash conflicts leaving no operation, detached worktree commits being unreachable from refs, and switching to a branch held by another worktree. For Phase 9: pushing an exact commit updates the tracking ref, a rejected push keeps the commit, sign-off isn't doubled on amend, `--no-verify` skips a failing pre-commit hook, and `switch -c` keeps the index.

With `hc` 0.1.22 and `herdr-app` 0.1.18: launching with labels, exact argument passing, finding a terminal by label, and the status and turn data of running Claude Code and Codex agents. No agent was started for this, so the Phase 3 spike comes before its code.
