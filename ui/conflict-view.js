import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Popover, Radio, RadioGroup, Scrollbar } from "gpui-base";
import { actionButton, dialogCard } from "./chrome.js";
import { fileIcon, isLight } from "./file-icons.js";
import { icon } from "./icons.js";

const button = (id, label, click, t, opts) => actionButton(`gc-conflict-${id}`, label, click, t, { compact: true, ...opts });
const note = (label, t) => div().text_size(11).text_color(t.muted).child(label);
const header = (label, t) => div().font_semibold().text_color(t.foreground).child(label);

function dialog(id, child, t, app) {
  return v_flex().id(`gc-conflict-${id}`).absolute().inset_0().items_center().justify_center().bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => { app.handle.focus(); cx.stop_propagation(); })
    .child(dialogCard(`gc-conflict-${id}-card`, t, { w: 440, height: app.height, width: app.width, p: 14, gap: 9 }, (card) => card.children(child)));
}

// The agent to hand the conflicts to, on the right of its option. The list
// floats in a host `Popover` above the window, so opening it leaves the
// card's size alone; the popover owns the press, the press outside and Escape.
function agentPicker(app, prompt, t) {
  const job = app.agentJob, catalog = job.catalog;
  if (!catalog || catalog.loading) return note("Checking agents\u2026", t);
  // The error itself is the row's second line.
  if (catalog.error) return button("agents-retry", "Retry", (cx) => job.loadAgents(prompt, cx), t);
  if (!catalog.options.length) return note("None installed", t);
  const icon = (agent) => (agent.tint ? svg(agent.icon) : image(agent.icon)).size(12).flex_none();
  const trigger = h_flex().id("gc-conflict-agents").h(24).px(8).gap(6).items_center().flex_none().max_w(180)
    .rounded(5).border_1().border_color(prompt.agentMenu ? t.accent : t.border).bg(t.input)
    .text_size(11).text_color(t.foreground).cursor_pointer().hover((h) => h.bg(t.hover))
    .when(Boolean(catalog.selected.icon), (e) => e.child(icon(catalog.selected)))
    .child(div().min_w(0).truncate().child(catalog.selected.name))
    .child(div().flex_none().text_size(8).text_color(t.muted).child("\u25be"));
  // As tall as the agents it lists, up to 220: an `overflow_y_scrollbar`
  // area would fill all 220 whatever it holds.
  const list = v_flex().relative().mt(4).w(220).max_h(220).rounded(7).overflow_hidden()
    .border_1().border_color(t.border).bg(t.popover)
    .child(v_flex().id("gc-conflict-agent-list").w_full().max_h(218).overflow_y_scroll().p(4).gap(1)
      .children(catalog.options.map((agent, i) => {
        const picked = catalog.selected === agent;
        return h_flex().id(`gc-conflict-agent-${i}`).h(26).flex_none().px(8).gap(7).items_center().rounded(5)
          .cursor_pointer().text_size(11).bg(picked ? t.selected : t.popover).hover((h) => h.bg(t.hover))
          .on_click((_e, cx) => job.pick(agent, prompt, cx))
          .child(div().w(10).flex_none().text_color(t.accent).child(picked ? "\u2713" : ""))
          .when(Boolean(agent.icon), (e) => e.child(icon(agent)))
          .child(div().min_w(0).flex_1().truncate().text_color(t.foreground).child(agent.name));
      })))
    .child(Scrollbar.vertical("gc-conflict-agent-list").absolute().inset_0());
  return Popover.new("gc-conflict-agent-popover").anchor("top_right")
    .open(Boolean(prompt.agentMenu))
    .on_open_change((open, cx) => { prompt.agentMenu = open; cx.notify(); })
    .trigger(trigger)
    .when(Boolean(prompt.agentMenu), (e) => e.content(list));
}

// One choice of the prompt: a radio dot, its label and a line under it, in a
// row whose border lights up while it is the choice. `extra` sits on the
// right, outside the radio, so a press on it does not pick the row.
function choiceRow(id, { label, detail, checked, disabled, pick, extra }, t) {
  const radio = Radio.new(`gc-conflict-${id}`).checked(checked).disabled(disabled)
    .on_change((value, cx) => { if (value) pick(cx); })
    .flex().flex_row().flex_1().min_w(0).gap(9).items_start().py(9).pl(10)
    .when(!disabled, (e) => e.cursor_pointer())
    .when(disabled, (e) => e.opacity(0.45))
    .child(div().mt(2).w(14).h(14).flex_none().rounded(7).border_1().flex().items_center().justify_center()
      .border_color(checked ? t.accent : t.border).bg(t.input)
      .when(checked, (e) => e.child(div().w(6).h(6).rounded(3).bg(t.accent))))
    .child(v_flex().min_w(0).flex_1().gap(2)
      .child(div().text_size(12).text_color(t.foreground).child(label))
      .child(div().text_size(10.5).text_color(t.muted).child(detail)));
  return h_flex().id(`gc-conflict-${id}-row`).w_full().items_center().gap(8).pr(10).rounded(6).border_1()
    .border_color(checked ? t.accent : t.border).bg(checked ? t.selected : t.surface)
    .when(!disabled && !checked, (e) => e.hover((h) => h.bg(t.hover)))
    .child(radio)
    .when(Boolean(extra), (e) => e.child(extra));
}

export function conflictPrompt(app, t) {
  const workspace = app.conflict, { prompt } = workspace, op = prompt.operation;
  const catalog = app.agentJob.catalog, agentReady = Boolean(catalog?.selected);
  // The agent is the choice from the first frame; it is greyed out only once
  // the check found none.
  const agentMissing = Boolean(catalog && !catalog.loading && !catalog.selected);
  const pick = (choice) => (cx) => {
    prompt.choice = choice;
    prompt.choiceTouched = true;
    cx.notify();
  };
  const name = op?.name === "am" ? "Git am" : op?.name ?? "";
  const files = `${prompt.count} file${prompt.count === 1 ? "" : "s"}`;
  return dialog("prompt", [
    header(op ? `${name.charAt(0).toUpperCase() + name.slice(1)} stopped on conflicts` : "Files need conflict resolution", t),
    note(`${files} ${prompt.count === 1 ? "needs" : "need"} a decision. How do you want to resolve ${prompt.count === 1 ? "it" : "them"}?`, t),
    RadioGroup.new("gc-conflict-choice").axis("vertical").flex().flex_col().gap(6)
      .child(choiceRow("agent", {
        label: "Let an agent resolve them",
        detail: catalog?.error ? `Could not check for agents. ${catalog.error}` : "It works in a terminal; you review what it did.",
        checked: prompt.choice === "agent", disabled: agentMissing, pick: pick("agent"),
        extra: agentPicker(app, prompt, t),
      }, t))
      .child(choiceRow("manual", {
        label: "Resolve them manually",
        detail: "Go through the files: take a side, open them, or use the merge tool.",
        checked: prompt.choice === "manual", disabled: false, pick: pick("manual"),
      }, t)),
    ...(prompt.working ? [note(`${prompt.working} is working in this folder.`, t)] : []),
    h_flex().gap(6).items_center().flex_wrap().pt(2)
      .when(Boolean(op && op.name !== "sequencer"), (e) => e.child(button("abort", `Abort ${name}\u2026`, (cx) => workspace.choose("abort", cx), t)))
      .child(div().flex_1())
      .child(button("later", "Decide later", (cx) => workspace.choose("later", cx), t, { primary: Boolean(prompt.working) }))
      .child(button("start", "Start", (cx) => workspace.choose(prompt.choice, cx), t, {
        primary: !prompt.working, disabled: prompt.choice === "agent" && (!agentReady || app.writing),
      })),
  ], t, app);
}

export function conflictConfirmation(app, t) {
  const workspace = app.conflict, { action, file } = workspace.ask, undo = action === "undo";
  const overwrite = action === "side2" || action === "side3" || action === "delete";
  const title = undo ? `Undo the resolution of ${file.path}?` : overwrite ? `Overwrite changes to ${file.path}?` : "Mark resolved with conflict markers?";
  const description = undo ? `Git will overwrite ${file.path} when it restores the conflict.`
    : overwrite ? "The working copy differs from Git's original conflict."
      : `${file.path} still contains conflict markers.`;
  const confirm = undo ? "Undo" : overwrite ? (action === "delete" ? "Delete file" : "Use selected side") : "Mark resolved";
  return dialog("confirm", [
    header(title, t),
    note(description, t),
    h_flex().gap(6).justify_end()
      .child(button("cancel", "Cancel", (cx) => workspace.confirm(false, cx), t))
      .child(button("confirm-write", confirm, (cx) => workspace.confirm(true, cx), t, { primary: true })),
  ], t, app);
}

// A file's row: its path, a note under it, then buttons at fixed widths, so
// the workspace can tell from a press on the list which one it hit (rows hold
// no handlers). From the right: the scrollbar's gutter, the resolved check,
// Open, then the side and merge buttons, right to left, which a resolved file
// trades for Undo in the same slot. Open stays put on every row.
export const CONFLICT_ROW = 40;
export const ROW_BUTTONS = [
  { id: "head", label: "Use HEAD", width: 76 },
  { id: "incoming", label: "Use incoming", width: 92 },
  { id: "merge", label: "Merge tool", width: 84 },
];
const ROW_PAD_R = 12, CHECK_W = 16, CHECK_GAP = 8, OPEN_W = 54, OPEN_GAP = 14, UNDO_W = 64, BUTTON_GAP = 4;
const GROUP_W = ROW_BUTTONS.reduce((sum, button) => sum + button.width, 0) + BUTTON_GAP * (ROW_BUTTONS.length - 1);

/** The button of a file's row at `x` in a row `width` wide (logical pixels):
 *  a `ROW_BUTTONS` id, "open", "undo" (on a resolved file), or null. */
export function rowButtonAt(x, width, resolved = false) {
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) return null;
  let right = width - ROW_PAD_R - CHECK_W - CHECK_GAP;
  if (x >= right - OPEN_W && x <= right) return "open";
  right -= OPEN_W + OPEN_GAP;
  if (resolved) return x >= right - UNDO_W && x <= right ? "undo" : null;
  for (let i = ROW_BUTTONS.length - 1; i >= 0; i--) {
    const left = right - ROW_BUTTONS[i].width;
    if (x >= left && x <= right) return ROW_BUTTONS[i].id;
    right = left - BUTTON_GAP;
  }
  return null;
}

// What happened to the file on each side, read from the stages Git keeps
// (1 base, 2 HEAD, 3 incoming), when it is more than an edit on both: Use
// HEAD or Use incoming may delete it then.
export function stageNote(file) {
  if (file.submodule) return "Submodule";
  const [base, head, incoming] = [1, 2, 3].map((n) => file.stages.some(({ stage }) => stage === n));
  if (file.resolved || (base && head && incoming)) return null;
  if (base) return head ? "Deleted on incoming" : incoming ? "Deleted on HEAD" : "Deleted on both";
  return head && incoming ? "Added on both" : head ? "Added on HEAD" : incoming ? "Added on incoming" : null;
}

// A row whose write is waiting shows a spinner in place of its check, and
// outlines the button that started the write, drawn at full strength.
function fileRow(app, file, i, blocked, t) {
  const workspace = app.conflict, can = workspace.actions(file);
  const waiting = workspace.busy(file.path), pressed = workspace.pressed(file.path);
  const picture = fileIcon(app.fileIcons, file.path, { light: isLight(t.background) });
  const pill = (id, label, width, enabled) => id === pressed
    ? actionButton(`gc-conflict-${id}-${i}`, label, null, t, { compact: true, active: true })
      .w(width).justify_center().border_color(t.accent)
    : actionButton(`gc-conflict-${id}-${i}`, label, null, t,
      { compact: true, disabled: blocked || !enabled }).w(width).justify_center();
  const gap = (w) => div().w(w).flex_none();
  const note = stageNote(file);
  return h_flex().id(`gc-conflict-row-${i}`).h(CONFLICT_ROW).pl(10).pr(ROW_PAD_R).items_center()
    .border_b(1).border_color(t.border).hover((s) => s.bg(t.hover))
    .child(h_flex().flex_1().min_w(0).gap(7).items_center().overflow_hidden()
      .child(picture ? image(picture).size(13).flex_none() : svg(icon("file")).size(12).flex_none().text_color(t.dim))
      .child(v_flex().min_w(0).flex_1().gap(1)
        .child(div().id(`gc-conflict-path-${i}`).min_w(0).truncate().text_size(12)
          .text_color(file.resolved ? t.muted : t.foreground).child(file.path))
        .when(Boolean(note), (e) => e.child(div().id(`gc-conflict-note-${i}`).min_w(0).truncate()
          .text_size(10).text_color(t.muted).child(note)))))
    .child(gap(8))
    .child(h_flex().w(GROUP_W).flex_none().items_center().justify_end()
      .children(file.resolved
        ? [pill("undo", "Undo\u2026", UNDO_W, can.undo)]
        : ROW_BUTTONS.flatMap((button, n) => [
          ...(n ? [gap(BUTTON_GAP)] : []),
          pill(button.id, button.label, button.width, can[button.id]),
        ])))
    .child(gap(OPEN_GAP))
    .child(pill("open", "Open", OPEN_W, can.open))
    .child(gap(CHECK_GAP))
    .child(waiting
      ? h_flex().id(`gc-conflict-wait-${i}`).w(CHECK_W).flex_none().justify_center()
        .child(svg(icon("loader")).size(12).spin(900).text_color(t.accent))
      : div().id(`gc-conflict-check-${i}`).w(CHECK_W).flex_none().text_size(13).text_color(t.ansi2)
        .child(file.resolved ? "\u2713" : ""));
}

const badge = (label, t) => div().flex_none().px(6).py(1).rounded(4).bg(t.raised).border_1().border_color(t.border)
  .text_size(10).text_color(t.muted).child(label);

export function conflictView(app, t) {
  const workspace = app.conflict, manual = workspace.manual;
  if (!manual) return v_flex().flex_1().child(note("Loading conflict workspace\u2026", t));
  // The header belongs to the files below it, not to a newer read of Changes.
  const shown = manual.changes ?? app.changes;
  const op = shown.operation;
  const remaining = shown.conflictCount;
  // Rows wait only for their own write; the header's actions for all of them.
  const rowsBlocked = app.writing || Boolean(manual.loading && !manual.changes) || workspace.rowsOutdated();
  const blocked = rowsBlocked || workspace.outdated() || workspace.busy();
  const files = manual.list;
  const total = files ? files.length : manual.paths.length;
  const done = files ? files.filter((file) => file.resolved).length : Math.max(0, total - remaining);
  const [head, incoming] = workspace.sideNames();
  const opName = op?.name === "am" ? "Git am" : op?.name;
  return v_flex().id("gc-conflict-workspace").flex_1().min_h(0)
    .child(h_flex().flex_none().px(8).py(5).gap(6).items_center().flex_wrap().bg(t.raised)
      .child(header(remaining ? `Resolving ${opName ?? "conflicts"}` : "All conflicts resolved", t))
      .child(div().flex_1())
      .when(Boolean(remaining), (e) => e.child(button("hand", "Hand to agent", (cx) => workspace.openPrompt(cx), t,
        { disabled: blocked || Boolean(app.agentJob.catalog && !app.agentJob.catalog.error && !app.agentJob.catalog.options.length) })))
      .when(Boolean(op && op.name !== "sequencer"), (e) => e.child(button("workspace-abort", "Abort\u2026", (cx) =>
        app.requestOperation("abort", cx, true), t, { disabled: blocked })))
      .when(!op || op.name === "sequencer", (e) => e.child(button("leave", "Leave", (cx) => workspace.leave(cx), t, { disabled: app.writing || workspace.busy() })))
      .when(Boolean(!remaining && op && op.name !== "sequencer"), (e) => e.child(button("continue", "Continue", (cx) =>
        app.requestOperation("continue", cx, true), t, { primary: true, disabled: blocked })))
      .when(Boolean(!remaining && app.operationEmpty), (e) => e.child(button("skip", "Skip", (cx) =>
        app.requestOperation("skip", cx, true), t, { disabled: blocked }))))
    // Which side is which, so the rows can say HEAD and incoming.
    .child(h_flex().id("gc-conflict-sides").flex_none().px(10).py(6).gap(6).items_center().border_b(1).border_color(t.border)
      .child(badge("HEAD", t))
      .child(div().min_w(0).truncate().text_size(12).text_color(t.foreground).child(head))
      .child(div().w(10).flex_none())
      .child(badge("Incoming", t))
      .child(div().min_w(0).truncate().text_size(12).text_color(t.foreground).child(incoming))
      .child(div().flex_1())
      .child(div().id("gc-conflict-count").flex_none().text_size(12).font_semibold()
        .text_color(total && done === total ? t.ansi2 : t.foreground).child(`${done}/${total} resolved`)))
    .when(Boolean(manual.message || manual.error), (e) =>
      e.child(div().px(10).py(4).text_color(t.ansi1).child(manual.message || manual.error)))
    .child(!files
      ? v_flex().flex_1().p(10).child(note("Reading the conflicted files\u2026", t))
      : !files.length
        ? v_flex().flex_1().p(10).child(note("No conflicted files.", t))
        : v_flex().relative().flex_1().min_h(0)
          .on_mouse_down("left", (e) => { workspace.press = e; app.handle.focus(); })
          .child(v_virtual_list("gc-conflict-files", files.length, CONFLICT_ROW, (i) => files[i].path,
            ({ start, end }) => files.slice(start, end).map((file, i) => fileRow(app, file, start + i, rowsBlocked || workspace.busy(file.path), t)))
            .on_item_click((path, cx) => workspace.rowClick(path, files, cx))
            .flex_1().min_h(0)));
}
