// The Stashes tab: the repository's stash stack newest first, and the
// selected entry's changed files with a bounded diff preview - saved
// untracked files included. Apply offers the staged-state restore; Drop
// confirms against the reviewed stack position. Narrow panes swap between
// the list and the detail the way the Changes view does.
import { div, svg, image } from "gpui-kit";
import { Checkbox, h_flex, v_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { icon } from "./icons.js";
import { actionButton, iconButton, emptyState, chip, metricText } from "./chrome.js";
import { decorateDiffRows, diffWidth, wordBand } from "./diff-rows.js";
import { syntaxColors } from "./syntax.js";
import { fileIcon, isLight } from "./file-icons.js";
import { DIFF_ROW } from "./changes-view.js";
import { imagePane } from "./image-view.js";
import { imageToggle } from "./diff-chrome.js";

const STASH_ROW = 34, FILE_ROW = 24;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");

function stamp(seconds) {
  if (!seconds) return "";
  const d = new Date(seconds * 1000);
  return `${pad2(d.getDate())} ${MONTHS[d.getMonth()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function statusColor(file, t) {
  return file.untracked ? t.ansi2 : t.foreground;
}

function stashRow(app, entry, selected, t, mono) {
  return h_flex().id(`gcs-${entry.index}`).w_full().h(STASH_ROW).flex_none().px(8).gap(7).items_center()
    .when(selected, (e) => e.bg(t.selected))
    .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
    .child(svg(icon("folder")).size(12).flex_none().text_color(selected ? t.accent : t.dim))
    .child(v_flex().flex_1().min_w(0).gap(1)
      .child(div().min_w(0).truncate().text_size(11).text_color(selected ? t.accent : t.foreground).child(entry.message || "(no message)"))
      .child(h_flex().gap(6).items_center()
        .child(div().text_size(9.5).text_color(t.dim).child(stamp(entry.time)))
        .child(div().text_size(9.5).font_family(mono).text_color(t.muted).child(entry.selector))));
}

// The row's text as the lexer's coloured runs, the way the other diff panes
// draw code; a row with no runs stays one plain child.
function diffText(row, deco, t, mono, SYNTAX, band) {
  const runs = row.kind === "+" || row.kind === "-" || row.kind === " " ? deco?.runs : null;
  if (!runs) return div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5)
    .when(row.kind === "", (e) => e.text_color(t.dim)).child(row.text ?? " ");
  return h_flex().flex_1().min_w(0).whitespace_nowrap().font_family(mono).text_size(10.5)
    .children(runs.map((run) => div().flex_none().whitespace_nowrap()
      .text_color(SYNTAX[run.kind] ?? t.foreground)
      .when(Boolean(run.word), (e) => e.bg(band))
      .child(run.text || " ")));
}

function diffRow(row, deco, t, mono, SYNTAX, band) {
  if (row.kind === "@") {
    return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised)
      .text_color(t.dim).font_family(mono).text_size(10.5).child(row.text ?? "");
  }
  if (row.kind === "+" || row.kind === "-") {
    return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
      .bg(row.kind === "+" ? t.diffAdded : t.diffRemoved)
      .child(div().w(34).flex_none().text_right().text_color(row.kind === "+" ? t.diffAddedNumber : t.diffRemovedNumber).text_size(9.5)
        .child(row.number === undefined ? "" : String(row.number)))
      .child(diffText(row, deco, t, mono, SYNTAX, band));
  }
  return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .child(div().w(34).flex_none().text_right().text_color(t.diffContextNumber).text_size(9.5)
      .child(row.number === undefined ? "" : String(row.number)))
    .child(diffText(row, deco, t, mono, SYNTAX, band));
}

function fileRow(app, file, i, t, mono) {
  const selected = app.stashes.diff?.path === file.path;
  const picture = fileIcon(app.fileIcons, file.path, { light: isLight(t.background) });
  return h_flex().id(`gcsf-${i}`).h(FILE_ROW).flex_none().px(8).gap(7).items_center().rounded(5)
    .when(selected, (e) => e.bg(t.selected))
    .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
    .child(picture ? image(picture).size(13).flex_none() : div().w(13).flex_none())
    .child(div().w(10).flex_none().text_size(10).font_family(mono).text_color(statusColor(file, t)).child(file.untracked ? "new" : "M"))
    .child(div().min_w(0).flex_1().truncate().text_size(11).text_color(t.foreground).child(file.path))
    .when(file.binary, (e) => e.child(div().text_size(9.5).text_color(t.dim).child("bin")))
    .when(file.add > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${file.add}`)))
    .when(file.del > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`\u2212${file.del}`)));
}

function fileList(app, t, mono) {
  const { selected } = app.stashes, files = app.stashes.files ?? [];
  return div().size_full().relative()
    .when(!files.length && !app.stashes.filesLoading, (e) => e.child(div().px(10).py(6).text_size(10.5).text_color(t.dim)
      .child("The stash saved no visible file changes.")))
    .when(app.stashes.filesLoading && !files.length, (e) => e.child(div().px(10).py(6).text_size(10.5).text_color(t.dim).child("Reading the stash's files\u2026")))
    .when(files.length > 0, (e) => e.child(v_virtual_list(app.ids.stashFiles, files.length, FILE_ROW, (i) => files[i]?.path ?? String(i),
      (range) => files.slice(range.start, range.end).map((file, k) => fileRow(app, file, range.start + k, t, mono)))
      .track_scroll(app.stashFilesScroll)
      .on_item_click((path, cx) => app.openStashFileDiff(cx, selected, files.find(f => f.path === path)))
      .absolute().inset_0().size_full()))
    .when(files.length > 0, (e) => e.child(Scrollbar.vertical(app.ids.stashFiles).viewport_from_layout().absolute().inset_0()));
}

function diffPane(app, t, mono) {
  const d = app.stashes.diff;
  const files = v_flex().flex_none().h(Math.max(36, Math.min(150, (app.stashes.files?.length || 1) * FILE_ROW))).child(fileList(app, t, mono));
  if (!d) return files;
  const rows = d.rows ?? [];
  const deco = d.loading ? null : decorateDiffRows(rows, d.path);
  const SYNTAX = syntaxColors(t);
  const band = wordBand(t);
  const width = diffWidth(rows);
  const diffList = rows.length > 0
    ? div().id(`${app.ids.stashDiff}-x`).flex_1().min_h(0).overflow_x_scrollbar()
      .child(div().w_full().min_w(width).h_full()
        .child(v_virtual_list(app.ids.stashDiff, rows.length, DIFF_ROW, (i) => String(i),
          (range) => rows.slice(range.start, range.end).map((row, j) =>
            diffRow(row, deco ? deco[range.start + j] : null, t, mono, SYNTAX, band)))
          .track_scroll(app.stashDiffScroll)
          .size_full()))
    : null;
  // An image file draws its two versions in the rows' place (image-view.js).
  const picture = imagePane(app, t, "stashes", d, "gcs-diff");
  const toggle = imageToggle(app, t, "gcs-diffopt", d);
  return v_flex().flex_1().min_h(0)
    .child(files)
    .child(v_flex().flex_1().min_h(0).border_t(1).border_color(t.border).relative()
      .child(h_flex().h(26).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.foreground).child(d.path))
        .when(Boolean(d.untracked), (e) => e.child(div().h(17).px(5).rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child("saved untracked")))
        .when(d.added > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${d.added}`)))
        .when(d.removed > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`\u2212${d.removed}`)))
        .when(Boolean(toggle), (e) => e.child(toggle)))
      .when(Boolean(picture), (e) => e.child(picture))
      .when(Boolean(d.note) && !picture, (e) => e.child(div().px(10).py(5).text_size(10.5).bg(t.raised).text_color(t.blocked).child(d.note)))
      .when(d.loading && rows.length === 0 && !picture, (e) => e.child(div().p(10).text_size(10.5).text_color(t.dim).child("Reading diff\u2026")))
      .when(Boolean(diffList) && !picture, (e) => e.child(diffList)));
}

function detail(app, t, mono, cx) {
  const s = app.stashes;
  const entry = (s.list ?? []).find((e) => e.oid === s.selected) ?? null;
  const header = h_flex().h(32).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
    .when(app.narrow, (e) => e.child(iconButton("gcs-back", "back", "Stashes", (cx) => { app.pane = "list"; cx.notify(); }, t, { compact: true })))
    .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold().text_color(entry ? t.foreground : t.dim)
      .child(entry ? (entry.message || "(no message)") : "Select a stash"))
    .when(Boolean(entry), (e) => e.child(chip(entry.selector, t.accent, t, { active: true, glyph: "folder" })));
  const locked = app.worktreeLocked();
  const applyRow = h_flex().flex_none().px(8).py(6).gap(8).items_center().flex_wrap().border_b(1).border_color(t.border)
    .child(div().text_size(9.5).text_color(t.dim).child(entry ? stamp(entry.time) : ""))
    .child(div().flex_1())
    // The staged-state restore rides with Apply as an option, drawn with
    // the host's controlled Checkbox and this mod's own palette.
    .child(Checkbox.new("gcs-apply-index")
      .checked(s.applyIndex)
      .on_change((checked, cx) => app.setStashApplyIndex(checked, cx))
      .w(12).h(12).flex_none().rounded(3).cursor_pointer()
      .border_1().border_color(s.applyIndex ? t.accent : t.border)
      .bg(s.applyIndex ? t.accent : t.input))
    .child(div().text_size(10.5).text_color(t.muted).cursor_pointer()
      .on_click((_e, cx) => app.setStashApplyIndex(!s.applyIndex, cx))
      .child("Restore staged state"))
    .child(actionButton("gcs-apply", app.stashActionBusy === "apply" ? "Applying\u2026" : "Apply",
      (cx) => app.applySelectedStash(cx), t,
      { compact: true, disabled: locked || !entry || Boolean(app.stashActionBusy) || app.writing || !app.validated }))
    .child(actionButton("gcs-drop", "Drop\u2026", (cx) => entry && app.openDropStashAsk(entry, cx), t,
      { compact: true, disabled: locked || !entry || Boolean(app.stashActionBusy) }))
    .when(locked, (e) => e.child(div().text_size(10).text_color(t.muted)
      .child(app.agentJob.locked() ? "The agent is resolving conflicts in this worktree." : app.lockReason())));
  return v_flex().flex_1().min_h(0)
    .child(header)
    .when(Boolean(entry), (e) => e.child(applyRow))
    .child(diffPane(app, t, mono));
}

export function renderStashes(app, t, mono, cx) {
  const s = app.stashes;
  if (!s.loaded && !s.loading) {
    return v_flex().flex_1().min_h(0).child(emptyState("Stashes", "The stack is read when the tab opens.", t, { glyph: "folder" }));
  }
  if (s.error && !s.list?.length) {
    return v_flex().flex_1().min_h(0).child(emptyState("Can't read the stash stack", s.error, t, { glyph: "folder", error: true }));
  }
  if (s.loading && !s.list) {
    return v_flex().flex_1().min_h(0).child(emptyState("Reading the stash stack\u2026", "Saved working directories appear newest first.", t, { glyph: "folder" }));
  }
  const list = s.list ?? [];
  const body = () => {
    if (!list.length) {
      return v_flex().flex_1().min_h(0).items_center().justify_center()
        .child(emptyState("No stashes", "git stash entries this repository has saved appear here, newest first.", t, { glyph: "folder" }));
    }
    return div().relative().size_full()
      .on_mouse_down("left", (_e, _cx) => app.handle.focus())
      .child(v_virtual_list(app.ids.stashes, list.length, STASH_ROW, (i) => String(list[i]?.oid ?? i),
        (range) => list.slice(range.start, range.end).map((entry, k) => stashRow(app, entry, s.selected === entry.oid, t, mono)))
        .track_scroll(app.stashesScroll)
        .on_item_click((oid, cx) => app.selectStash(oid, cx))
        .absolute().inset_0().size_full())
      .child(Scrollbar.vertical(app.ids.stashes).viewport_from_layout().absolute().inset_0());
  };
  const toolbar = h_flex().h(32).flex_none().px(8).gap(7).items_center().border_b(1).border_color(t.border)
    .child(div().text_size(11.5).font_semibold().child("Stashes"))
    .child(metricText(`${list.length} saved`, t))
    .child(div().flex_1())
    .when(Boolean(s.error), (e) => e.child(div().max_w(240).truncate().text_size(10).text_color(t.ansi1).child(s.error)))
    .when(s.loading, (e) => e.child(div().text_size(10).text_color(t.dim).child("reading\u2026")))
    .child(iconButton("gcs-refresh", "rotate-cw", "", (cx) => app.refreshStashes(cx), t, { compact: true }));
  if (app.narrow) {
    return v_flex().flex_1().min_h(0)
      .child(toolbar)
      .child(v_flex().flex_1().min_h(0).child(app.pane === "list" ? body() : detail(app, t, mono, cx)));
  }
  return v_flex().flex_1().min_h(0)
    .child(toolbar)
    .child(h_flex().w_full().flex_1().min_h(0)
      .child(v_flex().w(280).flex_none().h_full().min_h(0).overflow_hidden().child(body()))
      .child(div().w(1).flex_none().h_full().bg(t.border))
      .child(v_flex().flex_1().min_w(0).min_h(0).h_full().overflow_hidden().child(detail(app, t, mono, cx))));
}
