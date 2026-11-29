// Controller and frame for the Gitstave. One instance owns the selected
// worktree, the cached history and changes snapshots, the folder watches, and
// the keyboard focus. Views under ui/ only draw what this object exposes.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, VirtualListScrollHandle, InputState, TextareaState } from "gpui-base";
import {
  checking, closeOverlay, focused, nextCommand, panes, pickFolder, props, settings, spaces, theme,
  window as hostWindow,
} from "herdr";
import { resolveRepo, listWorktrees, historySnapshot, historyPage, commitDetails, commitDiff } from "../history.js";
import { readChanges, changeDiff, writeChanges } from "../changes.js";
import { icon } from "./icons.js";
import { WatchManager } from "../watch.js";
import {
  cachedChanges, cachedWorktrees, forgetRepo, hydrate, historySelection, patchChanges, patchHistorySelection,
  putChanges, putHistory, putWorktrees, rememberRepo, rememberedRepo, sharedHistory, sharedHistoryFor,
} from "./cache.js";
import { actionButton, branchBadge, emptyState, iconButton, metricText, tab } from "./chrome.js";
import { laneColor } from "./lanes.js";
import { renderHistory } from "./history-view.js";
import { renderChanges } from "./changes-view.js";
import { parseDiffRows, diffWidth } from "./diff-rows.js";

const NARROW = 620, WIDE = 740;
// Fixed columns leave in this order as the list gets narrower: the date needs
// the most room, then the short hash. Below NO_COMMIT the row is graph plus
// description (with the hash folded into the description).
const NO_DATE = 560, NO_COMMIT = 470;

const REF_ORDER = { detached: 0, branch: 0, tag: 1, remote: 2 };

const norm = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const samePath = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
const baseName = (p) => { const parts = norm(p).split("/"); return parts[parts.length - 1] || norm(p); };
const shortSha = (sha) => String(sha ?? "").slice(0, 8);

// A shared history snapshot is keyed by the common Git directory, so its ref
// decorations were read in whichever worktree fetched it. Re-mark the active
// worktree's HEAD before painting a cached frame: the branch (or detached HEAD)
// must be first on its commit, not the sibling worktree's branch.
function isHeadRef(ref, commit, head, branch) {
  if (!head && !branch) return false;
  if (!branch) return ref.kind === "detached" && commit.hash === head;
  return ref.kind === "branch" && ref.name === branch && (!head || commit.hash === head);
}

function redecorateCommits(commits, head, branch) {
  if (!head && !branch) return commits;
  return (commits ?? []).map((commit) => {
    const refs = (commit.refs ?? []).map((ref) => ({ ...ref, head: isHeadRef(ref, commit, head, branch) }))
      .sort((a, b) => Number(Boolean(b.head)) - Number(Boolean(a.head))
        || (REF_ORDER[a.kind] ?? 3) - (REF_ORDER[b.kind] ?? 3)
        || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { ...commit, refs, head: refs.some((ref) => ref.head) };
  });
}

function freshHistory() {
  return {
    snapshot: null, commits: [], rows: [], width: 1, nextLanes: null, nextOffset: 0, hasMore: false,
    selected: null, parent: null, details: null, detailsKey: null, detailsLoading: false, detailsError: null,
    diff: null, diffKey: null, diffLoading: false, error: null, loaded: false,
  };
}

function freshChanges() {
  return {
    snapshot: null, entries: [], groups: { unstaged: [], staged: [], conflicts: [] }, conflicts: [],
    selected: new Set(), primary: null, diff: null, diffKey: null, diffSignature: null, diffLoading: false,
    error: null, loaded: false, fileCount: 0, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictCount: 0,
    operation: null, canCommit: false, commitBlock: null, review: null, detached: false, unborn: false,
    branch: null, head: null, ahead: 0, behind: 0,
  };
}

function groupOf(entry) {
  const group = entry?.group ?? (entry?.side === "staged" ? "staged" : "unstaged");
  if (group === "conflicts" || group === "conflict") return "conflict";
  return group === "staged" ? "staged" : "unstaged";
}

function sectionOf(entry) {
  return entry.group === "conflict" ? "conflicts" : entry.group;
}

function normalizeEntry(entry) {
  const group = groupOf(entry);
  return {
    ...entry, group,
    key: entry.key ?? `${group === "conflict" ? "conflict" : group}:${entry.path}`,
    code: entry.code ?? entry.status ?? "M",
    conflict: group === "conflict",
    untracked: Boolean(entry.untracked || entry.code === "?"),
    side: entry.side ?? (group === "staged" ? "staged" : "unstaged"),
  };
}

function normalizeChanges(raw) {
  const source = raw ?? {};
  const groups = { unstaged: [], staged: [], conflicts: [] };
  const put = (entry) => { const e = normalizeEntry(entry); groups[sectionOf(e)].push(e); };
  if (source.groups) {
    for (const key of ["unstaged", "staged", "conflict", "conflicts"]) {
      for (const entry of source.groups[key] ?? []) put({ ...entry, group: key });
    }
  }
  if (!groups.unstaged.length && !groups.staged.length && !groups.conflicts.length && Array.isArray(source.entries)) {
    for (const entry of source.entries) put(entry);
  }
  for (const list of Object.values(groups)) list.sort((a, b) => String(a.path).localeCompare(String(b.path)));
  const operation = source.operation
    ? (typeof source.operation === "string" ? { name: source.operation, label: source.operation } : source.operation)
    : null;
  const conflictCount = source.conflictCount ?? groups.conflicts.length;
  const stagedCount = source.stagedCount ?? groups.staged.length;
  const entries = [...groups.conflicts, ...groups.unstaged, ...groups.staged];
  return {
    ...source, groups, conflicts: groups.conflicts,
    entries, fileCount: new Set(entries.map((entry) => entry.path)).size,
    operation, conflictCount, stagedCount,
    unstagedCount: source.unstagedCount ?? groups.unstaged.filter((e) => !e.untracked).length,
    untrackedCount: source.untrackedCount ?? groups.unstaged.filter((e) => e.untracked).length,
    canCommit: source.canCommit ?? (!operation && conflictCount === 0),
    commitBlock: source.commitBlock ?? (operation ? `Finish the ${operation.label ?? operation.name} before committing.` : conflictCount ? "Resolve conflicts before committing." : null),
    review: source.review ?? null,
  };
}

function changesFingerprint(raw) {
  const parts = [raw?.head ?? "", raw?.branch ?? "", raw?.operation?.name ?? raw?.operation ?? "", raw?.review?.staged ?? ""];
  const groups = raw?.groups ?? {};
  for (const key of ["conflicts", "conflict", "unstaged", "staged"]) {
    for (const entry of groups[key] ?? []) {
      parts.push(`${entry.key ?? entry.path}:${entry.code}:${entry.indexOid ?? ""}:${entry.worktreeCode ?? ""}:${entry.conflict ?? ""}`);
    }
  }
  if (!Object.keys(groups).length) for (const entry of raw?.entries ?? []) {
    parts.push(`${entry.key ?? entry.path}:${entry.code}:${entry.indexOid ?? ""}:${entry.worktreeCode ?? ""}:${entry.conflict ?? ""}`);
  }
  return parts.join("|");
}

function normalizeChangeDiff(raw, entry) {
  const rows = Array.isArray(raw?.rows) ? raw.rows : parseDiffRows(raw?.text ?? "");
  const kind = raw?.kind ?? (raw?.binary ? "binary" : raw?.oversized ? "oversized" : rows.length ? "text" : "empty");
  let note = raw?.note ?? null;
  if (!note) {
    if (kind === "binary") note = "Binary file; preview not shown.";
    else if (kind === "oversized") note = "Large change; preview limited.";
    else if (raw?.truncated) note = "Diff truncated.";
  }
  return {
    ...raw, key: raw?.key ?? entry.key, path: raw?.path ?? entry.path,
    side: raw?.side ?? entry.side, kind,
    rows, width: diffWidth(rows), added: raw?.added ?? raw?.add ?? 0, removed: raw?.removed ?? raw?.del ?? 0,
    note, truncated: Boolean(raw?.truncated),
  };
}

export default class Gitstave extends View {
  init(_props, cx) {
    this.checkingMode = Boolean(checking());
    this.overlay = props()?.overlay ?? null;
    this.drafts = new Map();
    this.view = props()?.view === "changes" ? "changes" : "history";
    this.scope = "all";
    this.gen = 0;
    this.closed = false;
    this.openAt = Date.now();
    this.width = 0; this.height = 0; this.narrow = false; this.wide = true;
    this.noDate = false; this.noCommit = false;
    this.repo = null; this.repoError = null; this.folderProblem = null;
    this.switchingTo = null; this.resolving = false; this.validated = false;
    this.worktrees = []; this.worktreesOpen = false; this.worktreesBusy = false; this.worktreesAgain = false;
    this.history = freshHistory(); this.changes = freshChanges();
    this.historyBusy = false; this.historyAgain = false; this.historySeq = 0;
    this.changesBusy = false; this.changesAgain = false; this.changesAgainDirty = false; this.changesSeq = 0;
    this.moreBusy = false; this.moreAsked = null; this.loadingMore = false;
    // Set by the virtual-list builder when its visible range reaches the
    // load-more row. The builder runs inside layout, where spawning and
    // notifying are refused, so it only records the intent; a timer task and
    // the keyboard paths below turn it into a fetch.
    this.moreWanted = false;
    // A failed page read backs off the automatic pump (a user action retries
    // at once); without it, a permanently failing `git log` would be re-armed
    // by every render and retried once a second.
    this.moreFailedAt = 0;
    this.loading = { history: false, changes: false };
    this.writing = false; this.pendingWrites = 0; this.writeQueues = new Map();
    this.lastMessage = null; this.commitError = null; this.lastMods = null;
    this.changesFingerprint = ""; this.changesRoot = null;
    this.changeDiffEpoch = 0; this.changeDiffBusy = null; this.changeDiffAgain = false;
    this.pane = "list";
    this.watch = new WatchManager();
    this.historyTimer = false; this.changesTimer = false; this.worktreesTimer = false;
    this.pendingChangesDirty = false;
    this.detailsTimer = false;
    this.detailsSeq = 0; this.commitDiffSeq = 0; this.changeDiffSeq = 0;
    this.metrics = { openAt: this.openAt, firstRows: null, firstCached: null, firstUsable: null,
      historyRead: null, changesRead: null, detailsRead: null, diffRead: null, refreshes: 0 };

    const uid = Math.random().toString(36).slice(2);
    this.ids = {
      history: `gc-history-${uid}`, files: `gc-files-${uid}`, changeDiff: `gc-change-diff-${uid}`,
      commitFiles: `gc-commit-files-${uid}`, commitDiff: `gc-commit-diff-${uid}`,
    };
    this.handle = cx.focus_handle();
    this.historyScroll = VirtualListScrollHandle.new();
    this.filesScroll = VirtualListScrollHandle.new();
    this.commitFilesScroll = VirtualListScrollHandle.new();
    this.commitDiffScroll = VirtualListScrollHandle.new();
    this.changeDiffScroll = VirtualListScrollHandle.new();
    this.commitSubject = InputState.new({ placeholder: "Commit subject" });
    this.commitBody = TextareaState.new({ placeholder: "Description", rows: 2 });
    this.commitSubject.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.commitBody.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.commitSubject.on("blur", (_e, cx) => this.fieldBlurred(cx));
    this.commitBody.on("blur", (_e, cx) => this.fieldBlurred(cx));
    this.commitSubject.on("submit", (_e, _cx) => this.commitBody.focus());
    this.commitBody.on("submit", (_e, cx) => this.commit(cx));
    this.inputFocused = false;

    if (this.checkingMode) return;

    this.space = this.spaceContext();
    const path = this.space.machine ? null : props()?.folder || this.space.path;
    const primed = this.bootstrap(path);
    this.openPath(cx, path, { initial: true, primed });
    if (primed) this.primeCached(cx);
    cx.timer.every(10000, (cx) => this.poll(cx));
    // A wheel scroll hits the load-more row without any other event, so a
    // short pump converts the builder's flag into a fetch from a task context.
    cx.timer.every(1000, (cx) => {
      if (!this.syncSpace(cx)) this.pumpMore(cx);
    });
    cx.spawn(async () => {
      for (;;) {
        let command;
        try { command = await nextCommand(); } catch { return; }
        if (this.closed) return;
        if (command === "focus") this.handle.focus();
        else if (command === "refresh") this.refreshAll(cx);
        else if (command === "history") this.setView("history", cx);
        else if (command === "changes") this.setView("changes", cx);
        cx.notify();
      }
    });
    if (this.overlay) cx.spawn(async () => { if (!this.closed) this.handle.focus(); });
  }

  fieldBlurred(cx) {
    this.inputFocused = false;
    if (!this.closed) this.handle.focus();
    cx.notify();
  }

  current(gen, root) {
    return !this.closed && this.gen === gen && Boolean(this.repo) && samePath(this.repo.root, root);
  }

  resetLoads() {
    this.historyBusy = false; this.historyAgain = false; this.historySeq++;
    this.changesBusy = false; this.changesAgain = false; this.changesAgainDirty = false; this.changesSeq++;
    this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
    this.worktreesBusy = false; this.worktreesAgain = false;
    this.loading = { history: false, changes: false };
    this.detailsSeq++; this.commitDiffSeq++; this.changeDiffSeq++;
    this.changeDiffBusy = null; this.changeDiffAgain = false;
  }

  spaceContext() {
    const space = spaces().find((s) => s.active);
    let path = null;
    if (!space?.machine) {
      const f = focused();
      if (f && (!space || f.space === space.id)) {
        path = f?.cwd || (f?.pane && panes().find((p) => p.pane === f.pane)?.cwd);
      }
      if (!path && space) {
        const tab = space.tabs?.find((item) => item.active);
        if (tab) {
          const candidates = panes().filter((pane) => pane.tab === tab.id && pane.cwd);
          path = (candidates.find((pane) => pane.focused) ?? candidates[0])?.cwd;
        }
      }
      path ||= space?.folder;
    }
    return { id: space?.id, machine: space?.machine, path: space?.machine ? null : path || null };
  }

  syncSpace(cx) {
    if (this.closed) return false;
    const next = this.spaceContext();
    if (next.id === this.space.id && next.machine === this.space.machine && next.path === this.space.path) return false;
    this.space = next;
    this.openPath(cx, next.path);
    return true;
  }

  // Paint the remembered table before resolveRepo returns. This is deliberately
  // synchronous: localStorage has the last validated repository, shared history
  // entry and per-root selection, so the first frame can use them. The async
  // resolve below is the validation; writes stay disabled until it agrees.
  bootstrap(cwd) {
    hydrate();
    const remembered = rememberedRepo(cwd);
    if (!remembered?.root) return false;
    this.repo = { ...remembered, provisional: true };
    this.validated = false;
    this.applyRemembered(this.repo, remembered);
    this.metrics.firstCached = this.metrics.firstCached ?? (Date.now() - this.openAt);
    return true;
  }

  primeCached(cx) {
    if (this.view === "history" && this.history.selected) this.scheduleDetails(cx, true);
    if (this.view === "changes" && this.changes.primary) {
      const entry = this.findChangeEntry(this.changes.primary);
      if (entry && this.repo?.gitDir) this.openChangeDiff(cx, entry, { initial: true });
    }
  }

  applyRemembered(repo, hint = repo) {
    if (!repo?.root) return;
    const shared = this.cachedHistoryFor(repo, hint);
    if (shared) this.applyHistoryCache(shared, repo.root, hint);
    const changes = cachedChanges(repo.root);
    if (changes) this.applyChangesCache(changes, repo.root);
    const worktrees = cachedWorktrees(repo.root);
    if (worktrees) this.worktrees = worktrees.list ?? [];
  }

  cachedHistoryFor(repo, hint = repo) {
    const common = repo?.commonDir || repo?.gitDir;
    if (!common) return null;
    if (this.scope === "current") return hint?.head ? sharedHistoryFor(common, "current", hint.head, hint.branch ?? null) : null;
    return sharedHistory(common, "all");
  }

  chooseFolder(cx) {
    const gen = this.gen;
    cx.spawn(async (cx) => {
      let path = null;
      try { path = await pickFolder({ prompt: "Open repository" }); } catch {}
      if (!path || this.closed || gen !== this.gen || this.syncSpace(cx)) return;
      this.openPath(cx, path, { initial: true });
    });
  }

  openPath(cx, path, opts = {}) {
    const keep = Boolean(opts.primed || (path && this.repo && samePath(this.repo.root, path)));
    const gen = ++this.gen;
    this.resetLoads();
    if (!keep) {
      this.saveSelections();
      this.storeDraft();
      this.commitSubject.set_value("");
      this.commitBody.set_value("");
      this.lastMessage = null;
      this.commitError = null;
      this.watch.cancel();
      this.history = freshHistory(); this.changes = freshChanges();
      this.changesFingerprint = ""; this.changesRoot = null;
      this.worktrees = [];
    }
    this.repo = keep ? this.repo : null;
    this.repoError = null; this.resolving = true; this.folderProblem = null;
    this.validated = false;
    this.switchingTo = keep || opts.initial ? null : path;
    this.worktreesOpen = false;
    if (!keep) this.pane = "list";
    if (!path) {
      this.resolving = false;
      this.folderProblem = { path: null, message: this.space.machine
        ? "Choose a local repository to browse this space." : "Focus a terminal in a folder, or choose a repository." };
      cx.notify();
      return;
    }
    cx.notify();
    cx.spawn(async (cx) => {
      let repo = null;
      try { repo = await resolveRepo(path); }
      catch (e) { if (this.gen === gen) this.repoError = String(e?.message ?? e); }
      if (this.closed || this.gen !== gen) return;
      this.resolving = false;
      if (!repo) {
        this.watch.cancel();
        this.switchingTo = null; this.validated = false;
        const stale = this.repo?.provisional && this.repo.root;
        if (stale) forgetRepo(stale);
        this.repo = null; this.history = freshHistory(); this.changes = freshChanges();
        this.changesFingerprint = ""; this.changesRoot = null;
        this.folderProblem = { path, message: this.repoError || `${path} is not inside a Git repository.` };
        cx.notify();
        return;
      }
      this.activateRepo(cx, repo, { gen, initial: opts.initial });
    });
  }

  activateRepo(cx, repo, opts = {}) {
    if (this.closed || this.gen !== opts.gen) return;
    const same = this.repo?.root && samePath(this.repo.root, repo.root);
    this.repo = repo;
    this.validated = true;
    this.repoError = null; this.folderProblem = null; this.switchingTo = null; this.resolving = false;
    if (!same) this.restoreDraft(repo.root);
    rememberRepo(repo.root, repo);
    if (!same) {
      this.history = freshHistory(); this.changes = freshChanges();
      this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
      this.changesFingerprint = ""; this.changesRoot = null;
      const shared = this.cachedHistoryFor(repo, repo);
      if (shared) this.applyHistoryCache(shared, repo.root, repo);
      const cachedC = cachedChanges(repo.root);
      if (cachedC) this.applyChangesCache(cachedC, repo.root);
      const cachedW = cachedWorktrees(repo.root);
      if (cachedW) this.worktrees = cachedW.list;
      this.pane = "list";
    }
    if (!same || !this.watch.started) this.startWatches(cx);
    this.loadActive(cx, { refresh: true, initial: !same || opts.initial || opts.worktree, validate: Boolean(opts.worktree) });
    cx.notify();
  }

  startWatches(cx) {
    const repo = this.repo;
    if (!repo) return;
    const dirs = [{ path: repo.root, scope: "worktree" }];
    const inside = (p, parent) => norm(p).toLowerCase().startsWith(norm(parent).toLowerCase() + "/");
    if (repo.gitDir && !inside(repo.gitDir, repo.root)) dirs.push({ path: repo.gitDir, scope: "git" });
    if (repo.commonDir && repo.commonDir !== repo.gitDir && !inside(repo.commonDir, repo.root)
      && !inside(repo.commonDir, repo.gitDir)) dirs.push({ path: repo.commonDir, scope: "shared" });
    this.watch.start(cx, dirs, {
      working: () => this.queueChanges(cx, true),
      index: () => this.queueChanges(cx, true),
      refs: () => { this.queueHistory(cx); this.queueChanges(cx, true); this.queueWorktrees(cx); },
      meta: () => this.queueWorktrees(cx),
      error: () => {},
    });
  }

  queueHistory(cx) {
    if (this.closed) return;
    if (this.historyTimer) return;
    this.historyTimer = true;
    cx.timer.after(140, (cx) => {
      this.historyTimer = false;
      if (!this.closed) cx.spawn(async (cx) => this.refreshHistory(cx, { refresh: true, quiet: true }));
    });
  }

  queueChanges(cx, dirty = false) {
    if (this.closed) return;
    this.pendingChangesDirty = this.pendingChangesDirty || dirty;
    if (this.changesTimer) return;
    this.changesTimer = true;
    cx.timer.after(140, (cx) => {
      this.changesTimer = false;
      const dirtyNow = this.pendingChangesDirty;
      this.pendingChangesDirty = false;
      if (!this.closed) cx.spawn(async (cx) => this.refreshChanges(cx, { refresh: true, quiet: true, dirty: dirtyNow }));
    });
  }

  queueWorktrees(cx) {
    if (this.closed) return;
    if (this.worktreesTimer) return;
    this.worktreesTimer = true;
    cx.timer.after(240, (cx) => {
      this.worktreesTimer = false;
      if (!this.closed) this.loadWorktrees(cx, true);
    });
  }

  poll(cx) {
    if (this.closed || this.checkingMode || !this.repo || !this.validated || this.resolving) return;
    if (this.moreWanted) this.askMore(cx);
    if (hostWindow()?.visible === false) return;
    if (this.watch.healthy) return;
    this.queueHistory(cx);
    this.queueChanges(cx, false);
    this.queueWorktrees(cx);
  }

  loadActive(cx, opts = {}) {
    const active = this.view, gen = this.gen;
    cx.spawn(async (cx) => {
      if (this.closed || this.gen !== gen) return;
      if (active === "history") await this.refreshHistory(cx, { refresh: opts.refresh, quiet: Boolean(this.history.commits.length) });
      else await this.refreshChanges(cx, { refresh: opts.refresh, initial: opts.initial, validate: opts.validate, quiet: Boolean(this.changes.entries.length) });
      if (this.closed || this.gen !== gen) return;
      if (active === "history") await this.refreshChanges(cx, { refresh: true, initial: true, validate: opts.validate, quiet: Boolean(this.changes.entries.length) });
      else await this.refreshHistory(cx, { refresh: true, quiet: Boolean(this.history.commits.length) });
      if (this.closed || this.gen !== gen) return;
      // Worktrees, the cached commit's drawer, and a cached changes preview are
      // useful but must not compete with the active view's first rows.
      this.loadWorktrees(cx, false);
      if (this.history.selected) this.scheduleDetails(cx, true);
      if (this.changes.primary) {
        const entry = this.findChangeEntry(this.changes.primary);
        if (entry && (this.view === "changes" || this.changes.diff)) this.openChangeDiff(cx, entry, { initial: true });
      }
    });
  }

  // ---- history ---------------------------------------------------------

  async refreshHistory(cx, opts = {}) {
    const repo = this.repo;
    if (!repo) return;
    if (this.historyBusy) { this.historyAgain = true; return; }
    const gen = this.gen, root = repo.root, scope = this.scope;
    const seq = ++this.historySeq;
    this.historyBusy = true;
    const wasLoading = !opts.quiet || !this.history.commits.length;
    if (wasLoading) { this.loading.history = true; cx.notify(); }
    const started = Date.now();
    let changed = false;
    try {
      const snapshot = await historySnapshot(repo, scope);
      if (!this.current(gen, root) || this.scope !== scope) return;
      if (this.repo && (this.repo.head !== snapshot.head || this.repo.branch !== snapshot.branch)) {
        this.repo = { ...this.repo, head: snapshot.head, branch: snapshot.branch, detached: Boolean(snapshot.head && !snapshot.branch) };
        rememberRepo(root, this.repo);
      }
      this.metrics.historyRead = Date.now() - started;
      this.metrics.refreshes++;
      const same = this.history.loaded && this.history.snapshot?.signature === snapshot.signature;
      this.history.error = null;
      // A refresh whose ref signature is unchanged keeps the snapshot object it
      // already has. Replacing it would break the identity that an in-flight
      // page fetch (and the drawer) holds, silently discarding a completed page
      // on any watcher event during the read. Nothing in the new object differs
      // when the signature matches.
      if (same) return;
      this.applyHistorySnapshot(snapshot);
      this.metrics.firstRows = this.metrics.firstRows ?? (Date.now() - this.openAt);
      this.metrics.firstUsable = this.metrics.firstUsable ?? this.metrics.firstRows;
      putHistory(repo.commonDir || repo.gitDir, root, scope, this.historyCacheState());
      patchHistorySelection(root, scope, { selected: this.history.selected, parent: this.history.parent });
      if (this.history.selected) this.scheduleDetails(cx, true);
      changed = true;
    } catch (e) {
      if (this.current(gen, root) && this.scope === scope) {
        this.history.error = String(e?.message ?? e);
        this.history.loaded = true;
        this.lastMessage = this.history.error;
        changed = true;
      }
    } finally {
      if (this.historySeq === seq && this.current(gen, root) && this.scope === scope) {
        this.loading.history = false;
        this.historyBusy = false;
        if (wasLoading || changed) cx.notify();
        if (this.historyAgain) { this.historyAgain = false; this.refreshHistory(cx, { refresh: true, quiet: true }); }
      }
    }
  }

  applyHistorySnapshot(snapshot) {
    const old = this.history;
    const selected = old.selected;
    // A new snapshot starts its own pagination: a latch left at the previous
    // snapshot's next offset would otherwise block every fetch at the same one.
    // `moreBusy`/`loadingMore` stay with the fetch that owns them; its finally
    // clears them.
    this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
    this.history = {
      ...old,
      snapshot,
      commits: snapshot.commits ?? [], rows: snapshot.rows ?? [], width: snapshot.width ?? 1,
      nextLanes: snapshot.nextLanes, nextOffset: snapshot.nextOffset ?? (snapshot.commits?.length ?? 0),
      hasMore: Boolean(snapshot.hasMore), selected, error: null, loaded: true,
    };
    if (selected && old.details?.sha !== selected) this.history.details = null;
    if (!selected) this.history.details = null;
    if (this.history.diffKey && this.history.diff && this.history.details?.sha !== selected) {
      this.history.diff = null; this.history.diffKey = null;
    }
  }

  setScope(scope, cx) {
    if (scope === this.scope) { cx.notify(); return; }
    this.saveHistorySelection();
    this.scope = scope;
    this.historyBusy = false; this.historyAgain = false; this.historySeq++;
    // A scope switch starts a different snapshot, so no pagination state from
    // the old one may survive: a stale latch would block every later fetch at
    // the same offset.
    this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
    const root = this.repo?.root;
    const shared = root && this.repo ? this.cachedHistoryFor(this.repo, this.repo) : null;
    if (shared) this.applyHistoryCache(shared, root, this.repo);
    else this.history = freshHistory();
    this.pane = "list";
    cx.notify();
    if (root) cx.spawn(async (cx) => this.refreshHistory(cx, { refresh: true, quiet: Boolean(this.history.commits.length) }));
  }

  applyHistoryCache(cached, root = this.repo?.root, hint = this.repo) {
    const selection = root ? historySelection(root, this.scope) : null;
    const selected = selection?.selected ?? null;
    const parent = selection?.parent ?? null;
    const commits = redecorateCommits(cached.commits ?? [], hint?.head ?? null, hint?.branch ?? null);
    this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
    this.history = {
      ...freshHistory(), snapshot: cached.snapshot, commits, rows: cached.rows ?? [],
      width: cached.width ?? 1, nextLanes: cached.nextLanes, nextOffset: cached.nextOffset ?? (cached.commits?.length ?? 0),
      hasMore: Boolean(cached.hasMore), selected: selected && commits.some((c) => c.hash === selected) ? selected : null,
      parent: selected && commits.some((c) => c.hash === selected) ? parent : null, loaded: Boolean(cached.snapshot),
    };
    this.metrics.firstCached = this.metrics.firstCached ?? (Date.now() - this.openAt);
  }

  historyCacheState() {
    const h = this.history;
    return {
      snapshot: h.snapshot, commits: h.commits, rows: h.rows, width: h.width,
      nextLanes: h.nextLanes, nextOffset: h.nextOffset, hasMore: h.hasMore,
      selected: h.selected, parent: h.parent,
    };
  }

  // Called only from the virtual-list builder, i.e. from inside layout. Record
  // the intent and return: `cx.spawn()`/`cx.notify()` (and any handler or
  // state constructor) are refused there by the gpui-kit contract, and a throw
  // there once wedged the whole pagination path. `pumpMore`, the poll task and
  // the keyboard paths below are the legal places that act on the flag.
  requestMore() {
    if (this.closed || !this.history.hasMore) return;
    this.moreWanted = true;
  }

  // A task context: safe to spawn and notify.
  pumpMore(cx) {
    if (this.closed || !this.moreWanted) return;
    if (this.checkingMode || !this.validated || this.resolving) return;
    if (hostWindow()?.visible === false) return;
    if (Date.now() - this.moreFailedAt < 5000) return;
    this.askMore(cx);
  }

  askMore(cx) {
    if (this.closed) return;
    if (!this.history.hasMore) { this.moreWanted = false; return; }
    // In-flight work is deduplicated by `moreBusy` alone; `moreAsked` is only a
    // duplicate-request latch for the offset that is currently being loaded and
    // is cleared whenever that load does not append.
    if (this.moreBusy || this.historyBusy) return;
    if (this.moreAsked === this.history.nextOffset) return;
    this.moreAsked = this.history.nextOffset;
    this.moreWanted = false;
    cx.spawn(async (cx) => this.loadMoreHistory(cx));
    cx.notify();
  }

  // A snapshot whose signature (scope + HEAD + branch + refs) matches is the
  // same fixed view, so a completed page for the old object is still valid.
  sameHistoryView(snapshot) {
    const current = this.history.snapshot;
    if (!current || !snapshot) return false;
    return current === snapshot || current.signature === snapshot.signature;
  }

  async loadMoreHistory(cx) {
    const repo = this.repo, snapshot = this.history.snapshot;
    if (!repo || !snapshot || !this.history.hasMore || this.moreBusy || this.historyBusy) {
      this.moreAsked = null;
      return;
    }
    const gen = this.gen, root = repo.root, scope = this.scope, offset = this.history.nextOffset;
    let appended = false;
    // Flag bookkeeping is inside the try: whatever this context does, the
    // finally below always unwedges the UI.
    try {
      this.moreBusy = true; this.loadingMore = true;
      const page = await historyPage(repo, snapshot, offset, this.history.nextLanes);
      if (!this.current(gen, root) || this.scope !== scope || !this.sameHistoryView(snapshot)) return;
      const seen = new Set(this.history.commits.map((c) => c.hash));
      const addCommits = [], addRows = [];
      (page.commits ?? []).forEach((commit, i) => {
        if (seen.has(commit.hash)) return;
        seen.add(commit.hash);
        addCommits.push(commit);
        addRows.push((page.rows ?? [])[i]);
      });
      if (!addCommits.length) {
        // An empty page makes no progress; stop paging at this boundary
        // instead of asking for it again on every pump.
        this.history = { ...this.history, hasMore: false };
        return;
      }
      this.history = {
        ...this.history,
        commits: [...this.history.commits, ...addCommits],
        rows: [...this.history.rows, ...addRows],
        width: Math.max(this.history.width, page.width ?? 1),
        nextLanes: page.nextLanes, nextOffset: page.nextOffset, hasMore: Boolean(page.hasMore),
        // A page that arrives is the healthy state again; drop a previous
        // attempt's error so the toolbar stops reporting it.
        error: null,
      };
      appended = true;
      this.moreFailedAt = 0;
      putHistory(repo.commonDir || repo.gitDir, root, scope, this.historyCacheState());
      this.metrics.refreshes++;
    } catch (e) {
      if (this.current(gen, root)) {
        this.history.error = String(e?.message ?? e);
        this.moreFailedAt = Date.now();
      }
    } finally {
      this.moreBusy = false; this.loadingMore = false;
      // Any exit that did not append must leave a retry possible: the next
      // End/click/pump at this offset is a fresh attempt, not a duplicate.
      if (!appended) this.moreAsked = null;
      if (this.current(gen, root)) cx.notify();
    }
  }

  commitHashAt(index) { return this.history.commits[index]?.hash ?? null; }

  historyIndex(hash = this.history.selected) {
    if (!hash) return -1;
    const commits = this.history.commits;
    if (this.indexedCommits !== commits) {
      this.commitIndices = new Map();
      commits.forEach((commit, index) => this.commitIndices.set(commit.hash, index));
      this.indexedCommits = commits;
    }
    return this.commitIndices.get(hash) ?? -1;
  }

  scrollHistoryTo(index) {
    if (index < 0) return;
    try { this.historyScroll.scroll_to_item(index, "center"); } catch {}
  }

  commitRowClicked(key, cx) {
    if (key === "__more") { this.askMore(cx); return; }
    this.selectCommit(key, cx);
  }

  selectCommit(hash, cx, opts = {}) {
    if (!hash) return;
    const index = this.historyIndex(hash);
    if (this.history.selected !== hash) {
      this.history.selected = hash;
      this.history.parent = null;
      this.history.details = null;
      this.history.detailsKey = null;
      this.history.diff = null;
      this.history.diffKey = null;
    }
    if (this.narrow) this.pane = "detail";
    this.handle.focus();
    this.saveHistorySelection();
    this.scheduleDetails(cx, opts.immediate !== false);
    if (opts.scroll) this.scrollHistoryTo(index);
    // Keyboard selection is an event handler, so it is the legal place to ask
    // for the page that the virtual list cannot request itself: End/PageDown
    // land on the last loaded commit and must continue past it.
    if (this.history.hasMore && index >= this.history.commits.length - 2) this.askMore(cx);
    cx.notify();
  }

  moveHistory(delta, cx) {
    if (!this.history.commits.length) return;
    let index = this.historyIndex();
    if (index < 0) index = delta > 0 ? -1 : 0;
    index = Math.max(0, Math.min(this.history.commits.length - 1, index + delta));
    this.selectCommit(this.history.commits[index].hash, cx, { immediate: false, scroll: true });
  }

  firstHistory(cx) { if (this.history.commits[0]) this.selectCommit(this.history.commits[0].hash, cx, { scroll: true }); }
  lastHistory(cx) { if (this.history.commits.length) this.selectCommit(this.history.commits[this.history.commits.length - 1].hash, cx, { scroll: true }); }

  scheduleDetails(cx, immediate = false) {
    if (!this.history.selected) return;
    if (immediate) { cx.spawn(async (cx) => this.loadDetails(cx)); return; }
    if (this.detailsTimer) return;
    this.detailsTimer = true;
    cx.timer.after(120, (cx) => {
      this.detailsTimer = false;
      if (!this.closed) cx.spawn(async (cx) => this.loadDetails(cx));
    });
  }

  async loadDetails(cx) {
    const repo = this.repo, sha = this.history.selected;
    if (!repo || !sha) return;
    const key = `${sha}|${this.history.parent ?? ""}`;
    if (this.history.detailsKey === key && this.history.details) return;
    const gen = this.gen, root = repo.root;
    const seq = ++this.detailsSeq;
    this.history.detailsKey = key;
    this.history.detailsLoading = true;
    this.history.detailsError = null;
    if (this.history.details?.sha !== sha) this.history.details = null;
    if (this.view === "history") cx.notify();
    const started = Date.now();
    try {
      const details = await commitDetails(repo, sha, this.history.parent);
      if (!this.current(gen, root) || this.detailsSeq !== seq || this.history.selected !== sha) return;
      this.history.details = details;
      this.history.parent = details.parent;
      this.history.detailsKey = `${details.sha}|${details.parent ?? ""}`;
      this.metrics.detailsRead = Date.now() - started;
      this.history.detailsLoading = false;
      cx.notify();
    } catch (e) {
      if (!this.current(gen, root) || this.detailsSeq !== seq) return;
      this.history.detailsLoading = false;
      this.history.detailsError = String(e?.message ?? e);
      this.lastMessage = this.history.detailsError;
      cx.notify();
    }
  }

  setCompareParent(parent, cx) {
    if (parent === this.history.parent) return;
    this.history.parent = parent;
    this.history.detailsKey = null;
    this.history.details = null;
    this.history.diff = null;
    this.history.diffKey = null;
    this.scheduleDetails(cx, true);
    cx.notify();
  }

  commitFileClicked(key, cx) {
    const file = this.history.details?.files?.find((f) => f.path === key);
    if (file) this.openCommitDiff(cx, file);
  }

  openCommitDiff(cx, file) {
    const repo = this.repo, sha = this.history.selected;
    if (!repo || !sha || !file) return;
    const parent = this.history.details?.parent ?? this.history.parent ?? null;
    const key = `${sha}|${parent ?? ""}|${file.path}`;
    if (this.history.diffKey === key && this.history.diff) return;
    const old = this.history.diff;
    this.history.diffKey = key;
    this.history.diff = old?.path === file.path ? { ...old, loading: true } : { path: file.path, rows: [], loading: true, add: 0, del: 0 };
    this.history.diffLoading = true;
    const gen = this.gen, root = repo.root, seq = ++this.commitDiffSeq;
    if (this.narrow) this.pane = "detail";
    cx.notify();
    cx.spawn(async (cx) => {
      const started = Date.now();
      try {
        const diff = await commitDiff(repo, sha, parent, file);
        if (!this.current(gen, root) || this.commitDiffSeq !== seq || this.history.diffKey !== key) return;
        this.history.diff = { ...diff, width: diffWidth(diff.rows ?? []) };
        this.history.diffLoading = false;
        this.metrics.diffRead = Date.now() - started;
        try { this.commitDiffScroll.scroll_to_item(0); } catch {}
        cx.notify();
      } catch (e) {
        if (!this.current(gen, root) || this.commitDiffSeq !== seq) return;
        this.history.diff = { path: file.path, rows: [], note: String(e?.message ?? e), loading: false };
        this.history.diffLoading = false;
        this.lastMessage = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  closeCommitDiff() {
    this.history.diff = null; this.history.diffKey = null; this.history.diffLoading = false;
    if (this.narrow) this.pane = "detail";
  }

  closeDetails() {
    this.history.selected = null; this.history.details = null; this.history.detailsKey = null;
    this.history.diff = null; this.history.diffKey = null; this.pane = "list";
    this.saveHistorySelection();
  }

  backToList() { this.pane = "list"; }

  saveHistorySelection() {
    const root = this.repo?.root;
    if (!root) return;
    patchHistorySelection(root, this.scope, { selected: this.history.selected, parent: this.history.parent });
  }

  // ---- changes ---------------------------------------------------------

  changeRows() {
    const rows = [];
    const groups = [
      ["unstaged", this.changes.groups.unstaged ?? []],
      ["staged", this.changes.groups.staged ?? []],
      ["conflicts", this.changes.groups.conflicts ?? []],
    ];
    for (const [group, entries] of groups) {
      if (!entries.length) continue;
      const selected = entries.length > 0 && entries.every((e) => this.changes.selected.has(e.key));
      rows.push({ type: "header", group, key: `group:${group}`, count: entries.length, selected });
      for (const entry of entries) rows.push({ type: "file", entry, key: entry.key });
    }
    return rows;
  }

  findChangeEntry(key) {
    if (!key) return null;
    for (const group of ["unstaged", "staged", "conflicts"]) {
      const entry = (this.changes.groups[group] ?? []).find((e) => e.key === key);
      if (entry) return entry;
    }
    return null;
  }

  selectedChangeEntries() {
    const selected = this.changes.selected;
    return [...(this.changes.groups.conflicts ?? []), ...(this.changes.groups.unstaged ?? []), ...(this.changes.groups.staged ?? [])]
      .filter((entry) => selected.has(entry.key));
  }

  changeEntrySignature(entry) {
    return `${entry.group}|${entry.code}|${entry.indexOid ?? ""}|${entry.indexMode ?? ""}|${entry.worktreeCode ?? ""}|${entry.untracked ? 1 : 0}|${entry.conflict ?? ""}`;
  }

  async refreshChanges(cx, opts = {}) {
    const repo = this.repo;
    if (!repo) return;
    if (this.changesBusy) { this.changesAgain = true; this.changesAgainDirty = this.changesAgainDirty || Boolean(opts.dirty); return; }
    const gen = this.gen, root = repo.root;
    const seq = ++this.changesSeq;
    this.changesBusy = true;
    const wasLoading = !opts.quiet || !this.changes.entries.length;
    if (wasLoading) { this.loading.changes = true; cx.notify(); }
    const started = Date.now();
    let changed = false;
    try {
      const raw = await readChanges(repo);
      if (!this.current(gen, root)) return;
      const oldKey = this.changes.diffKey, oldSig = this.changes.diffSignature;
      this.metrics.changesRead = Date.now() - started;
      const fingerprint = changesFingerprint(raw);
      const unchanged = this.changes.loaded && this.changesRoot === root
        && fingerprint === this.changesFingerprint && !opts.initial && !opts.validate;
      if (unchanged) {
        this.changes.review = raw.review ?? this.changes.review;
        this.changes.error = null;
        if (oldKey && opts.dirty) {
          const entry = this.findChangeEntry(oldKey);
          if (entry) this.openChangeDiff(cx, entry, { force: true });
        }
        putChanges(root, this.changesCacheState());
        return;
      }
      if (this.repo && (this.repo.head !== raw.head || this.repo.branch !== raw.branch)) {
        this.repo = { ...this.repo, head: raw.head ?? null, branch: raw.branch ?? null, detached: Boolean(raw.detached), empty: Boolean(raw.unborn) };
        rememberRepo(root, this.repo);
      }
      this.metrics.refreshes++;
      const firstLoad = !this.changes.loaded;
      this.applyChanges(normalizeChanges(raw), { initial: firstLoad || opts.initial });
      this.metrics.firstUsable = this.metrics.firstUsable ?? (Date.now() - this.openAt);
      if (oldKey) {
        const entry = this.findChangeEntry(oldKey);
        if (entry && (opts.dirty || this.changeEntrySignature(entry) !== oldSig)) this.openChangeDiff(cx, entry, { force: true });
        else if (!entry) { this.changes.diff = null; this.changes.diffKey = null; this.changes.diffSignature = null; }
      } else if (firstLoad && this.changes.primary) {
        const entry = this.findChangeEntry(this.changes.primary);
        if (entry) this.openChangeDiff(cx, entry, { initial: true });
      }
      putChanges(root, this.changesCacheState());
      if (this.view === "changes") cx.notify();
      changed = true;
    } catch (e) {
      if (this.current(gen, root)) {
        this.changes.error = String(e?.message ?? e);
        this.changes.loaded = true;
        this.lastMessage = this.changes.error;
        changed = true;
        cx.notify();
      }
    } finally {
      if (this.changesSeq === seq && this.current(gen, root)) {
        this.loading.changes = false;
        this.changesBusy = false;
        if (wasLoading || changed) cx.notify();
        if (this.changesAgain) {
          const dirty = this.changesAgainDirty;
          this.changesAgain = false; this.changesAgainDirty = false;
          this.refreshChanges(cx, { refresh: true, quiet: true, dirty });
        }
      }
    }
  }

  applyChanges(normalized, opts = {}) {
    const old = this.changes;
    const existing = new Set(normalized.entries.map((e) => e.key));
    const selected = new Set([...old.selected].filter((key) => existing.has(key)));
    let primary = old.primary && existing.has(old.primary) ? old.primary : [...selected][0] ?? null;
    if (opts.initial && selected.size === 0 && normalized.entries.length) {
      const first = normalized.entries[0];
      selected.add(first.key);
      primary = first.key;
    }
    const diffKey = old.diffKey && existing.has(old.diffKey) ? old.diffKey : null;
    this.changesFingerprint = changesFingerprint(normalized);
    this.changesRoot = this.repo?.root ?? this.changesRoot;
    this.changes = {
      ...old, ...normalized, selected, primary,
      diffKey, diff: diffKey ? old.diff : null, loaded: true, error: null,
    };
    if (!diffKey) this.changes.diff = null;
  }

  applyChangesCache(cached, root = this.repo?.root) {
    const normalized = normalizeChanges(cached);
    const keys = new Set(normalized.entries.map((e) => e.key));
    const selected = new Set((cached.selected ?? []).filter((key) => keys.has(key)));
    const primary = cached.primary && keys.has(cached.primary) ? cached.primary : [...selected][0] ?? null;
    this.changes = {
      ...freshChanges(), ...normalized, selected, primary, diff: null, diffKey: null,
      diffSignature: null, loaded: Boolean(cached.entries),
    };
    this.changesFingerprint = changesFingerprint(normalized);
    this.changesRoot = root ?? null;
    this.metrics.firstCached = this.metrics.firstCached ?? (Date.now() - this.openAt);
  }

  changesCacheState() {
    const c = this.changes;
    const state = { ...c, selected: [...c.selected], diff: null, diffKey: null, diffSignature: null, diffLoading: false };
    delete state.snapshot;
    return state;
  }

  changesRowClicked(key, cx) {
    const mods = this.lastMods;
    this.lastMods = null;
    if (key.startsWith("group:")) { this.toggleGroup(key.slice(6), cx); return; }
    const entry = this.findChangeEntry(key);
    if (!entry) return;
    const selected = new Set(this.changes.selected);
    if (mods?.shift && this.anchor && this.findChangeEntry(this.anchor)) {
      const files = this.changeRows().filter((row) => row.type === "file").map((row) => row.key);
      const a = files.indexOf(this.anchor), b = files.indexOf(key);
      if (a >= 0 && b >= 0) {
        selected.clear();
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(files[i]);
      }
    } else if (mods?.control || mods?.platform) {
      if (selected.has(key)) selected.delete(key); else selected.add(key);
    } else {
      selected.clear(); selected.add(key);
    }
    this.changes.selected = selected;
    if (selected.has(key)) this.changes.primary = key;
    else if (!this.changes.primary || !selected.has(this.changes.primary)) this.changes.primary = [...selected][0] ?? null;
    this.anchor = key;
    if (this.changes.primary && (mods?.control || mods?.platform ? selected.has(key) : true)) {
      const primary = this.findChangeEntry(this.changes.primary);
      if (primary) this.openChangeDiff(cx, primary);
    }
    if (this.narrow) this.pane = this.changes.primary ? "detail" : "list";
    this.handle.focus();
    this.saveChangesSelection();
    cx.notify();
  }

  toggleGroup(group, cx) {
    const list = this.changes.groups[group] ?? [];
    if (!list.length) return;
    const keys = list.map((e) => e.key);
    const all = keys.every((key) => this.changes.selected.has(key));
    if (all) for (const key of keys) this.changes.selected.delete(key);
    else for (const key of keys) this.changes.selected.add(key);
    if (!all) this.changes.primary = keys[0];
    else if (!this.changes.primary || !this.changes.selected.has(this.changes.primary)) this.changes.primary = [...this.changes.selected][0] ?? null;
    this.anchor = keys[0];
    this.saveChangesSelection();
    cx.notify();
  }

  moveChanges(delta, cx) {
    const files = this.changeRows().filter((row) => row.type === "file");
    if (!files.length) return;
    let index = files.findIndex((row) => row.key === this.changes.primary);
    if (index < 0) index = delta > 0 ? -1 : 0;
    index = Math.max(0, Math.min(files.length - 1, index + delta));
    const key = files[index].key;
    this.changes.selected = new Set([key]);
    this.changes.primary = key;
    this.anchor = key;
    const entry = this.findChangeEntry(key);
    if (entry) this.openChangeDiff(cx, entry);
    this.scrollFilesTo(this.changeRows().findIndex((row) => row.key === key));
    if (this.narrow) this.pane = "detail";
    this.handle.focus();
    this.saveChangesSelection();
    cx.notify();
  }

  firstChange(cx) {
    const files = this.changeRows().filter((row) => row.type === "file");
    if (files[0]) this.selectChangeKey(files[0].key, cx);
  }

  lastChange(cx) {
    const files = this.changeRows().filter((row) => row.type === "file");
    if (files.length) this.selectChangeKey(files[files.length - 1].key, cx);
  }

  selectChangeKey(key, cx) {
    this.changes.selected = new Set([key]);
    this.changes.primary = key;
    const entry = this.findChangeEntry(key);
    if (entry) this.openChangeDiff(cx, entry);
    this.saveChangesSelection();
    cx.notify();
  }

  scrollFilesTo(index) {
    if (index < 0) return;
    try { this.filesScroll.scroll_to_item(index, "center"); } catch {}
  }

  togglePrimarySelection(cx) {
    const key = this.changes.primary;
    if (!key) return;
    if (this.changes.selected.has(key)) this.changes.selected.delete(key);
    else this.changes.selected.add(key);
    if (!this.changes.selected.has(key) && this.changes.selected.size === 0) this.changes.primary = null;
    this.saveChangesSelection();
    cx.notify();
  }

  clearChangeSelection(cx) {
    this.changes.selected = new Set();
    this.changes.primary = null;
    this.changes.diff = null; this.changes.diffKey = null; this.changes.diffSignature = null;
    this.saveChangesSelection();
    cx.notify();
  }

  openChangeDiffByKey(cx, key, opts = {}) {
    const entry = this.findChangeEntry(key);
    if (entry) this.openChangeDiff(cx, entry, opts);
  }

  openChangeDiff(cx, entry, opts = {}) {
    const repo = this.repo;
    if (!repo || !entry) return;
    const key = entry.key;
    if (this.changes.diffKey === key && this.changes.diff && !opts.force) return;
    // A read for this key that started after the latest write already sees the
    // current file. Reuse it instead of restarting the (slow) diff on every
    // watcher refresh, which otherwise keeps the preview blank.
    const busy = this.changeDiffBusy;
    if (busy && busy.key === key && busy.epoch === this.changeDiffEpoch && this.changes.diffLoading) {
      // One queued re-read per in-flight request; a burst of watcher events
      // must not restart the same slow diff over and over.
      if (opts.force) this.changeDiffAgain = true;
      return;
    }
    const old = this.changes.diff;
    this.changes.diffKey = key;
    this.changes.diffSignature = this.changeEntrySignature(entry);
    this.changes.diff = old?.key === key ? { ...old, loading: true } : { key, path: entry.path, side: entry.side, rows: [], loading: true, note: null };
    this.changes.diffLoading = true;
    const gen = this.gen, root = repo.root, seq = ++this.changeDiffSeq;
    this.changeDiffBusy = { key, epoch: this.changeDiffEpoch, seq };
    if (this.narrow) this.pane = "detail";
    if (this.view === "changes") cx.notify();
    cx.spawn(async (cx) => {
      const started = Date.now();
      try {
        const raw = await changeDiff(repo, entry);
        if (!this.current(gen, root) || this.changeDiffSeq !== seq || this.changes.diffKey !== key) return;
        const diff = normalizeChangeDiff(raw, entry);
        this.changes.diff = diff;
        this.changes.diffLoading = false;
        if (this.changeDiffBusy?.seq === seq) this.changeDiffBusy = null;
        this.metrics.diffRead = Date.now() - started;
        try { this.changeDiffScroll.scroll_to_item(0); } catch {}
        cx.notify();
        this.rerunChangeDiff(cx, key, gen, root);
      } catch (e) {
        if (!this.current(gen, root) || this.changeDiffSeq !== seq) return;
        this.changes.diff = { key, path: entry.path, side: entry.side, rows: [], note: String(e?.message ?? e), loading: false };
        this.changes.diffLoading = false;
        if (this.changeDiffBusy?.seq === seq) this.changeDiffBusy = null;
        this.lastMessage = String(e?.message ?? e);
        cx.notify();
        this.rerunChangeDiff(cx, key, gen, root);
      }
    });
  }

  rerunChangeDiff(cx, key, gen, root) {
    if (!this.changeDiffAgain) return;
    this.changeDiffAgain = false;
    if (!this.current(gen, root)) return;
    const entry = this.findChangeEntry(key);
    if (entry) this.openChangeDiff(cx, entry, { force: true });
  }

  backToChangesList() {
    if (this.narrow) this.pane = "list";
    else {
      this.changes.diff = null; this.changes.diffKey = null; this.changes.diffSignature = null;
    }
  }

  saveChangesSelection() {
    const root = this.repo?.root;
    if (!root) return;
    patchChanges(root, { selected: [...this.changes.selected], primary: this.changes.primary });
  }

  stageSelected(cx) {
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing…"; cx.notify(); return; }
    const entries = this.selectedChangeEntries().filter((entry) => entry.group !== "staged");
    if (!entries.length) return;
    this.performWrite(cx, "stage", entries);
  }

  unstageSelected(cx) {
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing…"; cx.notify(); return; }
    const entries = this.selectedChangeEntries().filter((entry) => entry.group === "staged");
    if (!entries.length) return;
    this.performWrite(cx, "unstage", entries);
  }

  commit(cx) {
    if (!this.validated) { this.commitError = "Validating the worktree before writing…"; cx.notify(); return; }
    const subject = String(this.commitSubject.value() ?? "").trim();
    const body = String(this.commitBody.value() ?? "").trim();
    if (!subject && !body) { this.commitError = "Write a commit message first."; cx.notify(); return; }
    if (this.changes.operation) { this.commitError = `Finish the ${this.changes.operation.label ?? this.changes.operation.name} first.`; cx.notify(); return; }
    if (this.changes.conflictCount) { this.commitError = "Resolve conflicts before committing."; cx.notify(); return; }
    if (!this.changes.stagedCount) { this.commitError = "Stage files to commit."; cx.notify(); return; }
    this.commitError = null;
    this.performWrite(cx, "commit", [], body ? `${subject}\n\n${body}` : subject);
  }

  performWrite(cx, action, entries, message = "") {
    const repo = this.repo;
    if (!repo) return;
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing…"; cx.notify(); return; }
    if (this.syncSpace(cx)) return;
    const root = repo.root, gen = this.gen;
    const review = this.changes.review ?? null;
    const commitMessage = action === "commit" ? message : null;
    this.pendingWrites++;
    this.writing = true;
    if (action === "commit") this.commitError = null;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(() => writeChanges(repo, review, action, entries, commitMessage, () => this.current(gen, root)));
    this.writeQueues.set(root, task.catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (this.closed) return;
      if (!this.current(gen, root)) return;
      // Any diff read that started before this write may hold pre-write data.
      this.changeDiffEpoch++;
      const ok = Boolean(result?.ok);
      if (ok) this.lastMessage = result?.message ?? (action === "commit" ? "Committed." : action === "stage" ? "Staged." : "Unstaged.");
      else this.lastMessage = result?.message ?? "The write failed.";
      if (action === "commit") {
        if (ok) { this.commitSubject.set_value(""); this.commitBody.set_value(""); this.commitError = null; }
        else this.commitError = result?.message ?? "Commit failed.";
      }
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { initial: false });
      else this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      if (ok && action !== "commit" && entries.length) {
        const paths = new Set(entries.map((entry) => entry.path));
        const wanted = action === "stage" ? "staged" : "unstaged";
        const keys = (this.changes.groups[wanted] ?? []).filter((entry) => paths.has(entry.path)).map((entry) => entry.key);
        if (keys.length) {
          this.changes.selected = new Set(keys);
          this.changes.primary = keys[0];
        }
      }
      if (ok && action === "commit") {
        this.refreshHistory(cx, { refresh: true, quiet: true });
        this.loadWorktrees(cx, true);
      } else if (ok && this.changes.primary) {
        const entry = this.findChangeEntry(this.changes.primary);
        if (entry) this.openChangeDiff(cx, entry, { force: true });
      } else if (!ok) {
        this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      }
      putChanges(root, this.changesCacheState());
      this.saveChangesSelection();
      cx.notify();
    });
  }

  // ---- worktrees -------------------------------------------------------

  loadWorktrees(cx, force = false) {
    const repo = this.repo;
    if (!repo) return;
    if (this.worktreesBusy) { this.worktreesAgain = true; return; }
    const gen = this.gen, root = repo.root;
    const cached = cachedWorktrees(root);
    if (cached && !this.worktrees.length) this.worktrees = cached.list;
    this.worktreesBusy = true;
    cx.spawn(async (cx) => {
      try {
        const list = await listWorktrees(root);
        if (!this.current(gen, root)) return;
        this.worktrees = list;
        putWorktrees(root, list);
        cx.notify();
      } catch (e) {
        if (this.current(gen, root)) this.lastMessage = String(e?.message ?? e);
      } finally {
        if (this.current(gen, root)) {
          this.worktreesBusy = false;
          if (this.worktreesAgain) { this.worktreesAgain = false; this.loadWorktrees(cx, true); }
        }
      }
    });
  }

  selectWorktree(path, cx) {
    this.worktreesOpen = false;
    if (!path || (this.repo && samePath(path, this.repo.root))) { cx.notify(); return; }
    this.saveSelections();
    this.storeDraft();
    this.restoreDraft(path);
    const gen = ++this.gen;
    this.watch.cancel();
    this.resetLoads();
    const wt = this.worktrees.find((entry) => samePath(entry.path, path));
    const known = rememberedRepo(path);
    const common = known?.commonDir || this.repo?.commonDir || this.repo?.gitDir;
    const hint = known || {
      root: path, gitDir: null, commonDir: common, branch: wt?.branch ?? null,
      head: wt?.head ?? null, name: wt?.name || baseName(path), provisional: true,
    };
    this.repo = { ...hint, provisional: true };
    this.validated = false;
    this.history = freshHistory(); this.changes = freshChanges();
    this.changesFingerprint = ""; this.changesRoot = null;
    if (common) {
      const shared = this.cachedHistoryFor({ commonDir: common, gitDir: hint.gitDir }, hint);
      if (shared) this.applyHistoryCache(shared, path, hint);
    }
    const cachedC = cachedChanges(path);
    if (cachedC) this.applyChangesCache(cachedC, path);
    const cachedW = cachedWorktrees(path);
    if (cachedW) this.worktrees = cachedW.list ?? this.worktrees;
    this.repoError = null; this.folderProblem = null; this.switchingTo = null; this.resolving = true;
    this.pane = "list"; this.commitError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let repo = null;
      try { repo = await resolveRepo(path); }
      catch (e) { if (this.gen === gen) this.repoError = String(e?.message ?? e); }
      if (this.closed || this.gen !== gen) return;
      this.resolving = false;
      if (!repo) {
        this.validated = false; this.repo = null;
        forgetRepo(path);
        this.history = freshHistory(); this.changes = freshChanges();
        this.folderProblem = { path, message: this.repoError || `${path} could not be opened as a worktree.` };
        cx.notify();
        return;
      }
      this.activateRepo(cx, repo, { gen, initial: true, worktree: true });
    });
  }

  storeDraft() {
    if (!this.repo) return;
    const subject = this.commitSubject.value(), body = this.commitBody.value();
    if (subject || body) this.drafts.set(this.repo.root, { subject, body });
    else this.drafts.delete(this.repo.root);
  }

  restoreDraft(root) {
    const draft = this.drafts.get(root);
    this.commitSubject.set_value(draft?.subject ?? "");
    this.commitBody.set_value(draft?.body ?? "");
  }

  saveSelections() {
    this.saveHistorySelection();
    this.saveChangesSelection();
  }

  // ---- view switching and refresh -------------------------------------

  setView(view, cx) {
    if (view !== "history" && view !== "changes") return;
    if (this.view === view) { cx.notify(); return; }
    this.view = view; this.pane = "list"; this.worktreesOpen = false;
    cx.notify();
    if (!this.repo) return;
    if (view === "history" && !this.history.loaded) cx.spawn(async (cx) => this.refreshHistory(cx, { refresh: true, quiet: false }));
    if (view === "changes" && !this.changes.loaded) cx.spawn(async (cx) => this.refreshChanges(cx, { refresh: true, initial: true, quiet: false }));
  }

  refreshAll(cx) {
    if (!this.repo) return;
    if (!this.validated) { this.lastMessage = "Validating the worktree…"; cx.notify(); return; }
    const gen = this.gen;
    this.loadWorktrees(cx, true);
    cx.spawn(async (cx) => {
      if (this.gen !== gen) return;
      if (this.view === "history") {
        await this.refreshHistory(cx, { refresh: true, quiet: Boolean(this.history.commits.length) });
        if (this.gen !== gen) return;
        await this.refreshChanges(cx, { refresh: true, quiet: Boolean(this.changes.entries.length), dirty: true });
      } else {
        await this.refreshChanges(cx, { refresh: true, quiet: Boolean(this.changes.entries.length), dirty: true });
        if (this.gen !== gen) return;
        await this.refreshHistory(cx, { refresh: true, quiet: Boolean(this.history.commits.length) });
      }
    });
  }

  // ---- rendering -------------------------------------------------------

  detailHeight() {
    return Math.max(150, Math.min(360, Math.round((this.height || 520) * 0.44)));
  }

  changesWidth() {
    return Math.max(220, Math.min(380, Math.round((this.width || 600) * 0.4)));
  }

  render(cx) {
    const t = theme(), mono = settings().font_family ?? "JetBrains Mono";
    if (this.checkingMode) {
      return v_flex().id("gitstave").size_full().bg(t.surface).text_color(t.foreground)
        .child(emptyState("Gitstave", "Checking the view.", t, { glyph: "graph" }));
    }
    return v_flex().id("gitstave").size_full().min_h(0).overflow_hidden().bg(t.surface)
      .text_color(t.foreground).text_size(11.5).track_focus(this.handle)
      .on_key_down((e, cx) => this.keyDown(e, cx))
      .on_mouse_down("left", (e, cx) => {
        this.lastMods = e.modifiers;
        if (!this.inputFocused) this.handle.focus();
        cx.notify();
      })
      .on_size_change((size, cx) => {
        const zoom = Number(settings().zoom) || 1;
        const width = size.width / zoom, height = size.height / zoom;
        const narrow = width < NARROW, wide = width >= WIDE;
        const noDate = width < NO_DATE, noCommit = width < NO_COMMIT;
        const changed = narrow !== this.narrow || wide !== this.wide || noDate !== this.noDate
          || noCommit !== this.noCommit || Math.abs(height - this.height) > 1;
        this.width = width; this.height = height; this.narrow = narrow; this.wide = wide;
        this.noDate = noDate; this.noCommit = noCommit;
        if (changed) cx.notify();
      })
      .child(this.header(t, cx))
      .when(this.worktreesOpen, (e) => e.child(this.worktreeMenu(t, cx)))
      .child(this.body(t, mono, cx))
      .child(this.footer(t));
  }

  worktreeSelector(t, cx, label) {
    return h_flex().id("gc-worktree").h(26).px(7).gap(5).min_w(0).items_center().rounded(6)
      .when(this.narrow, (e) => e.flex_1().max_w(170))
      .when(!this.narrow, (e) => e.max_w(260))
      .bg(this.worktreesOpen ? t.selected : t.raised).text_color(t.foreground).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        this.worktreesOpen = !this.worktreesOpen;
        // Refresh on open: a worktree added since the last poll must appear.
        if (this.worktreesOpen) this.loadWorktrees(cx, true);
        cx.notify();
      })
      .child(svg(icon("folder")).size(12).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().text_size(11.5).font_semibold().child(label))
      .child(div().text_size(9).text_color(t.dim).child("▾"));
  }

  header(t, cx) {
    const repo = this.repo;
    const target = this.switchingTo;
    const label = target ? baseName(target) : repo ? (repo.name ?? baseName(repo.root)) : "Gitstave";
    const branch = target ? "opening…" : repo ? (repo.branch || (repo.head ? `detached ${shortSha(repo.head)}` : "unborn")) : null;
    const changeCount = this.changes.fileCount;
    const selector = this.worktreeSelector(t, cx, label);
    const badge = branch
      ? branchBadge(branch, t, { color: laneColor(t, this.history.rows[this.historyIndex(repo?.head)]?.lane), detached: Boolean(repo?.head && !repo?.branch), maxWidth: this.narrow ? 108 : 240 })
      : null;
    const controls = [
      Boolean(repo) ? iconButton("gc-refresh", "refresh", null, (cx) => this.refreshAll(cx), t,
        { active: this.loading.history || this.loading.changes }) : null,
      this.overlay ? div().id("gc-close").h(24).px(7).rounded(5).text_size(14).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => closeOverlay(this.overlay)).child("×") : null,
    ];
    if (this.narrow) {
      // Two rows: the repository and its branch cannot share one 375 px line
      // with the tabs, so the tabs get their own row.
      return v_flex().flex_none().border_b(1).border_color(t.border)
        .child(h_flex().h(38).flex_none().px(7).gap(5).items_center()
          .child(svg(icon("graph")).size(14).flex_none().text_color(t.accent))
          .child(selector)
          .when(Boolean(badge), (e) => e.child(badge))
          .child(div().flex_1().min_w(0))
          .when(Boolean(controls[0]), (e) => e.child(controls[0]))
          .when(Boolean(controls[1]), (e) => e.child(controls[1])))
        .child(h_flex().h(30).flex_none().px(4).gap(3).items_center().border_t(1).border_color(t.border)
          .child(tab("gc-tab-history", "History", this.view === "history", (cx) => this.setView("history", cx), t))
          .child(tab("gc-tab-changes", "Changes", this.view === "changes", (cx) => this.setView("changes", cx), t, changeCount))
          .child(div().flex_1()));
    }
    return h_flex().h(42).flex_none().px(9).gap(6).items_center().border_b(1).border_color(t.border)
      .child(svg(icon("graph")).size(15).flex_none().text_color(t.accent))
      .child(selector)
      .when(Boolean(badge), (e) => e.child(badge))
      .child(div().w(6).flex_none())
      .child(tab("gc-tab-history", "History", this.view === "history", (cx) => this.setView("history", cx), t))
      .child(tab("gc-tab-changes", "Changes", this.view === "changes", (cx) => this.setView("changes", cx), t, changeCount))
      .child(div().flex_1().min_w(0))
      .when(Boolean(controls[0]), (e) => e.child(controls[0]))
      .when(Boolean(controls[1]), (e) => e.child(controls[1]));
  }

  worktreeMenu(t, cx) {
    const rows = this.worktrees.map((wt, i) => {
      const current = this.repo && samePath(wt.path, this.repo.root);
      return h_flex().id(`gc-wt-${i}`).h(34).flex_none().px(9).gap(7).items_center().cursor_pointer()
        .when(current, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.selectWorktree(wt.path, cx))
        .child(svg(icon(current ? "check" : "folder")).size(12).flex_none().text_color(current ? t.accent : t.muted))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(5).items_center().child(div().min_w(0).truncate().text_size(11).text_color(current ? t.accent : t.foreground).child(wt.name ?? baseName(wt.path)))
            .when(Boolean(wt.locked !== null && wt.locked !== false), (e) => e.child(div().text_size(9).text_color(t.blocked).child("locked")))
            .when(Boolean(wt.prunable !== null && wt.prunable !== false), (e) => e.child(div().text_size(9).text_color(t.ansi1).child("missing"))))
          .child(div().truncate().text_size(9.5).text_color(t.dim).child(wt.path)))
        .child(div().max_w(120).truncate().text_size(9.5).text_color(t.muted).child(wt.branch || (wt.detached ? `detached ${wt.short ?? ""}` : wt.bare ? "bare" : "")));
    });
    return v_flex().flex_none().max_h(260).border_b(1).border_color(t.border).bg(t.raised).py(3).overflow_y_scrollbar()
      .child(h_flex().h(26).px(9).gap(6).items_center().text_size(10)
        .child(div().text_color(t.dim).child(`Worktrees · ${this.worktrees.length}`))
        .child(div().flex_1())
        .child(div().text_size(9.5).text_color(t.dim).child(this.worktreesBusy ? "reading…" : "")))
      .when(this.worktrees.length === 0, (e) => e.child(div().px(10).py(8).text_size(10.5).text_color(t.dim).child("No worktrees found.")))
      .children(rows)
      .child(h_flex().id("gc-open-folder").h(30).px(9).gap(6).items_center().cursor_pointer().border_t(1).border_color(t.border)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.chooseFolder(cx))
        .child(svg(icon("folder")).size(11).flex_none().text_color(t.muted))
        .child(div().text_size(10.5).text_color(t.muted).child("Open another folder…")));
  }

  body(t, mono, cx) {
    if (this.switchingTo || (this.resolving && !this.repo)) {
      return emptyState(this.switchingTo ? `Opening ${baseName(this.switchingTo)}…` : "Finding repository…", "The cached view appears as soon as the worktree is resolved.", t, { glyph: "folder" });
    }
    if (!this.repo) {
      const problem = this.folderProblem;
      const title = problem?.path ? "No Git repository" : "No folder";
      const body = problem?.message ?? "Focus a terminal in a repository, or choose a folder to browse.";
      return v_flex().flex_1().min_h(0).items_center().justify_center().gap(10)
        .child(emptyState(title, body, t, { glyph: "folder", error: Boolean(problem?.path) }))
        .child(actionButton("gc-pick-folder", "Choose folder…", (cx) => this.chooseFolder(cx), t, { primary: true, glyph: "folder" }))
        .child(div().h(30));
    }
    return this.view === "history" ? renderHistory(this, t, mono, cx) : renderChanges(this, t, mono, cx);
  }

  footer(t) {
    const repo = this.repo;
    const read = this.view === "history" ? this.metrics.historyRead : this.metrics.changesRead;
    const first = this.metrics.firstRows ?? this.metrics.firstCached ?? this.metrics.firstUsable;
    const parts = [];
    if (read !== null && read !== undefined) parts.push(`read ${read}ms`);
    if (first !== null && first !== undefined) parts.push(`${this.metrics.firstCached !== null && this.metrics.firstRows === null ? "cached" : "first"} ${first}ms`);
    if (this.metrics.detailsRead) parts.push(`details ${this.metrics.detailsRead}ms`);
    if (this.metrics.diffRead) parts.push(`diff ${this.metrics.diffRead}ms`);
    if (this.metrics.refreshes) parts.push(`${this.metrics.refreshes} refresh${this.metrics.refreshes === 1 ? "" : "es"}`);
    const staged = this.changes.stagedCount ?? 0;
    return h_flex().h(24).flex_none().px(9).gap(8).items_center().border_t(1).border_color(t.border).text_size(9.5).text_color(t.dim)
      .when(Boolean(repo?.branch), (e) => e.child(div().truncate().text_color(t.muted).child(repo.branch)))
      .when(Boolean(repo && !repo.branch && repo.head), (e) => e.child(div().truncate().text_color(t.muted).child(`detached ${shortSha(repo.head)}`)))
      .when(Boolean(repo && !repo.head), (e) => e.child(div().text_color(t.muted).child("unborn")))
      .when(staged > 0, (e) => e.child(div().text_color(t.ansi2).child(`${staged} staged`)))
      .when(!this.validated, (e) => e.child(div().text_color(t.blocked).child(this.metrics.firstCached !== null ? "cached · validating" : "validating")))
      .when(this.writing, (e) => e.child(div().text_color(t.accent).child("writing…")))
      .when(Boolean(this.lastMessage), (e) => e.child(div().max_w(this.narrow ? 140 : 300).truncate().text_color(t.muted).child(this.lastMessage)))
      .child(div().flex_1())
      .when(parts.length > 0 && !this.narrow, (e) => e.child(metricText(parts.join(" · "), t)))
      .when(this.watch.healthy && !this.narrow, (e) => e.child(div().size(5).rounded(3).bg(t.ansi2)));
  }

  // ---- keyboard --------------------------------------------------------

  keyDown(e, cx) {
    const key = e.key;
    const ks = e.keystroke;
    if (this.inputFocused) {
      if (key === "escape") {
        this.commitSubject.blur(); this.commitBody.blur();
        this.inputFocused = false; this.handle.focus();
        cx.stop_propagation(); cx.notify();
      }
      return;
    }
    if (ks === "ctrl-r") { this.refreshAll(cx); cx.stop_propagation(); return; }
    if (ks === "ctrl-1" || ks === "ctrl-shift-h") { this.setView("history", cx); cx.stop_propagation(); return; }
    if (ks === "ctrl-2" || ks === "ctrl-shift-c") { this.setView("changes", cx); cx.stop_propagation(); return; }
    if (key === "escape") {
      if (this.worktreesOpen) { this.worktreesOpen = false; cx.notify(); }
      else if (this.view === "history" && this.history.diff) { this.closeCommitDiff(); cx.notify(); }
      else if (this.view === "history" && this.history.selected) { this.closeDetails(); cx.notify(); }
      else if (this.view === "changes" && this.changes.diff) {
        if (this.narrow && this.pane === "detail") this.pane = "list";
        else { this.changes.diff = null; this.changes.diffKey = null; this.changes.diffSignature = null; }
        cx.notify();
      }
      else if (this.view === "changes" && this.changes.selected.size) { this.clearChangeSelection(cx); }
      else if (this.overlay) closeOverlay(this.overlay);
      cx.stop_propagation();
      return;
    }
    if (this.narrow && (key === "backspace" || (e.modifiers.platform && key === "["))) {
      if (this.pane === "detail") { this.pane = "list"; cx.notify(); cx.stop_propagation(); }
      return;
    }
    if (this.view === "history") this.historyKey(e, cx); else this.changesKey(e, cx);
  }

  historyKey(e, cx) {
    const key = e.key;
    if (this.narrow && this.pane === "detail") {
      if (key === "escape" || key === "backspace") { this.pane = "list"; cx.notify(); cx.stop_propagation(); return; }
    }
    if (key === "arrowdown") { this.moveHistory(1, cx); cx.stop_propagation(); return; }
    if (key === "arrowup") { this.moveHistory(-1, cx); cx.stop_propagation(); return; }
    if (key === "pagedown") { this.moveHistory(10, cx); cx.stop_propagation(); return; }
    if (key === "pageup") { this.moveHistory(-10, cx); cx.stop_propagation(); return; }
    if (key === "home") { this.firstHistory(cx); cx.stop_propagation(); return; }
    if (key === "end") { this.lastHistory(cx); cx.stop_propagation(); return; }
    if (key === "enter") {
      if (!this.history.selected) this.firstHistory(cx);
      else if (this.narrow) this.pane = "detail";
      else if (!this.history.diff) {
        const file = this.history.details?.files?.[0];
        if (file) this.openCommitDiff(cx, file);
      }
      this.handle.focus(); cx.stop_propagation(); cx.notify(); return;
    }
  }

  changesKey(e, cx) {
    const key = e.key;
    const plain = !e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt;
    if (this.narrow && this.pane === "detail" && (key === "escape" || key === "backspace")) {
      this.pane = "list"; cx.notify(); cx.stop_propagation(); return;
    }
    if (key === "arrowdown") { this.moveChanges(1, cx); cx.stop_propagation(); return; }
    if (key === "arrowup") { this.moveChanges(-1, cx); cx.stop_propagation(); return; }
    if (key === "pagedown") { this.moveChanges(10, cx); cx.stop_propagation(); return; }
    if (key === "pageup") { this.moveChanges(-10, cx); cx.stop_propagation(); return; }
    if (key === "home") { this.firstChange(cx); cx.stop_propagation(); return; }
    if (key === "end") { this.lastChange(cx); cx.stop_propagation(); return; }
    if (key === " " && plain) { this.togglePrimarySelection(cx); cx.stop_propagation(); return; }
    if (key === "enter") {
      if (this.changes.primary) {
        const entry = this.findChangeEntry(this.changes.primary);
        if (entry) this.openChangeDiff(cx, entry);
      } else this.firstChange(cx);
      if (this.narrow) this.pane = "detail";
      this.handle.focus(); cx.stop_propagation(); cx.notify(); return;
    }
    if (key === "s" && plain) { this.stageSelected(cx); cx.stop_propagation(); return; }
    if (key === "u" && plain) { this.unstageSelected(cx); cx.stop_propagation(); return; }
    if (key === "c" && plain) { this.commitSubject.focus(); cx.stop_propagation(); return; }
  }

  async close(_cx) {
    this.closed = true;
    this.gen++;
    this.watch.cancel();
    try { this.historyScroll.release(); } catch {}
    try { this.filesScroll.release(); } catch {}
    try { this.commitFilesScroll.release(); } catch {}
    try { this.commitDiffScroll.release(); } catch {}
    try { this.changeDiffScroll.release(); } catch {}
    try { this.commitSubject.release(); } catch {}
    try { this.commitBody.release(); } catch {}
    this.writeQueues.clear();
  }
}


