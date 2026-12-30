// The picture area that takes a diff's place for an image file (state in
// image-preview.js): Before and After side by side, stacked when the area is
// narrow, each fit to its half - a raster never enlarged past its own pixels,
// an SVG scaled to fill - over a checkerboard that shows transparency, with
// its pixel size and bytes underneath and a button that opens the copy in
// the default program. An added or a deleted image draws its one side, and
// two identical versions (a rename, a mode change) draw one picture.
import { div, image, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";
import { isVectorImage } from "../image-info.js";

const PAD = 10;
const GAP = 10;
const CAPTION_H = 20;
const STACK_BELOW = 440;
const CHECK = 8;

export function bytesText(n) {
  if (!Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// The picture's drawn size inside a box, or null when either is unknown
// (the image then fills the box, contained).
export function fitImage(side, box, vector) {
  if (!box || box.width < 8 || box.height < 8 || !side?.width || !side?.height) return null;
  const scale = Math.min(vector ? Infinity : 1, box.width / side.width, box.height / side.height);
  return { width: Math.max(1, Math.floor(side.width * scale)), height: Math.max(1, Math.floor(side.height * scale)) };
}

// One path per drawn size: alternate rows and columns of bands, filled
// even-odd, cross into a checkerboard. The few sizes on screen are kept.
const checkers = new Map();
function checker(width, height) {
  const key = `${width}x${height}`;
  let path = checkers.get(key);
  if (!path) {
    const b = PathBuilder.fill();
    for (let y = CHECK; y < height; y += CHECK * 2) {
      const end = Math.min(height, y + CHECK);
      b.add_polygon([[0, y], [width, y], [width, end], [0, end]], true);
    }
    for (let x = CHECK; x < width; x += CHECK * 2) {
      const end = Math.min(width, x + CHECK);
      b.add_polygon([[x, 0], [end, 0], [end, height], [x, height]], true);
    }
    path = b.build();
    if (checkers.size >= 8) checkers.delete(checkers.keys().next().value);
    checkers.set(key, path);
  }
  return path;
}

// Escapes keep the source ASCII.
const TIMES = "\u00D7", MINUS = "\u2212", ELLIPSIS = "\u2026";
const pixels = (side) => `${side.width} ${TIMES} ${side.height}`;

function sideMessage(side) {
  if (side?.large) {
    const dims = side.width && side.height ? `${pixels(side)}, ` : "";
    return `Too large to preview (${dims}${bytesText(side.size)}).`;
  }
  if (side?.failed) return "Git could not read this version.";
  return "Not found.";
}

function caption(app, t, id, label, side, other) {
  const dims = side?.width && side?.height ? pixels(side) : null;
  const otherDims = other?.width && other?.height ? pixels(other) : null;
  const delta = other && Number.isFinite(other.size) && Number.isFinite(side?.size) ? side.size - other.size : 0;
  return h_flex().h(CAPTION_H).flex_none().gap(8).items_center().min_w(0).overflow_hidden()
    .child(div().h(17).px(5).flex_none().rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child(label))
    .when(Boolean(dims), (e) => e.child(div().flex_none().text_size(10).text_color(otherDims && otherDims !== dims ? t.ansi3 : t.foreground).child(dims)))
    .when(Number.isFinite(side?.size), (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(bytesText(side.size))))
    .when(delta !== 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.muted)
      .child(`${delta > 0 ? "+" : MINUS}${bytesText(Math.abs(delta))}`)))
    .child(div().flex_1())
    .when(Boolean(side?.file), (e) => e.child(div().id(`${id}-open`).h(18).px(6).flex_none().rounded(4).text_size(10)
      .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => app.openImageCopy(side.file, cx))
      .child("Open")));
}

function panel(app, t, id, label, side, other, box, vector) {
  let body;
  if (side?.asset) {
    const size = fitImage(side, box, vector);
    body = size
      ? div().id(`${id}-picture`).relative().flex_none().w(size.width).h(size.height).overflow_hidden().bg(t.raised)
        .child(window.paint_path(checker(size.width, size.height), t.selected).absolute().top(0).left(0).size_full())
        .child(image(side.asset).absolute().top(0).left(0).size_full())
      : image(side.asset).size_full();
  } else {
    body = div().text_size(10.5).text_color(t.blocked).child(sideMessage(side));
  }
  return v_flex().id(id).flex_1().min_w(0).min_h(0).gap(6)
    .child(h_flex().flex_1().min_w(0).min_h(0).items_center().justify_center().overflow_hidden().child(body))
    .child(caption(app, t, id, label, side, other));
}

/** The picture area for `d` in `slot`, or null when the pane draws text. */
export function imagePane(app, t, slot, d, prefix) {
  const state = app.imageState(slot, d);
  if (!state) return null;
  const area = v_flex().id(`${prefix}-image`).flex_1().min_w(0).min_h(0).p(PAD).gap(8)
    .on_size_change((size, cx) => app.images.measure(slot, size, Number(settings().zoom) || 1, cx));
  if (state.loading) return area.child(div().text_size(11).text_color(t.dim).child(`Reading image${ELLIPSIS}`));
  const has = (side) => Boolean(side && !side.missing);
  const { before, after } = state;
  const panels = [];
  if (has(before) && has(after) && before.asset && before.asset === after.asset) panels.push(["same", "Unchanged", after, null]);
  else {
    if (has(before)) panels.push(["before", has(after) ? "Before" : "Deleted", before, null]);
    if (has(after)) panels.push(["after", has(before) ? "After" : "Added", after, has(before) ? before : null]);
  }
  const vector = isVectorImage(d.image?.ext);
  const measured = app.images.boxes.get(slot);
  const errorH = state.error ? 26 : 0;
  const inner = measured ? { width: measured.width - PAD * 2, height: measured.height - PAD * 2 - errorH } : null;
  const stacked = panels.length > 1 && Boolean(inner) && inner.width < STACK_BELOW;
  const box = inner && (stacked
    ? { width: inner.width, height: (inner.height - GAP) / 2 - CAPTION_H - 6 }
    : { width: (inner.width - GAP * (panels.length - 1)) / Math.max(1, panels.length), height: inner.height - CAPTION_H - 6 });
  return area
    .when(Boolean(state.error), (e) => e.child(div().h(18).flex_none().truncate().text_size(10.5).text_color(t.blocked).child(state.error)))
    .when(!panels.length && !state.error, (e) => e.child(div().text_size(11).text_color(t.dim).child("Neither version of this image was found.")))
    .child((stacked ? v_flex() : h_flex()).flex_1().min_w(0).min_h(0).gap(GAP)
      .children(panels.map(([key, label, side, other]) => panel(app, t, `${prefix}-image-${key}`, label, side, other, box, vector))));
}
