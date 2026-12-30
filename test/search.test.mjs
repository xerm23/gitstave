// Fixture checks for searchCommits(): the History search's Git-layer read.
// Every check drives the real git CLI in its own disposable repository and
// compares against git's own answers, covering every mode, the branch scope,
// paging, and the refusal shapes.
// Run: node --import ./test/stubs/hooks.mjs --test test/search.test.mjs
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { searchCommits } from "../mods/gitstave/search.js";
import { resolveRepo } from "../mods/gitstave/history.js";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";

after(cleanup);

// The standard fixture: three commits on main touching f.txt, then a feature
// branch with two of its own (x.txt and a "widget" line in f.txt).
async function fresh() {
  const dir = initRepo(temp("gitstave-search-"));
  write(dir, "f.txt", "one\n");
  const first = commit(dir, "first commit", { day: 1 });
  write(dir, "f.txt", "one\nwidget draft\n");
  const second = commit(dir, "Add widget parser", { day: 2 });
  write(dir, "f.txt", "three\n");
  const third = commit(dir, "third", { day: 3 });
  sh(dir, ["checkout", "-q", "-b", "feature", second]);
  write(dir, "x.txt", "feature only\n");
  const feat1 = commit(dir, "feature work", { day: 4 });
  write(dir, "f.txt", "one\nwidget done\n");
  const feat2 = commit(dir, "polish widget", { day: 5 });
  sh(dir, ["checkout", "-q", "main"]);
  return { dir, repo: await resolveRepo(dir), first, second, third, feat1, feat2 };
}

const subjects = (page) => page.commits.map((c) => c.subject);

test("message search finds case-insensitive literal text with decorations", async () => {
  const { dir, repo, second } = await fresh();
  sh(dir, ["tag", "v9", second]);
  // The default scope is HEAD: the "polish widget" commit lives on feature
  // and stays out until the branch is picked.
  const page = await searchCommits(repo, { mode: "message", text: "WIDGET" });
  assert.deepEqual(subjects(page), ["Add widget parser"]);
  // The commits share history's shape: refs from their own %D decorations.
  const found = page.commits.find((c) => c.hash === second);
  assert.equal(found.refs[0].name, "v9");
  assert.equal(found.refs[0].kind, "tag");
  assert.equal(found.parents.length, 1);
  assert.equal(typeof found.time, "number");
  assert.equal(page.hasMore, false);
  // An empty text is refused before any process runs.
  await assert.rejects(() => searchCommits(repo, { mode: "message", text: "  " }), /Enter something/);
});

test("a query shaped like an option stays the search text", async () => {
  const { repo } = await fresh();
  // Joined to --grep=, none of these can be read as an option of their own.
  for (const text of ["-n1", "--grep=evil", "--author=x"]) {
    const page = await searchCommits(repo, { mode: "message", text });
    assert.deepEqual(subjects(page), []);
  }
  const page = await searchCommits(repo, { mode: "message", text: "commit" });
  assert.deepEqual(subjects(page), ["first commit"]);
});

test("author search matches the name and the email", async () => {
  const { dir, repo } = await fresh();
  sh(dir, ["config", "user.name", "Zoe Fixture"]);
  write(dir, "f.txt", "four\n");
  const byName = commit(dir, "by zoe", { day: 6 });
  const page = await searchCommits(repo, { mode: "author", text: "zoe fixture" });
  assert.deepEqual(subjects(page), ["by zoe"]);
  assert.equal(page.commits[0].hash, byName);
  const byEmail = await searchCommits(repo, { mode: "author", text: "fixture@example.com" });
  assert.ok(byEmail.commits.length >= 4, "the fixture author's email matches every commit");
});

test("sha search resolves a full id, an abbreviation, and scans an ambiguous prefix", async () => {
  const { repo, first, second } = await fresh();
  const full = await searchCommits(repo, { mode: "sha", text: second });
  assert.equal(full.resolved, true);
  assert.deepEqual(subjects(full), ["Add widget parser"]);
  assert.equal(full.hasMore, false);

  // A unique abbreviation names one commit outright.
  const short = await searchCommits(repo, { mode: "sha", text: second.slice(0, 7) });
  assert.equal(short.resolved, true);
  assert.equal(short.commits[0].hash, second);

  // A prefix shorter than git's minimum abbreviation cannot resolve, so the
  // scoped log is scanned for it instead.
  const prefix = await searchCommits(repo, { mode: "sha", text: first.slice(0, 3) });
  assert.equal(prefix.resolved, false);
  assert.ok(prefix.commits.some((c) => c.hash === first), "the full match is in the scan's results");
  // The scan pages by matches: the only match fills one page, and an offset
  // past it reads nothing without claiming more.
  const one = await searchCommits(repo, { mode: "sha", text: first.slice(0, 3) }, { pageSize: 1 });
  assert.equal(one.commits.length, 1);
  assert.equal(one.commits[0].hash, first);
  assert.equal(one.hasMore, false);
  const past = await searchCommits(repo, { mode: "sha", text: first.slice(0, 3) }, { offset: 1, pageSize: 1 });
  assert.equal(past.commits.length, 0);
  assert.equal(past.hasMore, false);

  // Nothing hex-shaped is not a sha search.
  await assert.rejects(() => searchCommits(repo, { mode: "sha", text: "xyz!" }), /hexadecimal/);
});

test("path search lists only the commits that touched the path, literally", async () => {
  const { dir, repo } = await fresh();
  write(dir, "[draft] notes.txt", "draft\n");
  commit(dir, "bracketed path", { day: 7 });
  const page = await searchCommits(repo, { mode: "path", text: "[draft] notes.txt" });
  assert.deepEqual(subjects(page), ["bracketed path"]);
  // The scope matters: the path never changed on main.
  const scoped = await searchCommits(repo, { mode: "path", text: "x.txt", refs: ["feature"] });
  assert.deepEqual(subjects(scoped), ["feature work"]);
  const onMain = await searchCommits(repo, { mode: "path", text: "x.txt" });
  assert.deepEqual(subjects(onMain), []);
  const glob = await searchCommits(repo, { mode: "path", text: "*.txt" });
  assert.deepEqual(subjects(glob), [], "a wildcard is part of the literal path");
});

test("content search walks -S for changed text and -G for a matching regex", async () => {
  const { repo } = await fresh();
  // -S finds the commits where the count of the literal changed: the commit
  // that added the line and the one that removed it again.
  const s = await searchCommits(repo, { mode: "content", text: "widget", pick: "s" });
  assert.deepEqual(subjects(s), ["third", "Add widget parser"]);
  // -G finds added or removed lines matching the regex.
  const g = await searchCommits(repo, { mode: "content", text: "one|three", pick: "g" });
  assert.deepEqual(subjects(g), ["third", "first commit"]);
  // The default pick is -S.
  const def = await searchCommits(repo, { mode: "content", text: "three" });
  assert.deepEqual(subjects(def), ["third"]);
});

test("the branch scope searches the picked branches only", async () => {
  const { repo, feat2 } = await fresh();
  const outside = await searchCommits(repo, { mode: "sha", text: feat2, refs: ["main"] });
  assert.deepEqual(subjects(outside), []);
  const both = await searchCommits(repo, { mode: "message", text: "widget", refs: ["feature", "main"] });
  assert.deepEqual(subjects(both), ["polish widget", "Add widget parser"]);
  // A branch's own commits stay, others' drop.
  const featOnly = await searchCommits(repo, { mode: "message", text: "widget", refs: ["feature"] });
  assert.deepEqual(subjects(featOnly), ["polish widget", "Add widget parser"]);
  // An unpicked branch's unique commits are not searched.
  const mainOnly = await searchCommits(repo, { mode: "message", text: "feature work", refs: ["main"] });
  assert.deepEqual(subjects(mainOnly), []);
  // An invalid name is refused before any process runs.
  await assert.rejects(() => searchCommits(repo, { mode: "message", text: "x", refs: ["-oops"] }), /valid branch name/);
  await assert.rejects(() => searchCommits(repo, { mode: "message", text: "x", refs: ["../evil"] }), /valid branch name/);
});

test("pages hold pageSize results and continue at nextOffset", async () => {
  const { repo } = await fresh();
  const refs = ["main", "feature"];
  const all = await searchCommits(repo, { mode: "author", text: "fixture", refs });
  const total = all.commits.length;
  assert.ok(total >= 5, `fixture commits: ${total}`);

  const page1 = await searchCommits(repo, { mode: "author", text: "fixture", refs }, { pageSize: 2 });
  assert.equal(page1.commits.length, 2);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextOffset, 2);

  const page2 = await searchCommits(repo, { mode: "author", text: "fixture", refs }, { offset: 2, pageSize: 2 });
  assert.deepEqual(page2.commits.map((c) => c.hash), all.commits.slice(2, 4).map((c) => c.hash));

  const last = await searchCommits(repo, { mode: "author", text: "fixture", refs }, { offset: total - 1, pageSize: 2 });
  assert.equal(last.commits.length, 1);
  assert.equal(last.hasMore, false);

  // The order matches a plain git log over the same tips.
  const log = sh(repo.root, ["log", "--date-order", "--format=%H", "main", "feature", "--"]).trim().split("\n");
  assert.deepEqual(all.commits.map((c) => c.hash), log);
});

test("an unknown mode is refused; a repository without commits carries git's own words", async () => {
  const { repo } = await fresh();
  await assert.rejects(() => searchCommits(repo, { mode: "everything", text: "x" }), /Unknown search mode/);
  await assert.rejects(() => searchCommits(repo, { mode: "message" }), /Enter something/);
  await assert.rejects(() => searchCommits(repo, { mode: "message", text: "a\0b" }), /NUL/);

  // An unborn repository has no HEAD to log: the error is git's own, the way
  // every other read in this mod reports it.
  const emptyDir = initRepo(temp("gitstave-search-empty-"));
  const empty = await resolveRepo(emptyDir);
  await assert.rejects(() => searchCommits(empty, { mode: "message", text: "anything" }), /HEAD/);
});
