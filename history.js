// History reads for the gitstave mod: repository resolution, worktrees,
// paged commit history with lanes, the drawer's commit details, and one file's
// diff. No Herdr UI imports, so node fixtures can drive it through git.js.
//
// ---- Contract -------------------------------------------------------------
//
// git.js is the process layer. history.js re-exports resolveRepo and
// listWorktrees, and is the module UI code imports.
//
//   git(cwd, args, options?) -> Promise<{code, stdout, stderr}>
//     Raw Herdr exec of `git args` in cwd. options: {on?, timeout?}.
//
//   resolveRepo(cwd) -> Promise<repo|null>
//     null when cwd is not inside a repository.
//     repo = { root, gitDir, commonDir,          // absolute, forward slashes
//              branch: string|null,              // null when detached
//              head: string|null,                // full SHA, null when unborn
//              bare: boolean }                   // root === gitDir when bare
//
//   listWorktrees(root) -> Promise<worktree[]>
//     Git's order, main checkout first.
//     worktree = { path, head, short, branch, detached, bare, main, current,
//                  locked, prunable }
//     locked/prunable: null, or a reason string ("" when locked without one).
//     main: Git's first entry. current: the checkout containing `root`.
//
//   historySnapshot(repo, scope, options?) -> Promise<snapshot>
//     scope: "all" (local branches, tags, remotes, HEAD, detached worktree tips) or
//     "current" (HEAD only). options.pageSize (default 100, max 1000).
//     Never null: an unborn repository returns an empty snapshot.
//     options.known: a v2 signature. Refs, HEAD and the worktree list are read
//     in parallel. The ref read also reports the current branch's upstream
//     { short, remote, ref, pushes } if configured, where pushes is true when
//     Git's push destination (@{push}) is that upstream. A match returns
//     { unchanged: true, head, branch, signature, worktrees } with no tips and no log.
//     options.count: commits for the first log call only, clamped to
//     [pageSize, 2000]; hasMore/nextOffset/nextLanes describe that many, and
//     later pages use pageSize again. A snapshot read with a longer first page
//     also carries firstPage = { count, width, nextLanes, nextOffset,
//     hasMore }: the boundary of its first pageSize commits, which the cache
//     persists instead of the whole list.
//     options.tipArgBytes: test hook, replaces MAX_TIP_ARG_BYTES.
//     Scope "all" tips are HEAD plus every ref that is not an ancestor of it
//     (one for-each-ref --no-merged=<head sha>), plus detached worktree heads.
//     independentTips is the fallback when HEAD is unborn, the command fails
//     or the list would not fit the command line. It omits prunable worktree
//     tips; the log itself tolerates missing detached worktree objects.
//     Commands given only full object ids carry core.warnAmbiguousRefs=false.
//
//     snapshot = {
//       scope, root, commonDir, head, branch,    // HEAD at snapshot time
//       refs: Ref[],                             // branch|tag|remote|detached|worktree
//       worktrees: worktree[],                   // as in listWorktrees
//       tips: [sha],                             // fixed starting tips
//       ignoreMissing,                          // pass --ignore-missing on every page
//       signature,                              // refs+scope+HEAD+worktree identity
//       pageSize, empty,
//       commits, rows, width,                    // first page + its lanes
//       nextLanes, nextOffset, hasMore           // pass these to historyPage
//     }
//
//   historyPage(repo, snapshot, offset, priorLanes) -> Promise<page>
//     Appends a page to snapshot.tips, so a ref moving mid-scroll cannot add or
//     skip commits. Call with snapshot.nextOffset and snapshot.nextLanes (or the
//     previous page's next* values); priorLanes may be null only at offset 0.
//     page = { commits, rows, width, nextLanes, nextOffset, hasMore }
//
//     commit = { hash, short, parents: [sha], author, email, time,
//                subject, refs: Ref[], head }
//     Ref = { name, kind, sha, head } (ordinary commit labels omit sha),
//       or { kind: "worktree", name, path, sha, branch, locked, prunable, main }.
//     Worktree labels are present in repositories with linked checkouts, the
//     main checkout's included (main: true); the view draws a branch chip for
//     the main checkout's branch instead of its label.
//     The view decides which worktree label is current.
//     row    = { lane, segments: [[fromLane, fromY, toLane, toY,
//                                  colorLane, dashed], ...] }
//     width is the lane count; y is 0 at the row's top, 0.5 at its dot, 1 at
//     its bottom. priorLanes/nextLanes are opaque JSON lane state: carry them
//     between pages without interpreting them.
//
//   commitDetails(repo, sha, parent?, options?) -> Promise<details>
//     parent is the merge parent to compare against (default: first parent).
//     The file list is one `diff --raw --numstat -z`.
//     A root commit is compared against Git's empty tree. Renames are detected.
//     options.fileOffset (default 0) and options.fileLimit (default: every
//     file, max 2000 when paging) page the changed-file list; files are never
//     dropped for good.
//     details = {
//       sha, short, parents: [{ sha, short, subject, compared }],
//       parent,                                  // compared parent, null for root
//       author, email, time,                     // author time (epoch seconds)
//       committer, committerEmail, commitTime,
//       subject, message, refs, head, merge, root,
//       files: [{ path, oldPath, status, add, del, binary }],
//                                                // status: A|M|D|T|R|C...
//                                                // path is the new side
//       filesOffset, filesLimit, totalFiles,
//       filesTruncated, nextFilesOffset,         // null when this slice is last
//       stats: { files, add, del, binary }       // over every file, not the slice
//     }
//
//   commitDiff(repo, sha, parent, file, options?) -> Promise<diff>
//     options.parents: the parents commitDetails returned for this same sha
//     (full ids, [] for a root). They replace the read of the parents when
//     every one is a full id and the chosen parent is among them; otherwise
//     they are ignored and the parents are read. file is a path string or a files[] entry from commitDetails. Pass the
//     entry for a rename so both sides are compared; a bare string names the
//     new side only. Paths are literal pathspecs, including [brackets] and
//     wildcard characters.
//     options.ignoreWhitespace (default false) passes -w, options.context
//     (default 3) passes -U<n>; both are echoed on the diff as
//     { whitespace, context } so the caller knows what was shown.
//     diff = {
//       path, oldPath, parent, status, add, del,
//       binary, oversized, truncated, reason,    // reason: binary|oversized|
//                                                //   truncated|empty|null
//       size,                                    // new-side blob bytes (removed:
//                                                //   the old side)
//       note,                                    // sentence for the drawer
//       rows: [{ kind: "@"|"+"|"-"|" ", number, text }],
//       lines, preview                           // preview: null or {kind,size,...}
//     }
//     Binary and oversized changes return no rows: a bounded size/line summary
//     in note/preview. Multi-megabyte blobs are checked by actual size before
//     any patch text is read. Text diffs stop at 4000 rows or 512 KiB and set
//     truncated. Binary bytes are never decoded into the UI.
//
//   compareDetails(repo, from, to, options?) -> Promise<comparison>
//     The changed files between any two commits - a parent, an ancestor, or a
//     commit on a divergent branch - with the same files[]/stats/paging shape
//     commitDetails uses, via `git diff from to`. Both ids are full commit
//     object ids; anything else is refused. options.fileOffset/fileLimit page
//     the list exactly as commitDetails does.
//     comparison = { from, to, files, filesOffset, filesLimit, totalFiles,
//                    filesTruncated, nextFilesOffset, stats }
//
//   compareDiff(repo, from, to, file, options?) -> Promise<diff>
//     One file of the same comparison, with commitDiff's diff shape: rename
//     sides, literal pathspecs, binary and size limits, row caps. `from` may
//     be any commit id, not just `to`'s parent. options.ignoreWhitespace and
//     options.context are passed and echoed the way commitDiff passes them.
//
//   commitAncestor(repo, base, tip) -> Promise<boolean>
//     True when base is an ancestor of tip (`git merge-base --is-ancestor`).
//
//   rebaseTarget(repo, base, tip) -> Promise<"ancestor"|"onto"|null>
//     Whether an interactive rebase of tip onto base has anything to replay:
//     "ancestor" when base is a proper ancestor of tip (the commits after it
//     are edited in place), "onto" when the two have diverged from a common
//     commit (tip's own commits move onto base), and null when base is tip,
//     a descendant of it, or shares no history with it.
//
//   rebaseRange(repo, base, tip) -> Promise<commit[]>
//     The commits Git will replay when rebasing tip onto base, oldest first:
//     `git log --reverse --cherry-pick --right-only base...tip`, so a commit
//     whose change base already holds is left out, as Git leaves it out.
//     commit = { hash, short, parents, subject, merge }, so a range containing
//     merges can be shown as such.
//
//   All errors are thrown Error objects carrying Git's own message. historyPage
//   uses snapshot.tips, not live refs; create a new snapshot to see new commits.
// ---------------------------------------------------------------------------

import { READ, DIFF_CONFIG, DIFF_SAFE, git, gitError, asPath, resolveRepo, listWorktrees } from "./git.js";

export { resolveRepo, listWorktrees };

const PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;
const MAX_FILE_LIMIT = 2000;
const MAX_ROWS = 4000;
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_BLOB_BYTES = 2 * 1024 * 1024; // preflight: never fetch a patch for a bigger side
const MAX_LINE = 2000;
const MAX_TIP_ARG_BYTES = 28000; // Windows' CreateProcess limit, with headroom
const MAX_FIRST_PAGE = 2000; // most commits one refresh rereads in its first log call
// Every command given only full object ids carries this: Git then skips the
// lookup of refs named like the id (and the warning), and resolves the same
// object. Not part of READ: short names would lose their warning.
const FULL_IDS = ["-c", "core.warnAmbiguousRefs=false"];
const FILE_HISTORY_LIMIT = 500;
const FORMAT = "%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%s";
const METADATA = "%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct%x00%D%x00%s%x00%B";
const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);
// Git's own ref-name rules, enough to refuse names the UI should never hand
// to a log command as an argument-shaped option. Exported for search.js,
// whose branch scope carries names from the snapshot's refs.
export const refName = (s) => typeof s === "string" && s.length > 0 && !/^[-/]/.test(s)
  && !/[\x00-\x20\x7f~^:?*\[\\]/.test(s) && !s.includes("..") && !s.includes("@{")
  && s !== "@" && !s.endsWith(".") && s.split("/").every((p) => p && !p.startsWith(".") && !p.endsWith(".lock"));

const emptyLanes = () => ({ lanes: [], dashed: [], width: 1 });

function checkCommit(commit) {
  if (!objectId(commit?.hash) || !Array.isArray(commit.parents) || !commit.parents.every(objectId)) {
    throw new Error("Invalid commit identity");
  }
}

// Ref decorations from `git for-each-ref` and `%D`, in the shape the table
// draws. Annotated tags are peeled to their commit; refs that don't name a
// commit (a tag of a blob) are left out. Exported for search.js, whose
// results carry each commit's own %D decorations instead of a ref list.
export function parseRefs(text) {
  const refs = [];
  for (let name of text ? text.split(", ") : []) {
    const head = name.startsWith("HEAD -> ");
    if (head) name = name.slice(8);
    if (name === "HEAD") refs.push({ kind: "detached", name: "HEAD", head: true });
    else if (name.startsWith("refs/heads/") && refName(name.slice(11))) refs.push({ kind: "branch", name: name.slice(11), head });
    else if (name.startsWith("tag: refs/tags/") && refName(name.slice(15))) refs.push({ kind: "tag", name: name.slice(15), head: false });
    else if (name.startsWith("refs/remotes/") && !name.endsWith("/HEAD") && refName(name.slice(13))) refs.push({ kind: "remote", name: name.slice(13), head: false });
  }
  return refs;
}

// The order the table and the search results draw ref chips in: HEAD first,
// then worktrees, branches, tags and remotes by name. Exported for search.js.
export function sortRefs(refs) {
  const order = { detached: 0, worktree: 1, branch: 2, tag: 3, remote: 4 };
  return refs.slice().sort((a, b) => Number(Boolean(b.head)) - Number(Boolean(a.head))
    || order[a.kind] - order[b.kind] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function readRefs(root) {
  const format = "%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)"
    + "%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)%00%(push)";
  const result = await git(root, [...READ, "for-each-ref", `--format=${format}`, "refs/heads", "refs/tags", "refs/remotes"]);
  if (result.code !== 0) throw new Error(gitError(result, "git for-each-ref failed"));
  const refs = [];
  const tracking = new Map();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [name, sha, type, peeled, peeledType, symref, short, remote, ref, tracked, pushed] = line.split("\0");
    if (!name || symref) continue; // refs/remotes/<remote>/HEAD is a symbolic alias
    let kind, label;
    if (name.startsWith("refs/heads/")) { kind = "branch"; label = name.slice(11); }
    else if (name.startsWith("refs/tags/")) { kind = "tag"; label = name.slice(10); }
    else if (name.startsWith("refs/remotes/")) { kind = "remote"; label = name.slice(13); }
    else continue;
    if (!refName(label)) continue;
    const commit = peeled || sha;
    const commitType = peeled ? peeledType : type;
    if (commitType !== "commit" || !objectId(commit)) continue;
    refs.push({ name: label, kind, sha: commit, head: false });
    if (kind === "branch" && short) tracking.set(label, { short, remote, ref, pushes: Boolean(pushed) && pushed === tracked });
  }
  return { refs, tracking };
}

// Passing thousands of tag tips would overflow the command line. All tags on a
// release line are ancestors of the newest one, so merge-base --independent
// normally leaves a handful. Chunked so the reduction call itself stays short.
async function independentTips(root, tips) {
  let list = [...new Set(tips)];
  const chunk = 256;
  while (list.length > chunk) {
    const next = [];
    for (let i = 0; i < list.length; i += chunk) {
      const result = await git(root, [...READ, ...FULL_IDS, "merge-base", "--independent", ...list.slice(i, i + chunk)]);
      if (result.code !== 0) throw new Error(gitError(result, "git merge-base --independent failed"));
      next.push(...result.stdout.split(/\r?\n/).filter(Boolean));
    }
    const unique = [...new Set(next)];
    if (unique.length >= list.length) return unique; // no ancestry left to prune
    list = unique;
  }
  return list;
}

// Lays one page out on lanes, continuing from the previous page's state. This
// mirrors the one-shot algorithm: a lane waits for one hash and keeps its
// column until that commit arrives, so a branch tip's lane is stable whether
// its page was fetched now or later.
function layoutPage(commits, prior) {
  const state = prior && typeof prior === "object" ? prior : emptyLanes();
  const lanes = Array.isArray(state.lanes) ? state.lanes.slice() : [];
  const dashed = Array.isArray(state.dashed) ? state.dashed.slice() : [];
  let width = Number.isFinite(state.width) ? Math.max(1, Math.floor(state.width)) : 1;
  const free = () => { const i = lanes.indexOf(null); return i < 0 ? lanes.length : i; };
  const rows = commits.map((commit) => {
    const before = lanes.slice(), wasDashed = dashed.slice(), segments = [];
    let lane = before.indexOf(commit.hash);
    if (lane < 0) { lane = free(); lanes[lane] = commit.hash; dashed[lane] = false; }
    before.forEach((hash, j) => {
      if (hash === null || hash === undefined) return;
      if (hash === commit.hash) {
        segments.push([j, 0, lane, 0.5, j, Boolean(wasDashed[j])]);
        if (j !== lane) { lanes[j] = null; dashed[j] = false; }
      } else segments.push([j, 0, j, 1, j, Boolean(wasDashed[j])]);
    });
    const [first, ...rest] = commit.parents;
    lanes[lane] = first ?? null;
    dashed[lane] = Boolean(first && commit.dashed);
    if (first) segments.push([lane, 0.5, lane, 1, lane, dashed[lane]]);
    for (const parent of rest) {
      let k = lanes.indexOf(parent);
      if (k < 0) { k = free(); lanes[k] = parent; dashed[k] = Boolean(commit.dashed); }
      segments.push([lane, 0.5, k, 1, k, dashed[k]]);
    }
    width = Math.max(width, before.length, lanes.length);
    while (lanes.length && lanes[lanes.length - 1] === null) { lanes.pop(); dashed.length = lanes.length; }
    return { lane, segments };
  });
  return { rows, state: { lanes, dashed, width } };
}

function parseLog(text) {
  if (!text) return [];
  const fields = text.split("\0");
  if (fields[fields.length - 1] === "") fields.pop();
  if (fields.length % 7 !== 0) throw new Error("Invalid history framing");
  const commits = [];
  for (let i = 0; i < fields.length; i += 7) {
    const [hash, short, parents, author, email, time, subject] = fields.slice(i, i + 7);
    const commit = {
      hash, short, parents: parents ? parents.split(" ").filter(Boolean) : [],
      author, email, time: Number(time), subject,
    };
    checkCommit(commit);
    if (!/^\d+$/.test(time) || !Number.isSafeInteger(commit.time)) throw new Error("Invalid commit time");
    commits.push(commit);
  }
  return commits;
}

function decorate(commits, refs) {
  const bySha = new Map();
  for (const ref of refs) {
    const list = bySha.get(ref.sha);
    if (list) list.push(ref);
    else bySha.set(ref.sha, [ref]);
  }
  return commits.map((commit) => {
    const labels = sortRefs(bySha.get(commit.hash) ?? []).map((ref) => ref.kind === "worktree"
      ? ref : { name: ref.name, kind: ref.kind, head: Boolean(ref.head) });
    return { ...commit, refs: labels, head: labels.some((label) => label.head) };
  });
}

function pageSizeOf(snapshot) {
  const n = Math.floor(Number(snapshot?.pageSize) || PAGE_SIZE);
  return Math.min(MAX_PAGE_SIZE, Math.max(1, n));
}

// HEAD in one process. Attached prints the sha and refs/heads/<branch>,
// detached the sha and "HEAD". Unborn fails, and only then is the branch name
// read from the symbolic ref; head is null.
export async function readHead(root) {
  const result = await git(root, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]);
  if (result.code === 0) {
    const [sha, full] = result.stdout.split(/\r?\n/).map((line) => line.trim());
    const head = objectId(sha) ? sha : null;
    return { head, branch: full?.startsWith("refs/heads/") ? full.slice(11) || null : null };
  }
  const sym = await git(root, ["symbolic-ref", "-q", "HEAD"]);
  const full = sym.code === 0 ? sym.stdout.trim() : "";
  return { head: null, branch: full.startsWith("refs/heads/") ? full.slice(11) || null : null };
}

// Tips for the all-refs scope: head plus every ref that is not an ancestor of
// it, from one for-each-ref pinned to the sha already read. Names map back to
// the shas readRefs saw, so tips, refs and signature agree. A tip that is an
// ancestor of another unmerged tip stays, which git log handles. Falls back to
// independentTips when head is unknown, the command fails or the list would
// not fit the command line.
async function chooseTips(root, refs, head, detached, limit) {
  const all = () => [...refs.map((ref) => ref.sha), ...(head ? [head] : []),
    ...detached.filter((wt) => wt.prunable === null).map((wt) => wt.head)];
  if (!head) return independentTips(root, all());
  const result = await git(root, [...READ, "for-each-ref", "--format=%(refname)", `--no-merged=${head}`,
    "refs/heads", "refs/tags", "refs/remotes"]);
  if (result.code !== 0) return independentTips(root, all());
  const prefix = { branch: "refs/heads/", tag: "refs/tags/", remote: "refs/remotes/" };
  const shas = new Map();
  for (const ref of refs) if (prefix[ref.kind]) shas.set(prefix[ref.kind] + ref.name, ref.sha);
  const tips = new Set();
  for (const line of result.stdout.split(/\r?\n/)) {
    const sha = shas.get(line);
    if (sha) tips.add(sha);
  }
  tips.add(head);
  for (const wt of detached) tips.add(wt.head);
  const list = [...tips];
  if (list.reduce((n, sha) => n + sha.length + 1, 0) > limit) return independentTips(root, all());
  return list;
}

/** The first page of a fixed view of the repository, plus the state that lets
 *  later pages continue it. See the contract at the top of this file. */
export async function historySnapshot(repo, scope, options = {}) {
  if (scope !== "all" && scope !== "current") throw new Error('history scope must be "all" or "current"');
  const root = repo?.root;
  if (!root) throw new Error("historySnapshot needs a resolved repository");
  const [{ refs, tracking }, headInfo, worktrees] = await Promise.all([readRefs(root), readHead(root), listWorktrees(root)]);
  const { head, branch } = headInfo;
  const upstream = tracking.get(branch);
  for (const ref of refs) if (ref.kind === "branch" && ref.name === branch) ref.head = true;
  if (!branch && head) refs.push({ name: "HEAD", kind: "detached", sha: head, head: true });

  const refKey = refs.map((ref) => `${ref.kind}\0${ref.name}\0${ref.sha}\0${ref.head ? 1 : 0}`).sort().join("\n");
  const worktreeKey = JSON.stringify(worktrees.map((wt) => [wt.path, wt.head, wt.branch, wt.locked, wt.prunable, wt.detached, wt.bare, wt.main]));
  const signature = ["v2", scope, branch ?? "", head ?? "", refKey, worktreeKey].join("\0");
  if (typeof options?.known === "string" && options.known === signature) {
    return { unchanged: true, head, branch, signature, worktrees, ...(upstream && { upstream }) };
  }

  const detached = scope === "all" ? worktrees.filter((wt) => wt.detached && wt.head) : [];
  const limit = options?.tipArgBytes ?? MAX_TIP_ARG_BYTES;
  const fixedTips = scope === "current" ? (head ? [head] : []) : await chooseTips(root, refs, head, detached, limit);
  const argBytes = fixedTips.reduce((n, sha) => n + sha.length + 1, 0);
  if (argBytes > limit) {
    throw new Error(`This repository has too many independent ref tips to page safely (${fixedTips.length}).`);
  }

  if (worktrees.some((wt) => !wt.main)) {
    for (const wt of worktrees) {
      if (!wt.head || wt.bare) continue;
      refs.push({ kind: "worktree", name: wt.branch || wt.path.split("/").at(-1), path: wt.path,
        sha: wt.head, branch: wt.branch, locked: wt.locked, prunable: wt.prunable, main: wt.main });
    }
  }
  const detachedHeads = new Set(detached.map((wt) => wt.head));
  const snapshot = {
    scope, root: asPath(root), commonDir: asPath(repo.commonDir),
    head, branch, refs, worktrees, ...(upstream && { upstream }),
    tips: fixedTips,
    ignoreMissing: fixedTips.some((tip) => detachedHeads.has(tip)),
    signature,
    pageSize: Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(options?.pageSize) || PAGE_SIZE))),
    empty: fixedTips.length === 0,
  };
  if (snapshot.empty) {
    const lanes = emptyLanes();
    return { ...snapshot, commits: [], rows: [], width: lanes.width, nextLanes: lanes, nextOffset: 0, hasMore: false };
  }
  const count = Math.floor(Number(options?.count));
  const first = await readPage(repo, snapshot, 0, null,
    count > snapshot.pageSize ? Math.min(MAX_FIRST_PAGE, count) : snapshot.pageSize, snapshot.pageSize);
  return { ...snapshot, ...first };
}

/** The next page of a snapshot. `priorLanes` is the previous page's nextLanes
 *  (null at offset 0). See the contract at the top of this file. */
export async function historyPage(repo, snapshot, offset, priorLanes) {
  return readPage(repo, snapshot, offset, priorLanes, null);
}

// One page of `size` commits (default: the snapshot's page size).
async function readPage(repo, snapshot, offset, priorLanes, size, split = 0) {
  const root = repo?.root ?? snapshot?.root;
  if (!root) throw new Error("historyPage needs a resolved repository");
  if (!snapshot || !Array.isArray(snapshot.tips)) throw new Error("historyPage needs a history snapshot");
  const start = Number.isInteger(offset) && offset >= 0 ? offset : 0;
  if (snapshot.empty || snapshot.tips.length === 0) {
    const lanes = priorLanes && typeof priorLanes === "object" ? priorLanes : emptyLanes();
    return { commits: [], rows: [], width: lanes.width ?? 1, nextLanes: lanes, nextOffset: start, hasMore: false };
  }
  const limit = size ?? pageSizeOf(snapshot);
  const args = ["log", "-z", "--date-order", `--format=${FORMAT}`, `--skip=${start}`, `-n${limit + 1}`,
    ...(snapshot.ignoreMissing ? ["--ignore-missing"] : []), ...snapshot.tips, "--"];
  const result = await git(root, [...READ, ...FULL_IDS, ...args]);
  if (result.code !== 0) throw new Error(gitError(result, "git log failed"));
  const parsed = parseLog(result.stdout);
  const hasMore = parsed.length > limit;
  const commits = decorate(hasMore ? parsed.slice(0, limit) : parsed, snapshot.refs ?? []);
  // A page longer than `split` is laid out as the first `split` commits and then
  // the rest, which gives the same rows; firstPage is the boundary of the first
  // part, the page a cold start can show.
  if (split > 0 && commits.length > split) {
    const head = layoutPage(commits.slice(0, split), priorLanes);
    const tail = layoutPage(commits.slice(split), head.state);
    return {
      commits, rows: [...head.rows, ...tail.rows], width: tail.state.width,
      nextLanes: tail.state, nextOffset: start + commits.length, hasMore,
      firstPage: { count: split, width: head.state.width, nextLanes: head.state, nextOffset: start + split, hasMore: true },
    };
  }
  const laid = layoutPage(commits, priorLanes);
  return {
    commits, rows: laid.rows, width: laid.state.width,
    nextLanes: laid.state, nextOffset: start + commits.length, hasMore,
  };
}

function parseNumstatRecords(text) {
  const records = [];
  const tokens = text.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (!record) continue;
    const first = record.indexOf("\t"), second = record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const add = record.slice(0, first), del = record.slice(first + 1, second);
    let path = record.slice(second + 1), oldPath = null;
    // A rename's numstat record ends at its second tab; old and new paths
    // follow as their own NUL-terminated fields.
    if (!path && i + 2 < tokens.length) {
      oldPath = tokens[++i];
      path = tokens[++i];
    }
    if (!path) continue;
    records.push({
      path, oldPath,
      add: add === "-" ? 0 : Number(add) || 0,
      del: del === "-" ? 0 : Number(del) || 0,
      binary: add === "-" && del === "-",
    });
  }
  return records;
}

function parseNumstat(text) {
  const records = new Map();
  for (const record of parseNumstatRecords(text)) records.set(record.path, record);
  return records;
}

function parseFileList(statusText, numstatText) {
  const stats = parseNumstat(numstatText);
  const files = [];
  const tokens = statusText.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const status = code[0];
    let oldPath = null, path;
    if (status === "R" || status === "C") {
      oldPath = tokens[++i];
      path = tokens[++i];
    } else {
      path = tokens[++i];
    }
    if (!path) continue;
    const found = stats.get(path) ?? { add: 0, del: 0, binary: false, oldPath: null };
    files.push({ path, oldPath: oldPath ?? found.oldPath ?? null, status, add: found.add, del: found.del, binary: found.binary });
  }
  return files;
}

// `--raw --numstat -z` prints every raw record first (":modes ids status",
// then one path, or two for a rename or copy), then every numstat record.
// Returns the name-status text and the numstat text parseFileList reads.
function splitRawNumstat(text) {
  const tokens = text.split("\0");
  let status = "";
  let i = 0;
  for (; i < tokens.length && tokens[i].startsWith(":"); i++) {
    const code = tokens[i].slice(tokens[i].lastIndexOf(" ") + 1);
    const two = code[0] === "R" || code[0] === "C";
    status += `${code}\0${tokens[i + 1] ?? ""}\0${two ? `${tokens[i + 2] ?? ""}\0` : ""}`;
    i += two ? 2 : 1;
  }
  return { statusText: status, numstatText: tokens.slice(i).join("\0") };
}

async function parentSubjects(root, parents) {
  return Promise.all(parents.map(async (sha) => {
    const result = await git(root, [...READ, ...FULL_IDS, "show", "-s", "--format=%H%x00%h%x00%s", sha, "--"]);
    const [full, short, subject] = result.code === 0 ? result.stdout.split("\0") : [];
    return { sha: full ?? sha, short: short ?? sha.slice(0, 8), subject: subject ?? "" };
  }));
}

// The changed files between two snapshots, read from a `diff`/`diff-tree` argv
// base: name-status for the statuses, numstat for the counts. Shared by
// commitDetails (commit against a parent) and compareDetails (any two
// commits).
async function readChangedFiles(root, base) {
  const result = await git(root, [...READ, ...FULL_IDS, ...base, "--raw", "--numstat", "--"]);
  if (result.code !== 0) throw new Error(gitError(result, "git diff failed"));
  const { statusText, numstatText } = splitRawNumstat(result.stdout);
  const all = parseFileList(statusText, numstatText);
  const stats = { files: all.length, add: 0, del: 0, binary: 0 };
  for (const file of all) {
    stats.add += file.add;
    stats.del += file.del;
    if (file.binary) stats.binary++;
  }
  return { files: all, stats };
}

function filePage(all, options) {
  const offset = Math.max(0, Math.floor(Number(options?.fileOffset) || 0));
  const requested = Math.floor(Number(options?.fileLimit) || 0);
  const limit = requested > 0 ? Math.min(MAX_FILE_LIMIT, requested) : Math.max(1, all.length);
  const slice = all.slice(offset, offset + limit);
  const nextFilesOffset = offset + slice.length < all.length ? offset + slice.length : null;
  return { files: slice, filesOffset: offset, filesLimit: limit, totalFiles: all.length,
    filesTruncated: nextFilesOffset !== null, nextFilesOffset };
}

/** Metadata and changed files for the drawer, compared against `parent`
 *  (default: the first parent). Root commits compare against the empty tree.
 *  options.fileOffset/fileLimit page the file list. See the contract at the
 *  top of this file. */
export async function commitDetails(repo, sha, parent, options = {}) {
  const root = repo?.root;
  if (!root) throw new Error("commitDetails needs a resolved repository");
  if (!objectId(sha)) throw new Error("Invalid commit identity");
  const meta = await git(root, [...READ, ...FULL_IDS, "show", "-s", "--decorate=full", `--format=${METADATA}`, sha, "--"]);
  if (meta.code !== 0) throw new Error(gitError(meta, "git show failed"));
  const fields = meta.stdout.split("\0");
  if (fields.length < 12) throw new Error("Invalid commit metadata");
  const [hash, short, parentsText, author, email, time, committer, committerEmail, commitTime, decorations, subject] = fields;
  const message = fields.slice(11).join("\0").replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
  if (hash !== sha) throw new Error("Commit metadata doesn't match the requested commit");
  const parents = parentsText ? parentsText.split(" ").filter(Boolean) : [];
  if (!parents.every(objectId)) throw new Error("Invalid commit identity");
  const chosen = parent == null || parent === "" ? (parents[0] ?? null) : String(parent);
  if (chosen && !objectId(chosen)) throw new Error("Invalid parent identity");
  if (chosen && !parents.includes(chosen)) throw new Error(`Commit ${short} has no parent ${chosen}.`);

  const base = chosen
    ? ["diff", "--no-ext-diff", "--no-textconv", "-M", "-z", chosen, sha]
    : ["diff-tree", "--root", "--no-commit-id", "-r", "--no-ext-diff", "--no-textconv", "-M", "-z", sha];
  const [{ files: all, stats }, parentInfo] = await Promise.all([
    readChangedFiles(root, base),
    parentSubjects(root, parents),
  ]);

  const refs = sortRefs(parseRefs(decorations));
  for (const info of parentInfo) info.compared = info.sha === chosen;
  const page = filePage(all, options);
  return {
    sha: hash, short, parents: parentInfo, parent: chosen,
    author, email, time: Number(time),
    committer, committerEmail, commitTime: Number(commitTime),
    subject, message, refs, head: refs.some((ref) => ref.head || ref.kind === "detached"),
    merge: parents.length > 1, root: parents.length === 0,
    ...page,
    stats,
  };
}

/** The changed files between any two commits, via `git diff from to`: a
 *  parent, an ancestor, or a commit on a divergent branch. Same files[]/
 *  stats/paging shape as commitDetails. See the contract at the top of this
 *  file. */
export async function compareDetails(repo, from, to, options = {}) {
  const root = repo?.root;
  if (!root) throw new Error("compareDetails needs a resolved repository");
  if (!objectId(from) || !objectId(to)) throw new Error("Invalid commit identity");
  await verifyCommits(root, [from, to]);
  const { files: all, stats } = await readChangedFiles(root,
    ["diff", "--no-ext-diff", "--no-textconv", "-M", "-z", from, to]);
  return { from, to, ...filePage(all, options), stats };
}

// Both compare endpoints must still name commits; Git's own words say which
// one no longer does. A bare --verify accepts any well-formed hex id, so
// ^{commit} is what makes it check the object is really there.
async function verifyCommits(root, shas) {
  for (const sha of shas) {
    if (!await commitAvailable(root, sha)) throw new Error(`Commit ${sha.slice(0, 8)} is not available in this repository.`);
  }
}

export async function commitAvailable(root, sha) {
  if (!objectId(sha)) return false;
  const result = await git(root, [...READ, ...FULL_IDS, "rev-parse", "--verify", "-q", `${sha}^{commit}`]);
  if (result.code !== 0 && result.code !== 1) throw new Error(gitError(result, "Could not check commit"));
  return result.code === 0 && result.stdout.trim() === sha;
}

function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const literal = (path) => `:(literal)${path}`;

async function blobSize(root, rev, path) {
  const result = await git(root, [...READ, ...FULL_IDS, "ls-tree", "-l", "-z", rev, "--", literal(path)]);
  if (result.code !== 0) return null;
  const record = result.stdout.split("\0")[0];
  const tab = record.indexOf("\t");
  if (tab < 0) return null;
  const meta = record.slice(0, tab).trim().split(/\s+/);
  const size = Number(meta[3]);
  return Number.isFinite(size) && size >= 0 ? size : null;
}

// The numbered rows of a patch, starting at its first hunk. Header lines stay
// with the drawer (it knows the path and status); long lines are clipped.
function diffRows(text) {
  const clipped = text.length > MAX_DIFF_BYTES ? text.slice(0, MAX_DIFF_BYTES) : text;
  const all = clipped.replace(/\n$/, "").split("\n");
  const first = all.findIndex((line) => line.startsWith("@@"));
  if (first < 0) return { rows: [], truncated: clipped.length < text.length };
  let oldLine = 0, newLine = 0;
  const rows = all.slice(first, first + MAX_ROWS).map((raw) => {
    const line = raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) + "\u2026" : raw;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)?/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      return { kind: "@", text: line };
    }
    const kind = line[0];
    if (kind === "-") return { kind, number: oldLine++, text: line.slice(1) || " " };
    if (kind === "+") return { kind, number: newLine++, text: line.slice(1) || " " };
    if (kind === " ") { oldLine++; return { kind, number: newLine++, text: line.slice(1) || " " }; }
    return { kind: "", text: line };
  });
  return {
    rows,
    truncated: clipped.length < text.length || all.length - first > MAX_ROWS,
  };
}

/** One file's diff in a commit, compared against `parent` (default: first
 *  parent), with a root commit compared against the empty tree. Renames use
 *  both sides; binary and oversized changes stay bounded. See the contract at
 *  the top of this file. */
/** One file's commit history, newest first, following the renames Git can
 *  see from today's path backwards. The path is passed literally, so names
 *  with spaces, brackets or wildcard characters stay whole. Empty for a path
 *  Git has never committed; the caller shows the empty state. */
export async function fileHistory(repo, path) {
  const root = repo?.root;
  if (!root) throw new Error("fileHistory needs a resolved repository");
  if (typeof path !== "string" || !path) throw new Error("fileHistory needs a file path");
  if (!repo.head) return { path, commits: [] };
  const result = await git(root, [...READ, "log", "-z", "--follow", "--name-status", `--format=${FORMAT}`, `-n${FILE_HISTORY_LIMIT}`, "--", literal(path)]);
  if (result.code !== 0) throw new Error(gitError(result, "git log failed"));
  const fields = result.stdout.split("\0");
  const commits = [];
  let name = path;
  for (let i = 0; i < fields.length && fields[i];) {
    const [commit] = parseLog(fields.slice(i, i + 7).join("\0") + "\0");
    i += 7;
    const historicalPath = name;
    let oldPath = null;
    while (i < fields.length && fields[i] && !objectId(fields[i])) {
      const status = fields[i++].trim();
      const first = fields[i++];
      if (status.startsWith("R") || status.startsWith("C")) {
        const second = fields[i++];
        if (second === historicalPath) { oldPath = first; name = first; }
      }
    }
    commits.push({ ...commit, path: historicalPath, oldPath, refs: [], head: false });
  }
  return { path, commits };
}

export async function commitDiff(repo, sha, parent, file, options = {}) {
  const root = repo?.root;
  if (!root) throw new Error("commitDiff needs a resolved repository");
  if (!objectId(sha)) throw new Error("Invalid commit identity");
  // options.parents: the sha's parents, already read by commitDetails for this
  // same sha. Used only when every one is a full id and the chosen parent is
  // among them; anything else reads the parents again, as before.
  let parents = Array.isArray(options?.parents) && options.parents.every(objectId) ? options.parents : null;
  if (parents && parent != null && parent !== "" && !parents.includes(String(parent))) parents = null;
  if (!parents) {
    const pResult = await git(root, [...READ, ...FULL_IDS, "show", "-s", "--format=%P", sha, "--"]);
    if (pResult.code !== 0) throw new Error(gitError(pResult, "git show failed"));
    parents = pResult.stdout.trim() ? pResult.stdout.trim().split(" ").filter(Boolean) : [];
  }
  const chosen = parent == null || parent === "" ? (parents[0] ?? null) : String(parent);
  if (chosen && !objectId(chosen)) throw new Error("Invalid parent identity");
  if (chosen && !parents.includes(chosen)) throw new Error(`Commit ${sha.slice(0, 8)} has no parent ${chosen}.`);
  return snapshotFileDiff(root, chosen, sha, file, diffTweaks(options));
}

/** One file of a two-commit comparison: the same diff shape as commitDiff,
 *  with `from` allowed to be any commit id, not just `to`'s parent. */
export async function compareDiff(repo, from, to, file, options = {}) {
  const root = repo?.root;
  if (!root) throw new Error("compareDiff needs a resolved repository");
  if (!objectId(from) || !objectId(to)) throw new Error("Invalid commit identity");
  await verifyCommits(root, [from, to]);
  return snapshotFileDiff(root, from, to, file, diffTweaks(options));
}

// The whitespace and context options the drawers toggle, as diff arguments
// (-w and -U<n>) plus the plain fields the result echoes back.
function diffTweaks(options) {
  const whitespace = Boolean(options?.ignoreWhitespace);
  const context = Number.isInteger(options?.context) && options.context >= 0 ? Math.min(1000, options.context) : 3;
  return { args: whitespace ? ["-w"] : [], context, whitespace };
}

// The diff of one file between a base snapshot (a commit id, or null for the
// empty tree) and a commit. Renames send both sides to git; binary, oversized
// and truncated changes stay bounded exactly the way the drawer's own diff
// does. `tweaks` (from diffTweaks) adds -w/-U<n> and the fields echoed back.
async function snapshotFileDiff(root, base, sha, file, tweaks = { args: [], context: 3, whitespace: false }) {
  const path = typeof file === "string" ? file : file?.path;
  if (typeof path !== "string" || !path) throw new Error("A file path is required");
  const oldPath = typeof file === "object" && file && typeof file.oldPath === "string" ? file.oldPath : null;
  const status = typeof file === "object" && file ? file.status ?? null : null;

  // Both rename sides go to git, or -M sees only an add and no old blob.
  const paths = oldPath && oldPath !== path ? [literal(oldPath), literal(path)] : [literal(path)];
  const diffBase = base
    ? ["diff", "--no-ext-diff", "--no-textconv", "-M", "-z", ...tweaks.args, base, sha]
    : ["diff-tree", "--root", "--no-commit-id", "-r", "--no-ext-diff", "--no-textconv", "-M", "-z", ...tweaks.args, sha];
  const [numstatResult, newSize, oldSize] = await Promise.all([
    git(root, [...READ, ...FULL_IDS, ...diffBase, "--numstat", "--", ...paths]),
    blobSize(root, sha, path),
    base ? blobSize(root, base, oldPath ?? path) : null,
  ]);
  if (numstatResult.code !== 0) throw new Error(gitError(numstatResult, "git diff --numstat failed"));
  const counts = parseNumstatRecords(numstatResult.stdout)
    .find((record) => record.path === path || (oldPath && record.oldPath === oldPath)) ?? null;
  if (!counts) {
    return {
      path, oldPath, parent: base, status, add: 0, del: 0,
      binary: false, oversized: false, truncated: false, reason: "empty",
      size: newSize ?? oldSize ?? null, note: "This file did not change in this comparison.",
      rows: [], lines: 0, preview: null,
    };
  }
  const size = newSize ?? oldSize ?? null;
  if (counts.binary) {
    return {
      path, oldPath, parent: base, status, add: 0, del: 0,
      binary: true, oversized: false, truncated: false, reason: "binary",
      size, note: `Binary file${size == null ? "" : ` (${sizeText(size)})`}; preview not shown.`,
      rows: [], lines: 0, preview: { kind: "binary", size },
    };
  }
  const changed = counts.add + counts.del;
  const largest = Math.max(newSize ?? 0, oldSize ?? 0);
  if (changed > MAX_ROWS || (changed > 0 && largest > MAX_BLOB_BYTES)) {
    const why = changed > MAX_ROWS
      ? `Large change (${changed} lines)`
      : `Large file (${sizeText(largest)}${oldPath ? ", rename" : ""})`;
    return {
      path, oldPath, parent: base, status, add: counts.add, del: counts.del,
      binary: false, oversized: true, truncated: true, reason: "oversized",
      size, note: `${why}; preview limited to ${MAX_ROWS} rows and 512 KiB.`,
      rows: [], lines: 0, preview: { kind: "oversized", lines: changed, size, largest },
    };
  }

  const patch = base
    ? ["diff", ...DIFF_SAFE, "-M", ...tweaks.args, `--unified=${tweaks.context}`, base, sha, "--", ...paths]
    : ["diff-tree", "--root", "--no-commit-id", "-r", "-p", ...DIFF_SAFE, "-M", ...tweaks.args, `--unified=${tweaks.context}`, sha, "--", ...paths];
  const result = await git(root, [...READ, ...DIFF_CONFIG, ...FULL_IDS, ...patch]);
  if (result.code !== 0) throw new Error(gitError(result, "git diff failed"));
  const parsed = diffRows(result.stdout);
  let note = null, reason = null;
  if (parsed.rows.length === 0) { note = "No text changes."; reason = "empty"; }
  else if (parsed.truncated) { note = `Diff truncated after ${MAX_ROWS} rows or 512 KiB.`; reason = "truncated"; }
  return {
    path, oldPath, parent: base, status, add: counts.add, del: counts.del,
    binary: false, oversized: false, truncated: parsed.truncated, reason,
    size, note, rows: parsed.rows, lines: parsed.rows.length, preview: null,
    whitespace: tweaks.whitespace, context: tweaks.context,
  };
}

/** True when `base` is an ancestor of `tip` - whether the interactive rebase
 *  action applies, and which commits it would replay. */
export async function commitAncestor(repo, base, tip) {
  const root = repo?.root;
  if (!root) throw new Error("commitAncestor needs a resolved repository");
  if (!objectId(base) || !objectId(tip)) return false;
  const result = await git(root, [...READ, ...FULL_IDS, "merge-base", "--is-ancestor", base, tip]);
  if (result.code !== 0 && result.code !== 1) throw new Error(gitError(result, "git merge-base failed"));
  return result.code === 0;
}

/** How an interactive rebase of `tip` onto `base` would go: "ancestor" when
 *  base is a proper ancestor of tip, "onto" when they diverged from a common
 *  commit, null when there is nothing to replay or no shared history. */
export async function rebaseTarget(repo, base, tip) {
  const root = repo?.root;
  if (!root) throw new Error("rebaseTarget needs a resolved repository");
  if (!objectId(base) || !objectId(tip) || base === tip) return null;
  const result = await git(root, [...READ, ...FULL_IDS, "merge-base", base, tip]);
  // Exit 1 with no output: the two share no history.
  if (result.code === 1 && !result.stdout.trim()) return null;
  if (result.code !== 0) throw new Error(gitError(result, "git merge-base failed"));
  const fork = result.stdout.trim();
  if (fork === tip) return null;
  return fork === base ? "ancestor" : "onto";
}

/** The commits Git will replay when rebasing `tip` onto `base`, oldest first.
 *  Commits whose change base already holds are left out, as Git drops them.
 *  Merge commits carry their parents so the range can show its topology. */
export async function rebaseRange(repo, base, tip) {
  const root = repo?.root;
  if (!root) throw new Error("rebaseRange needs a resolved repository");
  if (!objectId(base) || !objectId(tip)) throw new Error("Invalid commit identity");
  const result = await git(root, [...READ, ...FULL_IDS, "log", "-z", "--reverse", "--date-order",
    "--cherry-pick", "--right-only", "--format=%H%x00%h%x00%P%x00%s", `${base}...${tip}`, "--"]);
  if (result.code !== 0) throw new Error(gitError(result, "git log failed"));
  // Like parseLog: the format's own NULs separate the fields, -z NUL-terminates
  // the record, so the stream is one flat NUL-separated field list chunked by
  // the format's width.
  const fields = result.stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 4 !== 0) throw new Error("Invalid history framing");
  const commits = [];
  for (let i = 0; i < fields.length; i += 4) {
    const [hash, short, parents, subject] = fields.slice(i, i + 4);
    const list = parents ? parents.split(" ").filter(Boolean) : [];
    commits.push({ hash, short, parents: list, subject, merge: list.length > 1 });
  }
  return commits;
}
