// Only the forms Git writes with the default marker size of 7: `<<<<<<<`,
// `|||||||` and `>>>>>>>` followed by a space or the line end, and `=======`
// alone on its line (a trailing CR allowed). Longer or shorter runs, such as a
// setext underline or a `>>> f()` doctest, are content. A custom
// `conflict-marker-size` attribute is not honored: size 7 is assumed.
const marker = /^(?:([<|>])\1{6}(?: |\r?$)|(=)\2{6}\r?$)/;

export function startConflictParse(text, { maxBytes, maxLines }) {
  const unsupported = typeof text !== "string" || text.length > maxBytes;
  return { text, maxBytes, maxLines, bytes: 0, offset: 0, count: 0, blocks: [],
    block: null, side: null, done: unsupported, unsupported };
}

function utf8Size(text) {
  let size = text.length;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x80) size += unit < 0x800 || (unit >= 0xd800 && unit <= 0xdfff) ? 1 : 2;
  }
  return size;
}

// Each turn consumes at most a slice of lines. A malformed sequence invalidates
// the whole file, including blocks that were complete before the bad marker.
export function parseConflictSlice(state, deadline, limit = 128) {
  const { text } = state;
  for (let i = 0; !state.done && i < limit && Date.now() < deadline; i++) {
    if (state.offset === text.length) {
      state.done = true;
      state.unsupported = Boolean(state.block) || !state.blocks.length;
      break;
    }
    const start = state.offset;
    const newline = text.indexOf("\n", start);
    state.offset = newline < 0 ? text.length : newline + 1;
    const raw = text.slice(start, state.offset);
    const line = raw.replace(/\r?\n$/, "");
    const found = marker.exec(line);
    const kind = found ? found[1] ?? found[2] : undefined;
    const block = state.block;
    // A replacement character may be a lossy decode of a binary file.
    state.bytes += utf8Size(raw);
    if (++state.count > state.maxLines || state.bytes > state.maxBytes || /[\0\ufffd]/.test(raw)) {
      state.unsupported = state.done = true;
    } else if (kind === "<" && !block) {
      state.block = { start, end: null, a: [], b: [], base: null, incoming: null };
      state.side = "a";
    } else if (kind === "|" && state.side === "a") {
      block.base = [];
      state.side = "base";
    } else if (kind === "=" && !block) {
      // A stray `=======` outside a block is content, such as a setext underline.
    } else if (kind === "=" && (state.side === "a" || state.side === "base")) {
      state.side = "b";
    } else if (kind === ">" && state.side === "b") {
      block.end = state.offset;
      block.incoming = line.slice(8).trim() || null;
      state.blocks.push(block);
      state.block = state.side = null;
    } else if (kind) {
      state.unsupported = state.done = true;
    } else if (block) {
      block[state.side].push(raw);
    }
  }
  if (state.unsupported) state.blocks = [];
}

export function replaceConflictBlock(text, block, choice) {
  const a = () => block.a.join("");
  const b = () => block.b.join("");
  let replacement;
  switch (choice) {
    case "a": replacement = a(); break;
    case "b": replacement = b(); break;
    case "ab": replacement = a() + b(); break;
    case "ba": replacement = b() + a(); break;
    default: return null;
  }
  return text.slice(0, block.start) + replacement + text.slice(block.end);
}
