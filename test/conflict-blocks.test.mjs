import test from "node:test";
import assert from "node:assert/strict";
import { parseConflictSlice, replaceConflictBlock, startConflictParse } from "../mods/gitstave/conflict-blocks.js";

const parse = (text, caps = {}) => {
  const state = startConflictParse(text, { maxBytes: 512 * 1024, maxLines: 4000, ...caps });
  while (!state.done) parseConflictSlice(state, Infinity, 1);
  return state;
};

test("parses multiple blocks across slices and applies all four choices without changing CRLF", () => {
  const block = "<<<<<<< main\r\nA\r\n=======\r\nB\r\n>>>>>>> topic\r\n";
  const text = "intro\r\n" + block + "middle\r\n" + block + "end";
  const { blocks } = parse(text);
  assert.equal(blocks.length, 2);
  for (const [choice, expected] of Object.entries({ a: "A\r\n", b: "B\r\n", ab: "A\r\nB\r\n", ba: "B\r\nA\r\n" })) {
    assert.equal(replaceConflictBlock(text, blocks[1], choice), "intro\r\n" + block + "middle\r\n" + expected + "end");
  }
});

test("diff3 and zdiff3 retain base and accept an empty side and a final marker without newline", () => {
  for (const surrounding of ["", "common prefix\n"]) {
    const text = surrounding + "<<<<<<< A\n||||||| base\nolder\n=======\nnew\n>>>>>>> B";
    const { blocks } = parse(text);
    assert.deepEqual(blocks[0].base, ["older\n"]);
    assert.deepEqual(blocks[0].a, []);
    assert.equal(replaceConflictBlock(text, blocks[0], "a"), surrounding);
  }
});

test("falls back for incomplete, nested, custom-sized, binary and oversized files", () => {
  const block = "<<<<<<< A\none\n=======\ntwo\n>>>>>>> B\n";
  const invalid = [block + "<<<<<<< A\npartial", "<<<<<<< A\n" + block, block.replaceAll("<<<<<<<", "<<<<<<<<<<"),
    block + "=======\n>>>>>>> B\n", block + "\0", block + "\ufffd", block + "||||||| orphan", "plain"];
  for (const text of invalid) assert.deepEqual(parse(text).blocks, [], text);
  assert.equal(parse(block, { maxLines: 4 }).unsupported, true);
  assert.equal(parse(block + "\u{1F600}", { maxBytes: block.length + 3 }).unsupported, true);
});

test("only Git's size-7 markers count: setext underlines, doctests and stray separators are content", () => {
  const block = "<<<<<<< A\none\n=======\ntwo\n>>>>>>> B\n";
  const around = "Title\n=====\n\n>>> f()\n>>>> quote\n<<< A\n===\n=======\n|||\n" + block
    + "Other\r\n=======\r\n>>> g()\n========\n<<<<<<<<\n";
  const { blocks, unsupported } = parse(around);
  assert.equal(unsupported, false);
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0].a, ["one\n"]);
  assert.deepEqual(blocks[0].b, ["two\n"]);
  assert.equal(blocks[0].incoming, "B");
  // Content-like lines inside a side stay content too.
  const inner = parse("<<<<<<< A\nTitle\n=====\n>>> f()\n=======\nx\n>>>>>>>\n");
  assert.deepEqual(inner.blocks[0].a, ["Title\n", "=====\n", ">>> f()\n"]);
  assert.equal(inner.blocks[0].incoming, null);
  // A file with no real conflict has no blocks.
  assert.equal(parse("Title\n=======\n>>> f()\n").unsupported, true);
});
