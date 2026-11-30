// The changes reader returns a unified patch as text; History returns rows
// already. This turns the former into the same row shape the drawers draw,
// and decorates either kind for drawing: syntax runs coloured by the file's
// format (the lexer shared with Better Files), and the changed words inside a
// paired removed/added line marked, the way delta's word diff does.
import { languageOf, tokenizeLine, WHOLE_FILE_LINES } from "./syntax.js";

export function parseDiffRows(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  if (first < 0) return [];
  let oldLine = 0, newLine = 0;
  const rows = [];
  for (const line of lines.slice(first)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)?/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "@", text: line });
      continue;
    }
    const kind = line[0];
    if (kind === "-") rows.push({ kind: "-", number: oldLine++, text: line.slice(1) || " " });
    else if (kind === "+") rows.push({ kind: "+", number: newLine++, text: line.slice(1) || " " });
    else if (kind === " ") { oldLine++; rows.push({ kind: " ", number: newLine++, text: line.slice(1) || " " }); }
    else rows.push({ kind: "", text: line });
  }
  return rows;
}

export function diffWidth(rows) {
  let longest = 0;
  for (const row of rows ?? []) longest = Math.max(longest, String(row.text ?? "").length);
  return Math.max(360, Math.min(4000, 92 + Math.ceil(longest * 6.2)));
}

// The band over a row's changed words: the palette's own foreground at low
// alpha, so it lifts the added/removed background on either theme the way
// delta shades a word-level edit.
export const wordBand = (t) => `${String(t.foreground ?? "#808080").slice(0, 7)}2e`;

// Decorated rows for one diff, or null when there are none to draw. Each entry
// sits at its row's index: `{ runs }` for a text row the lexer coloured, with
// each run `{ text, kind }` (or `kind: null` for plain) and changed runs also
// carrying `word: true`; null for hunk headers, patch noise, and rows not
// lexed yet. Cached by rows identity, so a redraw reads the same object back.
const decoCache = new WeakMap();

// Rows lexed per call. The host interrupts a script that runs too long, and
// this pass runs inside a render: one whole-diff pass over a big file outruns
// the budget, the interrupted render never reaches its cache write, and every
// later render retries the same work and is interrupted again — the view can
// no longer be re-rendered at all. A slice is small enough that no single
// call can approach the budget; every render advances one slice, and the
// controller's timer pumps the rest between frames.
export const DECO_SLICE = 400;

export function decorateDiffRows(rows, path) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const key = String(path ?? "");
  let entry = decoCache.get(rows);
  if (entry && entry.path !== key) entry = null;
  // A diff too big to decorate at all stays plain, exactly as before.
  if (rows.length > WHOLE_FILE_LINES) {
    if (!entry) decoCache.set(rows, { path: key, deco: null, done: true });
    return null;
  }
  if (!entry) {
    entry = {
      path: key, deco: new Array(rows.length).fill(null),
      i: 0, markAt: 0, oldState: null, newState: null, done: false, banned: false,
    };
    decoCache.set(rows, entry);
  }
  if (entry.done || entry.banned) return entry.deco;
  try {
    lexRows(rows, entry);
    markRows(rows, entry);
    if (entry.i >= rows.length && entry.markAt >= rows.length) entry.done = true;
  } catch {
    // The host's interrupt reached the pass mid-run. Retrying the same work
    // on every render would wedge the view, so this diff degrades to plain
    // rows instead — undecorated beats unrenderable.
    entry.banned = true;
    entry.deco = null;
  }
  return entry.deco;
}

// Whether a diff's decoration still has rows to process: the controller's
// timer pumps them so a big diff finishes colouring without waiting for the
// pointer to cause the renders that advance it.
export function decoPending(rows, path) {
  if (!Array.isArray(rows) || !rows.length || rows.length > WHOLE_FILE_LINES) return false;
  const entry = decoCache.get(rows);
  if (!entry || entry.path !== String(path ?? "")) return true;
  return !entry.done && !entry.banned;
}

// Lexes up to DECO_SLICE more rows into the entry's deco. Whatever a line
// leaves open (a block comment, a template string) colours the next line
// too, so each side threads its own state through the rows it owns: the old
// state walks removed and context rows, the new state added and context
// rows. Both restart at a hunk header.
function lexRows(rows, entry) {
  const language = languageOf(entry.path);
  const end = Math.min(entry.i + DECO_SLICE, rows.length);
  for (; entry.i < end; entry.i++) {
    const row = rows[entry.i];
    if (row.kind === "@") { entry.oldState = null; entry.newState = null; continue; }
    if (row.kind === "-") {
      const out = tokenizeLine(row.text ?? "", language, entry.oldState);
      entry.oldState = out.state;
      entry.deco[entry.i] = { runs: out.runs };
    } else if (row.kind === "+") {
      const out = tokenizeLine(row.text ?? "", language, entry.newState);
      entry.newState = out.state;
      entry.deco[entry.i] = { runs: out.runs };
    } else if (row.kind === " ") {
      const out = tokenizeLine(row.text ?? "", language, entry.newState);
      entry.newState = out.state;
      entry.oldState = out.state;
      entry.deco[entry.i] = { runs: out.runs };
    }
  }
}

// Word-marks the removed/added pairs inside the rows lexed so far. A run of
// removed rows followed by a run of added ones is one edit, paired by
// position, with just the differing words marked on both sides — the way
// delta's word diff does. A pair whose runs straddle the lexed frontier
// waits for the rows after it rather than marking half of it.
function markRows(rows, entry) {
  const limit = entry.i;
  while (entry.markAt < limit) {
    if (rows[entry.markAt].kind !== "-") { entry.markAt++; continue; }
    let endOld = entry.markAt;
    while (endOld < limit && rows[endOld].kind === "-") endOld++;
    let endNew = endOld;
    while (endNew < limit && rows[endNew].kind === "+") endNew++;
    if (endNew === limit && limit < rows.length
      && (rows[limit].kind === "-" || rows[limit].kind === "+")) return;
    const pairs = Math.min(endOld - entry.markAt, endNew - endOld);
    for (let p = 0; p < pairs; p++) {
      const removed = rows[entry.markAt + p].text ?? "", added = rows[endOld + p].text ?? "";
      markWords(entry.deco[entry.markAt + p], wordRange(removed, added));
      markWords(entry.deco[endOld + p], wordRange(added, removed));
    }
    entry.markAt = Math.max(endNew, endOld);
  }
}

// A run of removed rows followed by a run of added ones is one edit. Pair them
// by position and mark just the words that differ on both sides, so a one-word
// change reads as one instead of two recoloured lines.
const SEGMENT = /\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]+/g;

// The char range of the words that differ between two lines, in the first
// line's coordinates, or null when nothing on that side changed.
function wordRange(text, other) {
  if (text === other) return null;
  const a = segments(text), b = segments(other);
  if (!a.length) return null;
  let k = 0;
  while (k < a.length && k < b.length && a[k].text === b[k].text) k++;
  let m = 0;
  while (m < a.length - k && m < b.length - k && a[a.length - 1 - m].text === b[b.length - 1 - m].text) m++;
  const start = a[k] ? a[k].start : a[a.length - 1].end;
  const end = m > 0 ? a[a.length - m].start : a[a.length - 1].end;
  return start < end ? [start, end] : null;
}

function segments(text) {
  const out = [];
  SEGMENT.lastIndex = 0;
  let match;
  while ((match = SEGMENT.exec(String(text)))) {
    out.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  }
  return out;
}

// Splits the row's runs at the char range and tags the covered parts.
function markWords(entry, range) {
  if (!entry || !range) return;
  const [start, end] = range;
  const out = [];
  let at = 0;
  for (const run of entry.runs) {
    const len = run.text.length;
    const from = Math.max(at, start), to = Math.min(at + len, end);
    if (from < to) {
      if (from > at) out.push({ text: run.text.slice(0, from - at), kind: run.kind });
      out.push({ text: run.text.slice(from - at, to - at), kind: run.kind, word: true });
      if (to < at + len) out.push({ text: run.text.slice(to - at), kind: run.kind });
    } else out.push(run);
    at += len;
  }
  entry.runs = out;
}
