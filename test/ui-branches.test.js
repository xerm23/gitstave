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
const { default: Gitstave } = await import("../ui/app.js");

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
  assert.match(words(ui.element("gbr-row-local-topic")), / · origin\/topic/);
  ui.click("gbr-row-remotehost-origin");
  ui.click("gbr-fetch");
  assert.match(words(ui.element("gbranches")), /Running…/);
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
  assert.match(words(ui.element("gbranches")), /Running…/);
  ui.app.branches.job = null;
  assert.equal(ui.element("gbr-row-local-main"), null);
  assert.equal(ui.calls.length, count);
  ui.app.keyDown({ key: "escape" }, ui.host.cx);
  assert.equal(ui.element("gbranches"), null);
});

test("checkout offers Cancel and Stash and switch for blocking edits", async (t) => {
  const ui = await fixture(t, (root) => {
    git(root, "switch", "-c", "feature");
    commit(root, "Feature", { files: { "shared.txt": "feature\n" } });
    git(root, "switch", "main");
    write(root, "shared.txt", "local\n");
    write(root, "untracked.txt", "local untracked\n");
  });
  await ui.popup();
  ui.click("gbr-row-local-feature");
  let focused = 0;
  ui.app.handle.focus = () => { focused++; };
  ui.click("gbr-checkout");
  await ui.settle();
  assert.match(words(ui.element("gbr-ask-ok")), /Stash and switch/);
  assert.equal(focused, 1, "Enter in the field behind cannot answer the dialog");
  ui.click("gbr-ask-cancel");
  assert.equal(branch(ui.root), "main");
  assert.equal(git(ui.root, "stash", "list"), "");
  ui.click("gbr-checkout");
  await ui.settle();
  ui.click("gbr-ask-ok");
  await ui.settle();
  assert.equal(branch(ui.root), "feature");
  assert.match(git(ui.root, "stash", "list"), /Gitstave switch to feature/);
  assert.equal(git(ui.root, "show", "stash@{0}^3:untracked.txt"), "local untracked");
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
  await ui.settle();
  assert.equal(branch(ui.root), "topic");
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
