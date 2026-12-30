import test from "node:test";
import assert from "node:assert/strict";
import { buildMergeModel, choiceText, inferPicks, layoutMerge, pickResolved, repick, resolvedCount, resultText } from "../mods/gitstave/merge-model.js";

const limits = { maxBytes: 1 << 20, maxLines: 4000 };
const ours = "one\ntwo\nOURS\nfour\nfive\n";
const theirs = "one\nTWO\nTHEIRS\nfour\nfive\nsix\n";
const original = "one\nTWO\n<<<<<<< HEAD\nOURS\n=======\nTHEIRS\n>>>>>>> topic\nfour\nfive\nsix\n";
const build = (working = original, extra = {}) => buildMergeModel({ original, working, ours, theirs, ...extra }, limits);
const cells = (rows) => rows.map((row) => row.kind === "head" ? `head ${row.conflict}`
  : [row.kind, row.left?.line.text ?? "-", row.mid?.line.text ?? "-", row.right?.line.text ?? "-"].join(" "));

test("Git's conflict file is the model and the sides line up beside the result", () => {
  const { model, picks } = build();
  assert.equal(model.source, "original");
  assert.equal(model.count, 1);
  assert.deepEqual(picks, [null]);
  const { rows, heads } = layoutMerge(model, picks);
  assert.deepEqual(cells(rows), [
    "common one one one",
    // HEAD's own line sits beside the incoming change that replaced it.
    "common two TWO TWO",
    "head 0",
    "conflict OURS - THEIRS",
    "common four four four",
    "common five five five",
    "common - six six",
  ]);
  assert.deepEqual(heads, [2]);
  assert.equal(rows[1].left.dropped, true);
  assert.equal(rows[1].from, "b");
  assert.equal(rows[6].from, "b");
  assert.equal(rows[3].open, true);
  assert.deepEqual([rows[0].left.n, rows[0].mid.n, rows[6].right.n], [1, 1, 6]);
});

test("setext underlines and doctest lines around a real conflict still give a model", () => {
  const head = "Title\n=====\n>>> f()\n";
  const wrap = (text) => head + text;
  const { model } = buildMergeModel({ original: wrap(original), working: wrap(original),
    ours: wrap(ours), theirs: wrap(theirs) }, limits);
  assert.ok(model);
  assert.equal(model.source, "original");
  assert.equal(model.count, 1);
});

test("every pick round-trips through the working file, and Reset puts Git's block back", () => {
  const { model } = build();
  for (const pick of [null, "a", "b", "ab", "ba", { text: "mine\n" }]) {
    const text = resultText(model, [pick]);
    assert.deepEqual(repick(model, text), [pick]);
  }
  assert.equal(resultText(model, [null]), original);
  assert.equal(resultText(model, ["ba"]), "one\nTWO\nTHEIRS\nOURS\nfour\nfive\nsix\n");
  const { rows } = layoutMerge(model, ["ab"]);
  assert.deepEqual(cells(rows).slice(2, 5), ["head 0", "conflict OURS OURS THEIRS", "conflict - THEIRS -"]);
  assert.deepEqual(rows.map((row) => row.mid?.n).filter(Boolean), [1, 2, 3, 4, 5, 6, 7]);
});

test("a hand edit counts as resolved only without markers, and edits outside conflicts start over from the file", () => {
  const { model } = build();
  assert.deepEqual(inferPicks(model.segments, "one\nTWO\nmine\nfour\nfive\nsix\n"), [{ text: "mine\n" }]);
  assert.equal(pickResolved({ text: "mine\n" }), true);
  assert.equal(pickResolved({ text: "<<<<<<< HEAD\nmine\n" }), false);
  assert.equal(resolvedCount([null, "a", { text: "x\n" }]), 2);
  const edited = "one\nTWO\n<<<<<<< HEAD\nOURS\n=======\nTHEIRS\n>>>>>>> topic\nfour\nFIVE\nsix\n";
  assert.equal(repick(model, edited), null);
  const again = build(edited);
  assert.equal(again.model.source, "working");
  assert.deepEqual(again.picks, [null]);
  assert.equal(resultText(again.model, ["a"]), "one\nTWO\nOURS\nfour\nFIVE\nsix\n");
  assert.equal(repick(again.model, edited), null);
});

test("without Git's record the working file's conflicts are the model, and no markers means no model", () => {
  assert.equal(build(original, { original: null }).model.source, "working");
  assert.equal(build("plain\n", { original: null }), null);
  // Everything resolved by hand still reads against Git's record.
  const done = build("one\nTWO\nOURS\nfour\nfive\nsix\n");
  assert.deepEqual(done.picks, ["a"]);
  assert.equal(resolvedCount(done.picks), 1);
});

test("CRLF lines, back-to-back conflicts and a missing last newline keep their bytes", () => {
  const crlf = "x\r\n<<<<<<< HEAD\r\na1\r\n=======\r\nb1\r\n>>>>>>> t\r\n<<<<<<< HEAD\r\na2\r\n=======\r\nb2\r\n>>>>>>> t\r\nend";
  const built = buildMergeModel({ original: crlf, working: crlf, ours: "x\r\na1\r\na2\r\nend", theirs: "x\r\nb1\r\nb2\r\nend" }, limits);
  assert.equal(built.model.count, 2);
  const text = resultText(built.model, ["b", "a"]);
  assert.equal(text, "x\r\nb1\r\na2\r\nend");
  assert.deepEqual(repick(built.model, text), ["b", "a"]);
  assert.equal(choiceText(built.model.segments[3], "ab"), "a2\r\nb2\r\n");
  const { rows, heads } = layoutMerge(built.model, ["b", "a"]);
  assert.deepEqual(heads, [1, 3]);
  assert.equal(rows.at(-1).mid.line.text, "end");
  assert.equal(rows.at(-1).left.n, 4);
});

test("lines each side lost line up in pairs before the line both keep", () => {
  const base = buildMergeModel({
    original: "keep\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> t\ntail\n",
    working: "keep\n<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> t\ntail\n",
    ours: "keep\nA\nold-a\ntail\n",
    theirs: "keep\nB\nold-b1\nold-b2\ntail\n",
  }, limits);
  assert.deepEqual(cells(layoutMerge(base.model, [null]).rows), [
    "common keep keep keep",
    "head 0",
    "conflict A - B",
    "dropped old-a - old-b1",
    "dropped - - old-b2",
    "common tail tail tail",
  ]);
});

test("a conflict Undo wrote again with other labels is still open, not a hand edit", () => {
  const { model } = build();
  // `git checkout -m` restores the conflict as "ours" and "theirs".
  const relabelled = "one\nTWO\n<<<<<<< ours\nOURS\n=======\nTHEIRS\n>>>>>>> theirs\nfour\nfive\nsix\n";
  assert.deepEqual(repick(model, relabelled), [null]);
  const { rows } = layoutMerge(model, [null]);
  assert.deepEqual(cells(rows).slice(2, 4), ["head 0", "conflict OURS - THEIRS"]);
  // A marker block with other sides stays a hand edit.
  const other = "one\nTWO\n<<<<<<< ours\nOURS\n=======\nELSE\n>>>>>>> theirs\nfour\nfive\nsix\n";
  assert.equal(typeof repick(model, other)[0], "object");
});
