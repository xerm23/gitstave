// Diff-row decoration: the syntax runs and delta-style word marks the drawers
// draw. Pure module, so this suite needs no stubs: it exercises parseDiffRows'
// row shape through decorateDiffRows, the lexer copy under ui/syntax.js.
import test from "node:test";
import assert from "node:assert/strict";

import { parseDiffRows, decorateDiffRows, decoPending, DECO_SLICE, DECO_BUDGET_MS, wordBand } from "../mods/gitstave/ui/diff-rows.js";
import { WHOLE_FILE_LINES } from "../mods/gitstave/ui/syntax.js";

const runs = (rows, path, index) => decorateDiffRows(rows, path)[index]?.runs ?? null;
const marked = (runList) => runList?.filter((run) => run.word).map((run) => run.text).join("");

test("a paired one-word edit marks just the changed words on both sides", () => {
  const rows = parseDiffRows([
    "@@ -1,2 +1,2 @@",
    "-  return total;",
    "+  return subtotal;",
  ].join("\n"));
  const deco = decorateDiffRows(rows, "src/app.js");
  assert.equal(marked(deco[1].runs), "total");
  assert.equal(marked(deco[2].runs), "subtotal");
});

test("the words before and after the edit stay unmarked, and unpaired rows unmarked too", () => {
  const rows = parseDiffRows([
    "@@ -1,3 +1,3 @@",
    "-const total = compute();",
    "+const subtotal = compute();",
    " context line",
  ].join("\n"));
  const deco = decorateDiffRows(rows, "src/app.ts");
  assert.equal(marked(deco[1].runs), "total");
  assert.equal(marked(deco[2].runs), "subtotal");
  const contextWords = deco[3].runs.filter((run) => run.word);
  assert.equal(contextWords.length, 0);
  // The pairing only reaches as far as the shorter side.
  const extra = parseDiffRows(["@@ -1,2 +1,1 @@", "-one;", "-two;", "+one;"].join("\n"));
  const extraDeco = decorateDiffRows(extra, "a.go");
  assert.equal(marked(extraDeco[1].runs), ""); // identical pair: no marks
  assert.equal(extraDeco[2].runs.some((run) => run.word), false); // unpaired: plain
});

test("removed and added lines get the lexer's colours, headers and patch noise do not", () => {
  const rows = parseDiffRows([
    "@@ -1,2 +1,2 @@",
    "-const x = 1;",
    "+let y = \"hi\";",
    " plain",
  ].join("\n"));
  const deco = decorateDiffRows(rows, "mod.js");
  assert.ok(deco[1].runs.some((run) => run.text === "const" && run.kind === "keyword"));
  assert.ok(deco[2].runs.some((run) => run.text === "\"hi\"" && run.kind === "string"));
  assert.ok(deco[3].runs.every((run) => run.kind === null));
  assert.equal(deco[0], null); // the hunk header row
  const noise = [{ kind: "", text: "\\ No newline at end of file" }, { kind: "!", text: "Binary files differ" }];
  const noiseDeco = decorateDiffRows(noise, "mod.js");
  assert.equal(noiseDeco[0], null);
  assert.equal(noiseDeco[1], null);
});

test("an open block comment carries across removed lines and restarts at the next hunk", () => {
  const rows = parseDiffRows([
    "@@ -1,3 +1,1 @@",
    "-/* opens here",
    "-still inside",
    "-*/ closed",
    "@@ -9 +9 @@",
    "-after the reset",
  ].join("\n"));
  const deco = decorateDiffRows(rows, "mod.js");
  assert.ok(deco[1].runs.every((run) => run.kind === "comment"));
  assert.ok(deco[2].runs.every((run) => run.kind === "comment"));
  // The closer itself is comment-coloured; what follows it is plain again.
  assert.equal(deco[3].runs[0].text, "*/");
  assert.equal(deco[3].runs[0].kind, "comment");
  assert.ok(deco[3].runs.slice(1).every((run) => run.kind === null));
  const after = deco[5].runs.find((run) => run.text.includes("after"));
  assert.equal(after.kind, null);
});

test("a language the lexer does not know stays plain, and a huge diff is left undecorated", () => {
  const rows = parseDiffRows(["@@ -1 +1 @@", "-some words here", "+other words here"].join("\n"));
  const deco = decorateDiffRows(rows, "file.unknownext");
  assert.ok(deco[1].runs.every((run) => run.kind === null));
  const huge = Array.from({ length: WHOLE_FILE_LINES + 1 }, (_v, i) => ({ kind: " ", number: i, text: "x" }));
  assert.equal(decorateDiffRows(huge, "big.js"), null);
});

test("decoration is cached by rows identity and recomputed for another path", () => {
  const rows = parseDiffRows(["@@ -1 +1 @@", "-return total;", "+return subtotal;"].join("\n"));
  const first = decorateDiffRows(rows, "a.js");
  assert.equal(decorateDiffRows(rows, "a.js"), first);
  assert.notEqual(decorateDiffRows(rows, "a.py"), first);
  assert.equal(decorateDiffRows([], "a.js"), null);
  assert.equal(decorateDiffRows(null, "a.js"), null);
});

test("a pair that differs only in its line ending is flagged with each row's ending", () => {
  const rows = parseDiffRows([
    "diff --git a/c.txt b/c.txt", "--- a/c.txt", "+++ b/c.txt",
    "@@ -1,3 +1,3 @@", " keep\r", "-same", "-gone\r", "+same\r", "+new\r", " tail",
  ].join("\n") + "\n");
  assert.deepEqual(rows.map((row) => row.kind), ["@", " ", "-", "-", "+", "+", " "]);
  assert.equal(rows[1].text, "keep");
  assert.equal(rows[2].eol, "LF");
  assert.equal(rows[4].eol, "CRLF");
  assert.equal(rows[4].text, "same");
  assert.equal(rows[3].eol, undefined);
  assert.equal(rows[5].eol, undefined);
  // Both sides CRLF: a real edit, nothing flagged.
  const plain = parseDiffRows("@@ -1 +1 @@\n-a\r\n+b\r\n");
  assert.ok(plain.every((row) => row.eol === undefined));
});

test("the word band is the palette's foreground at low alpha", () => {
  assert.equal(wordBand({ foreground: "#e6e7e9" }), "#e6e7e92e");
  assert.equal(wordBand({}), "#8080802e");
});

test("decoration is sliced and resumable, so no render outruns the host's script budget", () => {
  // One slice and a half of rows, with a removed/added pair straddling the
  // first slice's frontier: the pass must leave it unmarked rather than mark
  // half of it, and finish it once the rows after it are lexed.
  const total = DECO_SLICE + 500;
  const rows = [{ kind: "@", text: "@@ -1,900 +1,900 @@" }];
  for (let i = 1; i <= DECO_SLICE - 2; i++) rows.push({ kind: " ", number: i, text: "ctx line" });
  rows.push({ kind: "-", number: DECO_SLICE - 1, text: "alpha beta" });
  rows.push({ kind: "-", number: DECO_SLICE, text: "alpha gamma" });
  rows.push({ kind: "+", number: DECO_SLICE - 1, text: "alpha delta" });
  while (rows.length < total) rows.push({ kind: " ", number: rows.length, text: "ctx line" });
  assert.equal(rows.length, total);

  const first = decorateDiffRows(rows, "src/app.js");
  assert.ok(first);
  assert.ok(first[DECO_SLICE - 2]?.runs);
  assert.equal(first[DECO_SLICE], null);
  assert.equal(first[DECO_SLICE - 1].runs.some((run) => run.word), false);
  assert.equal(decoPending(rows, "src/app.js"), true);

  // Draining advances slice by slice and hands back the same array.
  assert.equal(decorateDiffRows(rows, "src/app.js"), first);
  let guard = 0;
  while (decoPending(rows, "src/app.js") && guard++ < 10) decorateDiffRows(rows, "src/app.js");
  assert.equal(decoPending(rows, "src/app.js"), false);
  const done = decorateDiffRows(rows, "src/app.js");
  assert.equal(done, first);
  assert.ok(done[total - 1]?.runs);
  // The straddling pair: the removed row that pairs with the added one is
  // marked, the second removed row - which has no partner - is not.
  assert.equal(marked(done[DECO_SLICE - 1].runs), "beta");
  assert.equal(marked(done[DECO_SLICE + 1].runs), "delta");
  assert.equal(done[DECO_SLICE].runs.some((run) => run.word), false);
});

// ---- the deadline -----------------------------------------------------------

// Runs `fn` with a clock that advances `step` ms on every read.
function withClock(step, fn) {
  const real = Date.now;
  let now = 1e9;
  Date.now = () => (now += step);
  try { return fn(); } finally { Date.now = real; }
}

// Calls decorateDiffRows until nothing is pending; returns the call count.
function drain(rows, path) {
  let calls = 0;
  while (decoPending(rows, path)) { decorateDiffRows(rows, path); assert.ok(++calls < 10000); }
  return calls;
}

test("a slice of rows stops at the deadline and resumes to the unbounded result", () => {
  const make = () => Array.from({ length: 300 }, (_, i) => ({ kind: " ", number: i + 1, text: `const v${i} = "x";` }));
  const reference = make();
  const unbounded = withClock(0, () => { const calls = drain(reference, "a.js"); assert.equal(calls, 1); return decorateDiffRows(reference, "a.js"); });

  const rows = make();
  withClock(DECO_BUDGET_MS / 2, () => {
    const first = decorateDiffRows(rows, "a.js");
    // Two rows fit in the budget: the first is always done, the clock ends the call.
    assert.ok(first[0] && first[1]);
    assert.equal(first[5], null);
    assert.equal(decoPending(rows, "a.js"), true);
    assert.ok(drain(rows, "a.js") > 10);
  });
  assert.deepEqual(decorateDiffRows(rows, "a.js"), unbounded);
});

test("a long paired block interrupted while marking resumes to the unbounded result", () => {
  const make = () => {
    const rows = [{ kind: "@", text: "@@ -1,900 +1,900 @@" }];
    for (let i = 0; i < 900; i++) rows.push({ kind: "-", number: i + 1, text: `alpha ${i} beta` });
    for (let i = 0; i < 900; i++) rows.push({ kind: "+", number: i + 1, text: `alpha ${i} gamma` });
    rows.push({ kind: " ", number: 901, text: "tail" });
    return rows;
  };
  const reference = make();
  const unbounded = withClock(0, () => { drain(reference, "a.js"); return decorateDiffRows(reference, "a.js"); });
  assert.equal(marked(unbounded[1].runs), "beta");
  assert.equal(marked(unbounded[901].runs), "gamma");

  const rows = make();
  let calls = 0;
  withClock(DECO_BUDGET_MS / 3, () => { calls = drain(rows, "a.js"); });
  // Far more calls than the slice count alone: marking itself was cut short.
  assert.ok(calls > Math.ceil(rows.length / DECO_SLICE) * 2, `${calls} calls`);
  assert.deepEqual(decorateDiffRows(rows, "a.js"), unbounded);
});

test("the entry is done only when both lexing and marking have finished", () => {
  const rows = [{ kind: "@", text: "@@" }];
  for (let i = 0; i < 50; i++) rows.push({ kind: "-", number: i, text: `a ${i} x` });
  for (let i = 0; i < 50; i++) rows.push({ kind: "+", number: i, text: `a ${i} y` });
  // Each call lexes a row or two; the whole diff is lexed long before marking ends.
  withClock(DECO_BUDGET_MS, () => {
    let lexedAll = false;
    while (decoPending(rows, "a.js")) {
      decorateDiffRows(rows, "a.js");
      const deco = decorateDiffRows(rows, "a.js");
      if (deco[rows.length - 1]) lexedAll = true;
    }
    assert.equal(lexedAll, true);
  });
  assert.equal(marked(decorateDiffRows(rows, "a.js")[50].runs), "x");
});
