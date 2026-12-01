// The graph that stays on screen while its replacement is read. The controller
// keeps it in `heldHistory` (see holdHistory in app.js); this is how it draws.
//
// The History view reads everything off the controller it is handed, so a held
// frame is the real controller with the old history laid over it. Writes a
// handler makes land on this object and are lost, and the actions that would
// change the old rows or read from them do nothing: those rows belong to what
// was shown before. Scrolling, resizing and the scope toggle stay live.
const INERT = [
  "commitRowClicked", "openHistoryRowMenu", "positionRowMenu", "requestMore", "askMore",
  "commitFileClicked", "compareFileClicked", "closeCommitDiff", "closeDetails", "clearPairToSingle", "backToList",
  "restoreFileClicked", "toggleRestoreFiles", "copyCommitField", "openDetailHost", "detailPatch", "detailWorktree",
  "diffToggle", "diffPressed", "diffWindowMoved", "finishDiffDrag", "diffFindJump", "copyDiffSelection",
];
const LIVE = [
  "setScope", "measureHistoryArea", "dragHistoryDivider", "clearSearch", "invalidateSearch",
  "toggleSearchModePanel", "toggleSearchBranchPanel", "closeSearchPanels", "setSearchMode", "setSearchPick", "toggleSearchBranch",
];

export function heldView(app) {
  const held = app.heldHistory, view = Object.create(app);
  view.history = held.history;
  view.historyRoot = held.root;
  view.pane = held.pane;
  view.rowMenu = null;
  view.loading = { ...app.loading, history: true };
  // Its own index: the controller's belongs to the list it is loading.
  view.indexedCommits = null;
  for (const name of INERT) view[name] = () => {};
  for (const name of LIVE) view[name] = (...args) => app[name](...args);
  return view;
}
