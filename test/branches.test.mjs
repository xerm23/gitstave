// Fixture checks for branches.js: the header popup's read, and the writes
// behind switching, renaming, deleting, upstream, fast-forward, rebase onto,
// tags and remotes. Every check drives the real git CLI in its own disposable
// repository, most against a local bare remote, covering the stale HEAD/ref
// refusals, blocked and stash-and-switch checkouts, worktree holds,
// operation blocking, the hook timeout and its unknown outcome.
// Run: node --import ./test/stubs/hooks.mjs --test test/branches.test.mjs
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBranches, writeBranch, writeRemote, writeSwitch, writeTag } from "../branches.js";
import { resolveRepo } from "../history.js";
import { cleanup, commit, initRepo, temp, write } from "./helpers.js";

after(cleanup);

const sh = (cwd, args, env = {}) => execFileSync("git", args, {
  cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
});
const trySh = (cwd, args) => { try { return sh(cwd, args); } catch { return null; } };
const headOf = (dir) => sh(dir, ["rev-parse", "HEAD"]).trim();
const branchOf = (dir) => sh(dir, ["symbolic-ref", "--short", "HEAD"]).trim();

// The standard fixture: a bare origin with main and a remote-only topic, a
// clone whose main tracks it and is one ahead, a local feature branch, and
// an annotated tag. Every test gets a fresh one.
async function fresh() {
  const origin = temp("gitstave-br-origin-");
  sh(origin, ["init", "-q", "--bare", "-b", "main"]);
  const dir = initRepo(temp("gitstave-br-"));
  commit(dir, "base", { day: 1, files: { "shared.txt": "base\n", "main.txt": "main\n" } });
  sh(dir, ["remote", "add", "origin", origin]);
  sh(dir, ["push", "-qu", "origin", "main"]);
  sh(dir, ["checkout", "-q", "-b", "topic"]);
  const remoteTopic = commit(dir, "topic on remote", { day: 2, files: { "topic.txt": "topic\n" } });
  sh(dir, ["push", "-qu", "origin", "topic"]);
  sh(dir, ["checkout", "-q", "main"]);
  const ahead = commit(dir, "local on main", { day: 3, files: { "main.txt": "local\n" } });
  sh(dir, ["tag", "-a", "v1", "-m", "release one"]);
  sh(dir, ["checkout", "-q", "-b", "feature"]);
  const featureTip = commit(dir, "feature work", { day: 4, files: { "shared.txt": "base\nfeature\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  return { dir, origin, repo: await resolveRepo(dir), ahead, remoteTopic, featureTip };
}

// A hook that sleeps past the stub host's lowered exec cap, producing a real
// host rejection the way Herdr's ten-minute one does.
function slowHook(dir, file, seconds, fail = false) {
  const path = join(dir, ...file.split("/"));
  writeFileSync(path, `#!/bin/sh\nsleep ${seconds}${fail ? "\nexit 1" : ""}\n`);
  chmodSync(path, 0o755);
}
const waitHook = (ms = 1200) => new Promise((resolve) => setTimeout(resolve, ms));

function signingKey(dir) {
  const key = join(temp("gitstave-br-key-"), "signing");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { cwd: dir, stdio: "pipe" });
  const signers = key + ".allowed";
  writeFileSync(signers, `fixture@example.com ${readFileSync(key + ".pub", "utf8")}`);
  sh(dir, ["config", "gpg.format", "ssh"]);
  sh(dir, ["config", "user.signingkey", key]);
  sh(dir, ["config", "gpg.ssh.allowedSignersFile", signers]);
}

async function remotePlan(repo, name = "origin") {
  return { name, destination: (await readBranches(repo)).remotes.find((remote) => remote.name === name) };
}

// ---- readBranches -----------------------------------------------------------

test("readBranches() groups locals, remote branches, tags and remotes", async () => {
  const { dir, origin, ahead, remoteTopic, featureTip } = await fresh();
  const list = await readBranches(await resolveRepo(dir));
  assert.equal(list.head, ahead);
  assert.equal(list.branch, "main");
  assert.deepEqual(list.locals.map((local) => local.name), ["main", "feature", "topic"],
    "the current branch is first, the rest by name");
  assert.equal(list.locals[0].head, true);
  assert.equal(list.locals[0].upstream, "refs/remotes/origin/main");
  assert.match(list.locals[0].track, /ahead 1/);
  assert.equal(list.locals.find((local) => local.name === "feature").sha, featureTip);
  assert.deepEqual(list.remoteBranches.map((ref) => ref.name), ["origin/main", "origin/topic"]);
  assert.equal(list.remoteBranches[1].remote, "origin");
  assert.equal(list.remoteBranches[1].branch, "topic");
  assert.equal(list.remoteBranches[1].sha, remoteTopic);
  assert.deepEqual(list.tags.map((tag) => [tag.name, tag.annotated]), [["v1", true]]);
  assert.equal(list.tags[0].sha, ahead, "an annotated tag's sha is its peeled commit");
  assert.deepEqual(list.remotes.map((remote) => remote.name), ["origin"]);
  assert.equal(list.remotes[0].url.replace(/\\/g, "/"), origin.replace(/\\/g, "/").replace(/\/+$/, ""));
  // A branch another worktree holds carries that worktree's folder.
  sh(dir, ["worktree", "add", "-q", temp("br-linked-"), "feature"]);
  const linked = await readBranches(await resolveRepo(dir));
  assert.match(linked.locals.find((local) => local.name === "feature").worktree ?? "", /br-linked/);
  assert.equal(linked.locals.find((local) => local.name === "topic").worktree, null);
});

test("readBranches() reports a detached HEAD and no upstream as null", async () => {
  const { dir, repo, ahead } = await fresh();
  sh(dir, ["checkout", "-q", "--detach", "HEAD"]);
  const list = await readBranches(repo);
  assert.equal(list.detached, true);
  assert.equal(list.branch, null);
  assert.equal(list.head, ahead);
  assert.equal(list.locals.find((local) => local.name === "feature").upstream, null);
});

// ---- writeSwitch ------------------------------------------------------------

test("writeSwitch() switches to a local branch and refuses stale targets", async () => {
  const { dir, repo, featureTip, ahead } = await fresh();
  const ok = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: featureTip, head: ahead, branch: "main",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, "ok", ok.message);
  assert.equal(branchOf(dir), "feature");
  assert.equal(ok.changes.branch, "feature", "status is refreshed after the write");

  const back = await writeSwitch(repo, { mode: "switch", name: "main", head: featureTip, branch: "feature", targetSha: ahead });
  assert.equal(back.code, "ok");
  // The ref being switched to must still be where the popup saw it.
  sh(dir, ["update-ref", "refs/heads/feature", sh(dir, ["rev-parse", "main"]).trim()]);
  const moved = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: featureTip, head: headOf(dir), branch: "main",
  });
  assert.equal(moved.code, "stale");
  assert.match(moved.message, /moved since the popup was opened/);
  assert.equal(branchOf(dir), "main", "nothing switched");
  // A HEAD that moved since the dialog opened is refused the same way.
  const wrongHead = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: sh(dir, ["rev-parse", "refs/heads/feature"]).trim(),
    head: "0".repeat(40), branch: "main",
  });
  assert.equal(wrongHead.code, "stale");
  assert.equal(branchOf(dir), "main");
});

test("writeSwitch() checks out a remote branch as a tracking local one", async () => {
  const { dir, repo, remoteTopic, ahead } = await fresh();
  sh(dir, ["branch", "-D", "topic"]);
  const ok = await writeSwitch(repo, {
    mode: "track", name: "topic", start: "refs/remotes/origin/topic",
    targetSha: remoteTopic, head: ahead, branch: "main",
  });
  assert.equal(ok.code, "ok", ok.message);
  assert.equal(branchOf(dir), "topic");
  assert.equal(sh(dir, ["config", "--get", "branch.topic.remote"]).trim(), "origin");
  assert.equal(sh(dir, ["config", "--get", "branch.topic.merge"]).trim(), "refs/heads/topic");
});

test("writeSwitch() creates a branch from a commit or a remote ref", async () => {
  const { dir, repo, ahead, remoteTopic } = await fresh();
  // The New branch dialog's "Switch to it": a new branch at a commit, no
  // tracking set up.
  const at = await writeSwitch(repo, {
    mode: "create", name: "from-commit", start: remoteTopic, targetSha: remoteTopic,
    head: ahead, branch: "main",
  });
  assert.equal(at.code, "ok");
  assert.equal(branchOf(dir), "from-commit");
  assert.equal(headOf(dir), remoteTopic);
  assert.equal(trySh(dir, ["config", "--get", "branch.from-commit.remote"]), null,
    "a commit start point tracks nothing");
  // From a remote ref of the same name, tracking is what checkout means.
  sh(dir, ["checkout", "-q", "main"]);
  sh(dir, ["branch", "-D", "topic"]);
  const tracked = await writeSwitch(repo, {
    mode: "create", name: "topic", start: "refs/remotes/origin/topic", track: true,
    targetSha: remoteTopic, head: ahead, branch: "main",
  });
  assert.equal(tracked.code, "ok");
  assert.equal(sh(dir, ["config", "--get", "branch.topic.remote"]).trim(), "origin");
  // From a remote ref of another name, --no-track keeps origin/main from
  // becoming the new branch's upstream by accident (V9).
  sh(dir, ["checkout", "-q", "main"]);
  const plain = await writeSwitch(repo, {
    mode: "create", name: "work", start: "refs/remotes/origin/main", track: false,
    targetSha: sh(dir, ["rev-parse", "refs/remotes/origin/main"]).trim(), head: ahead, branch: "main",
  });
  assert.equal(plain.code, "ok");
  assert.equal(branchOf(dir), "work");
  assert.equal(trySh(dir, ["config", "--get", "branch.work.remote"]), null, "no accidental tracking");
  assert.equal(trySh(dir, ["config", "--get", "branch.work.merge"]), null);
});

test("writeSwitch() reports a blocked switch, and stash and switch goes through", async () => {
  const { dir, repo, ahead, featureTip } = await fresh();
  // A local edit to a file the other branch changes differently.
  write(dir, "shared.txt", "dirty edit\n");
  const blocked = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: featureTip, head: ahead, branch: "main",
  });
  assert.equal(blocked.code, "blocked");
  assert.match(blocked.message, /Local changes would be overwritten/);
  assert.equal(branchOf(dir), "main");

  const stashed = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: featureTip, head: headOf(dir), branch: "main", stash: true,
  });
  assert.equal(stashed.code, "ok");
  assert.equal(branchOf(dir), "feature");
  assert.match(sh(dir, ["stash", "list"]).trim(), /Gitstave switch to feature/);
  assert.equal(sh(dir, ["status", "--porcelain"]).trim(), "", "the worktree is clean after the switch");
});

test("writeSwitch() offers the worktree that holds a checked-out branch", async () => {
  const { dir, repo, ahead, featureTip } = await fresh();
  const linked = temp("br-hold-");
  sh(dir, ["worktree", "add", "-q", linked, "feature"]);
  const held = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: featureTip, head: ahead, branch: "main",
  });
  assert.equal(held.code, "checked-out");
  assert.match(held.worktree, /br-hold/);
  assert.equal(branchOf(dir), "main", "nothing switched");
});

test("writeSwitch() refuses while a Git operation is running and when not current", async () => {
  const { dir, repo, featureTip } = await fresh();
  // A merge that stops on conflicts leaves an operation behind.
  sh(dir, ["switch", "topic"]);
  commit(dir, "merge edit on topic", { files: { "shared.txt": "topic edit\n" } });
  sh(dir, ["switch", "main"]);
  write(dir, "shared.txt", "merge edit\n");
  sh(dir, ["add", "shared.txt"]);
  commit(dir, "merge edit on main");
  assert.equal(trySh(dir, ["merge", "topic"]), null);
  const busy = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: featureTip, head: headOf(dir), branch: "main",
  });
  assert.equal(busy.code, "operation");
  assert.match(busy.message, /before switching branches/);
  sh(dir, ["merge", "--abort"]);

  const cancelled = await writeSwitch(repo, {
    mode: "switch", name: "feature", targetSha: featureTip, head: headOf(dir), branch: "main",
  }, () => false);
  assert.equal(cancelled.code, "cancelled");
  assert.equal(branchOf(dir), "main");
});

test("writeSwitch() passes the hook timeout and reports a cut-off switch that landed", async () => {
  const { dir, repo, ahead, featureTip } = await fresh();
  slowHook(dir, ".git/hooks/post-checkout", 5);
  globalThis.__gcExecCalls = [];
  globalThis.__gcExecTimeoutCap = 2_000;
  try {
    const result = await writeSwitch(repo, {
      mode: "switch", name: "feature", targetSha: featureTip, head: ahead, branch: "main",
    });
    const call = globalThis.__gcExecCalls.find((c) => c.args.includes("switch"));
    assert.equal(call?.options?.timeout, 600_000, "the switch passes the host's maximum");
    // The host cut Git off mid-hook, but the checkout itself had already
    // happened: the fresh state proves it, and it is never a plain failure.
    assert.equal(result.code, "ok", result.message);
    assert.equal(branchOf(dir), "feature");
    await waitHook(3000);
  } finally {
    globalThis.__gcExecCalls = null;
    delete globalThis.__gcExecTimeoutCap;
  }
});

// ---- writeBranch ------------------------------------------------------------

test("writeBranch() renames a branch, including the one checked out", async () => {
  const { dir, repo, ahead, featureTip } = await fresh();
  const ok = await writeBranch(repo, "rename", { name: "feature", to: "renamed", sha: featureTip, head: ahead, branch: "main" });
  assert.equal(ok.code, "ok", ok.message);
  assert.equal(trySh(dir, ["rev-parse", "--verify", "refs/heads/feature"]), null);
  assert.equal(sh(dir, ["rev-parse", "refs/heads/renamed"]).trim(), featureTip);
  // Renaming the branch checked out here moves HEAD's name with it.
  const mine = await writeBranch(repo, "rename", { name: "main", to: "trunk", head: ahead, branch: "main" });
  assert.equal(mine.code, "ok");
  assert.equal(branchOf(dir), "trunk");

  const bad = await writeBranch(repo, "rename", { name: "trunk", to: "has space", head: headOf(dir), branch: "trunk" });
  assert.equal(bad.code, "invalid");
  const missing = await writeBranch(repo, "rename", { name: "ghost", to: "spooky", head: headOf(dir), branch: "trunk" });
  assert.equal(missing.code, "git-error");
});

test("writeBranch() deletes merged branches and asks before unmerged ones", async () => {
  const { dir, repo, ahead, featureTip } = await fresh();
  // A branch whose tip is an ancestor of HEAD counts as merged.
  sh(dir, ["branch", "merged", ahead]);
  const gone = await writeBranch(repo, "delete", { name: "merged", sha: ahead, head: ahead, branch: "main" });
  assert.equal(gone.code, "ok");
  assert.equal(trySh(dir, ["rev-parse", "--verify", "refs/heads/merged"]), null);
  // feature's tip never reached main.
  const reviewed = { name: "feature", sha: featureTip, head: ahead, branch: "main" };
  const wary = await writeBranch(repo, "delete", reviewed);
  assert.equal(wary.code, "unmerged");
  assert.match(wary.message, /not fully merged/);
  assert.ok(sh(dir, ["rev-parse", "--verify", "refs/heads/feature"]), "the branch survives the question");
  assert.equal((await writeBranch(repo, "force-delete", reviewed)).code, "invalid");
  const forced = await writeBranch(repo, "force-delete", { ...reviewed, confirmed: true });
  assert.equal(forced.code, "ok");
  assert.equal(trySh(dir, ["rev-parse", "--verify", "refs/heads/feature"]), null);
  // The branch checked out here cannot be deleted at all.
  const mine = await writeBranch(repo, "delete", { name: "main", sha: ahead, head: headOf(dir), branch: "main" });
  assert.equal(mine.code, "invalid");
  // A branch another worktree holds is refused with its folder named.
  const linked = temp("br-del-");
  sh(dir, ["branch", "held", ahead]);
  sh(dir, ["worktree", "add", "-q", linked, "held"]);
  const held = await writeBranch(repo, "delete", { name: "held", sha: ahead, head: headOf(dir), branch: "main" });
  assert.equal(held.code, "checked-out");
  assert.match(held.worktree, /br-del/);
});

test("writeBranch() sets and unsets an upstream", async () => {
  const { dir, repo, ahead, featureTip } = await fresh();
  const set = await writeBranch(repo, "upstream", {
    name: "feature", upstream: "refs/remotes/origin/topic", sha: featureTip, head: ahead, branch: "main",
  });
  assert.equal(set.code, "ok");
  assert.equal(sh(dir, ["config", "--get", "branch.feature.merge"]).trim(), "refs/heads/topic");
  const unset = await writeBranch(repo, "unset-upstream", { name: "feature", head: headOf(dir), branch: "main" });
  assert.equal(unset.code, "ok");
  assert.equal(trySh(dir, ["config", "--get", "branch.feature.remote"]), null);
  const bad = await writeBranch(repo, "upstream", { name: "feature", upstream: "not a ref", head: headOf(dir), branch: "main" });
  assert.equal(bad.code, "invalid");
});

test("writeBranch() fast-forwards a branch that is not checked out", async () => {
  const { dir, origin, repo, ahead } = await fresh();
  // A second clone pushes a new commit to origin's main; the local "old"
  // branch is left behind at what the popup saw.
  const other = temp("gitstave-br-second-");
  sh(other, ["clone", "-q", origin, "."]);
  sh(other, ["config", "user.name", "Fixture Author"]);
  sh(other, ["config", "user.email", "fixture@example.com"]);
  commit(other, "from elsewhere", { day: 5, files: { "main.txt": "elsewhere\n" } });
  sh(other, ["push", "-q", "origin", "main"]);
  const base = sh(dir, ["rev-parse", "refs/remotes/origin/main"]).trim();
  sh(dir, ["branch", "old", base]);
  sh(dir, ["fetch", "-q", "origin"]);
  const moved = sh(dir, ["rev-parse", "refs/remotes/origin/main"]).trim();
  const heldPath = temp("gitstave-br-fast-forward-");
  sh(dir, ["worktree", "add", "-b", "held", heldPath, base]);
  const held = await writeBranch(repo, "fast-forward", {
    name: "held", sha: base, source: "refs/remotes/origin/main", sourceSha: moved, head: ahead, branch: "main",
  });
  assert.equal(held.code, "checked-out");
  assert.equal(headOf(heldPath), base);
  const ok = await writeBranch(repo, "fast-forward", {
    name: "old", sha: base, source: "refs/remotes/origin/main", sourceSha: moved, head: headOf(dir), branch: "main",
  });
  assert.equal(ok.code, "ok", ok.message);
  assert.equal(sh(dir, ["rev-parse", "refs/heads/old"]).trim(), moved);
  // A branch that cannot be fast-forwarded is refused, not clobbered.
  const diverged = commit(dir, "local only", { day: 6, files: { "main.txt": "local only\n" } });
  sh(dir, ["branch", "newer", diverged]);
  const refused = await writeBranch(repo, "fast-forward", {
    name: "newer", sha: diverged, source: "refs/remotes/origin/main", head: headOf(dir), branch: "main",
  });
  assert.equal(refused.code, "git-error");
  assert.match(refused.message, /rejected|fast-forward/i);
  assert.equal(sh(dir, ["rev-parse", "refs/heads/newer"]).trim(), diverged);
  // The branch checked out here is not the popup's to move, and a moved
  // branch is stale before the write runs.
  const mine = await writeBranch(repo, "fast-forward", {
    name: "main", sha: headOf(dir), source: "refs/remotes/origin/main", head: headOf(dir), branch: "main",
  });
  assert.equal(mine.code, "invalid");
  sh(dir, ["update-ref", "refs/heads/old", ahead]);
  const stale = await writeBranch(repo, "fast-forward", {
    name: "old", sha: base, source: "refs/remotes/origin/main", head: headOf(dir), branch: "main",
  });
  assert.equal(stale.code, "stale");
});

test("writeBranch() rebases the current branch onto another", async () => {
  const { dir, repo } = await fresh();
  // The branches change different files and replay cleanly.
  sh(dir, ["checkout", "-q", "-b", "onto-work"]);
  commit(dir, "onto work", { day: 5, files: { "shared.txt": "onto\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  sh(dir, ["checkout", "-q", "-b", "side"]);
  commit(dir, "side work", { day: 6, files: { "side.txt": "side\n" } });
  const ontoSha = sh(dir, ["rev-parse", "refs/heads/onto-work"]).trim();
  const ok = await writeBranch(repo, "rebase", {
    ontoRef: "refs/heads/onto-work", ontoSha, head: headOf(dir), branch: "side",
  });
  assert.equal(ok.code, "ok", ok.message);
  assert.equal(branchOf(dir), "side");
  assert.equal(sh(dir, ["rev-parse", "refs/heads/onto-work"]).trim(), ontoSha,
    "the rebased-onto branch itself did not move");
  assert.match(sh(dir, ["log", "-1", "--format=%B"]).trim(), /side work/);

  // A conflict stops the rebase and reports the operation for the bar.
  const other = initRepo(temp("gitstave-br-rebase-"));
  write(other, "shared.txt", "base\n");
  commit(other, "base");
  sh(other, ["checkout", "-q", "-b", "left"]);
  commit(other, "left", { files: { "shared.txt": "left\n" } });
  sh(other, ["checkout", "-q", "main"]);
  sh(other, ["checkout", "-q", "-b", "right"]);
  commit(other, "right", { files: { "shared.txt": "right\n" } });
  sh(other, ["checkout", "-q", "main"]);
  sh(other, ["checkout", "-q", "right"]);
  const conflict = await writeBranch(await resolveRepo(other), "rebase", {
    ontoRef: "refs/heads/left", ontoSha: sh(other, ["rev-parse", "refs/heads/left"]).trim(),
    head: headOf(other), branch: "right",
  });
  assert.equal(conflict.code, "conflict", conflict.message);
  assert.match(conflict.message, /could not apply|conflict/i);
  assert.equal(conflict.changes.operation?.name, "rebase");
  assert.equal(conflict.changes.conflictCount, 1);
  sh(other, ["rebase", "--abort"]);

  // Onto itself, or an onto branch that moved, never runs.
  const same = await writeBranch(await resolveRepo(other), "rebase", {
    ontoRef: "refs/heads/right", head: headOf(other), branch: "right",
  });
  assert.equal(same.code, "invalid");
  sh(other, ["update-ref", "refs/heads/left", sh(other, ["rev-parse", "main"]).trim()]);
  const moved = await writeBranch(await resolveRepo(other), "rebase", {
    ontoRef: "refs/heads/left", ontoSha: "0".repeat(40), head: headOf(other), branch: "right",
  });
  assert.equal(moved.code, "stale");
});

// ---- writeTag ---------------------------------------------------------------

test("writeTag() creates annotated, signed and lightweight tags", async () => {
  const { dir, repo, ahead } = await fresh();
  const annotated = await writeTag(repo, "create", { name: "va", annotated: true, message: "annotated", sha: ahead, head: ahead, branch: "main" });
  assert.equal(annotated.code, "ok");
  assert.equal(sh(dir, ["cat-file", "-t", "refs/tags/va"]).trim(), "tag");
  assert.equal(sh(dir, ["rev-parse", "refs/tags/va^{}"]).trim(), ahead);

  signingKey(dir);
  const signed = await writeTag(repo, "create", { name: "vs", message: "signed", signed: true, sha: ahead, head: headOf(dir), branch: "main" });
  assert.equal(signed.code, "ok");
  assert.equal(sh(dir, ["cat-file", "-t", "refs/tags/vs"]).trim(), "tag");
  sh(dir, ["verify-tag", "vs"]);

  const light = await writeTag(repo, "create", { name: "vl", sha: ahead, head: headOf(dir), branch: "main" });
  assert.equal(light.code, "ok");
  assert.equal(sh(dir, ["cat-file", "-t", "refs/tags/vl"]).trim(), "commit");

  const bare = await writeTag(repo, "create", { name: "vnope", annotated: true, sha: ahead, head: headOf(dir), branch: "main" });
  assert.equal(bare.code, "invalid");
  assert.match(bare.message, /Enter a message/);
  const dup = await writeTag(repo, "create", { name: "va", message: "again", head: headOf(dir), branch: "main" });
  assert.equal(dup.code, "git-error");
  assert.match(dup.message, /already exists/);
  const gone = await writeTag(repo, "create", { name: "vz", message: "x", sha: "0".repeat(40), head: ahead, branch: "main" });
  assert.equal(gone.code, "stale");
});

test("writeTag() deletes, pushes, and deletes on a remote only when confirmed", async () => {
  const { dir, origin, repo, ahead } = await fresh();
  const v1 = sh(dir, ["rev-parse", "refs/tags/v1"]).trim();
  const gone = await writeTag(repo, "delete", { name: "v1", head: ahead, branch: "main", oid: v1 });
  assert.equal(gone.code, "ok");
  assert.equal(trySh(dir, ["rev-parse", "--verify", "refs/tags/v1"]), null);

  sh(dir, ["tag", "-a", "va", "-m", "release", ahead]);
  const { destination } = await remotePlan(repo);
  const oid = sh(dir, ["rev-parse", "refs/tags/va"]).trim();
  const pushed = await writeTag(repo, "push", { name: "va", remote: "origin", oid, destination });
  assert.equal(pushed.code, "ok");
  assert.equal(sh(origin, ["rev-parse", "refs/tags/va"]).trim(), oid);

  const unconfirmed = await writeTag(repo, "remote-delete", { name: "va", remote: "origin" });
  assert.equal(unconfirmed.code, "invalid");
  assert.match(unconfirmed.message, /needs confirmation/);
  assert.ok(sh(origin, ["rev-parse", "--verify", "refs/tags/va"]), "the remote keeps the tag");
  const confirmed = await writeTag(repo, "remote-delete", { name: "va", remote: "origin", confirmed: true, oid, destination });
  assert.equal(confirmed.code, "ok");
  assert.equal(trySh(origin, ["rev-parse", "--verify", "refs/tags/va"]), null, "the remote has no tags left");
  const badRemote = await writeTag(repo, "push", { name: "v1", remote: "nowhere" });
  assert.equal(badRemote.code, "stale");
});

test("writeTag() reports a push cut off mid-hook as unknown", async () => {
  const { dir, origin, repo, ahead } = await fresh();
  sh(dir, ["tag", "va", ahead]);
  const { destination } = await remotePlan(repo);
  slowHook(dir, ".git/hooks/pre-push", 5, true);
  globalThis.__gcExecTimeoutCap = 2_000;
  try {
    const result = await writeTag(repo, "push", { name: "va", remote: "origin", oid: ahead, destination });
    assert.equal(result.code, "unknown");
    assert.match(result.message, /may still be running/);
    assert.equal(trySh(origin, ["rev-parse", "--verify", "refs/tags/va"]), null, "nothing was pushed");
    await waitHook(3000);
  } finally {
    delete globalThis.__gcExecTimeoutCap;
  }
});

// ---- writeRemote ------------------------------------------------------------

test("writeRemote() adds, edits, renames and removes remotes", async () => {
  const { dir, origin, repo } = await fresh();
  const added = await writeRemote(repo, "add", { name: "up", url: origin });
  assert.equal(added.code, "ok");
  assert.match(sh(dir, ["remote", "-v"]), /up\t/);
  const duplicate = await writeRemote(repo, "add", { name: "up", url: origin });
  assert.equal(duplicate.code, "invalid");

  const edited = await writeRemote(repo, "set-url", { ...await remotePlan(repo, "up"), url: origin.replace(/\/+$/, "") + "/" });
  assert.equal(edited.code, "ok");
  assert.match(sh(dir, ["remote", "get-url", "up"]).trim(), /\/$/);

  const renamed = await writeRemote(repo, "rename", { ...await remotePlan(repo, "up"), to: "second" });
  assert.equal(renamed.code, "ok");
  assert.equal(sh(dir, ["remote"]).trim(), "origin\nsecond");

  // Removing a remote takes its tracking refs with it, and always asks.
  const unconfirmed = await writeRemote(repo, "remove", { name: "second" });
  assert.equal(unconfirmed.code, "invalid");
  const removed = await writeRemote(repo, "remove", { ...await remotePlan(repo, "second"), confirmed: true });
  assert.equal(removed.code, "ok");
  assert.equal(sh(dir, ["remote"]).trim(), "origin");
  // A remote that vanished since the popup was opened is stale, not failed.
  const ghost = await writeRemote(repo, "remove", { name: "ghost", confirmed: true });
  assert.equal(ghost.code, "stale");
});

test("writeRemote() fetches, prunes and deletes a branch on a remote", async () => {
  const { dir, origin, repo, remoteTopic } = await fresh();
  // A new branch appears on the origin after the popup was opened.
  const other = temp("gitstave-br-fetch-");
  sh(other, ["clone", "-q", origin, "."]);
  sh(other, ["config", "user.name", "Fixture Author"]);
  sh(other, ["config", "user.email", "fixture@example.com"]);
  commit(other, "new remote branch", { day: 5, files: { "new.txt": "new\n" } });
  sh(other, ["push", "-q", "origin", "HEAD:refs/heads/fresh"]);
  const fetched = await writeRemote(repo, "fetch", await remotePlan(repo));
  assert.equal(fetched.code, "ok");
  assert.equal(sh(dir, ["rev-parse", "refs/remotes/origin/fresh"]).trim(), sh(other, ["rev-parse", "HEAD"]).trim());

  // A branch deleted on the origin keeps its tracking ref until prune.
  sh(other, ["push", "-q", "origin", "--delete", "refs/heads/fresh"]);
  const pruned = await writeRemote(repo, "prune", await remotePlan(repo));
  assert.equal(pruned.code, "ok");
  assert.equal(trySh(dir, ["rev-parse", "--verify", "refs/remotes/origin/fresh"]), null);
  assert.ok(sh(dir, ["rev-parse", "--verify", "refs/remotes/origin/topic"]),
    "the untouched tracking ref stays");

  // Deleting a branch on a remote always asks and names the remote.
  const unconfirmed = await writeRemote(repo, "delete-branch", { name: "origin", branch: "topic" });
  assert.equal(unconfirmed.code, "invalid");
  assert.match(unconfirmed.message, /Deleting refs\/heads\/topic on origin needs confirmation/);
  assert.equal(sh(origin, ["rev-parse", "--verify", "refs/heads/topic"]).trim(), remoteTopic,
    "the remote branch survives the unconfirmed attempt");
  const gone = await writeRemote(repo, "delete-branch", { ...await remotePlan(repo), branch: "topic", oid: remoteTopic, confirmed: true });
  assert.equal(gone.code, "ok");
  assert.equal(trySh(origin, ["rev-parse", "--verify", "refs/heads/topic"]), null);
});

test("remote deletion leases the actual branch from the reviewed fetch refspec", async () => {
  const { dir, origin, repo, ahead, remoteTopic } = await fresh();
  sh(dir, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
  sh(dir, ["config", "--add", "remote.origin.fetch", "+refs/heads/topic:refs/remotes/origin/alias"]);
  sh(dir, ["fetch", "origin"]);
  const list = await readBranches(repo);
  const alias = list.remoteBranches.find((row) => row.name === "origin/alias");
  assert.equal(alias.branch, "topic");
  const plan = {
    name: "origin", branch: alias.branch, trackingRef: alias.ref, oid: alias.sha,
    destination: list.remotes[0], confirmed: true,
  };
  // A push by URL uploads the object without overwriting origin/alias in
  // this checkout, where that name is also a fetch refspec destination.
  sh(dir, ["push", origin, `${ahead}:refs/heads/alias`]);
  sh(origin, ["update-ref", "refs/heads/topic", ahead, remoteTopic]);
  const moved = await writeRemote(repo, "delete-branch", plan);
  assert.equal(moved.code, "stale", moved.message);
  assert.match(moved.message, /on origin changed/);
  assert.equal(sh(origin, ["rev-parse", "refs/heads/topic"]).trim(), ahead);
  assert.equal(sh(origin, ["rev-parse", "refs/heads/alias"]).trim(), ahead);
  sh(origin, ["update-ref", "refs/heads/topic", remoteTopic]);
  assert.equal((await writeRemote(repo, "delete-branch", { ...plan, branch: "alias" })).code, "stale");
  const deleted = await writeRemote(repo, "delete-branch", plan);
  assert.equal(deleted.code, "ok", deleted.message);
  assert.equal(trySh(origin, ["rev-parse", "--verify", "refs/heads/topic"]), null);
  assert.equal(sh(origin, ["rev-parse", "refs/heads/alias"]).trim(), ahead);
});

test("a changed push destination and a replaced annotated tag invalidate reviewed writes", async () => {
  const { dir, origin, repo, ahead } = await fresh();
  const { tags, remotes: [destination] } = await readBranches(repo);
  const { oid } = tags.find((tag) => tag.name === "v1");
  const spare = temp("gitstave-br-spare-");
  sh(spare, ["init", "--bare"]);
  sh(dir, ["remote", "set-url", "--push", "origin", spare]);
  const push = { name: "v1", remote: "origin", oid, destination };
  assert.equal((await writeTag(repo, "push", push)).code, "stale");
  assert.equal(trySh(spare, ["rev-parse", "--verify", "refs/tags/v1"]), null);
  assert.equal(trySh(origin, ["rev-parse", "--verify", "refs/tags/v1"]), null);
  sh(dir, ["tag", "-f", "-am", "Replaced at the same commit", "v1", ahead]);
  assert.equal((await writeTag(repo, "delete", { name: "v1", oid, head: ahead, branch: "main" })).code, "stale");
  assert.match(sh(dir, ["cat-file", "-p", "refs/tags/v1"]), /Replaced at the same commit/);
});
