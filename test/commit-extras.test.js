// Fixture checks for commit-extras.js: the web URL of a commit on its remote
// host, the patch git itself writes into a chosen folder, and the
// worktree created at a commit. Every check drives the real git CLI in its own
// disposable repository.
// Run: node --import ./test/stubs/hooks.mjs --test test/commit-extras.test.js
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";

globalThis.__gcAppHome = temp("gitstave-line-patch-");
const { remoteCommitUrl, saveCommitPatch, createWorktreeAt } = await import("../mods/gitstave/commit-extras.js");
const { changeDiff, readChanges, writeChanges, writeDiffLines, writeRestoreFile, restoreFileState, worktreeState } = await import("../mods/gitstave/changes.js");
const { resolveRepo } = await import("../mods/gitstave/history.js");

after(cleanup);

const headOf = (dir) => sh(dir, ["rev-parse", "HEAD"]).trim();

async function fresh() {
  const dir = initRepo(temp("gitstave-extras-"));
  write(dir, "f.txt", "one\n");
  const first = commit(dir, "first commit", { day: 1 });
  write(dir, "f.txt", "two\n");
  const second = commit(dir, "second commit", { day: 2 });
  return { dir, repo: await resolveRepo(dir), first, second };
}

// ---- open on host ----------------------------------------------------------

test("remoteCommitUrl turns github and gitlab remotes into a commit page", async () => {
  const { dir, repo, second } = await fresh();
  assert.equal(await remoteCommitUrl(repo, second), null, "no remote is configured");

  sh(dir, ["remote", "add", "origin", "git@github.com:acme/widget.git"]);
  assert.deepEqual(await remoteCommitUrl(repo, second), {
    remote: "origin", host: "github.com",
    url: `https://github.com/acme/widget/commit/${second}`,
  });

  // https and ssh spellings, and GitLab subgroups.
  for (const [url, want] of [
    ["ssh://git@github.com:22/acme/widget.git", "https://github.com/acme/widget"],
    ["https://github.com/acme/widget", "https://github.com/acme/widget"],
    ["https://gitlab.com/group/sub/widget.git", "https://gitlab.com/group/sub/widget"],
    ["git@gitlab.com:group/widget.git", "https://gitlab.com/group/widget"],
  ]) {
    sh(dir, ["remote", "set-url", "origin", url]);
    const route = want.includes("gitlab.com") ? "/-/commit/" : "/commit/";
    assert.equal((await remoteCommitUrl(repo, second)).url, `${want}${route}${second}`, url);
  }

  // A remote on another host has no page to open, and that is said with the
  // url missing, not with an error.
  sh(dir, ["remote", "set-url", "origin", "https://example.com/acme/widget.git"]);
  const elsewhere = await remoteCommitUrl(repo, second);
  assert.equal(elsewhere.remote, "origin");
  assert.equal(elsewhere.url, null);

  // The first listed remote is used when there is no origin.
  sh(dir, ["remote", "add", "mirror", "git@github.com:acme/widget-mirror.git"]);
  sh(dir, ["remote", "remove", "origin"]);
  assert.equal((await remoteCommitUrl(repo, second)).host, "github.com");

  // A sha that is not a full id is refused before any process runs.
  await assert.rejects(() => remoteCommitUrl(repo, "deadbee"), /full commit id/);
});

// ---- save as patch ----------------------------------------------------------

test("saveCommitPatch writes the named patch into a chosen folder", async () => {
  const { repo, second } = await fresh();
  const folder = temp("gitstave patch destination ");
  const result = await saveCommitPatch(repo, second, folder);
  assert.equal(result.ok, true);
  assert.equal(result.path.replace(/\\/g, "/"), `${folder.replace(/\\/g, "/")}/0001-second-commit-${second}.patch`);
  assert.ok(existsSync(result.path), "git wrote the patch file");
  const text = readFileSync(result.path, "utf8");
  assert.match(text, /Subject: \[PATCH\] second commit/);
  assert.match(text, /---\n f\.txt/);

  // A sha that is not a full id is refused before any process runs.
  const bad = await saveCommitPatch(repo, "deadbee");
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "invalid");
  assert.match(bad.message, /full commit id/);
});

test("saveCommitPatch says a merge has no single-commit patch", async () => {
  const { dir, repo, first, second } = await fresh();
  sh(dir, ["checkout", "-q", "-b", "side", first]);
  write(dir, "g.txt", "g\n");
  commit(dir, "side work", { day: 3 });
  sh(dir, ["checkout", "-q", "main"]);
  sh(dir, ["merge", "--no-ff", "-m", "merge side", "side"]);
  const merge = headOf(dir);
  const result = await saveCommitPatch(repo, merge, temp("gitstave-patch-merge-"));
  assert.equal(result.ok, false);
  assert.equal(result.code, "empty");
  assert.match(result.message, /merge/i);
});

// ---- create worktree here ---------------------------------------------------

test("createWorktreeAt checks out the commit detached in its own folder, on the queue", async () => {
  const { dir, repo, first } = await fresh();
  const target = join(temp("gitstave-extras-wt-"), "wt-at-first");
  const result = await createWorktreeAt(repo, first, target);
  assert.equal(result.ok, true, result.message);
  assert.equal(sh(target, ["rev-parse", "HEAD"]).trim(), first, "detached at the commit");
  assert.equal(sh(dir, ["rev-parse", "--short", "HEAD"]).trim(), sh(dir, ["rev-parse", "--short", "main"]).trim(),
    "the current checkout keeps its HEAD");

  // A commit that is gone is refused as stale before any folder is made.
  const missing = "9".repeat(40);
  const stale = await createWorktreeAt(repo, missing, target + "-2");
  assert.equal(stale.code, "stale");

  // Folders must be absolute and outside the checkout.
  for (const bad of ["", "relative/path", dir + "/inside", dir]) {
    const refused = await createWorktreeAt(repo, first, bad);
    assert.equal(refused.ok, false, JSON.stringify(bad));
    assert.equal(refused.code, "invalid");
  }
  // A non-current worktree is not written to.
  const cancelled = await createWorktreeAt(repo, first, target + "-3", () => false);
  assert.equal(cancelled.code, "cancelled");
  assert.equal(existsSync(target + "-3"), false);
});

// ---- restore a file from this commit ----------------------------------------

test("writeRestoreFile restores one path, refusing a dirty one until forced", async () => {
  const { dir, repo, first, second } = await fresh();
  write(dir, "f.txt", "local edits\n");
  const dirty = await writeRestoreFile(repo, null, first, "f.txt", null);
  assert.equal(dirty.ok, false);
  assert.equal(dirty.code, "dirty");
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "local edits\n", "nothing was overwritten");

  const forced = await writeRestoreFile(repo, null, first, "f.txt", null, { force: true });
  assert.equal(forced.ok, true, forced.message);
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "one\n");
  // Restoring from an older commit naturally leaves the file modified
  // against HEAD; the index is never touched.
  assert.equal(sh(dir, ["status", "--porcelain"]).trim(), "M f.txt");

  // The path must be in the commit, and HEAD moves refuse as stale.
  const missing = await writeRestoreFile(repo, null, first, "nope.txt", null);
  assert.equal(missing.code, "stale");
  assert.match(missing.message, /not in/);
  write(dir, "f.txt", "moved on\n");
  commit(dir, "moved", { day: 4 });
  const stale = await writeRestoreFile(repo, { version: 1, root: repo.root, gitDir: repo.gitDir, head: second, staged: "x", keys: [] },
    first, "f.txt", null);
  assert.equal(stale.code, "stale");
  assert.match(stale.message, /HEAD changed|index changed/);
});


test("restoring over local changes refuses a newer edit with the same status", async () => {
  const { dir, repo, first } = await fresh();
  write(dir, "f.txt", "reviewed local edits\n");
  const { review, fingerprint, dirty } = await restoreFileState(repo, "f.txt");
  assert.equal(dirty, true);
  write(dir, "f.txt", "newer local edits\n");
  const stale = await writeRestoreFile(repo, review, first, "f.txt", null, { force: true, fingerprint });
  assert.equal(stale.code, "stale");
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "newer local edits\n");
});

test("restoring a historical path requires confirmation before overwriting an ignored file", async () => {
  const { dir, repo, first } = await fresh();
  sh(dir, ["rm", "f.txt"]);
  write(dir, ".gitignore", "f.txt\n");
  commit(dir, "remove file and ignore local copy", { day: 3 });
  write(dir, "f.txt", "ignored local copy\n");
  const refused = await writeRestoreFile(repo, null, first, "f.txt");
  assert.equal(refused.code, "dirty");
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "ignored local copy\n");
  const { review, fingerprint, dirty } = await restoreFileState(repo, "f.txt");
  assert.equal(dirty, true);
  assert.equal((await writeRestoreFile(repo, review, first, "f.txt", null, { force: true, fingerprint })).ok, true);
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "one\n");
});

for (const obstruction of ["ignored parent", "untracked parent", "modified tracked parent", "linked parent", "populated target"]) {
  test(`historical Restore refuses the ${obstruction} even when forced`, async () => {
    const dir = initRepo(temp("gitstave-restore-obstruction-"));
    const path = "a/nested/b.txt";
    const target = commit(dir, "nested file", { files: { [path]: "old\n", keep: "keep\n" } });
    sh(dir, ["rm", "--", path]);
    const files = obstruction === "ignored parent" ? { ".gitignore": "/a\n" }
      : obstruction === "modified tracked parent" ? { a: "committed\n" } : {};
    commit(dir, "remove nested file", { files });
    const repo = await resolveRepo(dir);
    const review = (await readChanges(repo)).review;
    const kept = obstruction === "linked parent" ? "other/nested/b.txt"
      : obstruction === "populated target" ? path + "/local.txt" : "a";
    write(dir, kept, "preserve me\n");
    if (obstruction === "linked parent") symlinkSync(join(dir, "other"), join(dir, "a"), "junction");
    await assert.rejects(restoreFileState(repo, path), /parent|folder/);
    const refused = await writeRestoreFile(repo, review, target, path, null, { force: true });
    assert.equal(refused.code, "stale", refused.message);
    assert.match(refused.message, /parent|folder/);
    assert.equal(readFileSync(join(dir, kept), "utf8"), "preserve me\n");
    if (obstruction === "linked parent") assert.equal(readFileSync(join(dir, path), "utf8"), "preserve me\n");
  });
}

for (const action of ["historical restore", "row discard"]) {
  test(`${action} returns fresh changes when its post-checkout hook times out`, async () => {
    const { dir, repo, first } = await fresh();
    write(dir, "f.txt", "local edits\n");
    write(dir, "untracked.txt", "keep this\n");
    const before = await readChanges(repo);
    const expected = await worktreeState(repo, ["f.txt", "untracked.txt"]);
    write(dir, ".git/hooks/post-checkout", "#!/bin/sh\nsleep 8\n");
    chmodSync(join(dir, ".git/hooks/post-checkout"), 0o755);
    globalThis.__gcExecCalls = [];
    globalThis.__gcExecTimeoutCap = 5_000;
    try {
      const result = action === "historical restore"
        ? await writeRestoreFile(repo, before.review, first, "f.txt", null, { force: true, fingerprint: expected["f.txt"] })
        : await writeChanges(repo, before.review, "discard", before.groups.unstaged, "", null, { expected });
      assert.equal(result.code, "unknown");
      assert.match(result.message, /may still be running/);
      assert.ok(result.changes);
      assert.notEqual(readFileSync(join(dir, "f.txt"), "utf8"), "local edits\n");
      assert.equal(readFileSync(join(dir, "untracked.txt"), "utf8"), "keep this\n");
      assert.equal(globalThis.__gcExecCalls.find((call) => call.args.includes("restore"))?.options.timeout, 600_000);
    } finally {
      delete globalThis.__gcExecCalls;
      delete globalThis.__gcExecTimeoutCap;
      // Git for Windows can hold the checkout open until the hook exits.
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  });
}

test("line staging revalidates the diff at the chosen context", async () => {
  const { dir, repo } = await fresh();
  const lines = Array.from({ length: 24 }, (_, i) => "line " + i);
  write(dir, "f.txt", lines.join("\n") + "\n");
  commit(dir, "many lines", { day: 6 });
  write(dir, "f.txt", lines.join("\n").replace("line 12", "line  12") + "\n");
  const whitespace = (await readChanges(repo)).groups.unstaged[0];
  assert.match((await changeDiff(repo, whitespace)).text, /^\+line  12$/m);
  assert.equal((await changeDiff(repo, whitespace, { ignoreWhitespace: true })).text, "");
  lines[12] = "changed line";
  write(dir, "f.txt", lines.join("\n") + "\n");
  const before = await readChanges(repo);
  const entry = before.groups.unstaged[0];
  const diff = await changeDiff(repo, entry, { context: 10 });
  assert.match(diff.text, / line 3\n/);
  assert.doesNotMatch((await changeDiff(repo, entry)).text, / line 3\n/);
  const result = await writeDiffLines(repo, before.review, entry, "stage", diff.text, [11, 12], null, diff.context);
  assert.equal(result.ok, true, result.message);
  assert.equal(sh(dir, ["show", ":f.txt"]), lines.join("\n") + "\n");
});
