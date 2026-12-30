# Gitstave

A Git client in the Herdr window: a commit graph you can act on, and a Changes tab that stages down to single lines. It follows the terminal you work in, so it always shows that repository.

![Gitstave](preview.png)

**Adding it to your Herdr? Use the files, not this brief.** Gitstave is about 23,000 lines, and its safety checks around Git took most of them. [docs/install.md](docs/install.md) has the steps. This recipe is for understanding it, adapting it, or building something smaller like it. [docs/guide.md](docs/guide.md) describes every action.

## What you see

Top to bottom, in one pane or over the window (92% wide, 90% high):

- **Header:** the worktree picker, the branch badge with ahead and behind counts, the tabs **History** and **Changes** (with the number of changed files), then **Fetch**, **Pull** and **Push** on the right with their commit counts. Below 740px the graph drops the author column, and below 620px a **Remote** toggle replaces the three buttons.
- **History** has a row of sections: Branches, Remotes, Stashes, **Commits** (the default) and Reflog.
  - Commits is the graph: 26px rows with colored lanes (240px at most), ref labels, subject, author, short hash and date. The current branch's label has a check, and branches in another worktree have a folder icon.
  - A selected commit opens a drawer below the graph, with a divider you can drag: subject, hash, author, actions, then its files. A file opens its diff.
  - The other sections are filterable lists with an action bar below them.
- **Changes:** on the left, cards for conflicts, unstaged and staged files, grouped by folder in 24px rows. On the right, the selected file's diff in 20px rows. Below, the commit form with a split **Commit** button.
- **Footer:** the branch, the staged count, the last message, **Undo...** once there is something to undo, and read times.

Two palettes follow Herdr's theme: dark Pastel Graphite (`#131619` background, `#e6e7e9` text, `#8ab4f8` accent, `#36453a` added, `#46383c` removed) and light Pastel Paper (`#f6f6f4`, `#2f3237`, `#3d6fd8`, `#e1efe2`, `#f5e3e7`). Diff lines are syntax-colored, and changed words are marked.

## How it behaves

- **Following:** it shows the repository of the focused terminal's folder. On a switch the old view stays, without reacting to clicks, until the new one has loaded.
- **Refreshing:** it watches the repository's folders and also checks Changes every 20 seconds. A refresh never empties what is on screen.
- **Staging:** double-click a file or folder. Hovering over a block of the diff shows **Stage** and **Discard...** on it, and dragging over lines selects only those.
- **Checkout:** double-click a branch or commit. A dialog asks whether to keep, stash or discard local changes.
- **Commit menu:** right-click a commit for checkout, branch, tag, reset, cherry-pick, revert, rebase and copy actions. Ctrl+click two commits to compare them.
- **Conflicts:** a dialog offers two ways, an agent or by hand. By hand there is a list with a button per side, and a three-pane merge tool.
- **Agent states,** shown only for an agent Gitstave started: while it works, Changes shows how many files it has resolved and the worktree is locked for other writes. When it asks something, **Open agent** goes to its terminal. When it is done, Gitstave checks Git and asks you to review before **Continue**. If it stops, you can take over by hand.
- **Keys:** `1` and `2` switch tabs, `[` and `]` step through the sections, `s` and `u` stage and unstage, `/` searches, `Escape` goes back.

## Built from

- **One mod,** `mods/gitstave/`, with `"place": "none"`, `"focusable": true` and two command palette entries: `mod.open` for History and `pane.split` for Changes. No layout.
- **Git layer,** the `.js` files at the top of the folder, without any UI: `git.js` runs everything through `exec` with argument arrays. `history.js`, `changes.js`, `branches.js`, `remote.js`, `stashes.js`, `conflicts.js` and `undo.js` read and write. `watch.js` turns folder events into refreshes.
- **UI,** in `ui/`: `app.js` is the controller with all state, and the `*-view.js` files draw it with `gpui-kit` and `gpui-base`.
- **Itself, again:** the Changes row menu and the merge tool are overlays that run the same mod with a `mode` prop and answer through `shared()`.
- **From `herdr`:** `exec`, `hc`, `run`, `spaces`, `panes`, `terminals`, `shared`, `watchFolder`, `openOverlay`, `theme`, `settings` and `localStorage`.
- **Programs:** `git`; `powershell.exe` or `open` to open files; `code` for external diffs; `hc` to run an agent.
- **`gpui-shell.json`** grants writing to the mod's own `.patches` folder and to the clipboard.
- **Optional:** the Better Icons mod for file icons.
- **`keys.json`:** `Ctrl+Shift+G` opens it.

## Watch out

- The folder must be called `gitstave`: icons, settings and patches are found by that path.
- `exec` has no stdin, so patches reach `git apply` through files in `.patches`.
- Never call `cx.notify()` or `cx.spawn()` inside render or a virtual list's row builder, and attach row clicks to the list, not to its rows.
- Herdr interrupts a long render, so syntax coloring runs in slices.
- Every write must check again, right before it runs, that HEAD, the index and the chosen files are still what the person saw.
- Paths on Windows arrive with backslashes, mixed case and `\\?\` prefixes. Git for Windows also rewrites arguments that look like Unix paths.
- `herdr-app check` draws a placeholder only. It does not prove that the real views work.
- A diff is cut at 4,000 lines or 512 KB. Pictures over 32 MB or 50 megapixels are not drawn.
- Spaces on other machines are not supported. Linux is untested.

## Done when

- `herdr-app check mods/gitstave` passes, and so do the test suites in [test/README.md](test/README.md).
- Both command palette entries open Gitstave on the focused terminal's repository, and focusing a terminal in another repository switches it.
- Staging one block of a file with two changed blocks leaves the other one unstaged.
- A commit made in a terminal appears in the graph without pressing Refresh.
- A write is refused when the file changed after its diff was drawn.
- A merge with conflicts opens the dialog, and **Continue** appears only once every file is resolved.
- Switching Herdr between light and dark repaints Gitstave without a restart.
