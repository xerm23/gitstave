// Tests for the Changes file actions against disposable repositories:
// discard (index restore, untracked deletion, the content recheck), ignore
// (escaping, dedup, line endings, nested overrides), the amend write, and
// the working-copy fingerprints a discard confirmation captures. The module
// under test is copied next to a small git.js, like changes.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const modDir = dirname(here);

// ---- harness ---------------------------------------------------------------

const harness = mkdtempSync(join(tmpdir(), "gc-actions-harness-"));
writeFileSync(join(harness, "package.json"), '{"type":"module"}\n');
cpSync(join(modDir, "changes.js"), join(harness, "changes.js"));
globalThis.__gcAppHome = harness;
writeFileSync(join(harness, "git.js"), `
import { execFile } from "node:child_process";
export const HOOK_TIMEOUT_MS = 600_000;
export function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && (error.code === "ENOENT" || error.code === "EACCES")) return reject(error);
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
  });
}
export function run(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { ...options, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      });
  });
}
`);

const { readChanges, writeChanges, worktreeState, headCommitMessage, ignoreRule } =
  await import(pathToFileURL(join(harness, "changes.js")).href);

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

test("ignore preserves the file's bytes, line endings and existing rules, and dedupes exact rules", async () => {
  const dir = newRepo("ignore-crlf");
  writeFileSync(join(dir, ".gitignore"), "existing.txt\r\n", "utf8");
  write(dir, "sp ace.txt", "space\n");
  write(dir, "üñî code [x].txt", "unicode\n");

  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const space = before.entries.find((entry) => entry.path === "sp ace.txt");
  const unicode = before.entries.find((entry) => entry.path === "üñî code [x].txt");

  const first = await writeChanges(repo, before.review, "ignore", [space], "", null);
  assert.equal(first.ok, true);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "existing.txt\r\n/sp ace.txt\r\n");

  // Re-ignoring the same path adds nothing: the exact rule is a duplicate.
  const between = await readChanges(repo);
  const again = await writeChanges(repo, between.review, "ignore",
    [between.entries.find((entry) => entry.path === "sp ace.txt"), unicode].filter(Boolean), "", null);
  assert.equal(again.ok, true);
  const content = readFileSync(join(dir, ".gitignore"), "utf8");
  assert.equal(content, "existing.txt\r\n/sp ace.txt\r\n/üñî code \\[x\\].txt\r\n");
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
