// Fixture checks for git(), resolveRepo() and listWorktrees().
// Run: node --import ./test/stubs/hooks.mjs --test test/worktrees.test.js
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, resolveRepo, listWorktrees } from "../mods/gitstave/git.js";
import { writeRemote } from "../mods/gitstave/remote.js";
import { historySnapshot } from "../mods/gitstave/history.js";
import { readChanges } from "../mods/gitstave/changes.js";
import { cleanup, commit, initRepo, normalized, sh, temp } from "./helpers.js";

after(cleanup);

async function remoteOk(root, action, plan) {
  const result = await writeRemote(await resolveRepo(root), action, plan);
  assert.equal(result.code, "ok", result.message);
  return result;
}

test("a linked checkout sees worktree identity changes even when branch tips stay fixed", async () => {
  const dir = initRepo(temp("gitstave-tree-identity-"));
  commit(dir, "base", { files: { "base.txt": "base" } });
  for (const branch of ["first", "second", "observer"]) sh(dir, ["branch", branch]);
  const parent = temp(), observer = join(parent, "observer"), sibling = join(parent, "sibling");
  const moved = join(parent, "moved");
  sh(dir, ["worktree", "add", observer, "observer"]);
  const repo = await resolveRepo(observer);
  let previous = await historySnapshot(repo, "all");
  assert.match(previous.signature, /^v2\0/);
  const steps = [
    [() => sh(dir, ["worktree", "add", sibling, "first"]), "first", sibling, null],
    [() => sh(sibling, ["switch", "second"]), "second", sibling, null],
    [() => sh(dir, ["worktree", "lock", sibling]), "second", sibling, ""],
    [() => sh(dir, ["worktree", "unlock", sibling]), "second", sibling, null],
    [() => sh(dir, ["worktree", "move", sibling, moved]), "second", moved, null],
    [() => sh(dir, ["worktree", "remove", moved]), null, moved, null],
  ];
  for (const [change, branch, path, locked] of steps) {
    change();
    const next = await historySnapshot(repo, "all", { known: previous.signature });
    assert.notEqual(next.signature, previous.signature);
    const ref = next.commits[0].refs.find((ref) => ref.kind === "worktree" && ref.path === normalized(path));
    if (branch) assert.deepEqual([ref?.name, ref?.branch, ref?.locked], [branch, branch, locked]);
    else assert.equal(ref, undefined);
    previous = next;
  }
});

test("git() returns Herdr's raw exec result", async () => {
  const dir = initRepo(temp("gitstave-raw-"));
  const version = await git(dir, ["--version"]);
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^git version /);
  assert.equal(version.stderr, "");
  const missing = await git(dir, ["rev-parse", "-q", "--verify", "no-such-ref"]);
  assert.notEqual(missing.code, 0);
});

test("remote actions fetch, fast-forward and push using a linked worktree", async () => {
  const origin = temp("gitstave-origin-");
  sh(origin, ["init", "-q", "--bare", "-b", "main"]);
  const source = initRepo(temp("gitstave-source-"));
  commit(source, "base", { files: { "base.txt": "base\n" } });
  const unavailable = await writeRemote(await resolveRepo(source), "fetch");
  assert.equal(unavailable.code, "invalid");
  assert.match(unavailable.message, /No Git remote/);
  sh(source, ["remote", "add", "origin", origin]);
  sh(source, ["push", "-qu", "origin", "main"]);

  const main = temp("gitstave-clone-");
  sh(main, ["clone", "-q", origin, "."]);
  sh(main, ["config", "user.name", "Fixture Author"]);
  sh(main, ["config", "user.email", "fixture@example.com"]);
  sh(main, ["config", "commit.gpgsign", "false"]);
  sh(main, ["config", "status.aheadBehind", "false"]);
  const linked = join(temp("gitstave-sync-"), "linked");
  sh(main, ["worktree", "add", "-q", "-b", "sync", linked, "main"]);
  sh(linked, ["branch", "--set-upstream-to", "origin/main"]);
  sh(linked, ["config", "push.default", "upstream"]);
  const repo = await resolveRepo(linked);
  const counts = async () => {
    const { ahead, behind } = await readChanges(repo);
    return [ahead, behind];
  };

  const incoming = commit(source, "incoming", { files: { "incoming.txt": "incoming\n" } });
  await remoteOk(source, "push");
  await remoteOk(linked, "fetch");
  assert.deepEqual(await counts(), [0, 1]);
  assert.notEqual(sh(linked, ["rev-parse", "HEAD"]).trim(), incoming);

  await remoteOk(linked, "pull");
  assert.equal(sh(linked, ["rev-parse", "HEAD"]).trim(), incoming);
  const outgoing = commit(linked, "outgoing", { files: { "outgoing.txt": "outgoing\n" } });
  assert.deepEqual(await counts(), [1, 0]);
  const publish = await writeRemote(await resolveRepo(linked), "push");
  assert.equal(publish.code, "choose-publish");
  await remoteOk(linked, "push-upstream", { target: publish.other });
  assert.equal(sh(origin, ["rev-parse", "main"]).trim(), outgoing);
  assert.deepEqual(await counts(), [0, 0]);

  sh(source, ["pull", "-q", "--ff-only"]);
  commit(source, "remote diverges", { files: { "remote.txt": "remote\n" } });
  await remoteOk(source, "push");
  const local = commit(linked, "local diverges", { files: { "local.txt": "local\n" } });
  const pull = await writeRemote(await resolveRepo(linked), "pull");
  assert.equal(pull.code, "choose-pull");
  assert.equal(sh(linked, ["rev-parse", "HEAD"]).trim(), local);
  assert.deepEqual(await counts(), [1, 1]);
});

// A push the host rejected - a timeout while a pre-push hook still runs - is
// never a plain failure: Git may have landed it, and Git may still be
// running. The tests lower the stub host's exec cap (Herdr's own rejection
// comes at ten minutes) so a hook sleeping past it produces a real rejection.
function slowHook(dir, file, seconds, fail = false) {
  const path = join(dir, ...file.split("/"));
  // `fail` makes the hook refuse the action once its sleep ends, so a Git
  // process the host cut off mid-hook - which on Windows then finishes and
  // resumes - can never make the push the test says was not made.
  writeFileSync(path, `#!/bin/sh\nsleep ${seconds}${fail ? "\nexit 1" : ""}\n`);
  chmodSync(path, 0o755);
}

// A Git process the host cut off mid-hook holds the fixture folder until its
// hook's sleep ends and it exits, so a test that caused that waits it out
// before finishing: the file's cleanup must be able to remove the folder.
const waitHook = (ms = 1200) => new Promise((resolve) => setTimeout(resolve, ms));

test("a slow pre-push hook gets the maximum timeout, and an unlabeled push is unknown", async () => {
  const origin = temp("gitstave-hook-origin-");
  sh(origin, ["init", "-q", "--bare", "-b", "main"]);
  const dir = initRepo(temp("gitstave-hook-push-"));
  commit(dir, "base", { files: { "base.txt": "base\n" } });
  sh(dir, ["remote", "add", "origin", origin]);
  sh(dir, ["push", "-qu", "origin", "main"]);
  commit(dir, "outgoing", { files: { "outgoing.txt": "outgoing\n" } });
  slowHook(dir, ".git/hooks/pre-push", 5, true);
  const repo = await resolveRepo(dir);
  globalThis.__gcExecCalls = [];
  globalThis.__gcExecTimeoutCap = 2_500;
  try {
    const result = await writeRemote(repo, "push");
    assert.equal(result.code, "unknown");
    assert.match(result.message, /may still be running/);
    const pushCall = globalThis.__gcExecCalls.find((call) => call.args.includes("push") && call.args.includes("--porcelain"));
    assert.equal(pushCall?.options?.timeout, 600_000, "the push passes the host's maximum");
    assert.notEqual(sh(origin, ["rev-parse", "main"]).trim(), sh(dir, ["rev-parse", "HEAD"]).trim(),
      "nothing was pushed");
    await waitHook(3000);
  } finally {
    globalThis.__gcExecCalls = null;
    delete globalThis.__gcExecTimeoutCap;
  }
});

test("a push the host rejected that landed is reported as complete", async () => {
  const origin = temp("gitstave-hook-origin2-");
  sh(origin, ["init", "-q", "--bare", "-b", "main"]);
  const dir = initRepo(temp("gitstave-hook-push2-"));
  commit(dir, "base", { files: { "base.txt": "base\n" } });
  sh(dir, ["remote", "add", "origin", origin]);
  sh(dir, ["push", "-qu", "origin", "main"]);
  const outgoing = commit(dir, "outgoing", { files: { "outgoing.txt": "outgoing\n" } });
  // The remote's own post-receive holds the push open after its ref is
  // already updated, exactly a push that landed behind a rejection. The cap
  // leaves room for the whole transfer even on a busy machine, and the hook
  // sleeps well past it.
  slowHook(origin, "hooks/post-receive", 10);
  const repo = await resolveRepo(dir);
  globalThis.__gcExecTimeoutCap = 8_000;
  try {
    const result = await writeRemote(repo, "push");
    assert.equal(result.code, "ok", result.message);
    assert.equal(sh(origin, ["rev-parse", "main"]).trim(), outgoing);
    await waitHook(4000);
  } finally {
    delete globalThis.__gcExecTimeoutCap;
  }
});

test("resolveRepo() finds the worktree, Git dir and common dir", async () => {
  const dir = initRepo(temp("gitstave-repo-"));
  const head = commit(dir, "one", { files: { "a.txt": "one\n" } });
  const repo = await resolveRepo(dir);
  assert.equal(repo.root, normalized(dir));
  assert.equal(repo.gitDir, normalized(join(dir, ".git")));
  assert.equal(repo.commonDir, normalized(join(dir, ".git")));
  assert.equal(repo.branch, "main");
  assert.equal(repo.head, head);
  assert.equal(repo.bare, false);

  // A subfolder resolves to the same checkout.
  const nested = join(dir, "nested", "deeper");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(nested, { recursive: true });
  const fromNested = await resolveRepo(nested);
  assert.equal(fromNested.root, normalized(dir));
  assert.equal(fromNested.head, head);

  // Detached HEAD has no branch, only the commit.
  sh(dir, ["checkout", "-q", "--detach", head]);
  const detached = await resolveRepo(dir);
  assert.equal(detached.branch, null);
  assert.equal(detached.head, head);

  // Unborn repository: a branch but no commit.
  const empty = initRepo(temp("gitstave-unborn-"));
  const unborn = await resolveRepo(empty);
  assert.equal(unborn.branch, "main");
  assert.equal(unborn.head, null);
});

test("resolveRepo() returns null outside a repository", async () => {
  const dir = temp("gitstave-norepo-");
  assert.equal(await resolveRepo(dir), null);
  assert.equal(await resolveRepo(""), null);
});

test("listWorktrees() describes linked, detached and locked checkouts", async () => {
  const dir = initRepo(temp("gitstave-wt-"));
  const head = commit(dir, "one", { files: { "a.txt": "one\n" } });
  const linked = join(temp("gitstave-wt-linked-"), "linked work tree");
  const detached = join(temp("gitstave-wt-detached-"), "detached tree");
  sh(dir, ["worktree", "add", "-q", "-b", "linked", linked]);
  sh(dir, ["worktree", "add", "-q", "--detach", detached, head]);
  sh(dir, ["worktree", "lock", "--reason", "fixture lock", detached]);

  const trees = await listWorktrees(dir);
  assert.equal(trees.length, 3);
  assert.deepEqual(trees.map((tree) => tree.main), [true, false, false]);
  assert.equal(trees[0].path, normalized(dir));
  assert.equal(trees[0].branch, "main");
  assert.equal(trees[0].current, true);
  assert.equal(trees[0].head, head);

  const linkedTree = trees.find((tree) => tree.branch === "linked");
  assert.ok(linkedTree, "linked worktree is listed");
  assert.equal(linkedTree.path, normalized(linked));
  assert.equal(linkedTree.current, false);
  assert.equal(linkedTree.head, head);
  assert.equal(linkedTree.locked, null);

  const detachedTree = trees.find((tree) => tree.detached);
  assert.ok(detachedTree, "detached worktree is listed");
  assert.equal(detachedTree.branch, null);
  assert.equal(detachedTree.locked, "fixture lock");
  assert.equal(detachedTree.prunable, null);

  // A linked checkout shares the main repository's common dir but not its git dir.
  const repo = await resolveRepo(linked);
  const main = await resolveRepo(dir);
  assert.equal(repo.root, normalized(linked));
  assert.equal(repo.branch, "linked");
  assert.equal(repo.commonDir, main.commonDir);
  assert.notEqual(repo.gitDir, main.gitDir);

  const detachedRepo = await resolveRepo(detached);
  assert.equal(detachedRepo.branch, null);
  assert.equal(detachedRepo.head, head);
});

test("listWorktrees() marks a deleted linked checkout prunable", async () => {
  const dir = initRepo(temp("gitstave-prune-"));
  commit(dir, "one", { files: { "a.txt": "one\n" } });
  const linked = join(temp("gitstave-prune-linked-"), "gone tree");
  sh(dir, ["worktree", "add", "-q", "-b", "gone", linked]);
  rmSync(linked, { recursive: true, force: true });
  const trees = await listWorktrees(dir);
  const gone = trees.find((tree) => tree.branch === "gone");
  assert.ok(gone.prunable, "the missing checkout is marked prunable");
  assert.equal(typeof gone.prunable, "string");
});

test("listWorktrees() fails clearly outside a repository", async () => {
  const dir = temp("gitstave-wt-norepo-");
  await assert.rejects(() => listWorktrees(dir), /not a git repository/);
});
