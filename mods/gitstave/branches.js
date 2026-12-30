// Branches, tags and remotes for the Gitstave: the grouped list the header
// popup draws, and the writes behind its actions - switch (local, tracking,
// new), rename, delete, upstream, fast-forward, rebase onto, tag create/delete/
// push, and remote add/edit/rename/remove/fetch/delete-ref. Reads pass the
// READ flags like every other read; writes serialize on the same queues the
// other modules use, with the same discipline: the state the dialog captured
// is rechecked inside the queue, `isCurrent` again just before the mutating
// command, hook-running commands take the host's maximum timeout, and a host
// rejection is never a plain failure - the fresh repository decides between
// "ok" and "unknown", whose wording says Git may still be running.
//
// Shapes
//
// List (readBranches): one parallel round, five processes, run only when the
// popup opens or a History Branches or Remotes section shows.
//   {
//     head: string|null, branch: string|null, detached, unborn,
//     locals: [{ name, sha, head, upstream, upstreamRemote, track, ahead, behind,
//                gone, worktree, subject, date }],
//       // upstream is the full tracking ref or null; track is Git's
//       // "[ahead 2, behind 1]"/"[gone]" display string or ""; ahead and
//       // behind are the same counts as numbers (0 without an upstream), and
//       // gone is true when the upstream ref no longer exists; worktree is
//       // the path of another checkout holding the branch, or null.
//     remoteBranches: [{ name, remote, branch, sha, subject, date }], // "origin/main"
//       // subject is the tip commit's subject line; date is its committer
//       // date in Unix seconds, or 0.
//     tags: [{ name, sha, oid, annotated }],          // oid is the ref's exact object
//     remotes: [{ name, url, pushUrl, urls, pushUrls }],
//     worktrees: worktree[],                             // as listWorktrees
//   }
//   locals keep the current branch first, then by name; the rest are by name.
//
// Write results follow changes.js: { ok, action, code, message, changes }.
//   Codes beyond the shared ones: "blocked" (a switch that would overwrite
//   local changes; the checkout dialog offers its other choices), "checked-out" (the
//   branch is held by another worktree; `worktree` in the result names it),
//   "unmerged" (a delete that needs -D; the caller asks before retrying)
//   and "unknown". Deleting anything on a remote always requires the caller's
//   confirmation: the plan carries `confirmed`, and the message names the
//   remote.
//
// Switch plan (writeSwitch):
//   { mode: "switch"|"track"|"create", name, start?, targetSha?, head, branch?,
//     review?, stay?, track?, local?: "keep"|"stash"|"discard" }
//   { mode: "detach", targetSha, head, branch?, review?, local? }
//   "detach" checks out the exact commit `targetSha` (a full id that must
//   name a commit, otherwise "invalid") in detached HEAD, with the same local
//   choices; its messages and stash message use Git's short id, the one
//   History shows ("Gitstave: checkout <short>"). It records no Undo entry.
//   local "keep" (the default) is a plain switch: Git carries edits that do
//   not collide and refuses the rest as "blocked". "stash" pushes every
//   change, untracked included ("Gitstave: checkout <name>"), switches and
//   reapplies it with --index, then drops it by object id, only if that apply
//   was clean and the stack still holds the object. When Git refuses the
//   index part, a plain apply follows and the stash is kept, as the only
//   record of what was staged. "discard" deletes the untracked files of the
//   reviewed Changes list by name (no -x, no -ff: ignored files and nested
//   repositories stay) and switches with --discard-changes. Both need
//   `review` (missing: "stale") and refuse conflicts, an unborn HEAD and
//   submodule entries; `stay` cannot be combined with them ("invalid"). Stash needs exactly the
//   reviewed rows. Discard needs the same HEAD and index, every reviewed row
//   and no tracked row beyond them; an untracked file that appeared after
//   the review is never deleted and does not make it stale. Neither records
//   an Undo entry.
//   Results add "conflict" (the reapply conflicted or could not restore an
//   untracked file; the stash is kept) and, whenever this switch saved a
//   stash that is kept, `stash: { oid, name }` with name like
//   "stash@{0} (Gitstave: checkout <name>)", on any code, "ok" included.
//   A discard Git still refuses (a file that appeared after the review, a
//   nested repository) is "blocked" with Git's own words, and its message
//   says when the reviewed untracked files were already deleted.
import { git, gitError, gitInC, READ, HOOK_TIMEOUT_MS, listWorktrees, resolveRepo, samePath } from "./git.js";
import { readHead, refName } from "./history.js";
import {
  gitQueueKey, commonQueueKey, enqueueGit, readChanges, staleReason, hiddenEditProblem, inPathGroups,
  worktreePathProblem,
} from "./changes.js";
import { applyStashHeld, dropStashHeld, listStashes, stashProblem } from "./stashes.js";
import { beginUndoPush, recordDeletedBranch, recordHeadUndo } from "./undo-record.js";
import { fetchRemote, pushRemoteRef, readRemotes, remoteTracking } from "./remote.js";

const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);
const remoteName = refName;
const branchRef = (s) => refName(s) && /^refs\/(heads|remotes)\/.+/.test(s);
// A URL is opaque to the mod; it just must not carry control characters or
// start like an option, since it rides an argv slot either way.
const remoteUrl = (s) => typeof s === "string" && s.length > 0 && !s.startsWith("-")
  && !/[\x00-\x1f\x7f]/.test(s);

function currentCheck(isCurrent) {
  if (typeof isCurrent === "function") {
    return () => {
      try { return isCurrent() !== false; } catch { return false; }
    };
  }
  if (isCurrent === undefined || isCurrent === null) return () => true;
  return () => isCurrent !== false;
}

function result(action, code, message, changes = null, extra = {}) {
  return { ok: code === "ok", action, code, message, changes, ...extra };
}

async function refresh(repo) {
  if (repo.bare) {
    try { return await readHead(repo.root); }
    catch { return null; }
  }
  try { return await readChanges(repo); }
  catch { return null; }
}

// Take the common queue before the worktree queue, as with stash writes.
// Network actions hold these queues only during review.
function enqueueBranch(repo, task) {
  const common = commonQueueKey(repo), local = gitQueueKey(repo);
  if (common === local) return enqueueGit(common, task);
  return enqueueGit(common, () => enqueueGit(local, task));
}

// Git's "[ahead 2, behind 1]", "[behind 1]" or "[gone]" as numbers. Parsed
// from %(upstream:track) instead of adding %(upstream:track,nobracket): Git
// walks the history to count ahead and behind once per track atom.
function counts(track) {
  const text = track ?? "";
  return {
    ahead: Number(/\bahead (\d+)/.exec(text)?.[1] ?? 0),
    behind: Number(/\bbehind (\d+)/.exec(text)?.[1] ?? 0),
    gone: text === "[gone]",
  };
}

/** The grouped branch list the header popup draws. Throws Git's own error
 *  message; five processes in one parallel round, so opening the popup stays
 *  cheap and nothing runs before it is opened (or a section shows it). */
export async function readBranches(repo) {
  const root = repo?.root;
  if (!root) throw new Error("readBranches needs a resolved repository");
  const format = ["%(refname)", "%(objectname)", "%(objecttype)", "%(*objectname)",
    "%(symref)", "%(upstream)", "%(upstream:track)", "%(HEAD)", "%(upstream:remotename)",
    "%(committerdate:unix)", "%(contents:subject)"].join("%00");
  const [refs, headInfo, worktrees, remotes, tracking] = await Promise.all([
    git(root, [...READ, "for-each-ref", `--format=${format}`, "refs/heads", "refs/remotes", "refs/tags"]),
    readHead(root),
    listWorktrees(root),
    readRemotes(repo),
    remoteTracking(repo),
  ]);
  if (refs.code !== 0) throw new Error(gitError(refs, "git for-each-ref failed"));
  const { head, branch } = headInfo;
  const locals = [], remoteBranches = [], tags = [];
  for (const line of refs.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [name, sha, type, peeled, symref, upstream, track, headMark, upstreamRemote, unix,
      subject = ""] = line.split("\0");
    const date = Number(unix) || 0;
    if (!name || symref) continue; // refs/remotes/<remote>/HEAD is a symbolic alias
    if (name.startsWith("refs/heads/")) {
      const label = name.slice(11);
      if (!refName(label)) continue;
      locals.push({
        name: label, ref: name, sha, head: headMark === "*",
        upstream: upstream || null, upstreamRemote: upstreamRemote || null,
        track: track || "", ...counts(track), worktree: null, subject, date,
      });
    } else if (name.startsWith("refs/remotes/")) {
      const label = name.slice(13);
      if (!refName(label)) continue;
      const target = tracking(name);
      remoteBranches.push({ name: label, ref: name, remote: target?.remote ?? null, branch: target?.ref.slice(11) ?? null, sha, subject, date });
    } else if (name.startsWith("refs/tags/")) {
      const label = name.slice(10);
      if (!refName(label)) continue;
      // An annotated tag's own object is the tag; the peel names its commit,
      // which is what the list and the writes compare.
      const annotated = type === "tag";
      const commit = annotated ? peeled : sha;
      tags.push({ name: label, sha: commit, oid: sha, annotated });
    }
  }
  // Which branches other checkouts hold, so the popup can offer opening the
  // worktree instead of a switch Git would refuse.
  const held = new Map();
  for (const wt of worktrees) {
    if (wt.bare || wt.detached || !wt.branch) continue;
    if (!samePath(wt.path, root)) held.set(wt.branch, wt.path);
  }
  for (const local of locals) {
    if (held.has(local.name)) local.worktree = held.get(local.name);
  }
  const currentFirst = (a, b) => Number(Boolean(b.head)) - Number(Boolean(a.head)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  locals.sort(currentFirst);
  remoteBranches.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  tags.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return {
    head, branch, detached: Boolean(head) && !branch, unborn: !head,
    locals, remoteBranches, tags, remotes, worktrees,
  };
}

// The worktree the plan is about has to still be the one on screen, and the
// state the dialog captured has to still hold: HEAD, the checked-out branch
// and, where the plan names a ref, that ref's tip.
function stateStale(plan, before, repo) {
  if ((plan.head ?? null) !== (before.head ?? null)) {
    return "HEAD changed since the action was chosen. Open the branches popup again.";
  }
  if ("branch" in plan && plan.branch !== before.branch) {
    return "The checked-out branch changed. Open the branches popup again.";
  }
  return before.review ? staleReason(repo, plan.review, before, []) : null;
}

// One full commit id the plan names must still exist exactly where it was
// seen. A bare --verify accepts any well-formed hex id, so ^{commit} is what
// makes it check the object is really there.
async function commitAt(root, sha) {
  const check = await git(root, [...READ, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  return check.code === 0 && check.stdout.trim() === sha;
}

async function refAt(root, ref) {
  const check = await git(root, [...READ, "rev-parse", "--verify", "--quiet", ref]);
  return check.code === 0 ? check.stdout.trim() : null;
}

/** A switch writes the worktree, so it runs like the other worktree writes:
 *  the same queue, the captured state rechecked inside it, and post-checkout
 *  hooks given the host's maximum timeout. A switch Git refuses because
 *  local changes would be lost reports "blocked": the caller offers the
 *  other choices of `plan.local`. A branch held by another
 *  worktree reports "checked-out" with the folder in `worktree`. */
export async function writeSwitch(repo, plan = {}, isCurrent) {
  const root = repo?.root;
  if (!root) throw new Error("writeSwitch needs a resolved repository");
  const mode = ["switch", "track", "create", "detach"].includes(plan.mode) ? plan.mode : null;
  const detach = mode === "detach";
  if (detach && !objectId(plan.targetSha)) return result("switch", "invalid", "The target commit id is not usable.", null);
  // A detached checkout names the commit by its short id in messages and in
  // the stash message: Git's own abbreviation, as History shows it, once the
  // queue has confirmed the commit.
  let name = detach ? plan.targetSha.slice(0, 7) : typeof plan.name === "string" ? plan.name.trim() : "";
  const current = currentCheck(isCurrent);
  if (!mode) return result("switch", "invalid", "Unknown switch action.", null);
  if (!detach && !refName(name)) return result("switch", "invalid", "Enter a valid Git branch name.", null);
  const stay = mode === "create" && plan.stay === true;
  if (repo.bare && !stay) return result("switch", "invalid", "Checkout needs a working tree.");
  // A switch to a new branch starts from a full commit id, a ref, or nothing
  // (HEAD); a tracking switch always starts from a remote-tracking ref.
  if (mode !== "switch" && !detach && plan.start != null
    && !(objectId(plan.start) || (typeof plan.start === "string" && /^refs\/(heads|remotes)\//.test(plan.start) && refName(plan.start)))) {
    return result("switch", "invalid", "A switch to a new branch needs a full commit id or a ref.", null);
  }

  const local = plan.local == null ? "keep" : plan.local;
  if (local !== "keep" && local !== "stash" && local !== "discard") {
    return result("switch", "invalid", "Unknown choice for the local changes.", null);
  }
  if (local !== "keep" && stay) {
    return result("switch", "invalid", "Local changes can be kept, stashed or discarded only on a checkout.", null);
  }
  if (local !== "keep" && !(plan.review && typeof plan.review === "object" && Array.isArray(plan.review.keys))) {
    return result("switch", "stale", "Review the local changes before switching.", null);
  }

  return enqueueBranch(repo, async () => {
    if (!current()) return result("switch", "cancelled", "The worktree is no longer the selected one.", null);
    if (mode === "track" && !(typeof plan.start === "string" && plan.start.startsWith("refs/remotes/"))) {
      return result("switch", "invalid", "A tracking switch needs a remote branch.", null);
    }
    if ((mode === "track" || mode === "create") && plan.targetSha != null && !objectId(plan.targetSha)) {
      return result("switch", "invalid", "The target commit id is not usable.", null);
    }
    if (detach) {
      if (!await commitAt(root, plan.targetSha)) {
        return result("switch", "invalid", "The target commit id does not name a commit.", null);
      }
      const short = await git(root, [...READ, "rev-parse", "--short", plan.targetSha]).catch(() => null);
      if (short?.code === 0 && /^[0-9a-f]+$/.test(short.stdout.trim())) name = short.stdout.trim();
    }
    const before = await reviewedState(repo);
    if (!before) return changed("switch");
    const stale = stateStale(plan, before, repo);
    if (stale) return result("switch", "stale", stale, before);
    if (!stay && before.operation) {
      return result("switch", "operation", `Finish ${before.operation.label} before switching branches.`, before);
    }
    // The ref being switched to must still be where the popup saw it; a moved
    // branch would check out the wrong history.
    const targetRef = mode === "switch" ? `refs/heads/${name}`
      : detach ? `${plan.targetSha}^{commit}`
      : objectId(plan.start) ? `${plan.start}^{commit}` : plan.start ?? "HEAD";
    if (plan.targetSha != null) {
      if (await refAt(root, targetRef) !== plan.targetSha) {
        return result("switch", "stale", `${name} moved since the popup was opened. Open it again.`, before);
      }
    }
    const remoteStart = plan.start?.startsWith("refs/remotes/");
    const tracked = remoteStart && (mode === "track" || plan.track === true)
      ? (await remoteTracking(repo))(plan.start) : null;
    if (mode === "track" && (!tracked || tracked.ref !== `refs/heads/${name}`)) return changed("switch");
    const track = tracked?.ref === `refs/heads/${name}`;
    const tracking = track ? "--track" : "--no-track";
    const start = plan.start ? [plan.start] : [];
    const args = stay ? ["branch", tracking, "--", name, ...start]
      : mode === "switch" ? ["switch", "--no-guess", "--", name]
      : detach ? ["switch", "--detach", plan.targetSha]
      : ["switch", tracking, "-c", name, "--", ...start];
    if (local !== "keep" && !stay) {
      const keys = plan.review?.keys;
      if (keys && (local === "discard" ? discardStale(repo, plan.review, before)
        : keys.length !== before.review.keys.length || staleReason(repo, plan.review, before, keys))) {
        return result("switch", "stale", local === "discard" ? "The files to discard changed. Review them again."
          : "The files to stash changed. Review them again.", before);
      }
      if (before.conflictCount || !before.head || before.entries.some((row) => row.submodule)) {
        return result("switch", "invalid", local === "discard" ? "This worktree's changes cannot be discarded before switching."
          : "This worktree cannot be stashed before switching.", before);
      }
      if (mode !== "switch" && !detach && await refAt(root, `refs/heads/${name}`)) return changed("switch");
      const held = mode === "switch" && (await listWorktrees(root)).find((wt) =>
        wt.branch === name && !samePath(wt.path, root));
      if (held) return result("switch", "checked-out", `${name} is checked out in another worktree.`, before, { worktree: held.path });
    }
    if (local === "stash") return stashAndReapply(repo, { plan, name, mode, args, targetRef, before }, current);
    if (local === "discard") {
      const discardArgs = mode === "switch" ? ["switch", "--discard-changes", "--no-guess", "--", name]
        : detach ? ["switch", "--discard-changes", "--detach", plan.targetSha]
        : ["switch", "--discard-changes", tracking, "-c", name, "--", ...start];
      return discardAndSwitch(repo, { plan, name, mode, args: discardArgs, targetRef, before }, current);
    }
    if (!current()) return cancelled("switch");
    let outcome;
    try {
      // post-checkout hooks run on every switch.
      outcome = await (stay ? git : gitInC)(root, args, { timeout: HOOK_TIMEOUT_MS });
    } catch {
      const changes = await refresh(repo);
      const done = stay
        ? await refAt(root, `refs/heads/${name}`).catch(() => null) === (plan.targetSha ?? before.head)
        : landed(changes, plan, name);
      if (done) return result("switch", "ok", "", changes);
      return result("switch", "unknown", "Git may still be running. The checkout result is unknown.", changes);
    }
    if (outcome.code !== 0) {
      const message = gitError(outcome, "Git branch action failed");
      const changes = await refresh(repo);
      const held = mode === "switch"
        && (await listWorktrees(root)).find((wt) => wt.branch === name && !samePath(wt.path, root));
      if (held) {
        return result("switch", "checked-out", `${name} is checked out in another worktree.`, changes, { worktree: held.path });
      }
      if (/would be overwritten by checkout|Please commit your changes or stash them/i.test(outcome.stderr || message)) {
        return result("switch", "blocked", "Local changes would be overwritten by the switch.", changes);
      }
      return result("switch", "git-error", message, changes, { stderr: outcome.stderr });
    }
    const changes = await refresh(repo);
    return result("switch", "ok", "", repo.bare ? null : changes);
  });
}

// Whether the worktree ended up where the plan sends it: on the branch, at
// the target commit when one is named, or detached at the commit.
function landed(changes, plan, name) {
  if (!changes) return false;
  if (plan.mode === "detach") return !changes.branch && changes.head === plan.targetSha;
  return changes.branch === name && (plan.targetSha == null || changes.head === plan.targetSha);
}

// The state a switch with local changes rechecks between its steps: still the
// shown worktree, HEAD and the branch as the plan captured them, and the
// target ref where the dialog saw it. Returns the fresh Changes, or null.
async function stillPlanned(repo, plan, targetRef) {
  const live = await liveRepo(repo);
  const now = live ? await refresh(repo) : null;
  if (!now || (plan.head ?? null) !== (now.head ?? null)) return null;
  if ("branch" in plan && plan.branch !== now.branch) return null;
  if (now.operation || now.conflictCount) return null;
  if (plan.targetSha != null && await refAt(repo.root, targetRef) !== plan.targetSha) return null;
  return now;
}

// Discard needs the review to cover every change it throws away: the same
// HEAD and index, every reviewed row still there, and no tracked row beyond
// them. An untracked file that appeared later is left alone, so it does not
// make the review stale.
function discardStale(repo, review, now) {
  if (staleReason(repo, review, now, review.keys)) return true;
  const reviewed = new Set(review.keys);
  return now.entries.some((row) => !row.untracked && !reviewed.has(row.key));
}

const SWITCH_REFUSED = /would be overwritten by|would lose untracked files|Please commit your changes or stash them/i;

/** Stash and reapply, inside the switch's queue entry (both queues held):
 *  push everything, untracked included, switch, then apply the stash by its
 *  object id with --index (plain when Git refuses the index part) and drop
 *  it only when the apply was clean and the stack still holds that object.
 *  The stash is kept on every other outcome, and the result says so. */
async function stashAndReapply(repo, { plan, name, mode, args, targetRef, before }, current) {
  const root = repo.root;
  const kept = "Local changes are in the stash.";
  const problem = await stashProblem(repo, before.entries, true);
  if (problem) return result("switch", "stale", problem, before);
  if (!current()) return cancelled("switch");
  const previous = await refAt(root, "refs/stash");
  const message = `Gitstave: checkout ${name}`;
  const saved = (ref) => ref && ref !== previous ? { oid: ref, name: `stash@{0} (${message})` } : null;
  let pushed;
  try {
    pushed = await git(root, ["stash", "push", "-u", "-m", message], { timeout: HOOK_TIMEOUT_MS });
  } catch {
    const stash = saved(await refAt(root, "refs/stash").catch(() => null));
    const changes = await refresh(repo);
    return result("switch", "unknown", stash
      ? `Git may still be running. The stash result is unknown. ${kept}`
      : "Git may still be running. The stash result is unknown.", changes, stash ? { stash } : {});
  }
  // An unchanged ref means Git had nothing to save, so nothing is reapplied.
  // A push that failed after saving (Git could not clean the worktree) still
  // left its entry, which is named and kept.
  const after = await refAt(root, "refs/stash");
  const stash = saved(after);
  const oid = stash?.oid ?? null;
  const said = oid ? `${kept} ` : "";
  const extra = stash ? { stash } : {};
  if (pushed.code !== 0) {
    return result("switch", "git-error", `${said}${gitError(pushed, "Git stash failed")}`, await refresh(repo),
      { stderr: pushed.stderr, ...extra });
  }
  if (!current()) return result("switch", "cancelled", `${said}The worktree is no longer the selected one.`, null, extra);
  if (!await stillPlanned(repo, plan, targetRef)) {
    return result("switch", "stale", `${said}The checkout changed. Review it again.`, await refresh(repo), extra);
  }
  if (!current()) return result("switch", "cancelled", `${said}The worktree is no longer the selected one.`, null, extra);
  let outcome;
  try {
    outcome = await gitInC(root, args, { timeout: HOOK_TIMEOUT_MS });
  } catch {
    return result("switch", "unknown", `Git may still be running. The checkout result is unknown. ${said}`.trim(),
      await refresh(repo), extra);
  }
  if (outcome.code !== 0) {
    const changes = await refresh(repo);
    const held = mode === "switch" && (await listWorktrees(root)).find((wt) => wt.branch === name && !samePath(wt.path, root));
    if (held) {
      return result("switch", "checked-out", `${said}${name} is checked out in another worktree.`, changes,
        { worktree: held.path, ...extra });
    }
    return result("switch", "git-error", `${said}${gitError(outcome, "Git branch action failed")}`, changes,
      { stderr: outcome.stderr, ...extra });
  }
  if (!oid) return result("switch", "ok", "", await refresh(repo));
  const applied = await applyStashHeld(repo, { oid, restoreIndex: true, fallback: true }, current);
  if (applied.code === "conflict") {
    return result("switch", "conflict",
      `Switched to ${name}. Reapplying the local changes conflicted; they stay in the stash. ${applied.message}`.trim(),
      applied.changes, { stash });
  }
  if (applied.code === "unknown") {
    return result("switch", "unknown",
      `Switched to ${name}. Git may still be running. The reapply result is unknown. ${kept}`, applied.changes, { stash });
  }
  if (!applied.ok) {
    return result("switch", applied.code === "cancelled" ? "cancelled" : "git-error",
      `Switched to ${name}, but the local changes were not reapplied. ${kept} ${applied.message}`.trim(),
      applied.changes ?? await refresh(repo), { stash });
  }
  // A plain apply after Git refused the index part leaves every change
  // unstaged; the stash is the only record of what was staged, so it stays.
  if (applied.withoutIndex) {
    return result("switch", "ok",
      `Reapplied the local changes without their staged state. ${kept}`, applied.changes ?? await refresh(repo), { stash });
  }
  // Drop only the entry this switch pushed, wherever it now sits: another
  // stash pushed meanwhile renumbers the stack but is never dropped.
  let dropped = null, gone = false;
  try {
    const list = (await listStashes(repo)).list;
    const at = list.find((entry) => entry.oid === oid);
    gone = !at;
    if (at) {
      dropped = await dropStashHeld(repo, { index: at.index, oid, stack: list.map((entry) => entry.oid), record: false }, current);
    }
  } catch {
    dropped = null;
  }
  const changes = await refresh(repo);
  if (gone) return result("switch", "ok", "", changes);
  if (dropped?.code === "unknown") {
    return result("switch", "unknown", "Reapplied the local changes. Git may still be running. Dropping the stash is unknown.",
      changes, { stash });
  }
  if (!dropped?.ok) {
    return result("switch", "ok", "Reapplied the local changes. The stash was kept.", changes, { stash });
  }
  return result("switch", "ok", "", changes);
}

/** Discard and switch, inside the switch's queue entry: deletes the reviewed
 *  untracked files by name (never ignored files, never nested repositories),
 *  then `switch --discard-changes`, which resets staged and unstaged edits.
 *  A switch Git still refuses is "blocked" with its own words. */
async function discardAndSwitch(repo, { plan, name, mode, args, targetRef, before }, current) {
  const root = repo.root;
  if (!current()) return cancelled("switch");
  const now = await stillPlanned(repo, plan, targetRef);
  if (!now || discardStale(repo, plan.review, now)) {
    return result("switch", "stale", "The checkout or its local changes changed. Review them again.", now ?? before);
  }
  const hidden = await hiddenEditProblem(repo, "Discarding");
  if (hidden) return result("switch", "stale", hidden, now);
  const reviewed = new Set(plan.review.keys);
  // A nested repository is one status entry ending in a slash; Git's clean
  // leaves it without -ff, so it is not asked to.
  const untracked = now.entries
    .filter((row) => row.untracked && reviewed.has(row.key) && !row.path.endsWith("/"))
    .map((row) => row.path);
  // Checked right before the deletion: a reviewed file that became a folder,
  // or sits below a link, must not take anything else with it.
  if (untracked.length) {
    const problem = await worktreePathProblem(repo, untracked);
    if (problem) return result("switch", "stale", problem, now);
  }
  if (!current()) return cancelled("switch");
  let deleted = false;
  if (untracked.length) {
    const results = [];
    try {
      // Clean takes no path list from a file.
      await inPathGroups(untracked, async (group) => {
        if (results.some(({ code }) => code !== 0) || !current()) return;
        results.push(await git(root, [...READ, "--literal-pathspecs", "clean", "-f", "--", ...group],
          { timeout: HOOK_TIMEOUT_MS }));
      });
    } catch {
      return result("switch", "unknown", "Git may still be running. Deleting the untracked files is unknown.", await refresh(repo));
    }
    deleted = results.length > 0;
    const failed = results.find(({ code }) => code !== 0);
    if (failed) {
      return result("switch", "git-error",
        `${gitError(failed, "Git clean failed")} Some of the reviewed untracked files may already be deleted.`,
        await refresh(repo), { stderr: failed.stderr });
    }
  }
  const gone = deleted ? " The reviewed untracked files were already deleted." : "";
  if (!current()) return result("switch", "cancelled", `The worktree is no longer the selected one.${gone}`, await refresh(repo));
  let outcome;
  try {
    outcome = await gitInC(root, args, { timeout: HOOK_TIMEOUT_MS });
  } catch {
    const changes = await refresh(repo);
    if (landed(changes, plan, name)) {
      return result("switch", "ok", "", changes);
    }
    return result("switch", "unknown", `Git may still be running. The checkout result is unknown.${gone}`, changes);
  }
  if (outcome.code !== 0) {
    const message = gitError(outcome, "Git branch action failed");
    const changes = await refresh(repo);
    const held = mode === "switch" && (await listWorktrees(root)).find((wt) => wt.branch === name && !samePath(wt.path, root));
    if (held) {
      return result("switch", "checked-out", `${name} is checked out in another worktree.${gone}`, changes, { worktree: held.path });
    }
    // The whole stderr decides: the message is shortened for display.
    if (SWITCH_REFUSED.test(outcome.stderr || message)) return result("switch", "blocked", `${message}${gone}`, changes, { stderr: outcome.stderr });
    return result("switch", "git-error", `${message}${gone}`, changes, { stderr: outcome.stderr });
  }
  return result("switch", "ok", "", await refresh(repo));
}

/** Branch ref writes: rename, delete (with the unmerged warning), force
 *  delete, set or unset upstream, fast-forward a branch that is not checked
 *  out, and rebase the current branch onto another ref. Delete and rebase run
 *  on the worktree queue; the rest write a single ref, and fast-forward writes
 *  it through `git fetch .`, which refuses anything but a fast-forward. */
export async function writeBranch(repo, action, plan = {}, isCurrent) {
  const root = repo?.root;
  if (!root) throw new Error("writeBranch needs a resolved repository");
  const current = currentCheck(isCurrent);
  const name = typeof plan.name === "string" ? plan.name.trim() : "";
  const act = String(action ?? "");
  const allowed = ["rename", "delete", "force-delete", "upstream", "unset-upstream", "fast-forward", "rebase"];
  if (!allowed.includes(act)) return result("branch", "invalid", "Unknown branch action.", null);
  if (act !== "rebase" && !refName(name)) return result("branch", "invalid", "Enter a valid Git branch name.", null);
  if (act === "force-delete" && plan.confirmed !== true) {
    return result("branch", "invalid", "Confirm deletion of the unmerged branch.");
  }

  return enqueueBranch(repo, async () => {
    if (!current()) return result("branch", "cancelled", "The worktree is no longer the selected one.", null);
    const before = await reviewedState(repo);
    if (!before) return changed("branch");
    const stale = stateStale(plan, before, repo);
    if (stale) return result("branch", "stale", stale, before);
    const touchesWorktree = act === "rebase";
    if (touchesWorktree && repo.bare) return result("branch", "invalid", "Rebase needs a working tree.");
    if (touchesWorktree && before.operation) {
      return result("branch", "operation", `Finish ${before.operation.label} before rebasing.`, before);
    }
    if ((act === "delete" || act === "force-delete") && name === before.branch) {
      return result("branch", "invalid", "The branch checked out here cannot be deleted.", before);
    }
    if (act === "fast-forward" && name === before.branch) {
      return result("branch", "invalid", "The branch checked out here cannot be fast-forwarded from the popup.", before);
    }
    if (act === "rebase" && !before.branch) {
      return result("branch", "invalid", "Check out a branch first.", before);
    }
    // The branch must still be where the popup saw it; a moved branch would
    // rename, delete or fast-forward the wrong tip.
    const deleting = act === "delete" || act === "force-delete";
    const ref = `refs/heads/${name}`;
    const at = deleting || (act !== "rebase" && plan.sha != null) ? await refAt(root, ref) : null;
    if ((deleting && !at) || (act !== "rebase" && plan.sha != null && at !== plan.sha)) {
      return result("branch", "stale", `${name} moved since the popup was opened. Open it again.`, before);
    }
    let onto = null;
    if (act === "rebase") {
      const { ontoRef } = plan;
      if (!branchRef(ontoRef)) return result("branch", "invalid", "Choose a branch to rebase onto.", before);
      if (ontoRef === `refs/heads/${before.branch}`) {
        return result("branch", "invalid", "Choose a different branch to rebase onto.", before);
      }
      onto = await refAt(root, ontoRef);
      if (!onto || (plan.ontoSha != null && onto !== plan.ontoSha)) {
        return result("branch", "stale", "The branch to rebase onto moved. Open the popup again.", before);
      }
    }
    if (act === "rename") {
      const to = typeof plan.to === "string" ? plan.to.trim() : "";
      if (!refName(to)) return result("branch", "invalid", "Enter a valid Git branch name.", before);
    }
    if (act === "upstream" && !refName(plan.upstream)) {
      return result("branch", "invalid", "Choose an upstream branch.", before);
    }
    if (act === "upstream" && plan.upstreamSha && await refAt(root, plan.upstream) !== plan.upstreamSha) return changed("branch");
    if (act === "fast-forward" && plan.sourceSha != null && !objectId(plan.sourceSha)) return changed("branch");
    if (act === "fast-forward" && !branchRef(plan.source)) {
      return result("branch", "invalid", "The branch has no upstream to fast-forward from.", before);
    }
    if (act === "fast-forward") {
      const held = (await listWorktrees(root)).find((wt) => wt.branch === name);
      if (held) return result("branch", "checked-out", `${name} is checked out in another worktree.`, before, { worktree: held.path });
    }
    if ("reviewedUpstream" in plan) {
      const upstream = await git(root, [...READ, "for-each-ref", "--format=%(refname)%00%(upstream)", `refs/heads/${name}`]);
      const row = upstream.stdout.split(/\r?\n/).find((line) => line.startsWith(`refs/heads/${name}\0`));
      if (upstream.code !== 0 || !row || (row.split("\0")[1] || null) !== plan.reviewedUpstream) return changed("branch");
    }
    if (act === "fast-forward" && plan.sourceSha && await refAt(root, plan.source) !== plan.sourceSha) return changed("branch");
    if (!current()) return result("branch", "cancelled", "The worktree is no longer the selected one.", before);

    let args;
    if (act === "rename") args = ["branch", "-m", name, plan.to.trim()];
    else if (act === "delete") args = ["branch", "-d", name];
    else if (act === "force-delete") args = ["branch", "-D", name];
    else if (act === "upstream") args = ["branch", "--set-upstream-to=" + plan.upstream, name];
    else if (act === "unset-upstream") args = ["branch", "--unset-upstream", name];
    else if (act === "fast-forward") args = ["fetch", "--no-tags", "--no-prune", "--no-auto-maintenance",
      "--no-write-fetch-head", "--recurse-submodules=no", ".", `${plan.sourceSha ?? plan.source}:refs/heads/${name}`];
    else args = ["-c", "rebase.updateRefs=false", "rebase", "--no-autostash", "--", onto];

    let outcome;
    try {
      // A rebase replays commits and runs post-checkout hooks; the host's
      // maximum timeout applies. The ref writes run no hooks.
      outcome = await (act === "delete" ? gitInC : git)(root, args, { timeout: HOOK_TIMEOUT_MS });
    } catch {
      const changes = await refresh(repo);
      if (act === "rebase") await recordHeadUndo(repo, "rebase", before, changes, false, onto);
      // What cannot be shown to have landed stays unknown: a branch ref
      // write cannot be told from HEAD at all, and a rebase cut mid-hook
      // proves nothing either way.
      return result("branch", "unknown",
        `The ${act} result is unknown. Git may still be running; check the repository before trying again.`, changes);
    }
    const changes = await refresh(repo);
    if (act === "rebase") await recordHeadUndo(repo, "rebase", before, changes, outcome.code === 0, onto);
    if (outcome.code === 0) {
      if (deleting) recordDeletedBranch(repo, before, ref, at);
      return result("branch", "ok", "", repo.bare ? null : changes);
    }
    const message = gitError(outcome, `git ${act} failed`);
    // A rebase that stops on conflicts leaves its operation state behind:
    // report that shape so the Changes bar picks it up.
    if (act === "rebase" && changes && (changes.operation || changes.conflictCount > 0)) {
      return result("branch", "conflict", message, changes, { stderr: outcome.stderr });
    }
    // An unmerged delete is a question, not a failure: the caller asks, then
    // retries with force-delete.
    if (act === "delete" && /^error: the branch .* is not fully merged/im.test(outcome.stderr)) {
      return result("branch", "unmerged", `${name} is not fully merged. Delete it anyway?`, changes);
    }
    const held = deleting && (await listWorktrees(root)).find((wt) => wt.branch === name && !samePath(wt.path, root));
    if (held && act !== "rebase") {
      return result("branch", "checked-out", `${name} is checked out in another worktree.`, changes, { worktree: held.path });
    }
    return result("branch", "git-error", message, changes, { stderr: outcome.stderr });
  });
}

/** Tag create/delete use the common ref queue. Network writes run outside it. */
export async function writeTag(repo, action, plan = {}, isCurrent) {
  const { name, sha } = plan;
  const ref = `refs/tags/${name}`;
  const current = currentCheck(isCurrent);
  if (!refName(name) || !["create", "delete", "push", "remote-delete"].includes(action)) {
    return result("tag", "invalid", "Choose a valid tag and action.");
  }
  if (action === "push" || action === "remote-delete") {
    return writeNetworkRef(repo, "tag", action, { ...plan, ref }, current);
  }
  return enqueueBranch(repo, async () => {
    if (!current()) return cancelled("tag");
    const before = await reviewedState(repo);
    if (!before) return changed("tag");
    const stale = stateStale(plan, before, repo);
    if (stale) return result("tag", "stale", stale);
    const live = await refAt(repo.root, ref);
    if (action === "delete" && (!live || live !== plan.oid)) return changed("tag");
    if (action === "create" && live) return result("tag", "git-error", `${name} already exists.`);
    const message = String(plan.message ?? "").trim();
    const annotated = plan.signed || plan.annotated;
    if (action === "create" && (!objectId(sha) || !await commitAt(repo.root, sha))) return changed("tag");
    if (action === "create" && annotated && !message) {
      return result("tag", "invalid", "Enter a message for the tag.");
    }
    if (!current()) return cancelled("tag");
    const args = action === "delete" ? ["update-ref", "-d", ref, live]
      : ["tag", ...(annotated ? plan.signed ? ["-s", "-m", message] : ["--no-sign", "-a", "-m", message]
        : ["--no-sign"]), "--", name, sha];
    try {
      const outcome = await git(repo.root, args, { timeout: HOOK_TIMEOUT_MS });
      if (outcome.code !== 0) return result("tag", "git-error", gitError(outcome, "Git tag action failed"));
    } catch {
      try {
        const at = await refAt(repo.root, ref);
        if (action === "delete" ? at === null : (at && (annotated
          ? (await refAt(repo.root, `${ref}^{commit}`)) === sha && at !== sha : at === sha))) {
          return result("tag", "ok", "");
        }
      } catch { /* The tag could not be verified. */ }
      return unknown("tag", action);
    }
    return result("tag", "ok", "");
  });
}

const cancelled = (action) => result(action, "cancelled", "The worktree is no longer selected or writable.");
const changed = (action) => result(action, "stale", "The repository or selected ref changed. Review it again.");
const unknown = (action, verb) => result(action, "unknown", `Git may still be running. The ${verb} result is unknown.`);
const sameRemote = (a, b) => a?.name === b?.name && JSON.stringify(a?.urls) === JSON.stringify(b?.urls)
  && JSON.stringify(a?.pushUrls) === JSON.stringify(b?.pushUrls);

async function liveRepo(repo) {
  const live = await resolveRepo(repo.root);
  return live && samePath(live.root, repo.root) && samePath(live.gitDir, repo.gitDir) ? live : null;
}

async function reviewedState(repo) {
  return await liveRepo(repo) ? refresh(repo) : null;
}

async function writeNetworkRef(repo, kind, action, plan, current) {
  const { remote, ref, oid, confirmed, destination } = plan;
  const deleting = action !== "push";
  if (!remoteName(remote)) return result(kind, "invalid", "Choose a remote.");
  if (deleting && confirmed !== true) {
    return result(kind, "invalid", `Deleting ${ref} on ${remote} needs confirmation first.`);
  }
  const prepared = await enqueueBranch(repo, async () => {
    if (!current()) return cancelled(kind);
    if (!await liveRepo(repo)) return changed(kind);
    const target = (await readRemotes(repo)).find((item) => item.name === remote);
    if (!target || !sameRemote(target, destination) || !objectId(oid)) return changed(kind);
    const localRef = kind === "tag" ? ref : plan.trackingRef;
    if (!localRef || await refAt(repo.root, localRef) !== oid) return changed(kind);
    if (kind !== "tag") {
      const tracking = (await remoteTracking(repo))(localRef);
      if (tracking?.remote !== remote || tracking.ref !== ref) return changed(kind);
    }
    const push = { remote, ref, urls: target.pushUrls };
    return { ...push, endPush: deleting ? null : beginUndoPush(repo, push, oid) };
  });
  if (prepared.code) return prepared;
  try {
    return await pushRemoteRef(repo, prepared, deleting ? null : oid, deleting ? oid : null, current);
  } finally {
    prepared.endPush?.();
  }
}

/** Configure a remote or run a reviewed fetch/deletion using remote.js. */
export async function writeRemote(repo, action, plan = {}, isCurrent) {
  const { name, to, url, destination } = plan;
  const current = currentCheck(isCurrent);
  if (!remoteName(name) || !["add", "set-url", "rename", "remove", "fetch", "prune", "delete-branch"].includes(action)) {
    return result("remote", "invalid", "Choose a valid remote and action.");
  }
  if (action === "delete-branch") {
    if (!refName(plan.branch)) return result("remote", "invalid", "Choose a remote branch.");
    return writeNetworkRef(repo, "remote", action, {
      ...plan, remote: name, ref: `refs/heads/${plan.branch}`,
      trackingRef: plan.trackingRef ?? `refs/remotes/${name}/${plan.branch}`,
    }, current);
  }
  if (action === "remove" && plan.confirmed !== true) {
    return result("remote", "invalid", `Removing ${name} needs confirmation first.`);
  }
  if ((action === "set-url" || action === "add") && !remoteUrl(url)) {
    return result("remote", "invalid", "Enter a URL for the remote.");
  }
  if (action === "rename" && !remoteName(to)) return result("remote", "invalid", "Enter a valid remote name.");
  const prepared = await enqueueBranch(repo, async () => {
    if (!current()) return cancelled("remote");
    if (!await liveRepo(repo)) return changed("remote");
    const remote = (await readRemotes(repo)).find((item) => item.name === name);
    if (action === "add" && remote) return result("remote", "invalid", `${name} is already a remote.`);
    if (action !== "add" && (!remote || !sameRemote(remote, destination))) return changed("remote");
    if (action === "fetch" || action === "prune") return null;
    if (!current()) return cancelled("remote");
    const args = action === "rename" ? [name, to] : action === "remove" ? [name] : [name, url];
    try {
      const outcome = await git(repo.root, ["remote", action, "--", ...args], { timeout: HOOK_TIMEOUT_MS });
      return outcome.code === 0 ? result("remote", "ok", "")
        : result("remote", "git-error", gitError(outcome, `Git remote ${action} failed`));
    } catch {
      return unknown("remote", `${action} on ${name}`);
    }
  });
  return prepared ?? fetchRemote(repo, current, { remote: name, prune: action === "prune" });
}
