// Fixture checks for git(), resolveRepo() and listWorktrees().
// Run: node --import ./test/stubs/hooks.mjs --test test/worktrees.test.js
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { git, resolveRepo, listWorktrees, runRemote } from "../git.js";
import { readChanges } from "../changes.js";
import { cleanup, commit, initRepo, normalized, sh, temp } from "./helpers.js";

after(cleanup);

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
  await assert.rejects(runRemote(await resolveRepo(source), "fetch"), /No Git remote/);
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
  await runRemote(await resolveRepo(source), "push");
  await runRemote(repo, "fetch");
  assert.deepEqual(await counts(), [0, 1]);
  assert.notEqual(sh(linked, ["rev-parse", "HEAD"]).trim(), incoming);

  await runRemote(repo, "pull");
  assert.equal(sh(linked, ["rev-parse", "HEAD"]).trim(), incoming);
  const outgoing = commit(linked, "outgoing", { files: { "outgoing.txt": "outgoing\n" } });
  assert.deepEqual(await counts(), [1, 0]);
  await runRemote(repo, "push");
  assert.equal(sh(origin, ["rev-parse", "main"]).trim(), outgoing);
  assert.deepEqual(await counts(), [0, 0]);

  sh(source, ["pull", "-q", "--ff-only"]);
  commit(source, "remote diverges", { files: { "remote.txt": "remote\n" } });
  await runRemote(await resolveRepo(source), "push");
  const local = commit(linked, "local diverges", { files: { "local.txt": "local\n" } });
  await assert.rejects(runRemote(repo, "pull"), /fast-forward/i);
  assert.equal(sh(linked, ["rev-parse", "HEAD"]).trim(), local);
  assert.deepEqual(await counts(), [1, 1]);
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
