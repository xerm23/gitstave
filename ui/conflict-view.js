import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Scrollbar } from "gpui-base";
import { actionButton, dialogCard } from "./chrome.js";
import { diffText } from "./diff-chrome.js";
import { syntaxColors } from "./syntax.js";

const button = (id, label, click, t, opts) => actionButton(`gc-conflict-${id}`, label, click, t, { compact: true, ...opts });
const note = (label, t) => div().text_size(11).text_color(t.muted).child(label);
const header = (label, t) => div().font_semibold().text_color(t.foreground).child(label);

function dialog(id, child, t, app) {
  return v_flex().id(`gc-conflict-${id}`).absolute().inset_0().items_center().justify_center().bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => { app.handle.focus(); cx.stop_propagation(); })
    .child(dialogCard(`gc-conflict-${id}-card`, t, { w: 400, height: app.height, width: app.width, p: 14, gap: 9 }, (card) => card.children(child)));
}

function agentPicker(app, prompt, t) {
  const job = app.agentJob, catalog = job.catalog;
  if (!catalog || catalog.loading) return note("Checking for installed agents…", t);
  if (catalog.error) return h_flex().gap(6).items_center().flex_wrap()
    .child(note(`Could not check for agents. ${catalog.error}`, t))
    .child(button("agents-retry", "Retry", (cx) => job.loadAgents(prompt, cx), t));
  if (!catalog.options.length) return note("No installed agents found.", t);
  const label = (agent, suffix = "") => h_flex().gap(5).items_center()
    .when(Boolean(agent.icon), (e) => e.child((agent.tint ? svg(agent.icon) : image(agent.icon)).size(12).flex_none()))
    .child(agent.name + suffix);
  return v_flex().gap(4)
    .child(button("agents", label(catalog.selected, " ▾"), (cx) => {
      prompt.agentMenu = !prompt.agentMenu;
      cx.notify();
    }, t))
    // As tall as the agents it lists, up to 180: an `overflow_y_scrollbar`
    // area would fill all 180 whatever it holds.
    .when(Boolean(prompt.agentMenu), (e) => e.child(v_flex().relative().flex_none().max_h(180)
      .child(v_flex().id("gc-conflict-agent-list").max_h(180).overflow_y_scroll().gap(3)
        .children(catalog.options.map((agent, i) => button(`agent-${i}`, label(agent),
          (cx) => job.pick(agent, prompt, cx), t, { active: catalog.selected === agent }))))
      .child(Scrollbar.vertical("gc-conflict-agent-list").absolute().inset_0())));
}

export function conflictPrompt(app, t) {
  const workspace = app.conflict, { prompt } = workspace, op = prompt.operation;
  const agentEnabled = Boolean(app.agentJob.catalog?.selected);
  const choose = (choice, label, disabled) => button(choice, label, (cx) => {
    prompt.choice = choice;
    prompt.choiceTouched = true;
    cx.notify();
  }, t, { active: prompt.choice === choice, disabled });
  const name = op?.name === "am" ? "Git am" : op?.name ?? "";
  return dialog("prompt", [
    header(op ? `${name.charAt(0).toUpperCase() + name.slice(1)} stopped on conflicts` : "Files need conflict resolution", t),
    note(`${prompt.count} file${prompt.count === 1 ? " needs" : "s need"} a decision.`, t),
    h_flex().gap(6).items_start().flex_wrap()
      .child(choose("agent", "Let an agent resolve them", !agentEnabled))
      .child(agentPicker(app, prompt, t)),
    choose("manual", "Resolve them manually", false),
    ...(prompt.working ? [note(`${prompt.working} is working in this folder.`, t)] : []),
    h_flex().gap(6).items_center().flex_wrap()
      .when(Boolean(op && op.name !== "sequencer"), (e) => e.child(button("abort", `Abort ${name}…`, (cx) => workspace.choose("abort", cx), t)))
      .child(div().flex_1())
      .child(button("later", "Decide later", (cx) => workspace.choose("later", cx), t, { primary: Boolean(prompt.working) }))
      .child(button("start", "Start", (cx) => workspace.choose(prompt.choice, cx), t, {
        primary: !prompt.working, disabled: prompt.choice === "agent" && (!agentEnabled || app.writing),
      })),
  ], t, app);
}

export function conflictConfirmation(app, t) {
  const workspace = app.conflict, { action, file } = workspace.ask, undo = action === "undo";
  const overwrite = action === "side2" || action === "side3" || action === "delete";
  const title = undo ? "Undo this resolution?" : overwrite ? `Overwrite changes to ${file.path}?` : "Mark resolved with conflict markers?";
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

// One conflict at a time is acted on: the toolbar names it and resolves it,
// a click in the preview picks another. Its sides sit side by side.
function blockToolbar(app, preview, t) {
  const workspace = app.conflict, manual = workspace.manual, count = preview.blocks.length;
  const index = Math.min(manual.block ?? 0, count - 1);
  const off = app.writing || workspace.outdated();
  const use = (choice, label, primary) => button(`block-${choice}`, label,
    (cx) => workspace.useBlock(preview, index, choice, cx), t, { disabled: off, primary });
  return h_flex().id("gc-conflict-blocks").flex_none().px(6).py(4).gap(4).items_center().flex_wrap()
    .border_t(1).border_color(t.border)
    .child(div().id("gc-conflict-block-count").text_size(11).font_semibold().text_color(t.foreground)
      .child(`Conflict ${index + 1} of ${count}`))
    .child(button("block-prev", "\u2039", (cx) => workspace.stepBlock(-1, cx), t, { disabled: count < 2 }))
    .child(button("block-next", "\u203a", (cx) => workspace.stepBlock(1, cx), t, { disabled: count < 2 }))
    .child(div().w(6))
    .child(use("a", "Use A"))
    .child(use("b", "Use B"))
    .child(use("ab", "A then B"))
    .child(use("ba", "B then A"))
    .child(div().flex_1())
    .when(Boolean(preview.hasBase), (e) => e.child(button("base", "Base", (cx) => workspace.toggleBase(cx), t,
      { active: Boolean(preview.showBase) })));
}

function codePreview(app, t, mono) {
  const workspace = app.conflict, preview = workspace.manual.preview;
  if (!preview) return null;
  if (preview.unsupported) return note("Use a whole-file action or open the file to edit it.", t);
  const rows = preview.rows, syntax = syntaxColors(t), sides = workspace.sideNames();
  if (!rows.length) return note(preview.note ?? "No staged differences.", t);
  if (!preview.blocks) {
    // The staged result: a plain diff.
    return v_virtual_list("gc-conflict-preview", rows.length, preview.heights, (i) => String(i),
      ({ start, end }) => rows.slice(start, end).map((row) => line(row, t, mono, syntax)))
      .track_scroll(workspace.previewScroll).flex_1().min_h(0);
  }
  const picked = Math.min(workspace.manual.block ?? 0, preview.blocks.length - 1);
  const showBase = Boolean(preview.showBase && preview.hasBase);
  const cell = (text, kind, first, empty) => h_flex().flex_1().min_w(0).h_full().px(7).items_center().overflow_hidden()
    .when(Boolean(kind), (e) => e.bg(kind))
    .when(!first, (e) => e.border_l(1).border_color(t.border))
    .child(text ? diffText({ text: text.text, kind: " " }, { runs: text.runs }, t, mono, syntax)
      : div().text_size(10).text_color(t.dim).child(empty ? "(nothing)" : " "));
  const title = (label, first) => div().flex_1().min_w(0).px(7).truncate().text_size(10).text_color(t.muted)
    .when(!first, (e) => e.border_l(1).border_color(t.border)).child(label);
  const renderRow = (row) => {
    const selected = (row.head ?? row.pair) === picked;
    if (row.head !== undefined) {
      return h_flex().id(`gc-conflict-head-${row.head}`).h(24).items_center().bg(selected ? t.selected : t.raised)
        .border_t(1).border_color(t.border)
        .child(div().w(3).h_full().flex_none().when(selected, (e) => e.bg(t.accent)))
        .child(title(`${row.head + 1} \u00b7 A \u00b7 ${sides[0]}`, true))
        .when(showBase, (e) => e.child(title("Base", false)))
        .child(title(`B \u00b7 ${sides[1]}`, false));
    }
    const entry = preview.blocks[row.pair], first = row.line === 0;
    return h_flex().h(20).items_center()
      .child(div().w(3).h_full().flex_none().when(selected, (e) => e.bg(t.accent)))
      .child(cell(row.a, row.a ? t.diffRemoved : null, true, first && !entry.a.length))
      .when(showBase, (e) => e.child(cell(row.base, null, false, first && !entry.base?.length)))
      .child(cell(row.b, row.b ? t.diffAdded : null, false, first && !entry.b.length));
  };
  return v_flex().flex_1().min_h(0)
    .child(blockToolbar(app, preview, t))
    .child(v_virtual_list("gc-conflict-preview", rows.length, preview.heights, (i) => String(i),
      ({ start, end }) => rows.slice(start, end).map(renderRow))
      .on_item_click((key, cx) => {
        const row = rows[Number(key)];
        if (!row || workspace.manual?.preview !== preview) return;
        workspace.pickBlock(row.head ?? row.pair, cx);
      }).track_scroll(workspace.previewScroll).flex_1().min_h(0));
}

function line(row, t, mono, syntax) {
  return h_flex().h(20).px(7).items_center().overflow_hidden()
    .when(row.kind === "+" || row.kind === "-", (e) => e.bg(row.kind === "+" ? t.diffAdded : t.diffRemoved))
    .child(diffText(row.kind === undefined ? { ...row, kind: " " } : row, row.runs ? { runs: row.runs } : null, t, mono, syntax));
}

export function conflictView(app, t, mono) {
  const workspace = app.conflict, manual = workspace.manual;
  if (!manual) return v_flex().flex_1().child(note("Loading conflict workspace…", t));
  // The header belongs to the files below it, not to a newer read of Changes.
  const shown = manual.changes ?? app.changes;
  const op = shown.operation;
  const remaining = shown.conflictCount;
  const staged = shown.groups.staged;
  const file = workspace.selectedFile();
  const sides = workspace.sideNames();
  const isStaged = !remaining && staged.some((entry) => entry.path === manual.selected);
  const blocked = app.writing || Boolean(manual.loading && !manual.changes) || workspace.outdated();
  const worktreeReviewed = manual.preview?.path === file?.path && manual.preview && "digest" in manual.preview;
  const overwrites = { disabled: blocked || !worktreeReviewed };
  const total = manual.paths.length, done = Math.max(0, total - remaining);
  const run = (action, label, opts) => button(action, label, (cx) => workspace.run(action, cx), t, {
    disabled: blocked, ...opts,
  });
  const side2 = file?.stages.some(({ stage }) => stage === 2);
  const side3 = file?.stages.some(({ stage }) => stage === 3);
  const files = manual.list ?? [];
  return v_flex().id("gc-conflict-workspace").flex_1().min_h(0)
    .child(h_flex().flex_none().px(8).py(5).gap(6).items_center().flex_wrap().bg(t.raised)
      .child(header(remaining ? `Resolving ${op?.name ?? "conflicts"} · ${done} of ${total} resolved` : "Review staged result", t))
      .child(div().flex_1())
      .when(Boolean(remaining), (e) => e.child(button("hand", "Hand to agent", (cx) => workspace.openPrompt(cx), t,
        { disabled: blocked || Boolean(app.agentJob.catalog && !app.agentJob.catalog.error && !app.agentJob.catalog.options.length) })))
      .when(Boolean(op && op.name !== "sequencer"), (e) => e.child(button("workspace-abort", "Abort…", (cx) =>
        app.requestOperation("abort", cx, true), t, { disabled: blocked })))
      .when(!op || op.name === "sequencer", (e) => e.child(button("leave", "Leave", (cx) => workspace.leave(cx), t, { disabled: app.writing })))
      .when(Boolean(!remaining && op && op.name !== "sequencer"), (e) => e.child(button("continue", "Continue", (cx) =>
        app.requestOperation("continue", cx, true), t, { primary: true, disabled: blocked })))
      .when(Boolean(!remaining && app.operationEmpty), (e) => e.child(button("skip", "Skip", (cx) =>
        app.requestOperation("skip", cx, true), t, { disabled: blocked }))))
    .when(Boolean(manual.message || manual.error), (e) =>
      e.child(div().px(8).text_color(t.ansi1).child(manual.message || manual.error)))
    .child(h_flex().flex_1().min_h(0).overflow_hidden()
      .child(v_flex().w(app.narrow ? 130 : 210).flex_none().min_h(0).border_r(1).border_color(t.border)
        .child(div().px(8).py(4).text_color(t.muted).child(remaining ? "Files" : "Staged files"))
        .when(files.length > 0, (e) => e.child(v_virtual_list("gc-conflict-files", files.length, manual.fileHeights,
          (i) => files[i].path, ({ start, end }) => files.slice(start, end).map((item, i) =>
            h_flex().id(`gc-conflict-file-${start + i}`).h(24).px(6).gap(4).items_center()
              .when(item.path === manual.selected, (row) => row.bg(t.selected))
              .child(div().text_color(item.resolved ? t.ansi2 : t.ansi1).child(item.resolved ? "✓" : "!"))
              .child(div().min_w(0).truncate().child(item.path))
              .when(item.submodule, (row) => row.child(note("Submodule", t)))
              .when(item.undo && !item.submodule, (row) => row.child(note("Undo", t)))))
          .on_item_click((path, cx) => {
            if (workspace.manual === manual && manual.list === files) workspace.select(path, cx);
          }).flex_1().min_h(0))))
      .child(v_flex().flex_1().min_w(0).min_h(0)
        .child(h_flex().flex_none().px(6).py(4).gap(4).items_center().flex_wrap()
          .when(Boolean(manual.selected), (e) => e.child(div().min_w(0).truncate().child(manual.selected)))
          .when(Boolean(file?.submodule), (e) => e.child(note("Resolve this submodule in the terminal.", t)))
          .when(Boolean(file?.resolved && file.undo && !file.submodule), (e) => e.child(run("undo", "Undo…")))
          .when(Boolean(file && !file.resolved && !file.submodule), (e) => e
            .when(Boolean(side2 && side3), (b) => b.child(run("side2", `Use ${sides[0]}`, overwrites))
              .child(run("side3", `Use ${sides[1]}`, overwrites)))
            .when(side2 !== side3, (b) => b.child(run("keep", "Keep file", file.fileMode === "000000" ? overwrites : undefined)))
            .when(!(side2 && side3), (b) => b.child(run("delete", "Delete file", overwrites)))
            .when(Boolean(file.fileMode && file.fileMode !== "000000"), (b) => b.child(run("open", "Open")))
            .when(Boolean(manual.mergeTool), (b) => b.child(run("tool", manual.mergeTool.kind === "code" ? "Merge in VS Code" : "Merge tool",
              { disabled: blocked || !app.canLaunchTerminal() })))
            .child(run("mark", "Mark resolved", { primary: true })))
          .when(!remaining && !isStaged && !file?.undo, (e) => e.child(note("No staged differences for this file.", t))))
        .when(Boolean(manual.preview), (e) => e.child(codePreview(app, t, mono)))));
}
