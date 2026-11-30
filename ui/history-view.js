// The History view: a virtualized commit table with graph lanes, ref chips,
// and a drawer for the selected commit's metadata, files, and diff. Narrow
// layouts show the table and drawer one at a time.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { icon } from "./icons.js";
import { graphCell, laneColor, laneWidth } from "./lanes.js";
import { actionButton, iconButton, emptyState, chip, metricText, separator } from "./chrome.js";
import { decorateDiffRows, wordBand } from "./diff-rows.js";
import { syntaxColors } from "./syntax.js";

const ROW = 26, DIFF_ROW = 20;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");

function stamp(seconds) {
  if (!seconds) return "";
  const d = new Date(seconds * 1000);
  return `${pad2(d.getDate())} ${MONTHS[d.getMonth()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function ago(seconds) {
  if (!seconds) return "";
  const s = Date.now() / 1000 - seconds;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d`;
  const d = new Date(seconds * 1000);
  return d.getFullYear() === new Date().getFullYear() ? `${MONTHS[d.getMonth()]} ${d.getDate()}` : `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

const refColor = (kind, t, lane) => kind === "tag" ? t.ansi3 : kind === "detached" ? t.blocked : laneColor(t, lane);
const statusColor = (status, t) => status === "A" ? t.ansi2 : status === "D" ? t.ansi1 : status === "R" ? t.ansi5 : status === "T" ? t.ansi3 : t.blocked;

function refsCell(refs, t, lane, max = 4, maxWidth = null) {
  const list = (refs ?? []).slice(0, max);
  return h_flex().flex_none().gap(3).items_center().overflow_hidden()
    .children(list.map((ref) => chip(ref.name, refColor(ref.kind, t, lane), t,
      { active: ref.head, colored: ref.kind === "branch" || ref.kind === "remote",
        glyph: ref.kind === "tag" ? "tag" : ref.kind === "remote" ? "cloud" : "branch", maxWidth })))
    .when((refs?.length ?? 0) > max, (e) => e.child(div().text_size(9.5).text_color(t.dim).child(`+${refs.length - max}`)));
}

function commitRow(app, commit, row, width, t, mono) {
  const selected = app.history.selected === commit.hash;
  const fg = commit.parents.length > 1 ? t.dim : t.foreground;
  const short = commit.short ?? commit.hash.slice(0, 8);
  return h_flex().id(`hc-${commit.hash}`).w_full().h(ROW).flex_none().pr(8).gap(6).items_center().overflow_hidden()
    .when(commit.head, (e) => e.bg(t.accent + "10"))
    .when(selected, (e) => e.bg(t.selected))
    .hover((s) => s.bg(t.hover))
    .child(graphCell(row, width, ROW, t, { head: commit.head, pixelWidth: graphWidth(app) }))
    // Labels and subject clip together so they never push the fixed columns away.
    .child(h_flex().flex_1().min_w(0).h_full().gap(4).items_center().overflow_hidden()
      // Below NO_COMMIT the hash column is gone; keep the hash as a prefix.
      .when(app.noCommit, (e) => e.child(div().flex_none().font_family(mono).text_size(9.5).text_color(t.dim).child(short)))
      .child(refsCell(commit.refs, t, row?.lane, app.noCommit ? 1 : app.narrow ? 2 : 4, app.noCommit ? 88 : app.narrow ? 118 : null))
      .child(div().flex_1().min_w(0).truncate().text_color(fg).when(commit.head, (e) => e.font_semibold()).child(commit.subject)))
    .when(app.wide, (e) => e.child(div().w(112).flex_none().truncate().text_color(t.muted).text_size(11.5).child(commit.author ?? "")))
    .when(!app.noCommit, (e) => e.child(div().w(64).flex_none().font_family(mono).text_size(10.5).text_color(commit.head ? t.accent : t.dim).child(short)))
    .when(!app.noDate, (e) => e.child(div().w(100).flex_none().text_right().truncate().text_size(10.5).text_color(t.dim).child(stamp(commit.time))));
}

function graphWidth(app) {
  return Math.max(56, Math.min(240, laneWidth(Math.max(1, app.history.width ?? 1))));
}

function columns(app, t) {
  return h_flex().h(24).flex_none().pr(8).gap(6).items_center().border_b(1).border_color(t.border).text_size(10).text_color(t.dim)
    .child(div().w(graphWidth(app)).flex_none().pl(9).child("Graph"))
    .child(div().flex_1().min_w(0).child("Description"))
    .when(app.wide, (e) => e.child(div().w(112).flex_none().child("Author")))
    .when(!app.noCommit, (e) => e.child(div().w(64).flex_none().child("Commit")))
    .when(!app.noDate, (e) => e.child(div().w(100).flex_none().text_right().child("Date")));
}

function scopeToggle(app, t) {
  const segment = (id, text, active, scope) => div().id(id).h(22).px(8).flex().items_center().rounded(5).text_size(10.5).cursor_pointer()
    .bg(active ? t.raised : t.background).text_color(active ? t.foreground : t.muted)
    .when(active, (e) => e.border_1().border_color(t.border))
    .hover((s) => s.text_color(t.foreground))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => app.setScope(scope, cx))
    .child(text);
  return h_flex().p(2).gap(2).rounded(7).bg(t.background).border_1().border_color(t.border)
    .child(segment("gch-all", "All refs", app.scope === "all", "all"))
    .child(segment("gch-current", "Current branch", app.scope === "current", "current"));
}

function toolbar(app, t) {
  const h = app.history;
  return h_flex().h(32).flex_none().px(8).gap(7).items_center().border_b(1).border_color(t.border)
    .child(scopeToggle(app, t))
    .child(div().flex_1())
    .when(Boolean(h.snapshot) && !app.noCommit, (e) => e.child(div().text_size(10).text_color(t.dim)
      .child(`${h.commits.length}${h.hasMore ? "+" : ""} commit${h.commits.length === 1 ? "" : "s"}`)))
    .when(app.loading.history, (e) => e.child(div().text_size(10).text_color(t.dim).child("reading…")))
    .when(Boolean(h.error), (e) => e.child(div().max_w(240).truncate().text_size(10).text_color(t.ansi1).child(h.error)));
}

function moreRow(app, t) {
  return h_flex().id("gch-more").w_full().h(ROW).flex_none().px(12).items_center().text_size(11).text_color(t.accent).hover((s) => s.bg(t.hover))
    .child(app.loadingMore ? "Loading more commits…" : "Load more commits");
}

function commitList(app, t, mono, cx) {
  const h = app.history, count = h.commits.length + (h.hasMore ? 1 : 0);
  return v_flex().relative().flex_1().min_h(0)
    .on_mouse_down("left", (e) => { app.lastMods = e.modifiers; app.handle.focus(); })
    .child(v_virtual_list(app.ids.history, count, ROW, (i) => h.commits[i]?.hash ?? "__more",
      (range) => {
        // This builder runs inside the render/layout pass, twice per frame:
        // handlers, state and cx.notify()/cx.spawn() are refused there. Only
        // record that the boundary is on screen; a task (pumpMore/poll) or a
        // key handler performs the fetch from a context where it is legal. A
        // fetch already in flight re-paints this row, so it must not re-arm.
        if (h.hasMore && !app.moreBusy && range.end >= count - 2) app.requestMore();
        return Array.from({ length: range.end - range.start }, (_x, k) => range.start + k)
          .map((i) => i < h.commits.length ? commitRow(app, h.commits[i], h.rows[i], h.width ?? 1, t, mono) : moreRow(app, t));
      })
      .track_scroll(app.historyScroll)
      .on_item_click((key, cx) => app.commitRowClicked(key, cx))
      .size_full())
    .child(Scrollbar.vertical(app.ids.history).viewport_from_layout().absolute().inset_0());
}

function parentChips(app, details, t, cx) {
  const parents = details?.parents ?? [];
  if (!parents.length) return h_flex().h(18).px(6).items_center().rounded(5).bg(t.raised).text_size(10).text_color(t.dim).child("empty tree");
  return h_flex().gap(3).items_center().children(parents.map((parent, i) => chip(
    `P${i + 1} ${parent.short ?? parent.sha?.slice(0, 8) ?? ""}`,
    parent.compared ? t.accent : t.muted, t,
    { active: Boolean(parent.compared), glyph: "commit", onClick: (cx) => app.setCompareParent(parent.sha, cx) })));
}

function metaLine(label, value, t, opts = {}) {
  return h_flex().gap(8).text_size(11).items_center()
    .child(div().w(62).flex_none().text_color(t.dim).child(label))
    .child(div().min_w(0).truncate().text_color(opts.color ?? t.muted).when(Boolean(opts.mono), (e) => e.font_family(opts.mono)).child(value));
}

function fileRow(app, file, i, t, mono) {
  const parts = String(file.path ?? "").split("/"), name = parts.pop();
  const sc = statusColor(file.status, t);
  return h_flex().id(`gch-file-${i}`).h(24).flex_none().px(8).gap(7).items_center().rounded(5).hover((s) => s.bg(t.hover))
    .child(div().w(12).flex_none().text_size(10).font_family(mono).text_color(sc).child(file.status ?? "M"))
    .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().text_size(10.5).child(parts.length ? `${parts.join("/")}/` : ""))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.foreground).child(name)))
    .when(file.binary, (e) => e.child(div().text_size(9.5).text_color(t.dim).child("bin")))
    .when(file.add > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${file.add}`)))
    .when(file.del > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`−${file.del}`)));
}

function detailsBody(app, t, mono, cx, full) {
  const h = app.history, index = app.historyIndex(), inPage = h.commits[index], d = h.details;
  const commit = inPage ?? (d ? { hash: d.sha, short: d.short, subject: d.subject } : null);
  if (!commit) return emptyState("Select a commit", "Choose a row to see its summary, files, and diff.", t, { glyph: "commit" });
  if (d && d.sha !== h.selected && !h.detailsLoading) return emptyState("Commit not found", "The selected commit is no longer in this page.", t, { glyph: "commit", error: true });
  if (!d) {
    return v_flex().flex_1().min_h(0).px(12).py(8).gap(5)
      .child(div().text_size(12).font_semibold().child(`${commit.short ?? commit.hash.slice(0, 8)} · ${commit.subject}`))
      .child(div().text_size(11).text_color(t.dim).child(h.detailsError ?? "Reading commit…"));
  }
  const stats = d.stats ?? { files: d.files?.length ?? 0, add: 0, del: 0 };
  const meta = v_flex().flex_none().max_h(Math.max(120, Math.round(app.detailHeight() * 0.62))).overflow_y_scrollbar().px(12).py(8).gap(5)
    .child(h_flex().gap(6).items_center().child(div().flex_1().min_w(0).text_size(12).font_semibold().child(d.subject ?? commit.subject)))
    .child(h_flex().gap(4).items_center().text_size(10.5)
      .child(div().text_color(t.dim).child("Parents"))
      .child(parentChips(app, d, t, cx))
      .when(d.merge, (e) => e.child(div().h(18).px(5).rounded(5).bg(t.raised).text_size(9.5).text_color(t.dim).child("merge")))
      .when(d.root, (e) => e.child(div().h(18).px(5).rounded(5).bg(t.raised).text_size(9.5).text_color(t.dim).child("root"))))
    .child(metaLine("Commit", d.sha, t, { color: t.accent, mono }))
    .child(metaLine("Author", `${d.author ?? ""}${d.email ? ` <${d.email}>` : ""}`, t))
    .child(metaLine("Date", `${stamp(d.time)} · ${ago(d.time)}`, t))
    .when(Boolean(d.committer && d.committer !== d.author), (e) => e.child(metaLine("Committer", d.committer, t)))
    .when(Boolean(d.refs?.length), (e) => e.child(h_flex().gap(4).items_center().child(div().w(62).flex_none().text_color(t.dim).text_size(11).child("Refs")).child(refsCell(d.refs, t, h.rows[index]?.lane, 8))))
    .when(Boolean(d.message && d.message.split("\n").slice(1).join("\n").trim()), (e) => e.child(v_flex().pt(4).gap(1)
      .children(d.message.split("\n").slice(1).join("\n").trim().split("\n").map((line) => div().text_size(11).text_color(t.muted).child(line || " ")))))
    .child(h_flex().pt(6).pb(2).gap(7).items_center().text_size(10.5)
      .child(div().text_color(t.muted).child(`${stats.files ?? d.files?.length ?? 0} file${(stats.files ?? d.files?.length ?? 0) === 1 ? "" : "s"}`))
      .when(stats.add > 0, (e) => e.child(div().text_color(t.ansi2).child(`+${stats.add}`)))
      .when(stats.del > 0, (e) => e.child(div().text_color(t.ansi1).child(`−${stats.del}`)))
      .when(d.filesTruncated, (e) => e.child(div().text_color(t.dim).child("file list capped")))
      .child(div().flex_1())
      .child(metricText("click a file for its diff", t)));
  const files = v_flex().flex_1().min_h(0).relative()
    .when((d.files?.length ?? 0) === 0, (e) => e.child(div().px(10).py(6).text_size(10.5).text_color(t.dim).child("No files changed in this comparison.")))
    .when((d.files?.length ?? 0) > 0, (e) => e.child(v_virtual_list(app.ids.commitFiles, d.files.length, 24, (i) => d.files[i]?.path ?? String(i),
      (range) => d.files.slice(range.start, range.end).map((file, k) => fileRow(app, file, range.start + k, t, mono)))
      .track_scroll(app.commitFilesScroll)
      .on_item_click((key, cx) => app.commitFileClicked(key, cx))
      .size_full()))
    .when((d.files?.length ?? 0) > 0, (e) => e.child(Scrollbar.vertical(app.ids.commitFiles).viewport_from_layout().absolute().inset_0()));
  return v_flex().flex_1().min_h(0).child(meta).child(files);
}

function diffWidth(rows) {
  let longest = 0;
  for (const row of rows ?? []) longest = Math.max(longest, String(row.text ?? "").length);
  return Math.max(360, Math.min(4000, 92 + Math.ceil(longest * 6.2)));
}

// The row's text as the lexer's coloured runs, one child per run with the
// changed words banded like delta; a row with no runs stays one plain child.
function diffText(row, deco, t, mono, SYNTAX, band) {
  const runs = row.kind === "+" || row.kind === "-" || row.kind === " " ? deco?.runs : null;
  if (!runs) return div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).child(row.text ?? " ");
  return h_flex().flex_1().min_w(0).whitespace_nowrap().font_family(mono).text_size(10.5)
    .children(runs.map((run) => div().flex_none().whitespace_nowrap()
      .text_color(SYNTAX[run.kind] ?? t.foreground)
      .when(Boolean(run.word), (e) => e.bg(band))
      .child(run.text || " ")));
}

function diffRow(row, deco, t, mono, SYNTAX, band) {
  if (row.kind === "@") return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).font_family(mono).text_size(10.5).child(row.text ?? "");
  if (row.kind === "+" || row.kind === "-") return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .bg(row.kind === "+" ? t.diffAdded : t.diffRemoved)
    .child(div().w(34).flex_none().text_right().text_color(row.kind === "+" ? t.diffAddedNumber : t.diffRemovedNumber).text_size(9.5)
      .child(row.number === undefined ? "" : String(row.number)))
    .child(diffText(row, deco, t, mono, SYNTAX, band));
  if (row.kind === "" || row.kind === "!") return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .child(div().w(34).flex_none()).child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10).text_color(t.dim).child(row.text ?? " "));
  return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .child(div().w(34).flex_none().text_right().text_color(t.diffContextNumber).text_size(9.5).child(row.number === undefined ? "" : String(row.number)))
    .child(diffText(row, deco, t, mono, SYNTAX, band));
}

function diffPane(app, t, mono, full) {
  const d = app.history.diff;
  if (!d) return null;
  const rows = d.rows ?? [];
  const width = diffWidth(rows);
  const deco = decorateDiffRows(rows, d.path);
  const SYNTAX = syntaxColors(t);
  const band = wordBand(t);
  return v_flex().flex_1().min_h(0)
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(iconButton("gch-diff-back", "back", "Files", (_cx) => app.closeCommitDiff(), t, { compact: true }))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.foreground).child(d.path))
      .when(d.add > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${d.add}`)))
      .when(d.del > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`−${d.del}`)))
      .child(div().w(16).flex_none()))
    .when(Boolean(d.note), (e) => e.child(div().px(10).py(6).text_size(10.5).bg(t.raised).text_color(d.binary || d.oversized ? t.blocked : t.dim).child(d.note)))
    .child(v_flex().relative().flex_1().min_h(0)
      .child(div().id(app.ids.commitDiff + "-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(width).h_full().child(v_virtual_list(app.ids.commitDiff, rows.length, DIFF_ROW, (i) => String(i),
          (range) => rows.slice(range.start, range.end).map((row, j) => diffRow(row, deco ? deco[range.start + j] : null, t, mono, SYNTAX, band))).track_scroll(app.commitDiffScroll).size_full())))
      .when(rows.length > 0, (e) => e.child(Scrollbar.vertical(app.ids.commitDiff).viewport_from_layout().absolute().inset_0())));
}

export function renderDetail(app, t, mono, cx, full) {
  const h = app.history, commit = h.commits[app.historyIndex()]
    ?? (h.details ? { hash: h.details.sha, short: h.details.short, subject: h.details.subject } : null);
  const title = commit ? `${commit.short ?? commit.hash.slice(0, 8)} · ${commit.subject}` : "Commit";
  return v_flex().min_h(0)
    .when(full, (e) => e.flex_1().min_h(0))
    .when(!full, (e) => e.h(app.detailHeight()).flex_none().border_t(1).border_color(t.border))
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .when(full, (e) => e.child(iconButton("gch-detail-back", "back", "History", (_cx) => app.backToList(), t, { compact: true })))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(title))
      .child(div().text_size(9.5).text_color(t.dim).child(h.detailsLoading ? "reading…" : ""))
      .child(div().id("gch-detail-close").h(20).px(5).rounded(4).text_size(13).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { app.closeDetails(); cx.notify(); }).child("×")))
    .when(Boolean(h.diff), (e) => e.child(diffPane(app, t, mono, full)))
    .when(!h.diff, (e) => e.child(detailsBody(app, t, mono, cx, full)));
}

export function renderHistory(app, t, mono, cx) {
  const h = app.history;
  if (app.narrow && app.pane === "detail" && h.selected) return renderDetail(app, t, mono, cx, true);
  if (!h.commits.length) {
    if (h.error) return emptyState("Can't read history", h.error, t, { glyph: "graph", error: true });
    if (app.loading.history || app.resolving) return emptyState("Reading history…", "The commit table appears as soon as the first page arrives.", t, { glyph: "graph" });
    if (h.snapshot?.empty) return emptyState("No commits yet", "This repository has an unborn branch. The first commit will appear here.", t, { glyph: "commit" });
    return emptyState("Nothing to show", "This scope has no commits.", t, { glyph: "commit" });
  }
  return v_flex().flex_1().min_h(0)
    .child(toolbar(app, t))
    .child(columns(app, t))
    .child(commitList(app, t, mono, cx))
    .when(!app.narrow && Boolean(h.selected), (e) => e.child(renderDetail(app, t, mono, cx, false)));
}
