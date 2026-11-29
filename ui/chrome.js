// Small, shared pieces of the client's chrome. Everything here follows the
// active Herdr theme; there are no fixed colors or fonts.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { icon } from "./icons.js";

export function actionButton(id, label, onClick, t, opts = {}) {
  const { glyph = null, active = false, disabled = false, hint = null, primary = false, compact = false } = opts;
  const bg = primary ? t.solid : active ? t.selected : t.raised;
  const fg = primary ? t.solid_foreground : active ? t.foreground : t.muted;
  return h_flex().id(id).h(compact ? 22 : 26).px(compact ? 7 : 9).gap(5).flex_none().items_center()
    .rounded(6).bg(bg)
    .when(primary || active, (e) => e.border_1().border_color(primary ? t.solid : t.border))
    .text_size(compact ? 11 : 11.5).text_color(fg)
    .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(primary ? t.solid : t.hover).text_color(primary ? t.solid_foreground : t.foreground)))
    .when(disabled, (e) => e.opacity(0.45))
    .on_click((_e, cx) => { if (!disabled) onClick(cx); })
    .when(Boolean(glyph), (e) => e.child(svg(icon(glyph)).size(compact ? 11 : 12).flex_none().text_color(fg)))
    .child(label)
    .when(Boolean(hint), (e) => e.child(div().text_color(disabled ? t.dim : t.dim).text_size(10.5).child(hint)));
}

export function iconButton(id, glyph, tip, onClick, t, opts = {}) {
  const { active = false, disabled = false, compact = false } = opts;
  return h_flex().id(id).h(compact ? 22 : 26).px(compact ? 5 : 7).gap(5).flex_none().items_center().rounded(6).text_size(11.5)
    .text_color(active ? t.foreground : t.muted).when(active, (e) => e.bg(t.selected))
    .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .when(disabled, (e) => e.opacity(0.4))
    .on_click((_e, cx) => { if (!disabled) onClick(cx); })
    .child(svg(icon(glyph)).size(compact ? 11 : 13).flex_none())
    .when(Boolean(tip), (e) => e.child(div().text_size(11).child(tip)));
}

export function tab(id, label, active, onClick, t, count = null) {
  return h_flex().id(id).h(28).px(10).gap(5).flex_none().items_center().rounded(6).text_size(12)
    .when(active, (e) => e.bg(t.selected).text_color(t.foreground))
    .when(!active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .cursor_pointer().on_click((_e, cx) => onClick(cx))
    .child(label)
    .when(count !== null && count !== undefined, (e) => e.child(div().h(16).min_w(16).px(4).rounded(8)
      .bg(active ? t.border : t.raised).flex().items_center().justify_center().text_size(9.5).text_color(t.muted).child(String(count))));
}

export function branchBadge(label, t, opts = {}) {
  const { color = t.accent, detached = false, ahead = 0, behind = 0, title = null, maxWidth = null } = opts;
  return h_flex().h(22).px(7).gap(5).min_w(0).flex_none().items_center().rounded(6)
    .bg(detached ? t.raised : color + "24").text_color(detached ? t.muted : color)
    .when(Boolean(title), (e) => e.max_w(260))
    .when(Boolean(maxWidth), (e) => e.max_w(maxWidth))
    .child(svg(icon(detached ? "commit" : "branch")).size(11).flex_none())
    .child(div().min_w(0).truncate().text_size(11).font_semibold().child(label))
    .when(ahead > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`↑${ahead}`)))
    .when(behind > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`↓${behind}`)));
}

export function chip(text, color, t, opts = {}) {
  const { active = false, colored = false, glyph = null, onClick = null, maxWidth = null } = opts;
  return h_flex().h(18).px(6).gap(3).flex_none().items_center().rounded(5).text_size(10.5)
    .bg(colored ? color + (active ? "66" : "4d") : active ? color + "2e" : t.raised)
    .border_1().border_color(colored || active ? color : t.border)
    .text_color(colored ? t.foreground : active ? color : t.muted)
    .when(colored && active, (e) => e.font_semibold())
    .when(Boolean(maxWidth), (e) => e.max_w(maxWidth))
    .when(Boolean(onClick), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .when(Boolean(onClick), (e) => e.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => onClick(cx)))
    .when(Boolean(glyph), (e) => e.child(svg(icon(glyph)).size(9).flex_none()))
    .child(div().min_w(0).truncate().child(text));
}

export function emptyState(title, body, t, opts = {}) {
  const { glyph = "graph", error = false, action = null } = opts;
  return v_flex().flex_1().min_h(0).items_center().justify_center().gap(9).px(28).pb(30)
    .child(div().size(44).rounded(12).bg(t.raised).border_1().border_color(t.border).flex().items_center().justify_center()
      .child(svg(icon(glyph)).size(21).text_color(error ? t.ansi1 : t.muted)))
    .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child(title))
    .when(Boolean(body), (e) => e.child(div().max_w(320).text_center().text_size(11.5).text_color(t.muted).child(body)))
    .when(Boolean(action), (e) => e.child(action));
}

export function groupHeader(group, count, t, selected = false) {
  const label = group === "unstaged" ? "Unstaged" : group === "staged" ? "Staged" : "Conflicts";
  return h_flex().h(26).w_full().px(8).gap(6).items_center().bg(t.raised)
    .border_b(1).border_color(t.border).text_size(10.5)
    .child(div().w(12).flex_none().text_color(selected ? t.accent : t.dim).child(selected ? "✓" : group === "conflicts" ? "!" : "•"))
    .child(div().font_semibold().text_color(group === "conflicts" ? t.ansi1 : t.foreground).child(label))
    .child(div().text_color(t.dim).child(String(count)))
    .child(div().flex_1())
    .child(div().text_color(t.dim).text_size(9.5).child(selected ? "selected" : "select all"));
}

export function metricText(text, t) {
  return div().text_size(9.5).text_color(t.dim).child(text);
}

export function separator(t) {
  return div().w(1).h(16).flex_none().bg(t.border);
}

