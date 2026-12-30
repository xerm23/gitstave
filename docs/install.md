# Installing Gitstave

For people and for the agents that install it for them. The mod is one folder,
[`mods/gitstave/`](../mods/gitstave). It has no dependencies and no build step.

`<home>` below is Herdr's app home: `$HERDR_APP_HOME` when that is set, else
`~/.config/herdr-app` (on Windows `%USERPROFILE%\.config\herdr-app`).

## Before you start

- The Herdr **desktop app** is installed and has been started once. Check with
  `herdr-app --version`. The Herdr TUI does not run mods.
- `git --version` works in a normal terminal.
- Windows or macOS. On Linux Gitstave is untested, and opening files in other
  programs may not work.

## What to tell the person first

Herdr asks agents to say what a mod can do before adding it:

- It runs `git` in the repository on screen, including writes, pushes and
  history rewrites the person asks for. Repository hooks run as usual.
- It runs `powershell.exe` (Windows) or `open` (macOS) to open files, folders
  and links, and VS Code or the configured tool for an external diff.
- It uses `hc` to start and message a coding agent, only when the person picks
  that for conflicts or a commit message.
- It makes no network requests of its own, only Git's.
- Outside the repository it writes only to `<home>/mods/gitstave/.patches`
  (short-lived patch files and image copies) and Herdr's own mod storage. It
  also reads `<home>/mods/better-icons` when that mod is installed.

## Install

1. Clone the repository somewhere outside `<home>`:

   ```sh
   git clone https://github.com/xerm23/gitstave.git
   ```

2. If `<home>/mods/gitstave` already exists, it is an earlier copy: follow
   [Update](#update) instead.
3. Copy the folder `mods/gitstave` to `<home>/mods/gitstave`.
   - Keep the folder name `gitstave`. The code refers to
     `mods/gitstave/...`, so a renamed copy does not work.
   - Copy it, do not link it: icons may not load through a symlink.
   - Leave the rest of the repository out, `RECIPE.md` and `preview.png`
     included.
4. Check it. This must print `check passed` and exit with 0:

   ```sh
   herdr-app check <home>/mods/gitstave
   ```

   In PowerShell add `| Out-Host`. Without it PowerShell does not wait for
   the result, and `$LASTEXITCODE` is not set.

5. Offer the shortcut in [`keys.json`](../keys.json): `Ctrl+Shift+G` opens
   Gitstave over the window. Merge it into the `global` section of
   `<home>/keys.json`. If that key is taken, ask before replacing it, or use
   another one.

   ```json
   "ctrl-shift-g": "mod.open:gitstave"
   ```

6. Tell the person how to open it: **Gitstave: History** or **Gitstave: Local
   Changes** in the command palette, in a space on a Git repository.

No layout needs a change (`"place": "none"`), and Herdr does not need a
restart.

## Update

1. Run `git pull` in the clone.
2. Note the `settings` object in `<home>/mods/gitstave/mod.json`. It holds the
   person's colors, agent task and diff tool.
3. Copy `mods/gitstave` over `<home>/mods/gitstave`, then put those `settings`
   values back into the new `mod.json`. Keep everything else from the new file.
4. Delete `.js` files in the installed folder that the repository no longer
   has.
5. Run the check from step 4 of the install. An open Gitstave reloads itself.

## Remove

Delete `<home>/mods/gitstave` and the `mod.open:gitstave` line in
`<home>/keys.json`. `<home>/data/gitstave` holds its cached views and can go
too. Your repositories are not affected.

## If something is wrong

| What you see | What to do |
| --- | --- |
| No Gitstave entries in the command palette | Check that `<home>/mods/gitstave/mod.json` exists, not `<home>/mods/gitstave/gitstave/mod.json`, and run the check |
| The mod shows an error or an old version | `herdr-app status` lists mod errors. A broken copy keeps the last working version running |
| Icons are missing | The folder is a symlink or was renamed. Copy it again as `gitstave` |
| It shows no repository | Focus a terminal inside a Git repository. Spaces on other machines are not supported |
| Files open in the wrong diff tool | Set `diffTool`, see [Other settings](guide.md#other-settings) |
