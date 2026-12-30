// Image previews in the diff panes: which files draw as pictures, the two
// versions each pane compares, and a picture's pixel size read from its
// first bytes. Pure: no imports, so the pure suite tests it without a host.
//
// Spec: the version of a file one side of a diff shows.
//   { rev, path }      the blob at `${rev}:./${path}`; rev "" is the index
//   { worktree: path } the file on disk
//   null               the side has no file (an added or deleted image)
// Sides: { before: Spec | null, after: Spec | null }
// A spec that names a blob Git does not have reads as missing, so a caller
// unsure whether a side exists may pass it and let the read decide.

// Raster formats Herdr's image loader decodes. SVG is text: its diff stays
// text unless the person switches the pane to the picture.
const RASTER = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff"]);

// The lowercase extension of a file the panes can draw, else null.
export function imageExtension(path) {
  const name = String(path ?? "").split("/").pop();
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return RASTER.has(ext) || ext === "svg" ? ext : null;
}

export const isVectorImage = (ext) => ext === "svg";

// A Changes row: the index or HEAD against the file on disk or the index,
// the way `outside.js` hands the two versions to an external diff tool.
// Conflicts and submodules have no picture to compare.
export function changeImageSides(entry, head) {
  if (!entry || typeof entry.path !== "string" || !entry.path) return null;
  if (entry.unmerged || entry.submodule || entry.group === "conflict") return null;
  const staged = entry.group === "staged";
  const oldPath = entry.origPath || entry.path;
  const before = entry.untracked || entry.intentToAdd || (staged && entry.code === "A") ? null
    : staged ? { rev: head || "HEAD", path: oldPath } : { rev: "", path: oldPath };
  const after = entry.code === "D" ? null
    : staged ? { rev: "", path: entry.path } : { worktree: entry.path };
  return { before, after };
}

// A commit's file against its parent, a comparison's `to` against `from`,
// and a file history's commit: `base` is null for a root commit.
export function snapshotImageSides(base, sha, diff) {
  if (!sha || typeof diff?.path !== "string" || !diff.path) return null;
  const status = String(diff.status ?? "");
  const before = base && !status.startsWith("A") ? { rev: base, path: diff.oldPath || diff.path } : null;
  const after = status.startsWith("D") ? null : { rev: sha, path: diff.path };
  return { before, after };
}

// A stash's file: a saved untracked file is in the third parent alone; a
// tracked one compares the stash's base commit with its worktree (or, for a
// change only in the saved index, its index) commit, as stashFileDiff does.
export function stashImageSides(oid, file) {
  if (!oid || typeof file?.path !== "string" || !file.path) return null;
  if (file.untracked) return { before: null, after: { rev: `${oid}^3`, path: file.path } };
  return {
    before: { rev: `${oid}^1`, path: file.oldPath || file.path },
    after: { rev: file.indexOnly ? `${oid}^2` : oid, path: file.path },
  };
}

const specKey = (spec) => !spec ? "-"
  : typeof spec.worktree === "string" ? `w\0${spec.worktree}` : `b\0${spec.rev}\0${spec.path}`;

// One string per repository, format and pair of versions: what a pane's
// picture state is keyed by, so a read for other versions never lands.
export function imageRequestKey(root, ext, sides) {
  return [root ?? "", ext ?? "", specKey(sides?.before), specKey(sides?.after)].join("\n");
}

// Whether a side reads the index or the disk, which change under the same key.
export const liveImageSides = (sides) => [sides?.before, sides?.after]
  .some((spec) => spec && (typeof spec.worktree === "string" || spec.rev === ""));

// `od -An -v -tx1` output (hex pairs, whitespace ignored) as bytes.
export function hexBytes(text) {
  const hex = String(text ?? "").replace(/[^0-9a-fA-F]/g, "");
  const bytes = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

const MAX_SIDE = 1_000_000;
const valid = (width, height) => Number.isInteger(width) && Number.isInteger(height)
  && width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE ? { width, height } : null;

const u16be = (b, i) => i + 1 < b.length ? (b[i] << 8) | b[i + 1] : -1;
const u16le = (b, i) => i + 1 < b.length ? b[i] | (b[i + 1] << 8) : -1;
const u24le = (b, i) => i + 2 < b.length ? b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) : -1;
const u32be = (b, i) => i + 3 < b.length ? ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) : -1;
const u32le = (b, i) => i + 3 < b.length ? ((b[i + 3] << 24) >>> 0) + ((b[i + 2] << 16) | (b[i + 1] << 8) | b[i]) : -1;
const i32le = (b, i) => i + 3 < b.length ? (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) : 0;
const ascii = (b, i, n) => i + n <= b.length ? String.fromCharCode(...b.subarray(i, i + n)) : "";

function pngSize(b) {
  if (ascii(b, 1, 3) !== "PNG" || ascii(b, 12, 4) !== "IHDR") return null;
  return valid(u32be(b, 16), u32be(b, 20));
}

function gifSize(b) {
  return ascii(b, 0, 4) === "GIF8" ? valid(u16le(b, 6), u16le(b, 8)) : null;
}

function bmpSize(b) {
  if (ascii(b, 0, 2) !== "BM") return null;
  if (u32le(b, 14) === 12) return valid(u16le(b, 18), u16le(b, 20));
  return valid(Math.abs(i32le(b, 18)), Math.abs(i32le(b, 22)));
}

function webpSize(b) {
  if (ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8 ") return valid(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
  if (chunk === "VP8L" && b.length > 24) {
    const w = 1 + (((b[22] & 0x3f) << 8) | b[21]);
    const h = 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6));
    return valid(w, h);
  }
  if (chunk === "VP8X") return valid(1 + u24le(b, 24), 1 + u24le(b, 27));
  return null;
}

// The first start-of-frame marker's size; markers before it are skipped by
// their length, and a frame beyond the bytes read leaves the size unknown.
function jpegSize(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return valid(u16be(b, i + 7), u16be(b, i + 5));
    }
    const length = u16be(b, i + 2);
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

// An icon's largest entry, a width or height byte of 0 meaning 256.
function icoSize(b) {
  if (u16le(b, 0) !== 0 || u16le(b, 2) !== 1) return null;
  const count = u16le(b, 4);
  let best = null;
  for (let n = 0; n < count && 6 + n * 16 + 1 < b.length; n++) {
    const at = 6 + n * 16;
    const size = valid(b[at] || 256, b[at + 1] || 256);
    if (size && (!best || size.width * size.height > best.width * best.height)) best = size;
  }
  return best;
}

// The first directory's ImageWidth and ImageLength tags.
function tiffSize(b) {
  const order = ascii(b, 0, 2);
  if (order !== "II" && order !== "MM") return null;
  const u16 = order === "II" ? u16le : u16be, u32 = order === "II" ? u32le : u32be;
  if (u16(b, 2) !== 42) return null;
  const dir = u32(b, 4), count = u16(b, dir);
  if (dir < 8 || count < 0) return null;
  let width = 0, height = 0;
  for (let n = 0; n < count; n++) {
    const at = dir + 2 + n * 12;
    if (at + 12 > b.length) break;
    const tag = u16(b, at), type = u16(b, at + 2);
    const value = type === 3 ? u16(b, at + 8) : type === 4 ? u32(b, at + 8) : 0;
    if (tag === 256) width = value;
    else if (tag === 257) height = value;
  }
  return valid(width, height);
}

// The root element's width and height in user units, else its viewBox.
function svgSize(b) {
  let text = "";
  for (let i = 0; i < Math.min(b.length, 65536); i += 4096) text += String.fromCharCode(...b.subarray(i, Math.min(i + 4096, b.length, 65536)));
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return null;
  const attr = (name) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag)?.[1]?.trim() ?? null;
  const length = (value) => {
    const match = /^(\d+(?:\.\d+)?)(px)?$/i.exec(value ?? "");
    return match ? Math.round(Number(match[1])) : null;
  };
  const width = length(attr("width")), height = length(attr("height"));
  if (width && height) return valid(width, height);
  const box = (attr("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if (box.length === 4 && box.every(Number.isFinite)) return valid(Math.round(box[2]), Math.round(box[3]));
  return null;
}

const READERS = {
  png: pngSize, gif: gifSize, bmp: bmpSize, webp: webpSize, jpg: jpegSize, jpeg: jpegSize,
  ico: icoSize, tif: tiffSize, tiff: tiffSize, svg: svgSize,
};

// The picture's { width, height } in pixels, or null when the bytes do not
// say (a format that does not match its extension, a header cut short).
export function imageSize(bytes, ext) {
  const read = READERS[ext];
  if (!read || !bytes?.length) return null;
  try { return read(bytes); } catch { return null; }
}

// How many leading bytes the size needs: JPEG, TIFF and SVG headers can sit
// past a long metadata block; the rest fit in a few dozen bytes.
export const imageHeadBytes = (ext) => (ext === "jpg" || ext === "jpeg" || ext === "tif" || ext === "tiff" || ext === "svg" ? 65536 : 512);
