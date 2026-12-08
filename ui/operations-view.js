import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { actionButton, dialogCard } from "./chrome.js";
import { icon } from "./icons.js";

const titles = {
  merge: "Merge", rebase: "Rebase", "cherry-pick": "Cherry-pick",
  revert: "Revert", am: "Git am", sequencer: "Cherry-pick or revert",
};

export function canSkipOperation(operation) {
  return ["rebase", "cherry-pick", "revert", "am"].includes(operation?.name);
}

function bar(id, text, color, t) {
  return h_flex().id(id).flex_none().px(8).py(4).gap(6).items_center().flex_wrap()
    .bg(t.raised).border_b(1).border_color(t.border)
    .child(svg(icon("merge")).size(12).flex_none().text_color(color))
    .child(div().flex_1().min_w(0).text_size(11).text_color(color).child(text));
}

export function operationBar(app, t) {
  const c = app.changes;
  const op = c.operation;
  const conflict = c.conflictCount;
  const count = `${conflict} conflict${conflict === 1 ? "" : "s"}`;
  const parts = op ? [`${titles[op.name] ?? "Git operation"} in progress`] : [`${conflict} conflicted file${conflict === 1 ? "" : "s"}`];
  if (op?.step && op.total) parts.push(`step ${op.step} of ${op.total}`);
  if (op && conflict) parts.push(count);
  if (op?.edit && !conflict) parts.push(c.stagedCount ? "Stopped for edit. Continue amends this commit." : "Stopped for edit.");
  if (app.operationEmpty) parts.push("Nothing left to commit. Use Skip.");
  if (!op && app.stashConflict) parts.push(`${app.stashConflict.name} was kept on the stash stack.`);
  const disabled = app.writing || !app.validated || c.review?.staged === undefined;
  const button = (action, label, blocked = false) => actionButton(`gcc-operation-${action}`, label,
    (cx) => app.requestOperation(action, cx), t, {
      compact: true, disabled: disabled || blocked,
      primary: action === "continue" && app.agentJob.ready(c),
    });
  return v_flex().flex_none()
    .when(Boolean(op || conflict), (e) => e.child(bar("gcc-operation", parts.join(" \u00B7 "), conflict ? t.ansi1 : t.blocked, t)
      .when(conflict > 0, (b) => b.child(actionButton("gcc-operation-resolve", "Resolve\u2026",
        (cx) => app.conflict.openPrompt(cx), t, { compact: true, disabled })))
      .when(Boolean(op && op.name !== "sequencer"), (b) => b
        .child(button("continue", "Continue", conflict > 0))
        .when(canSkipOperation(op), (row) => row.child(button("skip", "Skip")))
        .child(button("abort", "Abort\u2026")))))
    .when(c.bisect, (e) => e.child(bar("gcc-bisect", "Bisect in progress", t.blocked, t)
      .child(actionButton("gcc-bisect-reset", "Reset", (cx) => app.requestOperation("bisect-reset", cx), t,
        { compact: true, disabled: disabled || Boolean(op || conflict) }))));
}

export function operationDialog(app, t) {
  const ask = app.operationAsk;
  const title = ask.action === "continue" ? "Continue with these files?"
    : ask.action === "skip" ? "Skip this step?"
    : `Abort ${(titles[ask.review.operation.name] ?? "operation").toLowerCase()}?`;
  const note = ask.action === "skip" ? "Skipping discards this step\u2019s changes and conflict resolutions."
    : "Aborting discards the operation\u2019s changes and conflict resolutions and returns to its starting point.";
  const warningList = (label, paths) => v_flex().gap(4)
    .child(div().text_size(11).font_semibold().text_color(t.muted).child(label))
    .child(div().text_size(11).text_color(t.foreground).child(paths.join("\n")));
  return v_flex().id("gc-operation-ask").absolute().inset_0().items_center().justify_center()
    .bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(dialogCard("gc-operation-card", t, { w: 360, cap: 360, height: app.height, width: app.width }, (card) => card
      .child(div().text_size(13).font_semibold().text_color(t.ansi1).child(title))
      .when(!ask.warnings, (e) => e.child(div().text_size(11).text_color(t.foreground).child(note)))
      .when(Boolean(ask.warnings?.markers.length), (e) => e.child(warningList("Leftover conflict markers", ask.warnings.markers)))
      .when(Boolean(ask.warnings?.binary.length), (e) => e.child(warningList("Binary files (not checked)", ask.warnings.binary)))
      .child(h_flex().gap(7).items_center().justify_end()
        .child(actionButton("gc-operation-cancel", "Cancel", (cx) => app.cancelOperation(cx), t, { compact: true }))
        .child(actionButton("gc-operation-confirm", { continue: "Continue", skip: "Skip", abort: "Abort" }[ask.action],
          (cx) => app.confirmOperation(cx), t, { compact: true, primary: true })))));
}
