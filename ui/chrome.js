// Small, shared pieces of the client that use the Gitstave palette.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { icon } from "./icons.js";

// A dialog card as tall as what it holds, up to `cap` and the window, and
// scrolling past that. An `overflow_y_scrollbar` area fills its max height
// whatever it holds, which left an empty band under the buttons, so the
// card is a plain scroll area with a bar of its own laid over it. `fill`
// gets the scroll area (padding and gap set) and returns it with children.
export function dialogCard(id, t, { w, cap = 480, height = 0, width = 0, p = 16, gap = 10 }, fill) {
  const maxH = Math.max(3, Math.min(cap, (height || cap + 12) - 12));
  return v_flex().relative().w(Math.max(1, Math.min(w, (width || w + 12) - 12))).max_w_full().flex_none()
    .max_h(maxH).rounded(8).overflow_hidden().bg(t.surface).border_1().border_color(t.border)
    .child(fill(v_flex().id(id).w_full().max_h(maxH - 2).overflow_y_scroll().p(p).gap(gap)))
    .child(Scrollbar.vertical(id).absolute().inset_0());
}

export function actionButton(id, label, onClick, t, opts = {}) {
  const { glyph = null, active = false, disabled = false, hint = null, primary = false, compact = false } = opts;
  // `danger` paints a destructive confirmation in the palette's red.
  const danger = Boolean(opts.danger);
  const bg = danger ? t.danger : primary ? t.solid : active ? t.selected : t.raised;
  const fg = danger ? t.danger_foreground : primary ? t.solid_foreground : active ? t.foreground : t.muted;
  return h_flex().id(id).h(compact ? 22 : 26).px(compact ? 7 : 9).gap(5).flex_none().items_center()
    .rounded(6).bg(bg)
    .when(primary || active || danger, (e) => e.border_1().border_color(danger ? t.danger : primary ? t.solid : t.border))
    .text_size(compact ? 11 : 11.5).text_color(fg)
    .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(danger ? t.danger : primary ? t.solid : t.hover)
      .text_color(danger ? t.danger_foreground : primary ? t.solid_foreground : t.foreground)))
    .when(disabled, (e) => e.opacity(0.45))
    .when(Boolean(onClick), (e) => e.on_click((event, cx) => {
      if (opts.reconcileClick) onClick(cx, event);
      else if (!disabled) onClick(cx);
    }))
    .when(Boolean(glyph), (e) => e.child(svg(icon(glyph)).size(compact ? 11 : 12).flex_none().text_color(fg)))
    .child(label)
    .when(Boolean(hint), (e) => e.child(div().text_color(disabled ? t.dim : t.dim).text_size(10.5).child(hint)))
    .when(opts.count > 0, (e) => e.child(countPill(opts.count, true, t)));
}

// The count pill of a tab, also drawn on action buttons such as Pull and Push.
function countPill(count, active, t) {
  return div().h(16).min_w(16).px(4).rounded(8)
    .bg(active ? t.border : t.raised).flex().items_center().justify_center().text_size(9.5).text_color(t.muted).child(String(count));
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

export function tab(id, label, active, onClick, t, count = null, indicator = null) {
  return h_flex().id(id).h(28).px(10).gap(5).flex_none().items_center().rounded(6).text_size(12)
    .when(active, (e) => e.bg(t.selected).text_color(t.foreground))
    .when(!active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .cursor_pointer().on_click((_e, cx) => onClick(cx))
    .child(label)
    .when(Boolean(indicator), (e) => e.child(indicator))
    .when(count !== null && count !== undefined, (e) => e.child(countPill(count, active, t)));
}

export function branchBadge(label, t, opts = {}) {
  const { color = t.accent, detached = false, ahead = 0, behind = 0, title = null, maxWidth = null } = opts;
  return h_flex().h(22).px(7).gap(5).min_w(0).flex_none().items_center().rounded(6)
    .bg(detached ? t.raised : color + "24").text_color(detached ? t.muted : color)
    .when(Boolean(title), (e) => e.max_w(260))
    .when(Boolean(maxWidth), (e) => e.max_w(maxWidth))
    .child(svg(icon(detached ? "commit" : "branch")).size(11).flex_none())
    .child(div().min_w(0).truncate().text_size(11).font_semibold().child(label))
    .when(ahead > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`\u2191${ahead}`)))
    .when(behind > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`\u2193${behind}`)));
}

export function chip(text, color, t, opts = {}) {
  const { active = false, colored = false, glyph = null, suffix = null, onClick = null, maxWidth = null } = opts;
  return h_flex().h(18).px(6).gap(3).flex_none().items_center().rounded(5).text_size(10.5)
    .bg(colored ? color + (active ? "66" : "4d") : active ? color + "2e" : t.raised)
    .border_1().border_color(colored || active ? color : t.border)
    .text_color(colored ? t.foreground : active ? color : t.muted)
    .when(colored && active, (e) => e.font_semibold())
    .when(Boolean(maxWidth), (e) => e.max_w(maxWidth))
    .when(Boolean(onClick), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .when(Boolean(onClick), (e) => e.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => onClick(cx)))
    .when(Boolean(glyph), (e) => e.child(svg(icon(glyph)).size(9).flex_none()))
    .child(div().min_w(0).truncate().child(text))
    // A suffix glyph never shrinks, so a long name truncates before it does.
    .when(Boolean(suffix), (e) => e.child(svg(icon(suffix)).size(9).flex_none()));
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

export const GROUP_HEADER_HEIGHT = 34;
export const GROUP_CORNER_RADIUS = 6;

export function groupHeader(group, count, t, selected, background, matchCount = null) {
  const label = group === "unstaged" ? "Unstaged" : group === "staged" ? "Staged" : "Conflicts";
  const color = group === "conflicts" ? t.ansi1 : t.foreground;
  // While a search filter is live the header shows the matches against the
  // group's total (`Unstaged 3/12`); the Select all / Deselect all control
  // keeps acting on every entry in the group, not just the visible ones.
  const number = matchCount !== null && matchCount !== count ? `${matchCount}/${count}` : String(count);
  return h_flex().h(GROUP_HEADER_HEIGHT).w_full().px(8).gap(6).items_center()
    .rounded_t(GROUP_CORNER_RADIUS).bg(background).text_size(10.5).cursor_pointer()
    .when(selected || group === "conflicts", (e) => e.child(div().w(12).flex_none().text_color(selected ? t.accent : t.dim).child(selected ? "\u2713" : "!")))
    .child(div().text_size(14).font_bold().text_color(color).child(label))
    .child(div().text_color(t.dim).child(number))
    .child(div().flex_1())
    .child(h_flex().h(22).px(8).flex_none().items_center().rounded(5).bg(t.surface)
      .text_color(t.foreground).hover((s) => s.bg(t.hover))
      .child(selected ? "Deselect all" : "Select all"));
}

export function metricText(text, t) {
  return div().text_size(9.5).text_color(t.dim).child(text);
}

export function separator(t) {
  return div().w(1).h(16).flex_none().bg(t.border);
}

// A row of borderless text tabs split by thin dividers, as in
// "Branches | Remotes | Commits". The active one gets the accent's text and a
// tinted background. Each item is { id, label, active, onClick, count }; a
// count of null or undefined draws no pill.
export function segmentTabs(items, t, opts = {}) {
  const compact = Boolean(opts.compact);
  const segment = (item) => {
    const active = Boolean(item.active);
    const shown = item.count !== null && item.count !== undefined;
    return h_flex().id(item.id).h(22).px(compact ? 6 : 8).gap(4).flex_none().items_center().rounded(5)
      .text_size(compact ? 10 : 10.5).cursor_pointer()
      .when(active, (e) => e.bg(t.accent + "1f").text_color(t.accent).font_semibold())
      .when(!active, (e) => e.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(Boolean(opts.stopPress), (e) => e.on_mouse_down("left", (_e, cx) => cx.stop_propagation()))
      .on_click((_e, cx) => item.onClick(cx))
      .child(item.label)
      .when(shown, (e) => e.child(div().h(14).min_w(14).px(3).rounded(7)
        .bg(active ? t.accent + "26" : t.raised).flex().items_center().justify_center().text_size(9)
        .text_color(active ? t.accent : t.muted).child(String(item.count))));
  };
  return h_flex().gap(compact ? 2 : 4).flex_none().items_center()
    .children(items.flatMap((item, i) => i > 0
      ? [div().w(1).h(12).flex_none().bg(t.border), segment(item)]
      : [segment(item)]));
}

