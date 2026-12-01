// Tests for stashes.js against disposable repositories: the stack list, the
// path-limited creation that keeps unrelated staged changes out of the stash
// trees while leaving them staged on disk (the Git 2.42 isolation), saved
// untracked files, apply with and without the staged state, conflicts, and
// the drop validation against an externally renumbered stack. Linked
// worktrees share the stack and apply into the selected worktree.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const modDir = dirname(here);

// ---- harness ---------------------------------------------------------------

const harness = mkdtempSync(join(tmpdir(), "gc-stashes-harness-"));
writeFileSync(join(harness, "package.json"), '{"type":"module"}\n');
cpSync(join(modDir, "changes.js"), join(harness, "changes.js"));
cpSync(join(modDir, "undo-record.js"), join(harness, "undo-record.js"));
cpSync(join(modDir, "stashes.js"), join(harness, "stashes.js"));
globalThis.__gcAppHome = harness;
writeFileSync(join(harness, "git.js"), `
import { execFile } from "node:child_process";
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
export const HOOK_TIMEOUT_MS = 600_000;
export function gitError(result, fallback = "git failed") {
  const lines = (result?.stderr || result?.stdout || "").split(/\\r?\\n/)
    .map((line) => line.trimEnd()).filter((line) => line && !line.startsWith("hint:"));
  return lines.slice(-6).join("\\n") || fallback + " (exit " + (result?.code ?? "?") + ")";
}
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

const { readChanges } = await import(pathToFileURL(join(harness, "changes.js")).href);
const { listStashes, createStash, applyStash, dropStash, stashFiles, stashFileDiff } =
  await import(pathToFileURL(join(harness, "stashes.js")).href);

test("stash save, apply and last drop use the maximum timeout for their hooks", async () => {
  const dir = newRepo("reference-hook");
  const repo = repoOf(dir);
  const stashes = await import("../stashes.js");
  const changes = await import("../changes.js");
  const hook = ".git/hooks/reference-transaction";
  write(dir, hook, "#!/bin/sh\nprintf '%s\\n' \"$1\" >> .git/ran-ref-hook\n");
  chmodSync(join(dir, hook), 0o755);
  write(dir, "base.txt", "local edits\n");
  const before = await changes.readChanges(repo);
  globalThis.__gcExecCalls = [];
  try {
    const saved = await stashes.createStash(repo, before.review, before.groups.unstaged);
    assert.equal(saved.code, "ok", saved.message);
    assert.match(readFileSync(join(dir, ".git", "ran-ref-hook"), "utf8"), /committed/);
    rmSync(join(dir, ".git", "ran-ref-hook"));
    const { list: [entry] } = await stashes.listStashes(repo);
    const indexHook = ".git/hooks/post-index-change";
    write(dir, indexHook, "#!/bin/sh\nprintf 'ran\\n' > .git/ran-index-hook\n");
    chmodSync(join(dir, indexHook), 0o755);
    const applied = await stashes.applyStash(repo, entry);
    assert.equal(applied.code, "ok", applied.message);
    assert.equal(readFileSync(join(dir, ".git", "ran-index-hook"), "utf8"), "ran\n");
    const dropped = await stashes.dropStash(repo, entry);
    assert.equal(dropped.code, "ok", dropped.message);
    assert.match(readFileSync(join(dir, ".git", "ran-ref-hook"), "utf8"), /committed/);
    for (const subcommand of ["push", "apply", "drop"]) {
      assert.equal(globalThis.__gcExecCalls.find((call) => call.args.includes(subcommand))?.options.timeout, 600_000);
    }
  } finally {
    delete globalThis.__gcExecCalls;
  }
});

const fixtures = mkdtempSync(join(tmpdir(), "gc-stashes-fixtures-"));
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
  run(dir, "config", "user.email", "stashes@example.com");
  run(dir, "config", "user.name", "Stashes Test");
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

// The changed paths a stash apply would touch: the worktree tree against
// the stash's first parent.
const stashTouches = (dir) => {
  const top = run(dir, "rev-parse", "--verify", "-q", "refs/stash").trim();
  if (!top) return [];
  return run(dir, "diff", "--name-only", `${top}^1`, top).split(/\r?\n/).filter(Boolean);
};

// ---- list ------------------------------------------------------------------

test("listStashes reads the stack newest first with selector, message and object id", async () => {
  const dir = newRepo("list");
  write(dir, "b.txt", "b\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const created = await createStash(repo, changes.review, [entryOf(changes, "unstaged:b.txt")], "pick b", null);
  assert.equal(created.ok, true, created.message);
  write(dir, "c.txt", "c\n");
  const two = await readChanges(repo);
  await createStash(repo, two.review, [entryOf(two, "unstaged:c.txt")], "pick c", null);

  const { list } = await listStashes(repo);
  assert.equal(list.length, 2);
  // Newest first, and Git numbers the newest stash@{0}.
  assert.equal(list[0].index, 0);
  assert.equal(list[0].selector, "stash@{0}");
  assert.match(list[0].message, /pick c/);
  assert.match(list[1].message, /pick b/);
  assert.equal(list[1].oid.length, 40);
  assert.ok(list[0].time >= list[1].time);
});

// ---- creation --------------------------------------------------------------

test("a path-limited stash refuses uncovered staged changes before writing anything", async () => {
  const dir = newRepo("isolate");
  write(dir, "a.txt", "A1\n");
  write(dir, "unrelated.txt", "U1\n");
  write(dir, "keep.txt", "K1\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  // Selected: a modified; unselected: an unrelated STAGED change and an
  // unrelated unstaged change.
  write(dir, "a.txt", "A2\n");
  write(dir, "unrelated.txt", "U2-staged\n");
  run(dir, "add", "unrelated.txt");
  write(dir, "keep.txt", "K2-unstaged\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const created = await createStash(repo, changes.review, [entryOf(changes, "unstaged:a.txt")], "only a", null);
  assert.equal(created.ok, false);
  assert.match(created.message, /every staged/);
  assert.equal(run(dir, "stash", "list"), "");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A2\n");

  // The unrelated staged change stayed staged, byte for byte, and stayed on
  // disk; the unrelated unstaged change stayed on disk.
  assert.equal(readFileSync(join(dir, "unrelated.txt"), "utf8"), "U2-staged\n");
  assert.equal(run(dir, "diff", "--cached", "--name-only").trim(), "unrelated.txt");
  assert.equal(run(dir, "cat-file", "blob", run(dir, "rev-parse", ":unrelated.txt").trim()), "U2-staged\n");
  assert.equal(readFileSync(join(dir, "keep.txt"), "utf8"), "K2-unstaged\n");

  const after = await readChanges(repo);
  assert.deepEqual(after.groups.staged.map((entry) => entry.path), ["unrelated.txt"]);
  assert.deepEqual(after.groups.unstaged.map((entry) => entry.path), ["a.txt", "keep.txt"]);
});

test("a stash of selected paths carries both Git sides and the selected untracked files", async () => {
  const dir = newRepo("both-sides");
  write(dir, "a.txt", "A1\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  // Both sides of a.txt, plus an untracked file, plus an unrelated one.
  write(dir, "a.txt", "A2-staged\n");
  run(dir, "add", "a.txt");
  write(dir, "a.txt", "A2-staged\nA3-worktree\n");
  write(dir, "new.txt", "never committed\n");
  write(dir, "other-new.txt", "also never committed\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const created = await createStash(repo, changes.review,
    [entryOf(changes, "staged:a.txt"), entryOf(changes, "unstaged:a.txt"), entryOf(changes, "unstaged:new.txt")],
    "both sides", null);
  assert.equal(created.ok, true, created.message);

  const top = run(dir, "rev-parse", "refs/stash").trim();
  // The index commit holds the staged side; the worktree commit holds the
  // worktree side.
  assert.equal(run(dir, "cat-file", "blob", run(dir, "rev-parse", `${top}^2:a.txt`).trim()), "A2-staged\n");
  assert.equal(run(dir, "cat-file", "blob", run(dir, "rev-parse", `${top}:a.txt`).trim()), "A2-staged\nA3-worktree\n");
  // Only the selected untracked file was saved, and it left the disk.
  assert.deepEqual(run(dir, "ls-tree", "-r", "--name-only", `${top}^3`).split(/\r?\n/).filter(Boolean), ["new.txt"]);
  assert.equal(existsSync(join(dir, "new.txt")), false);
  assert.equal(existsSync(join(dir, "other-new.txt")), true);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A1\n");
});

test("stashing staged renames requires coverage of all staged paths and preserves both sides", async () => {
  const dir = newRepo("rename");
  write(dir, "sel.txt", "selected\n");
  write(dir, "unrelated.txt", "unrelated\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  // Selected: a staged rename. Unrelated: another staged rename.
  run(dir, "mv", "sel.txt", "sel-new.txt");
  run(dir, "mv", "unrelated.txt", "unrelated-new.txt");
  write(dir, "extra.txt", "extra\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const created = await createStash(repo, changes.review, [entryOf(changes, "staged:sel-new.txt")], "rename only", null);
  assert.equal(created.ok, false);
  assert.match(created.message, /every staged/);
  assert.equal(run(dir, "stash", "list"), "");
  const all = await createStash(repo, changes.review, changes.groups.staged, "both renames", null);
  assert.equal(all.ok, true, all.message);
  assert.deepEqual(stashTouches(dir), ["sel-new.txt", "unrelated-new.txt"]);
  assert.equal(run(dir, "diff", "--cached", "--name-status"), "");
  assert.equal(readFileSync(join(dir, "extra.txt"), "utf8"), "extra\n");
  assert.equal(existsSync(join(dir, "sel-new.txt")), false);
  // The selected rename is unstashed away: sel.txt back on disk at HEAD.
  assert.equal(readFileSync(join(dir, "sel.txt"), "utf8"), "selected\n");
});

test("a stash git refuses to save reports the failure and leaves the index as it was", async () => {
  const dir = newRepo("ita");
  run(dir, "config", "core.autocrlf", "true");
  write(dir, "ita.txt", "ita content\n");
  run(dir, "add", "-N", "ita.txt");
  // An intent-to-add row is selectable, but git stash refuses to merge its
  // state: the write reports Git's own refusal and nothing else changes.
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const row = entryOf(changes, "unstaged:ita.txt");
  assert.equal(row.intentToAdd, true);
  const created = await createStash(repo, changes.review, [row], "", null);
  assert.equal(created.ok, false);
  assert.equal(created.code, "git-error");
  assert.match(created.message, /Cannot save|stash/i);
  assert.equal(tryRun(dir, "rev-parse", "--verify", "-q", "refs/stash").code !== 0, true);
  assert.equal(readFileSync(join(dir, "ita.txt"), "utf8"), "ita content\n");
  const after = await readChanges(repo);
  assert.equal(entryOf(after, "unstaged:ita.txt").intentToAdd, true);
});

test("stash refuses conflicts, in-progress operations, unborn worktrees and stale reviews", async () => {
  const unborn = mkdtempSync(join(fixtures, "unborn-"));
  run(unborn, "init", "-q", "-b", "main");
  run(unborn, "config", "user.email", "stashes@example.com");
  run(unborn, "config", "user.name", "Stashes Test");
  write(unborn, "a.txt", "a\n");
  run(unborn, "add", "-A");
  const unbornRepo = repoOf(unborn);
  const beforeUnborn = await readChanges(unbornRepo);
  const refusedUnborn = await createStash(unbornRepo, beforeUnborn.review, beforeUnborn.entries, "", null);
  assert.equal(refusedUnborn.ok, false);
  assert.equal(refusedUnborn.code, "unborn");

  const dir = newRepo("conflict");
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
  const conflicted = await readChanges(repo);
  assert.equal(conflicted.conflictCount, 1);
  // A conflicted merge is also an operation in progress, and the operation
  // is what the refusal names first.
  const refusedConflict = await createStash(repo, conflicted.review, conflicted.entries, "", null);
  assert.equal(refusedConflict.ok, false);
  assert.equal(refusedConflict.code, "operation");
  tryRun(dir, "merge", "--abort");

  // A stale review (HEAD moved since the token) is refused without writing.
  write(dir, "a.txt", "change\n");
  const staleRead = await readChanges(repo);
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "head moved");
  const staleRepo = repoOf(dir);
  const refusedStale = await createStash(staleRepo, staleRead.review, staleRead.entries, "", null);
  assert.equal(refusedStale.ok, false);
  assert.equal(refusedStale.code, "stale");
});

// ---- message ---------------------------------------------------------------

test("a stash message with a literal backslash-zero is accepted, a real NUL is refused before Git runs", async () => {
  const dir = newRepo("nul");
  write(dir, "n.txt", "n\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  const entry = entryOf(changes, "unstaged:n.txt");

  const refused = await createStash(repo, changes.review, [entry], "bad\u0000message", null);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "invalid");
  assert.match(refused.message, /NUL/);
  assert.equal((await listStashes(repo)).list.length, 0);
  assert.equal(readFileSync(join(dir, "n.txt"), "utf8"), "n\n");

  const fresh = await readChanges(repo);
  const text = "path C:\\0dir";
  const ok = await createStash(repo, fresh.review, [entryOf(fresh, "unstaged:n.txt")], text, null);
  assert.equal(ok.ok, true, ok.message);
  const { list } = await listStashes(repo);
  assert.equal(list.length, 1);
  assert.ok(list[0].message.includes(text), list[0].message);
});

// ---- previews --------------------------------------------------------------

test("stashFiles lists tracked changes and saved untracked files, and the diff previews both", async () => {
  const dir = newRepo("files");
  write(dir, "a.txt", "A1\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  write(dir, "a.txt", "A2\n");
  write(dir, "dir/new.txt", "untracked content\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  await createStash(repo, changes.review,
    [entryOf(changes, "unstaged:a.txt"), entryOf(changes, "unstaged:dir/new.txt")], "for preview", null);
  const { list } = await listStashes(repo);
  const files = await stashFiles(repo, list[0].oid);
  assert.deepEqual(files.map((file) => [file.path, file.untracked]),
    [["a.txt", false], ["dir/new.txt", true]]);
  assert.equal(files[0].add, 1);
  assert.equal(files[1].add, 1);

  const tracked = await stashFileDiff(repo, list[0].oid, files[0]);
  assert.equal(tracked.kind, "text");
  assert.match(tracked.text, /\+A2/);
  const saved = await stashFileDiff(repo, list[0].oid, files[1]);
  assert.equal(saved.kind, "text");
  assert.equal(saved.untracked, true);
  assert.match(saved.text, /\+untracked content/);
});

// ---- apply -----------------------------------------------------------------

test("apply restores the working copy, keeps the entry, and restores the staged state with the option", async () => {
  const dir = newRepo("apply");
  write(dir, "a.txt", "A1\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  write(dir, "a.txt", "A2-staged\n");
  run(dir, "add", "a.txt");
  write(dir, "a.txt", "A2-staged\nA3-worktree\n");
  write(dir, "new.txt", "untracked\n");

  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  await createStash(repo, changes.review, changes.entries, "to apply", null);
  const { list } = await listStashes(repo);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A1\n");

  // Without the option, everything lands in the working tree unstaged.
  const applied = await applyStash(repo, { oid: list[0].oid, restoreIndex: false }, null);
  assert.equal(applied.ok, true, applied.message);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A2-staged\nA3-worktree\n");
  assert.equal(run(dir, "diff", "--cached", "--name-only").trim(), "");
  assert.equal(readFileSync(join(dir, "new.txt"), "utf8"), "untracked\n");
  // The entry stays on the stack.
  assert.equal((await listStashes(repo)).list.length, 1);

  // With the option, a re-apply over the same state restores the staged side.
  run(dir, "checkout", "-q", "--", ".");
  rmSync(join(dir, "new.txt"));
  const appliedIndex = await applyStash(repo, { oid: list[0].oid, restoreIndex: true }, null);
  assert.equal(appliedIndex.ok, true, appliedIndex.message);
  assert.equal(run(dir, "diff", "--cached", "--name-only").trim(), "a.txt");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A2-staged\nA3-worktree\n");
});

test("a conflicting apply reports Git's words, refreshes Changes and keeps the entry", async () => {
  const dir = newRepo("apply-conflict");
  write(dir, "a.txt", "A1\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  write(dir, "a.txt", "stashed change\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  await createStash(repo, changes.review, changes.entries, "conflicting", null);
  const { list } = await listStashes(repo);
  // HEAD moves onto the file while the worktree stays clean at it, so the
  // apply runs a real three-way merge and conflicts on the content.
  write(dir, "a.txt", "moved head\n");
  run(dir, "commit", "-qam", "head moved");

  const applied = await applyStash(repo, { oid: list[0].oid, restoreIndex: false }, null);
  assert.equal(applied.ok, false);
  assert.equal(applied.code, "conflict");
  assert.match(applied.message, /conflict|CONFLICT/i);
  // Changes refresh data comes back, so the conflicts are visible to resolve.
  assert.equal(applied.changes.conflictCount, 1);
  assert.equal((await listStashes(repo)).list.length, 1);
  tryRun(dir, "merge", "--abort");
});

test("apply by object id targets the selected worktree and the stack is shared across linked worktrees", async () => {
  const dir = newRepo("linked");
  write(dir, "a.txt", "A1\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  const linked = join(fixtures, "linked-wt");
  run(dir, "worktree", "add", "-q", "-b", "wt-branch", linked.replace(/\//g, "\\"), "HEAD");
  write(dir, "a.txt", "stashed in main\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  await createStash(repo, changes.review, changes.entries, "from main", null);

  // The linked worktree sees the same stack without creating anything.
  const linkedRepo = repoOf(linked);
  const seen = await listStashes(linkedRepo);
  assert.equal(seen.list.length, 1);
  assert.match(seen.list[0].message, /from main/);

  // Apply targets the linked worktree: its own file changes, not main's.
  const applied = await applyStash(linkedRepo, { oid: seen.list[0].oid, restoreIndex: false }, null);
  assert.equal(applied.ok, true, applied.message);
  assert.equal(readFileSync(join(linked, "a.txt"), "utf8"), "stashed in main\n");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A1\n");
});

// ---- drop ------------------------------------------------------------------

test("a stash write abandoned when the worktree is switched reports cancelled and writes nothing", async () => {
  const dir = newRepo("cancelled");
  write(dir, "a.txt", "A2\n");
  const repo = repoOf(dir);
  const changes = await readChanges(repo);
  // Current at the write's start, switched away before the mutating
  // command: the queue's re-check abandons the write.
  let calls = 0;
  const result = await createStash(repo, changes.review, changes.entries, "", () => ++calls < 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, "cancelled");
  assert.equal(tryRun(dir, "rev-parse", "--verify", "-q", "refs/stash").code !== 0, true);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "A2\n");
});

test("drop validates the captured selector against the re-read stack and rejects a renumbered selection", async () => {
  const dir = newRepo("drop");
  write(dir, "a.txt", "a\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  const repo = repoOf(dir);
  for (const name of ["one", "two", "three"]) {
    write(dir, `${name}.txt`, `${name}\n`);
    const changes = await readChanges(repo);
    await createStash(repo, changes.review, changes.entries, name, null);
  }
  const { list } = await listStashes(repo);
  assert.equal(list.length, 3);
  // The reviewed selection is entry 1 ("two").
  const reviewed = list.find((entry) => entry.index === 1);

  // An external command drops the newest entry, renumbering the stack.
  run(dir, "stash", "drop", "stash@{0}");

  const dropped = await dropStash(repo, { index: reviewed.index, oid: reviewed.oid }, null);
  assert.equal(dropped.ok, false);
  assert.equal(dropped.code, "stale");
  assert.match(dropped.message, /stack changed/);
  // The stale rejection carries the refreshed stack.
  assert.equal(dropped.list.length, 2);
  assert.equal((await listStashes(repo)).list.length, 2);

  // The live position of the reviewed entry drops correctly.
  const fresh = (await listStashes(repo)).list.find((entry) => entry.oid === reviewed.oid);
  assert.equal(fresh.index, 0);
  const ok = await dropStash(repo, { index: fresh.index, oid: fresh.oid }, null);
  assert.equal(ok.ok, true);
  assert.equal((await listStashes(repo)).list.some((entry) => entry.oid === reviewed.oid), false);
  assert.equal((await listStashes(repo)).list.length, 1);
});

for (const [kind, place] of [["parent", "a"], ["folder", "a/b.txt/inside"], ["staged rename's parent", "a"]]) {
  test(`stash save refuses to delete an ignored file in place of a ${kind}`, async () => {
    const dir = newRepo("save-obstructed");
    write(dir, "a/b.txt", "tracked\n");
    write(dir, ".gitignore", "/a\n");
    run(dir, "add", "-f", ".");
    run(dir, "commit", "-qm", "nested");
    if (kind.startsWith("staged")) run(dir, "mv", "a/b.txt", "moved.txt");
    else run(dir, "rm", "-q", "--cached", "base.txt");
    rmSync(join(dir, "a"), { recursive: true, force: true });
    write(dir, place, "ignored work\n");
    const repo = repoOf(dir);
    const before = await readChanges(repo);
    const saved = await createStash(repo, before.review, before.entries);
    assert.equal(saved.code, "stale", saved.message);
    assert.equal(readFileSync(join(dir, place), "utf8"), "ignored work\n");
    assert.equal((await listStashes(repo)).list.length, 0);
  });
}

test("stash save still takes a folder replaced by a selected file", async () => {
  const dir = newRepo("save-replaced");
  write(dir, "a/b.txt", "tracked\n");
  run(dir, "add", ".");
  run(dir, "commit", "-qm", "nested");
  rmSync(join(dir, "a"), { recursive: true });
  write(dir, "a", "now a file\n");
  run(dir, "add", "-A");
  const repo = repoOf(dir);
  const before = await readChanges(repo);
  const saved = await createStash(repo, before.review, before.entries);
  assert.equal(saved.code, "ok", saved.message);
  assert.equal(readFileSync(join(dir, "a/b.txt"), "utf8"), "tracked\n");
});

for (const [kind, place] of [["parent", "a"], ["folder", "a/b.txt/inside"], ["path", "a/b.txt"]]) {
  test(`stash apply refuses to overwrite an ignored file at its ${kind}`, async () => {
    const dir = newRepo("apply-obstructed");
    write(dir, "a/b.txt", "tracked\n");
    write(dir, ".gitignore", "/a\n");
    run(dir, "add", "-f", ".");
    run(dir, "commit", "-qm", "nested");
    write(dir, "a/b.txt", "stashed\n");
    const repo = repoOf(dir);
    const before = await readChanges(repo);
    assert.equal((await createStash(repo, before.review, before.entries)).code, "ok");
    run(dir, "rm", "-q", "a/b.txt");
    run(dir, "commit", "-qm", "gone");
    write(dir, place, "ignored work\n");
    const { list: [entry] } = await listStashes(repo);
    const applied = await applyStash(repo, entry);
    assert.equal(applied.code, "stale", applied.message);
    assert.equal(readFileSync(join(dir, place), "utf8"), "ignored work\n");
    assert.equal(run(dir, "status", "--porcelain").trim(), "");
  });
}
