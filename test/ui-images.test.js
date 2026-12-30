// UI-layer tests for image diffs: the four diff panes draw an image file's
// two versions in place of its rows (Changes, the History file diff, a
// stash, a file history), keyed by the versions so a late answer for another
// file never lands; a re-read keeps the pictures drawn; an SVG keeps its
// text diff until the header's image toggle; the panels fit their box,
// stack when narrow and never enlarge a raster. The real controller and
// views run under the stub host, with images.js faked.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";
import { fakeImageSide } from "./stubs/ui/fake-images.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const load = async (file) => import(pathToFileURL(path.join(MOD_ROOT, ...file.split("/"))).href);
const Gitstave = (await load("ui/app.js")).default;
const { renderHistory } = await load("ui/history-view.js");
const { renderStashes } = await load("ui/stashes-view.js");
const { renderFileHistory } = await load("ui/file-history-view.js");

const ROOT = "D:/fixture/repo";
const SHA = "c".repeat(40), PARENT = "b".repeat(40), STASH = "d".repeat(40);

function newClient(overrides = {}) {
  const backend = {
    total: 3, pageSize: 100, signatureVersion: 1,
    snapshotDelay: 0, pageDelay: 0, pageFailures: 0, emptyPage: false,
    resolveDelay: 0, changesDelay: 0,
    snapshotCalls: 0, pageCalls: [], changesCalls: 0,
    ...overrides,
  };
  globalThis.__gcBackend = backend;
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const bench = makeBench(ROOT, overrides.bench);
  const host = new Host(bench);
  const client = new Gitstave();
  client.init({ folder: bench.repo }, host.cx);
  return { client, host, bench, backend };
}

function findById(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function findAll(node, test, out = []) {
  if (node && typeof node === "object") {
    if (test(node)) out.push(node);
    for (const child of node._children ?? []) findAll(child, test, out);
  }
  return out;
}

const hasText = (node, text) => findAll(node, (n) => n._children?.some((c) => typeof c === "string" && c.includes(text))).length > 0;
const pictures = (node) => findAll(node, (n) => n.tag === "img").map((n) => n.attrs.src);

const PNG = { path: "img/a.png", key: "unstaged:img/a.png", code: "M" };
const BINARY = { text: "", kind: "binary", note: "Binary file: no text preview." };

async function changesClient(entries = [PNG], extra = {}) {
  const made = newClient({ changeGroups: { unstaged: entries }, diffExtra: BINARY, ...extra });
  assert.equal(await made.host.settle(), true);
  made.client.setView("changes", made.host.cx);
  made.client.validated = true;
  const body = () => made.client.body(made.client.colors, "mono", made.host.cx);
  return { ...made, body };
}

// A deferred answer for the next image read only.
function gateNext(backend) {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  let used = false;
  backend.imageGate = () => (used ? null : (used = true, promise));
  return () => release();
}

test("a binary image in Changes draws the index and the disk versions in place of the note", async () => {
  const { client, host, bench, backend, body } = await changesClient();
  try {
    client.openChangeDiffByKey(host.cx, PNG.key);
    assert.equal(await host.settle(), true);
    // Changes opened its first row on its own as well; every read asks the same.
    assert.ok(backend.imageCalls.length >= 1);
    for (const call of backend.imageCalls) {
      assert.deepEqual(call, { root: ROOT, ext: "png", sides: { before: { rev: "", path: "img/a.png" }, after: { worktree: "img/a.png" } } });
    }
    const tree = body();
    assert.notEqual(findById(tree, "gcc-diff-image"), null);
    assert.equal(findById(tree, "gcc-diff-rows"), null, "the rows' container is not drawn");
    assert.equal(hasText(tree, "Binary file"), false);
    assert.deepEqual(pictures(tree), [fakeImageSide({ rev: "", path: "img/a.png" }).asset, fakeImageSide({ worktree: "img/a.png" }).asset]);
    for (const label of ["Before", "After", "64 \u00D7 32", "100 B"]) assert.ok(hasText(tree, label), label);

    // Open hands the copy to the default program.
    const calls = [];
    bench.exec = (command, args) => { calls.push([command, ...args].join(" ")); return Promise.resolve({ code: 0, stdout: "", stderr: "" }); };
    findById(tree, "gcc-diff-image-after-open").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /Invoke-Item -LiteralPath 'C:\/home\/\.patches\/images\/img_a\.png'/);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("reading a binary image again keeps its pictures drawn, swaps a changed copy and keeps them on a failure", async () => {
  const { client, host, bench, backend, body } = await changesClient();
  try {
    client.openChangeDiffByKey(host.cx, PNG.key);
    assert.equal(await host.settle(), true);
    const shown = pictures(body());

    // The same versions again: drawn throughout, and nothing to redraw.
    const release = gateNext(backend);
    const notifies = bench.notifies, calls = backend.imageCalls.length;
    client.openChangeDiffByKey(host.cx, PNG.key, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(backend.imageCalls.length, calls + 1, "the disk side is read again under the same key");
    assert.deepEqual(pictures(body()), shown);
    release();
    assert.equal(await host.settle(), true);
    assert.deepEqual(pictures(body()), shown);
    assert.equal(bench.notifies, notifies, "an unchanged copy redraws nothing");

    // An edit on disk is a new copy.
    backend.imageResult = (sides) => ({ before: fakeImageSide(sides.before), after: fakeImageSide(sides.after, { asset: "mods/gitstave/.patches/images/new.png", size: 140 }) });
    client.openChangeDiffByKey(host.cx, PNG.key, { force: true });
    assert.equal(await host.settle(), true);
    assert.deepEqual(pictures(body()), [shown[0], "mods/gitstave/.patches/images/new.png"]);
    assert.ok(hasText(body(), "+40 B"));

    // A failed read keeps what is drawn and says why.
    backend.imageFailures = 1;
    client.openChangeDiffByKey(host.cx, PNG.key, { force: true });
    assert.equal(await host.settle(), true);
    assert.deepEqual(pictures(body()), [shown[0], "mods/gitstave/.patches/images/new.png"]);
    assert.ok(hasText(body(), "simulated image failure"));
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("another image draws a loading state, and a late answer for a file left behind is dropped", async () => {
  const other = { path: "img/b.png", key: "unstaged:img/b.png", code: "M" };
  const { client, host, backend, body } = await changesClient([PNG, other]);
  try {
    client.openChangeDiffByKey(host.cx, PNG.key);
    assert.equal(await host.settle(), true);
    const release = gateNext(backend);
    client.openChangeDiffByKey(host.cx, other.key);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(hasText(body(), "Reading image"), "another file's versions are not the ones drawn");
    assert.deepEqual(pictures(body()), []);
    client.openChangeDiffByKey(host.cx, PNG.key);
    assert.equal(await host.settle({ timeout: 1000 }), false, "the other file's read is still held");
    const first = [fakeImageSide({ rev: "", path: "img/a.png" }).asset, fakeImageSide({ worktree: "img/a.png" }).asset];
    assert.deepEqual(pictures(body()), first);
    release();
    assert.equal(await host.settle(), true);
    assert.deepEqual(pictures(body()), first);
  } finally {
    host.shutdown();
  }
});

const SVG_PATCH = [
  "diff --git a/icon.svg b/icon.svg", "--- a/icon.svg", "+++ b/icon.svg",
  "@@ -1 +1 @@", "-<svg width=\"1\"/>", "+<svg width=\"2\"/>",
].join("\n") + "\n";

const LFS_PATCH = [
  "diff --git a/img/a.png b/img/a.png", "--- a/img/a.png", "+++ b/img/a.png",
  "@@ -1,3 +1,3 @@", " version https://git-lfs.github.com/spec/v1",
  "-oid sha256:1111", "+oid sha256:2222", " size 100",
].join("\n") + "\n";

test("a raster image whose diff has rows (a Git LFS pointer) draws its pictures without a toggle", async () => {
  const { client, host, backend, body } = await changesClient([PNG], { diffExtra: {}, diffText: LFS_PATCH });
  try {
    client.openChangeDiffByKey(host.cx, PNG.key);
    assert.equal(await host.settle(), true);
    assert.ok(client.changes.diff.rows.length > 0, "the pointer reads as text rows");
    assert.ok(backend.imageCalls.length >= 1);
    const tree = body();
    assert.equal(findById(tree, "gcc-diff-rows"), null);
    assert.equal(findById(tree, "gcc-diffopt-image"), null, "only an SVG offers the toggle");
    assert.equal(pictures(tree).length, 2);
  } finally {
    host.shutdown();
  }
});

test("an SVG keeps its text diff until the image toggle draws its picture", async () => {
  const svg = { path: "icon.svg", key: "unstaged:icon.svg", code: "M" };
  const text = { path: "p.txt", key: "unstaged:p.txt", code: "M" };
  const { client, host, backend, body } = await changesClient([svg, text], { diffExtra: {}, diffText: SVG_PATCH });
  try {
    client.openChangeDiffByKey(host.cx, svg.key);
    assert.equal(await host.settle(), true);
    assert.equal(backend.imageCalls, undefined, "nothing is copied for a text diff");
    assert.notEqual(findById(body(), "gcc-diff-rows"), null);
    const toggle = findById(body(), "gcc-diffopt-image");
    assert.notEqual(toggle, null);

    client.diffSelect = { start: 1, end: 2 };
    toggle.attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.diffSelect, null);
    assert.equal(backend.imageCalls.length, 1);
    assert.equal(backend.imageCalls[0].ext, "svg");
    assert.equal(findById(body(), "gcc-diff-rows"), null);
    assert.equal(pictures(body()).length, 2);

    findById(body(), "gcc-diffopt-image").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.notEqual(findById(body(), "gcc-diff-rows"), null);
    findById(body(), "gcc-diffopt-image").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.imageCalls.length, 1, "pictures already read are drawn again without a read");

    client.openChangeDiffByKey(host.cx, text.key);
    assert.equal(await host.settle(), true);
    assert.equal(findById(body(), "gcc-diffopt-image"), null, "a text file has no image toggle");
    assert.notEqual(findById(body(), "gcc-diff-rows"), null, "and draws its rows with the toggle on");
  } finally {
    host.shutdown();
  }
});

test("the History file diff compares the commit with the parent it read, and keeps its pictures while it reads again", async () => {
  const diff = (status) => ({ path: "logo.png", parent: PARENT, status, add: 0, del: 0, rows: [], binary: true,
    oversized: false, note: "Binary file (100 B); preview not shown." });
  const { client, host, backend } = newClient({ diffResult: diff("M") });
  try {
    assert.equal(await host.settle(), true);
    client.history.selected = SHA;
    client.openCommitDiff(host.cx, { path: "logo.png", status: "M" });
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.imageCalls.at(-1).sides, { before: { rev: PARENT, path: "logo.png" }, after: { rev: SHA, path: "logo.png" } });
    const draw = () => renderHistory(client, client.colors, "mono", host.cx);
    assert.equal(pictures(draw()).length, 2);
    assert.equal(hasText(draw(), "preview not shown"), false);

    backend.diffDelay = 80;
    client.openCommitDiff(host.cx, { path: "logo.png", status: "M" }, { force: true });
    assert.equal(client.history.diff.loading, true);
    assert.equal(pictures(draw()).length, 2, "the loading copy of the diff keeps its pictures");
    assert.equal(hasText(draw(), "Reading diff"), false);
    assert.equal(await host.settle(), true);

    backend.diffDelay = 0;
    backend.diffResult = diff("A");
    client.openCommitDiff(host.cx, { path: "logo.png", status: "A" }, { force: true });
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.imageCalls.at(-1).sides, { before: null, after: { rev: SHA, path: "logo.png" } });
    const tree = draw();
    assert.equal(findById(tree, "gch-diff-image-before"), null);
    assert.notEqual(findById(tree, "gch-diff-image-after"), null);
    assert.ok(hasText(tree, "Added"));
    assert.equal(hasText(tree, "Before"), false);
  } finally {
    host.shutdown();
  }
});

test("a comparison's image compares its two commits", async () => {
  const { client, host, backend } = newClient({
    compareDiffResult: { path: "logo.png", parent: PARENT, status: "M", rows: [], binary: true, add: 0, del: 0, note: "Binary" },
  });
  try {
    assert.equal(await host.settle(), true);
    client.history.pair = { from: PARENT, to: SHA };
    client.openCompareDiff(host.cx, { path: "logo.png", status: "M" });
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.imageCalls.at(-1).sides, { before: { rev: PARENT, path: "logo.png" }, after: { rev: SHA, path: "logo.png" } });
  } finally {
    host.shutdown();
  }
});

test("a stash and a file history draw their image versions", async () => {
  const { client, host, bench, backend } = newClient({
    diffResult: { path: "logo.png", parent: PARENT, rows: [], binary: true, add: 0, del: 0, note: "Binary" },
  });
  try {
    assert.equal(await host.settle(), true);
    bench.exec = (_command, args) => {
      const joined = args.join(" ");
      const ok = (stdout) => Promise.resolve({ code: 0, stdout, stderr: "" });
      if (joined.includes("rev-list --parents")) return ok(`${STASH} ${PARENT} ${"e".repeat(40)}\n`);
      if (joined.includes("diff --numstat")) return ok("-\t-\tlogo.png\0");
      return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
    };
    client.stashes = { ...client.stashes, loaded: true, list: [{ index: 0, selector: "stash@{0}", oid: STASH, time: 1, message: "m" }],
      selected: STASH, files: [{ path: "logo.png", binary: true, untracked: false }] };
    client.openStashFileDiff(host.cx, STASH, client.stashes.files[0]);
    assert.equal(await host.settle(), true);
    assert.equal(client.stashes.diff.kind, "binary");
    assert.deepEqual(backend.imageCalls.at(-1).sides, { before: { rev: `${STASH}^1`, path: "logo.png" }, after: { rev: STASH, path: "logo.png" } });
    const stash = renderStashes(client, client.colors, "mono", host.cx);
    assert.notEqual(findById(stash, "gcs-diff-image"), null);
    assert.equal(pictures(stash).length >= 2, true);
    assert.equal(hasText(stash, "Binary file"), false);

    client.fileHistory = { path: "logo.png", display: "logo.png", selected: SHA, details: { sha: SHA, subject: "s", files: [] },
      commits: [{ hash: SHA, short: SHA.slice(0, 8), subject: "s", path: "logo.png" }], diff: null };
    client.openFileHistoryDiff(host.cx, SHA);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.imageCalls.at(-1).sides, { before: { rev: PARENT, path: "logo.png" }, after: { rev: SHA, path: "logo.png" } });
    client.pane = "detail";
    const history = renderFileHistory(client, client.colors, "mono", host.cx);
    assert.notEqual(findById(history, "gcfh-diff-image"), null);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the panels fit their box, stack when narrow, and a raster is never enlarged", async () => {
  const { client, host, bench, backend, body } = await changesClient();
  try {
    client.openChangeDiffByKey(host.cx, PNG.key);
    assert.equal(await host.settle(), true);
    const box = (id) => { const n = findById(body(), id); return n && [n.attrs.w, n.attrs.h]; };
    const area = () => findById(body(), "gcc-diff-image");
    const rowOf = () => findAll(area(), (n) => n.attrs.dir && n._children.some((c) => c?.attrs?.id === "gcc-diff-image-before"))[0];

    area().attrs.on_size_change({ width: 1000, height: 500 }, host.cx);
    assert.deepEqual(box("gcc-diff-image-before-picture"), [64, 32], "smaller than its half: its own pixels");
    assert.equal(rowOf().attrs.dir, "row");

    // The size callback reports window pixels: the zoom comes off first.
    bench.settings.zoom = 2;
    area().attrs.on_size_change({ width: 600, height: 1000 }, host.cx);
    assert.equal(rowOf().attrs.dir, "col", "300 logical pixels wide: stacked");
    bench.settings.zoom = 1;

    backend.imageResult = (sides) => ({ before: fakeImageSide(sides.before, { width: 4000, height: 2000 }), after: fakeImageSide(sides.after) });
    client.openChangeDiffByKey(host.cx, PNG.key, { force: true });
    assert.equal(await host.settle(), true);
    area().attrs.on_size_change({ width: 1000, height: 500 }, host.cx);
    // Each half: (1000 - 2 * 10 padding - 10 gap) / 2 = 485 wide, 500 - 20 - 26 = 454 tall.
    assert.deepEqual(box("gcc-diff-image-before-picture"), [485, 242]);
    assert.deepEqual(box("gcc-diff-image-after-picture"), [64, 32]);
    assert.ok(hasText(body(), "4000 \u00D7 2000"));

    backend.imageResult = (sides) => ({ before: { large: true, size: 50_000_000 }, after: { missing: true } });
    client.openChangeDiffByKey(host.cx, PNG.key, { force: true });
    assert.equal(await host.settle(), true);
    assert.ok(hasText(body(), "Too large to preview (47.7 MB)"));
    assert.ok(hasText(body(), "Deleted"), "a missing After leaves Before as the deleted version");
  } finally {
    host.shutdown();
  }
});

test("an SVG's picture is scaled up to fill its half", async () => {
  const svg = { path: "icon.svg", key: "unstaged:icon.svg", code: "M" };
  const { client, host, bench, body } = await changesClient([svg], { diffExtra: {}, diffText: SVG_PATCH });
  try {
    bench.settings.zoom = 1;
    client.openChangeDiffByKey(host.cx, svg.key);
    assert.equal(await host.settle(), true);
    client.diffToggle("image", host.cx);
    assert.equal(await host.settle(), true);
    findById(body(), "gcc-diff-image").attrs.on_size_change({ width: 1000, height: 500 }, host.cx);
    const pic = findById(body(), "gcc-diff-image-before-picture");
    assert.deepEqual([pic.attrs.w, pic.attrs.h], [485, 242]);
  } finally {
    host.shutdown();
  }
});
