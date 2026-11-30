// UI-layer regression tests for history pagination.
//
// The release blocker lived here: the load-more trigger sat inside the
// v_virtual_list row builder, which the host calls from inside layout, where
// `cx.notify()` and `cx.spawn()` are refused. The first refused call threw
// before the try/finally that clears `moreBusy`/`loadingMore`, so pagination
// wedged permanently. These tests drive the real controller with a stub host
// that enforces those rules, and a controllable history backend.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;
const { MIN_FILES_WIDTH, MIN_DIFF_WIDTH } = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "changes-view.js")).href);
const { DECO_SLICE, decoPending, decorateDiffRows } = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "diff-rows.js")).href);

const HEADERS = 100;
const hash = (n) => n.toString(16).padStart(40, "0");

function newClient(overrides = {}) {
  const backend = {
    total: 1000, pageSize: HEADERS, signatureVersion: 1,
    snapshotDelay: 0, pageDelay: 0, pageFailures: 0, emptyPage: false,
    resolveDelay: 0, changesDelay: 0,
    snapshotCalls: 0, pageCalls: [], changesCalls: 0,
    ...overrides,
  };
  globalThis.__gcBackend = backend;
  // ui/cache.js keeps its maps on a global so they survive a view; each test
  // needs a cold controller, so drop the store as well as localStorage.
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const bench = makeBench("D:/fixture/repo", overrides.bench);
  const host = new Host(bench);
  const client = new Gitstave();
  client.init({ folder: bench.repo }, host.cx);
  return { client, host, bench, backend };
}

// Renders once at the end of the loaded page, i.e. with the load-more row in
// view, under the host's layout rules.
function renderAtBoundary(client, host, bench, { start = null, end = null } = {}) {
  const loaded = client.history.commits.length;
  const count = loaded + 1;
  bench.virtualRange = { start: start ?? Math.max(0, loaded - 34), end: end ?? count };
  bench.layout = true;
  try {
    client.render(host.cx);
  } finally {
    bench.layout = false;
  }
}

const key = (client, host, name) => client.keyDown({ key: name, keystroke: name, modifiers: {} }, host.cx);

// The first element in a rendered stub tree carrying the id, at any depth.
function findById(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

test("the Changes Files button and divider leave the diff and commit footer in place", async () => {
  const entry = { path: "first.txt", key: "unstaged:first.txt", code: "M" };
  const { client, host } = newClient({ changeGroups: { unstaged: [entry] } });
  const render = () => client.body(client.colors, "monospace", host.cx);
  const splitArea = (view) => view._children.find((child) => child.attrs?.on_window_mouse_move);
  const findById = (node, id) => {
    if (node?.attrs?.id === id) return node;
    for (const child of node?._children ?? []) {
      const found = findById(child, id);
      if (found) return found;
    }
  };
  function findButton(node) {
    if (node?.attrs?.id === "gcc-toggle-files") return node;
    for (const child of node?._children ?? []) {
      const button = findButton(child);
      if (button) return button;
    }
  }
  const clickFiles = (view, label) => {
    const button = findButton(view);
    assert.deepEqual(button?._children, [label]);
    button.attrs.on_click({}, host.cx);
  };
  const assertFooter = (view) => {
    const footer = view._children.at(-1);
    assert.equal(footer._children.some((child) => child.state === client.commitSubject), true);
    assert.equal(footer._children.some((child) => child.state === client.commitBody), true);
    let stopped = false;
    footer.attrs["on_mouse_down:left"]({}, { stop_propagation() { stopped = true; } });
    assert.equal(stopped, true);
  };

  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    clickFiles(render(), "< Files");
    assert.equal(findById(render(), client.ids.files), undefined);
    clickFiles(render(), "> Files");
    assert.notEqual(findById(render(), client.ids.files), undefined);

    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    const diff = client.changes.diff;
    assert.equal(diff.path, entry.path);
    const expanded = render();
    const area = splitArea(expanded);
    assertFooter(expanded);

    // One press-drag with no lifts: the pane clamps at its minimum, collapses
    // at the threshold, reopens past the minimum, and holds through the
    // hysteresis band rather than flickering.
    const divider = findById(expanded, "gcc-files-divider");
    const press = (click_count = 1) => divider.attrs["on_mouse_down:left"]({ click_count }, host.cx);
    const move = (x, pressed = "left") =>
      area.attrs.on_window_mouse_move({ local_position: { x }, pressed_button: pressed }, host.cx);
    const maxFilesWidth = Math.max(MIN_FILES_WIDTH, (client.width || 600) - MIN_DIFF_WIDTH);
    press();
    move(180);
    assert.equal(client.changeFilesCollapsed, false);
    assert.equal(client.changeFilesWidth, MIN_FILES_WIDTH);
    move(80);
    assert.equal(client.changeFilesCollapsed, true);
    const collapsed = render();
    assert.equal(findById(collapsed, client.ids.files), undefined);
    assert.notEqual(findById(collapsed, "gcc-files-divider"), undefined);
    assert.equal(client.changes.diff, diff);
    assert.equal(client.changes.diffKey, entry.key);
    assertFooter(collapsed);
    move(250);
    assert.equal(client.changeFilesCollapsed, false);
    assert.equal(client.changeFilesWidth, 250);
    assert.notEqual(findById(render(), client.ids.files), undefined);
    move(120);
    assert.equal(client.changeFilesCollapsed, false);
    assert.equal(client.changeFilesWidth, MIN_FILES_WIDTH);
    move(999);
    assert.equal(client.changeFilesWidth, maxFilesWidth);
    move(999, undefined);
    move(400);
    assert.equal(client.changeFilesWidth, maxFilesWidth);

    // A double-click on the divider hides the pane and brings it back at the
    // width it had.
    press(2);
    assert.equal(client.changeFilesCollapsed, true);
    press(2);
    assert.equal(client.changeFilesCollapsed, false);
    assert.equal(client.changeFilesWidth, maxFilesWidth);
    assert.equal(client.changes.diff, diff);

    // The header button keeps working alongside the divider.
    clickFiles(render(), "< Files");
    assert.equal(findById(render(), client.ids.files), undefined);
    clickFiles(render(), "> Files");
    assert.notEqual(findById(render(), client.ids.files), undefined);
    assert.equal(client.changeFilesWidth, maxFilesWidth);
    assert.equal(client.changes.diff, diff);

    client.narrow = true;
    assertFooter(render());
    client.pane = "detail";
    assertFooter(render());
    clickFiles(render(), "< Files");
    assert.equal(client.pane, "list");
    assert.equal(findButton(render()), undefined);
  } finally {
    host.shutdown();
  }
});

test("double-clicking a Changes row stages or unstages only that file in either layout", async () => {
  const unstaged = { path: "first.txt", key: "unstaged:first.txt", code: "M" };
  const staged = { path: "second.txt", key: "staged:second.txt", code: "M" };
  const { client, host, bench } = newClient({ changeGroups: { unstaged: [unstaged], staged: [staged] } });
  const writes = [];
  client.performWrite = (_cx, action, entries) => writes.push([action, entries.map((entry) => entry.key)]);

  function findFileList(node) {
    if (node._children.some((child) => child?.attrs?.id === client.ids.files)) return node;
    for (const child of node._children) {
      if (!child?._children) continue;
      const list = findFileList(child);
      if (list) return list;
    }
  }

  function click(key, click_count, modifiers = {}) {
    const list = findFileList(client.render(host.cx));
    const rows = list._children.find((child) => child?.attrs?.id === client.ids.files);
    list.attrs["on_mouse_down:left"]({ click_count, modifiers }, host.cx);
    rows.attrs.on_item_click(key, host.cx);
  }

  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    bench.virtualRange = { start: 0, end: 4 };

    click(staged.key, 1);
    click(unstaged.key, 1, { control: true });
    assert.equal(client.changes.selected.size, 2);
    assert.deepEqual(writes, []);
    click(unstaged.key, 2, { control: true });
    assert.deepEqual(writes, [["stage", [unstaged.key]]]);

    click("group:staged", 1);
    click(staged.key, 2);
    assert.equal(writes.length, 1);

    client.narrow = true;
    click(staged.key, 1);
    assert.equal(client.pane, "list");
    click(staged.key, 2);
    assert.deepEqual(writes, [["stage", [unstaged.key]], ["unstage", [staged.key]]]);

    click(unstaged.key, 1);
    assert.equal(await host.settle({ quietMs: 600 }), true);
    assert.equal(client.pane, "detail");
    assert.equal(client.changes.diffKey, unstaged.key);
    assert.equal(writes.length, 2);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the Changes list groups files by folder and a folder double-click writes them all", async () => {
  const files = ["deep/a/b/note.txt", "docs/readme.md", "root.txt", "src/app.js", "src/ui/pane.js", "src/ui/state.js"];
  const unstaged = files.map((path) => ({ path, key: `unstaged:${path}`, code: "M" }));
  const { client, host, bench } = newClient({ changeGroups: { unstaged } });
  const writes = [];
  client.performWrite = (_cx, action, entries) => writes.push([action, entries.map((entry) => entry.key)]);

  function findFileList(node) {
    if (node._children.some((child) => child?.attrs?.id === client.ids.files)) return node;
    for (const child of node._children) {
      if (!child?._children) continue;
      const list = findFileList(child);
      if (list) return list;
    }
  }
  function click(key, click_count) {
    const list = findFileList(client.render(host.cx));
    const rows = list._children.find((child) => child?.attrs?.id === client.ids.files);
    list.attrs["on_mouse_down:left"]({ click_count, modifiers: {} }, host.cx);
    rows.attrs.on_item_click(key, host.cx);
  }

  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    bench.virtualRange = { start: 0, end: 20 };

    // One header; folders and files share one alphabetical order; a folder
    // holding only folders merges into one row (deep/a/b); a folder that also
    // holds files does not (src keeps ui); file rows carry their name alone.
    const kinds = () => client.changeRows().map((row) => row.type);
    assert.deepEqual(kinds(), ["header", "folder", "file", "folder", "file", "file", "folder", "file", "folder", "file", "file"]);
    assert.deepEqual(client.changeRows().filter((row) => row.type === "folder").map((row) => [row.name, row.count]),
      [["deep/a/b", 1], ["docs", 1], ["src", 3], ["ui", 2]]);
    assert.equal(client.changeRows().find((row) => row.key === "unstaged:src/ui/pane.js").name, "pane.js");

    // One click collapses: the folder keeps its count and drops its files.
    click("folder:unstaged:src/ui", 1);
    assert.deepEqual(kinds(), ["header", "folder", "file", "folder", "file", "file", "folder", "file", "folder"]);
    const collapsedRow = client.changeRows().at(-1);
    assert.equal(collapsedRow.key, "folder:unstaged:src/ui");
    assert.equal(collapsedRow.count, 2);
    click("folder:unstaged:src/ui", 1);
    assert.equal(client.changeRows().length, 11);

    // A double-click writes every file inside the folder and leaves the folder
    // the way the first click of the pair found it.
    click("folder:unstaged:src", 1);
    click("folder:unstaged:src", 2);
    assert.deepEqual(writes, [["stage", ["unstaged:src/app.js", "unstaged:src/ui/pane.js", "unstaged:src/ui/state.js"]]]);
    assert.equal(client.changeFoldersCollapsed.has("folder:unstaged:src"), false);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("arrow keys walk the changed files under their folders and headers", async () => {
  const files = ["docs/readme.md", "root.txt", "src/app.js"];
  const unstaged = files.map((path) => ({ path, key: `unstaged:${path}`, code: "M" }));
  const { client, host, bench } = newClient({ changeGroups: { unstaged } });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);

    // The first load primes the selection on the first file; the arrows move
    // from there. The host spells the key "down", the spelling the other mods
    // compare against.
    assert.equal(client.changes.primary, "unstaged:docs/readme.md");
    key(client, host, "down");
    assert.equal(client.changes.primary, "unstaged:root.txt");
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.diffKey, "unstaged:root.txt");

    // The header and the folder rows sit between the files; the arrows step
    // over them without landing on them.
    key(client, host, "down");
    assert.equal(client.changes.primary, "unstaged:src/app.js");
    key(client, host, "up");
    assert.equal(client.changes.primary, "unstaged:root.txt");

    key(client, host, "end");
    assert.equal(client.changes.primary, "unstaged:src/app.js");
    key(client, host, "home");
    assert.equal(client.changes.primary, "unstaged:docs/readme.md");
    assert.equal(await host.settle(), true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the diff's floating buttons act on the hovered hunk and a dragged selection", async () => {
  const entry = { path: "p.txt", key: "unstaged:p.txt", code: "M" };
  // Two hunks, one changed pair each. Rows, in parseDiffRows order:
  // 0 @@, 1 " one", 2 "-two", 3 "+TWO", 4 " three",
  // 5 @@, 6 " nine", 7 "-ten", 8 "+TEN", 9 " eleven".
  const diffText = [
    "diff --git a/p.txt b/p.txt",
    "index 1111111..2222222 100644",
    "--- a/p.txt",
    "+++ b/p.txt",
    "@@ -1,4 +1,4 @@",
    " one",
    "-two",
    "+TWO",
    " three",
    "@@ -9,3 +9,3 @@",
    " nine",
    "-ten",
    "+TEN",
    " eleven",
  ].join("\n") + "\n";
  const { client, host, bench, backend } = newClient({
    changeGroups: { unstaged: [entry] }, diffText,
    // Pointer events are window pixels, so a zoom other than 1 would move the
    // row the test's y values land on.
    bench: { settings: { zoom: 1 } },
  });
  const at = (id) => findById(client.render(host.cx), id);
  const click = (id) => at(id)?.attrs?.on_click?.({ click_count: 1, modifiers: {} }, host.cx);

  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    client.validated = true;
    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.diff.rows.length, 10);

    // Hovering the first hunk draws a rounded border around its rows — from
    // below the @@ header, which keeps its own row, the way delta draws it —
    // the accent, as on the rows' left edge, never a fill, so the added and
    // removed lines keep their colors — and floats Stage and Discard at the
    // border's top-right corner, at least one row below the pane's top even
    // when the hunk starts at the first line, so they never sit flush against
    // the header.
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    assert.deepEqual(client.diffHover, { start: 0, end: 4 });
    assert.ok(at("gcc-diff-stage"));
    assert.ok(at("gcc-diff-discard"));
    assert.equal(at("gcc-diff-actions")?.attrs?.top, 25);
    const list = findById(client.render(host.cx), client.ids.changeDiff);
    assert.equal(list._children[1].attrs.background, undefined);
    assert.equal(list._children[2].attrs.background, client.colors.diffRemoved);
    assert.equal(list._children[3].attrs.background, client.colors.diffAdded);
    const mark = at("gcc-diff-mark");
    assert.equal(mark?.attrs?.top, 20);
    assert.equal(mark?.attrs?.h, 80);
    assert.equal(mark?.attrs?.borderColor, client.colors.accent);
    assert.equal(mark?.attrs?.background, `${client.colors.accent}0d`);
    // The real host can deliver the pane's mouse-down for a press on a button
    // too; the click that follows ends the gesture instead of dying on the
    // phantom drag it leaves behind. Stage writes the hunk's two changed rows,
    // and the spent hover clears.
    client.diffPressed({ local_position: { y: 3 * 20 } }, host.cx);
    assert.ok(client.diffDrag);
    click("gcc-diff-stage");
    assert.equal(await host.settle({ quietMs: 600 }), true);
    assert.deepEqual(backend.lineWrites, [{ key: entry.key, action: "stage", patch: diffText, picked: [2, 3] }]);
    assert.equal(client.diffHover, null);
    assert.equal(client.diffSelect, null);

    // The second hunk's Discard opens the confirmation with its line count;
    // confirming writes the same rows as a discard. The dialog paints last
    // of the root's children, over the body: an element an earlier sibling
    // order would let the body paint over stays invisible and untouchable,
    // however right its handlers are.
    client.diffMouseMoved({ local_position: { y: 5 * 20 } }, host.cx);
    assert.deepEqual(client.diffHover, { start: 5, end: 9 });
    assert.equal(at("gcc-diff-actions")?.attrs?.top, 125);
    click("gcc-diff-discard");
    assert.deepEqual(client.discardAsk.lines, [7, 8]);
    assert.ok(at("gcc-discard-ok"));
    const root = findById(client.render(host.cx), "gitstave");
    assert.equal(root._children.at(-1)?.attrs?.id, "gcc-discard-ask");
    click("gcc-discard-ok");
    assert.equal(await host.settle({ quietMs: 600 }), true);
    assert.deepEqual(backend.lineWrites[1], { key: entry.key, action: "discard", patch: diffText, picked: [7, 8] });
    assert.equal(client.discardAsk, null);

    // Press, drag and release over the rows: the buttons act only on the
    // dragged range's changed lines, and the range's rows light up while it
    // is held.
    client.diffPressed({ local_position: { y: 2 * 20 } }, host.cx);
    client.diffWindowMoved({ local_position: { y: 4 * 20 }, pressed_button: "left" }, host.cx);
    assert.deepEqual(client.diffSelect, { start: 2, end: 4 });
    client.diffWindowMoved({ pressed_button: undefined }, host.cx);
    assert.deepEqual(client.diffSelect, { start: 2, end: 4 });
    click("gcc-diff-stage");
    assert.equal(await host.settle({ quietMs: 600 }), true);
    assert.deepEqual(backend.lineWrites[2], { key: entry.key, action: "stage", patch: diffText, picked: [2, 3] });

    // A press on a changed line without a drag selects that one line, and
    // Escape drops the selection.
    client.diffPressed({ local_position: { y: 8 * 20 } }, host.cx);
    client.diffWindowMoved({ pressed_button: undefined }, host.cx);
    assert.deepEqual(client.diffSelect, { start: 8, end: 8 });
    key(client, host, "escape");
    assert.equal(client.diffSelect, null);

    // The pills are chrome: the pane's own mouse-down hit-tests the strip —
    // the rows container reports its size through on_size_change — and fires
    // the action itself, and the click the host may synthesize for the same
    // press is de-duplicated, so a button fires exactly once.
    at("gcc-diff-rows")?.attrs?.on_size_change?.({ width: 900, height: 400 }, host.cx);
    assert.deepEqual(client.diffViewport, { width: 900, height: 400 });
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    // The strip's right edge is 900-12=888: Discard… spans 808..888, Stage
    // 747..803.
    client.diffPressed({ local_position: { x: 760, y: 30 } }, host.cx);
    click("gcc-diff-stage");
    assert.equal(await host.settle({ quietMs: 600 }), true);
    assert.equal(backend.lineWrites.length, 4);
    assert.deepEqual(backend.lineWrites[3], { key: entry.key, action: "stage", patch: diffText, picked: [2, 3] });
    // A press off the pills is an ordinary row press, not a button.
    client.diffPressed({ local_position: { x: 400, y: 30 } }, host.cx);
    assert.ok(client.diffDrag);
    assert.equal(backend.lineWrites.length, 4);

    // A Discard… press opens the dialog and unmounts the pills along with
    // the hover that cleared, so the click the host would synthesize for
    // that press finds no pill left to receive it. The remembered kind must
    // not swallow the NEXT press: after Cancel, pressing Discard… again asks
    // again — a discard never happens without the dialog.
    client.diffWindowMoved({ pressed_button: undefined }, host.cx);
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    client.diffPressed({ local_position: { x: 850, y: 30 } }, host.cx);
    assert.deepEqual(client.discardAsk?.lines, [2, 3]);
    client.cancelDiscard(host.cx);
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    client.diffPressed({ local_position: { x: 850, y: 30 } }, host.cx);
    assert.deepEqual(client.discardAsk?.lines, [2, 3]);
    client.cancelDiscard(host.cx);
    assert.equal(backend.lineWrites.length, 4);

    // Under a display zoom the strip's zones must follow the DRAWN pills.
    // The size callback reports physical pixels; anchoring the hit-test to
    // that raw width shifts the zones right of the pills drawn in logical
    // space, and a press on the drawn Discard… answers the shifted Stage
    // zone: no dialog, the hunk silently Staged, the file gone from
    // Unstaged. The press's own bounds — the same space as its local
    // position — anchor the zones instead, and the callback's size is
    // stored logical as the fallback.
    bench.settings.zoom = 1.1;
    at("gcc-diff-rows")?.attrs?.on_size_change?.({ width: 990, height: 440 }, host.cx);
    assert.ok(Math.abs(client.diffViewport.width - 900) < 0.01);
    assert.ok(Math.abs(client.diffViewport.height - 400) < 0.01);
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    // Logical 860 is the middle of the drawn Discard… pill; the raw-width
    // hit-test would read the shifted Stage zone and write instead of
    // asking.
    client.diffPressed({ local_position: { x: 946, y: 33 }, bounds: { x: 0, y: 0, width: 990, height: 440 } }, host.cx);
    assert.deepEqual(client.discardAsk?.lines, [2, 3]);
    client.cancelDiscard(host.cx);
    // The drawn Stage pill answers Stage under the same zoom.
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    client.diffPressed({ local_position: { x: 852.5, y: 33 }, bounds: { x: 0, y: 0, width: 990, height: 440 } }, host.cx);
    assert.equal(client.discardAsk, null);
    assert.equal(await host.settle({ quietMs: 600 }), true);
    assert.equal(backend.lineWrites.length, 5);
    assert.deepEqual(backend.lineWrites[4], { key: entry.key, action: "stage", patch: diffText, picked: [2, 3] });
    bench.settings.zoom = 1;

    // Scrolling the rows moves the border and the pills with them. The kit
    // offers no scroll callback — the offset is read at render time off the
    // handle — so the wheel handler repaints, and a scrollbar drag, which
    // gives no event at all, is caught by the window observer comparing the
    // offset with the last one it saw.
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    client.changeDiffScroll.pos = { x: 0, y: 40 };
    at("gcc-diff-rows")?.attrs?.on_scroll_wheel?.({}, host.cx);
    const scrolled = findById(client.render(host.cx), "gcc-diff-mark");
    assert.equal(scrolled?.attrs?.top, 0);
    assert.equal(scrolled?.attrs?.h, 60);
    assert.equal(at("gcc-diff-actions")?.attrs?.top, 25);
    // The strip hit-tests at the scrolled position.
    client.diffPressed({ local_position: { x: 850, y: 30 }, bounds: { x: 0, y: 0, width: 900, height: 400 } }, host.cx);
    assert.deepEqual(client.discardAsk?.lines, [2, 3]);
    client.cancelDiscard(host.cx);
    // The scrollbar drag: the offset moves between two window moves, and
    // exactly the first of them repaints.
    client.diffMouseMoved({ local_position: { y: 0 } }, host.cx);
    client.changeDiffScroll.pos = { x: 0, y: 80 };
    const before = bench.notifies;
    client.diffWindowMoved({ pressed_button: undefined }, host.cx);
    assert.equal(bench.notifies, before + 1);
    client.diffWindowMoved({ pressed_button: undefined }, host.cx);
    assert.equal(bench.notifies, before + 1);
    const dragged = findById(client.render(host.cx), "gcc-diff-mark");
    assert.equal(dragged?.attrs?.top, 0);
    assert.equal(dragged?.attrs?.h, 20);
    assert.equal(at("gcc-diff-actions")?.attrs?.top, 25);
    client.changeDiffScroll.pos = { x: 0, y: 0 };

    // A wheel tick past the bottom can leave the handle reporting an offset
    // beyond the content's last page — the rows stay clamped where they are,
    // so the border, the pills and the row a press answers must clamp the
    // same way, or the rectangle slides up off its hunk and the pointer
    // answers a row that is not under it.
    client.changeDiffScroll.contentH = 200;
    client.changeDiffScroll.viewH = 100;
    client.changeDiffScroll.pos = { x: 0, y: 260 };
    client.diffMouseMoved({ local_position: { y: 80 } }, host.cx);
    assert.deepEqual(client.diffHover, { start: 5, end: 9 });
    const bottomed = findById(client.render(host.cx), "gcc-diff-mark");
    assert.equal(bottomed?.attrs?.top, 20);
    assert.equal(bottomed?.attrs?.h, 80);
    assert.equal(at("gcc-diff-actions")?.attrs?.top, 25);
    client.diffPressed({ local_position: { x: 850, y: 30 }, bounds: { x: 0, y: 0, width: 900, height: 400 } }, host.cx);
    assert.deepEqual(client.discardAsk?.lines, [7, 8]);
    client.cancelDiscard(host.cx);
    client.changeDiffScroll.contentH = 0;
    client.changeDiffScroll.viewH = 0;
    client.changeDiffScroll.pos = { x: 0, y: 0 };

    // A refused or failed write says why in red above the Commit button, and
    // clicking the line copies the text to the clipboard.
    client.commitError = "boom: refused by a guard";
    const errEl = findById(client.render(host.cx), "gcc-commit-error");
    errEl?.attrs?.on_click?.({ click_count: 1, modifiers: {} }, host.cx);
    assert.deepEqual(bench.clipboard, ["boom: refused by a guard"]);
    client.commitError = null;
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a big diff's decoration is pumped to completion between renders", async () => {
  const entry = { path: "big/app.js", key: "unstaged:big/app.js", code: "M" };
  // One slice and a half of context, with the changed pair past the first
  // slice's frontier.
  const lines = ["@@ -1,402 +1,402 @@"];
  for (let i = 0; i < DECO_SLICE; i++) lines.push(" ctx line");
  lines.push("-old value", "+new value");
  const diffText = lines.join("\n") + "\n";
  const { client, host, bench } = newClient({ changeGroups: { unstaged: [entry] }, diffText });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    client.validated = true;
    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    const rows = client.changes.diff.rows;
    assert.equal(rows.length, DECO_SLICE + 3);

    // The pane's render lexed one slice — the rest is pending, and a timer
    // tick starts the chain of short turns that drains it and repaints.
    assert.equal(decoPending(rows, entry.path), true);
    const notifies = bench.notifies;
    client.pumpDeco(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(decoPending(rows, entry.path), false);
    assert.ok(bench.notifies > notifies);

    // The changed pair below the frontier is word-marked like any other.
    const deco = decorateDiffRows(rows, entry.path);
    const changed = deco[DECO_SLICE + 2];
    assert.ok(changed?.runs.some((run) => run.word));
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("folder changes and reconciliation keep Gitstave up to date without manual refresh", async () => {
  const { client, host, bench, backend } = newClient();
  const file = "build/tracked.txt";
  const entry = { path: file, key: `unstaged:${file}`, code: "M" };
  const emit = (paths) => bench.watches.filter((w) => w.dir === bench.repo).at(-1).emit(paths);
  try {
    assert.equal(await host.settle(), true);
    backend.changeGroups = { unstaged: [entry] };
    emit([`${bench.repo}/${file}`]);
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.fileCount, 1);

    client.narrow = true;
    client.setView("changes", host.cx);
    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    client.toggleChangeFiles();
    const scrollCalls = client.changeDiffScroll.calls.length;
    backend.diffText = "same status, new content";
    assert.equal(client.watch.healthy, true);
    client.lastPoll = 0;
    client.poll(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.diff.text, backend.diffText);
    assert.equal(client.pane, "list");
    assert.equal(client.changeDiffScroll.calls.length, scrollCalls);

    backend.changeGroups = {};
    backend.signatureVersion++;
    const history = client.history.snapshot;
    emit([bench.repo]);
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.fileCount, 0);
    assert.notEqual(client.history.snapshot, history);

    emit([]);
    assert.equal(await host.settle(), true);
    assert.equal(client.watch.healthy, false);
    client.housekeeping(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.watch.healthy, true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the active space owns the repository, watches and commit draft across rapid switches", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.commitSubject.set_value("First project");
    bench.space = { id: "second", folder: "C:/Users/fixture" };
    bench.focus = { space: "second", terminal: "t2", cwd: "D:/second" };
    // Let the registered host timer detect the first switch.
    await sleep(1050);
    assert.equal(await host.settle(), true);
    assert.equal(client.repo.root, "D:/second");
    assert.equal(client.commitSubject.value(), "");
    const reads = backend.snapshotCalls;
    assert.equal(client.syncSpace(host.cx), false);
    assert.equal(backend.snapshotCalls, reads);

    backend.resolveDelay = 40;
    bench.space = { id: "third", folder: "C:/Users/fixture", tabs: [{ id: "tab3", active: true }] };
    bench.panes = [{ tab: "other", cwd: "D:/second" }, { tab: "tab3", cwd: "D:/third" }];
    client.syncSpace(host.cx);
    assert.equal(client.space.path, "D:/third");
    assert.equal(client.validated, false);
    bench.space = { id: "empty", folder: "" };
    client.syncSpace(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.repo, null);
    assert.equal(client.history.commits.length, 0);
    assert.equal(client.watch.started, false);

    bench.space = undefined;
    client.syncSpace(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.repo.root, bench.repo);
    assert.equal(client.history.snapshot.root, bench.repo);
    assert.equal(client.watch.dirs[0].path, bench.repo);
    assert.equal(client.commitSubject.value(), "First project");
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

// A file opened from the Files panel is a mod tab: it takes the focus and the
// tab, and has no folder. `folder` is where the space was created.
function fileTabBench(bench) {
  const tabs = (active) => ["work", "other", "file"].map((id) => ({ id, active: id === active }));
  const terminals = [
    { pane: "p1", terminal: "t1", tab: "work", cwd: "D:/first" },
    { pane: "p2", terminal: "t2", tab: "work", cwd: "D:\work" },
    { pane: "p3", terminal: "t3", tab: "other", cwd: "D:/other" },
  ];
  const file = { pane: "pf", terminal: null, mod: "better-files-search", tab: "file", cwd: null };
  const show = (space, active, focus, panes = [...terminals, file]) => {
    bench.space = { id: space, folder: "D:/elsewhere", tabs: tabs(active) };
    bench.panes = panes;
    bench.focus = { space, tab: active, pane: null, terminal: null, cwd: null, ...focus };
  };
  return { show, terminals, file };
}

test("opening a file tab keeps the repository its terminal was showing", async () => {
  const { client, host, bench } = newClient();
  try {
    const { show, terminals, file } = fileTabBench(bench);
    show("a", "work", { pane: "p2", terminal: "t2", cwd: "D:\work" });
    client.syncSpace(host.cx);
    assert.equal(await host.settle(), true);
    const root = client.repo.root;
    client.commitSubject.set_value("Draft");
    const gen = client.gen;

    show("a", "file", { pane: "pf" });
    assert.equal(client.syncSpace(host.cx), false);
    // A folder reported for a mod is not where the person works.
    show("a", "file", { pane: "pf", cwd: "D:/elsewhere" });
    assert.equal(client.syncSpace(host.cx), false);
    // Nor does focusing a mod beside the terminals pick another one of them.
    const beside = { ...file, tab: "work" };
    show("a", "work", { pane: "pf" }, [...terminals, beside]);
    assert.equal(client.syncSpace(host.cx), false);
    assert.equal(client.gen, gen);
    assert.equal(client.repo.root, root);
    assert.equal(client.commitSubject.value(), "Draft");

    // A terminal tab is still followed, and the space comes back as it was
    // left, even when its file tab is the one showing.
    show("a", "other", { pane: "p3", terminal: "t3", cwd: "D:/other" });
    assert.equal(client.syncSpace(host.cx), true);
    assert.equal(client.space.path, "D:/other");
    show("b", "none", { pane: "p9", terminal: "t9", cwd: "D:/b" }, []);
    assert.equal(client.syncSpace(host.cx), true);
    assert.equal(client.space.path, "D:/b");
    show("a", "file", { pane: "pf" });
    assert.equal(client.syncSpace(host.cx), true);
    assert.equal(client.space.path, "D:/other");
    assert.equal(await host.settle(), true);
    assert.equal(client.repo.root, "D:/other");
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a space first seen on a file tab shows its first terminal's repository", async () => {
  const { client, host, bench } = newClient();
  try {
    const { show, file } = fileTabBench(bench);
    const focus = { pane: "pf", cwd: "D:/elsewhere" };
    show("a", "file", focus);
    client.syncSpace(host.cx);
    assert.equal(client.space.path, "D:/first");
    // Without any terminal, the folder it was created in is all there is.
    show("c", "file", focus, [file]);
    client.syncSpace(host.cx);
    assert.equal(client.space.path, "D:/elsewhere");
    assert.equal(await host.settle(), true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("remote actions stay available in the header and refresh upstream counts", async () => {
  const { client, host, bench, backend } = newClient({ upstream: "origin/main", ahead: 1 });
  const calls = [];
  bench.exec = async (command, args, { cwd }) => {
    calls.push([command, args[0], cwd]);
    if (args[0] === "remote") return { code: 0, stdout: "origin\n" };
    if (args[0] === "push") return { code: 1, stderr: "remote rejected the update" };
    backend.behind = 2;
    return { code: 0 };
  };
  const header = () => client.header({}, host.cx);
  function findLabel(node, label) {
    if (node?._children?.includes(label)) return node;
    for (const child of node?._children ?? []) {
      const found = findLabel(child, label);
      if (found) return found;
    }
  }
  const click = (label) => findLabel(header(), label).attrs.on_click(null, host.cx);
  try {
    assert.equal(await host.settle(), true);
    assert.ok(findLabel(header(), "↑1"));
    for (const label of ["Fetch", "Pull", "Push"]) assert.ok(findLabel(header(), label));

    click("Fetch");
    assert.equal(client.remoteBusy, "fetch");
    click("Fetch");
    assert.equal(await host.settle(), true);
    assert.deepEqual(calls, [["git", "remote", bench.repo], ["git", "fetch", bench.repo]]);
    assert.equal(client.lastMessage, "Fetch complete.");
    assert.ok(findLabel(header(), "↓2"));

    client.narrow = true;
    client.setView("changes", host.cx);
    assert.equal(findLabel(header(), "Push"), undefined);
    click("Remote ▾");
    assert.ok(findLabel(header(), "Push"));
    key(client, host, "escape");
    assert.equal(findLabel(header(), "Push"), undefined);
    click("Remote ▾");
    click("Push");
    assert.equal(await host.settle(), true);
    assert.deepEqual(calls.at(-1), ["git", "push", bench.repo]);
    assert.match(client.lastMessage, /Push failed.*remote rejected/);
    assert.equal(client.remoteBusy, null);
    assert.equal(findLabel(header(), "Push"), undefined);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a push the host rejected is reported as unknown, not failed", async () => {
  const { client, host, bench } = newClient({ upstream: "origin/main", ahead: 1 });
  // The host cuts the push off — a slow pre-push hook — and the fetch that
  // would compare it is cut off too, so nothing can be shown to have landed.
  bench.exec = async (command, args) => {
    if (args[0] === "push" || args[0] === "fetch") throw new Error("timed out");
    if (args[0] === "remote") return { code: 0, stdout: "origin\n" };
    return { code: 0 };
  };
  const header = () => client.header({}, host.cx);
  function findLabel(node, label) {
    if (node?._children?.includes(label)) return node;
    for (const child of node?._children ?? []) {
      const found = findLabel(child, label);
      if (found) return found;
    }
  }
  const click = (label) => findLabel(header(), label).attrs.on_click(null, host.cx);
  try {
    assert.equal(await host.settle(), true);
    click("Push");
    assert.equal(await host.settle(), true);
    assert.match(client.lastMessage, /may still be running.*push result is unknown/);
    assert.doesNotMatch(client.lastMessage, /failed/);
    assert.equal(client.remoteBusy, null);
    const warned = (bench.notifications ?? []).find((n) => /unknown/.test(n.title ?? ""));
    assert.equal(warned?.level, "warning");
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("branch capsules and graph strokes use their assigned lanes", async () => {
  const theme = { ansi4: "#0011ff", ansi2: "#11ff00", foreground: "#ffffff", background: "invalid" };
  const modManifest = JSON.stringify({ settings: { theme } });
  const { client, host } = newClient({ bench: { modManifest } });
  const paint = window.paint_path;
  try {
    assert.equal(await host.settle(), true);
    assert.equal(client.colors.background, "#131619");
    assert.equal(client.colors.diffAdded, "#36453a");
    const commit = client.history.commits[0];
    client.repo.head = commit.hash;
    commit.refs = [{ name: "topic", kind: "branch" }, { name: "origin/topic", kind: "remote" }];
    client.history.rows[0] = { lane: 1, segments: [[0, 0, 0, 1, 0], [1, 0, 1, 1, 1]] };
    const strokes = [];
    window.paint_path = (path, color) => { strokes.push(color); return paint(path, color); };
    const frame = client.render(host.cx);
    function labelStyle(node, label, inherited) {
      if (node === label) return inherited;
      const style = { ...inherited, ...node?.attrs };
      for (const child of node?._children ?? []) {
        const found = labelStyle(child, label, style);
        if (found) return found;
      }
    }
    for (const label of ["topic", "origin/topic"]) {
      const style = labelStyle(frame, label);
      assert.equal(style.background, theme.ansi2 + "4d");
      assert.equal(style.borderColor, theme.ansi2);
      assert.equal(style.color, theme.foreground);
    }
    assert.equal(labelStyle(frame, client.repo.branch).color, theme.ansi2);
    assert.deepEqual(strokes, [theme.ansi4, theme.ansi2]);
  } finally {
    window.paint_path = paint;
    host.shutdown();
  }
});

test("the default palette follows the app theme; settings.theme.name pins one", async () => {
  const lightApp = { background: "#ffffff", foreground: "#1a1a1a" };
  const darkApp = { background: "#131619", foreground: "#e6e7e9" };

  // A light Herdr selects Pastel Paper without any manifest settings.
  {
    const { client, host } = newClient({ bench: { theme: lightApp } });
    try {
      assert.equal(await host.settle(), true);
      assert.equal(client.colors.background, "#f6f6f4");
      assert.equal(client.colors.foreground, "#2f3237");
      assert.equal(client.colors.diffRemoved, "#f5e3e7");
    } finally {
      host.shutdown();
    }
  }

  // `theme.name: "dark"` keeps Pastel Graphite under a light Herdr.
  {
    const modManifest = JSON.stringify({ settings: { theme: { name: "dark" } } });
    const { client, host } = newClient({ bench: { theme: lightApp, modManifest } });
    try {
      assert.equal(await host.settle(), true);
      assert.equal(client.colors.background, "#131619");
      assert.equal(client.colors.diffRemoved, "#46383c");
    } finally {
      host.shutdown();
    }
  }

  // `theme.name: "light"` selects Pastel Paper under a dark Herdr, and color
  // overrides still land on top of it.
  {
    const modManifest = JSON.stringify({ settings: { theme: { name: "light", accent: "#ff00ff" } } });
    const { client, host } = newClient({ bench: { theme: darkApp, modManifest } });
    try {
      assert.equal(await host.settle(), true);
      assert.equal(client.colors.background, "#f6f6f4");
      assert.equal(client.colors.accent, "#ff00ff");
    } finally {
      host.shutdown();
    }
  }

  // An unknown name is ignored, so the app theme decides again.
  {
    const modManifest = JSON.stringify({ settings: { theme: { name: "blue" } } });
    const { client, host } = newClient({ bench: { theme: lightApp, modManifest } });
    try {
      assert.equal(await host.settle(), true);
      assert.equal(client.colors.background, "#f6f6f4");
    } finally {
      host.shutdown();
    }
  }
});

test("a Herdr theme switch re-resolves the palette live; a pinned one never flips", async () => {
  const lightApp = { background: "#ffffff", foreground: "#1a1a1a" };
  const darkApp = { background: "#131619", foreground: "#e6e7e9" };

  // An open view follows the app theme both ways without being reopened.
  {
    const { client, host, bench } = newClient({ bench: { theme: lightApp } });
    try {
      assert.equal(await host.settle(), true);
      assert.equal(client.colors.background, "#f6f6f4");
      bench.theme = darkApp;
      const notifies = bench.notifies;
      await sleep(1300);
      assert.equal(client.colors.background, "#131619");
      assert.equal(client.colors.diffRemoved, "#46383c");
      assert.ok(bench.notifies > notifies, "the repaint must notify the host");
      bench.theme = lightApp;
      await sleep(1300);
      assert.equal(client.colors.background, "#f6f6f4");
    } finally {
      host.shutdown();
    }
  }

  // A pinned palette ignores the flip entirely.
  {
    const modManifest = JSON.stringify({ settings: { theme: { name: "light" } } });
    const { client, host, bench } = newClient({ bench: { theme: lightApp, modManifest } });
    try {
      assert.equal(await host.settle(), true);
      bench.theme = darkApp;
      await sleep(1300);
      assert.equal(client.colors.background, "#f6f6f4");
    } finally {
      host.shutdown();
    }
  }
});

test("the virtual-list builder records intent only; End starts the fetch from the event", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, HEADERS);
    assert.equal(client.history.hasMore, true);

    renderAtBoundary(client, host, bench);

    assert.equal(bench.layoutNotifies, 0, "cx.notify() must not be called from the row builder");
    assert.equal(bench.layoutSpawns, 0, "cx.spawn() must not be called from the row builder");
    assert.equal(backend.pageCalls.length, 0, "the row builder must not start a fetch");
    assert.equal(client.moreWanted, true, "the builder records the boundary as a flag");
    assert.equal(client.moreBusy, false);
    assert.equal(client.loadingMore, false);

    // End is a key handler: a legal context for spawn/notify.
    key(client, host, "end");
    assert.equal(await host.settle(), true);

    assert.equal(backend.pageCalls.length, 1);
    assert.equal(backend.pageCalls[0].offset, HEADERS);
    assert.equal(backend.pageCalls[0].layout, false, "no fetch may start while layout holds the context");
    assert.equal(client.history.commits.length, HEADERS * 2);
    assert.equal(client.history.nextOffset, HEADERS * 2);
    assert.equal(client.history.commits[HEADERS].subject, `commit ${HEADERS}`);
    assert.equal(client.moreBusy, false);
    assert.equal(client.loadingMore, false);
    assert.equal(client.moreWanted, false);

    // A wheel scroll reaches the boundary with no other event; the pump task
    // that consumes the flag must be just as able to fetch.
    renderAtBoundary(client, host, bench);
    assert.equal(client.moreWanted, true);
    assert.equal(backend.pageCalls.length, 1);
    client.pumpMore(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.pageCalls.length, 2);
    assert.equal(client.history.commits.length, HEADERS * 3);
    assert.equal(client.history.commits[HEADERS * 3 - 1].subject, `commit ${HEADERS * 3 - 1}`);

    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a failed page fetch clears moreBusy/loadingMore/moreAsked so the row click can retry", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.pageFailures = 1;

    renderAtBoundary(client, host, bench);
    client.pumpMore(host.cx);
    assert.equal(await host.settle(), true);

    assert.equal(backend.pageCalls.length, 1);
    assert.equal(client.history.commits.length, HEADERS, "a failed page must not drop the first page");
    assert.equal(client.moreBusy, false, "the in-flight flag must clear");
    assert.equal(client.loadingMore, false, "the loading flag must clear");
    assert.equal(client.moreAsked, null, "the latch must clear so a retry is possible");
    assert.match(String(client.history.error ?? ""), /simulated git log failure/);

    // The automatic pump backs off after a failure: re-arming from the next
    // render must not retry once a second.
    renderAtBoundary(client, host, bench);
    assert.equal(client.moreWanted, true);
    client.pumpMore(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.pageCalls.length, 1, "the pump must back off after a failed page");

    // The load-more row click is an event handler and must retry at once.
    client.commitRowClicked("__more", host.cx);
    assert.equal(await host.settle(), true);

    assert.equal(backend.pageCalls.length, 2);
    assert.equal(backend.pageCalls[1].offset, HEADERS);
    assert.equal(client.history.commits.length, HEADERS * 2);
    assert.equal(client.history.error, null);
    assert.equal(client.moreBusy, false);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("an empty page stops paging at that boundary instead of spinning", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.emptyPage = true;

    renderAtBoundary(client, host, bench);
    client.pumpMore(host.cx);
    assert.equal(await host.settle(), true);

    assert.equal(backend.pageCalls.length, 1);
    assert.equal(client.history.commits.length, HEADERS);
    assert.equal(client.history.hasMore, false);
    assert.equal(client.moreBusy, false);
    assert.equal(client.moreAsked, null);

    // The flag is consumed, so the pump does not keep asking for the same page.
    renderAtBoundary(client, host, bench);
    client.pumpMore(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.pageCalls.length, 1);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a same-signature refresh during the page read keeps the page and the snapshot object", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const snapshot = client.history.snapshot;
    assert.ok(snapshot);

    backend.pageDelay = 150;
    renderAtBoundary(client, host, bench);
    client.pumpMore(host.cx);
    await sleep(40);
    assert.equal(client.moreBusy, true, "the page read is in flight");

    // The "Loading more commits…" paint runs the row builder again while the
    // read is in flight; it must not re-arm a second fetch.
    renderAtBoundary(client, host, bench);
    assert.equal(client.moreWanted, false, "an in-flight read must not be re-armed by the builder");
    assert.equal(backend.pageCalls.length, 1);

    // A watcher-driven quiet refresh with no ref change lands mid-read.
    await client.refreshHistory(host.cx, { refresh: true, quiet: true });
    assert.equal(client.history.snapshot, snapshot, "a same-signature refresh must reuse the snapshot object");

    assert.equal(await host.settle(), true);
    assert.equal(backend.pageCalls.length, 1);
    assert.equal(client.history.commits.length, HEADERS * 2, "the completed page must still append");
    assert.equal(client.history.snapshot, snapshot);
    assert.equal(client.moreBusy, false);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("switching scope resets pagination state, and the new scope can page again", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);

    backend.pageDelay = 200;
    renderAtBoundary(client, host, bench);
    client.pumpMore(host.cx);
    await sleep(40);
    assert.equal(client.moreBusy, true);

    client.setScope("current", host.cx);
    assert.equal(client.moreAsked, null);
    assert.equal(client.moreBusy, false);
    assert.equal(client.loadingMore, false);

    assert.equal(await host.settle(), true);
    // The in-flight all-refs page is discarded, not appended to the new scope.
    assert.equal(client.history.commits.length, HEADERS);
    assert.match(client.history.snapshot.signature, /\x00current\x00/);

    backend.pageDelay = 0;
    key(client, host, "end");
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, HEADERS * 2);
    assert.equal(client.history.commits[HEADERS].subject, `commit ${HEADERS}`);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("an unchanged refresh asks with the known signature and keeps the snapshot object", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const snapshot = client.history.snapshot;
    assert.equal(backend.snapshotOptions.at(-1).known, null, "nothing is known before the first read");

    client.history.error = "an old failure";
    client.repo = { ...client.repo, head: hash(1), branch: "stale" };
    backend.snapshotOptions.length = 0;
    await client.refreshHistory(host.cx, { refresh: true, quiet: true });
    assert.deepEqual(backend.snapshotOptions, [{ known: snapshot.signature, count: HEADERS }]);
    assert.equal(client.history.snapshot, snapshot, "the unchanged answer keeps the object");
    assert.equal(client.history.error, null);
    assert.equal(client.repo.head, hash(999), "head and branch still follow the answer");
    assert.equal(client.repo.branch, "main");
    assert.equal(client.historyBusy, false);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a changed refresh keeps the loaded commits, selection, details and scroll", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    renderAtBoundary(client, host, bench);
    key(client, host, "end");
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, HEADERS * 2);

    client.selectCommit(hash(5), host.cx, { immediate: true });
    assert.equal(await host.settle(), true);
    const details = client.history.details;
    assert.equal(details?.sha, hash(5));
    let scrolled = 0;
    client.scrollHistoryTo = () => { scrolled++; };

    backend.signatureVersion++;
    backend.snapshotOptions.length = 0;
    backend.pageCalls.length = 0;
    await client.refreshHistory(host.cx, { refresh: true, quiet: true });
    assert.equal(await host.settle(), true);
    assert.equal(backend.snapshotOptions[0].count, HEADERS * 2);
    assert.equal(client.history.commits.length, HEADERS * 2, "the loaded commits are read again");
    assert.equal(client.history.nextOffset, HEADERS * 2);
    assert.equal(client.history.selected, hash(5));
    assert.equal(client.history.details?.sha, hash(5));
    assert.equal(scrolled, 0, "the refresh never moves the list");

    // Paging continues from the kept length, with the latches reset.
    renderAtBoundary(client, host, bench);
    key(client, host, "end");
    assert.equal(await host.settle(), true);
    assert.equal(backend.pageCalls.at(-1).offset, HEADERS * 2);
    assert.equal(client.history.commits.length, HEADERS * 3);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a page read for the old snapshot is dropped and paging continues after a changed refresh", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.pageDelay = 200;
    renderAtBoundary(client, host, bench);
    client.pumpMore(host.cx);
    await sleep(40);
    assert.equal(client.moreBusy, true);

    backend.signatureVersion++;
    backend.pageDelay = 0;
    await client.refreshHistory(host.cx, { refresh: true, quiet: true });
    assert.equal(client.history.commits.length, HEADERS);
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, HEADERS, "the stale page was dropped");
    renderAtBoundary(client, host, bench);
    key(client, host, "end");
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, HEADERS * 2);
    assert.equal(client.history.commits[HEADERS].subject, `commit ${HEADERS}`);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a snapshot painted from the cache at start is kept by an unchanged answer", async () => {
  const first = newClient();
  try {
    assert.equal(await first.host.settle(), true);
  } finally {
    first.host.shutdown();
  }
  // A second start with the same stores, no clearing.
  const backend = { ...first.backend, snapshotCalls: 0, pageCalls: [], snapshotOptions: [], snapshotDelay: 50 };
  globalThis.__gcBackend = backend;
  const bench = makeBench("D:/fixture/repo");
  const host = new Host(bench);
  const client = new Gitstave();
  try {
    client.init({ folder: bench.repo }, host.cx);
    assert.equal(client.history.loaded, true, "painted from the cache before Git answered");
    const cached = client.history.snapshot;
    assert.ok(cached);
    assert.equal(await host.settle(), true);
    assert.equal(backend.snapshotOptions[0].known, cached.signature, "the cached view is what the read is checked against");
    assert.equal(client.history.snapshot, cached, "an unchanged answer validates it in place");
    assert.equal(client.history.error, null);
    assert.equal(client.loading.history, false);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("after a changed refresh with many commits, a cold start paints the new first page and pages on", async () => {
  const first = newClient();
  try {
    assert.equal(await first.host.settle(), true);
    renderAtBoundary(first.client, first.host, first.bench);
    key(first.client, first.host, "end");
    assert.equal(await first.host.settle(), true);
    first.backend.total = 1001;
    first.backend.signatureVersion++;
    await first.client.refreshHistory(first.host.cx, { refresh: true, quiet: true });
    assert.equal(await first.host.settle(), true);
    assert.equal(first.client.history.commits.length, HEADERS * 2);
    const signature = first.client.history.snapshot.signature;
    // An append after the refresh must not replace the persisted first page.
    renderAtBoundary(first.client, first.host, first.bench);
    key(first.client, first.host, "end");
    assert.equal(await first.host.settle(), true);
    assert.equal(first.client.history.commits.length, HEADERS * 3);
    assert.equal(first.client.history.snapshot.signature, signature);
  } finally {
    first.host.shutdown();
  }
  // Cold start: the in-memory store is gone, only localStorage remains.
  delete globalThis.__herdrGitstaveCacheV2;
  const backend = { ...first.backend, snapshotCalls: 0, pageCalls: [], snapshotOptions: [], snapshotDelay: 100 };
  globalThis.__gcBackend = backend;
  const bench = makeBench("D:/fixture/repo");
  const host = new Host(bench);
  const client = new Gitstave();
  try {
    client.init({ folder: bench.repo }, host.cx);
    assert.equal(client.history.loaded, true, "painted from localStorage");
    assert.equal(client.history.commits.length, HEADERS, "the first page, not the long list");
    assert.equal(client.history.nextOffset, HEADERS);
    assert.equal(client.history.hasMore, true);
    assert.equal(client.history.snapshot.commits.length, HEADERS);
    assert.equal(client.history.snapshot.firstPage, undefined);
    assert.match(client.history.snapshot.signature, /r2$/);
    assert.equal(await host.settle(), true);
    renderAtBoundary(client, host, bench);
    key(client, host, "end");
    assert.equal(await host.settle(), true);
    assert.equal(backend.pageCalls.at(-1).offset, HEADERS);
    assert.equal(client.history.commits.length, HEADERS * 2);
    assert.deepEqual(client.history.commits.map((c) => c.subject), Array.from({ length: HEADERS * 2 }, (_, i) => `commit ${i}`));
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});
