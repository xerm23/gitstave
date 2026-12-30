// Real-Git checks for the cheap history refresh: the unchanged answer, HEAD in
// one process, tips from one for-each-ref, the full-id flag and a first page
// that keeps as many commits as were loaded.
// Run: node --import ./test/stubs/hooks.mjs --test test/history-reads.test.js
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { commitDetails, commitAvailable, historyPage, historySnapshot, resolveRepo } from "../mods/gitstave/history.js";
import { cleanup, commit, historyRepo, initRepo, sh, temp } from "./helpers.js";

after(cleanup);

// Runs `fn` and returns its value with the git argument lists it started.
async function counted(fn) {
  const log = [];
  globalThis.__gcExecLog = log;
  try {
    const value = await fn();
    return { value, log: log.map((argv) => argv.slice(1)) };
  } finally {
    globalThis.__gcExecLog = null;
  }
}
const has = (log, word) => log.some((args) => args.includes(word));
const noMerged = (args) => args.some((a) => String(a).startsWith("--no-merged="));

function withInput(dir, args, input) {
  execFileSync("git", args, { cwd: dir, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
}

// `n` linear commits on `branch` through fast-import, then a checkout.
function bulkRepo(n, { branch = "main" } = {}) {
  const dir = initRepo(temp("gitstave-reads-"), { branch });
  const lines = [];
  for (let i = 1; i <= n; i++) {
    const data = `commit ${i}`;
    lines.push(`commit refs/heads/${branch}`, `mark :${i}`,
      `committer Fixture <fixture@example.com> ${1_700_000_000 + i} +0000`,
      `data ${data.length}`, data);
    if (i > 1) lines.push(`from :${i - 1}`);
    lines.push("");
  }
  withInput(dir, ["fast-import", "--quiet"], lines.join("\n") + "\n");
  sh(dir, ["reset", "-q", "--hard", branch]);
  return dir;
}

// `n` branches, each with one commit of its own on top of main's tip.
function branchyRepo(n) {
  const dir = bulkRepo(3);
  const lines = [];
  for (let i = 1; i <= n; i++) {
    lines.push(`commit refs/heads/b${i}`, `committer Fixture <fixture@example.com> ${1_710_000_000 + i} +0000`,
      `data ${`b${i}`.length}`, `b${i}`, "from refs/heads/main", "");
  }
  withInput(dir, ["fast-import", "--quiet"], lines.join("\n") + "\n");
  return dir;
}

// The previous algorithm, from real Git: independent tips of every commit ref
// and HEAD, then the log over them.
function oldHashes(dir, all = true) {
  const head = sh(dir, ["rev-parse", "--verify", "-q", "HEAD"]).trim();
  let tips = [head];
  if (all) {
    const refs = sh(dir, ["for-each-ref", "--format=%(*objecttype)|%(objecttype)|%(*objectname)|%(objectname)",
      "refs/heads", "refs/tags", "refs/remotes"]).split("\n").filter(Boolean)
      .map((line) => line.split("|"))
      .map(([peeledType, type, peeled, sha]) => (peeledType ? [peeledType, peeled] : [type, sha]))
      .filter(([type]) => type === "commit").map(([, sha]) => sha);
    tips = sh(dir, ["merge-base", "--independent", ...new Set([...refs, head])]).split("\n").filter(Boolean);
  }
  return sh(dir, ["log", "--date-order", "--format=%H", ...tips, "--"]).split("\n").filter(Boolean);
}

async function allHashes(repo, snapshot) {
  const hashes = snapshot.commits.map((c) => c.hash);
  let page = snapshot;
  while (page.hasMore) {
    page = await historyPage(repo, snapshot, page.nextOffset, page.nextLanes);
    hashes.push(...page.commits.map((c) => c.hash));
  }
  return hashes;
}

async function samePagesAsOld(dir, scope) {
  const repo = await resolveRepo(dir);
  const snapshot = await historySnapshot(repo, scope, { pageSize: 1000 });
  assert.deepEqual(await allHashes(repo, snapshot), oldHashes(dir, scope === "all"));
  return snapshot;
}

test("an unchanged repository answers after three processes and no log", async () => {
  const fixture = historyRepo();
  const repo = await resolveRepo(fixture.dir);
  for (const scope of ["all", "current"]) {
    const first = await historySnapshot(repo, scope);
    const { value, log } = await counted(() => historySnapshot(repo, scope, { known: first.signature }));
    assert.deepEqual(value, { unchanged: true, head: first.head, branch: first.branch, signature: first.signature, worktrees: first.worktrees });
    assert.equal(log.length, 3, `${scope}: ${JSON.stringify(log)}`);
    assert.ok(has(log, "worktree"));
    assert.ok(!has(log, "log") && !has(log, "merge-base"));
    // A signature of the other scope never matches.
    const other = await historySnapshot(repo, scope === "all" ? "current" : "all", { known: first.signature });
    assert.equal(other.unchanged, undefined);
  }
});

test("missing detached checkouts tolerate a missing tip on every page and in tip reduction", async () => {
  const dir = bulkRepo(4);
  const wt = join(temp(), "missing");
  sh(dir, ["worktree", "add", "--detach", wt]);
  const tip = commit(wt, "exclusive", { files: { "only.txt": "only" } });
  rmSync(wt, { recursive: true });
  const repo = await resolveRepo(dir);
  const present = await historySnapshot(repo, "all");
  assert.equal(present.commits.find((c) => c.hash === tip)?.refs[0]?.kind, "worktree");
  assert.equal(typeof present.refs.find((ref) => ref.kind === "worktree" && ref.sha === tip)?.prunable, "string");
  rmSync(join(repo.commonDir, "objects", tip.slice(0, 2), tip.slice(2)));
  const initial = await counted(() => historySnapshot(repo, "all", { pageSize: 1 }));
  assert.ok(has(initial.log, "--ignore-missing"));
  assert.ok(initial.value.tips.includes(tip));
  const next = await counted(() => historyPage(repo, initial.value, initial.value.nextOffset, initial.value.nextLanes));
  assert.ok(has(next.log, "--ignore-missing"));
  assert.deepEqual(await allHashes(repo, initial.value), oldHashes(dir));
  const reduced = await counted(() => historySnapshot(repo, "all", { tipArgBytes: 41 }));
  assert.deepEqual(reduced.value.tips, [repo.head], "the fallback drops the missing tip");
  assert.deepEqual(await allHashes(repo, reduced.value), oldHashes(dir));
});

test("any ref or HEAD change gives a full snapshot", async () => {
  const dir = historyRepo().dir;
  const repo = await resolveRepo(dir);
  const sha = (rev) => sh(dir, ["rev-parse", rev]).trim();
  const root = sha("main~1"), other = sha("main^2");
  const steps = [
    ["branch add", () => sh(dir, ["branch", "extra", root])],
    ["branch move", () => sh(dir, ["branch", "-f", "extra", other])],
    ["branch delete", () => sh(dir, ["branch", "-D", "extra"])],
    ["tag add", () => sh(dir, ["tag", "light", root])],
    ["tag move", () => sh(dir, ["tag", "-f", "light", other])],
    ["tag delete", () => sh(dir, ["tag", "-d", "light"])],
    ["remote add", () => sh(dir, ["update-ref", "refs/remotes/origin/new", root])],
    ["remote move", () => sh(dir, ["update-ref", "refs/remotes/origin/new", other])],
    ["remote delete", () => sh(dir, ["update-ref", "-d", "refs/remotes/origin/new"])],
    ["HEAD commit", () => { commit(dir, "more", { day: 9, files: { "m.txt": "m\n" } }); }],
    ["HEAD checkout", () => sh(dir, ["checkout", "-q", "feature"])],
    ["HEAD detach", () => sh(dir, ["checkout", "-q", "--detach", "main"])],
    ["HEAD detached move", () => sh(dir, ["checkout", "-q", "--detach", "feature"])],
  ];
  let known = (await historySnapshot(repo, "all")).signature;
  for (const [name, change] of steps) {
    change();
    const { value, log } = await counted(() => historySnapshot(repo, "all", { known }));
    assert.equal(value.unchanged, undefined, name);
    assert.ok(value.commits.length > 0, name);
    assert.ok(has(log, "log"), name);
    assert.notEqual(value.signature, known, name);
    known = value.signature;
    const again = await historySnapshot(repo, "all", { known });
    assert.equal(again.unchanged, true, `${name}: stable afterwards`);
  }
});

test("HEAD is one process; an unborn HEAD falls back to the symbolic ref", async () => {
  const dir = historyRepo().dir;
  const repo = await resolveRepo(dir);
  const { value, log } = await counted(() => historySnapshot(repo, "current"));
  assert.equal(value.branch, "main");
  assert.equal(log.filter((args) => args.includes("rev-parse")).length, 1);
  assert.ok(!has(log, "symbolic-ref"));

  const empty = initRepo(temp("gitstave-unborn-"), { branch: "trunk" });
  const unborn = await resolveRepo(empty);
  const read = await counted(() => historySnapshot(unborn, "all"));
  assert.equal(read.value.empty, true);
  assert.equal(read.value.head, null);
  assert.equal(read.value.branch, "trunk");
  assert.deepEqual(read.value.commits, []);
  assert.ok(has(read.log, "symbolic-ref"));
  const again = await historySnapshot(unborn, "all", { known: read.value.signature });
  assert.equal(again.unchanged, true);
  assert.equal(again.branch, "trunk");
  assert.equal(again.head, null);
});

test("a detached HEAD has no branch and joins the refs", async () => {
  const fixture = historyRepo();
  sh(fixture.dir, ["checkout", "-q", "--detach", fixture.feat1]);
  const repo = await resolveRepo(fixture.dir);
  const snapshot = await historySnapshot(repo, "all");
  assert.equal(snapshot.branch, null);
  assert.equal(snapshot.head, fixture.feat1);
  assert.ok(snapshot.refs.some((ref) => ref.kind === "detached" && ref.sha === fixture.feat1));
  assert.deepEqual(await allHashes(repo, snapshot), oldHashes(fixture.dir));
});

test("a branch named like a tag gives the plain branch name", async () => {
  const dir = historyRepo().dir;
  sh(dir, ["tag", "same", "main~1"]);
  sh(dir, ["checkout", "-q", "-b", "same"]);
  // Git's own --short disambiguates, which is what the old read printed.
  assert.equal(sh(dir, ["symbolic-ref", "-q", "--short", "HEAD"]).trim(), "heads/same");
  const repo = await resolveRepo(dir);
  const snapshot = await historySnapshot(repo, "all");
  assert.equal(snapshot.branch, "same");
  assert.equal(snapshot.refs.find((ref) => ref.kind === "branch" && ref.name === "same").head, true);
});

test("tips from one for-each-ref give the old pages", async () => {
  const fixture = historyRepo();
  const dir = fixture.dir;
  // An annotated tag and a tag of a blob next to unmerged work, and a tip
  // that is an ancestor of another unmerged tip.
  sh(dir, ["tag", "-a", "orphan-tag", "-m", "t", fixture.orphan]);
  sh(dir, ["tag", "blob-tag", sh(dir, ["rev-parse", "main:keep.txt"]).trim()]);
  sh(dir, ["branch", "feat-mid", fixture.feat1]);
  sh(dir, ["checkout", "-q", "-b", "side", fixture.feat2]);
  commit(dir, "side work", { day: 10, files: { "side.txt": "s\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  const repo = await resolveRepo(dir);
  const { value, log } = await counted(() => historySnapshot(repo, "all", { pageSize: 1000 }));
  assert.ok(!has(log, "merge-base"), "no independent reduction");
  assert.equal(log.filter(noMerged).length, 1);
  assert.ok(!value.refs.some((ref) => ref.name === "blob-tag"));
  assert.deepEqual(await allHashes(repo, value), oldHashes(dir));
  // Tips and refs describe the same shas, deduplicated.
  const known = new Set(value.refs.map((ref) => ref.sha));
  assert.ok(value.tips.every((tip) => known.has(tip)));
  assert.equal(new Set(value.tips).size, value.tips.length);
  assert.ok(value.tips.includes(value.head));
  for (const scope of ["all", "current"]) await samePagesAsOld(dir, scope);
});

test("more than 256 unmerged branches page like the old algorithm", async () => {
  const dir = branchyRepo(300);
  const repo = await resolveRepo(dir);
  const snapshot = await historySnapshot(repo, "all", { pageSize: 1000 });
  assert.equal(snapshot.tips.length, 301);
  assert.deepEqual(await allHashes(repo, snapshot), oldHashes(dir));
  const small = await historySnapshot(repo, "all", { pageSize: 100 });
  assert.deepEqual(small.commits.map((c) => c.hash), snapshot.commits.slice(0, 100).map((c) => c.hash));
});

test("too long a tip list falls back to independentTips, and still refuses when it stays too long", async () => {
  const dir = bulkRepo(4);
  // A chain of 300 branches, each an ancestor of the next.
  const lines = [];
  for (let i = 1; i <= 300; i++) {
    lines.push(`commit refs/heads/c${i}`, `committer Fixture <fixture@example.com> ${1_710_000_000 + i} +0000`,
      `data ${`c${i}`.length}`, `c${i}`, i === 1 ? "from refs/heads/main" : `from refs/heads/c${i - 1}`, "");
  }
  withInput(dir, ["fast-import", "--quiet"], lines.join("\n") + "\n");
  const repo = await resolveRepo(dir);
  const { value, log } = await counted(() => historySnapshot(repo, "all", { pageSize: 1000, tipArgBytes: 41 * 10 }));
  assert.ok(has(log, "merge-base"), "fell back");
  assert.ok(value.tips.length <= 10);
  assert.deepEqual(await allHashes(repo, value), oldHashes(dir));

  const wide = branchyRepo(10);
  await assert.rejects(historySnapshot(await resolveRepo(wide), "all", { tipArgBytes: 41 * 3 }), /too many independent ref tips/);
});

test("an unborn HEAD with refs uses independentTips", async () => {
  const dir = bulkRepo(3);
  sh(dir, ["symbolic-ref", "HEAD", "refs/heads/nothing"]);
  const repo = await resolveRepo(dir);
  const { value, log } = await counted(() => historySnapshot(repo, "all"));
  assert.equal(value.head, null);
  assert.equal(value.branch, "nothing");
  assert.equal(value.commits.length, 3);
  assert.ok(!log.some(noMerged));
});

test("a ref named like a full object id changes no result", async () => {
  const fixture = historyRepo();
  const dir = fixture.dir;
  const repo = await resolveRepo(dir);
  const detailsBefore = await commitDetails(repo, fixture.feat2);
  const currentBefore = await historySnapshot(repo, "current", { pageSize: 1000 });
  // A branch and a tag spelled like ids of other commits.
  sh(dir, ["update-ref", `refs/heads/${fixture.feat2}`, fixture.orphan]);
  sh(dir, ["update-ref", `refs/tags/${fixture.main2}`, fixture.root]);
  const { value, log } = await counted(async () => ({
    snapshot: await historySnapshot(repo, "current", { pageSize: 1000 }),
    details: await commitDetails(repo, fixture.feat2),
    available: await commitAvailable(dir, fixture.main2),
  }));
  assert.deepEqual(value.snapshot.commits.map((c) => c.hash), currentBefore.commits.map((c) => c.hash));
  assert.equal(value.details.sha, fixture.feat2);
  assert.deepEqual(value.details.files, detailsBefore.files);
  assert.equal(value.available, true);
  const flag = (args) => args.includes("core.warnAmbiguousRefs=false");
  for (const word of ["log", "show", "diff", "diff-tree"]) {
    const calls = log.filter((args) => args.includes(word));
    assert.ok(calls.every(flag), `${word} carries the flag`);
  }
  assert.ok(log.filter((args) => args.includes("--verify")).every(flag));
  // HEAD is a name, not an id: that read keeps the default.
  assert.ok(log.filter((args) => args.includes("--symbolic-full-name")).every((args) => !flag(args)));
});

test("count keeps the loaded commits and the next page continues exactly", async () => {
  const dir = bulkRepo(650);
  const repo = await resolveRepo(dir);
  const oneShot = await historySnapshot(repo, "all", { pageSize: 1000 });
  assert.equal(oneShot.commits.length, 650);

  const first = await historySnapshot(repo, "all", { pageSize: 100, count: 600 });
  assert.equal(first.commits.length, 600);
  assert.equal(first.nextOffset, 600);
  assert.equal(first.hasMore, true);
  assert.equal(first.pageSize, 100);
  const next = await historyPage(repo, first, first.nextOffset, first.nextLanes);
  assert.equal(next.commits.length, 50);
  assert.equal(next.hasMore, false);
  assert.deepEqual([...first.commits, ...next.commits].map((c) => c.hash), oneShot.commits.map((c) => c.hash));
  assert.deepEqual([...first.rows, ...next.rows], oneShot.rows);
  assert.deepEqual(next.nextLanes, oneShot.nextLanes);

  // A count under the page size is the page size; a full count ends the list.
  assert.equal((await historySnapshot(repo, "all", { pageSize: 100, count: 20 })).commits.length, 100);
  const exact = await historySnapshot(repo, "all", { pageSize: 100, count: 650 });
  assert.equal(exact.commits.length, 650);
  assert.equal(exact.hasMore, false);

  // A commit added after the first read: a changed refresh rereads the count.
  commit(dir, "newest", { day: 20, files: { "n.txt": "n\n" } });
  const moved = await historySnapshot(repo, "all", { pageSize: 100, known: first.signature, count: 600 });
  assert.equal(moved.unchanged, undefined);
  assert.equal(moved.commits.length, 600);
  assert.equal(moved.commits[0].subject, "newest");
  assert.equal(moved.hasMore, true);
});

test("count is clamped to 2000", async () => {
  const dir = bulkRepo(2100);
  const repo = await resolveRepo(dir);
  const first = await historySnapshot(repo, "all", { pageSize: 100, count: 5000 });
  assert.equal(first.commits.length, 2000);
  assert.equal(first.nextOffset, 2000);
  assert.equal(first.hasMore, true);
  const next = await historyPage(repo, first, first.nextOffset, first.nextLanes);
  assert.equal(next.commits.length, 100);
  assert.equal(new Set([...first.commits, ...next.commits].map((c) => c.hash)).size, 2100);
  assert.equal(next.commits[0].subject, "commit 100", "the newest commit comes first, so offset 2000 is commit 100");
});

test("a longer first read names its first page, with the same lanes as a one-shot layout", async () => {
  const dir = bulkRepo(650);
  const repo = await resolveRepo(dir);
  const small = await historySnapshot(repo, "all", { pageSize: 100 });
  assert.equal(small.firstPage, undefined);
  const long = await historySnapshot(repo, "all", { pageSize: 100, count: 600 });
  assert.equal(long.commits.length, 600);
  assert.deepEqual(long.firstPage, {
    count: 100, width: small.width, nextLanes: small.nextLanes, nextOffset: 100, hasMore: true,
  });
  assert.deepEqual(long.rows.slice(0, 100), small.rows);
  const oneShot = await historySnapshot(repo, "all", { pageSize: 1000 });
  assert.deepEqual(long.rows, oneShot.rows.slice(0, 600));
  // Paging on from the first page's boundary reaches the same commits and rows.
  const page = await historyPage(repo, long, long.firstPage.nextOffset, long.firstPage.nextLanes);
  assert.deepEqual(page.commits.map((c) => c.hash), oneShot.commits.slice(100, 200).map((c) => c.hash));
  assert.deepEqual(page.rows, oneShot.rows.slice(100, 200));
});
