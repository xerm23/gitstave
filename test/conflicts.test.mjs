import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { cleanup, commit, initRepo, temp, write } from "./helpers.js";
import { divergent, runGit, startOperation } from "./operation-fixtures.js";
import { exec } from "./stubs/host.mjs";

globalThis.__gcAppHome = temp("gitstave-conflict-patches-");
const { conflictSideNames, MERGE_LIMITS, mergeToolArgv, mergeToolChoice, readConflictDigest, readConflictPreview, readConflictText, readConflicts, readMergeSources, startConflictPreview, writeConflict } = await import("../conflicts.js");
const { buildMergeModel, resultText } = await import("../merge-model.js");
const { parseConflictSlice } = await import("../conflict-blocks.js");
const { enqueueGit, gitQueueKey, readChanges } = await import("../changes.js");
const { resolveRepo } = await import("../git.js");
after(cleanup);

const output = (dir, ...args) => runGit(dir, args);
const path = "é space [literal].txt";
const zero = "0".repeat(40);
async function fixture(stages, text = null, mode = "100644", filePath = path) {
  const dir = initRepo(temp("gitstave-conflicts-"));
  const head = commit(dir, "base", { files: { keep: "base\n" } });
  const repo = await resolveRepo(dir);
  const entries = stages.map((stage) => {
    write(dir, "keep", "stage " + stage + "\n");
    const id = mode === "160000" ? head : output(dir, "hash-object", "-w", "keep").trim();
    return `${mode} ${id} ${stage}\t${filePath}\0`;
  }).join("");
  write(dir, "keep", "base\n");
  execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: dir, input: `0 ${zero}\t${filePath}\0` + entries });
  if (text !== null) write(dir, filePath, text);
  return { dir, repo, entries, changes: await readChanges(repo) };
}

const undoConflict = async (repo, review) =>
  writeConflict(repo, review, path, "undo", { confirmed: await readConflictDigest(repo, { path }) });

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
    const snapshot = await readConflictPreview(repo, file);
    let resolved = await writeConflict(repo, changes.review, path, action, { digest: snapshot.digest });
    if (action.startsWith("side")) {
      assert.equal(resolved.code, "overwrite");
      resolved = await writeConflict(repo, changes.review, path, action, { confirmed: resolved.digest });
    }
    assert.equal(resolved.code, "ok", resolved.message);
    assert.equal(resolved.changes.conflictCount, 0);
    assert.equal(existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null, expected);
    const [undo] = await readConflicts(repo, resolved.changes, [path]);
    assert.equal(undo.undo, true);
    const reopened = await undoConflict(repo, resolved.changes.review);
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

test("the merge tool reads Git's conflict record and both sides in the file's line endings, and writes its whole result", async () => {
  const fixture = divergent();
  output(fixture.dir, "config", "core.autocrlf", "true");
  startOperation(fixture, "merge");
  const repo = await resolveRepo(fixture.dir);
  const changes = await readChanges(repo);
  const file = (await readConflicts(repo, changes, [])).find((entry) => entry.path === "one.txt");
  const sources = await readMergeSources(repo, file);
  assert.equal(sources.original, sources.text);
  assert.equal(sources.text, "<<<<<<< HEAD\r\nmain\r\n=======\r\ntopic\r\n>>>>>>> topic\r\n");
  assert.equal(sources.ours, "main\r\n");
  assert.equal(sources.theirs, "topic\r\n");
  const { model, picks } = buildMergeModel({ ...sources, working: sources.text }, MERGE_LIMITS);
  assert.deepEqual(picks, [null]);
  const result = resultText(model, ["ba"]);
  const stages = output(fixture.dir, "ls-files", "-u", "--", "one.txt");
  write(fixture.dir, "one.txt", sources.text + "edit\r\n");
  assert.equal((await writeConflict(repo, changes.review, "one.txt", "merge", { text: sources.text, result })).code, "stale");
  write(fixture.dir, "one.txt", sources.text);
  const written = await writeConflict(repo, changes.review, "one.txt", "merge", { text: sources.text, result });
  assert.equal(written.code, "ok", written.message);
  assert.equal(readFileSync(join(fixture.dir, "one.txt"), "utf8"), "topic\r\nmain\r\n");
  assert.equal(output(fixture.dir, "ls-files", "-u", "--", "one.txt"), stages);
  // Without Git's record the sides still come from the index stages.
  output(fixture.dir, "update-ref", "-d", "AUTO_MERGE");
  const later = await readMergeSources(repo, file);
  assert.equal(later.original, null);
  assert.equal(later.ours, "main\r\n");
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
  const undone = await undoConflict(repo, resolved.review);
  assert.equal(undone.code, "ok", undone.message);
  assert.equal(output(dir, "ls-files", "-u", "-z"), entries);
  assert.match(readFileSync(join(dir, path), "utf8"), /<<<<<<<[^\n]*\nstage 2/);
});

test("conflict Undo refuses an obstructed parent before reopening index stages", async () => {
  const nested = "a/" + path;
  const { dir, repo } = await fixture([2, 3], "working\n", "100644", nested);
  output(dir, "--literal-pathspecs", "rm", "-f", "--", nested);
  const before = await readChanges(repo);
  write(dir, "a", "keep this file\n");
  const result = await writeConflict(repo, before.review, nested, "undo");
  assert.equal(result.code, "stale", result.message);
  assert.match(result.message, /parent/);
  assert.equal(readFileSync(join(dir, "a"), "utf8"), "keep this file\n");
  assert.equal(output(dir, "ls-files", "-u", "-z"), "");
});

for (const [label, stages, action, original] of [
  ["text side", [1, 2, 3], "side2", "<<<<<<< A\na\n=======\nb\n>>>>>>> B\n"],
  ["binary side", [1, 2, 3], "side3", Buffer.from([0, 1, 2])],
  ["large delete", [1, 2], "delete", "x".repeat(2 * 1024 * 1024)],
]) {
  test(`a ${label} action refuses edits since the worktree preview`, async () => {
    const { dir, repo, changes, entries } = await fixture(stages, original);
    const [file] = await readConflicts(repo, changes, []);
    const { digest, text } = await readConflictPreview(repo, file);
    const parse = startConflictPreview(text);
    parseConflictSlice(parse, Infinity);
    if (label !== "text side") assert.equal(parse.unsupported, true);
    const edited = Buffer.concat([Buffer.from(original), Buffer.from("editor changes\n")]);
    write(dir, path, edited);
    const result = await writeConflict(repo, changes.review, path, action, { digest });
    assert.equal(result.code, "stale", result.message);
    assert.deepEqual(readFileSync(join(dir, path)), edited);
    assert.equal(output(dir, "ls-files", "-u", "-z"), entries);
  });
}

test("conflict Undo uses the long timeout for its post-checkout hook", async () => {
  const { dir, repo } = await fixture([2, 3], "working\n");
  output(dir, "--literal-pathspecs", "rm", "-f", "--", path);
  write(dir, ".git/hooks/post-checkout", "#!/bin/sh\nprintf '%s' \"$3\" > checkout-hook-ran\n");
  chmodSync(join(dir, ".git/hooks/post-checkout"), 0o755);
  const before = await readChanges(repo);
  globalThis.__gcExecCalls = [];
  try {
    const undone = await undoConflict(repo, before.review);
    assert.equal(undone.code, "ok", undone.message);
    assert.equal(readFileSync(join(dir, "checkout-hook-ran"), "utf8"), "0");
    assert.equal(globalThis.__gcExecCalls.find((call) => call.args.includes("checkout"))?.options.timeout, 600_000);
  } finally {
    delete globalThis.__gcExecCalls;
  }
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
    assert.deepEqual(argv, ["git", "-c", "mergetool.keepBackup=false", "-c", "mergetool.writeToTemp=true",
      "--literal-pathspecs", "mergetool", "--no-prompt", "--", path]);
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

test("conflict Undo refuses edits made after its confirmation opened", async () => {
  const { dir, repo } = await fixture([2, 3], "working\n");
  output(dir, "--literal-pathspecs", "add", "--", path);
  const before = await readChanges(repo);
  const confirmed = await readConflictDigest(repo, { path });
  write(dir, path, "newer work\n");
  const refused = await writeConflict(repo, before.review, path, "undo", { confirmed });
  assert.equal(refused.code, "stale", refused.message);
  assert.equal(readFileSync(join(dir, path), "utf8"), "newer work\n");
  assert.equal(output(dir, "ls-files", "-u", "-z"), "");
  assert.equal((await undoConflict(repo, before.review)).code, "ok");
});

for (const action of ["side2", "side3"]) {
  test(`${action} refuses a parent that became a file and a path that became a folder`, async () => {
    const nested = "a/" + path;
    const { dir, repo, entries, changes } = await fixture([2, 3], "working\n", "100644", nested);
    const [file] = await readConflicts(repo, changes, []);
    const { digest } = await readConflictPreview(repo, file);
    rmSync(join(dir, "a"), { recursive: true });
    write(dir, ".git/info/exclude", "/a\n");
    write(dir, "a", "local work\n");
    const blocked = await readChanges(repo);
    const parent = await writeConflict(repo, blocked.review, nested, action, { digest });
    assert.equal(parent.code, "stale", parent.message);
    assert.match(parent.message, /parent/);
    assert.equal(readFileSync(join(dir, "a"), "utf8"), "local work\n");
    rmSync(join(dir, "a"));
    write(dir, nested + "/inside", "local work\n");
    const folder = await writeConflict(repo, (await readChanges(repo)).review, nested, action, { digest });
    assert.equal(folder.code, "stale", folder.message);
    assert.match(folder.message, /folder/);
    assert.equal(readFileSync(join(dir, nested, "inside"), "utf8"), "local work\n");
    assert.equal(output(dir, "ls-files", "-u", "-z"), entries);
  });
}

test("a conflict file Git generated is replaced without asking, an edited one is not", async () => {
  for (const [name, text] of [
    ["one.txt", (side) => `line ${side}\n`],
    ["one.bin", (side) => Buffer.from([0, side, 13, 10, 0])],
    ["one.sh", (side) => `#!/bin/sh\necho ${side}\n`],
  ]) {
    for (const edited of [false, true]) {
      const dir = initRepo(temp("gitstave-generated-"));
      output(dir, "config", "core.autocrlf", "true");
      const save = (side) => {
        write(dir, name, text(side));
        output(dir, "add", "--", name);
        output(dir, "commit", "-qm", "side " + side);
      };
      save(1);
      output(dir, "checkout", "-qb", "topic");
      save(2);
      output(dir, "checkout", "-q", "-");
      save(3);
      try { output(dir, "merge", "topic"); } catch {}
      if (edited) write(dir, name, Buffer.concat([readFileSync(join(dir, name)), Buffer.from("mine\n")]));
      const repo = await resolveRepo(dir);
      const changes = await readChanges(repo);
      const [file] = await readConflicts(repo, changes, []);
      const { digest } = await readConflictPreview(repo, file);
      const result = await writeConflict(repo, changes.review, name, "side3", { digest });
      assert.equal(result.code, edited ? "overwrite" : "ok", `${name} ${edited}: ${result.message}`);
    }
  }
});

test("a conflict write whose index hook outlives the host is reported as unknown", async () => {
  const { dir, repo, changes } = await fixture([1, 2], "working\n");
  write(dir, ".git/hooks/post-index-change", "#!/bin/sh\nsleep 8\n");
  chmodSync(join(dir, ".git/hooks/post-index-change"), 0o755);
  globalThis.__gcExecTimeoutCap = 5_000;
  try {
    const result = await writeConflict(repo, changes.review, path, "keep");
    assert.equal(result.code, "unknown", result.message);
    assert.ok(result.changes);
  } finally {
    delete globalThis.__gcExecTimeoutCap;
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }
});

test("Merge tool prefers merge.tool, else VS Code's merge editor, and leaves no files beside the conflict", async () => {
  const { dir, repo } = await fixture([1, 2, 3], "working\n");
  // A stand-in for VS Code's command that saves a result as its merge editor does.
  const bin = temp("gitstave-code-bin-");
  write(bin, "code", '#!/bin/sh\ntest "$1" = --wait && test "$2" = --merge || exit 2\nprintf "merged in code\n" > "$6"\n');
  chmodSync(join(bin, "code"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = bin + delimiter + saved;
  try {
    const choice = await mergeToolChoice(repo);
    assert.equal(choice?.kind, "code");
    assert.match(choice.exe, /gitstave-code-bin-[^/]*\/code$/);
    const argv = mergeToolArgv(choice, path);
    assert.deepEqual(argv.slice(-3), ["--tool=gitstave-code", "--", path]);
    runGit(dir, argv.slice(1));
  } finally {
    process.env.PATH = saved;
  }
  assert.equal(readFileSync(join(dir, path), "utf8"), "merged in code\n");
  assert.equal((await readChanges(repo)).conflictCount, 0);
  // Git wrote BASE, LOCAL and REMOTE to a temporary folder and kept no backup.
  assert.deepEqual(output(dir, "status", "--porcelain", "--untracked-files=all").split("\n").filter((line) => line.startsWith("??")), []);

  output(dir, "config", "merge.tool", "gitstave-fixture");
  assert.deepEqual(await mergeToolChoice(repo), { kind: "configured", name: "gitstave-fixture" });
});
