// The graph on screen stays until its replacement has loaded, and is swapped
// in one go with its selection, drawer and scroll position: switches of
// worktree, space and scope, cache misses, failures, and the saved copies the
// next start paints from. Every frame in between is drawn and checked, by
// sampling the body while the reads are delayed.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

import { clearStorage, Host, makeBench, sleep } from "./stubs/ui/host.mjs";
import { historySnapshot } from "./stubs/ui/fake-history.mjs";

register(new URL("./stubs/ui-hooks.mjs", import.meta.url));

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const load = (name) => import(pathToFileURL(path.join(MOD_ROOT, "ui", name)).href);
const Gitstave = (await load("app.js")).default;
const cache = await load("cache.js");

const ROW = 26;
const hash = (n) => n.toString(16).padStart(40, "0");
const HOME = "D:/fixture/repo", COMMON = `${HOME}/.git`, LINKED = "D:/fixture/wt";

// A linked checkout of the fixture's repository, and another repository.
const linked = () => ({
  root: LINKED, gitDir: `${COMMON}/worktrees/wt`, commonDir: COMMON, name: "wt",
  branch: "feature", head: hash(40), bare: false,
});
const other = (root = "D:/other") => ({
  root, gitDir: `${root}/.git`, commonDir: `${root}/.git`, name: "other", branch: "main", head: hash(9), bare: false,
});

async function open() {
  const backend = { total: 400, pageSize: 100, signatureVersion: 1, snapshotCalls: 0, pageCalls: [], changesCalls: 0 };
  globalThis.__gcBackend = backend;
  delete globalThis.__herdrGitstaveCacheV2;
  clearStorage();
  const bench = makeBench(HOME, { exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const host = new Host(bench);
  const client = new Gitstave();
  client.init({ folder: HOME }, host.cx);
  assert.equal(await host.settle(), true);
  assert.equal(client.history.loaded, true);
  bench.virtualRange = { start: 0, end: 3 };
  return { client, host, bench, backend };
}

const find = (node, id) => {
  if (node?.attrs?.id === id) return node;
  for (const child of node?._children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
};
const body = ({ client, host }) => client.body(client.colors, "mono", host.cx);
const listShows = (s) => Boolean(find(body(s), s.client.ids.history));
const drawerShows = (s) => Boolean(find(body(s), "gch-detail-header"));

// Draws every few milliseconds until `done`, and says what each frame showed.
async function watchFrames(s, done, timeout = 4000) {
  const frames = [], start = Date.now();
  for (;;) {
    frames.push({ list: listShows(s), drawer: drawerShows(s), held: Boolean(s.client.heldHistory) });
    if (done()) return frames;
    assert.ok(Date.now() - start < timeout, "the replacement never loaded");
    await sleep(4);
  }
}
const moved = (s, root) => () => s.client.validated && !s.client.resolving && s.client.repo?.root === root
  && s.client.history.loaded && !s.client.historyBusy;

const follow = (s, cwd, id = "space") => {
  s.bench.space = { id, folder: cwd };
  s.bench.focus = { space: id, terminal: `t-${cwd}`, cwd };
  assert.equal(s.client.syncSpace(s.host.cx), true);
};
const select = async (s, i) => {
  s.client.selectCommit(hash(i), s.host.cx);
  assert.equal(await s.host.settle(), true);
  assert.equal(s.client.history.details?.sha, hash(i));
};
const slow = (backend) => Object.assign(backend, { resolveDelay: 40, snapshotDelay: 60 });
const noBlank = (frames) => assert.equal(frames.filter((f) => !f.list).length, 0, "every frame draws the commit list");

async function scenario(run) {
  const s = await open();
  try {
    await run(s);
    assert.deepEqual(s.bench.errors, []);
  } finally {
    s.host.shutdown();
  }
}

test("following a terminal into a sibling worktree never blanks the graph and keeps the drawer, pages and scroll", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    client.askMore(host.cx);
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, 200);
    await select(s, 150);
    const details = client.history.details;
    client.historyScroll.pos = { x: 0, y: 140 * ROW };
    client.historyScroll.calls.length = 0;
    const detailReads = backend.detailsCalls.length;

    slow(backend);
    backend.resolveResult = linked();
    backend.signatureVersion = 2;
    follow(s, LINKED);
    const frames = await watchFrames(s, moved(s, LINKED));
    noBlank(frames);
    assert.ok(frames.every((f) => f.drawer));
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, 200);
    assert.equal(client.history.selected, hash(150));
    assert.equal(client.history.details, details);
    assert.equal(backend.detailsCalls.length, detailReads);
    assert.deepEqual(client.historyScroll.calls, []);
    assert.equal(client.heldHistory, null);
    assert.equal(backend.snapshotOptions.at(-1).count, 200);
  }));

test("a terminal moving into a subfolder of the same checkout keeps everything on screen", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    await select(s, 7);
    const details = client.history.details;
    slow(backend);
    backend.resolveResult = { root: HOME, gitDir: COMMON, commonDir: COMMON, name: "fixture", branch: "main", head: hash(399), bare: false };
    follow(s, `${HOME}/src`);
    noBlank(await watchFrames(s, moved(s, HOME)));
    assert.equal(await host.settle(), true);
    assert.equal(client.history.details, details);
    assert.equal(client.history.selected, hash(7));
  }));

test("drawer reads dropped by the switch are read again: details and a comparison", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    backend.detailsDelay = 60;
    client.selectCommit(hash(5), host.cx);
    await sleep(20);
    assert.equal(client.history.detailsLoading, true);
    backend.resolveResult = linked();
    follow(s, LINKED);
    assert.equal(await host.settle(), true);
    assert.equal(client.history.detailsLoading, false);
    assert.equal(client.history.details?.sha, hash(5));

    backend.compareDelay = 60;
    client.controlCommitClicked(hash(8), host.cx);
    assert.deepEqual([client.history.pair.from, client.history.pair.to], [hash(5), hash(8)]);
    assert.equal(client.history.compareLoading, true);
    backend.resolveResult = null;
    follow(s, HOME);
    assert.equal(await host.settle(), true);
    assert.deepEqual([client.history.pair.from, client.history.pair.to], [hash(5), hash(8)]);
    assert.equal(client.history.compareLoading, false);
    assert.equal(client.history.compare?.to, hash(8));
  }));

test("picking a worktree keeps the graph and drawer, and marks the new HEAD", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    client.history.commits = client.history.commits.map((c, i) => i === 40
      ? { ...c, refs: [{ name: "feature", kind: "branch", head: false }] } : c);
    await select(s, 12);
    const details = client.history.details;
    client.worktrees = [{ path: LINKED, branch: "feature", head: hash(40), name: "wt" }];
    slow(backend);
    backend.resolveResult = linked();
    client.selectWorktree(LINKED, host.cx);
    assert.equal(client.history.commits[40].head, true);
    assert.equal(client.history.details, details);
    const frames = await watchFrames(s, moved(s, LINKED));
    noBlank(frames);
    assert.ok(frames.every((f) => f.drawer));
  }));

test("a space of an unseen repository shows the old graph until its first page, then starts at the top", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    await select(s, 30);
    client.historyScroll.pos = { x: 0, y: 25 * ROW };
    client.historyScroll.calls.length = 0;
    slow(backend);
    backend.resolveResult = other();
    follow(s, "D:/other", "second");
    const frames = await watchFrames(s, moved(s, "D:/other"));
    noBlank(frames);
    assert.equal(frames.at(-1).held, false);
    assert.equal(client.history.snapshot.root, "D:/other");
    assert.equal(client.history.selected, null);
    assert.deepEqual(client.historyScroll.calls.map((c) => [c.index, c.align]), [[0, "top"]]);

    // Back again: the remembered selection and the row it was left at.
    client.historyScroll.pos = { x: 0, y: 0 };
    backend.resolveResult = null;
    backend.resolveDelay = 0;
    follow(s, HOME);
    assert.equal(await host.settle(), true);
    assert.equal(client.history.selected, hash(30));
    assert.deepEqual([client.historyScroll.calls.at(-1).index, client.historyScroll.calls.at(-1).align], [25, "top"]);
  }));

test("the held graph is inert: its rows, drawer and paging reach nothing", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    await select(s, 3);
    slow(backend);
    backend.resolveResult = other();
    follow(s, "D:/other", "second");
    const held = client.heldHistory;
    assert.ok(held);
    const view = body(s);
    const list = find(view, client.ids.history);
    const calls = backend.detailsCalls.length;
    list.attrs.on_item_click(hash(9), host.cx);
    list.attrs.on_item_click("__more", host.cx);
    list.attrs.on_item_secondary_click(hash(9), { position: { x: 1, y: 1 }, bounds: { x: 0, y: 0, width: 9, height: 9 } }, host.cx);
    find(view, "gch-detail-close").attrs.on_click({}, host.cx);
    assert.equal(client.heldHistory, held);
    assert.equal(held.history.selected, hash(3));
    assert.ok(held.history.details);
    assert.equal(client.history.selected, null);
    assert.equal(client.rowMenu, null);
    assert.equal(backend.pageCalls.length, 0);
    assert.equal(await host.settle(), true);
    assert.equal(backend.detailsCalls.length, calls);
    assert.equal(cache.historySelection(HOME, "all").selected, hash(3));
  }));

test("a switch replaced by another before it loaded keeps the first graph up and forgets no selection", () =>
  scenario(async (s) => {
    const { client, backend } = s;
    await select(s, 4);
    slow(backend);
    cache.patchHistorySelection("D:/b", "all", { selected: hash(2), parent: null });
    backend.resolveResult = other("D:/b");
    follow(s, "D:/b", "b");
    await sleep(70); // resolved, its history still being read
    assert.equal(client.repo?.root, "D:/b");
    assert.equal(client.history.loaded, false);
    backend.resolveResult = other("D:/c");
    follow(s, "D:/c", "c");
    const frames = await watchFrames(s, moved(s, "D:/c"));
    noBlank(frames);
    assert.ok(frames[0].held);
    assert.equal(client.history.snapshot.root, "D:/c");
    assert.equal(cache.historySelection("D:/b", "all").selected, hash(2));
  }));

test("a scope without a cached table keeps the old one until the read arrives", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    await select(s, 20);
    const details = client.history.details;
    client.historyScroll.pos = { x: 0, y: 15 * ROW };
    slow(backend);
    client.setScope("current", host.cx);
    const frames = await watchFrames(s, () => client.history.loaded && !client.historyBusy);
    noBlank(frames);
    assert.ok(frames.every((f) => f.drawer));
    assert.equal(client.history.snapshot.scope, "current");
    assert.equal(client.history.selected, hash(20));
    assert.equal(client.history.details, details);

    // The toggle works from a held frame too.
    delete globalThis.__herdrGitstaveCacheV2;
    clearStorage();
    client.setScope("all", host.cx);
    assert.ok(client.heldHistory);
    find(body(s), "gch-current").attrs.on_click({}, host.cx);
    assert.equal(client.scope, "current");
    noBlank(await watchFrames(s, () => client.history.loaded && !client.historyBusy));
    assert.equal(client.history.snapshot.scope, "current");
    assert.equal(client.history.selected, hash(20));
    assert.equal(client.heldHistory, null);
  }));

test("a sibling in the current scope waits for its own table instead of adopting the other branch's", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    client.setScope("current", host.cx);
    assert.equal(await host.settle(), true);
    slow(backend);
    backend.resolveResult = linked();
    follow(s, LINKED);
    await sleep(70);
    assert.equal(client.repo?.root, LINKED);
    assert.equal(client.history.loaded, false);
    assert.ok(client.heldHistory);
    noBlank(await watchFrames(s, moved(s, LINKED)));
  }));

test("a refresh that moves the commit in the top row scrolls with it; at the very top it does not", () =>
  scenario(async (s) => {
    const { client, host, backend } = s;
    const next = async (version, added) => {
      backend.signatureVersion = version;
      const snapshot = await historySnapshot(client.repo, "all", { count: client.history.commits.length });
      const fresh = Array.from({ length: added }, (_, i) => ({ ...snapshot.commits[0], hash: hash(0xf000 + version * 100 + i) }));
      return { ...snapshot, commits: [...fresh, ...client.history.commits], rows: [...fresh.map(() => ({ lane: 0, segments: [] })), ...client.history.rows] };
    };
    await select(s, 12);
    client.historyScroll.calls.length = 0;
    client.historyScroll.pos = { x: 0, y: 10 * ROW + 3 };
    client.applyHistorySnapshot(await next(2, 4));
    assert.deepEqual(client.historyScroll.calls.map((c) => [c.index, c.align]), [[14, "top"]]);
    assert.equal(client.history.selected, hash(12));
    client.historyScroll.calls.length = 0;
    client.historyScroll.pos = { x: 0, y: 0 };
    client.applyHistorySnapshot(await next(3, 2));
    assert.deepEqual(client.historyScroll.calls, []);
    assert.equal(await host.settle(), true);
  }));

test("a failed read, a hung read and a space without a folder end the held graph", () =>
  scenario(async (s) => {
    const { client, backend, host } = s;
    backend.resolveResult = other();
    backend.snapshotGate = () => Promise.reject(new Error("git log broke"));
    follow(s, "D:/other", "second");
    assert.ok(client.heldHistory);
    assert.equal(await host.settle(), true);
    assert.equal(client.heldHistory, null);
    assert.equal(client.history.error, "git log broke");
    assert.equal(listShows(s), false);

    backend.snapshotGate = null;
    backend.resolveResult = null;
    follow(s, HOME);
    assert.equal(await host.settle(), true);
    assert.equal(listShows(s), true);
    let release;
    backend.snapshotGate = () => new Promise((resolve) => { release = resolve; });
    backend.resolveResult = other("D:/hung");
    follow(s, "D:/hung", "hung");
    await sleep(60);
    assert.ok(client.heldHistory);
    client.recoverStuckReads(Date.now() + 181000);
    assert.equal(client.heldHistory, null);
    backend.snapshotGate = null;
    release();

    backend.resolveResult = null;
    follow(s, HOME);
    assert.equal(await host.settle(), true);
    s.bench.space = { id: "none", folder: "" };
    s.bench.focus = { space: "none", terminal: null, cwd: null };
    client.syncSpace(host.cx);
    assert.equal(client.heldHistory, null);
    assert.equal(listShows(s), false);
  }));

// ------------------------------------------------- the copies a start paints

const state = (version) => ({
  snapshot: { signature: `v2\0all\0main\0${hash(1)}\0r${version}`, head: hash(1), branch: "main", commonDir: COMMON },
  commits: [{ hash: hash(version), refs: [] }], rows: [{ lane: 0, segments: [] }], width: 1, nextOffset: 1, hasMore: false,
});
const saved = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
const reset = () => { delete globalThis.__herdrGitstaveCacheV2; clearStorage(); };

test("rewriting the newest graph does not evict it, so a switch back still finds it", () => {
  reset();
  // A start loads the newest graph first and older ones after it. Saving a
  // page to the newest then found it in the oldest place.
  for (const v of [3, 1, 2]) {
    cache.putHistory(COMMON, HOME, "all", state(v));
    if (v === 3) globalThis.__kept = [...globalThis.__herdrGitstaveCacheV2.history];
  }
  const map = globalThis.__herdrGitstaveCacheV2.history, rest = [...map];
  map.clear();
  for (const [k, v] of [...globalThis.__kept, ...rest]) map.set(k, v);
  delete globalThis.__kept;
  cache.putHistory(COMMON, HOME, "all", state(3));
  assert.equal(cache.sharedHistory(COMMON, "all")?.commits[0].hash, hash(3));
});

test("saved graphs nothing can load are swept, other versions' entries too, and the newest still opens", () => {
  reset();
  localStorage.setItem("gitstave.v0.history.old", "x");
  localStorage.setItem("somebody.else", "x");
  for (let i = 1; i <= 30; i++) cache.putHistory(COMMON, HOME, "all", state(i));
  const graphs = () => saved().filter((k) => /^gitstave\.v\d+\.history\./.test(k));
  for (let i = 0; i < 50; i++) cache.sweepStorage();
  assert.equal(graphs().length, 2);
  assert.ok(!saved().includes("gitstave.v0.history.old"));
  assert.ok(saved().includes("somebody.else"));
  // Done until a graph is put again.
  localStorage.setItem("gitstave.v0.history.old", "x");
  cache.sweepStorage();
  assert.ok(saved().includes("gitstave.v0.history.old"));
  cache.putHistory(COMMON, HOME, "all", state(31));
  cache.sweepStorage();
  assert.ok(!saved().includes("gitstave.v0.history.old"));
  delete globalThis.__herdrGitstaveCacheV2;
  assert.equal(cache.sharedHistory(COMMON, "all")?.commits[0].hash, hash(31));
});

test("a sweep stops after its slice and the next one carries on", () => {
  reset();
  for (let i = 0; i < 20; i++) localStorage.setItem(`gitstave.v0.history.${i}`, "x");
  const left = () => saved().filter((k) => k.startsWith("gitstave.v0.")).length;
  const now = Date.now, remove = localStorage.removeItem;
  let clock = now();
  Date.now = () => clock;
  localStorage.removeItem = (key) => { clock += 15; remove(key); };
  try {
    cache.sweepStorage();
    assert.equal(left(), 18);
    for (let i = 0; i < 9; i++) cache.sweepStorage();
    assert.equal(left(), 0);
  } finally {
    Date.now = now;
    localStorage.removeItem = remove;
  }
});

test("the one-second tick sweeps", () =>
  scenario(async () => {
    localStorage.setItem("gitstave.v0.history.old", "x");
    globalThis.__herdrGitstaveCacheV2.swept = false;
    await sleep(1100);
    assert.ok(!saved().includes("gitstave.v0.history.old"));
  }));

test("an older version's cache, in memory and in a full store, is harmless and its room is used", async () => {
  reset();
  const base = `${COMMON.toLowerCase()}|all`, signature = state(7).snapshot.signature;
  // What v2 left: full signatures as keys, plain strings in `latest`.
  globalThis.__herdrGitstaveCacheV2 = {
    hydrated: true, history: new Map([[`${base}|${signature}`, state(7)]]), latest: new Map([[base, signature], ["d:/other/.git|all", "v1-other"]]),
    selections: new Map([[`${HOME}|all`, { selected: hash(7) }]]), changes: new Map(), worktrees: new Map(),
    reposByCwd: new Map([[HOME.toLowerCase(), { root: HOME, gitDir: COMMON, commonDir: COMMON, branch: "main", head: hash(1) }]]),
    reposByRoot: new Map(), lastRoot: HOME.toLowerCase(), roots: [],
  };
  for (let i = 0; i < 5; i++) localStorage.setItem(`gitstave.v2.history.${i}`, "x");
  const set = localStorage.setItem;
  localStorage.setItem = (key, value) => {
    if (saved().some((k) => k.startsWith("gitstave.v2."))) throw new Error("store is over the limit");
    set(key, value);
  };
  globalThis.__gcBackend = { total: 50, pageSize: 50, signatureVersion: 1, snapshotCalls: 0, pageCalls: [], changesCalls: 0 };
  const bench = makeBench(HOME, { exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  const host = new Host(bench), client = new Gitstave();
  try {
    client.init({ folder: HOME }, host.cx);
    assert.ok(!saved().some((k) => k.startsWith("gitstave.v2.")));
    assert.equal(await host.settle(), true);
    assert.equal(client.history.commits.length, 50);
    assert.deepEqual(bench.errors, []);
    assert.equal(cache.sharedHistory("D:/other/.git", "all"), null);
    // Saved whole: the next start opens it.
    delete globalThis.__herdrGitstaveCacheV2;
    assert.equal(cache.sharedHistory(COMMON, "all")?.commits.length, 50);
  } finally {
    host.shutdown();
    localStorage.setItem = set;
  }
});
