// The snapshot cache as a pure module: short history keys with the full
// signature compared before a hit is trusted (a hash collision reads as a
// miss), the v3 storage prefix ignoring everything v2 saved, and the changes
// blob's entry-count cap. No hooks, no host - a Map stands in for
// localStorage.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const MOD_ROOT = path.resolve(fileURLToPath(new URL("../mods/gitstave/", import.meta.url)));
const cache = await import(pathToFileURL(path.join(MOD_ROOT, "ui", "cache.js")).href);

// ui/cache.js mirrors snapshots into localStorage; a Map keeps each test clean.
const LS = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  writable: true,
  value: {
    getItem: (key) => (LS.has(key) ? LS.get(key) : null),
    setItem: (key, value) => { LS.set(key, String(value)); },
    removeItem: (key) => { LS.delete(key); },
    key: (index) => [...LS.keys()][index] ?? null,
    get length() { return LS.size; },
  },
});

// The cache's own hash (FNV-1a, base36), copied so the collision pair below
// can be checked to still collide: if the algorithm changes, pick a new pair
// rather than trusting this one.
function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

// Two different signatures that hash to the same short key (found once by
// brute force; the assertion above keeps the pair honest).
const NUL = "\x00";
const collisionFixture = (n) => ["v2", "all", "main", n.toString(16).padStart(40, "0"), `r${n}`].join(NUL);
const SIG_A = collisionFixture(39192);
const SIG_B = collisionFixture(39453);

function fresh() {
  delete globalThis.__herdrGitstaveCacheV2;
  LS.clear();
  return cache.hydrate();
}

// A small bootstrappable history state for one signature: ten commits, so the
// first-page blob is persisted under its short key.
const sig = (tag) => `v2${NUL}all${NUL}main${NUL}${"0".repeat(39)}1${NUL}${tag}`;
function historyState(signature) {
  const sha = (n) => (n + 1).toString(16).padStart(40, "0");
  const commits = Array.from({ length: 10 }, (_x, i) => ({ hash: sha(i), subject: `c${i}`, parents: [] }));
  return {
    snapshot: {
      scope: "all", root: "D:/x", commonDir: "D:/x/.git", head: sha(0), branch: "main",
      refs: [], tips: [sha(0)], pageSize: 100, empty: false, signature,
    },
    commits, rows: commits.map(() => ({ lane: 0, segments: [] })), width: 1,
    nextLanes: { width: 1, lanes: [] }, nextOffset: 10, hasMore: true,
  };
}

const lsKeys = (prefix) => [...LS.keys()].filter((k) => k.startsWith(prefix));
const parse = (key) => JSON.parse(LS.get(key));

test("history entries are keyed by a short hash; the persisted index holds only that hash", () => {
  fresh();
  const signature = sig("x");
  cache.putHistory("D:/x/.git", "D:/x", "all", historyState(signature));
  const hit = cache.sharedHistory("D:/x/.git", "all");
  assert.ok(hit, "the latest signature is a hit");
  assert.equal(hit.snapshot.signature, signature);
  // The persisted latest index keeps one short hash per scope, never the
  // signature itself.
  const latest = parse("gitstave.v3.latest");
  assert.equal(Object.keys(latest).length, 1);
  const short = Object.values(latest)[0];
  assert.equal(short, hash(signature));
  assert.ok(short.length < 32, "the index value is short");
  // The history blob is stored under the hashed entry key, which it names.
  // The snapshot inside carries the one copy of the signature hydrate
  // validates against; there is no second copy beside the state.
  const blobKeys = lsKeys("gitstave.v3.history.");
  assert.equal(blobKeys.length, 1);
  const entry = parse(blobKeys[0]);
  assert.equal(entry.key, `d:/x/.git|all|${hash(signature)}`);
  assert.ok(entry.key.length < 64, "the map key is short");
  assert.equal("signature" in entry, false);
  assert.equal(entry.state.snapshot.signature, signature);
  // A hit through an explicit signature works too.
  assert.equal(cache.sharedHistory("D:/x/.git", "all", signature), hit);
});

test("a key collision is not trusted: the full signature must match the entry", () => {
  fresh();
  assert.equal(hash(SIG_A), hash(SIG_B), "the pair must still collide under the cache's hash");
  assert.notEqual(SIG_A, SIG_B);
  const stateB = historyState(SIG_B);
  cache.putHistory("D:/x/.git", "D:/x", "all", stateB);
  // The short key holds B's state; asking for A lands on the same key and
  // must be refused rather than trusted.
  assert.equal(cache.sharedHistory("D:/x/.git", "all", SIG_A), null);
  // The matching signature is trusted, and the latest (B) is too.
  assert.equal(cache.sharedHistory("D:/x/.git", "all", SIG_B)?.snapshot.signature, SIG_B);
  assert.equal(cache.sharedHistory("D:/x/.git", "all")?.snapshot.signature, SIG_B);
  // A stored with A first is replaced by B - one entry per short key - and B
  // then reads as a miss as well.
  const stateA = historyState(SIG_A);
  cache.putHistory("D:/x/.git", "D:/x", "all", stateA);
  assert.equal(cache.sharedHistory("D:/x/.git", "all", SIG_A)?.snapshot.signature, SIG_A);
  assert.equal(cache.sharedHistory("D:/x/.git", "all", SIG_B), null, "B was evicted by the collision");
  cache.putHistory("D:/x/.git", "D:/x", "all", stateB);
  assert.equal(cache.sharedHistory("D:/x/.git", "all", SIG_A), null);
});

test("a fresh store hydrates the persisted short keys back into hits", () => {
  fresh();
  const state = historyState(sig("x"));
  cache.putHistory("D:/x/.git", "D:/x", "all", state);
  const newer = historyState(sig("y"));
  cache.putHistory("D:/x/.git", "D:/x", "all", newer); // a newer signature for the same scope
  delete globalThis.__herdrGitstaveCacheV2;
  const hydrated = cache.hydrate();
  // The latest of the two signatures is the one the index points at, and the
  // hit is validated against the entry's own full signature.
  assert.equal(cache.sharedHistory("D:/x/.git", "all")?.snapshot.signature, newer.snapshot.signature);
  assert.ok(hydrated.history.size >= 1);
});

test("everything the v2 prefix saved is ignored: hydrate reads only v3 keys", () => {
  fresh();
  // A complete, valid entry under the OLD prefix: the old hydrate would load
  // this and answer with it; the new one must not even look.
  const oldSig = `v1${NUL}all${NUL}junk`;
  const oldEntryKey = `d:/x/.git|all|${oldSig}`;
  LS.set("gitstave.v2.latest", JSON.stringify({ "d:/x/.git|all": oldSig }));
  LS.set(`gitstave.v2.history.${hash(oldEntryKey)}`, JSON.stringify({
    key: oldEntryKey, commonDir: "D:/x/.git", scope: "all", signature: oldSig, at: Date.now(),
    state: { snapshot: { signature: oldSig, head: "old", branch: "junk" }, commits: [], rows: [] },
  }));
  delete globalThis.__herdrGitstaveCacheV2;
  cache.hydrate();
  assert.equal(cache.sharedHistory("D:/x/.git", "all"), null, "no v2 entry is loaded");
  // The same entry under the new prefix is loaded and trusted after its full
  // signature matches, so the test is not merely about a missing blob.
  const state = historyState(sig("z"));
  cache.putHistory("D:/x/.git", "D:/x", "all", state);
  delete globalThis.__herdrGitstaveCacheV2;
  cache.hydrate();
  assert.equal(cache.sharedHistory("D:/x/.git", "all")?.snapshot.signature, sig("z"));
});

test("v1 history signatures cannot prime a frame, even beside a v2 entry", () => {
  fresh();
  const old = `v1${NUL}all${NUL}main${NUL}old`;
  const current = `v2${NUL}all${NUL}main${NUL}new`;
  const base = "d:/x/.git|all";
  const oldKey = `${base}|${hash(old)}`;
  LS.set(`gitstave.v3.history.${hash(oldKey)}`, JSON.stringify({
    key: oldKey, commonDir: "D:/x/.git", scope: "all", state: historyState(old),
  }));
  LS.set("gitstave.v3.latest", JSON.stringify({ [base]: hash(old) }));
  delete globalThis.__herdrGitstaveCacheV2;
  assert.equal(cache.sharedHistory("D:/x/.git", "all"), null);
  cache.putHistory("D:/x/.git", "D:/x", "all", historyState(current));
  delete globalThis.__herdrGitstaveCacheV2;
  assert.equal(cache.sharedHistory("D:/x/.git", "all")?.snapshot.signature, current);
  assert.equal(cache.sharedHistory("D:/x/.git", "all", old), null);
});

test("putChanges skips the blob past the entry cap, keeps the selection, and drops a stale blob", () => {
  fresh();
  const small = { entries: [{ path: "a" }], selected: ["unstaged:a"], primary: "unstaged:a" };
  cache.putChanges("D:/x", small);
  assert.equal(lsKeys("gitstave.v3.changes.").length, 1);
  assert.deepEqual(parse(lsKeys("gitstave.v3.changes-sel.")[0]), { selected: ["unstaged:a"], primary: "unstaged:a" });
  // The in-memory copy is kept either way; the blob is not written for a
  // snapshot that cannot fit, and an older, smaller one is dropped rather
  // than left stale.
  const big = { entries: Array.from({ length: 2001 }, (_x, i) => ({ path: `f${i}` })), selected: [], primary: null };
  cache.putChanges("D:/x", big);
  assert.deepEqual(cache.cachedChanges("D:/x").entries.length, 2001, "the memory copy is kept");
  assert.equal(lsKeys("gitstave.v3.changes.").length, 0, "no blob is left behind");
  assert.equal(lsKeys("gitstave.v3.changes-sel.").length, 1);
});

// A new run: the in-memory store is gone, localStorage stays.
function restart() {
  delete globalThis.__herdrGitstaveCacheV2;
  return cache.hydrate();
}
const repoAt = (root) => ({ root, gitDir: `${root}/.git` });

test("roots of an earlier run count toward the root limit and are evicted by newer ones", () => {
  fresh();
  cache.rememberRepo("D:/old", repoAt("D:/old"));
  cache.putChanges("D:/old", { entries: [{ path: "a" }], selected: [], primary: null });
  cache.putWorktrees("D:/old", []);
  restart();
  assert.ok(cache.cachedChanges("D:/old"), "the earlier run's root hydrates");
  for (let i = 0; i < 12; i++) cache.putChanges(`D:/r${i}`, { entries: [], selected: [], primary: null });
  assert.equal(cache.cachedChanges("D:/old"), null);
  const h = hash("d:/old");
  for (const prefix of ["changes.", "changes-sel.", "worktrees."]) {
    assert.equal(LS.has(`gitstave.v3.${prefix}${h}`), false, `${prefix} of the evicted root is removed`);
  }
});

test("sweepStorage drops per-root keys of roots not among the newest twelve", () => {
  fresh();
  cache.putChanges("D:/kept", { entries: [], selected: [], primary: null });
  // Left behind by an earlier version that never evicted across runs.
  LS.set(`gitstave.v3.changes.${hash("d:/gone")}`, "{}");
  LS.set(`gitstave.v3.changes-sel.${hash("d:/gone")}`, "{}");
  LS.set(`gitstave.v3.worktrees.${hash("d:/gone")}`, "{}");
  restart();
  cache.sweepStorage();
  assert.equal(lsKeys("gitstave.v3.changes.").length, 1);
  assert.equal(lsKeys("gitstave.v3.changes-sel.").length, 1);
  assert.equal(lsKeys("gitstave.v3.worktrees.").length, 0);
  assert.ok(LS.has(`gitstave.v3.changes.${hash("d:/kept")}`));
});

test("without a saved root order, hydrate rebuilds it from the remembered repos", () => {
  fresh();
  cache.rememberRepo("D:/a", repoAt("D:/a"));
  cache.putChanges("D:/a", { entries: [], selected: [], primary: null });
  LS.delete("gitstave.v3.roots");
  const s = restart();
  assert.deepEqual(s.roots, ["d:/a"]);
});

test("repository records and history selections keep only the newest entries", () => {
  fresh();
  for (let i = 0; i < 100; i++) {
    cache.rememberRepo(`D:/r${i}`, repoAt(`D:/r${i}`));
    cache.patchHistorySelection(`D:/r${i}`, "all", { selected: "x" });
  }
  const repos = JSON.parse(LS.get("gitstave.v3.repos"));
  assert.equal(Object.keys(repos.byRoot).length, 64);
  assert.ok(Object.keys(repos.byCwd).length <= 64);
  assert.ok(repos.byRoot["d:/r99"] && !repos.byRoot["d:/r0"]);
  const selections = JSON.parse(LS.get("gitstave.v3.selections"));
  assert.equal(Object.keys(selections).length, 64);
  assert.ok(selections["d:/r99|all"] && !selections["d:/r0|all"]);
  assert.equal(cache.lastRepo().root, "D:/r99");
});
