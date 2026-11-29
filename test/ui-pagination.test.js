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

const HEADERS = 100;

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
