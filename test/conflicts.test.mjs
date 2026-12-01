import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, commit, initRepo, temp, write } from "./helpers.js";
import { divergent, runGit, startOperation } from "./operation-fixtures.js";
import { exec } from "./stubs/host.mjs";

globalThis.__gcAppHome = temp("gitstave-conflict-patches-");
const { conflictSideNames, readConflictText, readConflicts, startConflictPreview, writeConflict } = await import("../conflicts.js");
const { parseConflictSlice } = await import("../conflict-blocks.js");
const { enqueueGit, gitQueueKey, readChanges } = await import("../changes.js");
const { resolveRepo } = await import("../git.js");
after(cleanup);

const output = (dir, ...args) => runGit(dir, args);
const path = "é space [literal].txt";
const zero = "0".repeat(40);
async function fixture(stages, text = null, mode = "100644") {
  const dir = initRepo(temp("gitstave-conflicts-"));
  const head = commit(dir, "base", { files: { keep: "base\n" } });
  const repo = await resolveRepo(dir);
  const entries = stages.map((stage) => {
    write(dir, "keep", "stage " + stage + "\n");
    const id = mode === "160000" ? head : output(dir, "hash-object", "-w", "keep").trim();
    return `${mode} ${id} ${stage}\t${path}\0`;
  }).join("");
  write(dir, "keep", "base\n");
  execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: dir, input: `0 ${zero}\t${path}\0` + entries });
  if (text !== null) write(dir, path, text);
  return { dir, repo, entries, changes: await readChanges(repo) };
}

for (const [code, stages, action, text, expected] of [
  ["DD", [1], "delete", null, null],
  ["AU", [2], "keep", "stage 2\n", "stage 2\n"],
  ["UD", [1, 2], "delete", "stage 2\n", null],
  ["UA", [3], "keep", "stage 3\n", "stage 3\n"],
  ["DU", [1, 3], "keep", "stage 3\n", "stage 3\n"],
  ["AA", [2, 3], "side2", "working\n", "stage 2\n"],
  ["UU", [1, 2, 3], "side3", "working\n", "stage 3\n"],
  ["UD", [1, 2], "keep", "edited\n", "edited\n"],
  ["DU", [1, 3], "delete", "stage 3\n", null],
]) {
  test(`${code} ${action} resolves and Undo restores its exact stages`, async () => {
    const { dir, repo, changes, entries } = await fixture(stages, text);
    const [file] = await readConflicts(repo, changes, []);
    assert.equal(file.code, code);
    assert.deepEqual(file.stages.map(({ stage }) => stage), stages);
    const resolved = await writeConflict(repo, changes.review, path, action);
    assert.equal(resolved.code, "ok", resolved.message);
    assert.equal(resolved.changes.conflictCount, 0);
    assert.equal(existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null, expected);
    const [undo] = await readConflicts(repo, resolved.changes, [path]);
    assert.equal(undo.undo, true);
    const reopened = await writeConflict(repo, resolved.changes.review, path, "undo");
    assert.equal(reopened.code, "ok", reopened.message);
    assert.equal(reopened.changes.conflictCount, 1);
    assert.equal(output(dir, "ls-files", "-u", "-z"), entries);
    if (stages.includes(2) && stages.includes(3)) assert.match(readFileSync(join(dir, path), "utf8"), /<<<<<<<.*\n.*stage 2/s);
    else if (stages.length === 1 && stages[0] === 1) assert.equal(existsSync(join(dir, path)), false);
    else assert.equal(readFileSync(join(dir, path), "utf8"), `stage ${stages.includes(2) ? 2 : 3}\n`);
  });
}

test("rebase names its destination before the replayed commit", async () => {
  const fixture = divergent();
  startOperation(fixture, "rebase");
  const changes = await readChanges(fixture.repo);
  assert.deepEqual(await conflictSideNames(fixture.repo, changes), ["main", "topic"]);
});

test("merge names its checked out and incoming branches", async () => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  assert.deepEqual(await conflictSideNames(fixture.repo, await readChanges(fixture.repo)), ["main", "topic"]);
});

test("Undo only lists tracked paths from this session and includes files staged outside Gitstave", async () => {
  const { dir, repo, changes } = await fixture([1, 2, 3], "resolved\n");
  output(dir, "--literal-pathspecs", "add", "--", path);
  const staged = await readChanges(repo);
  globalThis.__gcExecLog = [];
  try {
    assert.deepEqual(await readConflicts(repo, staged, []), []);
    assert.deepEqual(globalThis.__gcExecLog, []);
  } finally { delete globalThis.__gcExecLog; }
  assert.equal((await readConflicts(repo, staged, [path]))[0].undo, true);
  assert.equal((await readConflicts(repo, staged, ["keep"]))[0].undo, false);
  assert.equal((await writeConflict(repo, changes.review, path, "side2")).code, "stale");
});

test("Mark resolved asks about markers and the confirmation expires if the working file changes", async () => {
  const text = "<<<<<<< A\na\n=======\nb\n>>>>>>> B\n" + "x".repeat(1024 * 1024);
  const { dir, repo, changes } = await fixture([1, 2, 3], text);
  const warn = await writeConflict(repo, changes.review, path, "mark");
  assert.equal(warn.code, "markers");
  write(dir, path, text.replace("a\n", "edited\n"));
  assert.equal((await writeConflict(repo, changes.review, path, "mark", { confirmed: warn.digest })).code, "stale");
  const again = await writeConflict(repo, changes.review, path, "mark");
  assert.equal((await writeConflict(repo, changes.review, path, "mark", { confirmed: again.digest })).code, "ok");
});

test("block patch preserves CRLF and an incomplete last line, keeps the index unmerged and rejects stale text", async () => {
  const block = "<<<<<<< A\r\nA\r\n=======\r\nB\r\n>>>>>>> B\r\n";
  const text = "prefix\r\n" + block + "tail";
  const { dir, repo, changes, entries } = await fixture([1, 2, 3], text);
  output(dir, "config", "core.autocrlf", "true");
  const [file] = await readConflicts(repo, changes, []);
  const parse = startConflictPreview(await readConflictText(repo, file));
  parseConflictSlice(parse, Infinity);
  const options = { text, block: parse.blocks[0], choice: "ba" };
  write(dir, path, text + "edit");
  assert.equal((await writeConflict(repo, changes.review, path, "block", options)).code, "stale");
  write(dir, path, text);
  const result = await writeConflict(repo, changes.review, path, "block", options);
  assert.equal(result.code, "ok", result.message);
  assert.equal(readFileSync(join(dir, path), "utf8"), "prefix\r\nB\r\nA\r\ntail");
  assert.equal(output(dir, "ls-files", "-u", "-z"), entries);
});

test("a block can leave an empty working file without deleting it or altering its stages", async () => {
  const text = "<<<<<<< A\n=======\nb\n>>>>>>> B\n";
  const { dir, repo, changes, entries } = await fixture([2, 3], text);
  const parse = startConflictPreview(text);
  parseConflictSlice(parse, Infinity);
  const result = await writeConflict(repo, changes.review, path, "block", { text, block: parse.blocks[0], choice: "a" });
  assert.equal(result.code, "ok", result.message);
  assert.equal(readFileSync(join(dir, path), "utf8"), "");
  assert.equal(output(dir, "ls-files", "-u", "-z"), entries);
});

test("Undo restores a two-sided conflict that was resolved by deleting the file", async () => {
  const { dir, repo, entries } = await fixture([2, 3], "working\n");
  output(dir, "--literal-pathspecs", "rm", "-f", "--", path);
  const resolved = await readChanges(repo);
  assert.equal(existsSync(join(dir, path)), false);
  const undone = await writeConflict(repo, resolved.review, path, "undo");
  assert.equal(undone.code, "ok", undone.message);
  assert.equal(output(dir, "ls-files", "-u", "-z"), entries);
  assert.match(readFileSync(join(dir, path), "utf8"), /<<<<<<<[^\n]*\nstage 2/);
});

test("a queued Merge tool launch validates the review and releases its queue before the terminal exits", async () => {
  const { dir, repo, changes } = await fixture([1, 2, 3], "working\n");
  output(dir, "config", "merge.tool", "gitstave-fixture");
  output(dir, "config", "mergetool.gitstave-fixture.cmd",
    'n=0; while test "$n" -lt 600 && ! test -f release-tool; do n=$((n+1)); sleep 0.05; done; test -f release-tool && printf "tool resolved\\n" > "$MERGED"');
  output(dir, "config", "mergetool.gitstave-fixture.trustExitCode", "true");
  output(dir, "config", "mergetool.keepBackup", "false");
  let terminal;
  const openTool = (argv) => {
    assert.deepEqual(argv, ["git", "--literal-pathspecs", "mergetool", "--no-prompt", "--", path]);
    terminal = exec(argv[0], argv.slice(1), { cwd: repo.root });
    return terminal;
  };
  const stale = await writeConflict(repo, { ...changes.review, staged: "" }, path, "tool", { openTool });
  assert.equal(stale.code, "stale");
  assert.equal(terminal, undefined);
  let checks = 0;
  const moved = await writeConflict(repo, changes.review, path, "tool", { openTool }, () => ++checks === 1);
  assert.equal(moved.code, "stale");
  assert.equal(terminal, undefined);
  const launch = writeConflict(repo, changes.review, path, "tool", { openTool });
  try {
    const result = await launch;
    assert.equal(result.code, "ok", result.message);
    assert.ok(terminal);
    assert.equal(await enqueueGit(gitQueueKey(repo), async () => (await readChanges(repo)).conflictCount), 1);
  } finally {
    write(dir, "release-tool", "");
    if (terminal) assert.equal((await terminal).code, 0);
  }
  assert.equal(readFileSync(join(dir, path), "utf8"), "tool resolved\n");
  assert.equal((await readChanges(repo)).conflictCount, 0);
});

test("a submodule is listed and cannot be written, and a queued write can lose its workspace", async () => {
  const sub = await fixture([1, 2, 3], null, "160000");
  const [file] = await readConflicts(sub.repo, sub.changes, []);
  assert.equal(file.submodule, true);
  assert.equal((await writeConflict(sub.repo, sub.changes.review, path, "side2")).code, "invalid");
  const normal = await fixture([1, 2, 3], "working\n");
  let checks = 0;
  const result = await writeConflict(normal.repo, normal.changes.review, path, "side2", {}, () => ++checks === 1);
  assert.match(result.message, /workspace changed/);
  assert.equal(readFileSync(join(normal.dir, path), "utf8"), "working\n");
});
