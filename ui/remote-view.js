import { div, svg } from "gpui-kit";
import { h_flex, Scrollbar, v_flex, v_virtual_list } from "gpui-base";
import { actionButton } from "./chrome.js";
import { icon } from "./icons.js";

const targetName = ({ remote, ref }) => `${remote}/${ref.slice("refs/heads/".length)}`;
const choiceKey = (repo) => `gitstave.pull.${repo.commonDir ?? repo.gitDir}`;

export function pullPreference(repo, strategy) {
  try {
    if (strategy) localStorage.setItem(choiceKey(repo), strategy);
    else return localStorage.getItem(choiceKey(repo));
  } catch { /* Preferences are optional when storage is unavailable. */ }
}

export function remoteProgress(busy, t) {
  return h_flex().id("gc-remote-progress").gap(5).items_center().text_color(t.accent)
    .child(svg(icon("loader")).size(11).spin(900))
    .child(`${busy.label} · ${Math.max(0, Math.floor((Date.now() - busy.started) / 1000))}s`);
}

export function remoteDialog(app, t) {
  const ask = app.remoteAsk;
  const button = (id, label, action, plan, primary = false) =>
    actionButton(`gc-remote-${id}`, label, (cx) => app.chooseRemote(cx, ask, action, plan), t, { compact: true, primary });
  const note = (text) => div().text_size(11).text_color(t.foreground).child(text);
  const cancel = button("cancel", "Cancel");
  let title, contents;
  if (ask.code === "choose-publish") {
    title = `Publish ${ask.branch}`;
    contents = v_flex().gap(8)
      .children(ask.destinations.map((target, i) =>
        button(`publish-${i}`, `Publish to ${targetName(target)}`, "publish", { remote: target.remote, target }, true)))
      .when(Boolean(ask.other), (e) => e.child(button("upstream", `Push to ${targetName(ask.other)}`, "push-upstream", { target: ask.other })))
      .child(cancel);
  } else if (ask.code === "choose-pull") {
    title = "Pull requires a merge or rebase";
    const preferred = pullPreference(app.repo);
    contents = v_flex().gap(8)
      .child(note(`Both branches contain new commits. Choose how to integrate ${targetName(ask.track)} at ${ask.tip.slice(0, 8)}.`))
      .child(h_flex().gap(6).flex_wrap()
        .child(cancel)
        .child(button("merge", "Merge", "pull", { ...ask, strategy: "merge" }, preferred === "merge"))
        .child(button("rebase", "Rebase", "pull", { ...ask, strategy: "rebase" }, preferred === "rebase")));
  } else if (ask.code === "confirm-force") {
    title = `Force push to ${targetName(ask.target)}?`;
    contents = v_flex().gap(6)
      .child(note(`Remote tip ${ask.expected}. Commits that will leave this branch:`))
      .child(div().relative().h(Math.min(ask.commits.length * 20, 200)).flex_none()
        .child(v_virtual_list("gc-force-commits", ask.commits.length, 20, (i) => ask.commits[i].hash,
          (range) => ask.commits.slice(range.start, range.end).map(({ hash, subject }) =>
            note(`${hash.slice(0, 8)}  ${subject}`).truncate())).size_full())
        .child(Scrollbar.vertical("gc-force-commits").viewport_from_layout().absolute().inset_0()))
      .child(h_flex().gap(6).justify_end().child(cancel)
        .child(button("confirm-force", "Force push", "force-push", ask, true)));
  } else {
    title = `Push to ${targetName(ask.target)}?`;
    contents = h_flex().gap(6).justify_end().child(cancel)
      .child(button("confirm-push", `Push to ${targetName(ask.target)}`, "push-target", ask, true));
  }
  return v_flex().id("gc-remote-ask").absolute().inset_0().items_center().justify_center().bg(`${t.background}e6`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(v_flex().w(408).max_w_full().max_h(400).overflow_y_scrollbar().p(16).gap(10)
      .rounded(8).bg(t.surface).border_1().border_color(t.border)
      .child(div().text_size(13).font_semibold().text_color(t.foreground).child(title))
      .child(contents));
}
