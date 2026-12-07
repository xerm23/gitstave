// Stash reads and writes for the Gitstave. One stack per repository — the
// list is read through the active worktree but lives in the common Git
// directory, so linked worktrees all see the same entries; every entry is
// identified by the object Git recorded, and apply reads by that id while
// drop re-reads the whole stack and validates the captured selector against
// it, because external Git commands renumber the stack underneath a list
// that was reviewed a moment ago.
//
// Writes serialize across linked worktrees as well as coordinating with each
// worktree's own write queue: a stash mutation first takes the shared
// (common-directory) queue, then the active worktree's, so it cannot interleave
// with a stage or commit racing in either place. A successful drop records
// the removed object and remaining stack for ref-only Undo.
// Saving refuses when Git would delete an ignored or unselected file that took
// the place of a path it restores, or the edits of an assume-unchanged file
// when it resets the whole worktree. Applying refuses when Git would replace
// an ignored file, or one in a nested repository, that differs from the stash.
// Saving or dropping a stash can run reference-transaction hooks, and saving
// or applying one the post-index-change hook. A host
// rejection returns "unknown" with a fresh read of the affected state.
//
// Shapes
//
// StashEntry (listStashes): { index, selector, oid, time, message }
//   selector is Git's own "stash@{n}"; index is its number; oid is the object
//   id, the identity apply and drop validate against.
//
// StashFile (stashFiles): { path, add, del, binary, untracked }
//   one changed file of the stash, tracked (the stash tree against its first
//   parent) or saved-untracked (the third parent's tree).
//
// StashDiff (stashFileDiff): { path, untracked, kind, text, rows, added,
//   removed, truncated, note } — bounded the way the Changes preview is.
//
// Write results follow changes.js: { ok, action, code, message, changes }.
import { git, gitError, HOOK_TIMEOUT_MS, READ } from "./git.js";
import { recordDroppedStash } from "./undo-record.js";
import {
  commonQueueKey, gitQueueKey, enqueueGit, readChanges, staleReason, validPath,
  applyProblem, gitWithPaths, hiddenEditProblem, PathListError, unsavedInTheWay,
  MAX_DIFF_LINES, MAX_DIFF_BYTES,
} from "./changes.js";

const LITERAL = "--literal-pathspecs";
const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);

// The stash stack of the repository the worktree belongs to, newest first.
export async function listStashes(repo) {
  const root = repo?.root;
  if (!root) throw new Error("listStashes needs a resolved repository");
  const result = await git(root, [...READ, "stash", "list", "--format=%gd%x00%H%x00%ct%x00%gs"]);
  if (result.code !== 0) throw new Error(gitError(result, "git stash list failed"));
  const list = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [selector, oid, time, message] = line.split("\0");
    const index = /^stash@\{(\d+)\}$/.exec(selector ?? "");
    if (!index || !objectId(oid)) continue;
    list.push({
      index: Number(index[1]), selector: index[0], oid,
      time: Number(time) || 0, message: message ?? "",
    });
  }
  return { list };
}

// Both queues a stash mutation must hold: the shared directory first, then
// the active worktree, so it cannot interleave with a write racing in from
// a linked checkout or with one queued locally. On the main checkout the
// two keys are the same directory — nesting there would wait on the queue
// the outer task itself holds — so the task takes the one queue once.
function enqueueStash(repo, task) {
  const shared = commonQueueKey(repo);
  const local = gitQueueKey(repo);
  if (shared === local) return enqueueGit(shared, task);
  return enqueueGit(shared, () => enqueueGit(local, task));
}

function result(action, code, message, changes = null, extra = {}) {
  return { ok: code === "ok", action, code, message, changes, ...extra };
}

// Git can copy the entire index into a path-limited stash. Never rewrite
// unrelated entries to work around this. Recheck coverage inside the queue.
export function stashRestriction(groups, entries) {
  const paths = new Set(entries.flatMap(e => [e.path, e.origPath].filter(Boolean)));
  if (entries.some(e => e.submodule)) return "Submodules require a separate stash.";
  if (groups.staged.some(e => !paths.has(e.path) || (e.rename && !paths.has(e.origPath)))) {
    return "Select every staged change to stash.";
  }
  if (groups.staged.some(e => e.rename || e.code === "D") && groups.unstaged.some(e => paths.has(e.path))) {
    const untracked = groups.unstaged.some(e => e.untracked && paths.has(e.path));
    if (groups.unstaged.some(e => !paths.has(e.path) && (!e.untracked || untracked))) {
      return "Select all working edits with a staged rename or deletion.";
    }
  }
  return "";
}

/** The refusal shared by every `stash push`, or null: what it would delete
 *  without saving it. `rows` are all the rows the stash takes, and
 *  `whole` tells that it resets the whole worktree instead of those paths.
 *  Called in the queue right before the command. */
export async function stashProblem(repo, rows, whole) {
  try {
    const blocked = await unsavedInTheWay(repo, rows);
    if (blocked) return `Stashing would overwrite ${blocked}, which the stash does not save. Move it away first.`;
    return whole ? await hiddenEditProblem(repo, "Stashing") : null;
  } catch (error) {
    return error?.message || "Could not check the files to stash.";
  }
}

// `git stash push` hands its pathspecs to other Git commands as arguments, so
// a list in a file does not lift the command line's limit, and it fails after
// saving the stash. A long list is shortened to the folders whose rows are
// all selected: [] means the whole worktree, null that it is still too long.
function stashPathspecs(entries, selected) {
  const fits = (paths) => paths.reduce((size, path) => size + path.length + 20, 0) < 28_000;
  if (fits([...selected])) return [...selected];
  const mixed = new Set();
  for (const path of entries.flatMap((e) => [e.path, e.origPath].filter(Boolean))) {
    if (selected.has(path)) continue;
    mixed.add("");
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) mixed.add(path.slice(0, slash));
  }
  if (!mixed.size) return [];
  const short = new Set();
  for (const path of selected) {
    let at = path;
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (!mixed.has(path.slice(0, slash))) { at = path.slice(0, slash); break; }
    }
    short.add(at);
  }
  return fits([...short]) ? [...short] : null;
}

/**
 * Saves every local change of the selected paths — staged and unstaged side
 * together, and the selected untracked files — into one new stash. Refuses
 * conflicts, in-progress Git operations and unborn worktrees, and rides the
 * same review token as the other writes. All staged paths must be covered.
 * @param {{root: string, gitDir: string}} repo
 * @param {object|null} reviewed the review token from readChanges
 * @param {Array<object|string>} entries the selected rows (or their keys)
 * @param {string} [message] optional stash message
 * @param {boolean|(() => boolean)} [isCurrent] false once the worktree is no longer shown
 */
export async function createStash(repo, reviewed, entries, message = "", isCurrent) {
  const root = repo?.root;
  if (!root) throw new Error("createStash needs a resolved repository");
  const act = "stash";
  const current = typeof isCurrent === "function"
    ? () => { try { return isCurrent() !== false; } catch { return false; } }
    : () => isCurrent !== false;
  const keys = (Array.isArray(entries) ? entries : [])
    .map((entry) => (typeof entry === "string" ? entry : entry?.key))
    .filter((key) => typeof key === "string" && key.length > 0);

  return enqueueStash(repo, async () => {
    if (!current()) return result(act, "cancelled", "The worktree is no longer the selected one.");

    let before;
    try {
      before = await readChanges(repo);
    } catch (error) {
      return result(act, "git-error", error?.message ?? "Could not read the repository.");
    }

    // The same staleness guard as every other write: HEAD, the reviewed
    // index and the acted-on rows must all still be what was reviewed.
    const stale = staleReason(repo, reviewed, before, keys);
    if (stale) return result(act, "stale", stale, before);

    if (before.operation) {
      return result(act, "operation", `Finish ${before.operation.label ?? before.operation.name} before stashing.`, before);
    }
    if (before.conflictCount > 0) {
      return result(act, "conflict", "Resolve conflicts before stashing.", before);
    }
    if (before.head === null) {
      return result(act, "unborn", "A worktree without a first commit has nothing to stash against.", before);
    }

    const targets = keys.map((key) => before.entries.find((entry) => entry.key === key)).filter(Boolean);
    const restriction = stashRestriction(before.groups, targets);
    if (restriction) return result(act, "invalid", restriction, before);
    const selected = new Set(targets.flatMap(e => [e.path, e.origPath].filter(Boolean)));
    if (!selected.size) return result(act, "nothing", "Nothing to stash.", before);
    if (![...selected].every(validPath)) return result(act, "invalid", "Invalid stash path.", before);
    const text = typeof message === "string" ? message : "";
    if (text.includes("\0")) return result(act, "invalid", "The stash message cannot contain NUL.", before);
    const args = ["stash", "push"];
    const includeUntracked = before.groups.unstaged.some(e => e.untracked && selected.has(e.path));
    if (includeUntracked) args.push("--include-untracked");
    if (text.trim()) args.push("-m", text);

    // A staged deletion (including a rename source) no longer matches a Git
    // pathspec. Git can create the stash and then fail its cleanup in that
    // case. Use its staged-only or whole-worktree operation when equivalent.
    const missing = before.groups.staged.some(e => e.rename || e.code === "D");
    const paths = missing ? [] : stashPathspecs(before.entries, selected);
    if (!paths) {
      return result(act, "invalid", "Too many separate files for one stash. Select whole folders, or everything.", before);
    }
    // A whole stash cleans with a magic pathspec, which must not be literal.
    args.unshift(...READ, ...(paths.length ? [LITERAL] : []));
    // A staged-only stash reverts its own patch and leaves the rest alone.
    const staged = missing && !before.groups.unstaged.some(e => selected.has(e.path));
    if (staged) args.push("--staged");
    if (!current()) return result(act, "cancelled", "The worktree is no longer the selected one.", before);
    const blocked = await stashProblem(repo, targets, !paths.length && !staged);
    if (blocked) return result(act, "stale", blocked, before);
    if (!current()) return result(act, "cancelled", "The worktree is no longer the selected one.", before);
    let push;
    try {
      push = paths.length ? await gitWithPaths(root, args, paths, current) : await git(root, args, { timeout: HOOK_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof PathListError) return result(act, "git-error", error.message, before);
      return result(act, "unknown", "The stash save result is unknown. Git may still be running.",
        await readChanges(repo).catch(() => null));
    }
    if (!push) return result(act, "cancelled", "The worktree is no longer the selected one.", before);
    if (push.code !== 0) {
      return result(act, "git-error", gitError(push, "git stash failed"), await readChanges(repo).catch(() => null));
    }
    const changes = await readChanges(repo).catch(() => null);
    return result(act, "ok", `Stashed ${selected.size} path${selected.size === 1 ? "" : "s"}.`, changes);
  });
}

/**
 * The changed files of one stash: its tracked changes against the first
 * parent, plus the saved untracked files from the third parent when the
 * stash has one.
 */
export async function stashFiles(repo, oid) {
  const root = repo?.root;
  if (!root) throw new Error("stashFiles needs a resolved repository");
  if (!objectId(oid)) throw new Error("Invalid stash identity");
  const parents = await git(root, [...READ, "rev-list", "--parents", "-n1", oid]);
  if (parents.code !== 0) throw new Error(gitError(parents, "git rev-list failed"));
  const ids = parents.stdout.trim().split(/\s+/).slice(1);

  const files = [];
  const tracked = await git(root, [...READ, "-c", "core.quotePath=false", "diff", "--numstat", "-z", ids[0], oid]);
  if (tracked.code !== 0) throw new Error(gitError(tracked, "git diff --numstat failed"));
  files.push(...parseNumstat(tracked.stdout).map((row) => ({ ...row, untracked: false })));

  const known = new Set(files.map(f => f.path));
  const staged = await git(root, [...READ, "diff", "--numstat", "-z", ids[0], ids[1]]);
  if (staged.code !== 0) throw new Error(gitError(staged));
  for (const file of parseNumstat(staged.stdout)) {
    if (!known.has(file.path)) files.push({ ...file, indexOnly: true, untracked: false });
  }
  if (ids.length >= 3) {
    const saved = await git(root, [...READ, "-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--root", "-r", "--numstat", "-z", ids[2]]);
    if (saved.code !== 0) throw new Error(gitError(saved));
    files.push(...parseNumstat(saved.stdout).map((row) => ({ ...row, untracked: true })));
  }
  return files.sort((a, b) => String(a.path).localeCompare(String(b.path)));
}

function parseNumstat(text) {
  const rows = [];
  const fields = String(text ?? "").split("\0");
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const added = record.slice(0, first);
    const removed = record.slice(first + 1, second);
    let path = record.slice(second + 1);
    let oldPath;
    if (path === "") {
      oldPath = fields[i + 1];
      // A rename leaves the path field empty; the two names follow.
      path = fields[i + 2] ?? fields[i + 1] ?? "";
      i += 2;
    }
    if (!path) continue;
    rows.push({
      path, ...(oldPath ? { oldPath } : {}),
      add: added === "-" ? 0 : Number(added) || 0,
      del: removed === "-" ? 0 : Number(removed) || 0,
      binary: added === "-" && removed === "-",
    });
  }
  return rows;
}

/**
 * One file's saved diff, bounded the way the Changes preview is. Untracked
 * files compare the third parent's tree against the empty tree, so a saved
 * new file previews as the whole-file addition it is.
 */
export async function stashFileDiff(repo, oid, file) {
  const root = repo?.root;
  if (!root) throw new Error("stashFileDiff needs a resolved repository");
  if (!objectId(oid)) throw new Error("Invalid stash identity");
  const path = typeof file === "string" ? file : file?.path;
  if (typeof path !== "string" || !path) throw new Error("stashFileDiff needs a file path");
  const untracked = typeof file === "object" && file ? Boolean(file.untracked) : false;

  const parents = await git(root, [...READ, "rev-list", "--parents", "-n1", oid]);
  if (parents.code !== 0) throw new Error(gitError(parents, "git rev-list failed"));
  const ids = parents.stdout.trim().split(/\s+/).slice(1);

  const tip = file?.indexOnly ? ids[1] : oid;
  const paths = file?.oldPath ? [file.oldPath, path] : [path];
  let numstat;
  let patchArgs;
  if (untracked && ids.length >= 3) {
    numstat = await git(root, [...READ, LITERAL, "-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--root", "-r", "--numstat", "-z", ids[2], "--", path]);
    patchArgs = [...READ, LITERAL, "-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--root", "-r", "-p", "--unified=3", "--no-ext-diff", "--no-textconv", "--no-color", ids[2], "--", path];
  } else {
    numstat = await git(root, [...READ, LITERAL, "-c", "core.quotePath=false", "diff", "--numstat", "-z", ids[0], tip, "--", ...paths]);
    patchArgs = [...READ, LITERAL, "-c", "core.quotePath=false", "diff", "--unified=3", "--no-ext-diff", "--no-textconv", "--no-color", ids[0], tip, "--", ...paths];
  }
  if (numstat.code !== 0) throw new Error(gitError(numstat, "git diff --numstat failed"));
  const rows = parseNumstat(numstat.stdout).filter((row) => row.path === path);
  const added = rows.reduce((sum, row) => sum + row.add, 0);
  const removed = rows.reduce((sum, row) => sum + row.del, 0);
  const binary = rows.some((row) => row.binary);
  const base = { key: `${oid}:${path}`, path, untracked, added, removed };

  if (!rows.length) {
    return { ...base, kind: "empty", text: "", rows: [], truncated: false, note: "This file did not change in the stash." };
  }
  if (binary) {
    return { ...base, kind: "binary", text: "", rows: [], truncated: false, note: "Binary file: preview not shown." };
  }
  if (added + removed > MAX_DIFF_LINES) {
    return { ...base, kind: "oversized", text: "", rows: [], truncated: false,
      note: `Diff is too large to show (${added} added, ${removed} removed; limit ${MAX_DIFF_LINES} lines).` };
  }

  const trees = untracked ? [ids[2]] : [ids[0], tip];
  for (const tree of trees) {
    const sizes = await git(root, [...READ, LITERAL, "ls-tree", "-l", "-z", tree, "--", ...paths]);
    if (sizes.code !== 0) throw new Error(gitError(sizes));
    if (sizes.stdout.split("\0").some(record => Number(record.split("\t", 1)[0].trim().split(/\s+/).pop()) > 2 * 1024 * 1024)) {
      return { ...base, kind: "oversized", text: "", rows: [], truncated: false, note: "File exceeds the 2 MiB preview limit." };
    }
  }

  const patch = await git(root, patchArgs);
  if (patch.code !== 0) throw new Error(gitError(patch, "git diff failed"));
  let text = patch.stdout;
  if (text.includes("\0") || /^Binary files /m.test(text)) {
    return { ...base, kind: "binary", text: "", rows: [], truncated: false, note: "Binary file: preview not shown." };
  }
  let truncated = false;
  if (text.length > MAX_DIFF_BYTES) {
    text = text.slice(0, MAX_DIFF_BYTES);
    truncated = true;
  }
  return {
    ...base, kind: "text", text, rows: null, truncated,
    note: truncated ? `Diff cut at ${Math.round(MAX_DIFF_BYTES / 1024)} KiB.` : null,
  };
}

/**
 * Applies one stash to the active worktree, optionally restoring the staged
 * state it saved. Reads by object id. An apply that conflicts is reported
 * with Git's own words so the person can resolve them in Changes.
 */
export async function applyStash(repo, { oid, restoreIndex = false }, isCurrent) {
  const root = repo?.root;
  if (!root) throw new Error("applyStash needs a resolved repository");
  const current = typeof isCurrent === "function"
    ? () => { try { return isCurrent() !== false; } catch { return false; } }
    : () => isCurrent !== false;
  return enqueueStash(repo, () => applyStashHeld(repo, { oid, restoreIndex }, current));
}

/**
 * The body of applyStash for a caller that already holds both stash queues
 * (the common directory's, then the worktree's), such as a switch that
 * reapplies its own stash inside its queue entry: applyStash there would
 * wait on the queue the caller holds. `current` is a function. With
 * `fallback`, an apply whose index part Git refuses ("conflicts in index",
 * which leaves everything untouched) is retried without --index, and an ok
 * result then carries `withoutIndex: true`.
 */
export async function applyStashHeld(repo, { oid, restoreIndex = false, fallback = false }, current) {
  const root = repo.root;
  const act = "stash-apply";
  if (!current()) return result(act, "cancelled", "The worktree is no longer the selected one.");
  if (!objectId(oid)) return result(act, "invalid", "Invalid stash identity.");
  const present = await git(root, ["rev-parse", "--verify", "-q", oid]);
  if (present.code !== 0) {
    return result(act, "stale", "The stash is no longer on the stack. The list was refreshed.");
  }
  if (!current()) return result(act, "cancelled", "The worktree is no longer the selected one.");
  const covered = await applyProblem(repo, oid);
  if (covered) return result(act, "stale", covered);
  const run = (index) => {
    if (!current()) return null;
    const args = [...READ, "stash", "apply"];
    if (index) args.push("--index");
    args.push(oid);
    return git(root, args, { timeout: HOOK_TIMEOUT_MS });
  };
  let applied, withoutIndex = false;
  try {
    applied = await run(restoreIndex);
    if (applied && applied.code !== 0 && restoreIndex && fallback
      && /conflicts in index|Try without --index/i.test(`${applied.stdout}\n${applied.stderr}`)) {
      withoutIndex = true;
      applied = await run(false);
    }
  } catch {
    return result(act, "unknown", "The stash apply result is unknown. Git may still be running.",
      await readChanges(repo).catch(() => null));
  }
  if (!applied) return result(act, "cancelled", "The worktree is no longer the selected one.");
  const changes = await readChanges(repo).catch(() => null);
  if (applied.code === 0) {
    return result(act, "ok", "Applied the stash; it stays on the stack.", changes, withoutIndex ? { withoutIndex } : {});
  }
  const raw = `${applied.stdout}\n${applied.stderr}`;
  const conflict = /CONFLICT|already exists|could not be restored/i.test(raw);
  // A conflict's own words sit at the head of the output, above the
  // status block Git appends; the tail alone would hide them.
  const said = conflict
    ? raw.split(/\r?\n/).filter((line) => /CONFLICT|Auto-merging|error:|already exists/i.test(line)).slice(0, 6).join("\n")
    : gitError(applied, "git stash apply failed");
  return result(act, conflict ? "conflict" : "git-error", said, changes, { stderr: applied.stderr });
}

/**
 * Drops one stash. The whole stack is re-read immediately before execution
 * and the captured selector is validated against the reviewed stack's object
 * id: external Git commands renumber entries, and a stale selection is
 * rejected with a refresh instead of dropping the wrong entry.
 */
export async function dropStash(repo, { index, oid, stack }, isCurrent) {
  const root = repo?.root;
  if (!root) throw new Error("dropStash needs a resolved repository");
  const current = typeof isCurrent === "function"
    ? () => { try { return isCurrent() !== false; } catch { return false; } }
    : () => isCurrent !== false;
  return enqueueStash(repo, () => dropStashHeld(repo, { index, oid, stack }, current));
}

/**
 * The body of dropStash for a caller that already holds both stash queues.
 * `record: false` leaves Undo alone: a switch's own stash records none.
 */
export async function dropStashHeld(repo, { index, oid, stack, record = true }, current) {
  const root = repo.root;
  const act = "stash-drop";
  if (!current()) return result(act, "cancelled", "The worktree is no longer the selected one.");
  if (!objectId(oid)) return result(act, "invalid", "Invalid stash identity.");
  const before = record ? await readChanges(repo).catch(() => null) : null;
  const fresh = await listStashes(repo);
  const at = fresh.list.find((entry) => entry.index === index);
  if (!at || at.oid !== oid || (stack && (fresh.list.length !== stack.length
    || fresh.list.some((entry, i) => stack[i] !== entry.oid)))) {
    return result(act, "stale", "The stash stack changed; nothing was dropped. The list was refreshed.", null,
      { list: fresh.list });
  }
  if (!current()) return result(act, "cancelled", "The worktree is no longer the selected one.");
  let dropped;
  try {
    dropped = await git(root, [...READ, "stash", "drop", `stash@{${index}}`], { timeout: HOOK_TIMEOUT_MS });
  } catch {
    const now = await listStashes(repo).catch(() => null);
    return result(act, "unknown", "The stash drop result is unknown. Git may still be running.", null,
      { list: now?.list });
  }
  const next = await listStashes(repo);
  if (dropped.code !== 0) {
    return result(act, "git-error", gitError(dropped, "git stash drop failed"), null, { list: next.list });
  }
  const remaining = fresh.list.filter((entry) => entry.index !== index);
  if (before && remaining.length === next.list.length && remaining.every((entry, i) => entry.oid === next.list[i].oid)) {
    recordDroppedStash(repo, before, at, next.list);
  }
  return result(act, "ok", "Dropped the stash.", null, { list: next.list });
}
