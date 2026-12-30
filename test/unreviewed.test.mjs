// No write may remove or overwrite a file the person did not review. Real Git
// in disposable repositories: ignored files in the way of a stash, edits that
// assume-unchanged hides, nested repositories, names that differ only in
// case, paths that became folders, odd names and settings, and selections
// too long for a Windows command line.
// Run: node --import ./test/stubs/hooks.mjs --test test/unreviewed.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";

globalThis.__gcAppHome = temp("gitstave-unreviewed-home-");
const { hiddenEditProblem, readChanges, restoreFileState, worktreePathProblem, worktreeState, writeChanges, writeCommitAction, writeRestoreFile } =
  await import("../mods/gitstave/changes.js");
const { applyStash, createStash, listStashes } = await import("../mods/gitstave/stashes.js");
const { writeSwitch } = await import("../mods/gitstave/branches.js");
const { readConflictDigest, readConflictPreview, readConflicts, writeConflict } = await import("../mods/gitstave/conflicts.js");
const { externalDiff } = await import("../mods/gitstave/ui/outside.js");
const { resolveRepo } = await import("../mods/gitstave/git.js");
after(cleanup);

const text = (dir, path) => readFileSync(join(dir, path), "utf8");
const ignore = (dir, rules) => write(dir, ".git/info/exclude", rules + "\n");
const remove = (dir, path) => rmSync(join(dir, path), { recursive: true });
const status = (dir) => sh(dir, ["status", "--porcelain"]);

function base(files = {}) {
  const dir = initRepo(temp("gitstave-unreviewed-"));
  const sha = commit(dir, "base", { files: { "a/b.txt": "one\n", keep: "k\n", z: "z\n", ...files } });
  return { dir, sha };
}

/** A branch "other" whose one commit writes `files`. */
function other(dir, files) {
  sh(dir, ["switch", "-qc", "other"]);
  const sha = commit(dir, "other", { files });
  sh(dir, ["switch", "-q", "main"]);
  return sha;
}

async function open(dir) {
  const repo = await resolveRepo(dir);
  return { repo, changes: await readChanges(repo) };
}
const keysOf = (changes) => changes.entries.map(({ key }) => key);

// The two spellings name one file only where the filesystem folds case.
const probe = temp("gitstave-unreviewed-case-");
write(probe, "case", "");
const foldsCase = existsSync(join(probe, "CASE"));
const onFolding = { skip: foldsCase ? false : "a case-sensitive filesystem keeps both files" };

// ---- Files in the way of a stash --------------------------------------------

const replaced = {
  "a tracked folder replaced by an ignored file": (dir) => {
    remove(dir, "a");
    write(dir, "a", "precious\n");
    ignore(dir, "/a");
    return "a";
  },
  "a tracked file replaced by a folder of ignored files": (dir) => {
    remove(dir, "keep");
    write(dir, "keep/x.ign", "precious\n");
    ignore(dir, "*.ign");
    return "keep/x.ign";
  },
  "a tracked file replaced by a folder that holds a repository": (dir) => {
    remove(dir, "keep");
    commit(initRepo(join(dir, "keep/nested")), "inner", { files: { inner: "precious\n" } });
    return "keep/nested/inner";
  },
  "the source of a staged rename replaced by a folder of ignored files": (dir) => {
    sh(dir, ["mv", "keep", "moved"]);
    write(dir, "keep/x.ign", "precious\n");
    ignore(dir, "*.ign");
    return "keep/x.ign";
  },
};
for (const [name, replace] of Object.entries(replaced)) {
  for (const via of ["Stash and reapply", "Stash"]) {
    test(`${via} refuses ${name}`, async () => {
      const { dir } = base();
      const targetSha = other(dir, { z: "other\n" });
      write(dir, "z", "mine\n");
      const place = replace(dir);
      const { repo, changes } = await open(dir);
      const saved = via === "Stash"
        ? await createStash(repo, changes.review, keysOf(changes).filter((key) => !key.endsWith("/")))
        : await writeSwitch(repo, { mode: "switch", name: "other", targetSha, head: repo.head, branch: repo.branch,
          review: changes.review, local: "stash" });
      assert.equal(saved.code, "stale", saved.message);
      assert.equal(text(dir, place), "precious\n");
      assert.equal(text(dir, "z"), "mine\n");
      assert.equal((await listStashes(repo)).list.length, 0);
      assert.equal(sh(dir, ["branch", "--show-current"]).trim(), "main");
    });
  }
}

// The switch goes ahead; Git cannot put the files back over the tracked
// paths, so the stash that saved them is kept.
test("Stash and reapply still saves untracked files in place of a tracked folder and file", async () => {
  const { dir } = base();
  const targetSha = other(dir, { z: "other\n" });
  remove(dir, "a");
  write(dir, "a", "a file\n");
  remove(dir, "keep");
  write(dir, "keep/new.txt", "new\n");
  const { repo, changes } = await open(dir);
  const saved = await writeSwitch(repo, { mode: "switch", name: "other", targetSha, head: repo.head, branch: repo.branch,
    review: changes.review, local: "stash" });
  assert.equal(saved.code, "git-error", saved.message);
  assert.match(saved.message, /Local changes are in the stash/);
  assert.equal(sh(dir, ["branch", "--show-current"]).trim(), "other");
  assert.ok(saved.stash?.oid, saved.message);
  assert.deepEqual((await listStashes(repo)).list.map((entry) => entry.oid), [saved.stash.oid], "the stash is kept");
  assert.equal(sh(dir, ["show", `${saved.stash.oid}^3:a`]), "a file\n");
  assert.equal(sh(dir, ["show", `${saved.stash.oid}^3:keep/new.txt`]), "new\n");
});

// Git alone decides here: the file may be one an earlier commit tracked.
test("Switch replaces an ignored file that the target tracks, as Git does", async () => {
  const { dir } = base();
  const targetSha = other(dir, { new: "theirs\n" });
  ignore(dir, "/new");
  write(dir, "new", "generated\n");
  const { repo } = await open(dir);
  const result = await writeSwitch(repo, { mode: "switch", name: "other", targetSha, head: repo.head, branch: repo.branch });
  assert.equal(result.code, "ok", result.message);
  assert.equal(text(dir, "new"), "theirs\n");
});

for (const [name, replace] of Object.entries(replaced)) {
  test(`Merge leaves ${name} alone when merge.autostash is on`, async () => {
    const { dir } = base();
    const sha = other(dir, { new: "theirs\n" });
    sh(dir, ["config", "merge.autostash", "true"]);
    write(dir, "z", "mine\n");
    const place = replace(dir);
    const { repo, changes } = await open(dir);
    const result = await writeCommitAction(repo, "merge", { sha, ref: "refs/heads/other", head: repo.head, branch: repo.branch,
      review: changes.review });
    assert.equal(text(dir, place), "precious\n", result.message);
    assert.equal(text(dir, "z"), "mine\n");
    assert.equal((await listStashes(repo)).list.length, 0);
    assert.ok(result.code === "ok" || (result.code !== "unknown" && sh(dir, ["rev-parse", "HEAD"]).trim() === repo.head),
      `${result.code}: ${result.message}`);
  });
}

// ---- Edits that assume-unchanged hides -------------------------------------

const stashAll = (repo, changes) => createStash(repo, changes.review, keysOf(changes));
const hardReset = (repo) => writeCommitAction(repo, "reset", { sha: repo.head, mode: "hard", head: repo.head });
// A selection too long for a command line, with everything in it.
const longRows = (dir) => {
  const paths = many(700);
  commit(dir, "many", { files: Object.fromEntries(paths.map((path) => [path, "a\n"])) });
  for (const path of paths) write(dir, path, "b\n");
};
const resets = {
  "a stash of a long selection": [longRows, stashAll],
  "a stash with a staged deletion and working edits": [(dir) => {
    sh(dir, ["rm", "-q", "z"]);
    write(dir, "a/b.txt", "mine\n");
  }, stashAll],
  "Stash and reapply": [(dir) => write(dir, "z", "mine\n"), (repo, changes, dir) => writeSwitch(repo,
    { mode: "switch", name: "other", targetSha: sh(dir, ["rev-parse", "other"]).trim(), head: repo.head, branch: repo.branch,
      review: changes.review, local: "stash" })],
  "a hard reset": [(dir) => write(dir, "z", "mine\n"), hardReset],
};
for (const [name, [edit, run]] of Object.entries(resets)) {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    test(`${name} keeps the edits that ${flag} hides`, async () => {
      const { dir } = base();
      other(dir, { other: "o\n" });
      edit(dir);
      sh(dir, ["update-index", flag, "keep"]);
      write(dir, "keep", "precious\n");
      const { repo, changes } = await open(dir);
      const first = await run(repo, changes, dir);
      assert.equal(first.code, flag === "--skip-worktree" ? "ok" : "stale", first.message);
      assert.equal(text(dir, "keep"), "precious\n");
      if (flag === "--skip-worktree") return;
      assert.match(first.message, /keep/);
      assert.equal((await listStashes(repo)).list.length, 0);
      write(dir, "keep", "k\n");
      const retried = await run(repo, changes, dir);
      assert.equal(retried.code, "ok", retried.message);
    });
  }
}

test("a stash of few paths, and a staged one, leave edits of assume-unchanged files alone", async () => {
  const { dir } = base();
  sh(dir, ["update-index", "--assume-unchanged", "keep"]);
  write(dir, "keep", "precious\n");
  write(dir, "z", "mine\n");
  let { repo, changes } = await open(dir);
  let saved = await stashAll(repo, changes);
  assert.equal(saved.code, "ok", saved.message);
  sh(dir, ["rm", "-q", "z"]);
  ({ repo, changes } = await open(dir));
  saved = await stashAll(repo, changes);
  assert.equal(saved.code, "ok", saved.message);
  assert.equal(text(dir, "keep"), "precious\n");
  assert.equal((await listStashes(repo)).list.length, 2);
});

for (const [name, change] of Object.entries({
  "deleted": (dir) => remove(dir, "keep"),
  "replaced by a folder": (dir) => { remove(dir, "keep"); write(dir, "keep/x", "precious\n"); },
})) {
  test(`a hard reset refuses an assume-unchanged file that was ${name}`, async () => {
    const { dir } = base();
    sh(dir, ["update-index", "--assume-unchanged", "keep"]);
    change(dir);
    const { repo } = await open(dir);
    const refused = await hardReset(repo);
    assert.equal(refused.code, "stale", refused.message);
    assert.match(refused.message, /keep/);
  });
}

test("the hidden-edit check takes one process without marked files, and knows line endings and odd names", async () => {
  const { dir } = base({ "k=/y.txt": "y\n", crlf: "one\r\n", lf: "one\n" });
  const repo = await resolveRepo(dir);
  globalThis.__gcExecCalls = [];
  try {
    assert.equal(await hiddenEditProblem(repo, "Resetting"), null);
    assert.equal(globalThis.__gcExecCalls.length, 1);
  } finally {
    delete globalThis.__gcExecCalls;
  }
  sh(dir, ["config", "core.autocrlf", "true"]);
  sh(dir, ["update-index", "--assume-unchanged", "k=/y.txt", "crlf", "lf", "keep", "a/b.txt"]);
  write(dir, "keep", "k\r\n");
  write(dir, "k=/y.txt", "y\r\n");
  assert.equal(await hiddenEditProblem(repo, "Resetting"), null);
  write(dir, "k=/y.txt", "edited\r\n");
  assert.match(await hiddenEditProblem(repo, "Resetting"), /k=\/y\.txt/);
});

// ---- What stash Apply replaces ---------------------------------------------

/** A stash that writes `path`, which HEAD no longer has. */
function stashed(path, content = "stashed\n", autocrlf = "false") {
  const { dir } = base({ [path]: "before\n" });
  sh(dir, ["config", "core.autocrlf", autocrlf]);
  write(dir, path, content);
  sh(dir, ["stash", "-q"]);
  sh(dir, ["rm", "-q", path]);
  commit(dir, "gone");
  return dir;
}
async function apply(dir) {
  const { repo } = await open(dir);
  return applyStash(repo, (await listStashes(repo)).list[0]);
}

for (const [content, autocrlf] of [["stashed\n", "false"], ["stashed\r\n", "true"]]) {
  test(`stash Apply takes an ignored file that already is what it writes (autocrlf ${autocrlf})`, async () => {
    const dir = stashed("out/k=/y.txt", content, autocrlf);
    ignore(dir, "/out");
    write(dir, "out/k=/y.txt", content);
    const result = await apply(dir);
    assert.notEqual(result.code, "stale", result.message);
    assert.equal(text(dir, "out/k=/y.txt"), content);
    sh(dir, ["reset", "-q", "--hard"]);
    write(dir, "out/k=/y.txt", "precious\n");
    const refused = await apply(dir);
    assert.equal(refused.code, "stale", refused.message);
    assert.equal(text(dir, "out/k=/y.txt"), "precious\n");
  });
}

test("stash Apply takes the ignored folder of a gitlink it writes, but no file in its place", async () => {
  const { dir } = base();
  const inner = initRepo(join(dir, "ext/lib"));
  commit(inner, "one", { files: { inner: "1\n" } });
  sh(dir, ["add", "ext/lib"]);
  sh(dir, ["commit", "-qm", "gitlink"]);
  commit(inner, "two", { files: { inner: "2\n" } });
  // Git stashes no gitlink alone.
  write(dir, "z", "mine\n");
  sh(dir, ["add", "ext/lib", "z"]);
  sh(dir, ["stash", "-q"]);
  sh(dir, ["rm", "-q", "--cached", "ext/lib"]);
  sh(dir, ["commit", "-qm", "gone"]);
  ignore(dir, "/ext");
  const result = await apply(dir);
  assert.notEqual(result.code, "stale", result.message);
  assert.equal(text(dir, "ext/lib/inner"), "2\n");
  sh(dir, ["reset", "-q", "--hard"]);
  remove(dir, "ext/lib");
  write(dir, "ext/lib", "precious\n");
  const refused = await apply(dir);
  assert.equal(refused.code, "stale", refused.message);
  assert.equal(text(dir, "ext/lib"), "precious\n");
});

/** Puts a repository at "tool". */
const nestedKinds = {
  "clone": (dir) => commit(initRepo(join(dir, "tool")), "inner", { files: { inner: "1\n" } }),
  "linked worktree": (dir) => sh(dir, ["worktree", "add", "-q", "--detach", "tool"]),
  "repository without commits": (dir) => initRepo(join(dir, "tool")),
};
for (const [kind, nest] of Object.entries(nestedKinds)) {
  for (const place of ["tool/.env", "tool/.env/file"]) {
    test(`stash Apply refuses to overwrite ${place} in a nested ${kind}`, async () => {
      const dir = stashed("tool/.env");
      nest(dir);
      ignore(dir, ".env");
      write(dir, place, "precious\n");
      const refused = await apply(dir);
      assert.equal(refused.code, "stale", refused.message);
      assert.equal(text(dir, place), "precious\n");
    });
  }
}

test("stash Apply takes a path below a nested repository with nothing there, or with its own content", async () => {
  for (const content of [null, "stashed\n"]) {
    const dir = stashed("tool/.env");
    nestedKinds.clone(dir);
    if (content) write(dir, "tool/.env", content);
    const result = await apply(dir);
    assert.notEqual(result.code, "stale", result.message);
  }
});

test("stash Apply refuses a nested repository in place of a file it writes", async () => {
  const dir = stashed("tool");
  initRepo(join(dir, "tool"));
  ignore(dir, ".env");
  write(dir, "tool/.env", "precious\n");
  const refused = await apply(dir);
  assert.equal(refused.code, "stale", refused.message);
  assert.equal(text(dir, "tool/.env"), "precious\n");
});

// ---- What is on disk, whatever the spelling --------------------------------

for (const [name, setup] of Object.entries({
  "a/b.txt while the folder is A": (dir) => {
    sh(dir, ["mv", "a", "tmp"]);
    sh(dir, ["mv", "tmp", "A"]);
    commit(dir, "case");
    write(dir, "A/b.txt", "precious\n");
    return ["a/b.txt", "A/b.txt"];
  },
  "keep while the file is KEEP": (dir) => {
    sh(dir, ["mv", "keep", "KEEP"]);
    commit(dir, "case");
    write(dir, "KEEP", "precious\n");
    return ["keep", "KEEP"];
  },
  "keep while KEEP is ignored": (dir) => {
    sh(dir, ["rm", "-q", "keep"]);
    commit(dir, "gone");
    ignore(dir, "/KEEP");
    write(dir, "KEEP", "precious\n");
    return ["keep", "KEEP"];
  },
})) {
  test(`Restore of ${name} asks before overwriting it`, onFolding, async () => {
    const { dir, sha } = base();
    const [path, place] = setup(dir);
    const { repo, changes } = await open(dir);
    const state = await restoreFileState(repo, path);
    assert.equal(state.dirty, true);
    const refused = await writeRestoreFile(repo, changes.review, sha, path, null, { fingerprint: state.fingerprint });
    assert.equal(refused.code, "dirty", refused.message);
    assert.equal(text(dir, place), "precious\n");
    const forced = await writeRestoreFile(repo, changes.review, sha, path, null, { fingerprint: state.fingerprint, force: true });
    assert.equal(forced.code, "ok", forced.message);
  });
}

for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
  test(`Restore asks before overwriting edits that ${flag} hides from the status`, async () => {
    const { dir, sha } = base();
    sh(dir, ["update-index", flag, "keep"]);
    write(dir, "keep", "precious\n");
    const { repo, changes } = await open(dir);
    assert.equal(changes.entries.length, 0);
    assert.equal((await restoreFileState(repo, "keep")).dirty, true);
    assert.equal((await restoreFileState(repo, "z")).dirty, false);
    const refused = await writeRestoreFile(repo, changes.review, sha, "keep");
    assert.equal(refused.code, "dirty");
  });
}

test("Restore of a file renamed on disk only in case still knows it is clean", onFolding, async () => {
  const { dir } = base();
  renameSync(join(dir, "keep"), join(dir, "KEEP"));
  const { repo, changes } = await open(dir);
  assert.deepEqual(changes.entries, []);
  assert.equal((await restoreFileState(repo, "keep")).dirty, false);
});

test("Discard refuses a row whose name on disk belongs to another file", onFolding, async () => {
  const { dir } = base();
  const id = sh(dir, ["hash-object", "-w", "a/b.txt"]).trim();
  sh(dir, ["-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", `100644,${id},KEEP`]);
  sh(dir, ["-c", "core.ignorecase=false", "commit", "-qm", "both names"]);
  remove(dir, "keep");
  write(dir, "KEEP", "precious\n");
  const { repo, changes } = await open(dir);
  const row = changes.groups.unstaged.find(({ path }) => path === "keep");
  const refused = await writeChanges(repo, changes.review, "discard", [row], "", null,
    { expected: await worktreeState(repo, ["keep"]) });
  assert.equal(refused.code, "stale", refused.message);
  assert.equal(text(dir, "KEEP"), "precious\n");
});

test("Discard restores a file renamed on disk only in case", onFolding, async () => {
  const { dir } = base();
  renameSync(join(dir, "keep"), join(dir, "KEEP"));
  write(dir, "KEEP", "edited\n");
  const { repo, changes } = await open(dir);
  const result = await writeChanges(repo, changes.review, "discard", changes.groups.unstaged, "", null,
    { expected: await worktreeState(repo, ["keep"]) });
  assert.equal(result.code, "ok", result.message);
  assert.equal(text(dir, "keep"), "k\n");
});

// Puts the index stages of a conflict on "keep", which is not on disk.
function conflict(stages) {
  const { dir } = base();
  sh(dir, ["rm", "-q", "keep"]);
  const lines = stages.map((stage) => {
    write(dir, "scratch", "stage " + stage + "\n");
    return `100644 ${sh(dir, ["hash-object", "-w", "scratch"]).trim()} ${stage}\tkeep`;
  });
  remove(dir, "scratch");
  const alias = 'alias.fixture=!f() { printf "%s\\n" "$@" | git update-index --index-info; }; f';
  sh(dir, ["-c", alias, "fixture", ...lines]);
  return dir;
}

test("conflict Undo refuses an ignored file whose name differs only in case", onFolding, async () => {
  const dir = conflict([2, 3]);
  ignore(dir, "/KEEP");
  write(dir, "keep", "resolved\n");
  sh(dir, ["add", "-f", "keep"]);
  sh(dir, ["rm", "-q", "-f", "keep"]);
  write(dir, "KEEP", "precious\n");
  const { repo, changes } = await open(dir);
  await assert.rejects(readConflictDigest(repo, { path: "keep" }), /KEEP/);
  const { keep: confirmed } = await worktreeState(repo, ["keep"]);
  const refused = await writeConflict(repo, changes.review, "keep", "undo", { confirmed });
  assert.equal(refused.code, "stale", refused.message);
  assert.equal(text(dir, "KEEP"), "precious\n");
  assert.equal(sh(dir, ["ls-files", "-u"]), "");
});

for (const action of ["side2", "delete"]) {
  test(`conflict ${action} refuses a tracked file whose name differs only in case`, onFolding, async () => {
    const dir = conflict(action === "delete" ? [1, 2] : [2, 3]);
    write(dir, "KEEP", "precious\n");
    const id = sh(dir, ["hash-object", "-w", "KEEP"]).trim();
    sh(dir, ["-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", `100644,${id},KEEP`]);
    const { repo, changes } = await open(dir);
    const [file] = await readConflicts(repo, changes, []);
    await assert.rejects(readConflictPreview(repo, file), /KEEP/);
    const { keep: confirmed } = await worktreeState(repo, ["keep"]);
    const refused = await writeConflict(repo, changes.review, "keep", action, { confirmed });
    assert.equal(refused.code, "stale", refused.message);
    assert.equal(text(dir, "KEEP"), "precious\n");
  });
}

for (const [path, place] of [["keep", "KEEP"], ["a/b.txt", "A/b.txt"], ["a/b.txt", "A"]]) {
  test(`stash Apply of ${path} refuses to overwrite the ignored ${place}`, onFolding, async () => {
    const { dir } = base();
    write(dir, path, "stashed\n");
    sh(dir, ["stash", "-q"]);
    sh(dir, ["rm", "-q", path]);
    commit(dir, "gone");
    ignore(dir, "KEEP\n/A");
    write(dir, place, "precious\n");
    const { repo } = await open(dir);
    const { list: [entry] } = await listStashes(repo);
    const refused = await applyStash(repo, entry);
    assert.equal(refused.code, "stale", refused.message);
    assert.equal(text(dir, place), "precious\n");
  });
}

// ---- A path that has become a folder ---------------------------------------

test("Stage and Unstage refuse a row that became a folder, and take it with the files inside", async () => {
  const { dir } = base();
  remove(dir, "keep");
  write(dir, "keep/secret", "s\n");
  const { repo, changes } = await open(dir);
  const refused = await writeChanges(repo, changes.review, "stage", ["unstaged:keep"]);
  assert.equal(refused.code, "stale", refused.message);
  assert.equal(sh(dir, ["diff", "--cached", "--name-only"]), "");
  const staged = await writeChanges(repo, changes.review, "stage", ["unstaged:keep", "unstaged:keep/secret"]);
  assert.equal(staged.code, "ok", staged.message);
  const unstaged = await writeChanges(repo, staged.changes.review, "unstage", ["staged:keep"]);
  assert.equal(unstaged.code, "stale", unstaged.message);
  assert.equal(sh(dir, ["show", ":keep/secret"]), "s\n");
});

test("Stage refuses a rename whose old name became a folder", async () => {
  const { dir } = base({ long: "line1\nline2\nline3\n" });
  renameSync(join(dir, "long"), join(dir, "renamed"));
  sh(dir, ["add", "-N", "renamed"]);
  write(dir, "long/secret", "s\n");
  const { repo, changes } = await open(dir);
  assert.equal(changes.review.unstagedRenames["unstaged:renamed"], "long");
  const refused = await writeChanges(repo, changes.review, "stage", ["unstaged:renamed"]);
  assert.equal(refused.code, "stale", refused.message);
  assert.equal(sh(dir, ["ls-files", "long/secret"]), "");
});

// ---- Many paths ------------------------------------------------------------

const folder = "src/components/some/nested/folder";
const many = (count) => Array.from({ length: count }, (_, i) => `${folder}/file-number-${i}.txt`);

for (const unborn of [false, true]) {
  test(`1,200 selected paths stage, unstage, discard and clean${unborn ? " before the first commit" : ""}`, async () => {
    const dir = unborn ? initRepo(temp("gitstave-unreviewed-")) : base().dir;
    const paths = many(1200);
    for (const path of paths) write(dir, path, "new\n");
    const { repo, changes } = await open(dir);
    let result = await writeChanges(repo, changes.review, "stage", keysOf(changes));
    assert.equal(result.code, "ok", result.message);
    assert.equal(result.changes.stagedCount, 1200);
    result = await writeChanges(repo, result.changes.review, "unstage", keysOf(result.changes));
    assert.equal(result.code, "ok", result.message);
    assert.equal(result.changes.untrackedCount, 1200);
    result = await writeChanges(repo, result.changes.review, "stage", keysOf(result.changes));
    for (const path of paths) write(dir, path, "edited\n");
    const edited = await readChanges(repo);
    result = await writeChanges(repo, edited.review, "discard", edited.groups.unstaged, "", null,
      { expected: await worktreeState(repo, paths) });
    assert.equal(result.code, "ok", result.message);
    assert.equal(text(dir, paths[1199]), "new\n");
    result = await writeChanges(repo, result.changes.review, "unstage", result.changes.groups.staged);
    result = await writeChanges(repo, result.changes.review, "discard", result.changes.groups.unstaged, "", null,
      { expected: await worktreeState(repo, paths) });
    assert.equal(result.code, "ok", result.message);
    assert.equal(existsSync(join(dir, paths[0])), false);
    assert.equal(result.changes.entries.length, 0);
  });
}

test("Ignore takes more rules than a command line holds", async () => {
  const { dir } = base();
  for (const path of many(140)) write(dir, path + "[".repeat(110), "new\n");
  const { repo, changes } = await open(dir);
  const result = await writeChanges(repo, changes.review, "ignore", keysOf(changes));
  assert.equal(result.code, "ok", result.message);
  assert.equal(result.changes.untrackedCount, 1, "only .gitignore itself");
});

test("a selection of 1,200 paths stashes, and one no command line can hold is refused", async () => {
  const { dir } = base({ "src/loose": "l\n" });
  const paths = many(1200);
  commit(dir, "many", { files: Object.fromEntries(paths.map((path) => [path, "a\n"])) });
  for (const path of [...paths, "src/loose"]) write(dir, path, "b\n");
  write(dir, folder + "/untracked", "u\n");
  const { repo, changes } = await open(dir);
  const all = keysOf(changes);
  const scattered = await createStash(repo, changes.review, all.filter((_, i) => i !== 5));
  assert.equal(scattered.code, "invalid", scattered.message);
  assert.equal((await listStashes(repo)).list.length, 0);
  assert.equal(sh(dir, ["diff", "--cached", "--name-only"]), "");
  const folderOnly = await createStash(repo, changes.review, all.filter((key) => key !== "unstaged:src/loose"));
  assert.equal(folderOnly.code, "ok", folderOnly.message);
  assert.equal(status(dir).trim(), "M src/loose");
  assert.equal(text(dir, paths[0]), "a\n");
  const applied = await applyStash(repo, (await listStashes(repo)).list[0]);
  assert.equal(applied.code, "ok", applied.message);
  const everything = await createStash(repo, applied.changes.review, keysOf(applied.changes));
  assert.equal(everything.code, "ok", everything.message);
  assert.equal(status(dir), "");
});

test("the path check refuses a name with a line break and says which", async () => {
  const { dir } = base();
  const problem = await worktreePathProblem(await resolveRepo(dir), ["plain.txt", "two\nlines.txt"]);
  assert.match(problem, /^"two\\nlines\.txt" has a line break in its name/);
  assert.match(await worktreePathProblem(await resolveRepo(dir), ["../out"]), /Invalid working-copy path/);
});

test("the path check lists each folder once, however many paths it holds", async () => {
  const { dir } = base();
  const paths = many(6000);
  write(dir, paths[0], "");
  globalThis.__gcExecCalls = [];
  try {
    assert.equal(await worktreePathProblem(await resolveRepo(dir), paths), null);
    const check = globalThis.__gcExecCalls.filter(({ args }) => args.includes("gitstave-file-paths"));
    assert.equal(check.length, 1);
    assert.ok(check[0].args.length < 30);
  } finally {
    delete globalThis.__gcExecCalls;
  }
});

test("working-copy digests keep missing files and odd names apart, without a process per file", async () => {
  const { dir } = base({ "-f": "dash\n", "\u00E9 x": "k\n" });
  const repo = await resolveRepo(dir);
  const state = await worktreeState(repo, ["keep", "gone", "-f", "z", "\u00E9 x"]);
  const id = (path) => sh(dir, ["hash-object", "--no-filters", "--", path]).trim();
  assert.deepEqual({ ...state }, { keep: id("keep"), gone: null, "-f": id("-f"), z: id("z"), "\u00E9 x": id("keep") });
  await assert.rejects(worktreeState(repo, ["keep", "a"]));
});

test("names that MSYS would rewrite reach Git as they are", async () => {
  const names = ["k=/y.txt", "-e/-f", "x=/usr/a", "-I/a"];
  const { dir } = base(Object.fromEntries(names.map((name) => [name, name + "\n"])));
  const repo = await resolveRepo(dir);
  const state = await worktreeState(repo, names);
  for (const name of names) assert.equal(state[name], sh(dir, ["rev-parse", ":" + name]).trim());
  for (const name of names) write(dir, name, "edited\n");
  const changes = await readChanges(repo);
  const result = await writeChanges(repo, changes.review, "discard", changes.groups.unstaged, "", null,
    { expected: await worktreeState(repo, names) });
  assert.equal(result.code, "ok", result.message);
  assert.equal(text(dir, "k=/y.txt"), "k=/y.txt\n");
});

for (const [name, files] of [["both sides", ["base\n", "theirs\n", "ours\n"]], ["one side", ["base\n", "theirs\n", null]]]) {
  test(`a conflict with ${name} on a name that MSYS would rewrite is known as generated`, async () => {
    const path = "k=/y.txt";
    const { dir } = base({ [path]: files[0] });
    other(dir, { [path]: files[1] });
    if (files[2]) write(dir, path, files[2]);
    else remove(dir, path);
    commit(dir, "ours");
    assert.throws(() => sh(dir, ["merge", "-q", "other"]));
    const { repo, changes } = await open(dir);
    const [file] = await readConflicts(repo, changes, []);
    const { digest } = await readConflictPreview(repo, file);
    const result = await writeConflict(repo, changes.review, path, "side3", { digest });
    assert.equal(result.code, "ok", result.message);
    assert.equal(text(dir, path), files[1]);
  });
}

test("the external diff reads the versions of a name that MSYS would rewrite", async () => {
  const { dir } = base({ "k=/y.txt": "y\n" });
  write(dir, "k=/y.txt", "edited\n");
  sh(dir, ["add", "-A"]);
  write(globalThis.__gcAppHome, "mods/gitstave/mod.json", JSON.stringify({ settings: { diffTool: "gitstave-no-such-tool" } }));
  const { repo, changes } = await open(dir);
  // Both versions are read before the tool is looked for.
  assert.match(await externalDiff(repo, changes.groups.staged[0]), /Could not find the configured|executable unavailable/);
});

// Stands in for an ls that goes by whether the variables are there. The shell
// of Git for Windows takes it from the environment.
test("the folder listing is read the same under settings that color or quote it", async () => {
  const { dir } = base({ "s p/\u00E9 x": "k\n" });
  const repo = await resolveRepo(dir);
  remove(dir, "s p/\u00E9 x");
  write(dir, "s p/\u00E9 x/inside", "i\n");
  const env = { CLICOLOR: "1", CLICOLOR_FORCE: "1", COLORTERM: "truecolor", LS_COLORS: "di=1", QUOTING_STYLE: "shell",
    "BASH_FUNC_ls%%": '() { if test -n "${CLICOLOR+x}${CLICOLOR_FORCE+x}${COLORTERM+x}${LS_COLORS+x}" || test "$LC_ALL" != C; '
      + 'then echo colored; else command ls "$@"; fi; }' };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    assert.match(await worktreePathProblem(repo, ["s p/\u00E9 x"]), /now a folder/);
  } finally {
    for (const key of Object.keys(env)) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
});

test("a folder that cannot be listed refuses only the paths that exist in it", async () => {
  const { dir } = base({ "locked/file": "f\n" });
  const repo = await resolveRepo(dir);
  const folder = join(dir, "locked");
  const windows = process.platform === "win32";
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  if (windows) execFileSync("icacls", [folder, "/deny", user + ":(RD)"]);
  else chmodSync(folder, 0o300);
  try {
    assert.throws(() => readdirSync(folder));
    assert.equal(await worktreePathProblem(repo, ["keep", "locked/new", "locked/a/b"]), null);
    assert.match(await worktreePathProblem(repo, ["keep", "locked/file"]), /Could not list locked/);
  } finally {
    if (windows) execFileSync("icacls", [folder, "/remove:d", user]);
    else chmodSync(folder, 0o700);
  }
});
