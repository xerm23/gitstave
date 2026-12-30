import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";
import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";
import { clickListItem, clickListRow } from "./stubs/ui/builder.mjs";

test.after(cleanup);

// Simulate the UI host and run the real controller, views and Git modules.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../history.js" || specifier === "../changes.js") {
      return next(new URL(specifier, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const { default: Gitstave } = await import("../mods/gitstave/ui/app.js");

const git = (root, ...args) => sh(root, args).trim();
const branch = (root) => git(root, "branch", "--show-current");
const readList = (args) => args.includes("for-each-ref") && args.some((arg) => arg.includes("%(upstream:track)"));

function find(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const item = find(child, id);
    if (item) return item;
  }
  return null;
}

function words(node) {
  if (typeof node === "string") return node;
  return (node?._children ?? []).map(words).join(" ");
}

async function fixture(t, setup = () => {}) {
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const root = initRepo(temp("gitstave-ui-branches-"));
  const base = commit(root, "Base", { files: { "shared.txt": "base\n" } });
  const paths = setup(root, base);
  const calls = [];
  const host = new Host(makeBench(root, {
    exec(program, args, options) {
      calls.push(args);
      return new Promise((resolve, reject) => {
        execFile(program, args, { cwd: options?.cwd, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error);
          else resolve({ code: error?.code ?? 0, stdout, stderr });
        });
      });
    },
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
  const element = (id) => find(app.render(host.cx), id);
  const click = (id) => {
    const tree = app.render(host.cx);
    const node = find(tree, id);
    if (node && id.startsWith("gbr-row-")) return clickListItem(find(tree, "gbr-list"), node, host.cx);
    if (id.startsWith("gch-menu-")) return clickListRow(tree, id, host.cx);
    if (node?.tag === "radio") return node.attrs.on_change(true, host.cx);
    assert.ok(node?.attrs.on_click, `Expected clickable ${id}`);
    node.attrs.on_click({}, host.cx);
  };
  const input = (id, text) => {
    const state = element(id).state;
    state.set_value(text);
    for (const handle of state._events.change ?? []) handle({}, host.cx);
  };
  const popup = async () => {
    click("gc-branches");
    await settle();
  };
  const historyMenu = (sha) => app.openHistoryRowMenu(sha, {}, host.cx);
  return { root, base, paths, app, host, calls, settle, element, click, input, popup, historyMenu };
}

function remoteFixture(root, base) {
  const origin = temp("gitstave-ui-branches-origin-");
  git(origin, "init", "--bare", "-b", "main");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-u", "origin", "main");
  git(root, "push", "origin", `${base}:refs/heads/topic`);
  git(root, "tag", "-am", "First release", "release", base);
  git(root, "push", "origin", "refs/tags/release");
  return { origin };
}

test("Changes blocks commit and stage while a same-tip checkout hook is running", async (t) => {
  const ui = await fixture(t, (root) => {
    git(root, "branch", "other");
    write(root, "staged.txt", "staged\n");
    git(root, "add", "staged.txt");
    write(root, "later.txt", "later\n");
    write(root, ".git/hooks/post-checkout", [
      "#!/bin/sh", 'touch "$PWD/.git/checkout-running"', "n=0",
      'while test "$n" -lt 400; do',
      '  test ! -e "$PWD/.git/checkout-release" || exit 0',
      "  sleep 0.05", "  n=$((n + 1))", "done", "exit 1",
    ].join("\n") + "\n");
    chmodSync(join(root, ".git/hooks/post-checkout"), 0o755);
  });
  await ui.popup();
  ui.click("gbr-row-local-other");
  ui.click("gbr-checkout");
  assert.equal(ui.app.branches.ask?.kind, "checkout");
  ui.click("gbr-ask-ok");
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(join(ui.root, ".git/checkout-running")) && Date.now() < deadline) await delay(20);
    assert.equal(branch(ui.root), "other");
    assert.ok(ui.app.branches.job);
    ui.app.setView("changes", ui.host.cx);
    ui.app.performWrite(ui.host.cx, "stage", ui.app.changes.groups.unstaged);
    ui.app.performWrite(ui.host.cx, "commit", [], "wrong branch");
    const { operation } = ui.app.changes;
    ui.app.changes.operation = { name: "merge", label: "merge" };
    ui.app.requestOperation("continue", ui.host.cx);
    ui.app.runOperation({ action: "continue", review: ui.app.changes.review, gen: ui.app.gen, root: ui.root }, ui.host.cx);
    ui.app.changes.operation = operation;
    assert.equal(ui.app.pendingWrites, 0);
    assert.equal(ui.app.lockReason(), "Wait for the branch action to finish.");
  } finally {
    write(ui.root, ".git/checkout-release", "");
    await ui.settle();
  }
  assert.equal(git(ui.root, "rev-parse", "HEAD"), ui.base);
  assert.equal(git(ui.root, "diff", "--cached", "--name-only"), "staged.txt");
});

test("Branches draws the tracking separator and running ellipsis", async (t) => {
  const ui = await fixture(t, remoteFixture);
  await ui.popup();
  assert.match(words(ui.element("gbr-row-local-main")), /origin\/main/);
  // A linked worktree adds a second status alongside the upstream.
  const tree = temp("gitstave-ui-branch-linked-");
  git(ui.root, "worktree", "add", "-b", "topic", tree, "origin/topic");
  ui.app.branches.load(ui.host.cx);
  await ui.settle();
  assert.match(words(ui.element("gbr-row-local-topic")), / \u00B7 origin\/topic/);
  ui.click("gbr-row-remotehost-origin");
  ui.click("gbr-fetch");
  assert.match(words(ui.element("gbranches")), /Running\u2026/);
  await ui.settle();
});

test("the header loads branch groups only on demand and searches without starting Git", async (t) => {
  const ui = await fixture(t, remoteFixture);
  assert.equal(ui.calls.filter(readList).length, 0);
  assert.equal(ui.element("gbranches"), null);
  await ui.popup();
  assert.equal(ui.calls.filter(readList).length, 1);
  for (const id of ["gbr-row-local-main", "gbr-row-remote-origin/topic", "gbr-row-tag-release", "gbr-row-remotehost-origin"]) {
    assert.ok(ui.element(id), id);
  }
  const count = ui.calls.length;
  ui.input("gbr-search-input", "TOPIC");
  assert.ok(ui.element("gbr-row-remote-origin/topic"));
  ui.app.branches.job = {};
  assert.match(words(ui.element("gbranches")), /Running\u2026/);
  ui.app.branches.job = null;
  assert.equal(ui.element("gbr-row-local-main"), null);
  assert.equal(ui.calls.length, count);
  ui.app.keyDown({ key: "escape" }, ui.host.cx);
  assert.equal(ui.element("gbranches"), null);
});

test("the popup's Checkout opens the checkout dialog over the popup, and a checkout closes both", async (t) => {
  const ui = await fixture(t, (root) => {
    git(root, "switch", "-c", "feature");
    commit(root, "Feature", { files: { "shared.txt": "feature\n" } });
    git(root, "switch", "main");
    write(root, "untracked.txt", "local untracked\n");
  });
  await ui.popup();
  ui.click("gbr-row-local-feature");
  let focused = 0;
  const focus = ui.app.handle.focus;
  ui.app.handle.focus = () => { focused++; };
  ui.click("gbr-checkout");
  ui.app.handle.focus = focus;
  assert.equal(ui.app.branches.ask?.kind, "checkout", "nothing is switched yet");
  assert.equal(focused, 1, "the dialog takes the keyboard from the popup's field");
  assert.match(words(ui.element("gbr-ask-title")), /Checkout feature/);
  assert.match(words(ui.element("gbr-ask-ok")), /^Checkout$/);
  assert.ok(ui.element("gbranches"), "the popup stays behind the dialog");
  // The dialog paints after the popup.
  const tree = ui.app.render(ui.host.cx);
  const order = [];
  (function walk(node) {
    if (node?.attrs?.id === "gbranches" || node?.attrs?.id === "gbr-ask") order.push(node.attrs.id);
    for (const child of node?._children ?? []) walk(child);
  })(tree);
  assert.deepEqual(order, ["gbranches", "gbr-ask"]);
  // Escape closes the dialog first, handing the keyboard back to the popup's
  // field, then the popup.
  let fieldFocused = 0;
  const fieldFocus = ui.app.branches.field.focus;
  ui.app.branches.field.focus = () => { fieldFocused++; };
  ui.app.keyDown({ key: "escape" }, ui.host.cx);
  ui.app.branches.field.focus = fieldFocus;
  assert.equal(ui.app.branches.ask, null);
  assert.equal(fieldFocused, 1, "the popup's field has the keyboard again");
  assert.ok(ui.element("gbranches"));
  assert.equal(branch(ui.root), "main");
  // Enter in the popup and a double-click on a row open it too.
  ui.app.keyDown({ key: "enter" }, ui.host.cx);
  assert.equal(ui.app.branches.ask?.kind, "checkout", "Enter checks the selected row out");
  ui.app.keyDown({ key: "escape" }, ui.host.cx);
  const tree2 = ui.app.render(ui.host.cx);
  const row = find(tree2, "gbr-row-local-feature");
  ui.app.branches.press = { click_count: 1 };
  clickListItem(find(tree2, "gbr-list"), row, ui.host.cx);
  assert.equal(ui.app.branches.ask, null, "a single click only selects");
  ui.app.branches.press = { click_count: 2 };
  clickListItem(find(tree2, "gbr-list"), row, ui.host.cx);
  assert.equal(ui.app.branches.ask?.kind, "checkout", "a double-click opens the dialog");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(branch(ui.root), "feature");
  assert.equal(ui.app.branches.ask, null);
  assert.equal(ui.element("gbranches"), null, "the popup closes on success");
  assert.equal(git(ui.root, "stash", "list"), "");
  assert.equal(git(ui.root, "status", "--porcelain"), "?? untracked.txt");
});

test("the checkout dialog keeps a blocked switch open and a conflicting reapply opens Changes", async (t) => {
  const ui = await fixture(t, (root) => {
    git(root, "switch", "-c", "feature");
    commit(root, "Feature", { files: { "shared.txt": "feature\n" } });
    git(root, "switch", "main");
    write(root, "shared.txt", "local\n");
  });
  const { app, host } = ui;
  app.setView("branches", host.cx);
  await ui.settle();
  app.refSections.selected.branches = "local:feature";
  app.refSections.checkout("branches", host.cx);
  assert.equal(app.branches.ask?.kind, "checkout");
  assert.match(words(ui.element("gbr-ask-title")), /Checkout feature/);
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(branch(ui.root), "main");
  assert.equal(app.branches.ask?.kind, "checkout", "blocked keeps the dialog");
  assert.match(app.branches.ask.error, /Local changes would be overwritten\. Choose Stash and reapply or Discard\./);
  app.branches.setLocal("stash", host.cx);
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(branch(ui.root), "feature");
  assert.equal(app.branches.ask, null);
  assert.equal(app.view, "changes");
  assert.match(app.stashConflict?.name ?? "", /Gitstave: checkout feature/);
  assert.match(git(ui.root, "stash", "list"), /Gitstave: checkout feature/);
});

test("a held branch offers Open that worktree and opens its checkout", async (t) => {
  const ui = await fixture(t, (root) => {
    const linked = temp("gitstave-ui-branches-linked-");
    git(root, "worktree", "add", "-b", "feature", linked);
    return { linked };
  });
  await ui.popup();
  ui.click("gbr-row-local-feature");
  assert.match(words(ui.element("gbr-open-worktree")), /Open that worktree/);
  assert.equal(ui.element("gbr-checkout"), null);
  ui.click("gbr-open-worktree");
  await ui.settle();
  assert.equal(ui.app.repo.root.toLowerCase(), ui.paths.linked.replace(/\\/g, "/").toLowerCase());
  assert.equal(branch(ui.root), "main");
});

test("History checks out a branch and its New branch dialog can switch to the new ref", async (t) => {
  const ui = await fixture(t, (root) => {
    git(root, "switch", "-c", "side");
    const tip = commit(root, "Side", { files: { "side.txt": "side\n" } });
    git(root, "switch", "main");
    return { tip };
  });
  ui.historyMenu(ui.paths.tip);
  const item = ui.app.rowMenuItems().flat().find((item) => item.label === "Checkout branch side");
  assert.ok(item);
  ui.click(`gch-menu-${item.id}`);
  await ui.settle();
  assert.equal(ui.app.branches.ask?.kind, "checkout", "the row menu opens the checkout dialog");
  assert.equal(branch(ui.root), "main");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(branch(ui.root), "side");
  ui.historyMenu(ui.base);
  ui.click("gch-menu-branch");
  ui.input("gch-ask-input", "from-history");
  ui.click("gch-ask-switch");
  ui.app.commitAskExec(ui.host.cx);
  await ui.settle();
  assert.equal(branch(ui.root), "from-history");
  assert.equal(git(ui.root, "rev-parse", "HEAD"), ui.base);
});

test("remote checkout tracks its branch and a differently named branch has no upstream", async (t) => {
  const ui = await fixture(t, remoteFixture);
  await ui.popup();
  ui.click("gbr-row-remote-origin/topic");
  ui.click("gbr-new-from-row");
  ui.input("gbr-ask-input", "work");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(branch(ui.root), "work");
  assert.equal(git(ui.root, "for-each-ref", "--format=%(upstream)", "refs/heads/work"), "");
  ui.click("gbr-row-remote-origin/topic");
  ui.click("gbr-checkout");
  assert.equal(ui.app.branches.ask?.kind, "checkout");
  assert.match(words(ui.element("gbr-ask-title")), /Track origin\/topic/);
  assert.equal(ui.app.branches.input.value(), "topic");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(branch(ui.root), "topic");
  assert.equal(ui.element("gbranches"), null, "the popup closes on success");
  assert.equal(git(ui.root, "rev-parse", "--symbolic-full-name", "@{upstream}"), "refs/remotes/origin/topic");
});

test("unmerged branch deletion takes a second confirmation", async (t) => {
  const ui = await fixture(t, (root) => {
    git(root, "switch", "-c", "unmerged");
    commit(root, "Unmerged", { files: { "extra.txt": "extra\n" } });
    git(root, "switch", "main");
  });
  await ui.popup();
  ui.click("gbr-row-local-unmerged");
  ui.click("gbr-delete");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.match(words(ui.element("gbr-ask")), /unmerged commits.*Delete anyway/);
  assert.equal(git(ui.root, "branch", "--list", "unmerged"), "unmerged");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(git(ui.root, "branch", "--list", "unmerged"), "");
});

test("remote branch and tag deletion name the remote and wait for confirmation", async (t) => {
  const ui = await fixture(t, remoteFixture);
  const { origin } = ui.paths;
  await ui.popup();
  ui.click("gbr-row-remote-origin/topic");
  ui.click("gbr-delete-remote-branch");
  assert.match(words(ui.element("gbr-ask")), /Delete branch topic on origin/);
  assert.equal(git(origin, "rev-parse", "refs/heads/topic"), ui.base);
  ui.click("gbr-ask-cancel");
  ui.click("gbr-delete-remote-branch");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(git(origin, "for-each-ref", "refs/heads/topic"), "");
  ui.click("gbr-row-tag-release");
  ui.click("gbr-delete-remote-tag");
  assert.match(words(ui.element("gbr-ask")), /Delete the tag release on origin/);
  assert.ok(git(origin, "for-each-ref", "refs/tags/release"));
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(git(origin, "for-each-ref", "refs/tags/release"), "");
  assert.ok(git(ui.root, "for-each-ref", "refs/tags/release"));
});

test("a rebase conflict opens the Changes conflict prompt, locks branch writes and allows fetch", async (t) => {
  const ui = await fixture(t, (root, base) => {
    remoteFixture(root, base);
    git(root, "switch", "-c", "onto");
    commit(root, "Different base", { files: { "shared.txt": "onto\n" } });
    git(root, "switch", "main");
    commit(root, "Different change", { files: { "shared.txt": "main\n" } });
  });
  await ui.popup();
  ui.click("gbr-row-local-onto");
  ui.click("gbr-rebase");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(ui.app.view, "changes");
  assert.equal(ui.app.changes.operation?.name, "rebase");
  assert.match(words(ui.element("gc-conflict-prompt")), /Rebase stopped on conflicts/i);
  ui.click("gc-conflict-manual");
  ui.click("gc-conflict-start");
  await ui.settle();
  await ui.popup();
  ui.click("gbr-row-local-onto");
  assert.equal(ui.element("gbr-checkout").attrs.opacity, 0.45);
  assert.equal(ui.element("gbr-rename").attrs.opacity, 0.45);
  ui.click("gbr-checkout");
  assert.equal(ui.app.changes.operation?.name, "rebase");
  ui.click("gbr-row-remotehost-origin");
  assert.equal(ui.element("gbr-fetch").attrs.opacity, undefined);
  const before = ui.calls.filter((args) => args.join(" ") === "fetch -- origin").length;
  ui.click("gbr-fetch");
  await ui.settle();
  assert.equal(ui.calls.filter((args) => args.join(" ") === "fetch -- origin").length, before + 1);
});

// Holds the Git commands that match until release.
function hold(bench, match) {
  const exec = bench.exec;
  let release, hit;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { hit = resolve; });
  bench.exec = async (program, args, options) => {
    if (match(args)) { hit(); await gate; }
    return exec(program, args, options);
  };
  return { reached, release() { bench.exec = exec; release(); } };
}

test("the open popup keeps its rows and the picked branch while it is read again", async (t) => {
  const ui = await fixture(t, (root) => { git(root, "branch", "other"); git(root, "branch", "spare"); });
  await ui.popup();
  ui.click("gbr-row-local-other");
  const { list } = ui.app.branches;
  const old = ui.app.render(ui.host.cx);
  const held = hold(ui.host.bench, readList);
  ui.app.branches.load(ui.host.cx);
  await held.reached;
  try {
    assert.equal(ui.app.branches.list, list);
    assert.ok(ui.element("gbr-row-local-spare"));
    assert.ok(ui.element("gbr-checkout"));
    assert.doesNotMatch(words(ui.element("gbranches")), /Reading branches/);
  } finally { held.release(); }
  await ui.settle();
  assert.notEqual(ui.app.branches.list, list);
  assert.equal(ui.app.branches.selected.key, "local:other");
  assert.ok(ui.element("gbr-checkout"));
  // A button of the frame before belongs to a row that is gone.
  find(old, "gbr-delete").attrs.on_click({}, ui.host.cx);
  assert.equal(ui.app.branches.ask, null);

  // Held rows carry their own OID: a branch that moved meanwhile is refused.
  const moved = git(ui.root, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Moved");
  git(ui.root, "update-ref", "refs/heads/other", moved);
  ui.click("gbr-delete");
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(git(ui.root, "rev-parse", "refs/heads/other"), moved);
  assert.ok(ui.app.branches.ask.error);
  // The rows behind the refused dialog are still drawn.
  assert.ok(ui.element("gbr-row-local-spare"));
  ui.click("gbr-ask-cancel");
  await ui.settle();
  assert.equal(ui.app.branches.list.locals.find((row) => row.name === "other").sha, moved);

  const { exec } = ui.host.bench;
  ui.host.bench.exec = (program, args, options) => readList(args)
    ? Promise.reject(new Error("refs broke")) : exec(program, args, options);
  ui.app.branches.load(ui.host.cx);
  await ui.settle();
  assert.match(words(ui.element("gbr-error")), /refs broke/);
  assert.ok(ui.element("gbr-row-local-spare"));
});

test("the Stashes tab keeps its files and diff while the stack is read again", async (t) => {
  const ui = await fixture(t, (root) => {
    write(root, "shared.txt", "stashed\n");
    git(root, "stash", "push", "-m", "kept");
  });
  ui.app.setView("stashes", ui.host.cx);
  await ui.settle();
  const { files, diff } = ui.app.stashes;
  assert.ok(files.length && diff.rows.length);
  write(ui.root, "shared.txt", "newer\n");
  git(ui.root, "stash", "push", "-m", "newer");
  const held = hold(ui.host.bench, (args) => !args.includes("stash"));
  ui.app.refreshStashes(ui.host.cx, { quiet: true });
  try {
    const deadline = Date.now() + 20000;
    while (ui.app.stashes.list.length < 2 && Date.now() < deadline) await delay(20);
    assert.equal(ui.app.stashes.list.length, 2);
    assert.equal(ui.app.stashes.files, files);
    assert.equal(ui.app.stashes.diff, diff);
  } finally { held.release(); }
  await ui.settle();
  assert.equal(ui.app.stashes.diff, diff);
  assert.equal(ui.app.stashes.list[1].oid, ui.app.stashes.selected);

  // An empty stack is content too.
  git(ui.root, "stash", "clear");
  ui.app.refreshStashes(ui.host.cx);
  await ui.settle();
  const again = hold(ui.host.bench, (args) => args.includes("stash"));
  ui.app.refreshStashes(ui.host.cx);
  await again.reached;
  try { assert.match(words(ui.app.render(ui.host.cx)), /No stashes/); }
  finally { again.release(); }
  await ui.settle();
});

test("a config change keeps the push destination drawn until it is read again", async (t) => {
  const ui = await fixture(t, remoteFixture);
  ui.app.setView("changes", ui.host.cx);
  await ui.settle();
  ui.app.toggleCommitMenu(ui.host.cx);
  await ui.settle();
  const info = ui.app.commitPushInfo, { data } = info;
  assert.equal(data.branch, "main");
  const held = hold(ui.host.bench, (args) => args.includes("config"));
  for (const watch of ui.host.bench.watches) watch.emit([`${ui.root}/.git/config`]);
  try {
    const deadline = Date.now() + 20000;
    while (ui.app.commitPushInfo === info && Date.now() < deadline) await delay(5);
    assert.notEqual(ui.app.commitPushInfo, info);
    assert.equal(ui.app.commitPushInfo.data, data);
  } finally { held.release(); }
  await ui.settle();
  assert.equal(ui.app.commitPushInfo.data, data);
});

test("every dialog and menu goes with the worktree it was opened for", async (t) => {
  const ui = await fixture(t, (root) => {
    const sibling = temp("gitstave-ui-branches-sibling-");
    git(root, "worktree", "add", "-b", "sibling", sibling);
    return { sibling };
  });
  const { app } = ui, { cx } = ui.host;
  const open = () => {
    const at = { gen: app.gen, root: ui.root };
    app.discardAsk = { path: "shared.txt", lines: [1], patch: "x" };
    for (const key of ["discardRowsAsk", "stashAsk", "dropAsk", "restoreAsk", "worktreeAsk", "operationAsk", "remoteAsk",
      "rowAsk", "recentCommitAsk", "commitMenu", "rowMenu"]) app[key] = { ...at };
    app.worktreesOpen = app.remoteOpen = app.branches.open = true;
    app.branches.ask = { ...at };
    app.reflog.ask = { ...at, busy: true };
  };
  const left = () => [
    ...Object.keys(app).filter((key) => /(Ask|Menu|Open)$/.test(key) && app[key]),
    ...["branches", "reflog", "conflict", "agentJob"].filter((key) => app[key].ask || app[key].open === true),
  ];
  open();
  app.diffSelect = { start: 0, end: 1 };
  app.selectWorktree(ui.paths.sibling, cx);
  assert.deepEqual(left(), []);
  assert.equal(app.diffSelect, null);
  await ui.settle();
  open();
  app.openPath(cx, ui.root);
  assert.deepEqual(left(), []);
  await ui.settle();
  // Opening the same folder again drops the reads a dialog waits for.
  open();
  app.openPath(cx, app.repo.root);
  assert.deepEqual(left(), []);
  await ui.settle();
  app.inputFocused = false;
  app.keyDown({ key: "2", keystroke: "2", modifiers: {} , stop_propagation() {} }, { ...cx, stop_propagation() {} });
  assert.equal(app.view, "changes");
  await ui.settle();
});

test("a commit or comparison that failed to load keeps its error while it is read again", async (t) => {
  let tip;
  const ui = await fixture(t, (root) => { tip = commit(root, "Tip", { files: { "shared.txt": "tip\n" } }); });
  const { app, host } = ui, { exec } = host.bench;
  const broken = () => { host.bench.exec = () => Promise.reject(new Error("objects broke")); };
  for (const [open, read] of [
    [() => app.selectCommit(tip, host.cx), () => app.scheduleDetails(host.cx, true)],
    [() => {
      app.history.selected = tip;
      app.history.pair = { from: ui.base, to: tip };
      app.openComparison(host.cx);
    }, () => app.loadComparison(host.cx)],
  ]) {
    broken();
    open();
    await ui.settle();
    assert.match(words(app.render(host.cx)), /objects broke/);
    host.bench.exec = exec;
    const held = hold(host.bench, () => true);
    app.lastMessage = null;
    read();
    await held.reached;
    try { assert.match(words(app.render(host.cx)), /objects broke/); }
    finally { held.release(); }
    await ui.settle();
    assert.doesNotMatch(words(app.render(host.cx)), /objects broke/);
  }
});
