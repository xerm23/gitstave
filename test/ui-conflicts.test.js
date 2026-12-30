import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, commit, initRepo, temp, write } from "./helpers.js";
import { divergent, runGit, startOperation } from "./operation-fixtures.js";
import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";
import { clickListItem } from "./stubs/ui/builder.mjs";
import { exec } from "./stubs/host.mjs";

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/ui/app.js") && ["../changes.js", "../history.js"].includes(specifier)) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
globalThis.__gcAppHome = temp("gitstave-ui-conflict-patches-");
const { default: Gitstave } = await import("../mods/gitstave/ui/app.js");
const { rowButtonAt } = await import("../mods/gitstave/ui/conflict-view.js");
const { headButtonAt } = await import("../mods/gitstave/ui/merge-view.js");
after(cleanup);

const promptKey = "gitstave.prompted";

async function harness(t, dir, extra = {}) {
  clearStorage();
  delete globalThis.__herdrGitstaveCacheV2;
  const host = new Host(makeBench(dir, { exec, props: { view: "changes" }, virtualRange: { start: 0, end: 30 }, ...extra }));
  const clients = [];
  const settled = async () => {
    const deadline = Date.now() + 90_000;
    do {
      assert.equal(await host.settle({ timeout: 45_000 }), true);
      assert.deepEqual(host.bench.errors, []);
      if (clients.every((client) => client.closed || !(client.resolving || client.changesBusy ||
        client.historyBusy || client.writing || client.conflict?.manual?.loading || client.conflict?.busy()))) return;
      await sleep(25);
    } while (Date.now() < deadline);
    assert.fail("Gitstave did not finish its reads or writes");
  };
  t.after(async () => {
    try { await settled(); }
    finally {
      for (const client of clients) if (!client.closed) await client.close(host.cx);
      host.shutdown();
    }
  });
  const open = async () => {
    const client = new Gitstave();
    clients.push(client);
    client.init({ folder: dir }, host.cx);
    await settled();
    return client;
  };
  return { open, settled, host };
}

function find(node, target) {
  if (node?.attrs?.id === target) return node;
  for (const child of node?._children ?? []) {
    const found = find(child, target);
    if (found) return found;
  }
  return null;
}

function content(node) {
  return typeof node === "string" ? node : (node?._children ?? []).map(content).join(" ");
}

const element = (client, ui, id) => find(client.render(ui.host.cx), id);
function click(client, ui, id) {
  const button = element(client, ui, id);
  // A radio reports through on_change(true), not on_click.
  if (button?.tag === "radio") return button.attrs.on_change(true, ui.host.cx);
  assert.equal(typeof button?.attrs.on_click, "function", id);
  button.attrs.on_click({}, ui.host.cx);
}

function parentOf(node, target) {
  for (const child of node?._children ?? []) {
    if (child === target) return node;
    const found = parentOf(child, target);
    if (found) return found;
  }
  return null;
}

// A press on one of a file's row buttons, the way the host delivers it: the
// list's container records the press, then the row reports the click.
const ROW_WIDTH = 900;
const CHECK = "\u2713";
function pressRow(client, ui, path, button, tree = client.render(ui.host.cx)) {
  const list = find(tree, "gc-conflict-files");
  const resolved = Boolean(client.conflict.manual.files.get(path)?.resolved);
  let x = 0;
  while (x < ROW_WIDTH && rowButtonAt(x, ROW_WIDTH, resolved) !== button) x++;
  assert.ok(x < ROW_WIDTH, button);
  parentOf(tree, list).attrs["on_mouse_down:left"]({ local_position: { x: x + 3, y: 10 }, bounds: { width: ROW_WIDTH, height: 400 } }, ui.host.cx);
  const index = list.attrs.keys.indexOf(path);
  assert.ok(index >= 0, path);
  clickListItem(list, list._children[index], ui.host.cx);
}
// A press on a button of conflict `index`'s head row in the merge tool.
function pressHead(copy, ui, index, button) {
  const tree = copy.render(ui.host.cx), list = find(tree, "gm-rows");
  let x = 0;
  while (x < ROW_WIDTH && headButtonAt(x, ROW_WIDTH) !== button) x++;
  assert.ok(x < ROW_WIDTH, button);
  parentOf(tree, list).attrs["on_mouse_down:left"]({ local_position: { x: x + 2, y: 5 }, bounds: { width: ROW_WIDTH, height: 400 } }, ui.host.cx);
  const key = String(copy.mergeTool.layout.heads[index]), at = list.attrs.keys.indexOf(key);
  assert.ok(at >= 0, key);
  clickListItem(list, list._children[at], ui.host.cx);
}
const disabled = (client, ui, id) => element(client, ui, `gc-conflict-${id}`)?.attrs.opacity === 0.45;

function refresh(client, ui) {
  return client.refreshChanges(ui.host.cx, { refresh: true, quiet: true, dirty: true });
}

test("visible prompt opens once across refreshes, copies and restarts and opens for a retried merge", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  let writes = 0;
  const shared = new Proxy({}, {
    set(target, key, value) {
      if (key === promptKey) writes++;
      return Reflect.set(target, key, value);
    },
  });
  const ui = await harness(t, fixture.dir, { shared, visible: false });
  const first = await ui.open();
  assert.equal(element(first, ui, "gc-conflict-prompt"), null);
  assert.equal(writes, 0);
  ui.host.bench.visible = true;
  first.watchVisibility(ui.host.cx);
  await ui.settled();
  assert.match(content(element(first, ui, "gc-conflict-prompt")), /Merge stopped on conflicts/);
  assert.equal(writes, 1);
  await refresh(first, ui);
  const second = await ui.open();
  assert.equal(element(second, ui, "gc-conflict-prompt"), null);
  assert.equal(writes, 1);
  first.keyDown({ key: "escape" }, ui.host.cx);
  assert.equal(writes, 2);
  assert.equal(element(first, ui, "gc-conflict-prompt"), null);
  await first.close(ui.host.cx);
  await second.close(ui.host.cx);
  const reopened = await ui.open();
  assert.equal(element(reopened, ui, "gc-conflict-prompt"), null);
  click(reopened, ui, "gcc-operation-resolve");
  assert.ok(element(reopened, ui, "gc-conflict-prompt"));
  reopened.conflict.sync(ui.host.cx);
  assert.ok(element(reopened, ui, "gc-conflict-prompt"));
  click(reopened, ui, "gc-conflict-later");
  assert.equal(writes, 2);
  runGit(fixture.dir, ["merge", "--abort"]);
  await refresh(reopened, ui);
  assert.deepEqual(shared[promptKey], {});
  startOperation(fixture, "merge");
  await refresh(reopened, ui);
  assert.ok(element(reopened, ui, "gc-conflict-prompt"));
  assert.equal(writes, 4);
});

test("later rebase steps keep the manual choice and reuse neither the old file nor its side labels", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-sides")), new RegExp(`HEAD main .*Incoming ${fixture.first.slice(0, 8)}`));
  assert.equal(content(element(client, ui, "gc-conflict-count")), "0/1 resolved");
  pressRow(client, ui, "one.txt", "incoming");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-workspace")), /All conflicts resolved/);
  assert.equal(content(element(client, ui, "gc-conflict-count")), "1/1 resolved");
  assert.equal(content(element(client, ui, "gc-conflict-check-0")), CHECK);
  click(client, ui, "gc-conflict-continue");
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-prompt"), null);
  assert.match(content(element(client, ui, "gc-conflict-files")), /two\.txt/);
  assert.doesNotMatch(content(element(client, ui, "gc-conflict-files")), /one\.txt/);
  assert.match(content(element(client, ui, "gc-conflict-sides")), /Incoming topic/);
  assert.equal(content(element(client, ui, "gc-conflict-count")), "0/1 resolved");
  pressRow(client, ui, "two.txt", "incoming");
  await ui.settled();
  click(client, ui, "gc-conflict-continue");
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-workspace"), null);
  assert.deepEqual(ui.host.bench.shared[promptKey], {});
});

test("the prompt opens on the agent, keeps it once one is found, and moves to manual only when none is", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  let agents = [{ key: "codex", name: "Codex", run: ["codex"], installed: true }];
  const ui = await harness(t, fixture.dir, { knownAgents: () => agents });
  const client = await ui.open();
  assert.equal(element(client, ui, "gc-conflict-agent").attrs.checked, true);
  assert.equal(element(client, ui, "gc-conflict-manual").attrs.checked, false);
  click(client, ui, "gc-conflict-later");
  agents = [];
  click(client, ui, "gcc-operation-resolve");
  assert.equal(element(client, ui, "gc-conflict-agent").attrs.checked, true, "the first frame shows the agent");
  assert.notEqual(element(client, ui, "gc-conflict-agent").attrs.opacity, 0.45, "usable while agents are checked");
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-manual").attrs.checked, true);
  assert.equal(element(client, ui, "gc-conflict-agent").attrs.opacity, 0.45);
});

test("an agent working in the checkout is named and Decide later is primary; the handoff stays disabled", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir, {
    panes: [{ cwd: fixture.dir, status: "working", program: { name: "Codex" } }],
  });
  const client = await ui.open();
  assert.match(content(element(client, ui, "gc-conflict-prompt")), /Codex is working in this folder/);
  assert.equal(element(client, ui, "gc-conflict-later")?.attrs.background, client.colors.solid);
  assert.equal(element(client, ui, "gc-conflict-agent")?.attrs.opacity, 0.45);
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-hand")?.attrs.opacity, 0.45);
  click(client, ui, "gc-conflict-hand");
  assert.equal(element(client, ui, "gc-conflict-prompt"), null);
});

test("manual mode blocks controller and queued writes and keeps History, Stashes and worktrees readable", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  write(fixture.dir, "new.txt", "untracked\n");
  const ui = await harness(t, fixture.dir);
  const first = await ui.open();
  const second = await ui.open();
  let release;
  first.writeQueues.set(first.repo.root, new Promise((resolve) => { release = resolve; }));
  first.performWrite(ui.host.cx, "stage", first.changes.groups.unstaged);
  try {
    assert.equal(first.writing, true);
    click(second, ui, "gcc-operation-resolve");
    click(second, ui, "gc-conflict-manual");
    click(second, ui, "gc-conflict-start");
  } finally {
    release();
  }
  await ui.settled();
  assert.match(runGit(fixture.dir, ["status", "--short"]), /\?\? new\.txt/);
  assert.ok(element(second, ui, "gc-conflict-workspace"));
  assert.equal(element(second, ui, "gcc-operation"), null);
  assert.equal(element(second, ui, "gcc-commit"), null);
  second.performWrite(ui.host.cx, "stage", second.changes.groups.unstaged);
  assert.equal(second.writing, false);
  click(second, ui, "gc-tab-history");
  await ui.settled();
  assert.ok(second.history.commits.length);
  assert.ok(second.worktrees.length);
  second.rowMenu = { sources: [] };
  assert.deepEqual(second.rowMenuItems().flat().find((item) => item.id === "branch").hint, "Finish resolving conflicts in Changes.");
  second.rowMenu = null;
  click(second, ui, "gc-section-stashes");
  await ui.settled();
  assert.equal(second.stashes.loaded, true);
  assert.match(runGit(fixture.dir, ["status", "--short"]), /\?\? new\.txt/);
});

test("operation-less conflicts offer Leave and keep their identity as files are staged", async (t) => {
  const fixture = divergent({ steps: 2 });
  runGit(fixture.dir, ["merge", "--squash", "topic"], 1);
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  assert.equal(element(client, ui, "gc-conflict-abort"), null);
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  runGit(fixture.dir, ["checkout", "--theirs", "--", "one.txt"]);
  runGit(fixture.dir, ["add", "one.txt"]);
  await refresh(client, ui);
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-prompt"), null);
  assert.equal(content(element(client, ui, "gc-conflict-count")), "1/2 resolved");
  assert.ok(element(client, ui, "gc-conflict-undo-0"));
  assert.equal(content(element(client, ui, "gc-conflict-check-0")), CHECK);
  assert.equal(content(element(client, ui, "gc-conflict-check-1")), "");
  click(client, ui, "gc-conflict-leave");
  assert.equal(element(client, ui, "gc-conflict-workspace"), null);
  assert.ok(element(client, ui, "gcc-operation-resolve"));
  await refresh(client, ui);
  assert.equal(element(client, ui, "gc-conflict-prompt"), null);
});

test("a file's row takes a side, trades its buttons for Undo, and undoes it after a confirmation", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  for (const id of ["head", "incoming", "open", "merge"]) assert.equal(disabled(client, ui, `${id}-0`), false, id);
  assert.equal(element(client, ui, "gc-conflict-mark-0"), null, "no Mark resolved on the row");
  assert.equal(content(element(client, ui, "gc-conflict-path-0")), "one.txt");
  assert.equal(element(client, ui, "gc-conflict-note-0"), null, "an edit on both sides needs no note");
  pressRow(client, ui, "one.txt", "incoming");
  await ui.settled();
  assert.match(runGit(fixture.dir, ["status", "--short"]), /^M  one.txt/m);
  assert.equal(runGit(fixture.dir, ["show", ":one.txt"]), "topic\n");
  assert.equal(content(element(client, ui, "gc-conflict-check-0")), CHECK);
  assert.equal(content(element(client, ui, "gc-conflict-count")), "1/1 resolved");
  for (const id of ["head", "incoming", "merge"]) assert.equal(element(client, ui, `gc-conflict-${id}-0`), null, id);
  assert.equal(disabled(client, ui, "undo-0"), false);
  assert.equal(disabled(client, ui, "open-0"), false);
  // The side buttons' place on the row is Undo now, and Undo asks first.
  pressRow(client, ui, "one.txt", "undo");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-confirm")), /Undo the resolution of one.txt\?.*Git will overwrite one.txt/);
  assert.match(runGit(fixture.dir, ["status", "--short"]), /^M  one.txt/m, "nothing happens before the confirmation");
  click(client, ui, "gc-conflict-confirm-write");
  await ui.settled();
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
  assert.equal(content(element(client, ui, "gc-conflict-count")), "0/1 resolved");
});

test("Use HEAD and Use incoming delete a file the other side deleted, and Merge tool needs both sides", async (t) => {
  const dir = initRepo(temp("gitstave-conflict-deleted-"));
  commit(dir, "base", { files: { "gone.txt": "base\n", "kept.txt": "base\n" } });
  runGit(dir, ["checkout", "-qb", "topic"]);
  commit(dir, "topic", { files: { "gone.txt": "topic\n", "kept.txt": "topic\n" } });
  runGit(dir, ["checkout", "-q", "main"]);
  runGit(dir, ["rm", "-q", "gone.txt"]);
  commit(dir, "main", { files: { "kept.txt": "main\n" } });
  runGit(dir, ["merge", "topic"], 1);
  const ui = await harness(t, dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  assert.deepEqual(client.conflict.manual.list.map((file) => file.path), ["gone.txt", "kept.txt"]);
  assert.equal(content(element(client, ui, "gc-conflict-path-0")), "gone.txt");
  assert.equal(content(element(client, ui, "gc-conflict-note-0")), "Deleted on HEAD");
  assert.equal(disabled(client, ui, "merge-0"), true);
  assert.equal(disabled(client, ui, "merge-1"), false);
  pressRow(client, ui, "gone.txt", "merge");
  assert.equal(ui.host.bench.overlays?.length ?? 0, 0);
  pressRow(client, ui, "gone.txt", "head");
  await ui.settled();
  // HEAD has no gone.txt, so taking its side leaves nothing to commit for it.
  assert.equal(runGit(dir, ["status", "--short"]), "UU kept.txt\n");
  assert.equal(existsSync(join(dir, "gone.txt")), false);
  assert.equal(content(element(client, ui, "gc-conflict-count")), "1/2 resolved");
});

test("Fetch updates remote refs while the manual workspace keeps Pull and Push locked", async (t) => {
  const fixture = divergent();
  const origin = temp("gitstave-conflict-origin-");
  runGit(fixture.dir, ["clone", "-q", "--bare", ".", origin]);
  runGit(fixture.dir, ["remote", "add", "origin", origin]);
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  client.narrow = false;
  assert.equal(element(client, ui, "gc-pull").attrs.opacity, 0.45);
  assert.equal(element(client, ui, "gc-push").attrs.opacity, 0.45);
  assert.equal(element(client, ui, "gc-fetch").attrs.opacity, undefined);
  click(client, ui, "gc-fetch");
  await ui.settled();
  assert.equal(runGit(fixture.dir, ["rev-parse", "origin/main"]).trim(), fixture.main);
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
  assert.ok(element(client, ui, "gc-conflict-workspace"));
});


for (const here of [false, true]) {
  test(`a conflict found by a refresh ${here ? "takes" : "does not take"} the keyboard`, async (t) => {
    const fixture = divergent();
    const ui = await harness(t, fixture.dir, { keyboard: here });
    const client = await ui.open();
    ui.host.bench.focusCalls = 0;
    startOperation(fixture, "merge");
    await refresh(client, ui);
    await ui.settled();
    assert.ok(element(client, ui, "gc-conflict-prompt"));
    assert.equal(ui.host.bench.focusCalls, here ? 1 : 0);
    click(client, ui, "gc-conflict-later");
    ui.host.bench.focusCalls = 0;
    ui.host.bench.keyboard = false;
    click(client, ui, "gcc-operation-resolve");
    assert.equal(ui.host.bench.focusCalls, 1, "the person asked for this one");
  });
}

test("the focused pane decides whether a found conflict may take the keyboard", async (t) => {
  const fixture = divergent();
  const ui = await harness(t, fixture.dir, { keyboard: true });
  const client = await ui.open();
  ui.host.bench.props.pane = "gitstave";
  ui.host.bench.focus = { pane: "terminal", cwd: fixture.dir };
  ui.host.bench.focusCalls = 0;
  startOperation(fixture, "merge");
  await refresh(client, ui);
  assert.ok(element(client, ui, "gc-conflict-prompt"));
  assert.equal(ui.host.bench.focusCalls, 0);
});

test("a copy in a background tab does not claim the prompt until its tab is shown", async (t) => {
  const fixture = divergent();
  const ui = await harness(t, fixture.dir);
  const client = await ui.open(), b = ui.host.bench;
  b.props.pane = "mine";
  b.panes = [{ pane: "mine", tab: "tab-1", mod: "gitstave" }];
  const tabs = (shown) => { b.space = { tabs: ["tab-1", "tab-2"].map((id) => ({ id, active: id === shown })) }; };
  tabs("tab-2");
  startOperation(fixture, "merge");
  await refresh(client, ui);
  client.conflict.sync(ui.host.cx);
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-prompt"), null);
  assert.equal(Object.keys(b.shared[promptKey] ?? {}).length, 0);
  tabs("tab-1");
  client.conflict.sync(ui.host.cx);
  await ui.settled();
  assert.ok(element(client, ui, "gc-conflict-prompt"));
});

test("manual mode on a bare sequencer offers Leave", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "cherry-pick");
  runGit(fixture.dir, ["update-ref", "-d", "CHERRY_PICK_HEAD"]);
  write(fixture.dir, ".git/sequencer/todo", "unreadable\n");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  assert.equal(client.changes.operation?.name, "sequencer");
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  click(client, ui, "gc-conflict-leave");
  assert.equal(element(client, ui, "gc-conflict-workspace"), null);
  assert.equal(client.conflict.locked(), false);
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

async function manualMode(t, fixture) {
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  return { ui, client };
}
test("an idle reload keeps the drawn list and its buttons usable", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const { list } = client.conflict.manual;
  await refresh(client, ui);
  await ui.settled();
  assert.equal(client.conflict.manual.list, list);
  for (const id of ["head", "incoming", "open", "merge"]) assert.equal(disabled(client, ui, `${id}-0`), false, id);
});

test("rows refuse while Changes has moved on, then land in one step, and a click on an older list is dropped", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  runGit(fixture.dir, ["checkout", "--theirs", "--", "one.txt"]);
  runGit(fixture.dir, ["add", "one.txt"]);
  const held = hold(ui.host.bench, (args) => args.includes("--resolve-undo"));
  await refresh(client, ui);
  await held.reached;
  let tree;
  try {
    assert.equal(client.changes.conflictCount, 0);
    tree = client.render(ui.host.cx);
    assert.match(content(find(tree, "gc-conflict-workspace")), /Resolving rebase/);
    assert.equal(content(find(tree, "gc-conflict-count")), "0/1 resolved");
    assert.equal(find(tree, "gc-conflict-continue"), null);
    // Nothing drawn can act on the newer index.
    for (const id of ["head-0", "merge-0", "workspace-abort"]) assert.equal(disabled(client, ui, id), true, id);
    pressRow(client, ui, "one.txt", "head");
    assert.equal(client.conflict.busy(), false);
  } finally { held.release(); }
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-workspace")), /All conflicts resolved/);
  assert.equal(content(element(client, ui, "gc-conflict-count")), "1/1 resolved");
  assert.equal(element(client, ui, "gc-conflict-continue").attrs.opacity, undefined);
  pressRow(client, ui, "one.txt", "undo", tree);
  assert.equal(client.conflict.ask, null, "a click on the older frame's list is dropped");
  const { list } = client.conflict.manual;
  await refresh(client, ui);
  await ui.settled();
  assert.equal(client.conflict.manual.list, list);
});

test("a row's buttons sit at fixed places from its right edge, Open in the same place on every row", () => {
  const at = (x) => rowButtonAt(x, 900);
  // The check, Open, the gap before it, then the side and merge buttons.
  assert.deepEqual([at(890), at(870), at(840), at(800), at(750), at(710), at(650), at(560), at(300)],
    [null, null, "open", null, "merge", null, "incoming", "head", null]);
  // A resolved file has Undo in the buttons' place, at its right end.
  const done = (x) => rowButtonAt(x, 900, true);
  assert.deepEqual([done(840), done(760), done(700), done(650)], ["open", "undo", null, null]);
  assert.equal(rowButtonAt(Number.NaN, 900), null);
  assert.equal(rowButtonAt(500, 0), null);
});

// Herdr opens the merge tool as another copy of the mod with the props the
// workspace gave the overlay.
async function openTool(owner, ui, path = "one.txt") {
  pressRow(owner, ui, path, "merge");
  const spec = ui.host.bench.overlays.at(-1);
  const saved = ui.host.bench.props;
  ui.host.bench.props = spec.props;
  const copy = await ui.open();
  ui.host.bench.props = saved;
  const tool = copy.mergeTool;
  await until(ui, () => tool.model && !tool.reading, "the tool read its file");
  return { copy, tool };
}

async function until(ui, check, what) {
  const deadline = Date.now() + 30_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(what);
    await sleep(40);
  }
  await ui.settled();
}

test("Merge opens Gitstave's three-pane tool, whose picks and Mark resolved run through the workspace", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir);
  const owner = await ui.open();
  click(owner, ui, "gc-conflict-start");
  await ui.settled();
  const { copy, tool } = await openTool(owner, ui);
  const spec = ui.host.bench.overlays.at(-1);
  assert.deepEqual([spec.mod, spec.kind, spec.width, spec.height, spec.props.mode], ["gitstave", "dialog", 0.92, 0.9, "merge"]);
  assert.equal(spec.props.merge.file.path, "one.txt");
  assert.deepEqual(spec.props.merge.sides, ["main", "topic"]);
  assert.equal(tool.model.source, "original");
  assert.equal(content(element(copy, ui, "gm-count")), "0/1 resolved");
  assert.match(content(element(copy, ui, "gm-titles")), /HEAD main Use HEAD .*Result .*Use incoming Incoming topic/);
  assert.match(content(element(copy, ui, "gm-rows")), /Both, HEAD first Use this .*Conflict 1 .*Use this Both, incoming first/);
  assert.match(content(element(copy, ui, "gm-rows")), /Unresolved: pick a side/);
  assert.equal(element(copy, ui, "gm-mark").attrs.opacity, 0.45);
  assert.equal(element(copy, ui, "gm-reset-0").attrs.opacity, 0.45, "nothing to reset yet");

  // The conflict's own buttons, over the incoming pane.
  pressHead(copy, ui, 0, "b");
  assert.equal(content(element(copy, ui, "gm-count")), "1/1 resolved", "the pick shows at once");
  assert.equal(element(copy, ui, "gm-pick-a-0").attrs.opacity, 0.45, "one write at a time");
  assert.equal(element(copy, ui, "gm-use-head").attrs.opacity, 0.45);
  assert.ok(ui.host.bench.runs.some(([command]) => command === "gitstave.merge"));
  owner.conflict.receiveMerge(ui.host.cx);
  await until(ui, () => !tool.pending && !tool.reading && tool.text === readFileSync(join(fixture.dir, "one.txt"), "utf8"),
    "the tool heard back and read the file again");
  assert.equal(readFileSync(join(fixture.dir, "one.txt"), "utf8").replace(/\r\n/g, "\n"), "topic\n");
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/, "a pick does not stage the file");
  assert.deepEqual(tool.picks, ["b"]);
  assert.equal(tool.message, null);

  // A file changed behind the tool's back refuses the write; the tool reads
  // it again and starts from what it holds.
  write(fixture.dir, "one.txt", "edited by hand" + "\n");
  pressHead(copy, ui, 0, "reset");
  owner.conflict.receiveMerge(ui.host.cx);
  await until(ui, () => !tool.pending && !tool.reading && tool.text?.startsWith("edited"), "the refused write was read again");
  assert.match(tool.message, /changed/i);
  assert.equal(readFileSync(join(fixture.dir, "one.txt"), "utf8").replace(/\r\n/g, "\n"), "edited by hand\n");
  // The whole file is that one conflict, so the edit is its resolution.
  assert.deepEqual(tool.picks, [{ text: "edited by hand\n" }]);
  assert.equal(content(element(copy, ui, "gm-count")), "1/1 resolved");
  assert.match(content(element(copy, ui, "gm-rows")), /Edited by hand/);

  click(copy, ui, "gm-mark");
  owner.conflict.receiveMerge(ui.host.cx);
  await until(ui, () => tool.closed, "Mark resolved closes the tool");
  assert.match(runGit(fixture.dir, ["status", "--short"]), /^M  one.txt/m);
});

test("the workspace answers a merge tool command for another file or an older workspace with a refusal", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  pressRow(client, ui, "one.txt", "merge");
  const { owner } = ui.host.bench.overlays.at(-1).props.merge;
  const key = `gitstave.merge.${owner}`;
  ui.host.bench.shared[key] = { id: "1", action: "merge", path: "two.txt", text: "", result: "" };
  client.conflict.receiveMerge(ui.host.cx);
  assert.equal(ui.host.bench.shared[key], null);
  assert.deepEqual(ui.host.bench.shared[`${key}.reply`], { id: "1", ok: false, code: "stale",
    message: "The conflict workspace moved on. Open the merge tool again." });
  client.conflict.leave(ui.host.cx);
  ui.host.bench.shared[key] = { id: "2", action: "mark", path: "one.txt" };
  client.conflict.receiveMerge(ui.host.cx);
  assert.equal(ui.host.bench.shared[`${key}.reply`].code, "stale");
  assert.match(runGit(client.repo.root, ["status", "--short"]), /UU one.txt/);
});

test("the merge tool waits past the receipt limit once the workspace took its command, and clears its keys on close", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const { tool } = await openTool(client, ui);
  const key = `gitstave.merge.${tool.spec.owner}`;
  // A silent owner is given up on after the receipt limit.
  assert.equal(tool.send({ action: "mark" }), true);
  tool.pending.at -= 16_000;
  tool.tick(ui.host.cx);
  assert.equal(tool.pending, null);
  assert.match(tool.message, /did not answer/);
  await until(ui, () => !tool.reading, "read again");

  // A received command keeps the tool waiting, and refuses another one.
  assert.equal(tool.send({ action: "mark" }), true);
  const { id } = tool.pending;
  ui.host.bench.shared[`${key}.reply`] = { id, received: true };
  tool.pending.at -= 60_000;
  tool.tick(ui.host.cx);
  assert.equal(tool.pending?.id, id, "still waiting after the receipt");
  assert.equal(tool.send({ action: "mark" }), false, "one command at a time");
  assert.equal(ui.host.bench.shared[key].id, id, "the queued command was not replaced");
  ui.host.bench.shared[`${key}.reply`] = { id, ok: false, code: "stale", message: "moved" };
  tool.tick(ui.host.cx);
  assert.equal(tool.pending, null);
  assert.equal(tool.message, "moved");
  await until(ui, () => !tool.reading, "read again");

  ui.host.bench.shared[key] = { id: "x" };
  ui.host.bench.shared[`${key}.reply`] = { id: "x", received: true };
  tool.close();
  assert.equal(ui.host.bench.shared[key], null);
  assert.equal(ui.host.bench.shared[`${key}.reply`], null);
});

test("a merge tool the host closed clears its keys, and the workspace's later answer is dropped", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const { tool } = await openTool(client, ui);
  const key = `gitstave.merge.${tool.spec.owner}`;
  tool.send({ action: "mark" });
  client.conflict.receiveMerge(ui.host.cx);
  assert.deepEqual(ui.host.bench.shared[`${key}.reply`], { id: tool.pending.id, received: true });
  // The host closes the dialog while the write runs.
  tool.release();
  assert.equal(tool.closed, true);
  assert.equal(ui.host.bench.shared[key], null);
  assert.equal(ui.host.bench.shared[`${key}.reply`], null);
  await ui.settled();
  await until(ui, () => !client.conflict.busy("one.txt"), "the write finished");
  assert.equal(ui.host.bench.shared[`${key}.reply`], null, "no answer left behind for a closed tool");
});

test("the workspace acknowledges a merge tool command before its write finishes", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const { tool } = await openTool(client, ui);
  const key = `gitstave.merge.${tool.spec.owner}`;
  tool.send({ action: "mark" });
  client.conflict.receiveMerge(ui.host.cx);
  assert.deepEqual(ui.host.bench.shared[`${key}.reply`], { id: tool.pending.id, received: true });
  // The file still holds markers, so the answer is the workspace's question.
  await until(ui, () => !tool.pending, "the final answer replaced the receipt");
  assert.ok(tool.message);
});

test("the merge tool's Use incoming takes the whole file at once while nothing was picked", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const { copy, tool } = await openTool(client, ui);
  click(copy, ui, "gm-use-incoming");
  assert.equal(tool.sideAsk, null, "an untouched conflict needs no question");
  assert.equal(tool.pending?.action, "side");
  client.conflict.receiveMerge(ui.host.cx);
  await until(ui, () => tool.closed, "taking a side closes the tool");
  assert.match(runGit(client.repo.root, ["status", "--short"]), /^M  one.txt/m);
  assert.equal(runGit(client.repo.root, ["show", ":one.txt"]), "topic\n");
  assert.equal(content(element(client, ui, "gc-conflict-check-0")), CHECK);
});

test("the merge tool asks before Use HEAD replaces picks made in it", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const root = client.repo.root, head = runGit(root, ["show", "HEAD:one.txt"]);
  const { copy, tool } = await openTool(client, ui);
  pressHead(copy, ui, 0, "b");
  client.conflict.receiveMerge(ui.host.cx);
  await until(ui, () => !tool.pending && !tool.reading && tool.picks[0] === "b", "the pick landed");
  click(copy, ui, "gm-use-head");
  assert.match(content(element(copy, ui, "gm-side-ask")), /Use HEAD for the whole file\?/);
  assert.equal(tool.pending, null, "nothing is sent before the answer");
  tool.keyDown({ key: "escape" }, ui.host.cx);
  assert.equal(element(copy, ui, "gm-side-ask"), null);
  assert.equal(tool.closed, false, "Escape answers the question, not the dialog");
  click(copy, ui, "gm-use-head");
  click(copy, ui, "gm-side-confirm");
  client.conflict.receiveMerge(ui.host.cx);
  await until(ui, () => tool.closed, "taking a side closes the tool");
  assert.equal(runGit(root, ["show", ":one.txt"]), head);
  // HEAD's own file: nothing left to commit for it.
  assert.doesNotMatch(runGit(root, ["status", "--short"]), /one\.txt/);
});

test("the workspace refuses a whole-file side from the merge tool over text it did not show", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  pressRow(client, ui, "one.txt", "merge");
  const { owner } = ui.host.bench.overlays.at(-1).props.merge;
  const key = `gitstave.merge.${owner}`;
  ui.host.bench.shared[key] = { id: "1", action: "side", side: "head", path: "one.txt", text: "not what is on disk\n" };
  client.conflict.receiveMerge(ui.host.cx);
  await until(ui, () => ui.host.bench.shared[`${key}.reply`], "the workspace answered");
  assert.equal(ui.host.bench.shared[`${key}.reply`].code, "stale");
  assert.match(runGit(client.repo.root, ["status", "--short"]), /UU one.txt/);
});

test("after Undo the merge tool shows the restored conflict open, without its markers", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  pressRow(client, ui, "one.txt", "incoming");
  await ui.settled();
  pressRow(client, ui, "one.txt", "undo");
  await ui.settled();
  click(client, ui, "gc-conflict-confirm-write");
  await ui.settled();
  // Git restores it as "ours" and "theirs", not as the merge labelled it.
  assert.match(readFileSync(join(client.repo.root, "one.txt"), "utf8"), /^<<<<<<< ours/m);
  const { copy, tool } = await openTool(client, ui);
  assert.equal(tool.model.source, "original");
  assert.deepEqual(tool.picks, [null]);
  const rows = content(element(copy, ui, "gm-rows"));
  assert.match(rows, /Unresolved: pick a side/);
  assert.doesNotMatch(rows, /<<<<<<<|=======/);
});

test("a row's Use incoming replaces an edited conflict without asking", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  write(fixture.dir, "one.txt", "edited by hand\n");
  pressRow(client, ui, "one.txt", "incoming");
  await ui.settled();
  assert.equal(client.conflict.ask, null);
  assert.equal(element(client, ui, "gc-conflict-confirm"), null);
  assert.equal(runGit(fixture.dir, ["show", ":one.txt"]), "topic\n");
  assert.equal(readFileSync(join(fixture.dir, "one.txt"), "utf8"), "topic\n");
});

test("a row's write holds only that row: the others act and write after it", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  const held = hold(ui.host.bench, (args) => args.includes("checkout-index"));
  pressRow(client, ui, "one.txt", "head");
  await held.reached;
  try {
    assert.equal(client.writing, false);
    assert.equal(client.conflict.busy("one.txt"), true);
    // The pressed button stays at full strength with an outline, and a
    // spinner takes the check's place until the list shows the result.
    assert.equal(disabled(client, ui, "head-0"), false);
    assert.ok(element(client, ui, "gc-conflict-head-0").attrs.borderColor);
    assert.equal(element(client, ui, "gc-conflict-incoming-0").attrs.borderColor, undefined);
    assert.ok(element(client, ui, "gc-conflict-wait-0"));
    assert.equal(element(client, ui, "gc-conflict-check-0"), null);
    assert.equal(element(client, ui, "gc-conflict-wait-1"), null);
    for (const id of ["incoming-0", "merge-0", "open-0"]) assert.equal(disabled(client, ui, id), true, id);
    for (const id of ["head-1", "incoming-1", "merge-1", "open-1"]) assert.equal(disabled(client, ui, id), false, id);
    assert.equal(disabled(client, ui, "workspace-abort"), true, "the operation waits for every row");
    pressRow(client, ui, "two.txt", "incoming");
    assert.equal(client.conflict.busy("two.txt"), true);
    assert.ok(element(client, ui, "gc-conflict-wait-1"));
    pressRow(client, ui, "one.txt", "incoming");
    assert.equal(client.conflict.pressed("one.txt"), "head", "a waiting row ignores its other buttons");
  } finally { held.release(); }
  await ui.settled();
  assert.equal(runGit(fixture.dir, ["show", ":one.txt"]), "main\n");
  assert.equal(runGit(fixture.dir, ["show", ":two.txt"]), "topic\n");
  assert.equal(content(element(client, ui, "gc-conflict-count")), "2/2 resolved");
  assert.equal(client.conflict.busy(), false);
  assert.equal(client.conflict.manual.message ?? null, null);
  assert.equal(element(client, ui, "gc-conflict-wait-0"), null);
  assert.equal(content(element(client, ui, "gc-conflict-check-0")), CHECK);
  // A confirmed Undo waits the same way, on its own button.
  const undoHeld = hold(ui.host.bench, (args) => args.includes("gitstave-undo"));
  pressRow(client, ui, "one.txt", "undo");
  await ui.settled();
  click(client, ui, "gc-conflict-confirm-write");
  await undoHeld.reached;
  try {
    assert.equal(client.conflict.pressed("one.txt"), "undo");
    assert.ok(element(client, ui, "gc-conflict-undo-0").attrs.borderColor);
    assert.ok(element(client, ui, "gc-conflict-wait-0"));
    assert.equal(disabled(client, ui, "undo-1"), false);
  } finally { undoHeld.release(); }
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-wait-0"), null);
  assert.ok(element(client, ui, "gc-conflict-head-0"));
  assert.equal(content(element(client, ui, "gc-conflict-count")), "1/2 resolved");
});

test("a merge tool head row puts each side's Use this next to the result pane", () => {
  const width = 900, seen = [];
  for (let x = 0; x < width; x++) {
    const hit = headButtonAt(x, width);
    if (hit && seen.at(-1) !== hit) seen.push(hit);
  }
  assert.deepEqual(seen, ["ab", "a", "reset", "b", "ba"]);
  // Bar 3, three panes of (900 - 3 - 2) / 3 with 1px dividers, buttons 8 from the middle.
  const pane = (width - 5) / 3;
  assert.equal(headButtonAt(3 + pane - 9, width), "a");
  assert.equal(headButtonAt(3 + pane - 5, width), null);
  assert.equal(headButtonAt(3 + 2 * pane + 2 + 9, width), "b");
  assert.equal(headButtonAt(3 + 2 * pane + 2 + 5, width), null);
});

test("the merge tool's panes scroll sideways together, by the wheel and by the strip's thumb", async () => {
  const { MergeTool } = await import("../mods/gitstave/ui/merge-tool.js");
  const { buildMergeModel } = await import("../mods/gitstave/merge-model.js");
  const { renderMergeTool, mergeTextWidth, mergeThumb, mergeScrollMax } = await import("../mods/gitstave/ui/merge-view.js");
  const long = "x".repeat(390) + "\t\t\t";
  const block = "<<<<<<< HEAD\nleft();\n=======\nright();\n>>>>>>> topic\n";
  const original = "import a;\n" + block + long + "\n";
  const app = { width: 1200, height: 800 };
  const tool = app.mergeTool = new MergeTool(app, { owner: "case", repo: { root: "/r" }, sides: ["main", "topic"],
    file: { path: "a.js", stages: [], fileMode: "100644" } });
  const built = buildMergeModel({ original, working: original, ours: "import a;\nleft();\n" + long + "\n",
    theirs: "import a;\nright();\n" + long + "\n" }, { maxBytes: 1 << 20, maxLines: 4000 });
  Object.assign(tool, { loading: false, model: built.model, picks: built.picks, text: original });
  tool.relayout();
  // Three tabs count four columns each.
  assert.equal(tool.layout.chars, 402);
  let notified = 0;
  const cx = { notify: () => notified++, stop_propagation: () => {} };
  const t = new Proxy({}, { get: (_t, key) => typeof key === "string" ? "#808080" : undefined });
  const draw = () => renderMergeTool(app, t, "Consolas");
  const zoom = 1.1;
  const shifted = (tree) => {
    const rows = find(tree, "gm-rows");
    const walk = (node) => (node?.calls?.includes("ml") ? 1 : 0) + (node?._children ?? []).reduce((n, c) => n + walk(c), 0);
    return walk(rows);
  };
  // Nothing is measured yet: nothing scrolls and no strip is drawn.
  assert.equal(tool.hscroll(), null);
  assert.equal(find(draw(), "gm-hbar"), null);
  find(draw(), "gm-list").attrs.on_size_change({ width: 900 * zoom, height: 400 * zoom }, cx);
  assert.equal(tool.listWidth, 900);
  const max = mergeScrollMax(900, 402);
  assert.equal(max, Math.ceil(402 * 6.4 + 12 - ((900 - 5) / 3 - 38)));
  assert.deepEqual(tool.hscroll(), { x: 0, span: mergeTextWidth(900) + max, max });
  let tree = draw();
  assert.ok(find(tree, "gm-hbar-left") && find(tree, "gm-hbar-mid") && find(tree, "gm-hbar-right"));
  // Every drawn line of every pane moves by the same offset.
  assert.ok(shifted(tree) >= 3);
  const wheel = find(tree, "gm-list").attrs.on_scroll_wheel;
  wheel({ delta: { x: 0, y: -110 }, modifiers: { shift: false } }, cx);
  assert.equal(tool.scrollX, 0, "a plain wheel scrolls the rows, not sideways");
  wheel({ delta: { x: 0, y: -110 }, modifiers: { shift: true } }, cx);
  const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} is not ${expected}`);
  near(tool.scrollX, 100);
  wheel({ delta: { x: 55, y: 0 }, modifiers: {} }, cx);
  near(tool.scrollX, 50);
  wheel({ delta: { x: -1e6, y: 0 }, modifiers: {} }, cx);
  assert.equal(tool.scrollX, max);
  wheel({ delta: { x: 1e6, y: 0 }, modifiers: {} }, cx);
  assert.equal(tool.scrollX, 0);
  // A press beside the thumb brings it there, then the drag moves it.
  const thumb = mergeThumb(900, 402, 0);
  tree = draw();
  find(tree, "gm-hbar-mid").attrs["on_mouse_down:left"](
    { local_position: { x: (thumb.left + thumb.size / 2 + 100) * zoom, y: 4 }, position: { x: 500 * zoom, y: 700 } }, cx);
  const jumped = 100 / (thumb.track - thumb.size) * max;
  near(tool.scrollX, jumped);
  assert.ok(tool.hdrag);
  const strip = find(draw(), "gm-hbar");
  strip.attrs.on_window_mouse_move({ pressed_button: "left", position: { x: 490 * zoom, y: 700 } }, cx);
  near(tool.scrollX, jumped - 10 / (thumb.track - thumb.size) * max);
  strip.attrs["on_window_mouse_up:left"]({}, cx);
  assert.equal(tool.hdrag, null);
  strip.attrs.on_window_mouse_move({ pressed_button: "left", position: { x: 0, y: 700 } }, cx);
  assert.ok(tool.scrollX > 0, "a move after the release drags nothing");
  // Wide enough for every line: the offset no longer applies and the strip goes.
  find(draw(), "gm-list").attrs.on_size_change({ width: 10000 * zoom, height: 400 * zoom }, cx);
  assert.equal(tool.hscroll(), null);
  tree = draw();
  assert.equal(find(tree, "gm-hbar"), null);
  assert.equal(shifted(tree), 0);
  assert.ok(notified > 0);
});

test("the merge tool steps between conflicts with Ctrl (or Cmd) and the arrows, not Alt", async () => {
  const { MergeTool } = await import("../mods/gitstave/ui/merge-tool.js");
  const tool = new MergeTool({ width: 1200, height: 800 }, { owner: "case", repo: { root: "/r" }, sides: ["main", "topic"],
    file: { path: "a.js", stages: [], fileMode: "100644" } });
  const steps = [];
  tool.step = (dir) => steps.push(dir);
  const cx = { notify: () => {}, stop_propagation: () => {} };
  // Herdr binds Alt+Up and Alt+Down to its agents, so they never reach the tool.
  tool.keyDown({ key: "down", keystroke: "alt-down", modifiers: { alt: true } }, cx);
  tool.keyDown({ key: "down", keystroke: "ctrl-down", modifiers: { control: true } }, cx);
  tool.keyDown({ key: "up", keystroke: "ctrl-up", modifiers: { control: true } }, cx);
  tool.keyDown({ key: "up", keystroke: "cmd-up", modifiers: { platform: true } }, cx);
  assert.deepEqual(steps, [1, -1, -1]);
});
