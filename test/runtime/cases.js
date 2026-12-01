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
const manyRefs = (count = 5000) => Array.from({ length: count }, (_, i) => ({ kind: "branch", name: "topic-" + i, sha: head }));
const manyCommits = () => Array.from({ length: 5000 }, (_, i) =>
  ({ ...commits[0], hash: i.toString(16).padStart(40, "0"), subject: "Commit " + i }));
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
const agentJob = (app, { setShared, packPaths }, fields) => {
  conflicted(app);
  const paths = Array.from({ length: 5000 }, (_, i) => `src/generated/file${i}.txt`);
  app.changes.conflicts = paths.slice(1).map((name) => ({ ...conflictFile, path: name }));
  setShared("gitstave.jobs", { [app.conflict.key()]: { token: "job", label: "job", agent: { name: "Example Agent" },
    conflictPaths: packPaths(paths), started: Date.now(), turn: 0, ...fields } });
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
  "History search waiting over the graph": view(["runtime-rows-gc-history-", "searching…"], (app) => {
    history(app); Object.assign(app.search, { text: "example", stale: true, queued: true });
  }),
  "History search with held results": view(["runtime-rows-gc-search-", "searching…"], (app) => {
    history(app); Object.assign(app.search, { active: true, text: "example", results: commits, stale: true, queued: true });
  }),
  "History search awaiting Enter": view(["runtime-rows-gc-search-", "Enter to search"], (app) => {
    history(app); Object.assign(app.search, { active: true, mode: "content", text: "example", results: commits, stale: true });
  }),
  "History search failed": view(["The search failed"], (app) => {
    history(app); Object.assign(app.search, { active: true, text: "example", error: "fatal: bad object" });
  }),
  "History search without matches": view(["No commits match"], (app) => {
    history(app); Object.assign(app.search, { active: true, text: "example", results: [], shown: { text: "example", branches: [] } });
  }),
  "History search branch menu with 5,000 branches": view(["runtime-rows-gch-branch-list", "gch-branch-topic-4998"], (app) => {
    history(app); app.history.snapshot.refs = manyRefs();
    Object.assign(app.search, { branches: ["topic-1"], branchesOpen: true });
  }),
  "History search branch menu without a match": view(["No branches match"], (app) => {
    history(app); app.history.snapshot.refs = manyRefs();
    app.searchBranchField.set_value("absent");
    app.search.branchesOpen = true;
  }),
  "History row, drawer and menu with 5,000 refs on one commit": view(["gch-menu-items", "gch-menu-worktree", "gch-detail-header"], (app) => {
    drawer(app);
    app.history.commits = [{ ...commits[0], refs: manyRefs() }, commits[1]];
    app.rowMenu = { anchor: { top: 70, left: 110 }, root, head: parent, hash: head, branch: "main", sources: manyRefs(), worktrees };
    app.rowMenuRefItems(app.rowMenu);
  }),
  "History row and drawer with 1,000 worktrees on one commit": view(["gch-detail-worktrees"], (app) => {
    drawer(app);
    const held = Array.from({ length: 1000 }, (_, i) => ({ ...worktrees[1], name: "topic-" + i, branch: "topic-" + i, kind: "worktree", path: "/fixture/" + i }));
    app.history.commits = [{ ...commits[0], refs: held }, commits[1]];
    app.rowMenu = { anchor: { top: 70, left: 110 }, root, head: parent, hash: head, branch: "main", sources: manyRefs(1000), worktrees: held };
    app.rowMenuRefItems(app.rowMenu);
  }),
  "Merge dialog with 5,000 sources": overlay("rowAskDialog", "gch-ask-source-0", (app) => {
    const sources = manyRefs(); app.rowAsk = { ...commits[0], kind: "merge", branch: "main", sources, source: sources[0] };
  }),
  "Rebase dialog with 5,000 commits": overlay("rowAskDialog", "gch-ask-c0", (app) => {
    app.rowAsk = { ...commits[0], kind: "rebase", branch: "main", replay: manyCommits() };
  }),
  "Cherry-pick dialog with 5,000 commits": overlay("rowAskDialog", "gch-ask-c0", (app) => {
    const list = manyCommits(); app.rowAsk = { ...commits[0], kind: "cherry", branch: "main", shas: list.map((c) => c.hash), commits: list };
  }),
  "Worktree menu with 1,000 worktrees": overlay("worktreeMenu", "gc-wt-0", (app) => {
    history(app); app.worktreesOpen = true;
    app.worktrees = Array.from({ length: 1000 }, (_, i) => ({ ...worktrees[1], path: "/fixture/" + i }));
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
  "Changes during a branch write": view(["Wait for the branch action to finish."], (app) => {
    changes(app);
    app.branches.job = { kind: "checkout", gitDir: app.repo.gitDir };
    app.branches.writes.add(app.branches.job);
  }),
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
    app.reflog.ask = { record: { kind: "branch", action: "delete branch", ref: local.ref, oid: parent } };
  }, { expect: ["gc-undo-ask", "Upstream configuration is not restored."] }),
  "Conflict action confirmation": overlay("conflictConfirmation", "gc-conflict-confirm", (app) => {
    app.conflict.ask = { action: "undo", file: conflictFile };
  }),
  "Edited conflict confirmation": overlay("conflictConfirmation", "gc-conflict-confirm", (app) => {
    manual(app, { path, digest: head, unsupported: true });
    app.conflict.ask = { action: "side2", file: conflictFile, confirmed: head };
  }, { expect: ["Overwrite changes to", "Use selected side"], narrow: true }),
  "Conflict prompt and agent picker": overlay("conflictPrompt", "gc-conflict-agent-0", (app) => {
    conflicted(app);
    const agent = { name: "Example Agent" };
    app.conflict.prompt = { operation, count: 1, choice: "agent", agentMenu: true };
    app.agentJob.catalog = { selected: agent, options: [agent] };
  }),
  "Sequencer workspace with Leave": view(["gc-conflict-leave"], (app) => {
    manual(app, null);
    app.changes.operation = { name: "sequencer" };
  }),
  "Agent card for an unsubmitted task, many files": view(["gc-agent-card", "1 of 5000 files resolved"], (app, _cx, h) => {
    agentJob(app, h, { state: "failed", outcome: "not-started", alsoChanged: ["a.txt"] });
    const start = Date.now();
    app.agentJob.progress(app.agentJob.job(), app.changes.conflicts);
    if (Date.now() - start > 50) throw new Error("Counting the conflicts took too long");
    app.agentJob.counted = null;
  }),
  "Agent result with Dismiss": view(["gc-agent-dismiss", "and 80 more"], (app, _cx, h) => {
    agentJob(app, h, { state: "review", outcome: "markers", markers: Array.from({ length: 100 }, (_, i) => `file${i}.txt`) });
    Object.assign(app.changes, { conflicts: [], conflictCount: 0 });
  }, { narrow: true }),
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

const commitPush = (app) => {
  changes(app);
  app.commitPushInfo = { branch: "main", data: { branch: "main", upstream: target, push: target, remotes: ["origin"] } };
};
const unpublished = (app) => {
  commitPush(app);
  app.changes.upstream = null;
  app.commitPushInfo.data.upstream = null;
  app.commitPushInfo.data.remotes.push("backup");
};

cases["Commit options for an unpublished branch"] = overlay("renderCommitMenu", "gcc-commit-publish", (app) => {
  unpublished(app); app.commitMenu = {};
}, { narrow: true });
cases["Commit publish remote picker"] = overlay("renderCommitMenu", "gcc-publish-1", (app) => {
  unpublished(app); app.commitMenu = { publish: app.commitPushInfo.data.remotes };
});
cases["Commit publish armed"] = view(["Commit & publish", "Publishes to origin/main", "gcc-chip-push"], (app) => {
  unpublished(app); app.commitPushArmed = { publish: "origin" };
});
cases["Commit push armed"] = view(["Commit & push", "Pushes to origin/main", "1 earlier commit", "gcc-chip-push"], (app) => {
  commitPush(app); app.commitPushArmed = {};
});
cases["Commit push while Shift is held"] = view(["Commit & push", "Pushes to origin/main"], (app) => {
  commitPush(app); app.commitShift = true;
});
cases["Amend force-push option"] = overlay("renderCommitMenu", "gcc-commit-force", (app) => {
  commitPush(app); app.commitMenu = {}; app.commitMode = "amend"; app.changes.ahead = 0;
});
cases["Amend and review force push armed"] = view(["Amend & review force push", "gcc-chip-push", "gcc-chip-amend"], (app) => {
  commitPush(app); app.commitPushArmed = { force: true }; app.commitMode = "amend"; app.changes.ahead = 0;
});
cases["Amended commit force-push confirmation"] = overlay("remoteDialog", "gc-remote-confirm-force", (app) => {
  changes(app); app.remoteAsk = { code: "confirm-force", target, expected: parent, commits: [commits[1]] };
}, { expect: ["gcc-commit-form", "gc-remote-confirm-force", "runtime-rows-gc-force-commits", "Add example"], narrow: true });

for (const [name, text, setup] of [
  ["while checking", "Checking the push destination", (app) => { app.commitPushInfo.data = null; }],
  ["detached", "Checkout a branch before pushing", (app) => { app.changes.branch = null; }],
  ["unpublished", "Publish the branch first", unpublished],
  ["with another upstream name", "Upstream is origin/topic", (app) => {
    app.commitPushInfo.data.upstream = { remote: "origin", ref: "refs/heads/topic" };
  }],
  ["with a local upstream", "Upstream is local branch topic", (app) => {
    app.commitPushInfo.data.upstream = { remote: ".", ref: "refs/heads/topic" };
  }],
  ["with a different push destination", "Push targets backup/main", (app) => {
    app.commitPushInfo.data.push = { ...target, remote: "backup" };
  }],
  ["with no comparison", "Fetch origin to compare", (app) => { app.changes.upstreamKnown = false; }],
  ["behind upstream", "Pull first", (app) => { app.changes.behind = 2; }],
  ["already pushing", "A remote action is in progress", (app) => {
    app.remoteBusy = { action: "push", label: "Pushing", started: Date.now(), gen: app.gen, repo: app.repo };
  }],
  ["amending a published commit", "Amending requires a force push", (app) => { app.commitMode = "amend"; app.changes.ahead = 0; }],
  ["while validating", "Validating the worktree before writing", (app) => { app.validated = false; }],
  ["with an empty index", "Stage files to commit", (app) => { app.changes.stagedCount = 0; }],
  ["while writing", "A write is in progress", (app) => { app.writing = true; }],
  ["with a config error", "Cannot read push destination", (app) => { app.commitPushInfo.error = "Cannot read push destination"; }],
]) cases[`Commit push ${name}`] = view(["Commit & push", text], (app) => {
  commitPush(app); app.commitPushArmed = {}; setup(app);
});

cases["Retry after Commit and push failure"] = view(["Committed. Push failed", "gcc-retry-push"], (app) => {
  commitPush(app); app.commitError = "Committed. Push failed: remote rejected the update."; app.commitPushRetry = { target };
});
cases["Commit push result unknown"] = view(["gcc-commit-form", "gcc-commit-error", "The push result is unknown"], (app) => {
  commitPush(app); app.commitError = "Committed. The push result is unknown.";
});
cases["Commit new branch name"] = overlay("renderCommitMenu", "gcc-commit-branch-name", (app) => {
  changes(app); app.commitMenu = { newBranch: true, head, source: "main" }; app.commitBranchField.set_value("topic/changes");
}, { narrow: true });
cases["Commit to a new branch armed"] = view(["Commit to new branch", "gcc-chip-branch", "topic/changes"], (app) => {
  changes(app); app.commitMode = "branch"; app.commitBranch = "topic/changes";
});
cases["Fixup commit picker loading"] = overlay("renderCommitMenu", "Reading recent messages", (app) => {
  changes(app); app.commitMenu = { recent: true, fixup: true, head, branch: "main" };
}, { expect: ["gcc-commit-form", "Reading recent messages"] });
cases["Fixup commit picker populated"] = overlay("renderCommitMenu", "gcc-recent-1", (app) => {
  changes(app); app.commitMenu = { recent: true, fixup: true, head, branch: "main",
    messages: [{ oid: head, subject: commits[0].subject }, { oid: parent, subject: "" }] };
}, { expect: ["gcc-recent-0", "gcc-recent-1", parent.slice(0, 8)] });
cases["Fixup commit picker failed"] = overlay("renderCommitMenu", "Could not read commits", (app) => {
  changes(app); app.commitMenu = { recent: true, fixup: true, error: "Could not read commits" };
}, { expect: ["gcc-commit-form", "Could not read commits"] });
cases["Fixup commit armed"] = view(["Fixup commit", "Fixup for Update example", "gcc-chip-fixup"], (app) => {
  changes(app); app.commitMode = "fixup"; app.commitFixup = { oid: head, subject: commits[0].subject };
});
for (const [name, marker, menu] of [
  ["loading", "Reading installed agents", { agent: true }],
  ["empty", "No installed agents", { agent: true, agents: [] }],
  ["failed", "Could not read installed agents", { agent: true, error: "Could not read installed agents" }],
  ["populated", "gcc-message-agent-0", { agent: true, agents: [{ name: "Example Agent" }] }],
]) cases[`Commit message agent picker ${name}`] = overlay("renderCommitMenu", marker, (app) => {
  changes(app); app.commitMenu = menu;
});
cases["Commit message agent writing"] = view(["The agent is drafting a commit message"], (app) => {
  changes(app); app.messageAgent.job = {};
});
cases["Commit message agent failed"] = view(["gcc-commit-form", "gcc-commit-error", "The agent did not return a commit message"], (app) => {
  changes(app); app.commitError = "The agent did not return a commit message.";
});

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
cases["Stash buttons during an agent lock"] = view(["gcs-apply", "gcs-drop", "The agent is resolving conflicts in this worktree"], (app, cx, h) => {
  agentCase("working", null)(app, cx, h);
  stashSetup(app, cx, h);
});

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
cases["Conflict blocks while a newer index is read"] = view(["gc-conflict-block-0-ba", "Resolving "], (app, cx, h) => {
  cases["Conflict blocks"].setup(app, cx, h);
  Object.assign(app.conflict.manual, { changes: app.changes, review: { staged: "older" }, loading: true });
  app.changes = { ...app.changes, conflictCount: 0 };
});
cases["Reflog rows after a failed refresh"] = view(["gc-reflog-error", "gc-reflog-row-0"], (app, cx, h) => {
  cases["Reflog refs and rows"].setup(app, cx, h);
  Object.assign(app.reflog.state, { loaded: true, error: "Could not read the reflog." });
});
cases["Branches popup while reading again"] = view(["gbr-actions", "runtime-rows-gbr-list", "Reading…"], (app) => {
  branches(app);
  app.branches.loading = true;
}, { check: ["renderBranches"] });
