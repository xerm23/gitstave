import { readTextFile, appHome, window } from "herdr";
import { git, run } from "../git.js";
import { PATCH_DIR, validPath } from "../changes.js";
import { mkdir } from "fs/promises";

const onWindows = () => window()?.platform === "windows";
const psLiteral = value => "'" + String(value).replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&") + "'";
const REVEAL_FOLDERS = 5;
const inside = (dir, rel) => dir.replace(/[\\/]+$/, "") + "/" + rel;

export async function diffToolSetting() {
  const raw = await readTextFile(appHome() + "/mods/gitstave/mod.json");
  return JSON.parse(raw || "{}").settings?.diffTool?.trim() || "code";
}

export async function openWithDefault(path) {
  const result = onWindows()
    ? await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Invoke-Item -LiteralPath " + psLiteral(path) + " -ErrorAction Stop"])
    : await run("open", [path]);
  return result.code === 0 ? null : result.stderr || "Could not open the file.";
}

export async function openWebUrl(url) {
  if (!onWindows()) return openWithDefault(url);
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Start-Process -FilePath " + psLiteral(url) + " -ErrorAction Stop"]);
  return result.code === 0 ? null : result.stderr || "Could not open the commit in the browser.";
}

export async function revealPaths(root, paths, { deleted = [] } = {}) {
  const single = paths.length === 1;
  const existing = [], folders = new Set();
  for (const path of new Set(paths)) {
    if (!validPath(path)) return "Invalid file path.";
    if (!deleted.includes(path) && (!onWindows() || single)) {
      existing.push(inside(root, path));
    } else {
      const parts = path.split("/").slice(0, -1);
      while (parts.length) {
        const check = await git(root, ["-c", "alias.gitstave-dir=!test -d", "gitstave-dir", inside(root, parts.join("/"))]);
        if (check.code === 0) break;
        parts.pop();
      }
      folders.add(parts.length ? inside(root, parts.join("/")) : root);
    }
  }
  if (!onWindows() && existing.length && (await run("open", ["-R", ...existing])).code !== 0) {
    return "Finder could not reveal the selected files.";
  }
  if (onWindows() && existing.length) {
    const arg = '/select,"' + existing[0].replace(/\//g, "\\") + '"';
    const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Start-Process explorer.exe -ErrorAction Stop -ArgumentList " + psLiteral(arg)]);
    if (result.code !== 0) return "File Explorer could not reveal the file.";
  }
  // One Explorer window per folder: open at most REVEAL_FOLDERS of them.
  const opening = [...folders].slice(0, REVEAL_FOLDERS);
  for (const folder of opening) {
    const error = await openWithDefault(folder);
    if (error) return error;
  }
  const skipped = folders.size - opening.length;
  if (skipped > 0) return `Opened ${opening.length} folders; ${skipped} more ${skipped === 1 ? "was" : "were"} not opened.`;
  return null;
}

// The shell supplied with Git on Windows receives paths as positional
// arguments. cat-file streams binary blobs and link targets into regular
// files. "./" keeps MSYS from rewriting names such as k=/y. Blobs go
// through --filters, so both sides are in checkout form (autocrlf,
// clean/smudge, LFS) like the working file.
async function snapshot(repo, kind, name, target) {
  const script = 'alias.gitstave-snapshot=!f() { case "$1" in '
    + 'empty) : > "$3";; index) git cat-file --filters --path="./$2" ":./$2" > "$3";; '
    + 'head) git cat-file --filters --path="./$2" "$4:./$2" > "$3";; '
    + 'worktree) if test -L "$2"; then link=$(readlink "./$2" && printf .) || return 1; '
    + 'link=${link%?}; printf %s "${link%?}" > "$3"; else test -f "$2" && cat "./$2" > "$3"; fi;; esac; }; f';
  const res = await git(repo.root, ["-c", script, "gitstave-snapshot", kind, name, target, repo.head || ""]);
  if (res.code !== 0) throw new Error(res.stderr || "Could not read " + name);
}

export async function externalDiff(repo, entry) {
  if (!PATCH_DIR || !validPath(entry?.path) || (entry.origPath && !validPath(entry.origPath))
    || entry.submodule || entry.unmerged) return "This row has no comparable file versions.";
  const dir = PATCH_DIR + "/gitstave-diff-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  const name = entry.path.split("/").pop(), oldName = entry.origPath || entry.path;
  const left = inside(dir, "before-" + name), right = inside(dir, "after-" + name);
  const staged = entry.group === "staged";
  const oldKind = entry.untracked || entry.intentToAdd || (staged && (!repo.head || entry.code === "A")) ? "empty" : staged ? "head" : "index";
  const newKind = entry.code === "D" ? "empty" : staged ? "index" : "worktree";
  let handedOff = false;
  try {
    await mkdir(dir, { recursive: true });
    await snapshot(repo, oldKind, oldName, left);
    await snapshot(repo, newKind, entry.path, right);
    const tool = await diffToolSetting();
    let exe = tool, cli = "";
    if (onWindows()) {
      const found = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); (Get-Command -CommandType Application -Name "
          + psLiteral(tool) + " -ErrorAction Stop | Select-Object -First 1).Source"]);
      exe = found.stdout?.trim().replace(/\\/g, "/");
      if (found.code !== 0 || !exe) return "Could not find the configured diff tool: " + tool;
      if (/\.cmd$/i.test(exe)) {
        // Avoid passing repository filenames through a batch wrapper.
        const app = { code: "Code", "code-insiders": "Code - Insiders", cursor: "Cursor", windsurf: "Windsurf" }[exe.split("/").pop().slice(0, -4).toLowerCase()];
        if (!app) return "Configure an executable that accepts --wait --diff: " + tool;
        const base = exe.split("/").slice(0, -2).join("/");
        cli = inside(base, "resources/app/out/cli.js");
        exe = inside(base, app + ".exe");
      }
    }
    // Detach the worker's stdio. It owns both snapshots until the editor
    // exits, even if a long review outlives the host's exec timeout.
    const script = 'alias.gitstave-view=!f() { exe=$1; cli=$2; left=$3; right=$4; dir=$5; '
      + 'if ! command -v "$exe" >/dev/null && test "$exe" = code; then exe="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"; fi; '
      + 'command -v "$exe" >/dev/null || { echo "Diff executable unavailable: $exe" >&2; return 1; }; '
      + 'if test -n "$cli"; then test -f "$cli" || { echo "Editor CLI unavailable: $cli" >&2; return 1; }; set -- "$cli"; export ELECTRON_RUN_AS_NODE=1; else set --; fi; '
      + '( "$exe" "$@" --wait --diff "$left" "$right"; status=$?; rm -f "$left" "$right"; rmdir "$dir"; exit "$status" ) </dev/null >/dev/null 2>&1 & '
      + 'pid=$!; sleep 1; if ! kill -0 "$pid" 2>/dev/null; then wait "$pid"; fi; }; f';
    const opened = await git(repo.root, ["-c", script, "gitstave-view", exe, cli, left, right, dir]);
    handedOff = opened.code === 0;
    return handedOff ? null : opened.stderr || tool + " failed to launch the diff.";
  } catch (error) {
    return "Could not open the diff: " + (error?.message || error);
  } finally {
    if (!handedOff) {
      const cleanup = 'alias.gitstave-cleanup=!f() { rm -f "$1" "$2"; rmdir "$3"; }; f';
      await git(repo.root, ["-c", cleanup, "gitstave-cleanup", left, right, dir]).catch(() => {});
    }
  }
}
