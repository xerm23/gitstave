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
export { ROW };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");
// The split drawer's own layout numbers, shared with the controller's drag
// clamps: the divider's height, the drawer's minimum, and how many commit
// rows the graph may never fall below.
export const DETAIL_DIVIDER_H = 6, DETAIL_MIN_H = 150, GRAPH_MIN_ROWS = 3;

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
  const pair = app.history.pair;
  const selected = app.history.selected === commit.hash;
  // A complete comparison paints both ends: the To like a selection, the From
  // as a quieter accent band so the two reads stay distinguishable.
  const isTo = Boolean(pair?.to) && pair.to === commit.hash;
  const isFrom = Boolean(pair?.from) && pair.from === commit.hash;
  const fg = commit.parents.length > 1 ? t.dim : t.foreground;
  const short = commit.short ?? commit.hash.slice(0, 8);
  return h_flex().id(`hc-${commit.hash}`).w_full().h(ROW).flex_none().pr(8).gap(6).items_center().overflow_hidden()
    .when(commit.head, (e) => e.bg(t.accent + "10"))
    .when(isTo || (!isFrom && selected), (e) => e.bg(t.selected))
    .when(isFrom, (e) => e.bg(t.accent + "1f"))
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
    .on_mouse_down("left", (e) => {
      app.lastMods = e.modifiers;
      app.handle.focus();
    })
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
      // The host's right-button press per row: the key, the window position
      // and the row's own bounds. The pagination row reports "__more" through
      // the same handler and is skipped by the controller.
      .on_item_secondary_click((key, event, cx) => app.openHistoryRowMenu(key, event, cx))
      .size_full())
    .child(Scrollbar.vertical(app.ids.history).viewport_from_layout().absolute().inset_0());
}

// The right-click menu, drawn the way Better Files Search draws its popup:
// plain rows over a popover background, grouped with separators. Disabled
// commands stay visible and inert. The controller computed the anchor from the
// History body's pointer coordinates, so the menu opens at the pointer's
// row whatever the page state is.
function rowMenuView(app, t) {
  const groups = app.rowMenuItems();
  const items = groups.flat().length, separators = groups.length - 1;
  const height = 10 + items * 24 + separators * 7 + items + separators - 1;
  const wrapper = v_flex().id("gch-menu").absolute().left(app.rowMenu.anchor.left).top(app.rowMenu.anchor.top)
    .w(Math.min(246, Math.max(1, (app.historyViewport?.width ?? 254) - 8)))
    .h(Math.min(height, Math.max(1, (app.historyViewport?.height ?? 248) - 8)))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
    .on_mouse_down_out((_e, cx) => { app.rowMenu = null; cx.notify(); });
  return wrapper.child(v_flex().id("gch-menu-items").size_full().overflow_y_scroll()
    .p(4).gap(1).rounded(7).border_1().border_color(t.border).bg(t.raised)
    .text_color(t.foreground).text_size(11)
    .children(groups.flatMap((group, gi) => {
      const out = [];
      if (gi) out.push(div().h(1).my(3).flex_none().bg(t.border));
      for (const item of group) {
        out.push(h_flex().id(`gch-menu-${item.id}`).flex_none().h(24).px(8).gap(7).items_center().rounded(5)
          .when(!item.disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
          .when(item.disabled, (e) => e.opacity(0.45))
          .when(!item.disabled, (e) => e.on_click((_e, cx) => app.menuAction(item.id, cx)))
          .when(Boolean(item.glyph), (e) => e.child(svg(icon(item.glyph)).size(11).flex_none()
            .text_color(item.danger ? t.ansi1 : t.muted)))
          .child(div().min_w(0).flex_1().truncate()
            .text_color(item.disabled ? t.dim : item.danger ? t.ansi1 : t.foreground)
            .child(item.label)));
      }
      return out;
    })));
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
  const meta = v_flex().flex_none().max_h(Math.max(56, app.historyDetailPx() - 30 - 48)).overflow_y_scrollbar().px(12).py(8).gap(5)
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

function diffPane(app, t, mono) {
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
    .when(Boolean(d.loading) && rows.length === 0, (e) => e.child(div().p(12).text_size(11).text_color(t.dim).child("Reading diff…")))
    .child(v_flex().relative().flex_1().min_h(0)
      .child(div().id(app.ids.commitDiff + "-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(width).h_full().child(v_virtual_list(app.ids.commitDiff, rows.length, DIFF_ROW, (i) => String(i),
          (range) => rows.slice(range.start, range.end).map((row, j) => diffRow(row, deco ? deco[range.start + j] : null, t, mono, SYNTAX, band))).track_scroll(app.commitDiffScroll).size_full())))
      .when(rows.length > 0, (e) => e.child(Scrollbar.vertical(app.ids.commitDiff).viewport_from_layout().absolute().inset_0())));
}

// The comparison drawer for a complete pair: both ends of the range, the
// changed-file list, and the way back to a single selection. In one-pane
// layouts it fills the pane; in the split it takes the drawer's place.
function renderCompare(app, t, mono, cx, full) {
  const h = app.history, cmp = h.compare, pair = h.pair ?? {};
  const commitOf = (sha) => h.commits.find((c) => c.hash === sha);
  const shortOf = (sha) => commitOf(sha)?.short ?? (sha ? sha.slice(0, 8) : "");
  const files = cmp?.files ?? [];
  return v_flex().min_h(0)
    .when(full, (e) => e.flex_1().min_h(0))
    .when(!full, (e) => e.h(app.historyDetailPx()).flex_none().border_t(1).border_color(t.border))
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .when(full, (e) => e.child(iconButton("gch-compare-back", "back", "History", (_cx) => app.backToList(), t, { compact: true })))
      .child(div().flex_none().text_size(11).font_semibold().text_color(t.muted).child("Compare"))
      .child(chip(`From ${shortOf(pair.from)}`, t.ansi3, t, { colored: true, glyph: "commit" }))
      .child(div().text_size(10).text_color(t.dim).child("→"))
      .child(chip(`To ${shortOf(pair.to)}`, t.accent, t, { colored: true, glyph: "commit" }))
      .child(div().flex_1())
      .child(div().text_size(9.5).text_color(t.dim).child(h.compareLoading ? "reading…" : ""))
      .child(div().id("gch-compare-single").h(20).px(5).rounded(4).text_size(10).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => app.clearPairToSingle(cx)).child("Single"))
      .child(div().id("gch-compare-close").h(20).px(5).rounded(4).text_size(13).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { app.closeDetails(); cx.notify(); }).child("×")))
    .when(h.compareError, (e) => e.child(div().px(10).py(6).text_size(10.5).text_color(t.ansi1).child(h.compareError)))
    .when(h.compareLoading && !cmp, (e) => e.child(v_flex().flex_1().min_h(0).px(12).py(8).gap(5)
      .child(div().text_size(12).font_semibold().child("Reading comparison…"))
      .child(div().text_size(11).text_color(t.dim)
        .child(`git diff ${shortOf(pair.from)} ${shortOf(pair.to)} — the file list appears as soon as it arrives.`))))
    .when(cmp, (e) => e.child(v_flex().flex_1().min_h(0)
      .child(h_flex().px(12).py(6).gap(7).items_center().text_size(10.5)
        .child(div().text_color(t.muted).child(`${cmp.stats?.files ?? files.length} file${(cmp.stats?.files ?? files.length) === 1 ? "" : "s"}`))
        .when((cmp.stats?.add ?? 0) > 0, (e2) => e2.child(div().text_color(t.ansi2).child(`+${cmp.stats.add}`)))
        .when((cmp.stats?.del ?? 0) > 0, (e2) => e2.child(div().text_color(t.ansi1).child(`−${cmp.stats.del}`)))
        .when(cmp.filesTruncated, (e2) => e2.child(div().text_color(t.dim).child("file list capped")))
        .child(div().flex_1())
        .child(metricText("click a file for its diff", t)))
      .child(v_flex().relative().flex_1().min_h(0)
        .when(files.length === 0, (e2) => e2.child(div().px(10).py(6).text_size(10.5).text_color(t.dim).child("No files changed between these commits.")))
        .when(files.length > 0, (e2) => e2.child(v_virtual_list(app.ids.compareFiles, files.length, 24, (i) => files[i]?.path ?? String(i),
          (range) => files.slice(range.start, range.end).map((file, k) => fileRow(app, file, range.start + k, t, mono)))
          .track_scroll(app.compareFilesScroll)
          .on_item_click((key, cx) => app.compareFileClicked(key, cx))
          .size_full()))
        .when(files.length > 0, (e2) => e2.child(Scrollbar.vertical(app.ids.compareFiles).viewport_from_layout().absolute().inset_0())))));
}

export function renderDetail(app, t, mono, cx, full) {
  const h = app.history, commit = h.commits[app.historyIndex()]
    ?? (h.details ? { hash: h.details.sha, short: h.details.short, subject: h.details.subject } : null);
  const title = commit ? `${commit.short ?? commit.hash.slice(0, 8)} · ${commit.subject}` : "Commit";
  return v_flex().min_h(0)
    .when(full, (e) => e.flex_1().min_h(0))
    // The split drawer takes the dragged height; the old fixed calculation is
    // only the first preference (see app.detailHeight).
    .when(!full, (e) => e.h(app.historyDetailPx()).flex_none().border_t(1).border_color(t.border))
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .when(full, (e) => e.child(iconButton("gch-detail-back", "back", "History", (_cx) => app.backToList(), t, { compact: true })))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(title))
      .child(div().text_size(9.5).text_color(t.dim).child(h.detailsLoading ? "reading…" : ""))
      .child(div().id("gch-detail-close").h(20).px(5).rounded(4).text_size(13).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { app.closeDetails(); cx.notify(); }).child("×")))
    .child(detailsBody(app, t, mono, cx, full));
}

// The draggable edge between the commit graph and the details drawer: six
// pixels tall with a visible grip, a row-resize cursor, and the same one-press
// gesture as the Changes files divider — the window observer owns the whole
// drag, and the first move without the button ends it. A double-click returns
// the split to its default height.
function detailDivider(app, t) {
  return h_flex().id("gch-divider").w_full().h(DETAIL_DIVIDER_H).flex_none().items_center().justify_center()
    .cursor_row_resize().border_t(1).border_color(t.border)
    .hover((s) => s.bg(t.hover))
    .when(app.historyDrag, (e) => e.bg(t.selected))
    .on_mouse_down("left", (e, cx) => {
      if (e.click_count === 2) {
        app.historyDrag = false;
        app.historyDetailPref = null;
      } else {
        app.historyDrag = true;
      }
      cx.notify();
    })
    .child(div().w(38).h(2).rounded(2).bg(app.historyDrag ? t.accent : t.dim));
}

// The graph's fixed chrome above the split: the scope toolbar and the column
// header row. The drag math subtracts exactly this from the measured body.
export const HISTORY_CHROME_H = 32 + 24;

export function renderHistory(app, t, mono, cx) {
  const h = app.history;
  // A file's preview takes the whole content area — while it loads and after
  // it arrives. The diff header's Files control and Escape restore the
  // previous view; the tabs stay in the app header above.
  const area = v_flex().id("gch-area").relative().flex_1().min_h(0)
    .on_size_change((size, cx) => app.measureHistoryArea(size, cx))
    .on_window_mouse_move((event, cx) => app.dragHistoryDivider(event, cx))
    .on_window_mouse_up("left", (_event, cx) => {
      if (app.historyDrag) { app.historyDrag = false; cx.notify(); }
    })
    .on_mouse_down("right", (event, cx) => app.positionRowMenu(event, cx));
  if (h.diff) return area.child(diffPane(app, t, mono));
  const onePane = app.historyOnePane();
  if (onePane && app.pane === "detail" && (h.pair?.to || h.selected)) {
    return area.child(h.pair?.to ? renderCompare(app, t, mono, cx, true) : renderDetail(app, t, mono, cx, true));
  }
  if (!h.commits.length) {
    if (h.error) return emptyState("Can't read history", h.error, t, { glyph: "graph", error: true });
    if (app.loading.history || app.resolving) return emptyState("Reading history…", "The commit table appears as soon as the first page arrives.", t, { glyph: "graph" });
    if (h.snapshot?.empty) return emptyState("No commits yet", "This repository has an unborn branch. The first commit will appear here.", t, { glyph: "commit" });
    return emptyState("Nothing to show", "This scope has no commits.", t, { glyph: "commit" });
  }
  area.child(toolbar(app, t)).child(columns(app, t)).child(commitList(app, t, mono, cx));
  if (!onePane && h.selected) {
    area.child(detailDivider(app, t))
      .child(h.pair?.to ? renderCompare(app, t, mono, cx, false) : renderDetail(app, t, mono, cx, false));
  }
  return area.when(Boolean(app.rowMenu), (el) => el.child(rowMenuView(app, t)));
}
