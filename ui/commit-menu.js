import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { actionButton, dialogCard } from "./chrome.js";

const ARROW_WIDTH = 26;
const BUTTON_HEIGHT = 26;
export const COMMIT_FORM_PAD = 8;
export const FOOTER_HEIGHT = 24;
const MENU_BOTTOM = FOOTER_HEIGHT + COMMIT_FORM_PAD + BUTTON_HEIGHT + 4;

const files = (count) => `${count} file${count === 1 ? "" : "s"}`;

export function commitBlock(changes, validated, writing) {
  if (writing) return "A write is in progress.";
  if (!validated) return "Validating the worktree before writing\u2026";
  return changes.commitBlock || (changes.canCommit ? null : "Commit is unavailable.");
}

export function amendBlock(changes) {
  return changes.unborn ? "An unborn worktree has no commit to amend." : null;
}

export function amendWarning(changes) {
  return changes.head && changes.upstream && changes.upstreamKnown && changes.ahead === 0
    ? `HEAD is already on ${changes.upstream}. Amending rewrites it.` : null;
}

export function commitButtonState({ changes, mode, all, validated, writing }) {
  const blocked = commitBlock(changes, validated, writing);
  if (mode === "amend") return { mode, label: "Amend commit", blocked: blocked || amendBlock(changes) };
  if (mode === "all") {
    return { mode, label: `Commit all ${files(all.count)}`, blocked: blocked || (all.count ? null : "No changes to commit.") };
  }
  if (mode === "branch") return { mode, label: "Commit to new branch", blocked: blocked || (!changes.stagedCount ? "Stage files to commit." : null) };
  if (mode === "fixup") return { mode, label: "Fixup commit", blocked: blocked || (!changes.stagedCount ? "Stage files to commit." : null) };
  return { mode: "commit", label: `Commit ${files(changes.stagedCount)}`, blocked: blocked || (changes.stagedCount ? null : "Stage files to commit.") };
}

function signOffKey(repo, platform) {
  const dir = repo?.commonDir || repo?.gitDir;
  if (!dir) return null;
  const path = dir.replace(/\\/g, "/").replace(/^\/\/\?\//, "").replace(/\/+$/, "");
  return "gitstave.signOff." + (platform === "windows" ? path.toLowerCase() : path);
}

export function commitSignOff(repo, platform) {
  try {
    const key = signOffKey(repo, platform);
    return Boolean(key && globalThis.localStorage?.getItem(key) === "1");
  } catch { return false; }
}

export function rememberCommitSignOff(repo, platform, enabled) {
  try {
    const key = signOffKey(repo, platform);
    if (key && enabled) globalThis.localStorage?.setItem(key, "1");
    if (key && !enabled) globalThis.localStorage?.removeItem(key);
  } catch {}
}

function removeChip(id, label, t, click) {
  return h_flex().id(id).flex_none().h(20).px(5).rounded(5).items_center()
    .bg(t.selected).text_color(t.accent).text_size(10).cursor_pointer().hover((e) => e.bg(t.hover))
    .on_click((_e, cx) => click(cx)).child(`${label} \u00D7`);
}

export function commitControls(app, t, button) {
  return h_flex().id("gcc-commit-controls").min_w(0).flex_wrap().justify_end().items_center().gap(4)
    .when(button.mode === "amend", (e) => e.child(removeChip("gcc-chip-amend", "Amend", t, (cx) => app.setCommitMode("commit", cx))))
    .when(button.mode === "all", (e) => e.child(removeChip("gcc-chip-all", "Commit all", t, (cx) => app.setCommitMode("commit", cx))))
    .when(button.mode === "branch", (e) => e.child(removeChip("gcc-chip-branch", app.commitBranch, t, (cx) => app.setCommitMode("commit", cx))))
    .when(button.mode === "fixup", (e) => e.child(removeChip("gcc-chip-fixup", "Fixup", t, (cx) => app.setCommitMode("commit", cx))))
    .when(Boolean(app.commitPushArmed), (e) => e.child(removeChip("gcc-chip-push", app.commitPushArmed.publish ? "Publish" : "Push", t, (cx) => app.armCommitPush(null, cx))))
    .when(app.skipCommitHooks, (e) => e.child(removeChip("gcc-chip-skip-hooks", "Skip hooks", t, (cx) => app.setSkipCommitHooks(false, cx))))
    .child(h_flex().flex_none().gap(1).items_center()
      .child(actionButton("gcc-commit", button.label, (cx, event) => app.clickCommit(button, event, cx), t,
        { primary: true, disabled: Boolean(button.blocked), reconcileClick: true })
        .w(180).justify_center().on_hover((over, cx) => app.commitPointerChanged(over, cx))
        .on_mouse_move((event, cx) => app.commitPointerMoved(event, cx)))
      .child(div().id("gcc-commit-arrow").w(ARROW_WIDTH).h(BUTTON_HEIGHT).flex_none().rounded(6)
        .flex().items_center().justify_center().bg(t.solid).text_color(t.solid_foreground)
        .cursor_pointer().hover((e) => e.opacity(0.85)).on_click((_e, cx) => app.toggleCommitMenu(cx)).child("\u2303")));
}

function item(id, label, t, click, { detail = null, blocked = null, checked = false } = {}) {
  return v_flex().id(id).flex_none().px(8).py(5).gap(2).rounded(4)
    .when(Boolean(blocked), (e) => e.opacity(0.55))
    .when(!blocked, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => click(cx)))
    .child(div().truncate().text_size(11.5).child(checked ? `\u2713 ${label}` : label))
    .when(Boolean(blocked || detail), (e) => e.child(div().text_size(10).text_color(t.dim).child(blocked || detail)));
}

export function renderCommitMenu(app, t) {
  const menu = app.commitMenu;
  const c = app.changes;
  const blocked = commitBlock(c, app.validated, app.writing);
  const shell = v_flex().id("gcc-commit-menu").absolute().right(COMMIT_FORM_PAD).bottom(MENU_BOTTOM)
    .w(Math.min(274, Math.max(1, (app.width || 290) - COMMIT_FORM_PAD * 2)))
    .max_h(Math.max(1, (app.height || 480) - MENU_BOTTOM - 8)).overflow_y_scroll()
    .p(4).rounded(6).bg(t.popover).border_1().border_color(t.border).shadow_md()
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
  if (menu.newBranch) {
    shell.child(item("gcc-recent-back", "\u2039 Commit options", t, (cx) => app.showCommitOptions(cx)))
      .child(app.commitBranchInput(t))
      .child(item("gcc-commit-branch-pick", "Use this branch", t, (cx) => app.chooseCommitBranch(cx)));
  } else if (menu.publish) {
    shell.child(item("gcc-recent-back", "\u2039 Commit options", t, (cx) => app.showCommitOptions(cx)))
      .children(menu.publish.map((remote, i) => item(`gcc-publish-${i}`, remote, t, (cx) => app.armCommitPush({ publish: remote }, cx))));
  } else if (menu.agent) {
    shell.child(item("gcc-recent-back", "\u2039 Commit options", t, (cx) => app.showCommitOptions(cx)));
    if (menu.agents?.length) shell.children(menu.agents.map((agent, i) => item(`gcc-message-agent-${i}`, agent.name, t,
      (cx) => app.messageAgent.start(agent, cx))));
    else shell.child(div().px(8).py(5).child(menu.error || (menu.agents ? "No installed agents." : "Reading installed agents\u2026")));
  } else if (menu.recent) {
    shell.child(item("gcc-recent-back", "\u2039 Commit options", t, (cx) => app.showCommitOptions(cx)));
    if (menu.messages?.length) {
      shell.children(menu.messages.map((message, i) => item(`gcc-recent-${i}`, message.subject || message.body?.split("\n")[0] || message.oid?.slice(0, 8) || "(empty message)", t,
        (cx) => menu.fixup ? app.chooseFixup(menu, message, cx) : app.chooseRecentMessage(menu, message, cx))));
    } else {
      shell.child(div().px(8).py(5).text_size(10).text_color(t.dim)
        .child(menu.error || (menu.messages ? "No recent messages." : "Reading recent messages\u2026")));
    }
  } else {
    const all = app.commitAllPlan();
    const remote = app.commitPushInfo?.data;
    const publish = remote?.branch === c.branch && !remote.upstream && !c.upstream ? remote.remotes : [];
    const push = app.commitButton(true, {});
    const staged = blocked || (!c.stagedCount ? "Stage files to commit." : null);
    shell.child(item("gcc-commit-amend", "Amend last commit", t, (cx) => app.setCommitMode("amend", cx),
      { blocked: blocked || amendBlock(c), detail: amendWarning(c), checked: app.commitMode === "amend" }))
      .child(item("gcc-commit-all", `Commit all changes (${all.count})`, t, (cx) => app.setCommitMode("all", cx, all),
        { blocked: blocked || (!all.count ? "No changes to commit." : null),
          detail: all.untracked ? `Includes ${all.untracked} untracked ${all.untracked === 1 ? "file" : "files"}.` : null,
          checked: app.commitMode === "all" }))
      .child(item("gcc-commit-push", "Commit & push", t, (cx) => app.armCommitPush({}, cx),
        { blocked: push.blocked, detail: push.hint, checked: Boolean(app.commitPushArmed && !app.commitPushArmed.publish && !app.commitPushArmed.force) }))
      .when(Boolean(publish.length), (e) => e.child(item("gcc-commit-publish", "Commit & publish\u2026", t,
        (cx) => app.openCommitPublish(publish, cx), { blocked: app.commitButton(true, { publish: publish[0] }).blocked })))
      .when(app.commitMode === "amend" && Boolean(amendWarning(c)) && !app.commitButton(true, { force: true }).blocked,
        (e) => e.child(item("gcc-commit-force", "Amend & review force push", t, (cx) => app.armCommitPush({ force: true }, cx))))
      .child(item("gcc-commit-branch", "Commit to a new branch\u2026", t, (cx) => app.openCommitBranch(cx), { blocked: staged }))
      .child(item("gcc-commit-fixup", "Fixup into a commit\u2026", t, (cx) => app.openRecentMessages(cx, true),
        { blocked: staged || (!c.head ? "There are no commits yet." : null) }))
      .child(div().h(1).flex_none().bg(t.border))
      .child(item("gcc-commit-skip-hooks", "Skip hooks, this commit", t, (cx) => app.setSkipCommitHooks(!app.skipCommitHooks, cx),
        { blocked, checked: app.skipCommitHooks }))
      .child(item("gcc-commit-signoff", "Sign off", t, (cx) => app.toggleCommitSignOff(cx),
        { blocked: !app.validated ? "Validating the worktree before writing\u2026" : null, checked: app.commitSignOff() }))
      .child(div().h(1).flex_none().bg(t.border))
      .child(item("gcc-commit-recent", "Recent messages \u203A", t, (cx) => app.openRecentMessages(cx),
        { blocked: !c.head ? "There are no commits yet." : null }))
      .child(item("gcc-commit-message-agent", "Write message with agent\u2026", t, (cx) => app.messageAgent.choose(cx),
        { blocked: staged || (app.hasCommitDraft() ? "Clear the draft to use an agent." : null)
          || (app.messageAgent.job ? "An agent is writing a message." : null) }));
  }
  return div().absolute().inset_0()
    .child(div().absolute().inset_0().on_mouse_down("left", (_e, cx) => {
      cx.stop_propagation();
      app.dismissCommitMenu(cx);
    }))
    .child(shell);
}

export function renderRecentAsk(app, t) {
  const ask = app.recentCommitAsk;
  return v_flex().id("gcc-recent-ask").absolute().inset_0().bg(`${t.background}e6`).items_center().justify_center()
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(dialogCard("gcc-recent-ask-card", t, { w: 360, height: app.height, width: app.width }, (card) => card
      .child(div().text_size(14).text_color(t.foreground).child("Replace the current commit message?"))
      .child(h_flex().justify_end().gap(6)
        .child(actionButton("gcc-recent-cancel", "Cancel", (cx) => app.finishRecentMessage(ask, false, cx), t))
        .child(actionButton("gcc-recent-replace", "Replace", (cx) => app.finishRecentMessage(ask, true, cx), t, { primary: true })))));
}
