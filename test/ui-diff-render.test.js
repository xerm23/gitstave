// UI-layer tests for the diff pane's rendering work: the decoration pump that
// colours big diffs in short timer turns (all four diffs), the unchanged
// re-read that keeps the diff on screen as it is, and the pointer-to-row math
// under zoom. The real controller and views run under the stub host.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench } from "./stubs/ui/host.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const Gitstave = (await import(pathToFileURL(path.join(MOD_ROOT, "ui", "app.js")).href)).default;
const { DECO_SLICE, decoPending } = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "diff-rows.js")).href);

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

// ---- the decoration pump ---------------------------------------------------

const bigRows = (n) => Array.from({ length: n }, (_, i) => ({ kind: " ", number: i + 1, text: `const value${i} = ${i};` }));

test("the pump colours all four diffs in short turns, limits redraws and stops when done", async () => {
  const { client, host, bench } = newClient();
  const realNow = Date.now;
  try {
    assert.equal(await host.settle(), true);
    const n = DECO_SLICE * 3;
    const diffs = {
      changes: { path: "a.js", rows: bigRows(n) },
      history: { path: "b.js", rows: bigRows(n) },
      stash: { path: "c.js", rows: bigRows(n), loading: false },
      fileHistory: { path: "d.js", rows: bigRows(n) },
    };
    client.changes.diff = diffs.changes;
    client.history.diff = diffs.history;
    client.stashes = { ...client.stashes, diff: diffs.stash };
    client.fileHistory = { diff: diffs.fileHistory };
    const all = () => Object.values(diffs);
    assert.ok(all().every((d) => decoPending(d.rows, d.path)));

    // Every clock read costs 3 ms, so a turn does only a few calls' work.
    let now = 1e9;
    Date.now = () => (now += 3);
    const queued = [];
    host.cx.timer.after = (ms, fn) => { queued.push(fn); };
    const notifies = bench.notifies;
    client.pumpDeco(host.cx);
    assert.equal(queued.length, 1, "the first turn yields through a timer");
    assert.ok(all().some((d) => decoPending(d.rows, d.path)), "one turn does not finish everything");

    let turns = 1;
    while (queued.length) {
      assert.equal(queued.length, 1, "at most one chain");
      queued.shift()(host.cx);
      assert.ok(++turns < 500);
    }
    assert.ok(turns > 3);
    assert.ok(all().every((d) => !decoPending(d.rows, d.path)), "all four diffs are coloured");
    const redraws = bench.notifies - notifies;
    assert.ok(redraws >= 2, "a redraw while it ran and the final one");
    assert.ok(redraws < turns, "redraws are fewer than turns");
    assert.equal(client.decoChainAt, 0);

    // Nothing pending: no timer, no redraw.
    const after = bench.notifies;
    client.pumpDeco(host.cx);
    assert.equal(queued.length, 0);
    assert.equal(bench.notifies, after);
    assert.deepEqual(bench.errors, []);
  } finally {
    Date.now = realNow;
    host.shutdown();
  }
});

test("a chain stops on close and a chain that never turned is restarted by the tick", async () => {
  const { client, host } = newClient();
  const realNow = Date.now;
  try {
    assert.equal(await host.settle(), true);
    client.changes.diff = { path: "a.js", rows: bigRows(DECO_SLICE * 3) };
    let now = 1e9;
    Date.now = () => (now += 3);
    let queued = [];
    host.cx.timer.after = (ms, fn) => { queued.push(fn); };

    client.pumpDeco(host.cx);
    assert.equal(queued.length, 1);
    // An interrupted turn leaves its flag behind and never schedules the next
    // one. A tick right away leaves the chain alone...
    queued = [];
    client.pumpDeco(host.cx);
    assert.equal(queued.length, 0);
    // ...a tick more than a second later restarts it.
    now += 1100;
    client.pumpDeco(host.cx);
    assert.equal(queued.length, 1);

    // Closing ends the chain at its next turn.
    const turn = queued.shift();
    client.closed = true;
    turn(host.cx);
    assert.equal(queued.length, 0);
  } finally {
    Date.now = realNow;
    client.closed = false;
    host.shutdown();
  }
});

// ---- an unchanged re-read ---------------------------------------------------

const PATCH = [
  "diff --git a/p.txt b/p.txt", "index 1111111..2222222 100644", "--- a/p.txt", "+++ b/p.txt",
  "@@ -1,3 +1,3 @@", " one", "-two", "+TWO", " three",
].join("\n") + "\n";

async function openedClient() {
  const entry = { path: "p.txt", key: "unstaged:p.txt", code: "M" };
  const made = newClient({ changeGroups: { unstaged: [entry] }, diffText: PATCH });
  assert.equal(await made.host.settle(), true);
  made.client.setView("changes", made.host.cx);
  made.client.validated = true;
  made.client.openChangeDiffByKey(made.host.cx, entry.key);
  assert.equal(await made.host.settle(), true);
  assert.equal(made.client.changes.diff.rows.length, 5);
  return { ...made, entry };
}

test("an unchanged re-read keeps the rows, the hover and the selection and draws nothing", async () => {
  const { client, host, bench, entry } = await openedClient();
  try {
    const diff = client.changes.diff, rows = diff.rows;
    const select = { start: 2, end: 3 }, hover = { start: 0, end: 3 };
    client.diffSelect = select; client.diffHover = hover;
    const notifies = bench.notifies;
    client.openChangeDiffByKey(host.cx, entry.key, { force: true });
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.diff, diff);
    assert.equal(client.changes.diff.rows, rows);
    assert.equal(client.diffSelect, select);
    assert.equal(client.diffHover, hover);
    assert.equal(client.changes.diffLoading, false);
    assert.equal(client.changeDiffBusy, null);
    assert.equal(bench.notifies, notifies);
    assert.deepEqual(bench.errors, []);
  } finally {
    host.shutdown();
  }
});

test("a changed file or a changed note or kind refreshes the rows and clears the selection", async () => {
  const { client, host, bench, backend, entry } = await openedClient();
  try {
    const reread = async (change) => {
      const rows = client.changes.diff.rows;
      client.diffSelect = { start: 2, end: 3 }; client.diffHover = { start: 0, end: 3 };
      const notifies = bench.notifies;
      change();
      client.openChangeDiffByKey(host.cx, entry.key, { force: true });
      assert.equal(await host.settle(), true);
      assert.notEqual(client.changes.diff.rows, rows);
      assert.equal(client.diffSelect, null);
      assert.equal(client.diffHover, null);
      assert.ok(bench.notifies > notifies);
    };
    await reread(() => { backend.diffText = PATCH.replace("+TWO", "+TOO"); });
    assert.equal(client.changes.diff.rows[3].text, "TOO");
    await reread(() => { backend.diffExtra = { note: "Diff truncated." }; });
    assert.equal(client.changes.diff.note, "Diff truncated.");
    await reread(() => { backend.diffExtra = { note: "Diff truncated.", kind: "oversized" }; });
    assert.equal(client.changes.diff.kind, "oversized");
  } finally {
    host.shutdown();
  }
});

// ---- the pointer's row under zoom ------------------------------------------

test("diffRowAt divides the window pixels by the zoom once, with and without scroll", async () => {
  const { client, host, bench } = await openedClient();
  try {
    for (const zoom of [1, 1.1, 1.5]) {
      bench.settings.zoom = zoom;
      for (const scroll of [0, 40]) {
        client.changeDiffScroll.pos = { x: 0, y: scroll };
        // The middle of logical row r sits at (r * 20 + 10 - scroll) logical px.
        for (const r of [0, 1, 3]) {
          const logical = r * 20 + 10 - scroll;
          if (logical < 0) continue;
          assert.equal(client.diffRowAt({ local_position: { y: logical * zoom } }), r, `zoom ${zoom} scroll ${scroll} row ${r}`);
        }
        assert.equal(client.diffRowAt({ local_position: { y: (5 * 20 + 10 - scroll) * zoom } }), -1);
      }
    }
  } finally {
    client.changeDiffScroll.pos = { x: 0, y: 0 };
    host.shutdown();
  }
});


function findNode(node, id) {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

test("Changes diff controls re-read context and immediately block line writes while ignoring whitespace", async () => {
  const { client, host, backend, entry } = await openedClient();
  try {
    const body = () => client.body(client.colors, "mono", host.cx);
    findNode(body(), "gcc-diffopt-context").attrs.on_click({}, host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(backend.diffOptions.at(-1).context, 10);

    findNode(body(), "gcc-diffopt-whitespace").attrs.on_click({}, host.cx);
    client.diffSelect = { start: 2, end: 3 };
    assert.deepEqual(client.diffButtons(entry).map((button) => button.kind), ["copy"]);
    client.diffAction(host.cx, "stage");
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.diffOptions.at(-1), { ignoreWhitespace: true, context: 10 });
    assert.deepEqual(backend.lineWrites ?? [], []);
  } finally {
    host.shutdown();
  }
});

function hasText(node, text) {
  if (node?._children?.some((child) => typeof child === "string" && child.includes(text))) return true;
  return (node?._children ?? []).some((child) => typeof child === "object" && hasText(child, text));
}

test("a diff that is not UTF-8 hides the line pills and says why", async () => {
  const entry = { path: "l.txt", key: "unstaged:l.txt", code: "M" };
  const text = PATCH.replaceAll("p.txt", "l.txt").replace("+TWO", "+caf\uFFFD");
  const { client, host, backend } = newClient({ changeGroups: { unstaged: [entry] }, diffText: text });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    client.validated = true;
    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.diff.lossy, true);
    client.diffHover = { start: 0, end: 3 };
    assert.deepEqual(client.diffButtons(entry).map((button) => button.kind), []);
    const body = client.body(client.colors, "mono", host.cx);
    assert.equal(findNode(body, "gcc-diff-stage"), null);
    assert.ok(hasText(body, "not valid UTF-8"));
    client.diffSelect = { start: 2, end: 3 };
    client.diffAction(host.cx, "stage");
    assert.equal(await host.settle(), true);
    assert.deepEqual(backend.lineWrites ?? [], []);
    assert.match(client.lastMessage, /not valid UTF-8/);
  } finally {
    host.shutdown();
  }
});

test("a pair that differs only in its line ending draws a note", async () => {
  const entry = { path: "c.txt", key: "unstaged:c.txt", code: "M" };
  const text = PATCH.replaceAll("p.txt", "c.txt").replace("-two\n+TWO", "-two\n+two\r");
  const { client, host } = newClient({ changeGroups: { unstaged: [entry] }, diffText: text });
  try {
    assert.equal(await host.settle(), true);
    client.setView("changes", host.cx);
    client.openChangeDiffByKey(host.cx, entry.key);
    assert.equal(await host.settle(), true);
    assert.equal(client.changes.diff.rows[3].eol, "CRLF");
    assert.ok(hasText(client.body(client.colors, "mono", host.cx), "line ending CRLF"));
  } finally {
    host.shutdown();
  }
});

test("Changes diff finds changed lines, copies selected text and draws edits together in side view", async () => {
  const { client, host, bench } = await openedClient();
  try {
    const body = () => client.body(client.colors, "mono", host.cx);
    findNode(body(), "gcc-diffopt-find").attrs.on_click({}, host.cx);
    client.diffFindField.set("two");
    for (const fn of client.diffFindField._events.change) fn({}, host.cx);
    assert.deepEqual(client.diffFindMatches(), [2, 3]);
    const scrolled = [];
    client.changeDiffScroll.scroll_to_item = (i) => scrolled.push(i);
    client.diffFindJump(1, host.cx);
    assert.deepEqual(scrolled, [3]);

    client.diffPressed({ local_position: { y: 50 } }, host.cx);
    client.diffWindowMoved({ pressed_button: "left", local_position: { y: 70 } }, host.cx);
    client.diffWindowMoved({ local_position: { y: 70 } }, host.cx);
    client.diffAction(host.cx, "copy");
    assert.deepEqual(bench.clipboard, ["two\nTWO"]);

    findNode(body(), "gcc-diffopt-side").attrs.on_click({}, host.cx);
    const list = findNode(body(), client.ids.changeDiff);
    assert.equal(list._children.length, 4, "the removed and added lines share one row");
    assert.equal(list._children[2]._children.length, 2);
    assert.equal(list._children[2]._children[0].attrs.background, client.colors.selected, "removed matches are highlighted");
    assert.equal(list._children[2]._children[1].attrs.background, client.colors.selected, "added matches are highlighted");
    client.diffFindJump(-1, host.cx);
    assert.deepEqual(scrolled, [3, 2], "the find cursor maps to the paired row");
  } finally {
    host.shutdown();
  }
});
