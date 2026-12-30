// Fixture checks for images.js: the image versions a diff compares, copied
// into the app home's image folder by one shell round against real Git -
// the index, HEAD, a commit, a stash and the disk, named by their content,
// in checkout form, with unusual paths, missing and oversized versions, and
// the sweep that keeps the folder small.
// Run: node --import ./test/stubs/hooks.mjs --test test/images.test.mjs
import "./app-home.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cleanup, commit, initRepo, sh, temp, write } from "./helpers.js";

const { readImages, IMAGE_ASSETS, IMAGE_DIR, MAX_IMAGE_PIXELS } = await import("../mods/gitstave/images.js");
const { changeImageSides, snapshotImageSides, stashImageSides } = await import("../mods/gitstave/image-info.js");

after(cleanup);

// A PNG header is all the size reader needs; the rest is filler that makes
// each picture's bytes its own.
function png(width, height, fill = 0) {
  const b = Buffer.alloc(64, fill);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

const repoAt = (dir) => ({ root: dir });
const hashOf = (dir, file) => sh(dir, ["hash-object", "--no-filters", file]).trim();

function fresh() {
  const dir = initRepo(temp("gitstave-images-"));
  write(dir, "a.png", png(3, 2, 1));
  const first = commit(dir, "first", { day: 1 });
  return { dir, first };
}

test("the first read sweeps copies a day old and all but the newest 300", async () => {
  mkdirSync(IMAGE_DIR, { recursive: true });
  const now = Date.now() / 1000;
  writeFileSync(join(IMAGE_DIR, "stale.png"), "old");
  utimesSync(join(IMAGE_DIR, "stale.png"), now - 2 * 86400, now - 2 * 86400);
  for (let i = 1; i <= 305; i++) {
    const file = join(IMAGE_DIR, `keep-${String(i).padStart(3, "0")}.png`);
    writeFileSync(file, String(i));
    utimesSync(file, now - i * 60, now - i * 60);
  }
  const { dir } = fresh();
  const read = await readImages(repoAt(dir), { before: null, after: { rev: "HEAD", path: "a.png" } }, { ext: "png" });
  assert.ok(read.after.asset);
  const left = readdirSync(IMAGE_DIR);
  assert.ok(!left.includes("stale.png"), "a day-old copy goes");
  const kept = left.filter((name) => name.startsWith("keep-")).sort();
  assert.equal(kept.length, 300);
  assert.equal(kept.at(-1), "keep-300.png", "the oldest five go");
  assert.ok(left.includes(read.after.asset.split("/").pop()), "the new copy is written after the sweep");
});

test("an unstaged edit reads the index and the disk, each named by its content", async () => {
  const { dir } = fresh();
  write(dir, "a.png", png(40, 50, 2));
  const entry = { key: "unstaged:a.png", group: "unstaged", path: "a.png", code: "M" };
  const read = await readImages(repoAt(dir), changeImageSides(entry, null), { ext: "png" });
  const disk = readFileSync(join(dir, "a.png"));
  assert.equal(read.after.asset, `${IMAGE_ASSETS}/${hashOf(dir, "a.png")}.png`);
  assert.deepEqual(readFileSync(read.after.file), disk);
  assert.deepEqual(readFileSync(read.before.file), png(3, 2, 1));
  assert.deepEqual([read.before.width, read.before.height, read.after.width, read.after.height], [3, 2, 40, 50]);
  assert.equal(read.after.size, 64);

  const again = await readImages(repoAt(dir), changeImageSides(entry, null), { ext: "png" });
  assert.equal(again.after.asset, read.after.asset, "the same content is the same copy");
  write(dir, "a.png", png(41, 50, 3));
  const edited = await readImages(repoAt(dir), changeImageSides(entry, null), { ext: "png" });
  assert.notEqual(edited.after.asset, read.after.asset, "new content, new name");
  assert.equal(edited.before.asset, read.before.asset);
});

test("staged renames, additions and deletions compare HEAD with the index", async () => {
  const { dir, first } = fresh();
  sh(dir, ["mv", "a.png", "b.png"]);
  write(dir, "new.png", png(7, 7, 4));
  sh(dir, ["add", "new.png"]);
  const renamed = await readImages(repoAt(dir), changeImageSides({ group: "staged", path: "b.png", origPath: "a.png", code: "R" }, first), { ext: "png" });
  assert.equal(renamed.before.width, 3);
  assert.equal(renamed.after.asset, renamed.before.asset, "a pure rename is one copy");
  const added = await readImages(repoAt(dir), changeImageSides({ group: "staged", path: "new.png", code: "A" }, first), { ext: "png" });
  assert.equal(added.before, null);
  assert.equal(added.after.width, 7);
  sh(dir, ["commit", "-qm", "rename"]);
  sh(dir, ["rm", "-q", "b.png"]);
  const deleted = await readImages(repoAt(dir), changeImageSides({ group: "staged", path: "b.png", code: "D" }, null), { ext: "png" });
  assert.equal(deleted.after, null);
  assert.equal(deleted.before.height, 2);
});

test("commit and stash versions, with paths a shell or MSYS would misread", async () => {
  const { dir, first } = fresh();
  const odd = "dir with space/-k=[x] y.png";
  write(dir, odd, png(5, 6, 5));
  const second = commit(dir, "odd", { day: 2 });
  const added = await readImages(repoAt(dir), snapshotImageSides(first, second, { path: odd, status: "A" }), { ext: "png" });
  assert.deepEqual([added.before, added.after.width, added.after.height], [null, 5, 6]);
  const both = await readImages(repoAt(dir), snapshotImageSides(first, second, { path: odd }), { ext: "png" });
  assert.deepEqual(both.before, { missing: true }, "a blob the base lacks reads as missing");

  write(dir, odd, png(8, 9, 6));
  write(dir, "loose.png", png(2, 2, 7));
  sh(dir, ["stash", "push", "-u", "-q"]);
  const oid = sh(dir, ["rev-parse", "stash@{0}"]).trim();
  const tracked = await readImages(repoAt(dir), stashImageSides(oid, { path: odd }), { ext: "png" });
  assert.deepEqual([tracked.before.width, tracked.after.width], [5, 8]);
  const loose = await readImages(repoAt(dir), stashImageSides(oid, { path: "loose.png", untracked: true }), { ext: "png" });
  assert.deepEqual([loose.before, loose.after.width], [null, 2]);
});

test("missing files and pictures over the pixel cap are not copied for drawing", async () => {
  const { dir } = fresh();
  const side = Math.ceil(Math.sqrt(MAX_IMAGE_PIXELS)) + 1;
  write(dir, "huge.png", png(side, side, 8));
  const read = await readImages(repoAt(dir), { before: { worktree: "gone.png" }, after: { worktree: "huge.png" } }, { ext: "png" });
  assert.deepEqual(read.before, { missing: true });
  assert.equal(read.after.large, true);
  assert.equal(read.after.asset, undefined);
  assert.deepEqual([read.after.width, read.after.height], [side, side]);
  mkdirSync(join(dir, "folder.png"));
  const folder = await readImages(repoAt(dir), { before: null, after: { worktree: "folder.png" } }, { ext: "png" });
  assert.deepEqual(folder.after, { missing: true }, "a folder is not a picture");
});

test("blobs come out in checkout form, through the repository's filters", async () => {
  const dir = initRepo(temp("gitstave-images-filter-"));
  sh(dir, ["config", "filter.upper.smudge", "tr a-z A-Z"]);
  sh(dir, ["config", "filter.upper.clean", "cat"]);
  write(dir, ".gitattributes", "*.svg filter=upper\n");
  write(dir, "icon.svg", '<svg width="3" height="2"></svg>\n');
  const head = commit(dir, "svg", { day: 1 });
  const read = await readImages(repoAt(dir), { before: null, after: { rev: head, path: "icon.svg" } }, { ext: "svg" });
  assert.equal(readFileSync(read.after.file, "utf8"), '<SVG WIDTH="3" HEIGHT="2"></SVG>\n');
  assert.deepEqual([read.after.width, read.after.height], [3, 2]);
});

test("a round that cannot run throws, and bad arguments are refused", async () => {
  await assert.rejects(readImages({ root: join(temp("gitstave-images-gone-"), "missing") },
    { before: null, after: { rev: "HEAD", path: "a.png" } }, { ext: "png" }));
  const { dir } = fresh();
  await assert.rejects(readImages(repoAt(dir), { before: null, after: { rev: "HEAD", path: "a.png" } }, { ext: "../x" }), /extension/);
  await assert.rejects(readImages(repoAt(dir), { before: null, after: { rev: "HEAD", path: "a\0b" } }, { ext: "png" }), /path/);
  assert.deepEqual(await readImages(repoAt(dir), { before: null, after: null }, { ext: "png" }), { before: null, after: null });
  assert.ok(existsSync(IMAGE_DIR));
});
