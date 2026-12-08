// A file's own history, opened from the Changes row menu: a single-file
// commit log that follows renames, with the existing commit-details and
// diff pieces below. Closing the view returns to Changes with its
// selection and diff intact - the controller never touched them.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { icon } from "./icons.js";
import { iconButton, emptyState, chip, metricText } from "./chrome.js";
import { decorateDiffRows, diffWidth, wordBand } from "./diff-rows.js";
import { syntaxColors } from "./syntax.js";
import { imagePane } from "./image-view.js";
import { imageToggle } from "./diff-chrome.js";
import { DIFF_ROW } from "./changes-view.js";

const COMMIT_ROW = 26;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");

function stamp(seconds) {
  if (!seconds) return "";
  const d = new Date(seconds * 1000);
  return `${pad2(d.getDate())} ${MONTHS[d.getMonth()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function commitRow(commit, selected, t, mono) {
  return h_flex().id(`gcfh-${commit.hash}`).w_full().h(COMMIT_ROW).flex_none().px(9).gap(7).items_center()
    .when(selected, (e) => e.bg(t.selected))
    .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
    .child(svg(icon("commit")).size(11).flex_none().text_color(selected ? t.accent : t.dim))
    .child(div().w(64).flex_none().font_family(mono).text_size(10.5).text_color(selected ? t.accent : t.dim).child(commit.short ?? commit.hash.slice(0, 8)))
    .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground).child(commit.subject))
    .child(div().w(100).flex_none().text_right().truncate().text_size(10.5).text_color(t.dim).child(stamp(commit.time)));
}

function diffText(row, deco, t, mono, SYNTAX, band) {
  const runs = row.kind === "+" || row.kind === "-" || row.kind === " " ? deco?.runs : null;
  if (!runs) return div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5)
    .when(row.kind === "" || row.kind === "!", (e) => e.text_color(t.dim)).child(row.text ?? " ");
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

function diffPane(app, fh, t, mono) {
  const d = fh.diff;
  if (!d) return null;
  const rows = d.rows ?? [];
  const deco = rows.length ? decorateDiffRows(rows, d.path) : null;
  const SYNTAX = syntaxColors(t);
  const band = wordBand(t);
  const width = diffWidth(rows);
  const diffList = rows.length > 0
    ? div().id(`${app.ids.changeDiff}-fh`).size_full().overflow_x_scrollbar()
      .child(div().w_full().min_w(width).h_full()
        .child(v_virtual_list(app.ids.changeDiff, rows.length, DIFF_ROW, (i) => String(i),
          (range) => rows.slice(range.start, range.end).map((row, j) =>
            diffRow(row, deco ? deco[range.start + j] : null, t, mono, SYNTAX, band)))
          .track_scroll(app.changeDiffScroll)
          .size_full()))
    : null;
  // An image file draws its two versions in the rows' place (image-view.js).
  const picture = imagePane(app, t, "fileHistory", d, "gcfh-diff");
  const toggle = imageToggle(app, t, "gcfh-diffopt", d);
  const pane = v_flex().flex_1().min_h(0)
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.foreground).child(d.path))
      .when(d.add > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${d.add}`)))
      .when(d.del > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`\u2212${d.del}`)))
      .when(Boolean(toggle), (e) => e.child(toggle))
      .child(div().w(14).flex_none()));
  if (picture) return pane.child(picture);
  return pane
    .when(Boolean(d.note), (e) => e.child(div().px(10).py(6).text_size(10.5).bg(t.raised).text_color(d.binary || d.oversized ? t.blocked : t.dim).child(d.note)))
    .child(v_flex().relative().flex_1().min_h(0)
      .when(fh.diffLoading && rows.length === 0, (e) => e.child(div().p(12).text_size(11).text_color(t.dim).child("Reading the diff\u2026")))
      .when(Boolean(diffList), (e) => e.child(diffList)));
}

function detailBody(app, fh, t, mono) {
  const d = fh.details;
  const commit = fh.commits.find((c) => c.hash === fh.selected);
  if (!commit) return emptyState("Select a commit", "Choose a row to see what the commit did to this file.", t, { glyph: "commit" });
  if (!d) {
    return v_flex().flex_1().min_h(0).px(12).py(8).gap(5)
      .child(div().text_size(12).font_semibold().child(`${commit.short ?? commit.hash.slice(0, 8)} \u00B7 ${commit.subject}`))
      .child(div().text_size(11).text_color(t.dim).child(fh.detailsError ?? "Reading commit\u2026"));
  }
  const meta = v_flex().flex_none().gap(4).px(12).py(8)
    .child(h_flex().gap(6).items_center()
      .child(div().flex_1().min_w(0).text_size(12).font_semibold().child(d.subject ?? commit.subject))
      .when(d.merge, (e) => e.child(chip("merge", t.muted, t)))
      .when(d.root, (e) => e.child(chip("root", t.muted, t))))
    .child(h_flex().gap(8).text_size(10.5).text_color(t.dim)
      .child(div().child(`${d.author ?? commit.author}`))
      .child(div().child(`\u00B7 ${stamp(d.time ?? commit.time)}`))
      .child(metricText(`${d.files?.length ?? 0} file${(d.files?.length ?? 0) === 1 ? "" : "s"} in the commit`, t)))
    .when(Boolean(d.message && d.message.split("\n").slice(1).join("\n").trim()), (e) => e.child(v_flex().pt(2)
      .children(d.message.split("\n").slice(1).join("\n").trim().split("\n").slice(0, 6).map((line) =>
        div().text_size(11).text_color(t.muted).child(line || " ")))));
  return v_flex().flex_1().min_h(0).child(meta)
    .when(Boolean(fh.diff), (e) => e.child(diffPane(app, fh, t, mono)));
}

export function renderFileHistory(app, t, mono, cx) {
  const fh = app.fileHistory;
  if (!fh) return emptyState("File history", "Choose a changed file's History\u2026 to see its commits.", t, { glyph: "commit" });
  const header = h_flex().h(32).flex_none().px(8).gap(7).items_center().border_b(1).border_color(t.border)
    .child(iconButton("gcfh-back", "back", "Changes", (cx2) => app.closeFileHistory(cx2), t, { compact: true }))
    .child(svg(icon("file")).size(12).flex_none().text_color(t.dim))
    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(11).text_color(t.foreground).child(fh.display))
    .when(fh.path !== fh.display, (e) => e.child(div().text_size(9.5).text_color(t.dim).truncate().max_w(160)
      .child(`by its old name ${fh.path}`)))
    .child(metricText(`${fh.commits.length} commit${fh.commits.length === 1 ? "" : "s"}`, t))
    .child(div().id("gcfh-close").h(20).px(5).rounded(4).text_size(13).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx2) => cx2.stop_propagation())
      .on_click((_e, cx2) => app.closeFileHistory(cx2)).child("\u00D7"));
  const list = () => v_flex().relative().flex_1().min_h(0)
    .on_mouse_down("left", (_e, _cx) => app.handle.focus())
    .when(fh.error, (e) => e.child(emptyState("Can't read the file's history", fh.error, t, { glyph: "commit", error: true })))
    .when(!fh.error && fh.loading, (e) => e.child(emptyState("Reading history\u2026", "The file's commits appear newest first.", t, { glyph: "commit" })))
    .when(!fh.error && !fh.loading && !fh.commits.length, (e) => e.child(emptyState("No commits", `${fh.path} has no recorded commits.`, t, { glyph: "commit" })))
    .when(fh.commits.length > 0, (e) => e.child(v_virtual_list(app.ids.fileHistory, fh.commits.length, COMMIT_ROW,
      (i) => fh.commits[i]?.hash ?? String(i),
      (range) => fh.commits.slice(range.start, range.end).map((commit, k) =>
        commitRow(commit, fh.selected === commit.hash, t, mono)))
      .on_item_click((hash, cx) => {
        if (app.fileHistory === fh) app.selectFileHistoryCommit(cx, hash);
      })
      .track_scroll(app.fileHistoryScroll)
      .size_full()))
    .when(fh.commits.length > 0, (e) => e.child(Scrollbar.vertical(app.ids.fileHistory).viewport_from_layout().absolute().inset_0()));

  if (app.narrow && app.pane === "detail") {
    return v_flex().flex_1().min_h(0)
      .child(header)
      .child(v_flex().flex_1().min_h(0)
        .child(h_flex().h(28).flex_none().px(4).items_center().border_b(1).border_color(t.border)
          .child(iconButton("gcfh-detail-back", "back", "Commits", (cx2) => { app.pane = "list"; cx2.notify(); }, t, { compact: true })))
        .child(v_flex().flex_1().min_h(0).child(detailBody(app, fh, t, mono))));
  }
  return v_flex().flex_1().min_h(0)
    .child(header)
    .child(v_flex().flex_1().min_h(0)
      .child(list())
      .child(v_flex().flex_none().h(app.detailHeight()).min_h(0).border_t(1).border_color(t.border)
        .child(detailBody(app, fh, t, mono))));
}
