// Local Changes: rows grouped by Unstaged, Staged, and Conflicts beside the
// selected file's diff, with the commit form across the bottom. A search box
// pins to the top of the file list and filters every group live; a
// right-click on a row opens the menu the controller fills in. Narrow panes
// show one of the two views at a time.
import { div, svg, image } from "gpui-kit";
import { Checkbox, h_flex, v_flex, Scrollbar, v_virtual_list, Input, Textarea } from "gpui-base";
import { settings } from "herdr";
import { icon } from "./icons.js";
import { fileIcon, isLight } from "./file-icons.js";
import { actionButton, emptyState, groupHeader, GROUP_HEADER_HEIGHT, GROUP_CORNER_RADIUS, metricText } from "./chrome.js";
import { decorateDiffRows, diffWidth, wordBand, sidePairs } from "./diff-rows.js";
import { DIFF_ROW, diffText, diffToggles, findStrip, sideRow } from "./diff-chrome.js";
import { syntaxColors } from "./syntax.js";

const FILE_ROW = 24;
// One diff row's height, shared with the controller, whose pointer handlers
// turn mouse positions into row indices against it.
export { DIFF_ROW };
// The floating action pills' layout, shared by the view that draws them and
// the controller that hit-tests presses against them: right margin from the
// rows area's edge, gap between pills, pill height, padding below the
// border's top edge, and each pill's width rides with its definition in the
// controller's diffButtons().
export const DIFF_BUTTON_RIGHT = 12;
export const DIFF_BUTTON_GAP = 5;
export const DIFF_BUTTON_H = 22;
export const DIFF_BUTTON_TOP_PAD = 5;
// The files pane never narrows under MIN_FILES_WIDTH while it is open; a drag
// that reaches COLLAPSE_FILES_WIDTH hides it for the rest of the gesture, and
// a drag back past the minimum shows it again. The span between the two is
// hysteresis: an open pane holds at the minimum rather than snapping shut, a
// collapsed one waits rather than flickering open.
export const MIN_FILES_WIDTH = 250, COLLAPSE_FILES_WIDTH = 100, MIN_DIFF_WIDTH = 260;
const GROUP_GAP = 6;

const groupBorder = (group, t) => group === "staged" ? t.diffAdded : t.border;

const statusColor = (code, t) => code === "A" || code === "?" ? t.ansi2 : code === "D" ? t.ansi1
  : code === "R" || code === "C" ? t.ansi5 : code === "U" ? t.ansi1 : t.blocked;

// A row's picture on the left of the name: Better Icons' full-colour one when
// it's installed, else this mod's own tinted glyph. t: the palette the caller
// already holds, so a row asks Herdr for nothing more.
function filePicture(app, entry, t) {
  const picture = fileIcon(app.fileIcons, entry.path, { light: isLight(t.background) });
  return picture
    ? image(picture).size(13).flex_none()
    : svg(icon("file")).size(12).flex_none().text_color(t.dim);
}

// A folder row: the chevron, the folder's picture (Better Icons carries open
// and closed folder glyphs), the merged chain name, and the count of files it
// covers — so a collapsed folder still says how much it hides.
function folderRow(app, row, t, lastInGroup) {
  const picture = fileIcon(app.fileIcons, `${row.path}/`, { dir: true, open: !row.collapsed, light: isLight(t.background) });
  return h_flex().id(`gccf-${row.key.replace(/[^a-zA-Z0-9_.:-]/g, "-")}`).w_full().h(FILE_ROW).flex_none().px(7).gap(6).items_center().cursor_pointer()
    .border_l(2).border_r(2).border_color(groupBorder(row.group, t))
    .when(lastInGroup, (e) => e.border_b(2).rounded_b(GROUP_CORNER_RADIUS))
    .hover((s) => s.bg(t.hover))
    .child(div().w(9).flex_none().text_size(9).text_color(t.dim).child(row.collapsed ? "▸" : "▾"))
    .child(picture ? image(picture).size(13).flex_none() : svg(icon("folder")).size(12).flex_none().text_color(t.dim))
    .child(div().min_w(0).truncate().text_size(11).font_semibold().text_color(t.foreground).child(row.name))
    .child(div().flex_1())
    .child(div().flex_none().text_size(9.5).text_color(t.dim).child(String(row.count)));
}

function fileRow(app, row, t, mono, lastInGroup) {
  const entry = row.entry;
  const selected = app.changes.selected.has(entry.key);
  const primary = app.changes.primary === entry.key;
  return h_flex().id(`gcc-${entry.key.replace(/[^a-zA-Z0-9_.:-]/g, "-")}`).w_full().h(FILE_ROW).flex_none().px(7).gap(6).items_center()
    .border_l(2).border_r(2).border_color(groupBorder(entry.group, t))
    .when(lastInGroup, (e) => e.border_b(2).rounded_b(GROUP_CORNER_RADIUS))
    .when(selected, (e) => e.bg(t.selected))
    .when(!selected && primary, (e) => e.bg(t.hover))
    .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
    // A file under a folder sits under the folder's chevron; the folder row
    // above already carries the path.
    .when(String(entry.path ?? "").includes("/"), (e) => e.child(div().w(15).flex_none()))
    .child(filePicture(app, entry, t))
    .child(div().min_w(0).flex_1().truncate().text_size(11).text_color(t.foreground).child(row.name ?? entry.path))
    .when(entry.rename, (e) => e.child(div().flex_none().text_size(9).text_color(t.dim).child("rename")))
    .when(entry.untracked, (e) => e.child(div().flex_none().text_size(9).text_color(t.ansi2).child("new")))
    .when(entry.conflict, (e) => e.child(div().flex_none().text_size(9).text_color(t.ansi1).child(entry.conflict ?? "conflict")))
    .child(div().w(12).flex_none().text_right().text_size(10).font_family(mono)
      .text_color(entry.group === "unstaged" ? t.unstaged : statusColor(entry.code, t)).child(entry.code ?? "?"));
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

// The search field pinned above the group blocks: the framed Input the
// commit form uses, with the magnifier glyph inside the same bordered
// container because the host's Input has no leading-icon slot. It stays
// with the files pane in the narrow layout and while the divider drags.
function searchBox(app, t) {
  return h_flex().id("gcc-search-box").h(26).flex_none().mx(5).mb(4).px(6).gap(5).items_center()
    .rounded(5).bg(t.input).border_1().border_color(t.border)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(svg(icon("search")).size(11).flex_none().text_color(t.dim))
    .child(Input.new(app.searchField).id("gcc-search").flex_1().min_w(0).h(24).text_size(11).text_color(t.foreground))
    .when(Boolean(app.filesQuery), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => {
        app.searchField.set_value("");
        app.filesQuery = "";
        cx.notify();
      })
      .child("×")));
}

function fileList(app, t, mono, cx) {
  const rows = app.changeRows();
  const count = rows.length;
  const filtering = Boolean(app.filesQuery.trim());
  // pr(10) leaves a gutter between the group blocks and the overlay scrollbar
  // the pane pins to its right edge: the bar rides the padding strip instead of
  // crossing the blocks' borders and rounded corners. pl keeps the left edge
  // tight against the pane.
  return v_flex().relative().flex_1().min_h(0).pl(5).pr(10)
    .on_mouse_down("left", (e) => { app.changePress = e; app.handle.focus(); })
    .child(searchBox(app, t))
    // A filter hides rows but never removes them: the selection and the
    // displayed diff are untouched, and hidden rows keep their selection.
    .when(count === 0 && filtering && app.changes.entries.length > 0, (e) => e.child(emptyState("No files match", `No changed file's path contains “${app.filesQuery.trim()}”.`, t, { glyph: "search" })))
    .when(count === 0 && (!filtering || !app.changes.entries.length), (e) => e.child(emptyState("No local changes", "Working tree and index match HEAD.", t, { glyph: "check" })))
    .when(count > 0, (e) => e.child(v_virtual_list(app.ids.files, count, rows.map((row) => row.type === "header" ? GROUP_HEADER_HEIGHT + GROUP_GAP : FILE_ROW), (i) => rows[i]?.key ?? String(i),
      (range) => rows.slice(range.start, range.end).map((row, index) => {
        if (row.type === "header") return v_flex().pt(GROUP_GAP).child(groupHeader(row.group, row.count, t, app.changeGroupSelected(row.group), groupBorder(row.group, t), row.matchCount));
        // The bordered block runs to the next group header; its last row — a
        // file or a collapsed folder — carries the rounded bottom.
        const next = rows[range.start + index + 1]?.type;
        const lastInGroup = next !== "file" && next !== "folder";
        return row.type === "folder" ? folderRow(app, row, t, lastInGroup) : fileRow(app, row, t, mono, lastInGroup);
      }))
      .track_scroll(app.filesScroll)
      .on_item_click((key, cx) => app.clickChangeRow(key, cx))
      // A right-button press on a row, delivered per row with the window
      // position and the row's own bounds: no per-row handler and no
      // surrounding-pane capture; the controller selects and opens the menu.
      .on_item_secondary_click((key, event, cx) => app.openRowMenu(key, event, cx))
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

// The row's text as the lexer's coloured runs, the way Better Files' viewer
// draws code: one child per run, the changed words banded like delta. A row
// with no runs (patch noise, a plain-text file) stays one plain child.
function diffRow(row, deco, t, mono, SYNTAX, band, mark = null) {
  // The rows stay plain: the highlight is the rounded border with its faint
  // fill that the pane draws over the hunk's rows (diffMark), never a row
  // background of its own, so the added and removed lines keep their colors
  // while a hunk is marked. (Colors are #hex only: a "transparent" here once
  // painted the whole pane empty.) A find match paints its rows with the
  // selection color — it is the one mark a row carries by itself.
  if (row.kind === "@") {
    const bg = mark === "select" || mark === "find" ? t.selected : t.raised;
    return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate()
      .bg(bg)
      .text_color(t.dim).font_family(mono).text_size(10.5).child(row.text ?? "");
  }
  if (row.kind === "+" || row.kind === "-") {
    const bg = mark === "select" || mark === "find" ? t.selected : row.kind === "+" ? t.diffAdded : t.diffRemoved;
    return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
      .bg(bg)
      .child(div().w(34).flex_none().text_right().text_color(row.kind === "+" ? t.diffAddedNumber : t.diffRemovedNumber).text_size(9.5)
        .child(row.number === undefined ? "" : String(row.number)))
      .child(diffText(row, deco, t, mono, SYNTAX, band));
  }
  return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .when(mark === "select" || mark === "find", (e) => e.bg(t.selected))
    .child(div().w(34).flex_none().text_right().text_color(t.diffContextNumber).text_size(9.5).child(row.number === undefined ? "" : String(row.number)))
    .child(diffText(row, deco, t, mono, SYNTAX, band));
}

// The rounded border around the hovered hunk or the dragged selection, with a
// fill of the same accent at almost full transparency — roughly a twentieth
// — painted OVER the rows, so the added and removed colors shade through it
// untouched. The pills draw above it; the mark itself is drawn, not
// interactive, and the pane's handlers see straight through it. It starts
// below a hunk's "@@" header — the header keeps its own row, the way delta
// draws it — and is clipped to the rows the list shows.
function diffMark(t, app, target) {
  const offset = app.diffScrollY();
  const vh = Number(app.diffViewport?.height);
  const top = Math.max(app.diffMarkStart(target) * DIFF_ROW - offset, 0);
  let bottom = (target.end + 1) * DIFF_ROW - offset;
  if (Number.isFinite(vh)) bottom = Math.min(bottom, vh);
  if (bottom - top <= 1) return null;
  return div().id("gcc-diff-mark").absolute().left(0).right(0).top(top).h(bottom - top)
    .rounded(6).border_1().border_color(t.accent).bg(`${t.accent}0d`);
}

// The floating actions over the hovered hunk or the dragged selection:
// Unstage for a staged file, Stage and Discard for an unstaged tracked one,
// and a whole-file Stage for an untracked one, whose content has no line form.
// They sit in the top-right corner of the highlighted border — whose top
// begins below a hunk's "@@" header — with a few pixels of padding below the
// border's top edge, so the rectangle reads as having a top inset; a hunk at
// the file's first lines still keeps its buttons a row below the pane's top,
// so they never sit flush against the header.
//
// The pills are drawn chrome — the pane's own mouse-down hit-tests them
// (diffButtonAt in the controller, against these exact layout numbers),
// because no host mod vouches for a click synthesized on an absolutely
// positioned overlay above a virtual list. The pills still carry on_click as
// a backup; the controller de-duplicates whichever of the two fires.
function diffActions(app, d, entry, target, t) {
  const offset = app.diffScrollY();
  const top = Math.max(app.diffMarkStart(target) * DIFF_ROW - offset, DIFF_ROW) + DIFF_BUTTON_TOP_PAD;
  const disabled = app.writing || !app.validated;
  const pills = app.diffButtons(entry).map(({ kind, label, width }) =>
    h_flex().id(`gcc-diff-${kind}`).h(DIFF_BUTTON_H).w(width).flex_none().items_center().justify_center()
      .rounded(6).bg(t.surface).border_1().border_color(t.dim)
      .text_size(11).text_color(t.foreground)
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(disabled, (e) => e.opacity(0.45))
      .on_click((_e, cx) => app.diffAction(cx, kind))
      .child(label));
  return h_flex().id("gcc-diff-actions").absolute().top(top).right(DIFF_BUTTON_RIGHT).gap(DIFF_BUTTON_GAP).items_center()
    .children(pills);
}

function diffPane(app, t, mono, cx) {
  const d = app.changes.diff;
  const filesLabel = !app.narrow && app.changeFilesCollapsed ? "> Files" : "< Files";
  const header = h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
    .child(actionButton("gcc-toggle-files", filesLabel, (cx) => {
      app.toggleChangeFiles();
      cx.notify();
    }, t, { compact: true }));
  const pane = v_flex().flex_1().min_h(0);
  if (!d) return pane.child(header).child(emptyState("Select a file", "Choose a row to see its staged, unstaged, or untracked diff.", t, { glyph: "commit" }));
  const rows = d.rows ?? [];
  const pairs = app.diffOptions.side && rows.length ? sidePairs(rows) : null;
  // The snapshot's own width: normalizeChangeDiff computed it once when the
  // diff was read, and re-scanning every row on each render was the pane's
  // remaining per-redraw cost at thousands of lines.
  const width = d.width ?? diffWidth(rows);
  const deco = decorateDiffRows(rows, d.path);
  const SYNTAX = syntaxColors(t);
  const band = wordBand(t);
  const side = d.side === "staged" ? "Staged" : d.key?.startsWith("conflict:") ? "Conflict" : "Unstaged";
  // The hovered hunk or the dragged selection owns the rows it covers; the
  // buttons sit over its first visible row.
  const target = app.diffTarget();
  const entry = target ? app.findChangeEntry(d.key) : null;
  const actionable = !pairs && Boolean(target && entry && !entry.unmerged && !d.truncated && d.kind === "text");
  const matches = app.diffFind ? new Set(app.diffFindMatches()) : null;
  header.child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.foreground).child(d.path))
    .child(div().h(17).px(5).rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child(side))
    .when(d.added > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${d.added}`)))
    .when(d.removed > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`−${d.removed}`)))
    .when(d.whitespace, (e) => e.child(div().h(17).px(5).rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child("-w")))
    .child(diffToggles(app, t, "gcc-diffopt"));
  return pane.child(header)
    .child(findStrip(app, t, "gcc-diffopt"))
    .when(Boolean(d.note), (e) => e.child(div().px(10).py(6).text_size(10.5).bg(t.raised).text_color(t.blocked).child(d.note)))
    .child(v_flex().id("gcc-diff-rows").relative().flex_1().min_h(0)
      // The pointer never reaches the rows themselves (handlers are refused
      // inside a virtual list's renderer), so the pane reads it: a move says
      // which hunk is under the pointer, a press may become a dragged line
      // selection — or land on a floating pill, which the pane hit-tests
      // itself against the press's own bounds, with this size as the
      // fallback — and the window observer carries a press that leaves. The
      // container's size, logical pixels (the host's callback reports
      // physical, so the zoom comes off first), anchors the fallback and the
      // border's clip.
      .on_size_change((size, cx) => {
        const zoom = Number(settings().zoom) || 1;
        const viewport = { width: size.width / zoom, height: size.height / zoom };
        if (app.diffViewport?.width === viewport.width && app.diffViewport?.height === viewport.height) return;
        app.diffViewport = viewport;
        cx.notify();
      })
      .on_mouse_move((e, cx) => app.diffMouseMoved(e, cx))
      .on_mouse_down("left", (e, cx) => app.diffPressed(e, cx))
      .on_window_mouse_move((e, cx) => app.diffWindowMoved(e, cx))
      // A wheel scroll moves the rows with no callback the kit offers — the
      // offset is read off the handle at render time — so the wheel repaints
      // and the next frame draws the border and the pills at their rows' new
      // position.
      .on_scroll_wheel((_e, cx) => app.diffWheelScrolled(cx))
      .on_hover((hovered, cx) => { if (!hovered) app.diffMouseLeft(cx); })
      .when(d.loading && rows.length === 0, (e) => e.child(div().p(12).text_size(11).text_color(t.dim).child("Reading diff…")))
      .when(rows.length === 0 && !d.note && !d.loading, (e) => e.child(div().p(12).text_size(11).text_color(t.dim).child("No text changes.")))
      // The side-by-side layout pairs the rows into two columns; it is for
      // reading, so the hover, the pills and the line selection stay with the
      // unified rows.
      .when(Boolean(pairs), (e) => e.child(div().id(`${app.ids.changeDiff}-x`).size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(Math.max(width, width * 2 - 180)).h_full().child(v_virtual_list(app.ids.changeDiff, pairs.length, DIFF_ROW, (i) => String(i),
          (range) => pairs.slice(range.start, range.end).map((item) => sideRow(item, deco, t, mono, SYNTAX, band, matches)))
          .track_scroll(app.changeDiffScroll).size_full()))))
      .when(!pairs && rows.length > 0, (e) => e.child(div().id(`${app.ids.changeDiff}-x`).size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(width).h_full().child(v_virtual_list(app.ids.changeDiff, rows.length, DIFF_ROW, (i) => String(i),
          (range) => rows.slice(range.start, range.end).map((row, j) => {
            const i = range.start + j;
            const sel = app.diffSelect, hov = app.diffHover;
            const mark = sel && i >= sel.start && i <= sel.end ? "select"
              : matches?.has(i) ? "find"
              : hov && i >= hov.start && i <= hov.end ? "hover" : null;
            return diffRow(row, deco ? deco[i] : null, t, mono, SYNTAX, band, mark);
          })).track_scroll(app.changeDiffScroll).size_full()))))
      .when(rows.length > 0, (e) => e.child(Scrollbar.vertical(app.ids.changeDiff).viewport_from_layout().absolute().inset_0()))
      .when(actionable, (e) => e.child(diffMark(t, app, target)))
      .when(actionable, (e) => e.child(diffActions(app, d, entry, target, t))));
}

function commitForm(app, t, mono, cx) {
  const c = app.changes;
  const staged = c.stagedCount ?? 0;
  const amendOn = Boolean(app.amend);
  // While Amend is checked, an empty index is allowed: `git commit --amend`
  // with nothing staged rewrites only the message. The box itself is
  // disabled in an unborn worktree — there is no HEAD commit to rewrite.
  const amendDisabled = Boolean(c.unborn) || app.writing;
  const blocked = !app.validated ? "Validating this worktree before writing…"
    : amendOn && c.unborn ? "An unborn worktree has no commit to amend."
    : c.commitBlock || (c.operation ? `Finish ${c.operation.label ?? c.operation.name} first.` : null)
    || (c.conflicts.length ? "Resolve conflicts before committing." : null)
    || (!staged && !amendOn ? "Stage files to commit." : null);
  return v_flex().flex_none().border_t(1).border_color(t.border).bg(t.surface).p(8).gap(5)
    // The native fields handle their own focus. Keep the view's background press off the form.
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .when(Boolean(c.operation || c.conflictCount > 0), (e) => e.child(h_flex().h(22).px(7).gap(6).items_center().rounded(5).bg(t.raised)
      .child(svg(icon(c.conflictCount > 0 ? "merge" : "commit")).size(11).text_color(c.conflictCount > 0 ? t.ansi1 : t.blocked))
      .child(div().text_size(10.5).text_color(c.conflictCount > 0 ? t.ansi1 : t.blocked)
        .child(c.conflictCount > 0 ? `${c.conflictCount} conflicted file${c.conflictCount === 1 ? "" : "s"} — resolve before committing.` : `A ${c.operation?.label ?? c.operation?.name ?? "Git operation"} is in progress.`))))
    .child(Input.new(app.commitSubject).id("gcc-subject").h(28).w_full().text_size(11.5).text_color(t.foreground)
      .bg(t.input).border_1().border_color(t.border).rounded(5).px(7))
    .child(Textarea.new(app.commitBody).id("gcc-body").h(46).w_full().text_size(11).text_color(t.foreground)
      .bg(t.input).border_1().border_color(t.border).rounded(5).px(7).py(5))
    .child(h_flex().gap(7).items_center()
      .when(Boolean(app.commitError), (e) => e.child(div().id("gcc-commit-error").flex_1().min_w(0).truncate().text_size(10).text_color(t.ansi1)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx.write_to_clipboard(String(app.commitError ?? ""));
          app.lastMessage = "Copied the error message.";
          cx.notify();
        })
        .child(app.commitError)))
      .when(!app.commitError, (e) => e.child(div().flex_1().min_w(0).text_size(9.5).text_color(t.dim)
        .child(amendOn ? "Amend rewrites HEAD; its message comes from this form." : blocked ?? "Commits run your configured hooks and signing.")))
      // The one-shot Amend box, immediately left of the commit button: the
      // host's controlled Checkbox carries activation, focus, disabled and
      // checked state with no styling, so the box and its label are drawn
      // here with Gitstave's own palette, the way the toolbar buttons are.
      .child(Checkbox.new("gcc-amend")
        .checked(amendOn)
        .disabled(amendDisabled)
        .on_change((checked, cx) => app.setAmend(checked, cx))
        .w(13).h(13).flex_none().rounded(3)
        .when(!amendDisabled, (e) => e.cursor_pointer())
        .border_1().border_color(amendOn ? t.accent : t.border)
        .bg(amendOn ? t.accent : t.input)
        .child(div().text_size(9).flex().items_center().justify_center()
          .text_color(amendOn ? t.solid_foreground : t.dim).child(amendOn ? "✓" : "")))
      .child(div().text_size(11).text_color(amendDisabled ? t.dim : amendOn ? t.accent : t.muted).cursor_pointer()
        .on_click((_e, cx) => { if (!amendDisabled) app.setAmend(!amendOn, cx); })
        .child("Amend"))
      .child(actionButton("gcc-commit", amendOn ? "Amend commit" : `Commit ${staged} file${staged === 1 ? "" : "s"}`, (cx) => app.commit(cx), t,
        { primary: true, disabled: Boolean(blocked) || app.writing || !c.canCommit })));
}

// The draggable edge between the file list and its diff — six pixels wide so
// it is an easy hit, with the one-pixel seam it draws on the list's side. A
// double-click toggles the pane between hidden and its last width.
function filesDivider(app, t) {
  return div().id("gcc-files-divider").w(6).flex_none().h_full().cursor_col_resize()
    .border_r(1).border_color(t.border)
    .hover((s) => s.bg(t.hover))
    .when(app.changeFilesDrag, (e) => e.bg(t.selected))
    .on_mouse_down("left", (e, cx) => {
      if (e.click_count === 2) {
        app.changeFilesDrag = false;
        app.toggleChangeFiles();
      } else {
        app.changeFilesDrag = true;
      }
      cx.notify();
    });
}

// One press of the divider owns the whole gesture: while the left button is
// held, every window pointer move is read against the split's left edge as
// the width being asked for, so the pane follows the pointer, clamps at the
// minimum, collapses at the threshold, and reopens past the minimum — without
// the click ever being lifted. The first move without the button ends it.
function dragFilesDivider(app, e, cx) {
  if (!app.changeFilesDrag) return;
  if (e.pressed_button !== "left") { app.changeFilesDrag = false; cx.notify(); return; }
  const x = e.local_position?.x;
  if (x === undefined || x === null) return;
  if (x <= COLLAPSE_FILES_WIDTH) {
    app.changeFilesCollapsed = true;
  } else if (x >= MIN_FILES_WIDTH) {
    app.changeFilesCollapsed = false;
    const max = Math.max(MIN_FILES_WIDTH, (app.width || 600) - MIN_DIFF_WIDTH);
    app.changeFilesWidth = Math.min(x, max);
  } else if (!app.changeFilesCollapsed) {
    // Inside the hysteresis band an open pane holds at the minimum width.
    app.changeFilesWidth = MIN_FILES_WIDTH;
  }
  cx.notify();
}

export function renderChanges(app, t, mono, cx) {
  const showToolbar = !app.narrow || app.pane === "list";
  const view = v_flex().flex_1().min_h(0)
    .when(showToolbar, (e) => e.child(toolbar(app, t)));
  // minW: beside the split the diff keeps MIN_DIFF_WIDTH; the narrow swap
  // needs no floor of its own. h_full: a column in a row takes its content's
  // height and centers there (h_flex's cross axis), which left the diff's
  // header floating mid-pane and its list at zero height — the column must
  // resolve against the row's height.
  const detail = (minW) => v_flex().flex_1().min_w(minW).min_h(0).h_full().overflow_hidden()
    .when(Boolean(app.changes.error), (e) => e.child(div().p(8).text_size(10.5).text_color(t.ansi1).child(app.changes.error)))
    .child(diffPane(app, t, mono, cx));
  // Both split layouts carry the window pointer observer, and its box starts
  // where the files pane starts, so the move's local x is the width the drag
  // is asking for — even after the pointer leaves the pane entirely.
  const splitArea = () => h_flex().w_full().flex_1().min_h(0)
    .on_window_mouse_move((e, cx) => dragFilesDivider(app, e, cx));

  if (app.narrow) {
    view.child(v_flex().flex_1().min_h(0).child(app.pane === "list" ? fileList(app, t, mono, cx) : detail(0)));
  } else if (app.changeFilesCollapsed) {
    // Collapsed keeps a thin grab edge at the pane's side: press it and drag
    // right to reopen the pane where the pointer stops, or double-click for
    // its last width.
    view.child(splitArea()
      .child(filesDivider(app, t))
      .child(detail(0)));
  } else {
    const width = app.width || 600;
    const maxFilesWidth = Math.max(MIN_FILES_WIDTH, width - MIN_DIFF_WIDTH);
    const filesWidth = Math.min(app.changeFilesWidth ?? Math.min(380, Math.round(width * 0.4)), maxFilesWidth);
    view.child(splitArea()
      .child(v_flex().w(filesWidth).flex_none().h_full().min_h(0).overflow_hidden()
        .child(fileList(app, t, mono, cx)))
      .child(filesDivider(app, t))
      .child(detail(MIN_DIFF_WIDTH)));
  }
  return view.child(commitForm(app, t, mono, cx));
}
