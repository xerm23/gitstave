// UI-layer regression tests for the History improvements: the resizable
// split drawer and full-pane file preview (phase 1), the row context menu
// and its actions with their dialogs and stale guards (phase 2), the ordered
// comparison and its extended ctrl-click selection (phase 3), and phase 9's
// commit actions: the batch cherry-pick and revert of a marked selection, the
// keyboard row menu, the drawer's copy/host/patch/worktree buttons, and the
// restore-a-file dialog.
//
// The real controller and views run under the stub host that enforces the
// layout rules, with the controllable history/changes backends. No Git is
// spawned for the writes; every write goes through the recorded fake. The
// drawer's host, patch and worktree buttons reach commit-extras.js, whose git
// reads go through bench.exec when a test provides one.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";
import { clickListRow } from "./stubs/ui/builder.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;
const { reflowMessage, HISTORY_CHROME_H } = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "history-view.js")).href);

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

// The History section's own area, under the section subheader the body draws
// above it; the whole body when no area is drawn.
const bodyOf = (client, host) => {
  const body = client.body(client.colors, "mono", host.cx);
  return findById(body, "gch-area") ?? body;
};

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
    assert.equal(client.historyDetailPref, 700 - HISTORY_CHROME_H - 6 - 78, "three commit rows stay visible below the headers");
    // A drag that leaves the pane still tracks through the window observer.
    move(-80);
    assert.equal(client.historyDetailPref, 700 - HISTORY_CHROME_H - 6 - 78);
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
    assert.equal(client.historyDetailPx(), 400 - HISTORY_CHROME_H - 6 - 78, "the drawer shrank to fit");
    assert.equal(client.historyDetailPref, 700 - HISTORY_CHROME_H - 6 - 78, "the preference itself survives");
    measure(client, host, 900, 700);
    assert.equal(client.historyDetailPx(), 700 - HISTORY_CHROME_H - 6 - 78, "the chosen split returns with the room");

    // A double-click collapses the graph: the drawer takes the whole split.
    // Its first press starts a drag, but a jitter under four pixels keeps the
    // graph collapsed; another double-click brings back the chosen split.
    const chosen = client.historyDetailPx();
    const dbl = () => {
      press();
      findById(bodyOf(client, host), "gch-divider").attrs["on_mouse_down:left"]({ click_count: 2 }, host.cx);
    };
    dbl();
    assert.equal(client.historyCollapsed, true);
    assert.equal(client.historyDetailPx(), 700 - HISTORY_CHROME_H - 6, "the drawer fills the split");
    assert.equal(client.historyDetailPref, 700 - HISTORY_CHROME_H - 6 - 78, "the preference survives a collapse");
    press();
    move(HISTORY_CHROME_H);
    move(HISTORY_CHROME_H + 2);
    assert.equal(client.historyCollapsed, true, "a jitter keeps the graph collapsed");
    move(0, "none");
    dbl();
    assert.equal(client.historyCollapsed, false);
    assert.equal(client.historyDetailPx(), chosen, "the graph returns at the chosen split");

    // Dragging the divider of a collapsed graph brings the graph back.
    dbl();
    press();
    move(HISTORY_CHROME_H);
    move(300);
    assert.equal(client.historyCollapsed, false);
    assert.equal(client.historyDetailPref, 700 - 300 - 6);
    move(0, "none");

    // Closing the drawer forgets the collapse.
    dbl();
    client.closeDetails();
    assert.equal(client.historyCollapsed, false);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a short or narrow pane keeps the graph and the drawer together", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    // 120px under the chrome and the divider cannot hold three rows (78px)
    // beside even half of it: the graph and the drawer share it evenly.
    measure(client, host, 900, HISTORY_CHROME_H + 6 + 120);
    clickRow(client, host, 5);
    assert.equal(client.history.selected, hash(5), "the first click selects at once");
    assert.equal(client.historyDetailPx(), 60);
    const view = bodyOf(client, host);
    assert.ok(findById(view, client.ids.history), "the graph stays");
    assert.ok(findById(view, "gch-divider"));
    assert.equal(view._children.at(-1).attrs.h, 60);
    assert.ok(view._children.at(-1).calls.includes("overflow_hidden"), "a short drawer clips its header");
    assert.equal(findById(view, "gch-detail-back"), null, "there is no one-pane Back");
    // With room for three rows beside a drawer under its minimum, the
    // drawer shrinks first and the graph keeps its three rows.
    measure(client, host, 900, HISTORY_CHROME_H + 6 + 78 + 100);
    assert.equal(client.historyDetailPx(), 100);

    // Narrow keeps the split; Backspace leaves the selection alone and
    // Escape closes the drawer.
    measure(client, host, 500, 700);
    client.narrow = true;
    const narrow = bodyOf(client, host);
    assert.ok(findById(narrow, client.ids.history));
    assert.ok(findById(narrow, "gch-divider"));
    assert.ok(findById(narrow, "gch-detail-header"));
    key(client, host, "backspace");
    assert.equal(client.history.selected, hash(5));
    key(client, host, "escape");
    assert.equal(client.history.selected, null);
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
    assert.equal(findByText(loading, "Reading diff\u2026") != null, true, "the loading state is drawn full-pane");
    // The tabs stay in the app header, above the replaced content.
    assert.equal(findById(client.render(host.cx), "gc-tab-history") != null, true);
    assert.equal(findById(client.render(host.cx), "gc-tab-changes") != null, true);

    assert.equal(await host.settle(), true);
    const full = bodyOf(client, host);
    assert.equal(findById(full, client.ids.commitDiff) != null, true, "the virtualized diff is drawn");
    assert.equal(client.history.diff.rows.length, 2);
    const rows = findById(full, "gch-diff-selection");
    rows.attrs["on_mouse_down:left"]({ local_position: { y: 30 * (bench.settings?.zoom ?? 1.1) } }, host.cx);
    rows.attrs["on_window_mouse_up:left"]({}, host.cx);
    findById(bodyOf(client, host), "gch-diff-copy").attrs.on_click({}, host.cx);
    assert.deepEqual(bench.clipboard, ["new line"]);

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
    assert.ok(findByText(drawer(), "Reading commit\u2026"));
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
    assert.deepEqual(meta.slice(-3), ["1 file", "+2", "\u22121"]);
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
    const half = (height) => Math.max(32, Math.floor((height - 46 - 24 - 26 - 2) / 2));
    assert.equal(message.attrs.max_h, half(client.historyDetailPx()));
    client.historyDetailPref = 560;
    assert.equal(cap(), half(560), "a taller drawer shows more of the message");
    client.historyDetailPref = 150;
    assert.equal(cap(), half(150), "the smallest drawer still leaves half to the files");
    client.narrow = true;
    assert.equal(cap(), half(150), "a narrow pane keeps the same drawer");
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
    assert.equal(findById(withMenu, "gch-menu-rebase").attrs.opacity, 0.45);

    assert.equal(await host.settle(), true);
    assert.equal(client.rowMenu.canRebase, true);
    assert.equal(findById(bodyOf(client, host), "gch-menu-rebase").attrs.opacity, undefined);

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
    assert.equal(branch.label._children.includes("Merge into main\u2026"), true);
    // The current tip hides it even with other refs on the row.
    assert.equal(withRefs([{ name: "feature", kind: "branch" }, { name: "main", kind: "branch", head: true }], hash(7)).item, null);
    // A remote-tracking ref counts as a source.
    assert.equal(withRefs([{ name: "origin/feature", kind: "remote" }]).item != null, true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("each History row sizes its graph by the lanes it draws itself", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const lane = 12, pad = 7, one = pad * 2 + lane;
    const commits = client.history.commits, rows = client.history.rows;
    // A busy stretch that widened the whole history before.
    client.history.width = 9;
    rows[0] = { lane: 0, segments: Array.from({ length: 9 }, (_x, l) => [l, 0, l, 1, l, false]) };
    // Lines passing through: as wide as the outermost one.
    rows[1] = { lane: 0, segments: [[0, 0, 0, 1, 0, false], [4, 0, 4, 1, 4, false]] };
    // A merge row: its incoming lanes count.
    rows[2] = { lane: 0, segments: [[0, 0, 0, 0.5, 0, false], [0, 0.5, 0, 1, 0, false], [2, 0, 0, 0.5, 2, false]] };
    // A linear row below the merged stretch.
    rows[3] = { lane: 0, segments: [[0, 0, 0, 1, 0, false]] };
    // More lanes than fit 240 px.
    rows[4] = { lane: 1, segments: Array.from({ length: 30 }, (_x, l) => [l, 0, l, 1, l, false]) };
    const cell = (i) => findById(bodyOf(client, host), `hc-${commits[i].hash}`)._children[0];
    assert.equal(cell(0).attrs.w, pad * 2 + 9 * lane);
    assert.equal(cell(1).attrs.w, pad * 2 + 5 * lane, "lines passing through count");
    assert.equal(cell(2).attrs.w, pad * 2 + 3 * lane, "a merge counts its incoming lane");
    assert.equal(cell(3).attrs.w, one, "a linear row below a merged stretch gets one lane");
    assert.equal(findById(cell(3), "gch-lanes-more"), null);
    assert.equal(cell(4).attrs.w, 240, "the cap holds");
    assert.ok(findById(cell(4), "gch-lanes-more"), "lanes past the cap are marked at the edge");
    assert.equal(findById(cell(0), "gch-lanes-more"), null);
  } finally {
    host.shutdown();
  }
});

test("the commit graph has no column header row above the list", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.wide = true;
    const view = bodyOf(client, host);
    for (const label of ["Graph", "Description", "Author", "Commit", "Date"]) {
      assert.equal(findByText(view, label), null, `no "${label}" header`);
    }
    assert.ok(findById(view, client.ids.history), "the list is still drawn");
  } finally {
    host.shutdown();
  }
});

test("worktree chips replace matching branch chips, sort first, and show their path and state in the drawer", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const row = client.history.commits[7], path = "D:/fixture/topic";
    row.refs = [
      { name: "aaa", kind: "branch" }, { name: "bbb", kind: "branch" },
      { name: "main", kind: "branch", head: true }, { name: "patch", kind: "branch" },
      { name: "patch", kind: "worktree", path, branch: "patch", locked: "", prunable: null },
    ];
    const rowView = () => findById(bodyOf(client, host), `hc-${row.hash}`);
    const collectChips = (node) => {
      if (!node?._children) return [];
      if (node._children[0]?.tag === "svg") return [node];
      return node._children.flatMap(collectChips);
    };
    const refs = () => collectChips(rowView()).filter((node) => node._children[0]?.attrs.path?.endsWith(".svg"));
    const label = (node) => node._children.find((child) => child.tag !== "svg")._children[0];
    const worktreeChip = () => refs().find((node) => label(node) === "patch");
    assert.deepEqual(refs().map(label).slice(0, 2), ["main", "patch"]);
    assert.equal(refs().filter((node) => label(node) === "patch").length, 1);
    assert.match(worktreeChip()._children[0].attrs.path, /folder\.svg$/);
    assert.equal(worktreeChip().attrs.opacity, 0.55);
    assert.equal(worktreeChip().calls.includes("font_semibold"), false);
    client.repo = { ...client.repo, root: "//?/d:/FIXTURE/TOPIC" };
    assert.ok(worktreeChip().calls.includes("font_semibold"), "the painted root decides the active chip");
    clickRow(client, host, 7);
    assert.ok(findByText(bodyOf(client, host), path));
    assert.ok(findByText(bodyOf(client, host), "Locked"));
  } finally { host.shutdown(); }
});

test("a check marks the active branch: the head branch or the displayed root's worktree, never a detached HEAD", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const row = client.history.commits[7];
    const collectChips = (node) => {
      if (!node?._children) return [];
      if (node._children[0]?.tag === "svg") return [node];
      return node._children.flatMap(collectChips);
    };
    const chips = () => collectChips(findById(bodyOf(client, host), `hc-${row.hash}`));
    const label = (node) => node._children.find((child) => child.tag !== "svg")._children[0];
    const checked = () => chips().filter((node) => node._children.some((child) => child.tag === "svg" && /check\.svg$/.test(child.attrs.path)))
      .map(label);

    row.refs = [{ name: "main", kind: "branch", head: true }, { name: "topic", kind: "branch" }, { name: "v1", kind: "tag" },
      { name: "origin/main", kind: "remote" }];
    assert.deepEqual(checked(), ["main"], "only the head branch");
    const main = chips().find((node) => label(node) === "main");
    assert.match(main._children.at(-1).attrs.path, /check\.svg$/, "the check follows the name");
    assert.ok(main._children.at(-1).calls.includes("flex_none"), "the name truncates before the check does");

    row.refs = [{ name: "HEAD", kind: "detached", head: true }, { name: "topic", kind: "branch" }];
    assert.deepEqual(checked(), [], "a detached HEAD has no active branch");

    const root = client.repo.root;
    row.refs = [
      { name: "main", kind: "branch", head: true }, { name: "topic", kind: "branch" },
      { name: "main", kind: "worktree", path: root, branch: "main", locked: null, prunable: null },
      { name: "topic", kind: "worktree", path: "D:/fixture/topic", branch: "topic", locked: null, prunable: null },
    ];
    assert.deepEqual(checked(), ["main"], "the current worktree, not a sibling's");
    assert.ok(collectChips(findById(bodyOf(client, host), `hc-${row.hash}`))
      .find((node) => label(node) === "main")._children[0].attrs.path.endsWith("folder.svg"), "the worktree label carries it");
    client.repo = { ...client.repo, root: "D:/fixture/topic" };
    assert.deepEqual(checked(), ["topic"], "the displayed root decides");

    row.refs = [{ name: "try", kind: "worktree", path: "D:/fixture/topic", branch: null, locked: null, prunable: null }];
    assert.deepEqual(checked(), [], "a detached worktree has no branch to mark");

    // The main checkout's branch stays a branch chip; linked checkouts keep
    // their worktree labels.
    client.repo = { ...client.repo, root };
    const glyphOf = (name) => collectChips(findById(bodyOf(client, host), `hc-${row.hash}`))
      .filter((node) => label(node) === name).map((node) => node._children[0].attrs.path.split("/").at(-1));
    row.refs = [
      { name: "main", kind: "branch", head: true }, { name: "topic", kind: "branch" },
      { name: "main", kind: "worktree", path: root, branch: "main", locked: null, prunable: null, main: true },
      { name: "topic", kind: "worktree", path: "D:/fixture/topic", branch: "topic", locked: null, prunable: null, main: false },
    ];
    assert.deepEqual(glyphOf("main"), ["branch.svg"], "the main checkout's branch, once, as a branch");
    assert.deepEqual(glyphOf("topic"), ["folder.svg"], "a linked checkout's branch as its worktree");
    assert.deepEqual(checked(), ["main"], "the head branch carries the check");
    client.repo = { ...client.repo, root: "D:/fixture/topic" };
    row.refs = row.refs.map((ref) => ref.kind === "branch" ? { ...ref, head: false } : ref);
    assert.deepEqual(glyphOf("main"), ["branch.svg"], "also seen from a linked checkout");
    assert.deepEqual(checked(), ["topic"]);
    client.repo = { ...client.repo, root };
    row.refs = [{ name: "HEAD", kind: "detached", head: true },
      { name: "main", kind: "worktree", path: root, branch: null, locked: null, prunable: null, main: true }];
    assert.deepEqual(glyphOf("main"), ["folder.svg"], "a detached main checkout keeps its label");
  } finally { host.shutdown(); }
});

test("the row menu opens a detached worktree in Gitstave or in a new Herdr space", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const path = "D:/fixture/try";
    client.history.commits[7].refs = [{ name: "try", kind: "worktree", path, branch: null, locked: null, prunable: null }];
    const openMenu = () => secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    openMenu();
    const menu = bodyOf(client, host);
    assert.equal(findById(menu, "gch-menu-merge"), null);
    assert.ok(findByText(menu, "Open in new Herdr space"));
    const spaceItem = findById(menu, "gch-menu-worktree-space-0");
    assert.ok(spaceItem);
    clickListRow(menu, "gch-menu-worktree-space-0", host.cx);
    assert.deepEqual(bench.runs, [["space.new", { folder: path, name: "try", machine: "" }]]);
    openMenu();
    clickListRow(bodyOf(client, host), "gch-menu-worktree-open-0", host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.repo.root, path);
  } finally { host.shutdown(); }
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
    clickListRow(bodyOf(client, host), "gch-menu-branch", host.cx);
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
    clickListRow(bodyOf(client, host), "gch-menu-tag", host.cx);
    client.rowInput.set("v1");
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes()[1], { action: "tag", plan: { sha: hash(8), head: hash(999), branch: "main", name: "v1" } });

    // A moved HEAD is refused before any write, with the dialog saying why.
    await open(9);
    clickListRow(bodyOf(client, host), "gch-menu-cherry", host.cx);
    client.repo.head = hash(1);
    ok();
    assert.match(client.rowAsk.error, /HEAD moved/);
    assert.equal(writes().length, 2);
    cancel();
    client.repo.head = hash(999);

    const readsBeforeCherry = backend.snapshotCalls;
    // Cherry-pick runs with the same plan shape when the state still matches.
    await open(9);
    clickListRow(bodyOf(client, host), "gch-menu-cherry", host.cx);
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes()[2], { action: "cherry-pick", plan: { sha: hash(9), head: hash(999), branch: "main" } });
    assert.match(client.lastMessage, /Cherry-picked/);

    assert.ok(backend.snapshotCalls > readsBeforeCherry);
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
    clickListRow(bodyOf(client, host), "gch-menu-merge", host.cx);
    assert.equal(findById(root(), "gch-ask-source-0").attrs.background, client.colors.selected, "the first source is pre-picked");
    clickListRow(root(), "gch-ask-source-1", host.cx);
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1), {
      action: "merge",
      plan: { sha: hash(7), head: hash(999), branch: "main", ref: "refs/remotes/origin/feature" },
    });
    assert.match(client.lastMessage, /origin\/feature/);

    // Reset: mixed is the default; Hard needs its own explicit confirmation.
    await open(8);
    clickListRow(bodyOf(client, host), "gch-menu-reset", host.cx);
    assert.equal(client.rowAsk.mode, "mixed");
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1).plan, { sha: hash(8), head: hash(999), branch: "main", mode: "mixed" });

    await open(8);
    clickListRow(bodyOf(client, host), "gch-menu-reset", host.cx);
    findById(root(), "gch-ask-hard").attrs.on_click({}, host.cx);
    assert.equal(ok_buttonLabel(root()), "Reset (hard)\u2026");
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
    clickListRow(bodyOf(client, host), "gch-menu-cherry", host.cx);
    assert.equal(findById(root(), "gch-ask-p1"), null, "no picker for a non-merge");
    ok();
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1).plan, { sha: hash(6), head: hash(999), branch: "main" });

    client.history.commits[9].parents = [hash(8), hash(5)];
    await open(9);
    clickListRow(bodyOf(client, host), "gch-menu-cherry", host.cx);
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
    clickListRow(bodyOf(client, host), "gch-menu-revert", host.cx);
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

test("a conflicted action closes its dialog for the conflict prompt", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.actionResult = { ok: false, code: "conflict", message: "error: could not apply 00000007...Leave the file conflicted" };
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    await host.settle();
    clickListRow(bodyOf(client, host), "gch-menu-cherry", host.cx);
    findById(client.render(host.cx), "gch-ask-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.rowAsk, null);
    assert.match(client.lastMessage, /could not apply/);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("Rebase dialog edits the plan after an ancestor and runs it in Gitstave", async () => {
  const { client, host, backend, bench } = newClient();
  const key = (k, modifiers = {}) => client.keyDown({ key: k, keystroke: k, modifiers }, host.cx);
  try {
    assert.equal(await host.settle(), true);
    backend.rebaseReplay = [
      { hash: hash(8), short: "00000008", subject: "commit 8", merge: false },
      { hash: hash(9), short: "00000009", subject: "commit 9", merge: false },
      { hash: hash(10), short: "00000010", subject: "commit 10", merge: false },
    ];
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    assert.equal(await host.settle(), true);
    assert.equal(client.rowMenu.canRebase, true, "the row is an ancestor of the tip");

    clickListRow(bodyOf(client, host), "gch-menu-rebase", host.cx);
    assert.equal(client.rowAsk.kind, "rebase");
    assert.equal(client.rowAsk.replayLoading, true);
    assert.equal(await host.settle(), true);
    const root = () => client.render(host.cx);
    assert.deepEqual(backend.rebaseCalls, [{ base: hash(7), tip: hash(999) }]);
    assert.ok(findByText(root(), `Rewrite main after ${client.rowAsk.short}`));
    assert.ok(findByText(root(), "commit 10"), "the replay list is drawn");
    assert.equal(findByText(root(), "Open in terminal"), null, "no terminal hand-off is offered");
    const ok = () => findById(root(), "gch-ask-ok");
    assert.equal(ok().attrs.opacity, 0.45, "an unchanged plan after an ancestor would change nothing");
    assert.ok(findById(root(), "gch-ask-plan-problem"));

    // A click selects a row and the bar sets its action; keys do the same.
    clickListRow(root(), "gch-ask-c1", host.cx);
    assert.equal(client.rowAsk.picked, 1);
    findById(root(), "gch-ask-act-fixup").attrs.on_click({}, host.cx);
    assert.equal(client.rowAsk.todo[1].action, "fixup");
    key("down");
    key("d");
    assert.equal(client.rowAsk.todo[2].action, "drop");
    // Ctrl moves the commit: Herdr keeps Alt+Up for its agents.
    key("up", { control: true });
    assert.deepEqual(client.rowAsk.todo.map((s) => [s.sha, s.action]),
      [[hash(8), "pick"], [hash(10), "drop"], [hash(9), "fixup"]]);
    assert.equal(client.rowAsk.picked, 1, "the moved commit stays selected");

    // The first kept commit cannot fold into anything.
    key("up");
    key("s");
    assert.ok(findByText(root(), "The first kept commit has nothing above it to fold into."));
    assert.equal(ok().attrs.opacity, 0.45);
    key("enter");
    assert.equal(await host.settle(), true);
    assert.equal((backend.actionWrites ?? []).length, 0, "a refused plan writes nothing");
    key("p");

    ok().attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    const write = backend.actionWrites.at(-1);
    assert.equal(write.action, "rebase");
    assert.deepEqual(write.plan.todo, [
      { sha: hash(8), action: "pick" }, { sha: hash(10), action: "drop" }, { sha: hash(9), action: "fixup" },
    ]);
    assert.equal(write.plan.sha, hash(7));
    assert.equal(client.rowAsk, null);
    assert.match(client.lastMessage, /Rewrote main after/);
    assert.deepEqual(bench.runs ?? [], [], "nothing opens a terminal");

    // A HEAD that moved since the menu opened is refused before the write.
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    await host.settle();
    clickListRow(bodyOf(client, host), "gch-menu-rebase", host.cx);
    await host.settle();
    key("d");
    client.repo.head = hash(1);
    ok().attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.match(client.rowAsk.error, /HEAD moved/);
    assert.equal(backend.actionWrites.length, 1, "no second write");
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("Rebase onto a diverged commit runs at once, hands conflicts to the prompt, and keeps merges as they are", async () => {
  const { client, host, backend, bench } = newClient();
  const open = async () => {
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    assert.equal(await host.settle(), true);
    clickListRow(bodyOf(client, host), "gch-menu-rebase", host.cx);
    assert.equal(await host.settle(), true);
  };
  try {
    assert.equal(await host.settle(), true);
    backend.rebaseTargetResult = "onto";
    backend.rebaseReplay = [{ hash: hash(8), short: "00000008", subject: "commit 8", merge: false }];
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    assert.equal(await host.settle(), true);
    assert.equal(client.rowMenu.canRebase, true);
    assert.equal(client.rowMenu.rebaseMode, "onto");
    assert.ok(findByText(bodyOf(client, host), "Interactive rebase onto here\u2026"));

    clickListRow(bodyOf(client, host), "gch-menu-rebase", host.cx);
    assert.equal(await host.settle(), true);
    const root = () => client.render(host.cx);
    const ok = () => findById(root(), "gch-ask-ok");
    assert.ok(findByText(root(), `Rebase main onto ${client.rowAsk.short}`));
    assert.ok(findByText(root(), `Commits of main Git will move onto ${client.rowAsk.short}, oldest first:`));
    assert.ok(findByText(root(), "Rebase"), "the button says Rebase");
    assert.notEqual(ok().attrs.opacity, 0.45, "moving the commits as they are is a change");
    ok().attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.actionWrites.at(-1).plan.todo, [{ sha: hash(8), action: "pick" }]);
    assert.equal(client.rowAsk, null);
    assert.match(client.lastMessage, /Rebased main onto/);

    // A conflict closes the dialog so the conflict prompt can ask how to resolve it.
    backend.actionResult = { ok: false, code: "conflict", message: "could not apply 00000008", changes: null };
    await open();
    ok().attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.rowAsk, null, "the dialog gives way to the conflict prompt");
    assert.match(client.lastMessage, /stopped on a conflict/);
    backend.actionResult = null;

    // A range holding a merge is replayed as it is: no plan bar.
    backend.rebaseReplay = [
      { hash: hash(8), short: "00000008", subject: "commit 8", merge: false },
      { hash: hash(9), short: "00000009", subject: "commit 9", merge: true },
    ];
    await open();
    assert.equal(findById(root(), "gch-ask-plan"), null);
    assert.ok(findByText(root(), "This range holds a merge commit, so Git replays it as it is, merges kept."));
    client.keyDown({ key: "d", keystroke: "d", modifiers: {} }, host.cx);
    assert.equal(client.rowAsk.todo[0].action, "pick", "a merge range takes no edits");
    findById(root(), "gch-ask-cancel").attrs.on_click({}, host.cx);

    // A base that already holds every change: the dialog says so and cannot run.
    const writes = backend.actionWrites.length;
    backend.rebaseReplay = [];
    await open();
    assert.ok(findById(root(), "gch-ask-replay-empty"));
    assert.equal(ok().attrs.opacity, 0.45);
    ok().attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.actionWrites.length, writes, "nothing to replay writes nothing");
    findById(root(), "gch-ask-cancel").attrs.on_click({}, host.cx);

    // A commit ahead of HEAD (or one with no shared history) keeps the item inert.
    backend.rebaseTargetResult = null;
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    assert.equal(await host.settle(), true);
    assert.equal(client.rowMenu.canRebase, false);
    assert.equal(findById(bodyOf(client, host), "gch-menu-rebase").attrs.opacity, 0.45);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("Ctrl+click builds, removes and extends the ordered selection; a normal click returns to one", async () => {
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

    // A third pick no longer replaces the second: it extends the selection
    // into a batch for the row menu's cherry-pick and revert, and the
    // comparison steps aside.
    clickRow(client, host, 11, { control: true });
    assert.equal(pair(), null);
    assert.deepEqual([...client.history.marks], [hash(3), hash(9), hash(11)]);
    assert.equal(findById(bodyOf(client, host), "gch-compare-single"), null);

    // Unmarking the third returns the pair of the two that remain, in click
    // order, and the comparison reads again.
    clickRow(client, host, 11, { control: true });
    assert.deepEqual(pair(), { from: hash(3), to: hash(9) });
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.compareCalls.at(-1), { from: hash(3), to: hash(9) });

    // Unmarking the From: the To becomes the single first selection.
    clickRow(client, host, 3, { control: true });
    assert.deepEqual(pair(), { from: hash(9), to: null });
    assert.equal(client.history.selected, hash(9));
    assert.equal(client.history.compare, null);
    assert.equal(findById(bodyOf(client, host), "gch-detail-close") != null, true, "the drawer is a commit's again");

    // Ctrl+click the only pick of a partial pair cancels the comparison.
    clickRow(client, host, 9, { control: true });
    assert.equal(pair(), null);
    assert.equal(client.history.selected, null);

    // Rebuild, then remove the To.
    clickRow(client, host, 4, { control: true });
    clickRow(client, host, 6, { control: true });
    assert.deepEqual(pair(), { from: hash(4), to: hash(6) });
    clickRow(client, host, 6, { control: true });
    assert.deepEqual(pair(), { from: hash(4), to: null });

    // Ctrl+click the only remaining mark removes the selection.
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
    assert.deepEqual(backend.compareDiffCalls, [{
      from: hash(3), to: hash(9), path: file, ignoreWhitespace: false, context: 3,
    }]);
    assert.equal(client.history.diff.rows.length, 2);

    // Files back returns to the comparison drawer, file list still in place.
    findById(bodyOf(client, host), "gch-diff-back").attrs.on_click({}, host.cx);
    assert.equal(client.history.diff, null);
    assert.equal(findById(bodyOf(client, host), "gch-compare-single") != null, true);
    assert.equal(client.compareFilesScroll.calls.length, 0, "the file list kept its place");

    // Extending the selection to three drops the comparison; unmarking the
    // To leaves a new pair whose read is the only one that can land.
    backend.compareDelay = 160;
    clickRow(client, host, 4, { control: true }); // extends to three marks
    assert.equal(client.history.pair, null);
    clickRow(client, host, 9, { control: true }); // unmark the To: marks 3,4
    assert.deepEqual(client.history.pair, { from: hash(3), to: hash(4) });
    await sleep(30);
    assert.equal(await host.settle({ quietMs: 300 }), true);
    assert.match(client.history.compare.files[0].path, /0004/, "only the newest pair's result is shown");
    assert.equal(backend.compareCalls.length, 2);

    // The same guard holds for a file read whose pair changed under it: the
    // diff is closed and the abandoned read never lands.
    backend.compareDiffDelay = 200;
    const file4 = client.history.compare.files[0].path;
    findById(bodyOf(client, host), client.ids.compareFiles).attrs.on_item_click(file4, host.cx);
    await sleep(30);
    key(client, host, "escape"); // close the preview
    clickRow(client, host, 6, { control: true }); // extend to three again
    assert.equal(client.history.pair, null);
    assert.equal(client.history.diff, null);
    clickRow(client, host, 4, { control: true }); // unmark: marks 3,6
    assert.deepEqual(client.history.pair, { from: hash(3), to: hash(6) });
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

test("narrow layouts draw the selection, the pair and the comparison under the graph", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.narrow = true;
    const both = (view) => Boolean(findById(view, client.ids.history) && findById(view, "gch-divider"));

    // Ctrl+click with no selection marks From, with its drawer under the graph.
    clickRow(client, host, 3, { control: true });
    assert.deepEqual(client.history.pair, { from: hash(3), to: null });
    assert.ok(both(bodyOf(client, host)));

    // A plain click selects at once.
    clickRow(client, host, 5);
    assert.equal(client.history.selected, hash(5));
    assert.equal(client.history.pair, null);
    assert.ok(both(bodyOf(client, host)));

    // Completing the pair puts the comparison in the drawer.
    clickRow(client, host, 6, { control: true });
    assert.deepEqual(client.history.pair, { from: hash(5), to: hash(6) });
    assert.equal(await host.settle(), true);
    const compare = bodyOf(client, host);
    assert.ok(both(compare));
    assert.ok(findById(compare, "gch-compare-single"));
    assert.equal(findById(compare, "gch-compare-back"), null);
    key(client, host, "backspace");
    assert.deepEqual(client.history.pair, { from: hash(5), to: hash(6) }, "Backspace leaves the pair alone");

    // Escape from the comparison steps back to the single To.
    key(client, host, "escape");
    assert.equal(client.history.pair, null);
    assert.equal(client.history.selected, hash(6));
    assert.ok(findById(bodyOf(client, host), "gch-detail-header"));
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
    assert.ok(findById(bodyOf(client, host), "gch-divider"), "a short pane keeps the drawer");
    measure(client, host, 1350, 1050);
    assert.ok(findById(bodyOf(client, host), "gch-divider"));
    secondaryClick(client, host, hash(4), menuEvent(450, 150, 390, 350));
    assert.deepEqual(client.rowMenu.anchor, { left: 200, top: 260 });
  } finally { host.shutdown(); }
});

test("the current tip and detached checkout cannot open a rebase, and no terminal is needed for it", async () => {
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
    bench.commands = [];
    secondaryClick(client, host, hash(4), menuEvent(100, 0, 50, 40));
    await host.settle();
    assert.notEqual(findById(bodyOf(client, host), "gch-menu-rebase").attrs.opacity, 0.45,
      "the rebase runs in Gitstave, so a host without terminal.open still offers it");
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

// ---------------------------------------------------------------- phase 9

test("a marked selection opens the row menu as a batch: cherry-pick oldest first, revert newest first", async () => {
  const { client, host, bench, backend } = newClient();
  const writes = () => backend.actionWrites ?? [];
  try {
    assert.equal(await host.settle(), true);
    // Mark three rows with ctrl+click: two make the pair, the third extends.
    clickRow(client, host, 3, { control: true });
    clickRow(client, host, 9, { control: true });
    clickRow(client, host, 11, { control: true });
    assert.equal(client.history.pair, null);
    assert.equal(client.history.marks.size, 3);

    // Right-clicking a marked row captures the whole batch, ordered by the
    // list's own order (the real graph lists newest first; the write's
    // ordering is what matters here, and it is covered against real git in
    // commit-actions.test.js).
    secondaryClick(client, host, hash(9), menuEvent(100, 0, 200, 174));
    await host.settle();
    assert.deepEqual(client.rowMenu.marks, [hash(3), hash(9), hash(11)]);
    const menu = bodyOf(client, host);
    assert.equal(findByText(menu, "Cherry pick 3 commits\u2026") != null, true);
    assert.equal(findByText(menu, "Revert 3 commits\u2026") != null, true);
    assert.equal(findById(menu, "gch-menu-checkout").attrs.opacity, 0.45, "checkout stays single");

    // The cherry dialog lists them in application order and the write takes
    // exactly that order: the list's order reversed.
    clickListRow(menu, "gch-menu-cherry", host.cx);
    assert.deepEqual(client.rowAsk.shas, [hash(11), hash(9), hash(3)]);
    assert.deepEqual(client.rowAsk.commits.map((c) => c.hash), [hash(11), hash(9), hash(3)]);
    findById(client.render(host.cx), "gch-ask-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1), {
      action: "cherry-pick",
      plan: { sha: hash(9), head: hash(999), branch: "main", shas: [hash(11), hash(9), hash(3)] },
    });
    assert.match(client.lastMessage, /Cherry-picked 3 commits/);

    // Revert of the same selection keeps the list's order.
    secondaryClick(client, host, hash(9), menuEvent(100, 0, 200, 174));
    await host.settle();
    clickListRow(bodyOf(client, host), "gch-menu-revert", host.cx);
    assert.deepEqual(client.rowAsk.shas, [hash(3), hash(9), hash(11)]);
    findById(client.render(host.cx), "gch-ask-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(writes().at(-1).plan.shas, [hash(3), hash(9), hash(11)]);
    assert.equal(writes().at(-1).action, "revert");

    // A merge in the selection keeps both batch items inert, with the reason
    // spelled out in the menu itself.
    client.history.commits[9].parents = [hash(8), hash(5)];
    clickRow(client, host, 9, { control: true }); // unmark 9
    clickRow(client, host, 9, { control: true }); // re-mark it as a merge
    secondaryClick(client, host, hash(3), menuEvent(100, 0, 200, 174));
    await host.settle();
    const blocked = bodyOf(client, host);
    assert.equal(findById(blocked, "gch-menu-cherry").attrs.opacity, 0.45);
    assert.equal(findById(blocked, "gch-menu-merge-note") != null, true);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the context-menu key opens the row menu on the selected row, and the arrows and Enter drive it", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.render(host.cx).attrs.on_size_change({ width: 900, height: 700 }, host.cx);
    clickRow(client, host, 5);
    assert.equal(client.history.selected, hash(5));

    // The host's context-menu key opens the menu without a pointer, anchored
    // at the selected row's place in the list.
    client.keyDown({ key: "contextmenu", keystroke: "contextmenu", modifiers: {} }, host.cx);
    assert.equal(client.rowMenu.hash, hash(5));
    assert.ok(client.rowMenu.anchor.left >= 0 && client.rowMenu.anchor.top > 24, "anchored inside the list area");

    // The keyboard cursor starts on the first enabled item; the arrows move
    // it and the view highlights whichever item it names.
    assert.equal(client.rowMenuActiveItem().id, "branch");
    key(client, host, "down");
    assert.equal(client.rowMenuActiveItem().id, "tag");
    assert.equal(client.rowMenuScroll.calls.at(-1).index, 1, "the keyboard reveals the highlighted row");
    key(client, host, "up");
    assert.equal(client.rowMenuActiveItem().id, "branch");
    const withCursor = bodyOf(client, host);
    assert.equal(withCursor != null, true);
    key(client, host, "down");
    key(client, host, "enter");
    assert.equal(client.rowAsk.kind, "tag", "Enter runs the highlighted item");
    assert.equal(client.rowMenu, null, "the menu closed behind the dialog");
    key(client, host, "escape");

    // A copy item lands on the clipboard through the keyboard path too.
    client.keyDown({ key: "contextmenu", keystroke: "contextmenu", modifiers: {} }, host.cx);
    for (let i = 0; i < 6; i++) key(client, host, "down");
    const picked = client.rowMenuActiveItem();
    assert.equal(picked.id, "copysha", "the cursor reached the copy group");
    key(client, host, "enter");
    assert.deepEqual(bench.clipboard, [hash(5)]);
    assert.match(client.lastMessage, /Copied/);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("the drawer copies commit fields, opens the permalink, exports a patch and creates a worktree", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.headMessage = { subject: "fixture subject", body: "fixture body" };
    clickRow(client, host, 5);
    assert.equal(await host.settle(), true);
    const view = bodyOf(client, host);

    // The actions are the header's last row, never beside the subject. The
    // subject and the hash in the title copy themselves, so the row has no
    // copy buttons.
    const header = findById(view, "gch-detail-header");
    const actions = header._children.at(-1);
    assert.equal(actions.attrs.id, "gch-detail-actions");
    assert.equal(findById(actions, "gch-detail-copy-sha"), null);
    assert.equal(findById(actions, "gch-detail-copy-subject"), null);
    assert.equal(findById(view, "gch-detail-copy-message"), null);
    const title = findById(view, "gch-detail-title");

    findById(title, "gch-detail-copy-sha").attrs.on_click({}, host.cx);
    assert.deepEqual(bench.clipboard, [hash(5)]);

    findById(title, "gch-detail-copy-subject").attrs.on_click({}, host.cx);
    assert.equal(bench.clipboard.at(-1), client.commitOf(hash(5)).subject);
    // The message is copied from the row menu.
    client.copyCommitField(host.cx, "message");
    assert.equal(await host.settle(), true);
    assert.deepEqual(bench.clipboard.at(-1), "fixture subject\n\nfixture body");
    assert.match(client.lastMessage, /Copied the commit message/);

    // No remote is configured in the fixture (exec is refused), so the host
    // button says that instead of opening anything.
    findById(view, "gch-detail-host").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.match(client.lastMessage, /No Git remote is configured/);

    // Cancelling the destination picker leaves the previous status intact.
    findById(view, "gch-detail-patch").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.match(client.lastMessage, /No Git remote is configured/);

    bench.pickedFolder = "D:/fixture/patch output";
    const patchPath = bench.pickedFolder + "/0001-fixture.patch";
    const outbound = [];
    bench.exec = async (command, args) => {
      outbound.push([command, ...args]);
      if (args.includes("remote")) {
        return { code: 0, stdout: args.includes("get-url") ? "git@github.com:acme/repo.git" : "origin", stderr: "" };
      }
      return { code: 0, stdout: args.includes("format-patch") ? patchPath : "", stderr: "" };
    };
    findById(view, "gch-detail-host").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.ok(outbound.some(([command, ...args]) => command === "powershell.exe"
      && args.at(-1).includes("Start-Process") && args.at(-1).includes("https://github.com/acme/repo/commit/" + hash(5))));
    findById(view, "gch-detail-patch").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    const format = outbound.find((argv) => argv.includes("format-patch"));
    assert.equal(format[format.indexOf("--output-directory") + 1], bench.pickedFolder);
    assert.ok(client.lastMessage.includes(patchPath));

    // The worktree dialog takes a folder and runs git worktree add through
    // bench.exec when the test provides one.
    const execCalls = [];
    bench.exec = (command, args) => {
      execCalls.push([command, ...args]);
      if (args.includes("rev-parse")) return Promise.resolve({ code: 0, stdout: hash(5), stderr: "" });
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };
    findById(view, "gch-detail-worktree").attrs.on_click({}, host.cx);
    const dialog = client.render(host.cx);
    assert.ok(findById(dialog, "gc-worktree-ask"), "the dialog opens");
    assert.equal(client.worktreeInput.value().startsWith("D:/fixture/repo-"), true, "the folder is prefilled beside the checkout");
    client.worktreeInput.set("D:/fixture/elsewhere");
    findById(client.render(host.cx), "gc-worktree-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.worktreeAsk, null);
    const added = execCalls.find((argv) => argv.includes("worktree"));
    assert.deepEqual(added, [
      "git", "--no-optional-locks", "-c", "diff.autoRefreshIndex=false", "-c", "log.showSignature=false", "-c", "i18n.logOutputEncoding=UTF-8",
      "worktree", "add", "--detach", "D:/fixture/elsewhere", hash(5),
    ]);
    assert.match(client.lastMessage, /worktree/);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a right-click on a drawer file restores it from this commit, asking when it overwrites local changes", async () => {
  const { client, host, bench, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    backend.detailsResult = {
      sha: hash(5), short: "00000005", subject: "fixture commit", parent: null, parents: [],
      author: "Fixture", email: "fixture@example.com", time: 1_700_000_000,
      files: [{ path: "src/app.js", status: "M", add: 2, del: 1 }],
      stats: { files: 1, add: 2, del: 1 },
    };
    clickRow(client, host, 5);
    assert.equal(await host.settle(), true);

    // A clean path: the dialog names the file and the commit, and the write
    // takes exactly that pair.
    client.openHistoryRowMenu(hash(5), {}, host.cx);
    clickListRow(bodyOf(client, host), "gch-menu-restore", host.cx);
    const view = bodyOf(client, host);
    assert.ok(findByText(view, "Choose a file to restore."));
    findById(view, client.ids.commitFiles).attrs.on_item_click("src/app.js", host.cx);
    assert.equal(await host.settle(), true);
    assert.ok(findById(client.render(host.cx), "gc-restore-ask"));
    assert.equal(client.restoreAsk.path, "src/app.js");
    assert.equal(client.restoreAsk.sha, hash(5));
    assert.equal(client.restoreAsk.dirty, false);
    findById(client.render(host.cx), "gc-restore-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.restoreWrites, [{ sha: hash(5), path: "src/app.js", force: false }]);
    assert.match(client.lastMessage, /Restored src\/app\.js/);

    // A dirty path asks first - the button says what it overwrites - and the
    // write is forced only after that confirmation.
    backend.changeGroups = { unstaged: [{ key: "unstaged:src/app.js", group: "unstaged", side: "unstaged", path: "src/app.js", code: "M" }] };
    await client.refreshChanges(host.cx, { refresh: true });
    assert.equal(await host.settle(), true);
    findById(bodyOf(client, host), client.ids.commitFiles).attrs.on_item_secondary_click("src/app.js", {}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.restoreAsk.dirty, true);
    const dirtyDialog = client.render(host.cx);
    assert.equal(findById(dirtyDialog, "gc-restore-ok")._children.includes("Restore anyway"), true);
    findById(dirtyDialog, "gc-restore-ok").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.restoreWrites.at(-1), { sha: hash(5), path: "src/app.js", force: true });
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("dialogs keep the keyboard: their input takes every key and Escape cancels them", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.stashes.list = [];
    clickRow(client, host, 5);
    assert.equal(await host.settle(), true);
    const asks = {
      worktreeAsk: () => client.detailWorktree(host.cx),
      stashAsk: () => client.openStashAsk([{ key: "unstaged:a.txt", path: "a.txt" }], host.cx),
      dropAsk: () => client.openDropStashAsk({ oid: hash(1), index: 0, selector: "stash@{0}" }, host.cx),
      discardAsk: () => { client.discardAsk = { path: "a.txt", lines: [1] }; },
      discardRowsAsk: () => client.openDiscardRowsAsk([{ key: "unstaged:a.txt", path: "a.txt" }], host.cx),
      restoreAsk: () => { client.restoreAsk = { path: "a.txt", short: "00000005" }; },
    };
    const jumped = [];
    client.commitSearch.focus = () => jumped.push("History search");
    client.searchField.focus = () => jumped.push("Changes search");
    client.commitSubject.focus = () => jumped.push("subject");
    for (const [name, open] of Object.entries(asks)) {
      for (const view of ["history", "changes", "stashes"]) {
        client.view = view;
        open();
        // The host reports focus to the stash field itself.
        for (const focused of name === "stashAsk" ? [false, true] : [false]) {
          client.inputFocused = focused;
          let stopped = false;
          const cx = { ...host.cx, stop_propagation: () => { stopped = true; } };
          for (const k of ["/", "end", "home", "c", "s", "backspace", "2", "ctrl-shift-c", "[", "]"]) {
            client.keyDown({ key: k, keystroke: k, modifiers: {} }, cx);
            assert.equal(client.view, view, name + " lets " + k + " switch the view");
          }
          assert.deepEqual(jumped, [], name + " in " + view);
          assert.equal(client.history.selected, hash(5), name + " in " + view);
          if (name === "worktreeAsk" || name === "stashAsk") assert.equal(stopped, false, "the field gets its keys");
        }
        client.keyDown({ key: "escape", keystroke: "escape", modifiers: {} }, host.cx);
        assert.equal(client[name], null, name + " closes on one Escape in " + view);
        client.inputFocused = false;
      }
    }
    await host.settle();
    assert.deepEqual(bench.errors, []);
  } finally { host.shutdown(); }
});

test("confirmations take the focus from the field behind them", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    let focused = 0;
    client.handle.focus = () => { focused++; };
    client.openDiscardRowsAsk([{ key: "unstaged:a.txt", path: "a.txt" }], host.cx);
    assert.equal(focused, 1, "Discard files");
    client.cancelDiscardRows(host.cx);
    focused = 0;
    const { recordDroppedStash, clearUndo, undoRecord } = await import(pathToFileURL(path.join(MOD_ROOT, "undo-record.js")).href);
    recordDroppedStash(client.repo, {}, { oid: hash(1), message: "work" }, []);
    client.reflog.openUndo(host.cx);
    assert.ok(client.reflog.ask);
    assert.equal(focused, 1, "Undo");
    clearUndo(client.repo, undoRecord(client.repo));
  } finally { host.shutdown(); }
});

test("a row menu over thousands of refs builds only its visible rows and reaches them all", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.history.commits[7].refs = Array.from({ length: 5000 }, (_, i) => ({ name: "topic-" + i, kind: "branch" }));
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    assert.equal(await host.settle(), true);
    bench.viewportHeight = 240;
    bench.virtualLists.length = 0;
    const menu = bodyOf(client, host);
    const list = bench.virtualLists.find(({ count }) => count > 5000);
    assert.ok(list, "the menu is a virtual list");
    assert.ok(list.built < 60, "built " + list.built);
    assert.equal(findById(menu, "gch-menu-branch-checkout-4999"), null);
    key(client, host, "up");
    key(client, host, "down");
    assert.equal(client.rowMenuActiveItem().id, "branch");
    // The merge dialog's source picker is as long as the menu was.
    const merge = client.rowMenuItems().flat().find(({ id }) => id === "merge");
    assert.ok(merge);
    client.menuAction("merge", host.cx);
    bench.virtualLists.length = 0;
    client.render(host.cx);
    const sources = bench.virtualLists.find(({ count }) => count === 5000);
    assert.ok(sources && sources.built < 60, "the sources are a virtual list");
    client.dismissCommitDialog();
  } finally { host.shutdown(); }
});

test("a disabled row menu item ignores its click", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    clickListRow(bodyOf(client, host), "gch-menu-rebase", host.cx);
    assert.equal(client.rowAsk, null);
    assert.ok(client.rowMenu);
  } finally { host.shutdown(); }
});

test("Copy subject on a row menu copies that row, whatever the drawer shows", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    secondaryClick(client, host, hash(7), menuEvent(100, 0, 200, 174));
    const subject = client.rowMenu.subject;
    client.history.details = { sha: hash(5), subject: "Another commit" };
    client.history.commits = [];
    client.menuAction("copysubject", host.cx);
    assert.deepEqual(bench.clipboard, [subject]);
  } finally { host.shutdown(); }
});

test("the worktree menu, the rebase preview and the picked commits are virtual lists", async () => {
  const { client, host, bench } = newClient();
  try {
    assert.equal(await host.settle(), true);
    bench.viewportHeight = 240;
    const built = (count) => {
      bench.virtualLists.length = 0;
      client.render(host.cx);
      const list = bench.virtualLists.find((item) => item.count === count);
      assert.ok(list && list.built < 60, count + " rows are virtual");
    };
    client.worktrees = Array.from({ length: 2000 }, (_, i) => ({ name: "wt" + i, path: "D:/wt/" + i, branch: "b" + i, locked: null, prunable: null }));
    client.worktreesOpen = true;
    built(2000);
    const opened = [];
    client.selectWorktree = (path) => opened.push(path);
    clickListRow(client.render(host.cx), "gc-wt-3", host.cx);
    assert.deepEqual(opened, ["D:/wt/3"]);
    client.worktreesOpen = false;
    const commits = Array.from({ length: 3000 }, (_, i) => ({ hash: hash(i), short: hash(i).slice(0, 8), subject: "c" + i }));
    const base = { hash: hash(1), short: "00000001", subject: "one", branch: "main" };
    client.rowAsk = { ...base, kind: "rebase", replay: commits, replayLoading: false, picked: 0, merges: false,
      todo: commits.map((c) => ({ sha: c.hash, action: "pick", commit: c })) };
    built(3000);
    client.rowAsk = { ...base, kind: "cherry", shas: commits.map((c) => c.hash), commits };
    built(3000);
  } finally { host.shutdown(); }
});

test("close releases every input and scroll position without waiting for its cleanup", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.detailWorktree(host.cx);
    const owned = [...Object.values(client), ...Object.values(client.branches)]
      .filter((value) => typeof value?.release === "function" && ![client.branches, client.agentJob].includes(value));
    assert.ok(owned.includes(client.diffFindField));
    const released = new Set();
    for (const item of owned) item.release = () => released.add(item);
    client.messageAgent.close = () => new Promise(() => {});
    client.close(host.cx);
    const kept = Object.keys(client).filter((key) => owned.includes(client[key]) && !released.has(client[key]));
    assert.deepEqual(kept, []);
    assert.equal(released.size, owned.length);
  } finally { host.shutdown(); }
});

test("the Drop stash dialog says Undo can restore it", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    client.stashes.list = [];
    client.openDropStashAsk({ oid: hash(1), index: 0, selector: "stash@{0}", message: "work" }, host.cx);
    const text = (node) => typeof node === "string" ? node : (node?._children ?? []).map(text).join(" ");
    const said = text(findById(client.render(host.cx), "gc-drop-ask"));
    assert.doesNotMatch(said, /cannot be undone|is gone/);
    assert.match(said, /Undo/);
  } finally { host.shutdown(); }
});
