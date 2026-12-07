// Uses the Changes queue and review token for index and worktree edits.
// A conflict workspace remembers its paths, but Git owns their stages and Undo.
import { readTextFile, window } from "herdr";
import { mkdir, unlink, writeFile } from "fs/promises";
import { currentCheck, enqueueGit, gitQueueKey, MAX_DIFF_BYTES, MAX_DIFF_LINES, operationKey, PATCH_DIR, readChanges, staleReason, validPath, worktreePathProblem, worktreeState } from "./changes.js";
import { git, gitError, HOOK_TIMEOUT_MS, READ } from "./git.js";
import { replaceConflictBlock, startConflictParse } from "./conflict-blocks.js";

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const present = (id) => oid.test(id) && !/^0+$/.test(id);
const flags = [...READ, "--literal-pathspecs"];
const undoAlias = 'alias.gitstave-undo=!f() { printf "%s\\0" "$@" | git update-index -z --index-info; }; f';
const markerPattern = "^(<{3,}|[|]{3,}|={3,}|>{3,})([[:space:]]|$)";
const moved = new Error("The conflict workspace changed before the write.");
// Finds VS Code's command for the merge editor: on PATH, or in the macOS app.
const codeAlias = 'alias.gitstave-code=!f() { command -v code 2>/dev/null && return; '
  + 'p="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"; test -x "$p" && echo "$p"; }; f';
const shellQuote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

/** The merge tool Merge tool opens: the configured `merge.tool`, else VS
 *  Code's merge editor when its command is found, else null (Git would fall
 *  back to vimdiff in a terminal). `{ kind: "configured", name }` or
 *  `{ kind: "code", exe }`. */
export async function mergeToolChoice(repo) {
  const configured = await git(repo.root, [...READ, "config", "--get", "merge.tool"]);
  const name = configured.code === 0 ? configured.stdout.trim() : "";
  if (name) return { kind: "configured", name };
  const found = await git(repo.root, ["-c", codeAlias, "gitstave-code"]);
  const exe = found.code === 0 ? found.stdout.split(/\r?\n/)[0].trim() : "";
  return exe ? { kind: "code", exe } : null;
}

/** The terminal command for one path. Git writes the three versions to a
 *  temporary folder rather than beside the file and keeps no backup, so an
 *  operation aborted while the tool is open leaves nothing in the worktree. */
export function mergeToolArgv(choice, path) {
  const common = ["-c", "mergetool.keepBackup=false", "-c", "mergetool.writeToTemp=true"];
  const code = choice.kind === "code" ? ["-c", `mergetool.gitstave-code.cmd=${shellQuote(choice.exe)} --wait --merge "$REMOTE" "$LOCAL" "$BASE" "$MERGED"`,
    "-c", "mergetool.gitstave-code.trustExitCode=false"] : [];
  return ["git", ...common, ...code, "--literal-pathspecs", "mergetool", "--no-prompt",
    ...(choice.kind === "code" ? ["--tool=gitstave-code"] : []), "--", path];
}

function safePath(path) {
  return validPath(path) && (window()?.platform !== "windows" || !/[\\:]/.test(path));
}

function stageRecords(text) {
  const byPath = new Map();
  for (const record of text.split("\0")) {
    const row = /^(\d{6}) ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(record);
    if (!row || !present(row[2])) continue;
    const [, mode, id, stage, path] = row;
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push({ mode, id, stage: Number(stage) });
  }
  return byPath;
}

const gitPath = (repo, path) => `${repo.gitDir}/${path}`;
const filePath = (repo, path) => `${repo.root}/${path}`;

export async function conflictSideNames(repo, changes) {
  const op = changes.operation;
  const rebase = op?.name === "rebase";
  const incoming = rebase
    ? await readTextFile(gitPath(repo, "REBASE_HEAD")).catch(() => null)
      ?? await readTextFile(gitPath(repo, "rebase-apply/original-commit")).catch(() => null)
    : op?.target;
  const resolve = async (value, fallback) => {
    const id = String(value ?? "").trim().split(/\s+/)[0];
    if (!present(id)) return fallback;
    const res = await git(repo.root, [...READ, "name-rev", "--name-only", "--no-undefined",
      "--refs=refs/heads/*", "--refs=refs/remotes/*", id]).catch(() => null);
    const name = res?.code === 0 ? res.stdout.trim() : "";
    return name && !/[~^]/.test(name) ? name : id.slice(0, 8);
  };
  return Promise.all([
    rebase ? resolve(op.target, "Rebase destination") : changes.branch || changes.head?.slice(0, 8) || "Current branch",
    resolve(incoming, rebase ? "Replayed commit" : "Incoming changes"),
  ]);
}

export async function readConflicts(repo, changes, paths) {
  if (!changes.conflictCount && !paths.length) return [];
  const current = new Map(changes.groups.conflicts.map((entry) => [entry.path, entry]));
  let undo;
  if (paths.some((path) => !current.has(path))) {
    const res = await git(repo.root, [...flags, "ls-files", "--resolve-undo", "-z"]);
    if (res.code !== 0) throw new Error(gitError(res));
    undo = stageRecords(res.stdout);
  }
  return [...new Set([...current.keys(), ...paths])].map((path) => {
    const entry = current.get(path);
    const stages = entry ? Object.values(entry.stages).map((id, i) => ({
      mode: entry.conflictModes?.[i] ?? (entry.submodule ? "160000" : null), id, stage: i + 1,
    })).filter(({ id }) => present(id)) : undo?.get(path) ?? [];
    return {
      path, stages, code: entry?.conflict ?? null, resolved: !entry,
      submodule: Boolean(entry?.submodule) || stages.some(({ mode }) => mode === "160000"),
      undo: !entry && stages.length > 0,
      fileMode: entry?.worktreeMode,
    };
  });
}

export async function readConflictText(repo, file) {
  if (!safePath(file.path) || file.resolved || file.submodule || !/^100/.test(file.fileMode ?? "")) return null;
  return readTextFile(filePath(repo, file.path)).catch(() => null);
}

/** The selected worktree file has a digest even if it has no text preview.
 *  Pair the displayed text with the bytes reviewed by whole-file actions. */
export async function readConflictPreview(repo, file) {
  if (!safePath(file.path) || file.resolved || file.submodule) return null;
  const problem = await worktreePathProblem(repo, [file.path]);
  if (problem) throw new Error(problem);
  const digest = (await worktreeState(repo, [file.path]))[file.path];
  const text = digest && !digest.startsWith("link:") ? await readConflictText(repo, file) : null;
  if (text !== null && (await worktreeState(repo, [file.path]))[file.path] !== digest) {
    throw new Error("The conflict changed while opening its preview. Select the file again.");
  }
  return { digest, text };
}

/** The digest an Undo confirmation is about: the file it will overwrite. */
export async function readConflictDigest(repo, file) {
  const problem = await worktreePathProblem(repo, [file.path]);
  if (problem) throw new Error(problem);
  return (await worktreeState(repo, [file.path]))[file.path];
}

/** What the merge tool is built from, in working-tree form (checkout
 *  filters applied, so line endings match the file): Git's conflict file
 *  from AUTO_MERGE, null when Git did not record one, and the two sides
 *  (stages 2 and 3). `text` and `digest` are the working file's, as
 *  `readConflictPreview` gives them. */
export async function readMergeSources(repo, file) {
  const snapshot = await readConflictPreview(repo, file);
  if (!snapshot || typeof snapshot.text !== "string") return null;
  const stage = (n) => file.stages.find((entry) => entry.stage === n)?.id;
  const blob = async (args) => {
    const res = await git(repo.root, [...READ, "cat-file", "--filters", ...args]).catch(() => null);
    return res?.code === 0 && res.stdout.length <= MAX_DIFF_BYTES ? res.stdout : null;
  };
  const [original, ours, theirs] = await Promise.all([
    blob([`AUTO_MERGE:${file.path}`]),
    stage(2) ? blob([`--path=${file.path}`, stage(2)]) : null,
    stage(3) ? blob([`--path=${file.path}`, stage(3)]) : null,
  ]);
  return { ...snapshot, original, ours, theirs };
}

export const MERGE_LIMITS = { maxBytes: MAX_DIFF_BYTES, maxLines: MAX_DIFF_LINES };

export function startConflictPreview(text) {
  return startConflictParse(text, { maxBytes: MAX_DIFF_BYTES, maxLines: MAX_DIFF_LINES });
}

function quotePatchPath(prefix, path) {
  return JSON.stringify(prefix + path).replace(/\\u00([0-9a-f]{2})/g, (_, hex) =>
    "\\" + parseInt(hex, 16).toString(8).padStart(3, "0"));
}

function patchLines(text, prefix) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return {
    count: lines.length,
    body: lines.map((line) => prefix + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n")).join(""),
  };
}

async function applyBlock(repo, path, before, after, current) {
  if (!PATCH_DIR) throw new Error("The app home could not be resolved for the patch directory.");
  const oldPath = quotePatchPath("a/", path), newPath = quotePatchPath("b/", path);
  const from = patchLines(before, "-"), to = patchLines(after, "+");
  const patch = `diff --git ${oldPath} ${newPath}\n--- ${oldPath}\n+++ ${newPath}\n`
    + `@@ -1,${from.count} +${to.count ? 1 : 0},${to.count} @@\n${from.body}${to.body}`;
  const file = `${PATCH_DIR}/gitstave-conflict-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.patch`;
  try {
    await mkdir(PATCH_DIR, { recursive: true });
    await writeFile(file, patch, "utf8");
    if (await worktreePathProblem(repo, [path])) return false;
    if (!current()) return false;
    const res = await git(repo.root, [...flags, "-c", "apply.ignoreWhitespace=no", "apply", "--whitespace=nowarn", file]);
    if (res.code !== 0) return false;
    return true;
  } finally {
    try { await unlink(file); } catch {}
  }
}

async function workingDigest(repo, path) {
  const res = await git(repo.root, [...flags, "hash-object", "--no-filters", "--", path]);
  if (res.code !== 0) throw new Error(gitError(res));
  return res.stdout.trim();
}

async function generatedConflict(repo, file, digest, hasBothSides) {
  if (digest === null) return true;
  // Changing the executable bit alone is not an edit of the content.
  digest = digest.replace(/^executable:/, "");
  // ort records the original conflicted worktree in AUTO_MERGE. In a
  // one-sided conflict Git leaves the surviving side in the worktree.
  const source = hasBothSides ? `AUTO_MERGE:${file.path}`
    : file.stages.find(({ stage }) => stage !== 1)?.id;
  if (!source || !present(digest)) return false;
  // Compare the exact bytes after checkout filters, including CRLF. A clean
  // filter on the working copy could hide edits the user wants to keep.
  const command = 'alias.gitstave-conflict-digest=!f() { '
    + '{ MSYS2_ARG_CONV_EXCL="--path=;AUTO_MERGE:" git cat-file --filters "--path=$1" "$2" || printf "Cannot read the conflict source.\\n" >&2; } '
    + '| git hash-object --stdin; }; f';
  const res = await git(repo.root, [...flags, "-c", command, "gitstave-conflict-digest", file.path, source]);
  return res.code === 0 && !res.stderr && res.stdout.trim() === digest;
}

async function conflictMarkers(repo, path) {
  const res = await git(repo.root, [...flags, "grep", "--no-index", "--no-exclude-standard", "-I", "-l",
    "-E", "-e", markerPattern, "--", path]);
  if (res.code !== 0 && res.code !== 1) throw new Error(gitError(res));
  return res.code === 0;
}

/** Writes only the reviewed path, and only while the workspace still owns it.
 *  File writes refuse obstructed parents, directory targets, and a file on
 *  disk whose name differs in case and belongs to another path. Undo checks
 *  this before restoring index stages as well as before recreating the file.
 *  Whole-file replacements require the preview digest, and ask before
 *  overwriting content that differs from Git's generated file. Undo always
 *  asks, and takes the digest its confirmation was about.
 *  A block or merge write changes the worktree alone and refuses a changed
 *  worktree file.
 *  For Merge tool, the queue covers review and terminal launch only.
 */
export function writeConflict(repo, reviewed, path, action, options, isCurrent) {
  const result = (code, message, changes, extra) => ({ ok: code === "ok", code, message, changes, ...extra });
  const current = currentCheck(isCurrent);
  return enqueueGit(gitQueueKey(repo), async () => {
    const stale = (changes, reason) => result("stale", reason ?? "The conflict changed. Review the file again.", changes);
    if (!current()) return stale(null);
    if (!safePath(path) || !reviewed || !["side2", "side3", "keep", "delete", "mark", "undo", "block", "merge", "tool"].includes(action)) {
      return result("invalid", "Select a reviewed conflict and action.", null);
    }
    const before = await readChanges(repo).catch(() => null);
    if (!before) return result("git-error", "Could not read the worktree.", null);
    const reason = staleReason(repo, reviewed, before, action === "undo" ? [] : [`conflict:${path}`]);
    if (reason || operationKey(reviewed.operation) !== operationKey(before.operation)) return stale(before, reason);
    const files = await readConflicts(repo, before, [path]).catch((error) => error);
    if (!Array.isArray(files)) return result("git-error", String(files?.message ?? files), before);
    const file = files.find((entry) => entry.path === path);
    if (file.submodule) return result("invalid", "Resolve this submodule in the terminal.", before);
    if (action === "undo" ? !file.undo : file.resolved) return stale(before);
    const side2 = file.stages.some(({ stage }) => stage === 2);
    const side3 = file.stages.some(({ stage }) => stage === 3);
    const checkout = (side) => exec(["checkout-index", "-f", `--stage=${side}`, "--", path], { fileWrite: true });
    const add = () => exec(["add", "--", path], { fileWrite: true });
    const remove = () => exec(["rm", "-f", "--", path], { fileWrite: true });
    let obstruction, rejected;
    async function checkPath() {
      if (!current()) throw moved;
      obstruction = await worktreePathProblem(repo, [path]);
      if (obstruction) throw new Error(obstruction);
    }
    // Every one of these writes the index, which runs post-index-change.
    async function exec(args, { fileWrite = false } = {}) {
      if (fileWrite) await checkPath();
      if (!current()) throw moved;
      let res;
      try {
        res = await git(repo.root, [...flags, ...args], { timeout: HOOK_TIMEOUT_MS });
      } catch (error) {
        rejected = true;
        throw error;
      }
      if (res.code !== 0) throw new Error(gitError(res));
    }
    try {
      const replacesFile = (action === "delete" && !(side2 && side3))
        || (action === "side2" && side2) || (action === "side3" && side3);
      const recreatesFile = action === "keep" && side2 !== side3 && file.fileMode === "000000";
      if (replacesFile || recreatesFile) {
        await checkPath();
        const confirmed = options && Object.prototype.hasOwnProperty.call(options, "confirmed");
        const now = (await worktreeState(repo, [path]))[path];
        if (now !== (confirmed ? options.confirmed : options?.digest)) return stale(before);
        if (!confirmed && replacesFile && now !== null) {
          if (!await generatedConflict(repo, file, now, side2 && side3)) {
            return result("overwrite", `${path} differs from Git's original conflict.`, before, { digest: now });
          }
          await checkPath();
          if ((await worktreeState(repo, [path]))[path] !== now) return stale(before);
        }
      }
      if (action === "undo") {
        await checkPath();
        if ((await worktreeState(repo, [path]))[path] !== options?.confirmed) return stale(before);
        const zero = "0".repeat(file.stages[0].id.length);
        await exec(["-c", undoAlias, "gitstave-undo", `0 ${zero}\t${path}`,
          ...file.stages.map(({ mode, id, stage }) => `${mode} ${id} ${stage}\t${path}`)]);
        if (side2 && side3) await exec(["checkout", "-m", "--", path], { fileWrite: true });
        else if (side2 || side3) await checkout(side2 ? 2 : 3);
      } else if (action === "block") {
        await checkPath();
        const text = await readConflictText(repo, file);
        if (text === null || text !== options?.text) return stale(before);
        const { block, choice } = options;
        const next = block && replaceConflictBlock(text, block, choice);
        if (typeof next !== "string" || !await applyBlock(repo, path, text, next, current)) return stale(before);
      } else if (action === "merge") {
        // The merge tool's whole result, over the text it was built from.
        await checkPath();
        const text = await readConflictText(repo, file);
        if (text === null || text !== options?.text || typeof options.result !== "string") return stale(before);
        if (options.result !== text && !await applyBlock(repo, path, text, options.result, current)) return stale(before);
      } else if (action === "tool") {
        if (typeof options?.openTool !== "function") return result("invalid", "A Herdr terminal is needed to open Merge tool.", before);
        await checkPath();
        const choice = await mergeToolChoice(repo);
        if (!choice) return result("invalid", "No merge tool is set up: set merge.tool in Git or install VS Code.", before);
        if (!current()) throw moved;
        options.openTool(mergeToolArgv(choice, path));
        return result("ok", "", null);
      } else if (action === "delete" && !(side2 && side3)) {
        await remove();
      } else if (action === "keep" && side2 !== side3) {
        if (file.fileMode === "000000") await checkout(side2 ? 2 : 3);
        await add();
      } else if ((action === "side2" && side2) || (action === "side3" && side3)) {
        await checkout(action === "side2" ? 2 : 3);
        await add();
      } else if (action === "mark") {
        await checkPath();
        const confirmed = options?.confirmed;
        if (confirmed !== undefined) {
          if (!/^100/.test(file.fileMode) || confirmed !== await workingDigest(repo, path)) return stale(before);
        } else if (/^100/.test(file.fileMode) && await conflictMarkers(repo, path)) {
          const digest = await workingDigest(repo, path);
          return result("markers", "This file still contains conflict markers.", before, { digest });
        }
        if (file.fileMode === "000000") await remove();
        else await add();
      } else {
        return result("invalid", "That resolution is unavailable for this conflict.", before);
      }
      return result("ok", "", await readChanges(repo));
    } catch (error) {
      const after = await readChanges(repo).catch(() => null);
      if (error === moved || obstruction) return stale(after, obstruction ?? moved.message);
      if (rejected) return result("unknown", "The conflict action result is unknown. Git may still be running.", after);
      return result("git-error", String(error?.message ?? error), after);
    }
  });
}
