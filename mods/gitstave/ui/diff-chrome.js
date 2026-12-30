// Controls and row content shared by the History and Changes diff panes.
import { div, svg } from "gpui-kit";
import { h_flex, Input } from "gpui-base";
import { icon } from "./icons.js";

export const DIFF_ROW = 20;

export function diffText(row, deco, t, mono, SYNTAX, band) {
  const runs = row.kind === "+" || row.kind === "-" || row.kind === " " ? deco?.runs : null;
  if (!runs) return div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5)
    .when(row.kind === "", (e) => e.text_color(t.dim)).child(row.text ?? " ");
  return h_flex().flex_1().min_w(0).whitespace_nowrap().font_family(mono).text_size(10.5)
    .children(runs.map((run) => div().flex_none().whitespace_nowrap()
      .text_color(SYNTAX[run.kind] ?? t.foreground)
      .when(Boolean(run.word), (e) => e.bg(band))
      .child(run.text || " ")));
}

function toggleButton(app, t, prefix, kind, label, active) {
  return h_flex().id(`${prefix}-${kind}`).h(20).px(6).flex_none().items_center().rounded(5)
    .text_size(10).cursor_pointer()
    .bg(active ? t.selected : t.raised)
    .when(active, (e) => e.border_1().border_color(t.border))
    .text_color(active ? t.foreground : t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => app.diffToggle(kind, cx))
    .child(label);
}

// The switch between an image file's text diff (an SVG's) and its picture;
// null for a diff that has only one of them.
export function imageToggle(app, t, prefix, d) {
  return app.canToggleImage(d) ? toggleButton(app, t, prefix, "image", "image", app.diffOptions.image) : null;
}

// The header's diff options - the picture of an SVG, ignore whitespace, more
// context, find, side by side - shared with the History drawer's diff, ids
// apart by `prefix`.
export function diffToggles(app, t, prefix) {
  const opts = app.diffOptions;
  const button = (kind, label, active) => toggleButton(app, t, prefix, kind, label, active);
  const picture = imageToggle(app, t, prefix, app.activeDiff());
  return h_flex().id(`${prefix}-toggles`).gap(4).flex_none().items_center()
    .when(Boolean(picture), (e) => e.child(picture))
    .child(button("whitespace", "w", opts.whitespace))
    .child(button("context", `U${opts.context}`, opts.context !== 3))
    .child(button("find", "find", Boolean(app.diffFind)))
    .child(button("side", "side", opts.side));
}

// The find strip under the header: the query, its position among the
// matches, the two stepping arrows and the close. Enter steps forward,
// Shift+Enter back, Escape closes.
export function findStrip(app, t, prefix) {
  const f = app.diffFind;
  if (!f) return null;
  const matches = app.diffFindMatches();
  const at = matches.length ? Math.max(0, Math.min(f.at, matches.length - 1)) + 1 : 0;
  return h_flex().id(`${prefix}-find`).h(28).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border).bg(t.raised)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(svg(icon("search")).size(11).flex_none().text_color(t.dim))
    .child(Input.new(app.diffFindField).id(`${prefix}-find-input`).flex_1().min_w(0).h(22).text_size(11).text_color(t.foreground))
    .child(div().flex_none().text_size(10).text_color(t.dim)
      .child(matches.length ? `${at}/${matches.length}` : "no matches"))
    .child(div().id(`${prefix}-find-prev`).h(20).px(6).flex_none().items_center().rounded(5).text_size(10)
      .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => app.diffFindJump(-1, cx)).child("\u2191"))
    .child(div().id(`${prefix}-find-next`).h(20).px(6).flex_none().items_center().rounded(5).text_size(10)
      .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => app.diffFindJump(1, cx)).child("\u2193"))
    .child(div().id(`${prefix}-find-close`).h(20).px(6).flex_none().items_center().rounded(5).text_size(11)
      .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => app.diffToggle("find", cx)).child("\u00D7"));
}

// One visual row of the side-by-side layout: the paired old and new sides,
// each with its own line number; `at` keeps the row's decoration reachable.
export function sideRow(item, deco, t, mono, SYNTAX, band, matches) {
  if (item.kind === "@") return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised)
    .text_color(t.dim).font_family(mono).text_size(10.5).child(item.row.text ?? "");
  if (item.kind === "") return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate()
    .font_family(mono).text_size(10).text_color(t.dim).child(item.row.text ?? " ");
  const cell = (side) => {
    if (!side) return h_flex().flex_1().min_w(0).h_full().border_r(1).border_color(t.border);
    const row = side.row;
    const bg = matches?.has(side.at) ? t.selected
      : row.kind === "+" ? t.diffAdded : row.kind === "-" ? t.diffRemoved : null;
    return h_flex().flex_1().min_w(0).h_full().gap(4).overflow_hidden()
      .when(Boolean(bg), (e) => e.bg(bg))
      .child(div().w(34).flex_none().text_right()
        .text_color(row.kind === "+" ? t.diffAddedNumber : row.kind === "-" ? t.diffRemovedNumber : t.diffContextNumber)
        .text_size(9.5).child(side.number === undefined ? "" : String(side.number)))
      .child(diffText(row, deco ? deco[side.at] : null, t, mono, SYNTAX, band));
  };
  return h_flex().w_full().h(DIFF_ROW).flex_none()
    .child(cell(item.left)).child(cell(item.right));
}
