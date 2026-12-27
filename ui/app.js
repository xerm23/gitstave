// Controller and frame for the Gitstave. One instance owns the selected
// worktree, the cached history and changes snapshots, the folder watches, and
// the keyboard focus. Views under ui/ only draw what this object exposes.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, VirtualListScrollHandle, InputState, TextareaState, Input } from "gpui-base";
import {
  checking, closeOverlay, focused, nextCommand, notify, openOverlay, shared, setShared, panes, pickFolder, props, settings, spaces, run,
  window as hostWindow,
} from "herdr";
import {
  resolveRepo, listWorktrees, historySnapshot, historyPage, commitDetails, commitDiff,
  compareDetails, compareDiff, commitAvailable, rebaseRange, rebaseTarget, fileHistory,
} from "../history.js";
import { readChanges, changeDiff, writeChanges, writeDiffLines, writeCommitAction, writeOperation, writeRestoreFile, worktreeState, headCommitMessage, recentCommitMessages, recentFixupTargets, restoreFileState } from "../changes.js";
import { listStashes, createStash, applyStash, dropStash, stashRestriction, stashFiles, stashFileDiff } from "../stashes.js";
import { samePath as sameWorktreePath } from "../git.js";
import { commitForPush, commitPushBlock, readCommitPush, retryCommitPush, writeRemote } from "../remote.js";
import { searchCommits } from "../search.js";
import { remoteCommitUrl, saveCommitPatch, createWorktreeAt } from "../commit-extras.js";
import { openWithDefault, openWebUrl, revealPaths, externalDiff } from "./outside.js";
import { readImages } from "../images.js";
import { changeImageSides, imageExtension, imageRequestKey, isVectorImage, snapshotImageSides, stashImageSides } from "../image-info.js";
import { ImagePreviews } from "./image-preview.js";
import { icon } from "./icons.js";
import { WatchManager } from "../watch.js";
import { renderMenu } from "./menu.js";
import { MergeTool } from "./merge-tool.js";
import { renderMergeTool } from "./merge-view.js";
import {
  cachedChanges, cachedWorktrees, forgetRepo, hydrate, historySelection, patchChanges, patchHistorySelection,
  putChanges, putHistory, putWorktrees, rememberRepo, rememberedRepo, sharedHistory, sharedHistoryFor, sweepStorage,
} from "./cache.js";
import { actionButton, branchBadge, chip, dialogCard, emptyState, metricText, tab } from "./chrome.js";
import { renderReflog, undoButton, undoDialog } from "./reflog-view.js";
import { Reflog } from "./reflog.js";
import { undoRecord } from "../undo-record.js";
import { laneColor } from "./lanes.js";
import { renderHistory } from "./history-view.js";
import { heldView } from "./held.js";
import { HISTORY_SECTIONS, isHistorySection, withSubheader } from "./history-sections.js";
import { RefSections } from "./ref-sections.js";
import { renderRefSection } from "./ref-sections-view.js";
import { ROW, DETAIL_DIVIDER_H, DETAIL_MIN_H, GRAPH_MIN_ROWS, HISTORY_CHROME_H } from "./history-view.js";
import { renderChanges, DIFF_ROW, DIFF_BUTTON_RIGHT, DIFF_BUTTON_GAP, DIFF_BUTTON_H, DIFF_BUTTON_TOP_PAD } from "./changes-view.js";
import { canSkipOperation, operationDialog } from "./operations-view.js";
import { ConflictWorkspace, conflictLockReason } from "./conflict-workspace.js";
import { conflictConfirmation, conflictPrompt, conflictView } from "./conflict-view.js";
import { pullPreference, remoteDialog, remoteProgress } from "./remote-view.js";
import { Branches, checkoutField } from "./branches.js";
import { branchBackdrop, renderBranches, renderBranchAsk } from "./branches-view.js";
import { AgentJob } from "./agent-job.js";
import { tabShowing } from "./showing.js";
import { MessageAgent } from "./message-agent.js";
import { agentCard, agentConfirmation, agentIndicator, agentResult } from "./agent-job-view.js";
import { amendBlock, commitBlock, commitButtonState, commitSignOff, FOOTER_HEIGHT, rememberCommitSignOff, renderCommitMenu, renderRecentAsk } from "./commit-menu.js";
import { renderStashes } from "./stashes-view.js";
import { renderFileHistory } from "./file-history-view.js";
import { parseDiffRows, diffWidth, decorateDiffRows, decoPending, sidePairIndex } from "./diff-rows.js";
import { loadTheme, resolveTheme, appAppearance, refreshTheme } from "./theme.js";
import { followFileIcons } from "./file-icons.js";

const NARROW = 620, WIDE = 740;
const CONFLICT_LOCKED_ACTIONS = new Set(["branch", "tag", "merge", "rebase", "reset", "cherry", "checkout", "revert", "restore", "worktree"]);
// Decoration pump: work per turn, the longest between redraws, the pause between turns.
const DECO_TURN_MS = 10, DECO_REDRAW_MS = 100, DECO_YIELD_MS = 4;
// Fixed columns leave in this order as the list gets narrower: the date needs
// the most room, then the short hash. Below NO_COMMIT the row is graph plus
// description (with the hash folded into the description).
const NO_DATE = 560, NO_COMMIT = 470;
const CHANGE_CLICK_DELAY = 550;
// exec allows 30 s per command and a read runs a handful in sequence.
const READ_LIMIT_MS = 180000;
// Refresh policy. The poll rereads Changes only, while it shows (see `poll`).
// Housekeeping runs no Git. A watch-driven read waits CHANGE_DELAY_MS after
// the first event of a quiet spell; while events keep arriving it waits
// twice the last read's duration (clamped), and never starts closer to the
// previous read than the Git processes that read costs allow.
const POLL_MS = 20000, HOUSEKEEP_MS = 10000;
const CHANGE_DELAY_MS = 140, BACKOFF_MAX_MS = 2000;
// "Quiet" means no event for longer than the delay in force plus this margin:
// by then the storm's reads have caught up, so the next save is not a storm.
const QUIET_MARGIN_MS = 300;
// Under 4 processes a second: the gap after a read start is its process cost
// divided by 3. A Changes read is one process (`git status`), a reread of an
// open diff adds 2; a History read costs 3 when nothing moved.
const MAX_PROCS_PER_S = 3;
const CHANGES_PROCS = 1, DIFF_PROCS = 2, HISTORY_PROCS = 3;
// Details load once the selection has rested this long.
const DETAILS_REST_MS = 120;
// A message, author, sha or path search runs once the query has rested this
// long; a content search waits for Enter, since it walks every blob.
const SEARCH_REST_MS = 350;
// Search pages hold this many commits; paging re-reads with --skip.
const SEARCH_PAGE = 50;
// The diff context cycle the header's U button steps through.
const DIFF_CONTEXTS = [3, 10, 25];
const freshPace = () => ({ lastEvent: -Infinity, delay: CHANGE_DELAY_MS, lastStart: -Infinity, duration: 0, diff: false });

const REF_ORDER = { detached: 0, worktree: 1, branch: 2, tag: 3, remote: 4 };
const REMOTE_ACTIONS = {
  fetch: { label: "Fetch", glyph: "rotate-cw" },
  pull: { label: "Pull", glyph: "arrow-down" },
  push: { label: "Push", glyph: "arrow-up" },
};

const norm = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const samePath = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
const insidePath = (dir, rel) => `${String(dir).replace(/[\\/]+$/, "")}/${rel}`;
const baseName = (p) => { const parts = norm(p).split("/"); return parts[parts.length - 1] || norm(p); };
const shortSha = (sha) => String(sha ?? "").slice(0, 8);
// The search branch picker's names, keyed by the snapshot's refs.
const NO_REFS = [], searchBranchCache = new WeakMap();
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
    const refs = (commit.refs ?? []).map((ref) => ref.kind === "worktree" ? ref : { ...ref, head: isHeadRef(ref, commit, head, branch) })
      .sort((a, b) => Number(Boolean(b.head)) - Number(Boolean(a.head))
        || (REF_ORDER[a.kind] ?? 5) - (REF_ORDER[b.kind] ?? 5)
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
    // The files[] entry whose diff is open (the reread path for the options).
    diffFile: null,
    // The extended ctrl-click selection, by full commit id and in click
    // order. Two marks are the pair; more are a batch for the row menu's
    // cherry-pick and revert, with no comparison.
    marks: new Set(),
  };
}

// The History search: view-only state, never part of a cached snapshot and
// cleared on worktree and repository switches. `branches` names the picked
// scope (empty means HEAD); `results` is the flat, paged result list, which
// takes the graph's place once `active`. What is on screen, graph or results,
// stays until the first page of a newer query has landed: `queued` while that
// read waits or runs, `stale` while the screen answers an older query, whose
// own words are in `shown`.
function freshSearch() {
  return {
    text: "", mode: "message", pick: "s", branches: [],
    modeOpen: false, branchesOpen: false,
    active: false, results: null, selected: null,
    loading: false, queued: false, stale: false, shown: null,
    error: null, timedOut: false, hasMore: false, nextOffset: 0,
  };
}

function freshChanges() {
  return {
    snapshot: null, entries: [], groups: { unstaged: [], staged: [], conflicts: [] }, conflicts: [],
    selected: new Set(), primary: null, diff: null, diffKey: null, diffSignature: null, diffLoading: false,
    error: null, loaded: false, fileCount: 0, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictCount: 0,
    operation: null, bisect: false, canCommit: false, commitBlock: null, review: null, detached: false, unborn: false,
    branch: null, head: null, upstream: null, upstreamKnown: false, ahead: 0, behind: 0,
  };
}

function freshStashes() {
  return {
    list: null, loaded: false, loading: false, error: null,
    selected: null, files: null, filesLoading: false,
    diff: null, diffKey: null, diffLoading: false, applyIndex: false,
  };
}

function freshFileHistory(path, display) {
  return {
    path, display: display ?? path, commits: [], loading: false, error: null,
    selected: null, details: null, detailsLoading: false, detailsKey: null,
    diff: null, diffKey: null, diffLoading: false,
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

// Case-insensitive path order with a code-unit tiebreak. The host runtime
// has no Intl, and localeCompare is slow on large lists, so each list is
// sorted on keys lowered once per entry rather than once per comparison.
const cmp = (x, y) => x < y ? -1 : x > y ? 1 : 0;
function sortByPath(list) {
  const keyed = list.map((entry) => { const path = String(entry.path); return { entry, path, low: path.toLowerCase() }; });
  keyed.sort((a, b) => cmp(a.low, b.low) || cmp(a.path, b.path));
  for (let i = 0; i < keyed.length; i++) list[i] = keyed[i].entry;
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
  for (const list of Object.values(groups)) sortByPath(list);
  const operation = source.operation
    ? (typeof source.operation === "string" ? { name: source.operation, label: source.operation } : source.operation)
    : null;
  const conflictCount = source.conflictCount ?? groups.conflicts.length;
  const stagedCount = source.stagedCount ?? groups.staged.length;
  const entries = [...groups.conflicts, ...groups.unstaged, ...groups.staged];
  return {
    ...source, groups, conflicts: groups.conflicts,
    entries, fileCount: new Set(entries.map((entry) => entry.path)).size,
    operation, bisect: Boolean(source.bisect), conflictCount, stagedCount,
    unstagedCount: source.unstagedCount ?? groups.unstaged.filter((e) => !e.untracked).length,
    untrackedCount: source.untrackedCount ?? groups.unstaged.filter((e) => e.untracked).length,
    canCommit: source.canCommit ?? (!operation && conflictCount === 0),
    commitBlock: source.commitBlock ?? (operation ? `Finish the ${operation.label ?? operation.name} before committing.` : conflictCount ? "Resolve conflicts before committing." : null),
    review: source.review ?? null,
  };
}

function changesFingerprint(raw) {
  const parts = [
    raw?.head ?? "", raw?.branch ?? "", raw?.upstream ?? "", Boolean(raw?.upstreamKnown), raw?.ahead ?? 0, raw?.behind ?? 0,
    JSON.stringify(raw?.operation ?? null), Boolean(raw?.bisect), raw?.review?.staged ?? "",
  ];
  const groups = raw?.groups ?? {};
  for (const key of ["conflicts", "conflict", "unstaged", "staged"]) {
    for (const entry of groups[key] ?? []) {
      parts.push(`${entry.key ?? entry.path}:${entry.code}:${entry.indexOid ?? ""}:${entry.worktreeCode ?? ""}:${entry.conflict ?? ""}:${entry.conflict ? entry.worktreeMode : ""}`);
    }
  }
  if (!Object.keys(groups).length) for (const entry of raw?.entries ?? []) {
    parts.push(`${entry.key ?? entry.path}:${entry.code}:${entry.indexOid ?? ""}:${entry.worktreeCode ?? ""}:${entry.conflict ?? ""}:${entry.conflict ? entry.worktreeMode : ""}`);
  }
  return parts.join("|");
}

// Whether a re-read gave exactly what is on screen: every field
// normalizeChangeDiff derives (rows and width follow from the text) must
// match, and both sides must carry their patch text.
function sameChangeDiff(old, next) {
  if (!old || old.loading || typeof old.text !== "string" || typeof next.text !== "string") return false;
  const keys = new Set([...Object.keys(old), ...Object.keys(next)]);
  // `image` is the stamp attachImage puts on a diff already on screen.
  for (const k of keys) if (k !== "rows" && k !== "width" && k !== "image" && old[k] !== next[k]) return false;
  return true;
}

// The diff panes that can draw an image file as pictures.
const IMAGE_SLOTS = ["changes", "history", "fileHistory", "stashes"];

function normalizeChangeDiff(raw, entry) {
  const rows = Array.isArray(raw?.rows) ? raw.rows : parseDiffRows(raw?.text ?? "");
  const kind = raw?.kind ?? (raw?.binary ? "binary" : raw?.oversized ? "oversized" : rows.length ? "text" : "empty");
  let note = raw?.note ?? null;
  // A lossy decode (bytes that are not UTF-8 arrive as U+FFFD): the line
  // actions would write the replacement character, so they are hidden and
  // the note says why. Computed once here, never in render.
  const lossy = kind === "text" && typeof raw?.text === "string" && raw.text.includes("\uFFFD");
  if (!note) {
    if (lossy) note = "This file is not valid UTF-8 or contains U+FFFD: stage or discard it whole, not by line.";
    else if (kind === "binary") note = "Binary file; preview not shown.";
    else if (kind === "oversized") note = "Large change; preview limited.";
    else if (raw?.truncated) note = "Diff truncated.";
  }
  return {
    ...raw, key: raw?.key ?? entry.key, path: raw?.path ?? entry.path,
    side: raw?.side ?? entry.side, kind,
    rows, width: diffWidth(rows), added: raw?.added ?? raw?.add ?? 0, removed: raw?.removed ?? raw?.del ?? 0,
    note, truncated: Boolean(raw?.truncated), lossy,
  };
}

export default class Gitstave extends View {
  init(_props, cx) {
    this.checkingMode = Boolean(checking());
    this.colors = resolveTheme(undefined, appAppearance());
    this.overlay = props()?.overlay ?? null;
    // A right-click menu is its own overlay copy of this mod: it draws the
    // plain-data menu its props carry and routes every command back through
    // the owning controller registered under the token in those props.
    this.menuMode = props()?.mode === "menu";
    this.menuProps = this.menuMode ? (props()?.menu ?? {}) : null;
    if (this.menuMode) {
      this.menuFocus = cx.focus_handle();
      this.menuIndex = 0;
      this.menuFocus.focus();
      cx.spawn(async (cx) => {
        const colors = await loadTheme();
        if (!this.closed) { this.colors = colors; cx.notify(); }
      });
      return;
    }
    // The merge tool is another overlay copy: one file's three panes, with
    // its writes sent back to the conflict workspace that opened it.
    this.mergeMode = props()?.mode === "merge";
    if (this.mergeMode) {
      this.mergeTool = new MergeTool(this, props()?.merge);
      this.mergeTool.start(cx);
      cx.spawn(async (cx) => {
        const colors = await loadTheme();
        if (!this.closed) { this.colors = colors; cx.notify(); }
      });
      return;
    }
    this.drafts = new Map();
    this.view = props()?.view === "changes" ? "changes" : "history";
    // The History section the History tab returns to: Commits (`history`),
    // `branches`, `remotes` or `stashes`.
    this.historySection = "history";
    this.reflog = new Reflog(this);
    this.scope = "all";
    this.gen = 0;
    this.closed = false;
    this.openAt = Date.now();
    this.width = 0; this.height = 0; this.narrow = false; this.wide = true;
    this.noDate = false; this.noCommit = false;
    this.repo = null; this.repoError = null; this.folderProblem = null;
    this.switchingTo = null; this.resolving = false; this.validated = false;
    this.worktrees = []; this.worktreesOpen = false; this.worktreesBusy = false; this.worktreesAgain = false; this.worktreesSeq = 0; this.worktreesStart = 0;
    this.remoteOpen = false; this.remoteBusy = null;
    this.history = freshHistory(); this.changes = freshChanges();
    // The graph that stays on screen until the next one has loaded, and the
    // top row each repository and scope was left at (see holdHistory).
    this.heldHistory = null; this.historyTops = new Map();
    this.historyBusy = false; this.historyAgain = false; this.historySeq = 0;
    this.changesBusy = false; this.changesAgain = false; this.changesAgainDirty = false; this.changesSeq = 0;
    this.historyStart = 0; this.changesStart = 0; this.stashSeq = 0; this.stashStart = 0;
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
    this.conflict = new ConflictWorkspace(this);
    this.agentJob = new AgentJob(this);
    this.messageAgent = new MessageAgent(this);
    this.lastMessage = null; this.commitError = null;
    this.changePress = null; this.lastChangeClick = null;
    this.changeFilesCollapsed = false;
    this.changeFilesWidth = null;
    this.changeFilesDrag = false;
    // The file search box: a live, case-insensitive substring filter over the
    // whole path of every row. View-only state on the controller - never part
    // of the cached snapshot, cleared on worktree and repository switches,
    // and untouched by refreshes while the selected worktree stays put.
    this.filesQuery = "";
    this.searchFocused = false;
    this.resetCommitOptions();
    this.commitMenu = null;
    this.commitPushInfo = null;
    this.commitPushRetry = null;
    this.recentCommitAsk = null;
    // The rows container's size (logical pixels, from its on_size_change) and
    // the pill a press is currently on - see diffButtonAt and diffPressed.
    this.diffViewport = null;
    this.diffButtonPress = null;
    // The collapsed folder rows of the Changes list, by row key, and the toggle
    // the click that opened a double-click pair made (the pair's second click
    // puts the folder back before it stages). The counter bumps on every
    // toggle: the cached row tree is keyed on it, since the Set itself is
    // mutated in place.
    this.changeFoldersCollapsed = new Set();
    this.changeFoldersVersion = 0;
    this.lastFolderToggle = null;
    // The Changes list's row tree and the selected-entry list, built once per
    // entries, search query and collapsed-folder state (selection changes are
    // computed on top instead of rebuilding): rendering asks for them on
    // every redraw.
    this.changeRowsCache = null;
    this.selectedEntriesCache = null;
    // The open diff's pointer state: the hovered hunk's row span, the press
    // that may become a dragged line selection, the finished selection, the
    // discard confirmation a floating button opened, and the scroll offset
    // the window observer last saw (a scrollbar drag gives no other signal).
    this.diffHover = null;
    this.diffDrag = null;
    this.diffSelect = null;
    this.discardAsk = null;
    this.operationAsk = null;
    this.remoteAsk = null;
    this.remoteRejected = null;
    this.remoteTracking = null;
    this.operationEmpty = false;
    this.stashConflict = null;
    this.diffScrollSeen = null;
    this.changesFingerprint = ""; this.changesRoot = null;
    this.changeDiffEpoch = 0; this.changeDiffBusy = null; this.changeDiffAgain = false;
    this.pane = "list";
    this.watch = new WatchManager();
    this.historyTimer = false; this.changesTimer = false; this.worktreesTimer = false;
    this.pendingChangesDirty = false;
    this.detailsWait = 0;
    this.changesPace = freshPace(); this.historyPace = freshPace(); this.changesAgainNow = false; this.historyAgainNow = false; this.worktreesAgainNow = false; this.worktreesPace = freshPace(); this.watchRestarted = false;
    this.lastPoll = Date.now(); this.wasVisible = !this.hidden();
    this.missed = { changes: false, history: false, meta: false, stash: false };
    this.detailsSeq = 0; this.commitDiffSeq = 0; this.changeDiffSeq = 0; this.compareSeq = 0;
    this.searchWait = 0;
    this.searchRead = null;
    this.searchPending = null;
    // The measured History content area (logical pixels, from the body's
    // on_size_change) with the split's own state: the user's preferred drawer
    // height, the press that owns a divider drag, and whether a double-click
    // on the divider collapsed the graph (the drawer then takes the split).
    this.historyViewport = null;
    this.historyDetailPref = null;
    this.historyDrag = false;
    this.historyDragFrom = null;
    this.historyCollapsed = false;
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
      stashes: `gc-stashes-${uid}`, stashFiles: `gc-stash-files-${uid}`, stashDiff: `gc-stash-diff-${uid}`,
      fileHistory: `gc-file-history-${uid}`, search: `gc-search-${uid}`,
      refBranches: `gc-ref-branches-${uid}`, refRemotes: `gc-ref-remotes-${uid}`,
    };
    this.handle = cx.focus_handle();
    this.historyScroll = VirtualListScrollHandle.new();
    this.filesScroll = VirtualListScrollHandle.new();
    this.commitFilesScroll = VirtualListScrollHandle.new();
    this.commitDiffScroll = VirtualListScrollHandle.new();
    this.changeDiffScroll = VirtualListScrollHandle.new();
    this.compareFilesScroll = VirtualListScrollHandle.new();
    this.stashesScroll = VirtualListScrollHandle.new();
    this.stashFilesScroll = VirtualListScrollHandle.new();
    this.stashDiffScroll = VirtualListScrollHandle.new();
    this.fileHistoryScroll = VirtualListScrollHandle.new();
    this.searchScroll = VirtualListScrollHandle.new();
    this.searchBranchScroll = VirtualListScrollHandle.new();
    // The right-click row menu's keyboard cursor and the two dialogs the new
    // commit actions open: restoring one file from the commit, and creating a
    // worktree at it. Both recheck the worktree, generation and rows they
    // captured before writing.
    this.rowMenuItem = null;
    this.rowMenuScroll = VirtualListScrollHandle.new();
    this.restoreAsk = null;
    this.worktreeAsk = null;
    // The Stashes tab: read on entry and on stash events, never persisted -
    // an external command can renumber the stack underneath any cached list.
    this.stashes = freshStashes();
    this.stashesStale = false;
    this.stashBusy = false;
    this.stashActionBusy = null;
    // A file's own history, opened from the Changes menu; closing it returns
    // to Changes with its selection and diff exactly as they were.
    this.fileHistory = null;
    // The row-level dialogs: a Discard confirmation capturing the working
    // copies it will revert, a Stash form with its optional message, and a
    // Drop confirmation holding the reviewed stack position. Each one
    // rechecks the worktree, generation and rows it captured before writing.
    this.discardRowsAsk = null;
    this.stashAsk = null;
    this.dropAsk = null;
    this.menuToken = null;
    this.commitSubject = InputState.new({ placeholder: "Commit subject" });
    this.commitBranchField = InputState.new({ placeholder: "New branch name" });
    this.commitBody = TextareaState.new({ placeholder: "Description", rows: 2 });
    this.searchField = InputState.new({ placeholder: "Search files\u2026" });
    this.branches = new Branches(this);
    this.refSections = new RefSections(this);
    this.stashMessage = InputState.new({ placeholder: "Optional stash message" });
    // The History search field (`/` focuses it) and the diff-find strip's
    // field. Both are view-only: never cached, cleared on switches.
    this.commitSearch = InputState.new({ placeholder: "Search commits\u2026" });
    this.diffFindField = InputState.new({ placeholder: "Find in diff\u2026" });
    this.searchBranchField = InputState.new({ placeholder: "Filter branches\u2026" });
    this.search = freshSearch();
    this.commitSearchFocused = false;
    this.diffFindFocused = false;
    this.searchBranchFocused = false;
    // The open diff's shared reading options: -w, -U<n>, the side-by-side
    // layout and whether an image file with a text diff (an SVG) shows its
    // picture. Whitespace and context re-read the open diff; side re-lays it.
    this.diffOptions = { whitespace: false, context: 3, side: false, image: false };
    // The image diffs' pictures, one slot per diff pane (image-preview.js).
    this.images = new ImagePreviews(readImages);
    this.diffFind = null;
    for (const field of [this.commitSubject, this.commitBody]) {
      field.on("focus", (_e, cx) => {
        this.fieldFocus(field, true);
        if (!this.commitPointer) this.setCommitShift(false, cx);
      });
      field.on("blur", () => { this.fieldFocus(field, false); });
      field.on("change", () => {
        if (this.messageAgent.job) this.messageAgent.job.discarded = true;
      });
    }
    this.searchField.on("focus", (_e, cx) => {
      this.searchFocused = true; this.fieldFocus(this.searchField, true);
      if (!this.commitPointer) this.setCommitShift(false, cx);
    });
    this.searchField.on("blur", () => { this.searchFocused = false; this.fieldFocus(this.searchField, false); });
    this.commitSubject.on("submit", (_e, _cx) => this.commitBody.focus());
    this.commitBody.on("submit", (_e, cx) => this.commit(cx));
    this.commitBranchField.on("submit", (_e, cx) => this.chooseCommitBranch(cx));
    // Live filtering: every keystroke re-filters the list without an Enter.
    this.searchField.on("change", (_e, cx) => {
      this.filesQuery = String(this.searchField.value() ?? "");
      cx.notify();
    });
    // The History search: a message, author, sha or path search runs once the
    // query rests; content walks every blob, so it waits for Enter. Enter
    // runs any mode at once.
    this.commitSearch.on("focus", () => { this.commitSearchFocused = true; this.fieldFocus(this.commitSearch, true); });
    this.commitSearch.on("blur", () => { this.commitSearchFocused = false; this.fieldFocus(this.commitSearch, false); });
    this.commitSearch.on("change", (_e, cx) => this.searchTextChanged(cx));
    this.commitSearch.on("submit", (_e, cx) => this.runSearchNow(cx));
    this.searchBranchField.on("focus", () => { this.searchBranchFocused = true; this.fieldFocus(this.searchBranchField, true); });
    this.searchBranchField.on("blur", () => { this.searchBranchFocused = false; this.fieldFocus(this.searchBranchField, false); });
    this.searchBranchField.on("change", (_e, cx) => {
      try { this.searchBranchScroll.scroll_to_item(0, "top"); } catch {}
      cx.notify();
    });
    this.diffFindField.on("focus", (_e, cx) => {
      this.diffFindFocused = true; this.fieldFocus(this.diffFindField, true);
      if (!this.commitPointer) this.setCommitShift(false, cx);
    });
    this.diffFindField.on("blur", () => { this.diffFindFocused = false; this.fieldFocus(this.diffFindField, false); });
    this.diffFindField.on("change", (_e, cx) => {
      if (this.diffFind) { this.diffFind.query = String(this.diffFindField.value() ?? ""); this.diffFind.at = 0; }
      cx.notify();
    });
    this.diffFindField.on("submit", (e, cx) => this.diffFindJump(e?.modifiers?.shift ? -1 : 1, cx));
    this.stashMessage.on("focus", () => { this.fieldFocus(this.stashMessage, true); });
    this.stashMessage.on("blur", () => { this.fieldFocus(this.stashMessage, false); });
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
    this.spaceFolders = new Map(); // space id -> the folder a terminal there last gave
    this.space = this.spaceContext();
    const path = this.space.machine ? null : props()?.folder || this.space.path;
    const primed = this.bootstrap(path);
    // A full store refuses every write, so make room before the first one.
    sweepStorage();
    this.openPath(cx, path, { initial: true, primed });
    if (primed) this.primeCached(cx);
    cx.timer.every(HOUSEKEEP_MS, (cx) => this.housekeeping(cx));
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
      if (!this.syncSpace(cx)) { this.pumpMore(cx); this.receiveMenuCommand(cx); this.conflict.receiveMerge(cx); }
      this.agentJob.sync(cx);
      this.messageAgent.tick(cx);
      if ((this.commitShift || this.commitPointer) && this.commitInputBlocked()) {
        this.commitPointer = false;
        this.setCommitShift(false, cx);
      }
      this.conflict.sync(cx);
      this.pumpDeco(cx);
      this.watchVisibility(cx);
      this.tickRemote(cx);
      this.poll(cx);
      sweepStorage();
    });
    cx.spawn(async () => {
      for (;;) {
        let command;
        try { command = await nextCommand(); } catch { return; }
        if (this.closed) return;
        if (command === "focus") this.handle.focus();
        else if (command === "menu") this.receiveMenuCommand(cx);
        else if (command === "merge") this.conflict.receiveMerge(cx);
        else if (command === "refresh") this.refreshAll(cx);
        else if (command === "history") this.setView(this.historySection, cx);
        else if (command === "changes") this.setView("changes", cx);
        cx.notify();
      }
    });
    if (this.overlay) cx.spawn(async () => { if (!this.closed) this.handle.focus(); });
  }

  // The per-view state a repository or worktree switch discards: the search
  // query, the one-shot commit options, the file-history view, and the dialogs.
  // None of it is persisted in the snapshot.
  resetViewLocalState() {
    this.dismissAsks();
    this.diffSelect = null; this.diffHover = null; this.diffDrag = null; this.diffButtonPress = null;
    this.reflog.reset();
    this.refSections?.reset();
    this.conflict.reset();
    this.agentJob.reset();
    this.filesQuery = "";
    this.searchField.set_value("");
    this.searchFocused = false;
    this.resetCommitOptions();
    this.commitPushInfo = null;
    this.commitPushRetry = null;
    this.stashMessage.set_value("");
    this.commitSearch.set_value("");
    this.commitSearchFocused = false;
    this.searchBranchField.set_value("");
    this.searchBranchFocused = false;
    this.search = freshSearch();
    this.diffFind = null;
    this.diffFindField.set_value("");
    this.diffFindFocused = false;
    this.diffOptions = { whitespace: false, context: 3, side: false, image: false };
    this.fileHistory = null;
    this.stashes = freshStashes();
    this.stashesStale = false;
    if (this.menuToken) { setShared("gitstave.menu." + this.menuToken, null); this.menuToken = null; }
  }

  current(gen, root) {
    return !this.closed && this.gen === gen && Boolean(this.repo) && samePath(this.repo.root, root);
  }

  // Every dialog and menu that holds a worktree's state. All of them go when the
  // generation moves: what they captured is refused from then on, a read they
  // wait for is dropped, and one left behind keeps the keyboard. The conflict
  // prompt, its confirmation and the agent's are checked against their own
  // record and go with their modules in `resetViewLocalState`.
  dismissAsks() {
    this.branches.reset();
    this.reflog.ask = null;
    this.rowMenu = null;
    this.rowMenuItem = null;
    this.commitMenu = null;
    this.recentCommitAsk = null;
    this.dismissCommitDialog();
    this.discardAsk = null;
    this.discardRowsAsk = null;
    this.stashAsk = null;
    this.dropAsk = null;
    this.restoreAsk = null;
    this.dismissWorktreeAsk();
    this.operationAsk = null;
    this.remoteAsk = null;
    this.remoteOpen = false;
    this.worktreesOpen = false;
  }

  resetLoads() {
    this.dismissAsks();
    this.historyDrag = false;
    this.stashBusy = false; this.stashActionBusy = null; this.stashSeq++;
    this.historyBusy = false; this.historyAgain = false; this.historyAgainNow = false; this.historySeq++;
    this.changesBusy = false; this.changesAgain = false; this.changesAgainDirty = false; this.changesAgainNow = false; this.changesSeq++;
    this.remoteRejected = null;
    this.remoteTracking = null;
    this.operationEmpty = false;
    this.stashConflict = null;
    this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
    this.worktreesBusy = false; this.worktreesAgain = false; this.worktreesSeq++;
    this.refSections?.dropRead();
    this.loading = { history: false, changes: false };
    this.detailsSeq++; this.detailsWait++; this.commitDiffSeq++; this.changeDiffSeq++; this.compareSeq++;
    this.changeDiffBusy = null; this.changeDiffAgain = false;
    // A search read that was in flight when the repository moved is dropped
    // by its generation check; its busy flag comes back here.
    this.searchWait++;
    this.searchPending = null;
    this.search.loading = false;
  }

  // The folder Gitstave follows. Only a terminal says where the work is: a file
  // or diff tab (and Gitstave's own pane) is a mod with no folder, and a
  // space's `folder` is just where it was created, often another repository.
  // So a mod in focus keeps the space where its terminals last put it. Without
  // that, the space's first terminal decides, and its folder is the last resort.
  spaceContext() {
    const space = spaces().find((s) => s.active);
    if (space?.machine) return { id: space.id, machine: space.machine, path: null };
    const terminals = panes().filter((pane) => !pane.mod && pane.cwd);
    const last = this.spaceFolders.get(space?.id);
    const f = focused();
    let path = null;
    if (f?.terminal && (!space || f.space === space.id)) {
      path = f.cwd || (f.pane && terminals.find((pane) => pane.pane === f.pane)?.cwd);
    }
    if (!path && space) {
      const tab = space.tabs?.find((item) => item.active);
      const shown = tab ? terminals.filter((pane) => pane.tab === tab.id) : [];
      path = (shown.find((pane) => pane.focused)
        ?? shown.find((pane) => last && samePath(pane.cwd, last)) ?? shown[0])?.cwd;
    }
    path ||= last;
    if (!path) {
      for (const tab of space?.tabs ?? []) {
        path = terminals.find((pane) => pane.tab === tab.id)?.cwd;
        if (path) break;
      }
    }
    if (path) this.spaceFolders.set(space?.id, path);
    return { id: space?.id, machine: space?.machine, path: path || space?.folder || null };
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
      this.resetViewLocalState();
      this.watch.cancel();
      this.holdHistory();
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
      this.heldHistory = null;
      this.folderProblem = { path: null, message: this.space.machine
        ? "Choose a local repository to browse this space." : "Focus a terminal in a folder, or choose a repository." };
      cx.notify();
      return;
    }
    // The read a kept search was waiting for has just been dropped.
    if (keep && this.search.queued) this.scheduleSearch(cx, true);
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
        this.heldHistory = null;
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
      this.holdHistory();
      this.history = freshHistory(); this.changes = freshChanges();
      this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
      this.changesFingerprint = ""; this.changesRoot = null;
      this.resetViewLocalState();
      this.pane = "list";
      this.replaceHistory(repo);
      const cachedC = cachedChanges(repo.root);
      if (cachedC) this.applyChangesCache(cachedC, repo.root);
      const cachedW = cachedWorktrees(repo.root);
      if (cachedW) this.worktrees = cachedW.list;
    }
    if (!same || !this.watch.started) this.startWatches(cx);
    this.loadActive(cx, { refresh: true, initial: !same || opts.initial || opts.worktree, validate: Boolean(opts.worktree) });
    // loadActive reads History and Changes; a tab with its own list reads it.
    if (this.view === "reflog") this.reflog.load(cx);
    else if (this.view === "stashes") this.refreshStashes(cx, { quiet: this.stashes.loaded });
    else if (this.view === "branches" || this.view === "remotes") this.refSections.load(cx);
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
      changes: (cx) => this.watched("changes", () => this.queueChanges(cx, true)),
      // The Branches and Remotes list reloads while shown, otherwise only
      // goes stale; it decides that itself, hidden window included.
      refs: (cx) => {
        this.refSections.changed(cx);
        this.watched("history changes", () => { this.queueHistory(cx); this.queueChanges(cx, true); });
      },
      // A refs read already includes the worktree list.
      meta: (cx, refs) => { if (!refs) this.watched("meta", () => this.queueWorktrees(cx)); },
      // A push or drop from another terminal wakes only the stash view: no
      // history, changes or worktree read is spent on a stack that moved.
      stash: (cx) => this.watched("stash", () => this.queueStashes(cx)),
      config: (cx) => {
        this.refSections.changed(cx);
        if (this.commitShift || this.commitPushArmed || this.commitMenu) this.loadCommitPush(cx, true);
        else this.commitPushInfo = null;
      },
    });
  }

  // A hidden window runs no Git for watch events: they are remembered, and
  // showing the window reads what was marked once (`onShown`).
  hidden() { return hostWindow()?.visible === false; }

  watched(kinds, run) {
    if (this.closed) return;
    if (this.hidden()) { for (const k of kinds.split(" ")) this.missed[k] = true; return; }
    run();
  }

  // The wait before the next watch-driven read of one kind. `pace` keeps the
  // last event, the delay handed out and the last read's start and duration.
  paceDelay(pace, now, procs, base = CHANGE_DELAY_MS) {
    const quiet = now - pace.lastEvent > pace.delay + QUIET_MARGIN_MS;
    pace.lastEvent = now;
    let delay = base;
    if (!quiet) {
      const backoff = Math.min(BACKOFF_MAX_MS, 2 * pace.duration);
      const gap = pace.lastStart + (procs * 1000) / MAX_PROCS_PER_S - now;
      delay = Math.max(base, backoff, gap);
    }
    pace.delay = delay;
    return delay;
  }

  queueHistory(cx) {
    if (this.closed) return;
    const delay = this.paceDelay(this.historyPace, Date.now(), HISTORY_PROCS);
    if (this.historyTimer) return;
    this.historyTimer = true;
    cx.timer.after(delay, (cx) => {
      this.historyTimer = false;
      if (this.closed) return;
      if (this.hidden()) { this.missed.history = true; return; }
      cx.spawn(async (cx) => this.refreshHistory(cx, { refresh: true, quiet: true, watch: true }));
    });
  }

  // Ignored folders are not told apart from the others: their events only
  // meet the same backoff.
  queueChanges(cx, dirty = false) {
    if (this.closed) return;
    this.pendingChangesDirty = this.pendingChangesDirty || dirty;
    const pace = this.changesPace;
    const delay = this.paceDelay(pace, Date.now(), CHANGES_PROCS + (pace.diff ? DIFF_PROCS : 0));
    if (this.changesTimer) return;
    this.changesTimer = true;
    cx.timer.after(delay, (cx) => {
      this.changesTimer = false;
      if (this.closed) return;
      if (this.hidden()) { this.missed.changes = true; return; }
      const dirtyNow = this.pendingChangesDirty;
      this.pendingChangesDirty = false;
      cx.spawn(async (cx) => this.refreshChanges(cx, { refresh: true, quiet: true, dirty: dirtyNow, watch: true }));
    });
  }

  queueWorktrees(cx) {
    if (this.closed) return;
    const delay = this.paceDelay(this.worktreesPace, Date.now(), 1, 240);
    if (this.worktreesTimer) return;
    this.worktreesTimer = true;
    cx.timer.after(delay, (cx) => {
      this.worktreesTimer = false;
      if (this.closed) return;
      if (this.hidden()) { this.missed.meta = true; return; }
      this.loadWorktrees(cx, null, true);
    });
  }

  // A read the host never finished (an interrupted script skips catch and
  // finally) would keep its busy flag for good. Past READ_LIMIT_MS the flag is
  // cleared and the sequence number bumped, so the late result and its late
  // finally are ignored and the next refresh runs. Runs no Git and ignores
  // visibility; writes (pendingWrites, stashActionBusy) and moreBusy are not
  // touched.
  recoverStuckReads(now = Date.now()) {
    const stuck = (busy, start) => busy && now - start > READ_LIMIT_MS;
    if (stuck(this.historyBusy, this.historyStart)) {
      this.historyBusy = false; this.historyAgain = false; this.historySeq++; this.loading.history = false;
      this.heldHistory = null;
    }
    if (stuck(this.changesBusy, this.changesStart)) {
      this.changesBusy = false; this.changesAgain = false; this.changesAgainDirty = false; this.changesAgainNow = false; this.changesSeq++; this.loading.changes = false;
    }
    if (stuck(this.worktreesBusy, this.worktreesStart)) {
      this.worktreesBusy = false; this.worktreesAgain = false; this.worktreesSeq++;
    }
    const refs = this.refSections;
    if (stuck(refs.busy, refs.started)) {
      refs.busy = false; refs.again = false; refs.seq++; refs.loading = false; refs.stale = true;
    }
    if (stuck(this.stashBusy, this.stashStart)) {
      this.stashBusy = false; this.stashSeq++; this.stashesStale = true;
      if (this.stashes.loading) this.stashes = { ...this.stashes, loading: false };
    }

  }

  // The Branches and Remotes segment counts, null until their list loaded.
  sectionCount(section) {
    return this.refSections.count(section);
  }

  readable() {
    return !this.closed && !this.checkingMode && Boolean(this.repo) && this.validated && !this.resolving;
  }

  worktreeLocked(branchJob) {
    return this.branches.locked(branchJob) || this.agentJob.locked() || this.conflict.locked();
  }

  lockReason() {
    return this.branches.locked() ? "Wait for the branch action to finish." : conflictLockReason;
  }

  canWriteWorktree(gen, root, branchJob) {
    return this.current(gen, root) && !this.worktreeLocked(branchJob);
  }

  // Runs in every tab and runs no Git: frees stuck read flags, restarts a
  // failed watch (and then reads what it may have missed) and keeps paging
  // going.
  housekeeping(cx) {
    if (!this.closed) this.recoverStuckReads();
    // Search has a 30 s budget. Give the host time to deliver its rejection,
    // then release a read whose callback was interrupted by the runtime.
    if (!this.closed && this.searchRead && Date.now() - this.searchRead.started > 35_000) {
      const read = this.searchRead;
      this.searchRead = null;
      if (read.token === this.searchWait) {
        if (read.more) Object.assign(this.search, { loading: false, timedOut: true, hasMore: false });
        else this.landSearch(read.query, { timedOut: true });
        cx.notify();
      }
      if (this.searchPending === this.searchWait) this.scheduleSearch(cx, true);
      this.searchPending = null;
    }
    if (!this.readable()) return;
    if (this.moreWanted) this.askMore(cx);
    if (this.watch.started && !this.watch.healthy) {
      this.startWatches(cx);
      // start() reports healthy at once, even if it fails again. The read of
      // what was missed goes through the poll, so a watch that keeps failing
      // costs one read per POLL_MS, not one per restart.
      this.watchRestarted = true;
      if (this.hidden()) for (const k of Object.keys(this.missed)) this.missed[k] = true;
    }
  }

  // Changes only, while it shows and the window is visible: one read per
  // POLL_MS, rereading an open diff once (the host offers no cheap file stat,
  // so a same-status poll cannot tell whether the file changed). With an
  // unhealthy watch whichever tab shows is polled instead. The open worktree
  // list is refreshed at the same pace.
  poll(cx) {
    if (!this.readable() || this.hidden()) return;
    const now = Date.now();
    if (now - this.lastPoll < POLL_MS) return;
    if (this.view === "changes") {
      // The write is already obtaining fresh status. Let it finish before
      // polling, so the poll doesn't also open a preview of the old index.
      if (this.writing) return;
      cx.spawn(async (cx) => this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true }));
    }
    else if (this.watch.healthy && !this.watchRestarted) { this.lastPoll = now; return this.pollWorktrees(cx); }
    else if (this.view !== "reflog") this.readTab(cx);
    this.lastPoll = now; this.watchRestarted = false;
    if (this.view !== "history") this.pollWorktrees(cx);
  }

  pollWorktrees(cx) {
    if (this.worktreesOpen) this.loadWorktrees(cx);
  }

  // Reads the showing tab, quietly once it has loaded.
  readTab(cx) {
    if (this.view === "reflog") this.reflog.load(cx);
    else if (this.view === "stashes") this.refreshStashes(cx, { quiet: this.stashes.loaded });
    else if (this.view === "history") cx.spawn(async (cx) => this.refreshHistory(cx, { refresh: true, quiet: this.history.loaded }));
    else if (this.view === "branches" || this.view === "remotes") this.refSections.load(cx);
    else cx.spawn(async (cx) => this.refreshChanges(cx, { refresh: true, initial: !this.changes.loaded, quiet: this.changes.loaded, dirty: true }));
  }

  // The tab was entered, or the window came back: read it at once (Changes
  // without the watch delay) and restart the poll interval.
  enterTab(cx) {
    if (!this.readable()) return;
    this.lastPoll = Date.now(); this.watchRestarted = false;
    this.readTab(cx);
  }

  watchVisibility(cx) {
    const visible = !this.hidden();
    const shown = visible && !this.wasVisible;
    this.wasVisible = visible;
    if (shown) this.onShown(cx);
  }

  onShown(cx) {
    if (!this.readable()) return;
    const m = this.missed;
    this.missed = { changes: false, history: false, meta: false, stash: false };
    this.enterTab(cx);
    if ((m.changes || this.changes.conflictCount) && this.view !== "changes") {
      cx.spawn(async (cx) => this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true }));
    }
    if (m.history && this.view !== "history") cx.spawn(async (cx) => this.refreshHistory(cx, { refresh: true, quiet: true }));
    if (m.meta && !m.history && this.view !== "history") this.loadWorktrees(cx);
    if (m.stash && this.view !== "stashes") this.stashesStale = true;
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
      // The cached drawer and changes preview must not compete with first rows.
      this.readDrawer(cx);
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
    if (this.historyBusy) { this.historyAgain = true; this.historyAgainNow = this.historyAgainNow || !opts.watch; return; }
    const gen = this.gen, root = repo.root, scope = this.scope;
    const worktreesSeq = this.worktreesSeq;
    const seq = ++this.historySeq;
    this.historyBusy = true; this.historyStart = Date.now();
    this.historyPace.lastStart = this.historyStart;
    const wasLoading = !opts.quiet || !this.history.loaded;
    if (wasLoading) { this.loading.history = true; cx.notify(); }
    const started = Date.now();
    let changed = false;
    try {
      // A loaded view of this scope and repository lets Git stop at the signature
      // when nothing moved, and a changed one keeps as many commits as showed.
      const prior = this.history.loaded ? this.history.snapshot : null;
      const ours = prior && repo.commonDir && prior.scope === scope && samePath(prior.commonDir, repo.commonDir);
      const held = this.heldHistory;
      const snapshot = await historySnapshot(repo, scope,
        ours ? { known: prior.signature, count: this.history.commits.length }
          : this.heldFrom(repo) ? { count: held.history.commits.length } : undefined);
      if (this.historySeq !== seq || !this.current(gen, root) || this.scope !== scope) return;
      if (this.worktreesSeq === worktreesSeq) changed = this.loadWorktrees(cx, snapshot.worktrees);
      const tracking = { branch: snapshot.branch, upstream: snapshot.upstream };
      if (JSON.stringify(this.remoteTracking) !== JSON.stringify(tracking)) {
        this.remoteTracking = tracking;
        changed = true;
      }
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
        if (this.historySeq !== seq || !this.current(gen, root) || this.scope !== scope) return;
        if (this.history.pair === pair && available.includes(false)) {
          const keep = ends[available.indexOf(true)];
          this.closeDetails();
          if (keep) {
      if (this.search.active) this.search.selected = keep;
      this.selectCommit(keep, cx);
    }
        }
      }
      this.metrics.firstRows = this.metrics.firstRows ?? (Date.now() - this.openAt);
      this.metrics.firstUsable = this.metrics.firstUsable ?? this.metrics.firstRows;
      putHistory(repo.commonDir || repo.gitDir, root, scope, this.historyCacheState());
      if (!this.search.active) patchHistorySelection(root, scope, { selected: this.history.selected, parent: this.history.parent });
      this.readDrawer(cx);
      changed = true;
    } catch (e) {
      if (this.historySeq === seq && this.current(gen, root) && this.scope === scope) {
        this.history.error = String(e?.message ?? e);
        this.history.loaded = true;
        this.heldHistory = null;
        this.lastMessage = this.history.error;
        changed = true;
      }
    } finally {
      if (this.historySeq === seq && this.current(gen, root) && this.scope === scope) {
        this.loading.history = false;
        this.historyBusy = false;
        this.historyPace.duration = Date.now() - started;
        if (wasLoading || changed) cx.notify();
        if (this.historyAgain) {
          const now = this.historyAgainNow;
          this.historyAgain = false; this.historyAgainNow = false;
          if (now) this.refreshHistory(cx, { refresh: true, quiet: true });
          else this.queueHistory(cx);
        }
      }
    }
  }

  applyHistorySnapshot(snapshot) {
    const old = this.history;
    const selected = old.selected;
    const top = this.heldHistory ? null : this.historyTop();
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
    if (this.heldHistory) this.settleHeld();
    else this.keepHistoryTop(top);
  }

  // ---- the held graph ---------------------------------------------------
  //
  // Emptying `history` for a switch must not empty the screen. The frame that
  // was showing is held, and drawn by ui/held.js, until the replacement has
  // loaded (cached rows, a snapshot or an error) or there is nothing to load.
  // A second switch before that keeps holding the same frame.

  holdHistory() {
    const history = this.search.active
      ? { ...freshHistory(), snapshot: this.history.snapshot, commits: this.history.commits,
        rows: this.history.rows, width: this.history.width, loaded: this.history.loaded,
        nextLanes: this.history.nextLanes, nextOffset: this.history.nextOffset, hasMore: this.history.hasMore }
      : this.history;
    if (!history.commits.length) return;
    const common = history.snapshot?.commonDir ?? this.repo?.commonDir, top = this.historyTop();
    if (common) this.historyTops.set(this.topKey(common), top?.hash ?? null);
    this.heldHistory = { history, scope: this.scope, common, root: this.repo?.root, top };
  }

  topKey(common) { return `${norm(common).toLowerCase()}|${this.scope}`; }

  heldFrom(repo, held = this.heldHistory) {
    const common = repo?.commonDir || repo?.gitDir;
    return Boolean(held?.common && common && samePath(held.common, common));
  }

  // Fills an emptied history for `repo`. The held graph itself carries on when
  // it shows the same thing: the same checkout, or every ref of the same
  // repository, where only the HEAD mark differs. The refresh that follows
  // then replaces it in place. Otherwise the cache, and with neither the held
  // frame stays up until the read arrives.
  replaceHistory(repo, hint = repo) {
    const held = this.heldHistory;
    if (held && held.scope === this.scope && this.heldFrom(repo)
      && (this.scope === "all" || samePath(held.root, repo.root))) {
      const h = held.history;
      this.history = {
        ...h, ...this.settledReads(h), error: null,
        commits: redecorateCommits(h.commits, hint?.head ?? null, hint?.branch ?? null),
      };
      this.heldHistory = null;
      this.saveHistorySelection();
      return;
    }
    const cached = this.cachedHistoryFor(repo, hint);
    if (cached) this.applyHistoryCache(cached, repo.root, hint);
  }

  // The switch dropped the reads in flight for the drawer, so what they were
  // loading is marked unread: it is read again instead of waited for.
  settledReads(h) {
    return {
      detailsLoading: false, detailsKey: h.detailsLoading ? null : h.detailsKey,
      compareLoading: false, compareKey: h.compareLoading ? null : h.compareKey,
      diffLoading: false, diff: h.diffLoading ? null : h.diff, diffKey: h.diffLoading ? null : h.diffKey,
    };
  }

  // A replacement has loaded: the held frame goes, and its selection, drawer
  // and scroll position move over when it is the same repository and the
  // commits are there. Otherwise the remembered ones of what loaded apply.
  settleHeld() {
    const held = this.heldHistory, h = this.history;
    if (!held) return;
    this.heldHistory = null;
    if (this.search.active) { this.keepHistoryTop(held.top); return; }
    const old = held.history, has = (sha) => this.historyIndex(sha) >= 0;
    if (this.heldFrom(h.snapshot, held)) {
      const ends = old.pair ? [old.pair.from, old.pair.to].filter(Boolean) : [old.selected];
      if (ends.length && ends.every(has)) {
        Object.assign(h, {
          selected: old.selected, parent: old.parent, details: old.details, detailsError: old.detailsError,
          pair: old.pair, compare: old.compare, compareError: old.compareError, ...this.settledReads(old),
        });
      }
      this.keepHistoryTop(held.top);
    } else {
      const index = this.historyIndex(this.historyTops.get(this.topKey(h.snapshot?.commonDir)));
      try { this.historyScroll.scroll_to_item(Math.max(0, index), "top"); } catch {}
    }
    if (!h.selected && !h.pair) {
      const saved = historySelection(this.repo?.root, this.scope);
      if (saved?.selected && has(saved.selected)) Object.assign(h, { selected: saved.selected, parent: saved.parent ?? null });
    }
  }

  // Reads whatever the drawer shows that is not loaded yet.
  readDrawer(cx) {
    if (this.history.pair?.to) { if (!this.history.compareLoading) this.loadComparison(cx); }
    else if (this.history.selected) this.scheduleDetails(cx, true);
  }

  // The commit in the list's top row, null at the very top: there new commits
  // should come into view.
  historyTop() {
    let y = 0;
    try { y = Number(this.historyScroll.offset().y) || 0; } catch {}
    const index = Math.floor(y / ROW), hash = index > 0 ? this.commitHashAt(index) : null;
    return hash ? { hash, index } : null;
  }

  // The scroll offset survives a replacement by itself; it only has to move
  // when the commit it was showing has.
  keepHistoryTop(top) {
    const index = top ? this.historyIndex(top.hash) : -1;
    if (index < 0 || index === top.index) return;
    try { this.historyScroll.scroll_to_item(index, "top"); } catch {}
  }

  setScope(scope, cx) {
    if (scope === this.scope) { cx.notify(); return; }
    if (this.search.active || this.search.text) this.clearSearch(cx);
    this.saveHistorySelection();
    this.holdHistory();
    this.scope = scope;
    this.detailsSeq++; this.detailsWait++; this.commitDiffSeq++; this.compareSeq++;
    this.rowMenu = null;
    this.dismissCommitDialog();
    this.historyBusy = false; this.historyAgain = false; this.historySeq++;
    // A scope switch starts a different snapshot, so no pagination state from
    // the old one may survive: a stale latch would block every later fetch at
    // the same offset.
    this.moreBusy = false; this.loadingMore = false; this.moreAsked = null; this.moreWanted = false; this.moreFailedAt = 0;
    const root = this.repo?.root;
    const shared = root && this.repo ? this.cachedHistoryFor(this.repo, this.repo) : null;
    this.pane = "list";
    this.history = freshHistory();
    if (shared) {
      this.applyHistoryCache(shared, root, this.repo);
      this.readDrawer(cx);
    }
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
    if (this.history.loaded) this.settleHeld();
  }

  historyCacheState() {
    const h = this.history;
    return {
      snapshot: h.snapshot, commits: h.commits, rows: h.rows, width: h.width,
      nextLanes: h.nextLanes, nextOffset: h.nextOffset, hasMore: h.hasMore,
      selected: this.search.active ? null : h.selected, parent: this.search.active ? null : h.parent,
    };
  }

  // Called only from the virtual-list builder, i.e. from inside layout. Record
  // the intent and return: `cx.spawn()`/`cx.notify()` (and any handler or
  // state constructor) are refused there by the gpui-kit contract, and a throw
  // there once wedged the whole pagination path. `pumpMore`, the poll task and
  // the keyboard paths below are the legal places that act on the flag.
  requestMore() {
    if (this.closed) return;
    // The search results page through the same intent flag.
    if (this.search.active && this.view === "history") {
      if (this.search.results && this.search.hasMore && !this.search.stale) this.moreWanted = true;
      return;
    }
    if (!this.history.hasMore) return;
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

  // A big diff's decoration is sliced - see diff-rows.js - so no render can
  // outrun the host's script budget; every render advances one slice. The
  // one-second tick starts a chain of short turns that colours the rest
  // between frames, so it finishes without waiting for the pointer to cause
  // renders. Each turn works about DECO_TURN_MS, then yields through a timer;
  // the screen is redrawn at most every DECO_REDRAW_MS, plus once at the end.
  // The rows and path are exactly what each view hands decorateDiffRows.
  decoDiffs() {
    const list = [];
    const add = (d) => {
      if (d && !d.loading && Array.isArray(d.rows) && d.rows.length) list.push([d.rows, d.path]);
    };
    add(this.changes.diff); add(this.history.diff);
    add(this.stashes?.diff); add(this.fileHistory?.diff);
    return list.filter(([rows, path]) => decoPending(rows, path));
  }

  pumpDeco(cx) {
    if (this.closed || this.checkingMode) return;
    // An interrupt skips finally, so a turn cannot clear its own flag: the
    // chain records when its next turn was scheduled, and one that has not
    // turned for over a second is dead and restarted.
    if (this.decoChainAt && Date.now() - this.decoChainAt < 1000) return;
    if (!this.decoDiffs().length) return;
    this.decoRedrawAt = 0; this.decoDirty = false;
    this.decoTurn(cx);
  }

  decoTurn(cx) {
    if (this.closed) return;
    const deadline = Date.now() + DECO_TURN_MS;
    let pending = this.decoDiffs();
    while (pending.length) {
      for (const [rows, path] of pending) decorateDiffRows(rows, path);
      this.decoDirty = true;
      if (Date.now() >= deadline) break;
      pending = this.decoDiffs();
    }
    const now = Date.now();
    pending = this.decoDiffs();
    if (this.decoDirty && (!pending.length || now - (this.decoRedrawAt ?? 0) >= DECO_REDRAW_MS)) {
      this.decoDirty = false; this.decoRedrawAt = now;
      cx.notify();
    }
    if (!pending.length) { this.decoChainAt = 0; return; }
    this.decoChainAt = now;
    cx.timer.after(DECO_YIELD_MS, (cx) => this.decoTurn(cx));
  }

  askMore(cx) {
    if (this.closed) return;
    // Search results page through the same latch: one fetch at a time,
    // deduplicated by the offset it would read.
    if (this.search.active && this.view === "history") {
      if (!this.search.hasMore || this.search.stale) { this.moreWanted = false; return; }
      this.moreWanted = false;
      if (this.searchRead || this.search.loading) return;
      cx.spawn(async (cx) => this.loadSearch(cx, true));
      return;
    }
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

  // ---- history search ---------------------------------------------------

  searchable() {
    const { mode, text } = this.search;
    return Boolean(mode === "content" || mode === "path" ? text : text.trim());
  }

  // A new query leaves what is drawn alone, results and drawer included, until
  // its own first page lands (landSearch). An emptied one has nothing to wait
  // for and goes back to the graph. The running read owns a separate latch, so
  // clearing the field or switching worktrees cannot start another Git search
  // before it settles.
  invalidateSearch(cx, immediate = false) {
    const s = this.search;
    this.searchWait++;
    this.searchPending = null;
    this.rowMenu = null;
    s.loading = s.queued = false;
    s.stale = this.searchable();
    if (!s.stale) {
      if (s.selected) this.closeDetails();
      Object.assign(s, { active: false, results: null, selected: null, shown: null,
        error: null, timedOut: false, hasMore: false, nextOffset: 0 });
    } else if (s.mode !== "content") this.scheduleSearch(cx, immediate);
    cx.notify();
  }

  searchTextChanged(cx) {
    const text = String(this.commitSearch.value() ?? "");
    if (text === this.search.text) return;
    this.search.text = text;
    this.invalidateSearch(cx);
  }

  runSearchNow(cx) {
    this.searchTextChanged(cx);
    this.scheduleSearch(cx, true);
  }

  scheduleSearch(cx, immediate = false) {
    if (this.checkingMode || !this.searchable()) return;
    if (this.searchRead?.token === this.searchWait && !this.searchRead.more) return;
    const token = ++this.searchWait;
    this.search.queued = this.search.stale = true;
    const start = (cx) => {
      if (this.closed || !this.repo || token !== this.searchWait) return;
      // Asked while the repository is being confirmed: run once it is.
      if (!this.readable()) { cx.timer.after(SEARCH_REST_MS, start); return; }
      cx.spawn(async (cx) => {
        if (token === this.searchWait) await this.loadSearch(cx);
      });
    };
    if (immediate) start(cx);
    else cx.timer.after(SEARCH_REST_MS, start);
  }

  clearSearch(cx) {
    this.searchWait++;
    this.searchPending = null;
    if (this.search.selected) this.closeDetails();
    this.commitSearch.set_value("");
    this.search = freshSearch();
    this.searchBranchField.set_value("");
    this.rowMenu = null;
    this.handle.focus();
    cx.notify();
  }

  async loadSearch(cx, more = false) {
    if (!this.readable()) return;
    if (this.searchRead) {
      if (!more) this.searchPending = this.searchWait;
      return;
    }
    if (more && (!this.search.hasMore || this.search.stale)) return;
    const repo = this.repo, gen = this.gen, root = repo.root;
    const token = this.searchWait;
    const s = this.search;
    const query = { mode: s.mode, text: s.text, pick: s.pick, refs: s.branches };
    const read = { token, more, query, started: Date.now() };
    const current = () => this.searchRead === read && this.current(gen, root) && token === this.searchWait;
    const offset = more ? s.nextOffset : 0;
    this.searchRead = read;
    s.loading = !more;
    cx.notify();
    try {
      const page = await searchCommits(repo, query, { offset, pageSize: SEARCH_PAGE });
      if (!current()) return;
      const hasMore = Boolean(page.hasMore && page.nextOffset > offset);
      if (!more) this.landSearch(query, { results: page.commits, hasMore, nextOffset: page.nextOffset });
      else {
        const seen = new Set(s.results.map((c) => c.hash));
        s.results = [...s.results, ...page.commits.filter((c) => !seen.has(c.hash))];
        Object.assign(s, { hasMore, nextOffset: page.nextOffset });
      }
    } catch (e) {
      if (!current()) return;
      const message = String(e?.message ?? e);
      const timedOut = /timeout|timed out|ETIMEDOUT/i.test(message);
      const outcome = { timedOut, error: timedOut ? null : message, hasMore: false };
      if (more) Object.assign(s, outcome);
      else this.landSearch(query, outcome);
    } finally {
      if (this.searchRead !== read) return;
      const same = current();
      this.searchRead = null;
      if (same) {
        s.loading = false;
        cx.notify();
      }
      if (this.searchPending === this.searchWait) {
        this.searchPending = null;
        if (!same) this.scheduleSearch(cx, true);
      }
    }
  }

  // The answer to a query takes the screen: its first page, no results, or how
  // it failed. A selection whose commits are all in it stays, drawer included.
  landSearch(query, outcome) {
    const s = this.search, h = this.history;
    Object.assign(s, { active: true, results: null, selected: null, error: null, timedOut: false, hasMore: false,
      nextOffset: 0, loading: false, queued: false, stale: false,
      shown: { text: query.text, branches: query.refs } }, outcome);
    this.moreWanted = false;
    const found = new Set((s.results ?? []).map((c) => c.hash));
    const picked = [h.selected, ...(h.marks ?? []), h.pair?.from, h.pair?.to].filter(Boolean);
    if (picked.length && picked.every((sha) => found.has(sha))) s.selected = h.selected;
    else this.closeDetails();
    try { this.searchScroll.scroll_to_item(0, "top"); } catch {}
  }

  searchRowClicked(key, cx) {
    // A click on a frame drawn before the graph came back.
    if (!this.search.active) return;
    if (key === "__more") { this.askMore(cx); return; }
    if (!(this.search.results ?? []).some((c) => c.hash === key)) return;
    const mods = this.lastMods;
    this.lastMods = null;
    if (mods?.control || mods?.platform) {
      this.controlCommitClicked(key, cx);
      return;
    }
    this.search.selected = key;
    // The drawer follows the picked result as a plain single selection.
    this.clearPairState();
    this.history.selected = key;
    this.history.parent = null;
    this.history.details = null; this.history.detailsKey = null;
    this.history.diff = null; this.history.diffKey = null; this.history.diffFile = null;
    this.handle.focus();
    this.scheduleDetails(cx, true);
    cx.notify();
  }

  searchIndex(hash = this.search.selected) {
    if (!hash) return -1;
    return (this.search.results ?? []).findIndex((c) => c.hash === hash);
  }

  moveSearch(delta, cx) {
    const results = this.search.results ?? [];
    if (!results.length) return;
    let index = this.searchIndex();
    if (index < 0) index = delta > 0 ? -1 : 0;
    index = Math.max(0, Math.min(results.length - 1, index + delta));
    this.lastMods = null;
    this.searchRowClicked(results[index].hash, cx);
    try { this.searchScroll.scroll_to_item(index, "center"); } catch {}
    if (this.search.hasMore && index >= results.length - 2) this.askMore(cx);
  }

  // The branches the scope picker offers: the snapshot's local branches, with
  // the current one first, that match its filter. A detached HEAD offers no
  // names, and the search runs over HEAD itself. Kept per refs array, so a
  // redraw costs nothing in a repository with thousands of branches.
  searchBranchOptions() {
    const refs = this.history.snapshot?.refs ?? NO_REFS, current = this.repo?.branch ?? null;
    const query = String(this.searchBranchField.value() ?? "").trim().toLowerCase();
    let kept = searchBranchCache.get(refs);
    if (kept?.current !== current) {
      const names = refs.filter((ref) => ref.kind === "branch").map((ref) => ref.name);
      kept = { current, names: [...new Set([...(current ? [current] : []), ...names])] };
      searchBranchCache.set(refs, kept);
    }
    if (kept.query !== query) {
      kept.query = query;
      kept.shown = query ? kept.names.filter((name) => name.toLowerCase().includes(query)) : kept.names;
    }
    return kept.shown;
  }

  toggleSearchModePanel(cx) {
    const open = !this.search.modeOpen;
    this.closeSearchPanels(cx);
    this.search.modeOpen = open;
  }

  toggleSearchBranchPanel(cx) {
    const open = !this.search.branchesOpen;
    this.closeSearchPanels(cx);
    if (!open) return;
    this.searchBranchField.set_value("");
    this.search.branchesOpen = true;
    this.searchBranchField.focus();
  }

  closeSearchPanels(cx) {
    if (this.search.branchesOpen && this.searchBranchFocused) {
      this.searchBranchFocused = this.inputFocused = false;
      this.searchBranchField.blur();
      this.handle.focus();
    }
    this.search.modeOpen = this.search.branchesOpen = false;
    cx.notify();
  }

  setSearchMode(mode, cx) {
    if (!["message", "author", "sha", "path", "content"].includes(mode)) return;
    this.closeSearchPanels(cx);
    if (this.search.mode === mode) { cx.notify(); return; }
    this.search.mode = mode;
    this.invalidateSearch(cx, true);
  }

  setSearchPick(pick, cx) {
    if (this.search.pick === pick) return;
    this.search.pick = pick === "g" ? "g" : "s";
    this.invalidateSearch(cx);
  }

  toggleSearchBranch(name, cx) {
    if (typeof name !== "string" || !name) return;
    const branches = [...(this.search.branches ?? [])];
    const at = branches.indexOf(name);
    if (at >= 0) branches.splice(at, 1);
    else branches.push(name);
    this.search.branches = branches;
    this.invalidateSearch(cx, true);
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

  // `commits` is the list the clicked frame drew: a click from an older
  // frame is dropped. A second press on the same row in the same generation,
  // without Ctrl, is a double-click: it opens the checkout dialog for the
  // row's branch labels and the commit. The first click selects at once in
  // every layout: the drawer sits under the graph, so nothing waits for a
  // possible second click.
  commitRowClicked(key, cx, commits = this.history.commits) {
    // A click on the graph as it was drawn before the results replaced it.
    if (this.search.active) return;
    const press = this.commitPress;
    this.commitPress = null;
    const previous = this.lastCommitClick;
    this.lastCommitClick = null;
    if (commits !== this.history.commits) { this.lastMods = null; return; }
    if (key === "__more") { this.askMore(cx); return; }
    const mods = this.lastMods;
    this.lastMods = null;
    if (mods?.control || mods?.platform) { this.controlCommitClicked(key, cx); return; }
    const gen = this.gen;
    if (press?.click_count === 2 && previous?.key === key && previous.gen === gen && previous.commits === commits) {
      this.commitDoubleClicked(key, cx);
      return;
    }
    if (press?.click_count > 2) return;
    this.lastCommitClick = { key, gen, commits };
    // A normal click goes back to one selected commit: the pair, if any, is
    // dropped and the parent-based drawer returns.
    this.selectCommit(key, cx);
  }

  // The branch labels of a row, local and remote, by name.
  branchLabels(hash) {
    const refs = this.commitOf(hash)?.refs ?? [];
    return {
      locals: refs.filter((ref) => ref.kind === "branch").map((ref) => ref.name),
      names: refs.filter((ref) => ref.kind === "remote").map((ref) => ref.name),
    };
  }

  // A double-clicked row goes to the checkout dialog: its local labels, its
  // remote labels, then the commit itself in detached HEAD. A row with
  // nothing left once resolved stays as the first click left it: selected.
  commitDoubleClicked(hash, cx) {
    const repo = this.repo;
    const commit = this.commitOf(hash);
    if (!commit || repo?.bare || !this.validated || this.worktreeLocked()) {
      cx.notify();
      return;
    }
    const { locals, names } = this.branchLabels(hash);
    this.branches.resolveCheckout({ names, locals, hash, gen: this.gen, root: repo.root,
      head: repo.head ?? null, branch: repo.branch ?? null,
      commit: { short: commit.short ?? shortSha(hash), subject: commit.subject ?? "" } }, cx);
    cx.notify();
  }

  // Ctrl+click builds the comparison pair, and extends it: the marked rows
  // are an ordered selection. With no marks yet the click bootstraps the same
  // way it always did - the already selected row becomes From - and the first
  // two marks are the pair; a third mark extends the batch for the row menu's
  // cherry-pick and revert instead of replacing the second pick. Ctrl+click a
  // marked row unmarks it.
  controlCommitClicked(hash, cx) {
    const h = this.history;
    if ((this.search.active ? this.searchIndex(hash) : this.historyIndex(hash)) < 0) return;
    if (!(h.marks instanceof Set)) h.marks = new Set();
    const marks = h.marks;
    // The plain selection counts as the first mark when a mark is added to
    // it, so a selected row plus one ctrl-click is still a comparison.
    if (!marks.size && h.selected && h.selected !== hash) marks.add(h.selected);
    if (marks.has(hash)) marks.delete(hash);
    else marks.add(hash);
    const picked = [...marks];
    if (this.search.active) this.search.selected = picked.includes(hash) ? hash : picked.at(-1) ?? null;
    if (!picked.length) {
      // The only mark was removed: back to a plain selection of nothing.
      this.closeDetails();
      cx.notify();
      return;
    }
    if (picked.length === 1) {
      // The pair's From, with the drawer on it.
      h.pair = { from: picked[0], to: null };
      this.resetCompareState();
      h.selected = picked[0];
      this.saveHistorySelection();
      this.scheduleDetails(cx, true);
      cx.notify();
      return;
    }
    if (picked.length === 2) {
      // The ordered pair: click order is From then To.
      h.pair = { from: picked[0], to: picked[1] };
      h.selected = picked[1];
      this.openComparison(cx);
      return;
    }
    // Three or more: a batch for the row menu, with no comparison.
    h.pair = null;
    this.resetCompareState();
    this.selectCommit(this.search.selected ?? (marks.has(hash) ? hash : picked.at(-1)), cx, { keepPair: true });
  }

  resetCompareState() {
    const h = this.history;
    h.compare = null; h.compareKey = null; h.compareLoading = false; h.compareError = null;
  }

  clearPairState() {
    this.compareSeq++;
    this.history.pair = null;
    if (this.history.marks instanceof Set) this.history.marks.clear();
    this.resetCompareState();
  }

  // The pair is complete: show the comparison in the drawer and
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
    // A retried read keeps its error on screen until it has answered.
    if (this.history.compareKey !== key) this.history.compareError = null;
    this.history.compareKey = key;
    this.history.compare = null;
    this.history.compareLoading = true;
    if (this.view === "history") cx.notify();
    cx.spawn(async (cx) => {
      try {
        const compare = await compareDetails(repo, pair.from, pair.to);
        if (!this.current(gen, root) || this.compareSeq !== seq
          || this.history.pair?.from !== pair.from || this.history.pair?.to !== pair.to) return;
        this.history.compare = compare;
        this.history.compareError = null;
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

  openCompareDiff(cx, file, opts = {}) {
    const repo = this.repo, pair = this.history.pair;
    if (!repo || !pair?.from || !pair.to || !file) return;
    const key = `${pair.from}|${pair.to}|${file.path}`;
    if (this.history.diffKey === key && this.history.diff && !opts.force) return;
    const old = this.history.diff;
    this.history.diffKey = key;
    this.history.diffFile = file;
    this.history.diff = old?.path === file.path ? { ...old, loading: true } : { path: file.path, rows: [], loading: true, add: 0, del: 0 };
    this.history.diffLoading = true;
    const gen = this.gen, root = repo.root, seq = ++this.commitDiffSeq;
    cx.notify();
    cx.spawn(async (cx) => {
      const started = Date.now();
      try {
        const diff = await compareDiff(repo, pair.from, pair.to, file,
          { ignoreWhitespace: this.diffOptions.whitespace, context: this.diffOptions.context });
        if (!this.current(gen, root) || this.commitDiffSeq !== seq || this.history.diffKey !== key) return;
        this.history.diff = { ...diff, width: diffWidth(diff.rows ?? []) };
        this.attachImage("history", this.history.diff, snapshotImageSides(pair.from, pair.to, diff), cx);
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
    if (this.search.active) this.search.selected = hash;
    if (this.history.selected !== hash) {
      this.history.selected = hash;
      this.history.restoreFrom = null;
      this.history.parent = null;
      this.history.details = null;
      this.history.detailsKey = null;
      this.history.diff = null;
      this.history.diffKey = null;
    }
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

  // Details load once the selection has rested DETAILS_REST_MS: each call
  // restarts the wait (timers cannot be cancelled, so the token voids the older
  // ones), and holding a key loads only the last commit. A repository switch
  // bumps the token through resetLoads, a scope switch fails the scope check.
  scheduleDetails(cx, immediate = false) {
    if (!this.history.selected) return;
    const token = ++this.detailsWait;
    if (immediate) { cx.spawn(async (cx) => this.loadDetails(cx)); return; }
    const gen = this.gen, scope = this.scope;
    cx.timer.after(DETAILS_REST_MS, (cx) => {
      if (this.closed || token !== this.detailsWait || gen !== this.gen || scope !== this.scope) return;
      cx.spawn(async (cx) => this.loadDetails(cx));
    });
  }

  async loadDetails(cx) {
    const repo = this.repo, sha = this.history.selected;
    if (!repo || !sha || this.history.pair?.to) return;
    const key = `${sha}|${this.history.parent ?? ""}`;
    if (this.history.detailsKey === key && this.history.details) return;
    const gen = this.gen, root = repo.root;
    const seq = ++this.detailsSeq;
    if (this.history.detailsKey !== key) this.history.detailsError = null;
    this.history.detailsKey = key;
    this.history.detailsLoading = true;
    if (this.history.details?.sha !== sha) this.history.details = null;
    if (this.view === "history") cx.notify();
    const started = Date.now();
    try {
      const details = await commitDetails(repo, sha, this.history.parent);
      if (!this.current(gen, root) || this.detailsSeq !== seq || this.history.selected !== sha) return;
      this.history.details = details;
      this.history.detailsError = null;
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

  commitFileClicked(key, cx) {
    const file = this.history.details?.files?.find((f) => f.path === key);
    if (!file) return;
    if (this.history.restoreFrom === this.history.selected) this.restoreFileClicked(key, cx);
    else this.openCommitDiff(cx, file);
  }

  toggleRestoreFiles(cx) {
    if (this.worktreeLocked()) return;
    const h = this.history;
    h.restoreFrom = h.restoreFrom === h.selected ? null : h.selected;
    cx.notify();
  }

  // A right-click on a drawer file opens the restore dialog; the write is
  // the queued, stale-checked restore behind it.
  restoreFileClicked(key, cx) {
    if (this.checkingMode || this.menuMode || !this.repo || this.rowAsk || this.worktreeAsk) return;
    const file = this.history.details?.files?.find((f) => f.path === key);
    if (file) this.openRestoreFileAsk(file, cx);
  }

  // The drawer's host button: the remote URL is read on demand, the way the
  // row menu reads it while it opens.
  openDetailHost(cx) {
    const repo = this.repo, hash = this.history.selected, gen = this.gen;
    if (!repo || !hash) return;
    this.lastMessage = "Reading the remote\u2026";
    cx.notify();
    cx.spawn(async (cx) => {
      let info = null;
      try { info = await remoteCommitUrl(repo, hash); } catch { info = null; }
      if (!this.current(gen, repo.root)) return;
      if (info === null) this.lastMessage = "No Git remote is configured.";
      else if (!info.url) this.lastMessage = `The remote ${info.remote} is not on GitHub or GitLab.`;
      else {
        this.lastMessage = `Opening ${info.url}\u2026`;
        cx.notify();
        const error = await openWebUrl(info.url);
        if (!this.current(gen, repo.root)) return;
        this.lastMessage = error ?? `Opened ${info.url}.`;
      }
      cx.notify();
    });
  }

  // The drawer's patch and worktree buttons reuse the menu actions' paths,
  // with the drawer's commit and the state on screen.
  detailPatch(cx) {
    const hash = this.history.selected;
    if (!this.repo || !hash) return;
    this.saveCommitPatchAction({ gen: this.gen, root: this.repo.root, hash, short: shortSha(hash) }, cx);
  }

  detailWorktree(cx) {
    const hash = this.history.selected;
    if (!this.repo || !hash) return;
    this.openWorktreeAsk({
      gen: this.gen, root: this.repo.root, hash, short: shortSha(hash),
      subject: this.history.details?.subject ?? "",
    }, cx);
  }

  openCommitDiff(cx, file, opts = {}) {
    const repo = this.repo, sha = this.history.selected;
    if (!repo || !sha || !file) return;
    const parent = this.history.details?.parent ?? this.history.parent ?? null;
    const key = `${sha}|${parent ?? ""}|${file.path}`;
    if (this.history.diffKey === key && this.history.diff && !opts.force) return;
    const old = this.history.diff;
    this.history.diffKey = key;
    this.history.diffFile = file;
    this.history.diff = old?.path === file.path ? { ...old, loading: true } : { path: file.path, rows: [], loading: true, add: 0, del: 0 };
    this.history.diffLoading = true;
    const gen = this.gen, root = repo.root, seq = ++this.commitDiffSeq;
    cx.notify();
    cx.spawn(async (cx) => {
      const started = Date.now();
      try {
        // The parents commitDetails read for this very commit spare a git round.
        const known = this.history.details?.sha === sha ? this.history.details.parents : null;
        const diff = await commitDiff(repo, sha, parent, file, {
          ...(known ? { parents: known.map((p) => p.sha) } : {}),
          ignoreWhitespace: this.diffOptions.whitespace, context: this.diffOptions.context,
        });
        if (!this.current(gen, root) || this.commitDiffSeq !== seq || this.history.diffKey !== key) return;
        this.history.diff = { ...diff, width: diffWidth(diff.rows ?? []) };
        // The parent the read compared with: a root commit has none.
        this.attachImage("history", this.history.diff, snapshotImageSides(diff.parent ?? parent ?? null, sha, diff), cx);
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
    this.diffSelect = null; this.diffDrag = null;
    this.history.diff = null; this.history.diffKey = null; this.history.diffLoading = false; this.history.diffFile = null;
  }

  closeDetails() {
    this.search.selected = null;
    this.history.restoreFrom = null;
    this.history.parent = null; this.history.selected = null; this.history.details = null; this.history.detailsKey = null;
    this.history.diff = null; this.history.diffKey = null;
    this.clearPairState();
    this.pane = "list";
    this.historyCollapsed = false;
    this.saveHistorySelection();
  }

  // ---- the resizable split --------------------------------------------
  //
  // The History body is one measured box: its height (minus the fixed chrome
  // above the graph, HISTORY_CHROME_H) is what the divider drag splits. The graph
  // and the drawer always share it, at every width and height. The
  // preference is the user's dragged height; every render re-clamps it
  // against the room there actually is, so a shrunken pane stays usable and
  // a regrown one restores the chosen split.

  measureHistoryArea(size, cx) {
    const zoom = Number(settings().zoom) || 1;
    const width = size.width / zoom, height = size.height / zoom;
    const had = this.historyViewport;
    if (had && Math.abs(had.width - width) < 1 && Math.abs(had.height - height) < 1) return;
    this.historyViewport = { width, height };
    cx.notify();
  }

  historySplitHeight() {
    const height = Number(this.historyViewport?.height);
    return Number.isFinite(height) && height > 0 ? height - HISTORY_CHROME_H : null;
  }

  // The drawer's height. While there is room for three commit rows beside a
  // drawer of DETAIL_MIN_H, the drawer follows the preference between those
  // limits. With less, the drawer gives up its minimum first, down to half
  // the room, and below that the graph and the drawer share it evenly: the
  // drawer stays on screen at any height.
  historyDetailPx() {
    const pref = this.historyDetailPref ?? this.detailHeight();
    const split = this.historySplitHeight();
    if (split == null) return Math.max(DETAIL_MIN_H, Math.min(360, pref));
    const room = Math.max(0, split - DETAIL_DIVIDER_H);
    if (this.historyCollapsed) return room;
    const max = room - GRAPH_MIN_ROWS * ROW;
    if (max < DETAIL_MIN_H) return Math.max(max, Math.floor(room / 2));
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
    // A collapsed graph comes back only once the pointer has really moved,
    // so the first press of a double-click never reopens it.
    if (this.historyCollapsed) {
      if (this.historyDragFrom == null) { this.historyDragFrom = y; return; }
      if (Math.abs(y - this.historyDragFrom) < 4) return;
      this.historyCollapsed = false;
    }
    // The pointer names the divider's place inside the measured body; the
    // drawer takes everything below it.
    this.historyDetailPref = Math.max(DETAIL_MIN_H, Math.min(max, height - y - DETAIL_DIVIDER_H));
    cx.notify();
  }

  // ---- the row menu ----------------------------------------------------

  // The row event supplies its full ID, then the bubbling press on the
  // History body positions the popup in the same coordinates it is drawn in.
  // A row of the search results opens the same menu: its commit is looked up
  // wherever the list on screen holds it.
  openHistoryRowMenu(key, _event, cx) {
    if (this.checkingMode || !this.repo || this.rowAsk) return;
    this.rowMenu = null;
    const commit = this.commitOf(key);
    if (!commit) { cx.notify(); return; }
    this.handle.focus();
    const repo = this.repo;
    const sources = (commit.refs ?? []).filter((ref) => ref.kind === "remote"
      || (ref.kind === "branch" && ref.name !== repo.branch));
    // An extended selection that includes this row acts as the batch for
    // cherry-pick and revert; its order is the graph's, not the click order.
    const marks = this.history.marks instanceof Set && this.history.marks.has(key) && this.history.marks.size > 1
      ? this.orderedMarks() : null;
    this.rowMenuItem = null;
    this.rowMenuScroll.scroll_to_item(0, "top");
    this.rowMenu = {
      sources, worktrees: (commit.refs ?? []).filter((ref) => ref.kind === "worktree"),
      hash: commit.hash, short: commit.short ?? commit.hash.slice(0, 8), subject: commit.subject,
      parents: commit.parents ?? [], merge: commit.parents.length > 1,
      gen: this.gen, root: this.repo.root,
      head: this.repo.head ?? null, branch: this.repo.branch ?? null, upstream: this.currentUpstream(),
      rebaseCheck: Boolean(this.repo.head), canRebase: false, rebaseMode: null,
      hostInfo: undefined,
      marks, markCommits: marks ? marks.map((sha) => this.commitOf(sha)).filter(Boolean) : null,
      anchor: { left: 4, top: 4 },
    };
    this.rowMenuRefItems(this.rowMenu);
    cx.notify();
    // The rebase item needs a commit that shares history with the current
    // tip and is not ahead of it: an ancestor edits the commits after it, a
    // diverged commit takes the branch's own commits onto it. One cheap read,
    // started here, lights the item up (or keeps it inert).
    const menu = this.rowMenu;
    if (repo.branch && repo.head && commit.hash !== repo.head) {
      const hash = commit.hash, head = repo.head;
      cx.spawn(async (cx) => {
        const mode = await rebaseTarget(repo, hash, head).catch(() => null);
        if (this.rowMenu === menu) {
          this.rowMenu.rebaseCheck = false;
          this.rowMenu.canRebase = Boolean(mode);
          this.rowMenu.rebaseMode = mode;
          cx.notify();
        }
      });
    } else menu.rebaseCheck = false;
    // The host item needs the remote's web URL: one read, and the item says
    // which remote it would open.
    if (!marks) {
      cx.spawn(async (cx) => {
        let info = null;
        try { info = await remoteCommitUrl(repo, commit.hash); } catch { info = null; }
        if (this.rowMenu === menu) {
          menu.hostInfo = info;
          cx.notify();
        }
      });
    }
  }

  // A commit by hash from whichever list is on screen: the graph's loaded
  // pages, or the search results.
  commitOf(hash) {
    const searchIndex = this.search.active ? this.searchIndex(hash) : -1;
    if (searchIndex >= 0) return this.search.results[searchIndex];
    const index = this.historyIndex(hash);
    return index >= 0 ? this.history.commits[index] : null;
  }

  // The extended selection in graph order (newest first, the way the list
  // shows it): cherry-pick wants the reverse of this, revert exactly this.
  orderedMarks() {
    if (!(this.history.marks instanceof Set)) return [];
    return [...this.history.marks]
      .map((hash) => ({ hash, index: this.search.active ? this.searchIndex(hash) : this.historyIndex(hash) }))
      .filter((x) => x.index >= 0)
      .sort((a, b) => a.index - b.index)
      .map((x) => x.hash);
  }

  // The keyboard path to the row menu: the host's context-menu key (or
  // Shift+F10) opens it on the selected row - the graph's or a search
  // result's - anchored at that row's place in the list.
  openHistoryRowMenuForKeyboard(cx) {
    const hash = this.view === "history" && this.search.active
      ? this.search.selected : this.history.selected;
    if (!hash || (this.heldHistory && !this.search.active) || this.history.diff) return;
    this.pane = "list";
    this.openHistoryRowMenu(hash, null, cx);
    if (!this.rowMenu) return;
    const index = this.search.active ? this.searchIndex(hash) : this.historyIndex(hash);
    const scroll = this.search.active ? this.searchScroll : this.historyScroll;
    let top = (this.search.active ? 30 : HISTORY_CHROME_H) + Math.max(0, index) * ROW;
    try { top -= scroll.offset().y; } catch {}
    const height = Number(this.historyViewport?.height);
    if (Number.isFinite(height) && height > 0) top = Math.max(4, Math.min(top, height - 250));
    else top = Math.max(4, top);
    this.rowMenu.anchor = { left: 8, top: Math.max(4, top) };
    cx.notify();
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
  // ancestor of the tip or diverged from it (or the host cannot launch the
  // editor's terminal).
  // An extended selection changes cherry-pick and revert into their batch
  // forms, ordered the way git needs them; the copy, host, patch and
  // worktree items stay about the row that was clicked.
  //
  // One commit can carry thousands of refs, and a redraw asks several times,
  // so the items are built once for everything they depend on.
  rowMenuItems() {
    const m = this.rowMenu;
    if (!m) return [];
    const key = JSON.stringify([this.worktreeLocked(), this.repo?.bare, this.repo?.root, m.rebaseCheck, m.canRebase, m.rebaseMode,
      m.hostInfo === undefined ? 0 : m.hostInfo]);
    if (m.built?.key !== key) m.built = { key, groups: this.buildRowMenuItems(m) };
    return m.built.groups;
  }

  // The same items as the drawn list's rows, null for the line between groups.
  rowMenuRows() {
    const groups = this.rowMenuItems();
    if (!groups.length) return [];
    this.rowMenu.built.rows ??= groups.flatMap((group, i) => i ? [null, ...group] : group);
    return this.rowMenu.built.rows;
  }

  rowMenuClicked(key, cx) {
    const item = this.rowMenuRows().find((row) => row?.id === key);
    if (item && !item.disabled && !item.note) this.menuAction(item.id, cx);
  }

  // The part that grows with the commit's refs. It is built when the menu
  // opens, so that no redraw pays for it.
  rowMenuRefItems(m) {
    const marked = m.marks?.length ?? 0;
    const locked = Boolean(this.repo?.bare || this.worktreeLocked() || marked > 1);
    if (m.refItems?.locked === locked) return m.refItems;
    const here = (m.worktrees ?? []).map((wt) => sameWorktreePath(wt.path, m.root));
    const held = new Set((m.worktrees ?? []).filter((wt, i) => wt.prunable === null && !here[i]).map((wt) => wt.branch));
    return m.refItems = {
      locked,
      worktrees: (m.worktrees ?? []).flatMap((wt, i) => [
        { id: `worktree-open-${i}`, label: `Open worktree ${wt.name}`, glyph: "folder", disabled: wt.prunable !== null || here[i] },
        { id: `worktree-space-${i}`, label: "Open in new Herdr space", glyph: "folder", disabled: wt.prunable !== null },
      ]),
      // The current branch's own label is not a source, and the remote
      // branch it tracks has nothing to check out either.
      checkouts: m.sources.flatMap((ref, i) => (ref.kind === "remote" && ref.name === m.upstream ? [] : [{
        id: `branch-checkout-${i}`,
        label: held.has(ref.name) ? `Open that worktree \u00B7 ${ref.name}` : `Checkout branch ${ref.name}`,
        glyph: "branch", disabled: locked,
      }])),
    };
  }

  buildRowMenuItems(m) {
    const marks = m.marks ?? null;
    const marked = marks?.length ?? 0;
    const hasMerge = Boolean(m.markCommits?.some((c) => (c.parents ?? []).length > 1));
    const { worktrees, checkouts } = this.rowMenuRefItems(m);
    // HEAD already detached at this commit has nothing to check out; HEAD on
    // a branch here can still detach.
    const detachedHere = !m.branch && Boolean(m.head) && m.head === m.hash;
    const groups = worktrees.length ? [worktrees] : [];
    groups.push([
      { id: "branch", label: "New branch\u2026", glyph: "branch" },
      { id: "tag", label: "New tag\u2026", glyph: "tag" },
      ...checkouts,
    ]);
    if (m.branch && m.sources.length && m.hash !== m.head) {
      groups.push([{ id: "merge", label: `Merge into ${m.branch}\u2026`, glyph: "merge" }]);
    }
    groups.push([
      { id: "rebase", label: m.rebaseMode === "onto" ? "Interactive rebase onto here\u2026" : "Interactive rebase to here\u2026", glyph: "rotate-cw",
        disabled: m.rebaseCheck || !m.canRebase },
      { id: "reset", label: "Reset to here\u2026", glyph: "back", danger: true },
    ]);
    groups.push([
      {
        id: "cherry",
        label: marked > 1 ? `Cherry pick ${marked} commits\u2026` : "Cherry pick commit\u2026",
        glyph: "commit",
        disabled: marked > 1 && hasMerge,
      },
      { id: "checkout", label: "Checkout commit\u2026", glyph: "check", disabled: marked > 1 || detachedHere || Boolean(this.repo?.bare),
        hint: this.repo?.bare ? "no working tree" : detachedHere ? "HEAD is here" : null },
      {
        id: "revert",
        label: marked > 1 ? `Revert ${marked} commits\u2026` : "Revert commit\u2026",
        glyph: "trash", danger: true,
        disabled: marked > 1 && hasMerge,
      },
    ]);
    if (marked > 1 && hasMerge) {
      groups[groups.length - 1].push({
        id: "merge-note", label: "The selection holds a merge; pick it on its own.",
        disabled: true, note: true,
      });
    }
    // Copy, host and the two filesystem actions are about the clicked row.
    const host = m.hostInfo;
    groups.push([
      { id: "copysha", label: "Copy SHA", glyph: "commit" },
      { id: "copysubject", label: "Copy subject", glyph: "tag" },
      { id: "copymessage", label: "Copy message", glyph: "file" },
    ]);
    groups.push([
      {
        id: "host",
        label: host?.url ? `Open on ${host.host ?? "the host"}` : "Open on host",
        glyph: "cloud",
        disabled: !host?.url,
        hint: host?.url ? null : host ? "not GitHub or GitLab" : host === null ? "no remote" : "reading\u2026",
      },
      { id: "restore", label: "Restore a file\u2026", glyph: "file" },
      { id: "patch", label: "Save as patch", glyph: "file" },
      { id: "worktree", label: "Create worktree here\u2026", glyph: "folder" },
    ]);
    if (this.worktreeLocked()) {
      return groups.map((group) => group.map((item) => CONFLICT_LOCKED_ACTIONS.has(item.id)
        ? { ...item, disabled: true, hint: this.lockReason() } : item));
    }
    return groups;
  }

  // The menu's keyboard cursor walks the enabled items, the way the Changes
  // popup does; the view highlights whichever item this names.
  rowMenuActiveItem() {
    const live = (item) => item && !item.disabled && !item.note;
    const rows = this.rowMenuRows();
    return rows.find((item) => live(item) && item.id === this.rowMenuItem) ?? rows.find(live) ?? null;
  }

  moveRowMenu(delta, cx) {
    const rows = this.rowMenuRows();
    const items = rows.filter((item) => item && !item.disabled && !item.note);
    if (!items.length) return;
    const index = Math.max(0, items.findIndex((item) => item.id === this.rowMenuItem));
    const next = items[(index + delta + items.length) % items.length];
    this.rowMenuItem = next.id;
    this.rowMenuScroll.scroll_to_item(rows.indexOf(next), "center");
    cx.notify();
  }

  dismissCommitDialog() {
    this.rowInput?.release();
    this.rowInput = null;
    this.rowAsk = null;
  }

  // ---- the rebase dialog's plan -----------------------------------------
  //
  // The rows are the commits Git replays, oldest first, each with pick,
  // squash, fixup or drop. A virtual list's rows take no handlers, so a click
  // selects a row and the bar below the list (or a key) changes it.

  // Why the plan cannot run yet, or null. `quiet` marks a reason that is
  // only the plan being unchanged, which needs no red line.
  rebasePlanProblem(ask) {
    if (!ask || ask.replayLoading || ask.replayError || !ask.todo?.length) return { quiet: true };
    const kept = ask.todo.filter((s) => s.action !== "drop");
    if (kept[0] && kept[0].action !== "pick") return { text: "The first kept commit has nothing above it to fold into." };
    const asIs = ask.todo.every((s, i) => s.action === "pick" && s.sha === ask.replay[i]?.hash);
    if (ask.rebaseMode !== "onto" && asIs) return { quiet: true, text: "Choose an action or a new order to rewrite these commits." };
    return null;
  }

  rebaseSelect(index, cx) {
    const ask = this.rowAsk;
    if (ask?.kind !== "rebase" || ask.busy || !ask.todo.length) return;
    ask.picked = Math.max(0, Math.min(ask.todo.length - 1, index));
    cx.notify();
  }

  rebaseSet(action, cx) {
    const ask = this.rowAsk;
    const step = ask?.kind === "rebase" && !ask.busy && !ask.merges ? ask.todo[ask.picked] : null;
    if (!step) return;
    step.action = action;
    cx.notify();
  }

  rebaseMove(delta, cx) {
    const ask = this.rowAsk;
    if (ask?.kind !== "rebase" || ask.busy || ask.merges) return;
    const from = ask.picked, to = from + delta;
    if (!ask.todo[from] || to < 0 || to >= ask.todo.length) return;
    const [step] = ask.todo.splice(from, 1);
    ask.todo.splice(to, 0, step);
    ask.picked = to;
    cx.notify();
  }

  openRefAction(kind, target, cx) {
    const { hash, short, subject, gen, root, head, branch } = target;
    if (this.worktreeLocked() || !this.current(gen, root)) return;
    const base = { kind, hash, short, subject, gen, root, head, branch, error: null, busy: false };
    if (kind === "reset") {
      this.rowAsk = { ...base, mode: "mixed", hardAsk: false };
    } else {
      this.rowInput = InputState.new({ placeholder: kind === "branch" ? "Branch name" : "Tag name" });
      this.rowInput.on("submit", (_e, eventCx) => this.commitAskExec(eventCx));
      this.rowAsk = { ...base, name: "" };
      try { this.rowInput.focus(); } catch {}
    }
    cx.notify();
  }

  menuAction(id, cx) {
    if (CONFLICT_LOCKED_ACTIONS.has(id) && this.worktreeLocked()) return;
    const m = this.rowMenu;
    if (!m) return;
    this.rowMenu = null;
    const branchCheckout = /^branch-checkout-(\d+)$/.exec(id);
    if (branchCheckout) {
      const source = m.sources[Number(branchCheckout[1])];
      if (source && !this.repo?.bare && !(m.marks?.length > 1)) this.branches.historyCheckout(m, source, cx);
      cx.notify();
      return;
    }
    const worktreeAction = /^worktree-(open|space)-(\d+)$/.exec(id);
    if (worktreeAction) {
      const wt = m.worktrees[Number(worktreeAction[2])];
      const current = this.commitOf(m.hash)?.refs;
      if (wt && this.current(m.gen, m.root) && current?.some((ref) =>
        ref.kind === "worktree" && sameWorktreePath(ref.path, wt.path) && ref.prunable === null)) {
        if (worktreeAction[1] === "open") return this.selectWorktree(wt.path, cx);
        run("space.new", { folder: wt.path, name: wt.name, machine: "" });
      }
      cx.notify();
      return;
    }
    if (id === "branch" || id === "tag" || id === "reset") return this.openRefAction(id, m, cx);
    if (id === "checkout") {
      if (!(m.marks?.length > 1)) this.branches.commitCheckout(m, cx);
      cx.notify();
      return;
    }
    const base = {
      kind: id, hash: m.hash, short: m.short, subject: m.subject,
      gen: m.gen, root: m.root, head: m.head, branch: m.branch,
      merge: m.merge,
      error: null, busy: false,
    };
    if (id === "copysha" || id === "copysubject" || id === "copymessage") {
      this.copyCommitField(cx, id.slice(4), m.hash, m.subject);
      return;
    }
    if (id === "restore") {
      this.selectCommit(m.hash, cx);
      this.history.restoreFrom = m.hash;
      cx.notify();
      return;
    }
    if (id === "host") { this.openCommitOnHost(m, cx); return; }
    if (id === "patch") { this.saveCommitPatchAction(m, cx); return; }
    if (id === "worktree") { this.openWorktreeAsk(m, cx); return; }
    // A batch of commits: the ordered list the write takes, cherry-picks
    // oldest first and reverts newest first.
    if ((id === "cherry" || id === "revert") && m.marks?.length > 1) {
      const shas = id === "cherry" ? [...m.marks].reverse() : [...m.marks];
      this.rowAsk = {
        ...base, shas,
        commits: (m.markCommits ?? []).slice()
          .sort((a, b) => shas.indexOf(a.hash) - shas.indexOf(b.hash)),
      };
      cx.notify();
      return;
    }
    if (id === "merge") {
      this.rowAsk = { ...base, sources: m.sources, source: m.sources[0] ?? null };
    } else if (id === "rebase") {
      if (!m.canRebase) { cx.notify(); return; }
      this.rowAsk = { ...base, replay: null, replayLoading: true, replayError: null, canRebase: m.canRebase, rebaseMode: m.rebaseMode,
        todo: [], picked: 0, merges: false };
      const ask = this.rowAsk, repo = this.repo;
      cx.spawn(async (cx) => {
        let replay = null, error = null;
        try { replay = await rebaseRange(repo, m.hash, m.head); }
        catch (e) { error = String(e?.message ?? e); }
        if (this.rowAsk === ask) {
          ask.replay = replay;
          ask.replayLoading = false;
          ask.replayError = error;
          // The plan starts as Git's own: every commit picked, oldest first.
          ask.todo = (replay ?? []).map((c) => ({ sha: c.hash, action: "pick", commit: c }));
          ask.merges = (replay ?? []).some((c) => c.merge);
          cx.notify();
        }
      });
    } else {
      // cherry / revert; a merge commit asks for its mainline.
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
  // source ref are rechecked against what the menu captured - here against
  // the on-screen state, and again inside writeCommitAction against Git -
  // before anything runs; the write rides the same per-worktree queue as
  // stage/unstage/commit, so Changes edits and row actions cannot interleave.
  commitAskExec(cx) {
    if (this.worktreeLocked()) return;
    const ask = this.rowAsk;
    if (!ask || ask.busy) return;
    if (ask.kind === "reset" && ask.mode === "hard" && !ask.hardAsk) return;
    if ((ask.kind === "cherry" || ask.kind === "revert") && !ask.shas && ask.merge && !ask.mainline) return;
    const repo = this.repo;
    if (!repo) return;
    if (!this.current(ask.gen, ask.root)) {
      ask.error = "The worktree changed under the menu. Open the row again.";
      cx.notify();
      return;
    }
    if (this.repo.branch !== ask.branch || (this.repo.head ?? null) !== (ask.head ?? null)) {
      ask.error = `HEAD moved since the menu opened (${shortSha(ask.head)} \u2192 ${shortSha(this.repo.head)}). Review the row and try again.`;
      cx.notify();
      return;
    }
    const plan = { sha: ask.hash, head: ask.head, branch: ask.branch };
    if (ask.shas) plan.shas = ask.shas;
    if (ask.kind === "branch" || ask.kind === "tag") {
      const name = String(this.rowInput?.value() ?? "").trim();
      if (!name) { ask.error = "Enter a name."; cx.notify(); return; }
      if (ask.kind === "branch" && ask.switchTo) {
        if (!this.validated || this.writing || this.branches.job) return;
        this.branches.historyCreate(ask, name, cx);
        return;
      }
      plan.name = name;
    }
    if (ask.kind === "merge") {
      const source = ask.source;
      if (!source) return;
      plan.ref = (source.kind === "remote" ? "refs/remotes/" : "refs/heads/") + source.name;
    }
    if (ask.kind === "reset") plan.mode = ask.mode ?? "mixed";
    if ((ask.kind === "cherry" || ask.kind === "revert") && ask.mainline != null) plan.mainline = ask.mainline;

    if (ask.kind === "rebase") {
      if (!ask.canRebase || this.rebasePlanProblem(ask)) return;
      plan.todo = ask.todo.map(({ sha, action }) => ({ sha, action }));
    }
    const action = ask.kind === "cherry" ? "cherry-pick" : ask.kind;
    const root = repo.root, gen = this.gen;
    ask.busy = true;
    ask.error = null;
    this.pendingWrites++;
    this.writing = true;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const current = () => this.canWriteWorktree(gen, root) && this.rowAsk === ask;
    const task = prior.catch(() => {}).then(() => writeCommitAction(repo, action, plan, current));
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
          "cherry-pick": ask.shas ? `Cherry-picked ${ask.shas.length} commits, oldest first.` : `Cherry-picked ${ask.short}.`,
          revert: ask.shas ? `Reverted ${ask.shas.length} commits, newest first.` : `Reverted ${ask.short}.`,
          rebase: ask.rebaseMode === "onto" ? `Rebased ${ask.branch} onto ${ask.short}.` : `Rewrote ${ask.branch} after ${ask.short}.`,
        })[action] ?? "Done.");
      } else if (result?.code === "conflict") {
        // Git stopped on conflicts: the dialog gives way to the conflict
        // prompt, which asks how to resolve them or offers to abort.
        if (this.rowAsk === ask) this.dismissCommitDialog();
        this.lastMessage = action === "rebase" ? `The rebase stopped on a conflict. ${result.message}` : result.message;
      } else {
        ask.busy = false;
        ask.error = result?.message ?? "The action failed.";
        this.lastMessage = ask.error;
      }
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { cx });
      else this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      // HEAD, refs and the worktree list all moved: re-read them too.
      this.refreshHistory(cx, { refresh: true, quiet: true });
      putChanges(root, this.changesCacheState());
      cx.notify();
    });
  }

  // ---- the commit actions' dialogs and one-shot runs -------------------

  // The drawer's copy buttons and the menu's copy items share this. `field`
  // picks what lands on the clipboard; the message read runs async.
  copyCommitField(cx, field, hash = this.history.selected, subject = null) {
    if (!hash) return;
    if (field === "sha" || field === "subject") {
      const details = this.history.details?.sha === hash ? this.history.details : null;
      const text = field === "sha" ? hash : subject ?? this.commitOf(hash)?.subject ?? details?.subject ?? "";
      cx.write_to_clipboard(text);
      this.lastMessage = field === "sha" ? `Copied ${hash}.` : "Copied the subject.";
      cx.notify();
      return;
    }
    const repo = this.repo, gen = this.gen, root = repo?.root;
    this.lastMessage = "Reading the commit message\u2026";
    cx.notify();
    cx.spawn(async (cx) => {
      const message = repo ? await headCommitMessage({ ...repo, head: hash }, { raw: true }).catch(() => null) : null;
      if (!root || !this.current(gen, root)) return;
      if (message === null) this.lastMessage = "Could not read the commit message.";
      else {
        cx.write_to_clipboard(message);
        this.lastMessage = "Copied the commit message.";
      }
      cx.notify();
    });
  }

  // Open on the host: the menu captured the remote's web URL when it opened,
  // so this only rechecks the worktree and hands the URL to the platform
  // opener (a URL is a path the default application opens in the browser).
  openCommitOnHost(m, cx) {
    if (!m.hostInfo?.url) {
      this.lastMessage = m.hostInfo === null
        ? "No Git remote is configured." : "The remote is not on GitHub or GitLab.";
      cx.notify();
      return;
    }
    if (!this.current(m.gen, m.root)) {
      this.lastMessage = "The worktree changed under the menu. Open the row again.";
      cx.notify();
      return;
    }
    const url = m.hostInfo.url;
    this.lastMessage = `Opening ${url}\u2026`;
    cx.notify();
    cx.spawn(async (cx) => {
      const error = await openWebUrl(url);
      if (this.closed) return;
      this.lastMessage = error ?? `Opened ${url}.`;
      cx.notify();
    });
  }

  // Git writes the patch into the folder the user picks.
  saveCommitPatchAction(m, cx) {
    const repo = this.repo;
    if (!repo) return;
    if (!this.current(m.gen, m.root)) {
      this.lastMessage = "The worktree changed under the menu. Open the row again.";
      cx.notify();
      return;
    }
    const hash = m.hash;
    cx.spawn(async (cx) => {
      try {
        const folder = await pickFolder({ prompt: `Save a patch for ${m.short}` });
        if (!folder || !this.current(m.gen, m.root)) return;
        const result = await saveCommitPatch(repo, hash, folder);
        if (!this.current(m.gen, m.root)) return;
        this.lastMessage = result.message;
      } catch (e) {
        if (!this.current(m.gen, m.root)) return;
        this.lastMessage = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  // The worktree dialog: a folder path prefilled beside the checkout, its
  // input owned by the dialog and released with it.
  openWorktreeAsk(m, cx) {
    if (this.worktreeLocked()) return;
    if (!this.repo?.root) return;
    if (!this.current(m.gen, m.root)) {
      this.lastMessage = "The worktree changed under the menu. Open the row again.";
      cx.notify();
      return;
    }
    const root = this.repo.root;
    const suggestion = `${root.replace(/[\\/]+$/, "")}-${m.short}`;
    this.dismissWorktreeAsk();
    this.worktreeInput = InputState.new({ placeholder: "Folder for the new worktree" });
    this.worktreeInput.set_value(suggestion);
    this.worktreeInput.on("submit", (_e, eventCx) => this.confirmWorktreeAsk(eventCx));
    this.worktreeAsk = {
      gen: m.gen, root, hash: m.hash, short: m.short, subject: m.subject,
      error: null, busy: false,
    };
    try { this.worktreeInput.focus(); } catch {}
    cx.notify();
  }

  dismissWorktreeAsk() {
    this.worktreeInput?.release();
    this.worktreeInput = null;
    this.worktreeAsk = null;
  }

  cancelWorktreeAsk(cx) {
    this.dismissWorktreeAsk();
    this.handle.focus();
    cx.notify();
  }

  confirmWorktreeAsk(cx) {
    if (this.worktreeLocked()) return;
    const ask = this.worktreeAsk;
    if (!ask || ask.busy) return;
    const repo = this.repo;
    if (!repo || !this.validated) return;
    if (!this.current(ask.gen, ask.root)) {
      ask.error = "The worktree changed under the dialog. Open the row again.";
      cx.notify();
      return;
    }
    const folder = String(this.worktreeInput?.value() ?? "").trim();
    if (!folder) { ask.error = "Enter a folder path."; cx.notify(); return; }
    const gen = this.gen, root = repo.root;
    ask.busy = true;
    ask.error = null;
    this.pendingWrites++;
    this.writing = true;
    cx.notify();
    const task = createWorktreeAt(repo, ask.hash, folder, () => this.canWriteWorktree(gen, root) && this.worktreeAsk === ask);
    this.writeQueues.set(root, (this.writeQueues.get(root) ?? Promise.resolve()).catch(() => {}).then(() => task).catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, code: "git-error", message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (this.closed || !this.current(gen, root)) return;
      if (result?.ok || result?.code === "unknown") {
        this.dismissWorktreeAsk();
        this.lastMessage = result.message;
        this.refreshHistory(cx, { refresh: true, quiet: true });
      } else {
        ask.busy = false;
        ask.error = result?.message ?? "The worktree was not created.";
        this.lastMessage = ask.error;
      }
      cx.notify();
    });
  }

  // Restore one file from the commit on screen: the drawer's file list opens
  // this through a right-click. A path with local changes is named as such,
  // and the write refuses as "dirty" unless the person confirmed here.
  openRestoreFileAsk(file, cx) {
    if (this.worktreeLocked()) return;
    const repo = this.repo;
    const h = this.history;
    if (!repo || !file || h.pair?.to || !h.selected) return;
    const ask = {
      gen: this.gen, root: repo.root,
      sha: h.selected, short: h.details?.short ?? shortSha(h.selected),
      path: file.path, status: file.status ?? null, dirty: false,
      error: null, busy: true, state: null,
    };
    this.restoreAsk = ask;
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const state = await restoreFileState(repo, ask.path);
        if (this.restoreAsk === ask && this.current(ask.gen, ask.root)) {
          ask.state = state;
          ask.dirty = state.dirty;
        }
      } catch (error) {
        ask.error = String(error?.message ?? error);
      } finally {
        if (this.restoreAsk === ask) { ask.busy = false; cx.notify(); }
      }
    });
  }

  cancelRestoreAsk(cx) {
    this.restoreAsk = null;
    this.handle.focus();
    cx.notify();
  }

  confirmRestoreAsk(cx) {
    if (this.worktreeLocked()) return;
    const ask = this.restoreAsk;
    if (!ask?.state || ask.busy || ask.status === "D") return;
    this.restoreAsk = null;
    this.history.restoreFrom = null;
    const repo = this.repo;
    if (!repo || !this.validated) { cx.notify(); return; }
    if (!this.current(ask.gen, ask.root)) {
      this.lastMessage = "The worktree changed since the file was chosen.";
      cx.notify();
      return;
    }
    const root = repo.root, gen = this.gen;
    const { review, fingerprint } = ask.state;
    this.pendingWrites++;
    this.writing = true;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const task = prior.catch(() => {})
      .then(() => writeRestoreFile(repo, review, ask.sha, ask.path, () => this.canWriteWorktree(gen, root), { force: ask.dirty, fingerprint }));
    this.writeQueues.set(root, task.catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, code: "git-error", message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (this.closed || !this.current(gen, root)) return;
      this.changeDiffEpoch++;
      const ok = Boolean(result?.ok);
      this.lastMessage = result?.message ?? (ok ? `Restored ${ask.path}.` : "The restore failed.");
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { cx });
      else this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      // The restored file re-appears in Changes: open its new diff there.
      const entry = this.findChangeEntry(`unstaged:${ask.path}`) ?? this.findChangeEntry(`staged:${ask.path}`);
      if (entry) this.openChangeDiff(cx, entry, { force: true });
      putChanges(root, this.changesCacheState());
      cx.notify();
    });
  }

  saveHistorySelection() {
    const root = this.repo?.root;
    // An emptied history waiting for its read has no selection to remember.
    if (!root || !this.history.loaded || this.search.active) return;
    patchHistorySelection(root, this.scope, { selected: this.history.selected, parent: this.history.parent });
  }

  // ---- changes ---------------------------------------------------------

  // The rows the list draws: group headers, folder rows and file rows. A
  // search query filters the entries first - case-insensitive substring
  // over each entry's whole path, matching a rename's old name too - and the
  // filter is view-only: the selection, the primary row and the open diff
  // are untouched, and rows the filter hides keep their selection.
  //
  // The tree is built once per entries, query and collapsed-folder state and
  // kept until one of them moves; the group headers' selected state is not
  // part of it - selection changes far more often, and the view asks
  // changeGroupSelected on top of the cached rows instead.
  changeRows() {
    const query = this.filesQuery.trim().toLowerCase();
    const cache = this.changeRowsCache;
    if (cache && cache.groups === this.changes.groups && cache.query === query
      && cache.folders === this.changeFoldersVersion) return cache.rows;
    const rows = [];
    const groups = [
      ["unstaged", this.changes.groups.unstaged ?? []],
      ["staged", this.changes.groups.staged ?? []],
      ["conflicts", this.changes.groups.conflicts ?? []],
    ];
    for (const [group, entries] of groups) {
      if (!entries.length) continue;
      const matched = query ? entries.filter((entry) => this.entryMatches(entry, query)) : entries;
      // A group with no matches hides while the filter is active; its
      // Select all / Deselect all control keeps acting on every entry in the
      // group through toggleGroup, which reads the unfiltered group.
      if (query && !matched.length) continue;
      rows.push({
        type: "header", group, key: `group:${group}`, count: entries.length,
        matchCount: query ? matched.length : null,
      });
      rows.push(...this.folderRows(group, matched, Boolean(query)));
    }
    this.changeRowsCache = { groups: this.changes.groups, query, folders: this.changeFoldersVersion, rows };
    return rows;
  }

  // Whether a group header reads as selected: every entry in the group is.
  // Computed per draw over the cached rows' groups, so a selection change
  // never rebuilds the tree.
  changeGroupSelected(group) {
    const list = this.changes.groups[group] ?? [];
    return list.length > 0 && list.every((entry) => this.changes.selected.has(entry.key));
  }

  entryMatches(entry, query) {
    if (String(entry.path ?? "").toLowerCase().includes(query)) return true;
    if (entry.origPath && String(entry.origPath).toLowerCase().includes(query)) return true;
    return false;
  }

  // The group's files as a lazygit-style tree: a folder row per directory,
  // single-child chains merged into one name (`src/ui/components`), and each
  // file listed by its name alone under its folder. A collapsed folder keeps
  // its row - showing the count it hides - and drops everything under it.
  // While a search filter is active every folder is forced open - each match
  // stays visible without extra clicks - and the tree keeps only the folders
  // on the path to a matching file, because the entries arrive pre-filtered.
  folderRows(group, entries, forceOpen = false) {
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
        // The collapsed state is the user's; a filter only suspends it, and
        // it returns unchanged when the filter clears.
        const collapsed = !forceOpen && this.changeFoldersCollapsed.has(key);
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

  // The selected entries in their group order, for the toolbar's buttons and
  // the row actions. Cached per entries and selection: the toolbar asks on
  // every redraw, and the selection object is replaced (never mutated in
  // place) wherever it changes.
  selectedChangeEntries() {
    const groups = this.changes.groups, selected = this.changes.selected;
    const cache = this.selectedEntriesCache;
    if (cache && cache.groups === groups && cache.selected === selected) return cache.entries;
    const entries = [...(groups.conflicts ?? []), ...(groups.unstaged ?? []), ...(groups.staged ?? [])]
      .filter((entry) => selected.has(entry.key));
    this.selectedEntriesCache = { groups, selected, entries };
    return entries;
  }

  changeEntrySignature(entry) {
    return `${entry.group}|${entry.code}|${entry.indexOid ?? ""}|${entry.indexMode ?? ""}|${entry.worktreeCode ?? ""}|${entry.untracked ? 1 : 0}|${entry.conflict ?? ""}`;
  }

  async refreshChanges(cx, opts = {}) {
    const repo = this.repo;
    if (!repo) return;
    if (this.changesBusy) {
      this.changesAgain = true; this.changesAgainDirty = this.changesAgainDirty || Boolean(opts.dirty);
      this.changesAgainNow = this.changesAgainNow || !opts.watch;
      return;
    }
    const gen = this.gen, root = repo.root;
    const seq = ++this.changesSeq;
    this.changesBusy = true; this.changesStart = Date.now();
    this.changesPace.lastStart = this.changesStart;
    const wasLoading = !opts.quiet || !this.changes.loaded;
    if (wasLoading) { this.loading.changes = true; cx.notify(); }
    const started = Date.now();
    let changed = false, reread = false;
    try {
      const raw = await readChanges(repo);
      if (this.changesSeq !== seq || !this.current(gen, root)) return;
      this.messageAgent.observe(raw);
      const oldKey = this.changes.diffKey, oldSig = this.changes.diffSignature;
      this.metrics.changesRead = Date.now() - started;
      const normalized = normalizeChanges(raw);
      const fingerprint = changesFingerprint(normalized);
      const unchanged = this.changes.loaded && this.changesRoot === root
        && fingerprint === this.changesFingerprint && !opts.initial && !opts.validate;
      if (unchanged) {
        this.changes.review = raw.review ?? this.changes.review;
        this.changes.error = null;
        this.conflict.sync(cx, { fresh: true, dirty: opts.dirty });
        if (oldKey && opts.dirty) {
          const entry = this.findChangeEntry(oldKey);
          if (entry) { reread = true; this.openChangeDiff(cx, entry, { force: true }); }
        }
        // Nothing moved: no putChanges. The cache already holds this
        // fingerprint's snapshot, and the selection stays current through
        // patchChanges, which every selection change already ran.
        return;
      }
      if (this.repo && (this.repo.head !== raw.head || this.repo.branch !== raw.branch)) {
        this.repo = { ...this.repo, head: raw.head ?? null, branch: raw.branch ?? null, detached: Boolean(raw.detached), empty: Boolean(raw.unborn) };
        rememberRepo(root, this.repo);
      }
      this.metrics.refreshes++;
      const firstLoad = !this.changes.loaded;
      this.applyChanges(normalized, { initial: firstLoad || opts.initial, cx, dirty: opts.dirty });
      this.metrics.firstUsable = this.metrics.firstUsable ?? (Date.now() - this.openAt);
      if (oldKey) {
        const entry = this.findChangeEntry(oldKey);
        if (entry && (opts.dirty || this.changeEntrySignature(entry) !== oldSig)) { reread = true; this.openChangeDiff(cx, entry, { force: true }); }
        else if (!entry) { this.changes.diff = null; this.changes.diffKey = null; this.changes.diffSignature = null; }
      } else if (firstLoad && this.changes.primary) {
        const entry = this.findChangeEntry(this.changes.primary);
        if (entry) this.openChangeDiff(cx, entry, { initial: true });
      }
      putChanges(root, this.changesCacheState());
      if (this.view === "changes") cx.notify();
      changed = true;
    } catch (e) {
      if (this.changesSeq === seq && this.current(gen, root)) {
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
        this.changesPace.duration = Date.now() - started;
        // The cost of the round just run decides the gap before the next one.
        this.changesPace.diff = reread;
        if (wasLoading || changed) cx.notify();
        if (this.changesAgain) {
          const dirty = this.changesAgainDirty, now = this.changesAgainNow;
          this.changesAgain = false; this.changesAgainDirty = false; this.changesAgainNow = false;
          // An entry reads at once; a watch event waits its backoff.
          if (now) this.refreshChanges(cx, { refresh: true, quiet: true, dirty });
          else this.queueChanges(cx, dirty);
        }
      }
    }
  }

  applyChanges(normalized, opts = {}) {
    this.messageAgent.observe(normalized);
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
    const fingerprint = changesFingerprint(normalized);
    if (fingerprint !== this.changesFingerprint) this.operationEmpty = false;
    this.changesFingerprint = fingerprint;
    const stash = this.stashConflict;
    if (stash && (normalized.operation || normalized.head !== stash.head || !normalized.conflictCount ||
        normalized.conflicts.some((entry) => stash.stages.get(entry.path) !== JSON.stringify(entry.stages)))) {
      this.stashConflict = null;
    }
    this.changesRoot = this.repo?.root ?? this.changesRoot;
    this.changes = {
      ...old, ...normalized, selected, primary,
      diffKey, diff: diffKey ? old.diff : null, loaded: true, error: null,
    };
    if (!diffKey) this.changes.diff = null;
    if (opts.cx) this.conflict.sync(opts.cx, { fresh: true, dirty: opts.dirty, suppressPrompt: opts.suppressPrompt });
  }

  applyConflictResult(raw, cx, { suppressPrompt = false } = {}) {
    const { root } = this.repo, { head, branch, detached, unborn } = raw;
    if (this.repo.head !== head || this.repo.branch !== branch) {
      this.repo = { ...this.repo, head, branch, detached, empty: unborn };
      rememberRepo(root, this.repo);
      this.refreshHistory(cx, { refresh: true, quiet: true });
    }
    this.changeDiffEpoch++;
    this.applyChanges(normalizeChanges(raw), { cx, dirty: true, suppressPrompt });
    putChanges(this.repo.root, this.changesCacheState());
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
    // Entries are the one stored copy: groups and conflicts are what
    // normalizeChanges derives from them when the cache is read back, and
    // storing all three tripled the blob.
    delete state.groups;
    delete state.conflicts;
    // The staged token is long and a restored review must not carry it: a
    // write with a token-less review is refused as stale.
    if (state.review) { state.review = { ...state.review }; delete state.review.staged; }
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
        this.changeFoldersVersion++;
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
    this.changeFoldersVersion++;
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
    // The selection set is replaced, never mutated in place: its identity is
    // what the selected-entries cache (and the rows' staleness) keys on.
    const selected = new Set(this.changes.selected);
    if (all) for (const key of keys) selected.delete(key);
    else for (const key of keys) selected.add(key);
    this.changes.selected = selected;
    if (!all) this.changes.primary = keys[0];
    else if (!this.changes.primary || !this.changes.selected.has(this.changes.primary)) this.changes.primary = [...this.changes.selected][0] ?? null;
    this.anchor = keys[0];
    this.saveChangesSelection();
    cx.notify();
  }

  // The arrow keys move the primary row one file at a time, stepping over
  // group headers and folder rows. With Shift held the move extends the
  // selection from a fixed anchor instead of replacing it - the keyboard
  // form of a Shift-click - and the anchor only moves on a plain click or a
  // plain arrow, so repeated Shift range changes keep their starting point.
  moveChanges(delta, cx, opts = {}) {
    const extend = Boolean(opts.extend);
    const files = this.changeRows().filter((row) => row.type === "file");
    if (!files.length) return;
    let index = files.findIndex((row) => row.key === this.changes.primary);
    if (index < 0) index = delta > 0 ? -1 : 0;
    index = Math.max(0, Math.min(files.length - 1, index + delta));
    const key = files[index].key;
    if (extend) {
      if (!this.anchor || !files.some((row) => row.key === this.anchor)) this.anchor = this.changes.primary ?? key;
      const a = files.findIndex((row) => row.key === this.anchor);
      // The range is rebuilt from the anchor, exactly the way a Shift-click
      // builds its range: rows outside it drop out, the anchor stays fixed.
      const [lo, hi] = a >= 0 && a <= index ? [a, index] : a >= 0 ? [index, a] : [index, index];
      const selected = new Set();
      for (let i = lo; i <= hi; i++) selected.add(files[i].key);
      this.changes.selected = selected;
      this.changes.primary = key;
      if (a < 0) this.anchor = key;
    } else {
      this.changes.selected = new Set([key]);
      this.changes.primary = key;
      this.anchor = key;
    }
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
        const raw = await changeDiff(repo, entry,
          { ignoreWhitespace: this.diffOptions.whitespace, context: this.diffOptions.context });
        if (!this.current(gen, root) || this.changeDiffSeq !== seq || this.changes.diffKey !== key) return;
        const diff = normalizeChangeDiff(raw, entry);
        this.changes.diffLoading = false;
        const pictures = changeImageSides(entry, this.changes.review?.head ?? this.changes.head);
        if (samePreview && this.changes.diff === old && sameChangeDiff(old, diff)) {
          // Nothing changed: keep the rows (and their colours), the hover
          // and the selection, and draw nothing. A binary image's diff reads
          // the same after any edit, so its pictures are read again.
          if (this.changeDiffBusy?.seq === seq) this.changeDiffBusy = null;
          this.metrics.diffRead = Date.now() - started;
          this.attachImage("changes", old, pictures, cx);
          this.rerunChangeDiff(cx, key, gen, root);
          return;
        }
        this.changes.diff = diff;
        this.attachImage("changes", diff, pictures, cx);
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
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing\u2026"; cx.notify(); return; }
    const entries = this.selectedChangeEntries().filter((entry) => entry.group !== "staged");
    if (!entries.length) return;
    this.performWrite(cx, "stage", entries);
  }

  unstageSelected(cx) {
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing\u2026"; cx.notify(); return; }
    const entries = this.selectedChangeEntries().filter((entry) => entry.group === "staged");
    if (!entries.length) return;
    this.performWrite(cx, "unstage", entries);
  }

  // ---- commit form ------------------------------------------------------

  resetCommitOptions() {
    this.commitMode = "commit";
    this.commitAll = null;
    this.amendHead = null;
    this.amendMessage = null;
    this.skipCommitHooks = false;
    this.commitBranch = null;
    this.commitFixup = null;
    this.commitModeSource = null;
    this.commitPushArmed = null;
    this.commitShift = false;
    this.commitPointer = false;
  }

  commitAllPlan() {
    // The index is part of every commit. Only the unstaged file rows
    // currently shown in Changes can be added by this mode.
    const visible = this.changeRows().filter((row) => row.type === "file" && row.entry.group === "unstaged");
    const entries = visible.map((row) => row.entry);
    const paths = new Set(this.changes.groups.staged.map((entry) => entry.path));
    for (const entry of entries) paths.add(entry.path);
    return { entries, count: paths.size, untracked: entries.filter((entry) => entry.untracked).length, review: this.changes.review };
  }

  commitButton(push = Boolean(this.commitPushArmed || this.commitShift), plan = this.commitPushArmed ?? {}) {
    const button = commitButtonState({
      changes: this.changes, mode: this.commitMode, all: this.commitAll,
      validated: this.validated, writing: this.writing,
    });
    if (this.branches.locked()) button.blocked = this.lockReason();
    else if (this.worktreeLocked()) button.blocked = "This worktree is locked.";
    if (button.mode === "fixup" && this.commitFixup) button.hint = `Fixup for ${this.commitFixup.subject}.`;
    if (!push) return button;
    const c = this.changes, info = this.commitPushInfo?.data;
    const blocked = this.remoteBusy || this.remoteAsk ? "A remote action is in progress."
      : ["branch", "fixup"].includes(button.mode) ? "Clear the current commit mode before pushing."
      : this.commitPushInfo?.error || commitPushBlock(c, info, { ...plan, amend: button.mode === "amend" });
    const target = plan.publish ? `${plan.publish}/${c.branch}` : c.upstream;
    const earlier = c.ahead - (button.mode === "amend" ? 1 : 0);
    const hint = target && !blocked ? `${plan.publish ? "Publishes" : "Pushes"} to ${target}`
      + (earlier > 0 ? `, with ${earlier} earlier commit${earlier === 1 ? "" : "s"}` : "") : null;
    return { ...button, push, plan, info, head: c.head, branch: c.branch, blocked: blocked || button.blocked, hint,
      label: plan.force ? "Amend & review force push" : plan.publish ? "Commit & publish" : "Commit & push" };
  }

  commitInputBlocked() {
    return this.view !== "changes" || hostWindow()?.active === false || this.fileHistory
      || this.commitMenu || this.recentCommitAsk || this.remoteAsk || this.operationAsk
      || this.branches.open || this.branches.ask || this.reflog.ask || this.conflict.prompt
      || this.conflict.ask || this.agentJob.ask || this.worktreesOpen || this.remoteOpen
      || this.discardAsk || this.discardRowsAsk || this.rowAsk || this.stashAsk
      || this.dropAsk || this.restoreAsk || this.worktreeAsk || this.worktreeLocked();
  }

  setCommitShift(shift, cx) {
    if (this.commitShift === shift) return;
    this.commitShift = shift;
    if (shift) this.loadCommitPush(cx);
    if (!this.commitPushArmed) cx?.notify();
  }

  commitModifiers(event, cx) {
    if (this.commitPushArmed) return;
    this.setCommitShift(!this.commitInputBlocked() && (!this.inputFocused || this.commitPointer) && Boolean(event.modifiers?.shift), cx);
  }

  commitPointerChanged(over, cx) {
    this.commitPointer = over;
    if (!over && this.inputFocused) this.setCommitShift(false, cx);
  }

  commitPointerMoved(event, cx) {
    this.commitPointer = true;
    this.commitModifiers(event, cx);
  }

  clickCommit(painted, event, cx) {
    if (this.commitInputBlocked()) return;
    const shift = Boolean(event.modifiers?.shift);
    if (!this.commitPushArmed && Boolean(painted.push) !== shift) {
      this.setCommitShift(shift, cx);
      return;
    }
    const now = this.commitButton(Boolean(shift || this.commitPushArmed));
    if (painted.blocked || painted.label !== now.label || (painted.push &&
      (painted.info !== now.info || painted.branch !== now.branch || painted.head !== now.head
        || painted.plan.publish !== now.plan.publish || painted.plan.force !== now.plan.force))) return;
    this.commit(cx, shift);
  }

  // A reread keeps the destination on screen until the new one is there. The
  // commit checks it again in its queue, so a click before that can't go astray.
  loadCommitPush(cx, again = false) {
    const { repo, gen } = this, branch = this.changes.branch, old = this.commitPushInfo;
    if (!repo || !this.validated || !branch) { if (again) this.commitPushInfo = null; return; }
    if (old?.branch === branch && !again) return;
    const state = this.commitPushInfo = { ...(old?.branch === branch ? old : null), branch };
    cx.spawn(async (cx) => {
      try {
        const data = await readCommitPush({ ...repo, branch });
        if (JSON.stringify(data) !== JSON.stringify(state.data)) state.data = data;
        state.error = null;
      } catch (error) {
        state.data = undefined;
        state.error = String(error?.message ?? error);
      }
      if (this.commitPushInfo === state && this.current(gen, repo.root)
        && (this.commitMenu || this.commitShift || this.commitPushArmed)) cx.notify();
    });
  }

  armCommitPush(plan, cx) {
    if (plan && this.commitButton(true, plan).blocked) return;
    this.commitPushArmed = plan;
    this.commitShift = false;
    this.commitError = null;
    this.dismissCommitMenu(cx);
  }

  openCommitPublish(remotes, cx) {
    if (remotes.length === 1) this.armCommitPush({ publish: remotes[0] }, cx);
    else {
      this.commitMenu = { publish: remotes };
      cx.notify();
    }
  }

  openCommitBranch(cx) {
    this.commitMenu = { newBranch: true, head: this.changes.head, source: this.changes.branch };
    this.commitBranchField.set_value("");
    this.commitBranchField.focus();
    cx.notify();
  }

  commitBranchInput(t) {
    return Input.new(this.commitBranchField).id("gcc-commit-branch-name").h(28).text_color(t.foreground);
  }

  chooseCommitBranch(cx) {
    const menu = this.commitMenu, name = String(this.commitBranchField.value() ?? "").trim();
    if (!menu?.newBranch || !name || commitBlock(this.changes, this.validated, this.writing) || this.worktreeLocked()) return;
    this.setCommitMode("branch", cx);
    this.commitBranch = name;
    this.commitModeSource = { head: menu.head, branch: menu.source };
  }

  toggleCommitMenu(cx) {
    if (this.commitMenu) { this.dismissCommitMenu(cx); return; }
    this.commitShift = this.commitPointer = false;
    this.commitMenu = {};
    this.loadCommitPush(cx, true);
    this.handle.focus();
    cx.notify();
  }

  dismissCommitMenu(cx) {
    if (this.commitMenu?.newBranch) this.commitBranchField.blur();
    this.commitMenu = null;
    cx.notify();
  }

  setCommitMode(mode, cx, all = null) {
    if (mode !== "commit" && commitBlock(this.changes, this.validated, this.writing)) return;
    if (mode === "amend" && amendBlock(this.changes)) return;
    if (mode === "all" && !all?.count) return;

    this.commitMode = mode;
    this.commitPushArmed = null;
    this.commitAll = all;
    this.amendHead = mode === "amend" ? this.changes.head : null;
    this.commitError = null;
    this.dismissCommitMenu(cx);
    if (this.amendHead && this.repo && !this.hasCommitDraft()) this.prefillAmend(cx);
  }

  prefillAmend(cx) {
    const repo = this.repo, head = this.amendHead, gen = this.gen;
    cx.spawn(async (cx) => {
      if (this.amendMessage?.head !== head) {
        const message = await headCommitMessage({ ...repo, head }).catch(() => null);
        if (!message || !this.current(gen, repo.root) || this.amendHead !== head || this.changes.head !== head) return;
        this.amendMessage = { head, ...message };
      }
      if (this.amendHead === head && !this.hasCommitDraft()) {
        this.fillCommitMessage(this.amendMessage);
        cx.notify();
      }
    });
  }

  setSkipCommitHooks(enabled, cx) {
    if (enabled && commitBlock(this.changes, this.validated, this.writing)) return;
    this.skipCommitHooks = enabled;
    this.dismissCommitMenu(cx);
  }

  commitSignOff() { return commitSignOff(this.repo, hostWindow()?.platform); }

  toggleCommitSignOff(cx) {
    if (!this.validated) return;
    rememberCommitSignOff(this.repo, hostWindow()?.platform, !this.commitSignOff());
    this.dismissCommitMenu(cx);
  }

  showCommitOptions(cx) {
    this.commitMenu = {};
    cx.notify();
  }

  openRecentMessages(cx, fixup = false) {
    const repo = this.repo, head = this.changes.head, gen = this.gen;
    if (!repo || !head) return;
    const menu = { recent: true, fixup, head, branch: this.changes.branch };
    this.commitMenu = menu;
    cx.notify();
    cx.spawn(async (cx) => {
      try { menu.messages = await (fixup ? recentFixupTargets : recentCommitMessages)({ ...repo, head }); }
      catch (error) { menu.error = error?.message || "Could not read recent messages."; }
      if (this.current(gen, repo.root) && this.commitMenu === menu) cx.notify();
    });
  }

  chooseFixup(menu, target, cx) {
    if (this.commitMenu !== menu || this.changes.head !== menu.head || this.changes.branch !== menu.branch) return;
    this.setCommitMode("fixup", cx);
    this.commitFixup = target;
    this.commitModeSource = { head: menu.head, branch: menu.branch };
  }

  hasCommitDraft() {
    return Boolean(this.commitSubject.value() || this.commitBody.value());
  }

  fillCommitMessage(message) {
    this.commitSubject.set_value(message.subject);
    this.commitBody.set_value(message.body);
    this.commitError = null;
  }

  chooseRecentMessage(menu, message, cx) {
    if (this.commitMenu !== menu) return;
    if (this.changes.head !== menu.head) {
      this.commitError = "HEAD changed. Open Recent messages again.";
    } else if (this.hasCommitDraft()) {
      this.recentCommitAsk = { message };
    } else {
      this.fillCommitMessage(message);
    }
    this.dismissCommitMenu(cx);
  }

  finishRecentMessage(ask, replace, cx) {
    if (this.recentCommitAsk !== ask) return;
    this.recentCommitAsk = null;
    if (replace) this.fillCommitMessage(ask.message);
    cx.notify();
  }

  commit(cx, shift = false) {
    if (this.commitInputBlocked()) return;
    const plan = this.commitPushArmed ?? {};
    const button = this.commitButton(Boolean(shift || this.commitPushArmed), plan);
    if (button.blocked) { this.commitError = button.blocked; cx.notify(); return; }
    const subject = String(this.commitSubject.value() ?? "").trim();
    const body = String(this.commitBody.value() ?? "").trim();
    if (!subject && !body && button.mode !== "fixup") { this.commitError = "Write a commit message first."; cx.notify(); return; }
    const amend = button.mode === "amend";
    if (amend && this.amendHead !== this.changes.head) {
      this.setCommitMode("commit", cx);
      this.commitError = "HEAD changed. Review the new commit and select Amend again.";
      cx.notify();
      return;
    }
    const all = button.mode === "all" ? this.commitAll : null;
    const special = ["branch", "fixup"].includes(button.mode);
    const { head, branch } = this.changes;
    if (special && (this.commitModeSource?.head !== head || this.commitModeSource?.branch !== branch)) {
      this.setCommitMode("commit", cx);
      this.commitError = "The branch or HEAD changed. Review the commit again.";
      cx.notify();
      return;
    }
    this.commitMenu = null;
    this.performWrite(cx, "commit", all?.entries ?? [], body ? `${subject}\n\n${body}` : subject,
      { amend, all: Boolean(all), skipHooks: this.skipCommitHooks, signOff: this.commitSignOff(),
        newBranch: button.mode === "branch" ? this.commitBranch : null, fixup: button.mode === "fixup" ? this.commitFixup?.oid : null,
        commitPush: button.push ? { ...plan, info: this.commitPushInfo?.data } : null },
      all ? all.review : this.changes.review);
  }

  performWrite(cx, action, entries, message = "", opts = {}, review = this.changes.review) {
    if (this.worktreeLocked()) return;
    const repo = action === "commit" && this.repo
      ? { ...this.repo, head: this.changes.head, branch: this.changes.branch } : this.repo;
    if (!repo) return;
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing\u2026"; cx.notify(); return; }
    if (this.syncSpace(cx)) return;
    const root = repo.root, gen = this.gen;
    const commitMessage = action === "commit" ? message : null;
    const amend = Boolean(opts.amend);
    this.pendingWrites++;
    this.writing = true;
    if (action === "commit") {
      this.commitError = null;
      this.commitPushRetry = null;
    }
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const current = () => this.canWriteWorktree(gen, root);
    const task = prior.catch(() => {}).then(() => opts.commitPush
      ? commitForPush(repo, review, entries, commitMessage, opts, opts.commitPush, () => current() && !this.remoteAsk)
      : writeChanges(repo, review, action, entries, commitMessage, current, opts));
    this.writeQueues.set(root, task.catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (this.closed || !this.current(gen, root)) { await result?.continuePush?.(); return; }
      // Any diff read that started before this write may hold pre-write data.
      this.changeDiffEpoch++;
      const ok = Boolean(result?.ok || result?.code === "push-failed");
      const committedState = action === "commit" && result?.changes;
      const headMoved = committedState && (this.repo.head !== committedState.head || this.repo.branch !== committedState.branch);
      if (ok) this.lastMessage = result?.message || (action === "commit" ? (amend ? "Amended HEAD." : "Committed.") : action === "stage" ? "Staged." : "Unstaged.");
      else this.lastMessage = result?.message ?? "The write failed.";
      if (action === "commit") {
        if (ok) {
          if (!opts.fixup) { this.commitSubject.set_value(""); this.commitBody.set_value(""); }
          this.commitError = null;
          this.resetCommitOptions();
          if (result.code === "push-failed") this.commitError = result.message;
        }
        else {
          if (opts.newBranch && committedState?.branch === opts.newBranch) this.commitMode = "commit";
          this.commitError = result?.message ?? "Commit failed.";
        }
        if (headMoved) {
          const { head, branch, detached, unborn } = committedState;
          this.repo = { ...this.repo, head, branch, detached, empty: unborn };
          rememberRepo(root, this.repo);
        }
      }
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { cx });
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
        if (result.changes && this.view === "changes" && this.watch.healthy) this.lastPoll = Date.now();
        this.refreshHistory(cx, { refresh: true, quiet: true });
      } else if (ok && this.changes.primary) {
        const entry = this.findChangeEntry(this.changes.primary);
        if (entry) this.openChangeDiff(cx, entry, { force: true });
      } else if (!ok) {
        this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
        if (headMoved) this.refreshHistory(cx, { refresh: true, quiet: true });
      }
      putChanges(root, this.changesCacheState());
      this.saveChangesSelection();
      if (result?.forceReview) {
        const { target, repo } = result.forceReview;
        this.performRemote(cx, "review-force", { target }, repo);
      }
      cx.notify();
      if (result?.continuePush) await this.finishCommitPush(repo, gen, result.continuePush, cx);
    });
  }

  retryCommitPush(cx) {
    const attempt = this.commitPushRetry, gen = this.gen;
    if (!attempt || this.remoteDisabled("push") || this.syncSpace(cx)) return;
    this.commitPushRetry = null;
    cx.spawn(async (cx) => {
      await this.finishCommitPush(attempt.repo, gen,
        () => retryCommitPush(attempt, () => this.canWriteWorktree(gen, attempt.repo.root)), cx);
    });
  }

  async finishCommitPush(repo, gen, runPush, cx) {
    const started = Date.now();
    const busy = { repo, gen, action: "push", label: "Pushing", started, lastTick: started };
    this.remoteBusy = busy;
    cx.notify();
    const result = await runPush();
    if (this.remoteBusy === busy) this.remoteBusy = null;
    if (!this.current(gen, repo.root)) return;
    this.lastMessage = result.message;
    this.commitError = result.ok ? null : result.message;
    this.commitPushRetry = result.retry ?? null;
    const head = result.retry?.repo.head ?? this.changes.head;
    this.remoteRejected = result.rejected ? { ...result.rejected, gen, repo: { ...repo, head } } : null;
    if (this.commitShift || this.commitMenu || this.commitPushArmed) this.loadCommitPush(cx, true);
    else this.commitPushInfo = null;
    this.refreshChanges(cx, { refresh: true, quiet: true });
    cx.notify();
  }

  requestOperation(action, cx, manual = false) {
    const c = this.changes;
    if (this.branches.locked() || this.agentJob.locked() || this.conflict.locked() !== manual) return;
    if (!this.repo || !this.validated || this.writing || this.conflict.busy() || this.operationAsk || !c.review) return;
    if (this.syncSpace(cx)) return;
    if (action === "bisect-reset" && (!c.bisect || c.operation || c.conflictCount)) return;
    if (action !== "bisect-reset" && !c.operation) return;
    if (action === "continue" && c.conflictCount) return;
    if (action === "skip" && !canSkipOperation(c.operation)) return;
    const ask = { root: this.repo.root, gen: this.gen, review: c.review, action, manual };
    if (action === "abort" || (action === "skip" && c.entries.length > 0)) {
      this.operationAsk = ask;
      this.handle.focus();
      cx.notify();
    } else {
      this.runOperation(ask, cx);
    }
  }

  cancelOperation(cx) {
    this.operationAsk = null;
    this.handle.focus();
    cx.notify();
  }

  confirmOperation(cx) {
    const ask = this.operationAsk;
    this.cancelOperation(cx);
    if (ask && !this.syncSpace(cx)) this.runOperation(ask, cx);
  }

  runOperation({ action, review, warnings, gen, root, manual = false }, cx) {
    if (!this.current(gen, root) || !this.validated || this.writing ||
        this.branches.locked() || this.agentJob.locked() || this.conflict.locked() !== manual) return;
    const repo = this.repo;
    this.pendingWrites++;
    this.writing = true;
    this.lastMessage = null;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const token = warnings ? { ...review, operationWarnings: warnings } : review;
    const agent = action === "continue" && this.agentJob.job();
    const task = prior.catch(() => {}).then(() => writeOperation(repo, token, action,
      () => this.current(gen, root) && !this.branches.locked() && !this.agentJob.locked()
        && this.conflict.locked() === manual));
    this.writeQueues.set(root, task.catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (!this.current(gen, root)) return;
      this.lastMessage = result.message || null;
      this.changeDiffEpoch++;
      if (result.changes) {
        const { head, branch, detached, unborn } = result.changes;
        if (this.repo.head !== head || this.repo.branch !== branch) {
          this.repo = { ...this.repo, head, branch, detached, empty: unborn };
          rememberRepo(root, this.repo);
        }
        const normalized = normalizeChanges(result.changes);
        if (agent && result.code === "conflict") this.agentJob.resumeAfterContinue(agent, normalized, cx);
        this.applyChanges(normalized, { cx });
        putChanges(root, this.changesCacheState());
      }
      this.operationEmpty = result.code === "empty";
      if (result.code === "markers") {
        this.operationAsk = { root, gen, action, manual, review: result.changes.review, warnings: result.warnings };
        this.handle.focus();
      } else {
        this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
        if (result.ok || result.code === "conflict" || result.code === "unknown") {
          this.refreshHistory(cx, { refresh: true, quiet: true });
        }
      }
      cx.notify();
    });
  }

  // ---- diff hover and line actions ------------------------------------------

  // The hunk spans of the open diff's rows - from each "@" row to the row
  // before the next - cached by the rows array's identity.
  diffHunks() {
    const rows = this.activeDiff()?.rows;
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
  // its "@" header - the hover needs it to find the hunk when the pointer is
  // on the header itself - but the border starts below the header, the way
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
  // themselves stay clamped - drawing the border and the pills at that raw
  // offset slides them up off their rows - so every reader clamps the same
  // way, against the extents the handle reports. A diff that fits the pane
  // has no extent at all (the content is as tall as the viewport), so any
  // offset the wheel leaves there clamps to 0. Before the first frame both
  // extents are 0 and the raw offset stands.
  diffScrollY() {
    const scroll = this.activeDiffScroll();
    let y = 0;
    try { y = scroll.offset().y; } catch { return 0; }
    try {
      const content = scroll.content_size().height;
      const view = scroll.viewport_size().height;
      if (Number.isFinite(content) && Number.isFinite(view) && view > 0) {
        y = Math.min(y, Math.max(0, content - view));
      }
    } catch {}
    return Math.max(0, Number.isFinite(y) ? y : 0);
  }

  // Which diff row a pointer event lands on, or -1 outside the rows. Event
  // positions are window pixels; rows are logical, so the zoom comes off
  // before the list's scroll is added.
  diffRowAt(e) {
    const rows = this.activeDiff()?.rows;
    if (!Array.isArray(rows) || !rows.length) return -1;
    const y = Number(e?.local_position?.y) / (Number(settings().zoom) || 1);
    if (!Number.isFinite(y)) return -1;
    const offset = this.diffScrollY();
    const row = Math.floor((y + offset) / DIFF_ROW);
    return row >= 0 && row < rows.length ? row : -1;
  }

  // A move over the diff highlights the hunk under the pointer. A finished
  // selection owns the buttons instead, so hover waits for it to clear. The
  // side-by-side layout is for reading: no hover, hunk or line actions.
  diffMouseMoved(e, cx) {
    if (this.diffDrag || this.discardAsk || this.diffSelect || this.diffOptions.side) return;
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

  // ---- diff reading options, find and copy -----------------------------

  // The diff the toggles and the find strip act on: whichever pane is showing.
  activeDiff() {
    return this.view === "changes" ? this.changes.diff : this.history.diff;
  }

  activeDiffScroll() {
    return this.view === "changes" ? this.changeDiffScroll : this.commitDiffScroll;
  }

  // The diff each picture slot belongs to (image-preview.js).
  slotDiff(slot) {
    if (slot === "changes") return this.changes.diff;
    if (slot === "history") return this.history.diff;
    if (slot === "fileHistory") return this.fileHistory?.diff ?? null;
    if (slot === "stashes") return this.stashes?.diff ?? null;
    return null;
  }

  // Stamps the versions a freshly read diff of an image file compares on it
  // (`image`: { key, sides, ext }; a loading copy of the diff keeps it, so
  // the pictures stay drawn while it reads again) and asks for the pictures
  // when the pane draws them. Any other diff carries nothing.
  attachImage(slot, d, sides, cx) {
    const ext = imageExtension(d?.path);
    if (!d || !ext || !sides || !this.repo) return;
    d.image = { key: imageRequestKey(this.repo.root, ext, sides), sides, ext };
    this.syncImage(slot, cx);
  }

  syncImage(slot, cx, opts) {
    const d = this.slotDiff(slot);
    if (!this.repo || !this.wantsImage(d)) return;
    this.images.want(slot, { key: d.image.key, repo: this.repo, sides: d.image.sides, ext: d.image.ext,
      gen: this.gen, root: this.repo.root }, this, cx, opts);
  }

  // Whether a pane draws the diff as pictures: always for a raster image,
  // whose rows can only be a Git LFS pointer, and for an SVG when Git
  // calls it binary (or too large to show) or while the header's image
  // toggle is on.
  wantsImage(d) {
    if (!d?.image) return false;
    if (!isVectorImage(d.image.ext)) return true;
    if (d.rows?.length) return Boolean(this.diffOptions.image);
    return d.kind === "binary" || d.kind === "oversized" || Boolean(d.binary || d.oversized);
  }

  // Whether the header offers the image toggle for `d`: an SVG with rows.
  canToggleImage(d) {
    return Boolean(d?.image && isVectorImage(d.image.ext) && d.rows?.length);
  }

  // What a pane draws in place of its rows: null for the text diff, else
  // the slot's pictures (a loading state until the first answer).
  imageState(slot, d) {
    if (!this.wantsImage(d)) return null;
    return this.images.get(slot, d.image.key) ?? { key: d.image.key, loading: true };
  }

  // A picture's Open button: the copy in the default program, to zoom.
  openImageCopy(file, cx) {
    if (!file) return;
    cx.spawn(async (cx) => {
      const error = await openWithDefault(file);
      if (error) { this.lastMessage = error; cx.notify(); }
    });
  }

  // The header's toggles. Whitespace and context re-read the open diff with
  // the new options; side re-lays it; find opens the strip and takes focus.
  diffToggle(kind, cx) {
    if (kind === "find") {
      if (this.diffFind) {
        this.diffFind = null;
        this.diffFindField.blur?.();
      } else {
        this.diffFind = { query: String(this.diffFindField.value() ?? ""), at: 0 };
        try { this.diffFindField.focus(); } catch {}
      }
      cx.notify();
      return;
    }
    if (kind === "image") {
      // The picture of an image file that has a text diff too (an SVG). The
      // rows go out of sight, so a selection and a hover drop with them.
      this.diffOptions.image = !this.diffOptions.image;
      this.diffSelect = null; this.diffHover = null; this.diffDrag = null;
      for (const slot of IMAGE_SLOTS) this.syncImage(slot, cx, { refresh: false });
      cx.notify();
      return;
    }
    if (kind === "side") {
      this.diffOptions.side = !this.diffOptions.side;
      // The side layout is for reading: a selection and a hover point into
      // the unified rows, so they drop with the layout.
      this.diffSelect = null; this.diffHover = null; this.diffDrag = null;
      cx.notify();
      return;
    }
    if (kind === "context") {
      const at = DIFF_CONTEXTS.indexOf(this.diffOptions.context);
      this.diffOptions.context = DIFF_CONTEXTS[(at + 1) % DIFF_CONTEXTS.length] ?? 3;
    } else if (kind === "whitespace") {
      this.diffOptions.whitespace = !this.diffOptions.whitespace;
      this.diffSelect = null; this.diffHover = null; this.diffDrag = null;
    } else return;
    this.rereadOpenDiff(cx);
    cx.notify();
  }

  // Re-reads the open diff with the current options. The reads key by path
  // and side, so the same key is forced through.
  rereadOpenDiff(cx) {
    this.diffSelect = null; this.diffDrag = null; this.diffHover = null;
    if (this.view === "changes") {
      const entry = this.findChangeEntry(this.changes.diffKey);
      if (entry) this.openChangeDiff(cx, entry, { force: true });
      return;
    }
    const file = this.history.diffFile;
    if (!file) return;
    if (this.history.pair?.to) this.openCompareDiff(cx, file, { force: true });
    else this.openCommitDiff(cx, file, { force: true });
  }

  // The find strip's matches: row indexes of the showing diff whose text
  // holds the query, case-insensitively.
  diffFindMatches() {
    const query = String(this.diffFind?.query ?? "").trim().toLowerCase();
    if (!query) return [];
    const rows = this.activeDiff()?.rows ?? [];
    if (this.diffMatchCache?.rows === rows && this.diffMatchCache.query === query) return this.diffMatchCache.matches;
    const matches = [];
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i]?.text ?? "").toLowerCase().includes(query)) matches.push(i);
    }
    this.diffMatchCache = { rows, query, matches };
    return matches;
  }

  // Enter and the strip's arrows step through the matches; the view scrolls
  // the active one to the middle, its row (or its side-by-side position).
  diffFindJump(delta, cx) {
    if (!this.diffFind) return;
    const matches = this.diffFindMatches();
    if (!matches.length) { cx.notify(); return; }
    const at = Math.max(0, Math.min(this.diffFind.at + delta, matches.length - 1));
    this.diffFind = { ...this.diffFind, at };
    const row = matches[at];
    const diff = this.activeDiff();
    let item = row;
    if (diff && this.diffOptions.side) item = sidePairIndex(diff.rows)[row] ?? row;
    try { this.activeDiffScroll().scroll_to_item(item, "center"); } catch {}
    cx.notify();
  }

  // Copies the finished line selection's text, one row per line, without the
  // diff's +/- prefixes: the code itself, ready to paste.
  copyDiffSelection(cx) {
    const d = this.activeDiff();
    const sel = this.diffSelect;
    if (!d || !sel) return;
    const rows = d.rows ?? [];
    const out = [];
    for (let i = Math.max(0, sel.start); i <= sel.end && i < rows.length; i++) {
      if ([" ", "+", "-"].includes(rows[i]?.kind)) out.push(String(rows[i].text ?? ""));
    }
    if (!out.length) return;
    cx.write_to_clipboard(out.join("\n"));
    this.lastMessage = `Copied ${out.length} line${out.length === 1 ? "" : "s"} of ${d.path}.`;
    cx.notify();
  }

  // The floating action pills a file's diff offers, with the exact widths
  // they are drawn at: the view lays the pills out by these numbers and the
  // press hit-test below reads the same ones back. A dragged line selection
  // gains Copy first. While whitespace is ignored the line actions are off -
  // their patch must match the file - so only Copy remains.
  diffButtons(entry) {
    const copy = this.diffSelect ? [{ kind: "copy", label: "Copy", width: 56 }] : [];
    if (!entry) return copy;
    if (this.diffOptions.whitespace || this.changes.diff?.whitespace) return copy;
    if (this.changes.diff?.lossy && !entry.untracked) return copy;
    if (entry.untracked) return [...copy, { kind: "stage", label: "Stage", width: 56 }];
    if (entry.group === "staged") return [...copy, { kind: "unstage", label: "Unstage", width: 68 }];
    return [
      ...copy,
      { kind: "stage", label: "Stage", width: 56 },
      { kind: "discard", label: "Discard\u2026", width: 80 },
    ];
  }

  // Which floating pill a press lands on, or null. The strip sits at the
  // right edge of the rows container, whose on_size_change keeps its logical
  // size in diffViewport; the press arrives at the pane's own mouse-down,
  // exactly the handler whose mouse-move already tracks the hover - no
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
    // strip - the callback reports physical pixels - and a hit-test anchored
    // that far off answers the NEIGHBOURING pill: a Discard... press silently
    // Staging the hunk, no dialog, the file gone from Unstaged. The stored
    // logical size is only the fallback for events without bounds.
    let vw = Number(e?.bounds?.width) / zoom;
    if (!Number.isFinite(vw) || vw <= 0) vw = Number(this.diffViewport?.width);
    if (!Number.isFinite(vw) || vw <= 0) return null;
    const offset = this.diffScrollY();
    const target = this.diffTarget();
    if (!target) return null;
    // The strip's top is the same row the pills are drawn at - the border's
    // top plus its padding, beginning below a hunk header - so a hunk at the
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
    if (this.diffOptions.side) return;
    // A press on a floating pill acts at once: the pills are drawn chrome and
    // the pane hit-tests them itself. A kind remembered from an earlier
    // gesture is dropped first: a discard press unmounts the pills when its
    // dialog opens, so the click that would have cleared the kind never
    // comes, and a stale kind swallowing the next press reads as the button
    // doing nothing. This press's own kind is remembered after the action, so
    // the click the host may synthesize on the pill afterwards is recognized
    // as the same gesture rather than a second one.
    this.diffButtonPress = null;
    const button = this.view === "changes" ? this.diffButtonAt(e) : null;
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
    if (!this.diffDrag && this.view === "changes") this.diffScrollCheck(cx);
    if (!this.diffDrag || this.discardAsk) return;
    if (e?.pressed_button !== "left") { this.finishDiffDrag(cx); return; }
    const row = this.diffRowAt(e);
    if (row < 0) return;
    const anchor = this.diffDrag.anchor;
    const next = { start: Math.min(anchor, row), end: Math.max(anchor, row) };
    this.diffDrag.moved = true;
    if (this.diffSelect?.start === next.start && this.diffSelect?.end === next.end) return;
    this.diffSelect = next;
    this.diffHover = null;
    cx.notify();
  }

  // A wheel scroll over the rows: the kit offers no scroll callback - the
  // offset is read off the handle at render time - so the handler repaints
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
    if (!drag.moved) {
      const kind = this.activeDiff()?.rows?.[drag.anchor]?.kind;
      const pick = kind === "+" || kind === "-" || (this.view === "history" && kind === " ");
      this.diffSelect = pick ? { start: drag.anchor, end: drag.anchor } : null;
    }
    this.diffHover = null;
    cx.notify();
  }

  // Whichever span the floating buttons act on: the dragged selection when
  // there is one, else the hovered hunk.
  diffTarget() {
    return this.diffSelect ?? this.diffHover;
  }

  // The changed rows a target covers - the lines a floating button writes.
  diffChangedRows(target) {
    if (!target) return [];
    const rows = this.changes.diff?.rows ?? [];
    const out = [];
    for (let i = Math.max(0, target.start); i <= target.end && i < rows.length; i++) {
      if (rows[i].kind === "+" || rows[i].kind === "-") out.push(i);
    }
    return out;
  }

  // A floating button: stage, unstage, discard or copy. Copy needs no entry -
  // it only reads the finished selection's rows. Staging an untracked file
  // has no line form - the button stages the whole file, exactly like its
  // row's double-click - and a discard asks first, with the number of lines
  // it would revert.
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
    if (kind === "copy") { this.copyDiffSelection(cx); return; }
    if (kind !== "stage" && kind !== "unstage" && kind !== "discard") return;
    const d = this.changes.diff;
    if (!d || d.kind !== "text" || d.truncated) return;
    const entry = this.findChangeEntry(d.key);
    if (!entry || entry.unmerged) return;
    if (this.diffOptions.whitespace || d.whitespace) {
      this.lastMessage = "Turn whitespace ignoring off to stage or discard lines.";
      cx.notify();
      return;
    }
    if (d.lossy && !entry.untracked) {
      this.lastMessage = "This file is not valid UTF-8 or contains U+FFFD: stage or discard it whole, not by line.";
      cx.notify();
      return;
    }
    if (!this.validated) { this.lastMessage = "Validating the worktree before writing\u2026"; cx.notify(); return; }
    if (this.writing) return;
    // A press on a floating button can still be delivered to the pane's own
    // mouse-down (stopping the propagation is the intent, not a guarantee the
    // host honors), leaving a phantom drag behind that used to swallow the
    // click. The click itself proves the press was the button's - a drag over
    // the rows never releases on the button - so the gesture ends here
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
      this.handle.focus();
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
    if (this.changes.diff?.key !== ask.key) {
      this.lastMessage = "The diff changed; try again.";
      cx.notify();
      return;
    }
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
    if (this.worktreeLocked()) return;
    const repo = this.repo;
    if (!repo) return;
    const d = this.changes.diff;
    const entry = d && this.findChangeEntry(d.key);
    if (!d || !entry || typeof patch !== "string" || !patch
      || this.diffOptions.whitespace || d.whitespace || d.lossy || this.diffOptions.side) return;
    if (this.syncSpace(cx)) return;
    const root = repo.root, gen = this.gen;
    const review = this.changes.review ?? null;
    this.pendingWrites++;
    this.writing = true;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(() => writeDiffLines(repo, review, entry, action, patch, lines,
      () => this.canWriteWorktree(gen, root), d.context));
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
      // button - the one muted footer line let failures pass unnoticed.
      this.commitError = ok ? null : (result?.message ?? "The write failed.");
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { cx });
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
      .child(dialogCard("gcc-discard-card", t, { w: 340, height: this.height, width: this.width }, (card) => card
        .child(div().text_size(13).font_semibold().text_color(t.ansi1)
          .child(`Discard ${n} changed line${n === 1 ? "" : "s"}?`))
        .child(div().text_size(11).text_color(t.muted)
          .child(`Reverts those lines in ${ask?.path ?? "the file"} in the working tree. The index, the staged side and the rest of the file stay as they are. This cannot be undone.`))
        .child(h_flex().gap(7).items_center()
          .child(div().flex_1())
          .child(actionButton("gcc-discard-cancel", "Cancel", (cx) => this.cancelDiscard(cx), t, { compact: true }))
          .child(actionButton("gcc-discard-ok", "Discard", (cx) => this.confirmDiscard(cx), t, { primary: true, compact: true })))));
  }

  // The dialog one of the row menu's actions opened: a name prompt, the
  // merge's source and destination, the rebase's replay list, the reset
  // modes with Hard's explicit second confirmation, a merge commit's
  // mainline picker. A failure says so in place; a conflict closes it for
  // the conflict prompt.
  rowAskDialog(t) {
    const ask = this.rowAsk;
    if (!ask) return null;
    const mono = settings().font_family ?? "JetBrains Mono";
    const cancel = () => actionButton("gch-ask-cancel", "Cancel",
      (cx) => { this.dismissCommitDialog(); cx.notify(); }, t, { compact: true });
    const run = (label, fn, opts = {}) => actionButton("gch-ask-ok", label, (cx) => fn(cx), t, { primary: true, compact: true, ...opts, disabled: ask.busy || opts.disabled });
    // A commit can carry any number of refs and a range any number of commits.
    const list = (id, items, rowH, key, row, onClick = null) => v_virtual_list(id, items.length, rowH, (i) => key(items[i]),
      ({ start, end }) => items.slice(start, end).map((item, i) => row(item, start + i)))
      .when(Boolean(onClick), (e) => e.on_item_click(onClick))
      .h(Math.min(220, items.length * rowH)).flex_none().w_full();
    const commitRow = (c, i) => h_flex().id(`gch-ask-c${i}`).h(22).px(6).gap(7).items_center()
      .child(div().w(60).flex_none().font_family(mono).text_size(10).text_color(t.accent).child(c.short ?? shortSha(c.hash)))
      .child(div().min_w(0).flex_1().truncate().text_size(10.5).child(c.subject ?? ""))
      .when(Boolean(c.merge), (e) => e.child(div().flex_none().text_size(9).text_color(t.dim).child("merge")));
    const card = (w, title, body, actions) => dialogCard("gch-ask-card", t, { w, height: this.height, width: this.width }, (card) => card
        .child(div().id("gch-ask-title").text_size(13).font_semibold().text_color(t.foreground).child(title))
        .children(body.filter(Boolean))
        .when(Boolean(ask.error), (e) => e.child(div().id("gch-ask-error").text_size(10.5).text_color(t.ansi1)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.write_to_clipboard(String(ask.error)); this.lastMessage = "Copied."; cx.notify(); })
          .child(ask.error)))
        .child(h_flex().gap(7).items_center()
          .when(ask.busy, (e) => e.child(div().text_size(10).text_color(t.dim).child("running\u2026")))
          .child(div().flex_1())
          .children(actions.filter(Boolean))));

    if (ask.kind === "branch" || ask.kind === "tag") {
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(380, ask.kind === "branch" ? `New branch at ${ask.short}` : `New tag at ${ask.short}`, [
          div().text_size(11).text_color(t.muted).child(`${ask.subject} - ${ask.hash.slice(0, 12)}\u2026`),
          h_flex().h(28).w_full().items_center()
            .child(Input.new(this.rowInput).id("gch-ask-input").flex_1().h(28).text_size(11.5)
              .text_color(t.foreground).bg(t.input).border_1().border_color(t.border).rounded(5).px(7)),
          div().text_size(9.5).text_color(t.dim)
            .child(ask.kind === "branch"
              ? "Creates the branch at this commit."
              : "Creates a lightweight tag at this commit."),
          ask.kind === "branch" && !this.repo?.bare && actionButton("gch-ask-switch",
            ask.switchTo ? "\u2713 Switch to it" : "Switch to it", (cx) => {
              ask.switchTo = !ask.switchTo;
              cx.notify();
            }, t, { active: ask.switchTo, disabled: ask.busy, compact: true }),
        ], [cancel(), run(ask.kind === "branch" ? (ask.switchTo ? "Create and switch" : "Create branch") : "Create tag",
          (cx) => this.commitAskExec(cx))]));
    }

    if (ask.kind === "merge") {
      const sources = ask.sources ?? [];
      const picked = ask.source;
      const sourceKey = (s) => `${s.kind}:${s.name}`;
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(400, "Merge", [
          h_flex().gap(8).items_center().text_size(11)
            .child(div().w(76).flex_none().text_color(t.dim).child("Source"))
            .child(picked ? chip(picked.name, picked.kind === "remote" ? t.ansi4 : t.ansi2, t, { colored: true,
              glyph: picked.kind === "remote" ? "cloud" : "branch" }) : div().text_color(t.blocked).child("none")),
          ...(sources.length > 1 ? [div().text_size(10).text_color(t.dim).child("Several refs point at this commit - pick the source:")] : []),
          sources.length > 1 && list("gch-ask-sources", sources, 24, sourceKey, (s, i) => h_flex().id(`gch-ask-source-${i}`)
            .h(24).px(8).items_center().rounded(5).cursor_pointer()
            .bg(ask.source === s ? t.selected : t.raised)
            .hover((st) => st.bg(t.hover))
            .child(div().text_size(10.5).child(`${s.kind === "remote" ? "remote " : ""}${s.name}`)), (key, cx) => {
            const source = sources.find((s) => sourceKey(s) === key);
            if (!source || this.rowAsk !== ask || ask.busy) return;
            ask.source = source;
            cx.notify();
          }),
          h_flex().gap(8).items_center().text_size(11)
            .child(div().w(76).flex_none().text_color(t.dim).child("Destination"))
            .child(chip(ask.branch ?? "detached HEAD", t.accent, t, { colored: true, glyph: "branch" })),
          div().text_size(9.5).text_color(t.dim)
            .child(`Merges the source into ${ask.branch ?? "HEAD"}. Conflicts leave the merge in progress for you to resolve in the worktree.`),
        ], [cancel(), run("Merge", (cx) => this.commitAskExec(cx), { disabled: !picked })]));
    }

    if (ask.kind === "rebase") {
      const todo = ask.todo ?? [];
      const step = todo[ask.picked] ?? null;
      const problem = this.rebasePlanProblem(ask);
      const editable = !ask.merges && todo.length > 0;
      const actionColor = { pick: t.ansi2, squash: t.ansi3, fixup: t.ansi5, drop: t.ansi1 };
      const todoRow = (s, i) => h_flex().id(`gch-ask-c${i}`).h(22).px(6).gap(7).items_center().rounded(4).cursor_pointer()
        .when(editable && i === ask.picked, (e) => e.bg(t.selected))
        .when(editable, (e) => e.child(div().w(40).flex_none().text_size(10).font_semibold()
          .text_color(actionColor[s.action] ?? t.muted).child(s.action)))
        .child(div().w(60).flex_none().font_family(mono).text_size(10).text_color(t.accent).child(s.commit?.short ?? shortSha(s.sha)))
        .child(div().min_w(0).flex_1().truncate().text_size(10.5)
          .when(s.action === "drop", (e) => e.line_through().text_color(t.dim))
          .child(s.commit?.subject ?? ""))
        .when(Boolean(s.commit?.merge), (e) => e.child(div().flex_none().text_size(9).text_color(t.dim).child("merge")));
      const actions = [["pick", "Pick"], ["squash", "Squash"], ["fixup", "Fixup"], ["drop", "Drop"]];
      return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(card(460, ask.rebaseMode === "onto"
          ? `Rebase ${ask.branch ?? "HEAD"} onto ${ask.short}` : `Rewrite ${ask.branch ?? "HEAD"} after ${ask.short}`, [
          div().text_size(11).text_color(t.muted).child(ask.rebaseMode === "onto"
            ? `Commits of ${ask.branch ?? "detached HEAD"} Git will move onto ${ask.short}, oldest first:`
            : `Commits Git will replay on ${ask.branch ?? "detached HEAD"}, oldest first:`),
          ask.replayLoading ? div().text_size(11).text_color(t.dim).child("reading\u2026") : null,
          ask.replayError ? div().text_size(10.5).text_color(t.ansi1).child(ask.replayError) : null,
          !ask.replayLoading && !ask.replayError && !todo.length
            ? div().id("gch-ask-replay-empty").text_size(10.5).text_color(t.dim)
              .child(`Nothing to replay: ${ask.short} already holds every change of ${ask.branch ?? "HEAD"}.`) : null,
          todo.length > 0 && list("gch-ask-replay", todo, 22, (s) => s.sha, todoRow, (key, cx) => {
            if (this.rowAsk !== ask) return;
            this.rebaseSelect(todo.findIndex((s) => s.sha === key), cx);
          }),
          editable && h_flex().id("gch-ask-plan").gap(5).items_center()
            .children(actions.map(([action, label]) => actionButton(`gch-ask-act-${action}`, label,
              (cx) => this.rebaseSet(action, cx), t, { compact: true, active: step?.action === action, disabled: ask.busy })))
            .child(div().flex_1())
            .child(actionButton("gch-ask-up", "Move up", (cx) => this.rebaseMove(-1, cx), t,
              { compact: true, disabled: ask.busy || ask.picked <= 0 }))
            .child(actionButton("gch-ask-down", "Move down", (cx) => this.rebaseMove(1, cx), t,
              { compact: true, disabled: ask.busy || ask.picked >= todo.length - 1 })),
          problem?.text ? div().id("gch-ask-plan-problem").text_size(10.5)
            .text_color(problem.quiet ? t.dim : t.ansi1).child(problem.text) : null,
          div().text_size(9.5).text_color(t.dim).child(ask.merges
            ? "This range holds a merge commit, so Git replays it as it is, merges kept."
            : "Squash and fixup fold a commit into the one above it; squash keeps both messages. "
              + "Up and Down select a commit, Ctrl+Up and Ctrl+Down move it, P, S, F and D set its action."),
          div().text_size(9.5).text_color(t.dim)
            .child("If Git stops on a conflict, Gitstave asks whether to resolve it yourself or with an agent."),
        ], [cancel(), run("Rebase", (cx) => this.commitAskExec(cx), { disabled: Boolean(problem) })]));
    }

    if (ask.kind === "reset") {
      const modes = [
        ["soft", "Soft - moves HEAD; the index and working files keep their changes."],
        ["mixed", "Mixed - also resets the index; working files keep their changes."],
        ["hard", "Hard - resets the index and working tree; uncommitted work is lost, and untracked files in the way can be overwritten."],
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
              : run("Reset (hard)\u2026", (cx) => { ask.hardAsk = true; cx.notify(); }))
            : run(`Reset (${ask.mode})`, (cx) => this.commitAskExec(cx)),
        ]));
    }

    if (ask.kind === "cherry" || ask.kind === "revert") {
      const verb = ask.kind === "cherry" ? "Cherry pick" : "Revert";
      // Several commits: the dialog lists them in the order git will apply
      // them - cherry-picks oldest first, reverts newest first.
      if (ask.shas?.length) {
        const commits = ask.commits ?? [];
        return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
          .bg(`${t.background}e6`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(card(440, `${verb} ${ask.shas.length} commits`, [
            div().text_size(11).text_color(t.muted).child(ask.kind === "cherry"
              ? `Applies every commit oldest first onto ${ask.branch ?? "detached HEAD"}, each as its own new commit.`
              : `Creates one reversing commit per picked commit, newest first, onto ${ask.branch ?? "detached HEAD"}.`),
            commits.length > 0 && list("gch-ask-commits", commits, 22, (c) => c.hash, commitRow),
            div().text_size(9.5).text_color(t.dim)
              .child("One git command runs the whole sequence; a conflict stops it and leaves the operation in progress for the Changes tab."),
          ], [cancel(), run(`${verb} ${ask.shas.length} commits`, (cx) => this.commitAskExec(cx))]));
      }
      if (!ask.merge) {
        return v_flex().id("gch-ask").absolute().inset_0().items_center().justify_center()
          .bg(`${t.background}e6`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(card(400, `${verb} ${ask.short}`, [
            div().text_size(11).text_color(t.muted).child(`${ask.subject} - applied to ${ask.branch ?? "detached HEAD"} as a new commit.`),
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
              .child(`${p.short ?? (p.sha ?? "").slice(0, 8)} \u00B7 ${p.subject ?? ""}`)))
            : [div().text_size(11).text_color(t.dim).child("reading parents\u2026")]),
        ], [cancel(), run(verb, (cx) => this.commitAskExec(cx), { disabled: ask.mainline == null })]));
    }

    return null;
  }

  // ---- row menu ---------------------------------------------------------

  // Whether the working file exists: a status letter's view of the disk. An
  // unstaged deletion means the file is gone; a staged row means it still
  // exists unless an unstaged deletion row sits beside it.
  fileExistsOnDisk(entry) {
    if (!entry) return false;
    if (entry.untracked || entry.unmerged) return true;
    if (entry.worktreeCode === "D") return false;
    if (entry.group === "staged") {
      const gone = (this.changes.groups.unstaged ?? []).some((row) => row.path === entry.path && row.worktreeCode === "D");
      return !gone;
    }
    return true;
  }

  // A row a batch Discard may act on: unstaged files only - a staged edit
  // must be unstaged first, and conflicts and submodules need their own
  // dedicated handling. Untracked files are eligible, and their discard is
  // the file's deletion, named in the confirmation.
  discardEligible(entry) {
    return Boolean(entry) && entry.group === "unstaged" && !entry.submodule;
  }

  // The menu's commands, with the plan's single/multi rules: Open, Diff and
  // History act on one row; Reveal handles several; Stage shows the affected
  // count of a mixed selection; Discard needs every row eligible; Ignore
  // needs every row untracked; Stash refuses conflicts, operations and
  // unborn worktrees. Disabled commands stay visible and inert.
  menuItemsFor(entries) {
    const single = entries.length === 1;
    const entry = entries[0] ?? null;
    const explorer = hostWindow()?.platform === "windows";
    const stageable = entries.filter((e) => e.group !== "staged").length;
    const allDiscardable = entries.length > 0 && entries.every((e) => this.discardEligible(e));
    const allUntracked = entries.length > 0 && entries.every((e) => e.untracked);
    const restriction = stashRestriction(this.changes.groups, entries);
    const stashBlocked = Boolean(restriction) || !entries.length || Boolean(this.changes.operation) || this.changes.conflictCount > 0
      || this.changes.unborn || this.writing || !this.validated;
    return [
      { id: "open", label: "Open", group: 1, disabled: !single || !this.fileExistsOnDisk(entry) },
      { id: "diff", label: "Diff in external tool", group: 1, disabled: !single || !entry || entry.unmerged || entry.submodule },
      { id: "reveal", label: explorer ? "Show in File Explorer" : "Show in Finder", group: 1, disabled: !entries.length },
      { id: "history", label: "History\u2026", group: 1, disabled: !single || !entry },
      { id: "stage", label: "Stage", group: 2, glyph: "check",
        hint: stageable && stageable !== entries.length ? `${stageable} of ${entries.length}` : null,
        disabled: !stageable || this.writing || !this.validated },
      { id: "discard", label: "Discard\u2026", group: 2, danger: true, disabled: !allDiscardable || this.writing || !this.validated },
      { id: "ignore", label: "Ignore", group: 2, disabled: !allUntracked || this.writing || !this.validated },
      { id: "stash", label: restriction || "Stash\u2026", group: 3, disabled: stashBlocked },
    ];
  }

  // The keyboard path to the menu: the host's context-menu key (or
  // Shift+F10) opens it on the primary row, wherever the pointer is.
  openRowMenuForPrimary(cx) {
    const key = this.changes.primary;
    if (!key) return;
    this.openRowMenu(key, null, cx);
  }

  // A right-press on a row. An already selected row shares its whole
  // selection with the menu; an unselected row is selected alone first; a
  // folder row acts on the files it covers, the same set a double-click
  // writes. The narrow pane keeps its list: no detail swap happens under a
  // right-press, and the double-click write's state is left alone.
  openRowMenu(key, _event, cx) {
    if (this.checkingMode || this.menuMode || !this.repo || !this.validated) return;
    if (!key || key.startsWith("group:")) return;
    let entries = [];
    let title = "";
    if (key.startsWith("folder:")) {
      const row = this.changeRows().find((r) => r.type === "folder" && r.key === key);
      if (!row) return;
      entries = row.keys.map((fileKey) => this.findChangeEntry(fileKey)).filter(Boolean);
      title = `${row.name}/ \u00B7 ${entries.length} file${entries.length === 1 ? "" : "s"}`;
    } else {
      const entry = this.findChangeEntry(key);
      if (!entry) return;
      if (!this.changes.selected.has(key)) {
        this.changes.selected = new Set([key]);
        this.changes.primary = key;
        this.anchor = key;
        this.saveChangesSelection();
        if (!this.narrow) this.openChangeDiffByKey(cx, key);
      }
      entries = this.selectedChangeEntries();
      title = entries.length === 1 ? entry.path : `${entries.length} selected rows`;
    }
    if (!entries.length) return;
    const token = `gcm-${this.gen}-${Math.random().toString(36).slice(2, 8)}`;
    if (this.menuToken) setShared("gitstave.menu." + this.menuToken, null);
    this.menuToken = token;
    this.menuCapture = { review: this.changes.review, root: this.repo.root, gen: this.gen, keys: entries.map((e) => e.key) };
    this.commitPointer = false;
    this.setCommitShift(false, cx);
    this.handle.focus();
    openOverlay({
      mod: "gitstave", kind: "popup", width: 250,
      props: {
        mode: "menu",
        menu: { owner: token, root: this.repo.root, gen: this.gen, keys: this.menuCapture.keys, title, items: this.menuItemsFor(entries) },
      },
    });
  }

  // The recheck every menu command runs: the worktree, the generation and
  // the rows captured when the menu opened must still be what they were,
  // and the same recheck runs again after any confirmation dialog.
  menuEntriesStillValid(captured, why = "while the menu was open") {
    if (!captured) return null;
    if (this.closed || this.menuMode || !this.repo || this.gen !== captured.gen
      || !samePath(this.repo.root, captured.root)) {
      this.lastMessage = `The worktree changed ${why}.`;
      return null;
    }
    if (captured.review && (captured.review.head !== this.changes.review?.head || captured.review.staged !== this.changes.review?.staged)) {
      this.lastMessage = "HEAD or the index changed. Review the selection again.";
      return null;
    }
    const entries = captured.keys.map((key) => this.findChangeEntry(key)).filter(Boolean);
    if (entries.length !== captured.keys.length) {
      this.lastMessage = `The selected rows changed ${why}. Review them again.`;
      return null;
    }
    return entries;
  }

  receiveMenuCommand(cx) {
    if (!this.menuToken) return;
    const key = "gitstave.menu." + this.menuToken;
    const command = shared(key);
    if (!command) return;
    setShared(key, null);
    this.menuToken = null;
    this.handle.focus();
    if (command !== "dismiss") this.runMenuCommand(command, cx);
  }

  // A menu command, routed back through this controller by the menu copy.
  runMenuCommand(command, cx) {
    if (this.worktreeLocked()) return;
    if (this.menuMode) return;
    const entries = this.menuEntriesStillValid(this.menuCapture);
    if (!entries) { cx.notify(); return; }
    if (!this.menuItemsFor(entries).some(item => item.id === command && !item.disabled)) return;
    const entry = entries[0] ?? null;
    const root = this.repo.root;
    switch (command) {
      case "open": {
        if (entries.length !== 1 || !this.fileExistsOnDisk(entry)) return;
        this.lastMessage = `Opening ${entry.path}\u2026`;
        cx.notify();
        cx.spawn(async (cx) => {
          const error = await openWithDefault(insidePath(root, entry.path));
          if (this.closed) return;
          this.lastMessage = error ?? `Opened ${entry.path}.`;
          cx.notify();
        });
        return;
      }
      case "diff": {
        if (entries.length !== 1 || !entry || entry.unmerged || entry.submodule) return;
        this.lastMessage = `Opening the external diff for ${entry.path}\u2026`;
        cx.notify();
        cx.spawn(async (cx) => {
          const error = await externalDiff({ ...this.repo, head: this.changes.review?.head }, entry);
          if (this.closed) return;
          this.lastMessage = error ?? `The external diff for ${entry.path} closed clean.`;
          cx.notify();
        });
        return;
      }
      case "reveal": {
        const paths = entries.map((e) => e.path);
        const deleted = entries.filter((e) => !this.fileExistsOnDisk(e)).map((e) => e.path);
        this.lastMessage = `Revealing ${paths.length} path${paths.length === 1 ? "" : "s"}\u2026`;
        cx.notify();
        cx.spawn(async (cx) => {
          const error = await revealPaths(root, paths, { deleted });
          if (this.closed) return;
          this.lastMessage = error ?? `Revealed ${paths.length} path${paths.length === 1 ? "" : "s"} in the file browser.`;
          cx.notify();
        });
        return;
      }
      case "history": {
        if (entries.length !== 1 || !entry) return;
        this.openFileHistory(entry, cx);
        return;
      }
      case "stage": {
        const eligible = entries.filter((e) => e.group !== "staged");
        if (!eligible.length) return;
        const mixed = eligible.length !== entries.length;
        this.performWrite(cx, "stage", eligible, "", mixed
          ? { successMessage: `Staged ${eligible.length} of ${entries.length} selected rows.` }
          : {});
        return;
      }
      case "discard": {
        if (!entries.length || !entries.every((e) => this.discardEligible(e))) return;
        this.openDiscardRowsAsk(entries, cx);
        return;
      }
      case "ignore": {
        if (!entries.length || !entries.every((e) => e.untracked)) return;
        this.performWrite(cx, "ignore", entries);
        return;
      }
      case "stash": {
        if (!entries.length || this.changes.operation || this.changes.conflictCount || this.changes.unborn) return;
        this.openStashAsk(entries, cx);
        return;
      }
      default:
        return;
    }
  }

  // ---- discard rows -----------------------------------------------------

  // The Delete key: the row menu's Discard on the selected rows, with the
  // same rules (every row eligible, no write running) and the same
  // confirmation, which rechecks the rows captured here.
  discardSelected(cx) {
    if (this.checkingMode || this.menuMode || !this.repo || !this.validated) return;
    const entries = this.selectedChangeEntries();
    if (!entries.length) return;
    const item = this.menuItemsFor(entries).find((i) => i.id === "discard");
    if (!item || item.disabled) {
      if (!this.writing) {
        this.lastMessage = "Discard works on unstaged files only. Unstage staged rows first.";
        cx.notify();
      }
      return;
    }
    this.openDiscardRowsAsk(entries, cx);
  }

  // The confirmation a row-level Discard opens: it captures the working-copy
  // digests of every affected path at the moment the person confirms seeing
  // them, and the write refuses as stale if anything moves before it runs -
  // including edits that keep the same status letter.
  openDiscardRowsAsk(entries, cx) {
    const repo = this.repo;
    if (!repo) return;
    const root = repo.root, gen = this.gen;
    const keys = entries.map((e) => e.key);
    const paths = [...new Set(entries.map((e) => e.path))];
    const untracked = entries.filter((e) => e.untracked).map((e) => e.path);
    const tracked = paths.filter((p) => !untracked.includes(p));
    const capture = this.discardRowsAsk = { review: this.changes.review, loading: true, root, gen, keys, entries, paths, tracked, untracked, expected: null };
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      let expected = null;
      try { expected = await worktreeState(repo, paths); } catch {}
      if (this.closed || this.gen !== gen || !samePath(this.repo?.root ?? "", root)) return;
      if (this.discardRowsAsk !== capture) return;
      if (!expected) {
        this.discardRowsAsk = null;
        this.lastMessage = "Could not read the working copies. Try again.";
        cx.notify();
        return;
      }
      this.discardRowsAsk = { ...this.discardRowsAsk, loading: false, expected };
      cx.notify();
    });
  }

  cancelDiscardRows(cx) {
    this.discardRowsAsk = null;
    this.handle.focus();
    cx.notify();
  }

  confirmDiscardRows(cx) {
    const ask = this.discardRowsAsk;
    this.discardRowsAsk = null;
    if (!ask) return;
    // The recheck after the confirmation dialog: the same generation, root
    // and rows the menu captured must still be the ones on screen.
    const entries = this.menuEntriesStillValid(ask, "since the discard was confirmed");
    if (!entries || !ask.expected) { cx.notify(); return; }
    this.performWrite(cx, "discard", entries, "", { expected: ask.expected });
  }

  // ---- stash rows -------------------------------------------------------

  // The Stash form: the paths it will save, the explanation that both Git
  // sides of each selected path are included, and the optional message.
  openStashAsk(entries, cx) {
    if (!this.repo) return;
    this.stashMessage.set_value("");
    this.stashAsk = {
      review: this.changes.review, root: this.repo.root, gen: this.gen, keys: entries.map((e) => e.key), entries,
      paths: [...new Set(entries.flatMap((e) => [e.origPath, e.path].filter(Boolean)))],
      untracked: entries.filter((e) => e.untracked).map((e) => e.path),
    };
    this.handle.focus();
    cx.notify();
  }

  cancelStashAsk(cx) {
    this.stashAsk = null;
    cx.notify();
  }

  confirmStashAsk(cx) {
    if (this.worktreeLocked()) return;
    const ask = this.stashAsk;
    this.stashAsk = null;
    if (!ask) return;
    const entries = this.menuEntriesStillValid(ask, "since the stash was reviewed");
    if (!entries) { cx.notify(); return; }
    const repo = this.repo;
    if (!repo || !this.validated || this.syncSpace(cx)) { cx.notify(); return; }
    const root = repo.root, gen = this.gen;
    const review = this.changes.review ?? null;
    const message = String(this.stashMessage.value() ?? "").trim();
    this.pendingWrites++;
    this.writing = true;
    cx.notify();
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(() => createStash(repo, review, entries, message, () => this.canWriteWorktree(gen, root)));
    this.writeQueues.set(root, task.catch(() => {}));
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, message: String(e?.message ?? e) }; }
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.writing = this.pendingWrites > 0;
      if (this.closed || !this.current(gen, root)) return;
      this.changeDiffEpoch++;
      const ok = Boolean(result?.ok);
      this.lastMessage = ok ? (result?.message ?? "Stashed.") : (result?.message ?? "The stash failed.");
      if (result?.changes) this.applyChanges(normalizeChanges(result.changes), { cx });
      this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      // The stack moved: refresh it wherever it is shown.
      this.refreshStashes(cx, { quiet: true });
      putChanges(root, this.changesCacheState());
      cx.notify();
    });
  }

  // ---- stashes view -----------------------------------------------------

  queueStashes(cx) {
    if (this.closed) return;
    // Stash invalidation stays scoped to the stash view: a stack that moved
    // in another terminal costs nothing while the tab is away, and the next
    // entry re-reads because the stale flag is set.
    if (this.view === "stashes") this.refreshStashes(cx, { quiet: true });
    else this.stashesStale = true;
  }

  refreshStashes(cx, opts = {}) {
    const repo = this.repo;
    if (!repo || !this.validated) return;
    if (this.stashBusy) { this.stashesStale = true; return; }
    this.stashesStale = false;
    this.stashBusy = true; this.stashStart = Date.now();
    const seq = ++this.stashSeq;
    if (!opts.quiet) this.stashes = { ...this.stashes, loading: true };
    const gen = this.gen, root = repo.root;
    cx.spawn(async (cx) => {
      try {
        const { list } = await listStashes(repo);
        if (this.stashSeq !== seq || !this.current(gen, root)) return;
        const prev = this.stashes;
        // The selection follows the entry's object id, not its number: an
        // external command may have renumbered the whole stack.
        const kept = prev.selected && list.some((e) => e.oid === prev.selected) ? prev.selected : null;
        // With nothing kept, the newest entry is the one the tab opens on.
        const selected = kept ?? (list.length ? list[0].oid : null);
        this.showStashes(cx, list, selected);
        cx.notify();
      } catch (e) {
        if (this.stashSeq === seq && this.current(gen, root)) {
          this.stashes = { ...this.stashes, loading: false, loaded: true, error: String(e?.message ?? e) };
          cx.notify();
        }
      } finally {
        if (this.stashSeq === seq && this.current(gen, root)) {
          this.stashBusy = false;
          if (this.stashesStale && this.view === "stashes") this.refreshStashes(cx, { quiet: true });
        }
      }
    });
  }

  selectStash(oid, cx) {
    if (this.narrow) this.pane = "detail";
    if (this.stashes.selected === oid) { cx.notify(); return; }
    this.stashes = {
      ...this.stashes, selected: oid, files: null, filesLoading: false,
      diff: null, diffKey: null, diffLoading: false,
    };
    this.loadStashFiles(cx, oid);
    cx.notify();
  }

  // A stash never changes under its object id, so the one that stays selected
  // keeps its files and preview. Only what has not been read is read again.
  showStashes(cx, list, selected) {
    const prev = this.stashes, next = { ...prev, list, loaded: true, loading: false, error: null, selected };
    if (selected && selected === prev.selected) {
      this.stashes = next;
      const { diff } = prev, file = diff && prev.files?.find((item) => item.path === diff.path);
      if (!prev.files) this.loadStashFiles(cx, selected);
      else if (file && (diff.loading || diff.failed)) this.openStashFileDiff(cx, selected, file, { force: true });
      return;
    }
    this.stashes = { ...next, files: null, filesLoading: false, diff: null, diffKey: null, diffLoading: false };
    if (selected) this.loadStashFiles(cx, selected);
  }

  loadStashFiles(cx, oid) {
    const repo = this.repo;
    if (!repo) return;
    const gen = this.gen, root = repo.root;
    this.stashes = { ...this.stashes, filesLoading: true };
    cx.spawn(async (cx) => {
      try {
        const files = await stashFiles(repo, oid);
        if (!this.current(gen, root) || this.stashes.selected !== oid) return;
        this.stashes = { ...this.stashes, files, filesLoading: false };
        // The preview follows the first changed file, saved untracked files
        // included, so selecting a stash reveals its diff right away.
        if (!this.stashes.diff) {
          const first = files[0];
          if (first) this.openStashFileDiff(cx, oid, first);
          else this.stashes = { ...this.stashes, diff: null, diffKey: null };
        }
        cx.notify();
      } catch (e) {
        if (this.current(gen, root) && this.stashes.selected === oid) {
          this.stashes = { ...this.stashes, filesLoading: false, error: String(e?.message ?? e) };
          cx.notify();
        }
      }
    });
  }

  openStashFileDiff(cx, oid, file, opts = {}) {
    const repo = this.repo;
    if (!repo || !file || this.stashes.selected !== oid) return;
    const key = `${oid}:${file.path}`, old = this.stashes.diff;
    if (this.stashes.diffKey === key && old && !opts.force) return;
    // A retried read keeps its note until it has answered.
    const note = old?.key === key ? old.note : undefined;
    this.stashes = { ...this.stashes, diff: { note, key, path: file.path, untracked: file.untracked, rows: [], loading: true }, diffKey: key, diffLoading: true };
    const gen = this.gen, root = repo.root;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const raw = await stashFileDiff(repo, oid, file);
        if (!this.current(gen, root) || this.stashes.diffKey !== key || !this.stashes.diff?.loading) return;
        const rows = raw.kind === "text" ? parseDiffRows(raw.text) : [];
        this.stashes = {
          ...this.stashes,
          diff: { key, path: file.path, untracked: file.untracked, kind: raw.kind, note: raw.note,
            rows, width: diffWidth(rows), added: raw.added, removed: raw.removed, truncated: raw.truncated, loading: false },
          diffLoading: false,
        };
        this.attachImage("stashes", this.stashes.diff, stashImageSides(oid, file), cx);
        try { this.stashDiffScroll.scroll_to_item(0); } catch {}
        cx.notify();
      } catch (e) {
        if (this.current(gen, root) && this.stashes.diffKey === key && this.stashes.diff?.loading) {
          this.stashes = { ...this.stashes, diffLoading: false,
            diff: { key, path: file.path, untracked: file.untracked, rows: [], note: String(e?.message ?? e), loading: false, failed: true } };
          cx.notify();
        }
      }
    });
  }

  setStashApplyIndex(checked, cx) {
    this.stashes = { ...this.stashes, applyIndex: Boolean(checked) };
    cx.notify();
  }

  applySelectedStash(cx) {
    if (this.worktreeLocked()) return;
    const repo = this.repo;
    const entry = (this.stashes.list ?? []).find((e) => e.oid === this.stashes.selected);
    if (!repo || !entry || !this.validated || this.stashActionBusy || this.syncSpace(cx)) return;
    this.stashActionBusy = "apply";
    this.lastMessage = null;
    const gen = this.gen, root = repo.root, restoreIndex = this.stashes.applyIndex;
    const task = this.queueStashWrite(root, () => applyStash(repo, { oid: entry.oid, restoreIndex }, () => this.canWriteWorktree(gen, root)));
    cx.notify();
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, message: String(e?.message ?? e) }; }
      this.finishStashWrite();
      if (this.current(gen, root)) this.stashActionBusy = null;
      if (this.closed || !this.current(gen, root)) return;
      this.lastMessage = result?.message ?? (result?.ok ? "Applied the stash." : "The apply failed.");
      if (result?.code === "conflict" && !result.changes?.operation && result.changes?.conflictCount) {
        this.stashConflict = {
          name: entry.message ? `${entry.selector} (${entry.message})` : entry.selector,
          head: result.changes.head,
          stages: new Map(result.changes.groups.conflicts.map((file) => [file.path, JSON.stringify(file.stages)])),
        };
      }
      // Any apply - a failed one included - may have touched the active
      // index or working tree, so Changes is refreshed whatever happened.
      this.refreshChanges(cx, { refresh: true, quiet: true, dirty: true });
      if (result?.code === "conflict") {
        // Conflicts go to Changes, with Git's own words, so they can be
        // resolved right away.
        this.setView("changes", cx);
        this.refreshStashes(cx, { quiet: true });
      } else if (!result?.ok) {
        this.refreshStashes(cx, { quiet: true });
      }
      cx.notify();
    });
  }

  openDropStashAsk(entry, cx) {
    if (this.worktreeLocked()) return;
    this.dropAsk = { root: this.repo?.root, gen: this.gen, oid: entry.oid, index: entry.index, selector: entry.selector, stack: this.stashes.list.map(e => e.oid), message: entry.message };
    this.handle.focus();
    cx.notify();
  }

  cancelDropStash(cx) {
    this.dropAsk = null;
    cx.notify();
  }

  confirmDropStash(cx) {
    if (this.worktreeLocked()) return;
    const ask = this.dropAsk;
    this.dropAsk = null;
    if (!ask) return;
    const repo = this.repo;
    if (!repo || !this.validated) return;
    if (this.gen !== ask.gen || !samePath(repo.root, ask.root)) {
      this.lastMessage = "The worktree changed since the stash was reviewed.";
      cx.notify();
      return;
    }
    if (this.syncSpace(cx)) { cx.notify(); return; }
    this.stashActionBusy = "drop";
    const gen = this.gen, root = repo.root;
    const task = this.queueStashWrite(root, () => dropStash(repo, ask, () => this.canWriteWorktree(gen, root)));
    cx.notify();
    cx.spawn(async (cx) => {
      let result;
      try { result = await task; }
      catch (e) { result = { ok: false, message: String(e?.message ?? e) }; }
      this.finishStashWrite();
      if (this.current(gen, root)) this.stashActionBusy = null;
      if (this.closed || !this.current(gen, root)) return;
      this.lastMessage = result?.message ?? (result?.ok ? "Dropped the stash." : "The drop failed.");
      // A rejected stale selection refreshes the list so the reviewed
      // position is the live one again; a successful drop already carries
      // the fresh stack.
      if (Array.isArray(result?.list)) this.applyStashList(cx, result.list);
      else this.refreshStashes(cx, { quiet: true });
      cx.notify();
    });
  }

  // Stash Apply and Drop join the worktree's write queue and raise
  // `writing`, like every other write, so a commit or stage clicked meanwhile
  // waits for them instead of being refused as stale.
  queueStashWrite(root, write) {
    this.pendingWrites++;
    this.writing = true;
    const prior = this.writeQueues.get(root) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(write);
    this.writeQueues.set(root, task.catch(() => {}));
    return task;
  }

  finishStashWrite() {
    this.pendingWrites = Math.max(0, this.pendingWrites - 1);
    this.writing = this.pendingWrites > 0;
  }

  applyStashList(cx, list) {
    const prev = this.stashes;
    const selected = prev.selected && list.some((e) => e.oid === prev.selected) ? prev.selected : null;
    this.showStashes(cx, list, selected);
  }

  // ---- file history -----------------------------------------------------

  // The History... command: a dedicated view of one file's commits, reusing
  // the commit details and diff reads. The path is passed literally to a
  // single-file log that follows renames, and a rename Git has yet to
  // commit is looked up by its original path. Closing the view returns to
  // Changes with its selection and diff intact - they were never touched.
  openFileHistory(entry, cx) {
    const repo = this.repo;
    if (!repo || !entry || typeof entry.path !== "string" || !entry.path) return;
    const path = entry.rename && entry.origPath ? entry.origPath : entry.path;
    const request = this.fileHistory = freshFileHistory(path, entry.path);
    this.view = "changes";
    this.pane = "list";
    this.fileHistory.loading = true;
    this.handle.focus();
    cx.notify();
    const gen = this.gen, root = repo.root;
    cx.spawn(async (cx) => {
      try {
        const history = await fileHistory(repo, path);
        if (!this.current(gen, root) || this.fileHistory !== request) return;
        this.fileHistory = { ...this.fileHistory, commits: history.commits, loading: false, error: null };
        if (history.commits.length) this.selectFileHistoryCommit(cx, history.commits[0].hash);
        else cx.notify();
      } catch (e) {
        if (this.current(gen, root) && this.fileHistory === request) {
          this.fileHistory = { ...this.fileHistory, loading: false, error: String(e?.message ?? e) };
          cx.notify();
        }
      }
    });
  }

  selectFileHistoryCommit(cx, hash) {
    const repo = this.repo;
    const fh = this.fileHistory;
    if (!repo || !fh || !hash) return;
    if (fh.selected !== hash) {
      this.fileHistory = { ...fh, selected: hash, details: null, detailsKey: null, diff: null, diffKey: null };
    }
    this.loadFileHistoryDetails(cx, hash);
    cx.notify();
  }

  loadFileHistoryDetails(cx, hash) {
    const repo = this.repo;
    const fh = this.fileHistory;
    if (!repo || !fh || !hash) return;
    const key = hash;
    if (fh.detailsKey === key && fh.details) return;
    this.fileHistory = { ...fh, detailsLoading: true, detailsError: null };
    const gen = this.gen, root = repo.root;
    cx.spawn(async (cx) => {
      try {
        const details = await commitDetails(repo, hash, null);
        if (!this.current(gen, root) || this.fileHistory?.selected !== hash || this.fileHistory?.path !== fh.path) return;
        this.fileHistory = { ...this.fileHistory, details, detailsKey: key, detailsLoading: false };
        cx.notify();
        this.openFileHistoryDiff(cx, hash);
      } catch (e) {
        if (this.current(gen, root) && this.fileHistory?.selected === hash && this.fileHistory?.path === fh.path) {
          this.fileHistory = { ...this.fileHistory, detailsLoading: false, detailsError: String(e?.message ?? e) };
          cx.notify();
        }
      }
    });
  }

  openFileHistoryDiff(cx, hash) {
    const repo = this.repo;
    const fh = this.fileHistory;
    if (!repo || !fh || !hash || !fh.details) return;
    const commit = fh.commits.find(c => c.hash === hash);
    const file = { path: commit?.path ?? fh.path, oldPath: commit?.oldPath ?? null };
    const key = `${hash}|${fh.path}`;
    if (fh.diffKey === key && fh.diff) return;
    this.fileHistory = { ...fh, diff: { path: fh.path, rows: [], loading: true }, diffKey: key, diffLoading: true };
    const gen = this.gen, root = repo.root;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const diff = await commitDiff(repo, hash, null, file);
        if (!this.current(gen, root) || this.fileHistory?.diffKey !== key) return;
        this.fileHistory = {
          ...this.fileHistory,
          diff: { ...diff, width: diffWidth(diff.rows ?? []) },
          diffLoading: false,
        };
        this.attachImage("fileHistory", this.fileHistory.diff, snapshotImageSides(diff.parent ?? null, hash, diff), cx);
        cx.notify();
      } catch (e) {
        if (this.current(gen, root) && this.fileHistory?.diffKey === key) {
          this.fileHistory = { ...this.fileHistory,
            diff: { path: fh.path, rows: [], note: String(e?.message ?? e), loading: false }, diffLoading: false };
          cx.notify();
        }
      }
    });
  }

  closeFileHistory(cx) {
    this.fileHistory = null;
    this.pane = "list";
    this.handle.focus();
    cx.notify();
  }

  moveFileHistory(delta, cx) {
    const fh = this.fileHistory;
    if (!fh || !fh.commits.length) return;
    let index = fh.commits.findIndex((commit) => commit.hash === fh.selected);
    if (index < 0) index = delta > 0 ? -1 : 0;
    index = Math.max(0, Math.min(fh.commits.length - 1, index + delta));
    const hash = fh.commits[index].hash;
    this.selectFileHistoryCommit(cx, hash);
    try { this.fileHistoryScroll.scroll_to_item(index, "center"); } catch {}
  }

  remoteDisabled(action) {
    const repo = this.repo;
    if (!repo || this.closed || !this.validated || this.remoteBusy || this.remoteAsk || this.writing) return true;
    if (action === "fetch") return false;
    if (this.worktreeLocked()) return true;
    if (!repo.branch || !repo.head) return true;
    return action === "pull" && (repo.bare || Boolean(this.changes.operation || this.changes.conflictCount));
  }

  // The short name ("origin/main") of the remote branch the current branch
  // tracks, from the last status read, or null.
  currentUpstream() {
    const branch = this.repo?.branch;
    if (!branch) return null;
    const tracking = this.remoteTracking?.branch === branch ? this.remoteTracking?.upstream : null;
    if (tracking?.short && tracking.remote && tracking.remote !== ".") return tracking.short;
    return this.changes.branch === branch ? this.changes.upstream ?? null : null;
  }

  publishShown() {
    const branch = this.repo?.branch;
    const { upstream } = this.changes.branch === branch ? this.changes : {};
    const tracking = this.remoteTracking?.branch === branch ? this.remoteTracking?.upstream : null;
    if (tracking && (!upstream || upstream === tracking.short)) {
      return !tracking.remote || tracking.remote === "." || tracking.ref !== `refs/heads/${branch}`;
    }
    return !upstream || upstream.indexOf("/") < 0 || upstream.slice(upstream.indexOf("/") + 1) !== branch;
  }

  // Commits Pull would bring in or Push would send, from the last status read.
  // Push counts only when it sends to the same-named upstream (not Publish) and
  // the last ref read found Git pushing there (no pushRemote, pushDefault or
  // push refspec elsewhere), so `ahead` is exactly what it would send.
  // Force push has no count.
  remoteCount(action) {
    const branch = this.repo?.branch;
    const changes = this.changes;
    if (!branch || changes.branch !== branch || !changes.upstreamKnown) return 0;
    if (action === "pull") return changes.behind || 0;
    if (action !== "push" || this.publishShown()) return 0;
    const tracking = this.remoteTracking?.branch === branch ? this.remoteTracking.upstream : null;
    return tracking?.pushes && tracking.short === changes.upstream ? changes.ahead || 0 : 0;
  }

  rejectedRemote() {
    const rejected = this.remoteRejected;
    return rejected && this.current(rejected.gen, rejected.repo.root)
      && rejected.repo.head === this.repo.head && rejected.repo.branch === this.repo.branch ? rejected : null;
  }

  forceShown() {
    const branch = this.repo?.branch;
    const tracking = this.remoteTracking?.branch === branch ? this.remoteTracking?.upstream : null;
    const remote = tracking ? tracking.remote && tracking.remote !== "." : this.changes.upstream?.includes("/");
    return Boolean(this.rejectedRemote() || (remote && this.changes.branch === branch
      && this.changes.ahead > 0 && this.changes.behind > 0));
  }

  tickRemote(cx) {
    const busy = this.remoteBusy;
    if (!busy || this.hidden() || !this.current(busy.gen, busy.repo.root)) return;
    if (!tabShowing()) return;
    const now = Date.now();
    if (now - busy.lastTick < 1000) return;
    busy.lastTick = now;
    cx.notify();
  }

  chooseRemote(cx, ask, action, plan) {
    if (this.remoteAsk !== ask) return;
    this.remoteAsk = null;
    this.handle.focus();
    if (action && this.current(ask.gen, ask.repo.root)) {
      if (plan.strategy && !this.writing) pullPreference(ask.repo, plan.strategy);
      this.performRemote(cx, action, plan, ask.repo);
    }
    cx.notify();
  }

  performRemote(cx, action, plan = {}, reviewed = this.repo) {
    if (this.remoteDisabled(action) || this.syncSpace(cx)) return;
    const repo = reviewed, gen = this.gen;
    const label = action === "review-force" ? "Reviewing force push"
      : action === "force-push" ? "Force pushing"
      : action === "publish" || (action === "push" && this.publishShown()) ? "Publishing"
      : action === "fetch" ? "Fetching" : action === "pull" ? "Pulling" : "Pushing";
    const started = Date.now();
    const busy = { action, label, repo, gen, started, lastTick: started };
    const current = () => this.current(gen, repo.root);
    this.remoteOpen = false;
    this.worktreesOpen = false;
    this.remoteBusy = busy;
    this.lastMessage = null;
    cx.notify();

    cx.spawn(async (cx) => {
      const result = await writeRemote(repo, action, plan,
        action === "fetch" ? current : () => this.canWriteWorktree(gen, repo.root));
      if (this.remoteBusy === busy) this.remoteBusy = null;
      if (this.closed) return;
      if (current()) {
        if (result.code.startsWith("choose-") || result.code.startsWith("confirm-")) {
          this.remoteAsk = { ...result, repo, gen };
          this.handle.focus();
        } else {
          if (result.code === "rejected") this.remoteRejected = { ...result, repo, gen };
          else if (result.ok && !["pull", "fetch"].includes(action)) this.remoteRejected = null;
          this.lastMessage = result.message;
          if (result.code === "conflict" && result.changes) {
            this.setView("changes", cx);
            this.applyConflictResult(result.changes, cx);
          } else if (!result.ok && result.code !== "cancelled") {
            notify({ title: result.code === "unknown" ? "Gitstave \u00B7 Remote result unknown" : "Gitstave \u00B7 Remote action",
              body: result.message, level: result.code === "unknown" ? "warning" : "error" });
          }
        }
      }
      // A fetch or push can move refs shared with a sibling checkout.
      if (action !== "review-force" && this.validated && this.repo &&
        (samePath(this.repo.root, repo.root) || (repo.commonDir && samePath(this.repo.commonDir, repo.commonDir)))) {
        this.refreshAll(cx);
      }
      cx.notify();
    });
  }

  // ---- worktrees -------------------------------------------------------

  loadWorktrees(cx, list, watch = false) {
    const repo = this.repo;
    if (!repo) return;
    const gen = this.gen, root = repo.root;
    if (list) {
      // A snapshot started after any in-flight list read it supersedes.
      if (this.worktreesBusy) {
        this.worktreesSeq++;
        this.worktreesBusy = this.worktreesAgain = this.worktreesAgainNow = false;
      }
      const next = list.map((wt) => ({ ...wt, current: sameWorktreePath(wt.path, root) }));
      if (JSON.stringify(next) === JSON.stringify(this.worktrees)) return false;
      this.worktrees = next;
      putWorktrees(root, next);
      return true;
    }
    if (this.worktreesBusy) { this.worktreesAgain = true; this.worktreesAgainNow = this.worktreesAgainNow || !watch; return; }
    const cached = cachedWorktrees(root);
    if (cached && !this.worktrees.length) this.worktrees = cached.list;
    this.worktreesBusy = true; this.worktreesStart = Date.now();
    this.worktreesPace.lastStart = this.worktreesStart;
    const seq = ++this.worktreesSeq;
    cx.spawn(async (cx) => {
      try {
        const list = await listWorktrees(root);
        if (this.worktreesSeq !== seq || !this.current(gen, root)) return;
        this.worktrees = list;
        putWorktrees(root, list);
        cx.notify();
      } catch (e) {
        if (this.worktreesSeq === seq && this.current(gen, root)) this.lastMessage = String(e?.message ?? e);
      } finally {
        if (this.worktreesSeq === seq && this.current(gen, root)) {
          this.worktreesBusy = false;
          this.worktreesPace.duration = Date.now() - this.worktreesStart;
          if (this.worktreesAgain) {
            const now = this.worktreesAgainNow;
            this.worktreesAgain = false; this.worktreesAgainNow = false;
            if (now) this.loadWorktrees(cx);
            else this.queueWorktrees(cx);
          }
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
    this.resetViewLocalState();
    this.holdHistory();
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
    this.pane = "list";
    if (common) this.replaceHistory({ root: path, commonDir: common, gitDir: hint.gitDir }, hint);
    const cachedC = cachedChanges(path);
    if (cachedC) this.applyChangesCache(cachedC, path);
    const cachedW = cachedWorktrees(path);
    if (cachedW) this.worktrees = cachedW.list ?? this.worktrees;
    this.repoError = null; this.folderProblem = null; this.switchingTo = null; this.resolving = true;
    this.commitError = null;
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
        this.heldHistory = null;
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
    if (!["history", "branches", "remotes", "changes", "stashes", "reflog"].includes(view)) return;
    if (isHistorySection(view)) this.historySection = view;
    if (this.view === view && !this.fileHistory) { cx.notify(); return; }
    this.lastChangeClick = null;
    this.diffSelect = null; this.diffDrag = null; this.diffHover = null;
    this.historyDrag = false; this.rowMenu = null;
    this.commitMenu = null; this.recentCommitAsk = null;
    this.commitShift = this.commitPointer = false;
    this.view = view; this.pane = "list"; this.worktreesOpen = false; this.remoteOpen = false;
    this.fileHistory = null;
    cx.notify();
    if (!this.repo) return;
    // Entering reads the tab at once: the stack (the watcher keeps it fresh
    // only while shown), the refs, or Changes with its open diff.
    this.enterTab(cx);
  }

  refreshAll(cx) {
    if (!this.repo) return;
    if (!this.validated) { this.lastMessage = "Validating the worktree\u2026"; cx.notify(); return; }
    const gen = this.gen;
    if (this.stashes.loaded || this.view === "stashes") this.refreshStashes(cx, { quiet: true });
    this.refSections.refresh(cx);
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
    if (this.menuMode) return renderMenu(this, t);
    if (this.mergeMode) return renderMergeTool(this, t, mono);
    if (this.checkingMode) {
      return v_flex().id("gitstave").size_full().bg(t.surface).text_color(t.foreground)
        .child(emptyState("Gitstave", "Checking the view.", t, { glyph: "graph" }));
    }
    if ((this.commitShift || this.commitPointer) && this.commitInputBlocked()) this.commitShift = this.commitPointer = false;
    return v_flex().id("gitstave").size_full().min_h(0).relative().overflow_hidden().bg(t.surface)
      .text_color(t.foreground).text_size(11.5).track_focus(this.handle)
      .on_key_down((e, cx) => this.keyDown(e, cx))
      .on_modifiers_changed((e, cx) => this.commitModifiers(e, cx))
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
      .when(Boolean(this.commitMenu), (e) => e.child(renderCommitMenu(this, t)))
      .when(this.branches.open, (e) => e.child(branchBackdrop(this.branches)).child(renderBranches(this.branches, t)))
      // The confirmations paint last of all: children paint in order, and a
      // dialog added before the body is painted over by it - present in the
      // tree, freezing the pane's handlers, and invisible.
      .when(Boolean(this.discardAsk), (e) => e.child(this.discardDialog(t)))
      .when(Boolean(this.rowAsk), (e) => e.child(this.rowAskDialog(t)))
      .when(Boolean(this.discardRowsAsk), (e) => e.child(this.discardRowsDialog(t)))
      .when(Boolean(this.stashAsk), (e) => e.child(this.stashAskDialog(t)))
      .when(Boolean(this.dropAsk), (e) => e.child(this.dropAskDialog(t)))
      .when(Boolean(this.restoreAsk), (e) => e.child(this.restoreAskDialog(t)))
      .when(Boolean(this.worktreeAsk), (e) => e.child(this.worktreeAskDialog(t)))
      .when(Boolean(this.recentCommitAsk), (e) => e.child(renderRecentAsk(this, t)))
      .when(Boolean(this.remoteAsk), (e) => e.child(remoteDialog(this, t)))
      .when(Boolean(this.operationAsk), (e) => e.child(operationDialog(this, t)))
      .when(Boolean(this.branches.ask), (e) => e.child(renderBranchAsk(this.branches, t)))
      .when(Boolean(this.reflog.ask), (e) => e.child(undoDialog(this, t)))
      .when(Boolean(this.conflict.ask), (e) => e.child(conflictConfirmation(this, t)))
      .when(Boolean(this.conflict.prompt) && !this.agentJob.locked(), (e) => e.child(conflictPrompt(this, t)))
      .when(Boolean(this.agentJob.ask), (e) => e.child(agentConfirmation(this.agentJob, t, { height: this.height, width: this.width })));
  }

  // The confirmation a row-level Discard opens: the affected paths and
  // counts, with an untracked deletion named as the deletion it is. The
  // working-copy digests it captured travel with the write, which refuses
  // as stale if any of them moved since.
  discardRowsDialog(t) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const ask = this.discardRowsAsk;
    if (!ask) return null;
    if (ask.loading) {
      return v_flex().id("gc-discard-rows-ask").absolute().inset_0().items_center().justify_center()
        .bg(`${t.background}e6`)
        .child(div().p(12).text_size(11).text_color(t.muted).child("Reading the working copies\u2026"));
    }
    const tracked = ask.tracked ?? [];
    const untracked = ask.untracked ?? [];
    const total = tracked.length + untracked.length;
    const list = (paths, color) => h_flex().flex_none().max_w(300).flex_wrap().gap(4)
      .children(paths.slice(0, 8).map((path) => div().text_size(10).font_family(mono).text_color(color)
        .px(4).h(16).rounded(4).bg(t.raised).child(path)))
      .when(paths.length > 8, (e) => e.child(div().text_size(10).text_color(t.dim).child(`+${paths.length - 8} more`)));
    return v_flex().id("gc-discard-rows-ask").absolute().inset_0().items_center().justify_center()
      .bg(`${t.background}e6`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(dialogCard("gc-discard-rows-card", t, { w: 360, cap: 360, height: this.height, width: this.width }, (card) => card
        .child(div().text_size(13).font_semibold().text_color(t.ansi1)
          .child(`Discard ${total} file${total === 1 ? "" : "s"}?`))
        .when(tracked.length, (e) => e.child(v_flex().gap(4)
          .child(div().text_size(11).text_color(t.foreground).child(`Restored from the index (${tracked.length}):`))
          .child(list(tracked, t.foreground))
          .child(div().text_size(10.5).text_color(t.muted).child("Only the unstaged changes revert; the staged side and every other file stay as they are. This cannot be undone."))))
        .when(untracked.length, (e) => e.child(v_flex().gap(4)
          .child(div().text_size(11).text_color(t.ansi1).child(`Deleted for good (${untracked.length}):`))
          .child(list(untracked, t.ansi1))
          .child(div().text_size(10.5).text_color(t.muted).child("These untracked files have no committed copy anywhere. Deleting them cannot be undone."))))
        .child(h_flex().gap(7).items_center()
          .child(div().flex_1())
          .child(actionButton("gc-discard-rows-cancel", "Cancel", (cx) => this.cancelDiscardRows(cx), t, { compact: true }))
          .child(actionButton("gc-discard-rows-ok", "Discard", (cx) => this.confirmDiscardRows(cx), t, { primary: true, compact: true })))));
  }

  // The Stash form: the selected paths, the note that both Git sides of each
  // are included - with the selected untracked files saved too - and the
  // optional message.
  stashAskDialog(t) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const ask = this.stashAsk;
    if (!ask) return null;
    const paths = ask.paths ?? [];
    const untracked = ask.untracked ?? [];
    return v_flex().id("gc-stash-ask").absolute().inset_0().items_center().justify_center()
      .bg(`${t.background}e6`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(dialogCard("gc-stash-card", t, { w: 380, cap: 380, height: this.height, width: this.width }, (card) => card
        .child(div().text_size(13).font_semibold().child(`Stash ${paths.length} path${paths.length === 1 ? "" : "s"}?`))
        .child(h_flex().flex_none().max_w(340).flex_wrap().gap(4)
          .children(paths.slice(0, 8).map((path) => div().text_size(10).font_family(mono).text_color(t.foreground)
            .px(4).h(16).rounded(4).bg(t.raised).child(path)))
          .when(paths.length > 8, (e) => e.child(div().text_size(10).text_color(t.dim).child(`+${paths.length - 8} more`))))
        .child(div().text_size(10.5).text_color(t.muted)
          .child("Both the staged and the unstaged changes of each selected path are saved together; the paths go back to HEAD on disk."
            + (untracked.length ? " The selected untracked files are saved too." : "")
            + " Unrelated changes stay out of the stash and stay on disk."))
        .child(Input.new(this.stashMessage).id("gc-stash-message").h(26).w_full().text_size(11.5).text_color(t.foreground)
          .bg(t.input).border_1().border_color(t.border).rounded(5).px(7))
        .child(h_flex().gap(7).items_center()
          .child(div().flex_1())
          .child(actionButton("gc-stask-cancel", "Cancel", (cx) => this.cancelStashAsk(cx), t, { compact: true }))
          .child(actionButton("gc-stask-ok", "Stash", (cx) => this.confirmStashAsk(cx), t, { primary: true, compact: true })))));
  }

  // The Drop confirmation: it names the reviewed entry and its position, and
  // the write re-reads the stack and validates both before dropping.
  dropAskDialog(t) {
    const ask = this.dropAsk;
    if (!ask) return null;
    return v_flex().id("gc-drop-ask").absolute().inset_0().items_center().justify_center()
      .bg(`${t.background}e6`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(dialogCard("gc-drop-card", t, { w: 360, height: this.height, width: this.width }, (card) => card
        .child(div().text_size(13).font_semibold().text_color(t.ansi1).child(`Drop ${ask.message ? `\u201C${ask.message}\u201D` : "the stash"}?`))
        .child(div().text_size(11).text_color(t.muted)
          .child(`${ask.selector ?? `stash@{${ask.index}}`} is removed from the stack. Undo in the footer restores it during this session, until another action takes its place.`))
        .child(h_flex().gap(7).items_center()
          .child(div().flex_1())
          .child(actionButton("gc-drop-cancel", "Cancel", (cx) => this.cancelDropStash(cx), t, { compact: true }))
          .child(actionButton("gc-drop-ok", "Drop", (cx) => this.confirmDropStash(cx), t, { primary: true, compact: true })))));
  }

  // The restore dialog: one file, from the commit on screen, into the
  // working tree. A path with local changes says so - the restore overwrites
  // them, which is exactly what the confirm button then owns.
  restoreAskDialog(t) {
    const ask = this.restoreAsk;
    if (!ask) return null;
    return v_flex().id("gc-restore-ask").absolute().inset_0().items_center().justify_center()
      .bg(`${t.background}e6`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(dialogCard("gc-restore-card", t, { w: 400, cap: 360, height: this.height, width: this.width }, (card) => card
        .child(div().id("gc-restore-title").text_size(13).font_semibold()
          .text_color(ask.dirty ? t.ansi1 : t.foreground)
          .child(`Restore ${ask.path} from ${ask.short}?`))
        .child(div().text_size(11).text_color(t.muted)
          .child(ask.dirty
            ? `${ask.path} has local changes. Restoring overwrites the file's working copy with the commit's version; the index and every other file stay as they are.`
            : `The file's working copy goes back to the commit's version. The index and every other file stay as they are.`))
        .child(div().text_size(9.5).text_color(t.dim)
          .child(ask.status === "D" ? "The file was deleted in this commit, so there is nothing to restore from it."
            : "Runs git restore --worktree --source=<commit> on this one path."))
        .when(Boolean(ask.error), (e) => e.child(div().id("gc-restore-error").text_size(10.5).text_color(t.ansi1).child(ask.error)))
        .child(h_flex().gap(7).items_center()
          .when(ask.busy, (e) => e.child(div().text_size(10).text_color(t.dim).child("running\u2026")))
          .child(div().flex_1())
          .child(actionButton("gc-restore-cancel", "Cancel", (cx) => this.cancelRestoreAsk(cx), t, { compact: true }))
          .child(actionButton("gc-restore-ok", ask.dirty ? "Restore anyway" : "Restore",
            (cx) => this.confirmRestoreAsk(cx), t, { primary: true, compact: true, disabled: ask.status === "D" || ask.busy || !ask.state })))));
  }

  // The worktree dialog: a folder path, prefilled beside the checkout, for a
  // detached worktree at the commit.
  worktreeAskDialog(t) {
    const ask = this.worktreeAsk;
    if (!ask) return null;
    return v_flex().id("gc-worktree-ask").absolute().inset_0().items_center().justify_center()
      .bg(`${t.background}e6`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(dialogCard("gc-worktree-card", t, { w: 460, height: this.height, width: this.width }, (card) => card
        .child(div().id("gc-worktree-title").text_size(13).font_semibold().text_color(t.foreground)
          .child(`Create a worktree at ${ask.short}`))
        .child(div().text_size(11).text_color(t.muted).child(`${ask.subject} - checks the commit out detached in its own folder.`))
        .child(h_flex().h(28).w_full().items_center()
          .child(Input.new(this.worktreeInput).id("gc-worktree-input").flex_1().h(28).text_size(11.5)
            .text_color(t.foreground).bg(t.input).border_1().border_color(t.border).rounded(5).px(7)))
        .child(div().text_size(9.5).text_color(t.dim)
          .child("Runs git worktree add --detach <folder> <commit>. Git reports a folder that already holds one."))
        .when(Boolean(ask.error), (e) => e.child(div().id("gc-worktree-error").text_size(10.5).text_color(t.ansi1).child(ask.error)))
        .child(h_flex().gap(7).items_center()
          .when(ask.busy, (e) => e.child(div().text_size(10).text_color(t.dim).child("running\u2026")))
          .child(div().flex_1())
          .child(actionButton("gc-worktree-cancel", "Cancel", (cx) => this.cancelWorktreeAsk(cx), t, { compact: true }))
          .child(actionButton("gc-worktree-ok", "Create worktree", (cx) => this.confirmWorktreeAsk(cx), t, { primary: true, compact: true })))));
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
        if (this.worktreesOpen) this.loadWorktrees(cx);
        cx.notify();
      })
      .child(svg(icon("folder")).size(12).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().text_size(11.5).font_semibold().child(label))
      .child(div().text_size(9).text_color(t.dim).child("\u25BE"));
  }

  header(t, cx) {
    const repo = this.repo;
    const target = this.switchingTo;
    const label = target ? baseName(target) : repo ? (repo.name ?? baseName(repo.root)) : "Gitstave";
    const branch = target ? "opening\u2026" : repo ? (repo.branch || (repo.head ? `detached ${shortSha(repo.head)}` : "unborn")) : null;
    const changesTab = () => tab("gc-tab-changes", "Changes", this.view === "changes",
      (cx) => this.setView("changes", cx), t, this.changes.fileCount, agentIndicator(this.agentJob, t));
    const selector = this.worktreeSelector(t, cx, label);
    const tracked = !target && repo?.branch && this.changes.branch === repo.branch && this.changes.upstream;
    const badge = branch
      ? branchBadge(branch, t, {
        color: laneColor(t, this.history.rows[this.historyIndex(repo?.head)]?.lane),
        detached: Boolean(repo?.head && !repo?.branch),
        ahead: tracked ? this.changes.ahead : 0, behind: tracked ? this.changes.behind : 0,
        maxWidth: this.narrow ? 108 : 200,
      }).when(!target && this.readable(), (e) => e.id("gc-branches").cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.branches.toggle(cx)))
      : null;
    const close = this.overlay
      ? div().id("gc-close").h(24).px(7).rounded(5).text_size(14).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => closeOverlay(this.overlay)).child("\u00D7")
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
          .child(tab("gc-tab-history", "History", isHistorySection(this.view), (cx) => this.setView(this.historySection, cx), t))
          .child(changesTab())
          .child(div().flex_1().min_w(0))
          .child(actionButton("gc-remote-menu", "Remote \u25BE", (cx) => {
            this.remoteOpen = !this.remoteOpen;
            this.worktreesOpen = false;
            cx.notify();
          }, t, { active: this.remoteOpen, compact: true, count: this.remoteCount("pull") })))
        .when(this.remoteOpen, (e) => e.child(h_flex().h(32).px(4).gap(4).items_center()
          .border_t(1).border_color(t.border).bg(t.raised)
          .child(div().flex_1().min_w(0)).child(this.remoteButtons(t))));
    }
    return h_flex().h(42).flex_none().px(9).gap(6).items_center().border_b(1).border_color(t.border)
      .child(svg(icon("graph")).size(15).flex_none().text_color(t.accent))
      .child(selector)
      .when(Boolean(badge), (e) => e.child(badge))
      .child(div().w(6).flex_none())
      .child(tab("gc-tab-history", "History", isHistorySection(this.view), (cx) => this.setView(this.historySection, cx), t))
      .child(changesTab())
      .child(div().flex_1().min_w(0))
      .child(this.remoteButtons(t))
      .when(Boolean(close), (e) => e.child(close));
  }

  remoteButtons(t) {
    return h_flex().gap(4).flex_none().items_center()
      .children(Object.entries(REMOTE_ACTIONS).map(([action, { label, glyph }]) =>
        actionButton(`gc-${action}`, action === "push" && this.publishShown() ? "Publish" : label,
          (cx) => this.performRemote(cx, action), t, {
            glyph, compact: this.narrow, disabled: this.remoteDisabled(action), active: this.remoteBusy?.action === action,
            count: this.remoteCount(action),
          })))
      .when(this.forceShown(), (e) => e.child(actionButton("gc-force-push", "Force push\u2026", (cx) => {
        const rejected = this.rejectedRemote();
        this.performRemote(cx, "review-force", rejected ? {
          target: rejected.target, upstream: rejected.upstream, publish: rejected.publish, remote: rejected.remote,
        } : { upstream: true });
      }, t, { compact: this.narrow, disabled: this.remoteDisabled("review-force") })));
  }

  worktreeMenu(t, cx) {
    const worktrees = this.worktrees;
    const row = (wt, i) => {
      const current = this.repo && samePath(wt.path, this.repo.root);
      return h_flex().id(`gc-wt-${i}`).h(34).flex_none().px(9).gap(7).items_center().cursor_pointer()
        .when(current, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .child(svg(icon(current ? "check" : "folder")).size(12).flex_none().text_color(current ? t.accent : t.muted))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(5).items_center().child(div().min_w(0).truncate().text_size(11).text_color(current ? t.accent : t.foreground).child(wt.name ?? baseName(wt.path)))
            .when(Boolean(wt.locked !== null && wt.locked !== false), (e) => e.child(div().text_size(9).text_color(t.blocked).child("locked")))
            .when(Boolean(wt.prunable !== null && wt.prunable !== false), (e) => e.child(div().text_size(9).text_color(t.ansi1).child("missing"))))
          .child(div().truncate().text_size(9.5).text_color(t.dim).child(wt.path)))
        .child(div().max_w(120).truncate().text_size(9.5).text_color(t.muted).child(wt.branch || (wt.detached ? `detached ${wt.short ?? ""}` : wt.bare ? "bare" : "")));
    };
    return v_flex().flex_none().border_b(1).border_color(t.border).bg(t.raised).py(3)
      .child(h_flex().h(26).px(9).gap(6).items_center().text_size(10)
        .child(div().text_color(t.dim).child(`Worktrees \u00B7 ${this.worktrees.length}`))
        .child(div().flex_1())
        .child(div().text_size(9.5).text_color(t.dim).child(this.worktreesBusy ? "reading\u2026" : "")))
      .when(this.worktrees.length === 0, (e) => e.child(div().px(10).py(8).text_size(10.5).text_color(t.dim).child("No worktrees found.")))
      .when(worktrees.length > 0, (e) => e.child(v_virtual_list("gc-worktree-list", worktrees.length, 34, (i) => String(i),
        ({ start, end }) => worktrees.slice(start, end).map((wt, i) => row(wt, start + i)))
        .on_item_click((key, cx) => { if (worktrees[Number(key)]) this.selectWorktree(worktrees[Number(key)].path, cx); })
        .h(Math.min(198, worktrees.length * 34)).flex_none().w_full()))
      .child(h_flex().id("gc-open-folder").h(30).px(9).gap(6).items_center().cursor_pointer().border_t(1).border_color(t.border)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.chooseFolder(cx))
        .child(svg(icon("folder")).size(11).flex_none().text_color(t.muted))
        .child(div().text_size(10.5).text_color(t.muted).child("Open another folder\u2026")));
  }

  body(t, mono, cx) {
    if (this.view === "history" && this.heldHistory && !this.search.active) return withSubheader(this, t, renderHistory(heldView(this), t, mono, cx));
    if (this.switchingTo || (this.resolving && !this.repo)) {
      const opening = emptyState(this.switchingTo ? `Opening ${baseName(this.switchingTo)}\u2026` : "Finding repository\u2026", "The cached view appears as soon as the worktree is resolved.", t, { glyph: "folder" });
      // A switch keeps the History subheader drawn, as the held graph does.
      return this.switchingTo && isHistorySection(this.view) ? withSubheader(this, t, opening) : opening;
    }
    if (!this.repo) {
      const problem = this.folderProblem;
      const title = problem?.path ? "No Git repository" : "No folder";
      const body = problem?.message ?? "Focus a terminal in a repository, or choose a folder to browse.";
      return v_flex().flex_1().min_h(0).items_center().justify_center().gap(10)
        .child(emptyState(title, body, t, { glyph: "folder", error: Boolean(problem?.path) }))
        .child(actionButton("gc-pick-folder", "Choose folder\u2026", (cx) => this.chooseFolder(cx), t, { primary: true, glyph: "folder" }))
        .child(div().h(30));
    }
    if (this.view === "reflog") return withSubheader(this, t, renderReflog(this, t, mono));
    if (this.view === "stashes") return withSubheader(this, t, renderStashes(this, t, mono, cx));
    if (this.view === "history") return withSubheader(this, t, renderHistory(this, t, mono, cx));
    if (this.view === "branches" || this.view === "remotes") return withSubheader(this, t, renderRefSection(this, t, this.view, mono));
    if (this.agentJob.locked()) return agentCard(this.agentJob, t);
    if (this.conflict.locked()) return conflictView(this, t, mono);
    if (this.fileHistory) return renderFileHistory(this, t, mono, cx);
    const result = agentResult(this, t);
    const changes = renderChanges(this, t, mono, cx);
    return result ? v_flex().flex_1().min_h(0).child(result).child(changes) : changes;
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
    return h_flex().h(FOOTER_HEIGHT).flex_none().px(9).gap(8).items_center().border_t(1).border_color(t.border).text_size(9.5).text_color(t.dim)
      .when(Boolean(repo?.branch), (e) => e.child(div().truncate().text_color(t.muted).child(repo.branch)))
      .when(Boolean(repo && !repo.branch && repo.head), (e) => e.child(div().truncate().text_color(t.muted).child(`detached ${shortSha(repo.head)}`)))
      .when(Boolean(repo && !repo.head), (e) => e.child(div().text_color(t.muted).child("unborn")))
      .when(staged > 0, (e) => e.child(div().text_color(t.ansi2).child(`${staged} staged`)))
      .when(!this.validated, (e) => e.child(div().text_color(t.blocked).child(this.metrics.firstCached !== null ? "cached \u00B7 validating" : "validating")))
      .when(this.writing, (e) => e.child(div().text_color(t.accent).child("writing\u2026")))
      .when(Boolean(this.remoteBusy && this.current(this.remoteBusy.gen, this.remoteBusy.repo.root)),
        (e) => e.child(remoteProgress(this.remoteBusy, t)))
      .when(Boolean(this.lastMessage), (e) => e.child(div().max_w(this.narrow ? 140 : 300).truncate().text_color(t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx.write_to_clipboard(String(this.lastMessage ?? ""));
          this.lastMessage = "Copied.";
          cx.notify();
        })
        .child(this.lastMessage)))
      .child(div().flex_1())
      .when(Boolean(undoRecord(repo)), (e) => e.child(undoButton(this, t)))
      .when(parts.length > 0 && !this.narrow, (e) => e.child(metricText(parts.join(" \u00B7 "), t)))
      .when(this.watch.healthy && !this.narrow, (e) => e.child(div().size(5).rounded(3).bg(t.ansi2)));
  }

  // ---- keyboard --------------------------------------------------------

  // Which text fields have the keyboard, one entry per field. GPUI reports a
  // focus move to each field's listeners in the order they subscribed, so
  // moving from the file search (or the description) to the subject delivers
  // the subject's `focus` before the old field's `blur`. A single flag then
  // read false while the subject had the keyboard, and typing `u` unstaged.
  fieldFocus(field, on) {
    this.focusedFields ??= new Set();
    if (on) this.focusedFields.add(field);
    else this.focusedFields.delete(field);
  }

  get inputFocused() { return Boolean(this.focusedFields?.size); }

  // Assigning true claims the keyboard for a field without its own entry;
  // false hands it back to the view, whatever field held it.
  set inputFocused(on) {
    this.focusedFields ??= new Set();
    if (on) this.focusedFields.add("other");
    else this.focusedFields.clear();
  }

  keyDown(e, cx) {
    this.lastChangeClick = null;
    const key = e.key;
    const ks = e.keystroke;
    if (this.agentJob.ask) {
      if (key === "escape") { this.agentJob.ask = null; cx.notify(); }
      cx.stop_propagation();
      return;
    }
    if (this.conflict.prompt || this.conflict.ask) {
      if (key === "escape") {
        // An open agent list closes first, then Escape means Decide later.
        if (this.conflict.prompt?.agentMenu) { this.conflict.prompt.agentMenu = false; cx.notify(); }
        else if (this.conflict.prompt) this.conflict.choose("later", cx);
        else this.conflict.confirm(false, cx);
      }
      cx.stop_propagation();
      return;
    }
    if (this.reflog.ask) {
      if (key === "escape") this.reflog.cancel(cx);
      cx.stop_propagation();
      return;
    }
    if (this.remoteAsk) {
      if (key === "escape") this.chooseRemote(cx, this.remoteAsk);
      cx.stop_propagation();
      return;
    }
    if (this.branches.ask || this.branches.open) {
      if (key === "escape") {
        if (this.branches.ask) this.branches.cancel(cx);
        else this.branches.close(cx);
        cx.stop_propagation();
      } else if (this.branches.ask?.kind === "checkout") {
        // The checkout dialog: Up and Down walk the local-changes choices,
        // Enter confirms (the name field submits on its own).
        if (key === "up" || key === "down") this.branches.moveLocal(key === "down" ? 1 : -1, cx);
        else if (key === "enter" && !(this.branches.inputFocused && checkoutField(this.branches.ask))) this.branches.confirm(cx);
        else return;
        cx.stop_propagation();
      } else if (!this.branches.ask && key === "enter" && this.branches.enter(cx)) {
        cx.stop_propagation();
      }
      return;
    }
    if (this.operationAsk) {
      if (key === "escape") this.cancelOperation(cx);
      cx.stop_propagation();
      return;
    }
    if (this.recentCommitAsk || this.commitMenu) {
      if (key === "escape") {
        if (this.recentCommitAsk) this.finishRecentMessage(this.recentCommitAsk, false, cx);
        else this.dismissCommitMenu(cx);
        cx.stop_propagation();
      }
      return;
    }
    if (this.rowAsk) {
      if (key === "escape") { this.dismissCommitDialog(); this.handle.focus(); cx.stop_propagation(); cx.notify(); return; }
      // The rebase plan's keys: select, move, set the action, run.
      const ask = this.rowAsk;
      if (ask.kind === "rebase" && !ask.busy) {
        // Ctrl (Cmd on macOS) moves: Herdr binds Alt+Up and Alt+Down to the
        // agent list, so they never reach a mod.
        const move = e.modifiers?.control || e.modifiers?.platform;
        const plain = !move && !e.modifiers?.alt && !e.modifiers?.shift;
        const action = { p: "pick", s: "squash", f: "fixup", d: "drop" }[key];
        if (key === "up" || key === "down") {
          if (move) this.rebaseMove(key === "up" ? -1 : 1, cx);
          else this.rebaseSelect(ask.picked + (key === "up" ? -1 : 1), cx);
        } else if (action && plain) this.rebaseSet(action, cx);
        else if (key === "enter" && plain) this.commitAskExec(cx);
        else return;
        cx.stop_propagation();
      }
      return;
    }
    // A dialog owns the keyboard: no shortcut of the view behind it runs, and
    // the one with a field leaves the other keys to it.
    const dialog = this.worktreeAsk ? "cancelWorktreeAsk" : this.stashAsk ? "cancelStashAsk"
      : this.discardAsk ? "cancelDiscard" : this.restoreAsk ? "cancelRestoreAsk"
      : this.discardRowsAsk ? "cancelDiscardRows" : this.dropAsk ? "cancelDropStash" : null;
    if (dialog) {
      if (key === "escape") {
        this[dialog](cx);
        this.handle.focus();
      }
      if (key === "escape" || !(this.worktreeAsk || this.stashAsk)) cx.stop_propagation();
      return;
    }
    if (this.inputFocused) {
      // The search field's own keys: Escape clears the query first and only
      // then hands the keyboard back, and the arrows step through the
      // filtered list the field looks at, the way a filter field should.
      if (this.searchFocused) {
        if (key === "escape") {
          if (this.filesQuery) {
            this.searchField.set_value("");
            this.filesQuery = "";
            cx.notify();
          } else {
            this.searchField.blur();
            this.handle.focus();
          }
          cx.stop_propagation();
          return;
        }
        if (key === "down" || key === "up") {
          this.moveChanges(key === "down" ? 1 : -1, cx, { extend: e.modifiers.shift });
          cx.stop_propagation();
          return;
        }
      }
      // The History search field: Escape drops the results first, then hands
      // the keyboard back; the arrows walk the results.
      if (this.commitSearchFocused) {
        if (key === "escape") {
          if (this.search.text || this.search.active) {
            this.clearSearch(cx);
          } else {
            this.commitSearch.blur();
            this.handle.focus();
          }
          cx.stop_propagation();
          return;
        }
        if (key === "down" || key === "up") {
          if (this.search.active) this.moveSearch(key === "down" ? 1 : -1, cx);
          cx.stop_propagation();
          return;
        }
      }
      // The Branches and Remotes filter fields.
      if (this.refSections.focused) {
        if (this.refSections.fieldKey(key, cx)) cx.stop_propagation();
        return;
      }
      if (this.searchBranchFocused) {
        if (key === "escape") {
          this.closeSearchPanels(cx);
          cx.stop_propagation();
        }
        return;
      }
      // The diff find strip: Enter steps through the matches, Shift+Enter
      // backwards, Escape closes the strip.
      if (this.diffFindFocused) {
        if (key === "escape") {
          this.diffFind = null;
          this.diffFindField.blur();
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (key === "enter") {
          this.diffFindJump(e.modifiers?.shift ? -1 : 1, cx);
          cx.stop_propagation();
          return;
        }
      }
      if (key === "escape") {
        this.commitSubject.blur(); this.commitBody.blur(); this.stashMessage.blur();
        if (this.searchFocused) this.searchField.blur();
        if (this.commitSearchFocused) this.commitSearch.blur();
        if (this.diffFindFocused) this.diffFindField.blur();
        this.inputFocused = false; this.handle.focus();
        cx.stop_propagation(); cx.notify();
      }
      return;
    }
    // The row menu takes the arrows and Enter while it is open, the way the
    // Changes popup does; the view highlights the cursor's item.
    if (this.view === "history" && this.rowMenu) {
      if (key === "down" || key === "up") {
        this.moveRowMenu(key === "down" ? 1 : -1, cx);
        cx.stop_propagation();
        return;
      }
      if (key === "enter") {
        const item = this.rowMenuActiveItem();
        if (item) this.menuAction(item.id, cx);
        cx.stop_propagation();
        return;
      }
    }
    if (ks === "ctrl-r") {
      if (this.view === "reflog") this.reflog.load(cx);
      else this.refreshAll(cx);
      cx.stop_propagation();
      return;
    }
    // The view keys are plain digits: Herdr binds Ctrl+1 to Ctrl+9 to its
    // tabs, so those never reach a mod. A focused field returned above.
    if (ks === "1" || ks === "ctrl-shift-h") { this.setView(this.historySection, cx); cx.stop_propagation(); return; }
    if (ks === "2" || ks === "ctrl-shift-c") { this.setView("changes", cx); cx.stop_propagation(); return; }
    // [ and ] cycle through History's sections, wrapping at the ends. The
    // typed character counts, so a layout that types [ with AltGr works too;
    // Cmd+[ stays the narrow pane's Back.
    const bracket = !e.modifiers?.platform && ([key, e.key_char].includes("[") ? -1 : [key, e.key_char].includes("]") ? 1 : 0);
    if (bracket && isHistorySection(this.view)) {
      const at = HISTORY_SECTIONS.indexOf(this.view), n = HISTORY_SECTIONS.length;
      this.setView(HISTORY_SECTIONS[(at + bracket + n) % n], cx);
      cx.stop_propagation();
      return;
    }
    if (this.view === "reflog") return;
    // Branches and Remotes: the arrows, Enter (checkout), `/` and Escape
    // (clears the selection); other keys fall through to the shared ones.
    if ((this.view === "branches" || this.view === "remotes") && this.refSections.key(this.view, key, cx)) {
      cx.stop_propagation();
      return;
    }
    if (this.view === "changes" && this.worktreeLocked()) return;
    // `/` focuses the file search from anywhere in the Changes view, the
    // way `c` focuses the commit form; the context-menu key (or Shift+F10,
    // where the host spells it) opens the row menu on the primary row.
    if (this.view === "changes" && !this.fileHistory && key === "/") {
      this.searchField.focus();
      cx.stop_propagation();
      return;
    }
    // In History, `/` focuses the commit search and the context-menu key (or
    // Shift+F10) opens the row menu on the selected row, wherever the pointer
    // is - the graph's or a search result's.
    if (this.view === "history" && !this.rowMenu && key === "/") {
      this.commitSearch.focus();
      cx.stop_propagation();
      return;
    }
    if ((this.view === "changes" && !this.fileHistory || this.view === "history")
      && (key === "contextmenu" || key === "context-menu" || key === "context_menu" || key === "menu" || ks === "shift-f10")) {
      if (this.view === "history") this.openHistoryRowMenuForKeyboard(cx);
      else this.openRowMenuForPrimary(cx);
      cx.stop_propagation();
      return;
    }
    if (key === "escape") {
      if (this.rowMenu) { this.rowMenu = null; cx.notify(); }
      else if (this.view === "history" && (this.search.modeOpen || this.search.branchesOpen)) { this.closeSearchPanels(cx); }
      else if (this.view === "changes" && this.fileHistory) { this.closeFileHistory(cx); }
      else if (this.view === "changes" && this.diffSelect) {
        this.diffSelect = null; this.diffHover = null; this.diffDrag = null;
        cx.notify();
      }
      else if (this.remoteOpen) { this.remoteOpen = false; cx.notify(); }
      else if (this.worktreesOpen) { this.worktreesOpen = false; cx.notify(); }
      else if (this.view === "history" && this.history.diff) { this.closeCommitDiff(); cx.notify(); }
      // A search on screen drops before the selection under it.
      else if (this.view === "history" && (this.search.active || this.search.stale)) { this.clearSearch(cx); }
      // A complete pair steps back to a single selection first; the drawer
      // then shows that commit's parent-based diff again.
      else if (this.view === "history" && this.history.pair?.to) { this.clearPairToSingle(cx); }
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
    if (this.view === "history" && this.history.diff) {
      if (key === "backspace") { this.closeCommitDiff(); cx.stop_propagation(); cx.notify(); }
      return;
    }
    // On macOS Backspace is the Delete key, so in the Changes list it
    // discards (changesKey) instead; in the narrow detail pane it stays Back.
    const macDiscard = key === "backspace" && this.view === "changes" && this.pane !== "detail" && this.discardKey(e);
    if (!macDiscard && this.view !== "history" && this.narrow && (key === "backspace" || (e.modifiers.platform && key === "["))) {
      if (this.pane === "detail") { this.pane = "list"; cx.notify(); cx.stop_propagation(); }
      return;
    }
    if (this.view === "stashes") {
      const list = this.stashes.list;
      const selected = list.findIndex(e => e.oid === this.stashes.selected);
      if (key === "enter" && selected >= 0) this.selectStash(list[selected].oid, cx);
      else if (key === "up" || key === "down") {
        const next = list[Math.max(0, Math.min(list.length - 1, selected + (key === "down" ? 1 : -1)))];
        if (next) this.selectStash(next.oid, cx);
      } else return;
      cx.stop_propagation();
    } else if (this.view === "history") this.historyKey(e, cx);
    else if (this.view === "changes") this.changesKey(e, cx);
  }

  historyKey(e, cx) {
    const key = e.key;
    // Search results replace the graph's keyboard: the arrows walk them,
    // Enter opens the picked result's drawer, Home/End jump to the ends.
    if (this.search.active) {
      const results = this.search.results ?? [];
      if (key === "down") { this.moveSearch(1, cx); cx.stop_propagation(); return; }
      if (key === "up") { this.moveSearch(-1, cx); cx.stop_propagation(); return; }
      if (key === "home" && results.length) { this.moveSearch(-Infinity, cx); cx.stop_propagation(); return; }
      if (key === "end" && results.length) { this.moveSearch(Infinity, cx); cx.stop_propagation(); return; }
      if (key === "enter") {
        if (!this.search.selected && results.length) this.searchRowClicked(results[0].hash, cx);
        this.handle.focus(); cx.stop_propagation(); cx.notify(); return;
      }
      return;
    }
    // The host spells the arrow keys "down" and "up" - the spelling every other
    // mod compares against. "arrowdown" never matched, so the keys were dead.
    if (key === "down") { this.moveHistory(1, cx); cx.stop_propagation(); return; }
    if (key === "up") { this.moveHistory(-1, cx); cx.stop_propagation(); return; }
    if (key === "pagedown") { this.moveHistory(10, cx); cx.stop_propagation(); return; }
    if (key === "pageup") { this.moveHistory(-10, cx); cx.stop_propagation(); return; }
    if (key === "home") { this.firstHistory(cx); cx.stop_propagation(); return; }
    if (key === "end") { this.lastHistory(cx); cx.stop_propagation(); return; }
    if (key === "enter") {
      if (!this.history.selected) this.firstHistory(cx);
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
    // The file's own history is a sub-view of Changes: its arrows walk the
    // file's commits, Enter opens the selected commit's diff, and Escape
    // (or Backspace in a narrow pane) returns to Changes with the list's
    // selection and diff exactly as they were.
    if (this.fileHistory) {
      if (key === "escape" || (this.narrow && key === "backspace")) {
        this.closeFileHistory(cx);
        cx.stop_propagation();
        return;
      }
      if (key === "down") { this.moveFileHistory(1, cx); cx.stop_propagation(); return; }
      if (key === "up") { this.moveFileHistory(-1, cx); cx.stop_propagation(); return; }
      if (key === "home") { this.moveFileHistory(-Infinity, cx); cx.stop_propagation(); return; }
      if (key === "end") { this.moveFileHistory(Infinity, cx); cx.stop_propagation(); return; }
      if (key === "enter") {
        if (this.narrow) this.pane = this.pane === "detail" ? "list" : "detail";
        cx.stop_propagation(); cx.notify();
        return;
      }
      return;
    }
    if (this.narrow && this.pane === "detail" && (key === "escape" || key === "backspace")) {
      this.pane = "list"; cx.notify(); cx.stop_propagation(); return;
    }
    // Same spelling as historyKey: the host says "down"/"up", not "arrowdown".
    if (key === "down") { this.moveChanges(1, cx, { extend: e.modifiers.shift }); cx.stop_propagation(); return; }
    if (key === "up") { this.moveChanges(-1, cx, { extend: e.modifiers.shift }); cx.stop_propagation(); return; }
    if (key === "pagedown") { this.moveChanges(10, cx); cx.stop_propagation(); return; }
    if (key === "pageup") { this.moveChanges(-10, cx); cx.stop_propagation(); return; }
    if (key === "home") { this.firstChange(cx); cx.stop_propagation(); return; }
    if (key === "end") { this.lastChange(cx); cx.stop_propagation(); return; }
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
    if (this.discardKey(e)) { this.discardSelected(cx); cx.stop_propagation(); return; }
  }

  // The key that discards the selected files: Delete, or Backspace on macOS,
  // whose keyboards label it Delete. Unmodified only.
  discardKey(e) {
    const m = e.modifiers ?? {};
    if (m.control || m.platform || m.alt || m.shift) return false;
    if (e.key === "delete") return true;
    if (e.key !== "backspace") return false;
    try { return hostWindow()?.platform === "macos"; } catch { return false; }
  }

  async close(_cx) {
    if (this.menuMode) { this.closed = true; return; }
    if (this.mergeMode) { this.closed = true; this.mergeTool.release(); return; }
    this.closed = true;
    this.dismissCommitDialog();
    this.branches?.release();
    this.refSections?.release();
    this.gen++;
    this.watch.cancel();
    // The host allows close 250 ms, so everything is released before the one
    // thing that waits for the disk.
    try { this.historyScroll.release(); } catch {}
    try { this.rowMenuScroll.release(); } catch {}
    try { this.filesScroll.release(); } catch {}
    try { this.commitFilesScroll.release(); } catch {}
    try { this.commitDiffScroll.release(); } catch {}
    try { this.changeDiffScroll.release(); } catch {}
    try { this.compareFilesScroll.release(); } catch {}
    try { this.stashesScroll.release(); } catch {}
    try { this.stashFilesScroll.release(); } catch {}
    try { this.stashDiffScroll.release(); } catch {}
    try { this.fileHistoryScroll.release(); } catch {}
    try { this.commitSubject.release(); } catch {}
    try { this.commitBranchField.release(); } catch {}
    try { this.commitBody.release(); } catch {}
    try { this.searchField.release(); } catch {}
    try { this.stashMessage.release(); } catch {}
    try { this.commitSearch.release(); } catch {}
    try { this.diffFindField.release(); } catch {}
    try { this.searchBranchField.release(); } catch {}
    try { this.worktreeInput?.release(); } catch {}
    try { this.searchScroll.release(); } catch {}
    try { this.searchBranchScroll.release(); } catch {}
    if (this.menuToken) setShared("gitstave.menu." + this.menuToken, null);
    this.writeQueues.clear();
    await this.messageAgent.close();
  }
}


