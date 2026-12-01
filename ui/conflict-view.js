import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list } from "gpui-base";
import { actionButton } from "./chrome.js";
import { diffText } from "./diff-chrome.js";
import { syntaxColors } from "./syntax.js";

const button = (id, label, click, t, opts) => actionButton(`gc-conflict-${id}`, label, click, t, { compact: true, ...opts });
const note = (label, t) => div().text_size(11).text_color(t.muted).child(label);
const header = (label, t) => div().font_semibold().text_color(t.foreground).child(label);
const blockLabels = { a: "Use A", b: "Use B", ab: "Both (A then B)", ba: "Both (B then A)" };

function dialog(id, child, t, app) {
  return v_flex().id(`gc-conflict-${id}`).absolute().inset_0().items_center().justify_center().bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => { app.handle.focus(); cx.stop_propagation(); })
    .child(v_flex().w(400).max_w_full().gap(9).p(14).rounded(8).bg(t.surface).border_1().border_color(t.border).children(child));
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
    .when(Boolean(prompt.agentMenu), (e) => e.child(v_flex().max_h(180).overflow_y_scrollbar().gap(3)
      .children(catalog.options.map((agent, i) => button(`agent-${i}`, label(agent),
        (cx) => job.pick(agent, prompt, cx), t, { active: catalog.selected === agent })))));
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

function codePreview(app, t, mono) {
  const workspace = app.conflict, preview = workspace.manual.preview;
  if (!preview) return null;
  if (preview.unsupported) return note("Use a whole-file action or open the file to edit it.", t);
  const rows = preview.rows, syntax = syntaxColors(t), sides = workspace.sideNames();
  if (!rows.length) return note(preview.note ?? "No staged differences.", t);
  const renderRow = (row) => {
    if (row.block) {
      return h_flex().h(24).items_center().px(5).bg(t.raised)
        .child(button(`block-${row.index}-${row.choice}`, blockLabels[row.choice], null, t, { disabled: app.writing || workspace.outdated() }));
    }
    if (row.side) {
      const title = row.side === "base" ? "Base" : row.side === "a" ? `A · ${sides[0]}` : `B · ${sides[1]}`;
      return div().h(20).px(7).bg(t.raised).text_color(t.muted).child(title);
    }
    return h_flex().h(20).px(7).items_center().overflow_hidden()
      .when(row.kind === "+" || row.kind === "-", (e) => e.bg(row.kind === "+" ? t.diffAdded : t.diffRemoved))
      .child(diffText(row.kind === undefined ? { ...row, kind: " " } : row, row.runs ? { runs: row.runs } : null, t, mono, syntax));
  };
  return v_virtual_list("gc-conflict-preview", rows.length, preview.heights, (i) => String(i),
    ({ start, end }) => rows.slice(start, end).map(renderRow))
    .on_item_click((key, cx) => {
      const row = rows[Number(key)];
      if (!row?.block || workspace.manual?.preview !== preview || workspace.outdated()) return;
      workspace.run("block", cx, { path: preview.path, text: preview.text, block: row.block, choice: row.choice });
    }).track_scroll(workspace.previewScroll).flex_1().min_h(0);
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
            .child(run("tool", "Merge tool", { disabled: blocked || !app.canLaunchTerminal() }))
            .child(run("mark", "Mark resolved", { primary: true })))
          .when(!remaining && !isStaged && !file?.undo, (e) => e.child(note("No staged differences for this file.", t))))
        .when(Boolean(manual.preview), (e) => e.child(codePreview(app, t, mono)))));
}
