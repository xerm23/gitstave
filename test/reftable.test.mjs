// Real reftable repositories (audit M7): `extensions.refStorage=reftable`,
// which Git 2.45 and later can create. Every test is skipped on an older Git.
// The fixtures are the ordinary ones, made reftable through
// GIT_DEFAULT_REF_FORMAT. Checked: each operation is detected with its
// starting HEAD and concluded, a rebase names its sides, the History, branch
// and stash reads answer, and what a real recursive fs.watch reports for a
// branch, a commit, a switch and a stash wakes refs, meta and stash.
// Run: node --import ./test/stubs/hooks.mjs --test test/reftable.test.mjs
import "./app-home.mjs";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { cleanup, initRepo, sh, temp, write } from "./helpers.js";
import { divergent, runGit, startOperation } from "./operation-fixtures.js";
import { readChanges, writeOperation } from "../mods/gitstave/changes.js";
import { conflictSideNames } from "../mods/gitstave/conflicts.js";
import { historySnapshot, resolveRepo } from "../mods/gitstave/history.js";
import { readBranches } from "../mods/gitstave/branches.js";
import { listStashes } from "../mods/gitstave/stashes.js";
import { WatchManager } from "../mods/gitstave/watch.js";

const saved = { editor: process.env.GIT_EDITOR, format: process.env.GIT_DEFAULT_REF_FORMAT };
process.env.GIT_DEFAULT_REF_FORMAT = "reftable";
before(() => { process.env.GIT_EDITOR = "false"; });
after(() => {
  for (const [name, value] of [["GIT_EDITOR", saved.editor], ["GIT_DEFAULT_REF_FORMAT", saved.format]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  cleanup();
});

const refFormat = (dir) => sh(dir, ["rev-parse", "--show-ref-format"]).trim();
const supported = (() => {
  try { return refFormat(initRepo(temp("gitstave-reftable-probe-"))) === "reftable"; }
  catch { return false; }
})();
const options = { skip: supported ? false : "this Git cannot create a reftable repository" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const kind of ["merge", "rebase", "rebase-apply", "cherry-pick", "revert", "am"]) {
  test(`reftable: ${kind} is detected with its starting HEAD and aborts`, options, async () => {
    const fixture = divergent();
    assert.equal(refFormat(fixture.dir), "reftable");
    assert.ok(existsSync(join(fixture.dir, ".git", "reftable", "tables.list")));
    const start = startOperation(fixture, kind);
    const stopped = await readChanges(fixture.repo);
    assert.equal(stopped.operation?.name, kind === "rebase-apply" ? "rebase" : kind);
    assert.equal(stopped.operation.startHead, start);
    assert.ok(stopped.conflictCount > 0);
    const result = await writeOperation(fixture.repo, stopped.review, "abort");
    assert.equal(result.code, "ok", result.message);
    assert.equal(result.changes.operation, null);
    assert.equal(result.changes.head, start);
  });
}

for (const kind of ["cherry-pick", "revert"]) {
  test(`reftable: ${kind} continues after the conflict is resolved`, options, async () => {
    const fixture = divergent();
    startOperation(fixture, kind);
    const stopped = await readChanges(fixture.repo);
    for (const entry of stopped.groups.conflicts) write(fixture.dir, entry.path, "resolved\n");
    runGit(fixture.dir, ["add", "-A"]);
    const result = await writeOperation(fixture.repo, (await readChanges(fixture.repo)).review, "continue");
    assert.equal(result.code, "ok", result.message);
    assert.equal(result.changes.operation, null);
    assert.notEqual(result.changes.head, stopped.head);
  });
}

test("reftable: a rebase names its destination before the replayed commit", options, async () => {
  const fixture = divergent();
  startOperation(fixture, "rebase");
  assert.deepEqual(await conflictSideNames(fixture.repo, await readChanges(fixture.repo)), ["main", "topic"]);
});

test("reftable: History, the branch list and the stash list read as usual", options, async () => {
  const { dir, main, topic } = divergent();
  const repo = await resolveRepo(dir);
  assert.equal(repo.branch, "main");
  assert.equal(repo.head, main);
  const history = await historySnapshot(repo, "all");
  assert.ok(history.tips.includes(main) && history.tips.includes(topic));
  assert.equal(history.commits.length, 3);
  const list = await readBranches(repo);
  assert.deepEqual(list.locals.map((branch) => branch.name).sort(), ["main", "topic"]);
  write(dir, "one.txt", "stashed\n");
  sh(dir, ["stash", "push", "-q", "-m", "kept"]);
  const stashes = (await listStashes(repo)).list;
  assert.equal(stashes.length, 1);
  assert.match(stashes[0].message, /kept/);
});

// What each ref write reports under a real recursive watch of the Git
// directory, dispatched as the host would hand it over. Git runs without
// blocking the event loop, or the watch overflows and reports only its root.
const gitAsync = (dir, ...args) => promisify(execFile)("git", args, { cwd: dir });
test("reftable: real ref writes under a real fs.watch wake refs, meta and stash",
  { skip: options.skip || (process.platform !== "win32" && process.platform !== "darwin") }, async () => {
    const { dir } = divergent();
    const gitDir = join(dir, ".git");
    const steps = [
      ["a new branch", () => gitAsync(dir, "branch", "side")],
      ["a commit", () => gitAsync(dir, "commit", "-q", "--allow-empty", "-m", "more")],
      ["a switch", () => gitAsync(dir, "checkout", "-q", "topic")],
      ["a stash", () => { write(dir, "two.txt", "stashed\n"); return gitAsync(dir, "stash", "push", "-q"); }],
    ];
    await sleep(600); // let the fixture's own events pass
    for (const [name, act] of steps) {
      const paths = [];
      const watcher = fsWatch(gitDir, { recursive: true }, (event, file) => {
        paths.push(file == null ? gitDir : join(gitDir, String(file)));
      });
      try {
        await act();
        const sawIt = () => paths.some((p) => /[\\/]reftable[\\/]/.test(p));
        for (let i = 0; i < 50 && !sawIt(); i++) await sleep(100);
        assert.ok(sawIt(), `${name}: nothing reported below reftable/: ${JSON.stringify(paths)}`);
        await sleep(300); // let trailing events land
      } finally {
        watcher.close();
      }
      const fired = { changes: 0, refs: 0, meta: 0, stash: 0 };
      const manager = new WatchManager();
      manager.handlers = Object.fromEntries(Object.keys(fired).map((key) => [key, () => { fired[key]++; }]));
      manager.dispatch({}, { path: gitDir, scope: "git" }, paths, manager.token);
      assert.ok(fired.refs && fired.meta && fired.stash, `${name}: ${JSON.stringify(fired)} for ${JSON.stringify(paths)}`);
    }
  });
