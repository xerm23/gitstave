import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { cleanup, commit, write } from "./helpers.js";
import { divergent, runGit, startOperation } from "./operation-fixtures.js";
import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";
import { exec } from "./stubs/host.mjs";

// Stub GPUI and the app host, and let the controller run Gitstave's actual
// history and Changes backends against the fixture repositories.
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/ui/app.js") && ["../changes.js", "../history.js"].includes(specifier)) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { default: Gitstave } = await import("../ui/app.js");
const savedEditor = process.env.GIT_EDITOR;
before(() => { process.env.GIT_EDITOR = "false"; });
after(() => {
  if (savedEditor === undefined) delete process.env.GIT_EDITOR;
  else process.env.GIT_EDITOR = savedEditor;
  cleanup();
});

async function open(t, fixture) {
  clearStorage();
  delete globalThis.__herdrGitstaveCacheV2;
  const host = new Host(makeBench(fixture.dir, { exec }));
  const client = new Gitstave();
  t.after(async () => {
    await client.close(host.cx);
    host.shutdown();
  });
  client.init({ folder: fixture.dir }, host.cx);
  await settled(host);
  client.setView("changes", host.cx);
  await settled(host);
  return { client, host, tree: () => client.render(host.cx) };
}

async function settled(host) {
  assert.equal(await host.settle({ timeout: 45000 }), true);
  assert.deepEqual(host.bench.errors, []);
}

function id(node, target) {
  if (node?.attrs?.id === target) return node;
  for (const child of node?._children ?? []) {
    const found = id(child, target);
    if (found) return found;
  }
  return null;
}

function content(node) {
  if (typeof node === "string") return node;
  return (node?._children ?? []).map(content).join(" ");
}

function click(ui, target) {
  const button = id(ui.tree(), target);
  assert.equal(typeof button?.attrs.on_click, "function", `Click handler for ${target}`);
  button.attrs.on_click({}, ui.host.cx);
}

test("rebase bar shows progress, disables Continue, and asks before Skip and Abort", async (t) => {
  const fixture = divergent({ steps: 2 });
  const start = startOperation(fixture, "rebase");
  const ui = await open(t, fixture);
  assert.match(content(id(ui.tree(), "gcc-operation")), /Rebase in progress.*step 1 of 2.*1 conflict/);
  assert.ok(id(ui.tree(), "gcc-operation-continue")?.calls.includes("opacity"));
  click(ui, "gcc-operation-continue");
  assert.equal(id(ui.tree(), "gc-operation-ask"), null);
  click(ui, "gcc-operation-skip");
  assert.match(content(id(ui.tree(), "gc-operation-ask")), /Skip this step\?.*discards/i);
  click(ui, "gc-operation-cancel");
  assert.ok(id(ui.tree(), "gcc-operation"));
  click(ui, "gcc-operation-abort");
  assert.match(content(id(ui.tree(), "gc-operation-ask")), /Abort rebase\?.*discards/i);
  click(ui, "gc-operation-confirm");
  await settled(ui.host);
  assert.equal(id(ui.tree(), "gcc-operation"), null);
  assert.equal(runGit(fixture.dir, ["rev-parse", "HEAD"]).trim(), start);
});

test("marker confirmation lists the files before Continue commits the resolution", async (t) => {
  const fixture = divergent({ binary: true });
  startOperation(fixture, "merge");
  runGit(fixture.dir, ["checkout", "--ours", "--", "binary.dat"]);
  runGit(fixture.dir, ["add", "binary.dat", "one.txt"]);
  const ui = await open(t, fixture);
  click(ui, "gcc-operation-continue");
  await settled(ui.host);
  const dialog = content(id(ui.tree(), "gc-operation-ask"));
  assert.match(dialog, /Leftover conflict markers.*one.txt/);
  assert.match(dialog, /Binary files \(not checked\).*binary.dat/);
  click(ui, "gc-operation-confirm");
  await settled(ui.host);
  assert.equal(id(ui.tree(), "gcc-operation"), null);
  assert.match(runGit(fixture.dir, ["show", "HEAD:one.txt"]), /<<<<<<</);
});

test("an empty cherry-pick directs the user to Skip", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "cherry-pick");
  runGit(fixture.dir, ["checkout", "--ours", "--", "one.txt"]);
  runGit(fixture.dir, ["add", "one.txt"]);
  const ui = await open(t, fixture);
  click(ui, "gcc-operation-continue");
  await settled(ui.host);
  assert.match(content(id(ui.tree(), "gcc-operation")), /Nothing left to commit.*Skip/);
  click(ui, "gcc-operation-skip");
  await settled(ui.host);
  assert.equal(id(ui.tree(), "gcc-operation"), null);
});

test("an Abort confirmation refuses a replacement operation and shows fresh state", async (t) => {
  const fixture = divergent();
  startOperation(fixture, "merge");
  const ui = await open(t, fixture);
  click(ui, "gcc-operation-abort");
  runGit(fixture.dir, ["merge", "--abort"]);
  startOperation(fixture, "cherry-pick");
  click(ui, "gc-operation-confirm");
  await settled(ui.host);
  assert.match(ui.client.lastMessage, /operation changed/i);
  assert.match(content(id(ui.tree(), "gcc-operation")), /Cherry-pick in progress/);
  assert.equal(runGit(fixture.dir, ["rev-parse", "CHERRY_PICK_HEAD"]).trim(), fixture.topic);
});

test("an edit stop explains that staged changes amend the commit", async (t) => {
  const fixture = divergent();
  runGit(fixture.dir, ["checkout", "-q", "topic"]);
  runGit(fixture.dir, ["rebase", "-i", fixture.base], 0, { GIT_SEQUENCE_EDITOR: "sed -i.bak s/^pick/edit/" });
  write(fixture.dir, "one.txt", "edit\n");
  runGit(fixture.dir, ["add", "one.txt"]);
  const ui = await open(t, fixture);
  assert.match(content(id(ui.tree(), "gcc-operation")), /Stopped for edit.*amends this commit/);
});

test("a bisect and a merge get separate controls and Reset ends the bisect", async (t) => {
  const fixture = divergent();
  commit(fixture.dir, "later", { files: { "later.txt": "later\n" } });
  runGit(fixture.dir, ["bisect", "start", "HEAD", fixture.base]);
  runGit(fixture.dir, ["merge", "topic"], 1);
  const ui = await open(t, fixture);
  assert.match(content(id(ui.tree(), "gcc-operation")), /Merge in progress/);
  assert.match(content(id(ui.tree(), "gcc-bisect")), /Bisect in progress/);
  assert.ok(id(ui.tree(), "gcc-bisect-reset")?.calls.includes("opacity"));
  click(ui, "gcc-operation-abort");
  click(ui, "gc-operation-confirm");
  await settled(ui.host);
  click(ui, "gcc-bisect-reset");
  await settled(ui.host);
  assert.equal(id(ui.tree(), "gcc-bisect"), null);
});

for (const source of ["squash", "cherry-pick -n", "external stash", "Gitstave stash"]) {
  test(`${source} conflicts have no operation buttons and only Gitstave names its stash`, async (t) => {
    const fixture = divergent();
    if (source === "squash") runGit(fixture.dir, ["merge", "--squash", "topic"], 1);
    else if (source === "cherry-pick -n") runGit(fixture.dir, ["cherry-pick", "-n", fixture.topic], 1);
    else {
      runGit(fixture.dir, ["checkout", "--detach", "-q", fixture.base]);
      write(fixture.dir, "one.txt", "stashed\n");
      runGit(fixture.dir, ["stash", "push", "-m", "test stash"]);
      runGit(fixture.dir, ["checkout", "-q", "main"]);
      if (source === "external stash") runGit(fixture.dir, ["stash", "apply"], 1);
    }
    const ui = await open(t, fixture);
    if (source === "Gitstave stash") {
      ui.client.setView("stashes", ui.host.cx);
      await settled(ui.host);
      const [entry] = ui.client.stashes.list;
      ui.client.selectStash(entry.oid, ui.host.cx);
      await settled(ui.host);
      ui.client.applySelectedStash(ui.host.cx);
      await settled(ui.host);
    }
    const bar = id(ui.tree(), "gcc-operation");
    assert.match(content(bar), /1 conflicted file/);
    for (const action of ["continue", "skip", "abort"]) assert.equal(id(bar, `gcc-operation-${action}`), null);
    if (source === "Gitstave stash") assert.match(content(bar), /test stash.*kept/);
    else assert.doesNotMatch(content(bar), /stash/i);
  });
}
