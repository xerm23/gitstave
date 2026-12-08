// Draws the merge tool (`mode: "merge"`, see merge-tool.js): a header with
// the conflict arrows and the resolved count, the three pane titles with the
// whole-file sides, and one virtual list whose rows hold all three panes, so
// they scroll together. Each conflict's head row carries its own buttons over
// the side panes; rows hold no handlers, so `headButtonAt` maps the press the
// list's container recorded to one of them.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list } from "gpui-base";
import { actionButton, dialogCard } from "./chrome.js";
import { diffText } from "./diff-chrome.js";
import { icon } from "./icons.js";
import { syntaxColors } from "./syntax.js";

export const MERGE_ROW = 20;
export const MERGE_HEAD_ROW = 30;
// The head row: the picked conflict's bar, then three panes of equal width.
// A pane's buttons start HEAD_PAD into it; Reset ends HEAD_PAD before the
// middle pane's right edge.
const BAR_W = 3, HEAD_PAD = 8, HEAD_GAP = 4, RESET_W = 52;
export const HEAD_BUTTONS = {
  left: [{ choice: "a", label: "Use this", width: 62 }, { choice: "ab", label: "Both, HEAD first", width: 108 }],
  right: [{ choice: "b", label: "Use this", width: 62 }, { choice: "ba", label: "Both, incoming first", width: 124 }],
};

/** The button of a conflict's head row at `x` in a list `width` wide
 *  (logical pixels): a pick ("a", "ab", "b", "ba"), "reset", or null. */
export function headButtonAt(x, width) {
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= BAR_W || x < BAR_W) return null;
  const pane = (width - BAR_W) / 3, at = x - BAR_W, index = Math.floor(at / pane), local = at - index * pane;
  if (index === 1) return local >= pane - HEAD_PAD - RESET_W && local <= pane - HEAD_PAD ? "reset" : null;
  let left = HEAD_PAD;
  for (const button of HEAD_BUTTONS[index === 0 ? "left" : "right"] ?? []) {
    if (local >= left && local <= left + button.width) return button.choice;
    left += button.width + HEAD_GAP;
  }
  return null;
}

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

// Each pane's title. The side panes' buttons take that side's whole file,
// like the workspace row's Use HEAD and Use incoming.
function titles(tool, t) {
  const sides = tool.sides(), pick = tool.picks[tool.current], off = Boolean(tool.pending) || tool.loading;
  const column = (first) => h_flex().flex_1().min_w(0).h_full().px(10).gap(6).items_center()
    .when(!first, (e) => e.border_l(1).border_color(t.border));
  const count = tool.model?.count ?? 0;
  return h_flex().id("gm-titles").h(34).flex_none().bg(t.surface).border_b(1).border_color(t.border)
    .child(column(true)
      .child(badge("HEAD", t, t.accent))
      .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(sides[0]))
      .child(button("use-head", "Use HEAD", (cx) => tool.useSide("head", cx), t, { disabled: off })))
    .child(column(false)
      .child(badge("Result", t, t.ansi2))
      .child(div().min_w(0).flex_1().truncate().text_size(10.5).text_color(t.muted)
        .child(count ? `Conflict ${tool.current + 1} of ${count} \u00b7 ${pickLabel(pick, sides)}` : "")))
    .child(column(false)
      .child(badge("Incoming", t, t.ansi5))
      .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(sides[1]))
      .child(button("use-incoming", "Use incoming", (cx) => tool.useSide("incoming", cx), t, { disabled: off })));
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

// A conflict's head row: its side buttons over each side pane, and its name,
// state and Reset over the result. Buttons at fixed places, see headButtonAt.
function headRow(tool, row, t) {
  const sides = tool.sides(), pick = tool.picks[row.conflict], picked = row.conflict === tool.current;
  const off = Boolean(tool.pending);
  const pill = (id, label, width, opts) => actionButton(`gm-${id}-${row.conflict}`, label, null, t,
    { compact: true, ...opts }).w(width).flex_none().justify_center();
  const side = (key, first) => h_flex().flex_1().min_w(0).h_full().pl(HEAD_PAD).gap(HEAD_GAP).items_center().overflow_hidden()
    .when(!first, (e) => e.border_l(1).border_color(t.border))
    .children(HEAD_BUTTONS[key].map(({ choice, label, width }) =>
      pill(`pick-${choice}`, label, width, { active: pick === choice, disabled: off || pick === choice })));
  return h_flex().h(MERGE_HEAD_ROW).items_center().bg(picked ? t.selected : t.raised).border_t(1).border_color(t.border)
    .child(div().w(BAR_W).h_full().flex_none().when(picked, (e) => e.bg(t.accent)))
    .child(side("left", true))
    .child(h_flex().flex_1().min_w(0).h_full().pl(10).pr(HEAD_PAD).gap(8).items_center().overflow_hidden()
      .border_l(1).border_color(t.border)
      .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.foreground).child(`Conflict ${row.conflict + 1}`))
      .child(div().min_w(0).flex_1().truncate().text_size(10.5).text_color(pick === null ? t.ansi3 : t.ansi2)
        .child(pickLabel(pick, sides)))
      .child(pill("reset", "Reset", RESET_W, { disabled: off || pick === null })))
    .child(side("right", false));
}

function mergeRow(tool, row, t, mono, syntax) {
  if (row.kind === "head") return headRow(tool, row, t);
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
    .child(div().w(BAR_W).h_full().flex_none().when(conflict && row.conflict === tool.current, (e) => e.bg(t.accent)))
    .child(cell(row.left, t, mono, syntax, { first: true, bg: sideBg("left"), faded: sideFaded("left") }))
    .child(cell(row.mid, t, mono, syntax, { bg: midBg, empty: row.open ? "Unresolved: pick a side" : null }))
    .child(cell(row.right, t, mono, syntax, { bg: sideBg("right"), faded: sideFaded("right") }));
}

// Use HEAD or Use incoming over a file with picks made: they would be lost.
function sideConfirmation(tool, t) {
  const side = tool.sideAsk, label = side === "head" ? "Use HEAD" : "Use incoming";
  const name = side === "head" ? "HEAD" : "incoming";
  return v_flex().id("gm-side-ask").absolute().inset_0().items_center().justify_center().bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(dialogCard("gm-side-ask-card", t, { w: 420, height: tool.app.height, width: tool.app.width, p: 14, gap: 9 }, (card) => card
      .child(div().font_semibold().text_color(t.foreground).child(`${label} for the whole file?`))
      .child(div().text_size(11).text_color(t.muted).child(
        `This replaces ${tool.spec?.file.path ?? "the file"} with the ${name} version, picks made here included, and marks it resolved.`))
      .child(h_flex().gap(6).justify_end()
        .child(button("side-cancel", "Cancel", (cx) => tool.answerSide(false, cx), t))
        .child(button("side-confirm", label, (cx) => tool.answerSide(true, cx), t, { primary: true })))));
}

export function renderMergeTool(app, t, mono) {
  const tool = app.mergeTool, layout = tool.layout, syntax = syntaxColors(t);
  const root = v_flex().id("gm").relative().size_full().min_h(0).overflow_hidden().bg(t.surface).text_color(t.foreground).text_size(11.5)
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
    .child(v_flex().relative().flex_1().min_h(0)
      .on_mouse_down("left", (e) => { tool.press = e; })
      .child(v_virtual_list("gm-rows", rows.length, layout.heights, (i) => String(i),
        ({ start, end }) => rows.slice(start, end).map((row) => mergeRow(tool, row, t, mono, syntax)))
        .on_item_click((key, cx) => tool.rowClick(rows, Number(key), cx))
        .track_scroll(tool.scroll).flex_1().min_h(0)))
    .when(Boolean(tool.sideAsk), (e) => e.child(sideConfirmation(tool, t)));
}
