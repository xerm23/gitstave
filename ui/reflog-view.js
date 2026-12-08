// The Reflog section of History and the confirmation for the last recoverable action.
import { div } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list } from "gpui-base";
import { actionButton, dialogCard, emptyState } from "./chrome.js";

const refLabel = (ref) => ref === "HEAD" ? ref : ref.slice("refs/heads/".length);
const timeLabel = (time) => time ? time.replace("T", " ").slice(0, 19) : "";
const short = (hash) => hash.slice(0, 8);

export function undoButton(app, t) {
  return actionButton("gc-undo", "Undo\u2026", (cx) => app.reflog.openUndo(cx), t, {
    compact: true, disabled: !app.readable() || app.writing || app.worktreeLocked(),
  });
}

export function undoDialog(app, t) {
  const { reflog } = app;
  const { ask } = reflog;
  const note = ask.record.kind === "stash"
    ? "Restores the dropped stash at the top of the stack."
    : ask.record.kind === "branch"
      ? `Restores ${refLabel(ask.record.ref)} at ${short(ask.record.oid)}. Upstream configuration is not restored.`
      : "Restores the previous commit ref and keeps the current index and working files. Uncommitted changes previously lost to a hard reset cannot be recovered.";
  return v_flex().id("gc-undo-ask").absolute().inset_0().items_center().justify_center().bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(dialogCard("gc-undo-card", t, { w: 360, height: app.height, width: app.width, gap: 9 }, (card) => card
      .child(div().text_size(13).font_semibold().child(`Undo ${ask.record.action}?`))
      .child(div().text_size(11).text_color(t.muted).child(note))
      .when(Boolean(ask.unverified), (e) => e.child(div().id("gc-undo-unverified").text_size(11).text_color(t.ansi3).child(ask.unverified)))
      .when(Boolean(ask.error), (e) => e.child(div().id("gc-undo-error").text_color(t.ansi1).child(ask.error)))
      .child(h_flex().justify_end().gap(7)
        .child(actionButton("gc-undo-cancel", "Cancel", (cx) => reflog.cancel(cx), t, { compact: true, disabled: ask.busy }))
        .child(actionButton("gc-undo-confirm", ask.busy ? "Checking\u2026" : ask.unverified ? "Undo anyway" : "Undo", (cx) => reflog.confirm(cx), t,
          { compact: true, primary: true, disabled: ask.busy })))));
}

export function renderReflog(app, t, mono) {
  const { reflog } = app;
  const s = reflog.state;
  const { branches, entries } = s;
  const locked = !s.selection || app.repo.bare || app.writing || app.worktreeLocked();
  const choose = (cx) => { s.choosing = !s.choosing; cx.notify(); };
  const row = (entry, index) => h_flex().id(`gc-reflog-row-${index}`).h(32).px(8).gap(7).items_center()
    .when(s.selection === entry, (e) => e.bg(t.selected))
    .hover((e) => e.bg(t.hover)).cursor_pointer()
    .child(div().flex_none().font_family(mono).text_color(t.accent).child(short(entry.hash)))
    .child(div().flex_1().min_w(0).truncate().child(entry.message || "(no message)"))
    .when(!app.narrow, (e) => e.child(div().flex_none().text_color(t.muted).child(timeLabel(entry.time))));
  return v_flex().id("gc-reflog").flex_1().min_h(0)
    .child(h_flex().px(7).py(5).gap(5).flex_wrap().items_center().border_b(1).border_color(t.border)
      .child(actionButton("gc-reflog-ref", `${refLabel(s.ref)} \u25BE`, choose, t, { compact: true, active: s.choosing }))
      .child(actionButton("gc-reflog-refresh", "Refresh", (cx) => reflog.load(cx), t, { compact: true, disabled: s.loading }))
      .child(div().flex_1())
      .child(actionButton("gc-reflog-branch", "New branch\u2026", (cx) => reflog.action("branch", cx), t, { compact: true, disabled: locked }))
      .child(actionButton("gc-reflog-reset", "Reset to here\u2026", (cx) => reflog.action("reset", cx), t, { compact: true, disabled: locked })))
    .when(s.choosing, (e) => e.child(v_virtual_list(`gc-reflog-refs-${app.ids.history}`,
      branches.length + 1, 24, (i) => i ? branches[i - 1] : "HEAD",
      (range) => Array.from({ length: range.end - range.start }, (_, k) => {
        const i = range.start + k;
        const ref = i ? branches[i - 1] : "HEAD";
        return actionButton(`gc-reflog-ref-${i}`, refLabel(ref), null, t,
          { compact: true, active: ref === s.ref });
      })).on_item_click((ref, cx) => {
        if (s === reflog.state && s.choosing && (ref === "HEAD" || s.branches.includes(ref))) {
          s.choosing = false;
          reflog.load(cx, ref);
        }
      }).h(Math.min(168, (branches.length + 1) * 24)).w_full().bg(t.raised)))
    .when(Boolean(s.selection && app.narrow), (e) => e.child(div().px(8).text_size(10).text_color(t.muted)
      .child(timeLabel(s.selection.time))))
    .when(Boolean(s.error) && entries.length > 0, (e) => e.child(div().id("gc-reflog-error").flex_none().px(8).py(4)
      .text_size(10.5).text_color(t.ansi1).child(s.error)))
    .when(!entries.length, (e) => e.child(emptyState(
      s.error ? "Could not read reflog" : s.loaded ? "No reflog entries" : "Reading reflog\u2026",
      s.error ?? "", t, { glyph: "graph", error: Boolean(s.error) })))
    .when(entries.length > 0, (e) => e.child(v_virtual_list(`gc-reflog-${app.ids.history}-${app.gen}-${s.ref}-${s.offset}`,
      entries.length, 32, (i) => String(i),
      (range) => entries.slice(range.start, range.end).map((entry, i) => row(entry, range.start + i)))
      .on_item_click((key, cx) => {
        const entry = entries[Number(key)];
        if (!entry || s !== reflog.state || s.entries !== entries) return;
        s.selection = entry;
        cx.notify();
      })
      .flex_1().min_h(0).w_full()))
    .when(s.offset > 0 || s.more, (e) => e.child(h_flex().px(7).py(5).gap(5)
      .child(actionButton("gc-reflog-newer", "Newer", (cx) => reflog.load(cx, s.ref, Math.max(0, s.offset - 100)), t,
        { compact: true, disabled: !s.offset || s.loading }))
      .child(actionButton("gc-reflog-older", "Older", (cx) => reflog.load(cx, s.ref, s.offset + 100), t,
        { compact: true, disabled: !s.more || s.loading }))));
}
