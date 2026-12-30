// The changes reader returns a unified patch as text; History returns rows
// already. This turns the former into the same row shape the drawers draw,
// and decorates either kind for drawing: syntax runs coloured by the file's
// format (the lexer shared with Better Files), and the changed words inside a
// paired removed/added line marked, the way delta's word diff does. The
// side-by-side layout pairs the same runs into two visual columns.
import { languageOf, tokenizeLine, WHOLE_FILE_LINES } from "./syntax.js";

// A line's CR is dropped for display but remembered: the n-th "-" of a run
// and the n-th "+" after it whose text matches but whose ending differs both
// get `eol`, "CRLF" or "LF" for that row's own ending, so the view can say why
// an identical-looking pair is a change. The CR never adds a row, so indexes
// match filterPatch in changes.js.
export function parseDiffRows(text) {
  const lines = String(text ?? "").replace(/\n$/, "").split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  if (first < 0) return [];
  let oldLine = 0, newLine = 0;
  const rows = [];
  let removed = [], added = [];
  const pairEol = () => {
    const n = Math.min(removed.length, added.length);
    for (let k = 0; k < n; k++) {
      const [a, aCr] = removed[k], [b, bCr] = added[k];
      if (aCr !== bCr && a.text === b.text) { a.eol = aCr ? "CRLF" : "LF"; b.eol = bCr ? "CRLF" : "LF"; }
    }
    removed = []; added = [];
  };
  for (const raw of lines.slice(first)) {
    const cr = raw.endsWith("\r");
    const line = cr ? raw.slice(0, -1) : raw;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)?/.exec(line);
    if (hunk) {
      pairEol();
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "@", text: line });
      continue;
    }
    const kind = line[0];
    if (kind === "-") {
      if (added.length) pairEol();
      const row = { kind: "-", number: oldLine++, text: line.slice(1) || " " };
      removed.push([row, cr]);
      rows.push(row);
    } else if (kind === "+") {
      const row = { kind: "+", number: newLine++, text: line.slice(1) || " " };
      added.push([row, cr]);
      rows.push(row);
    } else if (kind === "\\") rows.push({ kind: "", text: line });
    else {
      pairEol();
      if (kind === " ") { oldLine++; rows.push({ kind: " ", number: newLine++, text: line.slice(1) || " " }); }
      else rows.push({ kind: "", text: line });
    }
  }
  pairEol();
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
// later render retries the same work and is interrupted again - the view can
// no longer be re-rendered at all. A slice is small enough that no single
// call can approach the budget; every render advances one slice, and the
// controller's timer pumps the rest between frames.
export const DECO_SLICE = 400;

// Each call also stops once it has worked this long, checked after every row,
// so a slice of very long lines cannot outrun the budget either. The first
// row of a call is always done, so every call makes progress. An interrupt
// skips every catch and finally, so staying short is the only protection.
export const DECO_BUDGET_MS = 8;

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
      i: 0, markAt: 0, run: null, oldState: null, newState: null, done: false,
    };
    decoCache.set(rows, entry);
  }
  if (entry.done) return entry.deco;
  const deadline = Date.now() + DECO_BUDGET_MS;
  lexRows(rows, entry, deadline);
  markRows(rows, entry, deadline);
  if (entry.i >= rows.length && entry.markAt >= rows.length && !entry.run) entry.done = true;
  return entry.deco;
}

// Whether a diff's decoration still has rows to process: the controller's
// timer pumps them so a big diff finishes colouring without waiting for the
// pointer to cause the renders that advance it.
export function decoPending(rows, path) {
  if (!Array.isArray(rows) || !rows.length || rows.length > WHOLE_FILE_LINES) return false;
  const entry = decoCache.get(rows);
  if (!entry || entry.path !== String(path ?? "")) return true;
  return !entry.done;
}

// Lexes up to DECO_SLICE more rows, or until the deadline, into the entry's
// deco. Whatever a line leaves open (a block comment, a template string) colours the next line
// too, so each side threads its own state through the rows it owns: the old
// state walks removed and context rows, the new state added and context
// rows. Both restart at a hunk header.
function lexRows(rows, entry, deadline) {
  const language = languageOf(entry.path);
  const end = Math.min(entry.i + DECO_SLICE, rows.length);
  while (entry.i < end) {
    const row = rows[entry.i];
    if (row.kind === "@") { entry.oldState = null; entry.newState = null; }
    else if (row.kind === "-") {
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
    entry.i++;
    if (Date.now() >= deadline) return;
  }
}

// Word-marks the removed/added pairs inside the rows lexed so far. A run of
// removed rows followed by a run of added ones is one edit, paired by
// position, with just the differing words marked on both sides - the way
// delta's word diff does. A run that touches the lexed frontier waits for the
// rows after it rather than marking half of it. The run in progress lives on
// the entry (`run`: where it starts, where its scan has reached, the next pair
// to mark), so a call that hits the deadline, even in the middle of a long
// run, resumes there: rows are scanned and marked once each.
function markRows(rows, entry, deadline) {
  const limit = entry.i;
  for (;;) {
    let run = entry.run;
    if (!run) {
      while (entry.markAt < limit && rows[entry.markAt].kind !== "-") entry.markAt++;
      if (entry.markAt >= limit) return;
      run = entry.run = { start: entry.markAt, endOld: entry.markAt, endNew: -1, p: 0 };
    }
    if (run.endNew < 0) {
      while (run.endOld < limit && rows[run.endOld].kind === "-") run.endOld++;
      if (run.endOld === limit && limit < rows.length && rows[limit].kind === "-") return;
      run.endNew = run.endOld;
    }
    while (run.endNew < limit && rows[run.endNew].kind === "+") run.endNew++;
    if (run.endNew === limit && limit < rows.length && rows[limit].kind === "+") return;
    const pairs = Math.min(run.endOld - run.start, run.endNew - run.endOld);
    while (run.p < pairs) {
      const removed = rows[run.start + run.p].text ?? "", added = rows[run.endOld + run.p].text ?? "";
      markWords(entry.deco[run.start + run.p], wordRange(removed, added));
      markWords(entry.deco[run.endOld + run.p], wordRange(added, removed));
      run.p++;
      if (Date.now() >= deadline) { if (run.p >= pairs) break; return; }
    }
    entry.markAt = Math.max(run.endNew, run.endOld);
    entry.run = null;
    if (Date.now() >= deadline) return;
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

// Side-by-side pairing of a unified diff's rows: within each hunk, a run of
// removed rows followed by a run of added ones is one edit, paired by
// position the way markRows pairs words; leftovers pair with an empty other
// side, and context rows appear on both sides at their own line numbers.
// Each side entry carries the original row index (`at`) so the caller can
// look the row's decoration up, and `sidePairIndex` maps a row index to the
// visual position it is drawn at. Cached per rows identity.
const sideCache = new WeakMap();

export function sidePairs(rows) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const cached = sideCache.get(rows);
  if (cached) return cached.items;
  const items = [];
  const index = [];
  let oldNum = 0, newNum = 0;
  const hunk = (row) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)?/.exec(String(row.text ?? ""));
    if (match) { oldNum = Number(match[1]); newNum = Number(match[2]); }
  };
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row.kind === "@") {
      hunk(row);
      index[i] = items.length;
      items.push({ kind: "@", row, at: i });
      i++;
      continue;
    }
    if (row.kind !== "-" && row.kind !== "+" && row.kind !== " ") {
      index[i] = items.length;
      items.push({ kind: "", row, at: i });
      i++;
      continue;
    }
    if (row.kind === " ") {
      index[i] = items.length;
      items.push({ left: { row, number: oldNum, at: i }, right: { row, number: newNum, at: i } });
      oldNum++; newNum++; i++;
      continue;
    }
    // A run of removed rows followed by a run of added ones is one edit.
    const minus = [], plus = [];
    let j = i;
    while (j < rows.length && rows[j].kind === "-") minus.push(j++);
    while (j < rows.length && rows[j].kind === "+") plus.push(j++);
    const pairs = Math.min(minus.length, plus.length);
    for (let k = 0; k < pairs; k++) {
      const left = minus[k], right = plus[k];
      index[left] = items.length; index[right] = items.length;
      items.push({ left: { row: rows[left], number: rows[left].number, at: left },
        right: { row: rows[right], number: rows[right].number, at: right } });
    }
    for (let k = pairs; k < minus.length; k++) {
      index[minus[k]] = items.length;
      items.push({ left: { row: rows[minus[k]], number: rows[minus[k]].number, at: minus[k] }, right: null });
    }
    for (let k = pairs; k < plus.length; k++) {
      index[plus[k]] = items.length;
      items.push({ left: null, right: { row: rows[plus[k]], number: rows[plus[k]].number, at: plus[k] } });
    }
    oldNum += minus.length;
    newNum += plus.length;
    i = j;
  }
  sideCache.set(rows, { items, index });
  return items;
}

/** The visual position a row index is drawn at in the side-by-side layout. */
export function sidePairIndex(rows) {
  sidePairs(rows);
  return sideCache.get(rows)?.index ?? [];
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
