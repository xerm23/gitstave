// Draws the merge tool (`mode: "merge"`, see merge-tool.js): a header with
// the conflict arrows and the resolved count, the three pane titles with the
// actions on the picked conflict, and one virtual list whose rows hold all
// three panes, so they scroll together.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list } from "gpui-base";
import { actionButton } from "./chrome.js";
import { diffText } from "./diff-chrome.js";
import { icon } from "./icons.js";
import { syntaxColors } from "./syntax.js";
import { MERGE_ROW, MERGE_HEAD_ROW } from "./merge-tool.js";

const button = (id, label, click, t, opts) => actionButton(`gm-${id}`, label, click, t, { compact: true, ...opts });
const note = (id, label, t, color) => div().id(`gm-${id}`).px(12).py(8).text_size(11).text_color(color ?? t.muted).child(label);

function badge(label, t, tint) {
  return div().flex_none().h(16).px(6).rounded(4).flex().items_center().text_size(9.5).font_semibold()
    .bg(`${tint}2e`).text_color(tint).child(label);
}

export function pickLabel(pick, sides) {
  if (pick === null || pick === undefined) return "Unresolved";
  if (typeof pick === "object") return "Edited by hand";
  return { a: `Uses ${sides[0]}`, b: `Uses ${sides[1]}`, ab: "Both, HEAD first", ba: "Both, incoming first" }[pick];
}

function header(tool, t) {
  const count = tool.model?.count ?? 0, resolved = tool.resolved();
  const arrows = (dir, glyph) => h_flex().id(`gm-${dir}`).w(24).h(22).flex_none().items_center().justify_center().rounded(5)
    .bg(t.raised).border_1().border_color(t.border).text_size(13).text_color(count > 1 ? t.foreground : t.dim)
    .when(count > 1, (e) => e.cursor_pointer().hover((h) => h.bg(t.hover)))
    .on_click((_e, cx) => tool.step(dir === "prev" ? -1 : 1, cx))
    .child(glyph);
  return h_flex().id("gm-header").h(40).flex_none().px(12).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border)
    .child(svg(icon("merge")).size(13).flex_none().text_color(t.accent))
    .child(div().flex_none().font_semibold().text_color(t.foreground).child("Merge"))
    .child(div().min_w(0).flex_1().truncate().text_color(t.muted).child(tool.spec?.file.path ?? ""))
    .child(h_flex().flex_none().gap(6).items_center()
      .child(arrows("prev", "\u2039"))
      .child(arrows("next", "\u203a"))
      .child(div().id("gm-count").min_w(84).text_size(11.5).font_semibold()
        .text_color(count && resolved === count ? t.ansi2 : t.foreground)
        .child(`${resolved}/${count} resolved`)))
    .child(div().flex_1())
    .when(Boolean(tool.pending), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child("Saving\u2026")))
    .child(button("mark", "Mark resolved", (cx) => tool.mark(cx), t, { primary: true, disabled: !tool.canMark() }))
    .child(button("close", "Close", () => tool.close(), t));
}

// Each pane's title, with what it can do to the picked conflict.
function titles(tool, t) {
  const sides = tool.sides(), pick = tool.picks[tool.current], off = !tool.model?.count || Boolean(tool.pending);
  const use = (choice, label) => button(`use-${choice}`, label, (cx) => tool.pick(choice, cx), t,
    { disabled: off || pick === choice, active: pick === choice });
  const column = (first) => h_flex().flex_1().min_w(0).h_full().px(10).gap(6).items_center()
    .when(!first, (e) => e.border_l(1).border_color(t.border));
  const count = tool.model?.count ?? 0;
  return h_flex().id("gm-titles").h(34).flex_none().bg(t.surface).border_b(1).border_color(t.border)
    .child(column(true)
      .child(badge("HEAD", t, t.accent))
      .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(sides[0]))
      .child(use("a", "Use \u2192")))
    .child(column(false)
      .child(badge("Result", t, t.ansi2))
      .child(div().min_w(0).flex_1().truncate().text_size(10.5).text_color(t.muted)
        .child(count ? `Conflict ${tool.current + 1} of ${count} \u00b7 ${pickLabel(pick, sides)}` : ""))
      .child(use("ab", "Both"))
      .child(use("ba", "Both, incoming first"))
      .child(button("reset", "Reset", (cx) => tool.pick(null, cx), t, { disabled: off || pick === null })))
    .child(column(false)
      .child(use("b", "\u2190 Use"))
      .child(badge("Incoming", t, t.ansi5))
      .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(sides[1])));
}

function cell(entry, t, mono, syntax, { first = false, bg = null, faded = false, empty = null } = {}) {
  return h_flex().flex_1().min_w(0).h_full().items_center().overflow_hidden()
    .when(Boolean(bg), (e) => e.bg(bg))
    .when(!first, (e) => e.border_l(1).border_color(t.border))
    .child(div().w(38).flex_none().pr(6).text_right().text_size(9.5).font_family(mono).text_color(t.dim)
      .child(entry?.n ? String(entry.n) : ""))
    .child(entry
      ? div().flex_1().min_w(0).overflow_hidden().when(faded, (e) => e.opacity(0.5))
        .child(diffText({ text: entry.line.text, kind: " " }, entry.line.runs ? { runs: entry.line.runs } : null, t, mono, syntax))
      : div().flex_1().min_w(0).text_size(10).text_color(t.dim).child(empty ?? ""));
}

function mergeRow(tool, row, t, mono, syntax) {
  const sides = tool.sides();
  if (row.kind === "head") {
    const pick = tool.picks[row.conflict], picked = row.conflict === tool.current, open = pick === null;
    return h_flex().h(MERGE_HEAD_ROW).items_center().gap(8).pr(10).bg(picked ? t.selected : t.raised)
      .border_t(1).border_color(t.border)
      .child(div().w(3).h_full().flex_none().when(picked, (e) => e.bg(t.accent)))
      .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.foreground).child(`Conflict ${row.conflict + 1}`))
      .child(div().min_w(0).flex_1().truncate().text_size(10.5).text_color(open ? t.ansi3 : t.ansi2).child(pickLabel(pick, sides)));
  }
  const conflict = row.kind === "conflict";
  const pick = conflict ? tool.picks[row.conflict] : undefined;
  const tint = (alpha) => `${t.ansi3}${alpha}`;
  const sideBg = (side) => {
    if (!conflict) return row[side]?.dropped ? t.diffRemoved : null;
    if (pick === null) return tint(row.conflict === tool.current ? "33" : "1c");
    return typeof pick === "string" && pick.includes(side === "left" ? "a" : "b") ? t.diffAdded : null;
  };
  const sideFaded = (side) => (conflict && pick !== null && !(typeof pick === "string" && pick.includes(side === "left" ? "a" : "b")))
    || Boolean(row[side]?.dropped);
  const midBg = conflict ? (row.mid ? t.diffAdded : pick === null ? tint("1c") : null)
    : row.from ? `${t.accent}1a` : null;
  return h_flex().h(MERGE_ROW).items_center()
    .child(div().w(3).h_full().flex_none().when(conflict && row.conflict === tool.current, (e) => e.bg(t.accent)))
    .child(cell(row.left, t, mono, syntax, { first: true, bg: sideBg("left"), faded: sideFaded("left") }))
    .child(cell(row.mid, t, mono, syntax, { bg: midBg, empty: row.open ? "Unresolved: pick a side above" : null }))
    .child(cell(row.right, t, mono, syntax, { bg: sideBg("right"), faded: sideFaded("right") }));
}

export function renderMergeTool(app, t, mono) {
  const tool = app.mergeTool, layout = tool.layout, syntax = syntaxColors(t);
  const root = v_flex().id("gm").size_full().min_h(0).overflow_hidden().bg(t.surface).text_color(t.foreground).text_size(11.5)
    .when(Boolean(tool.focus), (e) => e.track_focus(tool.focus))
    .on_key_down((e, cx) => tool.keyDown(e, cx))
    .child(header(tool, t));
  if (tool.loading) return root.child(note("loading", "Reading the conflict\u2026", t));
  if (tool.error) return root.child(note("error", tool.error, t, t.ansi1));
  if (!tool.model) {
    return root.child(note("empty", "No conflict markers are left in this file. Mark it resolved when it is ready.", t));
  }
  const rows = layout.rows;
  return root.child(titles(tool, t))
    .when(tool.model.source === "working", (e) => e.child(note("source",
      "Git's record of this conflict does not match the file, so conflicts resolved before show as plain text.", t)))
    .when(Boolean(tool.message), (e) => e.child(note("message", tool.message, t, t.ansi1)))
    .child(v_virtual_list("gm-rows", rows.length, layout.heights, (i) => String(i),
      ({ start, end }) => rows.slice(start, end).map((row) => mergeRow(tool, row, t, mono, syntax)))
      .on_item_click((key, cx) => {
        const row = tool.layout === layout ? rows[Number(key)] : null;
        if (row?.conflict !== undefined) tool.select(row.conflict, cx, { scroll: false });
      })
      .track_scroll(tool.scroll).flex_1().min_h(0));
}
