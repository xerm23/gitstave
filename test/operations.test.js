import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cleanup, commit, initRepo, temp, write } from "./helpers.js";
import { divergent, runGit, startOperation } from "./operation-fixtures.js";
import * as changes from "../mods/gitstave/changes.js";
import { HOOK_TIMEOUT_MS } from "../mods/gitstave/git.js";

const savedEditor = process.env.GIT_EDITOR;
before(() => { process.env.GIT_EDITOR = "false"; });
after(() => {
  if (savedEditor === undefined) delete process.env.GIT_EDITOR;
  else process.env.GIT_EDITOR = savedEditor;
  cleanup();
});
const read = (fixture) => changes.readChanges(fixture.repo);
const act = (fixture, reviewed, action, current) => changes.writeOperation(fixture.repo, reviewed.review, action, current);

function resolve(fixture, state) {
  for (const entry of state.groups.conflicts) write(fixture.dir, entry.path, "resolved\n");
  runGit(fixture.dir, ["add", "-A"]);
}

for (const kind of ["merge", "rebase", "rebase-apply", "cherry-pick", "revert", "am"]) {
  for (const action of (kind === "merge" ? ["continue", "abort"] : ["continue", "skip", "abort"])) {
    test(`${kind} ${action} uses real Git with a failing inherited editor`, async () => {
      const fixture = divergent();
      const start = startOperation(fixture, kind);
      const stopped = await read(fixture);
      assert.equal(stopped.operation?.name, kind === "rebase-apply" ? "rebase" : kind);
      assert.equal(stopped.operation.startHead, start);
      assert.ok(stopped.conflictCount > 0);
      if (kind === "rebase" || kind === "rebase-apply" || kind === "am") {
        assert.equal(stopped.operation.step, 1);
        assert.equal(stopped.operation.total, 1);
      }
      if (action === "continue") resolve(fixture, stopped);
      const calls = globalThis.__gcExecCalls = [];
      let result;
      try { result = await act(fixture, await read(fixture), action); }
      finally { delete globalThis.__gcExecCalls; }
      assert.equal(result.code, "ok", result.message);
      assert.equal(result.changes.operation, null);
      assert.equal(result.changes.conflictCount, 0);
      assert.equal((await read(fixture)).operation, null);
      assert.equal(calls.find((call) => call.args.includes(`--${action}`))?.options.timeout, HOOK_TIMEOUT_MS);
      if (action === "abort") assert.equal(result.changes.head, start);
      if (action === "continue") assert.notEqual(result.changes.head, stopped.head);
    });
  }
}

test("continue reports a later rebase conflict with its own step and stable starting HEAD", async () => {
  const fixture = divergent({ steps: 2 });
  const start = startOperation(fixture, "rebase");
  const first = await read(fixture);
  assert.equal(first.operation.step, 1);
  resolve(fixture, first);
  const result = await act(fixture, await read(fixture), "continue");
  assert.equal(result.code, "conflict", result.message);
  assert.equal(result.changes.groups.conflicts[0]?.path, "two.txt");
  assert.equal(result.changes.operation.step, 2);
  assert.equal(result.changes.operation.total, 2);
  assert.equal(result.changes.operation.startHead, start);
  resolve(fixture, result.changes);
  assert.equal((await act(fixture, await read(fixture), "continue")).code, "ok");
});

test("abort at a replayed merge aborts the whole rebase", async () => {
  const dir = initRepo(temp("gitstave-rebase-merges-"));
  const fixture = { dir, repo: { root: dir, gitDir: join(dir, ".git") } };
  const lines = (top, bottom) => `${top}\nunchanged\n${bottom}\n`;
  const base = commit(dir, "base", { files: { "f.txt": lines("base", "base") } });
  runGit(dir, ["checkout", "-qb", "side"]);
  commit(dir, "side edits the last line", { files: { "f.txt": lines("base", "side") } });
  runGit(dir, ["checkout", "-qb", "topic", base]);
  commit(dir, "topic edits the last line", { files: { "f.txt": lines("base", "topic") } });
  runGit(dir, ["merge", "--no-ff", "--no-edit", "side"], 1);
  const start = commit(dir, "merge side", { files: { "f.txt": lines("base", "resolved") } });
  runGit(dir, ["checkout", "-q", "main"]);
  commit(dir, "main edits the first line", { files: { "f.txt": lines("main", "base") } });
  runGit(dir, ["checkout", "-q", "topic"]);
  runGit(dir, ["rebase", "--rebase-merges", "main"], 1);
  assert.ok(runGit(dir, ["rev-parse", "--verify", "MERGE_HEAD"]).trim());
  const stopped = await read(fixture);
  assert.equal(stopped.operation?.name, "rebase");
  const result = await act(fixture, stopped, "abort");
  assert.equal(result.code, "ok", result.message);
  assert.equal(result.changes.head, start);
  assert.equal(result.changes.operation, null);
});

for (const kind of ["cherry-pick", "am"]) {
  test(`${kind} resolved down to nothing offers Skip`, async () => {
    const fixture = divergent();
    startOperation(fixture, kind);
    runGit(fixture.dir, ["checkout", "--ours", "--", "one.txt"]);
    runGit(fixture.dir, ["add", "one.txt"]);
    const result = await act(fixture, await read(fixture), "continue");
    assert.equal(result.code, "empty", result.message);
    assert.equal((await act(fixture, result.changes, "skip")).code, "ok");
  });
}

test("an interactive edit stop exposes the amend and continues with staged edits", async () => {
  const fixture = divergent();
  const { dir, base } = fixture;
  runGit(dir, ["checkout", "-q", "topic"]);
  runGit(dir, ["rebase", "-i", base], 0, { GIT_SEQUENCE_EDITOR: "sed -i.bak s/^pick/edit/" });
  write(dir, "one.txt", "amended\n");
  runGit(dir, ["add", "one.txt"]);
  const stopped = await read(fixture);
  assert.equal(stopped.operation.edit, true);
  assert.equal(stopped.stagedCount, 1);
  const result = await act(fixture, stopped, "continue");
  assert.equal(result.code, "ok", result.message);
  assert.equal(runGit(dir, ["show", "HEAD:one.txt"]), "amended\n");
  assert.equal(runGit(dir, ["rev-list", "--count", `${base}..HEAD`]).trim(), "1");
});

test("continue asks about staged and unstaged markers and names unchecked binary resolutions", async () => {
  const fixture = divergent({ binary: true });
  const { dir } = fixture;
  startOperation(fixture, "merge");
  runGit(dir, ["checkout", "--ours", "--", "binary.dat"]);
  runGit(dir, ["add", "binary.dat", "one.txt"]);
  write(dir, "[notes].txt", "=======\n");
  runGit(dir, ["add", "--", "[notes].txt"]);
  write(dir, "[notes].txt", "=======\n<<<<<<< another marker\n");
  write(dir, "two.txt", "<<<<<<< unstaged\n");
  write(dir, "whitespace.txt", "trailing spaces  \n");
  runGit(dir, ["add", "whitespace.txt"]);
  const stopped = await read(fixture);
  const result = await act(fixture, stopped, "continue");
  assert.equal(result.code, "markers", result.message);
  assert.deepEqual(result.warnings, { markers: ["[notes].txt", "one.txt", "two.txt"], binary: ["binary.dat"] });
  assert.equal((await read(fixture)).head, stopped.head);
  // A new file with the same unstaged status cannot inherit the original
  // approval. Rescan and ask about the new warning set.
  write(dir, "two.txt", "ordinary unstaged edit\n");
  const confirmed = { ...result.changes.review, operationWarnings: result.warnings };
  const updated = await changes.writeOperation(fixture.repo, confirmed, "continue");
  assert.equal(updated.code, "markers");
  assert.deepEqual(updated.warnings.markers, ["[notes].txt", "one.txt"]);
  assert.equal((await changes.writeOperation(fixture.repo,
    { ...updated.changes.review, operationWarnings: updated.warnings }, "continue")).code, "ok");
});

test("bisect allows a commit, shows a concurrent merge, and resets separately", async () => {
  const fixture = divergent();
  const { dir, base, main } = fixture;
  commit(dir, "later main", { files: { "later.txt": "later\n" } });
  runGit(dir, ["bisect", "start", "HEAD", base]);
  const stopped = await read(fixture);
  assert.equal(stopped.bisect, true);
  assert.equal(stopped.operation, null);
  assert.equal(stopped.canCommit, true);
  write(dir, "during.txt", "during bisect\n");
  runGit(dir, ["add", "during.txt"]);
  assert.equal((await changes.writeChanges({ ...fixture.repo, branch: null }, (await read(fixture)).review, "commit", [], "during bisect")).code, "ok");
  runGit(dir, ["merge", "topic"], 1);
  const merge = await read(fixture);
  assert.equal(merge.bisect, true);
  assert.equal(merge.operation?.name, "merge");
  const aborted = await act(fixture, merge, "abort");
  assert.equal(aborted.changes.bisect, true);
  const reset = await act(fixture, aborted.changes, "bisect-reset");
  assert.equal(reset.code, "ok", reset.message);
  assert.equal(reset.changes.bisect, false);
  assert.notEqual(reset.changes.head, main);
  assert.equal(reset.changes.branch, "main");
});

test("a squash conflict exposes a count with no operation", async () => {
  const fixture = divergent();
  runGit(fixture.dir, ["merge", "--squash", "topic"], 1);
  const stopped = await read(fixture);
  assert.equal(stopped.operation, null);
  assert.equal(stopped.conflictCount, 1);
  assert.equal((await act(fixture, stopped, "abort")).code, "stale");
});

test("a same-HEAD, same-index operation replacement and an inactive worktree are refused", async () => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const merge = await read(fixture);
  runGit(fixture.dir, ["merge", "--abort"]);
  startOperation(fixture, "cherry-pick");
  const pick = await read(fixture);
  assert.equal(merge.head, pick.head);
  assert.equal(merge.review.staged, pick.review.staged);
  const stale = await act(fixture, merge, "abort");
  assert.equal(stale.code, "stale");
  assert.equal(stale.changes.operation.name, "cherry-pick");
  assert.equal((await act(fixture, pick, "abort", () => false)).code, "cancelled");
  assert.equal((await read(fixture)).operation.name, "cherry-pick");
});

test("two reviewed aborts share the worktree queue and only the first runs", async () => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const stopped = await read(fixture);
  const results = await Promise.all([act(fixture, stopped, "abort"), act(fixture, stopped, "abort")]);
  assert.deepEqual(results.map((result) => result.code), ["ok", "stale"]);
  assert.equal((await read(fixture)).operation, null);
});

for (const [hook, code] of [["pre-commit", "unknown"], ["post-commit", "ok"]]) {
  test(`Continue reports ${code} after a host timeout in ${hook}`, async () => {
    const fixture = divergent();
    startOperation(fixture, "merge");
    resolve(fixture, await read(fixture));
    const stopped = await read(fixture);
    const path = `.git/hooks/${hook}`;
    write(fixture.dir, path, `#!/bin/sh\nsleep 8\n${hook === "pre-commit" ? "exit 1\n" : ""}`);
    chmodSync(join(fixture.dir, path), 0o755);
    globalThis.__gcExecTimeoutCap = 4500;
    try {
      const result = await act(fixture, stopped, "continue");
      assert.equal(result.code, code, result.message);
      if (hook === "pre-commit") {
        assert.match(result.message, /Git may still be running/);
        assert.equal(result.changes.head, stopped.head);
        assert.equal(result.changes.operation.name, "merge");
      } else {
        assert.notEqual(result.changes.head, stopped.head);
        assert.equal(result.changes.operation, null);
      }
    } finally {
      delete globalThis.__gcExecTimeoutCap;
      // Git for Windows can leave the hook running after exec rejects.
      // Let it release the fixture's directory before cleanup.
      await delay(8500);
    }
  });
}
