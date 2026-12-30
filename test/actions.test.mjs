// Tests for the Changes file actions against disposable repositories:
// discard (index restore, untracked deletion, the content recheck), ignore
// (escaping, dedup, line endings, nested overrides), the amend write, and
// the working-copy fingerprints a discard confirmation captures. The module
// under test is copied next to a small git.js, like changes.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gitStubSource } from "./stubs/git-stub.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const modDir = join(dirname(here), "mods", "gitstave");

// ---- harness ---------------------------------------------------------------

const harness = mkdtempSync(join(tmpdir(), "gc-actions-harness-"));
writeFileSync(join(harness, "package.json"), '{"type":"module"}\n');
cpSync(join(modDir, "changes.js"), join(harness, "changes.js"));
cpSync(join(modDir, "undo-record.js"), join(harness, "undo-record.js"));
globalThis.__gcAppHome = harness;
writeFileSync(join(harness, "git.js"), gitStubSource(modDir));

const { readChanges, writeChanges, worktreeState, headCommitMessage, recentCommitMessages, ignoreRule, validPath } =
  await import(pathToFileURL(join(harness, "changes.js")).href);
const { undoRecord } = await import(pathToFileURL(join(harness, "undo-record.js")).href);

const fixtures = mkdtempSync(join(tmpdir(), "gc-actions-fixtures-"));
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

function newRepo(name = "repo") {
  const dir = mkdtempSync(join(fixtures, `${name}-`));
  run(dir, "init", "-q", "-b", "main");
  run(dir, "config", "user.email", "actions@example.com");
  run(dir, "config", "user.name", "Actions Test");
  run(dir, "config", "core.autocrlf", "false");
  write(dir, "base.txt", "base\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  return dir;
}

function repoOf(dir) {
  return {
    root: dir,
    gitDir: run(dir, "rev-parse", "--absolute-git-dir").trim(),
    commonDir: run(dir, "rev-parse", "--git-common-dir").trim(),
    branch: "main",
    head: tryRun(dir, "rev-parse", "HEAD").code === 0 ? tryRun(dir, "rev-parse", "HEAD").stdout.trim() : null,
  };
}

function write(dir, rel, content) {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function entryOf(changes, key) {
  return changes.entries.find((entry) => entry.key === key);
}

// ---- ignore rules ----------------------------------------------------------

test("ignoreRule anchors and escapes a literal path", () => {
  assert.equal(ignoreRule("a/b.txt"), "/a/b.txt");
  assert.equal(ignoreRule("weird *name? [v1] tag#!.txt"), "/weird \\*name\\? \\[v1\\] tag#!.txt");
  assert.equal(ignoreRule("#leading.txt"), "/\\#leading.txt");
  assert.equal(ignoreRule("dir/#leading.txt"), "/dir/\\#leading.txt");
  assert.equal(ignoreRule("!bang.txt"), "/\\!bang.txt");
  assert.equal(ignoreRule("trailing .txt "), "/trailing .txt\\ ");
  assert.equal(ignoreRule("inner space.txt"), "/inner space.txt");
  assert.equal(ignoreRule("back\\slash.txt"), "/back\\\\slash.txt");
  assert.equal(ignoreRule("line\nbreak.txt"), null);
  assert.equal(ignoreRule(""), null);
});

// ---- discard ---------------------------------------------------------------

test("discard restores a tracked unstaged file from the index and keeps the staged side", async () => {
  const dir = newRepo("discard-tracked");
  write(dir, "a.txt", "one\n");
  run(dir, "add", "a.txt");
  run(dir, "commit", "-qm", "add a");
  // A staged edit and a further unstaged edit on the same file.
  write(dir, "a.txt", "one\nstaged\n");
  run(dir, "add", "a.txt");
  write(dir, "a.txt", "one\nstaged\nunstaged\n");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const row = entryOf(before, "unstaged:a.txt");
  const expected = await worktreeState(repo, [row.path]);

  const result = await writeChanges(repo, before.review, "discard", [row], "", null, { expected });
  assert.equal(result.ok, true);
  assert.match(result.message, /restored 1 tracked file/);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "one\nstaged\n");
  // The staged side is untouched.
  assert.equal(tryRun(dir, "diff", "--cached", "--name-only").stdout.trim(), "a.txt");
  assert.equal(entryOf(result.changes, "staged:a.txt").path, "a.txt");
  assert.equal(entryOf(result.changes, "unstaged:a.txt"), undefined);
});

test("row Discard refuses a tracked deletion whose parent became an ignored file", async () => {
  const dir = newRepo("discard-parent");
  write(dir, "a/b.txt", "tracked\n");
  write(dir, ".gitignore", "/a\n");
  run(dir, "add", "--force", "--", ".gitignore", "a/b.txt");
  run(dir, "commit", "-qm", "nested");
  const repo = repoOf(dir);
  rmSync(join(dir, "a"), { recursive: true });
  const expected = await worktreeState(repo, ["a/b.txt"]);
  write(dir, "a", "ignored local work\n");
  const before = await readChanges(repo);
  const row = entryOf(before, "unstaged:a/b.txt");
  const refused = await writeChanges(repo, before.review, "discard", [row], "", null, { expected });
  assert.equal(refused.code, "stale", refused.message);
  assert.match(refused.message, /parent/);
  assert.equal(readFileSync(join(dir, "a"), "utf8"), "ignored local work\n");
});

test("discard deletes an untracked file by name and revives an unstaged deletion", async () => {
  const dir = newRepo("discard-untracked");
  write(dir, "gone.txt", "gone\n");
  run(dir, "add", "gone.txt");
  run(dir, "commit", "-qm", "add gone");
  write(dir, "new.txt", "never committed\n");
  rmSync(join(dir, "gone.txt"));

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const untracked = entryOf(before, "unstaged:new.txt");
  const deleted = entryOf(before, "unstaged:gone.txt");
  const expected = await worktreeState(repo, [untracked.path, deleted.path]);
  assert.equal(expected["new.txt"].length, 40);
  assert.equal(expected["gone.txt"], null);

  const result = await writeChanges(repo, before.review, "discard", [untracked, deleted], "", null, { expected });
  assert.equal(result.ok, true);
  assert.match(result.message, /deleted 1 untracked file/);
  assert.equal(existsSync(join(dir, "new.txt")), false);
  assert.equal(readFileSync(join(dir, "gone.txt"), "utf8"), "gone\n");
  assert.equal(result.changes.entries.length, 0);
});

test("discard refuses when the working copy changed since the confirmation, even with the same status letter", async () => {
  const dir = newRepo("discard-recheck");
  write(dir, "a.txt", "one\n");
  run(dir, "add", "a.txt");
  run(dir, "commit", "-qm", "add a");
  write(dir, "a.txt", "two\n");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const row = entryOf(before, "unstaged:a.txt");
  // The confirmation captures this digest; the file then changes in a way
  // that keeps its `M` status letter.
  const expected = await worktreeState(repo, [row.path]);
  write(dir, "a.txt", "three\n");
  const after = await readChanges(repo);
  assert.equal(entryOf(after, "unstaged:a.txt").code, "M");

  const result = await writeChanges(repo, before.review, "discard", [row], "", null, { expected });
  assert.equal(result.ok, false);
  assert.equal(result.code, "stale");
  assert.match(result.message, /a\.txt changed since the discard was confirmed/);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "three\n");
});

test("discard refuses a batch holding staged, conflict or submodule rows", async () => {
  const dir = newRepo("discard-mixed");
  write(dir, "a.txt", "one\n");
  run(dir, "add", "a.txt");
  run(dir, "commit", "-qm", "add a");
  write(dir, "b.txt", "b\n");
  run(dir, "add", "b.txt");
  write(dir, "a.txt", "two\n");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "discard",
    [entryOf(before, "unstaged:a.txt"), entryOf(before, "staged:b.txt")], "", null);
  assert.equal(result.ok, false);
  assert.equal(result.code, "invalid");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "two\n");
});

// ---- ignore ---------------------------------------------------------------

test("ignore appends an escaped literal rule that takes effect and leaves the file reviewable", async () => {
  const dir = newRepo("ignore-basic");
  // Brackets, a hash and a space: every character Git's ignore patterns
  // give a meaning to, on a name every platform can hold.
  write(dir, "build note [v1] #tag.txt", "note\n");
  write(dir, ".gitignore", "# fixtures\n");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const note = before.entries.find((entry) => entry.path === "build note [v1] #tag.txt");
  assert.equal(note.untracked, true);

  const result = await writeChanges(repo, before.review, "ignore", [note], "", null);
  assert.equal(result.ok, true);
  assert.match(result.message, /added 1 rule/);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "# fixtures\n/build note \\[v1\\] #tag.txt\n");
  // The rule takes effect: the file disappears from status.
  const after = await readChanges(repo);
  assert.equal(after.entries.find((entry) => entry.path === "build note [v1] #tag.txt"), undefined);
  // The ignore file itself stays reviewable and stageable.
  assert.equal(after.entries.some((entry) => entry.path === ".gitignore"), true);
});

test("ignore keeps its lock in the Git directory, refuses a fresh one and clears a stale one", async () => {
  const dir = newRepo("ignore-lock");
  write(dir, "junk.log", "junk\n");
  const repo = repoOf(dir);
  const lock = join(repo.gitDir, "gitstave-ignore.lock");

  // A lock another write just took: Ignore refuses and leaves it alone.
  writeFileSync(lock, "");
  let before = await readChanges(repo);
  assert.equal(before.entries.some((entry) => entry.path.includes("gitstave")), false, "the lock is not a Changes row");
  const busy = await writeChanges(repo, before.review, "ignore", [entryOf(before, "unstaged:junk.log")], "", null);
  assert.equal(busy.ok, false);
  assert.equal(busy.code, "git-error");
  assert.equal(existsSync(join(dir, ".gitignore")), false);
  assert.equal(existsSync(lock), true);

  // A lock left by a killed shell two minutes ago is stale and taken over.
  const old = new Date(Date.now() - 120_000);
  utimesSync(lock, old, old);
  before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "ignore", [entryOf(before, "unstaged:junk.log")], "", null);
  assert.equal(result.ok, true, result.message);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "/junk.log\n");
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(join(dir, ".gitignore.gitstave-lock")), false);
});

test("validPath takes a leading drive letter as a file name only off Windows", () => {
  const saved = globalThis.__gcPlatform;
  try {
    globalThis.__gcPlatform = "macos";
    assert.equal(validPath("a:b.txt"), true);
    assert.equal(validPath("C:/x"), true);
    globalThis.__gcPlatform = "windows";
    assert.equal(validPath("a:b.txt"), false);
    assert.equal(validPath("C:/x"), false);
    assert.equal(validPath("dir/a:b.txt"), true);
  } finally {
    if (saved === undefined) delete globalThis.__gcPlatform;
    else globalThis.__gcPlatform = saved;
  }
});

test("ignore preserves the file's bytes, line endings and existing rules, and dedupes exact rules", async () => {
  const dir = newRepo("ignore-crlf");
  writeFileSync(join(dir, ".gitignore"), "existing.txt\r\n", "utf8");
  write(dir, "sp ace.txt", "space\n");
  write(dir, "\u00FC\u00F1\u00EE code [x].txt", "unicode\n");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const space = before.entries.find((entry) => entry.path === "sp ace.txt");
  const unicode = before.entries.find((entry) => entry.path === "\u00FC\u00F1\u00EE code [x].txt");

  const first = await writeChanges(repo, before.review, "ignore", [space], "", null);
  assert.equal(first.ok, true);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "existing.txt\r\n/sp ace.txt\r\n");

  // Re-ignoring the same path adds nothing: the exact rule is a duplicate.
  const between = await readChanges(repo);
  const again = await writeChanges(repo, between.review, "ignore",
    [between.entries.find((entry) => entry.path === "sp ace.txt"), unicode].filter(Boolean), "", null);
  assert.equal(again.ok, true);
  const content = readFileSync(join(dir, ".gitignore"), "utf8");
  assert.equal(content, "existing.txt\r\n/sp ace.txt\r\n/\u00FC\u00F1\u00EE code \\[x\\].txt\r\n");
  assert.equal(content.split("\r\n").filter((line) => line === "/sp ace.txt").length, 1);
});

test("ignore reports a path a nested ignore file keeps visible after the write", async () => {
  const dir = newRepo("ignore-override");
  // The root rule will say ignore; a nested file says the opposite.
  write(dir, "nested/.gitignore", "!keepme.txt\n");
  write(dir, "nested/keepme.txt", "kept\n");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const row = before.entries.find((entry) => entry.path === "nested/keepme.txt");
  const result = await writeChanges(repo, before.review, "ignore", [row], "", null);
  assert.equal(result.ok, true);
  assert.match(result.message, /stayed visible/);
  // The rule was written but the nested negation overrides it.
  const content = readFileSync(join(dir, ".gitignore"), "utf8");
  assert.equal(content, "/nested/keepme.txt\n");
  const after = await readChanges(repo);
  assert.equal(after.entries.some((entry) => entry.path === "nested/keepme.txt"), true);

  // The path still shows, and the exact rule is already in the file: the
  // write is a pure no-op that says so, with nothing appended twice.
  const twice = await writeChanges(repo, after.review, "ignore",
    [after.entries.find((entry) => entry.path === "nested/keepme.txt")], "", null);
  assert.equal(twice.ok, true);
  assert.match(twice.message, /every rule was already present/);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "/nested/keepme.txt\n");
});

// ---- amend -----------------------------------------------------------------

test("amend rewrites HEAD with the staged changes and keeps author and hooks", async () => {
  const dir = newRepo("amend-staged");
  write(dir, "a.txt", "one\n");
  run(dir, "add", "a.txt");
  run(dir, "commit", "-qm", "original subject");
  const original = run(dir, "rev-parse", "HEAD").trim();
  write(dir, "a.txt", "one\namended\n");
  run(dir, "add", "a.txt");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "commit", [], "amended subject\n\namended body", null, { amend: true });
  assert.equal(result.ok, true);
  const head = run(dir, "rev-parse", "HEAD").trim();
  assert.notEqual(head, original);
  assert.equal(run(dir, "log", "-1", "--format=%s").trim(), "amended subject");
  assert.equal(run(dir, "log", "-1", "--format=%an").trim(), "Actions Test");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "one\namended\n");
  assert.equal(result.changes.entries.length, 0);
});

test("a message-only amend rewrites the message and leaves the tree alone", async () => {
  const dir = newRepo("amend-message-only");
  write(dir, "a.txt", "one\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "first message");
  const originalTree = run(dir, "rev-parse", "HEAD^{tree}").trim();

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  assert.equal(before.stagedCount, 0);
  const result = await writeChanges(repo, before.review, "commit", [], "rewritten message only", null, { amend: true });
  assert.equal(result.ok, true);
  assert.equal(run(dir, "log", "-1", "--format=%B").trim(), "rewritten message only");
  assert.equal(run(dir, "rev-parse", "HEAD^{tree}").trim(), originalTree);
});

test("a plain commit keeps refusing an empty index, and amend refuses an unborn worktree and merges", async () => {
  const empty = mkdtempSync(join(fixtures, "amend-unborn-"));
  run(empty, "init", "-q", "-b", "main");
  run(empty, "config", "user.email", "actions@example.com");
  run(empty, "config", "user.name", "Actions Test");
  write(empty, "a.txt", "a\n");
  run(empty, "add", "-A");
  const emptyRepo = repoOf(empty);
  const beforeEmpty = await readChanges(emptyRepo);
  assert.equal(beforeEmpty.unborn, true);
  const unborn = await writeChanges(emptyRepo, beforeEmpty.review, "commit", [], "message", null, { amend: true });
  assert.equal(unborn.ok, false);
  assert.equal(unborn.code, "unborn");

  // An in-progress merge refuses the amend before any command runs.
  const dir = newRepo("amend-merge");
  write(dir, "conflict.txt", "main side\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "main side");
  run(dir, "checkout", "-q", "-b", "side", "HEAD~1");
  write(dir, "conflict.txt", "side branch\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "side work");
  run(dir, "checkout", "-q", "main");
  tryRun(dir, "merge", "--no-commit", "side");
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  if (before.operation) {
    const refused = await writeChanges(repo, before.review, "commit", [], "amend during merge", null, { amend: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "operation");
    tryRun(dir, "merge", "--abort");
  } else {
    tryRun(dir, "merge", "--abort");
    assert.fail("expected a merge operation to be detected");
  }
});

test("headCommitMessage splits HEAD's message for the prefill", async () => {
  const dir = newRepo("amend-prefill");
  write(dir, "a.txt", "one\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "prefill subject\n\nprefill body line");
  const repo = repoOf(dir);
  const message = await headCommitMessage(repo);
  assert.equal(message.subject, "prefill subject");
  assert.equal(message.body, "prefill body line");
});

// ---- worktreeState ---------------------------------------------------------

test("worktreeState digests the working copies, with null for a missing file", async () => {
  const dir = newRepo("state");
  write(dir, "a.txt", "content a\n");
  write(dir, "b.txt", "content b\n");
  const repo = repoOf(dir);
  const state = await worktreeState(repo, ["a.txt", "b.txt", "missing.txt"]);
  assert.equal(state["a.txt"], run(dir, "hash-object", "--no-filters", "--", "a.txt").trim());
  assert.equal(state["b.txt"], run(dir, "hash-object", "--no-filters", "--", "b.txt").trim());
  assert.equal(state["missing.txt"], null);
});

test("Commit all stages the reviewed tracked and untracked paths and leaves later paths alone", async () => {
  const dir = newRepo("commit-all");
  write(dir, "base.txt", "partly staged\n");
  run(dir, "add", "--", "base.txt");
  write(dir, "base.txt", "final content\n");
  write(dir, "new[1].txt", "untracked\n");
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  write(dir, "later.txt", "later\n");
  const later = await readChanges(repo);
  const [result, competing] = await Promise.all([
    writeChanges(repo, before.review, "commit", before.groups.unstaged, "all reviewed", null, { all: true }),
    writeChanges(repo, later.review, "stage", ["unstaged:later.txt"]),
  ]);
  assert.equal(result.ok, true, result.message);
  assert.equal(competing.code, "stale");
  assert.equal(run(dir, "show", "HEAD:base.txt").trim(), "final content");
  assert.equal(run(dir, "show", "HEAD:new[1].txt").trim(), "untracked");
  assert.equal(run(dir, "status", "--porcelain").trim(), "?? later.txt");
});

test("Commit all on the reviewed intent-to-add rename includes the source deletion", async () => {
  const dir = newRepo("commit-all-rename");
  run(dir, "mv", "base.txt", "new name.txt");
  run(dir, "reset", "-q", "HEAD", "--", "base.txt", "new name.txt");
  run(dir, "add", "-N", "--", "new name.txt");
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const rename = entryOf(before, "unstaged:new name.txt");
  assert.equal(rename.origPath, "base.txt");
  const result = await writeChanges(repo, before.review, "commit", [rename], "rename", null, { all: true });
  assert.equal(result.code, "ok", result.message);
  assert.equal(run(dir, "diff-tree", "--no-commit-id", "-r", "-M", "--name-status", "HEAD").trim(),
    "R100\tbase.txt\tnew name.txt");
  assert.equal(result.changes.entries.length, 0);
});

test("Stage on an intent-to-add rename includes the source deletion and refuses a new source", async () => {
  const dir = newRepo("stage-rename");
  write(dir, "new.txt", "base\n");
  run(dir, "add", "-N", "--", "new.txt");
  const repo = repoOf(dir);
  const old = await readChanges(repo);
  rmSync(join(dir, "base.txt"));
  const refused = await writeChanges(repo, old.review, "stage", ["unstaged:new.txt"]);
  assert.equal(refused.code, "stale", refused.message);
  const before = await readChanges(repo);
  const staged = await writeChanges(repo, before.review, "stage", ["unstaged:new.txt"]);
  assert.equal(staged.code, "ok", staged.message);
  assert.equal(run(dir, "diff", "--cached", "-M", "--name-status").trim(), "R100\tbase.txt\tnew.txt");
  assert.equal(staged.changes.unstagedCount, 0);
});

test("Commit all refuses a newly detected rename source for a reviewed intent-to-add row", async () => {
  const dir = newRepo("commit-all-changed-rename");
  write(dir, "new.txt", "base\n");
  run(dir, "add", "-N", "--", "new.txt");
  const repo = repoOf(dir);
  const reviewed = await readChanges(repo);
  const dest = entryOf(reviewed, "unstaged:new.txt");
  assert.equal(dest.origPath, null);
  rmSync(join(dir, "base.txt"));
  assert.equal(entryOf(await readChanges(repo), dest.key).origPath, "base.txt");
  const result = await writeChanges(repo, reviewed.review, "commit", [dest.key], "no unseen deletions", null, { all: true });
  assert.equal(result.code, "stale", result.message);
  assert.equal(run(dir, "rev-parse", "HEAD").trim(), repo.head);
});

test("a failing hook on Commit all leaves the captured files staged and reports it", async () => {
  const dir = newRepo("commit-all-hook");
  write(dir, "base.txt", "changed\n");
  write(dir, "new.txt", "new\n");
  write(dir, ".git/hooks/pre-commit", "#!/bin/sh\necho rejected >&2\nexit 1\n");
  chmodSync(join(dir, ".git/hooks/pre-commit"), 0o755);
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "commit", before.groups.unstaged, "hook fails", null, { all: true });
  assert.equal(result.code, "commit-failed");
  assert.match(result.message, /rejected/);
  assert.match(result.message, /files remain staged/i);
  assert.equal(result.changes.stagedCount, 2);
  assert.equal(run(dir, "rev-parse", "HEAD").trim(), repo.head);
});

test("Commit all refuses when a reviewed unstaged row has gone away", async () => {
  const dir = newRepo("commit-all-stale");
  write(dir, "one.txt", "one\n");
  write(dir, "two.txt", "two\n");
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  rmSync(join(dir, "one.txt"));
  const result = await writeChanges(repo, before.review, "commit", before.groups.unstaged, "stale", null, { all: true });
  assert.equal(result.code, "stale");
  assert.equal(run(dir, "status", "--porcelain").trim(), "?? two.txt");
});

test("Commit all refuses when a reviewed path would stage a new directory's contents", async () => {
  const dir = newRepo("commit-all-directory");
  rmSync(join(dir, "base.txt"));
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  write(dir, "base.txt/new.txt", "new\n");
  const result = await writeChanges(repo, before.review, "commit", before.groups.unstaged, "stale", null, { all: true });
  assert.equal(result.code, "stale");
  assert.equal(run(dir, "diff", "--cached", "--name-only"), "");
  const reviewed = await readChanges(repo);
  const retried = await writeChanges(repo, reviewed.review, "commit", reviewed.groups.unstaged, "directory replacement", null, { all: true });
  assert.equal(retried.ok, true, retried.message);
  assert.equal(run(dir, "show", "HEAD:base.txt/new.txt").trim(), "new");
});

test("Commit all writes a literal path list for a large set of reviewed files", async () => {
  const dir = newRepo("commit-all-large");
  const paths = Array.from({ length: 100 }, (_, i) => `${i}[${"x".repeat(70)}].txt`);
  for (const path of paths) write(dir, path, "new\n");
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "commit", before.groups.unstaged, "large commit", null, { all: true });
  assert.equal(result.ok, true, result.message);
  assert.equal(run(dir, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim().split(/\r?\n/).length, paths.length);
  assert.equal(run(dir, "status", "--porcelain"), "");
});

test("Skip hooks bypasses the pre-commit hook for one write", async () => {
  const dir = newRepo("skip-hooks");
  write(dir, ".git/hooks/pre-commit", "#!/bin/sh\necho rejected >&2\nexit 1\n");
  chmodSync(join(dir, ".git/hooks/pre-commit"), 0o755);
  const repo = repoOf(dir);
  write(dir, "one.txt", "one\n");
  run(dir, "add", "--", "one.txt");
  let before = await readChanges(repo);
  const skipped = await writeChanges(repo, before.review, "commit", [], "skip once", null, { skipHooks: true });
  assert.equal(skipped.ok, true, skipped.message);
  write(dir, "two.txt", "two\n");
  run(dir, "add", "--", "two.txt");
  before = await readChanges(repo);
  const normal = await writeChanges(repo, before.review, "commit", [], "run hooks");
  assert.equal(normal.code, "commit-failed");
  assert.match(normal.message, /rejected/);
});

test("Sign off adds Git's Signed-off-by trailer", async () => {
  const dir = newRepo("signoff");
  write(dir, "one.txt", "one\n");
  run(dir, "add", "--", "one.txt");
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const result = await writeChanges(repo, before.review, "commit", [], "signed message", null, { signOff: true });
  assert.equal(result.ok, true, result.message);
  assert.match(run(dir, "log", "-1", "--format=%B"), /Signed-off-by: Actions Test <actions@example.com>/);
});

test("Recent messages reads subjects and bodies from the captured first-parent history", async () => {
  const dir = newRepo("recent-messages");
  run(dir, "switch", "-qc", "side");
  run(dir, "commit", "--allow-empty", "-qm", "side message");
  run(dir, "switch", "-q", "main");
  run(dir, "commit", "--allow-empty", "-qm", "main message", "-m", "main body");
  run(dir, "merge", "-q", "--no-ff", "-m", "merge subject", "side");
  const captured = repoOf(dir);
  run(dir, "commit", "--allow-empty", "-qm", "later message");
  assert.deepEqual(await recentCommitMessages(captured), [
    { subject: "merge subject", body: "" },
    { subject: "main message", body: "main body" },
    { subject: "base", body: "" },
  ]);
});

test("Commit to a new branch carries the staged index and records Undo there", async () => {
  const dir = newRepo("new-branch");
  const root = repoOf(dir);
  write(dir, "staged.txt", "staged\n");
  run(dir, "add", "staged.txt");
  const before = await readChanges(root);
  const result = await writeChanges(root, before.review, "commit", [], "new work", undefined, { newBranch: "topic/new" });
  assert.equal(result.code, "ok", result.message);
  assert.equal(run(dir, "branch", "--show-current").trim(), "topic/new");
  assert.equal(run(dir, "rev-parse", "main").trim(), root.head);
  assert.equal(run(dir, "show", "HEAD:staged.txt").trim(), "staged");
  assert.equal(undoRecord(root)?.before.branch, "topic/new");
  assert.equal(undoRecord(root)?.before.head, root.head);
});

test("Commit to a new branch leaves the index staged if the commit hook fails", async () => {
  const dir = newRepo("new-branch-hook");
  const root = repoOf(dir);
  write(dir, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
  chmodSync(join(dir, ".git/hooks/pre-commit"), 0o755);
  write(dir, "staged.txt", "staged\n");
  run(dir, "add", "staged.txt");
  const before = await readChanges(root);
  const result = await writeChanges(root, before.review, "commit", [], "new work", undefined, { newBranch: "topic" });
  assert.equal(result.code, "commit-failed", result.message);
  assert.match(result.message, /Switched to topic.*remain staged/);
  assert.equal(run(dir, "branch", "--show-current").trim(), "topic");
  assert.equal(run(dir, "diff", "--cached", "--name-only").trim(), "staged.txt");
});

test("Fixup uses the reviewed commit's generated subject and staged contents", async () => {
  const dir = newRepo("fixup");
  const root = repoOf(dir);
  write(dir, "base.txt", "fixed\n");
  run(dir, "add", "base.txt");
  const before = await readChanges(root);
  const result = await writeChanges(root, before.review, "commit", [], "", undefined, { fixup: root.head });
  assert.equal(result.code, "ok", result.message);
  assert.equal(run(dir, "log", "-1", "--format=%s").trim(), "fixup! base");
  assert.equal(run(dir, "show", "HEAD:base.txt").trim(), "fixed");
  assert.equal(undoRecord(root)?.before.head, root.head);
});
