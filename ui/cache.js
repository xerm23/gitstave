// Snapshots for the Gitstave, shared where Git itself shares data.
//
// - repository metadata is remembered by focused folder (and by root) so a
//   reopen can draw cached rows before resolveRepo returns;
// - history is keyed by common Git directory + scope + a short hash of the
//   ref signature (the full signature is compared before a hit is trusted),
//   so two linked worktrees with the same refs reuse one table, while the
//   selected commit/parent is a per-root overlay;
// - local changes and worktrees are per root.
//
// The in-memory maps survive this app run (new copies of the view). A bounded
// copy is mirrored to localStorage so a new VM after a reload/reopen can paint
// the last table immediately; writes are guarded until resolveRepo validates
// the remembered root.
//
// The full ref signature is tens to hundreds of kilobytes at thousands of
// refs, so it is never used as a key as-is: history entries are keyed by a
// short hash of it, the persisted index that names one signature per scope
// keeps only that hash, and each entry still carries the full signature - a
// hit is trusted only after the two match, so a hash collision reads as a
// miss.
const KEY = "__herdrGitstaveCacheV2";
// v3: history entries moved to short keys and the changes snapshot dropped
// its derived groups, so everything saved by v2 is ignored rather than
// trusted with the wrong shape.
const LS = "gitstave.v3.";
const MAX_ROOTS = 12;
// Repository records and history selections are rewritten whole on each
// change; past these counts the oldest go, so the blobs stay far below the
// 900 KB lsSet cap instead of silently stopping to persist.
const MAX_REPOS = 64;
const MAX_SELECTIONS = 64;
// Keys stored per root, named by the hash of the root key.
const ROOT_PREFIXES = ["changes.", "changes-sel.", "worktrees."];
const MAX_HISTORY = 16;
const MAX_BOOTSTRAP_COMMITS = 120;
// An entry serializes to a few hundred bytes, and localStorage holds 900 KB
// (lsSet's cap): past this many changed files the blob cannot fit, so it is
// not serialized at all - the in-memory copy and the selection still are.
const MAX_CHANGES_ENTRIES = 2000;

const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const keyOf = (p) => slash(p).toLowerCase();
const scopeKey = (common, scope) => `${keyOf(common)}|${scope}`;
const historyKey = (base, signature) => `${base}|${hash(signature)}`;
// A v1 graph lacks worktree labels and can omit detached worktree commits.
const validHistory = (state) => typeof state?.snapshot?.signature === "string" && state.snapshot.signature.startsWith("v2\0");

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

// Sets a key as the newest entry of an insertion-ordered map, then drops the
// oldest entries past `max`.
function setNewest(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

function persistRoots() {
  lsSet("roots", store().roots);
}

function persistRepos() {
  const s = store();
  lsSet("repos", {
    byCwd: Object.fromEntries(s.reposByCwd), byRoot: Object.fromEntries(s.reposByRoot), lastRoot: s.lastRoot,
  });
}
function persistLatest() {
  const s = store();
  // One short key per scope, already derived when the entry was stored: the
  // full signature each entry is validated against lives in the entry
  // itself, not in this index.
  lsSet("latest", Object.fromEntries([...s.latest].map(([base, { short }]) => [base, short])));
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
    for (const [k, short] of Object.entries(latest)) {
      const common = k.slice(0, k.lastIndexOf("|")), scope = k.slice(k.lastIndexOf("|") + 1);
      if (!common || !scope) continue;
      const entryKey = `${k}|${short}`;
      const entry = lsGet(`history.${hash(entryKey)}`);
      // The stored entry must name its own key: a blob saved under this hash
      // by anything else is not this signature's snapshot.
      if (validHistory(entry?.state) && entry.key === entryKey) {
        s.history.set(entryKey, entry.state);
        const signature = entry.state?.snapshot?.signature;
        if (signature) s.latest.set(k, { signature, short });
        wanted.add(keyOf(common));
      }
    }
  }
  // Load the other saved signatures for the same common directories, so a
  // current-branch snapshot for each worktree is available at bootstrap.
  try {
    for (let i = 0; i < localStorage.length && s.history.size < MAX_HISTORY; i++) {
      const rawKey = localStorage.key(i);
      if (!rawKey?.startsWith(`${LS}history.`)) continue;
      const entry = lsGet(rawKey.slice(LS.length));
      if (!validHistory(entry?.state) || !wanted.has(keyOf(entry.commonDir))) continue;
      if (!s.history.has(entry.key)) s.history.set(entry.key, entry.state);
    }
  } catch {}
  // Changes/worktrees are per root; load the most recent few that still fit.
  // The root order is persisted, so the MAX_ROOTS limit spans runs. Without
  // a saved order (an older version saved the rest), the remembered repos
  // stand in, oldest first by the time they were recorded.
  const savedRoots = lsGet("roots");
  const order = Array.isArray(savedRoots)
    ? savedRoots.filter((key) => typeof key === "string")
    : [...s.reposByRoot].sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0)).map(([key]) => key);
  const roots = [...new Set(order)].slice(-MAX_ROOTS);
  s.roots = roots;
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
  persistRoots();
}

export function rememberRepo(cwd, repo) {
  if (!cwd || !repo?.root) return;
  const s = hydrate();
  const record = {
    root: slash(repo.root), gitDir: slash(repo.gitDir), commonDir: slash(repo.commonDir || repo.gitDir),
    branch: repo.branch ?? null, head: repo.head ?? null, bare: Boolean(repo.bare),
    name: repo.name ?? slash(repo.root).split("/").pop(), at: Date.now(),
  };
  setNewest(s.reposByCwd, keyOf(cwd), record, MAX_REPOS);
  setNewest(s.reposByCwd, keyOf(repo.root), record, MAX_REPOS);
  setNewest(s.reposByRoot, keyOf(repo.root), record, MAX_REPOS);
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
  const latest = s.latest.get(base);
  // The latest entry's short key is remembered beside its signature, so the
  // usual lookup hashes nothing.
  const sign = signature || latest?.signature;
  if (!sign) return null;
  const state = s.history.get(signature ? historyKey(base, sign) : `${base}|${latest.short}`);
  // A short key may be claimed by a different signature - a hash collision,
  // or a newer snapshot that replaced the entry. Trust only a full match.
  return validHistory(state) && state.snapshot.signature === sign ? state : null;
}

export function sharedHistoryFor(commonDir, scope, head = null, branch = null) {
  const s = hydrate();
  if (!commonDir) return null;
  const base = scopeKey(commonDir, scope);
  let found = null;
  for (const [key, state] of s.history) {
    if (!key.startsWith(`${base}|`) || !validHistory(state)) continue;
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
  if (!commonDir || !validHistory(state)) return;
  const base = scopeKey(commonDir, scope);
  // The short key is derived once per snapshot; the latest index remembers
  // it beside the signature so lookups hash nothing.
  const short = hash(signature);
  const entryKey = `${base}|${short}`;
  const sharedState = { ...state };
  delete sharedState.selected;
  delete sharedState.parent;
  // Deleted first: a rewritten entry would otherwise keep its old place in the
  // map and be evicted below as the oldest, while `latest` still names it.
  s.history.delete(entryKey);
  s.history.set(entryKey, sharedState);
  s.latest.set(base, { signature, short });
  // Keep only the newest few signatures for this common directory and scope.
  const keys = [...s.history.keys()].filter((key) => key.startsWith(`${base}|`));
  for (const key of keys.slice(0, Math.max(0, keys.length - 2))) s.history.delete(key);
  s.swept = false;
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
    // No `signature` field beside the state: the snapshot inside it already
    // carries the one copy hydrate validates against.
    lsSet(`history.${hash(entryKey)}`, { key: entryKey, commonDir, scope, at: Date.now(), state: stored });
  }
  touch(root);
}

/** Removes saved entries nothing can load any more: history entries the map
 *  has dropped, per-root entries of roots not among the newest MAX_ROOTS, and
 *  everything of another storage version. The host caps the store
 *  at 8 MB, and at the cap every write fails while each still costs about 15 ms
 *  of script. A call stops after SWEEP_MS and the next one carries on. */
const SWEEP_MS = 20;
export function sweepStorage() {
  const s = hydrate();
  if (s.swept) return;
  try {
    const live = new Set([...s.history.keys()].map((key) => `${LS}history.${hash(key)}`));
    const rootHashes = new Set(s.roots.map(hash));
    const deadRoot = (key) => ROOT_PREFIXES.some((prefix) => key.startsWith(LS + prefix)
      && !rootHashes.has(key.slice(LS.length + prefix.length)));
    const stale = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(LS)
        ? (key.startsWith(`${LS}history.`) && !live.has(key)) || deadRoot(key)
        : key?.startsWith("gitstave.v")) stale.push(key);
    }
    const end = Date.now() + SWEEP_MS;
    while (stale.length) {
      localStorage.removeItem(stale.pop());
      if (Date.now() >= end) break;
    }
    s.swept = stale.length === 0;
  } catch { s.swept = true; }
}

export function patchHistorySelection(root, scope, patch) {
  if (!root) return;
  const s = hydrate();
  const key = `${keyOf(root)}|${scope}`;
  const old = s.selections.get(key) ?? {};
  setNewest(s.selections, key, { ...old, ...patch, at: Date.now() }, MAX_SELECTIONS);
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
  // The entry count is checked before serializing: a blob that cannot fit
  // the 900 KB cap is never built, and a stale smaller one left by an earlier
  // snapshot is dropped rather than trusted.
  if ((state.entries?.length ?? 0) > MAX_CHANGES_ENTRIES) {
    lsRemove(`changes.${hash(key)}`);
    return;
  }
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
