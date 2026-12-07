import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, temp, write } from "./helpers.js";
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
const { default: Gitstave } = await import("../ui/app.js");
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
        client.historyBusy || client.writing || client.conflict?.manual?.loading))) return;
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
  assert.match(content(element(client, ui, "gc-conflict-side2")), /Use main/);
  assert.equal(content(element(client, ui, "gc-conflict-side3")), `Use ${fixture.first.slice(0, 8)}`);
  click(client, ui, "gc-conflict-side3");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-workspace")), /Review staged result/);
  assert.match(content(element(client, ui, "gc-conflict-preview")), /topic/);
  click(client, ui, "gc-conflict-continue");
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-prompt"), null);
  assert.match(content(element(client, ui, "gc-conflict-files")), /two\.txt/);
  assert.doesNotMatch(content(element(client, ui, "gc-conflict-files")), /one\.txt/);
  assert.equal(content(element(client, ui, "gc-conflict-side3")), "Use topic");
  click(client, ui, "gc-conflict-side3");
  await ui.settled();
  click(client, ui, "gc-conflict-continue");
  await ui.settled();
  assert.equal(element(client, ui, "gc-conflict-workspace"), null);
  assert.deepEqual(ui.host.bench.shared[promptKey], {});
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
  assert.match(content(element(client, ui, "gc-conflict-workspace")), /1 of 2 resolved/);
  assert.ok(element(client, ui, "gc-conflict-undo"));
  click(client, ui, "gc-conflict-leave");
  assert.equal(element(client, ui, "gc-conflict-workspace"), null);
  assert.ok(element(client, ui, "gcc-operation-resolve"));
  await refresh(client, ui);
  assert.equal(element(client, ui, "gc-conflict-prompt"), null);
});

test("block controls, marker confirmation and Undo are connected to the real worktree", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  assert.ok(element(client, ui, "gc-conflict-block-ba"));
  click(client, ui, "gc-conflict-mark");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-confirm")), /still contains conflict markers/);
  click(client, ui, "gc-conflict-cancel");
  click(client, ui, "gc-conflict-block-b");
  await ui.settled();
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
  assert.equal(element(client, ui, "gc-conflict-block-b"), null, "the file's only conflict is resolved");
  click(client, ui, "gc-conflict-mark");
  await ui.settled();
  click(client, ui, "gc-conflict-undo");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-confirm")), /Git will overwrite one.txt/);
  click(client, ui, "gc-conflict-confirm-write");
  await ui.settled();
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
});

test("Use side asks about an edited conflict and refuses a newer edit after confirmation", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  write(fixture.dir, "one.txt", "editor resolution\n");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  click(client, ui, "gc-conflict-side2");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-confirm")), /Overwrite.*one.txt/);
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
  write(fixture.dir, "one.txt", "newer editor resolution\n");
  click(client, ui, "gc-conflict-confirm-write");
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-workspace")), /changed.*Review/i);
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
  click(client, ui, "gc-conflict-side2");
  await ui.settled();
  assert.ok(element(client, ui, "gc-conflict-confirm"));
  click(client, ui, "gc-conflict-confirm-write");
  await ui.settled();
  assert.equal(client.changes.conflictCount, 0);
  assert.equal(runGit(fixture.dir, ["show", ":one.txt"]), "main\n");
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

test("Merge tool opens a Herdr terminal and its staged resolution arrives through the watch", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  runGit(fixture.dir, ["config", "merge.tool", "gitstave-fixture"]);
  runGit(fixture.dir, ["config", "mergetool.gitstave-fixture.cmd", 'printf "tool resolved\\n" > "$MERGED"']);
  runGit(fixture.dir, ["config", "mergetool.gitstave-fixture.trustExitCode", "true"]);
  runGit(fixture.dir, ["config", "mergetool.keepBackup", "false"]);
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  click(client, ui, "gc-conflict-tool");
  await ui.settled();
  assert.deepEqual(ui.host.bench.runs, [["terminal.open", {
    place: "tab", folder: client.repo.root, argv: ["git", "-c", "mergetool.keepBackup=false", "-c", "mergetool.writeToTemp=true",
      "--literal-pathspecs", "mergetool", "--no-prompt", "--", "one.txt"],
  }]]);
  assert.equal(client.writing, false);
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
  const [, { argv }] = ui.host.bench.runs[0];
  runGit(fixture.dir, argv.slice(1));
  assert.equal(client.changes.conflictCount, 1);
  const watch = ui.host.bench.watches.findLast(({ dir }) => dir === client.repo.root);
  assert.ok(watch);
  watch.emit([`${client.repo.root}/.git/index`, `${client.repo.root}/one.txt`]);
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-workspace")), /Review staged result/);
  assert.match(content(element(client, ui, "gc-conflict-preview")), /tool resolved/);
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
// The digest read behind a conflict preview.
const digestRead = (args) => args.some((arg) => arg.includes("hash-object"));

test("an idle reload keeps the preview object drawn and its buttons usable", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const { preview } = client.conflict.manual;
  assert.ok(preview.rows.length);
  const scrolls = client.conflict.previewScroll?.calls.length;
  const held = hold(ui.host.bench, digestRead);
  await refresh(client, ui);
  await held.reached;
  try {
    assert.equal(client.conflict.manual.preview, preview);
    assert.ok(element(client, ui, "gc-conflict-block-ba"));
    for (const id of ["side2", "side3", "mark", "block-a"]) {
      assert.equal(element(client, ui, `gc-conflict-${id}`).attrs.opacity, undefined, id);
    }
  } finally { held.release(); }
  await ui.settled();
  assert.equal(client.conflict.manual.preview, preview);
  assert.equal(client.conflict.previewScroll.calls.length, scrolls);
});

test("the old preview stays drawn while a changed file is read, and cannot write to it", async (t) => {
  const fixture = divergent();
  const { ui, client } = await manualMode(t, fixture);
  const { preview } = client.conflict.manual;
  const edited = preview.text.replace("main\n", "edited main\n");
  assert.notEqual(edited, preview.text);
  write(fixture.dir, "one.txt", edited);
  const held = hold(ui.host.bench, digestRead);
  await refresh(client, ui);
  await held.reached;
  let tree;
  try {
    tree = client.render(ui.host.cx);
    assert.equal(client.conflict.manual.preview, preview);
    assert.ok(find(tree, "gc-conflict-block-a"));
    // The whole-file write carries the digest that is drawn.
    client.conflict.run("side2", ui.host.cx);
    assert.equal(client.writing, true);
  } finally { held.release(); }
  await ui.settled();
  // The block of the older frame is dropped.
  find(tree, "gc-conflict-block-a").attrs.on_click({}, ui.host.cx);
  await ui.settled();
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/);
  assert.equal(client.conflict.ask, null);
  assert.match(content(element(client, ui, "gc-conflict-preview")), /edited main/);
});

test("files, header and preview change in one step when the index moved", async (t) => {
  const fixture = divergent({ steps: 2 });
  startOperation(fixture, "rebase");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  runGit(fixture.dir, ["checkout", "--theirs", "--", "one.txt"]);
  runGit(fixture.dir, ["add", "one.txt"]);
  const held = hold(ui.host.bench, (args) => args.includes("diff") && args.includes("--cached"));
  await refresh(client, ui);
  await held.reached;
  try {
    assert.equal(client.changes.conflictCount, 0);
    assert.match(content(element(client, ui, "gc-conflict-workspace")), /Resolving rebase/);
    assert.ok(element(client, ui, "gc-conflict-block-a"));
    assert.equal(element(client, ui, "gc-conflict-continue"), null);
    // Nothing drawn can act on the newer index.
    for (const id of ["side2", "mark", "workspace-abort", "block-a"]) {
      assert.equal(element(client, ui, `gc-conflict-${id}`)?.attrs.opacity, 0.45, id);
    }
  } finally { held.release(); }
  await ui.settled();
  assert.match(content(element(client, ui, "gc-conflict-workspace")), /Review staged result/);
  assert.equal(element(client, ui, "gc-conflict-continue").attrs.opacity, undefined);
  const { preview } = client.conflict.manual;
  await refresh(client, ui);
  await ui.settled();
  assert.equal(client.conflict.manual.preview, preview);
});

test("a file picked during a reload stays picked, and reloads queue instead of restarting", async (t) => {
  const { ui, client } = await manualMode(t, divergent({ steps: 2 }));
  const { manual } = client.conflict;
  const other = manual.list.find((file) => file.path !== manual.selected).path;
  const held = hold(ui.host.bench, digestRead);
  await refresh(client, ui);
  await held.reached;
  const { read } = manual;
  try {
    await refresh(client, ui);
    await refresh(client, ui);
    assert.equal(manual.read, read);
    client.conflict.select(other, ui.host.cx);
    assert.equal(manual.preview, null);
  } finally { held.release(); }
  await ui.settled();
  assert.notEqual(manual.read, read);
  assert.equal(manual.selected, other);
  assert.equal(manual.preview.path, other);
});

test("closing releases the preview's scroll handle before it waits for the message agent", async (t) => {
  const { ui, client } = await manualMode(t, divergent({ steps: 1 }));
  let released = 0;
  client.conflict.previewScroll.release = () => { released++; };
  const closing = client.close(ui.host.cx);
  assert.equal(released, 1);
  await closing;
});

test("the conflict toolbar steps through a file's conflicts side by side and resolves the picked one", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  // Two conflicts in the diff3 style: the second keeps nothing on its base
  // and B sides.
  write(fixture.dir, "one.txt", "<<<<<<< HEAD\nmain\n||||||| base\nbase\n=======\ntopic\n>>>>>>> topic\nmiddle\n"
    + "<<<<<<< HEAD\nmain two\n||||||| base\n=======\n>>>>>>> topic\n");
  const ui = await harness(t, fixture.dir);
  const client = await ui.open();
  click(client, ui, "gc-conflict-start");
  await ui.settled();
  const { manual } = client.conflict;
  assert.equal(manual.preview.blocks.length, 2);
  assert.match(content(element(client, ui, "gc-conflict-block-count")), /Conflict 1 of 2/);
  // A and B share a row; the base stays hidden until asked for.
  const pair = manual.preview.rows[1];
  assert.deepEqual([pair.a.text, pair.b.text, pair.base], ["main", "topic", undefined]);
  assert.equal(element(client, ui, "gc-conflict-block-0-a"), null, "no button rows inside the preview");

  click(client, ui, "gc-conflict-block-next");
  assert.equal(manual.block, 1);
  assert.match(content(element(client, ui, "gc-conflict-block-count")), /Conflict 2 of 2/);
  click(client, ui, "gc-conflict-block-next");
  assert.equal(manual.block, 0, "Next wraps around");
  click(client, ui, "gc-conflict-block-prev");
  assert.equal(manual.block, 1);
  let tree = client.render(ui.host.cx);
  clickListItem(find(tree, "gc-conflict-preview"), find(tree, "gc-conflict-head-0"), ui.host.cx);
  assert.equal(manual.block, 0, "a click in the preview picks its conflict");
  assert.match(runGit(fixture.dir, ["status", "--short"]), /UU one.txt/, "picking writes nothing");

  click(client, ui, "gc-conflict-base");
  assert.equal(manual.preview.showBase, true);
  assert.equal(manual.preview.rows[1].base.text, "base");
  assert.match(content(element(client, ui, "gc-conflict-preview")), /\(nothing\)/);

  tree = client.render(ui.host.cx);
  clickListItem(find(tree, "gc-conflict-preview"), find(tree, "gc-conflict-head-1"), ui.host.cx);
  click(client, ui, "gc-conflict-block-a");
  await ui.settled();
  const text = readFileSync(join(fixture.dir, "one.txt"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(text.endsWith("middle\nmain two\n"), text);
  assert.ok(text.startsWith("<<<<<<< HEAD\nmain\n"), "the other conflict is left alone");
  const { preview } = client.conflict.manual;
  assert.equal(preview.blocks.length, 1);
  assert.equal(client.conflict.manual.block, 0, "the position stays within the remaining conflicts");
  assert.equal(preview.showBase, true, "the base stays shown");
  assert.match(content(element(client, ui, "gc-conflict-block-count")), /Conflict 1 of 1/);
  assert.equal(element(client, ui, "gc-conflict-block-next").attrs.opacity, 0.45);
});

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
  click(owner, ui, "gc-conflict-merge");
  const spec = ui.host.bench.overlays.at(-1);
  assert.deepEqual([spec.mod, spec.kind, spec.width, spec.height, spec.props.mode], ["gitstave", "dialog", 0.92, 0.9, "merge"]);
  assert.equal(spec.props.merge.file.path, "one.txt");
  assert.deepEqual(spec.props.merge.sides, ["main", "topic"]);

  // Herdr opens the tool as another copy of the mod with those props.
  const saved = ui.host.bench.props;
  ui.host.bench.props = spec.props;
  const copy = await ui.open();
  ui.host.bench.props = saved;
  const tool = copy.mergeTool;
  await until(ui, () => tool.model, "the tool read its file");
  assert.equal(tool.model.source, "original");
  assert.equal(content(element(copy, ui, "gm-count")), "0/1 resolved");
  assert.match(content(element(copy, ui, "gm-titles")), /HEAD main .*Result .*Incoming topic/);
  assert.match(content(element(copy, ui, "gm-rows")), /Unresolved: pick a side above/);
  assert.equal(element(copy, ui, "gm-mark").attrs.opacity, 0.45);

  click(copy, ui, "gm-use-b");
  assert.equal(content(element(copy, ui, "gm-count")), "1/1 resolved", "the pick shows at once");
  assert.equal(element(copy, ui, "gm-use-a").attrs.opacity, 0.45, "one write at a time");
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
  click(copy, ui, "gm-reset");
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
  click(client, ui, "gc-conflict-merge");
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

test("Merge tool is named after the tool it opens and hidden without one", async (t) => {
  const { ui, client } = await manualMode(t, divergent());
  const manual = client.conflict.manual;
  manual.mergeTool = { kind: "code", exe: "/bin/code" };
  assert.equal(content(element(client, ui, "gc-conflict-tool")), "VS Code");
  manual.mergeTool = { kind: "configured", name: "meld" };
  assert.equal(content(element(client, ui, "gc-conflict-tool")), "External tool");
  manual.mergeTool = null;
  assert.equal(element(client, ui, "gc-conflict-tool"), null, "Git would fall back to vimdiff in a terminal");
});
