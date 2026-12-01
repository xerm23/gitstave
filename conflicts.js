// Uses the Changes queue and review token for index and worktree edits.
// A conflict workspace remembers its paths, but Git owns their stages and Undo.
import { readTextFile, window } from "herdr";
import { mkdir, unlink, writeFile } from "fs/promises";
import { currentCheck, enqueueGit, gitQueueKey, MAX_DIFF_BYTES, MAX_DIFF_LINES, operationKey, PATCH_DIR, readChanges, staleReason, validPath } from "./changes.js";
import { git, gitError, READ } from "./git.js";
import { replaceConflictBlock, startConflictParse } from "./conflict-blocks.js";

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const present = (id) => oid.test(id) && !/^0+$/.test(id);
const flags = [...READ, "--literal-pathspecs"];
const undoAlias = 'alias.gitstave-undo=!f() { printf "%s\\0" "$@" | git update-index -z --index-info; }; f';
const markerPattern = "^(<{3,}|[|]{3,}|={3,}|>{3,})([[:space:]]|$)";
const moved = new Error("The conflict workspace changed before the write.");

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

async function conflictMarkers(repo, path) {
  const res = await git(repo.root, [...flags, "grep", "--no-index", "--no-exclude-standard", "-I", "-l",
    "-E", "-e", markerPattern, "--", path]);
  if (res.code !== 0 && res.code !== 1) throw new Error(gitError(res));
  return res.code === 0;
}

/** Writes only the reviewed path, and only while the workspace still owns it.
 *  Undo restores index stages before recreating the worktree conflict.
 *  A block write changes the worktree alone and refuses a changed worktree file.
 *  For Merge tool, the queue covers review and terminal launch only.
 */
export function writeConflict(repo, reviewed, path, action, options, isCurrent) {
  const result = (code, message, changes, extra) => ({ ok: code === "ok", code, message, changes, ...extra });
  const current = currentCheck(isCurrent);
  return enqueueGit(gitQueueKey(repo), async () => {
    const stale = (changes, reason) => result("stale", reason ?? "The conflict changed. Review the file again.", changes);
    if (!current()) return stale(null);
    if (!safePath(path) || !reviewed || !["side2", "side3", "keep", "delete", "mark", "undo", "block", "tool"].includes(action)) {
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
    const checkout = (side) => exec(["checkout-index", "-f", `--stage=${side}`, "--", path]);
    const add = () => exec(["add", "--", path]);
    const remove = () => exec(["rm", "-f", "--", path]);
    async function exec(args) {
      if (!current()) throw moved;
      const res = await git(repo.root, [...flags, ...args]);
      if (res.code !== 0) throw new Error(gitError(res));
    }
    try {
      if (action === "undo") {
        const zero = "0".repeat(file.stages[0].id.length);
        await exec(["-c", undoAlias, "gitstave-undo", `0 ${zero}\t${path}`,
          ...file.stages.map(({ mode, id, stage }) => `${mode} ${id} ${stage}\t${path}`)]);
        if (side2 && side3) await exec(["checkout", "-m", "--", path]);
        else if (side2 || side3) await checkout(side2 ? 2 : 3);
      } else if (action === "block") {
        const text = await readConflictText(repo, file);
        if (text === null || text !== options?.text) return stale(before);
        const { block, choice } = options;
        const next = block && replaceConflictBlock(text, block, choice);
        if (typeof next !== "string" || !await applyBlock(repo, path, text, next, current)) return stale(before);
      } else if (action === "tool") {
        if (typeof options?.openTool !== "function") return result("invalid", "A Herdr terminal is needed to open Merge tool.", before);
        if (!current()) return stale(before, moved.message);
        options.openTool(["git", "--literal-pathspecs", "mergetool", "--no-prompt", "--", path]);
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
      return error === moved ? stale(after, moved.message) : result("git-error", String(error?.message ?? error), after);
    }
  });
}
