// Fixture checks for commitDetails() and commitDiff(): root and merge
// comparisons, renames, literal pathspecs and bounded previews.
// Run: node --import ./test/stubs/hooks.mjs --test test/details.test.js
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitDetails, commitDiff, historySnapshot, resolveRepo } from "../mods/gitstave/history.js";
import { READ, WRITE, gitError } from "../mods/gitstave/git.js";
import { cleanup, commit, detailsRepo, historyRepo, initRepo, temp } from "./helpers.js";

after(cleanup);

let fixture, repo;
before(async () => {
  fixture = detailsRepo();
  repo = await resolveRepo(fixture.dir);
});

test("commitDetails() compares a root commit against the empty tree", async () => {
  const details = await commitDetails(repo, fixture.root);
  assert.equal(details.root, true);
  assert.equal(details.merge, false);
  assert.equal(details.parent, null);
  assert.deepEqual(details.parents, []);
  assert.equal(details.subject, "root");
  assert.equal(details.message, "root");
  assert.equal(details.author, "Fixture Author");
  assert.equal(details.email, "fixture@example.com");
  assert.equal(details.stats.files, details.totalFiles);
  assert.equal(details.totalFiles, 6);
  assert.equal(details.filesOffset, 0);
  assert.equal(details.filesTruncated, false);
  assert.equal(details.nextFilesOffset, null);
  assert.ok(details.files.every((file) => file.status === "A"));
  const paths = details.files.map((file) => file.path);
  assert.ok(paths.includes("[draft] notes.txt"));
  assert.ok(paths.includes("old name.txt"));
  assert.ok(paths.includes("logo.png"));
});

test("commitDetails() reports binary files, deletions and unusual paths", async () => {
  const details = await commitDetails(repo, fixture.second);
  const byPath = new Map(details.files.map((file) => [file.path, file]));
  assert.equal(byPath.get("keep.txt").status, "M");
  assert.equal(byPath.get("logo.png").binary, true);
  assert.equal(byPath.get("dir/na me \u00FC.txt").status, "A");
  assert.equal(byPath.get("[draft] notes.txt").status, "M");
  assert.equal(details.stats.binary, 1);

  const third = await commitDetails(repo, fixture.third);
  const renamed = third.files.find((file) => file.status === "R");
  assert.ok(renamed, "the rename is detected");
  assert.equal(renamed.path, "renamed name.txt");
  assert.equal(renamed.oldPath, "old name.txt");
  assert.equal(renamed.binary, false);
  assert.ok(renamed.add > 0);
  assert.ok(renamed.del > 0);
  assert.equal(third.files.find((file) => file.path === "gone.txt").status, "D");
});

test("commitDetails() pages the file list instead of hiding files after 500", async () => {
  const first = await commitDetails(repo, fixture.root, null, { fileOffset: 0, fileLimit: 2 });
  assert.equal(first.files.length, 2);
  assert.equal(first.totalFiles, 6);
  assert.equal(first.filesOffset, 0);
  assert.equal(first.filesLimit, 2);
  assert.equal(first.filesTruncated, true);
  assert.equal(first.nextFilesOffset, 2);

  const seen = [...first.files.map((file) => file.path)];
  let page = first;
  while (page.nextFilesOffset != null) {
    page = await commitDetails(repo, fixture.root, null, { fileOffset: page.nextFilesOffset, fileLimit: 2 });
    seen.push(...page.files.map((file) => file.path));
  }
  assert.equal(page.filesTruncated, false);
  assert.equal(new Set(seen).size, 6);
  assert.equal(seen.length, 6);

  const clamped = await commitDetails(repo, fixture.root, null, { fileOffset: 99, fileLimit: 99999 });
  assert.deepEqual(clamped.files, []);
  assert.equal(clamped.nextFilesOffset, null);
});

test("commitDetails() compares a merge against the selected parent", async () => {
  const fixture = historyRepo();
  const repo = await resolveRepo(fixture.dir);
  const first = await commitDetails(repo, fixture.merge);
  assert.equal(first.merge, true);
  assert.equal(first.parent, first.parents[0].sha);
  assert.equal(first.parents[0].compared, true);
  assert.equal(first.parents[1].compared, false);
  const firstPaths = first.files.map((file) => file.path);
  assert.ok(firstPaths.includes("feat.txt"), "against the main side the merge adds the feature file");
  assert.ok(!firstPaths.includes("main.txt"));

  const second = await commitDetails(repo, fixture.merge, first.parents[1].sha);
  assert.equal(second.parent, first.parents[1].sha);
  assert.equal(second.parents[1].compared, true);
  const secondPaths = second.files.map((file) => file.path);
  assert.ok(secondPaths.includes("main.txt"), "against the feature side the merge adds the main file");
  assert.ok(secondPaths.includes("a.txt"));

  await assert.rejects(() => commitDetails(repo, fixture.merge, fixture.root), /has no parent/);
  await assert.rejects(() => commitDetails(repo, "not-a-sha"), /Invalid commit identity/);
});

test("commitDiff() shows root, deletion and merge-parent diffs", async () => {
  const root = await commitDiff(repo, fixture.root, null, "keep.txt");
  assert.equal(root.parent, null);
  assert.deepEqual(root.rows.filter((row) => row.kind === "+").map((row) => row.text), ["one"]);
  assert.equal(root.add, 1);
  assert.equal(root.del, 0);
  assert.equal(root.reason, null);

  const third = await commitDetails(repo, fixture.third);
  const gone = third.files.find((file) => file.path === "gone.txt");
  const deletion = await commitDiff(repo, fixture.third, null, gone);
  assert.equal(deletion.status, "D");
  assert.deepEqual(deletion.rows.filter((row) => row.kind === "-").map((row) => row.text), ["bye"]);
  assert.equal(deletion.size, 4);

  const mergeFixture = historyRepo();
  const mergeRepo = await resolveRepo(mergeFixture.dir);
  const mergeDetails = await commitDetails(mergeRepo, mergeFixture.merge);
  const feat = mergeDetails.files.find((file) => file.path === "feat.txt");
  const mergeDiff = await commitDiff(mergeRepo, mergeFixture.merge, mergeDetails.parent, feat);
  assert.deepEqual(mergeDiff.rows.filter((row) => row.kind === "+").map((row) => row.text), ["feat2"]);
});

test("commitDiff() treats brackets as literal paths and keeps rename sides", async () => {
  const bracketed = await commitDiff(repo, fixture.second, null, "[draft] notes.txt");
  assert.equal(bracketed.binary, false);
  assert.deepEqual(bracketed.rows.filter((row) => row.kind === "-").map((row) => row.text), ["draft one"]);
  assert.deepEqual(bracketed.rows.filter((row) => row.kind === "+").map((row) => row.text), ["draft two"]);
  assert.equal(bracketed.size, 10);

  const details = await commitDetails(repo, fixture.third);
  const renamed = details.files.find((file) => file.status === "R");
  const diff = await commitDiff(repo, fixture.third, null, renamed);
  assert.equal(diff.status, "R");
  assert.equal(diff.path, "renamed name.txt");
  assert.equal(diff.oldPath, "old name.txt");
  assert.equal(diff.binary, false);
  assert.equal(diff.reason, null);
  assert.deepEqual(diff.rows.filter((row) => row.kind === "-").map((row) => row.text), ["line two"]);
  assert.deepEqual(diff.rows.filter((row) => row.kind === "+").map((row) => row.text), ["line TWO"]);
  assert.equal(diff.size, 29);

  // A bare string names the new side only; git still returns a patch.
  const byName = await commitDiff(repo, fixture.third, null, "renamed name.txt");
  assert.ok(byName.rows.length > 0 || byName.reason === "empty");
});

test("commitDiff() bounds binary and oversized previews", async () => {

  const details = await commitDetails(repo, fixture.second);
  const logo = details.files.find((file) => file.path === "logo.png");
  const binary = await commitDiff(repo, fixture.second, null, logo);
  assert.equal(binary.binary, true);
  assert.equal(binary.reason, "binary");
  assert.deepEqual(binary.rows, []);
  assert.match(binary.note, /Binary file/);
  assert.equal(binary.size, 3);
  assert.equal(binary.preview.kind, "binary");

  const big = await commitDiff(repo, fixture.fourth, null, "big.txt");
  assert.equal(big.oversized, true);
  assert.equal(big.reason, "oversized");
  assert.deepEqual(big.rows, []);
  assert.ok(big.preview.lines > 4000);

  const huge = await commitDiff(repo, fixture.sixth, null, "huge.txt");
  assert.equal(huge.oversized, true, "a 3 MiB single line is refused before its patch is read");
  assert.deepEqual(huge.rows, []);
  assert.match(huge.note, /Large file/);
  assert.ok(huge.preview.largest > 2 * 1024 * 1024);

  const long = await commitDiff(repo, fixture.fifth, null, "long.txt");
  assert.equal(long.binary, false);
  assert.equal(long.oversized, false);
  assert.equal(long.truncated, true);
  assert.equal(long.reason, "truncated");
  assert.ok(long.rows.length > 0);
  assert.ok(long.rows.length <= 4000);
  assert.equal(long.lines, long.rows.length);
  assert.match(long.note, /truncated/);

  const missing = await commitDiff(repo, fixture.second, null, "no-such-file.txt");
  assert.equal(missing.reason, "empty");
  assert.deepEqual(missing.rows, []);
  assert.match(missing.note, /did not change/);
});

// log.showSignature=true prints verification text ahead of the records; READ
// turns it off for every read (H5). The commits are SSH-signed; without
// ssh-keygen the test is skipped, since unsigned commits print no signature.
test("History and commit details read signed commits under log.showSignature=true", async (t) => {
  const dir = initRepo(temp("gitstave-sig-"));
  const config = (key, value) => execFileSync("git", ["config", key, value], { cwd: dir, stdio: "pipe" });
  let signed = false;
  try {
    const key = join(temp("gitstave-sig-key-"), "signing");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { stdio: "pipe" });
    const signers = key + ".allowed";
    writeFileSync(signers, `fixture@example.com ${readFileSync(key + ".pub", "utf8")}`);
    config("gpg.format", "ssh");
    config("user.signingkey", key);
    config("gpg.ssh.allowedSignersFile", signers);
    config("commit.gpgsign", "true");
    signed = true;
  } catch {}
  if (!signed) return t.skip("no ssh-keygen: unsigned commits would pass without the fix");
  config("log.showSignature", "true");
  commit(dir, "first", { day: 1, files: { "a.txt": "a\n" } });
  const tip = commit(dir, "signed", { day: 2, files: { "a.txt": "b\n" } });
  const raw = execFileSync("git", ["log", "-1", "--format=%H"], { cwd: dir, encoding: "utf8" });
  assert.notEqual(raw.trim(), tip, "the setting really prints extra text");
  const sigRepo = await resolveRepo(dir);
  const snapshot = await historySnapshot(sigRepo, "current");
  assert.equal(snapshot.commits[0].hash, tip);
  const details = await commitDetails(sigRepo, tip);
  assert.equal(details.subject, "signed");
});

test("READ turns off showSignature and WRITE keeps fsmonitor", () => {
  assert.match(READ.join(" "), /-c log\.showSignature=false/);
  assert.match(READ.join(" "), /core\.fsmonitor=false/);
  assert.doesNotMatch(WRITE.join(" "), /fsmonitor/, "an index write keeps the fsmonitor extension");
  for (const flags of [READ, WRITE]) assert.match(flags.join(" "), /-c i18n\.logOutputEncoding=UTF-8/);
});

test("gitError() keeps the first error line ahead of a long tail", () => {
  const stderr = ["error: The following untracked working tree files would be overwritten by checkout:",
    ...Array.from({ length: 8 }, (_, i) => `\tu${i}.txt`),
    "hint: a hint", "Please move or remove them before you switch branches.", "Aborting"].join("\n");
  const lines = gitError({ code: 1, stderr }).split("\n");
  assert.equal(lines[0], "error: The following untracked working tree files would be overwritten by checkout:");
  assert.equal(lines.at(-1), "Aborting");
  assert.equal(lines.length, 6);
  assert.ok(!lines.some((line) => line.startsWith("hint:")));
  assert.equal(gitError({ code: 128, stderr: "fatal: bad revision\nmore\n" }), "fatal: bad revision\nmore",
    "no duplicate when the tail holds it");
  assert.equal(gitError({ code: 2, stderr: "" }, "x"), "x (exit 2)");
});
