// Ref-only Undo runs on the normal write queue. A checked-out ref is updated
// with an expected old OID and the index and working files stay as they are.
import { git, gitError, HOOK_TIMEOUT_MS, READ, listWorktrees, resolveRepo, samePath } from "./git.js";
import { commonQueueKey, currentCheck, enqueueGit, gitQueueKey, readChanges } from "./changes.js";
import { listStashes } from "./stashes.js";
import { branchRef, clearUndo, uncertainUndoPushes, undoLog, undoPublishedTips, undoPushPending, undoPushVersion, undoRecord } from "./undo-record.js";

const oid = (value) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value ?? "") && !/^0+$/.test(value);
const reply = (code, message, changes = null) => ({ ok: code === "ok", code, message, changes });
const stale = (message = "HEAD or the checked-out branch changed since the action.") => reply("stale", message);

async function read(root, args) {
  const result = await git(root, [...READ, "--no-pager", ...args]);
  if (result.code !== 0) throw new Error(gitError(result));
  return result.stdout;
}

export async function reflogBranches(repo) {
  const text = await read(repo.root, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
  return text.split(/\r?\n/).filter((ref) => ref.startsWith("refs/heads/"));
}

export async function readReflog(repo, ref = "HEAD", offset = 0) {
  if ((ref !== "HEAD" && !ref?.startsWith("refs/heads/")) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Choose HEAD or a local branch.");
  }
  const exists = await git(repo.root, [...READ, "rev-parse", "--verify", "--quiet", ref + "^{commit}"]);
  if (exists.code === 1) return { entries: [], more: false };
  if (exists.code !== 0) throw new Error(gitError(exists, "Could not resolve the reflog"));
  const text = await read(repo.root, ["reflog", "show", "--date=iso-strict", "--format=%H%x00%gD%x00%gs",
    "--skip=" + offset, "-101", ref, "--"]);
  const records = text.split(/\r?\n/).filter(Boolean).flatMap((line) => {
    const [hash, selector, message] = line.split("\0");
    return oid(hash) ? [{ hash, time: selector?.split("@{").at(-1)?.slice(0, -1), message }] : [];
  });
  return { entries: records.slice(0, 100), more: records.length > 100 };
}

// Remote lookups run before Undo takes the write queues. Every URL is asked
// at once; the tips of those that answered are kept, and the remotes that
// could not be reached are named in `failed`. The caller may then ask the
// user to undo anyway (options.skipRemote), which skips only those remotes.
async function remoteTips(root) {
  const names = (await read(root, ["remote"])).split(/\r?\n/).filter(Boolean);
  const urls = new Map();
  for (const name of names) {
    for (const options of [[], ["--push"]]) {
      const text = await read(root, ["remote", "get-url", ...options, "--all", "--", name]);
      for (const url of text.split(/\r?\n/).filter(Boolean)) if (!urls.has(url)) urls.set(url, name);
    }
  }
  const answers = await Promise.all([...urls].map(([url, name]) =>
    read(root, ["ls-remote", "--", url, "refs/heads/*", "refs/tags/*"]).then((text) => ({ name, text }), () => ({ name }))));
  const tips = new Set();
  const failed = [];
  for (const { name, text } of answers) {
    if (text === undefined) {
      if (!failed.includes(name)) failed.push(name);
      continue;
    }
    // Ignore the tag object's ID when Git advertises a peeled target.
    const refs = new Map(text.split(/\r?\n/).filter(Boolean).map((line) => line.split("\t")).map(([hash, ref]) => [ref, hash]));
    for (const [ref, hash] of refs) {
      if (!oid(hash)) throw new Error("Invalid remote reference.");
      if (!refs.has(ref + "^{}")) tips.add(hash);
    }
  }
  return { tips: [...tips], failed };
}

// The commits Undo would drop from the ref: from (HEAD) minus to. Returns the
// range and its count, or null when nothing would be dropped.
async function droppedRange(root, from, to, base) {
  const range = [from, ...(to ? ["^" + to] : [])];
  const retained = await read(root, ["rev-list", "--max-count=1", ...range, "--"]);
  if (!retained.trim()) return null;
  // The rebase's upstream history existed before the replay. Check the
  // rewritten commits; if the result is the base itself, check that tip.
  if (base && from !== base) range.push("^" + base);
  if (from === base) range.push("--max-count=1");
  const count = await read(root, ["rev-list", "--count", ...range, "--"]);
  if (!Number(count)) throw new Error("Could not identify the rewritten history.");
  const unpublished = await read(root, ["rev-list", "--count", ...range, "--not", "--remotes", "--"]);
  return { range, count, published: unpublished !== count };
}

// Outside the queues: read the remote tips only when the local check leaves
// the answer to them. `remote` stays undefined when no lookup ran.
async function lookupRemote(repo, record) {
  if (record?.kind !== "head") return { remote: undefined };
  try {
    const live = await resolveRepo(repo.root);
    if (!live?.head) return { remote: undefined };
    const dropped = await droppedRange(repo.root, live.head, record.before.head, record.base);
    if (!dropped || dropped.published) return { remote: undefined };
    const remote = await remoteTips(repo.root);
    // A reachable remote that already holds the commits settles it: Undo
    // refuses them as published instead of asking about the others.
    if (remote.failed.length) {
      remote.published = await publication(repo, live.head, record.before.head, record.base, remote) === "published";
    }
    return { remote };
  } catch {
    return { remote: { tips: [], broken: true } };
  }
}

// lookup: the { tips } read before the queues (from the remotes that
// answered), undefined when no lookup ran.
async function publication(repo, from, to, base, lookup) {
  const root = repo.root;
  try {
    const dropped = await droppedRange(root, from, to, base);
    if (!dropped) return null;
    if (dropped.published) return "published";
    const { range, count } = dropped;
    if (lookup === undefined) return "recheck";
    if (lookup?.broken) return "remote";
    const tips = [...new Set([...undoPublishedTips(repo), ...(lookup?.tips ?? [])])];
    if (tips.length && (await read(root, ["rev-parse", "--is-shallow-repository"])).trim() === "true") return "remote";
    // Bound each argv. An unavailable object makes the check inconclusive.
    for (let i = 0; i < tips.length; i += 75) {
      if (await read(root, ["rev-list", "--count", ...range, "--not", ...tips.slice(i, i + 75), "--"]) !== count) {
        return "published";
      }
    }
    return null;
  } catch {
    return "remote";
  }
}

const sameHead = (state, expected) => state.head === expected.head && state.branch === expected.branch;
const sameRepo = (repo, live) => live && samePath(repo.root, live.root) && samePath(repo.gitDir, live.gitDir);

// The remotes are asked before the queues are taken. Unreachable ones answer
// `unverified`, naming each; options.skipRemote, after the user confirmed,
// skips only the remotes that cannot be reached: the tips of those that
// answered still decide whether the commits are published.
export async function writeUndo(repo, record, isCurrent, options = {}) {
  const lookup = await lookupRemote(repo, record);
  const failed = lookup.remote?.failed ?? [];
  if (failed.length && !options.skipRemote && !lookup.remote.published) {
    const list = failed.length === 1 ? failed[0]
      : failed.slice(0, -1).join(", ") + " and " + failed.at(-1);
    return reply("unverified", `Could not reach ${list} to check whether these commits are published. Undo anyway?`);
  }
  return queuedUndo(repo, record, isCurrent, lookup.remote);
}

function queuedUndo(repo, record, isCurrent, lookup) {
  const current = currentCheck(isCurrent);
  const key = gitQueueKey(repo), common = commonQueueKey(repo);
  const cancelled = () => reply("cancelled", "The worktree is no longer selected.");
  const pushBusy = () => reply("remote", uncertainUndoPushes(repo).length
    ? "An earlier push has an unknown result. Fetch or push again to verify it before undoing."
    : "Wait for the current push to finish before undoing.");
  const run = () => enqueueGit(key, async () => {
    if (!current()) return cancelled();
    if (!record || undoRecord(repo) !== record) return stale("The last Gitstave action changed. Review Undo again.");
    const resolved = await resolveRepo(repo.root);
    if (!sameRepo(repo, resolved) || resolved.bare !== Boolean(repo.bare)) return stale("The selected worktree changed.");
    const before = resolved.bare ? resolved : await readChanges(repo);
    if (before.operation || before.conflictCount || before.bisect) {
      return reply("operation", "Finish the current Git operation or conflicts before undoing.");
    }
    const expected = record.kind === "head" ? record.after : record.before;
    if (record.kind === "operation") return stale("Use Gitstave\u2019s Continue or Skip to finish this action before undoing.");
    if (!sameHead(before, expected)) return stale();

    const root = repo.root;
    const changesHead = record.kind === "head";
    const pushVersion = undoPushVersion(repo);
    let args;
    if (changesHead) {
      const log = await undoLog(root, "HEAD");
      if (log === null || log !== record.log) return stale("The HEAD reflog changed since the action.");
      if (undoPushPending(repo)) return pushBusy();
      const state = await publication(repo, before.head, record.before.head, record.base, lookup);
      if (state === "recheck") return stale("The commits to undo changed while checking the remotes. Review Undo again.");
      if (state === "published") {
        return reply("published", "Undo would remove published commits from this ref. Changing the remote requires the Force push dialog.");
      }
      if (state) return reply("remote", "Could not verify where these commits are published. Undo is unavailable.");
      if (undoPushPending(repo)) return pushBusy();
      const live = await resolveRepo(root);
      if (!sameRepo(repo, live) || !sameHead(live, before) || await undoLog(root, "HEAD") !== log) return stale();
      const fresh = await readChanges(repo);
      if (fresh.operation || fresh.conflictCount || fresh.bisect || !sameHead(fresh, before)) return stale();
      // The absent OID (all zeroes) also supports undoing a root commit.
      const ref = branchRef(before.branch);
      const update = ["update-ref", "--no-deref", "-m", "gitstave: undo " + record.action];
      args = record.before.head
        ? [...update, ref, record.before.head, before.head]
        : [...update, "-d", ref, before.head];
    } else if (record.kind === "branch") {
      const trees = await listWorktrees(root);
      if (trees.some((worktree) => branchRef(worktree.branch) === record.ref)) {
        return stale("The deleted branch is now checked out in a worktree.");
      }
      args = ["update-ref", "--no-deref", "--create-reflog", "-m", "gitstave: undo branch delete",
        record.ref, record.oid, "0".repeat(record.oid.length)];
    } else if (record.kind === "stash") {
      const { list } = await listStashes(repo);
      if (list.length !== record.stack.length || list.some(({ oid, time, message }, i) => {
        const saved = record.stack[i];
        return oid !== saved.oid || time !== saved.time || message !== saved.message;
      })) {
        return stale("The stash stack changed since the drop.");
      }
      args = ["stash", "store", "-m", record.message, record.oid];
    } else return stale();
    if (!current()) return cancelled();
    if (changesHead && (undoPushPending(repo) || undoPushVersion(repo) !== pushVersion)) return pushBusy();
    let result;
    try {
      result = await git(root, args, { timeout: HOOK_TIMEOUT_MS });
    } catch {
      clearUndo(repo, record);
      return reply("unknown", "The Undo result is unknown. Git may still be running.");
    }
    if (result.code !== 0) {
      if (record.kind === "branch") {
        const found = await git(root, [...READ, "show-ref", "--verify", "--quiet", record.ref]);
        if (found.code === 0) return stale("The deleted branch name is already in use.");
      }
      return reply("git-error", gitError(result, "Undo failed"));
    }
    clearUndo(repo, record);
    return reply("ok", record.kind === "stash" ? "Restored the dropped stash at the top of the stack."
      : record.kind === "branch" ? "Restored the branch ref." : "Restored the commit ref.",
      resolved.bare ? null : await readChanges(repo).catch(() => null));
  });
  // Stash and shared-branch writes use the same lock order.
  return (common === key ? run() : enqueueGit(common, run))
    .catch((error) => reply("git-error", String(error?.message ?? error)));
}
