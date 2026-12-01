// Small, deterministic snapshots from the controller's normal view states.
const root = "/fixture/main";
const head = "a".repeat(40), parent = "b".repeat(40);
const path = "src/example.js";
const file = { path, status: "M", add: 1, del: 1 };
const staged = { ...file, group: "staged", key: "staged:" + path, side: "staged", code: "M" };
const unstaged = { ...staged, group: "unstaged", key: "unstaged:" + path, side: "unstaged" };
const time = 1_700_000_000;
const worktrees = [
  { name: "main", path: root, branch: "main", head, locked: null, prunable: null },
  { name: "topic", path: "/fixture/topic", branch: "topic", head, locked: null, prunable: null },
];
const commits = [
  { hash: head, short: head.slice(0, 8), parents: [parent], author: "Example Author", email: "author@example.test",
    time, subject: "Update example", head: true, refs: worktrees.map((wt) => ({ ...wt, kind: "worktree", name: wt.branch })) },
  { hash: parent, short: parent.slice(0, 8), parents: [], author: "Example Author", email: "author@example.test",
    time: time - 60, subject: "Add example", refs: [{ kind: "tag", name: "v1" }] },
];
const details = { ...commits[0], sha: head, message: "Update example\n\nA longer description.", files: [file],
  stats: { files: 1, add: 1, del: 1 } };
const text = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-const value = 1;\n+const value = 2;\n`;
const withDiff = ({ parseDiffRows }) => ({ ...file, kind: "text", text, rows: parseDiffRows(text), width: 280 });
const operation = { name: "rebase", step: 2, total: 3, startHead: parent, target: head };
const changes = (app) => { app.view = "changes"; };
const history = (app) => {
  Object.assign(app.history, { snapshot: { head, branch: "main", root, commonDir: app.repo.commonDir }, commits, width: 2,
    rows: [{ lane: 0, segments: [[0, 0, 0, 1, 0, false]] }, { lane: 0, segments: [] }], loaded: true, hasMore: true });
};
const drawer = (app) => { history(app); Object.assign(app.history, { selected: head, details }); app.pane = "detail"; };
const local = { name: "main", ref: "refs/heads/main", head: true, sha: head, worktree: root, upstream: "refs/remotes/origin/main" };
const tracking = { name: "origin/topic", ref: "refs/remotes/origin/topic", sha: parent, branch: "topic", remote: "origin" };
const origin = { name: "origin", url: "https://example.test/project.git" };
const tag = { name: "v1", sha: parent, annotated: true };
const branches = (app) => {
  const panel = app.branches;
  panel.open = true;
  panel.list = { head, branch: "main", locals: [local], remoteBranches: [tracking], tags: [tag], remotes: [origin] };
  panel.filter();
  panel.selected = panel.rows.find((item) => item.row === local);
};
const conflictFile = { path, key: "conflict:" + path, conflict: true, stages: [{ stage: 2 }, { stage: 3 }],
  fileMode: "100644", group: "conflict", code: "UU" };
const conflicted = (app) => {
  changes(app);
  Object.assign(app.changes, { operation, conflictCount: 1, conflicts: [conflictFile], canCommit: false });
  app.changes.groups.conflicts = [conflictFile];
};
const manual = (app, preview, resolved = false) => {
  if (resolved) changes(app);
  else conflicted(app);
  const item = resolved ? { ...conflictFile, resolved, undo: true } : conflictFile;
  app.conflict.manual = { key: app.conflict.key(), paths: [path], selected: path, list: [item],
    files: new Map([[path, item]]), fileHeights: [24], preview };
};
const target = { remote: "origin", ref: local.ref };
const entry = { oid: parent, index: 0, selector: "stash@{0}", time, message: "Save example" };
const overlay = (check, id, setup, options = {}) => ({ check, expect: [id], setup, ...options });
const view = (expect, setup, options = {}) => ({ expect, setup, ...options });

export function seed(app, narrow) {
  Object.assign(app, { width: narrow ? 375 : 1200, height: 780, narrow, wide: !narrow, noDate: narrow, noCommit: narrow,
    validated: true, repo: { root, gitDir: root + "/.git", commonDir: root + "/.git", branch: "main", head },
    worktrees });
  Object.assign(app.changes, { loaded: true, head, branch: "main", canCommit: true, stagedCount: 1, unstagedCount: 1, fileCount: 1,
    upstream: "origin/main", upstreamKnown: true, ahead: 1, review: { staged: "example" }, entries: [staged, unstaged],
    groups: { staged: [staged], unstaged: [unstaged], conflicts: [] } });
}

const openChangeDiff = (app, helpers) => {
  changes(app);
  app.pane = "detail";
  Object.assign(app.changes, { diff: { ...withDiff(helpers), key: unstaged.key, group: "unstaged" }, diffKey: unstaged.key, primary: unstaged.key });
};

export const cases = {
  "History graph and worktree chips": view(["runtime-rows-gc-history-", "topic"], history),
  "Narrow History graph": view(["runtime-rows-gc-history-"], history, { narrow: true }),
  "Held History graph and drawer": view(["runtime-rows-gc-history-", "gch-detail-worktrees"], (app) => {
    drawer(app); app.holdHistory(); app.switchingTo = "/fixture/next";
  }),
  "History drawer": view(["gch-detail-header", "runtime-rows-gc-commit-files-"], drawer),
  "History detail diff with find closed": view(["runtime-rows-gc-commit-diff-"], (app, _cx, h) => {
    drawer(app); app.history.diff = withDiff(h);
  }),
  "History comparison": view(["runtime-rows-gc-compare-files-"], (app) => {
    drawer(app);
    Object.assign(app.history, { pair: { from: parent, to: head }, compare: { from: parent, to: head, files: [file], stats: details.stats } });
  }),
  "Narrow History drawer": view(["gch-detail-back"], drawer, { narrow: true }),
  "History row menu": view(["gch-menu-items"], (app) => {
    history(app);
    app.rowMenu = { anchor: { top: 70, left: 110 }, root, head, hash: parent, branch: "main", sources: [local], worktrees };
  }),
  "History search rows and mode menu": view(["runtime-rows-gc-search-", "gch-mode-message"], (app) => {
    history(app); Object.assign(app.search, { active: true, text: "example", results: commits, modeOpen: true, hasMore: true });
  }, { narrow: true }),
  "History search branch menu": view(["gch-branch-main"], (app) => {
    history(app); app.history.snapshot.refs = [{ kind: "branch", name: "main", sha: head }];
    Object.assign(app.search, { active: true, branchesOpen: true, results: commits });
  }),
  "Worktree menu": overlay("worktreeMenu", "gc-open-folder", (app) => { history(app); app.worktreesOpen = true; }),
  "Changes list": view(["runtime-rows-gc-files-"], changes, { narrow: true }),
  "Changes diff with find closed": view(["runtime-rows-gc-change-diff-"], (app, _cx, h) => openChangeDiff(app, h)),
  "Changes diff with a clipped selection mark": view(["gcc-diff-actions"], (app, _cx, h) => {
    openChangeDiff(app, h);
    app.diffSelect = { start: 1, end: 2 };
    app.diffViewport = { width: 500, height: 1 };
  }),
  "Narrow side-by-side whitespace diff with find open": view(["gcc-diffopt-find-input", "runtime-rows-gc-change-diff-", "-w"], (app, _cx, h) => {
    openChangeDiff(app, h); app.diffOptions.side = app.diffOptions.whitespace = true;
    app.changes.diff.whitespace = true; app.diffFind = { query: "value", at: 0 };
  }, { narrow: true }),
  "Changes operation and bisect bars": view(["gcc-operation-skip", "gcc-bisect-reset"], (app) => {
    conflicted(app); app.changes.bisect = true;
  }),
  "Recent messages menu": overlay("renderCommitMenu", "gcc-recent-0", (app) => {
    changes(app); app.commitMenu = { recent: true, messages: [{ subject: "Update example", body: details.message }] };
  }),
  "Conflict files without a preview": view(["runtime-rows-gc-conflict-files"], (app) => manual(app, null)),
  "Conflict blocks": view(["runtime-rows-gc-conflict-preview", "gc-conflict-block-0-ba"], (app) => {
    const block = { a: ["const value = 1;"], b: ["const value = 2;"] };
    const rows = ["a", "b", "ab", "ba"].map((choice) => ({ block, index: 0, choice }));
    rows.push({ side: "a" }, { text: block.a[0] }, { side: "b" }, { text: block.b[0] });
    manual(app, { path, text: "conflict text", rows, heights: rows.map((row) => row.block ? 24 : 20) });
  }),
  "Conflict staged review": view(["Review staged result", "runtime-rows-gc-conflict-preview"], (app, _cx, h) => {
    const rows = withDiff(h).rows;
    manual(app, { rows, heights: rows.map(() => 20) }, true);
  }, { narrow: true }),
  "Stash list, files and diff": view(["runtime-rows-gc-stashes-", "runtime-rows-gc-stash-files-", "runtime-rows-gc-stash-diff-"], (app, _cx, h) => {
    app.view = "stashes";
    Object.assign(app.stashes, { loaded: true, list: [entry], selected: entry.oid, files: [file], diff: withDiff(h) });
  }),
  "Reflog refs and rows": view(["runtime-rows-gc-reflog-refs-", "gc-reflog-row-0"], (app) => {
    app.view = "reflog";
    const first = { hash: head, message: "commit: Update example", time: "2026-11-30T10:00:00" };
    Object.assign(app.reflog.state, { entries: [first], selection: first, branches: [local.ref], choosing: true, more: true });
  }),
  "File history list and diff": view(["runtime-rows-gc-file-history-", "runtime-rows-gc-change-diff-"], (app, _cx, h) => {
    changes(app);
    app.fileHistory = { path, display: path, commits, selected: head, details, diff: withDiff(h) };
  }),
  "File history details without a diff": view(["runtime-rows-gc-file-history-", "A longer description."], (app) => {
    changes(app);
    app.fileHistory = { path, display: path, commits, selected: head, details, diff: null };
  }),
  "Branches popup and action rows": view(["gbr-backdrop", "gbr-actions", "runtime-rows-gbr-list"], branches,
    { check: ["branchBackdrop", "renderBranches"] }),
  "Narrow remote menu": view(["gc-remote-menu", "gc-fetch"], (app) => { app.remoteOpen = true; }, { narrow: true }),
  "Remote progress": view(["gc-remote-progress"], (app) => {
    app.remoteBusy = { action: "fetch", label: "Fetching", started: Date.now(), gen: app.gen, repo: app.repo };
  }),
  "Changes overlay popup": overlay("renderMenu", "gcm-stage", (app, cx) => {
    app.menuMode = true; app.menuFocus = cx.focus_handle(); app.menuIndex = 0;
    app.menuProps = { owner: "fixture", title: path, items: [{ id: "stage", label: "Stage", group: "write" },
      { id: "discard", label: "Discard", group: "write", danger: true, disabled: true }] };
  }),
  "Discard lines dialog": overlay("discardDialog", "gcc-discard-ask", (app) => { app.discardAsk = { path, lines: [1] }; }),
  "History action dialog": overlay("rowAskDialog", "gch-ask-input", (app, _cx, { InputState }) => {
    app.rowInput = InputState.new({}); app.rowAsk = { ...commits[0], kind: "branch", switchTo: true };
  }),
  "Discard files dialog": overlay("discardRowsDialog", "gc-discard-rows-ask", (app) => {
    app.discardRowsAsk = { tracked: [path], untracked: ["scratch.txt"] };
  }),
  "Stash files dialog": overlay("stashAskDialog", "gc-stash-message", (app) => { app.stashAsk = { paths: [path], untracked: [path] }; }),
  "Drop stash dialog": overlay("dropAskDialog", "gc-drop-ask", (app) => { app.dropAsk = entry; }),
  "Restore file dialog": overlay("restoreAskDialog", "gc-restore-ask", (app) => {
    app.restoreAsk = { ...file, short: commits[0].short, dirty: true, state: {} };
  }),
  "Create worktree dialog": overlay("worktreeAskDialog", "gc-worktree-input", (app, _cx, { InputState }) => {
    app.worktreeInput = InputState.new({}); app.worktreeAsk = commits[0];
  }),
  "Replace recent message dialog": overlay("renderRecentAsk", "gcc-recent-ask", (app) => {
    changes(app); app.recentCommitAsk = { message: details.message };
  }),
  "Force-push dialog and outgoing rows": overlay("remoteDialog", "runtime-rows-gc-force-commits", (app) => {
    app.remoteAsk = { code: "confirm-force", target, expected: parent, commits };
  }),
  "Continue operation dialog": overlay("operationDialog", "gc-operation-ask", (app) => {
    app.operationAsk = { action: "continue", review: { operation }, warnings: { markers: [path], binary: ["photo.jpg"] } };
  }),
  "Branches confirmation": overlay("renderBranchAsk", "gbr-ask-message", (app) => {
    app.branches.ask = { kind: "new-tag", title: "New tag", tagMode: "annotated", state: { head } };
  }),
  "Undo dialog": overlay("undoDialog", "gc-undo-ask", (app) => {
    app.reflog.ask = { record: { kind: "branch", action: "delete branch", ref: tracking.ref, oid: parent } };
  }),
  "Conflict action confirmation": overlay("conflictConfirmation", "gc-conflict-confirm", (app) => {
    app.conflict.ask = { action: "undo", file: conflictFile };
  }),
  "Conflict prompt and agent picker": overlay("conflictPrompt", "gc-conflict-agent-0", (app) => {
    conflicted(app);
    const agent = { name: "Example Agent" };
    app.conflict.prompt = { operation, count: 1, choice: "agent", agentMenu: true };
    app.agentJob.catalog = { selected: agent, options: [agent] };
  }),
  "Agent confirmation": overlay("agentConfirmation", "gc-agent-confirmation", (app) => {
    app.agentJob.ask = { action: "replace" };
  }),
};

for (const [mode, label] of Object.entries({ commit: "Commit 1 file", amend: "Amend commit", all: "Commit all" })) {
  cases[`Commit menu in ${mode} mode`] = overlay("renderCommitMenu", "gcc-commit-menu", (app) => {
    changes(app); app.commitMenu = {}; app.commitMode = mode; app.commitAll = app.commitAllPlan();
    app.skipCommitHooks = mode === "amend";
  }, { expect: ["gcc-commit-menu", label] });
}

const stashSetup = cases["Stash list, files and diff"].setup;
cases["Narrow stash list"] = view(["runtime-rows-gc-stashes-"], stashSetup, { narrow: true });
cases["Narrow stash diff"] = view(["gcs-back", "runtime-rows-gc-stash-diff-"], (app, cx, h) => {
  stashSetup(app, cx, h); app.pane = "detail";
}, { narrow: true });
cases["Narrow file history diff"] = view(["gcfh-detail-back", "runtime-rows-gc-change-diff-"], (app, cx, h) => {
  cases["File history list and diff"].setup(app, cx, h); app.pane = "detail";
}, { narrow: true });

const agentCase = (state, outcome, extra = {}) => (app, _cx, { setShared }) => {
  changes(app);
  const job = { state, outcome, head, operation: null, started: Date.now(), address: "fixture",
    agent: { name: "Example Agent" }, conflictPaths: [path], ...extra };
  if (outcome === "ready") {
    Object.assign(app.changes, { operation, canCommit: false });
    job.operation = operation;
  }
  if (outcome === "launch-error") conflicted(app);
  setShared("gitstave.jobs", { [app.conflict.key()]: job });
};

for (const [name, state, outcome, extra, detail] of [
  ["starting", "starting", null, { started: 0 }, "Waiting for the agent"],
  ["working", "working", null, {}, "is resolving conflicts"],
  ["blocked", "blocked", null, {}, "Needs you"],
  ["interrupting", "working", null, { stop: "interrupting" }, "Interrupting the agent"],
  ["waiting to stop", "working", null, { stop: "requested" }, "Waiting for the agent to stop"],
  ["stopped", "working", null, { stop: "stopped" }, "Agent stopped"],
  ["remaining", "failed", "remaining", { remaining: 1 }, "Stopped with 1 file left"],
  ["read error", "failed", "read-error", {}, "Could not check the agent"],
  ["send error", "failed", "send-error", {}, "Could not send the next task"],
]) cases[`Agent card ${name}`] = view(["gc-agent-card", detail], agentCase(state, outcome, extra));

for (const [outcome, extra] of Object.entries({
  different: { resultBranch: "topic" }, continued: { commits: [head] }, markers: { markers: [path] },
  ready: {}, committed: { commits: [head] }, resolved: {}, aborted: {}, ended: {},
  unmatched: { error: "Agent terminal could not be matched.", candidates: ["fixture"] },
  "launch-error": { error: "Agent could not start." },
})) cases[`Agent result ${outcome}`] = view(["gc-agent-result"], agentCase("done", outcome, extra));

cases["Agent result continued without new commits"] = view(["Review the current step"], agentCase("done", "continued"));
