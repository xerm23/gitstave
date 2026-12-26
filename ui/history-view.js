// The History view: a virtualized commit table with graph lanes, ref chips,
// and a drawer for the selected commit's metadata, files, and diff. Narrow
// layouts show the table and drawer one at a time. A search field in the
// toolbar swaps the graph for a flat, paged result list.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list, Input, Popup } from "gpui-base";
import { samePath } from "../git.js";
import { icon } from "./icons.js";
import { graphCell, laneColor, rowGraphWidth } from "./lanes.js";
import { actionButton, iconButton, emptyState, chip, metricText, segmentTabs, separator } from "./chrome.js";
import { decorateDiffRows, wordBand, sidePairs } from "./diff-rows.js";
import { DIFF_ROW, diffText, diffToggles, findStrip, sideRow } from "./diff-chrome.js";
import { syntaxColors } from "./syntax.js";
import { imagePane } from "./image-view.js";

const ROW = 26;
export { ROW };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n) => String(n).padStart(2, "0");
// The split drawer's own layout numbers, shared with the controller's drag
// clamps: the divider's height, the drawer's minimum, and how many commit
// rows the graph may never fall below.
export const DETAIL_DIVIDER_H = 6, DETAIL_MIN_H = 150, GRAPH_MIN_ROWS = 3;
// The gap between the toolbar's rule and the first commit row.
const GRAPH_PAD_TOP = 4;

function stamp(seconds) {
  if (!seconds) return "";
  const d = new Date(seconds * 1000);
  return `${pad2(d.getDate())} ${MONTHS[d.getMonth()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// A short relative time ("5m", "3d", "Mar 4"), shared with the Branches and
// Remotes sections.
export function ago(seconds) {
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

function worktreeUnavailable(ref) {
  return ref.locked !== null || ref.prunable !== null;
}

// A row's refs in the order its chips take them. Kept per refs array: one
// commit can carry thousands, and every redraw asks for the first few.
const orderedRefs = new WeakMap();
function refOrder(refs, root) {
  const kept = orderedRefs.get(refs);
  if (kept?.root === root) return kept.list;
  let list = refs;
  if (refs.some((ref) => ref.kind === "worktree")) {
    // The main checkout's branch keeps its branch chip; only linked
    // checkouts, and a detached main checkout, draw as worktree labels.
    const worktrees = refs.filter((ref) => ref.kind === "worktree" && !(ref.main && ref.branch != null));
    const branches = new Set(worktrees.map((ref) => ref.branch));
    const ordinary = refs.filter((ref) => ref.kind !== "worktree" && !(ref.kind === "branch" && branches.has(ref.name)));
    const current = worktrees.find((ref) => samePath(ref.path, root));
    list = [...ordinary.filter((ref) => ref.head), ...(current ? [current] : []),
      ...worktrees.filter((ref) => ref !== current), ...ordinary.filter((ref) => !ref.head)];
  }
  orderedRefs.set(refs, { root, list });
  return list;
}

const NO_REFS = [];
function refsCell(refs = NO_REFS, root, t, lane, max = 4, maxWidth = null) {
  refs = refOrder(refs, root);
  const list = refs.slice(0, max);
  return h_flex().flex_none().gap(3).items_center().overflow_hidden()
    .children(list.map((ref) => {
      const worktree = ref.kind === "worktree";
      // The check marks the active branch: the head branch, or the displayed
      // root's worktree label that replaces it. A detached HEAD has none.
      const current = worktree ? ref.branch != null && samePath(ref.path, root) : ref.kind === "branch" && ref.head === true;
      return chip(ref.name, refColor(ref.kind, t, lane), t,
        { active: worktree ? samePath(ref.path, root) : ref.head, colored: worktree || ref.kind === "branch" || ref.kind === "remote",
          glyph: worktree ? "folder" : ref.kind === "tag" ? "tag" : ref.kind === "remote" ? "cloud" : "branch", suffix: current ? "check" : null, maxWidth })
        .when(worktree && worktreeUnavailable(ref), (e) => e.opacity(0.55));
    }))
    .when(refs.length > max, (e) => e.child(div().text_size(9.5).text_color(t.dim).child(`+${refs.length - max}`)));
}

function commitRow(app, commit, row, width, t, mono) {
  const pair = app.history.pair;
  const selected = app.history.selected === commit.hash;
  // A complete comparison paints both ends: the To like a selection, the From
  // as a quieter accent band so the two reads stay distinguishable. Rows of
  // an extended selection (three or more marks, no pair) share the From band.
  const isTo = Boolean(pair?.to) && pair.to === commit.hash;
  const isFrom = Boolean(pair?.from) && pair.from === commit.hash;
  const isMarked = !pair?.to && (app.history.marks?.size ?? 0) > 0 && app.history.marks.has(commit.hash);
  const fg = commit.parents.length > 1 ? t.dim : t.foreground;
  const short = commit.short ?? commit.hash.slice(0, 8);
  return h_flex().id(`hc-${commit.hash}`).w_full().h(ROW).flex_none().pr(8).gap(6).items_center().overflow_hidden()
    .when(commit.head, (e) => e.bg(t.accent + "10"))
    .when(isTo || (!isFrom && !isMarked && selected), (e) => e.bg(t.selected))
    .when(isFrom || isMarked, (e) => e.bg(t.accent + "1f"))
    .hover((s) => s.bg(t.hover))
    .child(graphCell(row, width, ROW, t, { head: commit.head, pixelWidth: rowGraphWidth(row) }))
    // Labels and subject clip together so they never push the fixed columns away.
    .child(h_flex().flex_1().min_w(0).h_full().gap(4).items_center().overflow_hidden()
      // Below NO_COMMIT the hash column is gone; keep the hash as a prefix.
      .when(app.noCommit, (e) => e.child(div().flex_none().font_family(mono).text_size(9.5).text_color(t.dim).child(short)))
      .child(refsCell(commit.refs, app.historyRoot ?? app.repo?.root, t, row?.lane, app.noCommit ? 1 : app.narrow ? 2 : 4, app.noCommit ? 88 : app.narrow ? 118 : null))
      .child(div().flex_1().min_w(0).truncate().text_color(fg).when(commit.head, (e) => e.font_semibold()).child(commit.subject)))
    .when(app.wide, (e) => e.child(div().w(112).flex_none().truncate().text_color(t.muted).text_size(11.5).child(commit.author ?? "")))
    .when(!app.noCommit, (e) => e.child(div().w(64).flex_none().font_family(mono).text_size(10.5).text_color(commit.head ? t.accent : t.dim).child(short)))
    .when(!app.noDate, (e) => e.child(div().w(100).flex_none().text_right().truncate().text_size(10.5).text_color(t.dim).child(stamp(commit.time))));
}

// The History search's controls: the field (`/` focuses it), the mode picker
// and the branch scope picker. The pickers open small panels under the
// toolbar; the content modes only run on Enter, which the panel says.
const SEARCH_MODES = [
  ["message", "Message"],
  ["author", "Author"],
  ["sha", "Commit id"],
  ["path", "Path"],
  ["content:s", "Content - text whose occurrences changed (-S)"],
  ["content:g", "Content - added or removed lines matching (-G)"],
];

const MODE_LABEL = { message: "msg", author: "author", sha: "sha", path: "path", content: "content" };

function scopeToggle(app, t) {
  return segmentTabs([
    { id: "gch-all", label: "All refs", active: app.scope === "all", onClick: (cx) => app.setScope("all", cx) },
    { id: "gch-current", label: "Current branch", active: app.scope === "current", onClick: (cx) => app.setScope("current", cx) },
  ], t, { stopPress: true });
}

// The search field with its mode and scope buttons. The mode button names the
// active mode; the scope button names the branches picked (or HEAD). Each
// opens its panel as a floating popup under the button: the host's `Popup`
// paints it in a layer above the window, so it never lands in the page's flow
// (under the drawer) or clips against the graph. The controller owns the open
// state; the panel closes on a press outside it, on Escape and on a pick.
function searchControls(app, t) {
  const s = app.search;
  const picked = s.branches ?? [];
  const scopeLabel = !picked.length ? "HEAD"
    : picked.length === 1 ? picked[0] : `${picked.length} branches`;
  const modeButton = h_flex().id("gch-search-mode").h(22).px(6).flex_none().items_center().gap(4).rounded(5)
    .bg(s.modeOpen ? t.selected : t.raised).text_size(10).text_color(t.muted).cursor_pointer()
    .hover((h) => h.bg(t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => app.toggleSearchModePanel(cx))
    .child(MODE_LABEL[s.mode] ?? "msg")
    .child(div().text_size(8).child("\u25BE"));
  const branchButton = h_flex().id("gch-search-branches").h(22).px(6).flex_none().items_center().gap(4).rounded(5)
    .max_w(140)
    .bg(s.branchesOpen ? t.selected : t.raised).text_size(10).text_color(t.muted).cursor_pointer()
    .hover((h) => h.bg(t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => app.toggleSearchBranchPanel(cx))
    .child(div().min_w(0).truncate().child(`in ${scopeLabel}`))
    .child(div().text_size(8).child("\u25BE"));
  // The field has a width of its own (content sizing collapsed it to its
  // minimum, cutting off the placeholder) and gives way only on a narrow pane.
  return h_flex().flex_shrink_1().min_w(0).gap(5).items_center()
    .child(h_flex().id("gch-search-box").h(24).w(260).flex_shrink_1().min_w(150).px(6).gap(5).items_center()
      .rounded(5).bg(t.input).border_1().border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(svg(icon("search")).size(11).flex_none().text_color(t.dim))
      .child(Input.new(app.commitSearch).id("gch-search-input").flex_1().min_w(0).h(22).text_size(11)
        .text_color(t.foreground))
      .when(Boolean(s.text), (e) => e.child(div().flex_none().text_size(12).text_color(t.dim).cursor_pointer()
        .hover((h) => h.text_color(t.foreground))
        .on_click((_e, cx) => app.clearSearch(cx))
        .child("\u00D7"))))
    .child(Popup.new("gch-search-mode-popup", modeButton).flex_none().anchor("top_left")
      .when(Boolean(s.modeOpen), (el) => el.content(modePanel(app, t))))
    .child(Popup.new("gch-search-branches-popup", branchButton).flex_none().min_w(0).anchor("top_left")
      .when(Boolean(s.branchesOpen), (el) => el.content(branchPanel(app, t))));
}

// One row of a search panel. A row of a virtual list has no handler of its own.
const PANEL_ROW = 24;
function panelRow(id, text, active, onPick, t) {
  return h_flex().id(id).h(PANEL_ROW).flex_none().px(8).gap(7).items_center().rounded(5).cursor_pointer().text_size(10.5)
    .bg(active ? t.selected : t.raised)
    .hover((h) => h.bg(t.hover))
    .when(Boolean(onPick), (e) => e.on_click((_e, cx) => onPick(cx)))
    .child(div().w(10).flex_none().text_color(active ? t.accent : t.dim).child(active ? "\u2713" : ""))
    .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(text));
}

// The frame of a search panel: a floating surface a few pixels under its
// button, closed by a press outside it. No panel scrolls as a whole: the
// branch list is a virtual list of its own height.
function panelFrame(id, app, t, rows) {
  return v_flex().id(id).mt(4).w(250).p(4).gap(1).rounded(7).border_1().border_color(t.border).bg(t.raised)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
    .on_mouse_down_out((_e, cx) => app.closeSearchPanels(cx))
    .children(rows);
}

// The mode panel, under the mode button.
function modePanel(app, t) {
  const s = app.search;
  return panelFrame("gch-mode-panel", app, t, SEARCH_MODES.map(([key, label]) => panelRow(`gch-mode-${key.replace(":", "-")}`, label,
    s.mode === key.split(":")[0] && (key.includes(":") ? s.pick === key.split(":")[1] : true),
    (cx) => {
      const [mode, pick] = key.split(":");
      app.setSearchMode(mode, cx);
      if (pick) app.setSearchPick(pick, cx);
    }, t))
    .concat([div().px(8).py(4).text_size(9.5).text_color(t.dim)
      .child(s.mode === "content" ? "Content walks every blob: it runs on Enter." : "Runs as you type; Enter runs it at once.")]));
}

// The scope panel, under the scope button. A repository can have thousands
// of branches: a filter over a virtual list, which takes the clicks for its
// rows.
function branchPanel(app, t) {
  const s = app.search;
  const options = app.searchBranchOptions(), picked = new Set(s.branches ?? []);
  const rows = [
    h_flex().id("gch-branch-filter").h(26).flex_none().px(6).gap(5).items_center()
      .rounded(5).bg(t.input).border_1().border_color(t.border)
      .child(svg(icon("search")).size(11).flex_none().text_color(t.dim))
      .child(Input.new(app.searchBranchField).id("gch-branch-filter-input").flex_1().min_w(0).h(22).text_size(11)
        .text_color(t.foreground)),
    options.length
      ? v_virtual_list("gch-branch-list", options.length, PANEL_ROW, (i) => options[i],
        ({ start, end }) => options.slice(start, end).map((name) =>
          panelRow(`gch-branch-${name.replace(/[^a-zA-Z0-9_.:-]/g, "-")}`, name, picked.has(name), null, t)))
        .track_scroll(app.searchBranchScroll)
        .on_item_click((name, cx) => app.toggleSearchBranch(name, cx))
        .h(Math.min(7 * PANEL_ROW, options.length * PANEL_ROW)).flex_none().w_full()
      : div().px(8).py(4).text_size(10.5).text_color(t.dim).child("No branches match."),
  ];
  if (picked.size) {
    rows.push(panelRow("gch-branch-none", "Just HEAD (clear the picked branches)", false, (cx) => {
      s.branches = [];
      app.invalidateSearch(cx, true);
    }, t));
  }
  return panelFrame("gch-branch-panel", app, t, rows.concat([div().px(8).py(4).text_size(9.5).text_color(t.dim).child("Pick one or more branches; unpicked searches run over HEAD.")]));
}

function toolbar(app, t) {
  const h = app.history;
  const s = app.search;
  // The list still answers an older query: the next one is being read, or
  // waits for Enter.
  const waiting = s.queued || s.stale;
  return h_flex().h(32).flex_none().px(8).gap(7).items_center().border_b(1).border_color(t.border)
    .child(scopeToggle(app, t))
    .child(searchControls(app, t))
    .child(div().flex_1())
    .when(waiting, (e) => e.child(div().flex_none().text_size(10).text_color(s.queued ? t.dim : t.accent)
      .child(s.queued ? "searching\u2026" : "Enter to search")))
    .when(s.active && !waiting, (e) => e
      .when(s.timedOut, (e2) => e2.child(div().max_w(260).truncate().text_size(10).text_color(t.ansi1)
        .child("The search reached Gitstave's 30 s limit. Narrow it: fewer branches, or a shorter path.")))
      .when(Boolean(!s.timedOut && !s.error && s.results), (e2) => e2.child(div().text_size(10).text_color(t.dim)
        .child(`${s.results.length}${s.hasMore ? "+" : ""} result${s.results.length === 1 && !s.hasMore ? "" : "s"}`)))
      .when(Boolean(s.error), (e2) => e2.child(div().max_w(240).truncate().text_size(10).text_color(t.ansi1).child(s.error))))
    .when(!s.active && !waiting && Boolean(h.snapshot) && !app.noCommit, (e) => e.child(div().text_size(10).text_color(t.dim)
      .child(`${h.commits.length}${h.hasMore ? "+" : ""} commit${h.commits.length === 1 ? "" : "s"}`)))
    .when(app.loading.history, (e) => e.child(div().text_size(10).text_color(t.dim).child("reading\u2026")))
    .when(Boolean(h.error), (e) => e.child(div().max_w(240).truncate().text_size(10).text_color(t.ansi1).child(h.error)));
}

// The search results: a flat list without lanes. The row shares the graph
// row's columns minus the graph itself, so the two read alike; a right-click
// opens the same row menu the graph's rows open.
function searchRow(app, commit, t, mono) {
  const selected = app.search.selected === commit.hash || app.history.marks?.has(commit.hash);
  const short = commit.short ?? commit.hash.slice(0, 8);
  return h_flex().id(`hs-${commit.hash}`).w_full().h(ROW).flex_none().pl(9).pr(8).gap(6).items_center().overflow_hidden()
    .when(selected, (e) => e.bg(t.selected))
    .when(!selected && commit.head, (e) => e.bg(t.accent + "10"))
    .when(!selected && !commit.head, (e) => e.hover((s) => s.bg(t.hover)))
    .child(div().w(64).flex_none().font_family(mono).text_size(10.5).text_color(commit.head ? t.accent : t.dim).child(short))
    .child(refsCell(commit.refs, app.historyRoot ?? app.repo?.root, t, 0, app.narrow ? 2 : 4, app.narrow ? 118 : null))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(commit.subject))
    .when(app.wide, (e) => e.child(div().w(112).flex_none().truncate().text_color(t.muted).text_size(11.5).child(commit.author ?? "")))
    .when(!app.noDate, (e) => e.child(div().w(100).flex_none().text_right().truncate().text_size(10.5).text_color(t.dim).child(stamp(commit.time))));
}

function searchMoreRow(app, t) {
  return h_flex().id("gch-search-more").w_full().h(ROW).flex_none().px(12).items_center().text_size(11).text_color(t.accent).hover((s) => s.bg(t.hover))
    .child(app.loadingMore ? "Loading more results\u2026" : "Load more results");
}

function searchList(app, t, mono, cx) {
  const s = app.search;
  const results = s.results ?? [];
  const count = results.length + (s.hasMore ? 1 : 0);
  return v_flex().relative().flex_1().min_h(0)
    .on_mouse_down("left", (e) => {
      app.lastMods = e.modifiers;
      app.handle.focus();
    })
    .child(v_virtual_list(app.ids.search, count, ROW, (i) => results[i]?.hash ?? "__more",
      (range) => {
        if (s.hasMore && !s.stale && !app.searchRead && range.end >= count - 2) app.requestMore();
        return Array.from({ length: range.end - range.start }, (_x, k) => range.start + k)
          .map((i) => i < results.length ? searchRow(app, results[i], t, mono) : searchMoreRow(app, t));
      })
      .track_scroll(app.searchScroll)
      .on_item_click((key, cx2) => app.searchRowClicked(key, cx2))
      .on_item_secondary_click((key, event, cx2) => app.openHistoryRowMenu(key, event, cx2))
      .size_full())
    .child(Scrollbar.vertical(app.ids.search).viewport_from_layout().absolute().inset_0());
}

// The results area: how the search failed, that nothing matched, or the list.
// All of it stays while the next query is read. A page that failed keeps the
// rows before it, and the toolbar says what went wrong.
function searchBody(app, t, mono, cx) {
  const s = app.search;
  if (s.error && !(s.results ?? []).length) return emptyState("The search failed", s.error, t, { glyph: "search", error: true });
  if (s.timedOut && !(s.results ?? []).length) {
    return emptyState("The search was too slow",
      "It reached Gitstave's 30 s limit. Narrow it: pick fewer branches, or search a shorter path.",
      t, { glyph: "search", error: true });
  }
  if (!(s.results ?? []).length) {
    const { text, branches } = s.shown ?? s;
    return emptyState("No commits match",
      `Nothing in ${!branches?.length ? "HEAD" : branches.slice(0, 8).join(", ") + (branches.length > 8 ? ", \u2026" : "")} matches \u201C${text.trim()}\u201D.`,
      t, { glyph: "search" });
  }
  return searchList(app, t, mono, cx);
}

function moreRow(app, t) {
  return h_flex().id("gch-more").w_full().h(ROW).flex_none().px(12).items_center().text_size(11).text_color(t.accent).hover((s) => s.bg(t.hover))
    .child(app.loadingMore ? "Loading more commits\u2026" : "Load more commits");
}

function commitList(app, t, mono, cx) {
  const h = app.history, count = h.commits.length + (h.hasMore ? 1 : 0);
  return v_flex().relative().flex_1().min_h(0).pt(GRAPH_PAD_TOP)
    .on_mouse_down("left", (e) => {
      app.lastMods = e.modifiers;
      app.commitPress = e;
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
      .on_item_click((key, cx) => app.commitRowClicked(key, cx, h.commits))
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
// History body's pointer coordinates (or the selected row, for the keyboard),
// so the menu opens at the pointer's row whatever the page state is. The
// keyboard cursor highlights its item the way the Changes popup does.
// A commit can carry thousands of refs, so the items are a virtual list.
function rowMenuView(app, t) {
  const rows = app.rowMenuRows();
  const active = app.rowMenuActiveItem();
  const built = app.rowMenu.built;
  built.heights ??= rows.map((item) => !item ? 8 : item.note ? 21 : 25);
  built.height ??= 10 + built.heights.reduce((sum, height) => sum + height, 0);
  const viewport = app.historyViewport?.height ?? 248;
  const shown = Math.min(built.height, Math.max(1, viewport - 8));
  const top = Math.max(4, Math.min(app.rowMenu.anchor.top, viewport - shown - 4));
  const menuRow = (item) => {
    if (!item) return h_flex().h(8).flex_none().items_center().child(div().h(1).w_full().bg(t.border));
    if (item.note) {
      return h_flex().id(`gch-menu-${item.id}`).flex_none().h(20).px(8).items_center()
        .text_size(9.5).text_color(t.dim).child(item.label);
    }
    return h_flex().id(`gch-menu-${item.id}`).flex_none().h(24).px(8).gap(7).items_center().rounded(5)
      .when(active === item, (e) => e.bg(t.hover))
      .when(!item.disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
      .when(Boolean(item.disabled), (e) => e.opacity(0.45))
      .when(Boolean(item.glyph), (e) => e.child(svg(icon(item.glyph)).size(11).flex_none()
        .text_color(item.danger ? t.ansi1 : t.muted)))
      .child(div().min_w(0).flex_1().truncate()
        .text_color(item.disabled ? t.dim : item.danger ? t.ansi1 : t.foreground)
        .child(item.label))
      .when(Boolean(item.hint), (e) => e.child(div().flex_none().text_size(9).text_color(t.dim).child(item.hint)));
  };
  return v_flex().id("gch-menu").absolute().left(app.rowMenu.anchor.left).top(top)
    .w(Math.min(246, Math.max(1, (app.historyViewport?.width ?? 254) - 8)))
    .h(shown)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
    .on_mouse_down_out((_e, cx) => { app.rowMenu = null; cx.notify(); })
    .child(v_flex().id("gch-menu-items").size_full()
      .p(4).rounded(7).border_1().border_color(t.border).bg(t.raised)
      .text_color(t.foreground).text_size(11)
      .child(v_virtual_list("gch-menu-list", rows.length, built.heights, (i) => rows[i]?.id ?? `line-${i}`,
        ({ start, end }) => rows.slice(start, end).map(menuRow))
        .track_scroll(app.rowMenuScroll)
        .on_item_click((key, cx) => app.rowMenuClicked(key, cx))
        .size_full()));
}

// Keeps the rows' counts clear of the scrollbar over the list; the drawer
// header's totals share it, so the two line up.
const FILE_PAD_R = 20;

function fileRow(app, file, i, t, mono) {
  const parts = String(file.path ?? "").split("/"), name = parts.pop();
  const sc = statusColor(file.status, t);
  return h_flex().id(`gch-file-${i}`).h(24).flex_none().pl(8).pr(FILE_PAD_R).gap(7).items_center().rounded(5).hover((s) => s.bg(t.hover))
    .child(div().w(12).flex_none().text_size(10).font_family(mono).text_color(sc).child(file.status ?? "M"))
    .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().text_size(10.5).child(parts.length ? `${parts.join("/")}/` : ""))
      .child(div().min_w(0).truncate().text_size(11).text_color(t.foreground).child(name)))
    .when(file.binary, (e) => e.child(div().text_size(9.5).text_color(t.dim).child("bin")))
    .when(file.add > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi2).child(`+${file.add}`)))
    .when(file.del > 0, (e) => e.child(div().flex_none().text_size(10).text_color(t.ansi1).child(`\u2212${file.del}`)));
}

// The drawer header's rows, which the message's cap subtracts.
const DETAIL_TITLE_H = 46, DETAIL_META_H = 24, DETAIL_ACTIONS_H = 26;

// A header label that copies itself: the text, then its glyph as a suffix
// that never shrinks, so a long subject truncates before the glyph does.
function copyLabel(id, glyph, text, onClick, t, opts = {}) {
  const { size, color, bold = false, mono = null, fixed = false } = opts;
  return h_flex().id(id).min_w(0).max_w_full().gap(5).px(3).rounded(4).items_center().cursor_pointer()
    .when(fixed, (e) => e.flex_none())
    .hover((s) => s.bg(t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => onClick(cx))
    .child(div().min_w(0).truncate().text_size(size).text_color(color)
      .when(bold, (e) => e.font_semibold())
      .when(Boolean(mono), (e) => e.font_family(mono))
      .child(text))
    .child(svg(icon(glyph)).size(opts.glyph).flex_none().text_color(t.dim));
}

// The header's last row, the drawer's one-click actions: open the commit on
// its remote host, save it as a patch, create a worktree at it. The subject
// and the hash above copy themselves. A row of its own, so a narrow drawer
// never draws them over the subject and the hash. The row menu carries the
// same commands with their words, Copy message included.
function detailActions(app, t, locked) {
  return h_flex().id("gch-detail-actions").h(DETAIL_ACTIONS_H).flex_none().pl(8).pr(8).pb(4).gap(2).items_center().overflow_hidden()
    .child(iconButton("gch-detail-host", "cloud", "host", (cx) => app.openDetailHost(cx), t, { compact: true }))
    .child(iconButton("gch-detail-patch", "save", "patch", (cx) => app.detailPatch(cx), t, { compact: true }))
    .child(iconButton("gch-detail-worktree", "folder", "wt", (cx) => app.detailWorktree(cx), t, { compact: true, disabled: locked }));
}

// The header's last line: the author and date, with the totals on the right.
function detailMeta(app, t) {
  const h = app.history, commit = detailCommit(app), d = h.details;
  const author = commit.author ?? d?.author ?? "", time = commit.time ?? d?.time;
  const stats = d ? d.stats ?? { files: d.files?.length ?? 0, add: 0, del: 0 } : null;
  const count = stats ? stats.files ?? d.files?.length ?? 0 : 0;
  return h_flex().id("gch-detail-meta").h(DETAIL_META_H).flex_none().pl(12).pr(FILE_PAD_R).pb(4).gap(7).items_center().text_size(10.5)
    .child(div().min_w(0).truncate().text_size(11).text_color(t.foreground).child(author))
    .child(div().flex_none().text_color(t.dim).child(time ? `${stamp(time)} \u00B7 ${ago(time)}` : ""))
    .child(div().flex_1())
    .when(Boolean(stats), (e) => e.child(div().flex_none().text_color(t.muted).child(`${count} file${count === 1 ? "" : "s"}`)))
    .when(stats?.add > 0, (e) => e.child(div().flex_none().text_color(t.ansi2).child(`+${stats.add}`)))
    .when(stats?.del > 0, (e) => e.child(div().flex_none().text_color(t.ansi1).child(`\u2212${stats.del}`)))
    .when(Boolean(d?.filesTruncated), (e) => e.child(div().flex_none().text_color(t.dim).child("file list capped")));
}

// Commit bodies are hard-wrapped, usually at 72 columns. Joins those lines back
// into paragraphs so the pane's own width wraps them. A break stays when the
// next word would still have fit on the line (the author meant it), and around
// list items, trailers, quotes, tables, headings, indented and fenced blocks.
export function reflowMessage(text) {
  const out = [];
  let prev = null, list = false, fenced = false;
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trimEnd(), word = line.trim().split(/\s+/)[0];
    const fence = /^\s*(```|~~~)/.test(line);
    const item = /^\s*([-*+\u2022]|\d+[.)])\s/.test(line);
    const block = /^([#>|]|[A-Z]\w*(-\w+)+: )/.test(line) || (/^\s/.test(line) && !list);
    if (!fenced && !fence && line && !item && !block && prev && prev.length + 1 + word.length > 60) {
      out[out.length - 1] += ` ${line.trim()}`;
    } else {
      out.push(line);
      list = item || (list && /^\s+\S/.test(line));
    }
    if (fence) fenced = !fenced;
    prev = fence || fenced || block ? null : line;
  }
  return out;
}

// The rest of a multi-line message, null for a bare subject. It shows whole up
// to half the drawer's space below the header and scrolls beyond that, so the
// files always keep the other half. A plain scroll area, because an
// `overflow_y_scrollbar` area fills its max height whatever it holds.
function detailMessage(app, t) {
  const d = app.history.details;
  const message = String(d.message ?? "").split("\n").slice(1).join("\n").trim();
  // The last pixels are the borders.
  const drawer = app.historyDetailPx();
  const bodyH = Math.max(32, Math.floor((drawer - DETAIL_TITLE_H - DETAIL_META_H - DETAIL_ACTIONS_H - 2) / 2));
  // Keyed by commit, so a new selection starts at the top of its message.
  return message
    ? v_flex().id(`gch-detail-message-${d.sha}`).w_full().flex_none().max_h(bodyH).overflow_y_scroll().px(12).py(6)
      .children(reflowMessage(message).map((text) => div().w_full().flex_none().text_size(11).text_color(t.muted).child(text || " ")))
    : null;
}

// The drawer under its header: the message body when there is one, and the
// file list in all remaining height.
function detailsBody(app, t, mono) {
  const h = app.history, commit = detailCommit(app), d = h.details;
  if (!commit) return emptyState("Select a commit", "Choose a row to see its summary, files, and diff.", t, { glyph: "commit" });
  if (d && d.sha !== h.selected && !h.detailsLoading) return emptyState("Commit not found", "The selected commit is no longer in this page.", t, { glyph: "commit", error: true });
  if (!d) {
    return v_flex().flex_1().min_h(0)
      .child(div().px(12).py(6).text_size(11).text_color(h.detailsError ? t.ansi1 : t.dim).child(h.detailsError ?? "Reading commit\u2026"));
  }
  const files = v_flex().flex_1().min_h(0).relative()
    .when((d.files?.length ?? 0) === 0, (e) => e.child(div().px(10).py(6).text_size(10.5).text_color(t.dim).child("No files changed in this comparison.")))
    .when((d.files?.length ?? 0) > 0, (e) => e.child(v_virtual_list(app.ids.commitFiles, d.files.length, 24, (i) => d.files[i]?.path ?? String(i),
      (range) => d.files.slice(range.start, range.end).map((file, k) => fileRow(app, file, range.start + k, t, mono)))
      .track_scroll(app.commitFilesScroll)
      .on_item_click((key, cx) => app.commitFileClicked(key, cx))
      // A right-click on a file restores it from this commit, after the
      // dialog that says what it overwrites.
      .on_item_secondary_click((key, _event, cx) => app.restoreFileClicked(key, cx))
      .size_full()))
    .when((d.files?.length ?? 0) > 0, (e) => e.child(Scrollbar.vertical(app.ids.commitFiles).viewport_from_layout().absolute().inset_0()));
  const message = detailMessage(app, t);
  return v_flex().flex_1().min_h(0).when(Boolean(message), (e) => e.child(message)).child(files);
}

function diffWidth(rows) {
  let longest = 0;
  for (const row of rows ?? []) longest = Math.max(longest, String(row.text ?? "").length);
  return Math.max(360, Math.min(4000, 92 + Math.ceil(longest * 6.2)));
}

// The row's text as the lexer's coloured runs, one child per run with the
// changed words banded like delta; a row with no runs stays one plain child.
function diffRow(row, deco, t, mono, SYNTAX, band, mark = null) {
  if (row.kind === "@") return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate()
    .bg(mark ? t.selected : t.raised)
    .text_color(t.dim).font_family(mono).text_size(10.5).child(row.text ?? "");
  if (row.kind === "+" || row.kind === "-") return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .bg(mark ? t.selected : row.kind === "+" ? t.diffAdded : t.diffRemoved)
    .child(div().w(34).flex_none().text_right().text_color(row.kind === "+" ? t.diffAddedNumber : t.diffRemovedNumber).text_size(9.5)
      .child(row.number === undefined ? "" : String(row.number)))
    .child(diffText(row, deco, t, mono, SYNTAX, band));
  if (row.kind === "" || row.kind === "!") return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .child(div().w(34).flex_none()).child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10).text_color(t.dim).child(row.text ?? " "));
  return h_flex().w_full().h(DIFF_ROW).flex_none().gap(8)
    .when(Boolean(mark), (e) => e.bg(t.selected))
    .child(div().w(34).flex_none().text_right().text_color(t.diffContextNumber).text_size(9.5).child(row.number === undefined ? "" : String(row.number)))
    .child(diffText(row, deco, t, mono, SYNTAX, band));
}

function diffPane(app, t, mono) {
  const d = app.history.diff;
  if (!d) return null;
  const rows = d.rows ?? [];
  const pairs = app.diffOptions.side && rows.length ? sidePairs(rows) : null;
  const width = diffWidth(rows);
  const deco = decorateDiffRows(rows, d.path);
  const SYNTAX = syntaxColors(t);
  const band = wordBand(t);
  const matches = app.diffFind ? new Set(app.diffFindMatches()) : null;
  // An image file draws its two versions in the rows' place (image-view.js).
  const picture = imagePane(app, t, "history", d, "gch-diff");
  const pane = v_flex().flex_1().min_h(0)
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(iconButton("gch-diff-back", "back", "Files", (_cx) => app.closeCommitDiff(), t, { compact: true }))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.foreground).child(d.path))
      .when(d.add > 0, (e) => e.child(div().text_size(10).text_color(t.ansi2).child(`+${d.add}`)))
      .when(d.del > 0, (e) => e.child(div().text_size(10).text_color(t.ansi1).child(`\u2212${d.del}`)))
      .when(d.whitespace, (e) => e.child(div().h(17).px(5).rounded(4).bg(t.raised).text_size(9).text_color(t.muted).child("-w")))
      .when(Boolean(app.diffSelect), (e) => e.child(iconButton("gch-diff-copy", "copy", "Copy lines", (cx) => app.copyDiffSelection(cx), t, { compact: true })))
      .child(diffToggles(app, t, "gch-diffopt")));
  if (picture) return pane.child(picture);
  return pane
    .when(Boolean(app.diffFind), (e) => e.child(findStrip(app, t, "gch-diffopt")))
    .when(Boolean(d.note), (e) => e.child(div().px(10).py(6).text_size(10.5).bg(t.raised).text_color(d.binary || d.oversized ? t.blocked : t.dim).child(d.note)))
    .when(Boolean(d.loading) && rows.length === 0, (e) => e.child(div().p(12).text_size(11).text_color(t.dim).child("Reading diff\u2026")))
    .child(v_flex().id("gch-diff-selection").relative().flex_1().min_h(0)
      .on_mouse_down("left", (e, cx) => app.diffPressed(e, cx))
      .on_window_mouse_move((e, cx) => app.diffWindowMoved(e, cx))
      .on_window_mouse_up("left", (_e, cx) => app.finishDiffDrag(cx))
      .child(div().id(app.ids.commitDiff + "-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(pairs ? Math.max(width, width * 2 - 180) : width).h_full()
          .child(pairs
            ? v_virtual_list(app.ids.commitDiff, pairs.length, DIFF_ROW, (i) => String(i),
              (range) => pairs.slice(range.start, range.end)
                .map((item) => sideRow(item, deco, t, mono, SYNTAX, band, matches))
                ).track_scroll(app.commitDiffScroll).size_full()
            : v_virtual_list(app.ids.commitDiff, rows.length, DIFF_ROW, (i) => String(i),
              (range) => rows.slice(range.start, range.end).map((row, j) => {
                const i = range.start + j;
                const sel = app.diffSelect;
                const mark = sel && i >= sel.start && i <= sel.end ? "select" : matches?.has(i) ? "find" : null;
                return diffRow(row, deco ? deco[i] : null, t, mono, SYNTAX, band, mark);
              })).track_scroll(app.commitDiffScroll).size_full())))
      .when(rows.length > 0, (e) => e.child(Scrollbar.vertical(app.ids.commitDiff).viewport_from_layout().absolute().inset_0())));
}

// The comparison drawer for a complete pair: both ends of the range, the
// changed-file list, and the way back to a single selection, in the drawer's
// place under the graph.
function renderCompare(app, t, mono, cx) {
  const h = app.history, cmp = h.compare, pair = h.pair ?? {};
  const commitOf = (sha) => h.commits.find((c) => c.hash === sha);
  const shortOf = (sha) => commitOf(sha)?.short ?? (sha ? sha.slice(0, 8) : "");
  const files = cmp?.files ?? [];
  return v_flex().min_h(0).h(app.historyDetailPx()).flex_none().overflow_hidden().border_t(1).border_color(t.border)
    .child(h_flex().h(30).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().text_size(11).font_semibold().text_color(t.muted).child("Compare"))
      .child(chip(`From ${shortOf(pair.from)}`, t.ansi3, t, { colored: true, glyph: "commit" }))
      .child(div().text_size(10).text_color(t.dim).child("\u2192"))
      .child(chip(`To ${shortOf(pair.to)}`, t.accent, t, { colored: true, glyph: "commit" }))
      .child(div().flex_1())
      .child(div().text_size(9.5).text_color(t.dim).child(h.compareLoading ? "reading\u2026" : ""))
      .child(div().id("gch-compare-single").h(20).px(5).rounded(4).text_size(10).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => app.clearPairToSingle(cx)).child("Single"))
      .child(div().id("gch-compare-close").h(20).px(5).rounded(4).text_size(13).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { app.closeDetails(); cx.notify(); }).child("\u00D7")))
    .when(h.compareError, (e) => e.child(div().px(10).py(6).text_size(10.5).text_color(t.ansi1).child(h.compareError)))
    .when(h.compareLoading && !cmp, (e) => e.child(v_flex().flex_1().min_h(0).px(12).py(8).gap(5)
      .child(div().text_size(12).font_semibold().child("Reading comparison\u2026"))
      .child(div().text_size(11).text_color(t.dim)
        .child(`git diff ${shortOf(pair.from)} ${shortOf(pair.to)} - the file list appears as soon as it arrives.`))))
    .when(cmp, (e) => e.child(v_flex().flex_1().min_h(0)
      .child(h_flex().px(12).py(6).gap(7).items_center().text_size(10.5)
        .child(div().text_color(t.muted).child(`${cmp.stats?.files ?? files.length} file${(cmp.stats?.files ?? files.length) === 1 ? "" : "s"}`))
        .when((cmp.stats?.add ?? 0) > 0, (e2) => e2.child(div().text_color(t.ansi2).child(`+${cmp.stats.add}`)))
        .when((cmp.stats?.del ?? 0) > 0, (e2) => e2.child(div().text_color(t.ansi1).child(`\u2212${cmp.stats.del}`)))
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

// The selected commit: its row when the page still holds it, or its details.
const looseCommits = new WeakMap();
function detailCommit(app) {
  const h = app.history, d = h.details, refs = h.snapshot?.refs;
  const listed = app.commitOf(h.selected);
  if (listed || !d) return listed ?? null;
  // A drawer outside the page: kept, since it walks every ref.
  let kept = looseCommits.get(d);
  if (!kept || kept.refs !== refs) {
    kept = { refs, commit: { hash: d.sha, short: d.short, subject: d.subject, author: d.author, time: d.time,
      refs: [...(d.refs ?? []), ...(h.snapshot?.refs ?? []).filter((ref) => ref.kind === "worktree" && ref.sha === d.sha)] } };
    looseCommits.set(d, kept);
  }
  return kept.commit;
}

const DETAIL_WORKTREES = 100;
function detailWorktrees(worktrees, root, t) {
  return v_flex().id("gch-detail-worktrees").flex_none().max_h(54).overflow_scroll().px(12).py(3)
    .children(worktrees.slice(0, DETAIL_WORKTREES).map((ref) => h_flex().flex_none().gap(6).items_center().text_size(10.5).text_color(t.muted)
      .child(svg(icon("folder")).size(10).flex_none())
      .child(div().flex_none().whitespace_nowrap().child(ref.path))
      .when(samePath(ref.path, root), (e) => e.child(div().flex_none().text_color(t.accent).child("Current")))
      .when(ref.locked !== null, (e) => e.child(div().flex_none().text_color(t.blocked).child(ref.locked ? `Locked \u00B7 ${ref.locked}` : "Locked")))
      .when(ref.prunable !== null, (e) => e.child(div().flex_none().text_color(t.ansi1).child(ref.prunable ? `Missing \u00B7 ${ref.prunable}` : "Missing")))
      .when(!worktreeUnavailable(ref) && !samePath(ref.path, root), (e) => e.child(div().flex_none().child(ref.branch ?? "Detached")))))
    .when(worktrees.length > DETAIL_WORKTREES, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim)
      .child(`+${worktrees.length - DETAIL_WORKTREES} more worktrees`)));
}

export function renderDetail(app, t, mono, cx) {
  const h = app.history, commit = detailCommit(app);
  const locked = app.conflict?.locked();
  const root = app.historyRoot ?? app.repo?.root;
  const refs = commit?.refs ?? [];
  const worktrees = refs.filter((ref) => ref.kind === "worktree");
  // Details of another commit draw as "not found", with nothing in the header.
  const shown = Boolean(commit) && (!h.details || h.details.sha === h.selected || h.detailsLoading);
  // The drawer takes the dragged height; the old fixed calculation is only
  // the first preference (see app.detailHeight). A pane too short for its
  // header clips it rather than painting over the footer.
  return v_flex().min_h(0).h(app.historyDetailPx()).flex_none().overflow_hidden().border_t(1).border_color(t.border)
    .child(v_flex().id("gch-detail-header").flex_none().border_b(1).border_color(t.border)
      .child(h_flex().h(DETAIL_TITLE_H).flex_none().pl(9).pr(8).gap(6).items_center()
        .child(v_flex().id("gch-detail-title").flex_1().min_w(0).gap(2).overflow_hidden()
          .when(!commit, (e) => e.child(div().min_w(0).px(3).truncate().text_size(14).font_semibold().text_color(t.foreground).child("Commit")))
          .when(Boolean(commit), (e) => e.child(copyLabel("gch-detail-copy-subject", "tag", commit.subject ?? "",
            (cx) => app.copyCommitField(cx, "subject"), t, { size: 14, glyph: 12, color: t.foreground, bold: true })))
          .when(Boolean(commit), (e) => e.child(h_flex().min_w(0).gap(8).items_center()
            .child(copyLabel("gch-detail-copy-sha", "commit", commit.hash,
              (cx) => app.copyCommitField(cx, "sha"), t, { size: 10.5, glyph: 10, color: t.accent, mono, fixed: true }))
            .when(refs.length > 0, (e2) => e2.child(h_flex().flex_1().min_w(0).overflow_hidden()
              .child(refsCell(refs, root, t, h.rows[app.historyIndex()]?.lane, 4)))))))
        .child(div().flex_none().text_size(9.5).text_color(t.dim).child(h.detailsLoading ? "reading\u2026" : ""))
        .child(h_flex().id("gch-detail-close").size(36).flex_none().items_center().justify_center().rounded(6).text_size(28).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { app.closeDetails(); cx.notify(); }).child("\u00D7")))
      .when(shown, (e) => e.child(detailMeta(app, t)))
      .when(shown && worktrees.length > 0, (e) => e.child(detailWorktrees(worktrees, root, t)))
      .when(Boolean(commit), (e) => e.child(detailActions(app, t, locked))))
    .when(Boolean(h.details?.files?.length), (e) => e.child(h_flex().px(8).h(24).flex_none().gap(8).items_center()
      .child(iconButton("gch-detail-restore", "rotate-cw", h.restoreFrom ? "Cancel restore" : "Restore a file",
        (cx) => app.toggleRestoreFiles(cx), t, { compact: true, disabled: locked }))
      .when(locked || Boolean(h.restoreFrom), (e) => e.child(div().text_size(10).text_color(t.muted)
        .child(locked ? app.lockReason() : "Choose a file to restore.")))))
    .child(detailsBody(app, t, mono));
}

// The draggable edge between the commit graph and the details drawer: six
// pixels tall with a visible grip, a row-resize cursor, and the same one-press
// gesture as the Changes files divider - the window observer owns the whole
// drag, and the first move without the button ends it. A double-click
// collapses the graph, the drawer taking all of the split, and another one
// brings the graph back at the split it had.
function detailDivider(app, t) {
  return h_flex().id("gch-divider").w_full().h(DETAIL_DIVIDER_H).flex_none().items_center().justify_center()
    .cursor_row_resize().border_t(1).border_color(t.border)
    .hover((s) => s.bg(t.hover))
    .when(app.historyDrag, (e) => e.bg(t.selected))
    .on_mouse_down("left", (e, cx) => {
      if (e.click_count === 2) {
        app.historyDrag = false;
        app.historyCollapsed = !app.historyCollapsed;
      } else if (e.click_count < 2) {
        app.historyDrag = true;
        app.historyDragFrom = null;
      }
      cx.notify();
    })
    .child(div().w(38).h(2).rounded(2).bg(app.historyDrag ? t.accent : t.dim));
}

// The graph's fixed chrome above the split: the scope toolbar and the gap
// above the first commit row. The drag math subtracts exactly this from the
// measured body.
export const HISTORY_CHROME_H = 32 + GRAPH_PAD_TOP;

export function renderHistory(app, t, mono, cx) {
  const h = app.history;
  // A file's preview takes the whole content area - while it loads and after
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
  // The drawer sits under the graph at every width and height (see
  // app.historyDetailPx): History has no one-pane layout.
  const drawer = () => h.pair?.to ? renderCompare(app, t, mono, cx) : renderDetail(app, t, mono, cx);
  // Search results replace the graph: flat rows, no columns, the drawer still
  // follows the picked result. The pickers stay reachable from the toolbar.
  if (app.search.active) {
    area.child(toolbar(app, t)).child(searchBody(app, t, mono, cx));
    if (h.selected) area.child(detailDivider(app, t)).child(drawer());
    return area
      .when(Boolean(app.rowMenu), (el) => el.child(rowMenuView(app, t)));
  }
  if (!h.commits.length) {
    if (h.error) return emptyState("Can't read history", h.error, t, { glyph: "graph", error: true });
    if (app.loading.history || app.resolving) return emptyState("Reading history\u2026", "The commit table appears as soon as the first page arrives.", t, { glyph: "graph" });
    if (h.snapshot?.empty) return emptyState("No commits yet", "This repository has an unborn branch. The first commit will appear here.", t, { glyph: "commit" });
    return emptyState("Nothing to show", "This scope has no commits.", t, { glyph: "commit" });
  }
  area.child(toolbar(app, t)).child(commitList(app, t, mono, cx));
  if (h.selected) area.child(detailDivider(app, t)).child(drawer());
  return area
    .when(Boolean(app.rowMenu), (el) => el.child(rowMenuView(app, t)));
}
