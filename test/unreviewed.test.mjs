// No write may remove or overwrite a file the person did not review. Real Git
// in disposable repositories: ignored files in the way of a write, names that
// differ only in case, paths that became folders, and selections too long
// for a Windows command line.
// Run: node --import ./test/stubs/hooks.mjs --test test/unreviewed.test.mjs
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";

globalThis.__gcAppHome = temp("gitstave-unreviewed-home-");
const { readChanges, restoreFileState, worktreePathProblem, worktreeState, writeChanges, writeCommitAction, writeRestoreFile } =
  await import("../changes.js");
const { applyStash, createStash, listStashes } = await import("../stashes.js");
const { writeBranch, writeSwitch } = await import("../branches.js");
const { writeRemote } = await import("../remote.js");
const { readConflictDigest, readConflictPreview, readConflicts, writeConflict } = await import("../conflicts.js");
const { resolveRepo } = await import("../git.js");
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

// ---- Every stash, and every command that checks a tree out -----------------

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
  for (const via of ["Stash and switch", "Stash"]) {
    test(`${via} refuses ${name}`, async () => {
      const { dir } = base();
      const targetSha = other(dir, { z: "other\n" });
      write(dir, "z", "mine\n");
      const place = replace(dir);
      const { repo, changes } = await open(dir);
      const saved = via === "Stash"
        ? await createStash(repo, changes.review, keysOf(changes).filter((key) => !key.endsWith("/")))
        : await writeSwitch(repo, { mode: "switch", name: "other", targetSha, head: repo.head, branch: repo.branch,
          review: changes.review, stash: true });
      assert.equal(saved.code, "stale", saved.message);
      assert.equal(text(dir, place), "precious\n");
      assert.equal(text(dir, "z"), "mine\n");
      assert.equal((await listStashes(repo)).list.length, 0);
      assert.equal(sh(dir, ["branch", "--show-current"]).trim(), "main");
    });
  }
}

test("Stash and switch still saves untracked files in place of a tracked folder and file", async () => {
  const { dir } = base();
  const targetSha = other(dir, { z: "other\n" });
  remove(dir, "a");
  write(dir, "a", "a file\n");
  remove(dir, "keep");
  write(dir, "keep/new.txt", "new\n");
  const { repo, changes } = await open(dir);
  const saved = await writeSwitch(repo, { mode: "switch", name: "other", targetSha, head: repo.head, branch: repo.branch,
    review: changes.review, stash: true });
  assert.equal(saved.code, "ok", saved.message);
  assert.equal(sh(dir, ["show", "stash@{0}^3:a"]), "a file\n");
  assert.equal(sh(dir, ["show", "stash@{0}^3:keep/new.txt"]), "new\n");
});

const toOther = (repo, sha, more) => writeSwitch(repo,
  { mode: "switch", name: "other", targetSha: sha, head: repo.head, branch: repo.branch, ...more });
const checkouts = {
  "Switch": toOther,
  "Stash and switch": (repo, sha) => toOther(repo, sha, { stash: true }),
  "Switch to a new branch": (repo, sha) => toOther(repo, sha, { mode: "create", name: "fresh", start: sha }),
  "Rebase onto": (repo) => writeBranch(repo, "rebase", { ontoRef: "refs/heads/other", head: repo.head, branch: repo.branch }),
  "Checkout": (repo, sha) => writeCommitAction(repo, "checkout", { sha, head: repo.head }),
  "Merge": (repo, sha) => writeCommitAction(repo, "merge", { sha, ref: "refs/heads/other", head: repo.head, branch: repo.branch }),
  "Cherry-pick": (repo, sha) => writeCommitAction(repo, "cherry-pick", { sha, head: repo.head }),
  "Hard reset": (repo, sha) => writeCommitAction(repo, "reset", { sha, mode: "hard", head: repo.head }),
};
for (const [name, act] of Object.entries(checkouts)) {
  for (const place of ["new/file", "new", "new/file/inside", ...(foldsCase ? ["new/FILE", "NEW/file"] : [])]) {
    test(`${name} refuses to overwrite the ignored ${place}`, async () => {
      const { dir } = base();
      const sha = other(dir, { "new/file": "theirs\n", z: "theirs\n" });
      commit(dir, "main moves", { files: { mine: "mine\n" } });
      ignore(dir, "new*\nNEW*");
      write(dir, place, "precious\n");
      const { repo } = await open(dir);
      const result = await act(repo, sha);
      assert.equal(result.code, "stale", result.message);
      assert.match(result.message, /Move it away first/);
      assert.equal(text(dir, place), "precious\n");
      remove(dir, "new");
      const retried = await act(repo, sha);
      assert.equal(retried.code, "ok", retried.message);
      assert.equal(text(dir, "new/file"), "theirs\n");
    });
  }
}

for (const strategy of ["merge", "rebase", undefined]) {
  test(`Pull (${strategy ?? "fast-forward"}) refuses to overwrite an ignored file`, async () => {
    const origin = temp("gitstave-unreviewed-origin-");
    sh(origin, ["init", "-q", "--bare", "-b", "main"]);
    const { dir } = base();
    sh(dir, ["remote", "add", "origin", origin]);
    sh(dir, ["push", "-qu", "origin", "main"]);
    const sha = other(dir, { new: "theirs\n" });
    sh(dir, ["push", "-q", "origin", "other:main"]);
    if (strategy) commit(dir, "main moves", { files: { mine: "mine\n" } });
    ignore(dir, "/new");
    write(dir, "new", "precious\n");
    const { repo } = await open(dir);
    let pulled = await writeRemote(repo, "pull", {});
    if (strategy) {
      assert.equal(pulled.code, "choose-pull", pulled.message);
      pulled = await writeRemote(repo, "pull", { strategy, track: pulled.track, tip: sha, review: pulled.review });
    }
    assert.equal(pulled.code, "stale", pulled.message);
    assert.equal(text(dir, "new"), "precious\n");
  });
}

test("Merge runs no autostash, which would delete an ignored file in place of a folder", async () => {
  const { dir } = base();
  const sha = other(dir, { new: "theirs\n" });
  commit(dir, "main moves", { files: { mine: "mine\n" } });
  sh(dir, ["config", "merge.autoStash", "true"]);
  remove(dir, "a");
  ignore(dir, "/a");
  write(dir, "a", "precious\n");
  const { repo } = await open(dir);
  await writeCommitAction(repo, "merge", { sha, ref: "refs/heads/other", head: repo.head, branch: repo.branch });
  assert.equal(text(dir, "a"), "precious\n");
});

for (const count of [1, 2]) {
  test(`Revert of ${count} refuses to overwrite the ignored file it brings back`, async () => {
    const { dir } = base();
    const shas = [];
    for (const path of ["keep", "z"].slice(0, count)) {
      remove(dir, path);
      shas.unshift(commit(dir, "remove " + path));
    }
    ignore(dir, "/keep");
    write(dir, "keep", "precious\n");
    const { repo } = await open(dir);
    const result = await writeCommitAction(repo, "revert",
      { ...(count === 1 ? { sha: shas[0] } : { shas }), head: repo.head });
    assert.equal(result.code, "stale", result.message);
    assert.equal(text(dir, "keep"), "precious\n");
  });
}

test("a merge cherry-picked along one parent refuses to overwrite an ignored file", async () => {
  const { dir } = base();
  other(dir, { new: "theirs\n" });
  sh(dir, ["merge", "-q", "--no-ff", "-m", "merge", "other"]);
  const sha = sh(dir, ["rev-parse", "HEAD"]).trim();
  sh(dir, ["reset", "-q", "--hard", "HEAD~"]);
  ignore(dir, "/new");
  write(dir, "new", "precious\n");
  const { repo } = await open(dir);
  const result = await writeCommitAction(repo, "cherry-pick", { sha, mainline: 1, head: repo.head });
  assert.equal(result.code, "stale", result.message);
  assert.equal(text(dir, "new"), "precious\n");
});

for (const place of ["a", "keep/x.ign", "keep"]) {
  test(`Hard reset refuses to overwrite the file at ${place} that no row shows`, async () => {
    const { dir, sha } = base();
    if (place === "keep") sh(dir, ["rm", "-q", "--cached", "keep"]);
    remove(dir, place === "a" ? "a" : "keep");
    ignore(dir, place === "a" ? "/a" : "*.ign\n" + (place === "keep" ? "/keep" : ""));
    write(dir, place, "precious\n");
    const { repo } = await open(dir);
    const result = await writeCommitAction(repo, "reset", { sha, mode: "hard", head: repo.head });
    assert.equal(result.code, "stale", result.message);
    assert.equal(text(dir, place), "precious\n");
  });
}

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
  const { dir } = base({ "-f": "dash\n", "é x": "k\n" });
  const repo = await resolveRepo(dir);
  const state = await worktreeState(repo, ["keep", "gone", "-f", "z", "é x"]);
  const id = (path) => sh(dir, ["hash-object", "--no-filters", "--", path]).trim();
  assert.deepEqual({ ...state }, { keep: id("keep"), gone: null, "-f": id("-f"), z: id("z"), "é x": id("keep") });
  await assert.rejects(worktreeState(repo, ["keep", "a"]));
});
