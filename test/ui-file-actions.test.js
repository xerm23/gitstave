// UI-layer tests for the Changes file actions: the row menu (right-press on
// selected, unselected and folder rows; the narrow pane; the capture and its
// recheck), Shift-arrow ranges, the search filter over the file list, the
// one-shot Amend mode, the discard confirmation and the Stashes tab. The real
// controller and views run under the stub host; Git is a scripted table.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;
const { sendMenuCommand } = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "menu.js")).href);

const OID = (n) => n.toString().padStart(40, "0").slice(0, 40).replace(/^0+(?=.{40}$)/, "a");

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
  const bench = makeBench("D:/fixture/repo", overrides.bench);
  const host = new Host(bench);
  const client = new Gitstave();
  client.init({ folder: bench.repo }, host.cx);
  return { client, host, bench, backend };
}

// The element in a rendered stub tree carrying the id, at any depth.
function findById(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

// The first text child anywhere in the tree matching a prefix.
function findText(node, prefix) {
  for (const child of node?._children ?? []) {
    if (typeof child === "string" && child.startsWith(prefix)) return child;
    const found = findText(child, prefix);
    if (found) return found;
  }
  return null;
}

// The v_flex carrying the files list's mouse-down, and the virtual list
// itself - the shape the existing pagination tests click through.
function filesList(client, host) {
  const view = client.body(client.colors, "monospace", host.cx);
  const find = (node) => {
    if (node?._children?.some((child) => child?.attrs?.id === client.ids.files)) return node;
    for (const child of node?._children ?? []) {
      if (!child?._children) continue;
      const found = find(child);
      if (found) return found;
    }
  };
  const container = find(view);
  const rows = container?._children.find((child) => child?.attrs?.id === client.ids.files);
  return { container, rows };
}

function clickRow(client, host, key, modifiers = {}, clickCount = 1) {
  const { container, rows } = filesList(client, host);
  container.attrs["on_mouse_down:left"]({ click_count: clickCount, modifiers }, host.cx);
  rows.attrs.on_item_click(key, host.cx);
}

function rightClickRow(client, host, key) {
  const { rows } = filesList(client, host);
  const event = { position: { x: 10, y: 10 }, local_position: { x: 2, y: 2 }, bounds: { width: 300, height: 24 } };
  rows.attrs.on_item_secondary_click(key, event, host.cx);
}

const row = (key, path, extra = {}) => ({
  key, path, group: key.split(":")[0], side: key.split(":")[0], code: "M", ...extra,
});

const unstaged = (path, extra = {}) => row(`unstaged:${path}`, path, extra);

// ---- Shift-arrow ranges ----------------------------------------------------

test("Changes lists files case-insensitively, code units breaking ties", async () => {
  const files = ["c.txt", "B.txt", "a.txt"].map((name) => unstaged(name));
  const { client, host } = newClient({ changeGroups: { unstaged: files } });
  try {
    assert.equal(await host.settle(), true);
    assert.deepEqual(client.changes.groups.unstaged.map((e) => e.path), ["a.txt", "B.txt", "c.txt"]);
  } finally {
    host.shutdown();
  }
});

test("Shift with the arrows extends the selection from a fixed anchor", async () => {
  const files = ["a.txt", "b.txt", "c.txt"].map((name) => unstaged(name));
  const { client, host } = newClient({ changeGroups: { unstaged: files } });
  const shiftDown = { key: "down", keystroke: "shift-down", modifiers: { shift: true } };
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    clickRow(client, host, "unstaged:a.txt");
    assert.deepEqual([...client.changes.selected], ["unstaged:a.txt"]);

    client.keyDown(shiftDown, host.cx);
    assert.deepEqual([...client.changes.selected].sort(), ["unstaged:a.txt", "unstaged:b.txt"]);
    assert.equal(client.changes.primary, "unstaged:b.txt");
    assert.equal(client.anchor, "unstaged:a.txt");

    client.keyDown(shiftDown, host.cx);
    assert.deepEqual([...client.changes.selected].sort(), files.map((file) => file.key));
    assert.equal(client.changes.primary, "unstaged:c.txt");

    // Backing up rebuilds the range from the same fixed anchor.
    client.keyDown({ key: "up", keystroke: "shift-up", modifiers: { shift: true } }, host.cx);
    assert.deepEqual([...client.changes.selected].sort(), ["unstaged:a.txt", "unstaged:b.txt"]);
    assert.equal(client.anchor, "unstaged:a.txt");

    // A plain arrow goes back to one selected row and moves the anchor.
    client.keyDown({ key: "down", keystroke: "down", modifiers: {} }, host.cx);
    assert.deepEqual([...client.changes.selected], ["unstaged:c.txt"]);
    assert.equal(client.anchor, "unstaged:c.txt");
  } finally {
    host.shutdown();
  }
});

// ---- the row menu ----------------------------------------------------------

test("a right-press on an unselected row selects it alone and opens a menu that routes back", async () => {
  const files = ["a.txt", "b.txt"].map((name) => unstaged(name));
  const { client, host, bench } = newClient({ changeGroups: { unstaged: files } });
  const writes = [];
  client.performWrite = (_cx, action, entries, message, opts) => writes.push([action, entries.map((e) => e.key), opts]);
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    assert.equal((bench.overlays ?? []).length, 0);

    rightClickRow(client, host, "unstaged:b.txt");
    assert.deepEqual([...client.changes.selected], ["unstaged:b.txt"]);
    assert.equal(client.changes.primary, "unstaged:b.txt");

    const opened = bench.overlays ?? [];
    assert.equal(opened.length, 1);
    const spec = opened[0];
    assert.equal(spec.mod, "gitstave");
    assert.equal(spec.kind, "popup");
    assert.equal(spec.props.mode, "menu");
    const menu = spec.props.menu;
    assert.equal(menu.title, "b.txt");
    assert.deepEqual(menu.keys, ["unstaged:b.txt"]);
    assert.equal(menu.owner, client.menuToken);

    const items = Object.fromEntries(menu.items.map((item) => [item.id, item]));
    for (const id of ["open", "diff", "reveal", "history", "stage", "discard", "ignore", "stash"]) {
      assert.equal(Boolean(items[id]), true, `menu item ${id} is present`);
    }
    assert.equal(items.open.disabled, false);
    assert.equal(items.ignore.disabled, true);
    assert.equal(items.discard.disabled, false);

    // A command routes back through the owning controller and runs its
    // stage write on the captured row.
    sendMenuCommand(menu, "stage");
    client.receiveMenuCommand(host.cx);
    assert.deepEqual(writes, [["stage", ["unstaged:b.txt"], {}]]);
    assert.equal(bench.overlays.length, 1);
  } finally {
    host.shutdown();
  }
});

test("a right-press on a selected row acts on the whole selection and disables one-row commands", async () => {
  const files = [unstaged("a.txt"), row("staged:b.txt", "b.txt", { group: "staged", side: "staged" })];
  const { client, host, bench } = newClient({ changeGroups: { unstaged: [files[0]], staged: [files[1]] } });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    clickRow(client, host, "unstaged:a.txt");
    clickRow(client, host, "staged:b.txt", { control: true });
    assert.equal(client.changes.selected.size, 2);

    rightClickRow(client, host, "unstaged:a.txt");
    const menu = bench.overlays[0].props.menu;
    assert.deepEqual(menu.keys.sort(), ["staged:b.txt", "unstaged:a.txt"]);
    const items = Object.fromEntries(menu.items.map((item) => [item.id, item]));
    // One-row commands stay visible and go inert on a multi-selection.
    assert.equal(items.open.disabled, true);
    assert.equal(items.diff.disabled, true);
    assert.equal(items.history.disabled, true);
    assert.equal(items.reveal.disabled, false);
    // The mixed selection shows the affected count on Stage.
    assert.equal(items.stage.disabled, false);
    assert.equal(items.stage.hint, "1 of 2");
    // Discard needs every row eligible; a staged row is not.
    assert.equal(items.discard.disabled, true);
    assert.equal(items.stash.disabled, false);
  } finally {
    host.shutdown();
  }
});

test("a right-press on a folder row acts on the files it covers, the same set a double-click writes", async () => {
  const files = [unstaged("src/one.txt"), unstaged("src/two.txt"), unstaged("top.txt")];
  const { client, host, bench } = newClient({ changeGroups: { unstaged: files } });
  const writes = [];
  client.performWrite = (_cx, action, entries) => writes.push([action, entries.map((e) => e.key)]);
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    // Collapse the folder first: its covered set must not shrink.
    clickRow(client, host, "folder:unstaged:src");
    assert.equal(client.changeFoldersCollapsed.size, 1);

    rightClickRow(client, host, "folder:unstaged:src");
    const menu = bench.overlays[0].props.menu;
    assert.match(menu.title, /src/);
    assert.deepEqual(menu.keys.sort(), ["unstaged:src/one.txt", "unstaged:src/two.txt"]);
    const items = Object.fromEntries(menu.items.map((item) => [item.id, item]));
    assert.equal(items.discard.disabled, false);
    assert.equal(items.ignore.disabled, true);
    client.runMenuCommand("stage", host.cx);
    assert.deepEqual(writes, [["stage", ["unstaged:src/one.txt", "unstaged:src/two.txt"]]]);
  } finally {
    host.shutdown();
  }
});

test("a right-press in a narrow pane keeps the list and reads no diff", async () => {
  const files = ["a.txt", "b.txt"].map((name) => unstaged(name));
  const { client, host, bench } = newClient({ changeGroups: { unstaged: files } });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    client.narrow = true;
    client.pane = "list";
    // The initial load opened a diff while the pane was still measured at
    // zero width; drop it, and assert the right-press opens no new one.
    client.changes.diff = null;
    client.changes.diffKey = null;
    rightClickRow(client, host, "unstaged:a.txt");
    assert.equal(bench.overlays.length, 1);
    assert.equal(client.pane, "list");
    assert.equal(client.changes.diff, null);
    assert.equal(client.changes.diffKey, null);
  } finally {
    host.shutdown();
  }
});

test("the keyboard context-menu key opens the menu on the primary row", async () => {
  const files = ["a.txt", "b.txt"].map((name) => unstaged(name));
  const { client, host, bench } = newClient({ changeGroups: { unstaged: files } });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    clickRow(client, host, "unstaged:a.txt");
    client.keyDown({ key: "contextmenu", keystroke: "contextmenu", modifiers: {} }, host.cx);
    assert.equal(bench.overlays.length, 1);
    assert.deepEqual(bench.overlays[0].props.menu.keys, ["unstaged:a.txt"]);
    // Shift+F10 reaches the same path.
    client.keyDown({ key: "f10", keystroke: "shift-f10", modifiers: { shift: true } }, host.cx);
    assert.equal(bench.overlays.length, 2);
    assert.deepEqual(bench.overlays[1].props.menu.keys, ["unstaged:a.txt"]);
  } finally {
    host.shutdown();
  }
});

test("a menu command rechecks the worktree, generation and rows before writing", async () => {
  const files = ["a.txt", "b.txt"].map((name) => unstaged(name));
  const { client, host, bench } = newClient({ changeGroups: { unstaged: files } });
  const writes = [];
  client.performWrite = (_cx, action, entries) => writes.push([action, entries.map((e) => e.key)]);
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    clickRow(client, host, "unstaged:a.txt");
    rightClickRow(client, host, "unstaged:a.txt");

    // The generation moved (a worktree switch): the command refuses.
    client.gen++;
    client.runMenuCommand("stage", host.cx);
    assert.deepEqual(writes, []);
    assert.match(client.lastMessage, /worktree changed/);
    client.gen--;

    // A row vanished from the list: the command refuses as stale to review.
    client.changes.groups.unstaged = client.changes.groups.unstaged.filter((entry) => entry.key !== "unstaged:a.txt");
    client.runMenuCommand("stage", host.cx);
    assert.deepEqual(writes, []);
    assert.match(client.lastMessage, /selected rows changed/);
    assert.equal(bench.overlays.length, 1);
  } finally {
    host.shutdown();
  }
});

// ---- the discard confirmation ----------------------------------------------

test("the discard confirmation captures the working copies and writes with them", async () => {
  const files = [unstaged("a.txt"), unstaged("new.txt", { untracked: true, code: "?" })];
  const { client, host, backend } = newClient({ changeGroups: { unstaged: files } });
  const writes = [];
  client.performWrite = (_cx, action, entries, message, opts) => writes.push([action, entries.map((e) => e.key), opts]);
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    clickRow(client, host, "unstaged:a.txt");
    clickRow(client, host, "unstaged:new.txt", { control: true });

    // The menu opens first; its command is what opens the confirmation.
    rightClickRow(client, host, "unstaged:a.txt");
    client.runMenuCommand("discard", host.cx);
    assert.equal(Boolean(client.discardRowsAsk), true);
    assert.equal(client.discardRowsAsk.loading, true);
    assert.equal(await host.settle(), true);
    assert.equal(client.discardRowsAsk.loading, false);
    // The digests the confirmation captured ride with the write.
    assert.equal(client.discardRowsAsk.expected["a.txt"], "digest-of-a.txt");
    assert.equal(client.discardRowsAsk.expected["new.txt"], "digest-of-new.txt");
    assert.deepEqual(backend.worktreeCalls, [["a.txt", "new.txt"]]);
    assert.notEqual(findById(client.render(host.cx), "gc-discard-rows-ask"), null);

    // Escape dismisses without writing; reopening and confirming writes with
    // the digests the confirmation captured.
    client.keyDown({ key: "escape", keystroke: "escape", modifiers: {} }, host.cx);
    assert.equal(client.discardRowsAsk, null);
    assert.deepEqual(writes, []);
    client.runMenuCommand("discard", host.cx);
    assert.equal(await host.settle(), true);
    client.confirmDiscardRows(host.cx);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0], "discard");
    assert.deepEqual(writes[0][1], ["unstaged:a.txt", "unstaged:new.txt"]);
    assert.equal(writes[0][2].expected["a.txt"], "digest-of-a.txt");
    assert.equal(writes[0][2].expected["new.txt"], "digest-of-new.txt");
  } finally {
    host.shutdown();
  }
});

test("the Delete key opens the row menu's discard confirmation on the selection", async () => {
  const files = [unstaged("a.txt"), unstaged("b.txt")];
  const { client, host } = newClient({ changeGroups: { unstaged: files, staged: [row("staged:c.txt", "c.txt")] } });
  const writes = [];
  client.performWrite = (_cx, action, entries, message, opts) => writes.push([action, entries.map((e) => e.key), opts]);
  const del = (modifiers = {}) => client.keyDown({ key: "delete", keystroke: "delete", modifiers }, host.cx);
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    clickRow(client, host, "unstaged:a.txt");
    clickRow(client, host, "unstaged:b.txt", { control: true });

    // A modified Delete does nothing.
    del({ control: true });
    assert.equal(client.discardRowsAsk, null);

    del();
    assert.deepEqual(client.discardRowsAsk.keys, ["unstaged:a.txt", "unstaged:b.txt"]);
    assert.equal(await host.settle(), true);
    assert.equal(client.discardRowsAsk.expected["b.txt"], "digest-of-b.txt");
    client.confirmDiscardRows(host.cx);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0], "discard");
    assert.deepEqual(writes[0][1], ["unstaged:a.txt", "unstaged:b.txt"]);
    assert.equal(writes[0][2].expected["a.txt"], "digest-of-a.txt");

    // A staged row in the selection disables Discard, as in the menu.
    clickRow(client, host, "staged:c.txt", { control: true });
    del();
    assert.equal(client.discardRowsAsk, null);
    assert.match(client.lastMessage, /unstaged files only/);
    assert.equal(writes.length, 1);
  } finally {
    host.shutdown();
  }
});

test("Backspace discards on macOS only, and stays Back in the narrow detail pane", async () => {
  const backspace = (client, host) => client.keyDown({ key: "backspace", keystroke: "backspace", modifiers: {} }, host.cx);
  for (const platform of ["windows", "macos"]) {
    const { client, host } = newClient({ bench: { platform }, changeGroups: { unstaged: [unstaged("a.txt")] } });
    try {
      assert.equal(await host.settle(), true);
      client.setView("changes", host.cx);
      assert.equal(await host.settle(), true);
      clickRow(client, host, "unstaged:a.txt");
      backspace(client, host);
      assert.equal(Boolean(client.discardRowsAsk), platform === "macos", platform);
      client.discardRowsAsk = null;
      // The narrow list pane discards on macOS too; the detail pane goes Back.
      client.narrow = true;
      client.pane = "list";
      backspace(client, host);
      assert.equal(Boolean(client.discardRowsAsk), platform === "macos", platform);
      client.discardRowsAsk = null;
      client.pane = "detail";
      backspace(client, host);
      assert.equal(client.discardRowsAsk, null);
      assert.equal(client.pane, "list");
    } finally {
      host.shutdown();
    }
  }
});

test("a line discard confirmed after the open diff moved reports it and writes nothing", async () => {
  const { client, host } = newClient({ changeGroups: { unstaged: [unstaged("a.txt"), unstaged("b.txt")] } });
  const applied = [];
  client.applyDiffLines = (...args) => applied.push(args);
  try {
    assert.equal(await host.settle(), true);
    client.discardAsk = { key: "unstaged:a.txt", path: "a.txt", lines: [1], patch: "patch" };
    client.changes = { ...client.changes, diff: { key: "unstaged:b.txt", text: "other" } };
    client.confirmDiscard(host.cx);
    assert.deepEqual(applied, []);
    assert.equal(client.discardAsk, null);
    assert.equal(client.lastMessage, "The diff changed; try again.");
    // The same diff still open goes through.
    client.discardAsk = { key: "unstaged:b.txt", path: "b.txt", lines: [1], patch: "patch" };
    client.confirmDiscard(host.cx);
    assert.equal(applied.length, 1);
  } finally {
    host.shutdown();
  }
});

test("Reveal on Windows opens at most five folders and says how many it left", async () => {
  const { host, bench } = newClient({ bench: { platform: "windows" } });
  const { revealPaths } = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "outside.js")).href);
  const opened = [];
  bench.exec = (command, args) => {
    if (command === "powershell.exe") opened.push(args.at(-1));
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  try {
    const paths = Array.from({ length: 7 }, (_, i) => `dir${i}/file.txt`);
    const message = await revealPaths("D:/fixture/repo", paths);
    assert.equal(opened.length, 5);
    assert.match(message, /Opened 5 folders; 2 more were not opened/);
    opened.length = 0;
    assert.equal(await revealPaths("D:/fixture/repo", paths.slice(0, 5)), null);
    assert.equal(opened.length, 5);
  } finally {
    host.shutdown();
  }
});

// ---- the search filter -----------------------------------------------------

test("the search filter narrows all three groups, matches folders and rename old paths, and keeps the selection", async () => {
  const groups = {
    unstaged: [
      unstaged("docs/readme.md"),
      unstaged("src/readme.md"),
      unstaged("src/util.js"),
      unstaged("renamed.txt", { rename: false, origPath: "docs/legacy.md" }),
    ],
    staged: [row("staged:src/staged.txt", "src/staged.txt", { group: "staged", side: "staged" })],
    conflicts: [row("conflict:conflicted.txt", "conflicted.txt", { group: "conflict", side: "unstaged", code: "U", conflict: "UU" })],
  };
  const { client, host } = newClient({ changeGroups: groups });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);

    const rowsOf = () => client.changeRows();
    // 3 headers + 7 unstaged rows (2 folders + 4 files) + 3 staged (header,
    // folder, file) + 2 conflicts (header, file).
    assert.equal(rowsOf().length, 12);

    // A substring matches a file's name and every folder in its path; groups
    // without a match hide; headers carry the match count.
    client.filesQuery = "readme";
    let rows = rowsOf();
    assert.deepEqual(rows.filter((r) => r.type === "file").map((r) => r.key),
      ["unstaged:docs/readme.md", "unstaged:src/readme.md"]);
    const header = rows.find((r) => r.type === "header" && r.group === "unstaged");
    assert.equal(header.count, 4);
    assert.equal(header.matchCount, 2);
    assert.equal(rows.some((r) => r.type === "header" && r.group === "staged"), false);
    // The folders on the path to a match stay, forced open.
    assert.deepEqual(rows.filter((r) => r.type === "folder").map((r) => r.path), ["docs", "src"]);

    // A rename matches by its old path.
    client.filesQuery = "legacy";
    rows = rowsOf();
    assert.deepEqual(rows.filter((r) => r.type === "file").map((r) => r.key), ["unstaged:renamed.txt"]);

    // A folder name alone matches every file under it, through either side.
    client.filesQuery = "docs";
    rows = rowsOf();
    assert.deepEqual(rows.filter((r) => r.type === "file").map((r) => r.key).sort(),
      ["unstaged:docs/readme.md", "unstaged:renamed.txt"]);

    // Collapsed folders open under a filter and close again when it clears.
    client.filesQuery = "";
    clickRow(client, host, "folder:unstaged:src");
    assert.equal(client.changeFoldersCollapsed.size, 1);
    client.filesQuery = "util";
    assert.deepEqual(rowsOf().filter((r) => r.type === "file").map((r) => r.key), ["unstaged:src/util.js"]);
    client.filesQuery = "";
    assert.deepEqual(rowsOf().filter((r) => r.type === "file").map((r) => r.key),
      ["unstaged:docs/readme.md", "unstaged:renamed.txt", "staged:src/staged.txt", "conflict:conflicted.txt"]);
    assert.equal(client.changeFoldersCollapsed.size, 1);

    // Rows the filter hides keep their selection, and the group's Select all
    // still acts on every entry in the group, not just the visible ones.
    clickRow(client, host, "folder:unstaged:src");
    clickRow(client, host, "unstaged:src/util.js");
    client.filesQuery = "readme";
    assert.deepEqual([...client.changes.selected], ["unstaged:src/util.js"]);
    assert.equal(client.changes.primary, "unstaged:src/util.js");
    clickRow(client, host, "group:unstaged");
    assert.equal(client.changes.selected.size, 4);
    client.filesQuery = "";

    // No match shows the query's empty state; a clean worktree keeps its own.
    client.filesQuery = "zzz-not-there";
    assert.equal(rowsOf().length, 0);
    assert.notEqual(findText(client.body(client.colors, "monospace", host.cx), "No files match"), null);
  } finally {
    host.shutdown();
  }
});

test("a refresh that adds a file while a filter is active shows it only if it matches", async () => {
  const { client, host, backend } = newClient({ changeGroups: { unstaged: [unstaged("a.txt")] } });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    client.filesQuery = "keep";
    assert.equal(client.changeRows().filter((r) => r.type === "file").length, 0);

    backend.changeGroups = { unstaged: [unstaged("keep.txt"), unstaged("drop.txt")] };
    await client.refreshChanges(host.cx, { refresh: true });
    assert.deepEqual(client.changeRows().filter((r) => r.type === "file").map((r) => r.key), ["unstaged:keep.txt"]);
    // The query survives the refresh while the worktree stays selected.
    assert.equal(client.filesQuery, "keep");
  } finally {
    host.shutdown();
  }
});

test("`/` focuses the search field and Escape in it clears the query first", async () => {
  const { client, host } = newClient({ changeGroups: { unstaged: [unstaged("a.txt"), unstaged("b.txt")] } });
  const focused = [];
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    client.searchField.focus = () => focused.push(true);

    client.keyDown({ key: "/", keystroke: "/", modifiers: {} }, host.cx);
    assert.deepEqual(focused, [true]);

    // Arrows in the field step through the filtered list.
    client.searchFocused = true;
    client.inputFocused = true;
    client.filesQuery = "b";
    client.keyDown({ key: "down", keystroke: "down", modifiers: {} }, host.cx);
    assert.equal(client.changes.primary, "unstaged:b.txt");

    // Escape clears the query before it gives the keyboard back.
    client.keyDown({ key: "escape", keystroke: "escape", modifiers: {} }, host.cx);
    assert.equal(client.filesQuery, "");
    assert.equal(client.changeRows().filter((r) => r.type === "file").length, 2);
  } finally {
    host.shutdown();
  }
});

test("a field keeps the keyboard when the field it came from blurs after it focused", async () => {
  const { client, host } = newClient({ changeGroups: { staged: [row("staged:a.txt", "a.txt", { group: "staged", side: "staged" })] } });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);
    const fire = (field, name) => { for (const fn of field._events[name] ?? []) fn({}, host.cx); };
    const ran = [];
    client.stageSelected = () => ran.push("stage");
    client.unstageSelected = () => ran.push("unstage");
    const press = (k) => client.keyDown({ key: k, keystroke: k, modifiers: {} }, host.cx);

    // GPUI tells the subject first, since it subscribed first.
    for (const from of [client.searchField, client.commitBody]) {
      fire(from, "focus");
      fire(client.commitSubject, "focus");
      fire(from, "blur");
      assert.equal(client.inputFocused, true);
      press("u"); press("s");
      assert.deepEqual(ran, [], "typing in the subject after " + (from === client.searchField ? "the search" : "the description"));
      fire(client.commitSubject, "blur");
      assert.equal(client.inputFocused, false);
    }
    press("u");
    assert.deepEqual(ran, ["unstage"]);
  } finally {
    host.shutdown();
  }
});

// ---- amend -----------------------------------------------------------------

test("Amend mode is one-shot, allows an empty index, and stays off in an unborn worktree", async () => {
  const { client, host, backend } = newClient({ changeGroups: { staged: [row("staged:a.txt", "a.txt", { group: "staged", side: "staged" })] } });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    assert.equal(await host.settle(), true);

    const openAmend = () => {
      findById(client.render(host.cx), "gcc-commit-arrow").attrs.on_click({}, host.cx);
      return findById(client.render(host.cx), "gcc-commit-amend");
    };
    openAmend().attrs.on_click({}, host.cx);
    assert.equal(client.commitMode, "amend");

    // The button says what it will rewrite.
    const commit = findById(client.render(host.cx), "gcc-commit");
    assert.deepEqual(commit._children, ["Amend commit"]);

    // A successful commit - plain or amend - resets the mode.
    client.commitSubject.set_value("amended message");
    client.commit(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.commitMode, "commit");
    assert.equal(client.commitSubject.value(), "");
    assert.deepEqual(findById(client.render(host.cx), "gcc-commit")._children, ["Commit 1 file"]);

    // While checked, an empty index is allowed: the write runs and resets.
    openAmend().attrs.on_click({}, host.cx);
    backend.changeGroups = {};
    await client.refreshChanges(host.cx, { refresh: true });
    client.commitSubject.set_value("message-only amend");
    client.commit(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.commitMode, "commit");

    // Unchecked, the empty index keeps its block.
    client.commitSubject.set_value("plain");
    client.commit(host.cx);
    assert.equal(client.commitError, "Stage files to commit.");

    // An unborn worktree has no HEAD to rewrite: the form says so instead of
    // offering an amend. A fresh HEAD spell makes the refresh re-apply.
    backend.unborn = true;
    backend.total++;
    backend.changeGroups = {};
    await client.refreshChanges(host.cx, { refresh: true });
    assert.equal(client.changes.unborn, true);
    assert.match(findText(openAmend(), "An unborn worktree"), /no commit to amend/);
    assert.equal(findById(client.render(host.cx), "gcc-commit-amend").attrs.on_click, undefined);
    client.setCommitMode("amend", host.cx);
    assert.equal(client.commitMode, "commit");
    client.commitSubject.set_value("plain in unborn");
    client.commit(host.cx);
    assert.equal(client.commitError, "Stage files to commit.");
  } finally {
    host.shutdown();
  }
});

// ---- stashes tab -----------------------------------------------------------

const STASH_A = OID(1).padStart(40, "0").replace(/0/g, "a");
const STASH_B = OID(2).padStart(40, "0").replace(/0/g, "b");

// A scripted git for the stash flows: two entries, one file each, an
// applicable stash, and a drop that reports the stack unchanged.
function scriptGit(bench, log) {
  const ok = (stdout = "", code = 0) => ({ code, stdout, stderr: "" });
  bench.exec = (command, args, options) => {
    const joined = args.join(" ");
    log.push(`${command} ${joined}`);
    if (joined.includes("stash list")) {
      return Promise.resolve(ok([
        `stash@{0}\x00${STASH_A}\x00170000000\x00On main: first`,
        `stash@{1}\x00${STASH_B}\x00170000100\x00On main: second`,
      ].join("\n")));
    }
    if (joined.includes("rev-list --parents")) {
      // The stash commit and three parents: HEAD, the index and the saved
      // untracked files, so the untracked branch is present.
      return Promise.resolve(ok(`${STASH_A} ${OID(9).replace(/0/g, "9")} ${OID(8).replace(/0/g, "8")} ${OID(7).replace(/0/g, "7")}`));
    }
    if (joined.includes("diff --numstat")) return Promise.resolve(ok("1\t0\ta.txt"));
    if (joined.includes("ls-tree")) return Promise.resolve(ok("100644 blob a 10\ta.txt\0"));
    if (joined.includes("diff-tree")) return Promise.resolve(ok("2\t0\tnew.txt"));
    if (joined.includes("--unified=3")) {
      return Promise.resolve(ok("@@ -1 +1 @@\n-a\n+b\n"));
    }
    if (joined.includes("stash apply")) return Promise.resolve(ok("On branch main\n", 0));
    if (joined.includes("stash drop")) return Promise.resolve(ok("Dropped stash@{0}"));
    if (joined.includes("rev-parse --verify")) return Promise.resolve(ok(STASH_A));
    // Apply looks for ignored files in the way of the stashed ones; none here.
    if (joined.includes("gitstave-file-paths")) return Promise.resolve(ok("./.:\na.txt\n//\n"));
    if (/diff --raw|ls-files/.test(joined)) return Promise.resolve(ok(joined.includes("--raw") ? ":100644 100644 a b M\0a.txt\0" : ""));
    return Promise.resolve(ok("", 1));
  };
}

test("the Stashes tab reads the stack, previews the selection, and applies into Changes", async () => {
  const { client, host, bench, backend } = newClient({ bench: { platform: "windows" } });
  const log = [];
  scriptGit(bench, log);
  try {
    assert.equal(await host.settle(), true);
    client.setView("stashes", host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.stashes.loaded, true);
    assert.equal(client.stashes.list.length, 2);
    assert.equal(client.stashes.list[0].selector, "stash@{0}");
    assert.equal(client.stashes.selected, STASH_A);
    assert.notEqual(findText(client.render(host.cx), "Stashes"), null);

    // The first stash's files arrive, its saved untracked file included.
    assert.equal(await host.settle({ quietMs: 200 }), true);
    assert.equal(client.stashes.files.length, 2);
    assert.equal(client.stashes.files.some((file) => file.untracked && file.path === "new.txt"), true);
    // The preview follows the first changed file.
    assert.equal(client.stashes.diff.path, "a.txt");
    assert.equal(client.stashes.diff.rows.length, 3);

    // Selecting the other stash re-reads its files.
    client.selectStash(STASH_B, host.cx);
    assert.equal(await host.settle({ quietMs: 200 }), true);
    assert.equal(client.stashes.selected, STASH_B);

    // Apply runs against the selected worktree and refreshes Changes.
    const before = backend.changesCalls;
    client.applySelectedStash(host.cx);
    // Apply is a write like any other: it raises `writing` and joins the
    // worktree's queue, so a commit clicked meanwhile waits behind it.
    assert.equal(client.writing, true);
    assert.equal(client.writeQueues.has(client.repo.root), true);
    assert.equal(await host.settle({ quietMs: 200 }), true);
    assert.equal(client.writing, false);
    assert.equal(client.pendingWrites, 0);
    assert.ok(log.some((line) => line.includes("stash apply") && line.includes(STASH_B)));
    assert.ok(backend.changesCalls > before);
    assert.match(client.lastMessage, /Applied the stash/);
    // Apply keeps the entry available.
    assert.equal(client.stashes.list.length, 2);
  } finally {
    host.shutdown();
  }
});

test("drop confirms against the reviewed stack and a stale rejection refreshes the list", async () => {
  const { client, host, bench } = newClient({});
  const log = [];
  scriptGit(bench, log);
  try {
    assert.equal(await host.settle(), true);
    client.setView("stashes", host.cx);
    assert.equal(await host.settle(), true);
    const reviewed = client.stashes.list[0];
    assert.equal(reviewed.oid, STASH_A);

    // The confirmation holds the reviewed entry.
    client.openDropStashAsk(reviewed, host.cx);
    assert.equal(client.dropAsk.oid, STASH_A);
    assert.notEqual(findById(client.render(host.cx), "gc-drop-ask"), null);
    client.cancelDropStash(host.cx);
    assert.equal(client.dropAsk, null);

    // Externally the stack moved: the drop re-reads, finds the reviewed
    // selector no longer names the same object, and rejects with a refresh.
    bench.exec = (command, args) => {
      const joined = args.join(" ");
      log.push(`${command} ${joined}`);
      if (joined.includes("stash list")) {
        // The reviewed entry moved to position 1.
        return Promise.resolve({ code: 0, stdout: [
          `stash@{0}\x00${STASH_B}\x00170000000\x00On main: moved`,
          `stash@{1}\x00${STASH_A}\x00170000100\x00On main: first`,
        ].join("\n"), stderr: "" });
      }
      return Promise.resolve({ code: 1, stdout: "", stderr: "" });
    };
    client.openDropStashAsk(reviewed, host.cx);
    client.confirmDropStash(host.cx);
    assert.equal(client.writing, true);
    assert.equal(await host.settle({ quietMs: 200 }), true);
    assert.equal(client.writing, false);
    assert.equal(client.stashActionBusy, null);
    assert.match(client.lastMessage, /stack changed/);
    // The refreshed list keeps the reviewed entry by its object id.
    assert.equal(client.stashes.list.length, 2);
    assert.equal(client.stashes.selected, STASH_A);
    assert.ok(!log.some((line) => line.includes("stash drop")));
  } finally {
    host.shutdown();
  }
});

// ---- the staged token and the cache ------------------------------------------

test("the persisted changes cache never holds the staged token, and a restored review has none", async () => {
  const TOKEN = "T".repeat(300) + "-staged-token";
  const { client, host } = newClient({ changeGroups: { unstaged: [unstaged("a.txt")] } });
  try {
    assert.equal(await host.settle(), true);
    client.changes.review = { version: 1, root: "D:/fixture/repo", gitDir: "D:/fixture/repo/.git", head: OID(1), staged: TOKEN, keys: ["unstaged:a.txt"] };
    const state = client.changesCacheState();
    assert.equal(state.review.staged, undefined);
    assert.equal(client.changes.review.staged, TOKEN, "the live review keeps its token");
    const cache = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "cache.js")).href);
    cache.putChanges("D:/fixture/repo", state);
    const stored = [...Array(localStorage.length).keys()].map((i) => localStorage.getItem(localStorage.key(i))).join("\n");
    assert.ok(!stored.includes(TOKEN), "no stored value contains the token");
    // a restored review has head and root but no token, so every guard comparison fails
    client.applyChangesCache(JSON.parse(JSON.stringify(cache.cachedChanges("D:/fixture/repo"))), "D:/fixture/repo");
    assert.equal(client.changes.review.staged, undefined);
    assert.equal(client.changes.review.head, OID(1));
  } finally {
    host.shutdown();
  }
});

test("the same rows with a different review token take the full apply path, not the unchanged shortcut", async () => {
  const { client, host, backend } = newClient({ changeGroups: { unstaged: [unstaged("a.txt")] }, review: { version: 1, head: OID(1), staged: "one", keys: [] } });
  try {
    assert.equal(await host.settle(), true);
    await client.refreshChanges(host.cx, { refresh: true });
    assert.equal(client.changes.review.staged, "one");
    const before = client.metrics.refreshes;
    // an unchanged read keeps the shortcut
    await client.refreshChanges(host.cx, { refresh: true, quiet: true });
    assert.equal(client.metrics.refreshes, before);
    backend.review = { version: 1, head: OID(1), staged: "two", keys: [] };
    await client.refreshChanges(host.cx, { refresh: true, quiet: true });
    assert.equal(client.metrics.refreshes, before + 1);
    assert.equal(client.changes.review.staged, "two");
  } finally {
    host.shutdown();
  }
});
