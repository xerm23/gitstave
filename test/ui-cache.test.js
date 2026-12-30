// UI-layer tests for the phase 2 render and cache work: the Changes row tree
// built once per entries, query and collapsed folders (selection computed on
// top), the selected-entry list cached per selection, no changes-cache write
// on an unchanged refresh with the selection still kept, the snapshot's diff
// width trusted by the view, the lane cap in the graph cell, and a sibling
// worktree's watch events through the real controller. Real controller and
// views on the stub host; Git reads are the fakes.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;
const cache = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "cache.js")).href);
const lanes = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "lanes.js")).href);

const OID = (n) => n.toString(16).padStart(40, "0");

function newClient(overrides = {}) {
  const backend = {
    total: 3, pageSize: 100, signatureVersion: 1,
    snapshotCalls: 0, pageCalls: [], changesCalls: 0,
    ...overrides,
  };
  globalThis.__gcBackend = backend;
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const execs = { count: 0 };
  const bench = makeBench("D:/fixture/repo", {
    ...(overrides.bench ?? {}),
    exec: async () => { execs.count++; return { code: 0, stdout: "", stderr: "" }; },
  });
  const host = new Host(bench);
  const client = new Gitstave();
  client.init({ folder: bench.repo }, host.cx);
  return { client, host, bench, backend, execs };
}

const entry = (p, group = "unstaged", code = "M") => ({ path: p, group, code, key: `${group}:${p}` });
const GROUPS = { unstaged: [entry("src/a.js"), entry("src/b.js"), entry("readme.md")], staged: [], conflicts: [] };

// The element in a rendered stub tree carrying the id, at any depth.
function findById(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

async function ready(host, client) {
  assert.equal(await host.settle(), true);
  client.setView("changes", host.cx);
  assert.equal(await host.settle(), true);
}

test("the row tree is built once per entries, query and collapsed folders, never for a selection", async () => {
  const { client, host, backend } = newClient({ changeGroups: GROUPS });
  try {
    await ready(host, client);
    const rows = client.changeRows();
    assert.strictEqual(client.changeRows(), rows, "the second ask is the cached tree");
    // A selection change keeps the tree and only moves the header state.
    client.selectChangeKey("unstaged:readme.md", host.cx);
    assert.strictEqual(client.changeRows(), rows);
    assert.equal(client.changeGroupSelected("unstaged"), false);
    client.toggleGroup("unstaged", host.cx);
    assert.equal(client.changeGroupSelected("unstaged"), true);
    assert.strictEqual(client.changeRows(), rows, "selecting every row still keeps the tree");
    // The query rebuilds it, filtered.
    client.filesQuery = "readme";
    const filtered = client.changeRows();
    assert.notStrictEqual(filtered, rows);
    assert.equal(filtered.filter((r) => r.type === "file").length, 1);
    // A collapsed folder rebuilds it.
    client.filesQuery = "";
    const open = client.changeRows();
    client.clickFolderRow("folder:unstaged:src", { click_count: 1 }, null, host.cx);
    assert.notStrictEqual(client.changeRows(), open);
    assert.equal(client.changeRows().filter((r) => r.type === "file").length, 1, "the folder hides its files");
    // New entries rebuild it.
    backend.changeGroups = { unstaged: [entry("z.js")], staged: [], conflicts: [] };
    await client.refreshChanges(host.cx, { refresh: true, quiet: true });
    assert.equal(await host.settle(), true);
    const rebuilt = client.changeRows();
    assert.notStrictEqual(rebuilt, open);
    assert.equal(rebuilt.filter((r) => r.type === "file").length, 1);
  } finally { host.shutdown(); }
});

test("selectedChangeEntries is cached per selection and follows the group order", async () => {
  const { client, host } = newClient({ changeGroups: GROUPS });
  try {
    await ready(host, client);
    // The initial load selects the first row on its own (the groups arrive
    // sorted by path).
    assert.deepEqual(client.selectedChangeEntries().map((e) => e.key), ["unstaged:readme.md"]);
    client.toggleGroup("unstaged", host.cx);
    const selected = client.selectedChangeEntries();
    assert.deepEqual(selected.map((e) => e.key), ["unstaged:readme.md", "unstaged:src/a.js", "unstaged:src/b.js"]);
    assert.strictEqual(client.selectedChangeEntries(), selected, "the second ask is the cached list");
    // A selection change replaces the set, and the list with it.
    client.selectChangeKey("unstaged:readme.md", host.cx);
    const next = client.selectedChangeEntries();
    assert.notStrictEqual(next, selected);
    assert.deepEqual(next.map((e) => e.key), ["unstaged:readme.md"]);
    assert.strictEqual(client.selectedChangeEntries(), next);
  } finally { host.shutdown(); }
});

test("an unchanged refresh writes no changes cache, and the selection stays current", async () => {
  const { client, host } = newClient({ changeGroups: GROUPS });
  try {
    await ready(host, client);
    // A selection different from what the last cache write saw.
    client.selectChangeKey("unstaged:src/b.js", host.cx);
    assert.equal(await host.settle(), true);
    const ls = globalThis.localStorage;
    const writes = [];
    const realSetItem = ls.setItem;
    ls.setItem = (key, value) => { writes.push(key); return realSetItem.call(ls, key, value); };
    try {
      await client.refreshChanges(host.cx, { refresh: true, quiet: true, dirty: true });
      assert.equal(await host.settle(), true);
    } finally { ls.setItem = realSetItem; }
    assert.equal(writes.filter((key) => key.includes(".changes.")).length, 0,
      "no changes blob is written for an unchanged refresh");
    // The selection the person made is still the stored one, through
    // patchChanges rather than a whole-snapshot write.
    const stored = cache.cachedChanges("D:/fixture/repo");
    assert.deepEqual(stored.selected, ["unstaged:src/b.js"]);
    assert.equal(stored.primary, "unstaged:src/b.js");
  } finally { host.shutdown(); }
});

test("the stored snapshot carries entries once; a restored cache rebuilds its groups", async () => {
  const { client, host } = newClient({ changeGroups: GROUPS });
  try {
    await ready(host, client);
    const state = client.changesCacheState();
    assert.equal("groups" in state, false, "the derived groups are not stored");
    assert.equal("conflicts" in state, false, "the derived conflict list is not stored");
    assert.ok(Array.isArray(state.entries) && state.entries.length === 3);
    cache.putChanges("D:/fixture/repo", state);
    const restored = JSON.parse(JSON.stringify(cache.cachedChanges("D:/fixture/repo")));
    assert.equal("groups" in restored, false);
    client.applyChangesCache(restored, "D:/fixture/repo");
    assert.equal(client.changes.groups.unstaged.length, 3, "normalizeChanges rebuilds the groups from the entries");
    assert.equal(client.changes.fileCount, 3);
    // And the restored rows are a fresh tree.
    const rows = client.changeRows();
    assert.equal(rows.filter((r) => r.type === "file").length, 3);
  } finally { host.shutdown(); }
});

test("the diff pane renders at the snapshot's width instead of rescanning its rows", async () => {
  const patch = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n";
  const { client, host } = newClient({ changeGroups: { unstaged: [entry("a.js")], staged: [], conflicts: [] }, diffText: patch });
  try {
    await ready(host, client);
    client.openChangeDiffByKey(host.cx, "unstaged:a.js");
    assert.equal(await host.settle(), true);
    assert.ok(client.changes.diff.rows.length > 0);
    assert.equal(typeof client.changes.diff.width, "number");
    // A sentinel width: the pane must trust the snapshot's number, not a
    // fresh scan of its rows.
    client.changes.diff.width = 1234;
    const view = client.body(client.colors, "Consolas", host.cx);
    const scroller = findById(view, `${client.ids.changeDiff}-x`);
    assert.ok(scroller, "the diff rows are on screen");
    assert.equal(scroller._children[0].attrs.min_w, 1234);
  } finally { host.shutdown(); }
});

test("the graph draws at most the lane cap, with its dot at the edge and a mark that more exist", () => {
  const t = {};
  for (const name of ["ansi1", "ansi2", "ansi3", "ansi4", "ansi5", "ansi6", "ansi9", "ansi10", "ansi11", "ansi12", "ansi13", "ansi14"]) t[name] = `#${name}`;
  t.dim = "#888888";
  const painted = [];
  const realPaint = globalThis.window.paint_path;
  globalThis.window.paint_path = (path, color) => { painted.push(path); return realPaint(path, color); };
  try {
    const ops = (paths) => paths.flatMap((p) => p.ops);
    const edge = 240 - 7 - 6;
    // A 200-lane row: only lanes below the cap are laid into paths, and the
    // row's own dot and mark sit at the cell's right edge.
    const wide = Array.from({ length: 200 }, (_x, l) => [l, 0, l, 1, l, false]);
    const cell = lanes.graphCell({ lane: 200, segments: wide }, 200, 26, t, { pixelWidth: 240 });
    const all = ops(painted);
    assert.equal(all.filter((op) => op[0] === "l").length, lanes.LANE_CAP, "one line per drawn lane");
    // Lanes below the cap keep their own x even past the visible edge (the
    // cell clips them); nothing beyond the cap is drawn at all.
    const last = 7 + (lanes.LANE_CAP - 1) * lanes.LANE + 6;
    for (const op of all) assert.ok(op[1] <= last, `no coordinate passes the last drawn lane: ${op[1]}`);
    assert.ok(findById(cell, "gch-lanes-more"), "the row is marked as holding more lanes");
    const dot = cell._children.at(-1);
    assert.equal(dot.attrs.left, 228, "a commit beyond the cap keeps its dot at the edge");
    // A row inside the cap draws everything, with no mark and its own dot.
    painted.length = 0;
    const small = lanes.graphCell({ lane: 2, segments: [[2, 0, 2, 1, 2, false]] }, 3, 26, t, { pixelWidth: 240 });
    assert.equal(ops(painted).length, 2, "one move and one line");
    assert.equal(findById(small, "gch-lanes-more"), null);
    assert.equal(small._children.at(-1).attrs.left, 7 + 2 * 12 + 6 - 4);
    // A branch curving past the cap keeps its visible end at the edge.
    painted.length = 0;
    lanes.graphCell({ lane: 1, segments: [[1, 0.5, 200, 1, 200, false], [1, 0, 1, 0.5, 1, false]] }, 200, 26, t, { pixelWidth: 240 });
    const curve = ops(painted).find((op) => op[0] === "c");
    assert.ok(curve, "the crossing branch is drawn");
    assert.ok(curve[1] <= edge + 1, "its far end is clamped to the edge");
    // The straight pieces of one lane merge into a single line.
    painted.length = 0;
    lanes.graphCell({ lane: 5, segments: [[5, 0, 5, 0.5, 5, false], [5, 0.5, 5, 1, 5, false]] }, 6, 26, t, { pixelWidth: 240 });
    const merged = ops(painted);
    assert.deepEqual(merged, [["m", 7 + 5 * 12 + 6, 0], ["l", 7 + 5 * 12 + 6, 26]], "two collinear halves are one line");
  } finally { globalThis.window.paint_path = realPaint; }
});

test("a sibling worktree's index write runs no Git; its HEAD change shares the history worktree list", async () => {
  const root = "D:/fixture/repo", commonDir = "D:/fixture/common/.git";
  const { client, host, backend, execs } = newClient({
    changeGroups: GROUPS,
    resolveResult: { root, commonDir, gitDir: `${commonDir}/worktrees/ours`, branch: "main", head: OID(2) },
  });
  try {
    assert.equal(await host.settle(), true);
    for (let i = 0; i < 100 && !(client.validated && client.watch.started); i++) await sleep(20);
    assert.equal(await host.settle(), true);
    backend.worktreeCalls = 0;
    backend.worktreesGate = () => { backend.worktreeCalls++; };
    const read = () => [backend.snapshotCalls, backend.changesCalls, backend.worktreeCalls, execs.count];
    const before = read();
    // A linked checkout sees a sibling's writes in the shared Git directory.
    const emit = (rel) => host.bench.watches.filter((w) => w.dir === commonDir).at(-1)
      .emit([`${commonDir}/${rel}`]);
    emit("worktrees/wt2/index");
    assert.equal(await host.settle({ quietMs: 400 }), true);
    assert.deepEqual(read(), before, "a sibling's index write wakes nothing");
    // A branch switch there moves its HEAD: the refs and the worktree list
    // are re-read, and Changes with them.
    backend.worktreeName = "from the snapshot";
    emit("worktrees/wt2/HEAD");
    for (let i = 0; i < 100 && backend.snapshotCalls === before[0]; i++) await sleep(20);
    assert.equal(await host.settle({ quietMs: 400 }), true);
    const after = read();
    assert.equal(after[0], before[0] + 1, "History re-read the refs");
    assert.equal(after[1], before[1] + 1, "Changes re-read");
    assert.equal(after[2], before[2], "no separate worktree read");
    assert.equal(client.worktrees[0].name, "from the snapshot");
  } finally { host.shutdown(); }
});
