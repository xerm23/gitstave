// Copies of the image versions a diff compares, for the panes to draw.
// Herdr's `image()` loads only from under its app home, so each version is
// copied into the installed mod's `.patches/images` (the folder the mod may
// write, see changes.js) and named by the hash of its bytes: a version read
// twice is one file, and a name never shows other content, so the host's
// image cache cannot go stale. Specs and keys are in image-info.js.
//
//   readImages(repo, sides, options?) -> Promise<{ before, after }>
//     One shell round for both sides. Blobs go through `cat-file --filters`
//     (checkout form: LFS, clean/smudge), the disk side is copied as is; a
//     symlink or a missing file reads as missing. Each side is null when its
//     spec was null, else one of
//       { asset, file, size, width, height }  // asset: the path image() takes
//                                              // (relative to the app home);
//                                              // file: the copy's absolute path;
//                                              // width/height null when unknown
//       { missing: true }                      // no such blob or file
//       { large: true, size, width?, height? } // over MAX_IMAGE_BYTES or
//                                              //   MAX_IMAGE_PIXELS: not drawn
//       { failed: true }                       // Git could not read or copy it
//     Throws when the round itself fails. Every so often the same round
//     removes copies a day old and all but the newest KEEP_FILES, so the
//     folder stays small while the panes keep what they show (a copy read
//     again is touched).
import { git, READ } from "./git.js";
import { PATCH_DIR } from "./changes.js";
import { hexBytes, imageHeadBytes, imageSize, isVectorImage } from "./image-info.js";
import { mkdir } from "fs/promises";

export const IMAGE_ASSETS = "mods/gitstave/.patches/images";
export const IMAGE_DIR = PATCH_DIR ? `${PATCH_DIR}/images` : "";
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 50_000_000;
const KEEP_FILES = 300;
const KEEP_MINUTES = 24 * 60;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
let lastSweep = 0;

// $1 the folder, $2 the byte cap, $3 whether to sweep, then five words per
// side: kind (blob or worktree), rev, path, extension, bytes of header to
// dump. One line per side: missing, failed, "large <size>", or
// "ok <name> <size> <hex header>". The "./" prefix keeps a path from reading
// as an option or a magic pathspec, and MSYS from rewriting names like k=/y.
const SCRIPT = "alias.gitstave-image=!f() { dir=$1; max=$2; sweep=$3; shift 3; "
  + "if test \"$sweep\" = 1; then "
  + `/usr/bin/find "$dir" -maxdepth 1 -type f -mmin +${KEEP_MINUTES} -exec rm -f {} + 2>/dev/null; `
  + `ls -t "$dir" 2>/dev/null | tail -n +${KEEP_FILES + 1} | while IFS= read -r n; do rm -f "$dir/$n"; done; fi; `
  + "while test $# -ge 5; do kind=$1; rev=$2; path=$3; ext=$4; lead=$5; shift 5; "
  + "if test \"$kind\" = worktree; then "
  + "if test -L \"./$path\" || ! test -f \"./$path\"; then echo missing; continue; fi; "
  + "size=$(wc -c < \"./$path\" | tr -d ' '); "
  + "else size=$(git cat-file -s \"$rev:./$path\" 2>/dev/null) || { echo missing; continue; }; fi; "
  + "case $size in ''|*[!0-9]*) echo failed; continue;; esac; "
  + "if test \"$size\" -gt \"$max\"; then echo \"large $size\"; continue; fi; "
  + "tmp=$(mktemp \"$dir/.part-XXXXXX\") || { echo failed; continue; }; "
  + "if test \"$kind\" = worktree; then cat \"./$path\" > \"$tmp\"; "
  + "else git cat-file --filters --path=\"./$path\" \"$rev:./$path\" > \"$tmp\"; fi || { rm -f \"$tmp\"; echo failed; continue; }; "
  + "size=$(wc -c < \"$tmp\" | tr -d ' '); "
  + "if test \"$size\" -gt \"$max\"; then rm -f \"$tmp\"; echo \"large $size\"; continue; fi; "
  + "oid=$(git hash-object --no-filters --stdin < \"$tmp\") || { rm -f \"$tmp\"; echo failed; continue; }; "
  + "name=$oid.$ext; "
  + "if test -f \"$dir/$name\"; then rm -f \"$tmp\"; touch \"$dir/$name\"; "
  + "elif ! mv -f \"$tmp\" \"$dir/$name\"; then rm -f \"$tmp\"; test -f \"$dir/$name\" || { echo failed; continue; }; fi; "
  + "printf 'ok %s %s ' \"$name\" \"$size\"; "
  + "head -c \"$lead\" \"$dir/$name\" | od -An -v -tx1 | tr -d ' \\n'; echo; "
  + "done; }; f";

function parseSide(line, ext) {
  const words = String(line ?? "").trim().split(" ");
  if (words[0] === "missing") return { missing: true };
  if (words[0] === "large") return { large: true, size: Number(words[1]) || 0 };
  if (words[0] !== "ok" || !/^[0-9a-f]{40,64}\.[a-z]+$/.test(words[1] ?? "")) return { failed: true };
  const size = Number(words[2]) || 0;
  const dims = imageSize(hexBytes(words[3] ?? ""), ext);
  const width = dims?.width ?? null, height = dims?.height ?? null;
  if (dims && !isVectorImage(ext) && width * height > MAX_IMAGE_PIXELS) return { large: true, size, width, height };
  return { asset: `${IMAGE_ASSETS}/${words[1]}`, file: `${IMAGE_DIR}/${words[1]}`, size, width, height };
}

/** Copies both versions of an image diff where Herdr can draw them.
 *  @param {{root: string}} repo
 *  @param {{before: object|null, after: object|null}} sides from image-info.js
 *  @param {{ext: string}} options the file's image extension */
export async function readImages(repo, sides, { ext } = {}) {
  const root = repo?.root;
  if (!root) throw new Error("readImages needs a resolved repository");
  if (!IMAGE_DIR) throw new Error("The app home could not be resolved for the image folder.");
  if (!/^[a-z]+$/.test(ext ?? "")) throw new Error("readImages needs the file's image extension");
  const order = ["before", "after"].filter((side) => sides?.[side]);
  const result = { before: null, after: null };
  if (!order.length) return result;
  const args = [];
  for (const side of order) {
    const spec = sides[side];
    const path = typeof spec.worktree === "string" ? spec.worktree : spec.path;
    if (typeof path !== "string" || !path || path.includes("\0")) throw new Error("Invalid image path.");
    args.push(typeof spec.worktree === "string" ? "worktree" : "blob", String(spec.rev ?? ""), path, ext, String(imageHeadBytes(ext)));
  }
  await mkdir(IMAGE_DIR, { recursive: true });
  const sweep = Date.now() - lastSweep > SWEEP_EVERY_MS;
  if (sweep) lastSweep = Date.now();
  const res = await git(root, [...READ, "-c", SCRIPT, "gitstave-image", IMAGE_DIR, String(MAX_IMAGE_BYTES), sweep ? "1" : "0", ...args],
    { timeout: 60_000 });
  if (res.code !== 0) throw new Error(res.stderr?.trim() || "Could not read the image versions.");
  const lines = String(res.stdout ?? "").split(/\r?\n/).filter((line) => line.trim());
  order.forEach((side, i) => { result[side] = parseSide(lines[i], ext); });
  return result;
}
