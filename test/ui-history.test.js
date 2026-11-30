// UI-layer regression tests for the History improvements: the resizable
// split drawer and full-pane file preview (phase 1), the row context menu
// and its eight actions with their dialogs and stale guards (phase 2), and
// the ordered two-commit comparison (phase 3).
//
// The real controller and views run under the stub host that enforces the
// layout rules, with the controllable history/changes backends. No Git is
// spawned; every write goes through the recorded fake.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;
const { reflowMessage } = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "history-view.js")).href);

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
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const bench = makeBench("D:/fixture/repo", { settings: { zoom: 1 }, ...(overrides.bench ?? {}) });
  const host = new Host(bench);
  const client = new Gitstave();
  client.init({ folder: bench.repo }, host.cx);
  return { client, host, bench, backend };
}

const bodyOf = (client, host) => client.body(client.colors, "mono", host.cx);

function findById(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function findByText(node, text) {
  if (node?._children?.includes(text)) return node;
  for (const child of node?._children ?? []) {
    const found = findByText(child, text);
    if (found) return found;
  }
  return null;
}

// The commit list's container: the element whose children include the
// history virtual list (it owns the mouse-down that records modifiers).
function listContainer(view, client) {
  const walk = (node) => {
    if ((node?._children ?? []).some((c) => c?.attrs?.id === client.ids.history)) return node;
    for (const child of node?._children ?? []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  return walk(view);
}

function clickRow(client, host, i, mods = {}) {
  const view = bodyOf(client, host);
  const container = listContainer(view, client);
  container.attrs["on_mouse_down:left"]({ click_count: 1, modifiers: mods }, host.cx);
  findById(view, client.ids.history).attrs.on_item_click(hash(i), host.cx);
}

function secondaryClick(client, host, key, event) {
  const view = bodyOf(client, host);
  findById(view, client.ids.history).attrs.on_item_secondary_click(key, event, host.cx);
  view.attrs["on_mouse_down:right"]({ local_position: { x: event.position.x - event.bounds.x, y: event.position.y } }, host.cx);
}

const menuEvent = (x, bx, y, by) => ({
  position: { x, y },
  bounds: { x: bx, y: by, width: 900, height: 26 },
});

const key = (client, host, name) =>
  client.keyDown({ key: name, keystroke: name, modifiers: {} }, host.cx);

// Renders once with the load-more row in view, under the host's layout rules.
function renderAtBoundary(client, host, bench) {
  const loaded = client.history.commits.length;
  bench.virtualRange = { start: Math.max(0, loaded - 30), end: loaded + 1 };
  bench.layout = true;
  try {
    client.render(host.cx);
  } finally {
    bench.layout = false;
  }
}

const measure = (client, host, width, height) =>
  bodyOf(client, host).attrs.on_size_change({ width, height }, host.cx);

// ---------------------------------------------------------------- phase 1

test("the History divider drags with clamps, ends on release, and re-clamps on resize", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    bench.virtualRange = { start: 0, end: 40 };
    // The app pane reports its own size first; the History body follows.
    client.render(host.cx).attrs.on_size_change({ width: 900, height: 700 }, host.cx);
    measure(client, host, 900, 700);
    assert.deepEqual(client.historyViewport, { width: 900, height: 700 });
    assert.equal(client.historyOnePane(), false);

    clickRow(client, host, 5);
    assert.equal(client.history.selected, hash(5));

    // The split layout: a visible divider, and the drawer at the old fixed
    // calculation's height as the first preference (44% of the pane, clamped).
    const view = bodyOf(client, host);
    const divider = findById(view, "gch-divider");
    assert.ok(divider, "the divider is in the layout");
    assert.equal(divider.attrs.cursorRowResize, undefined); // cursor_row_resize went through the proxy
    assert.equal(client.historyDetailPx(), 308);
    const drawer = view._children.at(-1);
    assert.equal(drawer.attrs.h, 308);

    const press = () => findById(bodyOf(client, host), "gch-divider").attrs["on_mouse_down:left"]({ click_count: 1 }, host.cx);
    const move = (y, pressed = "left") =>
      bodyOf(client, host).attrs.on_window_mouse_move({ local_position: { y }, pressed_button: pressed }, host.cx);

    // One press owns the whole gesture; both limits clamp.
    press();
    move(600);
    assert.equal(client.historyDetailPref, 150, "the drawer never drops below its minimum");
    move(20);
    assert.equal(client.historyDetailPref, 560, "three commit rows stay visible below the headers");
    // A drag that leaves the pane still tracks through the window observer.
    move(-80);
    assert.equal(client.historyDetailPref, 560);
    // The first move without the button ends the drag (its own repaint is
    // the last), and later moves change nothing.
    move(100, "none");
    assert.equal(client.historyDrag, false);
    const before = bench.notifies;
    move(100);
    assert.equal(bench.notifies, before, "a finished drag ignores later moves");

    // A resize re-clamps the preference against the new room, and the room
    // coming back restores the split the person chose.
    measure(client, host, 900, 400);
    assert.equal(client.historyDetailPx(), 400 - 56 - 6 - 78, "the drawer shrank to fit");
    assert.equal(client.historyDetailPref, 560, "the preference itself survives");
    measure(client, host, 900, 700);
    assert.equal(client.historyDetailPx(), 560, "the chosen split returns with the room");
    assert.equal(client.historyOnePane(), false);

    // A double-click returns the split to its default preference.
    findById(bodyOf(client, host), "gch-divider").attrs["on_mouse_down:left"]({ click_count: 2 }, host.cx);
    assert.equal(client.historyDetailPref, null);
    assert.equal(client.historyDetailPx(), 308);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a pane too short for both minimums falls back to one pane with no divider", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    measure(client, host, 900, 200);
    assert.equal(client.historyOnePane(), true, "200px cannot hold headers plus three rows plus a drawer");
    assert.equal(findById(bodyOf(client, host), "gch-divider"), null);

    clickRow(client, host, 5);
    assert.equal(client.pane, "detail");
    const detail = bodyOf(client, host);
    assert.equal(findById(detail, "gch-detail-back") != null, true);
    assert.equal(findByText(detail, "History") != null, true);
    assert.equal(detail.attrs.h, undefined, "the drawer fills the pane");
    assert.equal(findById(detail, "gch-divider"), null);

    // Back returns to the graph with the selection kept.
    key(client, host, "backspace");
    assert.equal(client.pane, "list");
    assert.equal(client.history.selected, hash(5));
    assert.equal(findById(bodyOf(client, host), client.ids.history) != null, true);

    // The same fallback applies to narrow panes even with height to spare.
    client.narrow = true;
    assert.equal(client.historyOnePane(), true);
    assert.equal(findById(bodyOf(client, host), "gch-divider"), null);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("opening a file expands its diff over the whole content area and Back restores the view", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.detailsResult = {
      sha: hash(5), short: hash(5).slice(0, 8), subject: "fixture commit", parents: [],
      author: "Fixture", email: "f@e.com", time: 1, parent: null,
      files: [{ path: "a.txt", status: "M", add: 1, del: 1 }],
      stats: { files: 1, add: 1, del: 1 },
    };
    backend.diffDelay = 120;
    backend.diffResult = {
      path: "a.txt", add: 1, del: 1, note: null, binary: false, oversized: false,
      rows: [{ kind: "@", text: "@@ -1 +1 @@" }, { kind: "+", number: 1, text: "new line" }],
    };
    clickRow(client, host, 5);
    assert.equal(await host.settle(), true);

    // The file list rides in the drawer; clicking a file takes the whole
    // content area, including while the diff loads.
    const drawer = () => bodyOf(client, host)._children.at(-1);
    const filesList = () => findById(drawer(), client.ids.commitFiles);
    filesList().attrs.on_item_click("a.txt", host.cx);
    const prefBefore = client.historyDetailPref;
    const loading = bodyOf(client, host);
    assert.equal(findById(loading, "gch-diff-back") != null, true);
    assert.equal(findByText(loading, "Files") != null, true);
    assert.equal(findById(loading, client.ids.history), null, "the graph is replaced by the preview");
    assert.equal(findById(loading, "gch-all"), null, "the history toolbar is gone too");
    assert.equal(findByText(loading, "Reading diff…") != null, true, "the loading state is drawn full-pane");
    // The tabs stay in the app header, above the replaced content.
    assert.equal(findById(client.render(host.cx), "gc-tab-history") != null, true);
    assert.equal(findById(client.render(host.cx), "gc-tab-changes") != null, true);

    assert.equal(await host.settle(), true);
    const full = bodyOf(client, host);
    assert.equal(findById(full, client.ids.commitDiff) != null, true, "the virtualized diff is drawn");
    assert.equal(client.history.diff.rows.length, 2);

    // Files back: the split returns with its height, and neither the graph
    // nor the file list lost its place (no scroll reset was issued).
    const graphCalls = client.historyScroll.calls.length;
    const fileCalls = client.commitFilesScroll.calls.length;
    findById(bodyOf(client, host), "gch-diff-back").attrs.on_click({}, host.cx);
    const restored = bodyOf(client, host);
    assert.equal(client.history.diff, null);
    assert.equal(findById(restored, client.ids.history) != null, true);
    assert.equal(findById(restored, "gch-divider") != null, true);
    assert.equal(client.historyDetailPref, prefBefore);
    assert.equal(client.historyScroll.calls.length, graphCalls);
    assert.equal(client.commitFilesScroll.calls.length, fileCalls);

    // Escape closes the preview the same way.
    filesList().attrs.on_item_click("a.txt", host.cx);
    await host.settle();
    key(client, host, "escape");
    assert.equal(client.history.diff, null);
    assert.equal(findById(bodyOf(client, host), "gch-divider") != null, true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the commit drawer is a header with the name, hash, author line and totals, then the file list", async () => {
  const { client, host, bench, backend } = newClient();
  const texts = (node, out = []) => {
    if (typeof node === "string") out.push(node);
    for (const child of node?._children ?? []) texts(child, out);
    return out;
  };
  try {
    assert.equal(await host.settle(), true);
    measure(client, host, 900, 700);
    const details = {
      sha: hash(5), short: hash(5).slice(0, 8), subject: "fixture commit", message: "fixture commit\n",
      parents: [{ sha: hash(6), short: hash(6).slice(0, 8), subject: "older", compared: true }],
      author: "Fixture", email: "f@e.com", time: 1, parent: hash(6),
      committer: "Someone Else", committerEmail: "s@e.com", commitTime: 1,
      files: [{ path: "a.txt", status: "M", add: 2, del: 1 }],
      stats: { files: 1, add: 2, del: 1 },
    };
    backend.detailsResult = details;
    clickRow(client, host, 5);
    const drawer = () => bodyOf(client, host)._children.at(-1);
    const row = client.history.commits[client.historyIndex()];

    // The header and author line come from the row, before details arrive.
    client.history.details = null;
    assert.deepEqual(texts(findById(drawer(), "gch-detail-title")).slice(0, 2), [row.subject, hash(5)]);
    assert.ok(findByText(drawer(), "Reading commit…"));
    assert.equal(await host.settle(), true);

    const view = drawer(), all = texts(view);
    assert.equal(all.filter((text) => text.includes(row.subject)).length, 1, "the name is drawn once");
    assert.equal(all.filter((text) => text.includes(hash(5))).length, 1, "the full hash is drawn once");
    for (const label of ["Parents", "Commit", "Author", "Date", "Committer"]) {
      assert.equal(findByText(view, label), null, `no ${label} label`);
    }
    // The author line and totals belong to the header, above its border.
    const meta = texts(findById(findById(view, "gch-detail-header"), "gch-detail-meta"));
    assert.equal(meta[0], row.author ?? "Fixture");
    assert.deepEqual(meta.slice(-3), ["1 file", "+2", "−1"]);
    assert.ok(findById(view, client.ids.commitFiles));
    assert.equal(findById(view, `gch-detail-message-${hash(5)}`), null, "a bare subject takes no body height");

    // Nothing above the files may fill its maximum height, as the host's
    // overflow_y_scrollbar areas do: a long message is a capped plain scroll.
    client.history.details = { ...details, message: `fixture commit\n\n${"line\n".repeat(50)}` };
    const long = drawer();
    const id = `gch-detail-message-${hash(5)}`;
    assert.equal(findById(findById(long, "gch-detail-header"), id), null, "the message is below the header's border");
    const message = findById(long, id);
    const order = long._children.at(-1)._children;
    assert.equal(order[0], message, "the message is drawn above the file list");
    assert.ok(findById(order[1], client.ids.commitFiles));
    assert.ok(message.calls.includes("w_full"));
    assert.ok(message.calls.includes("overflow_y_scroll"));
    // The cap is half the space under the header, at every drawer height.
    const cap = () => findById(bodyOf(client, host), id).attrs.max_h;
    const half = (height) => Math.floor((height - 46 - 24 - 2) / 2);
    assert.equal(message.attrs.max_h, half(client.historyDetailPx()));
    client.historyDetailPref = 560;
    assert.equal(cap(), half(560), "a taller drawer shows more of the message");
    client.historyDetailPref = 150;
    assert.equal(cap(), half(150), "the smallest drawer still leaves half to the files");
    client.narrow = true;
    client.pane = "detail";
    assert.equal(cap(), half(700), "the one-pane drawer shares the whole area");
    const scrollbars = (node) => (node?.calls?.includes("overflow_y_scrollbar") ? 1 : 0)
      + (node?._children ?? []).reduce((sum, child) => sum + scrollbars(child), 0);
    assert.equal(scrollbars(long), 0);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a hard-wrapped commit body is joined into paragraphs and its meant breaks stay", () => {
  const wrapped = "The info block was a scroll area that always fills its maximum height,";
  const cases = [
    [`${wrapped}\nso only two files fit.\n\nNext.`, [`${wrapped} so only two files fit.`, "", "Next."]],
    ["Fix one thing\nFix another", ["Fix one thing", "Fix another"]],
    [`- ${wrapped}\n  so only two fit.\n- second`, [`- ${wrapped} so only two fit.`, "- second"]],
    [`${wrapped}\n- item`, [wrapped, "- item"]],
    [`${wrapped}\nCo-authored-by: A <a@e.com>`, [wrapped, "Co-authored-by: A <a@e.com>"]],
    [`${wrapped}\n    code here`, [wrapped, "    code here"]],
    [`\`\`\`\n${wrapped}\nsame\n\`\`\`\nafter`, ["```", wrapped, "same", "```", "after"]],
    [`> ${wrapped}\n> quoted`, [`> ${wrapped}`, "> quoted"]],
  ];
  for (const [text, lines] of cases) assert.deepEqual(reflowMessage(text), lines);
});

// ---------------------------------------------------------------- phase 2

test("a right-click opens the row menu at the pointer, skips the pagination row, and preserves selection", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.render(host.cx).attrs.on_size_change({ width: 900, height: 700 }, host.cx);
    measure(client, host, 900, 900);
    clickRow(client, host, 3);
    assert.equal(client.history.selected, hash(3));

    // The pagination row reports its own key and gets no menu.
    secondaryClick(client, host, "__more", menuEvent(300, 200, 40, 20));
    assert.equal(client.rowMenu, null);

    // A commit row opens the menu at the pointer's own place, carrying the
    // full commit id and the state the actions will recheck.
    secondaryClick(client, host, hash(7), menuEvent(500, 300, 280, 254));
    const menu = client.rowMenu;
    assert.equal(menu.hash, hash(7));
    assert.equal(menu.head, hash(999));
    assert.equal(menu.branch, "main");
    assert.equal(menu.rebaseCheck, true, "the ancestry read is in flight");
    assert.deepEqual(menu.anchor, { left: 200, top: 280 });
    assert.equal(client.history.selected, hash(3), "the selection is preserved");

    const withMenu = bodyOf(client, host);
    assert.ok(findById(withMenu, "gch-menu"));
    assert.match(findById(withMenu, "gch-menu-items").attrs.background, /^#[0-9a-f]{6}$/i);
    assert.equal(findById(withMenu, "gch-menu-branch") != null, true);
    assert.equal(findById(withMenu, "gch-menu-merge"), null, "no branch or remote points at the row");
    // While the ancestry read is in flight the rebase item is inert.
    assert.equal(findById(withMenu, "gch-menu-rebase").attrs.on_click, undefined);

    assert.equal(await host.settle(), true);
    assert.equal(client.rowMenu.canRebase, true);
    assert.notEqual(findById(bodyOf(client, host), "gch-menu-rebase").attrs.on_click, undefined);

    // Escape dismisses without touching anything.
    key(client, host, "escape");
    assert.equal(client.rowMenu, null);
    assert.equal(client.history.selected, hash(3));

    // Click-away dismisses too.
    secondaryClick(client, host, hash(8), menuEvent(100, 100, 300, 280));
    assert.equal(client.rowMenu?.hash, hash(8));
    findById(bodyOf(client, host), "gch-menu").attrs.on_mouse_down_out({}, host.cx);
    assert.equal(client.rowMenu, null);

    // The menu flips above a row near the list's bottom, and clamps inside it.
    secondaryClick(client, host, hash(90), menuEvent(400, 0, 900, 874));
    assert.equal(client.rowMenu.anchor.top, 656, "clamped against the list's height");
    key(client, host, "escape");
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the menu shows Merge only for another branch's tip, never the current one", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const withRefs = (refs, head = hash(999)) => {
      client.history.commits[7].refs = refs;
      client.repo.head = head;
      secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
      const menu = bodyOf(client, host);
      const item = findById(menu, "gch-menu-merge");
      const result = { item, label: item?._children.at(-1) };
      key(client, host, "escape");
      return result;
    };

    assert.equal(withRefs([{ name: "v1", kind: "tag" }]).item, null, "a tag-only row hides it");
    assert.equal(withRefs([]).item, null, "an unlabelled row hides it");
    const branch = withRefs([{ name: "feature", kind: "branch" }]);
    assert.equal(branch.item != null, true);
    assert.equal(branch.label._children.includes("Merge into main…"), true);
    // The current tip hides it even with other refs on the row.
    assert.equal(withRefs([{ name: "feature", kind: "branch" }, { name: "main", kind: "branch", head: true }], hash(7)).item, null);
    // A remote-tracking ref counts as a source.
    assert.equal(withRefs([{ name: "origin/feature", kind: "remote" }]).item != null, true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("New branch, New tag and Checkout run through the dialog with the captured state", async () => {
  const { client, host, bench, backend } = newClient();
  const writes = () => backend.actionWrites ?? [];
  try {
    assert.equal(await host.settle(), true);
    const open = async (i) => {
      secondaryClick(client, host, hash(i), menuEvent(100, 0, 200, 174));
      await host.settle();
    };
    const ok = () => findById(client.render(host.cx), "gch-ask-ok").attrs.on_click({}, host.cx);
    const cancel = () => findById(client.render(host.cx), "gch-ask-cancel").attrs.on_click({}, host.cx);

    // New branch: the name prompt validates and surfaces the write's plan.
    await open(7);
    findById(bodyOf(client, host), "gch-menu-branch").attrs.on_click({}, host.cx);
    ok();
    assert.match(client.rowAsk.error, /Enter a name/);
    assert.deepEqual(writes(), []);
    client.rowInput.set("topic");
    ok();
    assert.equal(await host.settle(), true);
    assert.equal(client.rowAsk, null);
    assert.equal(writes().length, 1);
    assert.deepEqual(writes()[0], {
      action: "branch",
      plan: { sha: hash(7), head: hash(999), branch: "main", name: "topic" },
    });
    assert.match(client.lastMessage, /topic/);

    // New tag: the same flow with Git left to report duplicates.
    await open(8);
    findById(bodyOf(client, host), "gch-menu-tag").attrs.on_click({}, host.cx);
    client.rowInput.set("v1");
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes()[1], { action: "tag", plan: { sha: hash(8), head: hash(999), branch: "main", name: "v1" } });

    // A moved HEAD is refused before any write, with the dialog saying why.
    await open(9);
    findById(bodyOf(client, host), "gch-menu-checkout").attrs.on_click({}, host.cx);
    client.repo.head = hash(1);
    ok();
    assert.match(client.rowAsk.error, /HEAD moved/);
    assert.equal(writes().length, 2);
    cancel();
    client.repo.head = hash(999);

    const readsBeforeCheckout = backend.snapshotCalls;
    // Checkout runs with the same plan shape when the state still matches.
    await open(9);
    findById(bodyOf(client, host), "gch-menu-checkout").attrs.on_click({}, host.cx);
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes()[2], { action: "checkout", plan: { sha: hash(9), head: hash(999), branch: "main" } });
    assert.match(client.lastMessage, /detached/);

    assert.ok(backend.snapshotCalls > readsBeforeCheckout);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("Merge picks a source ref, Reset asks twice for Hard, and a merge commit asks its mainline", async () => {
  const { client, host, bench, backend } = newClient();
  const writes = () => backend.actionWrites ?? [];
  try {
    assert.equal(await host.settle(), true);
    const open = async (i) => {
      secondaryClick(client, host, hash(i), menuEvent(100, 0, 200, 174));
      await host.settle();
    };
    const root = () => client.render(host.cx);
    const ok = () => findById(root(), "gch-ask-ok").attrs.on_click({}, host.cx);

    // Several refs at the row: the dialog lists them and the pick rides the
    // plan as the merge's source, with the row as where it pointed.
    client.history.commits[7].refs = [{ name: "feature", kind: "branch" }, { name: "origin/feature", kind: "remote" }];
    await open(7);
    findById(bodyOf(client, host), "gch-menu-merge").attrs.on_click({}, host.cx);
    assert.equal(findById(root(), "gch-ask-source-0").attrs.background, client.colors.selected, "the first source is pre-picked");
    findById(root(), "gch-ask-source-1").attrs.on_click({}, host.cx);
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1), {
      action: "merge",
      plan: { sha: hash(7), head: hash(999), branch: "main", ref: "refs/remotes/origin/feature" },
    });
    assert.match(client.lastMessage, /origin\/feature/);

    // Reset: mixed is the default; Hard needs its own explicit confirmation.
    await open(8);
    findById(bodyOf(client, host), "gch-menu-reset").attrs.on_click({}, host.cx);
    assert.equal(client.rowAsk.mode, "mixed");
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1).plan, { sha: hash(8), head: hash(999), branch: "main", mode: "mixed" });

    await open(8);
    findById(bodyOf(client, host), "gch-menu-reset").attrs.on_click({}, host.cx);
    findById(root(), "gch-ask-hard").attrs.on_click({}, host.cx);
    assert.equal(ok_buttonLabel(root()), "Reset (hard)…");
    ok();
    assert.equal(findById(root(), "gch-ask-hard-warning") != null, true, "the hard step warns");
    assert.equal(ok_buttonLabel(root()), "Confirm hard reset");
    assert.equal(writes().length, 2, "nothing ran before the explicit confirmation");
    ok();
    assert.equal(await host.settle(), true);
    assert.equal(writes().at(-1).plan.mode, "hard");

    // A plain cherry-pick confirms directly; a merge asks for the mainline
    // parent before the write may run.
    backend.detailsResult = {
      sha: hash(9), short: "00000009", subject: "fixture commit", parent: null,
      parents: [{ sha: hash(8), short: "00000008", subject: "commit 8" }, { sha: hash(5), short: "00000005", subject: "commit 5" }],
      files: [], stats: { files: 0, add: 0, del: 0 },
    };
    await open(6);
    findById(bodyOf(client, host), "gch-menu-cherry").attrs.on_click({}, host.cx);
    assert.equal(findById(root(), "gch-ask-p1"), null, "no picker for a non-merge");
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1).plan, { sha: hash(6), head: hash(999), branch: "main" });

    client.history.commits[9].parents = [hash(8), hash(5)];
    await open(9);
    findById(bodyOf(client, host), "gch-menu-cherry").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.rowAsk.merge, true);
    // Without a mainline the action button stays inert rather than guessing.
    ok();
    assert.equal(writes().length, 4, "nothing runs without a mainline choice");
    findById(root(), "gch-ask-p2").attrs.on_click({}, host.cx);
    assert.equal(client.rowAsk.mainline, 2);
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1).plan, { sha: hash(9), head: hash(999), branch: "main", mainline: 2 });

    // Revert of the same merge asks the same way.
    await open(9);
    findById(bodyOf(client, host), "gch-menu-revert").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    findById(root(), "gch-ask-p1").attrs.on_click({}, host.cx);
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1).plan, { sha: hash(9), head: hash(999), branch: "main", mainline: 1 });
    assert.equal(writes().at(-1).action, "revert");
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

function ok_buttonLabel(root) {
  const button = findById(root, "gch-ask-ok");
  return button._children.find((child) => typeof child === "string");
}

test("a conflicted action keeps the dialog open pointing at the operation state", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.actionResult = { ok: false, code: "conflict", message: "error: could not apply 00000007...Leave the file conflicted" };
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    await host.settle();
    findById(bodyOf(client, host), "gch-menu-cherry").attrs.on_click({}, host.cx);
    const root = () => client.render(host.cx);
    findById(root(), "gch-ask-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.rowAsk?.conflicted, true);
    assert.match(client.rowAsk.error, /could not apply/);
    assert.match(client.rowAsk.error, /Changes tab/);
    // The dialog stays, with Close as the only way out — the action button is
    // closed until the operation is resolved in the worktree.
    assert.equal(findById(root(), "gch-ask-cancel")._children.includes("Close"), true);
    assert.equal(findById(root(), "gch-ask-ok"), null);
    findById(root(), "gch-ask-cancel").attrs.on_click({}, host.cx);
    assert.equal(client.rowAsk, null);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("Interactive rebase previews the replayed commits and hands off to a terminal", async () => {
  const { client, host, backend, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.rebaseReplay = [
      { hash: hash(8), short: "00000008", subject: "commit 8", merge: false },
      { hash: hash(9), short: "00000009", subject: "commit 9", merge: true },
    ];
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    assert.equal(await host.settle(), true);
    assert.equal(client.rowMenu.canRebase, true, "the row is an ancestor of the tip");

    findById(bodyOf(client, host), "gch-menu-rebase").attrs.on_click({}, host.cx);
    assert.equal(client.rowAsk.kind, "rebase");
    assert.equal(client.rowAsk.replayLoading, true);
    assert.equal(await host.settle(), true);
    const root = () => client.render(host.cx);
    assert.deepEqual(backend.rebaseCalls, [{ base: hash(7), tip: hash(999) }]);
    assert.equal(findByText(root(), "commit 9") != null, true, "the replay list is drawn");
    assert.equal(findByText(root(), "merge") != null, true, "merge topology is shown");
    const okDisabled = () => findById(root(), "gch-ask-ok").attrs.on_click;

    // The handoff: a terminal tab rooted at the worktree, running Git's own
    // editor with the topology preserved.
    okDisabled()({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(bench.runs, [[
      "terminal.open",
      { place: "tab", folder: bench.repo, argv: ["git", "rebase", "-i", "--rebase-merges", hash(7)] },
    ]]);
    assert.equal(client.rowAsk, null);
    assert.match(client.lastMessage, /terminal/);

    // A HEAD that moved since the menu opened is refused before the launch.
    backend.rebaseReplay = [{ hash: hash(8), short: "00000008", subject: "commit 8", merge: false }];
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    await host.settle();
    findById(bodyOf(client, host), "gch-menu-rebase").attrs.on_click({}, host.cx);
    await host.settle();
    client.repo.head = hash(1);
    findById(root(), "gch-ask-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.match(client.rowAsk.error, /HEAD moved/);
    assert.equal(bench.runs.length, 1, "no second terminal was launched");
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

// ---------------------------------------------------------------- phase 3

test("Ctrl+click builds, removes and replaces the ordered pair; a normal click returns to one", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const pair = () => client.history.pair;

    // No selection yet: the first pick is From and nothing loads yet.
    clickRow(client, host, 3, { control: true });
    assert.deepEqual(pair(), { from: hash(3), to: null });
    assert.equal(client.history.selected, hash(3));
    assert.equal(backend.compareCalls, undefined);

    // The second pick completes the pair and opens the comparison.
    clickRow(client, host, 9, { control: true });
    assert.deepEqual(pair(), { from: hash(3), to: hash(9) });
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.compareCalls, [{ from: hash(3), to: hash(9) }]);
    assert.equal(findById(bodyOf(client, host), "gch-compare-single") != null, true);

    // A third row replaces the second selection.
    clickRow(client, host, 11, { control: true });
    assert.deepEqual(pair(), { from: hash(3), to: hash(11) });
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.compareCalls.at(-1), { from: hash(3), to: hash(11) });

    // Ctrl+click the From: the To becomes the single first selection.
    clickRow(client, host, 3, { control: true });
    assert.deepEqual(pair(), { from: hash(11), to: null });
    assert.equal(client.history.selected, hash(11));
    assert.equal(client.history.compare, null);
    assert.equal(findById(bodyOf(client, host), "gch-detail-close") != null, true, "the drawer is a commit's again");

    // Ctrl+click the only pick of a partial pair cancels the comparison.
    clickRow(client, host, 11, { control: true });
    assert.equal(pair(), null);
    assert.equal(client.history.selected, null);

    // Rebuild, then remove the To.
    clickRow(client, host, 4, { control: true });
    clickRow(client, host, 6, { control: true });
    assert.deepEqual(pair(), { from: hash(4), to: hash(6) });
    clickRow(client, host, 6, { control: true });
    assert.deepEqual(pair(), { from: hash(4), to: null });

    // Ctrl+click the selected row with no pair removes the selection.
    clickRow(client, host, 4, { control: true });
    assert.equal(pair(), null);
    assert.equal(client.history.selected, null);

    // A normal click goes back to a single selection with its drawer.
    clickRow(client, host, 20);
    assert.equal(pair(), null);
    assert.equal(client.history.selected, hash(20));
    assert.equal(findById(bodyOf(client, host), "gch-detail-close") != null, true);

    // Escape from a complete pair steps back to the single To, whose
    // parent-based drawer returns with the merge-parent picker.
    clickRow(client, host, 30);
    clickRow(client, host, 31, { control: true });
    assert.deepEqual(pair(), { from: hash(30), to: hash(31) });
    key(client, host, "escape");
    assert.equal(pair(), null);
    assert.equal(client.history.selected, hash(31));
    assert.equal(await host.settle(), true);
    const drawer = bodyOf(client, host)._children.at(-1);
    assert.equal(findById(drawer, "gch-detail-close") != null, true);
    assert.equal(findById(drawer, "gch-compare-single"), null);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the comparison's files open in the full-pane preview, and stale reads cannot land", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.compareDiffDelay = 200;
    backend.compareDiffResult = {
      path: "", add: 1, del: 0, note: null, binary: false, oversized: false,
      rows: [{ kind: "@", text: "@@ -1 +1 @@" }, { kind: "+", number: 1, text: "changed between" }],
    };

    clickRow(client, host, 3);
    clickRow(client, host, 9, { control: true });
    assert.equal(await host.settle(), true);
    const file = client.history.compare.files[0].path;
    assert.match(file, /0009/, "the loaded comparison belongs to the completed pair");

    // The file opens in the phase-1 preview, keyed by the ordered pair.
    findById(bodyOf(client, host), client.ids.compareFiles).attrs.on_item_click(file, host.cx);
    assert.equal(client.history.diffKey, `${hash(3)}|${hash(9)}|${file}`);
    assert.equal(findById(bodyOf(client, host), "gch-diff-back") != null, true);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.compareDiffCalls, [{ from: hash(3), to: hash(9), path: file }]);
    assert.equal(client.history.diff.rows.length, 2);

    // Files back returns to the comparison drawer, file list still in place.
    findById(bodyOf(client, host), "gch-diff-back").attrs.on_click({}, host.cx);
    assert.equal(client.history.diff, null);
    assert.equal(findById(bodyOf(client, host), "gch-compare-single") != null, true);
    assert.equal(client.compareFilesScroll.calls.length, 0, "the file list kept its place");

    // A slow read for an abandoned pair cannot replace the newer one: the
    // read is dropped by its ordered-pair key before it lands.
    backend.compareDelay = 160;
    clickRow(client, host, 4, { control: true }); // replaces the second pick
    await sleep(30);
    assert.deepEqual(client.history.pair, { from: hash(3), to: hash(4) });
    assert.equal(await host.settle({ quietMs: 300 }), true);
    assert.match(client.history.compare.files[0].path, /0004/, "only the newest pair's result is shown");
    assert.equal(backend.compareCalls.length, 2);

    // The same guard holds for a file read whose pair changed under it:
    // the diff is closed and the second pick replaced while the read flies.
    backend.compareDiffDelay = 200;
    const file4 = client.history.compare.files[0].path;
    findById(bodyOf(client, host), client.ids.compareFiles).attrs.on_item_click(file4, host.cx);
    await sleep(30);
    key(client, host, "escape"); // close the preview
    clickRow(client, host, 6, { control: true }); // replace the second pick again
    assert.equal(await host.settle({ quietMs: 300 }), true);
    assert.equal(client.history.diff, null, "the abandoned read never landed");
    assert.match(client.history.compare.files[0].path, /0006/);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the pair survives pagination and same-scope refreshes, and clears on a scope change", async () => {
  const { client, host, backend, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    clickRow(client, host, 3);
    clickRow(client, host, 9, { control: true });
    assert.equal(await host.settle(), true);
    const compare = client.history.compare;

    // Pagination: the pair is tracked by full commit id, and the loaded
    // comparison stays exactly where it was.
    renderAtBoundary(client, host, bench);
    client.pumpMore(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, HEADERS * 2);
    assert.deepEqual(client.history.pair, { from: hash(3), to: hash(9) });
    assert.equal(client.history.compare, compare);

    // A refresh whose signature changed (a ref moved) keeps the pair too:
    // both commits remain valid.
    backend.signatureVersion++;
    bench.watches.at(-1).emit([bench.repo]);
    assert.equal(await host.settle(), true);
    assert.deepEqual(client.history.pair, { from: hash(3), to: hash(9) });
    assert.equal(client.history.compare, compare);

    // A scope switch starts a different snapshot: the pair clears.
    client.setScope("current", host.cx);
    assert.equal(client.history.pair, null);
    assert.equal(client.history.compare, null);
    assert.equal(client.history.selected, null);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("one-pane layouts keep the graph visible for the first pick and retain it across Back", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.narrow = true;

    // Ctrl+click with no selection keeps the graph on screen.
    clickRow(client, host, 3, { control: true });
    assert.equal(client.pane, "list");
    assert.deepEqual(client.history.pair, { from: hash(3), to: null });
    assert.equal(findById(bodyOf(client, host), client.ids.history) != null, true);

    // Back from a commit's detail retains the first selection.
    clickRow(client, host, 5);
    assert.equal(client.pane, "detail");
    key(client, host, "backspace");
    assert.equal(client.pane, "list");
    assert.equal(client.history.selected, hash(5));

    // Completing the pair switches to the comparison; its Back returns to
    // the list with the pair intact.
    clickRow(client, host, 6, { control: true });
    assert.deepEqual(client.history.pair, { from: hash(5), to: hash(6) });
    assert.equal(client.pane, "detail");
    assert.equal(await host.settle(), true);
    const full = bodyOf(client, host);
    assert.equal(findById(full, "gch-compare-back") != null, true);
    assert.equal(findByText(full, "History") != null, true);
    assert.equal(findById(full, "gch-compare-single") != null, true);
    key(client, host, "backspace");
    assert.equal(client.pane, "list");
    assert.deepEqual(client.history.pair, { from: hash(5), to: hash(6) }, "Back retains the pair");

    // Escape from the comparison steps back to the single To.
    key(client, host, "enter");
    assert.equal(client.pane, "detail");
    key(client, host, "escape");
    assert.equal(client.pane, "detail");
    assert.equal(client.history.pair, null);
    assert.equal(client.history.selected, hash(6));
    assert.equal(findById(bodyOf(client, host), "gch-detail-back") != null, true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("zoomed divider releases anywhere and the area keeps measuring while details fill it", async () => {
  const { client, host } = newClient({ bench: { settings: { zoom: 1.5 } } });
  try {
    await host.settle();
    measure(client, host, 1350, 1050);
    clickRow(client, host, 3);
    const view = bodyOf(client, host);
    findById(view, "gch-divider").attrs["on_mouse_down:left"]({ click_count: 1 }, host.cx);
    view.attrs.on_window_mouse_move({ local_position: { y: 600 }, pressed_button: "left" }, host.cx);
    assert.equal(client.historyDetailPref, 294);
    view.attrs["on_window_mouse_up:left"]({}, host.cx);
    assert.equal(client.historyDrag, false);
    measure(client, host, 1350, 300);
    clickRow(client, host, 4);
    assert.equal(client.historyOnePane(), true);
    measure(client, host, 1350, 1050);
    assert.ok(findById(bodyOf(client, host), "gch-divider"));
    secondaryClick(client, host, hash(4), menuEvent(450, 150, 390, 350));
    assert.deepEqual(client.rowMenu.anchor, { left: 200, top: 260 });
  } finally { host.shutdown(); }
});

test("the current tip and detached checkout cannot open a rebase, and the host must support its arguments", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    await host.settle();
    client.repo.head = hash(5);
    secondaryClick(client, host, hash(5), menuEvent(100, 0, 50, 40));
    await host.settle();
    assert.equal(client.rowMenu.canRebase, false);
    client.repo.branch = null;
    secondaryClick(client, host, hash(4), menuEvent(100, 0, 50, 40));
    await host.settle();
    assert.equal(client.rowMenu.canRebase, false);
    assert.deepEqual(backend.ancestorCalls ?? [], []);
    client.repo.branch = "main";
    bench.commands = [{ name: "terminal.open", args: [{ name: "argv" }] }];
    secondaryClick(client, host, hash(4), menuEvent(100, 0, 50, 40));
    await host.settle();
    assert.equal(findById(bodyOf(client, host), "gch-menu-rebase").attrs.on_click, undefined);
  } finally { host.shutdown(); }
});

test("pair preview survives a ref refresh, returns to the To commit's own parent, and releases missing endpoints", async () => {
  const { client, host, backend } = newClient();
  try {
    await host.settle();
    clickRow(client, host, 2);
    await host.settle();
    client.history.parent = hash(1);
    clickRow(client, host, 9, { control: true });
    await host.settle();
    const file = client.history.compare.files[0];
    client.openCompareDiff(host.cx, file);
    await host.settle();
    backend.signatureVersion++;
    await client.refreshHistory(host.cx);
    assert.equal(client.history.diff.path, file.path);
    key(client, host, "escape");
    key(client, host, "escape");
    await host.settle();
    assert.deepEqual(backend.detailsCalls.at(-1), { sha: hash(9), parent: null });
    clickRow(client, host, 2, { control: true });
    await host.settle();
    client.moveHistory(1, host.cx);
    assert.equal(client.history.pair, null);
    clickRow(client, host, 90, { control: true });
    await host.settle();
    // The commit left the history, so the refresh no longer lists it either.
    backend.total = 90;
    backend.signatureVersion++;
    backend.unavailable = [hash(90)];
    await client.refreshHistory(host.cx);
    assert.equal(client.history.pair, null);
    assert.equal(client.history.selected, hash(3));
  } finally { host.shutdown(); }
});
