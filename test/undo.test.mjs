import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import "./app-home.mjs";
import { enqueueGit, gitQueueKey, readChanges, writeChanges, writeCommitAction, writeOperation } from "../mods/gitstave/changes.js";
import { resolveRepo } from "../mods/gitstave/git.js";
import { readRemotes, writeRemote } from "../mods/gitstave/remote.js";
import { dropStash, listStashes } from "../mods/gitstave/stashes.js";
import { undoRecord } from "../mods/gitstave/undo-record.js";
import { writeBranch, writeTag } from "../mods/gitstave/branches.js";
import { readReflog, reflogBranches, writeUndo } from "../mods/gitstave/undo.js";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";

after(cleanup);
const head = (root) => sh(root, ["rev-parse", "HEAD"]).trim();
const ref = (root, name) => sh(root, ["rev-parse", "--verify", name]).trim();

async function fixture() {
  const root = initRepo(temp());
  const base = commit(root, "base", { files: { "file": "base\n" } });
  const repo = await resolveRepo(root);
  return { root, base, repo };
}

async function gitstaveCommit(repo, amend = false) {
  const before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "commit", [], amend ? "amended" : "new commit", null, { amend });
  assert.equal(result.ok, true, result.message);
  return result.changes.head;
}

function last(repo, action) {
  const record = undoRecord(repo);
  assert.equal(record?.action, action);
  return record;
}

async function undo(repo, action) {
  const result = await writeUndo(repo, last(repo, action));
  assert.equal(result.ok, true, result.message);
  assert.equal(undoRecord(repo), undefined);
}

for (const amend of [false, true]) {
  test(`Undo ${amend ? "amend" : "commit"} restores HEAD and preserves staged and working files`, async () => {
    const { root, base, repo } = await fixture();
    write(root, "file", "committed\n");
    sh(root, ["add", "file"]);
    assert.notEqual(await gitstaveCommit(repo, amend), base);
    write(root, "file", "staged\n");
    sh(root, ["add", "file"]);
    write(root, "file", "local\n");
    await undo(repo, amend ? "amend" : "commit");
    assert.equal(head(root), base);
    assert.equal(sh(root, ["show", ":file"]), "staged\n");
    assert.equal(readFileSync(join(root, "file"), "utf8"), "local\n");
  });
}

test("Undo makes a first commit unborn and keeps the index", async () => {
  const root = initRepo(temp());
  const repo = await resolveRepo(root);
  write(root, "file", "first\n");
  sh(root, ["add", "file"]);
  await gitstaveCommit(repo);
  await undo(repo, "commit");
  assert.equal((await resolveRepo(root)).head, null);
  assert.equal(sh(root, ["symbolic-ref", "HEAD"]).trim(), "refs/heads/main");
  assert.equal(sh(root, ["show", ":file"]), "first\n");
});

test("Undo hard reset restores the commit ref while the post-reset contents survive", async () => {
  const { root, base, repo } = await fixture();
  const tip = commit(root, "tip", { files: { file: "tip\n" } });
  sh(root, ["switch", "--detach", tip]);
  write(root, "file", "lost\n");
  const result = await writeCommitAction(repo, "reset", { sha: base, head: tip, branch: null, mode: "hard" });
  assert.equal(result.ok, true, result.message);
  await undo(repo, "reset");
  assert.equal(head(root), tip);
  assert.equal(ref(root, "refs/heads/main"), tip);
  assert.equal((await resolveRepo(root)).branch, null);
  assert.equal(readFileSync(join(root, "file"), "utf8"), "base\n");
  assert.equal(sh(root, ["show", ":file"]), "base\n");
});

for (const conflict of [false, true]) {
  test(`Undo ${conflict ? "a merge finished through Continue" : "a fast-forward merge"}`, async () => {
    const { root, base, repo } = await fixture();
    sh(root, ["switch", "-c", "side"]);
    const side = commit(root, "side", { files: { file: "side\n" } });
    sh(root, ["switch", "main"]);
    const start = conflict ? commit(root, "main", { files: { file: "main\n" } }) : base;
    const result = await writeCommitAction(repo, "merge", { sha: side, head: start, branch: "main", ref: "refs/heads/side" });
    if (conflict) {
      assert.equal(result.code, "conflict");
      assert.equal((await writeUndo(repo, last(repo, "merge"))).code, "operation");
      write(root, "file", "resolved\n");
      sh(root, ["add", "file"]);
      const reviewed = await readChanges(repo);
      const continued = await writeOperation(repo, reviewed.review, "continue");
      assert.equal(continued.ok, true, continued.message);
    } else assert.equal(result.ok, true, result.message);
    assert.notEqual(head(root), start);
    await undo(repo, "merge");
    assert.equal(head(root), start);
    assert.equal(ref(root, "refs/heads/side"), side);
  });
}

test("Undo a rebase onto a branch started from the branch controls", async () => {
  const { root, repo } = await fixture();
  sh(root, ["switch", "-c", "upstream"]);
  const onto = commit(root, "upstream", { files: { upstream: "upstream\n" } });
  sh(root, ["switch", "main"]);
  const tip = commit(root, "local", { files: { local: "local\n" } });
  const result = await writeBranch(repo, "rebase", { name: "upstream", ontoRef: "refs/heads/upstream", ontoSha: onto,
    head: tip, branch: "main" });
  assert.equal(result.ok, true, result.message);
  assert.notEqual(head(root), tip);
  await undo(repo, "rebase");
  assert.equal(head(root), tip);
  assert.equal(ref(root, "refs/heads/upstream"), onto);
});

test("Undo a rebase that dropped a commit after an ancestor", async () => {
  const { root, base, repo } = await fixture();
  const keep = commit(root, "keep", { files: { keep: "keep\n" } });
  const tip = commit(root, "drop", { files: { drop: "drop\n" } });
  const todo = [{ sha: keep, action: "pick" }, { sha: tip, action: "drop" }];
  const result = await writeCommitAction(repo, "rebase", { sha: base, head: tip, branch: "main", todo });
  assert.equal(result.ok, true, result.message);
  assert.equal(head(root), keep, "the kept commit is unchanged and the dropped one is gone");
  await undo(repo, "rebase");
  assert.equal(head(root), tip);
});

test("Undo a rebase onto a commit of a diverged branch", async () => {
  const { root, repo } = await fixture();
  sh(root, ["switch", "-c", "upstream"]);
  const onto = commit(root, "upstream", { files: { upstream: "upstream\n" } });
  sh(root, ["switch", "main"]);
  const tip = commit(root, "local", { files: { local: "local\n" } });
  const result = await writeCommitAction(repo, "rebase",
    { sha: onto, head: tip, branch: "main", todo: [{ sha: tip, action: "pick" }] });
  assert.equal(result.ok, true, result.message);
  assert.equal(sh(root, ["rev-parse", "HEAD~1"]).trim(), onto, "main's commit now sits on upstream");
  await undo(repo, "rebase");
  assert.equal(head(root), tip);
  assert.equal(ref(root, "refs/heads/upstream"), onto);
});

test("Undo refuses an unrelated commit after a rebase", async () => {
  const { root, base, repo } = await fixture();
  const one = commit(root, "one", { files: { one: "one\n" } });
  const tip = commit(root, "tip", { files: { file: "tip\n" } });
  const result = await writeCommitAction(repo, "rebase", { sha: base, head: tip, branch: "main",
    todo: [{ sha: tip, action: "pick" }, { sha: one, action: "pick" }] });
  assert.equal(result.ok, true, result.message);
  const other = commit(root, "unrelated", { files: { file: "other\n" } });
  assert.equal((await writeUndo(repo, last(repo, "rebase"))).code, "stale");
  assert.equal(head(root), other);
});

test("Undo a deleted branch by expected absence and refuses a reused name", async () => {
  const { root, base, repo } = await fixture();
  sh(root, ["branch", "topic"]);
  const first = await writeBranch(repo, "delete", { name: "topic", sha: base, head: base, branch: "main" });
  assert.equal(first.ok, true, first.message);
  await undo(repo, "branch delete");
  assert.equal(ref(root, "refs/heads/topic"), base);
  const second = await writeBranch(repo, "delete", { name: "topic", sha: base, head: base, branch: "main" });
  assert.equal(second.ok, true, second.message);
  const other = commit(root, "other", { files: { file: "other\n" } });
  sh(root, ["branch", "topic", other]);
  // Keep reviewed HEAD in place so the occupied ref itself decides.
  sh(root, ["reset", "--hard", base]);
  const result = await writeUndo(repo, last(repo, "branch delete"));
  assert.equal(result.code, "stale");
  assert.match(result.message, /name is already in use/);
  assert.equal(ref(root, "refs/heads/topic"), other);
});

test("Undo restores a deleted branch in a bare repository", async () => {
  const { root, base } = await fixture();
  sh(root, ["branch", "topic"]);
  const bare = temp();
  sh(bare, ["clone", "--bare", root, "."]);
  const repo = await resolveRepo(bare);
  assert.equal(repo.bare, true);
  const result = await writeBranch(repo, "delete", { name: "topic", sha: base, head: base, branch: "main" });
  assert.equal(result.ok, true, result.message);
  await undo(repo, "branch delete");
  assert.equal(ref(bare, "refs/heads/topic"), base);
});

async function dropFirst(repo, index = 0) {
  const { list } = await listStashes(repo);
  const result = await dropStash(repo, { ...list[index], stack: list.map((x) => x.oid) });
  assert.equal(result.ok, true, result.message);
  return list[index];
}

function stash(root, text) {
  write(root, "file", text + "\n");
  sh(root, ["stash", "push", "-m", text]);
}

test("Undo stores the exact dropped stash at the top with its original message", async () => {
  const { root, repo } = await fixture();
  stash(root, "older");
  stash(root, "newer");
  const removed = await dropFirst(repo, 1);
  await undo(repo, "stash drop");
  const restored = (await listStashes(repo)).list;
  assert.equal(restored[0].oid, removed.oid);
  assert.equal(restored[0].message, removed.message);
  assert.equal(restored[1].message, "On main: newer");
});

test("Undo refuses a changed stash stack", async () => {
  const { root, repo } = await fixture();
  stash(root, "first");
  await dropFirst(repo);
  stash(root, "another");
  assert.equal((await writeUndo(repo, last(repo, "stash drop"))).code, "stale");
  assert.equal((await listStashes(repo)).list.length, 1);
});

test("Undo refuses moved HEAD, branch, reflog, replaced review and cancellation", async () => {
  const { root, base, repo } = await fixture();
  write(root, "file", "changed\n");
  sh(root, ["add", "file"]);
  const tip = await gitstaveCommit(repo);
  const record = last(repo, "commit");
  assert.equal((await writeUndo(repo, record, () => false)).code, "cancelled");
  sh(root, ["switch", "-c", "same-tip"]);
  assert.equal((await writeUndo(repo, record)).code, "stale");
  assert.equal(head(root), tip);
  sh(root, ["switch", "main"]);
  sh(root, ["reset", "--hard", base]);
  assert.equal((await writeUndo(repo, record)).code, "stale");
  sh(root, ["reset", "--hard", tip]);
  assert.match((await writeUndo(repo, record)).message, /reflog changed/);
  await gitstaveCommit(repo, true);
  assert.match((await writeUndo(repo, record)).message, /last Gitstave action changed/);
});

test("Undo checks the configured push URL even when no remote-tracking ref was updated", async () => {
  const { root, repo } = await fixture();
  const fetch = temp(), push = temp();
  for (const remote of [fetch, push]) sh(remote, ["init", "--bare", "-b", "main"]);
  sh(root, ["remote", "add", "origin", fetch]);
  sh(root, ["remote", "set-url", "--push", "origin", push]);
  write(root, "file", "published\n");
  sh(root, ["add", "file"]);
  const tip = await gitstaveCommit(repo);
  sh(root, ["push", push, "HEAD:refs/heads/elsewhere"]);
  const result = await writeUndo(repo, last(repo, "commit"));
  assert.equal(result.code, "published", result.message);
  assert.match(result.message, /Force push dialog/);
  assert.equal(head(root), tip);
  assert.equal(ref(push, "refs/heads/elsewhere"), tip);
});

for (const tag of [false, true]) {
  test(`Undo waits for a ${tag ? "tag" : "branch"} push that released the write queue and is still in its hook`, async () => {
    const { root } = await fixture();
    const origin = temp();
    sh(origin, ["init", "--bare", "-b", "main"]);
    sh(root, ["remote", "add", "origin", origin]);
    sh(root, ["push", "-u", "origin", "main"]);
    write(root, "file", "pushing\n");
    sh(root, ["add", "file"]);
    const tip = await gitstaveCommit(await resolveRepo(root));
    const repo = await resolveRepo(root);
    write(root, ".git/hooks/pre-push",
      '#!/bin/sh\ntouch .git/pushing\nwhile test ! -f .git/allow-push; do sleep 0.1; done\n');
    chmodSync(join(root, ".git/hooks/pre-push"), 0o755);
    let pushing;
    if (tag) {
      sh(root, ["tag", "release", tip]);
      const [destination] = await readRemotes(repo);
      pushing = writeTag(repo, "push", { name: "release", oid: tip, remote: "origin", destination });
    } else {
      pushing = writeRemote(repo, "push");
    }
    try {
      const deadline = Date.now() + 45000;
      while (!existsSync(join(root, ".git/pushing")) && Date.now() < deadline) await delay(50);
      assert.ok(existsSync(join(root, ".git/pushing")), "The push did not enter the hook.");
      const result = await writeUndo(repo, last(repo, "commit"));
      assert.equal(result.code, "remote");
      assert.match(result.message, /current push/);
      assert.equal(head(root), tip);
    } finally {
      write(root, ".git/allow-push", "");
      const result = await pushing;
      assert.equal(result.ok, true, result.message);
    }
    assert.equal((await writeUndo(repo, last(repo, "commit"))).code, "published");
  });
}

test("Undo asks before skipping a remote it cannot reach, and checks it outside the queues", async () => {
  const { root, base, repo } = await fixture();
  const unavailable = join(temp(), "missing");
  sh(root, ["remote", "add", "origin", unavailable]);
  write(root, "file", "new\n");
  sh(root, ["add", "file"]);
  const tip = await gitstaveCommit(repo);
  // The worktree queue is held while Undo starts: the remote lookup still
  // answers, because it runs before Undo takes the queue.
  let release;
  const held = enqueueGit(gitQueueKey(repo), () => new Promise((resolve) => { release = resolve; }));
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Undo waited for the held queue: the remote lookup ran inside it.")), 20000);
  });
  let result;
  try {
    result = await Promise.race([writeUndo(repo, last(repo, "commit")), timeout]);
  } finally {
    clearTimeout(timer);
    release();
    await held;
  }
  assert.equal(result.code, "unverified");
  assert.match(result.message, /Could not reach origin to check whether these commits are published\. Undo anyway\?/);
  assert.equal(head(root), tip);
  const skipped = await writeUndo(repo, last(repo, "commit"), () => true, { skipRemote: true });
  assert.equal(skipped.code, "ok", skipped.message);
  assert.equal(head(root), base);
});

test("Undo keeps the tips of reachable remotes and names every unreachable one", async () => {
  const { root, repo } = await fixture();
  const reachable = temp();
  sh(reachable, ["init", "--bare", "-b", "main"]);
  sh(root, ["remote", "add", "good", reachable]);
  sh(root, ["remote", "add", "gone", join(temp(), "missing")]);
  sh(root, ["remote", "add", "lost", join(temp(), "missing")]);
  write(root, "file", "published\n");
  sh(root, ["add", "file"]);
  const tip = await gitstaveCommit(repo);
  // Pushed by URL, so no remote-tracking ref knows about it.
  sh(root, ["push", reachable, "HEAD:refs/heads/main"]);
  const asked = await writeUndo(repo, last(repo, "commit"));
  assert.equal(asked.code, "published", asked.message);
  const skipped = await writeUndo(repo, last(repo, "commit"), () => true, { skipRemote: true });
  assert.equal(skipped.code, "published", skipped.message);
  assert.equal(head(root), tip);

  sh(root, ["remote", "remove", "good"]);
  const named = await writeUndo(repo, last(repo, "commit"));
  assert.equal(named.code, "unverified");
  assert.match(named.message, /Could not reach gone and lost to check/);
});

test("Undo a pull rebase and keep the pulled commits on the remote", async () => {
  const { root, base } = await fixture();
  const origin = temp(), other = initRepo(temp());
  sh(origin, ["init", "--bare", "-b", "main"]);
  sh(root, ["remote", "add", "origin", origin]);
  sh(root, ["push", "-u", "origin", "main"]);
  sh(other, ["fetch", origin, "main"]);
  sh(other, ["reset", "--hard", "FETCH_HEAD"]);
  assert.equal(head(other), base);
  const remoteTip = commit(other, "upstream", { files: { upstream: "upstream\n" } });
  sh(other, ["push", origin, "main"]);
  const tip = commit(root, "local", { files: { local: "local\n" } });
  const repo = await resolveRepo(root);
  const choice = await writeRemote(repo, "pull");
  assert.equal(choice.code, "choose-pull", choice.message);
  const result = await writeRemote(repo, "pull", { ...choice, strategy: "rebase" });
  assert.equal(result.ok, true, result.message);
  assert.notEqual(head(root), tip);
  await undo(repo, "rebase");
  assert.equal(head(root), tip);
  assert.equal(head(origin), remoteTip);
});

test("Reflog returns exact commits and messages for HEAD and a named branch", async () => {
  const { root, base, repo } = await fixture();
  sh(root, ["branch", "topic/nested"]);
  const tip = commit(root, "second", { files: { file: "second\n" } });
  const entries = (await readReflog(repo)).entries;
  assert.deepEqual(entries.map((e) => e.hash), [tip, base]);
  assert.match(entries[0].message, /commit: second/);
  assert.match(entries[0].time, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(await reflogBranches(repo), ["refs/heads/main", "refs/heads/topic/nested"]);
  assert.equal((await readReflog(repo, "refs/heads/topic/nested")).entries[0].hash, base);
  assert.deepEqual((await readReflog(repo, "HEAD", 1)).entries.map((entry) => entry.hash), [base]);
});
