// Fixture checks for historySnapshot(), historyPage() and lane continuity.
// Run: node --import ./test/stubs/hooks.mjs --test test/history.test.js
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { commitDiff, fileHistory, historyPage, historySnapshot, resolveRepo } from "../mods/gitstave/history.js";
import { cleanup, commit, historyRepo, initRepo, sh, temp } from "./helpers.js";

after(cleanup);

test("All refs pages include a detached worktree's private commit and Current branch leaves it out", async () => {
  const dir = initRepo(temp("gitstave-detached-"));
  commit(dir, "base", { day: 1, files: { "base.txt": "base" } });
  const wt = join(temp(), "private checkout");
  sh(dir, ["worktree", "add", "--detach", wt]);
  const privateTip = commit(wt, "private", { day: 2, files: { "try.txt": "try" } });
  commit(dir, "main tip", { day: 3, files: { "main.txt": "main" } });
  const repo = await resolveRepo(dir);
  const all = await historySnapshot(repo, "all", { pageSize: 1 });
  assert.ok(all.tips.includes(privateTip));
  assert.notEqual(all.commits[0].hash, privateTip);
  const { commits } = await readAll(repo, all);
  assert.deepEqual(commits.find((c) => c.hash === privateTip)?.refs, [{
    kind: "worktree", name: "private checkout", path: wt.replaceAll("\\", "/"),
    sha: privateTip, branch: null, locked: null, prunable: null, main: false,
  }]);
  const mainLabel = commits[0].refs.find((ref) => ref.kind === "worktree");
  assert.equal(mainLabel?.main, true, "the main checkout's label says so");
  assert.equal(mainLabel?.branch, repo.branch);
  const current = await historySnapshot(repo, "current");
  assert.ok(!current.commits.some((c) => c.hash === privateTip));
});

let base, baseRepo;
before(async () => {
  base = historyRepo();
  baseRepo = await resolveRepo(base.dir);
});

async function readAll(repo, first) {
  const commits = [...first.commits];
  const rows = [...first.rows];
  let page = first;
  while (page.hasMore) {
    page = await historyPage(repo, first, page.nextOffset, page.nextLanes);
    commits.push(...page.commits);
    rows.push(...page.rows);
  }
  return { commits, rows, width: page.width };
}

test("historySnapshot() fixes tips and decorations for the all-refs scope", async () => {
  const fixture = base, repo = baseRepo;
  const snapshot = await historySnapshot(repo, "all");
  assert.equal(snapshot.scope, "all");
  assert.equal(snapshot.branch, "main");
  assert.equal(snapshot.head, fixture.merge);
  assert.equal(snapshot.empty, false);

  const tips = new Set(snapshot.tips);
  assert.ok(tips.has(fixture.merge));
  assert.ok(tips.has(fixture.orphan));
  assert.ok(tips.has(fixture.topic));

  const branches = snapshot.refs.filter((ref) => ref.kind === "branch");
  assert.deepEqual(branches.map((ref) => ref.name).sort(), ["feature", "main", "orphan"]);
  assert.equal(branches.find((ref) => ref.name === "main").head, true);

  // The annotated tag is peeled to its commit, and the remote HEAD symref is skipped.
  const tag = snapshot.refs.find((ref) => ref.kind === "tag" && ref.name === "v1");
  assert.equal(tag.sha, fixture.main2);
  assert.ok(!snapshot.refs.some((ref) => ref.name.endsWith("/HEAD")));
  assert.equal(snapshot.refs.find((ref) => ref.kind === "remote" && ref.name === "origin/topic").sha, fixture.topic);

  const commits = new Map(snapshot.commits.map((commit) => [commit.hash, commit]));
  assert.ok(commits.has(fixture.orphan), "all refs includes the orphan branch");
  assert.ok(commits.has(fixture.topic), "all refs includes the remote-only commit");
  assert.equal(commits.get(fixture.merge).head, true);
  assert.deepEqual(commits.get(fixture.merge).refs.map((ref) => [ref.kind, ref.name, ref.head]), [["branch", "main", true]]);
  const tagged = commits.get(fixture.main2);
  assert.deepEqual(tagged.refs.map((ref) => [ref.kind, ref.name]), [["tag", "v1"], ["remote", "origin/main"]]);
  assert.deepEqual(commits.get(fixture.root).parents, []);
});

test("historySnapshot() current scope walks HEAD only", async () => {
  const fixture = base, repo = baseRepo;
  const all = await historySnapshot(repo, "all", { pageSize: 100 });
  const current = await historySnapshot(repo, "current", { pageSize: 100 });
  const allHashes = new Set(all.commits.map((commit) => commit.hash));
  const currentHashes = current.commits.map((commit) => commit.hash);
  assert.ok(currentHashes.includes(fixture.merge));
  assert.ok(currentHashes.includes(fixture.feat1));
  assert.ok(currentHashes.includes(fixture.feat2));
  assert.ok(!currentHashes.includes(fixture.orphan));
  assert.ok(!currentHashes.includes(fixture.topic));
  assert.deepEqual([...currentHashes].sort(), currentHashes.slice().sort());
  assert.equal(new Set(currentHashes).size, currentHashes.length);
  assert.ok(currentHashes.every((hash) => allHashes.has(hash)));
  assert.deepEqual(current.tips, [fixture.merge]);
});

test("pages append to the same tips and keep one-shot lanes", async () => {
  const fixture = base, repo = baseRepo;
  const full = await historySnapshot(repo, "all", { pageSize: 100 });
  const first = await historySnapshot(repo, "all", { pageSize: 1 });
  const paged = await readAll(repo, first);

  assert.deepEqual(paged.commits.map((commit) => commit.hash), full.commits.map((commit) => commit.hash));
  assert.equal(new Set(paged.commits.map((commit) => commit.hash)).size, full.commits.length);
  assert.deepEqual(paged.rows, full.rows, "every page continues the lane state");
  assert.equal(paged.width, full.width);
  assert.ok(paged.commits.length > 3);
});

test("a ref moving mid-scroll cannot add, skip or duplicate commits", async () => {
  const fixture = historyRepo();
  const repo = await resolveRepo(fixture.dir);
  const before = await historySnapshot(repo, "current", { pageSize: 100 });
  const first = await historySnapshot(repo, "current", { pageSize: 2 });
  assert.equal(first.hasMore, true);

  const added = commit(fixture.dir, "after snapshot", { day: 9, files: { "after.txt": "after\n" } });
  const paged = await readAll(repo, first);
  const oldHashes = new Set(before.commits.map((commit) => commit.hash));
  assert.deepEqual(paged.commits.map((commit) => commit.hash), before.commits.map((commit) => commit.hash));
  assert.equal(paged.commits.filter((commit) => commit.hash === added).length, 0);
  assert.ok(!oldHashes.has(added));

  const fresh = await historySnapshot(repo, "current", { pageSize: 100 });
  assert.equal(fresh.commits[0].hash, added);
  assert.notEqual(fresh.signature, before.signature);
});

test("signatures are stable until refs or HEAD move", async () => {
  const fixture = historyRepo();
  const repo = await resolveRepo(fixture.dir);
  const a = await historySnapshot(repo, "current");
  const b = await historySnapshot(repo, "current");
  assert.equal(a.signature, b.signature);
  sh(fixture.dir, ["tag", "v2", fixture.main2]);
  const c = await historySnapshot(repo, "current");
  assert.notEqual(c.signature, a.signature);
});

test("detached HEAD and an unborn repository produce valid snapshots", async () => {
  const detachedDir = initRepo(temp("gitstave-detached-"));
  const root = commit(detachedDir, "root", { day: 1, files: { "a.txt": "one\n" } });
  commit(detachedDir, "second", { day: 2, files: { "a.txt": "two\n" } });
  sh(detachedDir, ["checkout", "-q", "--detach", root]);
  const detachedRepo = await resolveRepo(detachedDir);
  assert.equal(detachedRepo.branch, null);
  const detached = await historySnapshot(detachedRepo, "current");
  assert.deepEqual(detached.tips, [root]);
  assert.deepEqual(detached.commits.map((commit) => commit.hash), [root]);
  assert.equal(detached.commits[0].head, true);
  assert.ok(detached.refs.some((ref) => ref.kind === "detached" && ref.name === "HEAD"));

  const emptyDir = initRepo(temp("gitstave-empty-"));
  const emptyRepo = await resolveRepo(emptyDir);
  const empty = await historySnapshot(emptyRepo, "all");
  assert.equal(empty.empty, true);
  assert.deepEqual(empty.commits, []);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextOffset, 0);
  assert.equal(empty.width, 1);
  const page = await historyPage(emptyRepo, empty, 0, null);
  assert.deepEqual(page.commits, []);
  assert.equal(page.hasMore, false);
});

test("historyPage() clamps offsets and sizes", async () => {
  const fixture = base, repo = baseRepo;
  const snapshot = await historySnapshot(repo, "current", { pageSize: 2 });
  const beyond = await historyPage(repo, snapshot, 500, null);
  assert.deepEqual(beyond.commits, []);
  assert.equal(beyond.hasMore, false);
  assert.equal(beyond.nextOffset, 500);

  const second = await historyPage(repo, snapshot, 2, snapshot.nextLanes);
  assert.ok(second.commits.length <= 2);
  const full = await historySnapshot(repo, "current", { pageSize: 100 });
  assert.deepEqual(second.commits.map((commit) => commit.hash), full.commits.slice(2, 4).map((commit) => commit.hash));
});

test("file history keeps each committed name and previews the rename and its predecessor", async () => {
  const dir = initRepo(temp());
  const unborn = await resolveRepo(dir);
  assert.deepEqual((await fileHistory(unborn, "new [1].txt")).commits, []);
  const old = "before [x].txt", name = "new [1].txt";
  commit(dir, "create", { files: { [old]: "one\ntwo\n" } });
  sh(dir, ["mv", old, name]);
  commit(dir, "rename");
  const repo = await resolveRepo(dir);
  const { commits } = await fileHistory(repo, name);
  assert.deepEqual(commits.map(c => [c.subject, c.path, c.oldPath]), [["rename", name, old], ["create", old, null]]);
  const rename = await commitDiff(repo, commits[0].hash, null, commits[0]);
  const first = await commitDiff(repo, commits[1].hash, null, commits[1]);
  assert.equal(rename.oldPath, old);
  assert.equal(rename.add, 0);
  assert.equal(first.add, 2);
});
