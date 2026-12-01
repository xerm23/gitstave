// In-memory journal for the last recoverable write in each worktree. Writers
// call these helpers while holding their existing write queue.
import { git } from "./git.js";

const records = new Map();
function key(repo) {
  const path = String(repo.gitDir || repo.root).replace(/\\/g, "/").replace(/\/+$/, "")
    .replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
  return /^(?:[a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path;
}
export const branchRef = (branch) => branch ? `refs/heads/${branch}` : "HEAD";
export const undoRecord = (repo) => repo ? records.get(key(repo)) : undefined;
export const clearUndo = (repo, record) => {
  if (undoRecord(repo) === record) records.delete(key(repo));
};

function undoHead(state) {
  return { head: state.head ?? null, branch: state.branch ?? null };
}

export async function undoLog(root, ref) {
  const result = await git(root, ["--no-optional-locks", "--no-pager", "reflog", "show", "-2",
    "--date=raw", "--format=%H%x00%gD%x00%gs", ref, "--"]);
  return result.code === 0 ? result.stdout : null;
}

export async function recordHeadUndo(repo, action, before, after, ok = true, base = null) {
  if (!after) return;
  if (after.operation?.name === action && (action === "merge" || action === "rebase")) {
    const { startHead, target } = after.operation;
    if (before.head && (action === "merge" || startHead === before.head) && target) {
      records.set(key(repo), { kind: "operation", action, before: undoHead(before), startHead, target });
    }
    return;
  }
  if (!ok || after.operation || after.conflictCount || !after.head ||
      before.head === after.head || before.branch !== after.branch) return;
  const log = await undoLog(repo.root, "HEAD").catch(() => null);
  if (log === null || (log && !log.startsWith(after.head + "\0"))) return;
  // A second ref move before the post-write read can otherwise be mistaken
  // for this action. A rebase writes intermediate entries to HEAD.
  if (before.head && log && action !== "rebase" && !log.split(/\r?\n/)[1]?.startsWith(before.head + "\0")) return;
  records.set(key(repo), { kind: "head", action, before: undoHead(before), after: undoHead(after), log, base });
}

export async function recordOperationUndo(repo, before, after, action, ok) {
  const record = undoRecord(repo);
  if (record?.kind !== "operation" || before.operation?.name !== record.action ||
      before.operation.startHead !== record.startHead || before.operation.target !== record.target ||
      !after || after.operation) return;
  clearUndo(repo, record);
  if (action !== "abort" && ok) await recordHeadUndo(repo, record.action, record.before, after, true, record.action === "rebase" ? record.target : null);
}

export async function prepareInteractiveUndo(repo, before, base) {
  const ref = branchRef(before.branch);
  const log = await undoLog(repo.root, ref).catch(() => null);
  return { kind: "interactive", action: "rebase", before: undoHead(before), ref, base, log };
}

export function recordInteractiveUndo(repo, record) {
  if (record.log?.startsWith(record.before.head + "\0")) records.set(key(repo), record);
}

// The branch writer passes its reviewed full ref and the OID it removed.
export function recordDeletedBranch(repo, before, ref, oid) {
  records.set(key(repo), { kind: "branch", action: "branch delete", before: undoHead(before), ref, oid });
}

export function recordDroppedStash(repo, before, stash, remaining) {
  records.set(key(repo), { kind: "stash", action: "stash drop", before: undoHead(before),
    oid: stash.oid, message: stash.message, stack: remaining.map(({ oid, time, message }) => ({ oid, time, message })) });
}

// Push releases the worktree queue before going to the network. Reserve the
// common directory before releasing that queue so Undo can see the push.
const pushes = new Map();
const pushKey = (repo) => key({ gitDir: repo.commonDir || repo.gitDir, root: repo.root });
export function beginUndoPush(repo, { urls, ref }, source) {
  const id = pushKey(repo);
  const state = pushes.get(id) ?? { active: new Set(), published: new Set(), version: 0 };
  pushes.set(id, state);
  const marker = { urls: new Set(urls), root: repo.root, ref, source, uncertain: false };
  state.active.add(marker);
  state.version++;
  return (uncertain = false) => {
    if (marker.uncertain || !state.active.has(marker)) return;
    if (uncertain) marker.uncertain = true;
    else state.active.delete(marker);
    state.version++;
  };
}
export const undoPushPending = (repo) => Boolean(pushes.get(pushKey(repo))?.active.size);
export const undoPushVersion = (repo) => pushes.get(pushKey(repo))?.version ?? 0;
export const undoPublishedTips = (repo) => [...(pushes.get(pushKey(repo))?.published ?? [])];

export function uncertainUndoPushes(repo) {
  return [...(pushes.get(pushKey(repo))?.active ?? [])].filter((marker) => marker.uncertain);
}

// Only observe pushes already uncertain before the remote read started. A
// missing/different tip proves nothing about a hook that could still run.
export function observeUndoPush(repo, marker, url) {
  const state = pushes.get(pushKey(repo));
  if (!state?.active.has(marker) || !marker.urls.delete(url) || marker.urls.size) return;
  // Keep the pushed OID as evidence even if the remote ref changes
  // again before Undo reads it. Retiring the reservation cannot hide it.
  state.published.add(marker.source);
  state.active.delete(marker);
  state.version++;
}
