import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { cleanup, temp } from "./helpers.js";
import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";
import { setShared } from "herdr";

test.after(cleanup);
globalThis.__gcAppHome = temp("gitstave-message-files-");

// Only the app host is simulated. Exercise the actual Git reads and writes.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../history.js" || specifier === "../changes.js") {
      return next(new URL(specifier, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const { default: Gitstave } = await import("../mods/gitstave/ui/app.js");

function run(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repo(root) {
  mkdirSync(root, { recursive: true });
  run(root, "init", "-qb", "main");
  run(root, "config", "user.name", "Commit Menu Test");
  run(root, "config", "user.email", "menu@example.com");
  run(root, "config", "commit.gpgsign", "false");
  writeFileSync(join(root, "base.txt"), "base\n");
  run(root, "add", "--", "base.txt");
  run(root, "commit", "-qm", "First subject", "-m", "First body");
  return root;
}

async function fixture(t) {
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const root = repo(temp("gitstave-commit-menu-"));
  const host = new Host(makeBench(root, {
    exec: (program, args, options) => new Promise((resolve, reject) => {
      execFile(program, args, { cwd: options?.cwd, encoding: "utf8", windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error);
          else resolve({ code: error?.code ?? 0, stdout, stderr });
        });
    }),
  }));
  const app = new Gitstave();
  t.after(async () => {
    await app.close();
    host.shutdown();
    await host.settle({ timeout: 45000 });
  });
  const settle = async () => {
    assert.equal(await host.settle({ timeout: 45000 }), true);
    assert.deepEqual(host.bench.errors, []);
  };
  app.init({ folder: root }, host.cx);
  await settle();
  app.setView("changes", host.cx);
  await settle();
  const render = () => app.render(host.cx);
  const find = (id) => lookup(render(), id);
  const click = (id, modifiers = {}) => {
    const element = find(id);
    assert.ok(element?.attrs.on_click, `No clickable element ${id}`);
    element.attrs.on_click({ modifiers }, host.cx);
  };
  const refresh = async () => {
    await app.refreshChanges(host.cx, { refresh: true, dirty: true });
    await settle();
  };
  return { root, app, host, settle, find, click, refresh, render };
}

function lookup(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = lookup(child, id);
    if (found) return found;
  }
  return null;
}

function words(node) {
  if (typeof node === "string") return node;
  return (node?._children ?? []).map(words).join(" ");
}

test("the split menu opens with Commit disabled and Amend prefills an empty index", async (t) => {
  const { root, app, find, click, settle, refresh } = await fixture(t);
  const head = run(root, "rev-parse", "HEAD");
  run(root, "branch", "upstream");
  run(root, "branch", "--set-upstream-to=upstream", "main");
  await refresh();
  assert.equal(find("gcc-commit").attrs.opacity, 0.45);
  assert.equal(find("gcc-commit-arrow").attrs.w, 26);
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-all")), /No changes to commit/);
  assert.match(words(find("gcc-commit-amend")), /HEAD is already on upstream/);
  click("gcc-commit-amend");
  await settle();
  assert.equal(run(root, "rev-parse", "HEAD"), head);
  assert.equal(words(find("gcc-commit")), "Amend commit");
  assert.equal(app.commitSubject.value(), "First subject");
  assert.equal(app.commitBody.value(), "First body");
  assert.match(words(find("gcc-chip-amend")), /Amend \u00D7/);
  app.commitSubject.set_value("Amended");
  click("gcc-commit");
  await settle();
  assert.equal(run(root, "log", "-1", "--format=%s"), "Amended");
  assert.equal(find("gcc-chip-amend"), null);
  assert.equal(app.commitSubject.value(), "");
  click("gcc-commit-arrow");
  assert.doesNotMatch(words(find("gcc-commit-amend")), /already on upstream/);
});

function tracking(root) {
  const remote = temp("gitstave-commit-origin-");
  run(remote, "init", "-qb", "main", "--bare");
  run(root, "remote", "add", "origin", remote);
  run(root, "push", "-qu", "origin", "main");
  return remote;
}

function stageFile(root, name = "stage.txt") {
  writeFileSync(join(root, name), `${name}\n`);
  run(root, "add", name);
}

function shift(ui, down) {
  ui.find("gitstave").attrs.on_modifiers_changed({ modifiers: { shift: down } }, ui.host.cx);
}

function fieldEvent(ui, field, event) {
  for (const fn of field._events[event] ?? []) fn({}, ui.host.cx);
}

test("Shift follows the focus and pointer and clears on release, an inactive window, menus and tab switches", async (t) => {
  const ui = await fixture(t);
  const { root, app, find, click, settle, refresh, host } = ui;
  tracking(root);
  stageFile(root);
  await refresh();
  const width = find("gcc-commit").attrs.w, redraws = host.bench.notifies;
  shift(ui, true);
  assert.equal(words(find("gcc-commit")), "Commit & push");
  assert.equal(find("gcc-commit").attrs.w, width);
  shift(ui, true);
  assert.equal(host.bench.notifies, redraws + 1);
  await settle();
  shift(ui, false);
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
  fieldEvent(ui, app.commitSubject, "focus");
  shift(ui, true);
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
  find("gcc-commit").attrs.on_mouse_move({ modifiers: { shift: true } }, host.cx);
  assert.equal(words(find("gcc-commit")), "Commit & push");
  find("gcc-commit").attrs.on_hover(false, host.cx);
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
  fieldEvent(ui, app.commitSubject, "blur");
  shift(ui, true);
  host.bench.active = false;
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
  host.bench.active = true;
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
  shift(ui, true);
  click("gcc-commit-arrow");
  click("gcc-commit-arrow");
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
  await settle();
  shift(ui, true);
  app.setView("history", host.cx);
  app.setView("changes", host.cx);
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
});

test("both click/label mismatches do nothing, description submit ignores Shift, and the menu arms a fixed push", async (t) => {
  const ui = await fixture(t);
  const { root, app, find, click, settle, refresh } = ui;
  const remote = tracking(root), base = run(root, "rev-parse", "HEAD");
  stageFile(root);
  await refresh();
  app.commitSubject.set_value("Local only");
  click("gcc-commit", { shift: true });
  assert.equal(run(root, "rev-parse", "HEAD"), base);
  assert.equal(words(find("gcc-commit")), "Commit & push");
  await settle();
  click("gcc-commit");
  assert.equal(run(root, "rev-parse", "HEAD"), base);
  assert.equal(words(find("gcc-commit")), "Commit 1 file");
  shift(ui, true);
  fieldEvent(ui, app.commitBody, "submit");
  await settle();
  assert.equal(run(root, "log", "-1", "--format=%s"), "Local only");
  assert.equal(run(remote, "rev-parse", "main"), base);
  stageFile(root, "second.txt");
  await refresh();
  app.commitSubject.set_value("Push from the menu");
  click("gcc-commit-arrow");
  await settle();
  assert.match(words(find("gcc-commit-push")), /origin\/main, with 1 earlier commit/);
  click("gcc-commit-push");
  assert.equal(words(find("gcc-commit")), "Commit & push");
  shift(ui, true);
  shift(ui, false);
  assert.equal(words(find("gcc-commit")), "Commit & push");
  assert.equal(run(root, "log", "-1", "--format=%s"), "Local only");
  fieldEvent(ui, app.commitBody, "submit");
  await settle();
  assert.equal(run(remote, "log", "-1", "--format=%s", "main"), "Push from the menu");
  assert.equal(find("gcc-chip-push"), null);
});

test("Shift explains each unavailable push and never falls back to a commit", async (t) => {
  const ui = await fixture(t);
  const { root, app, find, click, settle, refresh } = ui;
  stageFile(root);
  const check = async (reason) => {
    shift(ui, false);
    click("gcc-commit-arrow");
    await settle();
    assert.match(words(find("gcc-commit-push")), reason);
    click("gcc-commit-arrow");
    shift(ui, true);
    assert.equal(words(find("gcc-commit")), "Commit & push");
    assert.equal(find("gcc-commit").attrs.opacity, 0.45);
    assert.match(words(find("gcc-commit-form")), reason);
    const old = run(root, "rev-parse", "HEAD");
    app.commitSubject.set_value("must stay a draft");
    click("gcc-commit", { shift: true });
    assert.equal(run(root, "rev-parse", "HEAD"), old);
  };
  await refresh();
  await check(/Publish the branch first/);
  const remote = tracking(root);
  run(root, "switch", "-q", "--detach");
  await refresh();
  await check(/Checkout a branch/);
  run(root, "switch", "-qc", "topic", "--track", "origin/main");
  await refresh();
  await check(/Upstream is origin\/main.*Push targets/);
  run(root, "switch", "-q", "main");
  run(root, "branch", "local");
  run(root, "branch", "-q", "-u", "local");
  await refresh();
  await check(/Upstream is local branch local.*Push targets/);
  run(root, "branch", "-q", "-u", "origin/main");
  run(root, "remote", "add", "elsewhere", remote);
  run(root, "config", "branch.main.pushRemote", "elsewhere");
  await refresh();
  await check(/Upstream is origin\/main.*Push targets elsewhere\/main/);
  run(root, "config", "--unset", "branch.main.pushRemote");
  run(root, "config", "remote.origin.push", "main:other");
  await check(/Upstream is origin\/main.*Push targets origin\/other/);
  run(root, "config", "--unset", "remote.origin.push");
  app.remoteBusy = { action: "fetch", repo: app.repo, gen: app.gen, started: Date.now() };
  await check(/A remote action is in progress/);
  app.remoteBusy = null;
  shift(ui, false);
  click("gcc-commit-arrow");
  click("gcc-commit-amend");
  await check(/Amending requires a force push/);
  click("gcc-chip-amend");
  const other = repo(temp("gitstave-commit-ahead-"));
  run(other, "remote", "add", "origin", remote);
  run(other, "fetch", "origin");
  run(other, "reset", "--hard", "origin/main");
  stageFile(other, "upstream.txt");
  run(other, "commit", "-qm", "upstream is ahead");
  run(other, "push", "origin", "main");
  run(root, "fetch", "origin");
  await refresh();
  await check(/Pull first/);
});

test("the menu arms a new branch or a fixup and commits only after pressing the main button", async (t) => {
  const { root, app, find, click, settle, refresh } = await fixture(t);
  stageFile(root);
  await refresh();
  const base = run(root, "rev-parse", "HEAD");
  click("gcc-commit-arrow");
  click("gcc-commit-branch");
  find("gcc-commit-branch-name").state.set_value("topic/for-review");
  click("gcc-commit-branch-pick");
  assert.equal(run(root, "branch", "--show-current"), "main");
  app.commitSubject.set_value("Commit on topic");
  click("gcc-commit");
  await settle();
  assert.equal(run(root, "branch", "--show-current"), "topic/for-review");
  assert.equal(run(root, "rev-parse", "main"), base);
  stageFile(root, "second.txt");
  await refresh();
  click("gcc-commit-arrow");
  click("gcc-commit-fixup");
  await settle();
  click("gcc-recent-0");
  assert.equal(words(find("gcc-commit")), "Fixup commit");
  app.commitSubject.set_value("Draft for later");
  assert.equal(run(root, "log", "-1", "--format=%s"), "Commit on topic");
  click("gcc-commit");
  await settle();
  assert.equal(run(root, "log", "-1", "--format=%s"), "fixup! Commit on topic");
  assert.equal(app.commitSubject.value(), "Draft for later");
});

test("a due Changes poll uses the commit's fresh status and skips the old open diff", async (t) => {
  const { root, app, host, click, settle, refresh } = await fixture(t);
  stageFile(root);
  writeFileSync(join(root, "base.txt"), "unsaved side\n");
  await refresh();
  app.openChangeDiff(host.cx, app.changes.entries.find((entry) => entry.path === "base.txt"));
  await settle();
  const git = host.bench.exec, calls = [];
  host.bench.exec = (program, args, options) => {
    calls.push(args);
    return git(program, args, options);
  };
  app.lastPoll = 0;
  app.commitSubject.set_value("Use the commit status");
  click("gcc-commit");
  app.poll(host.cx);
  await settle();
  assert.equal(run(root, "log", "-1", "--format=%s"), "Use the commit status");
  assert.equal(calls.filter((args) => args.includes("status")).length, 2);
  assert.equal(calls.filter((args) => args.includes("diff")).length, 0);
  assert.ok(app.lastPoll > 0);
});

test("a real Shift-click keeps a rejected commit and Retry push leaves HEAD unchanged", async (t) => {
  const ui = await fixture(t);
  const { root, app, find, click, settle, refresh } = ui;
  const remote = tracking(root), base = run(root, "rev-parse", "HEAD");
  const hook = join(root, ".git", "hooks", "pre-push");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  stageFile(root);
  await refresh();
  app.commitSubject.set_value("Kept locally");
  shift(ui, true);
  await settle();
  click("gcc-commit", { shift: true });
  await settle();
  const head = run(root, "rev-parse", "HEAD");
  assert.notEqual(head, base);
  assert.equal(run(remote, "rev-parse", "main"), base);
  assert.equal(app.commitSubject.value(), "");
  assert.match(words(find("gcc-commit-error")), /^Committed\. Push failed:/);
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  click("gcc-retry-push");
  await settle();
  assert.equal(run(root, "rev-parse", "HEAD"), head);
  assert.equal(run(remote, "rev-parse", "main"), head);
  assert.equal(find("gcc-retry-push"), null);
});

test("Commit & publish chooses a remote and an amended published commit goes through the force lease dialog", async (t) => {
  const { root, app, find, click, settle, refresh } = await fixture(t);
  const remote = temp("gitstave-publish-one-"), other = temp("gitstave-publish-two-");
  for (const [name, dir] of [["alpha", remote], ["beta", other]]) {
    run(dir, "init", "-qb", "main", "--bare");
    run(root, "remote", "add", name, dir);
  }
  stageFile(root);
  await refresh();
  click("gcc-commit-arrow");
  await settle();
  click("gcc-commit-publish");
  assert.equal(words(find("gcc-publish-1")), "beta");
  click("gcc-publish-1");
  assert.equal(words(find("gcc-commit")), "Commit & publish");
  app.commitSubject.set_value("Published");
  click("gcc-commit");
  await settle();
  const published = run(other, "rev-parse", "main");
  assert.equal(run(root, "rev-parse", "--symbolic-full-name", "@{upstream}"), "refs/remotes/beta/main");
  assert.throws(() => run(remote, "rev-parse", "--verify", "main"));
  click("gcc-commit-arrow");
  click("gcc-commit-amend");
  await settle();
  click("gcc-commit-arrow");
  await settle();
  click("gcc-commit-force");
  assert.equal(words(find("gcc-commit")), "Amend & review force push");
  app.commitSubject.set_value("Amended");
  click("gcc-commit");
  await settle();
  assert.equal(run(other, "rev-parse", "main"), published);
  assert.match(words(find("gc-remote-ask")), /Force push to beta\/main.*Published/);
  assert.equal(app.remoteAsk.expected, published);
  click("gc-remote-confirm-force");
  await settle();
  assert.equal(run(other, "log", "-1", "--format=%s", "main"), "Amended");
});

test("the message agent reads a staged snapshot, fills only an untouched form, and drops a changed index", async (t) => {
  const ui = await fixture(t);
  const { root, app, click, settle, refresh, host } = ui;
  const head = run(root, "rev-parse", "HEAD");
  stageFile(root);
  await refresh();
  host.bench.knownAgents = () => [{ key: "codex", name: "Codex", installed: true, run: ["codex", "--no-daemon"] }];
  let label;
  host.bench.hc = (args) => {
    if (args[0] === "run") {
      label = args.find((value) => value.startsWith("gitstave.message=")).split("=")[1];
      const cwd = args[args.indexOf("--cwd") + 1];
      assert.notEqual(cwd.toLowerCase(), root.toLowerCase());
      assert.match(readFileSync(join(cwd, label + ".diff"), "utf8"), /\+stage.txt/);
      return { code: 0, stdout: '{"address":"draft-agent"}', stderr: "" };
    }
    assert.deepEqual(args, ["read", "--lines", "100", "draft-agent"]);
    return { code: 0, stdout: `\u2022 ${label}_BEGIN\n  Suggested subject\n\n  Suggested body\n  ${label}_END\n`, stderr: "" };
  };
  const start = async () => {
    host.bench.terminals = [];
    click("gcc-commit-arrow");
    click("gcc-commit-message-agent");
    await settle();
    click("gcc-message-agent-0");
    await settle();
    assert.ok(label);
  };
  const finish = async () => {
    host.bench.terminals = [{ labels: { "gitstave.message": label }, address: "draft-agent", state: "live", status: "done", turn: 1 }];
    app.messageAgent.tick(host.cx);
    await settle();
  };
  await start();
  await finish();
  assert.equal(app.commitSubject.value(), "Suggested subject");
  assert.equal(app.commitBody.value(), "Suggested body");
  app.commitSubject.set_value("");
  app.commitBody.set_value("");
  await start();
  app.commitSubject.set_value("I typed this");
  fieldEvent(ui, app.commitSubject, "change");
  await finish();
  assert.equal(app.commitSubject.value(), "I typed this");
  app.commitSubject.set_value("");
  await start();
  stageFile(root, "other.txt");
  await finish();
  assert.equal(app.commitSubject.value(), "");
  assert.equal(run(root, "rev-parse", "HEAD"), head);
  assert.deepEqual(run(root, "diff", "--cached", "--name-only").split("\n"), ["other.txt", "stage.txt"]);
});

test("the message agent's file wins over wrapped screen lines and keeps the body's indentation", async (t) => {
  const ui = await fixture(t);
  const { root, app, click, settle, refresh, host } = ui;
  stageFile(root);
  await refresh();
  host.bench.knownAgents = () => [{ key: "codex", name: "Codex", installed: true, run: ["codex"] }];
  let label, cwd, task, reads = 0;
  const subject = "A subject that is much wider than the terminal it was printed in";
  host.bench.hc = (args) => {
    if (args[0] === "run") {
      label = args.find((value) => value.startsWith("gitstave.message=")).split("=")[1];
      cwd = args[args.indexOf("--cwd") + 1];
      task = args.join(" ");
      return { code: 0, stdout: '{"address":"file-agent"}', stderr: "" };
    }
    reads++;
    // The screen wraps the subject; only the file has it whole.
    return { code: 0, stdout: `${label}_BEGIN\nA subject that is much\nwider\n${label}_END\n`, stderr: "" };
  };
  host.bench.terminals = [];
  click("gcc-commit-arrow");
  click("gcc-commit-message-agent");
  await settle();
  click("gcc-message-agent-0");
  await settle();
  assert.match(task, new RegExp(`${label}\\.msg`));
  writeFileSync(join(cwd, label + ".msg"), `${subject}\r\n\r\n- item\r\n    indented detail\r\n`);
  host.bench.terminals = [{ labels: { "gitstave.message": label }, address: "file-agent", state: "live", status: "done", turn: 1 }];
  app.messageAgent.tick(host.cx);
  await settle();
  assert.equal(reads, 0);
  assert.equal(app.commitSubject.value(), subject);
  assert.equal(app.commitBody.value(), "- item\n    indented detail");
  assert.throws(() => readFileSync(join(cwd, label + ".msg")));
});

test("the external diff snapshots index and HEAD blobs in checkout form", async (t) => {
  const { root, host } = await fixture(t);
  const { externalDiff } = await import("../mods/gitstave/ui/outside.js");
  run(root, "config", "core.autocrlf", "true");
  writeFileSync(join(root, "crlf.txt"), "one\r\ntwo\r\n");
  run(root, "add", "crlf.txt");
  run(root, "commit", "-qm", "crlf");
  const head = run(root, "rev-parse", "HEAD");
  const real = host.bench.exec;
  const seen = [];
  host.bench.exec = async (program, args, options) => {
    const view = args.indexOf("gitstave-view");
    if (view >= 0) {
      seen.push(readFileSync(args[view + 3], "utf8"));
      return { code: 1, stdout: "", stderr: "no editor" };
    }
    if (args.includes("gitstave-snapshot")) assert.ok(args.some((a) => a.includes("cat-file --filters")));
    return real(program, args, options);
  };
  try {
    writeFileSync(join(root, "crlf.txt"), "one\r\ntwo\r\nthree\r\n");
    assert.equal(await externalDiff({ root, head }, { path: "crlf.txt", group: "unstaged", code: "M" }), "no editor");
    run(root, "add", "crlf.txt");
    assert.equal(await externalDiff({ root, head }, { path: "crlf.txt", group: "staged", code: "M" }), "no editor");
  } finally {
    host.bench.exec = real;
  }
  // Both the index side and the HEAD side come out with CRLF, like the file.
  assert.deepEqual(seen, ["one\r\ntwo\r\n", "one\r\ntwo\r\n"]);
});

test("an agent claim disables the commit button and dims Stashes Apply and Drop", async (t) => {
  const { root, app, host, find, click, settle, refresh } = await fixture(t);
  writeFileSync(join(root, "base.txt"), "saved\n");
  run(root, "stash", "push", "-qm", "saved");
  stageFile(root);
  await refresh();
  app.commitSubject.set_value("must wait");
  const head = run(root, "rev-parse", "HEAD");
  const commitClick = find("gcc-commit").attrs.on_click;
  const key = app.agentJob.key();
  setShared("gitstave.jobs", { [key]: { state: "working", token: "claim", started: Date.now(), agent: { name: "Agent" } } });
  commitClick({ modifiers: {} }, host.cx);
  await settle();
  assert.equal(run(root, "rev-parse", "HEAD"), head);
  app.setView("stashes", host.cx);
  await settle();
  assert.equal(find("gcs-apply").attrs.opacity, 0.45);
  assert.equal(find("gcs-drop").attrs.opacity, 0.45);
  setShared("gitstave.jobs", {});
  assert.equal(find("gcs-apply").attrs.opacity, undefined);
  assert.equal(find("gcs-drop").attrs.opacity, undefined);
});

test("Commit all and Skip hooks have removable chips and reset after a commit", async (t) => {
  const { root, app, find, click, settle, refresh } = await fixture(t);
  writeFileSync(join(root, "new.txt"), "new\n");
  writeFileSync(join(root, "filtered.txt"), "outside the file search\n");
  await refresh();
  app.filesQuery = "new.txt";
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-all")), /Commit all changes \(1\).*Includes 1 untracked file/);
  click("gcc-commit-all");
  assert.equal(run(root, "status", "--porcelain"), "?? filtered.txt\n?? new.txt");
  assert.equal(words(find("gcc-commit")), "Commit all 1 file");
  click("gcc-chip-all");
  assert.equal(words(find("gcc-commit")), "Commit 0 files");
  click("gcc-commit-arrow");
  click("gcc-commit-skip-hooks");
  assert.match(words(find("gcc-chip-skip-hooks")), /Skip hooks \u00D7/);
  click("gcc-chip-skip-hooks");
  assert.equal(find("gcc-chip-skip-hooks"), null);
  click("gcc-commit-arrow");
  click("gcc-commit-skip-hooks");
  click("gcc-commit-arrow");
  click("gcc-commit-signoff");
  click("gcc-commit-arrow");
  click("gcc-commit-all");
  app.commitSubject.set_value("Add file");
  click("gcc-commit");
  await settle();
  assert.equal(run(root, "show", "HEAD:new.txt"), "new");
  assert.equal(run(root, "status", "--porcelain"), "?? filtered.txt");
  assert.match(run(root, "log", "-1", "--format=%B"), /Signed-off-by: Commit Menu Test <menu@example.com>/);
  assert.equal(find("gcc-chip-all"), null);
  assert.equal(find("gcc-chip-skip-hooks"), null);
});

test("switching worktrees and repositories resets one-shot modes and remembers Sign off per repository", async (t) => {
  const { root, app, host, find, click, settle } = await fixture(t);
  const paths = temp("gitstave-commit-switch-");
  const sibling = join(paths, "sibling");
  run(root, "worktree", "add", "-qb", "sibling", sibling);
  const other = repo(join(paths, "other"));
  click("gcc-commit-arrow");
  click("gcc-commit-signoff");
  click("gcc-commit-arrow");
  click("gcc-commit-skip-hooks");
  click("gcc-commit-arrow");
  click("gcc-commit-amend");
  await settle();
  assert.ok(find("gcc-chip-amend"));
  app.selectWorktree(sibling, host.cx);
  await settle();
  assert.equal(find("gcc-chip-amend"), null);
  assert.equal(find("gcc-chip-skip-hooks"), null);
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-signoff")), /\u2713/);
  click("gcc-commit-amend");
  await settle();
  app.openPath(host.cx, other);
  await settle();
  assert.equal(find("gcc-chip-amend"), null);
  click("gcc-commit-arrow");
  assert.doesNotMatch(words(find("gcc-commit-signoff")), /\u2713/);
  app.openPath(host.cx, root);
  await settle();
  click("gcc-commit-arrow");
  assert.match(words(find("gcc-commit-signoff")), /\u2713/);
});

test("Recent messages fills an empty draft and asks before replacing typed text", async (t) => {
  const { app, find, click, settle } = await fixture(t);
  const openRecent = async () => {
    click("gcc-commit-arrow");
    click("gcc-commit-recent");
    await settle();
    assert.match(words(find("gcc-recent-0")), /First subject/);
  };
  await openRecent();
  click("gcc-recent-0");
  assert.equal(app.commitSubject.value(), "First subject");
  assert.equal(app.commitBody.value(), "First body");
  app.commitSubject.set_value("My draft");
  app.commitBody.set_value("My body");
  await openRecent();
  click("gcc-recent-0");
  assert.ok(find("gcc-recent-ask"));
  assert.equal(app.commitSubject.value(), "My draft");
  click("gcc-recent-cancel");
  assert.equal(app.commitBody.value(), "My body");
  await openRecent();
  click("gcc-recent-0");
  click("gcc-recent-replace");
  assert.equal(app.commitSubject.value(), "First subject");
  assert.equal(app.commitBody.value(), "First body");
});

test("a message agent without a status, or missing from one list, keeps its job and its diff", async (t) => {
  const ui = await fixture(t);
  const { root, app, click, settle, refresh, host } = ui, b = host.bench;
  stageFile(root);
  await refresh();
  b.knownAgents = () => [{ key: "codex", name: "Codex", installed: true, run: ["codex"] }];
  let file, terminal, label;
  b.hc = (args) => {
    if (args[0] === "run") {
      label = args.find((value) => value.startsWith("gitstave.message=")).split("=")[1];
      file = join(args[args.indexOf("--cwd") + 1], label + ".diff");
      terminal = { address: "draft", state: "live", status: null, turn: 0, labels: { "gitstave.message": label } };
      b.terminals = [terminal];
      return { code: 0, stdout: '{"address":"draft"}', stderr: "" };
    }
    if (args[0] === "get") return terminal ? { code: 0, stdout: JSON.stringify(terminal), stderr: "" } : { code: 3, stdout: "", stderr: "not found" };
    return { code: 0, stdout: `${label}_BEGIN\nDrafted\n${label}_END\n`, stderr: "" };
  };
  const start = async () => {
    click("gcc-commit-arrow");
    click("gcc-commit-message-agent");
    await settle();
    click("gcc-message-agent-0");
    await settle();
    app.messageAgent.job.started -= 61_000;
  };
  const tick = async () => { app.messageAgent.tick(host.cx); await settle(); };
  await start();
  await tick();
  assert.ok(app.messageAgent.job);
  assert.match(readFileSync(file, "utf8"), /stage\.txt/);
  b.terminals = [];
  for (let i = 0; i < 4; i++) await tick();
  assert.ok(app.messageAgent.job, "Herdr still has the terminal");
  b.terminals = [terminal];
  Object.assign(terminal, { status: "done", turn: 1 });
  await tick();
  assert.equal(app.commitSubject.value(), "Drafted");
  assert.throws(() => readFileSync(file));
  app.commitSubject.set_value("");

  await start();
  Object.assign(terminal, { status: "error", turn: 1 });
  await tick();
  assert.equal(app.messageAgent.job, null);
  assert.ok(readFileSync(file, "utf8"), "the terminal lives on");
  terminal.state = "finished";
  await tick();
  assert.throws(() => readFileSync(file));
  assert.deepEqual(b.shared["gitstave.messages"], {});

  await start();
  terminal = null;
  b.terminals = [];
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(app.messageAgent.job, null);
  assert.match(app.commitError, /did not return/);
  app.commitError = null;

  await start();
  await app.close(host.cx);
  assert.ok(readFileSync(file, "utf8"), "closing Gitstave leaves the agent its diff");
});
