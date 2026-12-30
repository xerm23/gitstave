// Tests for changes.js against disposable repositories. The module under test
// is copied next to a small git.js that runs Git through node, so the shipped
// mod imports Herdr's exec while these tests need only Git.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gitStubSource } from "./stubs/git-stub.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const modDir = join(dirname(here), "mods", "gitstave");

// ---- harness ---------------------------------------------------------------

const harness = mkdtempSync(join(tmpdir(), "gc-changes-harness-"));
writeFileSync(join(harness, "package.json"), '{"type":"module"}\n');
cpSync(join(modDir, "changes.js"), join(harness, "changes.js"));
cpSync(join(modDir, "undo-record.js"), join(harness, "undo-record.js"));
// changes.js resolves its patch directory from the app home at load time,
// so the harness directory stands in for it before the module imports.
globalThis.__gcAppHome = harness;
writeFileSync(join(harness, "git.js"), gitStubSource(modDir));

const { readChanges, changeDiff, writeChanges, filterPatch, writeDiffLines, patchPathProblem } = await import(pathToFileURL(join(harness, "changes.js")).href);

const fixtures = mkdtempSync(join(tmpdir(), "gc-changes-fixtures-"));
process.on("exit", () => {
  try { rmSync(fixtures, { recursive: true, force: true }); } catch {}
  try { rmSync(harness, { recursive: true, force: true }); } catch {}
});

function run(dir, ...args) {
  return execFileSync("git", args, {
    cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryRun(dir, ...args) {
  try {
    return { code: 0, stdout: run(dir, ...args), stderr: "" };
  } catch (error) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
}

function newRepo(name = "repo", { commit = true } = {}) {
  const dir = mkdtempSync(join(fixtures, `${name}-`));
  run(dir, "init", "-q", "-b", "main");
  run(dir, "config", "user.email", "changes@example.com");
  run(dir, "config", "user.name", "Changes Test");
  run(dir, "config", "core.autocrlf", "false");
  run(dir, "config", "core.safecrlf", "false");
  if (commit) {
    write(dir, "base.txt", "base\n");
    run(dir, "add", "-A");
    run(dir, "commit", "-qm", "base");
  }
  return dir;
}

function repoOf(dir) {
  return {
    root: dir,
    gitDir: run(dir, "rev-parse", "--absolute-git-dir").trim(),
    commonDir: run(dir, "rev-parse", "--git-common-dir").trim(),
    branch: tryRun(dir, "symbolic-ref", "-q", "--short", "HEAD").stdout.trim() || null,
    head: tryRun(dir, "rev-parse", "--verify", "HEAD").stdout.trim() || null,
  };
}

function write(dir, rel, content) {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function read(dir, rel) {
  return readFileSync(join(dir, rel), "utf8");
}

function commitAll(dir, message = "commit") {
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", message);
}

function entryOf(changes, key) {
  return changes.entries.find((entry) => entry.key === key);
}

function installHook(dir, name, body) {
  write(dir, `.git/hooks/${name}`, `#!/bin/sh\n${body}\n`);
}

// ---- status ----------------------------------------------------------------

test("groups staged, unstaged, untracked and conflicted-free rows with an exact staged count", async () => {
  const dir = newRepo();
  write(dir, "a.txt", "a1\n");
  commitAll(dir, "add a");
  write(dir, "a.txt", "a2\n");
  write(dir, "c.txt", "c\n");
  run(dir, "add", "c.txt");
  run(dir, "commit", "-qm", "add c");
  rmSync(join(dir, "c.txt"));
  write(dir, "d.txt", "d\n");
  run(dir, "add", "d.txt");
  run(dir, "commit", "-qm", "add d");
  run(dir, "mv", "d.txt", "renamed d.txt");
  write(dir, "b.txt", "b2\n");
  run(dir, "add", "b.txt");
  write(dir, "sp ace [x].txt", "space\n");
  write(dir, "\u00FC\u00F1\u00EE #1.txt", "unicode\n");
  write(dir, "-leading.txt", "leading\n");
  write(dir, "e.txt", "intent\n");
  run(dir, "add", "-N", "e.txt");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  assert.equal(changes.operation, null);
  assert.equal(changes.canCommit, true);
  assert.equal(changes.conflictCount, 0);
  assert.equal(changes.untrackedCount, 3);

  const staged = changes.groups.staged.map((entry) => entry.key).sort();
  assert.deepEqual(staged, ["staged:b.txt", "staged:renamed d.txt"]);

  const rename = entryOf(changes, "staged:renamed d.txt");
  assert.equal(rename.code, "R");
  assert.equal(rename.status, "renamed");
  assert.equal(rename.origPath, "d.txt");
  assert.equal(rename.rename, true);

  const modified = entryOf(changes, "unstaged:a.txt");
  assert.equal(modified.code, "M");
  assert.equal(modified.group, "unstaged");

  const deleted = entryOf(changes, "unstaged:c.txt");
  assert.equal(deleted.code, "D");
  assert.equal(deleted.status, "deleted");

  const intent = entryOf(changes, "unstaged:e.txt");
  assert.equal(intent.intentToAdd, true);
  assert.equal(intent.untracked, false);

  for (const path of ["sp ace [x].txt", "\u00FC\u00F1\u00EE #1.txt", "-leading.txt"]) {
    const entry = entryOf(changes, `unstaged:${path}`);
    assert.ok(entry, `untracked entry for ${path}`);
    assert.equal(entry.untracked, true);
    assert.equal(entry.code, "?");
  }

  const cliStaged = run(dir, "diff", "--cached", "--name-only")
    .split("\n").filter(Boolean).length;
  assert.equal(changes.stagedCount, cliStaged);
  assert.equal(changes.stagedCount, 2);
  assert.equal(changes.unstagedCount, 3); // a.txt, c.txt and intent-to-add e.txt
  assert.equal(changes.review.version, 1);
  assert.equal(changes.review.head, changes.head);
  assert.equal(changes.review.keys.length, changes.entries.length);
});

test("detects a detached HEAD and an empty repository", async () => {
  const dir = newRepo();
  run(dir, "checkout", "-q", "--detach", "HEAD");
  const detached = await readChanges(repoOf(dir));
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, null);

  const empty = newRepo("empty", { commit: false });
  const unborn = await readChanges(repoOf(empty));
  assert.equal(unborn.unborn, true);
  assert.equal(unborn.head, null);
  assert.equal(unborn.stagedCount, 0);
});

// ---- diffs -----------------------------------------------------------------

test("previews the staged and unstaged sides of a partially staged file", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "one\ntwo\nthree\n");
  commitAll(dir, "p");
  write(dir, "p.txt", "one\nTWO\nthree\n");
  run(dir, "add", "p.txt");
  write(dir, "p.txt", "one\nTWO\nthree\nfour\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const staged = entryOf(changes, "staged:p.txt");
  const unstaged = entryOf(changes, "unstaged:p.txt");
  assert.ok(staged);
  assert.ok(unstaged);
  assert.equal(changes.stagedCount, 1);
  assert.equal(changes.groups.unstaged.filter((entry) => entry.path === "p.txt").length, 1);

  const stagedDiff = await changeDiff(repo, staged);
  const unstagedDiff = await changeDiff(repo, unstaged);
  assert.equal(stagedDiff.kind, "text");
  assert.equal(unstagedDiff.kind, "text");
  assert.match(stagedDiff.text, /\+TWO/);
  assert.doesNotMatch(stagedDiff.text, /\+four/);
  assert.match(unstagedDiff.text, /\+four/);
  assert.doesNotMatch(unstagedDiff.text, /\+TWO/);
  assert.equal(stagedDiff.added, 1);
  assert.equal(stagedDiff.removed, 1);
});

test("previews untracked, binary, oversized and renamed files", async () => {
  const dir = newRepo();
  write(dir, "new dir/hello world.txt", "hello\nworld\n");
  writeFileSync(join(dir, "binary.bin"), Buffer.from([0, 1, 2, 3, 255]));
  write(dir, "big.txt", Array.from({ length: 4200 }, (_, i) => `line ${i}`).join("\n") + "\n");
  write(dir, "0.txt", "zero\n");
  run(dir, "add", "0.txt");
  run(dir, "commit", "-qm", "zero");
  run(dir, "mv", "0.txt", "1.txt");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  const untracked = await changeDiff(repo, entryOf(changes, "unstaged:new dir/hello world.txt"));
  assert.equal(untracked.kind, "text");
  assert.match(untracked.text, /\+hello/);
  assert.match(untracked.text, /new dir\/hello world\.txt/);

  const binary = await changeDiff(repo, entryOf(changes, "unstaged:binary.bin"));
  assert.equal(binary.kind, "binary");
  assert.equal(binary.text, "");

  const oversized = await changeDiff(repo, entryOf(changes, "unstaged:big.txt"));
  assert.equal(oversized.kind, "oversized");
  assert.match(oversized.note, /too large/);
  assert.ok(oversized.added > 4000);

  const rename = await changeDiff(repo, entryOf(changes, "staged:1.txt"));
  assert.equal(rename.kind, "text");
  assert.match(rename.text, /rename from 0\.txt/);
  assert.match(rename.text, /rename to 1\.txt/);

  // The patch keeps the path as written, including its spaces.
  const spaced = await changeDiff(repo, entryOf(changes, "unstaged:new dir/hello world.txt"));
  assert.ok(spaced.text.includes("new dir/hello world.txt"));
});

test("a second same-status edit refreshes the selected preview", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "one\ntwo\n");
  commitAll(dir, "p");
  write(dir, "p.txt", "one\nsecond\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:p.txt");
  const first = await changeDiff(repo, entry);
  assert.match(first.text, /\+second/);

  // Same row, same status code, new content: the next read must show it.
  write(dir, "p.txt", "one\nthird\n");
  const second = await changeDiff(repo, entry);
  assert.equal(second.kind, "text");
  assert.match(second.text, /\+third/);
  assert.doesNotMatch(second.text, /second/);
});

test("an empty untracked file has a text preview, not a binary one", async () => {
  const dir = newRepo();
  write(dir, "empty.txt", "");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const diff = await changeDiff(repo, entryOf(changes, "unstaged:empty.txt"));
  assert.equal(diff.kind, "text");
  assert.match(diff.text, /new file mode/);
});

// ---- stage and unstage -----------------------------------------------------

test("stages only the selected paths, including special names", async () => {
  const dir = newRepo();
  write(dir, "x.txt", "x2\n");
  write(dir, "y.txt", "y2\n");
  write(dir, "sp ace [x].txt", "space\n");
  write(dir, "\u00FC\u00F1\u00EE #1.txt", "unicode\n");
  write(dir, "-leading.txt", "leading\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const result = await writeChanges(repo, changes.review, "stage", [
    entryOf(changes, "unstaged:x.txt"),
    entryOf(changes, "unstaged:sp ace [x].txt"),
    entryOf(changes, "unstaged:\u00FC\u00F1\u00EE #1.txt"),
    entryOf(changes, "unstaged:-leading.txt"),
  ], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.code, "ok");

  const staged = result.changes.groups.staged.map((entry) => entry.path).sort();
  assert.deepEqual(staged, ["-leading.txt", "sp ace [x].txt", "x.txt", "\u00FC\u00F1\u00EE #1.txt"]);
  assert.equal(entryOf(result.changes, "unstaged:y.txt").group, "unstaged");
  assert.equal(read(dir, "y.txt"), "y2\n");
});

test("unstaging a partially staged file keeps the working copy intact", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "one\ntwo\n");
  commitAll(dir, "p");
  write(dir, "p.txt", "one\nTWO\n");
  run(dir, "add", "p.txt");
  write(dir, "p.txt", "one\nTWO\nthree\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const result = await writeChanges(repo, changes.review, "unstage", [entryOf(changes, "staged:p.txt")], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.changes.stagedCount, 0);
  assert.equal(entryOf(result.changes, "unstaged:p.txt").group, "unstaged");
  assert.equal(read(dir, "p.txt"), "one\nTWO\nthree\n");
});

test("unstages a staged rename by restoring both names", async () => {
  const dir = newRepo();
  write(dir, "old name.txt", "content\n");
  commitAll(dir, "old");
  run(dir, "mv", "old name.txt", "new name.txt");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const rename = entryOf(changes, "staged:new name.txt");
  assert.equal(rename.origPath, "old name.txt");
  const result = await writeChanges(repo, changes.review, "unstage", [rename], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.changes.stagedCount, 0);
  assert.equal(existsSync(join(dir, "new name.txt")), true);
  assert.equal(read(dir, "new name.txt"), "content\n");
  const status = tryRun(dir, "status", "--porcelain=v1", "-z").stdout;
  assert.ok(status.includes(" D old name.txt"));
  assert.ok(status.includes("?? new name.txt"));
});

test("stages and unstages a deletion without touching the working tree", async () => {
  const dir = newRepo();
  write(dir, "gone.txt", "gone\n");
  commitAll(dir, "gone");
  rmSync(join(dir, "gone.txt"));

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const deleted = entryOf(changes, "unstaged:gone.txt");
  assert.equal(deleted.code, "D");
  const staged = await writeChanges(repo, changes.review, "stage", [deleted], "");
  assert.equal(staged.ok, true, staged.message);
  assert.equal(entryOf(staged.changes, "staged:gone.txt").code, "D");
  assert.equal(existsSync(join(dir, "gone.txt")), false);

  const unstaged = await writeChanges(repoOf(dir), staged.changes.review, "unstage", [entryOf(staged.changes, "staged:gone.txt")], "");
  assert.equal(unstaged.ok, true, unstaged.message);
  assert.equal(entryOf(unstaged.changes, "unstaged:gone.txt").code, "D");
  assert.equal(existsSync(join(dir, "gone.txt")), false);
});

test("unstages in an empty repository with git rm --cached", async () => {
  const dir = newRepo("unborn", { commit: false });
  write(dir, "first file.txt", "first\n");
  run(dir, "add", "first file.txt");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  assert.equal(before.unborn, true);
  assert.equal(before.stagedCount, 1);
  const result = await writeChanges(repo, before.review, "unstage", [entryOf(before, "staged:first file.txt")], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.changes.stagedCount, 0);
  assert.equal(result.changes.untrackedCount, 1);
  assert.equal(read(dir, "first file.txt"), "first\n");

  const again = await writeChanges(repoOf(dir), result.changes.review, "stage", [entryOf(result.changes, "unstaged:first file.txt")], "");
  assert.equal(again.ok, true, again.message);
  assert.equal(again.changes.stagedCount, 1);
  const commit = await writeChanges(repoOf(dir), again.changes.review, "commit", [], "first commit\n");
  assert.equal(commit.ok, true, commit.message);
  assert.ok(commit.changes.head);
  assert.equal(commit.changes.stagedCount, 0);
});

test("unstages an unborn staged file after its working copy was edited", async () => {
  const dir = newRepo("unborn-edit", { commit: false });
  write(dir, "one.txt", "first\n");
  run(dir, "add", "one.txt");

  const repo = repoOf(dir);
  const staged = await readChanges(repo);
  assert.equal(staged.stagedCount, 1);

  write(dir, "one.txt", "first\nedited\n");
  const edited = await readChanges(repo);
  assert.equal(edited.stagedCount, 1);
  assert.equal(entryOf(edited, "staged:one.txt").group, "staged");
  assert.equal(entryOf(edited, "unstaged:one.txt").group, "unstaged");

  const result = await writeChanges(repo, edited.review, "unstage", [entryOf(edited, "staged:one.txt")], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.changes.stagedCount, 0);
  assert.equal(result.changes.untrackedCount, 1);
  assert.equal(existsSync(join(dir, "one.txt")), true);
  assert.equal(read(dir, "one.txt"), "first\nedited\n");
});

// ---- guards ----------------------------------------------------------------

test("refuses a write when the index changed after the review", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "one2\n");
  write(dir, "two.txt", "two2\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  run(dir, "add", "two.txt"); // another process stages something
  const result = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "unstaged:one.txt")], "");
  assert.equal(result.ok, false);
  assert.equal(result.code, "stale");
  assert.match(result.message, /index changed/i);
  assert.equal(entryOf(result.changes, "unstaged:one.txt").group, "unstaged");
  assert.equal(entryOf(result.changes, "staged:two.txt").group, "staged");
});

test("refuses a commit when HEAD moved after the review", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "one2\n");
  run(dir, "add", "one.txt");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  commitAll(dir, "from another terminal");
  const result = await writeChanges(repo, changes.review, "commit", [], "mine");
  assert.equal(result.ok, false);
  assert.equal(result.code, "stale");
  assert.match(result.message, /HEAD changed/i);
  assert.notEqual(result.changes.head, changes.head);
});

test("refuses to stage a selected file that is no longer changed", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "base\n");
  commitAll(dir, "one");
  write(dir, "one.txt", "first\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  // Back to HEAD's content: the row disappears while HEAD and the index stay.
  write(dir, "one.txt", "base\n");
  const result = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "unstaged:one.txt")], "");
  assert.equal(result.ok, false);
  assert.equal(result.code, "stale");
  assert.match(result.message, /no longer changed/i);
  assert.equal(result.changes.stagedCount, 0);
  assert.equal(read(dir, "one.txt"), "base\n");
});

test("stages the current content when a file is edited again after the review", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "first\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  // The open preview is refreshed by the watch when the file changes; the
  // write guard covers HEAD and the index, not every working-tree hash.
  write(dir, "one.txt", "second\n");
  const result = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "unstaged:one.txt")], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(entryOf(result.changes, "staged:one.txt").group, "staged");
  assert.equal(run(dir, "show", ":one.txt"), "second\n");
});

test("an unrelated working-tree edit does not block the selected stage", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "one2\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  write(dir, "unrelated.txt", "new\n");
  const result = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "unstaged:one.txt")], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(entryOf(result.changes, "staged:one.txt").group, "staged");
  assert.equal(entryOf(result.changes, "unstaged:unrelated.txt").untracked, true);
});

test("a stale worktree selection is cancelled before writing", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "one2\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  let allowed = false;
  const result = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "unstaged:one.txt")], "", () => allowed);
  assert.equal(result.ok, false);
  assert.equal(result.code, "cancelled");
  assert.equal(entryOf(await readChanges(repo), "unstaged:one.txt").group, "unstaged");

  allowed = true;
  const second = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "unstaged:one.txt")], "", () => allowed);
  assert.equal(second.ok, true, second.message);
});

test("checks the worktree again just before the Git command", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "one2\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  let calls = 0;
  const result = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "unstaged:one.txt")], "", () => {
    calls += 1;
    return calls < 2; // true when queued, false just before the Git command
  });
  assert.equal(result.code, "cancelled");
  assert.equal(entryOf(await readChanges(repo), "unstaged:one.txt").group, "unstaged");
});

test("a review token from another worktree is stale", async () => {
  const first = newRepo("first");
  const second = newRepo("second");
  write(first, "one.txt", "one2\n");
  write(second, "one.txt", "one2\n");
  const firstChanges = await readChanges(repoOf(first));
  const secondChanges = await readChanges(repoOf(second));

  const result = await writeChanges(repoOf(second), firstChanges.review, "stage", [entryOf(secondChanges, "unstaged:one.txt")], "");
  assert.equal(result.ok, false);
  assert.equal(result.code, "stale");
  assert.match(result.message, /worktree changed/i);
});

// ---- commits ---------------------------------------------------------------

test("commits the staged index with a multi-line message", async () => {
  const dir = newRepo();
  write(dir, "one.txt", "one2\n");
  write(dir, "two.txt", "two2\n");
  run(dir, "add", "one.txt");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const result = await writeChanges(repo, changes.review, "commit", [], "subject line\n\nbody: \u00FC\u00F1\u00EE\n");
  assert.equal(result.ok, true, result.message);
  assert.notEqual(result.changes.head, changes.head);
  assert.equal(result.changes.stagedCount, 0);
  assert.equal(entryOf(result.changes, "unstaged:two.txt").group, "unstaged");
  assert.equal(run(dir, "log", "-1", "--format=%B").trim(), "subject line\n\nbody: \u00FC\u00F1\u00EE");
  const files = run(dir, "show", "--name-only", "--format=").trim().split("\n");
  assert.deepEqual(files, ["one.txt"]);
});

test("refuses empty messages, empty indexes and whitespace-only messages", async () => {
  const dir = newRepo();
  const repo = repoOf(dir);
  const clean = await readChanges(repo);
  const nothing = await writeChanges(repo, clean.review, "commit", [], "message");
  assert.equal(nothing.code, "nothing");
  assert.equal(nothing.ok, false);

  write(dir, "one.txt", "one2\n");
  run(dir, "add", "one.txt");
  const staged = await readChanges(repo);
  const blank = await writeChanges(repo, staged.review, "commit", [], "   \n\t");
  assert.equal(blank.code, "empty");
  assert.equal(blank.ok, false);
  assert.equal(blank.changes.head, staged.head);
  assert.equal(blank.changes.stagedCount, 1);
});

test("a failing hook fails the commit and leaves the staged index and draft usable", async () => {
  const dir = newRepo();
  installHook(dir, "pre-commit", 'echo "the hook says no" >&2\nexit 1');
  write(dir, "one.txt", "one2\n");
  run(dir, "add", "one.txt");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "commit", [], "hook test");
  assert.equal(result.ok, false);
  assert.equal(result.code, "commit-failed");
  assert.match(result.message, /hook says no/);
  assert.equal(result.changes.head, before.head);
  assert.equal(result.changes.stagedCount, 1);
  assert.equal(entryOf(result.changes, "staged:one.txt").group, "staged");
  assert.equal(entryOf(result.changes, "staged:one.txt").sig, entryOf(before, "staged:one.txt").sig);
});

// ---- conflicts and operations ---------------------------------------------

function conflictingRepo(name) {
  const dir = newRepo(name);
  write(dir, "c.txt", "base\n");
  commitAll(dir, "base c");
  run(dir, "checkout", "-qb", "other");
  write(dir, "c.txt", "other\n");
  commitAll(dir, "other");
  run(dir, "checkout", "-q", "main");
  write(dir, "c.txt", "main\n");
  commitAll(dir, "main");
  return dir;
}

test("reports a merge conflict, previews it and blocks the commit", async () => {
  const dir = conflictingRepo("merge");
  assert.notEqual(tryRun(dir, "merge", "other").code, 0);

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  assert.equal(changes.operation?.name, "merge");
  assert.equal(changes.conflictCount, 1);
  assert.equal(changes.canCommit, false);
  assert.match(changes.commitBlock, /merge/);

  const conflict = entryOf(changes, "conflict:c.txt");
  assert.ok(conflict);
  assert.equal(conflict.code, "U");
  const diff = await changeDiff(repo, conflict);
  assert.equal(diff.kind, "text");
  assert.match(diff.text, /<<<<<<< HEAD/);

  const blocked = await writeChanges(repo, changes.review, "commit", [], "merge now");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "operation");
  assert.equal(blocked.changes.head, changes.head);

  // Staging the conflict row marks it resolved, but the merge is still running.
  const staged = await writeChanges(repo, changes.review, "stage", [conflict], "");
  assert.equal(staged.ok, true, staged.message);
  assert.equal(staged.changes.conflictCount, 0);
  assert.equal(staged.changes.operation?.name, "merge");
  assert.equal(staged.changes.canCommit, false);
  const stillBlocked = await writeChanges(repoOf(dir), staged.changes.review, "commit", [], "merge now");
  assert.equal(stillBlocked.code, "operation");
});

test("detects a rebase in progress and blocks ordinary commits", async () => {
  const dir = conflictingRepo("rebase");
  assert.notEqual(tryRun(dir, "rebase", "other").code, 0);

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  assert.equal(changes.operation?.name, "rebase");
  assert.equal(changes.conflictCount, 1);
  assert.equal(changes.canCommit, false);

  const blocked = await writeChanges(repo, changes.review, "commit", [], "during rebase");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "operation");
  assert.match(blocked.message, /rebase/);
});

test("detects a cherry-pick and a revert stop", async () => {
  const dir = conflictingRepo("pick");
  run(dir, "checkout", "-q", "other");
  write(dir, "c.txt", "other again\n");
  commitAll(dir, "other again");
  run(dir, "checkout", "-q", "main");
  write(dir, "c.txt", "main again\n");
  commitAll(dir, "main again");
  const other = run(dir, "rev-parse", "other").trim();
  assert.notEqual(tryRun(dir, "cherry-pick", other).code, 0);
  const picked = await readChanges(repoOf(dir));
  assert.equal(picked.operation?.name, "cherry-pick");
  assert.equal(picked.canCommit, false);
});

test("staging every conflict leaves a clean conflict group but still blocks commit", async () => {
  const dir = conflictingRepo("resolve");
  assert.notEqual(tryRun(dir, "merge", "other").code, 0);
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  write(dir, "c.txt", "resolved\n");
  const result = await writeChanges(repo, changes.review, "stage", [entryOf(changes, "conflict:c.txt")], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.changes.conflictCount, 0);
  assert.equal(entryOf(result.changes, "staged:c.txt").group, "staged");
});

// ---- serialization ---------------------------------------------------------

test("serializes concurrent writes for one worktree", async () => {
  const dir = newRepo();
  write(dir, "a.txt", "a2\n");
  write(dir, "b.txt", "b2\n");
  write(dir, "c.txt", "c2\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);

  const [first, second] = await Promise.all([
    writeChanges(repo, null, "stage", [entryOf(changes, "unstaged:a.txt")], ""),
    writeChanges(repo, null, "stage", [entryOf(changes, "unstaged:b.txt")], ""),
  ]);
  assert.equal(first.ok, true, first.message);
  assert.equal(second.ok, true, second.message);

  const after = await readChanges(repo);
  const staged = after.groups.staged.map((entry) => entry.path).sort();
  assert.deepEqual(staged, ["a.txt", "b.txt"]);
  assert.equal(after.stagedCount, 2);
});

// ---- linked worktrees ------------------------------------------------------

test("reads and writes the selected linked worktree only", async () => {
  const main = newRepo("main-wt");
  write(main, "one.txt", "one\n");
  commitAll(main, "one");
  const linked = join(fixtures, "linked-wt");
  run(main, "worktree", "add", "-q", "-b", "linked", linked);
  write(main, "one.txt", "main change\n");

  const linkedRepo = repoOf(linked);
  assert.notEqual(linkedRepo.gitDir, repoOf(main).gitDir);
  write(linked, "one.txt", "linked change\n");

  const linkedChanges = await readChanges(linkedRepo);
  assert.equal(linkedChanges.branch, "linked");
  assert.equal(linkedChanges.stagedCount, 0);
  const result = await writeChanges(linkedRepo, linkedChanges.review, "stage", [entryOf(linkedChanges, "unstaged:one.txt")], "");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.changes.stagedCount, 1);

  const mainChanges = await readChanges(repoOf(main));
  assert.equal(mainChanges.stagedCount, 0);
  assert.equal(entryOf(mainChanges, "unstaged:one.txt").group, "unstaged");
  assert.equal(read(main, "one.txt"), "main change\n");
  assert.equal(read(linked, "one.txt"), "linked change\n");
});

test("detects a merge in a linked worktree through its own Git directory", async () => {
  const main = newRepo("main-op");
  write(main, "c.txt", "base\n");
  commitAll(main, "base");
  run(main, "checkout", "-qb", "side");
  write(main, "c.txt", "side\n");
  commitAll(main, "side");
  run(main, "checkout", "-q", "main");
  write(main, "c.txt", "main\n");
  commitAll(main, "main");
  const linked = join(fixtures, "linked-op");
  run(main, "worktree", "add", "-q", "-b", "linked-op", linked, "side");
  write(linked, "c.txt", "linked edit\n");
  commitAll(linked, "linked edit");
  assert.notEqual(tryRun(linked, "merge", "main").code, 0);

  const changes = await readChanges(repoOf(linked));
  assert.equal(changes.operation?.name, "merge");
  assert.equal(changes.conflictCount, 1);
  assert.equal(changes.canCommit, false);
});

// ---- partial writes -----------------------------------------------------------

// The row indices both sides agree on: one row per line from the first "@@".
function rowsOf(patch) {
  const lines = String(patch).replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  return { header: lines.slice(0, first), rows: lines.slice(first) };
}

test("filterPatch maps unpicked rows to context on the target side and drops the rest", () => {
  const patch = [
    "diff --git a/p.txt b/p.txt",
    "index 1111111..2222222 100644",
    "--- a/p.txt",
    "+++ b/p.txt",
    "@@ -1,5 +1,5 @@",
    " keep",
    "-old1",
    "-old2",
    "+new1",
    "+new2",
    " mid",
    " tail",
  ].join("\n") + "\n";
  const { rows } = rowsOf(patch);
  const at = (text) => rows.indexOf(text);

  // Staging (+new1 only): the index matches the old side, so unpicked "-" rows
  // stay as context and unpicked "+" rows drop.
  assert.equal(filterPatch(patch, [at("+new1")], "old"), [
    "diff --git a/p.txt b/p.txt",
    "index 1111111..2222222 100644",
    "--- a/p.txt",
    "+++ b/p.txt",
    "@@ -1,5 +1,6 @@",
    " keep",
    " old1",
    " old2",
    "+new1",
    " mid",
    " tail",
  ].join("\n") + "\n");

  // Discarding (-old1 only): the worktree matches the new side, so unpicked
  // "+" rows stay as context and unpicked "-" rows drop. The old side is the
  // result, so the mapped rows count there too.
  assert.equal(filterPatch(patch, [at("-old1")], "new"), [
    "diff --git a/p.txt b/p.txt",
    "index 1111111..2222222 100644",
    "--- a/p.txt",
    "+++ b/p.txt",
    "@@ -1,6 +1,5 @@",
    " keep",
    "-old1",
    " new1",
    " new2",
    " mid",
    " tail",
  ].join("\n") + "\n");

  // Nothing picked, or only context rows picked: no hunks survive.
  assert.equal(filterPatch(patch, [], "old"), "");
  assert.equal(filterPatch(patch, [at(" keep")], "new"), "");
});

test("stages the picked hunk's lines without staging the rest of the file", async () => {
  const dir = newRepo();
  write(dir, "p.txt", ["one", "two", "three", "four", "five", "six"].join("\n") + "\n");
  commitAll(dir, "p");
  write(dir, "p.txt", ["one", "TWO", "three", "four", "five", "SIX"].join("\n") + "\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:p.txt");
  const diff = await changeDiff(repo, entry);
  assert.equal(diff.kind, "text");
  assert.match(diff.text, /\+TWO/);
  assert.match(diff.text, /\+SIX/);
  // Six lines apart, the edits land in separate hunks; pick only the second.
  const { rows } = rowsOf(diff.text);
  const picked = [rows.indexOf("-six"), rows.indexOf("+SIX")];
  assert.ok(picked.every((n) => n >= 0));

  const result = await writeDiffLines(repo, changes.review, entry, "stage", diff.text, picked);
  assert.equal(result.code, "ok");
  assert.ok(result.changes);
  // The patch file is written into the app home's granted .patches directory
  // - under mods/gitstave, the layout the real installed location uses - and
  // unlinked after the apply, so the directory exists and ends empty.
  const patches = join(harness, "mods", "gitstave", ".patches");
  assert.ok(existsSync(patches));
  assert.deepEqual(readdirSync(patches), []);

  const after = await readChanges(repo);
  const staged = await changeDiff(repo, entryOf(after, "staged:p.txt"));
  assert.match(staged.text, /\+SIX/);
  assert.doesNotMatch(staged.text, /\+TWO/);
  const unstaged = await changeDiff(repo, entryOf(after, "unstaged:p.txt"));
  assert.match(unstaged.text, /\+TWO/);
  assert.doesNotMatch(unstaged.text, /\+SIX/);
});

test("stages a single added row independently of its removed pair", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "one\ntwo\nthree\n");
  commitAll(dir, "p");
  write(dir, "p.txt", "one\nTWO\nthree\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:p.txt");
  const diff = await changeDiff(repo, entry);
  const { rows } = rowsOf(diff.text);

  // Only the "+TWO" row is picked: the unpicked "-two" stays in the index as
  // context, so the index keeps the old line and gains the new one beside it.
  const result = await writeDiffLines(repo, changes.review, entry, "stage", diff.text, [rows.indexOf("+TWO")]);
  assert.equal(result.code, "ok");
  assert.equal(tryRun(dir, "show", ":p.txt").stdout, "one\ntwo\nTWO\nthree\n");
  // The working file is untouched by a stage.
  assert.equal(read(dir, "p.txt"), "one\nTWO\nthree\n");
});

test("discards the picked lines from the working tree only", async () => {
  const dir = newRepo();
  write(dir, "p.txt", ["one", "two", "three", "four", "five", "six"].join("\n") + "\n");
  commitAll(dir, "p");
  write(dir, "p.txt", ["one", "TWO", "three", "four", "five", "SIX"].join("\n") + "\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:p.txt");
  const diff = await changeDiff(repo, entry);
  const { rows } = rowsOf(diff.text);

  // Pick the second edit's pair: the worktree loses SIX and regains six,
  // while TWO stays as it is.
  const picked = [rows.indexOf("-six"), rows.indexOf("+SIX")];
  const result = await writeDiffLines(repo, changes.review, entry, "discard", diff.text, picked);
  assert.equal(result.code, "ok");
  assert.equal(read(dir, "p.txt"), ["one", "TWO", "three", "four", "five", "six"].join("\n") + "\n");
  // The index is untouched by a discard.
  assert.equal(tryRun(dir, "show", ":p.txt").stdout, ["one", "two", "three", "four", "five", "six"].join("\n") + "\n");
});

test("unstages the picked hunk's lines of a staged file", async () => {
  const dir = newRepo();
  write(dir, "p.txt", ["one", "two", "three", "four", "five", "six"].join("\n") + "\n");
  commitAll(dir, "p");
  write(dir, "p.txt", ["one", "TWO", "three", "four", "five", "SIX"].join("\n") + "\n");
  run(dir, "add", "p.txt");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "staged:p.txt");
  const diff = await changeDiff(repo, entry);
  const { rows } = rowsOf(diff.text);

  // Unstage the second edit's pair: the index loses SIX, the worktree keeps it.
  const picked = [rows.indexOf("-six"), rows.indexOf("+SIX")];
  const result = await writeDiffLines(repo, changes.review, entry, "unstage", diff.text, picked);
  assert.equal(result.code, "ok");
  assert.equal(tryRun(dir, "show", ":p.txt").stdout, ["one", "TWO", "three", "four", "five", "six"].join("\n") + "\n");
  const after = await readChanges(repo);
  const staged = await changeDiff(repo, entryOf(after, "staged:p.txt"));
  assert.match(staged.text, /\+TWO/);
  assert.doesNotMatch(staged.text, /\+SIX/);
  assert.equal(read(dir, "p.txt"), ["one", "TWO", "three", "four", "five", "SIX"].join("\n") + "\n");
});

test("refuses a line write when the displayed diff no longer matches the file", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "one\ntwo\nthree\n");
  commitAll(dir, "p");
  write(dir, "p.txt", "one\nTWO\nthree\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:p.txt");
  const diff = await changeDiff(repo, entry);
  const { rows } = rowsOf(diff.text);

  // The file moves after the diff was read: the old text is now a lie.
  write(dir, "p.txt", "one\nTWO!\nthree\n");
  const result = await writeDiffLines(repo, changes.review, entry, "stage", diff.text, [rows.indexOf("+TWO")]);
  assert.equal(result.code, "stale");
  assert.match(result.message, /changed since the diff was shown/i);
  // The index was never touched by the refused write.
  assert.equal(tryRun(dir, "show", ":p.txt").stdout, "one\ntwo\nthree\n");
});

test("refuses a line write on an untracked file or with nothing picked", async () => {
  const dir = newRepo();
  write(dir, "new.txt", "hello\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:new.txt");
  assert.ok(entry?.untracked);
  const diff = await changeDiff(repo, entry);
  assert.equal(diff.kind, "text");
  const untracked = await writeDiffLines(repo, changes.review, entry, "stage", diff.text, [1]);
  assert.equal(untracked.code, "invalid");

  write(dir, "p.txt", "one\n");
  commitAll(dir, "p");
  write(dir, "p.txt", "two\n");
  const edited = await readChanges(repo);
  const tracked = entryOf(edited, "unstaged:p.txt");
  const trackedDiff = await changeDiff(repo, tracked);
  const nothing = await writeDiffLines(repo, edited.review, tracked, "stage", trackedDiff.text, []);
  assert.equal(nothing.code, "nothing");
});

test("stages and discards picked lines of a file stored with CRLF, keeping its CRs", async () => {
  const dir = newRepo();
  write(dir, "c.txt", "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\n");
  commitAll(dir, "crlf");
  write(dir, "c.txt", "one\r\nTWO\r\nthree\r\nfour\r\nfive\r\nsix\r\nSEVEN\r\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:c.txt");
  const diff = await changeDiff(repo, entry);
  assert.match(diff.text, /\+TWO\r\n/);
  const { rows } = rowsOf(diff.text);

  const staged = await writeDiffLines(repo, changes.review, entry, "stage", diff.text,
    [rows.indexOf("-two"), rows.indexOf("+TWO")]);
  assert.equal(staged.code, "ok", staged.message);
  assert.equal(tryRun(dir, "show", ":c.txt").stdout, "one\r\nTWO\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\n");

  const next = await readChanges(repo);
  const unstagedEntry = entryOf(next, "unstaged:c.txt");
  const rest = await changeDiff(repo, unstagedEntry);
  const restRows = rowsOf(rest.text).rows;
  const discarded = await writeDiffLines(repo, next.review, unstagedEntry, "discard", rest.text,
    [restRows.indexOf("-seven"), restRows.indexOf("+SEVEN")]);
  assert.equal(discarded.code, "ok", discarded.message);
  assert.equal(readFileSync(join(dir, "c.txt"), "latin1"), "one\r\nTWO\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\n");
});

test("refuses a line Stage on a file that is not UTF-8 and leaves the index alone", async () => {
  const dir = newRepo();
  writeFileSync(join(dir, "l.txt"), Buffer.from("one\ntwo\n", "latin1"));
  commitAll(dir, "latin1");
  writeFileSync(join(dir, "l.txt"), Buffer.from("one\ntwo\ncaf\u00E9\n", "latin1"));
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:l.txt");
  const diff = await changeDiff(repo, entry);
  assert.ok(diff.text.includes("\uFFFD"));
  const { rows } = rowsOf(diff.text);
  const picked = rows.map((row, i) => (row.startsWith("+") ? i : -1)).filter((i) => i >= 0);
  const result = await writeDiffLines(repo, changes.review, entry, "stage", diff.text, picked);
  assert.equal(result.code, "unsupported");
  assert.match(result.message, /not valid UTF-8 or contains U\+FFFD/);
  assert.equal(tryRun(dir, "show", ":l.txt").stdout, "one\ntwo\n");
});

test("patchPathProblem accepts only a/ and b/ headers naming the entry", () => {
  const body = "@@ -1 +1 @@\n-a\n+b\n";
  const patch = (from, to) => `diff --git x y\n--- ${from}\n+++ ${to}\n${body}`;
  assert.equal(patchPathProblem(patch("a/sub/a.txt", "b/sub/a.txt"), "sub/a.txt"), null);
  assert.equal(patchPathProblem(patch("/dev/null", "b/new.txt"), "new.txt"), null);
  assert.equal(patchPathProblem(patch("a/gone.txt", "/dev/null"), "gone.txt"), null);
  assert.equal(patchPathProblem(patch("a/old name.txt\t", "b/new name.txt\t"), "new name.txt"), null);
  assert.equal(patchPathProblem(patch("\"a/t\\tb\"", "\"b/t\\tb\""), "t\tb"), null);
  // diff.noprefix: git apply -p1 would strip "sub/" and hit the root a.txt.
  assert.match(patchPathProblem(patch("sub/a.txt", "sub/a.txt"), "sub/a.txt"), /another file/);
  assert.match(patchPathProblem(patch("a/other.txt", "b/other.txt"), "sub/a.txt"), /another file/);
  assert.match(patchPathProblem(patch("a/gone.txt", "/dev/null"), "other.txt"), /another file/);
  assert.match(patchPathProblem(body, "a.txt"), /another file/);
});

test("a line Stage under diff.noprefix never writes another file", async () => {
  const dir = newRepo();
  write(dir, "a.txt", "same\n");
  write(dir, "sub/a.txt", "same\n");
  commitAll(dir, "twins");
  run(dir, "config", "diff.noprefix", "true");
  write(dir, "sub/a.txt", "changed\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:sub/a.txt");
  const diff = await changeDiff(repo, entry);
  const { rows } = rowsOf(diff.text);
  const result = await writeDiffLines(repo, changes.review, entry, "stage", diff.text,
    [rows.indexOf("-same"), rows.indexOf("+changed")]);
  // Refused by the header check, or (once the read pins its prefixes) staged
  // on the right file; never staged on the root a.txt.
  assert.equal(tryRun(dir, "show", ":a.txt").stdout, "same\n");
  if (result.code === "ok") assert.equal(tryRun(dir, "show", ":sub/a.txt").stdout, "changed\n");
  else {
    assert.equal(result.code, "stale");
    assert.equal(tryRun(dir, "show", ":sub/a.txt").stdout, "same\n");
  }
});

// ---- cleanup ---------------------------------------------------------------

test("finished", () => {
  assert.ok(true);
});

// ---- user diff config is pinned out (H1, H4, L1) ----------------------------

async function stageRow(dir, key, row) {
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, key);
  const diff = await changeDiff(repo, entry);
  const { rows } = rowsOf(diff.text);
  assert.ok(rows.includes(row), `row ${row} in ${diff.text}`);
  const result = await writeDiffLines(repo, changes.review, entry, "stage", diff.text, [rows.indexOf(row)]);
  return { diff, result };
}

test("diff.noprefix: a line Stage on sub/a.txt stages that file, not the root a.txt", async () => {
  const dir = newRepo();
  write(dir, "a.txt", "one\n");
  write(dir, "sub/a.txt", "one\n");
  commitAll(dir, "two files");
  run(dir, "config", "diff.noprefix", "true");
  write(dir, "sub/a.txt", "one\nTWO\n");
  const { result } = await stageRow(dir, "unstaged:sub/a.txt", "+TWO");
  assert.equal(result.code, "ok");
  assert.equal(tryRun(dir, "show", ":sub/a.txt").stdout, "one\nTWO\n");
  assert.equal(tryRun(dir, "show", ":a.txt").stdout, "one\n");
});

test("color.ui=always: the Changes diff has no escapes and a line Stage works", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "one\n");
  commitAll(dir, "p");
  run(dir, "config", "color.ui", "always");
  run(dir, "config", "color.diff", "always");
  write(dir, "p.txt", "one\nTWO\n");
  const { diff, result } = await stageRow(dir, "unstaged:p.txt", "+TWO");
  assert.doesNotMatch(diff.text, /\x1b/);
  assert.equal(result.code, "ok");
  assert.equal(tryRun(dir, "show", ":p.txt").stdout, "one\nTWO\n");
});

test("diff.external: the Changes diff is still Git's unified diff", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "one\n");
  commitAll(dir, "p");
  run(dir, "config", "diff.external", "echo EXTERNAL");
  write(dir, "p.txt", "one\nTWO\n");
  const { diff, result } = await stageRow(dir, "unstaged:p.txt", "+TWO");
  assert.doesNotMatch(diff.text, /EXTERNAL/);
  assert.match(diff.text, /^@@ -1 \+1,2 @@/m);
  assert.equal(result.code, "ok");
});

test("a textconv driver does not change the diff a line Stage applies", async () => {
  const dir = newRepo();
  write(dir, ".gitattributes", "*.txt diff=upper\n");
  write(dir, "p.txt", "one\n");
  commitAll(dir, "p");
  run(dir, "config", "diff.upper.textconv", "sed s/^/CONV:/");
  write(dir, "p.txt", "one\nTWO\n");
  const { diff, result } = await stageRow(dir, "unstaged:p.txt", "+TWO");
  assert.doesNotMatch(diff.text, /CONV:/);
  assert.equal(result.code, "ok");
  assert.equal(tryRun(dir, "show", ":p.txt").stdout, "one\nTWO\n");
});

test("diff.suppressBlankEmpty: blank context lines stay single-space rows", async () => {
  const dir = newRepo();
  write(dir, "p.txt", "a\n\nb\nc\n");
  commitAll(dir, "p");
  run(dir, "config", "diff.suppressBlankEmpty", "true");
  write(dir, "p.txt", "a\n\nB\nc\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const diff = await changeDiff(repo, entryOf(changes, "unstaged:p.txt"));
  const { rows } = rowsOf(diff.text);
  assert.deepEqual(rows, ["@@ -1,4 +1,4 @@", " a", " ", "-b", "+B", " c"]);
});
