// The staged token and the operation probes of changes.js, in real
// repositories. The token is built from `git status` alone; each scenario
// keeps the old token (HEAD plus `git diff --cached --raw -z --no-renames`)
// as a reference and checks, after every step, that the new token changed
// when the old one did (never weaker). A step may also be flagged `stricter`,
// where the new token legitimately sees more than the old one.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gitStubSource } from "./stubs/git-stub.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const modDir = join(dirname(here), "mods", "gitstave");

process.env.GIT_SEQUENCE_EDITOR = "true";
process.env.GIT_EDITOR = "true";

const harness = mkdtempSync(join(tmpdir(), "gc-token-harness-"));
writeFileSync(join(harness, "package.json"), '{"type":"module"}\n');
cpSync(join(modDir, "changes.js"), join(harness, "changes.js"));
cpSync(join(modDir, "undo-record.js"), join(harness, "undo-record.js"));
globalThis.__gcAppHome = harness;
// A git.js that counts the processes the module starts.
globalThis.__gitCalls = [];
writeFileSync(join(harness, "git.js"), gitStubSource(modDir, { record: true, run: false }));
const { readChanges, writeChanges, detectOperation } = await import(pathToFileURL(join(harness, "changes.js")).href);

const fixtures = mkdtempSync(join(tmpdir(), "gc-token-fixtures-"));
process.on("exit", () => {
  try { rmSync(fixtures, { recursive: true, force: true }); } catch {}
  try { rmSync(harness, { recursive: true, force: true }); } catch {}
});

// ---- helpers ---------------------------------------------------------------

function run(dir, ...args) {
  return execFileSync("git", ["-c", "protocol.file.allow=always", ...args], {
    cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}
function tryRun(dir, ...args) {
  try { return { code: 0, stdout: run(dir, ...args) }; } catch (error) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? "") };
  }
}
function write(dir, rel, content) {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function newRepo(name, { commit = true } = {}) {
  const dir = mkdtempSync(join(fixtures, `${name}-`));
  run(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "Token Test"], ["core.autocrlf", "false"]]) run(dir, "config", k, v);
  if (commit) {
    for (const name of ["a", "b", "c", "d", "e"]) write(dir, `${name}.txt`, body(name));
    run(dir, "add", "-A");
    run(dir, "commit", "-qm", "base");
  }
  return dir;
}
function repoOf(dir) {
  return { root: dir, gitDir: run(dir, "rev-parse", "--absolute-git-dir").trim() };
}
function blob(dir, text) {
  return execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: text, encoding: "utf8" }).trim();
}
// Writes index entries directly, as `update-index --index-info -z` takes them.
function indexInfo(dir, entries) {
  const input = entries.map(([mode, oid, stage, path]) => `${mode} ${oid} ${stage}\t${path}\0`).join("");
  execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: dir, input });
}

// The token this module used before: HEAD plus the staged raw diff.
function oldToken(dir) {
  const head = tryRun(dir, "rev-parse", "--verify", "HEAD");
  const raw = run(dir, "--no-optional-locks", "diff", "--cached", "--raw", "-z", "--no-renames");
  return `${head.code === 0 ? head.stdout.trim() : "(unborn)"}\n${raw}`;
}
async function newToken(dir) {
  return (await readChanges(repoOf(dir))).review.staged;
}

// Runs the steps, comparing the old and new tokens with the previous step.
// `expect` ("changed" or "same") is asserted for the old token, the truth. The
// new token must have changed whenever the old one did, and may only change
// alone on a step flagged `stricter`.
async function walk(dir, steps) {
  let before = { old: oldToken(dir), now: await newToken(dir) };
  for (const [label, act, expect, flags = {}] of steps) {
    await act(dir);
    const after = { old: oldToken(dir), now: await newToken(dir) };
    const oldChanged = after.old !== before.old;
    const nowChanged = after.now !== before.now;
    if (expect) assert.equal(oldChanged, expect === "changed", `${label}: the reference token should be ${expect}`);
    assert.ok(!oldChanged || nowChanged, `${label}: the old token changed but the new one did not`);
    if (!flags.stricter) assert.equal(nowChanged, oldChanged, `${label}: old changed ${oldChanged}, new changed ${nowChanged}`);
    before = after;
  }
}

function body(n, tag = "") {
  return Array.from({ length: 8 }, (_, i) => `${n} line ${i}${tag}`).join("\n") + "\n";
}

// ---- the token -------------------------------------------------------------

test("staged add, modify, delete, rename, rename+modify, mode and unstaged edits", async () => {
  const dir = newRepo("basic");
  await walk(dir, [
    ["stage a new file", () => { write(dir, "new.txt", body("new")); run(dir, "add", "new.txt"); }, "changed"],
    ["restage the same file", () => run(dir, "add", "new.txt"), "same"],
    ["stage another version of it", () => { write(dir, "new.txt", body("new", "!")); run(dir, "add", "new.txt"); }, "changed"],
    ["stage a modification", () => { write(dir, "a.txt", body("a", "x")); run(dir, "add", "a.txt"); }, "changed"],
    ["stage a deletion", () => run(dir, "rm", "-q", "b.txt"), "changed"],
    ["stage a rename", () => run(dir, "mv", "c.txt", "c2.txt"), "changed"],
    ["edit the renamed file in the worktree", () => write(dir, "c2.txt", body("c", "edited")), "same"],
    ["stage that edit (rename and modify)", () => run(dir, "add", "c2.txt"), "changed"],
    ["edit the rename again unstaged", () => write(dir, "c2.txt", "something else entirely\n"), "same"],
    ["add an untracked file", () => write(dir, "untracked.txt", "u\n"), "same"],
    ["edit an unstaged tracked file", () => write(dir, "d.txt", body("d", "u")), "same"],
    ["delete a file unstaged", () => rmSync(join(dir, "e.txt")), "same"],
    ["stage a mode change", () => run(dir, "update-index", "--chmod=+x", "d.txt"), "changed"],
    ["unstage everything", () => run(dir, "reset", "-q"), "changed"],
  ]);
});

test("rename pairing does not depend on status.renames, similarity or a worktree edit", async () => {
  const dir = newRepo("pairing");
  run(dir, "mv", "c.txt", "c2.txt");
  const paired = await readChanges(repoOf(dir));
  assert.ok(paired.entries.some((e) => e.rename), "the rename is reported as a rename");
  run(dir, "config", "status.renames", "false");
  const unpaired = await readChanges(repoOf(dir));
  assert.ok(!unpaired.entries.some((e) => e.rename));
  assert.equal(unpaired.review.staged, paired.review.staged);
  run(dir, "config", "--unset", "status.renames");
  // a worktree edit, even one that makes the file look unrelated to its source
  write(dir, "c2.txt", "nothing alike\n");
  assert.equal(await newToken(dir), paired.review.staged);
  // a heavy modification staged on top of the rename: the token is the same with or without pairing
  run(dir, "add", "c2.txt");
  const heavy = await readChanges(repoOf(dir));
  run(dir, "config", "status.renames", "false");
  assert.equal((await readChanges(repoOf(dir))).review.staged, heavy.review.staged);
});

test("a copy under status.renames=copies", async () => {
  const dir = newRepo("copy");
  run(dir, "config", "status.renames", "copies");
  run(dir, "config", "diff.renames", "copies");
  await walk(dir, [
    ["stage a copy of a modified file", () => {
      write(dir, "a.txt", body("a", "m"));
      write(dir, "a-copy.txt", body("a"));
      run(dir, "add", "-A");
    }, "changed"],
  ]);
  const changes = await readChanges(repoOf(dir));
  assert.ok(changes.entries.some((e) => e.copy), "status reported a copy");
  await walk(dir, [
    ["edit the copy unstaged", () => write(dir, "a-copy.txt", "different\n"), "same"],
    ["stage the copy edit", () => run(dir, "add", "a-copy.txt"), "changed"],
  ]);
});

test("a type change, intent-to-add, skip-worktree and assume-unchanged", async () => {
  const dir = newRepo("types");
  await walk(dir, [
    ["stage a symlink over a regular file", () => run(dir, "update-index", "--add", "--cacheinfo", `120000,${blob(dir, "a.txt")},d.txt`), "changed"],
    ["stage a regular file again", () => run(dir, "update-index", "--add", "--cacheinfo", `100644,${blob(dir, "plain\n")},d.txt`), "changed"],
    ["intent to add", () => { write(dir, "ita.txt", "ita\n"); run(dir, "add", "-N", "ita.txt"); }],
    ["edit the intent-to-add file", () => write(dir, "ita.txt", "ita 2\n"), "same"],
    ["skip-worktree and edit", () => { run(dir, "update-index", "--skip-worktree", "b.txt"); write(dir, "b.txt", "skipped\n"); }, "same"],
    ["assume-unchanged and edit", () => { run(dir, "update-index", "--assume-unchanged", "c.txt"); write(dir, "c.txt", "assumed\n"); }, "same"],
    ["clear assume-unchanged", () => run(dir, "update-index", "--no-assume-unchanged", "c.txt"), "same"],
  ]);
  const ita = (await readChanges(repoOf(dir))).entries.find((e) => e.path === "ita.txt");
  assert.ok(ita?.intentToAdd);
  // a real symlink on disk, where the OS allows it, is only a worktree change
  let linked = false;
  try { rmSync(join(dir, "e.txt")); symlinkSync("a.txt", join(dir, "e.txt")); linked = true; } catch {}
  if (linked) await walk(dir, [["a symlink in the worktree", () => {}, "same"]]);
});

test("submodules: staged, moved, dirty, and with ignore settings", async () => {
  const sub = newRepo("subsrc");
  const dir = newRepo("sup");
  const subDir = join(dir, "mod");
  await walk(dir, [
    ["add a submodule", () => run(dir, "submodule", "add", "-q", sub.replace(/\\/g, "/"), "mod"), "changed"],
    ["commit it", () => run(dir, "commit", "-qm", "add mod"), "changed"],
    ["dirty the submodule", () => write(subDir, "a.txt", "dirty\n"), "same"],
    ["untracked file in the submodule", () => write(subDir, "extra.txt", "x\n"), "same"],
    ["move the submodule and stage it", () => {
      run(subDir, "config", "user.email", "t@example.com");
      run(subDir, "config", "user.name", "Token");
      run(subDir, "commit", "-qam", "move");
      run(dir, "add", "mod");
    }, "changed"],
    ["commit the move", () => run(dir, "commit", "-qm", "moved"), "changed"],
  ]);
  for (const key of ["diff.ignoreSubmodules", "submodule.mod.ignore"]) {
    run(dir, "config", key, "all");
    await walk(dir, [
      [`move the submodule again with ${key}=all`, () => {
        write(subDir, "n.txt", `${key}\n`);
        run(subDir, "add", "-A");
        run(subDir, "commit", "-qm", `again ${key}`);
        run(dir, "add", "mod");
      }, undefined, { stricter: true }],
      [`commit it with ${key}=all`, () => run(dir, "commit", "-qm", "moved"), "changed"],
    ]);
    run(dir, "config", "--unset", key);
  }
});

test("every unmerged code, and resolving it", async () => {
  const dir = newRepo("unmerged");
  const set = (path, stages) => { run(dir, "update-index", "--force-remove", "--", path); indexInfo(dir, stages.map(([stage, text]) => ["100644", blob(dir, text), String(stage), path])); };
  const codes = {
    "dd.txt": [[1, "base\n"]],
    "au.txt": [[2, "ours\n"]],
    "ud.txt": [[1, "base\n"], [2, "ours\n"]],
    "ua.txt": [[3, "theirs\n"]],
    "du.txt": [[1, "base\n"], [3, "theirs\n"]],
    "aa.txt": [[2, "ours\n"], [3, "theirs\n"]],
    "uu.txt": [[1, "base\n"], [2, "ours\n"], [3, "theirs\n"]],
  };
  const expected = { "dd.txt": "DD", "au.txt": "AU", "ud.txt": "UD", "ua.txt": "UA", "du.txt": "DU", "aa.txt": "AA", "uu.txt": "UU" };
  await walk(dir, Object.entries(codes).map(([path, stages]) => [`conflict ${path}`, () => set(path, stages), "changed"]));
  const changes = await readChanges(repoOf(dir));
  for (const [path, xy] of Object.entries(expected)) {
    assert.equal(changes.entries.find((e) => e.path === path)?.conflict, xy, path);
  }
  await walk(dir, Object.keys(codes).map((path) => [`resolve ${path}`, () => {
    if (path === "dd.txt" || path === "du.txt" || path === "ud.txt") run(dir, "rm", "-q", "--cached", "--", path);
    else { write(dir, path, "resolved\n"); run(dir, "add", "--", path); }
  }, "changed"]));
  // rewriting one stage of a conflict is something only the new token sees
  set("uu.txt", [[1, "base\n"], [2, "ours\n"], [3, "theirs\n"]]);
  const before = await newToken(dir);
  set("uu.txt", [[1, "base\n"], [2, "ours 2\n"], [3, "theirs\n"]]);
  const after = await newToken(dir);
  assert.notEqual(after, before);
  write(dir, "uu.txt", "worktree edit of a conflict\n");
  assert.equal(await newToken(dir), after, "a worktree edit of an unmerged file is not part of the token");
});

test("an unborn branch with staged files", async () => {
  const dir = newRepo("unborn", { commit: false });
  await walk(dir, [
    ["stage a file", () => { write(dir, "a.txt", "a\n"); run(dir, "add", "a.txt"); }, "changed"],
    ["stage another", () => { write(dir, "b.txt", "b\n"); run(dir, "add", "b.txt"); }, "changed"],
    ["edit unstaged", () => write(dir, "b.txt", "b2\n"), "same"],
    ["restage with other content", () => run(dir, "add", "b.txt"), "changed"],
    ["unstage one", () => run(dir, "rm", "-q", "--cached", "a.txt"), "changed"],
    ["first commit", () => run(dir, "commit", "-qm", "first"), "changed"],
  ]);
});

test("HEAD moved with the same index, and different indexes with the same paths", async () => {
  const dir = newRepo("head");
  await walk(dir, [
    ["an empty commit", () => run(dir, "commit", "-q", "--allow-empty", "-m", "empty"), "changed"],
    ["soft reset back", () => run(dir, "reset", "-q", "--soft", "HEAD~1"), "changed"],
  ]);
  const other = mkdtempSync(join(fixtures, "clone-"));
  run(fixtures, "clone", "-q", dir, other);
  write(dir, "a.txt", body("a", "one")); run(dir, "add", "a.txt");
  write(other, "a.txt", body("a", "two")); run(other, "add", "a.txt");
  assert.equal(run(dir, "rev-parse", "HEAD"), run(other, "rev-parse", "HEAD"));
  assert.notEqual(oldToken(dir), oldToken(other));
  assert.notEqual(await newToken(dir), await newToken(other));
  write(other, "a.txt", body("a", "one")); run(other, "add", "a.txt");
  assert.equal(oldToken(dir), oldToken(other));
  assert.equal(await newToken(dir), await newToken(other));
});

test("unusual paths", async () => {
  const dir = newRepo("paths");
  const names = ["sp ace.txt", process.platform === "win32" ? "q'uote.txt" : "q\"uote.txt", "\u00FCn\u00EFc\u00F6d\u00E9 \u2603.txt", "-dash.txt", "dir with space/in side.txt"];
  // Windows refuses these in a path even through the index.
  if (process.platform !== "win32") names.push("new\nline.txt", "tab\tname.txt", "back\\slash.txt");
  const steps = names.map((name, i) => [`stage ${JSON.stringify(name)}`, () => indexInfo(dir, [["100644", blob(dir, `content ${i}\n`), "0", name]]), "changed"]);
  steps.push(["restage them with other content", () => indexInfo(dir, names.map((name, i) => ["100644", blob(dir, `other ${i}\n`), "0", name])), "changed"]);
  await walk(dir, steps);
  const changes = await readChanges(repoOf(dir));
  for (const name of names) assert.ok(changes.entries.some((e) => e.key === `staged:${name}`), `row for ${JSON.stringify(name)}`);
  // equal indexes give equal tokens
  const a = newRepo("same-a"), b = newRepo("same-b");
  for (const repo of [a, b]) indexInfo(repo, [["100644", blob(repo, "x\n"), "0", "one two"], ["100644", blob(repo, "y\n"), "0", "three"]]);
  assert.equal((await newToken(a)).split("\n").slice(1).join("\n"), (await newToken(b)).split("\n").slice(1).join("\n"));
  // a path that holds a space and a path that looks like the next record do not run together
  indexInfo(a, [["100644", blob(a, "z\n"), "0", "one two"]]);
  indexInfo(b, [["100644", blob(b, "z\n"), "0", "one"], ["100644", blob(b, "z\n"), "0", "two"]]);
  assert.notEqual(await newToken(a), await newToken(b));
});

test("the same steps in a linked worktree", async () => {
  const dir = newRepo("main-wt");
  const linked = join(fixtures, "linked-wt");
  run(dir, "worktree", "add", "-q", "-b", "side", linked);
  assert.notEqual(repoOf(linked).gitDir, repoOf(dir).gitDir);
  await walk(linked, [
    ["stage a modification", () => { write(linked, "a.txt", body("a", "wt")); run(linked, "add", "a.txt"); }, "changed"],
    ["stage a rename", () => run(linked, "mv", "b.txt", "b2.txt"), "changed"],
    ["unstaged edit", () => write(linked, "b2.txt", "edit\n"), "same"],
    ["the main worktree stages something", () => { write(dir, "d.txt", "main\n"); run(dir, "add", "d.txt"); }, "same"],
  ]);
});

test("counts: readChanges is one process, staging one file about five", async () => {
  const dir = newRepo("counts");
  write(dir, "a.txt", body("a", "x"));
  globalThis.__gitCalls.length = 0;
  const changes = await readChanges(repoOf(dir));
  assert.equal(globalThis.__gitCalls.length, 1);
  assert.ok(globalThis.__gitCalls[0].includes("status"));
  globalThis.__gitCalls.length = 0;
  const result = await writeChanges(repoOf(dir), changes.review, "stage", [changes.entries.find((e) => e.key === "unstaged:a.txt")], "");
  assert.equal(result.ok, true, result.message);
  const verbs = globalThis.__gitCalls.map((args) => args.filter((x) => !x.startsWith("-") && !x.includes("=")).slice(0, 2).join(" "));
  console.log(`staging one file started ${verbs.length} processes: ${verbs.join(" | ")}`);
  assert.ok(verbs.length <= 5, verbs.join(" | "));
});

test("a review without its token, as restored from the cache, is refused as stale", async () => {
  const dir = newRepo("restored");
  write(dir, "a.txt", body("a", "x"));
  const changes = await readChanges(repoOf(dir));
  const restored = JSON.parse(JSON.stringify({ ...changes.review, staged: undefined }));
  assert.equal("staged" in restored, false);
  const entries = [changes.entries.find((e) => e.key === "unstaged:a.txt")];
  const result = await writeChanges(repoOf(dir), restored, "stage", entries, "");
  assert.equal(result.ok, false);
  assert.equal(result.code, "stale");
  assert.equal(run(dir, "diff", "--cached", "--name-only"), "");
  const ok = await writeChanges(repoOf(dir), changes.review, "stage", entries, "");
  assert.equal(ok.ok, true, ok.message);
});

// ---- operations ------------------------------------------------------------

function diverged(name) {
  const dir = newRepo(name);
  write(dir, "c.txt", "base\n"); run(dir, "add", "-A"); run(dir, "commit", "-qm", "c base");
  run(dir, "checkout", "-q", "-b", "other");
  write(dir, "c.txt", "other\n"); run(dir, "commit", "-qam", "other");
  run(dir, "checkout", "-q", "main");
  write(dir, "c.txt", "main\n"); run(dir, "commit", "-qam", "main");
  return dir;
}

const OPERATIONS = {
  merge: { start: (d) => run(d, "merge", "other"), clear: (d) => run(d, "merge", "--abort"), name: "merge" },
  "cherry-pick": { start: (d) => run(d, "cherry-pick", "other"), clear: (d) => run(d, "cherry-pick", "--abort"), name: "cherry-pick" },
  revert: { start: (d) => run(d, "revert", "HEAD~1"), clear: (d) => run(d, "revert", "--abort"), name: "revert" },
  "rebase (merge backend)": { start: (d) => run(d, "rebase", "other"), clear: (d) => run(d, "rebase", "--abort"), name: "rebase" },
  "rebase -i": { start: (d) => run(d, "rebase", "-i", "other"), clear: (d) => run(d, "rebase", "--abort"), name: "rebase" },
  "rebase --apply": { start: (d) => run(d, "rebase", "--apply", "other"), clear: (d) => run(d, "rebase", "--abort"), name: "rebase" },
  am: {
    start: (d) => {
      const patch = join(dirname(d), `${Math.random().toString(36).slice(2)}.patch`);
      writeFileSync(patch, run(d, "format-patch", "-1", "other", "--stdout"));
      run(d, "am", patch);
    },
    clear: (d) => run(d, "am", "--abort"),
    name: "am",
  },
};

for (const [label, op] of Object.entries(OPERATIONS)) {
  for (const where of ["main", "linked"]) {
    test(`${label} is detected and cleared in the ${where} worktree`, async () => {
      const base = diverged(`op-${where}`);
      let dir = base;
      if (where === "linked") {
        dir = join(fixtures, `op-linked-${Math.random().toString(36).slice(2)}`);
        run(base, "worktree", "add", "-q", "-b", "wt", dir, "main");
      }
      const repo = repoOf(dir);
      assert.equal(await detectOperation(repo), null);
      try { op.start(dir); } catch { /* the operation stops on its conflict */ }
      const during = await readChanges(repo);
      assert.equal(during.operation?.name, op.name);
      assert.equal(during.canCommit, false);
      // the other worktree is unaffected
      if (where === "linked") assert.equal(await detectOperation(repoOf(base)), null);
      op.clear(dir);
      assert.equal((await readChanges(repo)).operation, null);
    });
  }
}

test("an empty state file counts as present, a missing folder as absent", async () => {
  const dir = newRepo("empty-state");
  const repo = repoOf(dir);
  const gitDir = repo.gitDir;
  assert.equal(await detectOperation(repo), null);
  write(gitDir, "MERGE_HEAD", "");
  assert.equal((await detectOperation(repo))?.name, "merge");
  rmSync(join(gitDir, "MERGE_HEAD"));
  write(gitDir, "rebase-merge/head-name", "");
  assert.equal((await detectOperation(repo))?.name, "rebase");
  rmSync(join(gitDir, "rebase-merge"), { recursive: true });
  write(gitDir, "rebase-apply/next", "");
  assert.equal((await detectOperation(repo))?.name, "rebase");
  write(gitDir, "rebase-apply/applying", "");
  assert.equal((await detectOperation(repo))?.name, "am");
  rmSync(join(gitDir, "rebase-apply"), { recursive: true });
  write(gitDir, "CHERRY_PICK_HEAD", "");
  assert.equal((await detectOperation(repo))?.name, "cherry-pick");
  rmSync(join(gitDir, "CHERRY_PICK_HEAD"));
  write(gitDir, "REVERT_HEAD", "");
  assert.equal((await detectOperation(repo))?.name, "revert");
  rmSync(join(gitDir, "REVERT_HEAD"));
  // precedence: rebase first, then merge, cherry-pick, revert. A rebase that
  // stops inside a replayed merge (rebase --rebase-merges) also has MERGE_HEAD,
  // and aborting only the merge would leave the rebase running (V2).
  for (const f of ["REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge/head-name", "MERGE_HEAD"]) write(gitDir, f, "");
  assert.equal((await detectOperation(repo))?.name, "rebase");
  rmSync(join(gitDir, "rebase-merge"), { recursive: true });
  assert.equal((await detectOperation(repo))?.name, "merge");
  rmSync(join(gitDir, "MERGE_HEAD"));
  assert.equal((await detectOperation(repo))?.name, "cherry-pick");
  rmSync(join(gitDir, "CHERRY_PICK_HEAD"));
  assert.equal((await detectOperation(repo))?.name, "revert");
  rmSync(join(gitDir, "REVERT_HEAD"));
  assert.equal(await detectOperation(repo), null);
});

// A sequence (two picks or two reverts) whose conflicted first step was
// resolved and committed by hand: Git clears the operation's HEAD file but
// keeps the sequencer, so only sequencer/todo names it (V3).
function sequencedPick(name) {
  const dir = newRepo(name, { commit: false });
  write(dir, "c.txt", "base\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "c base");
  run(dir, "checkout", "-q", "-b", "other");
  write(dir, "c.txt", "one\n");
  run(dir, "commit", "-qam", "one");
  write(dir, "c.txt", "two\n");
  run(dir, "commit", "-qam", "two");
  const first = run(dir, "rev-parse", "HEAD~1").trim();
  const second = run(dir, "rev-parse", "HEAD").trim();
  run(dir, "checkout", "-q", "main");
  write(dir, "c.txt", "main\n");
  run(dir, "commit", "-qam", "main");
  return { dir, first, second };
}

test("a cherry-pick sequence whose step was committed by hand is still a cherry-pick", async () => {
  const { dir, first, second } = sequencedPick("seq-pick");
  const repo = repoOf(dir);
  tryRun(dir, "cherry-pick", first, second); // stops on the first conflict
  assert.ok(existsSync(join(repo.gitDir, "CHERRY_PICK_HEAD")), "the conflict is live");
  write(dir, "c.txt", "one\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "one by hand"); // by hand, not --continue
  assert.ok(!existsSync(join(repo.gitDir, "CHERRY_PICK_HEAD")), "the HEAD file is gone (V3)");
  assert.ok(existsSync(join(repo.gitDir, "sequencer/todo")), "the sequencer is still there");
  assert.equal((await detectOperation(repo))?.name, "cherry-pick");
  const during = await readChanges(repo);
  assert.equal(during.operation?.name, "cherry-pick");
  assert.equal(during.canCommit, false);
  run(dir, "cherry-pick", "--quit");
  assert.equal((await readChanges(repo)).operation, null);
});

test("a revert sequence whose step was committed by hand is still a revert", async () => {
  const dir = newRepo("seq-revert", { commit: false });
  write(dir, "c.txt", "base\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "c0");
  write(dir, "c.txt", "a\n");
  run(dir, "commit", "-qam", "A");
  write(dir, "c.txt", "b\n");
  run(dir, "commit", "-qam", "B");
  const b = run(dir, "rev-parse", "HEAD").trim();
  write(dir, "c.txt", "c\n");
  run(dir, "commit", "-qam", "C");
  const a = run(dir, "rev-parse", `${b}~1`).trim();
  const repo = repoOf(dir);
  tryRun(dir, "revert", "--no-edit", b, a); // reverting B conflicts with C
  assert.ok(existsSync(join(repo.gitDir, "REVERT_HEAD")), "the conflict is live");
  write(dir, "c.txt", "resolved\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "B reverted by hand");
  assert.ok(!existsSync(join(repo.gitDir, "REVERT_HEAD")), "the HEAD file is gone (V3)");
  assert.ok(existsSync(join(repo.gitDir, "sequencer/todo")), "the sequencer is still there");
  assert.equal((await detectOperation(repo))?.name, "revert");
  const during = await readChanges(repo);
  assert.equal(during.operation?.name, "revert");
  assert.equal(during.canCommit, false);
  run(dir, "revert", "--quit");
  assert.equal((await readChanges(repo)).operation, null);
});

test("a sequencer todo that cannot be read still blocks committing", async () => {
  const { dir, first, second } = sequencedPick("seq-unreadable");
  const repo = repoOf(dir);
  tryRun(dir, "cherry-pick", first, second);
  write(dir, "c.txt", "one\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "one by hand");
  try {
    // A commit subject that is not UTF-8 makes the host's read fail; the
    // sequence is still there, so it counts as present without guessing
    // which of the two kinds it is.
    globalThis.__gcReadFail = (path) => (path.endsWith("sequencer/todo") ? "not UTF-8" : null);
    const op = await detectOperation(repo);
    const during = await readChanges(repo);
    assert.equal(during.operation?.name, op?.name);
    assert.equal(during.canCommit, false);
    assert.ok(op?.label.includes("cherry-pick"), op?.label);
  } finally {
    globalThis.__gcReadFail = null;
  }
  assert.equal((await detectOperation(repo))?.name, "cherry-pick");
  run(dir, "cherry-pick", "--quit");
});

test("a rebase --rebase-merges stop inside a merge is a rebase, not a merge", async () => {
  const dir = newRepo("rebase-merges", { commit: false });
  // Three lines: main rewrites l1, side rewrites l3, feature rewrites l3 too,
  // so the replayed merge (ours against the relabelled side, based at main's
  // tip) conflicts on l3 while every replayed pick stays clean.
  write(dir, "f.txt", "l1 base\nl2 base\nl3 base\n");
  write(dir, "g.txt", "base\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "base");
  run(dir, "checkout", "-q", "-b", "side");
  write(dir, "f.txt", "l1 base\nl2 base\nl3 side\n");
  run(dir, "commit", "-qam", "side");
  // feature starts at the base, not on side, so merging side is a true merge
  run(dir, "checkout", "-q", "main");
  run(dir, "checkout", "-q", "-b", "feature");
  write(dir, "f.txt", "l1 base\nl2 base\nl3 feature\n");
  write(dir, "g.txt", "feature\n");
  run(dir, "commit", "-qam", "feature");
  // That merge conflicts on l3 as well; take side's side so the merge commit
  // exists - what matters below is the merge the rebase replays.
  tryRun(dir, "merge", "--no-edit", "side");
  write(dir, "f.txt", "l1 base\nl2 base\nl3 side\n");
  run(dir, "add", "-A");
  run(dir, "commit", "-qm", "merge side");
  run(dir, "checkout", "-q", "main");
  write(dir, "f.txt", "l1 main\nl2 base\nl3 base\n");
  run(dir, "commit", "-qam", "main");
  run(dir, "checkout", "-q", "feature");
  const repo = repoOf(dir);
  tryRun(dir, "rebase", "--rebase-merges", "main"); // stops inside the replayed merge
  assert.ok(existsSync(join(repo.gitDir, "MERGE_HEAD")), "a merge is in progress");
  assert.ok(existsSync(join(repo.gitDir, "rebase-merge/head-name")), "inside a rebase too (V2)");
  assert.equal((await detectOperation(repo))?.name, "rebase");
  const during = await readChanges(repo);
  assert.equal(during.operation?.name, "rebase");
  assert.equal(during.canCommit, false);
  run(dir, "rebase", "--abort");
  assert.equal((await readChanges(repo)).operation, null);
});

test("a Git directory given relative to the root is read from the root", async () => {
  const dir = newRepo("relative");
  write(join(dir, ".git"), "MERGE_HEAD", "");
  assert.equal((await detectOperation({ root: dir, gitDir: ".git" }))?.name, "merge");
});

test("a reftable repository's CHERRY_PICK_HEAD and REVERT_HEAD are resolved through Git, not files", async () => {
  const dir = newRepo("reftable");
  const gitDir = repoOf(dir).gitDir;
  const head = run(dir, "rev-parse", "HEAD").trim();
  // Git 2.42 cannot create a reftable repository: the refs stay files, and
  // the file reads are told they are missing, as under reftable.
  globalThis.__gcReadMissing = (path) => /(CHERRY_PICK|REVERT)_HEAD$/.test(path);
  try {
    for (const name of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      write(gitDir, name, head + "\n");
      assert.equal(await detectOperation({ root: dir, gitDir }), null, `${name}: the files backend reads files only`);
      write(join(gitDir, "reftable"), "tables.list", "");
      const op = await detectOperation({ root: dir, gitDir });
      assert.equal(op?.name, name === "REVERT_HEAD" ? "revert" : "cherry-pick", name);
      assert.equal(op.target, head);
      rmSync(join(gitDir, "reftable"), { recursive: true });
      rmSync(join(gitDir, name));
    }
  } finally { globalThis.__gcReadMissing = null; }
});

test("a reftable repository's ORIG_HEAD for am is resolved through Git when the file is missing", async () => {
  const dir = newRepo("reftable-am");
  const gitDir = repoOf(dir).gitDir;
  const head = run(dir, "rev-parse", "HEAD").trim();
  // ORIG_HEAD stays a file under Git 2.42; the read is told it is missing.
  write(gitDir, "ORIG_HEAD", head + "\n");
  write(join(gitDir, "rebase-apply"), "next", "1\n");
  write(join(gitDir, "rebase-apply"), "last", "2\n");
  write(join(gitDir, "rebase-apply"), "applying", "");
  globalThis.__gcReadMissing = (path) => /ORIG_HEAD$/.test(path);
  try {
    let op = await detectOperation({ root: dir, gitDir });
    assert.equal(op?.name, "am");
    assert.equal(op.startHead, null, "the files backend reads the file only");
    write(join(gitDir, "reftable"), "tables.list", "");
    op = await detectOperation({ root: dir, gitDir });
    assert.equal(op?.name, "am");
    assert.equal(op.startHead, head);
  } finally {
    globalThis.__gcReadMissing = null;
    rmSync(join(gitDir, "reftable"), { recursive: true, force: true });
    rmSync(join(gitDir, "rebase-apply"), { recursive: true, force: true });
  }
});

test("a Git directory is accepted in forward-slash, backslash and relative forms", async () => {
  const dir = newRepo("forms");
  const gitDir = repoOf(dir).gitDir;
  write(gitDir, "MERGE_HEAD", "");
  const back = gitDir.replace(/\//g, "\\");
  const forms = [gitDir, back, gitDir.replace(/\\/g, "/")];
  if (process.platform === "win32") forms.push(`\\\\?\\${back}`);
  for (const form of forms) {
    const seen = [];
    globalThis.__gcReadFail = (path) => { seen.push(path); return null; };
    const op = await detectOperation({ root: dir, gitDir: form });
    globalThis.__gcReadFail = null;
    assert.equal(op?.name, "merge", form);
    // an absolute form is never joined to the root
    assert.ok(seen.length === 7 && seen.every((p) => p.startsWith(form)), form);
  }
});

test("a rejected state-file read counts as present, for each file", async () => {
  const dir = newRepo("rejected");
  const repo = repoOf(dir);
  const expected = {
    "MERGE_HEAD": "merge", "CHERRY_PICK_HEAD": "cherry-pick", "REVERT_HEAD": "revert",
    "rebase-merge/head-name": "rebase", "rebase-apply/next": "rebase",
  };
  try {
    for (const [file, name] of Object.entries(expected)) {
      globalThis.__gcReadFail = (path) => (path.endsWith(`/${file}`) ? "locked" : null);
      assert.equal((await detectOperation(repo))?.name, name, file);
    }
    globalThis.__gcReadFail = (path) => (/rebase-apply\/(next|applying)$/.test(path) ? "locked" : null);
    assert.equal((await detectOperation(repo))?.name, "am");
  } finally {
    globalThis.__gcReadFail = null;
  }
  assert.equal(await detectOperation(repo), null);
});
