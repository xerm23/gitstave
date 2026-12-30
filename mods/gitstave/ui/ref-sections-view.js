// The Branches and Remotes sections of History: a filter field, a virtual
// list of the rows `RefSections` filtered outside render, and the popup's
// action bar for the selected row. Row clicks go through the list's
// `on_item_click`; the container's left press is recorded first so the click
// can tell a double-click.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Input, Scrollbar } from "gpui-base";
import { asPath } from "../git.js";
import { icon } from "./icons.js";
import { emptyState } from "./chrome.js";
import { actionsFor } from "./branches-view.js";
import { ago } from "./history-view.js";

export const REF_ROW = 28;
const folderName = (path) => asPath(path).split("/").at(-1);
const displayRef = (ref) => ref.replace(/^refs\/(heads|remotes)\//, "");

const small = (text, color, opts = {}) => div().flex_none().when(Boolean(opts.max), (e) => e.max_w(opts.max).truncate())
  .text_size(9.5).text_color(color).when(Boolean(opts.mono), (e) => e.font_family(opts.mono)).child(text);

function counts(row, t) {
  if (row.gone) return [small("gone", t.ansi1)];
  const out = [];
  if (row.ahead > 0) out.push(small(`\u2191${row.ahead}`, t.ansi2));
  if (row.behind > 0) out.push(small(`\u2193${row.behind}`, t.ansi3));
  return out;
}

function branchRow(item, active, t, narrow) {
  const { row } = item;
  const glyph = row.head ? "check" : row.worktree ? "folder" : "branch";
  return h_flex().id(`grs-row-${item.key}`).h(REF_ROW).w_full().flex_none().px(10).gap(7).items_center()
    .text_size(11).cursor_pointer()
    .when(active, (e) => e.bg(t.selected)).when(!active, (e) => e.hover((s) => s.bg(t.hover)))
    .child(svg(icon(glyph)).size(12).flex_none().text_color(row.head ? t.ansi2 : active ? t.accent : t.muted))
    .child(div().flex_none().max_w(narrow ? 140 : 240).truncate().text_color(active ? t.accent : t.foreground)
      .when(row.head, (e) => e.font_semibold()).child(row.name))
    .when(Boolean(row.upstream), (e) => e.child(small(displayRef(row.upstream), t.dim, { max: narrow ? 80 : 160 })))
    .children(counts(row, t))
    .when(Boolean(row.worktree), (e) => e.child(small(`in ${folderName(row.worktree)}`, t.muted, { max: narrow ? 70 : 120 })))
    .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted).child(narrow ? "" : row.subject ?? ""))
    .child(small(ago(row.date), t.dim));
}

function remoteHeader(item, active, t) {
  const { row } = item;
  return h_flex().id(`grs-row-${item.key}`).h(REF_ROW).w_full().flex_none().px(8).gap(7).items_center()
    .text_size(11).cursor_pointer().bg(active ? t.selected : t.surface)
    .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
    .child(svg(icon("cloud")).size(12).flex_none().text_color(active ? t.accent : t.muted))
    .child(div().flex_none().font_semibold().text_color(active ? t.accent : t.foreground).child(row.name))
    .child(small(String(item.count), t.dim))
    .child(div().flex_1().min_w(0).truncate().text_size(9.5).text_color(t.dim).child(row.url ?? ""));
}

function remoteRow(item, active, t, narrow, mono) {
  const { row } = item;
  const name = row.branch ?? (row.remote ? row.name.slice(row.remote.length + 1) : row.name);
  return h_flex().id(`grs-row-${item.key}`).h(REF_ROW).w_full().flex_none().pl(26).pr(10).gap(7).items_center()
    .text_size(11).cursor_pointer()
    .when(active, (e) => e.bg(t.selected)).when(!active, (e) => e.hover((s) => s.bg(t.hover)))
    .child(svg(icon("branch")).size(11).flex_none().text_color(active ? t.accent : t.muted))
    .child(div().flex_none().max_w(narrow ? 140 : 240).truncate().text_color(active ? t.accent : t.foreground).child(name))
    .child(small((row.sha ?? "").slice(0, 7), t.dim, { mono }))
    .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted).child(narrow ? "" : row.subject ?? ""))
    .when(Boolean(item.trackedBy), (e) => e.child(small(`tracked by ${item.trackedBy}`, t.ansi4, { max: narrow ? 90 : 160 })))
    .child(small(ago(row.date), t.dim));
}

function row(item, active, t, narrow, mono) {
  if (item.group === "remotehost") return remoteHeader(item, active, t);
  if (item.group === "remote") return remoteRow(item, active, t, narrow, mono);
  return branchRow(item, active, t, narrow);
}

/** Branches (`section` "branches") or Remotes ("remotes"). */
export function renderRefSection(app, t, section, mono) {
  const refs = app.refSections;
  const { list } = refs;
  const rows = refs.rows[section];
  const selectedKey = refs.selected[section];
  const selected = refs.item(section);
  const narrow = Boolean(app.narrow);
  const id = app.ids[section === "branches" ? "refBranches" : "refRemotes"];
  const label = section === "branches" ? "branches" : "remote branches";
  const empty = !list ? null
    : refs.query(section) ? `No ${label} match the filter.`
    : section === "branches" ? "This repository has no local branches yet."
    : list.remotes.length ? "No remote branches have been fetched." : "This repository has no remotes.";
  // Only rows that act get a bar; a remote Git could not name has none.
  const bar = selected && !(selected.group === "remotehost" && selected.row.missing) && list;
  return v_flex().id(`grs-${section}`).flex_1().min_h(0)
    .child(h_flex().h(34).flex_none().px(9).gap(8).items_center().border_b(1).border_color(t.border)
      .child(h_flex().id(`grs-filter-${section}`).h(24).flex_1().min_w(0).px(6).gap(5).items_center()
        .rounded(5).bg(t.input).border_1().border_color(t.border)
        .child(svg(icon("search")).size(11).flex_none().text_color(t.dim))
        .child(Input.new(refs.fields[section]).id(`grs-filter-input-${section}`).flex_1().min_w(0).h(20)
          .text_size(11).text_color(t.foreground)))
      .when(refs.loading && Boolean(list), (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child("Reading\u2026"))))
    .when(Boolean(refs.error), (e) => e.child(div().id(`grs-error-${section}`).flex_none().px(10).py(4)
      .text_size(10.5).text_color(t.ansi1).child(refs.error)))
    .when(!list && !refs.error, (e) => e.child(div().flex_none().px(10).py(6).text_size(10.5).text_color(t.dim)
      .child(`Reading ${label}\u2026`)))
    .when(Boolean(empty) && !rows.length, (e) => e.child(emptyState(section === "branches" ? "Branches" : "Remotes", empty, t,
      { glyph: section === "branches" ? "branch" : "cloud" })))
    .when(rows.length > 0, (e) => e.child(div().flex_1().min_h(0).relative()
      .on_mouse_down("left", (ev) => refs.pressed(ev))
      .child(v_virtual_list(id, rows.length, REF_ROW, (i) => rows[i]?.key ?? String(i),
        ({ start, end }) => rows.slice(start, end).map((item) => row(item, item.key === selectedKey, t, narrow, mono)))
        .track_scroll(refs.scroll[section])
        .on_item_click((key, cx) => refs.click(section, key, list, cx))
        .absolute().inset_0().size_full())
      .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0())))
    .when(Boolean(bar), (e) => e.child(v_flex().id(`grs-actions-${section}`).flex_none().gap(5).px(10).py(7)
      .border_t(1).border_color(t.border).bg(t.surface)
      .child(div().w_full().truncate().text_size(10).text_color(t.dim).child(selected.row.name))
      .child(h_flex().flex_wrap().gap(5).children(actionsFor(app.branches, selected, list, t, {
        prefix: "grs",
        live: () => app.view === section && refs.list === list && refs.item(section) === selected,
        checkout: (cx) => refs.checkout(section, cx),
      })))));
}
