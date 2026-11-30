// Controller and frame for the Gitstave. One instance owns the selected
// worktree, the cached history and changes snapshots, the folder watches, and
// the keyboard focus. Views under ui/ only draw what this object exposes.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, VirtualListScrollHandle, InputState, TextareaState, Input } from "gpui-base";
import {
  checking, closeOverlay, focused, nextCommand, notify, panes, pickFolder, props, settings, spaces, run, commands,
  window as hostWindow,
} from "herdr";
import {
  resolveRepo, listWorktrees, historySnapshot, historyPage, commitDetails, commitDiff,
  compareDetails, compareDiff, commitAncestor, commitAvailable, rebaseRange,
} from "../history.js";
import { readChanges, changeDiff, writeChanges, writeDiffLines, writeCommitAction } from "../changes.js";
import { runRemote } from "../git.js";
import { icon } from "./icons.js";
import { WatchManager } from "../watch.js";
import {
  cachedChanges, cachedWorktrees, forgetRepo, hydrate, historySelection, patchChanges, patchHistorySelection,
  putChanges, putHistory, putWorktrees, rememberRepo, rememberedRepo, sharedHistory, sharedHistoryFor,
} from "./cache.js";
import { actionButton, branchBadge, chip, emptyState, metricText, tab } from "./chrome.js";
import { laneColor } from "./lanes.js";
import { renderHistory } from "./history-view.js";
import { ROW, DETAIL_DIVIDER_H, DETAIL_MIN_H, GRAPH_MIN_ROWS, HISTORY_CHROME_H } from "./history-view.js";
import { renderChanges, DIFF_ROW, DIFF_BUTTON_RIGHT, DIFF_BUTTON_GAP, DIFF_BUTTON_H, DIFF_BUTTON_TOP_PAD } from "./changes-view.js";
import { parseDiffRows, diffWidth, decorateDiffRows, decoPending } from "./diff-rows.js";
import { loadTheme, resolveTheme, appAppearance, refreshTheme } from "./theme.js";
import { followFileIcons } from "./file-icons.js";

const NARROW = 620, WIDE = 740;
// Fixed columns leave in this order as the list gets narrower: the date needs
// the most room, then the short hash. Below NO_COMMIT the row is graph plus
// description (with the hash folded into the description).
const NO_DATE = 560, NO_COMMIT = 470;
const CHANGE_CLICK_DELAY = 550;

const REF_ORDER = { detached: 0, branch: 0, tag: 1, remote: 2 };
const REMOTE_ACTIONS = {
  fetch: { label: "Fetch", glyph: "rotate-cw" },
  pull: { label: "Pull", glyph: "arrow-down" },
  push: { label: "Push", glyph: "arrow-up" },
};

const norm = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const samePath = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
const baseName = (p) => { const parts = norm(p).split("/"); return parts[parts.length - 1] || norm(p); };
const shortSha = (sha) => String(sha ?? "").slice(0, 8);
// The open diff's hunk spans, keyed by the rows array they were read from.
const diffHunksCache = new WeakMap();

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
    // The ordered comparison pair, tracked by full commit id: from is the
    // first selected commit, to the second. `compare` is the loaded range
    // between them; `compareKey` orders concurrent reads.
    pair: null, compare: null, compareKey: null, compareLoading: false, compareError: null,
  };
}

function freshChanges() {
  return {
    snapshot: null, entries: [], groups: { unstaged: [], staged: [], conflicts: [] }, conflicts: [],
    selected: new Set(), primary: null, diff: null, diffKey: null, diffSignature: null, diffLoading: false,
    error: null, loaded: false, fileCount: 0, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictCount: 0,
    operation: null, canCommit: false, commitBlock: null, review: null, detached: false, unborn: false,
    branch: null, head: null, upstream: null, ahead: 0, behind: 0,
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
  const parts = [
    raw?.head ?? "", raw?.branch ?? "", raw?.upstream ?? "", raw?.ahead ?? 0, raw?.behind ?? 0,
    raw?.operation?.name ?? raw?.operation ?? "", raw?.review?.staged ?? "",
  ];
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
    this.colors = resolveTheme(undefined, appAppearance());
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
    this.remoteOpen = false; this.remoteBusy = null;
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
    this.lastMessage = null; this.commitError = null;
    this.changePress = null; this.lastChangeClick = null;
    this.changeFilesCollapsed = false;
    this.changeFilesWidth = null;
    this.changeFilesDrag = false;
    // The rows container's size (logical pixels, from its on_size_change) and
    // the pill a press is currently on — see diffButtonAt and diffPressed.
    this.diffViewport = null;
    this.diffButtonPress = null;
    // The collapsed folder rows of the Changes list, by row key, and the toggle
    // the click that opened a double-click pair made (the pair's second click
    // puts the folder back before it stages).
    this.changeFoldersCollapsed = new Set();
    this.lastFolderToggle = null;
    // The open diff's pointer state: the hovered hunk's row span, the press
    // that may become a dragged line selection, the finished selection, the
    // discard confirmation a floating button opened, and the scroll offset
    // the window observer last saw (a scrollbar drag gives no other signal).
    this.diffHover = null;
    this.diffDrag = null;
    this.diffSelect = null;
    this.discardAsk = null;
    this.diffScrollSeen = null;
    this.changesFingerprint = ""; this.changesRoot = null;
    this.changeDiffEpoch = 0; this.changeDiffBusy = null; this.changeDiffAgain = false;
    this.pane = "list";
    this.watch = new WatchManager();
    this.historyTimer = false; this.changesTimer = false; this.worktreesTimer = false;
    this.pendingChangesDirty = false;
    this.detailsTimer = false;
    this.detailsSeq = 0; this.commitDiffSeq = 0; this.changeDiffSeq = 0; this.compareSeq = 0;
    // The measured History content area (logical pixels, from the body's
    // on_size_change) with the split's own state: the user's preferred drawer
    // height and the press that owns a divider drag.
    this.historyViewport = null;
    this.historyDetailPref = null;
    this.historyDrag = false;
    // The right-click row menu and the dialog one of its actions opened.
    this.rowMenu = null;
    this.rowAsk = null;
    this.rowInput = null;
    this.metrics = { openAt: this.openAt, firstRows: null, firstCached: null, firstUsable: null,
      historyRead: null, changesRead: null, detailsRead: null, diffRead: null, refreshes: 0 };

    const uid = Math.random().toString(36).slice(2);
    this.ids = {
      history: `gc-history-${uid}`, files: `gc-files-${uid}`, changeDiff: `gc-change-diff-${uid}`,
      commitFiles: `gc-commit-files-${uid}`, commitDiff: `gc-commit-diff-${uid}`,
      compareFiles: `gc-compare-files-${uid}`,
    };
    this.handle = cx.focus_handle();
    this.historyScroll = VirtualListScrollHandle.new();
    this.filesScroll = VirtualListScrollHandle.new();
    this.commitFilesScroll = VirtualListScrollHandle.new();
    this.commitDiffScroll = VirtualListScrollHandle.new();
    this.changeDiffScroll = VirtualListScrollHandle.new();
    this.compareFilesScroll = VirtualListScrollHandle.new();
    this.commitSubject = InputState.new({ placeholder: "Commit subject" });
    this.commitBody = TextareaState.new({ placeholder: "Description", rows: 2 });
    for (const field of [this.commitSubject, this.commitBody]) {
      field.on("focus", () => { this.inputFocused = true; });
      field.on("blur", () => { this.inputFocused = false; });
    }
    this.commitSubject.on("submit", (_e, _cx) => this.commitBody.focus());
    this.commitBody.on("submit", (_e, cx) => this.commit(cx));
    this.inputFocused = false;

    if (this.checkingMode) return;

    cx.spawn(async (cx) => {
      const colors = await loadTheme();
      if (this.closed) return;
      this.colors = colors;
      cx.notify();
    });
    // Better Icons' file pictures for the Changes rows: loaded once here, then
    // reread whenever that mod's folder changes, so installing it needs no
    // restart. The rows fall back to this mod's own glyphs without it.
    followFileIcons(this, cx);
    this.space = this.spaceContext();
    const path = this.space.machine ? null : props()?.folder || this.space.path;
    const primed = this.bootstrap(path);
    this.openPath(cx, path, { initial: true, primed });
    if (primed) this.primeCached(cx);
    cx.timer.every(10000, (cx) => this.poll(cx));
    // A wheel scroll hits the load-more row without any other event, so a
    // short pump converts the builder's flag into a fetch from a task context.
    // The same tick follows a Herdr theme switch: when the window's palette
    // no longer matches the app's lightness, re-resolve and repaint, so a
    // dark/light switch never needs a reload of the mod.
    cx.timer.every(1000, (cx) => {
      if (!this.closed) {
        const colors = refreshTheme();
        if (colors) { this.colors = colors; cx.notify(); }
      }
      if (!this.syncSpace(cx)) this.pumpMore(cx);
      this.pumpDeco(cx);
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

  current(gen, root) {
    return !this.closed && this.gen === gen && Boolean(this.repo) && samePath(this.repo.root, root);
  }

  resetLoads() {
    this.rowMenu = null;
    this.dismissCommitDialog();
    this.historyDrag = false;
    this.historyBusy = false; this.historyAgain = false; this.historySeq++;
    this.changesBusy = false; this.changesAgain = false; this.changesAgainDirty = false; this.changesSeq++;
    this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
    this.worktreesBusy = false; this.worktreesAgain = false;
    this.loading = { history: false, changes: false };
    this.detailsSeq++; this.commitDiffSeq++; this.changeDiffSeq++; this.compareSeq++;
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
    this.remoteOpen = false;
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
    const standardGitDir = `${norm(repo.root)}/.git`;
    if (repo.gitDir && !samePath(repo.gitDir, standardGitDir)) dirs.push({ path: repo.gitDir, scope: "git" });
    if (repo.commonDir && !samePath(repo.commonDir, repo.gitDir) && !samePath(repo.commonDir, standardGitDir)
      && !inside(repo.commonDir, repo.gitDir)) dirs.push({ path: repo.commonDir, scope: "shared" });
    this.watch.start(cx, dirs, {
      changes: (cx) => this.queueChanges(cx, true),
      refs: (cx) => { this.queueHistory(cx); this.queueChanges(cx, true); this.queueWorktrees(cx); },
      meta: (cx) => this.queueWorktrees(cx),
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
    // Reconcile even with a running watch: a dropped event can leave Git
    // status or a same-status diff stale.
    if (!this.watch.healthy) this.startWatches(cx);
    this.queueHistory(cx);
    this.queueChanges(cx, this.view === "changes");
    if (this.worktreesOpen) this.queueWorktrees(cx);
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
    const wasLoading = !opts.quiet || !this.history.loaded;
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
      const pair = this.history.pair;
      if (pair) {
        const ends = [pair.from, pair.to].filter(Boolean);
        const available = await Promise.all(ends.map((sha) =>
          this.historyIndex(sha) >= 0 || commitAvailable(root, sha)));
        if (!this.current(gen, root) || this.scope !== scope) return;
        if (this.history.pair === pair && available.includes(false)) {
          const keep = ends[available.indexOf(true)];
          this.closeDetails();
          if (keep) this.selectCommit(keep, cx);
        }
      }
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
    if (!this.history.pair?.to && this.history.diffKey && this.history.diff && this.history.details?.sha !== selected) {
      this.history.diff = null; this.history.diffKey = null;
    }
  }

  setScope(scope, cx) {
    if (scope === this.scope) { cx.notify(); return; }
    this.saveHistorySelection();
    this.scope = scope;
    this.detailsSeq++; this.commitDiffSeq++; this.compareSeq++;
    this.rowMenu = null;
    this.dismissCommitDialog();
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

  // A big diff's decoration is sliced — see diff-rows.js — so no render can
  // outrun the host's script budget; every render advances one slice, and a
  // tick with slices left drains the rest in its own budget so the colouring
  // finishes without waiting for the pointer to cause renders.
  pumpDeco(cx) {
    if (this.closed || this.checkingMode) return;
    const deadline = Date.now() + 120;
    let advanced = false;
    for (const d of [this.changes.diff, this.history.diff]) {
      const rows = d?.rows;
      if (!Array.isArray(rows) || !rows.length || d.loading) continue;
      while (decoPending(rows, d.path)) {
        decorateDiffRows(rows, d.path);
        advanced = true;
        if (Date.now() >= deadline) break;
      }
    }
    if (advanced) cx.notify();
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
    const mods = this.lastMods;
    this.lastMods = null;
    if (mods?.control || mods?.platform) { this.controlCommitClicked(key, cx); return; }
    // A normal click goes back to one selected commit: the pair, if any, is
    // dropped and the parent-based drawer returns.
    this.selectCommit(key, cx);
  }

  // Ctrl+click builds the ordered comparison pair. With no pair yet the first
  // pick becomes From (and in a one-pane layout the graph stays visible);
  // the second completes the pair and opens the comparison. Ctrl+clicking
  // either end of a pair removes it; a third row replaces the second pick.
  controlCommitClicked(hash, cx) {
    const h = this.history;
    if (this.historyIndex(hash) < 0) return;
    const pair = h.pair;
    if (pair?.to) {
      if (hash === pair.from) {
        h.pair = { from: pair.to, to: null };
        this.resetCompareState();
        this.selectCommit(pair.to, cx, { immediate: false, keepPair: true });
        return;
      }
      if (hash === pair.to) {
        h.pair = { from: pair.from, to: null };
        this.resetCompareState();
        this.selectCommit(pair.from, cx, { immediate: false, keepPair: true });
        return;
      }
      h.pair = { from: pair.from, to: hash };
      h.selected = hash;
      this.openComparison(cx);
      return;
    }
    if (pair?.from) {
      if (hash === pair.from) {
        // Ctrl+click the only pick: the comparison is cancelled entirely.
        this.clearPairState();
        this.closeDetails();
        cx.notify();
        return;
      }
      h.pair = { from: pair.from, to: hash };
      h.selected = hash;
      this.openComparison(cx);
      return;
    }
    if (hash === h.selected) {
      this.closeDetails();
      cx.notify();
      return;
    }
    if (h.selected) {
      h.pair = { from: h.selected, to: hash };
      h.selected = hash;
      this.openComparison(cx);
      return;
    }
    // No selection: the first pick, kept visible in one-pane layouts.
    h.pair = { from: hash, to: null };
    h.selected = hash;
    this.saveHistorySelection();
    this.scheduleDetails(cx, true);
    cx.notify();
  }

  resetCompareState() {
    const h = this.history;
    h.compare = null; h.compareKey = null; h.compareLoading = false; h.compareError = null;
  }

  clearPairState() {
    this.compareSeq++;
    this.history.pair = null;
    this.resetCompareState();
  }

  // The pair is complete: show the comparison (one pane switches to it) and
  // read the changed-file list, keyed by the ordered pair so a stale read can
  // never replace a newer one.
  openComparison(cx) {
    this.detailsSeq++;
    this.history.parent = null;
    this.history.details = null;
    this.history.detailsKey = null;
    this.history.detailsLoading = false;
    this.closeCommitDiff();
    this.saveHistorySelection();
    if (this.historyOnePane()) this.pane = "detail";
    this.loadComparison(cx);
    cx.notify();
  }

  loadComparison(cx) {
    const repo = this.repo, pair = this.history.pair;
    if (!repo || !pair?.from || !pair.to) return;
    const key = `${pair.from}|${pair.to}`;
    if (this.history.compareKey === key && this.history.compare) return;
    const gen = this.gen, root = repo.root;
    const seq = ++this.compareSeq;
    this.history.compareKey = key;
    this.history.compare = null;
    this.history.compareLoading = true;
    this.history.compareError = null;
    if (this.view === "history") cx.notify();
    cx.spawn(async (cx) => {
      try {
        const compare = await compareDetails(repo, pair.from, pair.to);
        if (!this.current(gen, root) || this.compareSeq !== seq
          || this.history.pair?.from !== pair.from || this.history.pair?.to !== pair.to) return;
        this.history.compare = compare;
        this.history.compareLoading = false;
        cx.notify();
      } catch (e) {
        if (!this.current(gen, root) || this.compareSeq !== seq
          || this.history.pair?.from !== pair.from || this.history.pair?.to !== pair.to) return;
        this.history.compareLoading = false;
        this.history.compareError = String(e?.message ?? e);
        this.lastMessage = this.history.compareError;
        cx.notify();
      }
    });
  }

  compareFileClicked(key, cx) {
    const file = this.history.compare?.files?.find((f) => f.path === key);
    if (file) this.openCompareDiff(cx, file);
  }

  openCompareDiff(cx, file) {
    const repo = this.repo, pair = this.history.pair;
    if (!repo || !pair?.from || !pair.to || !file) return;
    const key = `${pair.from}|${pair.to}|${file.path}`;
    if (this.history.diffKey === key && this.history.diff) return;
    const old = this.history.diff;
    this.history.diffKey = key;
    this.history.diff = old?.path === file.path ? { ...old, loading: true } : { path: file.path, rows: [], loading: true, add: 0, del: 0 };
    this.history.diffLoading = true;
    const gen = this.gen, root = repo.root, seq = ++this.commitDiffSeq;
    if (this.historyOnePane()) this.pane = "detail";
    cx.notify();
    cx.spawn(async (cx) => {
      const started = Date.now();
      try {
        const diff = await compareDiff(repo, pair.from, pair.to, file);
        if (!this.current(gen, root) || this.commitDiffSeq !== seq || this.history.diffKey !== key) return;
        this.history.diff = { ...diff, width: diffWidth(diff.rows ?? []) };
        this.history.diffLoading = false;
        this.metrics.diffRead = Date.now() - started;
        try { this.commitDiffScroll.scroll_to_item(0); } catch {}
        cx.notify();
      } catch (e) {
        if (!this.current(gen, root) || this.commitDiffSeq !== seq || this.history.diffKey !== key) return;
        this.history.diff = { path: file.path, rows: [], note: String(e?.message ?? e), loading: false };
        this.history.diffLoading = false;
        this.lastMessage = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  // Back to a single selection: the To commit becomes the selected one and
  // its parent-based drawer (with the merge-parent picker) returns.
  clearPairToSingle(cx) {
    const pair = this.history.pair;
    this.clearPairState();
    const keep = pair?.to ?? pair?.from ?? null;
    if (keep) this.selectCommit(keep, cx);
    cx.notify();
  }

  selectCommit(hash, cx, opts = {}) {
    if (!hash) return;
    if (!opts.keepPair) this.clearPairState();
    const index = this.historyIndex(hash);
    if (this.history.selected !== hash) {
      this.history.selected = hash;
      this.history.parent = null;
      this.history.details = null;
      this.history.detailsKey = null;
      this.history.diff = null;
      this.history.diffKey = null;
    }
    if (this.historyOnePane()) this.pane = "detail";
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
    if (!repo || !sha || this.history.pair?.to) return;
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
    if (this.historyOnePane()) this.pane = "detail";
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
    if (this.historyOnePane()) this.pane = "detail";
  }

  closeDetails() {
    this.history.parent = null; this.history.selected = null; this.history.details = null; this.history.detailsKey = null;
    this.history.diff = null; this.history.diffKey = null;
    this.clearPairState();
    this.pane = "list";
    this.saveHistorySelection();
  }

  backToList() { this.pane = "list"; }

  // ---- the resizable split --------------------------------------------
  //
  // The History body is one measured box: its height (minus the fixed scope
  // toolbar and column header) is what the divider drag splits, and what
  // decides whether both panes fit at all. The preference is the user's
  // dragged height; every render re-clamps it against the room there
  // actually is, so a shrunken pane stays usable and a regrown one restores
  // the chosen split.

  measureHistoryArea(size, cx) {
    const zoom = Number(settings().zoom) || 1;
    const width = size.width / zoom, height = size.height / zoom;
    const had = this.historyViewport;
    if (had && Math.abs(had.width - width) < 1 && Math.abs(had.height - height) < 1) return;
    this.historyViewport = { width, height };
    if (this.historyOnePane()) this.historyDrag = false;
    cx.notify();
  }

  historySplitHeight() {
    const height = Number(this.historyViewport?.height);
    return Number.isFinite(height) && height > 0 ? height - HISTORY_CHROME_H : null;
  }

  // The one-pane fallback: narrow layouts, or too little height for the graph
  // minimum (three commit rows) beside the drawer minimum.
  historyOnePane() {
    if (this.narrow) return true;
    const split = this.historySplitHeight();
    if (split == null) return false;
    return split < DETAIL_DIVIDER_H + GRAPH_MIN_ROWS * ROW + DETAIL_MIN_H;
  }

  historyDetailPx() {
    const pref = this.historyDetailPref ?? this.detailHeight();
    const split = this.historySplitHeight();
    if (split == null) return Math.max(DETAIL_MIN_H, Math.min(360, pref));
    const max = split - DETAIL_DIVIDER_H - GRAPH_MIN_ROWS * ROW;
    if (max < DETAIL_MIN_H) return DETAIL_MIN_H;
    return Math.max(DETAIL_MIN_H, Math.min(pref, max));
  }

  // One press of the divider owns the whole gesture: window moves follow the
  // drag even after the pointer has left the divider or the pane, clamping at
  // both ends, and the first move without the left button ends it.
  dragHistoryDivider(e, cx) {
    if (!this.historyDrag) return;
    if (e?.pressed_button !== "left") { this.historyDrag = false; cx.notify(); return; }
    const y = Number(e?.local_position?.y) / (Number(settings().zoom) || 1);
    const height = Number(this.historyViewport?.height);
    if (!Number.isFinite(y) || !Number.isFinite(height) || height <= 0) return;
    const max = height - HISTORY_CHROME_H - DETAIL_DIVIDER_H - GRAPH_MIN_ROWS * ROW;
    if (max < DETAIL_MIN_H) return;
    // The pointer names the divider's place inside the measured body; the
    // drawer takes everything below it.
    this.historyDetailPref = Math.max(DETAIL_MIN_H, Math.min(max, height - y - DETAIL_DIVIDER_H));
    cx.notify();
  }

  // ---- the row menu ----------------------------------------------------

  // The row event supplies its full ID, then the bubbling press on the
  // History body positions the popup in the same coordinates it is drawn in.
  openRowMenu(key, _event, cx) {
    if (this.checkingMode || !this.repo || this.rowAsk) return;
    this.rowMenu = null;
    const index = this.historyIndex(key);
    const commit = this.history.commits[index];
    if (!commit) { cx.notify(); return; }
    this.handle.focus();
    const repo = this.repo;
    const sources = (commit.refs ?? []).filter((ref) => ref.kind === "remote"
      || (ref.kind === "branch" && ref.name !== repo.branch));
    this.rowMenu = {
      sources, hash: commit.hash, short: commit.short ?? commit.hash.slice(0, 8), subject: commit.subject,
      parents: commit.parents ?? [], merge: commit.parents.length > 1,
      gen: this.gen, root: this.repo.root,
      head: this.repo.head ?? null, branch: this.repo.branch ?? null,
      rebaseCheck: Boolean(this.repo.head), canRebase: false,
      anchor: { left: 4, top: 4 },
    };
    cx.notify();
    // The rebase item needs a proper ancestor of the current tip: one cheap
    // read, started here, lights the item up (or keeps it inert).
    const menu = this.rowMenu;
    if (repo.branch && repo.head && commit.hash !== repo.head) {
      const hash = commit.hash, head = repo.head;
      cx.spawn(async (cx) => {
        const ok = await commitAncestor(repo, hash, head).catch(() => false);
        if (this.rowMenu === menu) {
          this.rowMenu.rebaseCheck = false;
          this.rowMenu.canRebase = ok;
          cx.notify();
        }
      });
    }
  }

  positionRowMenu(event, cx) {
    if (!this.rowMenu || !event.local_position) return;
    const zoom = Number(settings().zoom) || 1;
    const { width, height } = this.historyViewport ?? { width: this.width, height: this.height };
    const x = event.local_position.x / zoom, y = event.local_position.y / zoom;
    const left = Math.max(4, Math.min(x, width - 246 - 4));
    const top = Math.max(4, y + 240 <= height - 4 ? y : Math.min(y, height - 4) - 240);
    this.rowMenu.anchor = { left, top };
    cx.notify();
  }

  // The menu's commands in their groups. Merge is shown only on a branch and
  // only when a different local or remote-tracking ref names this commit;
  // rebase is inert until the ancestry read says the commit is a proper
  // ancestor of the tip (or the host cannot launch the editor's terminal).
  rowMenuItems() {
    const m = this.rowMenu;
    if (!m) return [];
    const groups = [[
      { id: "branch", label: "New branch…", glyph: "branch" },
      { id: "tag", label: "New tag…", glyph: "tag" },
    ]];
    if (m.branch && m.sources.length && m.hash !== m.head) {
      groups.push([{ id: "merge", label: `Merge into ${m.branch}…`, glyph: "merge" }]);
    }
    groups.push([
      { id: "rebase", label: "Interactive rebase to here…", glyph: "rotate-cw",
        disabled: m.rebaseCheck || !m.canRebase || !this.canLaunchTerminal() },
      { id: "reset", label: "Reset to here…", glyph: "back", danger: true },
    ]);
    groups.push([
      { id: "cherry", label: "Cherry pick commit…", glyph: "commit" },
      { id: "checkout", label: "Checkout commit…", glyph: "check" },
      { id: "revert", label: "Revert commit…", glyph: "trash", danger: true },
    ]);
    return groups;
  }

  // Only a host that can start a terminal may take the interactive rebase.
  canLaunchTerminal() {
    return commands().some((command) => command.name === "terminal.open"
      && ["folder", "argv", "place"].every((key) => command.args.some((arg) => arg.name === key)));
  }

  dismissCommitDialog() {
    this.rowInput?.release();
    this.rowInput = null;
    this.rowAsk = null;
  }

  menuAction(id, cx) {
    const m = this.rowMenu;
    if (!m) return;
    this.rowMenu = null;
    const base = {
      kind: id, hash: m.hash, short: m.short, subject: m.subject,
      gen: m.gen, root: m.root, head: m.head, branch: m.branch,
      merge: m.merge,
      error: null, busy: false, conflicted: false,
    };
    if (id === "branch" || id === "tag") {
      this.rowInput = InputState.new({ placeholder: id === "branch" ? "Branch name" : "Tag name" });
      this.rowInput.on("submit", (_e, eventCx) => this.commitAskExec(eventCx));
      this.rowAsk = { ...base, name: "" };
      try { this.rowInput.focus(); } catch {}
    } else if (id === "merge") {
      this.rowAsk = { ...base, sources: m.sources, source: m.sources[0] ?? null };
    } else if (id === "rebase") {
      if (!m.canRebase || !this.canLaunchTerminal()) { cx.notify(); return; }
      this.rowAsk = { ...base, replay: null, replayLoading: true, replayError: null, canRebase: m.canRebase };
      const ask = this.rowAsk, repo = this.repo;
      cx.spawn(async (cx) => {
        let replay = null, error = null;
        try { replay = await rebaseRange(repo, m.hash, m.head); }
        catch (e) { error = String(e?.message ?? e); }
        if (this.rowAsk === ask) {
          this.rowAsk.replay = replay;
          this.rowAsk.replayLoading = false;
          this.rowAsk.replayError = error;
          cx.notify();
        }
      });
    } else if (id === "reset") {
      this.rowAsk = { ...base, mode: "mixed", hardAsk: false };
    } else {
      // cherry / checkout / revert; a merge commit asks for its mainline.
      this.rowAsk = { ...base, mainline: null, parentsInfo: m.parents.map((sha) => ({ sha, short: shortSha(sha) })) };
      if (m.merge && (id === "cherry" || id === "revert")) {
        const ask = this.rowAsk, repo = this.repo;
        cx.spawn(async (cx) => {
          try {
            const details = await commitDetails(repo, m.hash);
            if (this.rowAsk === ask) {
              this.rowAsk.parentsInfo = details.parents ?? [];
              cx.notify();
            }
          } catch {}
        });
      }
    }
    cx.notify();
  }

  // One menu action, after the dialog's confirmation. The worktree, HEAD and
  // source ref are rechecked against what the menu captured — here against
  // the on-screen state, and again inside writeCommitAction against Git —
  // before anything runs; the write rides the same per-worktree queue as
  // stage/unstage/commit, so Changes edits and row actions cannot interleave.
  commitAskExec(cx) {
    const ask = this.rowAsk;
    if (!ask || ask.busy || ask.conflicted) return;
    if (ask.kind === "reset" && ask.mode === "hard" && !ask.hardAsk) return;
    if ((ask.kind === "cherry" || ask.kind === "revert") && ask.merge && !ask.mainline) return;
    const repo = this.repo;
    if (!repo) return;
    if (!this.current(ask.gen, ask.root)) {
      ask.error = "The worktree changed under the menu. Open the row again.";
      cx.notify();
      return;
    }
    if (this.repo.branch !== ask.branch || (this.repo.head ?? null) !== (ask.head ?? null)) {
      ask.error = `HEAD moved since the menu opened (${shortSha(ask.head)} → ${shortSha(this.repo.head)}). Review the row and try again.`;
      cx.notify();
      return;
    }
    const plan = { sha: ask.hash, head: ask.head, branch: ask.branch };
    if (ask.kind === "branch" || ask.kind === "tag") {
      const name = String(this.rowInput?.value() ?? "").trim();
      if (!name) { ask.error = "Enter a name."; cx.notify(); return; }
      plan.name = name;
    }
    if (ask.kind === "merge") {
      const source = ask.source;
      if (!source) return;
      plan.ref = (source.kind === "remote" ? "refs/remotes/" : "refs/heads/") + source.name;
    }
    if (ask.kind === "reset") plan.mode = ask.mode ?? "mixed";
    if ((ask.kind === "cherry" || ask.kind === "revert") && ask.mainline != null) plan.mainline = ask.mainline;

    if (ask.kind === "rebase" && (!ask.canRebase || !ask.replay?.length || !this.canLaunchTerminal())) return;
    const action = ask.kind === "cherry" ? "cherry-pick" : ask.kind;
    const root = repo.root, gen = this.gen;
    ask.busy = true;
    ask.error = null;
    this.pendingWrites++;
    this.writing = true;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const current = () => this.current(gen, root) && this.rowAsk === ask;
    const openRebase = () => run("terminal.open", {
      place: "tab", folder: root, argv: ["git", "rebase", "-i", "--rebase-merges", ask.hash],
    });
    const task = prior.catch(() => {}).then(() => writeCommitAction(repo, action, plan, current, openRebase));
    this.writeQueues.set(root, task.catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, code: "git-error", message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (this.closed) return;
      if (!this.current(gen, root)) return;
      // Any diff read that started before this write may hold pre-write data.
      this.changeDiffEpoch++;
      const ok = Boolean(result?.ok);
      if (ok) {
        if (this.rowAsk === ask) this.dismissCommitDialog();
        this.lastMessage = result?.message || (({
          branch: `Branched ${plan.name} at ${ask.short}.`,
          tag: `Tagged ${plan.name} at ${ask.short}.`,
          merge: `Merged ${plan.ref ?? ask.short} into ${ask.branch ?? "HEAD"}.`,
          reset: `Reset ${ask.branch ?? "HEAD"} to ${ask.short} (--${plan.mode}).`,
          "cherry-pick": `Cherry-picked ${ask.short}.`,
          checkout: `Checked out ${ask.short} (detached HEAD).`,
          revert: `Reverted ${ask.short}.`,
        })[action] ?? "Done.");
      } else if (result?.code === "conflict") {
        // Git stopped on conflicts and left its operation state behind: say
        // so, and leave the dialog open pointing at the worktree.
        ask.busy = false;
        ask.conflicted = true;
        ask.error = `${result.message} (${result.changes?.operation?.label ?? "Git operation"} in progress). Resolve, continue or abort it in the worktree — the Changes tab shows its state.`;
        this.lastMessage = result.message;
      } else {
        ask.busy = false;
        ask.error = result?.message ?? "The action failed.";
        this.lastMessage = ask.error;
      }
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { initial: false });
      else this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      // HEAD, refs and the worktree list all moved: re-read them too.
      this.refreshHistory(cx, { refresh: true, quiet: true });
      this.loadWorktrees(cx, true);
      putChanges(root, this.changesCacheState());
      cx.notify();
    });
  }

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
      rows.push(...this.folderRows(group, entries));
    }
    return rows;
  }

  // The group's files as a lazygit-style tree: a folder row per directory,
  // single-child chains merged into one name (`src/ui/components`), and each
  // file listed by its name alone under its folder. A collapsed folder keeps
  // its row — showing the count it hides — and drops everything under it.
  folderRows(group, entries) {
    const nodes = new Map();
    const node = (path) => {
      if (!nodes.has(path)) {
        nodes.set(path, { path, name: path ? path.split("/").pop() : "", files: [], folders: [] });
        if (path) node(path.split("/").slice(0, -1).join("/")).folders.push(nodes.get(path));
      }
      return nodes.get(path);
    };
    for (const entry of entries) {
      const parts = String(entry.path ?? "").split("/");
      const name = parts.pop();
      node(parts.join("/")).files.push({ entry, name });
    }
    const rows = [];
    const byName = (a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0;
    const collectKeys = (n, out) => {
      for (const file of n.files) out.push(file.entry.key);
      for (const child of n.folders) collectKeys(child, out);
      return out;
    };
    const emit = (n) => {
      // Folders and files share one alphabetical order, the way lazygit's tree
      // lists them.
      const items = [
        ...n.folders.map((folder) => ({ name: folder.name, folder })),
        ...n.files.map((file) => ({ name: file.name, file })),
      ].sort(byName);
      for (const item of items) {
        if (item.file) {
          rows.push({ type: "file", entry: item.file.entry, key: item.file.entry.key, name: item.file.name });
          continue;
        }
        // A folder holding only one folder holds nothing of its own: merge the
        // chain into one row named for the whole path it covers.
        let deep = item.folder, display = item.folder.name;
        while (deep.files.length === 0 && deep.folders.length === 1) {
          deep = deep.folders[0];
          display += `/${deep.name}`;
        }
        const key = `folder:${group}:${deep.path}`;
        const collapsed = this.changeFoldersCollapsed.has(key);
        const keys = collectKeys(deep, []);
        rows.push({ type: "folder", key, group, path: deep.path, name: display, collapsed,
          keys, count: keys.length });
        if (!collapsed) emit(deep);
      }
    };
    emit(nodes.get(""));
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
    const wasLoading = !opts.quiet || !this.changes.loaded;
    if (wasLoading) { this.loading.changes = true; cx.notify(); }
    const started = Date.now();
    let changed = false;
    try {
      const raw = await readChanges(repo);
      if (!this.current(gen, root)) return;
      const oldKey = this.changes.diffKey, oldSig = this.changes.diffSignature;
      this.metrics.changesRead = Date.now() - started;
      const normalized = normalizeChanges(raw);
      const fingerprint = changesFingerprint(normalized);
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
      this.applyChanges(normalized, { initial: firstLoad || opts.initial });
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

  clickChangeRow(key, cx) {
    const press = this.changePress;
    this.changePress = null;
    const previous = this.lastChangeClick;
    this.lastChangeClick = null;
    if (key.startsWith("group:")) { this.toggleGroup(key.slice(6), cx); return; }
    if (key.startsWith("folder:")) { this.clickFolderRow(key, press, previous, cx); return; }
    const entry = this.findChangeEntry(key);
    if (!entry) return;
    const gen = this.gen, root = this.repo?.root;
    if (press?.click_count === 2 && previous?.key === key && previous.gen === gen) {
      if (!this.writing) this.performWrite(cx, entry.group === "staged" ? "unstage" : "stage", [entry]);
      return;
    }
    if (press?.click_count > 2) return;
    const click = { key, gen };
    this.lastChangeClick = click;
    if (!this.narrow) { this.selectClickedChange(key, press?.modifiers, cx); return; }
    // Opening a compact diff hides the list. Give the second click time to land.
    cx.timer.after(CHANGE_CLICK_DELAY, (cx) => {
      if (this.lastChangeClick !== click) return;
      this.lastChangeClick = null;
      if (this.current(gen, root) && this.view === "changes" && this.pane === "list") {
        this.selectClickedChange(key, press?.modifiers, cx);
      }
    });
  }

  // One click opens or closes the folder; a double-click puts the folder back
  // the way it was and stages or unstages every file inside it, the way a
  // double-clicked file row writes just that file.
  clickFolderRow(key, press, previous, cx) {
    const row = this.changeRows().find((r) => r.type === "folder" && r.key === key);
    if (!row) return;
    const gen = this.gen;
    if (press?.click_count === 2 && previous?.key === key && previous.gen === gen) {
      const toggle = this.lastFolderToggle?.key === key ? this.lastFolderToggle : null;
      this.lastFolderToggle = null;
      if (toggle) {
        if (toggle.collapsed) this.changeFoldersCollapsed.add(key);
        else this.changeFoldersCollapsed.delete(key);
      }
      const entries = row.keys.map((fileKey) => this.findChangeEntry(fileKey)).filter(Boolean)
        .filter((entry) => row.group === "staged" || entry.group !== "staged");
      if (!this.writing && entries.length) this.performWrite(cx, row.group === "staged" ? "unstage" : "stage", entries);
      return;
    }
    if (press?.click_count > 2) return;
    this.lastChangeClick = { key, gen };
    const collapsed = this.changeFoldersCollapsed.has(key);
    if (collapsed) this.changeFoldersCollapsed.delete(key);
    else this.changeFoldersCollapsed.add(key);
    this.lastFolderToggle = { key, collapsed };
    cx.notify();
  }

  selectClickedChange(key, mods, cx) {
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
    const samePreview = old?.key === key;
    this.changes.diffKey = key;
    this.changes.diffSignature = this.changeEntrySignature(entry);
    if (!samePreview) this.changes.diff = { key, path: entry.path, side: entry.side, rows: [], loading: true, note: null };
    this.changes.diffLoading = true;
    const gen = this.gen, root = repo.root, seq = ++this.changeDiffSeq;
    this.changeDiffBusy = { key, epoch: this.changeDiffEpoch, seq };
    if (!samePreview) {
      if (this.narrow) this.pane = "detail";
      if (this.view === "changes") cx.notify();
    }
    cx.spawn(async (cx) => {
      const started = Date.now();
      try {
        const raw = await changeDiff(repo, entry);
        if (!this.current(gen, root) || this.changeDiffSeq !== seq || this.changes.diffKey !== key) return;
        const diff = normalizeChangeDiff(raw, entry);
        this.changes.diff = diff;
        this.changes.diffLoading = false;
        // The rows are new: a hover or a selection pointing into the old ones
        // would mark lines that are no longer there.
        this.diffSelect = null; this.diffHover = null; this.diffDrag = null;
        if (this.changeDiffBusy?.seq === seq) this.changeDiffBusy = null;
        this.metrics.diffRead = Date.now() - started;
        if (!samePreview) {
          try { this.changeDiffScroll.scroll_to_item(0); } catch {}
        }
        cx.notify();
        this.rerunChangeDiff(cx, key, gen, root);
      } catch (e) {
        if (!this.current(gen, root) || this.changeDiffSeq !== seq || this.changes.diffKey !== key) return;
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
    if (!this.current(gen, root) || this.changes.diffKey !== key) return;
    const entry = this.findChangeEntry(key);
    if (entry) this.openChangeDiff(cx, entry, { force: true });
  }

  toggleChangeFiles() {
    if (this.narrow) this.pane = "list";
    else this.changeFilesCollapsed = !this.changeFilesCollapsed;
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

  // ---- diff hover and line actions ------------------------------------------

  // The hunk spans of the open diff's rows — from each "@" row to the row
  // before the next — cached by the rows array's identity.
  diffHunks() {
    const rows = this.changes.diff?.rows;
    if (!Array.isArray(rows) || !rows.length) return [];
    let spans = diffHunksCache.get(rows);
    if (!spans) {
      spans = [];
      let start = -1;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].kind === "@") {
          if (start >= 0) spans.push({ start, end: i - 1 });
          start = i;
        }
      }
      if (start >= 0) spans.push({ start, end: rows.length - 1 });
      diffHunksCache.set(rows, spans);
    }
    return spans;
  }

  // The first row a target's border and pills cover. A hunk's span begins at
  // its "@" header — the hover needs it to find the hunk when the pointer is
  // on the header itself — but the border starts below the header, the way
  // delta leaves the @@ line its own row; wrapping it reads as one row too
  // many.
  diffMarkStart(target) {
    const rows = this.changes.diff?.rows ?? [];
    const start = Math.max(0, target?.start ?? 0);
    return rows[start]?.kind === "@" ? start + 1 : start;
  }

  // The vertical offset the rows are actually drawn at, clamped to the
  // scrollable extent. A wheel tick past the end can leave the handle
  // reporting an offset beyond the content's last page while the rows
  // themselves stay clamped — drawing the border and the pills at that raw
  // offset slides them up off their rows — so every reader clamps the same
  // way, against the extents the handle reports.
  diffScrollY() {
    let y = 0;
    try { y = this.changeDiffScroll.offset().y; } catch { return 0; }
    try {
      const content = this.changeDiffScroll.content_size().height;
      const view = this.changeDiffScroll.viewport_size().height;
      if (Number.isFinite(content) && Number.isFinite(view) && content > view) {
        y = Math.min(y, Math.max(0, content - view));
      }
    } catch {}
    return Math.max(0, Number.isFinite(y) ? y : 0);
  }

  // Which diff row a pointer event lands on, or -1 outside the rows. Event
  // positions are window pixels; rows are logical, so the zoom comes off
  // before the list's scroll is added.
  diffRowAt(e) {
    const rows = this.changes.diff?.rows;
    if (!Array.isArray(rows) || !rows.length) return -1;
    const y = Number(e?.local_position?.y) / (Number(settings().zoom) || 1);
    if (!Number.isFinite(y)) return -1;
    const offset = this.diffScrollY();
    const zoom = Number(settings().zoom) || 1;
    const row = Math.floor((y / zoom + offset) / DIFF_ROW);
    return row >= 0 && row < rows.length ? row : -1;
  }

  // A move over the diff highlights the hunk under the pointer. A finished
  // selection owns the buttons instead, so hover waits for it to clear.
  diffMouseMoved(e, cx) {
    if (this.diffDrag || this.discardAsk || this.diffSelect) return;
    const row = this.diffRowAt(e);
    const span = row < 0 ? null : this.diffHunks().find((s) => row >= s.start && row <= s.end) ?? null;
    if ((this.diffHover?.start ?? -1) === (span?.start ?? -1)) return;
    this.diffHover = span;
    cx.notify();
  }

  // Leaving the pane drops the hover; a press belongs to the window observer.
  diffMouseLeft(cx) {
    if (this.diffDrag || this.discardAsk) return;
    if (this.diffHover) { this.diffHover = null; cx.notify(); }
  }

  // The floating action pills a file's diff offers, with the exact widths
  // they are drawn at: the view lays the pills out by these numbers and the
  // press hit-test below reads the same ones back.
  diffButtons(entry) {
    if (!entry) return [];
    if (entry.untracked) return [{ kind: "stage", label: "Stage", width: 56 }];
    if (entry.group === "staged") return [{ kind: "unstage", label: "Unstage", width: 68 }];
    return [
      { kind: "stage", label: "Stage", width: 56 },
      { kind: "discard", label: "Discard…", width: 80 },
    ];
  }

  // Which floating pill a press lands on, or null. The strip sits at the
  // right edge of the rows container, whose on_size_change keeps its logical
  // size in diffViewport; the press arrives at the pane's own mouse-down,
  // exactly the handler whose mouse-move already tracks the hover — no
  // synthesized click on an overlay is required for the buttons to work.
  diffButtonAt(e) {
    const d = this.changes.diff;
    if (!d || d.kind !== "text" || d.truncated) return null;
    const entry = this.findChangeEntry(d.key);
    if (!entry || entry.unmerged) return null;
    const buttons = this.diffButtons(entry);
    if (!buttons.length) return null;
    const x = Number(e?.local_position?.x), y = Number(e?.local_position?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const zoom = Number(settings().zoom) || 1;
    // The press carries the container's own bounds in the same space as its
    // local position, so the strip's right edge comes off the event itself.
    // A size cached from the container's callback can disagree with the drawn
    // strip — the callback reports physical pixels — and a hit-test anchored
    // that far off answers the NEIGHBOURING pill: a Discard… press silently
    // Staging the hunk, no dialog, the file gone from Unstaged. The stored
    // logical size is only the fallback for events without bounds.
    let vw = Number(e?.bounds?.width) / zoom;
    if (!Number.isFinite(vw) || vw <= 0) vw = Number(this.diffViewport?.width);
    if (!Number.isFinite(vw) || vw <= 0) return null;
    const offset = this.diffScrollY();
    const target = this.diffTarget();
    if (!target) return null;
    // The strip's top is the same row the pills are drawn at — the border's
    // top plus its padding, beginning below a hunk header — so a hunk at the
    // file's first lines still keeps its buttons a row below the pane.
    const start = this.diffMarkStart(target);
    const lx = x / zoom, ly = y / zoom;
    const top = Math.max(start * DIFF_ROW - offset, DIFF_ROW) + DIFF_BUTTON_TOP_PAD;
    if (ly < top || ly > top + DIFF_BUTTON_H) return null;
    let right = vw - DIFF_BUTTON_RIGHT;
    for (let i = buttons.length - 1; i >= 0; i--) {
      const left = right - buttons[i].width;
      if (lx >= left && lx <= right) return buttons[i].kind;
      right = left - DIFF_BUTTON_GAP;
    }
    return null;
  }

  diffPressed(e, cx) {
    if (this.discardAsk) return;
    // A press on a floating pill acts at once: the pills are drawn chrome and
    // the pane hit-tests them itself. A kind remembered from an earlier
    // gesture is dropped first: a discard press unmounts the pills when its
    // dialog opens, so the click that would have cleared the kind never
    // comes, and a stale kind swallowing the next press reads as the button
    // doing nothing. This press's own kind is remembered after the action, so
    // the click the host may synthesize on the pill afterwards is recognized
    // as the same gesture rather than a second one.
    this.diffButtonPress = null;
    const button = this.diffButtonAt(e);
    if (button) {
      this.diffDrag = null;
      this.diffAction(cx, button);
      this.diffButtonPress = button;
      return;
    }
    const row = this.diffRowAt(e);
    if (row < 0) {
      if (this.diffSelect) { this.diffSelect = null; cx.notify(); }
      return;
    }
    this.diffDrag = { anchor: row };
  }

  // The window observer carries a press that leaves the pane: while the left
  // button is held the selection follows the pointer, and the first move
  // without it finishes the gesture.
  diffWindowMoved(e, cx) {
    // A scrollbar drag scrolls the rows without any event of its own; the
    // observer's moves are its only signal, and an offset that moved means
    // the border and the pills are due their rows' new position.
    if (!this.diffDrag) this.diffScrollCheck(cx);
    if (!this.diffDrag || this.discardAsk) return;
    if (e?.pressed_button !== "left") { this.finishDiffDrag(cx); return; }
    const row = this.diffRowAt(e);
    if (row < 0) return;
    const anchor = this.diffDrag.anchor;
    const next = { start: Math.min(anchor, row), end: Math.max(anchor, row) };
    if (this.diffSelect?.start === next.start && this.diffSelect?.end === next.end) return;
    this.diffSelect = next;
    this.diffHover = null;
    cx.notify();
  }

  // A wheel scroll over the rows: the kit offers no scroll callback — the
  // offset is read off the handle at render time — so the handler repaints
  // and the next frame draws the border and the pills where the rows now
  // are. It fires per wheel tick, so a scrolling gesture repaints
  // continuously.
  diffWheelScrolled(cx) {
    if (this.discardAsk || !this.diffTarget()) return;
    cx.notify();
  }

  // The offset the window observer last saw: a scrollbar drag moves it with
  // no other event, and the border and the pills follow on the repaint.
  diffScrollCheck(cx) {
    if (this.discardAsk || !this.diffTarget()) return;
    const offset = this.diffScrollY();
    if (offset === this.diffScrollSeen) return;
    this.diffScrollSeen = offset;
    cx.notify();
  }

  finishDiffDrag(cx) {
    const drag = this.diffDrag;
    this.diffDrag = null;
    if (!drag) return;
    // A press that never moved is a click: on a changed line it picks that
    // line alone, anywhere else it clears the selection.
    if (!this.diffSelect || (this.diffSelect.start === drag.anchor && this.diffSelect.end === drag.anchor)) {
      const kind = (this.changes.diff?.rows ?? [])[drag.anchor]?.kind;
      this.diffSelect = kind === "+" || kind === "-" ? { start: drag.anchor, end: drag.anchor } : null;
    }
    this.diffHover = null;
    cx.notify();
  }

  // Whichever span the floating buttons act on: the dragged selection when
  // there is one, else the hovered hunk.
  diffTarget() {
    return this.diffSelect ?? this.diffHover;
  }

  // The changed rows a target covers — the lines a floating button writes.
  diffChangedRows(target) {
    if (!target) return [];
    const rows = this.changes.diff?.rows ?? [];
    const out = [];
    for (let i = Math.max(0, target.start); i <= target.end && i < rows.length; i++) {
      if (rows[i].kind === "+" || rows[i].kind === "-") out.push(i);
    }
    return out;
  }

  // A floating button: stage, unstage or discard the hovered hunk's or the
  // dragged selection's lines. Staging an untracked file has no line form —
  // the button stages the whole file, exactly like its row's double-click —
  // and a discard asks first, with the number of lines it would revert.
  diffAction(cx, kind) {
    // While the confirmation is up, the dialog owns the pointer: a stray
    // pill click synthesized behind its back must not touch state.
    if (this.discardAsk) return;
    // The pane's mouse-down already handled the press that landed on this
    // pill; the click the host may synthesize afterwards is the same gesture,
    // not a second one.
    if (this.diffButtonPress && this.diffButtonPress === kind) {
      this.diffButtonPress = null;
      return;
    }
    if (kind !== "stage" && kind !== "unstage" && kind !== "discard") return;
    const d = this.changes.diff;
    if (!d || d.kind !== "text" || d.truncated) return;
    const entry = this.findChangeEntry(d.key);
    if (!entry || entry.unmerged) return;
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing…"; cx.notify(); return; }
    if (this.writing) return;
    // A press on a floating button can still be delivered to the pane's own
    // mouse-down (stopping the propagation is the intent, not a guarantee the
    // host honors), leaving a phantom drag behind that used to swallow the
    // click. The click itself proves the press was the button's — a drag over
    // the rows never releases on the button — so the gesture ends here
    // instead of blocking the write.
    this.diffDrag = null;
    if (kind === "stage" && entry.untracked) {
      this.diffSelect = null; this.diffHover = null;
      this.performWrite(cx, "stage", [entry]);
      return;
    }
    const target = this.diffTarget();
    const lines = this.diffChangedRows(target);
    if (!lines.length) return;
    if (kind === "discard") {
      this.discardAsk = { key: entry.key, path: entry.path, lines, patch: d.text };
      this.diffHover = null;
      cx.notify();
      return;
    }
    this.applyDiffLines(cx, kind, lines, d.text);
  }

  confirmDiscard(cx) {
    const ask = this.discardAsk;
    this.discardAsk = null;
    if (!ask) return;
    this.applyDiffLines(cx, "discard", ask.lines, ask.patch);
  }

  cancelDiscard(cx) {
    this.discardAsk = null;
    cx.notify();
  }

  // The line-level write behind the floating buttons: the same serialization,
  // review token and worktree-switch guards as performWrite, aimed at the
  // picked rows of the displayed diff. The backend refuses the write unless
  // the file's diff still matches the text those rows were picked against.
  applyDiffLines(cx, action, lines, patch) {
    const repo = this.repo;
    if (!repo) return;
    const d = this.changes.diff;
    const entry = d && this.findChangeEntry(d.key);
    if (!d || !entry || typeof patch !== "string" || !patch) return;
    if (this.syncSpace(cx)) return;
    const root = repo.root, gen = this.gen;
    const review = this.changes.review ?? null;
    this.pendingWrites++;
    this.writing = true;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(() => writeDiffLines(repo, review, entry, action, patch, lines, () => this.current(gen, root)));
    this.writeQueues.set(root, task.catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (this.closed || !this.current(gen, root)) return;
      // The displayed rows are spent: a line write moves every number after
      // it, so the selection, the hover and any in-flight preview read all
      // restart clean.
      this.changeDiffEpoch++;
      this.diffSelect = null; this.diffHover = null; this.diffDrag = null; this.discardAsk = null;
      const ok = Boolean(result?.ok);
      const said = action === "stage" ? "Staged the picked lines."
        : action === "unstage" ? "Unstaged the picked lines." : "Discarded the picked lines.";
      this.lastMessage = ok ? said : (result?.message ?? "The write failed.");
      // A refused or failed line write says why in red above the Commit
      // button — the one muted footer line let failures pass unnoticed.
      this.commitError = ok ? null : (result?.message ?? "The write failed.");
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { initial: false });
      else this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      // Re-read the same file's diff when it still has a side to show.
      const again = this.findChangeEntry(entry.key);
      if (again) this.openChangeDiff(cx, again, { force: true });
      else if (this.changes.diffKey === d.key) {
        this.changes.diff = null; this.changes.diffKey = null; this.changes.diffSignature = null;
      }
      putChanges(root, this.changesCacheState());
      cx.notify();
    });
  }

  // The confirmation a floating Discard opened: how many changed lines the
  // write would revert in the working tree. Its press stays inside the
  // dialog, so nothing behind it changes while it is up.
  discardDialog(t) {
    const ask = this.discardAsk;
    const n = ask?.lines.length ?? 0;
    return v_flex().id("gcc-discard-ask").absolute().inset_0().items_center().justify_center()
      .bg(`${t.background}e6`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(v_flex().w(340).p(16).gap(10).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .child(div().text_size(13).font_semibold().text_color(t.ansi1)
          .child(`Discard ${n} changed line${n === 1 ? "" : "s"}?`))
        .child(div().text_size(11).text_color(t.muted)
          .child(`Reverts those lines in ${ask?.path ?? "the file"} in the working tree. The index, the staged side and the rest of the file stay as they are. This cannot be undone.`))
        .child(h_flex().gap(7).items_center()
          .child(div().flex_1())
          .child(actionButton("gcc-discard-cancel", "Cancel", (cx) => this.cancelDiscard(cx), t, { compact: true }))
          .child(actionButton("gcc-discard-ok", "Discard", (cx) => this.confirmDiscard(cx), t, { primary: true, compact: true }))));
  }

  // The dialog one of the row menu's actions opened: a name prompt, the
  // merge's source and destination, the rebase's replay list, the reset
  // modes with Hard's explicit second confirmation, a merge commit's
  // mainline picker, or the checkout's detached-HEAD explanation. A failure
  // or a conflict says so in place; a conflict also points at the operation
  // state the Changes tab now shows.
  rowAskDialog(t) {
    const ask = this.rowAsk;
    if (!ask) return null;
    const mono = settings().font_family ?? "JetBrains Mono";
    const cancel = () => actionButton("gch-ask-cancel", ask.conflicted ? "Close" : "Cancel",
      (cx) => { this.dismissCommitDialog(); cx.notify(); }, t, { compact: true });
    // Once Git stopped on conflicts the dialog only points at the operation
    // state; the action itself is closed until it is resolved in the worktree.
    const run = (label, fn, opts = {}) => ask.conflicted
      ? null
      : actionButton("gch-ask-ok", label, (cx) => fn(cx), t, { primary: true, compact: true, ...opts, disabled: ask.busy || opts.disabled });
    const card = (w, title, body, actions) => v_flex().w(Math.max(1, Math.min(w, this.width - 12))).flex_none().max_h(Math.max(1, Math.min(480, this.height - 12))).overflow_y_scrollbar().p(16).gap(10).rounded(8)
      .bg(t.surface).border_1().border_color(t.border)
      .child(div().id("gch-ask-title").text_size(13).font_semibold().text_color(t.foreground).child(title))
      .children(body.filter(Boolean))
      .when(Boolean(ask.error), (e) => e.child(div().id("gch-ask-error").text_size(10.5).text_color(t.ansi1)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.write_to_clipboard(String(ask.error)); this.lastMessage = "Copied."; cx.notify(); })
        .child(ask.error)))
      .child(h_flex().gap(7).items_center()
        .when(ask.busy, (e) => e.child(div().text_size(10).text_color(t.dim).child("running…")))
        .child(div().flex_1())
        .children(actions.filter(Boolean)));

    if (ask.kind === "branch" || ask.kind === "tag") {
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(380, ask.kind === "branch" ? `New branch at ${ask.short}` : `New tag at ${ask.short}`, [
          div().text_size(11).text_color(t.muted).child(`${ask.subject} — ${ask.hash.slice(0, 12)}…`),
          h_flex().h(28).w_full().items_center()
            .child(Input.new(this.rowInput).id("gch-ask-input").flex_1().h(28).text_size(11.5)
              .text_color(t.foreground).bg(t.input).border_1().border_color(t.border).rounded(5).px(7)),
          div().text_size(9.5).text_color(t.dim)
            .child(ask.kind === "branch"
              ? "Creates the branch at this commit and keeps the current checkout. Git reports a duplicate name."
              : "Creates a lightweight tag at this commit. Git reports a duplicate name."),
        ], [cancel(), run(ask.kind === "branch" ? "Create branch" : "Create tag", (cx) => this.commitAskExec(cx))]));
    }

    if (ask.kind === "merge") {
      const sources = ask.sources ?? [];
      const picked = ask.source;
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(400, "Merge", [
          h_flex().gap(8).items_center().text_size(11)
            .child(div().w(76).flex_none().text_color(t.dim).child("Source"))
            .child(picked ? chip(picked.name, picked.kind === "remote" ? t.ansi4 : t.ansi2, t, { colored: true,
              glyph: picked.kind === "remote" ? "cloud" : "branch" }) : div().text_color(t.blocked).child("none")),
          ...(sources.length > 1 ? [div().text_size(10).text_color(t.dim).child("Several refs point at this commit — pick the source:")] : []),
          ...(sources.length > 1 ? sources.map((s, i) => h_flex().id(`gch-ask-source-${i}`)
            .h(24).px(8).items_center().rounded(5).cursor_pointer()
            .bg(ask.source === s ? t.selected : t.raised)
            .hover((st) => st.bg(t.hover))
            .on_click((_e, cx) => { ask.source = s; cx.notify(); })
            .child(div().text_size(10.5).child(`${s.kind === "remote" ? "remote " : ""}${s.name}`))) : []),
          h_flex().gap(8).items_center().text_size(11)
            .child(div().w(76).flex_none().text_color(t.dim).child("Destination"))
            .child(chip(ask.branch ?? "detached HEAD", t.accent, t, { colored: true, glyph: "branch" })),
          div().text_size(9.5).text_color(t.dim)
            .child(`Merges the source into ${ask.branch ?? "HEAD"}. Conflicts leave the merge in progress for you to resolve in the worktree.`),
        ], [cancel(), run("Merge", (cx) => this.commitAskExec(cx), { disabled: !picked })]));
    }

    if (ask.kind === "rebase") {
      const replay = ask.replay ?? [];
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(440, `Rebase onto ${ask.short}`, [
          div().text_size(11).text_color(t.muted).child(`Commits Git will replay on ${ask.branch ?? "detached HEAD"}:`),
          ask.replayLoading ? div().text_size(11).text_color(t.dim).child("reading…") : null,
          ask.replayError ? div().text_size(10.5).text_color(t.ansi1).child(ask.replayError) : null,
          ...replay.map((c) => h_flex().h(22).px(6).gap(7).items_center()
            .child(div().w(60).flex_none().font_family(mono).text_size(10).text_color(t.accent).child(c.short))
            .child(div().min_w(0).flex_1().truncate().text_size(10.5).child(c.subject))
            .when(c.merge, (e) => e.child(div().flex_none().text_size(9).text_color(t.dim).child("merge")))),
          div().text_size(9.5).text_color(t.dim)
            .child("Opens Git's interactive editor in a new terminal tab rooted at this worktree; merge topology is preserved (--rebase-merges)."),
        ], [cancel(), run("Open in terminal", (cx) => this.commitAskExec(cx),
          { disabled: ask.replayLoading || Boolean(ask.replayError) })]));
    }

    if (ask.kind === "reset") {
      const modes = [
        ["soft", "Soft — moves HEAD; the index and working files keep their changes."],
        ["mixed", "Mixed — also resets the index; working files keep their changes."],
        ["hard", "Hard — resets the index and working tree; uncommitted work is lost, and untracked files in the way can be overwritten."],
      ];
      const hard = ask.mode === "hard";
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(440, `Reset ${ask.branch ?? "HEAD"} to ${ask.short}`, [
          ...modes.map(([mode, text]) => h_flex().id(`gch-ask-${mode}`).h(30).px(8).gap(8).items_center().rounded(6).cursor_pointer()
            .bg(ask.mode === mode ? t.selected : t.raised)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { ask.mode = mode; ask.hardAsk = false; cx.notify(); })
            .child(div().w(44).flex_none().text_size(11).font_semibold().text_color(ask.mode === mode ? t.accent : t.muted).child(mode))
            .child(div().min_w(0).flex_1().text_size(10.5).text_color(t.muted).child(text))),
          ...((ask.hardAsk && hard) ? [div().id("gch-ask-hard-warning").p(8).rounded(6).border_1().border_color(t.ansi1)
            .text_size(10.5).text_color(t.ansi1)
            .child("Hard reset discards every uncommitted change in this worktree. This cannot be undone.")] : []),
        ], [
          cancel(),
          hard
            ? (ask.hardAsk
              ? run("Confirm hard reset", (cx) => this.commitAskExec(cx))
              : run("Reset (hard)…", (cx) => { ask.hardAsk = true; cx.notify(); }))
            : run(`Reset (${ask.mode})`, (cx) => this.commitAskExec(cx)),
        ]));
    }

    if (ask.kind === "cherry" || ask.kind === "revert") {
      const verb = ask.kind === "cherry" ? "Cherry pick" : "Revert";
      if (!ask.merge) {
        return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
          .bg(`${t.background}e6`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(card(400, `${verb} ${ask.short}`, [
            div().text_size(11).text_color(t.muted).child(`${ask.subject} — applied to ${ask.branch ?? "detached HEAD"} as a new commit.`),
            div().text_size(9.5).text_color(t.dim).child(ask.kind === "cherry"
              ? "Applies this commit's changes and creates a commit for them. Conflicts leave the cherry-pick in progress."
              : "Creates a commit that reverses this commit. Conflicts leave the revert in progress."),
          ], [cancel(), run(verb, (cx) => this.commitAskExec(cx))]));
      }
      const parents = ask.parentsInfo ?? [];
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(440, `${verb} merge ${ask.short}`, [
          div().text_size(11).text_color(t.muted).child("This commit is a merge. Which parent is the mainline?"),
          ...(parents.length ? parents.map((p, i) => h_flex().id(`gch-ask-p${i + 1}`).h(26).px(8).gap(8).items_center().rounded(6).cursor_pointer()
            .bg(ask.mainline === i + 1 ? t.selected : t.raised)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { ask.mainline = i + 1; cx.notify(); })
            .child(div().w(22).flex_none().text_size(10.5).text_color(t.dim).child(`P${i + 1}`))
            .child(div().min_w(0).flex_1().truncate().text_size(10.5)
              .child(`${p.short ?? (p.sha ?? "").slice(0, 8)} · ${p.subject ?? ""}`)))
            : [div().text_size(11).text_color(t.dim).child("reading parents…")]),
        ], [cancel(), run(verb, (cx) => this.commitAskExec(cx), { disabled: ask.mainline == null })]));
    }

    // checkout
    return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
      .bg(`${t.background}e6`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(card(400, `Checkout ${ask.short}`, [
        div().text_size(11).text_color(t.muted).child(ask.subject),
        div().text_size(11).text_color(t.muted).child(`Checks out this exact commit in detached HEAD mode: HEAD moves off ${ask.branch ?? "the current commit"}, which keeps its commits and stays on its ref.`),
        div().text_size(9.5).text_color(t.dim).child("Git reports any local changes that would block the checkout; nothing is discarded by the attempt."),
      ], [cancel(), run("Checkout", (cx) => this.commitAskExec(cx))]));
  }

  remoteDisabled(action) {
    const repo = this.repo;
    if (!repo || this.closed || !this.validated || this.remoteBusy || this.writing) return true;
    if (action === "fetch") return false;
    if (!repo.branch) return true;
    if (action === "push") return !repo.head;
    return repo.bare || Boolean(this.changes.operation || this.changes.conflictCount);
  }

  performRemote(cx, action) {
    if (this.remoteDisabled(action) || this.syncSpace(cx)) return;
    const repo = this.repo, gen = this.gen;
    const { label } = REMOTE_ACTIONS[action];
    this.remoteOpen = false;
    this.remoteBusy = action;
    this.lastMessage = null;
    cx.notify();

    // Preserve the order of remote actions and edits to this worktree.
    const prior = this.writeQueues.get(repo.root) ?? Promise.resolve();
    const task = prior.then(() => {
      if (this.current(gen, repo.root)) return runRemote(repo, action);
    });
    const tail = task.catch(() => {});
    this.writeQueues.set(repo.root, tail);
    cx.spawn(async (cx) => {
      let error = null;
      try { await task; }
      catch (e) { error = String(e?.message ?? e); }
      if (this.writeQueues.get(repo.root) === tail) this.writeQueues.delete(repo.root);
      this.remoteBusy = null;
      if (this.closed) return;
      if (this.current(gen, repo.root)) {
        this.lastMessage = error ? `${label} failed. ${error}` : `${label} complete.`;
        if (error) notify({ title: `Gitstave · ${label} failed`, body: error, level: "error" });
      }
      // Fetch and push can also update refs shared with a sibling worktree.
      if (this.validated && this.repo &&
        (samePath(this.repo.root, repo.root) || (repo.commonDir && samePath(this.repo.commonDir, repo.commonDir)))) {
        this.refreshAll(cx);
      }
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
    this.remoteOpen = false;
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
    this.lastChangeClick = null;
    this.historyDrag = false; this.rowMenu = null;
    this.view = view; this.pane = "list"; this.worktreesOpen = false; this.remoteOpen = false;
    cx.notify();
    if (!this.repo) return;
    if (view === "history" && !this.history.loaded) cx.spawn(async (cx) => this.refreshHistory(cx, { refresh: true, quiet: false }));
    if (view === "changes" && !this.changes.loaded) cx.spawn(async (cx) => this.refreshChanges(cx, { refresh: true, initial: true, quiet: false }));
    else if (view === "changes") this.queueChanges(cx, true);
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

  render(cx) {
    const t = this.colors, mono = settings().font_family ?? "JetBrains Mono";
    if (this.checkingMode) {
      return v_flex().id("gitstave").size_full().bg(t.surface).text_color(t.foreground)
        .child(emptyState("Gitstave", "Checking the view.", t, { glyph: "graph" }));
    }
    return v_flex().id("gitstave").size_full().min_h(0).relative().overflow_hidden().bg(t.surface)
      .text_color(t.foreground).text_size(11.5).track_focus(this.handle)
      .on_key_down((e, cx) => this.keyDown(e, cx))
      .on_mouse_down("left", (_e, cx) => {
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
        if (!narrow) this.remoteOpen = false;
        if (changed) cx.notify();
      })
      .child(this.header(t, cx))
      .when(this.worktreesOpen, (e) => e.child(this.worktreeMenu(t, cx)))
      .child(this.body(t, mono, cx))
      .child(this.footer(t))
      // The confirmations paint last of all: children paint in order, and a
      // dialog added before the body is painted over by it — present in the
      // tree, freezing the pane's handlers, and invisible.
      .when(Boolean(this.discardAsk), (e) => e.child(this.discardDialog(t)))
      .when(Boolean(this.rowAsk), (e) => e.child(this.rowAskDialog(t)));
  }

  worktreeSelector(t, cx, label) {
    return h_flex().id("gc-worktree").h(26).px(7).gap(5).min_w(0).items_center().rounded(6)
      .when(this.narrow, (e) => e.flex_1().max_w(170))
      .when(!this.narrow, (e) => e.max_w(260).flex_shrink_1())
      .bg(this.worktreesOpen ? t.selected : t.raised).text_color(t.foreground).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        this.remoteOpen = false;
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
    const tracked = !target && repo?.branch && this.changes.branch === repo.branch && this.changes.upstream;
    const badge = branch
      ? branchBadge(branch, t, {
        color: laneColor(t, this.history.rows[this.historyIndex(repo?.head)]?.lane),
        detached: Boolean(repo?.head && !repo?.branch),
        ahead: tracked ? this.changes.ahead : 0, behind: tracked ? this.changes.behind : 0,
        maxWidth: this.narrow ? 108 : 200,
      })
      : null;
    const close = this.overlay
      ? div().id("gc-close").h(24).px(7).rounded(5).text_size(14).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => closeOverlay(this.overlay)).child("×")
      : null;
    if (this.narrow) {
      // Two rows: the repository and its branch cannot share one 375 px line
      // with the tabs, so the tabs get their own row.
      return v_flex().flex_none().border_b(1).border_color(t.border)
        .child(h_flex().h(38).flex_none().px(7).gap(5).items_center()
          .child(svg(icon("graph")).size(14).flex_none().text_color(t.accent))
          .child(selector)
          .when(Boolean(badge), (e) => e.child(badge))
          .child(div().flex_1().min_w(0))
          .when(Boolean(close), (e) => e.child(close)))
        .child(h_flex().h(30).flex_none().px(4).gap(3).items_center().border_t(1).border_color(t.border)
          .child(tab("gc-tab-history", "History", this.view === "history", (cx) => this.setView("history", cx), t))
          .child(tab("gc-tab-changes", "Changes", this.view === "changes", (cx) => this.setView("changes", cx), t, changeCount))
          .child(div().flex_1().min_w(0))
          .child(actionButton("gc-remote-menu", "Remote ▾", (cx) => {
            this.remoteOpen = !this.remoteOpen;
            this.worktreesOpen = false;
            cx.notify();
          }, t, { active: this.remoteOpen, compact: true })))
        .when(this.remoteOpen, (e) => e.child(h_flex().h(32).px(4).gap(4).items_center()
          .border_t(1).border_color(t.border).bg(t.raised)
          .child(div().flex_1().min_w(0)).child(this.remoteButtons(t))));
    }
    return h_flex().h(42).flex_none().px(9).gap(6).items_center().border_b(1).border_color(t.border)
      .child(svg(icon("graph")).size(15).flex_none().text_color(t.accent))
      .child(selector)
      .when(Boolean(badge), (e) => e.child(badge))
      .child(div().w(6).flex_none())
      .child(tab("gc-tab-history", "History", this.view === "history", (cx) => this.setView("history", cx), t))
      .child(tab("gc-tab-changes", "Changes", this.view === "changes", (cx) => this.setView("changes", cx), t, changeCount))
      .child(div().flex_1().min_w(0))
      .child(this.remoteButtons(t))
      .when(Boolean(close), (e) => e.child(close));
  }

  remoteButtons(t) {
    return h_flex().gap(4).flex_none().items_center()
      .children(Object.entries(REMOTE_ACTIONS).map(([action, { label, glyph }]) =>
        actionButton(`gc-${action}`, label, (cx) => this.performRemote(cx, action), t, {
          glyph, compact: this.narrow, disabled: this.remoteDisabled(action), active: this.remoteBusy === action,
        })));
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
      .when(Boolean(this.remoteBusy), (e) => e.child(div().text_color(t.accent).child(`${REMOTE_ACTIONS[this.remoteBusy].label}ing…`)))
      .when(Boolean(this.lastMessage), (e) => e.child(div().max_w(this.narrow ? 140 : 300).truncate().text_color(t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx.write_to_clipboard(String(this.lastMessage ?? ""));
          this.lastMessage = "Copied.";
          cx.notify();
        })
        .child(this.lastMessage)))
      .child(div().flex_1())
      .when(parts.length > 0 && !this.narrow, (e) => e.child(metricText(parts.join(" · "), t)))
      .when(this.watch.healthy && !this.narrow, (e) => e.child(div().size(5).rounded(3).bg(t.ansi2)));
  }

  // ---- keyboard --------------------------------------------------------

  keyDown(e, cx) {
    this.lastChangeClick = null;
    const key = e.key;
    const ks = e.keystroke;
    if (this.rowAsk) {
      if (key === "escape") { this.dismissCommitDialog(); this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      return;
    }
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
      if (this.discardAsk) { this.cancelDiscard(cx); }
      else if (this.rowMenu) { this.rowMenu = null; cx.notify(); }
      else if (this.view === "changes" && this.diffSelect) {
        this.diffSelect = null; this.diffHover = null; this.diffDrag = null;
        cx.notify();
      }
      else if (this.remoteOpen) { this.remoteOpen = false; cx.notify(); }
      else if (this.worktreesOpen) { this.worktreesOpen = false; cx.notify(); }
      else if (this.view === "history" && this.history.diff) { this.closeCommitDiff(); cx.notify(); }
      // A complete pair steps back to a single selection first; the drawer
      // then shows that commit's parent-based diff again.
      else if (this.view === "history" && this.history.pair?.to) { this.clearPairToSingle(cx); }
      else if (this.view === "history" && this.history.selected) {
        if (this.historyOnePane() && this.pane === "detail") this.backToList(); else this.closeDetails();
        cx.notify();
      }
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
    if (this.view === "history" && this.history.diff) {
      if (key === "backspace") { this.closeCommitDiff(); cx.stop_propagation(); cx.notify(); }
      return;
    }
    if ((this.view === "history" ? this.historyOnePane() : this.narrow) && (key === "backspace" || (e.modifiers.platform && key === "["))) {
      if (this.pane === "detail") { this.pane = "list"; cx.notify(); cx.stop_propagation(); }
      return;
    }
    if (this.view === "history") this.historyKey(e, cx); else this.changesKey(e, cx);
  }

  historyKey(e, cx) {
    const key = e.key;
    if (this.historyOnePane() && this.pane === "detail") {
      if (key === "escape" || key === "backspace") { this.pane = "list"; cx.notify(); cx.stop_propagation(); return; }
    }
    // The host spells the arrow keys "down" and "up" — the spelling every other
    // mod compares against. "arrowdown" never matched, so the keys were dead.
    if (key === "down") { this.moveHistory(1, cx); cx.stop_propagation(); return; }
    if (key === "up") { this.moveHistory(-1, cx); cx.stop_propagation(); return; }
    if (key === "pagedown") { this.moveHistory(10, cx); cx.stop_propagation(); return; }
    if (key === "pageup") { this.moveHistory(-10, cx); cx.stop_propagation(); return; }
    if (key === "home") { this.firstHistory(cx); cx.stop_propagation(); return; }
    if (key === "end") { this.lastHistory(cx); cx.stop_propagation(); return; }
    if (key === "enter") {
      if (!this.history.selected) this.firstHistory(cx);
      else if (this.historyOnePane()) this.pane = "detail";
      else if (!this.history.diff) {
        // With a comparison on screen, Enter previews its first file; with a
        // single commit, the commit's own.
        if (this.history.pair?.to) {
          const file = this.history.compare?.files?.[0];
          if (file) this.openCompareDiff(cx, file);
        } else {
          const file = this.history.details?.files?.[0];
          if (file) this.openCommitDiff(cx, file);
        }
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
    // Same spelling as historyKey: the host says "down"/"up", not "arrowdown".
    if (key === "down") { this.moveChanges(1, cx); cx.stop_propagation(); return; }
    if (key === "up") { this.moveChanges(-1, cx); cx.stop_propagation(); return; }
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
    this.dismissCommitDialog();
    this.gen++;
    this.watch.cancel();
    try { this.historyScroll.release(); } catch {}
    try { this.filesScroll.release(); } catch {}
    try { this.commitFilesScroll.release(); } catch {}
    try { this.commitDiffScroll.release(); } catch {}
    try { this.changeDiffScroll.release(); } catch {}
    try { this.compareFilesScroll.release(); } catch {}
    try { this.commitSubject.release(); } catch {}
    try { this.commitBody.release(); } catch {}
    this.writeQueues.clear();
  }
}


