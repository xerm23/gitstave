# Gitstave guide

Everything Gitstave does, screen by screen. For what it is and how to install
it, see the [README](../README.md) and [install.md](install.md).

- [Switching](#switching), [History sections](#history-sections), [Checking out a branch](#checking-out-a-branch)
- [File icons](#file-icons), [Folder grouping](#folder-grouping)
- [History search and commit actions](#history-search-and-commit-actions)
- [Branches, tags and remotes](#branches-tags-and-remotes), [Undo and Reflog](#undo-and-reflog)
- [Git operations](#git-operations): merges, rebases, conflicts, the merge tool and agents
- [Diff highlighting](#diff-highlighting), [Hunk actions](#hunk-actions)
- [Commits, hooks and remote actions](#commits-hooks-and-remote-actions)
- [Large repositories](#large-repositories), [Keyboard](#keyboard), [Theme](#theme), [Other settings](#other-settings)

## Switching

Gitstave follows the terminal you work in. When it moves to another worktree, space or scope, the graph on screen stays until the next one has been read, and is then replaced at once. Between worktrees of one repository the selected commit, its drawer and the scroll position stay.

A check after a label in the graph marks the active branch: the branch HEAD is on, or, in repositories with linked worktrees, the label of the worktree on screen. A detached HEAD has none.

In repositories with linked worktrees, a folder icon marks branches checked out in a linked worktree (the main checkout's branch keeps its branch icon), and detached worktrees have their own labels. **All refs** includes commits reachable only from a detached worktree. The current worktree's label is bold, locked or missing worktrees are dimmed, and the commit drawer shows their paths and states. Right-click a labeled commit to switch worktrees in Gitstave or open one in a new Herdr space.

## History sections

The main header has two tabs, **History** and **Changes**. Under History, a row of sections reads **Branches**, **Remotes**, **Stashes**, **Commits** and **Reflog**. Commits is the graph and the default; the History tab returns to the section you used last. Branches, Remotes and Stashes show their counts once loaded.

**Branches** lists the local branches with their upstream, ahead and behind counts (or *gone* when the upstream was deleted), the folder of another worktree holding the branch, and the tip's subject and date. **Remotes** lists every remote, origin first, each under a header with its URL, followed by its remote-tracking branches; a branch that a local branch tracks says so. Type in the filter field, or press `/` to focus it. Select a row to see the same actions as the Branches popup in the bar below the list. In Remotes, select a remote's header row for **Fetch**, **Fetch with prune** and its other actions. Up and Down move the selection, and Enter or a double-click on a branch opens the checkout dialog. The lists are read when you first open the section and follow later fetches and branch changes.

**Stashes** is the stash stack, and **Reflog** shows recent HEAD or local branch activity (see Undo and Reflog).

## Checking out a branch

Every checkout in Gitstave opens the checkout dialog: a double-click on a row in Branches or Remotes, Enter or **Checkout** there, the Branches popup's Checkout, **Checkout branch** in a commit's row menu on a branch label, **Checkout commit** in the row menu, and a double-click on any row of the graph. A double-clicked graph row offers its branch labels in a picker at the top of the dialog, local branches first, then remote-tracking ones, then the commit itself in detached HEAD, and starts on the first. A row without branch labels opens the dialog on the commit. The current branch, a remote branch it tracks, a label that moved off the commit and the commit HEAD already points at are left out; with nothing left, the double-click just selects the row. **Checkout commit** in the row menu offers the commit HEAD points at too while HEAD is on a branch, to detach there; it is unavailable when HEAD is already detached at that commit. Ctrl+click, the search results and bare repositories never open the dialog.

The dialog is titled **Checkout** for a local branch, **Track** for a remote-tracking branch, and **Checkout** with the short id and "(detached HEAD)" for a commit, which shows the commit's subject: HEAD moves off the current branch, which keeps its commits. For a remote branch, enter the name of the new local branch, prefilled with the branch's own name. If a local branch already tracks it, the dialog switches to that branch instead. If a local branch of that name exists and does not track it, enter another name. A branch checked out in another worktree offers **Open that worktree**.

Choose what happens to your local changes:

- **Don't change** switches as Git does: edits that do not collide come along. If Git would overwrite them, the dialog stays open and asks you to choose one of the other options.
- **Stash and reapply** saves every change, untracked files included, in a stash named "Gitstave: checkout <branch>", switches, and applies it again with the staged state. A clean reapply drops the stash. If the switch itself fails, the changes stay in the stash and the message says so. If the reapply conflicts or cannot restore an untracked file, the stash is kept and Changes opens on the conflicts, naming the stash. If Git cannot restore what was staged, the changes are applied unstaged and the stash is kept as the record of what was staged.
- **Discard** throws away staged and unstaged changes to tracked files and deletes the untracked files Changes listed when the dialog opened. Ignored files, nested repositories and untracked files that appeared later stay, although Git overwrites an ignored file that is in the way, as a plain checkout does. If a newer untracked file or a nested repository is in the way, Git refuses the checkout and the message says whether the listed untracked files were already deleted. If tracked files changed since the dialog opened, Gitstave asks you to review them again. The dialog counts the files it discards and warns that this cannot be undone.

The options are unavailable when there are no local changes, or when Changes has not read the current state yet; the checkout then keeps local changes. Stash and reapply and Discard refuse while there are conflicts. Gitstave remembers your choice for the repository, except Discard, which you pick again each time. A checkout records no Undo entry.

## File icons

The Local Changes rows show each file's icon on the left of its name. With the Better Icons mod installed, they are its Material Icon Theme pictures, in their light or dark set to match Gitstave's palette; without it, each row falls back to Gitstave's own tinted glyph. Installing, updating or removing Better Icons takes effect without restarting Gitstave.

## Folder grouping

The Local Changes list groups files by folder, the way lazygit's file tree does. Each folder row shows its icon, the files it covers (a collapsed folder keeps its count), and single-child chains merge into one row (`src/ui/components`). Click a folder to collapse or expand it; double-click it to stage or unstage every file inside, the same write a double-clicked file row makes.

## History search and commit actions

Press `/` in History to focus the search box. Search by commit message,
author, SHA, path, or changed content. Content search runs on Enter and
supports `-S` for changes in the number of occurrences of a literal string
and `-G` for added or removed lines matching a regular expression. Pick
branches to search together, filtering the picker by name. With no branch
picked, searches walk HEAD.
An exact or uniquely abbreviated SHA can also open a commit directly.
Results appear in a paged list. The graph, or the previous results, stay on
screen until the new ones have been read, with a hint beside the field. A
selected commit stays selected when the new results contain it. Escape
returns to the graph.

Right-click a commit or press Shift+F10 on the selected row for its actions.
Copy its SHA, subject or message, open its GitHub or GitLab permalink, save a
patch to a chosen folder, or create a detached worktree at the commit.
**Interactive rebase** opens a dialog listing the commits Git will replay,
oldest first, and runs the rebase in Gitstave when you press **Rebase**. On an
earlier commit of the current branch it rewrites the commits after it (**to
here**); on a commit of a diverged branch, such as another branch's tip, it
moves the current branch's own commits onto it (**onto here**). Click a commit,
or move to it with Up and Down, and give it **Pick**, **Squash**, **Fixup** or
**Drop** (or press P, S, F or D); **Move up** and **Move down** (Ctrl+Up and
Ctrl+Down, Cmd on macOS) change the order. Squash and fixup fold a commit into the one above
it, and squash keeps both messages. After an earlier commit, Rebase stays
unavailable until the plan changes something. A range that holds a merge
commit is replayed as it is, merges kept. If Git stops on a conflict, the
dialog closes and Gitstave asks whether to resolve it yourself or hand it to
an agent. Undo restores the branch afterwards. The item is unavailable on
HEAD, on a commit ahead of HEAD and on a commit that shares no history with it.
The commit drawer offers these actions too, as the last row of its header.
Choose **Restore a file** from the menu or drawer and pick a file. You can also right-click a file in the
drawer to restore its working copy from that commit. Gitstave asks before
overwriting local changes.
Restore, Discard and conflict file actions refuse a file path blocked by a
parent file or link, or replaced by a folder. Where the filesystem ignores
case, they also keep a different file that the name reaches from being
overwritten unasked. Stage and Unstage refuse a file that became a folder with
files you did not select. Saving a stash refuses when it would delete ignored
or unselected files that replaced a stashed path. Applying one refuses to
overwrite an ignored file, or an unrelated one in a nested repository, that
differs from the stash. A stash of the whole worktree and a hard reset refuse
while a file marked assume-unchanged has edits, which Git hides.
Otherwise switching, checking out, merging, pulling, rebasing, cherry-picking,
reverting and a hard reset are plain Git, which may overwrite ignored files.

Ctrl-click commits to select several. Exactly two selections open a
comparison in click order. Open the row menu on a selected commit to
cherry-pick the selection oldest first or revert it newest first.

## Branches, tags and remotes

Click the branch badge to open Branches. Search local branches, remote-tracking branches, tags and remotes. Select a row to see its actions.

- Check out a local branch or create a tracking branch from a remote-tracking branch, through the checkout dialog (see Checking out a branch). For a branch checked out elsewhere, choose **Open that worktree**.
- Use **Checkout branch** from a commit's History menu, or select **Switch to it** when creating a branch at that commit. A differently named branch created from a remote-tracking branch has no upstream by default.
- Rename or delete branches, set or unset an upstream, fast-forward a branch that is free in all worktrees, or rebase the current branch onto a selected branch. Rebases that stop on conflicts open the Changes conflict workspace. Deleting an unmerged branch takes a second confirmation.
- Create lightweight, annotated or signed tags, push them to a selected remote, or delete them locally or on a remote. Add, edit, rename or remove remotes, and fetch a remote with optional pruning. Deleting a branch or tag on a remote requires confirmation that names the remote.

## Undo and Reflog

Use **Undo...** in the footer to review the latest recoverable Gitstave action
in this worktree during the current session. You can undo a commit, amend,
merge, reset, rebase, local branch deletion, or stash drop. Undo restores
commit and branch refs while preserving the current index and working files. Uncommitted changes lost to a hard reset
cannot be recovered. Undo refuses a moved ref or changed stash stack.
It also refuses a rewind of published commits or when publication cannot be
verified. Use the reviewed **Force push** action for remote history changes.
Undo of a branch deletion restores the branch ref. Set its upstream again if
it previously tracked another branch.

Undo restores a dropped stash by its original object ID at the top of the
stack. **History > Reflog** shows recent HEAD or local branch activity.
Select an entry to create a branch at that commit or open the reset dialog.

## Git operations

The bar at the top of Local Changes shows an active merge, rebase, cherry-pick, revert, or mail patch application. It shows progress for a rebase or mail patch series and explains when continuing an edit stop will amend the current commit. Stage resolutions before clicking **Continue**. Gitstave asks before continuing with leftover conflict markers or binary resolutions it could not check. Use **Skip** where Git supports it, including when a cherry-pick or mail patch has nothing left to commit. Gitstave asks before skipping a step with local changes and before aborting an operation.

The bisect bar has its own **Reset** control, which is available once active operations and conflicts have been resolved. You can commit during a bisect. Conflicts without an active operation show a count. When Gitstave applied the stash that caused them, the bar names the stash and shows that it was kept.

Gitstave prompts once when it sees a conflicted operation. Letting an agent resolve them is the choice it opens on, and **Resolve them manually** is picked instead only when no agent is installed. Choose **Start** to go ahead, **Decide later** to keep using Local Changes, or **Abort...** to abort the operation after a confirmation. An action from History's row menu that stops on conflicts closes its dialog for this prompt. **Resolve...** in the operation bar reopens the choices. Subsequent steps of a rebase or cherry-pick use the same choice.

The manual workspace lists every conflicted file of the step, one row each. The header above the list names the **HEAD** and **Incoming** sides and counts the resolved files (**3/8 resolved**). Each row shows the file's full path, with a note under it when a side added or deleted the file. Its buttons are **Use HEAD** and **Use incoming**, which take that side's whole file (deleting the file when that side deleted it), **Merge tool**, for text files both sides kept, and, set apart at the end, **Open**, which opens the file in its default program. A press waits only on its own row: the button you pressed gets an outline and a spinner replaces the row's check until the list shows the result, a confirmed **Undo...** included, while the other rows keep working and their writes follow it. A resolved file gets a check at the end of its row, and its other buttons give way to **Undo...**, which restores the file's conflict from Git's saved index stages after a confirmation. To stage a file edited elsewhere as it is, open it in the Merge tool and press **Mark resolved**. Resolve submodule conflicts in a terminal. **Continue** appears once every file is resolved.

**Merge tool** opens Gitstave's own merge tool for a text conflict, in a dialog the size of the Ctrl+Shift+G overlay. Three panes scroll together: **HEAD** with its branch on the left, the **Result** in the middle and **Incoming** with its branch or commit on the right, each with its line numbers. Lines longer than a pane scroll sideways, all three panes at once so lines that sit side by side stay lined up: use Shift with the mouse wheel, a sideways trackpad gesture, or drag the scrollbar under the panes. A line one side changed sits beside the line that replaced it, and the lines the merge took from one side are tinted in the result. The arrows at the top step through the file's conflicts, with the count beside them (**1/3 resolved**). **Use HEAD** and **Use incoming** in the side panes' titles take that side's whole file, like the row's buttons, and close the dialog; they ask first when picks made in the tool would be lost. Each conflict has its own buttons in the bar above it: **Both, HEAD first** and **Use this** over HEAD, **Use this** and **Both, incoming first** over Incoming, with **Use this** nearest the result on both sides like the whole-file buttons, and **Reset**, which puts Git's conflict back, over the result. Click a conflict to pick it, or use Ctrl+Up and Ctrl+Down (Cmd on macOS). A conflict brought back by **Undo** shows as open again. Every pick is written to the file at once, so closing the dialog loses nothing, and it moves on to the next open conflict. Conflicts already resolved in the file, with a side or by hand, count as resolved. **Mark resolved** stages the file once every conflict is resolved and closes the dialog. The tool starts from the file Git wrote when the conflict happened; when the file was edited outside its conflicts it shows the conflicts that are left.

A row's **Use HEAD** or **Use incoming** replaces the file without asking, edited or not; if the file changes between the press and the write, the write is refused; try again. This also protects binary and large files.

While the workspace is active, other Gitstave writes to that worktree are locked. Fetch, History and its sections, and the worktree picker remain available. When the last conflict is resolved, click **Continue** to advance the operation; Local Changes shows the staged result once it has. Conflicts without an operation, or in one Gitstave cannot name, offer **Leave** to return to the regular Changes view.

Choose **Let an agent resolve them** in the conflict popup (the agent to use is picked from the list beside it) or **Hand to agent** in the manual workspace to start an installed agent in a background terminal. Gitstave remembers the agent you pick. It asks the agent to resolve and stage the files, leaving **Continue** to you. Set `settings.agent.task` in `mod.json` to supply your own task text.

Changes shows how many files the agent has resolved. Use **Open agent** when it needs input, **Stop** to interrupt and keep the worktree locked, or **Take over** to enter the manual workspace once Gitstave confirms it stopped. **Unlock anyway** lets you release a stuck lock after confirmation. The lock follows the worktree across Gitstave copies and restarts. Fetch and browsing remain available.

After the turn, Gitstave checks Git for remaining conflicts, leftover markers, additional changed paths, and commits the agent made. Review the staged changes before continuing. If **Continue** stops on another conflict in the same operation, Gitstave hands that step to the same agent and pauses again for review. If the agent stopped with a question, answer in its terminal: Gitstave follows it again and checks the result when it is done. **Dismiss** closes a result, which also goes once the repository moves on.

## Diff highlighting

In History and Changes previews, use the toolbar to ignore whitespace,
increase context from 3 to 10 or 25 lines, find text, or pair old and new
lines side by side. Drag over lines in the unified view and use Copy to
copy their text. Line staging requires a unified diff with whitespace
comparison enabled.

An image file (PNG, JPEG, GIF, WebP, BMP, ICO, TIFF or SVG) shows its two versions side by side instead of a diff, in Changes, the History file diff, stashes and file history: Before and After, each fit to its half (a small picture keeps its own size) over a checkerboard that shows transparency, with its pixel size and file size underneath. An added or deleted image shows its one version, and two panes stack when the area is narrow. **Open** opens that version in your default image viewer. An SVG keeps its text diff; the **image** button in the diff toolbar switches it to the pictures. Images stored in Git LFS show the real picture, not the pointer file. Pictures over 32 MB or 50 megapixels are not drawn.

Both diffs - a file's local changes and a commit's - colour each line by the file's format, the way lazygit pipes its diffs through delta: keywords, strings, comments and the rest are tinted on top of the added/removed backgrounds, and a paired removed/added line marks just the words that changed. The colours come from the active Gitstave palette, so light and dark themes both read well. A format the built-in lexer doesn't know, and a diff too large to colour, stays plain.

## Large repositories

Each row's graph is as wide as the lanes that row draws, so the description starts right after them, as in `git log --graph`, and a quiet stretch below a busy one is not indented by it. A row's graph is at most 240 pixels wide, about 18 lanes. A commit on a lane beyond that still shows its dot at the graph's right edge, with a small single right-pointing angle quotation mark (U+203A, shaped like `>`) on its row marking that more lanes exist; the lane layout itself stays complete, so nothing is forgotten, only kept off screen.

A repository with linked worktrees watches each checkout's administrative folder for what matters to the whole repository - a checkout appearing, disappearing or switching branches. A sibling worktree staging its own files no longer wakes a refresh here.

Snapshots cached between sessions remember the last history table and the last Changes list. History uses a short hash of the ref, HEAD and worktree snapshot. A repository with more than a couple of thousand changed files keeps its Changes cache in memory for the session.

## Keyboard

Every tab takes the keyboard once something inside Gitstave has focus (a click anywhere in the view is enough). In the file list, `Up`/`Down` move file by file and `PageUp`/`PageDown` by ten, stepping over the group headers and folder rows; `Home`/`End` jump to the first and last file. `Enter` opens the selected file's diff, `s` stages and `u` unstages the selected files, `Delete` (`Backspace` on macOS) discards them after the same confirmation as the row menu's Discard (unstaged files only), `c` focuses the commit form, and `Escape` backs out of the diff, the selection, or an input field in turn. In History, the same arrows move through commits and `Enter` opens the commit's details. Outside a text field, `1` opens History at its last section and `2` Changes (`Ctrl+Shift+H` and `Ctrl+Shift+C` do the same; Herdr keeps `Ctrl+1` to `Ctrl+9` for its tabs), `[` and `]` step through History's sections (Branches, Remotes, Stashes, Commits, Reflog), wrapping at the ends, and `Ctrl+R` refreshes. While a dialog is open, the keys go to it alone and `Escape` cancels it.

## Hunk actions

Hover a block of the diff and it lights up - a rounded border around the hunk's rows with a faint fill of the same accent over them, the rows' own added and removed colors shading through - and the floating buttons sit in the border's top-right corner, never closer than one row to the header above. The buttons are drawn in a high-contrast style that stays readable over any row. For an unstaged file they are **Stage**, which stages exactly that hunk, and **Discard...**, which asks first - the dialog says how many changed lines it would revert - before reverting them in the working tree. For a staged file the button is **Unstage**, which removes exactly that hunk from the index. A new (untracked) file offers only a whole-file **Stage**, since its content has no line form in Git's index yet. A refused or failed write says why in red above the Commit button; **clicking that line - or any footer message - copies the text to the clipboard**.

The line writes rebuild a patch and run `git apply` on it, which reads the patch from a file; Herdr's exec takes no stdin and its filesystem sandbox grants the mod exactly one write root for it. `gpui-shell.json` declares that root - the mod's own `.patches` directory - plus clipboard write for the copyable errors. The patch file is unlinked immediately after the apply.

Press and drag over the rows to select a range instead: the buttons then act on exactly the dragged lines. A click on a changed line selects it alone, a click anywhere else clears the selection, and Escape drops it. Every action rides the same serialized, review-guarded write path as the toolbar's Stage and Unstage: a line write is refused if the file changed since the diff was shown, and the diff re-reads clean afterwards.

## Commits, hooks and remote actions

The arrow beside **Commit** opens commit options, even when the main button is disabled. **Amend last commit** fills an empty form from HEAD and warns when HEAD is already on the upstream. **Commit all changes** stages the unstaged rows shown in Changes and commits them together with the index. The menu counts the included files and shows how many are untracked. If a hook rejects the commit, the files remain staged.

When a reviewed row is a rename, Stage and **Commit all changes** stage both the destination and the source deletion.

Choosing a mode updates the main button. Press it to commit, or use the chip's **x** to clear that mode. **Skip hooks** uses Git's `--no-verify` for the commit. Modes and Skip hooks reset after a successful commit or a worktree switch. **Sign off** adds Git's `Signed-off-by` trailer and is remembered across the repository's worktrees. **Recent messages** shows up to eight messages from the current branch's first-parent history and asks before replacing a draft.

Hold **Shift** to change the main button to **Commit & push**, or arm it from the menu. While editing a field, Shift changes the button only while the pointer is over it. The form shows the destination, any earlier commits included, or the reason pushing is unavailable. Commit & push sends the commit it just created to the branch's same-named upstream when that matches Git's configured push destination. If the push fails, the commit stays local and **Retry push** retries the same commit. Submitting from the description field pushes only when the menu mode is armed.

Use **Commit & publish** for a branch without an upstream and choose a remote if there are several. To amend a published commit, select **Amend last commit**, then arm **Amend & review force push**. You can review the remote commits and confirm the force push after the local amend.

**Commit to a new branch** carries the staged changes onto the branch you name. **Fixup into a commit** picks a recent commit and uses Git's generated fixup subject. **Write message with agent** asks an installed agent to draft from a snapshot of the staged diff. Gitstave fills the form only if the draft and index have stayed unchanged.

**Publish** sends the reviewed commit to a branch of the same name on the remote, then sets its upstream. If the push succeeds but upstream setup fails, Gitstave reports that separately. If several remotes are configured, Gitstave asks which to use. A branch that tracks a differently named remote branch also offers a separate action naming that destination. A local upstream is eligible for Publish to a configured remote.

Push checks that required submodule commits are available on a submodule remote when Git config requests `check`, `on-demand` or `only`, or sets `submodule.recurse=true`. Gitstave pushes the reviewed ref only, so it does not apply `push.followTags` or push submodules automatically.

If a push is rejected because the remote has commits the local branch lacks, or if the branch and upstream have diverged, **Force push...** opens a review showing the remote tip and the commits that would leave the destination branch. Git verifies that exact tip before accepting the force push.

**Pull** and **Push** show how many commits they would bring in or send, counted against the upstream as last fetched. They follow every fetch, from Gitstave or a terminal. Push shows a count only when it sends to the same-named upstream that Git's push configuration names; Publish, Force push and other destinations show none. In the narrow layout the **Remote** toggle shows the Pull count.

**Pull** fast-forwards when possible. For divergent branches, choose **Merge**, **Rebase** or **Cancel**. Gitstave highlights the last choice for that repository. If Git stops on conflicts, Changes shows what to resolve.

Remote actions show a spinner and elapsed time. Fetch and push allow staging to continue in the same worktree. Pull holds the worktree's write queue through integration.

Commit, the History row-menu actions and remote actions wait for Git as long as the host allows, up to ten minutes, so hooks have time to finish. After a host timeout, Gitstave re-reads the repository and confirms the results it can verify. For a push, it fetches and checks the exact destination. Other outcomes are marked *unknown* because Git may still be running. Gitstave leaves any retry to you.

## Theme

Gitstave ships two built-in palettes and follows Herdr's theme: the light **Pastel Paper** palette when Herdr runs a light theme, and the dark **Pastel Graphite** palette from Lazygit when it runs a dark one. History and Local Changes both use matching Delta colors for added and removed lines and their line numbers.

To pin a palette or customize colors, edit `mods/gitstave/mod.json` in your Herdr app home (`~/.config/herdr-app` by default, or `HERDR_APP_HOME`). Set `name` to `"light"` or `"dark"` under `settings.theme` to pin a palette regardless of Herdr's theme, and set the colors you want to change beside it. Keep the other manifest entries. For example, the `settings` entry could look like this.

```json
"settings": {
  "theme": {
    "name": "dark",
    "accent": "#c8a8e9",
    "selected": "#353040",
    "diffAdded": "#2c4033"
  }
}
```

Use six-digit hex colors in `#RRGGBB` format. Omitted or invalid colors use the active palette's defaults, and an unknown `name` follows Herdr's theme again. Use an empty `theme` object to restore the app-following default.

An open Gitstave re-checks Herdr's theme about once a second, so switching Herdr between light and dark repaints it without restarting or reopening anything. A palette pinned with `name` stays put either way; color overrides still need the manifest saved to reload the mod.

| UI area | Editable colors |
| --- | --- |
| Backgrounds and input fields | `background`, `surface`, `raised`, `popover`, `input` |
| Hover, selection, and borders | `hover`, `selected`, `border` |
| Text and accents | `foreground`, `muted`, `dim`, `accent`, `blocked` |
| Primary buttons | `solid`, `solid_foreground` |
| Destructive buttons | `danger`, `danger_foreground` |
| Unstaged file status | `unstaged` |
| Graph lanes, refs, and Git status accents | `ansi4`, `ansi2`, `ansi5`, `ansi3`, `ansi6`, `ansi1`, `ansi12`, `ansi10`, `ansi13`, `ansi11`, `ansi14`, `ansi9` (lane order) |
| Diff lines | `diffAdded`, `diffRemoved`, `diffAddedNumber`, `diffRemovedNumber`, `diffContextNumber` |

The [built-in palettes](../mods/gitstave/ui/theme.js) ship with the mod. If you change your Lazygit theme later, update the corresponding Gitstave overrides to match.

## Other settings

These go beside `theme` under `settings` in the installed `mods/gitstave/mod.json`.

| Setting | What it does | Default |
| --- | --- | --- |
| `agent.task` | The task text an agent gets when you let it resolve conflicts | Gitstave's own text |
| `diffTool` | The program behind **Diff in external tool** in a changed file's row menu. It must accept `--wait --diff <before> <after>`, as VS Code and its forks do | `"code"` |
