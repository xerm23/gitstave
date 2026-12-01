// Runs inside Herdr's own JavaScript runtime through `herdr-app check`, beside
// a copy of the mod's sources. One case per process: init() prepares it, a
// spawned task times it, and render() throws the report, the only output a
// check passes on. Measured there (herdr-app 0.1.18), the runtime interrupts
// init and tasks after about 500 ms but render after about 50 ms, so MODE
// "render" also runs a case once inside a real render to see if it survives.
import { View, div } from "gpui-kit";
import { CASE, SIZE, MODE } from "./case.js";
import Gitstave, * as app from "./ui/app.js";
import * as changes from "./changes.js";
import * as history from "./history.js";
import * as cache from "./ui/cache.js";
import * as diff from "./ui/diff-rows.js";

const hex = (n) => (n + 1).toString(16).padStart(40, "0");
const DIRS = ["src/ui/components", "src/ui/views", "src/core", "src/core/io", "lib/net", "test/unit", "docs/guide"];
const EXT = ["js", "ts", "css", "md", "rs", "json"];
const path = (i) => `${DIRS[i % DIRS.length]}/mod${Math.floor(i / 40)}/file-${i}.${EXT[i % EXT.length]}`;
const many = (n, f) => { const out = new Array(n); for (let i = 0; i < n; i++) out[i] = f(i); return out; };

// --- inputs ---
// A third staged, a third unstaged, a third untracked, as `git status` prints.
const statusText = (n) => "# branch.oid " + hex(1) + "\0# branch.head main\0" + many(n, (i) => i % 3 === 0
  ? `1 M. N... 100644 100644 100644 ${hex(i)} ${hex(i + 1)} ${path(i)}`
  : i % 3 === 1 ? `1 .M N... 100644 100644 100644 ${hex(i)} ${hex(i)} ${path(i)}` : `? ${path(i)}`).join("\0") + "\0";
const stagedRecords = (n) => many(n, (i) => `M 100644 100644 ${hex(i)} ${hex(i + 1)} ${path(i)}\0`);
const raw = (n) => {
  const parsed = changes.parseStatus(statusText(n));
  const groups = { unstaged: [], staged: [], conflicts: [] };
  for (const e of parsed.entries) groups[e.group].push(e);
  return { ...parsed, groups, operation: null, canCommit: true, commitBlock: null, conflictCount: 0,
    review: { version: 1, root: "D:/x", gitDir: "D:/x/.git", head: parsed.head, staged: "0", keys: parsed.entries.map((e) => e.key) } };
};
const codeLine = (i) => `  const value_${i} = compute("item ${i}", ${i * 7}); // adjust the note ${i}`;
const patch = (n, line = codeLine) => "diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n" + many(Math.ceil(n / 40), (h) =>
  `@@ -${h * 60 + 1},36 +${h * 60 + 1},36 @@ function part${h}() {\n` + many(39, (k) => (k % 6 === 2 ? "-" : k % 6 === 3 ? "+" : " ") + line(h * 40 + k)).join("\n")).join("\n") + "\n";
const minified = (chars) => (i) => `var a${i}=function(e,t){return e+t},`.repeat(Math.ceil(chars / 36)).slice(0, chars);
const refs = (n) => many(n, (i) => ({ name: `release/v0.${i}`, kind: i % 4 ? "tag" : "branch", sha: hex(i), head: false }));
const commits = (n, start = 0) => many(n, (k) => { const i = start + k; return {
  hash: hex(i), short: hex(i).slice(-8), parents: i % 12 === 5 ? [hex(i + 1), hex(i + 4)] : [hex(i + 1)],
  author: "Bench Author", email: "bench@example.com", time: 1_700_000_000 - i * 600, subject: `Change ${i}: adjust values and notes`, refs: [], head: false }; });
const logText = (list) => list.map((c) => [c.hash, c.short, c.parents.join(" "), c.author, c.email, c.time, c.subject].join("\0")).join("\0") + "\0";
// The signature historySnapshot() builds on every refresh.
const snapshot = (all) => {
  const key = all.map((r) => `${r.kind}\0${r.name}\0${r.sha}\0${r.head ? 1 : 0}`).sort().join("\n");
  return { scope: "all", root: "D:/x", commonDir: "D:/x/.git", head: hex(0), branch: "main", refs: all, tips: [hex(0)],
    signature: ["v2", "all", "main", hex(0), key, "[]"].join("\0"), pageSize: 100, empty: false };
};
const historyState = (n, refCount, lanes = 1) => {
  const list = commits(n);
  const rows = many(n, (i) => ({ lane: i % lanes, segments: many(lanes, (l) => [l, 0, l, 1, l, false]) }));
  return { snapshot: snapshot(refs(refCount)), commits: list, rows, width: lanes, nextLanes: { lanes: [], dashed: [], width: lanes }, nextOffset: n, hasMore: true };
};
function client(cx, view) {
  const c = new Gitstave();
  c.init({}, cx);
  Object.assign(c, { view, checkingMode: false, width: 1200, height: 800, narrow: false, wide: true, validated: true, resolving: false, switchingTo: null, folderProblem: null,
    repo: { root: "D:/x", gitDir: "D:/x/.git", commonDir: "D:/x/.git", branch: "main", head: hex(0) } });
  return c;
}
const withChanges = (cx, n, diffLines = 0) => {
  const c = client(cx, "changes");
  c.applyChanges(app.__normalizeChanges(raw(n)), { initial: true });
  const entry = c.changes.entries[0];
  if (diffLines) c.changes.diff = app.__normalizeChangeDiff({ key: entry.key, path: "x.js", kind: "text", text: patch(diffLines) }, entry);
  return c;
};

// What layout runs after a render: every virtual list's visible rows.
function rowsOf(c, cx) {
  const lists = globalThis.__lists = [];
  try { c.render(cx); }
  finally { delete globalThis.__lists; }
  return { run: () => { for (const build of lists) build(); } };
}

// --- cases: (size, cx) -> { run(arg, cx), before?() }. Only run() is timed. ---
const CASES = {
  "1000 divs of 5 calls each": () => ({ run: () => { for (let i = 0; i < 1000; i++) div().w_full().h(20).flex_none().text_size(10).child("x"); } }),
  "hydrate at startup, changed files": (n, cx) => {
    const c = withChanges(cx, n);
    cache.rememberRepo("D:/x", c.repo);
    cache.putChanges("D:/x", c.changesCacheState());
    cache.putHistory("D:/x/.git", "D:/x", "all", historyState(100, 200, 4));
    return { before: () => { delete globalThis.__herdrGitstaveCacheV2; }, run: () => cache.hydrate() };
  },
  "parseStatus, changed files": (n) => { const t = statusText(n); return { run: () => changes.parseStatus(t) }; },
  "stagedFingerprint, staged files": (n) => { const r = stagedRecords(n); return { run: () => changes.__stagedFingerprint(hex(0), r) }; },
  "normalizeChanges, changed files": (n) => { const r = raw(n); return { run: () => app.__normalizeChanges(r) }; },
  "changesFingerprint, changed files": (n) => { const r = app.__normalizeChanges(raw(n)); return { run: () => app.__changesFingerprint(r) }; },
  "putChanges (every refresh), changed files": (n, cx) => { const c = withChanges(cx, n); return { run: () => cache.putChanges("D:/x", c.changesCacheState()) }; },
  "cached changes JSON, changed files": (n, cx) => { const c = withChanges(cx, n); return { run: () => {}, note: () => `${Math.round(JSON.stringify(c.changesCacheState()).length / 1024)} KB` }; },
  "changeRows (every render), changed files": (n, cx) => { const c = withChanges(cx, n); return { run: () => c.changeRows() }; },
  "render Changes, changed files": (n, cx) => { const c = withChanges(cx, n); return { run: (_a, cx) => c.render(cx) }; },
  "rows of Changes, changed files": (n, cx) => rowsOf(withChanges(cx, n), cx),
  "render Changes, first render of a diff, lines": (n, cx) => {
    const c = withChanges(cx, 30, n);
    return { before: () => { c.changes.diff.rows = c.changes.diff.rows.slice(); }, run: (_a, cx) => c.render(cx) };
  },
  "rows of a coloured diff, lines": (n, cx) => {
    const c = withChanges(cx, 3, n);
    while (diff.decoPending(c.changes.diff.rows, "x.js")) diff.decorateDiffRows(c.changes.diff.rows, "x.js");
    return rowsOf(c, cx);
  },
  "diffWidth (every render), lines": (n) => { const rows = diff.parseDiffRows(patch(n)); return { run: () => diff.diffWidth(rows) }; },
  "parseDiffRows, lines": (n) => { const t = patch(n); return { run: () => diff.parseDiffRows(t) }; },
  "decorate one 400-row slice, code of chars/line": (n) => {
    const rows = diff.parseDiffRows(patch(480, (i) => codeLine(i).padEnd(n, " x")));
    return { before: () => rows.slice(), run: (r) => diff.decorateDiffRows(r, "x.js") };
  },
  "decorate one 400-row slice, minified chars/line": (n) => {
    const rows = diff.parseDiffRows(patch(480, minified(n)));
    return { before: () => rows.slice(), run: (r) => diff.decorateDiffRows(r, "x.js") };
  },
  "pumpDeco (1 s timer tick), lines": (n, cx) => {
    const c = withChanges(cx, 30, n);
    // The tick now starts one short turn; the timer that would chain the next is a no-op.
    return { before: () => { c.changes.diff.rows = c.changes.diff.rows.slice(); c.decoChainAt = 0; }, run: () => c.pumpDeco({ notify() {}, timer: { after() {} } }) };
  },
  "parseLog, page of 100": () => { const t = logText(commits(101)); return { run: () => history.__parseLog(t) }; },
  "parse + sort refs into the signature, refs": (n) => { const all = refs(n); return { run: () => snapshot(all) }; },
  "decorate a page, refs": (n) => { const list = commits(100), r = refs(n); return { run: () => history.__decorate(list, r) }; },
  "layoutPage, open lanes": (n) => {
    const list = commits(100), prior = { lanes: many(n, (i) => hex(100000 + i)), dashed: many(n, () => false), width: n };
    return { run: () => history.__layoutPage(list, prior) };
  },
  "putHistory first page, refs": (n) => { const s = historyState(100, n, 4); return { run: () => cache.putHistory("D:/x/.git", "D:/x", "all", s) }; },
  "ref signature size, refs": (n) => { const s = snapshot(refs(n)); return { run: () => {}, note: () => `${Math.round(s.signature.length / 1024)} KB` }; },
  "append a page, commits loaded": (n) => {
    const have = many(n, (i) => ({ hash: hex(i) })), page = commits(100, n);
    // loadMoreHistory's own merge, without its Git read.
    return { run: () => { const seen = new Set(have.map((c) => c.hash)); const add = page.filter((c) => !seen.has(c.hash)); return [...have, ...add]; } };
  },
  "render History, lanes": (n, cx) => {
    const c = client(cx, "history");
    c.history = { ...c.history, ...historyState(60, 50, n), loaded: true };
    return { run: (_a, cx) => c.render(cx) };
  },
  "rows of History, lanes": (n, cx) => {
    const c = client(cx, "history");
    c.history = { ...c.history, ...historyState(60, 50, n), loaded: true };
    return rowsOf(c, cx);
  },
};

function time(c, cx) {
  const samples = [], start = performance.now();
  // Stop well inside the task budget; always take at least one sample.
  do {
    const arg = c.before?.();
    const t = performance.now();
    c.run(arg, cx);
    samples.push(performance.now() - t);
  } while (performance.now() - start < 180 && samples.length < 40);
  samples.sort((a, b) => a - b);
  return { median: samples[Math.floor((samples.length - 1) / 2)], min: samples[0], max: samples[samples.length - 1], n: samples.length, note: c.note?.() ?? null };
}
const report = (data) => { throw new Error("@@BENCH" + JSON.stringify(data) + "@@END"); };

export default class Bench extends View {
  init(_props, cx) {
    this.case = CASES[CASE](SIZE, cx);
    if (MODE === "render") this.arg = this.case.before?.();
    else cx.spawn(async (cx) => {
      try { this.result = time(this.case, cx); } catch (e) { this.result = { error: String(e?.stack ?? e) }; }
    });
  }
  render(cx) {
    if (MODE === "render") { this.case.run(this.arg, cx); report({ survived: true }); }
    report(this.result ?? { interrupted: true });
  }
}
