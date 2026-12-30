// Pure checks for image-info.js: which files draw as pictures, the versions
// each diff pane compares, and pixel sizes read from the first bytes of
// every format the panes draw.
// Run: node --test test/image-info.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  changeImageSides, hexBytes, imageExtension, imageHeadBytes, imageRequestKey, imageSize,
  isVectorImage, liveImageSides, snapshotImageSides, stashImageSides,
} from "../mods/gitstave/image-info.js";

const bytes = (...parts) => {
  const out = [];
  for (const part of parts) {
    if (typeof part === "string") for (const ch of part) out.push(ch.charCodeAt(0));
    else if (Array.isArray(part)) out.push(...part);
    else out.push(part);
  }
  return Uint8Array.from(out);
};
const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const be16 = (n) => [(n >> 8) & 255, n & 255];
const le16 = (n) => [n & 255, (n >> 8) & 255];
const le24 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];

test("image files are recognized by extension, case-insensitively", () => {
  for (const [path, ext] of [["a.png", "png"], ["dir/b.JPG", "jpg"], ["c.jpeg", "jpeg"], ["d.GIF", "gif"], ["e.webp", "webp"],
    ["f.bmp", "bmp"], ["g.ico", "ico"], ["h.tif", "tif"], ["i.tiff", "tiff"], ["j.svg", "svg"], ["a.b/c.Png", "png"]]) {
    assert.equal(imageExtension(path), ext, path);
  }
  for (const path of ["a.txt", "png", ".png", "dir.png/file", "a.png.orig", "", null, undefined]) {
    assert.equal(imageExtension(path), null, String(path));
  }
  assert.equal(isVectorImage("svg"), true);
  assert.equal(isVectorImage("png"), false);
});

test("a Changes row compares the index or HEAD with the disk or the index", () => {
  const head = "a".repeat(40);
  const row = (extra) => ({ key: "k", path: "img/a.png", origPath: null, code: "M", group: "unstaged", ...extra });
  assert.deepEqual(changeImageSides(row(), head), { before: { rev: "", path: "img/a.png" }, after: { worktree: "img/a.png" } });
  assert.deepEqual(changeImageSides(row({ group: "staged" }), head), { before: { rev: head, path: "img/a.png" }, after: { rev: "", path: "img/a.png" } });
  assert.deepEqual(changeImageSides(row({ group: "staged" }), null).before, { rev: "HEAD", path: "img/a.png" });
  assert.equal(changeImageSides(row({ group: "staged", code: "A" }), head).before, null);
  assert.equal(changeImageSides(row({ code: "?", untracked: true }), head).before, null);
  assert.equal(changeImageSides(row({ code: "A", intentToAdd: true }), head).before, null);
  assert.equal(changeImageSides(row({ code: "D" }), head).after, null);
  assert.equal(changeImageSides(row({ group: "staged", code: "D" }), head).after, null);
  assert.deepEqual(changeImageSides(row({ group: "staged", code: "R", origPath: "old.png" }), head).before, { rev: head, path: "old.png" });
  assert.equal(changeImageSides(row({ group: "conflict", unmerged: true }), head), null);
  assert.equal(changeImageSides(row({ submodule: true }), head), null);
  assert.equal(changeImageSides(null, head), null);
});

test("a commit, comparison or file history compares the base with the commit", () => {
  const base = "b".repeat(40), sha = "c".repeat(40);
  assert.deepEqual(snapshotImageSides(base, sha, { path: "a.png", status: "M" }),
    { before: { rev: base, path: "a.png" }, after: { rev: sha, path: "a.png" } });
  assert.deepEqual(snapshotImageSides(base, sha, { path: "new.png", oldPath: "old.png", status: "R" }).before, { rev: base, path: "old.png" });
  assert.equal(snapshotImageSides(base, sha, { path: "a.png", status: "A" }).before, null);
  assert.equal(snapshotImageSides(base, sha, { path: "a.png", status: "D" }).after, null);
  assert.equal(snapshotImageSides(null, sha, { path: "a.png" }).before, null, "a root commit has no base");
  assert.deepEqual(snapshotImageSides(base, sha, { path: "a.png" }).after, { rev: sha, path: "a.png" }, "no status: both are asked");
  assert.equal(snapshotImageSides(base, null, { path: "a.png" }), null);
});

test("a stash compares its base with its worktree or index commit, or its untracked tree alone", () => {
  const oid = "d".repeat(40);
  assert.deepEqual(stashImageSides(oid, { path: "a.png" }), { before: { rev: `${oid}^1`, path: "a.png" }, after: { rev: oid, path: "a.png" } });
  assert.deepEqual(stashImageSides(oid, { path: "a.png", indexOnly: true }).after, { rev: `${oid}^2`, path: "a.png" });
  assert.deepEqual(stashImageSides(oid, { path: "a.png", untracked: true }), { before: null, after: { rev: `${oid}^3`, path: "a.png" } });
  assert.deepEqual(stashImageSides(oid, { path: "b.png", oldPath: "a.png" }).before, { rev: `${oid}^1`, path: "a.png" });
});

test("request keys separate repositories, formats and versions; only index and disk sides are live", () => {
  const sides = { before: { rev: "", path: "a.png" }, after: { worktree: "a.png" } };
  const key = imageRequestKey("C:/r", "png", sides);
  assert.equal(key, imageRequestKey("C:/r", "png", { before: { rev: "", path: "a.png" }, after: { worktree: "a.png" } }));
  assert.notEqual(key, imageRequestKey("C:/s", "png", sides));
  assert.notEqual(key, imageRequestKey("C:/r", "svg", sides));
  assert.notEqual(key, imageRequestKey("C:/r", "png", { ...sides, before: null }));
  assert.notEqual(imageRequestKey("C:/r", "png", { before: null, after: { rev: "x", path: "a:b" } }),
    imageRequestKey("C:/r", "png", { before: null, after: { rev: "x:a", path: "b" } }));
  assert.equal(liveImageSides(sides), true);
  assert.equal(liveImageSides({ before: { rev: "HEAD", path: "a" }, after: { rev: "", path: "a" } }), true);
  assert.equal(liveImageSides({ before: { rev: "abc", path: "a" }, after: null }), false);
});

test("od's hex dump reads back as bytes", () => {
  assert.deepEqual([...hexBytes(" 89 50 4e\n 47 0d ")], [0x89, 0x50, 0x4e, 0x47, 0x0d]);
  assert.deepEqual([...hexBytes("89504E47")], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(hexBytes("").length, 0);
});

test("pixel sizes of raster formats come from their headers", () => {
  const png = bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a], be32(13), "IHDR", be32(640), be32(480), [8, 6, 0, 0, 0]);
  assert.deepEqual(imageSize(png, "png"), { width: 640, height: 480 });
  assert.deepEqual(imageSize(bytes("GIF89a", le16(31), le16(17), [0, 0, 0]), "gif"), { width: 31, height: 17 });

  const bmp = (dib) => bytes("BM", new Array(12).fill(0), le32(dib.size), dib.rest);
  assert.deepEqual(imageSize(bmp({ size: 40, rest: [...le32(300), ...le32(-200 >>> 0), 1, 0, 32, 0] }), "bmp"), { width: 300, height: 200 }, "top-down");
  assert.deepEqual(imageSize(bmp({ size: 12, rest: [...le16(21), ...le16(9), 1, 0, 24, 0] }), "bmp"), { width: 21, height: 9 }, "core header");

  const riff = (chunk, body) => bytes("RIFF", le32(100), "WEBP", chunk, le32(50), body);
  assert.deepEqual(imageSize(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(1024), ...le16(768)]), "webp"), { width: 1024, height: 768 });
  const lossless = (w, h) => le32(((w - 1) | ((h - 1) << 14)) >>> 0);
  assert.deepEqual(imageSize(riff("VP8L", [0x2f, ...lossless(4000, 3000)]), "webp"), { width: 4000, height: 3000 });
  assert.deepEqual(imageSize(riff("VP8X", [0x10, 0, 0, 0, ...le24(1919), ...le24(1079)]), "webp"), { width: 1920, height: 1080 });

  // Metadata and a Huffman table before the frame, then a progressive frame.
  const segment = (marker, payload) => [0xff, marker, ...be16(payload.length + 2), ...payload];
  const jpeg = bytes([0xff, 0xd8], segment(0xe0, [..."JFIF"].map((c) => c.charCodeAt(0))), segment(0xe1, new Array(3000).fill(7)),
    segment(0xc4, new Array(30).fill(1)), segment(0xc2, [8, ...be16(1200), ...be16(1600), 3]));
  assert.deepEqual(imageSize(jpeg, "jpg"), { width: 1600, height: 1200 });
  assert.equal(imageSize(jpeg.subarray(0, 2000), "jpeg"), null, "a frame past the bytes read leaves the size unknown");

  const entry = (w, h) => [w, h, 0, 0, 1, 0, 32, 0, ...le32(1000), ...le32(22)];
  assert.deepEqual(imageSize(bytes(le16(0), le16(1), le16(2), entry(16, 16), entry(0, 0)), "ico"), { width: 256, height: 256 });

  const ifd = (u16, u32) => [...u16(2), ...u16(256), ...u16(3), ...u32(1), ...u16(300), 0, 0, ...u16(257), ...u16(4), ...u32(1), ...u32(200)];
  assert.deepEqual(imageSize(bytes("II", le16(42), le32(8), ifd(le16, le32)), "tif"), { width: 300, height: 200 });
  assert.deepEqual(imageSize(bytes("MM", be16(42), be32(8), [...be16(2), ...be16(256), ...be16(3), ...be32(1), ...be16(300), 0, 0,
    ...be16(257), ...be16(4), ...be32(1), ...be32(200)]), "tiff"), { width: 300, height: 200 });
});

test("an SVG's size comes from its width and height, else its viewBox", () => {
  const svg = (text) => bytes(text);
  assert.deepEqual(imageSize(svg('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80px">'), "svg"), { width: 120, height: 80 });
  assert.deepEqual(imageSize(svg("<svg viewBox='0 0 24 24' fill='none'><path/></svg>"), "svg"), { width: 24, height: 24 });
  assert.deepEqual(imageSize(svg('<svg width="100%" height="100%" viewBox="0,0,50.4,40">'), "svg"), { width: 50, height: 40 });
  assert.equal(imageSize(svg('<svg width="2em" height="1em">'), "svg"), null);
  assert.equal(imageSize(svg("<html></html>"), "svg"), null);
});

test("bytes that do not match the extension, or stop short, give no size", () => {
  assert.equal(imageSize(bytes("GIF89a"), "gif"), null);
  assert.equal(imageSize(bytes("GIF89a", le16(5), le16(5)), "png"), null);
  assert.equal(imageSize(bytes([0x89], "PNG", [0x0d, 0x0a, 0x1a, 0x0a], be32(13), "IHDR", be32(0), be32(5)), "png"), null, "zero width");
  assert.equal(imageSize(new Uint8Array(0), "png"), null);
  assert.equal(imageSize(bytes("abc"), "txt"), null);
  assert.equal(imageHeadBytes("png"), 512);
  assert.equal(imageHeadBytes("jpeg"), 65536);
  assert.equal(imageHeadBytes("svg"), 65536);
});
