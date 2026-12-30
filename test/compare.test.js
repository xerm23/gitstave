// Fixture checks for the two-commit comparison reads: compareDetails(),
// compareDiff(), commitAncestor(), rebaseTarget() and rebaseRange(). The pairs cover a
// parent, an ancestor further back, and commits on divergent branches.
// Run: node --import ./test/stubs/hooks.mjs --test test/compare.test.js
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  commitDetails, commitDiff, compareDetails, compareDiff, commitAncestor, rebaseRange, rebaseTarget, resolveRepo,
} from "../mods/gitstave/history.js";
import { cleanup, commit, detailsRepo, historyRepo, initRepo, sh, temp } from "./helpers.js";

after(cleanup);

let history, details, historyRepo_, detailsRepo_;
before(async () => {
  history = historyRepo();
  historyRepo_ = await resolveRepo(history.dir);
  details = detailsRepo();
  detailsRepo_ = await resolveRepo(details.dir);
});

test("compareDetails() matches commitDetails() for a parent comparison", async () => {
  const viaParent = await commitDetails(historyRepo_, history.feat2);
  const viaCompare = await compareDetails(historyRepo_, history.feat1, history.feat2);
  assert.deepEqual(viaCompare.files.map((f) => [f.path, f.status, f.add, f.del]),
    viaParent.files.map((f) => [f.path, f.status, f.add, f.del]));
  assert.deepEqual(viaCompare.stats, viaParent.stats);
  assert.equal(viaCompare.from, history.feat1);
  assert.equal(viaCompare.to, history.feat2);
});

test("compareDetails() compares an ancestor several commits back", async () => {
  const compare = await compareDetails(historyRepo_, history.root, history.merge);
  const paths = compare.files.map((f) => f.path).sort();
  // Everything main and feature added after the root is in one range.
  assert.deepEqual(paths, ["a.txt", "feat.txt", "main.txt"]);
  const main = compare.files.find((f) => f.path === "main.txt");
  assert.equal(main.status, "A");
  assert.ok(main.add >= 1);
});

test("compareDetails() supports commits on divergent branches", async () => {
  // feat2 and the merge share only the root; neither contains the other.
  const forward = await compareDetails(historyRepo_, history.feat2, history.orphan);
  assert.deepEqual(forward.files.map((f) => f.path).sort(), ["feat.txt", "orphan.txt"]);
  assert.equal(forward.files.find((f) => f.path === "orphan.txt").status, "A");
  assert.equal(forward.files.find((f) => f.path === "feat.txt").status, "D");
  // The same pair reversed flips the sides.
  const backward = await compareDetails(historyRepo_, history.orphan, history.feat2);
  assert.equal(backward.files.find((f) => f.path === "orphan.txt").status, "D");
  assert.equal(backward.files.find((f) => f.path === "feat.txt").status, "A");
  assert.deepEqual(backward.stats, forward.stats);
});

test("compareDetails() reports renames with both paths, like the drawer", async () => {
  const compare = await compareDetails(detailsRepo_, details.root, details.third);
  const renamed = compare.files.find((f) => f.status === "R");
  assert.ok(renamed, "the rename is detected between arbitrary snapshots");
  assert.equal(renamed.path, "renamed name.txt");
  assert.equal(renamed.oldPath, "old name.txt");
  assert.equal(compare.files.find((f) => f.path === "gone.txt").status, "D");
});

test("compareDetails() pages the file list like commitDetails()", async () => {
  const full = await compareDetails(detailsRepo_, details.root, details.second);
  assert.equal(full.totalFiles, 4);
  const page = await compareDetails(detailsRepo_, details.root, details.second, { fileOffset: 1, fileLimit: 2 });
  assert.equal(page.files.length, 2);
  assert.equal(page.filesOffset, 1);
  assert.equal(page.filesTruncated, true);
  assert.equal(page.nextFilesOffset, 3);
  assert.equal(page.stats.files, 4, "stats cover every file, not the slice");
});

test("compareDetails() refuses invalid or missing commits", async () => {
  await assert.rejects(() => compareDetails(historyRepo_, "not-a-commit", history.root), /Invalid commit identity/);
  await assert.rejects(() => compareDetails(historyRepo_, history.root, "1".repeat(40)), /not available/);
  await assert.rejects(() => compareDetails(null, history.root, history.merge), /resolved repository/);
});

test("compareDetails() between a commit and itself reports no files", async () => {
  const compare = await compareDetails(historyRepo_, history.merge, history.merge);
  assert.deepEqual(compare.files, []);
  assert.equal(compare.stats.files, 0);
});

test("compareDiff() renders a file between divergent commits", async () => {
  const diff = await compareDiff(historyRepo_, history.feat2, history.orphan, "orphan.txt");
  assert.equal(diff.reason, null);
  assert.equal(diff.binary, false);
  const added = diff.rows.filter((r) => r.kind === "+").map((r) => r.text);
  assert.deepEqual(added, ["orphan"]);
  // Reversed, the same file reads as a deletion.
  const back = await compareDiff(historyRepo_, history.orphan, history.feat2, "orphan.txt");
  assert.deepEqual(back.rows.filter((r) => r.kind === "-").map((r) => r.text), ["orphan"]);
});

test("compareDiff() sends both rename sides between arbitrary snapshots", async () => {
  const entry = { path: "renamed name.txt", oldPath: "old name.txt", status: "R" };
  const diff = await compareDiff(detailsRepo_, details.root, details.third, entry);
  assert.equal(diff.path, "renamed name.txt");
  assert.equal(diff.oldPath, "old name.txt");
  assert.equal(diff.reason, null);
  const texts = diff.rows.map((r) => r.text);
  assert.ok(texts.includes("line TWO"), "the rename's changed line is in the patch");
});

test("compareDiff() keeps binary and unchanged-file notes", async () => {
  const binary = await compareDiff(detailsRepo_, details.root, details.second, "logo.png");
  assert.equal(binary.binary, true);
  assert.equal(binary.rows.length, 0);
  assert.match(binary.note, /Binary file/);

  const missing = await compareDiff(detailsRepo_, details.root, details.sixth, "nope.txt");
  assert.equal(missing.reason, "empty");
  assert.match(missing.note, /did not change/);

  const binaryBack = await compareDiff(detailsRepo_, details.second, details.root, "logo.png");
  assert.equal(binaryBack.binary, true);
});

test("compareDiff() refuses invalid or missing commits", async () => {
  await assert.rejects(() => compareDiff(historyRepo_, "zz", history.orphan, "orphan.txt"), /Invalid commit identity/);
  await assert.rejects(() => compareDiff(historyRepo_, history.root, "1".repeat(40), "orphan.txt"), /not available/);
});

test("compareDiff() bounds an oversized range like the drawer's diff", async () => {
  const big = await compareDiff(detailsRepo_, details.fourth, details.root, "big.txt");
  assert.equal(big.oversized, true);
  assert.equal(big.reason, "oversized");
  assert.deepEqual(big.rows, []);
  assert.match(big.note, /preview limited/);
});

test("commitAncestor() answers ancestry in both directions", async () => {
  assert.equal(await commitAncestor(historyRepo_, history.root, history.merge), true);
  assert.equal(await commitAncestor(historyRepo_, history.orphan, history.merge), false);
  assert.equal(await commitAncestor(historyRepo_, history.merge, history.root), false);
  assert.equal(await commitAncestor(historyRepo_, history.orphan, history.feat2), false);
  assert.equal(await commitAncestor(historyRepo_, "not-a-commit", history.merge), false);
});

test("rebaseRange() lists the commits a rebase would replay, oldest first", async () => {
  const { sh } = await import("./helpers.js");
  const mainThree = sh(history.dir, ["rev-parse", "main~1"]).trim();
  const range = await rebaseRange(historyRepo_, history.feat1, history.merge);
  // main's second and third commits, feature's second, then the merge itself,
  // oldest first in date order.
  assert.deepEqual(range.map((c) => c.hash), [history.main2, history.feat2, mainThree, history.merge]);
  assert.equal(range[0].merge, false);
  assert.equal(range[3].merge, true, "the merge commit carries its topology");
  assert.equal(range[1].subject, "feature two");
  assert.equal(range[3].subject, "merge feature");

  const empty = await rebaseRange(historyRepo_, history.merge, history.feat1);
  assert.deepEqual(empty, []);
});

test("rebaseTarget() tells an ancestor from a diverged commit and refuses the rest", async () => {
  assert.equal(await rebaseTarget(historyRepo_, history.feat1, history.merge), "ancestor");
  assert.equal(await rebaseTarget(historyRepo_, history.root, history.merge), "ancestor");
  // orphan and the merge share only the root: the merge's commits move onto orphan.
  assert.equal(await rebaseTarget(historyRepo_, history.orphan, history.merge), "onto");
  assert.equal(await rebaseTarget(historyRepo_, history.merge, history.orphan), "onto");
  // A descendant of the tip, the tip itself and an invalid id have nothing to replay.
  assert.equal(await rebaseTarget(historyRepo_, history.merge, history.feat1), null);
  assert.equal(await rebaseTarget(historyRepo_, history.merge, history.merge), null);
  assert.equal(await rebaseTarget(historyRepo_, "not-a-commit", history.merge), null);
  // A parentless commit shares no history with anything.
  const lone = sh(history.dir, ["commit-tree", `${history.root}^{tree}`, "-m", "lone root"]).trim();
  assert.equal(await rebaseTarget(historyRepo_, lone, history.merge), null);
  await assert.rejects(() => rebaseTarget(null, history.root, history.merge), /resolved repository/);
});

test("rebaseRange() onto a diverged commit lists the tip's own commits, minus those already applied", async () => {
  const dir = initRepo(temp("gitstave-rebase-onto-"));
  const base = commit(dir, "base", { day: 1, files: { "a.txt": "a\n" } });
  sh(dir, ["checkout", "-q", "-b", "topic"]);
  const picked = commit(dir, "fix shared", { day: 2, files: { "fix.txt": "fix\n" } });
  const own = commit(dir, "topic work", { day: 3, files: { "topic.txt": "topic\n" } });
  sh(dir, ["checkout", "-q", "main"]);
  commit(dir, "main work", { day: 4, files: { "main.txt": "main\n" } });
  sh(dir, ["cherry-pick", picked], { GIT_COMMITTER_DATE: "2024-01-05T12:00:00Z" });
  const onto = sh(dir, ["rev-parse", "HEAD"]).trim();
  const repo = await resolveRepo(dir);
  assert.equal(await rebaseTarget(repo, onto, own), "onto");
  assert.equal(await rebaseTarget(repo, base, own), "ancestor");
  // "fix shared" is already on main, so Git drops it: only "topic work" replays.
  assert.deepEqual((await rebaseRange(repo, onto, own)).map((c) => c.subject), ["topic work"]);
});
