// Branch popup and confirmations. The grouped list uses the same virtual
// list as History so opening a repository with many refs stays cheap.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Input, Radio, RadioGroup, Scrollbar } from "gpui-base";
import { asPath } from "../git.js";
import { icon } from "./icons.js";
import { actionButton, chip } from "./chrome.js";
import { checkoutTarget, nameClash } from "./branches.js";

const ROW = 24;
const compact = { compact: true };
const folderName = (path) => asPath(path).split("/").at(-1);
const displayRef = (ref) => ref.replace(/^refs\/(heads|remotes)\//, "");

function groupActionDisabled(panel, kind) {
  return Boolean(panel.job || panel.app.writing || panel.app.worktreeLocked()
    || (kind === "new-tag" && !panel.list?.head)
    || (kind === "new-branch" && !panel.list?.head && panel.app.repo.bare));
}

function branchRow(panel, item, t) {
  if (!item.row) {
    return h_flex().h(ROW).flex_none().px(6).items_center().text_size(10)
      .child(div().flex_1().text_color(t.dim).child(item.label))
      .when(Boolean(item.button), (e) => e.child(actionButton(`gbr-${item.kind}`, item.button, null, t,
        { ...compact, disabled: groupActionDisabled(panel, item.kind) })));
  }
  const { group, row } = item;
  const active = panel.selected === item;
  const glyph = group === "local" ? row.worktree ? "folder" : row.head ? "check" : "branch"
    : group === "tag" ? "tag" : "cloud";
  const right = group === "local" ? [row.worktree && `in ${folderName(row.worktree)}`,
    row.upstream && displayRef(row.upstream), row.track].filter(Boolean).join(" · ")
    : group === "remote" ? row.sha.slice(0, 7)
    : group === "tag" ? row.annotated ? "annotated" : "lightweight" : row.url;
  return h_flex().id(`gbr-row-${group}-${row.name}`).h(ROW).flex_none().px(6).gap(6).items_center().rounded(5)
    .text_size(11).cursor_pointer().when(active, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
    .child(svg(icon(glyph)).size(11).flex_none().text_color(active ? t.accent : t.muted))
    .child(div().min_w(0).flex_1().truncate().text_color(active ? t.accent : t.foreground).child(row.name))
    .when(Boolean(right), (e) => e.child(div().max_w(155).truncate().text_size(9.5).text_color(t.dim).child(right)));
}

export function renderBranches(panel, t) {
  const { app, rows, selected, list } = panel;
  const top = app.narrow ? 68 : 46;
  return v_flex().id("gbranches").absolute().left(6).top(top)
    .w(Math.max(1, Math.min(360, (app.width || 360) - 12)))
    .max_h(Math.max(1, (app.height || 480) - top - 6))
    .p(6).gap(5).rounded(7).border_1().border_color(t.border).bg(t.popover).shadow_md()
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
    .child(h_flex().flex_none().px(6).gap(6).items_center().text_size(10)
      .child(div().flex_1().font_semibold().text_color(t.foreground).child("Branches"))
      .when(Boolean(panel.job), (e) => e.child(div().text_color(t.dim).child("Running…")))
      .when(panel.loading && Boolean(list) && !panel.job, (e) => e.child(div().text_color(t.dim).child("Reading…"))))
    .child(h_flex().id("gbr-search").h(26).flex_none().px(6).gap(5).items_center()
      .rounded(5).bg(t.input).border_1().border_color(t.border)
      .child(svg(icon("search")).size(11).flex_none().text_color(t.dim))
      .child(Input.new(panel.field).id("gbr-search-input").flex_1().min_w(0).h(22)
        .text_size(11).text_color(t.foreground)))
    .when(Boolean(panel.error), (e) => e.child(div().id("gbr-error").px(6).text_size(10.5)
      .text_color(t.ansi1).child(panel.error)))
    .when(panel.loading && !list, (e) => e.child(div().px(6).text_size(10.5).text_color(t.dim).child("Reading branches…")))
    // The list's container records the press first, so a second press on
    // the same row is a double-click: it opens the checkout dialog.
    .when(rows.length > 0, (e) => e.child(div().w_full().flex_none()
      .on_mouse_down("left", (ev) => { panel.press = ev; })
      .child(v_virtual_list("gbr-list", rows.length, ROW, (i) => rows[i].key,
        ({ start, end }) => rows.slice(start, end).map((item) => branchRow(panel, item, t)))
        .on_item_click((key, cx) => {
          if (!panel.open || panel.list !== list) return;
          const item = panel.rows.find((row) => row.key === key);
          if (item?.row) panel.clickRow(item, list, cx);
          else if (item?.button && !groupActionDisabled(panel, item.kind)) panel.openAsk(item.kind, null, panel.list, cx);
        })
        .h(Math.min(260, rows.length * ROW)).min_h(0).w_full())))
    .when(Boolean(selected), (e) => e.child(v_flex().id("gbr-actions").flex_none().gap(4).p(6)
      .rounded(6).bg(t.surface).border_1().border_color(t.border)
      .child(div().w_full().truncate().text_size(10).text_color(t.dim).child(selected.row.name))
      .child(h_flex().flex_wrap().gap(5).children(actionsFor(panel, selected, list, t)))));
}

export function branchBackdrop(panel) {
  const close = (_e, cx) => {
    cx.stop_propagation();
    if (!panel.ask) panel.close(cx);
  };
  return div().id("gbr-backdrop").absolute().inset_0().top(panel.app.narrow ? 68 : 38)
    .on_mouse_down("left", close)
    .on_mouse_down("right", close);
}

// The buttons for one row of `list`: the popup's selected row, or a History
// section's. `options.prefix` keeps the ids apart when both are drawn, and
// `options.live()` tells whether the row is still the one on screen: a
// button of an older frame does nothing once its row has been replaced.
export function actionsFor(panel, item, list, t, options = {}) {
  const { group, row } = item;
  const { app } = panel;
  const prefix = options.prefix ?? "gbr";
  const live = options.live ?? (() => panel.selected?.row === row && panel.list === list);
  const busy = Boolean(panel.job || app.writing);
  const act = (id, label, callback, opts = {}) => actionButton(`${prefix}-${id}`, label,
    (cx) => { if (live()) callback(cx); }, t,
    { ...compact, ...opts, disabled: !opts.navigation
      && (busy || opts.disabled || (!opts.fetch && app.worktreeLocked())) });
  const ask = (id, label, kind, opts) => act(id, label, (cx) => panel.openAsk(kind, row, list, cx), opts);
  const run = (id, label, action, opts) => act(id, label, (cx) => panel.act(action, item, list, cx), opts);
  if (group === "local" || group === "remote") {
    // Checkout opens the checkout dialog: `options.checkout` is the caller's
    // way there, the popup's own is `act`.
    const tracker = group === "remote" ? list?.locals.find((local) => local.upstream === row.ref) : null;
    const checkoutOpts = { primary: true,
      disabled: row.head || app.repo.bare || (group === "remote" && !row.branch)
        || Boolean(item.trackedBy && item.trackedBy === list?.branch) || Boolean(tracker?.head) };
    const checkout = row.worktree
      ? act("open-worktree", "Open that worktree", (cx) => app.selectWorktree(row.worktree, cx), { primary: true, navigation: true })
      : act("checkout", "Checkout", options.checkout ?? ((cx) => panel.act("checkout", item, list, cx)), checkoutOpts);
    const create = ask("new-from-row", "New branch…", "new-branch");
    const rebase = ask("rebase", "Rebase onto it…", "rebase", { disabled: row.head || !list.branch || app.repo.bare });
    if (group === "remote") return [checkout, create, rebase,
      ...(row.remote ? [ask("delete-remote-branch", `Delete on ${row.remote}…`, "delete-remote-branch")] : [])];
    return [checkout, create, rebase, ask("rename", "Rename…", "rename"),
      ask("delete", "Delete…", "delete", { disabled: row.head || Boolean(row.worktree) }),
      run("ff", "Fast-forward", "fast-forward", { disabled: row.head || Boolean(row.worktree)
        || !row.upstream || !/behind/.test(row.track) || /ahead/.test(row.track) }),
      ask("upstream", "Upstream…", "upstream"),
      ...(row.upstream ? [run("unset-upstream", "Unset upstream", "unset-upstream")] : [])];
  }
  if (group === "tag") return [
    ask("push-tag", "Push…", "tag-push", { disabled: !list.remotes.length }),
    ask("delete-tag", "Delete locally…", "tag-delete"),
    ask("delete-remote-tag", "Delete on remote…", "tag-remote-delete", { disabled: !list.remotes.length }),
  ];
  return [
    run("fetch", "Fetch", "fetch", { primary: true, fetch: true }),
    run("prune", "Fetch with prune", "prune", { fetch: true }),
    ask("remote-url", "Edit URL…", "remote-url"),
    ask("remote-rename", "Rename…", "remote-rename"),
    ask("remote-remove", "Remove…", "remote-remove"),
  ];
}

function tagModeRow(panel, mode, label, t) {
  const { ask } = panel;
  return actionButton(`gbr-tag-${mode}`, label, (cx) => {
    ask.tagMode = mode;
    cx.notify();
  }, t, { ...compact, active: ask.tagMode === mode, disabled: ask.busy });
}

/** The branches dialogs: one card whose body and buttons follow `ask.kind`. */
export function renderBranchAsk(panel, t) {
  const { app, ask } = panel;
  if (!ask) return null;
  const remotes = ask.remotes ?? [];
  const input = (state, id, label) => h_flex().gap(8).items_center().text_size(11)
    .child(div().w(52).flex_none().text_color(t.dim).child(label))
    .child(Input.new(state).id(id).flex_1().h(26).text_size(11)
      .text_color(t.foreground).bg(t.input).border_1().border_color(t.border).rounded(5).px(7));
  const pick = (list, picked, onPick, label) => (list.length > 1 ? [
    div().text_size(10).text_color(t.dim).child(label),
    ...list.map((item) => h_flex().id(`gbr-pick-${item.name}`)
      .h(24).px(8).items_center().rounded(5).cursor_pointer()
      .bg(picked === item.name ? t.selected : t.raised)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { if (!ask.busy && !ask.finished) onPick(item.name, cx); })
      .child(chip(item.name, t.ansi4, t, { colored: true, glyph: "cloud" }))),
  ] : []);
  // The bodies and buttons per kind. `ok` is the confirming button; every
  // write runs through the controller, which rechecks what this captured.
  const body = [], ok = { label: "OK", danger: false };
  if (ask.kind === "checkout") {
    checkoutBody(panel, ask, t, body, ok);
  } else if (ask.kind === "checked-out") {
    body.push(div().text_size(11).text_color(t.muted)
      .child(`${ask.name} is checked out in another worktree. Git refuses to check it out here twice.`));
    body.push(div().text_size(10).text_color(t.dim).font_family("mono").child(ask.worktree));
    ok.label = "Open that worktree";
  } else if (ask.kind === "new-branch") {
    body.push(input(panel.input, "gbr-ask-input", "Name"));
    body.push(div().text_size(11).text_color(t.muted).child(`Creates the branch at ${ask.startLabel}.`));
    if (!app.repo.bare) body.push(actionButton("gbr-switch-to", ask.switchTo ? "✓ Switch to it" : "Switch to it",
      (cx) => { ask.switchTo = !ask.switchTo; cx.notify(); }, t,
      { ...compact, active: ask.switchTo, disabled: ask.busy }));
    ok.label = ask.switchTo ? "Create and switch" : "Create branch";
  } else if (ask.kind === "rename") {
    body.push(input(panel.input, "gbr-ask-input", "Rename"));
    body.push(div().text_size(9.5).text_color(t.dim)
      .child("Renames the branch everywhere Git knows it: the ref, and the checkout when it is the one here."));
    ok.label = "Rename branch";
  } else if (ask.kind === "upstream") {
    body.push(input(panel.input, "gbr-ask-input", "Upstream"));
    body.push(div().text_size(9.5).text_color(t.dim)
      .child("Enter a local branch or a remote-tracking branch such as origin/main."));
    ok.label = "Set upstream";
  } else if (ask.kind === "delete") {
    body.push(div().text_size(11).text_color(t.muted)
      .child(ask.force
        ? `${ask.row.name} has unmerged commits. Deleting it can make those commits hard to recover.`
        : `Delete the local branch ${ask.row.name}?`));
    ok.label = ask.force ? "Delete anyway" : "Delete branch";
    ok.danger = true;
  } else if (ask.kind === "rebase") {
    body.push(div().text_size(11).text_color(t.muted)
      .child(`Rebase ${ask.state.branch} onto ${ask.row.name}?`));
    ok.label = "Rebase";
  } else if (ask.kind === "new-tag") {
    body.push(input(panel.input, "gbr-ask-input", "Name"));
    body.push(input(panel.message, "gbr-ask-message", "Message"));
    body.push(h_flex().flex_wrap().gap(5).children([
      tagModeRow(panel, "light", "Lightweight", t),
      tagModeRow(panel, "annotated", "Annotated", t),
      tagModeRow(panel, "signed", "Signed", t),
    ]));
    body.push(div().text_size(9.5).text_color(t.dim).child(`Tags HEAD at ${(ask.state.head ?? "").slice(0, 10)}.`));
    ok.label = "Create tag";
  } else if (ask.kind === "tag-delete") {
    body.push(div().text_size(11).text_color(t.muted)
      .child(`Delete the local tag ${ask.row.name}?`));
    ok.label = "Delete tag";
    ok.danger = true;
  } else if (ask.kind === "tag-push") {
    body.push(...pick(remotes, ask.remote, (name, cx) => { ask.remote = name; cx.notify(); }, "Several remotes are configured — pick one:"));
    body.push(div().text_size(11).text_color(t.muted)
      .child(`Pushes refs/tags/${ask.row.name} to ${ask.remote ?? remotes[0]?.name}.`));
    ok.label = `Push to ${ask.remote ?? remotes[0]?.name ?? "remote"}`;
  } else if (ask.kind === "tag-remote-delete") {
    body.push(...pick(remotes, ask.remote, (name, cx) => { ask.remote = name; cx.notify(); }, "Several remotes are configured — pick one:"));
    body.push(div().text_size(11).text_color(t.muted)
      .child(`Delete the tag ${ask.row.name} on ${ask.remote}?`));
    ok.label = `Delete on ${ask.remote ?? remotes[0]?.name ?? "remote"}`;
    ok.danger = true;
  } else if (ask.kind === "remote-add") {
    body.push(input(panel.input, "gbr-ask-input", "Name"));
    body.push(input(panel.message, "gbr-ask-message", "URL"));
    ok.label = "Add remote";
  } else if (ask.kind === "remote-url") {
    body.push(input(panel.input, "gbr-ask-input", "URL"));
    ok.label = "Save URL";
  } else if (ask.kind === "remote-rename") {
    body.push(input(panel.input, "gbr-ask-input", "Rename"));
    body.push(div().text_size(9.5).text_color(t.dim)
      .child("Renames the remote; its tracking refs move with it (origin/… becomes <new>/…)."));
    ok.label = "Rename remote";
  } else if (ask.kind === "remote-remove") {
    body.push(div().text_size(11).text_color(t.muted)
      .child(`Removes the remote ${ask.row.name} and every tracking ref of it. Local branches stay; their upstreams that pointed there go blank.`));
    body.push(div().text_size(10).text_color(t.dim).font_family("mono").child(ask.row.url));
    ok.label = "Remove remote";
    ok.danger = true;
  } else if (ask.kind === "delete-remote-branch") {
    body.push(div().text_size(11).text_color(t.muted)
      .child(`Delete branch ${ask.row.branch} on ${ask.row.remote}?`));
    ok.label = `Delete on ${ask.row.remote}`;
    ok.danger = true;
  }

  // The card is as tall as what it holds, up to `maxH`, and scrolls past
  // that: a plain scroll area with a bar of its own beside it, because an
  // `overflow_y_scrollbar` area fills its max height whatever it holds,
  // which left an empty band under the buttons.
  const maxH = Math.max(3, Math.min(480, (app.height || 480) - 12));
  return v_flex().id("gbr-ask").absolute().inset_0().items_center().justify_center()
    .bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(v_flex().relative().w(Math.max(1, Math.min(440, (app.width || 440) - 12))).flex_none()
      .max_h(maxH).rounded(8).overflow_hidden().bg(t.surface).border_1().border_color(t.border)
      .child(v_flex().id("gbr-ask-card").w_full().max_h(maxH - 2).overflow_y_scroll().p(16).gap(10)
        .child(div().id("gbr-ask-title").text_size(13).font_semibold().text_color(t.foreground).child(ok.title ?? ask.title))
        .children(body.filter(Boolean))
        .when(Boolean(ask.error), (e) => e.child(div().id("gbr-ask-error").text_size(10.5)
          .text_color(t.ansi1).child(ask.error)))
        .child(h_flex().gap(7).items_center()
          .when(ask.busy, (e) => e.child(div().text_size(10).text_color(t.dim).child("running…")))
          .child(div().flex_1())
          .child(actionButton("gbr-ask-cancel", ask.finished ? "Close" : "Cancel", (cx) => panel.cancel(cx), t,
            { ...compact, disabled: ask.busy }))
          .when(!ask.finished, (e) => e.child(actionButton("gbr-ask-ok", ok.label,
            (cx) => panel.confirm(cx), t, { ...compact, primary: !ok.danger && !ok.strong,
              danger: Boolean(ok.strong), disabled: ask.busy })))))
      .child(Scrollbar.vertical("gbr-ask-card").absolute().inset_0()));
}

const CHOICES = [
  ["keep", "Don't change"],
  ["stash", "Stash and reapply"],
  ["discard", "Discard"],
];

const files = (n, word) => `${n} ${word} ${n === 1 ? "file" : "files"}`;

// "4 changed files (2 staged) and 2 untracked files are", in distinct files
// from the nonzero counts.
export function discardCounts(counts) {
  const parts = [];
  if (counts.changed > 0) parts.push(files(counts.changed, "changed") + (counts.staged > 0 ? ` (${counts.staged} staged)` : ""));
  if (counts.untracked > 0) parts.push(files(counts.untracked, "untracked"));
  if (counts.conflicts > 0) parts.push(files(counts.conflicts, "conflicted"));
  const total = (counts.changed ?? 0) + (counts.untracked ?? 0) + (counts.conflicts ?? 0);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0] ?? "No files";
  return `${list} ${total === 1 ? "is" : "are"}`;
}

// The checkout dialog: a picker for several branch labels and the commit,
// the target and its local name, and the local-changes radio group.
function checkoutBody(panel, ask, t, body, ok) {
  const { local, remote, commit } = checkoutTarget(ask);
  ok.title = commit ? `Checkout ${commit.short} (detached HEAD)` : remote ? `Track ${remote.name}` : `Checkout ${local.name}`;
  if (ask.items.length > 1) {
    body.push(div().text_size(10).text_color(t.dim).child(ask.items.some((item) => item.group === "commit")
      ? "Check out a branch at this commit, or the commit itself:" : "Several branches point at this commit. Pick one:"));
    body.push(v_flex().gap(3).children(ask.items.map((item, i) => {
      const isCommit = item.group === "commit";
      const label = isCommit ? `Commit ${item.row.short} (detached HEAD)` : item.row.name;
      const color = isCommit ? t.muted : item.group === "local" ? t.ansi2 : t.ansi4;
      const glyph = isCommit ? "commit" : item.group === "local" ? "branch" : "cloud";
      return h_flex().id(isCommit ? `gbr-pick-commit-${item.row.short}` : `gbr-pick-${item.row.name}`)
        .h(24).px(8).items_center().rounded(5).cursor_pointer()
        .bg(ask.pick === i ? t.selected : t.raised)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => panel.pickCheckout(i, cx))
        .child(chip(label, color, t, { colored: true, glyph }));
    })));
  }
  if (commit) {
    body.push(div().id("gbr-checkout-commit").text_size(11).text_color(t.muted).child(commit.subject ?? ""));
    body.push(div().text_size(10.5).text_color(t.muted)
      .child(`Checks out this exact commit in detached HEAD mode: HEAD moves off ${ask.state.branch ?? "the current commit"}, which keeps its commits and stays on its ref.`));
  }
  if (local?.worktree) {
    body.push(div().text_size(11).text_color(t.muted)
      .child(`${local.name} is checked out in another worktree. Git refuses to check it out here twice.`));
    body.push(div().text_size(10).text_color(t.dim).font_family("mono").child(local.worktree));
    ok.label = "Open that worktree";
    return;
  }
  if (remote && local) {
    body.push(div().id("gbr-checkout-existing").text_size(11).text_color(t.muted)
      .child(`Switches to ${local.name}, which tracks it.`));
  } else if (remote) {
    body.push(h_flex().gap(8).items_center().text_size(11)
      .child(div().w(52).flex_none().text_color(t.dim).child("Local"))
      .child(Input.new(panel.input).id("gbr-ask-input").flex_1().h(26).text_size(11)
        .text_color(t.foreground).bg(t.input).border_1().border_color(t.border).rounded(5).px(7)));
    const clash = nameClash(ask, panel.input.value().trim());
    if (clash) {
      body.push(div().id("gbr-checkout-clash").text_size(10.5).text_color(t.ansi1)
        .child(`A local branch named ${clash.name} already exists${clash.upstream ? ` and tracks ${clash.upstream.replace(/^refs\/(heads|remotes)\//, "")}` : ""}. Enter another name.`));
    }
  }
  // The counts of the review the write sends, captured with it.
  const counts = ask.counts ?? null;
  const any = Boolean(counts?.any);
  const disabled = !any || Boolean(ask.busy);
  const choice = any ? ask.local : "keep";
  body.push(div().text_size(10).text_color(t.dim)
    .child(any ? "Local changes" : counts ? "Local changes: none" : "Local changes: not read yet, so they are kept"));
  body.push(RadioGroup.new("gbr-local").axis("vertical").flex().flex_col().gap(2)
    .children(CHOICES.map(([id, label]) => {
      const checked = choice === id;
      return Radio.new(`gbr-local-${id}`).checked(checked).disabled(disabled)
        .on_change((value, cx) => { if (value) panel.setLocal(id, cx); })
        .flex().flex_row().h(22).px(4).gap(7).items_center().rounded(5)
        .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
        .when(disabled, (e) => e.opacity(0.45))
        .child(div().w(12).h(12).flex_none().rounded(6).border_1().flex().items_center().justify_center()
          .border_color(checked ? t.accent : t.border).bg(t.input)
          .when(checked, (e) => e.child(div().w(6).h(6).rounded(3).bg(t.accent))))
        .child(div().text_size(11).text_color(checked ? t.foreground : t.muted).child(label));
    })));
  if (choice === "discard") {
    body.push(div().id("gbr-discard-warning").text_size(10.5).text_color(t.ansi1)
      .child(`${discardCounts(counts)} discarded. This cannot be undone.`));
    ok.label = "Discard and checkout";
    ok.strong = true;
  } else ok.label = choice === "stash" ? "Stash and checkout" : "Checkout";
}
