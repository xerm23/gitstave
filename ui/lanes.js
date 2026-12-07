// Draws the lane segments the history reader returns. A row's segments use
// y = 0 at its top, 0.5 at its dot, and 1 at its bottom, so pages joined at a
// row boundary keep their lines continuous.
import { div, PathBuilder } from "gpui-kit";

export const LANE = 12;
export const GRAPH_PAD = 7;
// Drawing only: at most this many lanes are laid into paths. The lane layout
// itself stays complete - a row keeps its real lane, and a commit beyond the
// cap still shows its dot at the graph's right edge with a mark that more
// lanes exist, instead of the hundreds of path segments that once pushed a
// render past the host's script budget.
export const LANE_CAP = 40;
export const laneWidth = (width) => GRAPH_PAD * 2 + Math.max(1, width) * LANE;
// The widest a row's graph cell grows; lanes past it are marked at the edge.
export const GRAPH_MAX = 240;
const counts = new WeakMap();
// How many lanes a row itself draws: one more than the highest lane among
// its dot and its segments (lines passing through included), capped at
// LANE_CAP. Memoized per row object, so render never walks a row twice.
export function rowLanes(row) {
  if (!row || typeof row !== "object") return 1;
  let count = counts.get(row);
  if (count !== undefined) return count;
  let top = row.lane ?? 0;
  for (const segment of row.segments ?? []) top = Math.max(top, segment[0], segment[2]);
  count = Math.min(LANE_CAP, top + 1);
  counts.set(row, count);
  return count;
}
// A row's own cell width: its lanes, at least one lane and at most GRAPH_MAX.
export const rowGraphWidth = (row) => Math.min(GRAPH_MAX, laneWidth(rowLanes(row)));
const palette = ["ansi4", "ansi2", "ansi5", "ansi3", "ansi6", "ansi1", "ansi12", "ansi10", "ansi13", "ansi11", "ansi14", "ansi9"];
export const laneColor = (t, lane = 0) => t[palette[Math.abs(lane) % palette.length]];

const px = (lane) => GRAPH_PAD + lane * LANE + LANE / 2;

export function graphCell(row, width, height, t, opts = {}) {
  const cellW = opts.pixelWidth ?? laneWidth(width);
  const edge = cellW - GRAPH_PAD - LANE / 2;
  const paths = new Map();
  // Lanes that do not fit the cell are marked too, not clipped silently.
  let beyond = (row?.lane ?? 0) >= LANE_CAP || laneWidth(rowLanes(row)) > cellW;
  for (const segment of row?.segments ?? []) {
    const [from, fromY, to, toY, colorLane, dashed] = segment;
    if (from >= LANE_CAP && to >= LANE_CAP) { beyond = true; continue; }
    if (from >= LANE_CAP || to >= LANE_CAP) beyond = true;
    const color = laneColor(t, colorLane);
    const key = `${color}:${Boolean(dashed)}`;
    let entry = paths.get(key);
    if (!entry) {
      const path = PathBuilder.stroke(1.7);
      if (dashed) path.dash_array([3, 3]);
      // The straight pieces of one lane merge into a single line: the
      // commit's own lane arrives as two collinear halves (into the dot,
      // then out of it).
      entry = { path, color, curves: [], straights: new Map() };
      paths.set(key, entry);
    }
    const x1 = from >= LANE_CAP ? edge : px(from), y1 = fromY * height;
    const x2 = to >= LANE_CAP ? edge : px(to), y2 = toY * height;
    if (from === to) {
      const span = entry.straights.get(from);
      if (span) { span[1] = Math.min(span[1], y1); span[2] = Math.max(span[2], y2); }
      else entry.straights.set(from, [x1, y1, y2]);
      continue;
    }
    entry.curves.push([x1, y1, x2, y2]);
  }
  for (const { path, curves, straights } of paths.values()) {
    for (const [x1, y1, x2, y2] of curves) {
      const mid = (y1 + y2) / 2;
      path.move_to(x1, y1);
      path.cubic_bezier_to(x2, y2, x1, mid, x2, mid);
    }
    for (const [x, y1, y2] of straights.values()) {
      path.move_to(x, y1);
      path.line_to(x, y2);
    }
  }
  const lane = row?.lane ?? 0;
  const color = opts.dim ? t.dim : laneColor(t, lane);
  const dot = div().absolute().left(Math.min(px(lane) - 4, cellW - 12)).top(height / 2 - 4).size(8).rounded(4);
  return div().relative().flex_none().w(cellW).h(height).overflow_hidden()
    .children([...paths.values()].map(({ path, color }) => window.paint_path(path.build(), color).absolute().top(0).left(0).size_full()))
    // A row whose commit or segments sit beyond the cap keeps a mark at the
    // edge, so the lanes it does not draw still say they are there.
    .when(beyond, (e) => e.child(div().id("gch-lanes-more").absolute().left(cellW - 8).top(1)
      .text_size(8).text_color(t.dim).child("\u203a")))
    .child(opts.head ? dot.bg(t.background).border(2).border_color(color) : dot.bg(color));
}
