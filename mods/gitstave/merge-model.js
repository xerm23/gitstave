// The merge tool's model, pure: no Git, no UI. It starts from the file Git
// wrote when the conflict happened (AUTO_MERGE), so every conflict keeps its
// place and its count once resolved, and reads the working file against it
// to tell which side each conflict took. The two sides Git merged are lined
// up beside the result with node-diff3's line diff.
//
// segments alternate: { common } text, then a { conflict } block, ... and
// always end with common text, so conflict `i` is segments[2 * i + 1].
// A pick is null (Git's block, markers and all), "a", "b", "ab", "ba", or
// { text } for a conflict edited by hand.
import { diffIndices } from "./node-diff3.js";
import { parseConflictSlice, startConflictParse } from "./conflict-blocks.js";

export const MERGE_CHOICES = ["a", "b", "ab", "ba"];
const SEARCH_LIMIT = 20_000;
const markerLine = /^(<{7}|={7}|>{7}|[|]{7})(?: |\r?$)/m;

export const splitLines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
export const bareLine = (line) => line.replace(/\r?\n$/, "");

function parseBlocks(text, limits) {
  if (typeof text !== "string") return null;
  const state = startConflictParse(text, limits);
  while (!state.done) parseConflictSlice(state, Infinity, Infinity);
  return state.unsupported ? null : state.blocks;
}

function segmentsOf(text, blocks) {
  const segments = [];
  let at = 0;
  blocks.forEach((block, index) => {
    segments.push({ common: text.slice(at, block.start) });
    segments.push({ conflict: index, raw: text.slice(block.start, block.end), a: block.a, b: block.b, base: block.base });
    at = block.end;
  });
  segments.push({ common: text.slice(at) });
  return segments;
}

export function choiceText(conflict, choice) {
  if (choice === null) return conflict.raw;
  if (typeof choice === "object") return choice.text;
  const a = conflict.a.join(""), b = conflict.b.join("");
  return choice === "a" ? a : choice === "b" ? b : choice === "ab" ? a + b : choice === "ba" ? b + a : null;
}

/** Whether a pick resolves its conflict: a side, or an edit without markers. */
export function pickResolved(pick) {
  return pick !== null && pick !== undefined && (typeof pick !== "object" || !markerLine.test(pick.text));
}

// Whether `text` is the conflict itself, written again with other marker
// labels: Git's `checkout -m`, which restores a conflict for Undo, says
// "ours" and "theirs" where the merge said HEAD and the branch.
function sameConflict(segment, text) {
  const blocks = parseBlocks(text, { maxBytes: Infinity, maxLines: Infinity });
  const block = blocks?.length === 1 ? blocks[0] : null;
  return Boolean(block && block.start === 0 && block.end === text.length
    && block.a.join("") === segment.a.join("") && block.b.join("") === segment.b.join(""));
}

/** Which pick each conflict has in `working`, or null when text outside the
 *  conflicts was edited (or the search ran too long). Git's block is tried
 *  first, then the sides; what is left between two common texts is an edit,
 *  unless it is the same conflict under other labels (still open). */
export function inferPicks(segments, working) {
  const picks = new Array((segments.length - 1) / 2).fill(null);
  let budget = SEARCH_LIMIT;
  const walk = (s, at) => {
    if (--budget < 0) return false;
    if (s === segments.length) return at === working.length;
    const segment = segments[s];
    if (segment.common !== undefined) {
      return working.startsWith(segment.common, at) && walk(s + 1, at + segment.common.length);
    }
    for (const choice of [null, ...MERGE_CHOICES]) {
      const text = choiceText(segment, choice);
      if (working.startsWith(text, at) && walk(s + 1, at + text.length)) {
        picks[segment.conflict] = choice;
        return true;
      }
    }
    const next = segments[s + 1].common, last = s + 2 === segments.length;
    const end = last ? (working.endsWith(next) ? working.length - next.length : -1)
      : next ? working.indexOf(next, at) : -1;
    if (end >= at && walk(s + 1, end)) {
      const text = working.slice(at, end);
      picks[segment.conflict] = sameConflict(segment, text) ? null : { text };
      return true;
    }
    return false;
  };
  return walk(0, 0) ? picks : null;
}

export function resultText(model, picks) {
  return model.segments.map((segment) => segment.common ?? choiceText(segment, picks[segment.conflict])).join("");
}

export function resolvedCount(picks) {
  return picks.filter(pickResolved).length;
}

// For each line of `merged`, the line of `side` it is (-1: not in that side),
// and the side's lines the merge dropped, keyed by the merged line they sat
// before (`merged.length` for the end).
function lineUp(side, merged) {
  const of = new Array(merged.length).fill(-1), extra = new Map();
  let i = 0, j = 0;
  const same = (to) => { while (j < to) of[j++] = i++; };
  for (const hunk of diffIndices(side.map((line) => line.text), merged.map((line) => line.text))) {
    const [sideStart, sideLength] = hunk.buffer1, [mergedStart, mergedLength] = hunk.buffer2;
    same(mergedStart);
    if (sideLength) extra.set(mergedStart, [...(extra.get(mergedStart) ?? []), ...range(sideStart, sideLength)]);
    i = sideStart + sideLength;
    j = mergedStart + mergedLength;
  }
  same(merged.length);
  return { of, extra };
}

const range = (start, length) => Array.from({ length }, (_, k) => start + k);
const lineObjects = (lines) => lines.map((line) => ({ text: bareLine(line) }));

/** Builds the model from Git's conflict file (`original`, AUTO_MERGE in
 *  working-tree form), the working file, and the two sides (stages 2 and 3).
 *  Without a usable `original` the working file's own conflicts are the
 *  model: those resolved before are then plain text. Null without markers. */
export function buildMergeModel({ original, working, ours, theirs }, limits) {
  let source = "original", blocks = parseBlocks(original, limits), segments, picks;
  if (blocks) {
    segments = segmentsOf(original, blocks);
    picks = inferPicks(segments, working);
  }
  if (!picks) {
    source = "working";
    blocks = parseBlocks(working, limits);
    if (!blocks) return null;
    segments = segmentsOf(working, blocks);
    picks = blocks.map(() => null);
  }
  for (const segment of segments) {
    if (segment.common !== undefined) segment.lines = lineObjects(splitLines(segment.common));
    else {
      segment.aLines = lineObjects(segment.a);
      segment.bLines = lineObjects(segment.b);
    }
  }
  const left = lineObjects(splitLines(ours ?? "")), right = lineObjects(splitLines(theirs ?? ""));
  const flat = (side) => segments.flatMap((segment) => segment.lines ?? segment[side]);
  const model = { source, segments, count: blocks.length, left, right, working };
  model.leftMap = lineUp(left, flat("aLines"));
  model.rightMap = lineUp(right, flat("bLines"));
  return { model, picks };
}

/** Rebuilds the picks for a newer working file. Null: start over. */
export function repick(model, working) {
  if (model.source === "working") return null;
  return inferPicks(model.segments, working);
}

/** The rows the three panes draw, one virtual-list row each: a `head` row
 *  per conflict, then its sides and its result; common lines with what
 *  each side had there; the lines the merge dropped from a side. `heads`
 *  holds each conflict's head row. Line objects are shared with the model,
 *  so their syntax runs carry over. */
export function layoutMerge(model, picks) {
  const rows = [], heads = [];
  const { left, right, leftMap, rightMap } = model;
  let a = 0, b = 0, out = 0;
  const cell = (lines, index) => index >= 0 ? { line: lines[index], n: index + 1 } : null;
  // A side's dropped lines wait for a result line that side lacks, so a
  // changed line sits beside what replaced it, and are drawn on their own
  // before anything that side has.
  const dropL = [], dropR = [];
  const queue = (fromA, toA, fromB, toB) => {
    for (let k = fromA; k < toA; k++) dropL.push(...(leftMap.extra.get(k) ?? []));
    for (let k = fromB; k < toB; k++) dropR.push(...(rightMap.extra.get(k) ?? []));
  };
  const take = (lines, queued) => ({ ...cell(lines, queued.shift()), dropped: true });
  const flush = () => {
    while (dropL.length || dropR.length) {
      rows.push({ kind: "dropped", left: dropL.length ? take(left, dropL) : null, right: dropR.length ? take(right, dropR) : null });
    }
  };
  for (const segment of model.segments) {
    if (segment.lines) {
      for (const line of segment.lines) {
        queue(a, a + 1, b, b + 1);
        const l = leftMap.of[a++], r = rightMap.of[b++];
        if ((l >= 0 && dropL.length) || (r >= 0 && dropR.length)) flush();
        rows.push({ kind: "common", mid: { line, n: ++out },
          left: l >= 0 ? cell(left, l) : dropL.length ? take(left, dropL) : null,
          right: r >= 0 ? cell(right, r) : dropR.length ? take(right, dropR) : null,
          from: l < 0 && r < 0 ? "both" : l < 0 ? "b" : r < 0 ? "a" : null });
      }
      continue;
    }
    const index = segment.conflict, pick = picks[index];
    queue(a, a + segment.aLines.length, b, b + segment.bLines.length);
    flush();
    heads.push(rows.length);
    rows.push({ kind: "head", conflict: index });
    const mid = pick === null ? [] : typeof pick === "object" ? lineObjects(splitLines(pick.text))
      : pick === "a" ? segment.aLines : pick === "b" ? segment.bLines
        : pick === "ab" ? [...segment.aLines, ...segment.bLines] : [...segment.bLines, ...segment.aLines];
    const count = Math.max(segment.aLines.length, segment.bLines.length, mid.length, 1);
    for (let k = 0; k < count; k++) {
      const l = k < segment.aLines.length ? leftMap.of[a + k] : -2, r = k < segment.bLines.length ? rightMap.of[b + k] : -2;
      rows.push({
        kind: "conflict", conflict: index,
        left: k < segment.aLines.length ? { line: segment.aLines[k], n: l >= 0 ? l + 1 : null } : null,
        right: k < segment.bLines.length ? { line: segment.bLines[k], n: r >= 0 ? r + 1 : null } : null,
        mid: k < mid.length ? { line: mid[k], n: ++out } : null,
        open: pick === null && k === 0,
      });
    }
    a += segment.aLines.length;
    b += segment.bLines.length;
  }
  queue(a, a + 1, b, b + 1);
  flush();
  return { rows, heads };
}
