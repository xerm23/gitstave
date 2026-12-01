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
const { default: Gitstave } = await import("../ui/app.js");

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
  click("gc-tab-reflog");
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
  click("gc-tab-reflog");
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
  click("gc-tab-reflog");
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
