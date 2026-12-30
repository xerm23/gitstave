import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { registerHooks } from "node:module";
import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";
import { Host, makeBench } from "./stubs/ui/host.mjs";
import { clickListItem } from "./stubs/ui/builder.mjs";

after(cleanup);

// Real Git, controller and views. The host supplies the process and UI APIs.
registerHooks({
  resolve(specifier, context, next) {
    if (["../history.js", "../changes.js"].includes(specifier)) {
      return next(new URL(specifier, context.parentURL).href, context);
    }
    return next(specifier, context);
  },
});
const { default: Gitstave } = await import("../mods/gitstave/ui/app.js");

function findNode(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

const text = (node) => typeof node === "string" ? node : (node?._children ?? []).map(text).join(" ");

async function fixture(t) {
  const root = initRepo(temp());
  const base = commit(root, "base", { files: { "file": "base\n" } });
  sh(root, ["branch", "topic"]);
  const calls = [];
  const bench = makeBench(root, {
    exec: (program, args, options) => new Promise((resolve, reject) => {
      calls.push(args);
      execFile(program, args, { cwd: options.cwd, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error?.code ?? 0, stdout, stderr });
      });
    }),
  });
  const host = new Host(bench);
  const app = new Gitstave();
  t.after(async () => {
    await app.close();
    host.shutdown();
    await host.settle({ timeout: 45000 });
  });
  const settle = async () => {
    assert.equal(await host.settle({ timeout: 45000 }), true);
    assert.deepEqual(bench.errors, []);
  };
  const find = (id) => findNode(app.render(host.cx), id);
  const click = (id) => {
    const tree = app.render(host.cx);
    const node = findNode(tree, id);
    const { ref, offset } = app.reflog.state;
    const listId = id.startsWith("gc-reflog-ref-") ? `gc-reflog-refs-${app.ids.history}`
      : id.startsWith("gc-reflog-row-") ? `gc-reflog-${app.ids.history}-${app.gen}-${ref}-${offset}` : null;
    if (node && listId) return clickListItem(findNode(tree, listId), node, host.cx);
    assert.ok(node?.attrs.on_click, `Missing clickable control ${id}`);
    node.attrs.on_click({}, host.cx);
  };
  app.init({}, host.cx);
  await settle();
  return { root, base, app, host, calls, click, find, settle };
}

test("Reflog opens on demand and selects a branch log, then creates a branch and resets at the exact OID", async (t) => {
  const { root, base, app, host, calls, click, find, settle } = await fixture(t);
  const tip = commit(root, "new tip", { files: { file: "new\n" } });
  app.refreshAll(host.cx);
  await settle();
  assert.equal(calls.some((args) => args.includes("reflog")), false);
  click("gc-section-reflog");
  await settle();
  assert.match(text(find("gc-reflog-row-0")), /new tip/);
  click("gc-reflog-ref");
  click("gc-reflog-ref-2");
  await settle();
  assert.match(text(find("gc-reflog-ref")), /topic/);
  click("gc-reflog-row-0");
  click("gc-reflog-branch");
  assert.equal(app.rowAsk.hash, base);
  app.rowInput.set_value("recovered");
  app.commitAskExec(host.cx);
  await settle();
  assert.equal(sh(root, ["rev-parse", "refs/heads/recovered"]).trim(), base);
  click("gc-reflog-reset");
  assert.equal(app.rowAsk.hash, base);
  app.commitAskExec(host.cx);
  await settle();
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), base);
  assert.ok(find("gc-undo"));
  click("gc-undo");
  assert.match(text(find("gc-undo-ask")), /Uncommitted changes previously lost to a hard reset cannot be recovered/);
  click("gc-undo-confirm");
  await settle();
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), tip);
  assert.equal(find("gc-undo"), null);
});

test("Undo keeps the confirmation open and explains refusal when HEAD moved after review", async (t) => {
  const { root, base, app, host, click, find, settle } = await fixture(t);
  commit(root, "new tip", { files: { file: "new\n" } });
  app.refreshAll(host.cx);
  await settle();
  click("gc-section-reflog");
  await settle();
  click("gc-reflog-row-1");
  click("gc-reflog-reset");
  app.commitAskExec(host.cx);
  await settle();
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), base);
  click("gc-undo");
  const moved = commit(root, "outside", { files: { file: "outside\n" } });
  click("gc-undo-confirm");
  await settle();
  assert.match(text(find("gc-undo-error")), /HEAD or the checked-out branch changed/);
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), moved);
  app.keyDown({ key: "escape" }, host.cx);
  assert.equal(find("gc-undo-ask"), null);
});

test("Undo asks to continue when a remote cannot be reached, then undoes without it", async (t) => {
  const { root, base, app, host, click, find, settle } = await fixture(t);
  sh(root, ["remote", "add", "origin", temp() + "/missing"]);
  const tip = commit(root, "new tip", { files: { file: "new\n" } });
  sh(root, ["reset", "-q", "--hard", base]);
  app.refreshAll(host.cx);
  await settle();
  click("gc-section-reflog");
  await settle();
  click("gc-reflog-row-1");
  click("gc-reflog-reset");
  assert.equal(app.rowAsk.hash, tip);
  app.commitAskExec(host.cx);
  await settle();
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), tip);
  click("gc-undo");
  assert.match(text(find("gc-undo-confirm")), /^\s*Undo\s*$/);
  click("gc-undo-confirm");
  await settle();
  assert.match(text(find("gc-undo-unverified")), /Could not reach origin to check whether these commits are published\. Undo anyway\?/);
  assert.match(text(find("gc-undo-confirm")), /Undo anyway/);
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), tip);
  click("gc-undo-confirm");
  await settle();
  assert.equal(sh(root, ["rev-parse", "HEAD"]).trim(), base);
  assert.equal(find("gc-undo-ask"), null);
});

test("Undo of a tracking branch explains that it restores only the branch ref", async (t) => {
  const { root, app, host, click, find, settle } = await fixture(t);
  sh(root, ["branch", "--set-upstream-to=main", "topic"]);
  click("gc-branches");
  await settle();
  const tree = app.render(host.cx);
  clickListItem(findNode(tree, "gbr-list"), findNode(tree, "gbr-row-local-topic"), host.cx);
  click("gbr-delete");
  click("gbr-ask-ok");
  await settle();
  app.branches.close(host.cx);
  click("gc-undo");
  assert.match(text(find("gc-undo-ask")), /Upstream configuration is not restored/);
  click("gc-undo-confirm");
  await settle();
  assert.equal(sh(root, ["rev-parse", "topic"]).trim(), sh(root, ["rev-parse", "main"]).trim());
  assert.throws(() => sh(root, ["rev-parse", "topic@{upstream}"]));
});

test("Reflog follows the worktree and clears its branch selection on a switch", async (t) => {
  const { root, app, host, click, find, settle } = await fixture(t);
  const sibling = temp();
  sh(root, ["worktree", "add", sibling, "topic"]);
  commit(sibling, "topic work", { files: { file: "topic\n" } });
  click("gc-section-reflog");
  await settle();
  click("gc-reflog-ref");
  click("gc-reflog-ref-2");
  await settle();
  click("gc-reflog-row-0");
  app.selectWorktree(sibling, host.cx);
  await settle();
  assert.match(text(find("gc-reflog-ref")), /HEAD/);
  assert.match(text(find("gc-reflog-row-0")), /topic work/);
  click("gc-reflog-reset");
  assert.equal(app.rowAsk, null);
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

const reflogRead = (args) => args.includes("reflog");

test("the Reflog keeps its rows and selection while it is read again", async (t) => {
  const { root, base, app, host, click, find, settle } = await fixture(t);
  click("gc-section-reflog");
  await settle();
  click("gc-reflog-row-0");
  const { entries, selection } = app.reflog.state;
  let held = hold(host.bench, reflogRead);
  app.onShown(host.cx);
  await held.reached;
  try {
    assert.match(text(find("gc-reflog-row-0")), /base/);
    assert.doesNotMatch(text(find("gc-reflog")), /Reading reflog/);
    assert.equal(app.reflog.state.selection, selection);
  } finally { held.release(); }
  await settle();
  assert.equal(app.reflog.state.entries, entries);
  assert.equal(app.reflog.state.selection, selection);

  // A newer entry shifts the rows. The picked one stays picked, and the click
  // of an older frame picks nothing else.
  commit(root, "new tip", { files: { file: "new\n" } });
  const old = app.render(host.cx);
  held = hold(host.bench, reflogRead);
  app.reflog.load(host.cx);
  await held.reached;
  try {
    click("gc-reflog-reset");
    assert.equal(app.rowAsk.hash, base);
    app.dismissCommitDialog();
  } finally { held.release(); }
  await settle();
  assert.match(text(find("gc-reflog-row-0")), /new tip/);
  const picked = app.reflog.state.selection;
  assert.ok(picked);
  assert.equal(picked, app.reflog.state.entries[1]);
  clickListItem(findNode(old, `gc-reflog-${app.ids.history}-${app.gen}-HEAD-0`), findNode(old, "gc-reflog-row-0"), host.cx);
  assert.equal(app.reflog.state.selection, picked);

  const exec = host.bench.exec;
  host.bench.exec = (program, args, options) => reflogRead(args)
    ? Promise.reject(new Error("reflog broke")) : exec(program, args, options);
  app.reflog.load(host.cx);
  await settle();
  host.bench.exec = exec;
  assert.match(text(find("gc-reflog-error")), /reflog broke/);
  assert.match(text(find("gc-reflog-row-0")), /new tip/);
});

test("the window coming back keeps the Reflog's older page", async (t) => {
  const { root, base, app, host, click, find, settle } = await fixture(t);
  write(root, ".git/logs/HEAD", Array.from({ length: 103 }, (_, i) =>
    `${base} ${base} Test <t@example.com> ${1700000000 + i} +0000\tmove ${i}\n`).join(""));
  click("gc-section-reflog");
  await settle();
  click("gc-reflog-older");
  await settle();
  assert.equal(app.reflog.state.offset, 100);
  app.onShown(host.cx);
  await settle();
  assert.equal(app.reflog.state.offset, 100);
  assert.ok(find("gc-reflog-row-0"));
});
