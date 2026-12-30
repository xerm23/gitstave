// UI-layer tests for the History search: the toolbar field (`/` focuses it),
// the mode and branch pickers, the one-at-a-time reads, results paging and
// the dropped stale results, the content-only-on-Enter rule, and the timeout
// message. The real controller and views run under the stub host, with the
// controllable search backend; no Git is spawned.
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

const hash = (n) => n.toString(16).padStart(40, "0");

function newClient(overrides = {}) {
  const backend = {
    total: 1000, pageSize: 100, signatureVersion: 1,
    snapshotDelay: 0, pageDelay: 0, pageFailures: 0, emptyPage: false,
    resolveDelay: 0, changesDelay: 0,
    snapshotCalls: 0, pageCalls: [], changesCalls: 0,
    searchTotal: 0, searchDelay: 0, searchFailures: 0,
    searchCalls: [],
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

// Types into the History search field and fires its change event, the way
// the host does for a keystroke.
function type(client, host, text) {
  client.commitSearch.set(text);
  for (const fn of client.commitSearch._events.change) fn({}, host.cx);
}

// Presses Enter in the field.
function enter(client, host) {
  for (const fn of client.commitSearch._events.submit) fn({ modifiers: {} }, host.cx);
}

// Whether any node's own text children contain `text`.
function containsText(node, text) {
  for (const child of node?._children ?? []) {
    if (typeof child === "string" && child.includes(text)) return true;
  }
  for (const child of node?._children ?? []) {
    if (containsText(child, text)) return true;
  }
  return false;
}

test("`/` focuses the History search field from anywhere in History", async () => {
  const { client, host, backend } = newClient();
  try {
    assert.equal(await host.settle(), true);
    const focused = [];
    client.commitSearch.focus = () => focused.push(true);
    client.keyDown({ key: "/", keystroke: "/", modifiers: {} }, host.cx);
    assert.deepEqual(focused, [true]);
    assert.deepEqual(backend.searchCalls, [], "no read starts from the focus alone");
  } finally {
    host.shutdown();
  }
});

test("a typed query searches on Enter and renders a flat, paged result list", async () => {
  const { client, host, backend } = newClient({ searchTotal: 80 });
  try {
    assert.equal(await host.settle(), true);
    type(client, host, "widget");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(backend.searchCalls.length, 1);
    assert.deepEqual(backend.searchCalls[0].query, { mode: "message", text: "widget", pick: "s", refs: [] });
    assert.equal(backend.searchCalls[0].offset, 0);
    assert.equal(backend.searchCalls[0].pageSize, 50);
    assert.equal(client.search.active, true);
    assert.equal(client.search.results.length, 50);
    assert.equal(client.search.hasMore, true);

    // The graph is replaced by the flat list; a row shows its own subject.
    const view = bodyOf(client, host);
    assert.equal(findById(view, client.ids.search) != null, true, "the results list is showing");
    assert.equal(findById(view, client.ids.history), null, "the graph is not");
    assert.equal(findByText(view, "match 7") != null, true);
    // The drawer still follows a picked result.
    findById(view, client.ids.search).attrs.on_item_click(hash(7), host.cx);
    assert.equal(client.search.selected, hash(7));
    assert.equal(client.history.selected, hash(7));
    assert.equal(await host.settle(), true);
    assert.equal(client.history.details.sha, hash(7));

    // Load more appends the next page at its offset.
    findById(bodyOf(client, host), client.ids.search).attrs.on_item_click("__more", host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.searchCalls.at(-1).offset, 50);
    assert.equal(client.search.results.length, 80);
    assert.equal(client.search.hasMore, false);

    // Escape drops the search and returns the graph, with the selection under
    // it released too.
    client.keyDown({ key: "escape", keystroke: "escape", modifiers: {} }, host.cx);
    assert.equal(client.search.active, false);
    assert.equal(client.search.text, "");
    assert.equal(findById(bodyOf(client, host), client.ids.history) != null, true);
    assert.equal(client.history.selected, null, "the selection under the search is dropped");
    assert.equal(backend.searchCalls.length, 2);
  } finally {
    host.shutdown();
  }
});

test("the mode and scope panels float under their buttons, not in the drawer", async () => {
  const { client, host } = newClient();
  try {
    assert.equal(await host.settle(), true);
    // A selected commit opens the drawer under the graph.
    findById(bodyOf(client, host), client.ids.history).attrs.on_item_click(hash(0), host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.history.selected, hash(0));

    const check = (popupId, buttonId, panelId) => {
      const view = bodyOf(client, host);
      const popup = findById(view, popupId);
      assert.equal(popup?.tag, "popup", `${popupId} is the host's anchored popup`);
      assert.equal(popup.attrs.trigger?.attrs.id, buttonId, "anchored to its button");
      assert.equal(popup.attrs.content?.attrs.id, panelId, "the panel fills the popup's content slot");
      const area = findById(view, "gch-area");
      assert.equal(area._children.some((child) => child?.attrs?.id === panelId), false, "the panel is not in the page's flow");
      assert.ok(findById(view, "gch-detail-header"), "the drawer stays open beside it");
    };
    client.toggleSearchModePanel(host.cx);
    check("gch-search-mode-popup", "gch-search-mode", "gch-mode-panel");
    assert.equal(findById(findById(bodyOf(client, host), "gch-search-branches-popup"), "gch-branch-panel"), null);

    client.toggleSearchBranchPanel(host.cx);
    assert.equal(client.search.modeOpen, false);
    check("gch-search-branches-popup", "gch-search-branches", "gch-branch-panel");
    assert.equal(findById(bodyOf(client, host), "gch-mode-panel"), null, "one panel at a time");

    client.closeSearchPanels(host.cx);
    assert.equal(findById(bodyOf(client, host), "gch-branch-panel"), null);
  } finally {
    host.shutdown();
  }
});

test("content searches wait for Enter; the other modes run as the query rests", async () => {
  const { client, host, backend } = newClient({ searchTotal: 3 });
  try {
    assert.equal(await host.settle(), true);
    // Pick content through the mode panel.
    client.toggleSearchModePanel(host.cx);
    const panel = bodyOf(client, host);
    assert.equal(findById(panel, "gch-mode-content-s") != null, true);
    findById(panel, "gch-mode-content-s").attrs.on_click({}, host.cx);
    assert.equal(client.search.mode, "content");

    type(client, host, "needle");
    await host.settle({ quietMs: 400 });
    assert.deepEqual(backend.searchCalls, [], "content never runs from a keystroke");

    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(backend.searchCalls.length, 1);
    assert.equal(backend.searchCalls[0].query.pick, "s");
    assert.equal(backend.searchCalls[0].query.mode, "content");
    assert.equal(backend.searchCalls[0].query.text, "needle");

    // -G runs through the picker too.
    client.toggleSearchModePanel(host.cx);
    findById(bodyOf(client, host), "gch-mode-content-g").attrs.on_click({}, host.cx);
    assert.equal(client.search.pick, "g");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(backend.searchCalls.at(-1).query.pick, "g");

    // A resting message search runs on its own.
    client.setSearchMode("message", host.cx);
    type(client, host, "rested");
    assert.equal(await host.settle({ quietMs: 500 }), true);
    assert.equal(backend.searchCalls.at(-1).query.mode, "message");
    assert.equal(backend.searchCalls.at(-1).query.text, "rested");
  } finally {
    host.shutdown();
  }
});

test("one search at a time: a read in flight coalesces the newer query", async () => {
  const { client, host, backend } = newClient({ searchTotal: 10, searchDelay: 120 });
  try {
    assert.equal(await host.settle(), true);
    type(client, host, "first");
    enter(client, host);
    await sleep(20);
    // A second Enter while the first read flies cannot start another.
    enter(client, host);
    await sleep(20);
    assert.equal(backend.searchCalls.length, 1, "no second process while one runs");
    // The query moves; the first result must not land.
    type(client, host, "second");
    enter(client, host);
    assert.equal(await host.settle({ quietMs: 200 }), true);
    const texts = backend.searchCalls.map((call) => call.query.text);
    assert.deepEqual(texts, ["first", "second"], "the newer query ran once the read settled");
    assert.equal(backend.searchCalls[0].query.text, "first", "the dropped read still ran its process");
  } finally {
    host.shutdown();
  }
});

test("a changed query drops the results of the read that landed late", async () => {
  const { client, host, backend } = newClient({ searchTotal: 10, searchDelay: 150 });
  try {
    assert.equal(await host.settle(), true);
    type(client, host, "slow");
    enter(client, host);
    await sleep(10);
    type(client, host, "quick");
    enter(client, host);
    assert.equal(await host.settle({ quietMs: 200 }), true);
    // Only the newest query's result is on screen; the older read's result
    // was dropped by its key.
    assert.equal(backend.searchCalls.at(-1).query.text, "quick");
    assert.equal(client.search.text.trim(), "quick");
    assert.equal(client.search.results.length, 10);
    // Both reads happened (exec cannot cancel); neither's result crossed.
    assert.equal(backend.searchCalls.length, 2);
  } finally {
    host.shutdown();
  }
});

test("a timeout says so in its own words; an error is shown as one", async () => {
  const { client, host, backend } = newClient({ searchTotal: 10 });
  try {
    assert.equal(await host.settle(), true);
    backend.searchFailures = 1;
    backend.searchError = "gitstave: command timed out after 30 seconds";
    type(client, host, "slow blob walk");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(client.search.timedOut, true);
    assert.equal(client.search.error, null);
    const view = bodyOf(client, host);
    assert.equal(findByText(view, "searching\u2026") != null, false);
    assert.ok(containsText(view, "30 s limit"), "the timeout is said in the toolbar");
    // The search is not stuck: a narrowed query runs again.
    backend.searchTotal = 5;
    type(client, host, "narrowed");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(client.search.timedOut, false);
    assert.equal(client.search.results.length, 5);

    // A plain failure is the error line, not the timeout.
    backend.searchFailures = 1;
    backend.searchError = "fatal: bad object";
    type(client, host, "broken");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(client.search.error, "fatal: bad object");
    assert.equal(client.search.timedOut, false);
  } finally {
    host.shutdown();
  }
});

test("the branch scope picker passes the picked branches to the read", async () => {
  const { client, host, backend } = newClient({ searchTotal: 4 });
  try {
    assert.equal(await host.settle(), true);
    // The snapshot's refs are the options; the current branch is offered.
    client.history.snapshot.refs = [{ name: "feature", kind: "branch", sha: hash(1), head: false }];
    type(client, host, "scoped");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.searchCalls[0].query.refs, [], "unpicked searches run over HEAD");

    client.toggleSearchBranchPanel(host.cx);
    const panel = bodyOf(client, host);
    const row = findById(panel, "gch-branch-feature");
    assert.ok(row, "the snapshot's branch is offered");
    clickListRow(panel, "gch-branch-feature", host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.searchCalls.at(-1).query.refs, ["feature"]);

    // A second branch joins the scope; the panel stays open for exactly that.
    client.repo.branch = "release";
    const open = bodyOf(client, host);
    assert.ok(findById(open, "gch-branch-release"), "the current branch is offered too");
    clickListRow(open, "gch-branch-release", host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.searchCalls.at(-1).query.refs.sort(), ["feature", "release"]);

    // "Just HEAD" clears the picked branches.
    const cleared = bodyOf(client, host);
    findById(cleared, "gch-branch-none").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.searchCalls.at(-1).query.refs, []);
  } finally {
    host.shutdown();
  }
});

test("the search field has a width of its own that fits its placeholder", async () => {
  const { client, host } = newClient({ searchTotal: 4 });
  try {
    assert.equal(await host.settle(), true);
    const box = findById(bodyOf(client, host), "gch-search-box");
    // Content sizing collapsed the box to its minimum and cut off
    // "Search commits...", so it needs a set width that shrinks only when
    // the pane is narrow.
    assert.equal(box.attrs.w, 260);
    assert.ok(box.attrs.min_w >= 150);
    assert.ok(box.calls.includes("flex_shrink_1"));
  } finally {
    host.shutdown();
  }
});

test("an empty or cleared query deactivates the search", async () => {
  const { client, host, backend } = newClient({ searchTotal: 4 });
  try {
    assert.equal(await host.settle(), true);
    type(client, host, "gone");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(client.search.active, true);

    // Clearing the field (the x button) drops the results without a read.
    const view = bodyOf(client, host);
    findById(view, "gch-search-box")._children.at(-1).attrs.on_click({}, host.cx);
    assert.equal(client.search.active, false);
    assert.equal(client.search.results, null);
    assert.equal(backend.searchCalls.length, 1);

    // An empty Enter does not start a read either.
    type(client, host, "");
    enter(client, host);
    await host.settle();
    assert.equal(backend.searchCalls.length, 1);
    assert.equal(client.search.active, false);
  } finally {
    host.shutdown();
  }
});


test("changing a content query keeps the results on screen, and branch or pick changes wait for Enter", async () => {
  const { client, host, backend } = newClient({ searchTotal: 4 });
  try {
    assert.equal(await host.settle(), true);
    client.setSearchMode("content", host.cx);
    type(client, host, "first");
    enter(client, host);
    assert.equal(await host.settle(), true);

    type(client, host, "second");
    assert.equal(client.search.results.length, 4);
    assert.ok(containsText(bodyOf(client, host), "Enter to search"), "what is shown is named as the old query's");
    client.setSearchPick("g", host.cx);
    client.toggleSearchBranch("feature", host.cx);
    assert.equal(await host.settle({ quietMs: 400 }), true);
    assert.equal(backend.searchCalls.length, 1);
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.searchCalls.at(-1).query, { mode: "content", pick: "g", text: "second", refs: ["feature"] });
  } finally {
    host.shutdown();
  }
});

test("clearing a search during pagination still waits for that read before starting another", async () => {
  const { client, host, backend } = newClient({ searchTotal: 80, searchDelay: 120 });
  try {
    assert.equal(await host.settle(), true);
    type(client, host, "first");
    enter(client, host);
    assert.equal(await host.settle(), true);
    client.askMore(host.cx);
    await sleep(25);
    assert.equal(backend.searchCalls.at(-1).offset, 50);
    client.clearSearch(host.cx);
    type(client, host, "second");
    enter(client, host);
    await sleep(25);
    assert.equal(backend.searchCalls.length, 2);
    assert.equal(await host.settle({ quietMs: 200 }), true);
    assert.equal(backend.searchCalls.length, 3);
    assert.equal(backend.searchCalls.at(-1).query.text, "second");
    assert.equal(client.search.results.length, 50);
  } finally {
    host.shutdown();
  }
});

test("search over a held graph renders live results and Escape restores the held graph", async () => {
  const { client, host, backend } = newClient({ searchTotal: 3 });
  try {
    assert.equal(await host.settle(), true);
    backend.snapshotDelay = 350;
    client.setScope("current", host.cx);
    assert.ok(client.heldHistory);
    type(client, host, "widget");
    enter(client, host);
    await sleep(45);
    const results = findById(bodyOf(client, host), client.ids.search);
    assert.ok(results);
    results.attrs.on_item_click(hash(1), host.cx);
    assert.equal(client.search.selected, hash(1), "the displayed result is interactive");
    assert.equal(client.history.selected, hash(1), "the result owns the live drawer");
    assert.equal(client.heldHistory.history.selected, null, "the graph stays separate");
    client.clearSearch(host.cx);
    assert.ok(client.heldHistory);
    assert.ok(findById(bodyOf(client, host), client.ids.history));
    assert.equal(await host.settle(), true);
    assert.equal(client.heldHistory, null);
    assert.ok(findById(bodyOf(client, host), client.ids.history));
  } finally {
    host.shutdown();
  }
});

test("search results support two-commit comparison and a larger batch", async () => {
  const { client, host } = newClient({ searchTotal: 6 });
  try {
    assert.equal(await host.settle(), true);
    type(client, host, "widget");
    enter(client, host);
    assert.equal(await host.settle(), true);
    const pick = (number, control) => {
      client.lastMods = { control };
      findById(bodyOf(client, host), client.ids.search).attrs.on_item_click(hash(number), host.cx);
    };
    pick(3, false);
    pick(1, true);
    assert.deepEqual(client.history.pair, { from: hash(3), to: hash(1) });
    pick(2, true);
    assert.equal(client.history.pair, null);
    client.openHistoryRowMenuForKeyboard(host.cx);
    assert.deepEqual(client.rowMenu.marks, [hash(1), hash(2), hash(3)]);
    client.menuAction("cherry", host.cx);
    assert.deepEqual(client.rowAsk.shas, [hash(3), hash(2), hash(1)]);
    assert.equal(await host.settle(), true);
  } finally {
    host.shutdown();
  }
});

const listed = (client, host) => {
  const view = bodyOf(client, host);
  return findById(view, client.ids.search) ? "results" : findById(view, client.ids.history) ? "graph" : "empty";
};

test("typing never blanks the list: the graph, then each result, stays until the next first page", async () => {
  const { client, host, backend } = newClient({ searchTotal: 5 });
  try {
    assert.equal(await host.settle(), true);
    const gates = [];
    backend.searchGate = () => new Promise((resolve) => gates.push(resolve));
    const land = async () => { gates.shift()(); await sleep(30); };
    type(client, host, "a");
    assert.equal(listed(client, host), "graph");
    assert.ok(containsText(bodyOf(client, host), "searching\u2026"), "the rest before the read is busy too");
    enter(client, host);
    await sleep(20);
    assert.equal(listed(client, host), "graph");
    assert.ok(containsText(bodyOf(client, host), "searching\u2026"));
    await land();
    assert.equal(listed(client, host), "results");
    assert.equal(containsText(bodyOf(client, host), "searching\u2026"), false);
    for (const text of ["ab", "abc"]) {
      type(client, host, text);
      assert.equal(listed(client, host), "results");
      enter(client, host);
      await sleep(20);
      assert.equal(listed(client, host), "results");
      assert.ok(containsText(bodyOf(client, host), "searching\u2026"));
      await land();
      assert.equal(listed(client, host), "results");
    }
    // No results is a result: it replaces the rows, and only once it is known.
    backend.searchTotal = 0;
    type(client, host, "abcd");
    enter(client, host);
    await sleep(20);
    assert.equal(listed(client, host), "results");
    await land();
    assert.equal(listed(client, host), "empty");
    assert.ok(containsText(bodyOf(client, host), "\u201Cabcd\u201D"));
    // While the next one is read the message keeps naming its own query.
    type(client, host, "abcde");
    assert.ok(containsText(bodyOf(client, host), "\u201Cabcd\u201D"));
    // An emptied field goes straight back to the graph.
    type(client, host, "");
    assert.equal(listed(client, host), "graph");
    assert.equal(client.search.results, null);
  } finally { host.shutdown(); }
});

test("held rows act on the commit that is drawn, and a kept selection survives the new result", async () => {
  const { client, host, backend } = newClient({ searchTotal: 5 });
  try {
    assert.equal(await host.settle(), true);
    const graph = findById(bodyOf(client, host), client.ids.history);
    type(client, host, "one");
    enter(client, host);
    assert.equal(await host.settle(), true);
    // A click the graph's frame still delivers, after the results replaced it.
    graph.attrs.on_item_click(hash(70), host.cx);
    assert.equal(client.search.selected, null);
    assert.equal(client.history.selected, null);

    const old = findById(bodyOf(client, host), client.ids.search);
    let open;
    backend.searchGate = () => new Promise((resolve) => { open = resolve; });
    type(client, host, "two");
    enter(client, host);
    await sleep(20);
    old.attrs.on_item_click(hash(4), host.cx);
    assert.equal(client.history.selected, hash(4), "the drawn commit is picked");
    open();
    await sleep(60);
    assert.equal(client.search.selected, hash(4), "it is in the new result, so it stays");
    assert.equal(client.history.details.sha, hash(4));

    type(client, host, "three");
    enter(client, host);
    await sleep(20);
    assert.equal(client.history.selected, hash(4));
    backend.searchTotal = 2;
    open();
    await sleep(60);
    assert.equal(client.history.selected, null, "a commit the new result lacks closes");
    old.attrs.on_item_click(hash(4), host.cx);
    assert.equal(client.history.selected, null, "a late click on a gone row does nothing");

    // Paging belongs to the rows' own query: held rows never page.
    backend.searchTotal = 80;
    type(client, host, "four");
    enter(client, host);
    await sleep(20);
    open();
    await sleep(60);
    const calls = backend.searchCalls.length;
    const more = findById(bodyOf(client, host), client.ids.search);
    type(client, host, "five");
    more.attrs.on_item_click("__more", host.cx);
    await sleep(20);
    assert.equal(backend.searchCalls.length, calls);
    client.clearSearch(host.cx);
    const pages = backend.pageCalls.length;
    more.attrs.on_item_click("__more", host.cx);
    await sleep(20);
    assert.equal(backend.pageCalls.length, pages, "the results' last row never pages the graph");
  } finally { host.shutdown(); }
});

test("a failed search replaces the held rows and says so; a failed page keeps its rows", async () => {
  const { client, host, backend } = newClient({ searchTotal: 80 });
  try {
    assert.equal(await host.settle(), true);
    type(client, host, "works");
    enter(client, host);
    assert.equal(await host.settle(), true);
    backend.searchError = "fatal: bad object";
    backend.searchFailures = 1;
    client.askMore(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(listed(client, host), "results");
    assert.ok(containsText(bodyOf(client, host), "fatal: bad object"));
    backend.searchFailures = 1;
    type(client, host, "broken");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.equal(listed(client, host), "empty");
    assert.ok(containsText(bodyOf(client, host), "The search failed"));
    // The first search of all can fail too, over the graph.
    client.clearSearch(host.cx);
    backend.searchFailures = 1;
    backend.searchError = "timed out";
    type(client, host, "slow");
    enter(client, host);
    assert.equal(await host.settle(), true);
    assert.ok(containsText(bodyOf(client, host), "The search was too slow"));
    // So does one whose answer never comes.
    client.clearSearch(host.cx);
    backend.searchGate = () => new Promise(() => {});
    type(client, host, "lost");
    enter(client, host);
    await sleep(30);
    assert.equal(listed(client, host), "graph");
    client.searchRead.started -= 60_000;
    client.housekeeping(host.cx);
    assert.ok(containsText(bodyOf(client, host), "The search was too slow"));
    assert.equal(containsText(bodyOf(client, host), "searching\u2026"), false);
  } finally { host.shutdown(); }
});

test("reopening the same repository mid-search runs the search again", async () => {
  const { client, host, backend } = newClient({ searchTotal: 5 });
  try {
    assert.equal(await host.settle(), true);
    backend.searchDelay = 150;
    type(client, host, "kept");
    enter(client, host);
    await sleep(20);
    client.openPath(host.cx, client.repo.root);
    assert.equal(await host.settle({ quietMs: 600 }), true);
    assert.equal(client.search.results?.length, 5);
    assert.equal(containsText(bodyOf(client, host), "searching\u2026"), false);
  } finally { host.shutdown(); }
});

test("the branch picker is a filtered virtual list that works at thousands of branches", async () => {
  const { client, host, bench, backend } = newClient({ searchTotal: 4 });
  try {
    assert.equal(await host.settle(), true);
    client.history.snapshot.refs = Array.from({ length: 5000 }, (_, i) => ({ name: "topic-" + i, kind: "branch", sha: hash(i) }));
    let focused = 0;
    client.searchBranchField.focus = () => { focused++; };
    client.toggleSearchBranchPanel(host.cx);
    assert.equal(focused, 1, "the filter takes the keyboard");
    const lists = () => {
      bench.virtualLists.length = 0;
      bodyOf(client, host);
      return bench.virtualLists.find(({ id }) => id === "gch-branch-list");
    };
    assert.equal(lists().count, 5001);
    assert.ok(lists().built < 60);
    const filter = (text) => {
      client.searchBranchField.set(text);
      for (const fn of client.searchBranchField._events.change) fn({}, host.cx);
    };
    filter("TOPIC-499");
    assert.equal(lists().count, 11);
    type(client, host, "scoped");
    enter(client, host);
    assert.equal(await host.settle(), true);
    clickListRow(bodyOf(client, host), "gch-branch-topic-4990", host.cx);
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.searchCalls.at(-1).query.refs, ["topic-4990"]);
    filter("nothing here");
    assert.ok(containsText(bodyOf(client, host), "No branches match"));
    // The field's focus keeps History's shortcuts away, and Escape closes the panel.
    for (const fn of client.searchBranchField._events.focus) fn({}, host.cx);
    let jumped = false;
    client.commitSearch.focus = () => { jumped = true; };
    client.keyDown({ key: "/", keystroke: "/", modifiers: {} }, host.cx);
    assert.equal(jumped, false);
    client.keyDown({ key: "escape", keystroke: "escape", modifiers: {} }, host.cx);
    assert.equal(client.search.branchesOpen, false);
    assert.equal(client.inputFocused, false);
    assert.equal(client.search.text, "scoped", "the search itself stays");
    client.toggleSearchBranchPanel(host.cx);
    assert.equal(lists().count, 5001, "a reopened picker starts unfiltered");
  } finally { host.shutdown(); }
});
