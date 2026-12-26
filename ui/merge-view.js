// Draws the merge tool (`mode: "merge"`, see merge-tool.js): a header with
// the conflict arrows and the resolved count, the three pane titles with the
// whole-file sides, and one virtual list whose rows hold all three panes, so
// they scroll together. Each conflict's head row carries its own buttons over
// the side panes; rows hold no handlers, so `headButtonAt` maps the press the
// list's container recorded to one of them. Long lines scroll sideways, all
// three panes together so lines that line up stay lined up: the controller
// keeps the offset (`scrollX`), the cells shift their text by it, and a strip
// under the rows draws each pane's thumb.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list } from "gpui-base";
import { actionButton, dialogCard } from "./chrome.js";
import { diffText } from "./diff-chrome.js";
import { icon } from "./icons.js";
import { syntaxColors } from "./syntax.js";

export const MERGE_ROW = 20;
export const MERGE_HEAD_ROW = 30;
// Every row, the titles included: the picked conflict's bar, then three
// panes of equal width with a 1px divider between them. Panes carry no
// padding or border, which would make flex give them different widths, so
// the dividers run straight down. The side panes' buttons sit toward the
// middle, "Use this" nearest it: the left pane's end HEAD_PAD before its
// right edge, the right pane's start HEAD_PAD into it. Reset ends HEAD_PAD
// before the middle pane's right edge.
const BAR_W = 3, DIVIDER_W = 1, HEAD_PAD = 8, HEAD_GAP = 4, RESET_W = 52;
// In drawing order, left to right.
export const HEAD_BUTTONS = {
  left: [{ choice: "ab", label: "Both, HEAD first", width: 108 }, { choice: "a", label: "Use this", width: 62 }],
  right: [{ choice: "b", label: "Use this", width: 62 }, { choice: "ba", label: "Both, incoming first", width: 124 }],
};

// The line number's column at the start of every cell, and what one
// character of the panes' text (mono, 10.5) is taken to be wide when the
// sideways scroll measures the longest line. MERGE_HBAR is the strip under
// the rows that holds the thumbs.
export const MERGE_NUMBER_W = 38;
export const MERGE_CHAR_W = 6.4;
export const MERGE_HBAR = 10;
const TEXT_PAD = 12, THUMB_MIN = 24;

/** The width one pane's text gets in a list `width` wide (logical pixels). */
export function mergeTextWidth(width) {
  if (!Number.isFinite(width) || width <= BAR_W + 2 * DIVIDER_W) return 0;
  return Math.max(0, (width - BAR_W - 2 * DIVIDER_W) / 3 - MERGE_NUMBER_W);
}

/** How far the panes scroll sideways for lines `chars` columns long. */
export function mergeScrollMax(width, chars) {
  const text = mergeTextWidth(width);
  if (!(text > 0) || !(chars > 0)) return 0;
  return Math.max(0, Math.ceil(chars * MERGE_CHAR_W + TEXT_PAD - text));
}

/** The thumb on one pane's track at offset `x`: `{ track, size, left, max }`,
 *  or null when no line overflows. */
export function mergeThumb(width, chars, x) {
  const track = mergeTextWidth(width), max = mergeScrollMax(width, chars);
  if (!max || track <= THUMB_MIN) return null;
  const size = Math.max(THUMB_MIN, track * track / (track + max));
  return { track, size, left: (track - size) * Math.min(1, Math.max(0, x / max)), max };
}

function spans(buttons, start) {
  let left = start;
  return buttons.map((button) => {
    const span = { choice: button.choice, left, right: left + button.width };
    left = span.right + HEAD_GAP;
    return span;
  });
}

/** The button of a conflict's head row at `x` in a list `width` wide
 *  (logical pixels): a pick ("a", "ab", "b", "ba"), "reset", or null. */
export function headButtonAt(x, width) {
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= BAR_W + 2 * DIVIDER_W || x < BAR_W) return null;
  const pane = (width - BAR_W - 2 * DIVIDER_W) / 3, at = x - BAR_W;
  const index = Math.min(2, Math.floor(at / (pane + DIVIDER_W))), local = at - index * (pane + DIVIDER_W);
  if (local > pane) return null;
  if (index === 1) return local >= pane - HEAD_PAD - RESET_W && local <= pane - HEAD_PAD ? "reset" : null;
  const buttons = HEAD_BUTTONS[index === 0 ? "left" : "right"];
  const total = buttons.reduce((sum, button) => sum + button.width, 0) + HEAD_GAP * (buttons.length - 1);
  const hit = spans(buttons, index === 0 ? pane - HEAD_PAD - total : HEAD_PAD)
    .find((span) => local >= span.left && local <= span.right);
  return hit?.choice ?? null;
}

// The bar, then the three panes with dividers between.
const divider = (t) => div().w(DIVIDER_W).h_full().flex_none().bg(t.border);
const pane = () => h_flex().flex_1().min_w(0).h_full().items_center().overflow_hidden();
function panes(row, bar, left, mid, right, t) {
  return row.child(div().w(BAR_W).h_full().flex_none().when(Boolean(bar), (e) => e.bg(bar)))
    .child(left).child(divider(t)).child(mid).child(divider(t)).child(right);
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
// like the workspace row's Use HEAD and Use incoming, and sit nearest the
// middle pane.
function titles(tool, t) {
  const sides = tool.sides(), pick = tool.picks[tool.current], off = Boolean(tool.pending) || tool.loading;
  const column = () => h_flex().size_full().px(10).gap(6).items_center();
  const count = tool.model?.count ?? 0;
  return panes(h_flex().id("gm-titles").h(34).flex_none().bg(t.surface).border_b(1).border_color(t.border), null,
    pane().child(column()
      .child(badge("HEAD", t, t.accent))
      .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(sides[0]))
      .child(button("use-head", "Use HEAD", (cx) => tool.useSide("head", cx), t, { disabled: off }))),
    pane().child(column()
      .child(badge("Result", t, t.ansi2))
      .child(div().min_w(0).flex_1().truncate().text_size(10.5).text_color(t.muted)
        .child(count ? `Conflict ${tool.current + 1} of ${count} \u00b7 ${pickLabel(pick, sides)}` : ""))),
    pane().child(column()
      .child(button("use-incoming", "Use incoming", (cx) => tool.useSide("incoming", cx), t, { disabled: off }))
      .child(badge("Incoming", t, t.ansi5))
      .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(sides[1]))), t);
}

// `shift` is the sideways scroll, `{ x, span }`, or null when every line fits:
// the text is laid out `span` wide and moved `x` left inside its clip.
function cell(entry, t, mono, syntax, { bg = null, faded = false, empty = null, shift = null } = {}) {
  const text = () => diffText({ text: entry.line.text, kind: " " }, entry.line.runs ? { runs: entry.line.runs } : null, t, mono, syntax);
  return pane()
    .when(Boolean(bg), (e) => e.bg(bg))
    .child(div().w(MERGE_NUMBER_W).flex_none().pr(6).text_right().text_size(9.5).font_family(mono).text_color(t.dim)
      .child(entry?.n ? String(entry.n) : ""))
    .child(entry
      ? h_flex().flex_1().min_w(0).h_full().items_center().overflow_hidden().when(faded, (e) => e.opacity(0.5))
        .child(shift ? h_flex().flex_none().w(shift.span).ml(-shift.x).child(text()) : text())
      : div().flex_1().min_w(0).text_size(10).text_color(t.dim).child(empty ?? ""));
}

// A conflict's head row: its side buttons over each side pane, and its name,
// state and Reset over the result. Buttons at fixed places, see headButtonAt.
function headRow(tool, row, t) {
  const sides = tool.sides(), pick = tool.picks[row.conflict], picked = row.conflict === tool.current;
  const off = Boolean(tool.pending);
  const pill = (id, label, width, opts) => actionButton(`gm-${id}-${row.conflict}`, label, null, t,
    { compact: true, ...opts }).w(width).flex_none().justify_center();
  const side = (key) => pane().child(h_flex().size_full().gap(HEAD_GAP).items_center()
    .when(key === "left", (e) => e.justify_end().pr(HEAD_PAD))
    .when(key === "right", (e) => e.pl(HEAD_PAD))
    .children(HEAD_BUTTONS[key].map(({ choice, label, width }) =>
      pill(`pick-${choice}`, label, width, { active: pick === choice, disabled: off || pick === choice }))));
  return panes(h_flex().h(MERGE_HEAD_ROW).items_center().bg(picked ? t.selected : t.raised).border_t(1).border_color(t.border),
    picked ? t.accent : null,
    side("left"),
    pane().child(h_flex().size_full().pl(10).pr(HEAD_PAD).gap(8).items_center()
      .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.foreground).child(`Conflict ${row.conflict + 1}`))
      .child(div().min_w(0).flex_1().truncate().text_size(10.5).text_color(pick === null ? t.ansi3 : t.ansi2)
        .child(pickLabel(pick, sides)))
      .child(pill("reset", "Reset", RESET_W, { disabled: off || pick === null }))),
    side("right"), t);
}

function mergeRow(tool, row, t, mono, syntax, shift) {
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
  return panes(h_flex().h(MERGE_ROW).items_center(), conflict && row.conflict === tool.current ? t.accent : null,
    cell(row.left, t, mono, syntax, { bg: sideBg("left"), faded: sideFaded("left"), shift }),
    cell(row.mid, t, mono, syntax, { bg: midBg, empty: row.open ? "Unresolved: pick a side" : null, shift }),
    cell(row.right, t, mono, syntax, { bg: sideBg("right"), faded: sideFaded("right"), shift }), t);
}

// The sideways scrollbar under the rows: a track under each pane's text, all
// three thumbs at the same place. A press on a thumb drags it, one beside it
// brings the thumb there first; the strip follows the pointer once it leaves.
function hbar(tool, thumb, t) {
  const dragging = Boolean(tool.hdrag);
  const track = (key) => pane().child(div().w(MERGE_NUMBER_W).h_full().flex_none())
    .child(div().id(`gm-hbar-${key}`).relative().flex_1().min_w(0).h_full()
      .on_mouse_down("left", (e, cx) => tool.barPressed(e, cx))
      .child(div().absolute().top(2).h(MERGE_HBAR - 4).left(thumb.left).w(thumb.size).rounded(3)
        .bg(dragging ? t.muted : t.border)));
  return panes(h_flex().id("gm-hbar").h(MERGE_HBAR).flex_none().bg(t.surface)
    .on_window_mouse_move((e, cx) => tool.barDragged(e, cx))
    .on_window_mouse_up("left", (_e, cx) => tool.barReleased(cx)),
  null, track("left"), track("mid"), track("right"), t);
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
  const rows = layout.rows, shift = tool.hscroll(), thumb = shift ? mergeThumb(tool.listWidth, layout.chars, shift.x) : null;
  return root.child(titles(tool, t))
    .when(tool.model.source === "working", (e) => e.child(note("source",
      "Git's record of this conflict does not match the file, so conflicts resolved before show as plain text.", t)))
    .when(Boolean(tool.message), (e) => e.child(note("message", tool.message, t, t.ansi1)))
    .child(v_flex().id("gm-list").relative().flex_1().min_h(0)
      .on_size_change((size, cx) => tool.measure(size, cx))
      .on_scroll_wheel((e, cx) => tool.wheel(e, cx))
      .on_mouse_down("left", (e) => { tool.press = e; })
      .child(v_virtual_list("gm-rows", rows.length, layout.heights, (i) => String(i),
        ({ start, end }) => rows.slice(start, end).map((row) => mergeRow(tool, row, t, mono, syntax, shift)))
        .on_item_click((key, cx) => tool.rowClick(rows, Number(key), cx))
        .track_scroll(tool.scroll).flex_1().min_h(0)))
    .when(Boolean(thumb), (e) => e.child(hbar(tool, thumb, t)))
    .when(Boolean(tool.sideAsk), (e) => e.child(sideConfirmation(tool, t)));
}
