// Branches, tags and remotes for the Gitstave: the grouped list the header
// popup draws, and the writes behind its actions — switch (local, tracking,
// new), rename, delete, upstream, fast-forward, rebase onto, tag create/delete/
// push, and remote add/edit/rename/remove/fetch/delete-ref. Reads pass the
// READ flags like every other read; writes serialize on the same queues the
// other modules use, with the same discipline: the state the dialog captured
// is rechecked inside the queue, `isCurrent` again just before the mutating
// command, hook-running commands take the host's maximum timeout, and a host
// rejection is never a plain failure — the fresh repository decides between
// "ok" and "unknown", whose wording says Git may still be running.
//
// Shapes
//
// List (readBranches): one parallel round, five processes, run only when the
// popup opens.
//   {
//     head: string|null, branch: string|null, detached, unborn,
//     locals: [{ name, sha, head, upstream, upstreamRemote, track, worktree }],
//       // upstream is the full tracking ref or null; track is Git's
//       // "[ahead 2, behind 1]"/"[gone]" display string or ""; worktree is
//       // the path of another checkout holding the branch, or null.
//     remoteBranches: [{ name, remote, branch, sha }],   // "origin/main"
//     tags: [{ name, sha, oid, annotated }],          // oid is the ref's exact object
//     remotes: [{ name, url, pushUrl, urls, pushUrls }],
//     worktrees: worktree[],                             // as listWorktrees
//   }
//   locals keep the current branch first, then by name; the rest are by name.
//
// Write results follow changes.js: { ok, action, code, message, changes }.
//   Codes beyond the shared ones: "blocked" (a switch that would overwrite
//   local changes; the caller offers Stash and switch), "checked-out" (the
//   branch is held by another worktree; `worktree` in the result names it),
//   "unmerged" (a delete that needs -D; the caller asks before retrying)
//   and "unknown". Deleting anything on a remote always requires the caller's
//   confirmation: the plan carries `confirmed`, and the message names the
//   remote.
import { git, gitError, gitInC, READ, HOOK_TIMEOUT_MS, listWorktrees, resolveRepo, samePath } from "./git.js";
import { readHead, refName } from "./history.js";
import { gitQueueKey, commonQueueKey, enqueueGit, overwriteProblem, pathsWritten, readChanges, staleReason } from "./changes.js";
import { stashProblem } from "./stashes.js";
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

/** The grouped branch list the header popup draws. Throws Git's own error
 *  message; five processes in one parallel round, so opening the popup stays
 *  cheap and nothing runs before it is opened. */
export async function readBranches(repo) {
  const root = repo?.root;
  if (!root) throw new Error("readBranches needs a resolved repository");
  const format = ["%(refname)", "%(objectname)", "%(objecttype)", "%(*objectname)",
    "%(symref)", "%(upstream)", "%(upstream:track)", "%(HEAD)", "%(upstream:remotename)"].join("%00");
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
    const [name, sha, type, peeled, symref, upstream, track, headMark, upstreamRemote] = line.split("\0");
    if (!name || symref) continue; // refs/remotes/<remote>/HEAD is a symbolic alias
    if (name.startsWith("refs/heads/")) {
      const label = name.slice(11);
      if (!refName(label)) continue;
      locals.push({
        name: label, ref: name, sha, head: headMark === "*",
        upstream: upstream || null, upstreamRemote: upstreamRemote || null,
        track: track || "", worktree: null,
      });
    } else if (name.startsWith("refs/remotes/")) {
      const label = name.slice(13);
      if (!refName(label)) continue;
      const target = tracking(name);
      remoteBranches.push({ name: label, ref: name, remote: target?.remote ?? null, branch: target?.ref.slice(11) ?? null, sha });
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
 *  local changes would be lost reports "blocked" — the caller offers Stash
 *  and switch, which re-runs this with `plan.stash`. A branch held by another
 *  worktree reports "checked-out" with the folder in `worktree`. */
export async function writeSwitch(repo, plan = {}, isCurrent) {
  const root = repo?.root;
  if (!root) throw new Error("writeSwitch needs a resolved repository");
  const mode = plan.mode === "switch" || plan.mode === "track" || plan.mode === "create" ? plan.mode : null;
  const name = typeof plan.name === "string" ? plan.name.trim() : "";
  const current = currentCheck(isCurrent);
  if (!mode) return result("switch", "invalid", "Unknown switch action.", null);
  if (!refName(name)) return result("switch", "invalid", "Enter a valid Git branch name.", null);
  const stay = mode === "create" && plan.stay === true;
  if (repo.bare && !stay) return result("switch", "invalid", "Checkout needs a working tree.");
  // A switch to a new branch starts from a full commit id, a ref, or nothing
  // (HEAD); a tracking switch always starts from a remote-tracking ref.
  if (mode !== "switch" && plan.start != null
    && !(objectId(plan.start) || (typeof plan.start === "string" && /^refs\/(heads|remotes)\//.test(plan.start) && refName(plan.start)))) {
    return result("switch", "invalid", "A switch to a new branch needs a full commit id or a ref.", null);
  }

  return enqueueBranch(repo, async () => {
    if (!current()) return result("switch", "cancelled", "The worktree is no longer the selected one.", null);
    if (mode === "track" && !(typeof plan.start === "string" && plan.start.startsWith("refs/remotes/"))) {
      return result("switch", "invalid", "A tracking switch needs a remote branch.", null);
    }
    if ((mode === "track" || mode === "create") && plan.targetSha != null && !objectId(plan.targetSha)) {
      return result("switch", "invalid", "The target commit id is not usable.", null);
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
      : ["switch", tracking, "-c", name, "--", ...start];
    if (plan.stash && !stay) {
      const keys = plan.review?.keys;
      if (keys && (keys.length !== before.review.keys.length || staleReason(repo, plan.review, before, keys))) {
        return result("switch", "stale", "The files to stash changed. Review them again.", before);
      }
      if (before.conflictCount || !before.head || before.entries.some((row) => row.submodule)) {
        return result("switch", "invalid", "This worktree cannot be stashed before switching.", before);
      }
      if (mode !== "switch" && await refAt(root, `refs/heads/${name}`)) return changed("switch");
      const held = mode === "switch" && (await listWorktrees(root)).find((wt) =>
        wt.branch === name && !samePath(wt.path, root));
      if (held) return result("switch", "checked-out", `${name} is checked out in another worktree.`, before, { worktree: held.path });
    }
    // Stash and switch is one queued write: the stash is pushed (tracked and
    // untracked, so a switch that would overwrite either can go ahead), then
    // the switch runs behind it. The shared queue goes first so a stash
    // racing in from a linked checkout cannot interleave with the new entry.
    const commands = plan.stash && !stay
      ? [["stash", "push", "-u", "-m", `Gitstave switch to ${name}`], args]
      : [args];
    let stashed = false;
    for (const command of commands) {
      if (stashed) {
        const saved = "Local changes are in the stash.";
        if (!current()) return result("switch", "cancelled", saved);
        const live = await liveRepo(repo);
        if (!live || stateStale(plan, live, repo)
            || (plan.targetSha != null && await refAt(root, targetRef) !== plan.targetSha)) {
          return result("switch", "stale", `${saved} The checkout changed. Review it again.`);
        }
        if (!current()) return result("switch", "cancelled", saved);
      } else if (!current()) return cancelled("switch");
      // Neither the stash nor the switch may replace a file nobody reviewed.
      // Both are checked before the stash, and the switch again behind it.
      if (!stay) {
        const target = plan.targetSha ?? await refAt(root, targetRef);
        const problem = (command === args ? null : await stashProblem(repo, before.entries))
          ?? (target && target !== before.head
            ? await overwriteProblem(repo, pathsWritten(repo, [before.head, target]), "Switching") : null);
        if (problem && stashed) return result("switch", "stale", `Local changes are in the stash. ${problem}`, await refresh(repo));
        if (problem) return result("switch", "stale", problem, before);
        if (!current()) return stashed ? result("switch", "cancelled", "Local changes are in the stash.") : cancelled("switch");
      }
      let outcome;
      try {
        // post-checkout hooks run on every switch.
        const run = command === args && !stay ? gitInC : git;
        outcome = await run(root, command, { timeout: HOOK_TIMEOUT_MS });
      } catch {
        const changes = await refresh(repo);
        const done = command === args && (stay
          ? await refAt(root, `refs/heads/${name}`).catch(() => null) === (plan.targetSha ?? before.head)
          : changes?.branch === name && (plan.targetSha == null || changes.head === plan.targetSha));
        if (done) return result("switch", "ok", "", changes);
        const step = command === args ? "checkout" : "stash";
        return result("switch", "unknown", `Git may still be running. The ${step} result is unknown.`, changes);
      }
      if (outcome.code !== 0) {
        const message = gitError(outcome, command === args ? "Git branch action failed" : "Git stash failed");
        const changes = await refresh(repo);
        const held = command === args && mode === "switch"
          && (await listWorktrees(root)).find((wt) => wt.branch === name && !samePath(wt.path, root));
        if (held) {
          return result("switch", "checked-out", `${name} is checked out in another worktree.`, changes, { worktree: held.path });
        }
        if (command === args && !plan.stash && /would be overwritten by checkout|Please commit your changes or stash them/i.test(message)) {
          return result("switch", "blocked",
            "Local changes would be overwritten by the switch. Stash and switch, or cancel.", changes);
        }
        return result("switch", "git-error", stashed ? `Local changes are in the stash. ${message}` : message,
          changes, { stderr: outcome.stderr });
      }
      if (command !== args) stashed = true;
    }
    const changes = await refresh(repo);
    return result("switch", "ok", "", repo.bare ? null : changes);
  });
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

    if (act === "rebase") {
      const problem = await overwriteProblem(repo, pathsWritten(repo, [before.head, onto]), "Rebasing");
      if (problem) return result("branch", "stale", problem, before);
      if (!current()) return cancelled("branch");
    }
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
        `The ${act} result is unknown. Git may still be running — check the repository before trying again.`, changes);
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
