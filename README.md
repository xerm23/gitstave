# Gitstave

A Git client that lives inside the [Herdr](https://herdr.dev) desktop app: a commit graph, staging down to single lines, branches, worktrees, stashes, and a merge tool that can hand conflicts to your coding agent.

![Gitstave showing a commit graph with a commit's details below it](preview.png)

## Install

You need the Herdr desktop app and Git, on Windows or macOS.

**Let your agent do it.** Paste this into any coding agent in Herdr:

```text
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/xerm23/gitstave
Follow its docs/install.md.
```

**Or do it by hand.** Clone the repository and copy one folder:

```sh
# macOS
git clone https://github.com/xerm23/gitstave.git
mkdir -p ~/.config/herdr-app/mods
cp -R gitstave/mods/gitstave ~/.config/herdr-app/mods/
herdr-app check ~/.config/herdr-app/mods/gitstave
```

```powershell
# Windows (PowerShell)
git clone https://github.com/xerm23/gitstave.git
New-Item -ItemType Directory -Force "$HOME/.config/herdr-app/mods" | Out-Null
Copy-Item -Recurse -Force gitstave/mods/gitstave "$HOME/.config/herdr-app/mods/"
herdr-app check "$HOME/.config/herdr-app/mods/gitstave" | Out-Host
```

Herdr picks it up at once, with no restart and no build step. Updating, removing, a keyboard shortcut and troubleshooting are in [docs/install.md](docs/install.md).

## First steps

1. In Herdr, open a space on a Git repository.
2. Open the command palette (the search box at the top left) and run **Gitstave: History**. It opens over your window. **Gitstave: Local Changes** opens beside your terminal instead.
3. Click a commit to see its files, and a file to see its diff. Right-click a commit for everything you can do with it.
4. Press `2` for Changes. Double-click a file to stage it, or hover over a block in its diff to stage only that part. Write a subject and press **Commit**.

Gitstave follows the terminal you work in, so it always shows the repository you are in.

## What it does

![The Changes tab with staged and unstaged files and a diff](docs/changes.png)

- **History:** a commit graph of all branches, tags and worktrees. Search by message, author, path or changed content, and compare any two commits.
- **Changes:** stage, unstage or discard files, blocks or single lines. Syntax colors, side-by-side diffs, and before and after pictures for images.
- **Commits:** amend, fixup, sign off, skip hooks, commit and push in one step, or let an agent write the message.
- **Branches, tags and remotes:** create, rename, delete, track, publish, and force push after a review. Checking out can keep, stash or discard your local changes.
- **Rewriting:** interactive rebase, cherry-pick, revert and reset, with **Undo...** for the last action.
- **Conflicts:** pick a side for each file, use the three-pane merge tool, or hand the conflicts to an agent and review the result.
- **Worktrees:** see which branch is checked out where, and switch between worktrees or open one in a new space.

The [guide](docs/guide.md) describes every screen and action.

## Keys

| Key | Action |
| --- | --- |
| `1` / `2` | History / Changes |
| `[` / `]` | Previous / next History section |
| `Up` / `Down`, `Enter` | Move, open the selected row |
| `/` | Search or filter |
| `s` / `u` | Stage / unstage the selected files |
| `Delete` (`Backspace` on macOS) | Discard the selected files, after a confirmation |
| `c` | Write the commit message |
| `Ctrl+R` | Refresh |
| `Escape` | Go back |

The keys work once Gitstave has the focus: click anywhere in it. All of them are in the [guide](docs/guide.md#keyboard).

## Settings

Gitstave follows Herdr's light or dark theme. To pin a palette, change colors, or set the agent's task or the external diff tool, edit `settings` in the installed `mods/gitstave/mod.json`. See [Theme](docs/guide.md#theme) and [Other settings](docs/guide.md#other-settings).

## What it runs

- `git`, in the repository you are looking at. Your hooks run as usual.
- `powershell.exe` on Windows or `open` on macOS, to open files, folders and links. The external diff opens in VS Code unless you choose another tool.
- A coding agent, only when you ask for one: to resolve conflicts or to write a commit message. It gets the conflicted repository or your staged diff.

It has no telemetry and makes no network requests of its own. Fetch, pull and push go through your Git, with your credentials.

## Limits

- Linux is untested, and opening files in other programs may not work there.
- Only spaces on this computer work, not those on other machines.
- It is developed against Herdr 0.1.21 and Git 2.42 to 2.56. Older versions may work.

## Development

Plain JavaScript, with no packages and no build. The mod is in `mods/gitstave/`. [AGENTS.md](AGENTS.md) covers the architecture, commands and rules for changes, and [test/README.md](test/README.md) the test suites. Issues and pull requests are welcome.

## License

[MIT](LICENSE). Some files come from other projects under their own licenses, listed in [NOTICE.md](mods/gitstave/NOTICE.md).
