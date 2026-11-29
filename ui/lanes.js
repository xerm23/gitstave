// Draws the lane segments the history reader returns. A row's segments use
// y = 0 at its top, 0.5 at the dot, and 1 at its bottom, so pages joined at a
// row boundary keep their lines continuous.
import { div, PathBuilder } from "gpui-kit";

export const LANE = 12;
export const GRAPH_PAD = 7;
export const laneWidth = (width) => GRAPH_PAD * 2 + Math.max(1, width) * LANE;
export const laneColors = (t) => [t.ansi4, t.ansi2, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi10, t.ansi13, t.ansi11, t.ansi14, t.ansi9];

const px = (lane) => GRAPH_PAD + lane * LANE + LANE / 2;

export function graphCell(row, width, height, t, opts = {}) {
  const colors = laneColors(t);
  const paths = new Map();
  for (const segment of row?.segments ?? []) {
    const [from, fromY, to, toY, colorLane, dashed] = segment;
    const color = colors[Math.abs(colorLane) % colors.length];
    const key = `${from}:${fromY}:${to}:${toY}:${color}`;
    let path = paths.get(key);
    if (!path) {
      path = PathBuilder.stroke(1.7);
      paths.set(key, path);
    }
    const x1 = px(from), y1 = fromY * height, x2 = px(to), y2 = toY * height;
    path.move_to(x1, y1);
    if (from === to) path.line_to(x2, y2);
    else {
      const mid = (y1 + y2) / 2;
      path.cubic_bezier_to(x2, y2, x1, mid, x2, mid);
    }
    if (dashed) path.dash_array([3, 3]);
  }
  const lane = row?.lane ?? 0;
  const color = opts.dim ? t.dim : colors[Math.abs(lane) % colors.length];
  const dot = div().absolute().left(px(lane) - 4).top(height / 2 - 4).size(8).rounded(4);
  return div().relative().flex_none().w(opts.pixelWidth ?? laneWidth(width)).h(height).overflow_hidden()
    .children([...paths.values()].map((path) => window.paint_path(path.build(), color).absolute().top(0).left(0).size_full()))
    .child(opts.head ? dot.bg(t.background).border(2).border_color(color) : dot.bg(color));
}
