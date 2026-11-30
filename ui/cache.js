// Snapshots for the Gitstave, shared where Git itself shares data.
//
// - repository metadata is remembered by focused folder (and by root) so a
//   reopen can draw cached rows before resolveRepo returns;
// - history is keyed by common Git directory + scope + ref-signature, so two
//   linked worktrees with the same refs reuse one table, while the selected
//   commit/parent is a per-root overlay;
// - local changes and worktrees are per root.
//
// The in-memory maps survive this app run (new copies of the view). A bounded
// copy is mirrored to localStorage so a new VM after a reload/reopen can paint
// the last table immediately; writes are guarded until resolveRepo validates
// the remembered root.
const KEY = "__herdrGitstaveCacheV2";
const LS = "gitstave.v2.";
const MAX_ROOTS = 12;
const MAX_HISTORY = 16;
const MAX_BOOTSTRAP_COMMITS = 120;

const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const keyOf = (p) => slash(p).toLowerCase();
const scopeKey = (common, scope) => `${keyOf(common)}|${scope}`;

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

function store() {
  if (!globalThis[KEY]) {
    globalThis[KEY] = {
      hydrated: false, history: new Map(), latest: new Map(), selections: new Map(),
      changes: new Map(), worktrees: new Map(), reposByCwd: new Map(), reposByRoot: new Map(),
      lastRoot: null, roots: [],
    };
  }
  return globalThis[KEY];
}

function lsGet(key) {
  try { const raw = localStorage.getItem(LS + key); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
function lsSet(key, value) {
  try {
    const text = JSON.stringify(value);
    if (text.length > 900_000) return false;
    localStorage.setItem(LS + key, text);
    return true;
  } catch { return false; }
}
function lsRemove(key) { try { localStorage.removeItem(LS + key); } catch {} }

function persistRepos() {
  const s = store();
  lsSet("repos", {
    byCwd: Object.fromEntries(s.reposByCwd), byRoot: Object.fromEntries(s.reposByRoot), lastRoot: s.lastRoot,
  });
}
function persistLatest() {
  lsSet("latest", Object.fromEntries(store().latest));
}
function persistSelections() {
  lsSet("selections", Object.fromEntries(store().selections));
}

export function hydrate() {
  const s = store();
  if (s.hydrated) return s;
  s.hydrated = true;
  const repos = lsGet("repos");
  if (repos) {
    for (const [k, v] of Object.entries(repos.byCwd ?? {})) s.reposByCwd.set(k, v);
    for (const [k, v] of Object.entries(repos.byRoot ?? {})) s.reposByRoot.set(k, v);
    s.lastRoot = repos.lastRoot ?? null;
  }
  const selections = lsGet("selections");
  if (selections) for (const [k, v] of Object.entries(selections)) s.selections.set(k, v);
  const latest = lsGet("latest");
  const wanted = new Set();
  if (latest) {
    for (const [k, signature] of Object.entries(latest)) {
      const common = k.slice(0, k.lastIndexOf("|")), scope = k.slice(k.lastIndexOf("|") + 1);
      s.latest.set(k, signature);
      wanted.add(keyOf(common));
      const entry = lsGet(`history.${hash(`${k}|${signature}`)}`);
      if (entry?.state) s.history.set(entry.key ?? `${k}|${signature}`, entry.state);
      else if (common && scope) s.latest.delete(k);
    }
  }
  // Load the other saved signatures for the same common directories, so a
  // current-branch snapshot for each worktree is available at bootstrap.
  try {
    for (let i = 0; i < localStorage.length && s.history.size < MAX_HISTORY; i++) {
      const rawKey = localStorage.key(i);
      if (!rawKey?.startsWith(`${LS}history.`)) continue;
      const entry = lsGet(rawKey.slice(LS.length));
      if (!entry?.state || !wanted.has(keyOf(entry.commonDir))) continue;
      if (!s.history.has(entry.key)) s.history.set(entry.key, entry.state);
    }
  } catch {}
  // Changes/worktrees are per root; load the most recent few that still fit.
  const roots = [...new Set([...s.reposByRoot.keys()])].slice(-MAX_ROOTS);
  for (const rootKey of roots) {
    const changes = lsGet(`changes.${hash(rootKey)}`);
    if (changes) {
      const selection = lsGet(`changes-sel.${hash(rootKey)}`);
      if (selection) Object.assign(changes, { selected: selection.selected ?? changes.selected, primary: selection.primary ?? changes.primary });
      s.changes.set(rootKey, changes);
    }
    const worktrees = lsGet(`worktrees.${hash(rootKey)}`);
    if (worktrees) s.worktrees.set(rootKey, worktrees);
  }
  return s;
}

function touch(root) {
  const s = store();
  const key = keyOf(root);
  const i = s.roots.indexOf(key);
  if (i >= 0) s.roots.splice(i, 1);
  s.roots.push(key);
  while (s.roots.length > MAX_ROOTS) {
    const old = s.roots.shift();
    s.changes.delete(old);
    s.worktrees.delete(old);
    lsRemove(`changes.${hash(old)}`);
    lsRemove(`changes-sel.${hash(old)}`);
    lsRemove(`worktrees.${hash(old)}`);
  }
}

export function rememberRepo(cwd, repo) {
  if (!cwd || !repo?.root) return;
  const s = hydrate();
  const record = {
    root: slash(repo.root), gitDir: slash(repo.gitDir), commonDir: slash(repo.commonDir || repo.gitDir),
    branch: repo.branch ?? null, head: repo.head ?? null, bare: Boolean(repo.bare),
    name: repo.name ?? slash(repo.root).split("/").pop(), at: Date.now(),
  };
  s.reposByCwd.set(keyOf(cwd), record);
  s.reposByCwd.set(keyOf(repo.root), record);
  s.reposByRoot.set(keyOf(repo.root), record);
  s.lastRoot = keyOf(repo.root);
  touch(repo.root);
  persistRepos();
}

export function rememberedRepo(cwd) {
  const s = hydrate();
  if (!cwd) return null;
  const target = keyOf(cwd);
  if (s.reposByCwd.has(target)) return s.reposByCwd.get(target);
  let best = null, length = 0;
  for (const [key, repo] of s.reposByCwd) {
    if ((target === key || target.startsWith(`${key}/`)) && key.length > length) { best = repo; length = key.length; }
  }
  return best;
}

export function lastRepo() {
  const s = hydrate();
  return s.lastRoot ? s.reposByRoot.get(s.lastRoot) ?? null : null;
}

export function forgetRepo(root) {
  if (!root) return;
  const s = hydrate();
  const key = keyOf(root);
  const record = s.reposByRoot.get(key);
  s.reposByRoot.delete(key);
  if (record) for (const [cwd, repo] of [...s.reposByCwd]) if (keyOf(repo.root) === key) s.reposByCwd.delete(cwd);
  if (s.lastRoot === key) s.lastRoot = [...s.reposByRoot.keys()].pop() ?? null;
  persistRepos();
}

export function sharedHistory(commonDir, scope, signature = null) {
  const s = hydrate();
  if (!commonDir) return null;
  const base = scopeKey(commonDir, scope);
  const sign = signature || s.latest.get(base);
  return sign ? s.history.get(`${base}|${sign}`) ?? null : null;
}

export function sharedHistoryFor(commonDir, scope, head = null, branch = null) {
  const s = hydrate();
  if (!commonDir) return null;
  const base = scopeKey(commonDir, scope);
  let found = null;
  for (const [key, state] of s.history) {
    if (!key.startsWith(`${base}|`)) continue;
    if (head && state.snapshot?.head !== head) continue;
    if (branch !== null && branch !== undefined && state.snapshot?.branch !== branch) continue;
    found = state;
  }
  return found;
}

export function historySelection(root, scope) {
  const s = hydrate();
  return root ? s.selections.get(`${keyOf(root)}|${scope}`) ?? null : null;
}

export function putHistory(commonDir, root, scope, state) {
  const s = hydrate();
  const signature = state?.snapshot?.signature;
  if (!commonDir || !signature) return;
  const base = scopeKey(commonDir, scope);
  const entryKey = `${base}|${signature}`;
  const sharedState = { ...state };
  delete sharedState.selected;
  delete sharedState.parent;
  s.history.set(entryKey, sharedState);
  s.latest.set(base, signature);
  // Keep only the newest few signatures for this common directory and scope.
  const keys = [...s.history.keys()].filter((key) => key.startsWith(`${base}|`));
  for (const key of keys.slice(0, Math.max(0, keys.length - 2))) s.history.delete(key);
  persistLatest();
  // The first page is the bootstrap copy; appending pages only grows memory.
  // A snapshot read with a longer first page names where its first page ends:
  // that page is what gets persisted, in the state and in its snapshot copy.
  const fp = state.snapshot?.firstPage;
  let stored = sharedState;
  if (fp && (state.commits?.length ?? 0) >= fp.count) {
    const first = {
      commits: state.commits.slice(0, fp.count), rows: state.rows.slice(0, fp.count), width: fp.width,
      nextLanes: fp.nextLanes, nextOffset: fp.nextOffset, hasMore: fp.hasMore,
    };
    const { firstPage, ...snapshot } = state.snapshot;
    stored = { ...sharedState, ...first, snapshot: { ...snapshot, ...first } };
  }
  const bootstrappable = (stored.commits?.length ?? 0) <= MAX_BOOTSTRAP_COMMITS
    && (stored.nextOffset ?? stored.commits?.length ?? 0) <= MAX_BOOTSTRAP_COMMITS;
  if (bootstrappable) {
    lsSet(`history.${hash(entryKey)}`, { key: entryKey, commonDir, scope, signature, at: Date.now(), state: stored });
  }
  touch(root);
}

export function patchHistorySelection(root, scope, patch) {
  if (!root) return;
  const s = hydrate();
  const key = `${keyOf(root)}|${scope}`;
  const old = s.selections.get(key) ?? {};
  s.selections.set(key, { ...old, ...patch, at: Date.now() });
  persistSelections();
}

export function cachedChanges(root) {
  const s = hydrate();
  return root ? s.changes.get(keyOf(root)) ?? null : null;
}

export function putChanges(root, state) {
  if (!root) return;
  const s = hydrate();
  const key = keyOf(root);
  s.changes.set(key, { ...state, at: Date.now() });
  lsSet(`changes-sel.${hash(key)}`, { selected: state.selected ?? [], primary: state.primary ?? null });
  touch(root);
  if (lsSet(`changes.${hash(key)}`, s.changes.get(key))) return;
  lsRemove(`changes.${hash(key)}`);
}

export function patchChanges(root, patch) {
  if (!root) return;
  const s = hydrate();
  const key = keyOf(root);
  const old = s.changes.get(key);
  if (!old) return;
  const next = { ...old, ...patch, at: Date.now() };
  s.changes.set(key, next);
  lsSet(`changes-sel.${hash(key)}`, { selected: next.selected ?? [], primary: next.primary ?? null });
}

export function cachedWorktrees(root) {
  const s = hydrate();
  return root ? s.worktrees.get(keyOf(root)) ?? null : null;
}

export function putWorktrees(root, list) {
  if (!root) return;
  const s = hydrate();
  const key = keyOf(root);
  s.worktrees.set(key, { list, at: Date.now() });
  touch(root);
  lsSet(`worktrees.${hash(key)}`, s.worktrees.get(key));
}
