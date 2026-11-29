// Local Changes: rows grouped by Unstaged, Staged, and Conflicts beside the
// selected file's diff, with the commit form under the diff. Narrow panes show
// the list or the detail, never both.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list, Input, Textarea } from "gpui-base";
import { icon } from "./icons.js";
import { actionButton, iconButton, emptyState, groupHeader, metricText } from "./chrome.js";
import { diffWidth } from "./diff-rows.js";

const FILE_ROW = 24, DIFF_ROW = 20;

const statusColor = (code, t) => code === "A" || code === "?" ? t.ansi2 : code === "D" ? t.ansi1
  : code === "R" || code === "C" ? t.ansi5 : code === "U" ? t.ansi1 : t.blocked;

function entryPath(entry, t, mono) {
  const parts = String(entry.path ?? "").split("/"), name = parts.pop();
  return h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().text_size(10).child(parts.length ? `${parts.join("/")}/` : ""))
    .child(div().min_w(0).truncate().text_size(11).text_color(t.foreground).child(name));
}

function fileRow(app, row, t, mono) {
  const entry = row.entry;
  const selected = app.changes.selected.has(entry.key);
  const primary = app.changes.primary === entry.key;
  return h_flex().id(`gcc-${entry.key.replace(/[^a-zA-Z0-9_.:-]/g, "-")}`).w_full().h(FILE_ROW).flex_none().px(7).gap(6).items_center()
    .when(selected, (e) => e.bg(t.selected)).when(!selected && primary, (e) => e.bg(t.hover)).hover((s) => s.bg(t.hover))
    .child(div().w(13).flex_none().flex().items_center().justify_center()
      .child(selected ? svg(icon("check")).size(10).text_color(t.accent) : div().size(9).rounded(2).border_1().border_color(t.input)))
    .child(div().w(12).flex_none().text_size(10).font_family(mono).text_color(statusColor(entry.code, t)).child(entry.code ?? "?"))
    .child(entryPath(entry, t, mono))
    .when(entry.rename, (e) => e.child(div().text_size(9).text_color(t.dim).child("rename")))
    .when(entry.untracked, (e) => e.child(div().text_size(9).text_color(t.ansi2).child("new")))
    .when(entry.conflict, (e) => e.child(div().text_size(9).text_color(t.ansi1).child(entry.conflict ?? "conflict")));
}

function groupRows(app, list, t, mono) {
  const groups = [
    ["unstaged", app.changes.groups.unstaged ?? []],
    ["staged", app.changes.groups.staged ?? []],
    ["conflicts", app.changes.groups.conflicts ?? []],
  ];
  const rows = [];
  for (const [group, entries] of groups) {
    if (!entries.length) continue;
    const keys = entries.map((e) => e.key);
    const selected = keys.length > 0 && keys.every((key) => app.changes.selected.has(key));
    rows.push({ type: "header", group, key: `group:${group}`, count: entries.length, selected });
    for (const entry of entries) rows.push({ type: "file", entry, key: entry.key });
  }
  return rows;
}

function fileList(app, t, mono, cx) {
  const rows = app.changeRows();
  const count = rows.length;
  return v_flex().relative().flex_1().min_h(0)
    .on_mouse_down("left", (e) => { app.lastMods = e.modifiers; app.handle.focus(); })
    .when(count === 0, (e) => e.child(emptyState("No local changes", "Working tree and index match HEAD.", t, { glyph: "check" })))
    .when(count > 0, (e) => e.child(v_virtual_list(app.ids.files, count, rows.map((row) => row.type === "header" ? 26 : FILE_ROW), (i) => rows[i]?.key ?? String(i),
      (range) => rows.slice(range.start, range.end).map((row, k) => row.type === "header"
        ? groupHeader(row.group, row.count, t, row.selected)
        : fileRow(app, row, t, mono)))
      .track_scroll(app.filesScroll)
      .on_item_click((key, cx) => app.changesRowClicked(key, cx))
      .size_full()))
    .when(count > 0, (e) => e.child(Scrollbar.vertical(app.ids.files).viewport_from_layout().absolute().inset_0()));
}

function toolbar(app, t) {
  const selected = app.selectedChangeEntries();
  const stageable = selected.filter((entry) => entry.group !== "staged").length;
  const unstageable = selected.filter((entry) => entry.group === "staged").length;
  const c = app.changes;
  return h_flex().h(32).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
    .child(actionButton("gcc-stage", "Stage", (cx) => app.stageSelected(cx), t, { disabled: !stageable || app.writing || !app.validated, hint: stageable ? String(stageable) : null }))
    .child(actionButton("gcc-unstage", "Unstage", (cx) => app.unstageSelected(cx), t, { disabled: !unstageable || app.writing || !app.validated, hint: unstageable ? String(unstageable) : null }))
    .when(c.selected.size > 0, (e) => e.child(actionButton("gcc-clear", "Clear", (cx) => app.clearChangeSelection(cx), t, { compact: true })))
    .child(div().flex_1())
    .when(Boolean(c.operation), (e) => e.child(div().text_size(10).text_color(t.blocked).child(c.operation.label ?? c.operation.name ?? "operation in progress")))
    .when(!c.operation && c.conflictCount > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`${c.conflictCount} conflict${c.conflictCount === 1 ? "" : "s"}`)))
    .when(app.writing, (e) => e.child(div().text_size(10).text_color(t.dim).child("writing…")))
    .when(!app.writing && c.entries.length > 0, (e) => e.child(metricText(`${c.stagedCount ?? 0} staged`, t)));
}

function diffRow(row, t, mono) {
  if (row.kind === "@") return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).font_family(mono).text_size(10.5).child(row.text ?? "");
  if (row.kind === "+" || row.kind === "-") return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .when(row.kind === "+", (e) => e.bg(t.ansi2 + "18")).when(row.kind === "-", (e) => e.bg(t.ansi1 + "18"))
    .child(div().w(34).flex_none().text_right().text_color(t.dim).text_size(9.5).child(row.number === undefined ? "" : String(row.number)))
    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).child(row.text ?? " "));
  return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .child(div().w(34).flex_none().text_right().text_color(t.dim).text_size(9.5).child(row.number === undefined ? "" : String(row.number)))
    .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).when(row.kind === "", (e) => e.text_color(t.dim)).child(row.text ?? " "));
}

function diffPane(app, t, mono, cx) {
  const d = app.changes.diff;
  if (!d) return emptyState("Select a file", "Choose a row to see its staged, unstaged, or untracked diff.", t, { glyph: "commit" });
  const rows = d.rows ?? [];
  const width = diffWidth(rows);
  const side = d.side === "staged" ? "Staged" : d.key?.startsWith("conflict:") ? "Conflict" : "Unstaged";
  return v_flex().flex_1().min_h(0)
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(iconButton("gcc-diff-back", "back", "Files", (_cx) => app.backToChangesList(), t))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.foreground).child(d.path))
      .child(div().h(17).px(5).rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child(side))
      .when(d.added > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${d.added}`)))
      .when(d.removed > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`−${d.removed}`)))
      .child(div().w(14).flex_none()))
    .when(Boolean(d.note), (e) => e.child(div().px(10).py(6).text_size(10.5).bg(t.raised).text_color(t.blocked).child(d.note)))
    .child(v_flex().relative().flex_1().min_h(0)
      .when(d.loading && rows.length === 0, (e) => e.child(div().p(12).text_size(11).text_color(t.dim).child("Reading diff…")))
      .when(rows.length === 0 && !d.note && !d.loading, (e) => e.child(div().p(12).text_size(11).text_color(t.dim).child("No text changes.")))
      .when(rows.length > 0, (e) => e.child(div().id(`${app.ids.changeDiff}-x`).size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(width).h_full().child(v_virtual_list(app.ids.changeDiff, rows.length, DIFF_ROW, (i) => String(i),
          (range) => rows.slice(range.start, range.end).map((row) => diffRow(row, t, mono))).track_scroll(app.changeDiffScroll).size_full()))))
      .when(rows.length > 0, (e) => e.child(Scrollbar.vertical(app.ids.changeDiff).viewport_from_layout().absolute().inset_0())));
}

function commitForm(app, t, mono, cx) {
  const c = app.changes;
  const staged = c.stagedCount ?? 0;
  const blocked = !app.validated ? "Validating this worktree before writing…" : c.commitBlock || (c.operation ? `Finish ${c.operation.label ?? c.operation.name} first.` : null)
    || (c.conflicts.length ? "Resolve conflicts before committing." : null)
    || (!staged ? "Stage files to commit." : null);
  return v_flex().flex_none().border_t(1).border_color(t.border).bg(t.surface).p(8).gap(5)
    .when(Boolean(c.operation || c.conflictCount > 0), (e) => e.child(h_flex().h(22).px(7).gap(6).items_center().rounded(5).bg(t.raised)
      .child(svg(icon(c.conflictCount > 0 ? "merge" : "commit")).size(11).text_color(c.conflictCount > 0 ? t.ansi1 : t.blocked))
      .child(div().text_size(10.5).text_color(c.conflictCount > 0 ? t.ansi1 : t.blocked)
        .child(c.conflictCount > 0 ? `${c.conflictCount} conflicted file${c.conflictCount === 1 ? "" : "s"} — resolve before committing.` : `A ${c.operation?.label ?? c.operation?.name ?? "Git operation"} is in progress.`))))
    .child(Input.new(app.commitSubject).id("gcc-subject").h(28).w_full().text_size(11.5).text_color(t.foreground)
      .bg(t.input).border_1().border_color(t.border).rounded(5).px(7))
    .child(Textarea.new(app.commitBody).id("gcc-body").h(46).w_full().text_size(11).text_color(t.foreground)
      .bg(t.input).border_1().border_color(t.border).rounded(5).px(7).py(5))
    .child(h_flex().gap(7).items_center()
      .when(Boolean(app.commitError), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.ansi1).child(app.commitError)))
      .when(!app.commitError, (e) => e.child(div().flex_1().min_w(0).text_size(9.5).text_color(t.dim).child(blocked ?? "Commits run your configured hooks and signing.")))
      .child(actionButton("gcc-commit", `Commit ${staged} file${staged === 1 ? "" : "s"}`, (cx) => app.commit(cx), t,
        { primary: true, disabled: Boolean(blocked) || app.writing || !c.canCommit })));
}

export function renderChangeDetail(app, t, mono, cx) {
  return v_flex().flex_1().min_h(0)
    .child(diffPane(app, t, mono, cx))
    .child(commitForm(app, t, mono, cx));
}

export function renderChanges(app, t, mono, cx) {
  const c = app.changes;
  if (app.narrow && app.pane === "detail") return renderChangeDetail(app, t, mono, cx);
  const list = v_flex().flex_1().min_h(0).child(toolbar(app, t)).child(fileList(app, t, mono, cx));
  if (app.narrow) return v_flex().flex_1().min_h(0).child(list).child(commitForm(app, t, mono, cx));
  return v_flex().flex_1().min_h(0)
    .child(toolbar(app, t))
    .child(h_flex().flex_1().min_h(0)
      .child(v_flex().w(app.changesWidth()).flex_none().min_w(220).h_full().border_r(1).border_color(t.border).child(fileList(app, t, mono, cx)))
      .child(v_flex().flex_1().min_w(0).h_full()
        .when(Boolean(c.error), (e) => e.child(div().p(8).text_size(10.5).text_color(t.ansi1).child(c.error)))
        .child(diffPane(app, t, mono, cx))
        .child(commitForm(app, t, mono, cx))));
}
