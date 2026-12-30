// Fixture checks for writeCommitAction(): the History row menu's writes.
// Every check drives the real git CLI in its own disposable repository (or a
// linked worktree), covering the stale HEAD/ref refusals, operation blocking,
// conflict recovery, the three reset modes and dirty checkouts.
// Run: node --import ./test/stubs/hooks.mjs --test test/commit-actions.test.js
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import "./app-home.mjs";
import { mergeMessage, writeCommitAction, writeChanges, detectOperation } from "../mods/gitstave/changes.js";
import { resolveRepo } from "../mods/gitstave/history.js";
import { cleanup, commit, initRepo, remove, temp, write } from "./helpers.js";

after(cleanup);

const sh = (cwd, args) => execFileSync("git", args, {
  cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
});
const trySh = (cwd, args) => { try { return sh(cwd, args); } catch { return null; } };
const headOf = (dir) => sh(dir, ["rev-parse", "HEAD"]).trim();

// The standard fixture: main carries tip1 and other; a feature branch carries
// tip2 (shared.txt edited, feature.txt added). Every test gets a fresh one so
// a write's side effects cannot leak between checks.
async function fresh() {
  const dir = initRepo(temp("gitstave-actions-"));
  write(dir, "shared.txt", "one\n");
  write(dir, "main-only.txt", "main\n");
  const tip1 = commit(dir, "first", { day: 1 });
  sh(dir, ["checkout", "-q", "-b", "feature"]);
  write(dir, "shared.txt", "one\nfeature\n");
  write(dir, "feature.txt", "feature\n");
  const tip2 = commit(dir, "second on feature", { day: 2 });
  sh(dir, ["checkout", "-q", "main"]);
  const other = commit(dir, "third on main", { day: 3, files: { "main-only.txt": "main again\n" } });
  return { dir, repo: await resolveRepo(dir), tip1, tip2, other };
}

test("writeCommitAction() creates a branch without moving the checkout", async () => {
  const { dir, repo, tip1, tip2 } = await fresh();
  const result = await writeCommitAction(repo, "branch", { sha: tip1, name: "topic", head: headOf(dir) });
  assert.equal(result.ok, true);
  assert.equal(result.code, "ok");
  assert.equal(sh(dir, ["rev-parse", "--verify", "refs/heads/topic"]).trim(), tip1);
  assert.equal(sh(dir, ["symbolic-ref", "--short", "HEAD"]).trim(), "main", "the checkout stays");
  // A ref creation also checks the checkout shown when the menu opened.
  const moved = await writeCommitAction(repo, "branch", { sha: tip2, name: "topic2", head: "0".repeat(40) });
  assert.equal(moved.code, "stale");
  assert.equal(trySh(dir, ["rev-parse", "--verify", "refs/heads/topic2"]), null);
});

test("writeCommitAction() creates a lightweight tag and reports duplicates", async () => {
  const { dir, repo, tip1 } = await fresh();
  sh(dir, ["config", "tag.gpgSign", "true"]);
  const result = await writeCommitAction(repo, "tag", { sha: tip1, name: "v9", head: headOf(dir) });
  assert.equal(result.ok, true);
  assert.equal(sh(dir, ["cat-file", "-t", "refs/tags/v9"]).trim(), "commit", "lightweight");
  assert.equal(sh(dir, ["rev-parse", "refs/tags/v9"]).trim(), tip1);

  const dup = await writeCommitAction(repo, "tag", { sha: tip1, name: "v9", head: headOf(dir) });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, "git-error");
  assert.match(dup.message, /already exists/);
  assert.ok(dup.changes, "status is refreshed even on failure");

  const bad = await writeCommitAction(repo, "branch", { sha: tip1, name: "-oops", head: headOf(dir) });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "invalid");
  assert.match(bad.message, /valid Git ref name/);

  const spaces = await writeCommitAction(repo, "branch", { sha: tip1, name: "has space", head: headOf(dir) });
  assert.equal(spaces.ok, false);
  assert.equal(spaces.code, "invalid");
});

test("writeCommitAction() merges a named ref into the current branch", async () => {
  const { dir, repo, tip2 } = await fresh();
  const result = await writeCommitAction(repo, "merge", {
    sha: tip2, ref: "refs/heads/feature", refSha: tip2, head: headOf(dir), branch: "main",
  });
  assert.equal(result.ok, true);
  assert.ok(existsSync(join(dir, "feature.txt")), "the merge brought the file in");
  assert.equal(sh(dir, ["log", "-1", "--format=%P"]).trim().split(" ").length, 2, "a merge commit was made");
  assert.equal(sh(dir, ["log", "-1", "--format=%s"]).trim(), "Merge branch 'feature'",
    "the message names the branch, and Git leaves out \"into main\"");

  // A moved source ref is refused as stale before any merge runs.
  sh(dir, ["update-ref", "refs/heads/feature", sh(dir, ["rev-parse", "main"]).trim()]);
  const stale = await writeCommitAction(repo, "merge", {
    sha: tip2, ref: "refs/heads/feature", refSha: tip2, head: headOf(dir), branch: "main",
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "stale");
  assert.match(stale.message, /no longer points at/);
});

test("a merge of a remote-tracking ref is worded as Git words it, with into and merge.suppressDest", async () => {
  const { dir, repo, tip2 } = await fresh();
  sh(dir, ["update-ref", "refs/remotes/origin/feature", tip2]);
  sh(dir, ["checkout", "-q", "-b", "work"]);
  const plan = () => ({ sha: tip2, ref: "refs/remotes/origin/feature", head: headOf(dir), branch: "work" });
  const result = await writeCommitAction(repo, "merge", plan());
  assert.equal(result.ok, true, result.message);
  assert.equal(sh(dir, ["log", "-1", "--format=%s"]).trim(), "Merge remote-tracking branch 'origin/feature' into work");

  assert.equal(await mergeMessage(dir, "refs/heads/x", "work"), "Merge branch 'x' into work");
  assert.equal(await mergeMessage(dir, "refs/heads/x", "master"), "Merge branch 'x'");
  assert.equal(await mergeMessage(dir, "refs/tags/v1", "work"), null, "a ref Git does not name keeps Git's wording");
  sh(dir, ["config", "merge.suppressDest", "w*"]);
  assert.equal(await mergeMessage(dir, "refs/heads/x", "work"), "Merge branch 'x'");
  assert.equal(await mergeMessage(dir, "refs/heads/x", "main"), "Merge branch 'x' into main");
  sh(dir, ["config", "--add", "merge.suppressDest", ""]);
  assert.equal(await mergeMessage(dir, "refs/heads/x", "work"), "Merge branch 'x' into work", "an empty value clears the list");
});

test("merge.suppressDest patterns match the way Git's own merge reads them", async () => {
  const { dir, tip1 } = await fresh();
  const cases = [
    ["rel*", "rel/x"], ["rel/*", "rel/x"], ["rel/*", "rel/x/y"], ["rel?x", "rel/x"],
    ["**/x", "rel/x"], ["**/x", "x"], ["rel/**", "rel/a/b"], ["a/**/b", "a/b"], ["a/**/b", "a/c/d/b"],
    ["a**b", "a/b"], ["**", "rel/x"], ["[r-t]el/[!a]", "rel/x"], ["[^r]el/x", "rel/x"],
    ["v[[:digit:]]", "v7"],
  ];
  for (const [i, [pattern, branch]] of cases.entries()) {
    sh(dir, ["checkout", "-q", "-B", branch, tip1]);
    sh(dir, ["config", "--replace-all", "merge.suppressDest", pattern]);
    sh(dir, ["merge", "-q", "--no-ff", "--no-edit", "feature"]);
    const expected = sh(dir, ["log", "-1", "--format=%s"]).trim();
    assert.equal(await mergeMessage(dir, "refs/heads/feature", branch), expected, `case ${i}: ${pattern} vs ${branch}`);
    sh(dir, ["checkout", "-q", "--detach"]);
    sh(dir, ["branch", "-q", "-D", branch]);
  }
  // Spot checks of the expected wording, so the comparison cannot pass vacuously.
  sh(dir, ["config", "--replace-all", "merge.suppressDest", "rel*"]);
  assert.equal(await mergeMessage(dir, "refs/heads/feat", "rel/x"), "Merge branch 'feat' into rel/x");
  sh(dir, ["config", "--replace-all", "merge.suppressDest", "rel/*"]);
  assert.equal(await mergeMessage(dir, "refs/heads/feat", "rel/x"), "Merge branch 'feat'");
});

test("writeCommitAction() refuses a merge whose HEAD moved", async () => {
  const { dir, repo, tip1, tip2 } = await fresh();
  const wrongHead = await writeCommitAction(repo, "merge", {
    sha: tip2, ref: "refs/heads/feature", refSha: tip2, head: tip1, branch: "main",
  });
  assert.equal(wrongHead.ok, false);
  assert.equal(wrongHead.code, "stale");
  assert.match(wrongHead.message, /HEAD changed/);
  assert.equal(headOf(dir), sh(dir, ["rev-parse", "main"]).trim(), "nothing was merged");
});

test("writeCommitAction() blocks worktree actions mid-operation; ref writes still work", async () => {
  const { dir, repo, tip1 } = await fresh();
  // Two branches that both touched shared.txt, so their merge conflicts.
  commit(dir, "main touches shared", { day: 4, files: { "shared.txt": "main version\n" } });
  sh(dir, ["checkout", "-q", "-b", "conflicter", tip1]);
  write(dir, "shared.txt", "conflicter version\n");
  commit(dir, "conflicter touches shared", { day: 5 });
  sh(dir, ["checkout", "-q", "main"]);
  trySh(dir, ["merge", "--no-ff", "conflicter"]);
  assert.equal((await detectOperation(repo))?.name, "merge");

  const blocked = await writeCommitAction(repo, "cherry-pick", { sha: tip1, head: headOf(dir) });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "operation");
  assert.match(blocked.message, /Finish a merge/);
  const blockedReset = await writeCommitAction(repo, "reset", { sha: tip1, mode: "soft", head: headOf(dir) });
  assert.equal(blockedReset.code, "operation");

  const refOk = await writeCommitAction(repo, "branch", { sha: tip1, name: "mid-merge", head: headOf(dir) });
  assert.equal(refOk.ok, true, "a ref write does not collide with the operation");
  sh(dir, ["merge", "--abort"]);
  assert.equal((await detectOperation(repo))?.name ?? null, null);
});

test("writeCommitAction() resets in soft, mixed and hard modes", async () => {
  const { dir, repo, tip1, tip2 } = await fresh();
  // A clean two-commit branch with local content staged and unstaged on top.
  sh(dir, ["checkout", "-q", "-b", "resetter", tip1]);
  commit(dir, "resetter ahead", { day: 4, files: { "shared.txt": "resetter\n" } });
  write(dir, "staged.txt", "staged\n");
  sh(dir, ["add", "staged.txt"]);
  write(dir, "shared.txt", "resetter\nunstaged\n");
  const head = headOf(dir);

  const soft = await writeCommitAction(repo, "reset", { sha: tip1, mode: "soft", head });
  assert.equal(soft.ok, true);
  assert.equal(headOf(dir), tip1, "HEAD moved");
  const softIndex = sh(dir, ["diff", "--name-only", "--cached"]).split(/\r?\n/);
  assert.ok(softIndex.includes("staged.txt"), `soft keeps the staged file (${softIndex})`);
  assert.ok(softIndex.includes("shared.txt"), "soft keeps the index ahead of the target");
  assert.match(sh(dir, ["diff", "--name-only"]).trim(), /shared\.txt/, "soft keeps working files");

  const mixed = await writeCommitAction(repo, "reset", { sha: tip1, mode: "mixed", head: tip1 });
  assert.equal(mixed.ok, true);
  assert.equal(sh(dir, ["diff", "--name-only", "--cached"]).trim(), "", "mixed resets the index");
  assert.match(sh(dir, ["diff", "--name-only"]).trim(), /shared\.txt/, "mixed keeps working files");

  // Hard overwrites the index and the working tree with the target's,
  // including a file whose tracked content differed.
  remove(dir, "staged.txt");
  write(dir, "feature.txt", "uncommitted content in the way\n");
  const hard = await writeCommitAction(repo, "reset", { sha: tip2, mode: "hard", head: tip1 });
  assert.equal(hard.ok, true);
  assert.equal(sh(dir, ["status", "--porcelain"]).trim(), "", "hard reset the index and working tree");
  assert.match(sh(dir, ["show", "HEAD:shared.txt"]).trim(), /feature/);
});

test("writeCommitAction() refuses a reset whose HEAD moved", async () => {
  const { dir, repo, tip1 } = await fresh();
  const before = headOf(dir);
  const stale = await writeCommitAction(repo, "reset", { sha: tip1, mode: "soft", head: "0".repeat(40) });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "stale");
  assert.match(stale.message, /HEAD changed/);
  assert.equal(headOf(dir), before, "nothing was reset");
});

test("writeCommitAction() cherry-picks a commit and asks a merge's mainline", async () => {
  const { dir, repo, tip1, tip2 } = await fresh();
  sh(dir, ["checkout", "-q", "-b", "pick", tip1]);
  const picked = await writeCommitAction(repo, "cherry-pick", { sha: tip2, head: tip1, branch: "pick" });
  assert.equal(picked.ok, true);
  assert.equal(sh(dir, ["log", "-1", "--format=%s"]).trim(), "second on feature");
  assert.ok(existsSync(join(dir, "feature.txt")));
  assert.notEqual(headOf(dir), tip2, "a new commit was created");

  // A merge commit needs -m: without it Git refuses; with it the mainline
  // parent's side is kept and the pick is not itself a merge. The merge is
  // made on a branch whose first-parent line does not already carry the
  // feature changes, so the -m 1 diff is exactly what the merge brought in.
  sh(dir, ["checkout", "-q", "-b", "mergey", tip1]);
  commit(dir, "mergey base", { day: 5, files: { "main-only.txt": "mergey\n" } });
  sh(dir, ["merge", "--no-ff", "-m", "merge feature", "feature"]);
  const mergeSha = headOf(dir);
  assert.equal(sh(dir, ["log", "-1", "--format=%P"]).trim().split(" ").length, 2, "a real merge");

  const plain = await writeCommitAction(repo, "cherry-pick", { sha: mergeSha, head: mergeSha, branch: "mergey" });
  assert.equal(plain.ok, false);
  assert.equal(plain.code, "git-error");
  assert.match(plain.message, /-m/);
  trySh(dir, ["cherry-pick", "--abort"]);

  sh(dir, ["checkout", "-q", "-b", "pickmerge", tip1]);
  const withMain = await writeCommitAction(repo, "cherry-pick", {
    sha: mergeSha, mainline: 1, head: tip1, branch: "pickmerge",
  });
  assert.equal(withMain.ok, true);
  assert.equal(sh(dir, ["log", "-1", "--format=%P"]).trim().split(" ").length, 1, "the cherry-pick is not a merge");
  assert.match(sh(dir, ["log", "-1", "--format=%s"]).trim(), /merge feature/);
  assert.ok(existsSync(join(dir, "feature.txt")), "the merged side came in");
});

test("writeCommitAction() reverts a merge by mainline and a plain commit", async () => {
  const { dir, repo, tip2 } = await fresh();
  const head = headOf(dir);
  const reverted = await writeCommitAction(repo, "revert", { sha: head, head, branch: "main" });
  assert.equal(reverted.ok, true);
  assert.match(sh(dir, ["log", "-1", "--format=%s"]).trim(), /Revert .third on main/);
  assert.equal(sh(dir, ["show", "HEAD:main-only.txt"]).trim(), "main", "the reverted content is back");

  // Reverting a merge needs -m; mainline 1 undoes the merged side while
  // staying on the first parent's line.
  sh(dir, ["merge", "--no-ff", "-m", "merge feature", "feature"]);
  const mergeSha = headOf(dir);
  const undo = await writeCommitAction(repo, "revert", {
    sha: mergeSha, mainline: 1, head: mergeSha, branch: "main",
  });
  assert.equal(undo.ok, true);
  assert.match(sh(dir, ["log", "-1", "--format=%s"]).trim(), /Revert .merge feature/);
  assert.equal(existsSync(join(dir, "feature.txt")), false, "the merged side was undone");
  assert.equal(sh(dir, ["log", "-1", "--format=%P"]).trim(), mergeSha, "it sits on the merge itself");
  const stray = await writeCommitAction(repo, "revert", { sha: mergeSha, head: headOf(dir), branch: "main" });
  assert.equal(stray.ok, false);
  assert.equal(stray.code, "git-error");
  assert.match(stray.message, /-m/);
});

test("writeCommitAction() reports a conflicted revert as resolvable state", async () => {
  const { dir, repo, tip1, tip2 } = await fresh();
  sh(dir, ["checkout", "-q", "-b", "conflicty", tip1]);
  write(dir, "shared.txt", "one\nconflicty\n");
  commit(dir, "conflicty change", { day: 6 });
  const head = headOf(dir);
  const result = await writeCommitAction(repo, "revert", { sha: tip2, head, branch: "conflicty" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "conflict", "a conflicted write reports its operation state");
  assert.match(result.message, /could not revert|error/i);
  assert.equal(result.changes.operation?.name, "revert", "the fresh status shows the operation");
  assert.ok(result.changes.conflictCount > 0, "the fresh status shows the conflicts");
  // The person resolves and continues in the worktree, exactly as the
  // dialog's message says.
  write(dir, "shared.txt", "one\nresolved\n");
  sh(dir, ["add", "shared.txt"]);
  sh(dir, ["revert", "--continue"]);
  assert.equal((await detectOperation(repo))?.name ?? null, null, "the operation is gone");
});

test("writeCommitAction() cancels when the worktree is no longer shown", async () => {
  const { dir, repo, tip1 } = await fresh();
  let shown = true;
  const result = await writeCommitAction(repo, "branch", { sha: tip1, name: "gone", head: headOf(dir) }, () => shown);
  assert.equal(result.ok, true);
  shown = false;
  const cancelled = await writeCommitAction(repo, "branch", { sha: tip1, name: "gone2" }, () => shown);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, "cancelled");
  assert.equal(trySh(dir, ["rev-parse", "--verify", "refs/heads/gone2"]), null);
});

test("writeCommitAction() refuses an unavailable commit and unknown actions", async () => {
  const { dir, repo, tip1 } = await fresh();
  const gone = await writeCommitAction(repo, "branch", { sha: "1".repeat(40), name: "nope", head: headOf(dir) });
  assert.equal(gone.ok, false);
  assert.equal(gone.code, "stale");
  assert.match(gone.message, /no longer available/);

  const unknown = await writeCommitAction(repo, "explode", { sha: tip1, head: headOf(dir) });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "invalid");

  const noSha = await writeCommitAction(repo, "branch", { name: "nope", head: headOf(dir) });
  assert.equal(noSha.code, "invalid");

  const badMode = await writeCommitAction(repo, "reset", { sha: tip1, mode: "wet", head: headOf(dir) });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.code, "invalid");
});

test("writeCommitAction() works inside a linked worktree without touching the main checkout", async () => {
  const { dir, repo, tip1, tip2 } = await fresh();
  const linked = join(tmpdir(), `gitstave-linked-${Date.now()}`);
  sh(dir, ["worktree", "add", "-q", "-b", "linked", linked, tip1]);
  try {
    const linkedRepo = await resolveRepo(linked);
    const result = await writeCommitAction(linkedRepo, "branch", { sha: tip2, name: "from-linked", head: headOf(linked) });
    assert.equal(result.ok, true);
    assert.equal(sh(linked, ["rev-parse", "--verify", "refs/heads/from-linked"]).trim(), tip2);
    assert.equal(sh(dir, ["rev-parse", "HEAD"]).trim(), headOf(dir), "main checkout untouched");
    const reset = await writeCommitAction(linkedRepo, "reset", { sha: tip2, mode: "hard", head: headOf(linked), branch: "linked" });
    assert.equal(reset.ok, true, reset.message);
    assert.equal(headOf(linked), tip2);
    assert.equal(sh(dir, ["rev-parse", "HEAD"]).trim(), headOf(dir), "main checkout still untouched");
  } finally {
    sh(dir, ["worktree", "remove", "--force", linked]);
  }
});

test("same-commit branch switches and replaced worktree identities refuse a write", async () => {
  const { dir, repo, tip1, other } = await fresh();
  sh(dir, ["checkout", "-qb", "other-name", other]);
  const plan = { sha: tip1, head: other, branch: "main", mode: "hard" };
  assert.equal((await writeCommitAction(repo, "reset", plan)).code, "stale");
  assert.equal(headOf(dir), other);
  assert.equal((await writeCommitAction({ ...repo, gitDir: repo.gitDir + "/old" },
    "reset", { ...plan, branch: "other-name" })).code, "stale");
  assert.equal(headOf(dir), other);
});

test("rebase onto a diverged commit or after an ancestor checks its base and shares the write queue", async () => {
  const { dir, repo, other, tip1, tip2 } = await fresh();
  const plan = { sha: tip2, head: other, branch: "main", todo: [{ sha: other, action: "pick" }] };
  // A commit on a diverged branch: HEAD's own commits move onto it.
  const onto = await writeCommitAction(repo, "rebase", plan, true);
  assert.equal(onto.ok, true, onto.message);
  const moved = headOf(dir);
  assert.equal(sh(dir, ["rev-parse", "HEAD~1"]).trim(), tip2);
  assert.equal(sh(dir, ["log", "-1", "--format=%s"]).trim(), "third on main");
  // HEAD itself, a commit ahead of HEAD and an unrelated root have nothing to replay.
  const base = { ...plan, head: moved, todo: [] };
  assert.equal((await writeCommitAction(repo, "rebase", { ...base, sha: moved }, true)).code, "invalid");
  sh(dir, ["branch", "ahead", moved]);
  sh(dir, ["checkout", "-q", "ahead"]);
  const ahead = commit(dir, "ahead of main", { day: 4, files: { "ahead.txt": "ahead\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  const behind = await writeCommitAction(repo, "rebase", { ...base, sha: ahead }, true);
  assert.equal(behind.code, "invalid");
  assert.match(behind.message, /nothing to replay/);
  const lone = sh(dir, ["commit-tree", `${tip1}^{tree}`, "-m", "lone root"]).trim();
  const unrelated = await writeCommitAction(repo, "rebase", { ...base, sha: lone }, true);
  assert.equal(unrelated.code, "invalid");
  assert.match(unrelated.message, /shares no history/);
  // An ancestor with the plan left as it is changes nothing and is refused.
  const same = await writeCommitAction(repo, "rebase", { ...base, sha: tip2, todo: [{ sha: moved, action: "pick" }] }, true);
  assert.equal(same.code, "invalid");
  assert.match(same.message, /Nothing to change/);
  assert.equal(headOf(dir), moved);
  // A rebase queued behind a write that moved HEAD is stale.
  const reset = writeCommitAction(repo, "reset", { sha: tip1, head: moved, branch: "main", mode: "soft" });
  const queued = writeCommitAction(repo, "rebase", { ...base, sha: tip2, todo: [{ sha: moved, action: "drop" }] }, true);
  assert.equal((await reset).ok, true);
  assert.equal((await queued).code, "stale");
});

test("rebase after an ancestor runs the plan: reorder, fixup, squash and drop", async () => {
  const { dir, repo, s1, s2, s3 } = await freshStack();
  sh(dir, ["checkout", "-q", "stack"]);
  const at = sh(dir, ["rev-parse", "stack~3"]).trim();
  const plan = (todo) => ({ sha: at, head: headOf(dir), branch: "stack", todo });
  // The plan must hold exactly the commits Git would replay.
  const missing = await writeCommitAction(repo, "rebase", plan([{ sha: s1, action: "pick" }, { sha: s2, action: "pick" }]));
  assert.equal(missing.code, "stale");
  const folded = await writeCommitAction(repo, "rebase",
    plan([{ sha: s1, action: "squash" }, { sha: s2, action: "pick" }, { sha: s3, action: "pick" }]));
  assert.equal(folded.code, "invalid", "the first kept commit has nothing to fold into");
  const unknown = await writeCommitAction(repo, "rebase",
    plan([{ sha: s1, action: "edit" }, { sha: s2, action: "pick" }, { sha: s3, action: "pick" }]));
  assert.equal(unknown.code, "invalid");
  assert.equal(headOf(dir), s3);

  const fixed = await writeCommitAction(repo, "rebase",
    plan([{ sha: s1, action: "pick" }, { sha: s2, action: "fixup" }, { sha: s3, action: "drop" }]));
  assert.equal(fixed.ok, true, fixed.message);
  assert.deepEqual(sh(dir, ["log", "--format=%s", "-2"]).trim().split("\n"), ["stack one", "third on main"]);
  assert.equal(sh(dir, ["show", "HEAD:shared.txt"]).trim(), "one\ns1\ns2");
  assert.equal(existsSync(join(dir, ".git", "rebase-merge")), false, "no rebase is left in progress");

  sh(dir, ["reset", "-q", "--hard", s3]);
  write(dir, "other.txt", "x\n");
  const s4 = commit(dir, "stack four", { day: 14 });
  const squashed = await writeCommitAction(repo, "rebase", plan([{ sha: s1, action: "pick" }, { sha: s2, action: "pick" },
    { sha: s4, action: "pick" }, { sha: s3, action: "squash" }]));
  assert.equal(squashed.ok, true, squashed.message);
  assert.deepEqual(sh(dir, ["log", "--format=%s", "-3"]).trim().split("\n"), ["stack four", "stack two", "stack one"]);
  assert.match(sh(dir, ["log", "-1", "--format=%B"]), /stack four[\s\S]*stack three/, "a squash keeps both messages");
  assert.equal(sh(dir, ["show", "HEAD:shared.txt"]).trim(), "one\ns1\ns2\ns3");
});

test("rebase that stops on a conflict reports it with the operation in progress", async () => {
  const { dir, repo, s1, s2, s3 } = await freshStack();
  sh(dir, ["checkout", "-q", "stack"]);
  const feature = sh(dir, ["rev-parse", "feature"]).trim();
  const todo = [sh(dir, ["rev-parse", "main"]).trim(), s1, s2, s3].map((sha) => ({ sha, action: "pick" }));
  const result = await writeCommitAction(repo, "rebase", { sha: feature, head: s3, branch: "stack", todo });
  assert.equal(result.code, "conflict", result.message);
  assert.equal(result.changes.operation?.name, "rebase");
  assert.ok(result.changes.conflictCount > 0);
  sh(dir, ["rebase", "--abort"]);
  assert.equal(headOf(dir), s3);
});

test("rebase of a range holding a merge replays it only as it is", async () => {
  const { dir, repo, tip1, other } = await fresh();
  sh(dir, ["merge", "-q", "--no-edit", "feature"]);
  const merge = headOf(dir);
  const tip2 = sh(dir, ["rev-parse", "feature"]).trim();
  const range = sh(dir, ["log", "--reverse", "--date-order", "--format=%H", `${tip1}...${merge}`]).trim().split("\n");
  const edited = await writeCommitAction(repo, "rebase", { sha: tip1, head: merge, branch: "main",
    todo: range.map((sha) => ({ sha, action: sha === other ? "drop" : "pick" })) });
  assert.equal(edited.code, "invalid");
  assert.match(edited.message, /merge commit/);
  assert.equal(headOf(dir), merge);
  assert.ok(range.includes(tip2));
});

// ---- hooks and the host's timeout -------------------------------------------
//
// A command the host rejects - a timeout while a hook still runs - is not a
// failure: the write re-reads the repository and reports what actually
// happened, with its own code so no caller retries it by itself. The tests
// lower the stub host's exec cap (Herdr's own rejection comes at ten minutes)
// so a hook sleeping past it produces a real rejection at the cap.

function slowHook(dir, name, seconds, fail = false) {
  const file = join(dir, ".git", "hooks", name);
  // `fail` makes the hook refuse the action once its sleep ends, so a Git
  // process the host cut off mid-hook - which on Windows then finishes and
  // resumes - can never make the commit or the push the test says was not
  // made.
  writeFileSync(file, `#!/bin/sh\nsleep ${seconds}${fail ? "\nexit 1" : ""}\n`);
  chmodSync(file, 0o755);
}

// A Git process the host cut off mid-hook holds the fixture folder until its
// hook's sleep ends and it exits, so a test that caused that waits it out
// before finishing: the file's cleanup must be able to remove the folder.
const waitHook = () => new Promise((resolve) => setTimeout(resolve, 3000));

test("a slow pre-commit hook gets the host's maximum timeout", async () => {
  const { dir, repo } = await fresh();
  write(dir, "shared.txt", "hooked\n");
  sh(dir, ["add", "-A"]);
  slowHook(dir, "pre-commit", 1);
  globalThis.__gcExecCalls = [];
  try {
    const result = await writeChanges(repo, null, "commit", [], "hooked commit");
    assert.equal(result.ok, true, result.message);
    assert.equal(result.code, "ok");
    assert.match(sh(dir, ["log", "-1", "--format=%s"]), /hooked commit/);
    const commitCall = globalThis.__gcExecCalls.find((call) => call.args.includes("commit"));
    assert.equal(commitCall?.options?.timeout, 600_000, "the commit passes the host's maximum");
  } finally {
    globalThis.__gcExecCalls = null;
  }
});

test("a timed-out post-checkout hook stops Commit to a new branch with fresh changes", async () => {
  const { dir, repo } = await fresh();
  write(dir, "shared.txt", "staged work\n");
  sh(dir, ["add", "-A"]);
  slowHook(dir, "post-checkout", 8);
  globalThis.__gcExecCalls = [];
  globalThis.__gcExecTimeoutCap = 5_000;
  try {
    const result = await writeChanges(repo, null, "commit", [], "keep staged", null, { newBranch: "topic" });
    assert.equal(result.code, "unknown");
    assert.match(result.message, /may still be running/);
    assert.equal(result.changes.branch, "topic");
    assert.equal(result.changes.head, repo.head);
    assert.equal(result.changes.stagedCount, 1);
    assert.equal(globalThis.__gcExecCalls.find((call) => call.args.includes("switch"))?.options.timeout, 600_000);
    assert.equal(headOf(dir), repo.head);
  } finally {
    delete globalThis.__gcExecCalls;
    delete globalThis.__gcExecTimeoutCap;
    await waitHook();
  }
});

test("Commit all stops before committing when its post-index-change hook times out", async () => {
  const { dir, repo } = await fresh();
  write(dir, "shared.txt", "work to stage\n");
  const { readChanges } = await import("../mods/gitstave/changes.js");
  const before = await readChanges(repo);
  slowHook(dir, "post-index-change", 8);
  globalThis.__gcExecCalls = [];
  globalThis.__gcExecTimeoutCap = 5_000;
  try {
    const result = await writeChanges(repo, before.review, "commit", before.groups.unstaged, "keep staged", null, { all: true });
    assert.equal(result.code, "unknown");
    assert.equal(result.changes.stagedCount, 1);
    assert.equal(headOf(dir), repo.head);
    assert.equal(globalThis.__gcExecCalls.find((call) => call.args.includes("add"))?.options.timeout, 600_000);
    assert.ok(!globalThis.__gcExecCalls.some((call) => call.args.includes("commit")));
  } finally {
    delete globalThis.__gcExecCalls;
    delete globalThis.__gcExecTimeoutCap;
    await waitHook();
  }
});

test("a commit the host rejected that was made is not reported as failed", async () => {
  const { dir, repo } = await fresh();
  write(dir, "shared.txt", "hooked\n");
  sh(dir, ["add", "-A"]);
  slowHook(dir, "post-commit", 4);
  globalThis.__gcExecTimeoutCap = 2_500;
  try {
    const result = await writeChanges(repo, null, "commit", [], "hooked commit");
    assert.equal(result.ok, true, result.message);
    assert.equal(result.code, "ok", "the fresh repository shows the commit");
    assert.match(sh(dir, ["log", "-1", "--format=%s"]), /hooked commit/);
    await waitHook();
  } finally {
    delete globalThis.__gcExecTimeoutCap;
  }
});

test("a commit the host rejected that was not made is unknown, not failed", async () => {
  const { dir, repo } = await fresh();
  const head = headOf(dir);
  write(dir, "shared.txt", "hooked\n");
  sh(dir, ["add", "-A"]);
  slowHook(dir, "pre-commit", 4, true);
  globalThis.__gcExecTimeoutCap = 2_500;
  try {
    const result = await writeChanges(repo, null, "commit", [], "never made");
    assert.equal(result.ok, false);
    assert.equal(result.code, "unknown");
    assert.match(result.message, /may still be running/);
    assert.ok(result.changes, "the fresh status comes back either way");
    assert.equal(headOf(dir), head, "the commit was not made");
    assert.equal((await detectOperation(repo)) ?? null, null);
    await waitHook();
  } finally {
    delete globalThis.__gcExecTimeoutCap;
  }
});

test("a merge the host rejected that completed is not reported as failed", async () => {
  const { dir, repo, tip2 } = await fresh();
  const head = headOf(dir);
  slowHook(dir, "post-merge", 4);
  globalThis.__gcExecCalls = [];
  globalThis.__gcExecTimeoutCap = 2_500;
  try {
    const result = await writeCommitAction(repo, "merge",
      { sha: tip2, head, branch: "main", ref: "refs/heads/feature" });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.code, "ok", "the fresh repository shows the merge");
    assert.match(sh(dir, ["log", "-1", "--format=%P"]), / /, "a true merge was made");
    const mergeCall = globalThis.__gcExecCalls.find((call) => call.args.includes("merge"));
    assert.equal(mergeCall?.options?.timeout, 600_000, "the merge passes the host's maximum");
    await waitHook();
  } finally {
    globalThis.__gcExecCalls = null;
    delete globalThis.__gcExecTimeoutCap;
  }
});

// ---- several commits at once --------------------------------------------------

// Three feature commits, newest first as the graph lists them: feature3,
// feature2, feature1. A cherry-pick takes them oldest first; a revert takes
// them newest first.
async function freshStack() {
  const { dir, repo, tip1, other } = await fresh();
  sh(dir, ["checkout", "-q", "-b", "stack", other]);
  write(dir, "shared.txt", "one\ns1\n");
  const s1 = commit(dir, "stack one", { day: 11 });
  write(dir, "shared.txt", "one\ns1\ns2\n");
  const s2 = commit(dir, "stack two", { day: 12 });
  write(dir, "shared.txt", "one\ns1\ns2\ns3\n");
  const s3 = commit(dir, "stack three", { day: 13 });
  sh(dir, ["checkout", "-q", "main"]);
  return { dir, repo, s1, s2, s3 };
}

test("writeCommitAction() cherry-picks several commits in the given order, oldest first", async () => {
  const { dir, repo, s1, s2, s3 } = await freshStack();
  const head = headOf(dir);
  // The caller orders them; the write refuses nothing else about the set.
  const result = await writeCommitAction(repo, "cherry-pick", {
    shas: [s1, s2, s3], head, branch: "main",
  });
  assert.equal(result.ok, true, result.message);
  // Three new commits, in application order, carrying the whole stack.
  const subjects = sh(dir, ["log", "--format=%s", "-4"]).trim().split("\n");
  assert.deepEqual(subjects, ["stack three", "stack two", "stack one", "third on main"]);
  assert.equal(sh(dir, ["show", "HEAD:shared.txt"]).trim(), "one\ns1\ns2\ns3");
  assert.equal(sh(dir, ["cat-file", "-p", "HEAD"]).match(/parent (\w+)/g)?.length, 1, "no merge was made");
  // The order is the caller's: newest first would conflict, which is exactly
  // why the controller passes cherry-picks oldest first.
  sh(dir, ["reset", "-q", "--hard", head]);
  const backwards = await writeCommitAction(repo, "cherry-pick", {
    shas: [s3, s2, s1], head, branch: "main",
  });
  assert.equal(backwards.ok, false);
  assert.equal(backwards.code, "conflict", "the newest commit's context is not there yet");
  sh(dir, ["cherry-pick", "--abort"]);

  // A stale HEAD refuses before anything is picked.
  sh(dir, ["reset", "-q", "--hard", head]);
  const stale = await writeCommitAction(repo, "cherry-pick", {
    shas: [s1, s2], head: "0".repeat(40), branch: "main",
  });
  assert.equal(stale.code, "stale");
  assert.equal(sh(dir, ["log", "--format=%s", "-1"]).trim(), "third on main");
});

test("writeCommitAction() reverts several commits newest first and reports a conflict whole", async () => {
  const { dir, repo, s1, s2, s3 } = await freshStack();
  // Bring the stack onto main, then revert it as one batch.
  sh(dir, ["merge", "-q", "--ff-only", "stack"]);
  const head = headOf(dir);
  const result = await writeCommitAction(repo, "revert", {
    shas: [s3, s2, s1], head, branch: "main",
  });
  assert.equal(result.ok, true, result.message);
  const subjects = sh(dir, ["log", "--format=%s", "-4"]).trim().split("\n");
  assert.deepEqual(subjects, [
    `Revert "stack one"`, `Revert "stack two"`, `Revert "stack three"`, "stack three",
  ], "one reversing commit per picked commit, newest first");
  assert.equal(sh(dir, ["show", "HEAD:shared.txt"]).trim(), "one");

  // A list holding a merge is refused as invalid before any git runs.
  sh(dir, ["merge", "--no-ff", "-m", "merge feature", "feature"]);
  const mergeSha = headOf(dir);
  const withMerge = await writeCommitAction(repo, "revert", {
    shas: [s1, mergeSha], head: mergeSha, branch: "main",
  });
  assert.equal(withMerge.ok, false);
  assert.equal(withMerge.code, "invalid");
  assert.match(withMerge.message, /merge/);
  assert.equal((await detectOperation(repo))?.name ?? null, null, "nothing was started");
});

test("writeCommitAction() refuses a bad batch: repeats, short ids, other actions", async () => {
  const { repo, s1, s2 } = await freshStack();
  const plan = (shas) => ({ shas, head: null, branch: "main" });
  const repeat = await writeCommitAction(repo, "cherry-pick", plan([s1, s1]));
  assert.equal(repeat.code, "invalid");
  assert.match(repeat.message, /repeats/);

  const short = await writeCommitAction(repo, "cherry-pick", plan([s1.slice(0, 8), s2]));
  assert.equal(short.code, "invalid");
  assert.match(short.message, /Full commit IDs/);

  const otherAction = await writeCommitAction(repo, "reset", plan([s1, s2]));
  assert.equal(otherAction.code, "invalid");
  assert.match(otherAction.message, /Only cherry-pick and revert/);

  const gone = await writeCommitAction(repo, "cherry-pick", plan([s1, "4".repeat(40)]));
  assert.equal(gone.code, "stale");
  assert.match(gone.message, /no longer available/);
});

test("the row menu's checkout action is gone: the checkout dialog owns it", async () => {
  const { dir, repo, tip1 } = await fresh();
  const head = headOf(dir);
  const result = await writeCommitAction(repo, "checkout", { sha: tip1, head });
  assert.equal(result.code, "invalid");
  assert.equal(headOf(dir), head);
});
