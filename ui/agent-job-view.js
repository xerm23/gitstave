import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { actionButton, dialogCard } from "./chrome.js";
import { icon } from "./icons.js";
import { countPaths, listPaths } from "./shared-paths.js";

const button = (id, label, click, t, opts) => actionButton(`gc-agent-${id}`, label, click, t, { compact: true, ...opts });
const spinner = (size) => svg(icon("loader")).size(size).spin(900).flex_none();
const text = (value, color) => div().text_size(11).text_color(color).child(value);

export function agentIndicator(controller, t) {
  const job = controller.job();
  if (!controller.locked()) return null;
  if (job.state === "blocked" && !job.stop) return text("Needs you", t.blocked);
  if (job.stop || job.state === "failed") return text("Paused", t.blocked);
  return spinner(12);
}

function elapsed(start) {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function agentCard(controller, t) {
  const job = controller.job(), blocked = job.state === "blocked" && !job.stop;
  const waiting = controller.waiting(job);
  const { total, left } = controller.progress(job, controller.app.changes.conflicts);
  const interrupting = job.stop === "interrupting";
  const failed = job.state === "failed", paused = Boolean(job.stop) || failed;
  const title = job.outcome === "remaining" ? `Stopped with ${job.remaining} file${job.remaining === 1 ? "" : "s"} left`
    : job.outcome === "read-error" ? "Could not check the agent's changes"
    : job.outcome === "send-error" ? "Could not send the next task. Open the agent and retry when it is idle."
    : job.outcome === "not-started" ? "The next task may not have been submitted. Open the agent and check its prompt."
    : interrupting ? "Interrupting the agent\u2026"
    : job.stop === "stopped" ? "Agent stopped"
    : job.stop ? "Waiting for the agent to stop"
    : `${job.agent.name} is resolving conflicts`;
  return v_flex().id("gc-agent-card").flex_1().min_h(0).px(10).gap(7).items_center().justify_center()
    .when(!paused && !blocked, (e) => e.child(spinner(24).text_color(t.accent)))
    .child(div().font_semibold().text_color(t.foreground).child(title))
    .when(blocked, (e) => e.child(text("Needs you", t.blocked)))
    .when(waiting, (e) => e.child(text("Waiting for the agent", t.blocked)))
    .child(text(`${total - left} of ${total} files resolved \u00B7 ${elapsed(job.started)}`, t.muted))
    .when(Boolean(job.error), (e) => e.child(text(job.error, t.ansi1)))
    .when(countPaths(job.alsoChanged) > 0, (e) => e.child(text(`Also changed: ${listPaths(job.alsoChanged)}`, t.blocked)))
    .child(h_flex().items_center().justify_center().flex_wrap().gap(6)
      .child(button("open", "Open agent", () => controller.open(), t, { primary: blocked || waiting || ["send-error", "not-started"].includes(job.outcome) }))
      .when(!paused, (e) => e.child(button("stop", "Stop", (cx) => controller.interrupt(false, cx), t, { disabled: !job.address })))
      .when(["remaining", "send-error"].includes(job.outcome) || job.stop === "stopped", (e) =>
        e.child(button("retry", "Ask it to go on", (cx) => controller.retry(cx), t)))
      .when(job.outcome === "read-error", (e) =>
        e.child(button("check", "Check again", (cx) => controller.checkAgain(cx), t)))
      .child(button("take-over", "Take over", (cx) => controller.interrupt(true, cx), t, { disabled: !job.address || interrupting }))
      .when(controller.canReplace(job), (e) => e.child(button("replace", "Start again\u2026", (cx) => controller.request("replace", cx), t)))
      .child(button("unlock", "Unlock anyway\u2026", (cx) => controller.request("unlock", cx), t)));
}

export function agentConfirmation(controller, t, size = {}) {
  const replace = controller.ask.action === "replace";
  return v_flex().id("gc-agent-confirmation").absolute().inset_0().items_center().justify_center().bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(dialogCard("gc-agent-confirmation-card", t,
      { w: 400, p: 14, gap: 9, height: size.height ?? 0, width: size.width ?? 0 }, (card) => card
      .child(div().font_semibold().child(replace ? "Start another agent?" : "Unlock Changes anyway?"))
      .child(text("The original agent may still be writing to this worktree.", t.blocked))
      .child(h_flex().justify_end().gap(6)
        .child(button("cancel", "Cancel", (cx) => { controller.ask = null; cx.notify(); }, t))
        .child(button("confirm", replace ? "Start again" : "Unlock anyway", (cx) => controller.confirm(cx), t, { primary: true })))));
}

export function agentResult(app, t) {
  const controller = app.agentJob, job = controller.job();
  if (!job?.outcome || job.dismissed || (job.outcome === "ready" && !controller.ready(app.changes))) return null;
  const titles = {
    different: "The repository changed during the agent\u2019s turn.",
    continued: job.commits?.length ? "The agent advanced the operation. Review the new commits."
      : "The agent advanced the operation. Review the current step.",
    markers: "Conflict markers remain in resolved files.",
    ready: "Ready to review. Review the staged changes before continuing.",
    committed: "The agent committed changes. Review the new commits.",
    resolved: "Ready to review. There is no Git operation to continue.",
    aborted: "The operation was aborted.",
    ended: "The operation ended before returning to its starting point.",
    unmatched: job.error,
    "launch-error": job.error,
  };
  const title = titles[job.outcome];
  if (!title) return null;
  const current = [job.resultBranch, job.resultOperation].filter(Boolean).join(" \u00B7 ");
  return v_flex().id("gc-agent-result").flex_none().px(8).py(5).gap(4).bg(t.raised).border_b(1).border_color(t.border)
    .child(text(title, ["ready", "resolved"].includes(job.outcome) ? t.foreground : t.blocked))
    .when(job.outcome === "different", (e) => e.child(text(current || "Detached HEAD", t.muted)))
    .when(countPaths(job.markers) > 0, (e) => e.child(text(listPaths(job.markers), t.muted)))
    .when(countPaths(job.alsoChanged) > 0, (e) => e.child(text(`Also changed: ${listPaths(job.alsoChanged)}`, t.blocked)))
    .child(h_flex().gap(6).flex_wrap()
      .children(job.commits?.map((hash) => button(hash, `Review ${hash.slice(0, 7)}`, (cx) => {
        app.setView("history", cx);
        app.selectCommit(hash, cx, { scroll: true });
      }, t)) ?? [])
      .children(job.candidates?.map((address, i) => button(`candidate-${i}`,
        job.candidates.length === 1 ? "Open agent" : `Open agent (${address})`, () => controller.open(address), t)) ?? [])
      .when(job.outcome === "launch-error" && Boolean(job.address), (e) =>
        e.child(button("open", "Open agent", () => controller.open(), t)))
      .when(job.outcome === "launch-error" && Boolean(app.changes.conflictCount), (e) =>
        e.child(button("retry", "Retry", (cx) => controller.retry(cx), t)))
      .when(job.outcome === "markers", (e) => e.child(button("manual", "Review manually", (cx) => controller.reviewManual(cx), t)))
      .child(button("dismiss", "Dismiss", (cx) => controller.dismiss(cx), t)));
}
