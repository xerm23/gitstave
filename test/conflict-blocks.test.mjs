import test from "node:test";
import assert from "node:assert/strict";
import { parseConflictSlice, replaceConflictBlock, startConflictParse } from "../conflict-blocks.js";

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
    block + "<<< A\n===\n>>> B", block + "\0", block + "\ufffd", block + "||||||| orphan", "plain"];
  for (const text of invalid) assert.deepEqual(parse(text).blocks, [], text);
  assert.equal(parse(block, { maxLines: 4 }).unsupported, true);
  assert.equal(parse(block + "😀", { maxBytes: block.length + 3 }).unsupported, true);
});
